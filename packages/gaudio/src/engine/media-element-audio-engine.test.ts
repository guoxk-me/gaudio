import type { GAudioErrorCode } from '../errors/errors'
import type { AudioSource, AudioStreamHandle } from '../source/audio-source'
import type { TimeRange } from './audio-engine-types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GAudioError } from '../errors/errors'
import { acquireAudioSource } from '../source/audio-source-lease'
import { BlobAudioSource } from '../source/blob-audio-source'
import { FakeAudioElement, FakeTimeRanges } from '../test-support/fake-media'
import { MediaElementAudioEngine } from './media-element-audio-engine'

class FakeAudioSource implements AudioSource {
  readonly kind = 'url'
  closeCalls = 0
  openError?: Error

  constructor(readonly url: string) {}

  async open(): Promise<AudioStreamHandle> {
    if (this.openError) {
      throw this.openError
    }
    return { url: this.url }
  }

  async close(): Promise<void> {
    this.closeCalls += 1
  }
}

class DelayedResourceAudioSource implements AudioSource {
  readonly kind = 'url'
  closeCalls = 0
  releaseCalls = 0
  hasAllocatedResource = false

  private finishOpen: (() => void) | undefined
  private readonly openGate = new Promise<void>((resolve) => {
    this.finishOpen = resolve
  })

  constructor(readonly url: string) {}

  async open(): Promise<AudioStreamHandle> {
    await this.openGate
    this.hasAllocatedResource = true
    return { url: this.url }
  }

  async close(): Promise<void> {
    this.closeCalls += 1
    if (this.hasAllocatedResource) {
      this.releaseCalls += 1
      this.hasAllocatedResource = false
    }
  }

  continueOpening(): void {
    this.finishOpen?.()
  }
}

function mediaError(code: number): MediaError {
  return { code, message: 'media failed' } as MediaError
}

class FakeAudioGraphNode {
  readonly connectedNodes: AudioNode[] = []
  isDisconnected = false

  connect(destinationNode: AudioNode): AudioNode {
    this.connectedNodes.push(destinationNode)
    return destinationNode
  }

  disconnect(): void {
    this.isDisconnected = true
  }
}

class FakeAnalyserNode extends FakeAudioGraphNode {
  fftSize = 2048

  get frequencyBinCount(): number {
    return this.fftSize / 2
  }

  getByteFrequencyData(frequencyData: Uint8Array): void {
    for (let index = 0; index < frequencyData.length; index += 1) {
      frequencyData[index] = index + 20
    }
  }

  getByteTimeDomainData(waveformData: Uint8Array): void {
    for (let index = 0; index < waveformData.length; index += 1) {
      waveformData[index] = 120 + index
    }
  }
}

class FakeMediaElementSourceNode extends FakeAudioGraphNode {
  constructor(readonly audioElement: HTMLMediaElement) {
    super()
  }
}

class FakeAudioContext {
  readonly destination = new FakeAudioGraphNode() as unknown as AudioDestinationNode
  readonly analyserNode = new FakeAnalyserNode()
  readonly sourceNodes: FakeMediaElementSourceNode[] = []
  state: AudioContextState = 'running'
  resumeCalls = 0
  closeCalls = 0

  createMediaElementSource(audioElement: HTMLMediaElement): MediaElementAudioSourceNode {
    const sourceNode = new FakeMediaElementSourceNode(audioElement)
    this.sourceNodes.push(sourceNode)
    return sourceNode as unknown as MediaElementAudioSourceNode
  }

  createAnalyser(): AnalyserNode {
    return this.analyserNode as unknown as AnalyserNode
  }

  async resume(): Promise<void> {
    this.resumeCalls += 1
  }

  async close(): Promise<void> {
    this.closeCalls += 1
    this.state = 'closed'
  }
}

describe('mediaElementEngine', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('exposes media properties and complete time ranges', () => {
    const audioElement = new FakeAudioElement()
    audioElement.buffered = new FakeTimeRanges([{ start: 0, end: 10 }, { start: 20, end: 30 }])
    audioElement.seekable = new FakeTimeRanges([{ start: 0, end: 120 }])
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)

    engine.setPreload('auto')
    engine.setVolume(2)
    engine.setMuted(true)
    engine.setLoop(true)
    engine.setPlaybackRate(0.1)

    expect(engine.getPreload()).toBe('auto')
    expect(engine.getVolume()).toBe(1)
    expect(engine.isMuted()).toBe(true)
    expect(engine.isLooping()).toBe(true)
    expect(engine.getPlaybackRate()).toBe(0.25)
    expect(engine.getBufferedRanges()).toEqual([{ start: 0, end: 10 }, { start: 20, end: 30 }])
    expect(engine.getSeekableRanges()).toEqual([{ start: 0, end: 120 }])
    expect(engine.canPlayType('audio/mpeg')).toBe('probably')
  })

  it('exposes autoplay, pitch preservation, and played ranges', () => {
    const audioElement = new FakeAudioElement()
    audioElement.played = new FakeTimeRanges([{ start: 2, end: 8 }, { start: 12, end: 20 }])
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)

    engine.setAutoplay(true)
    engine.setPreservesPitch(false)

    expect(engine.getAutoplay()).toBe(true)
    expect(engine.getPreservesPitch()).toBe(false)
    expect(engine.getPlayedRanges()).toEqual([{ start: 2, end: 8 }, { start: 12, end: 20 }])
  })

  it('creates a Web Audio analyzer without muting media playback', () => {
    const audioContexts: FakeAudioContext[] = []
    class TestAudioContext extends FakeAudioContext {
      constructor() {
        super()
        audioContexts.push(this)
      }
    }
    vi.stubGlobal('AudioContext', TestAudioContext)
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)

    engine.setCrossOrigin('anonymous')
    const analyzer = engine.createAnalyzer({ fftSize: 1024 })
    if (!analyzer) {
      throw new Error('Expected native audio analysis')
    }
    const audioContext = audioContexts[0]
    const sourceNode = audioContext.sourceNodes[0]

    expect(audioContext.analyserNode.fftSize).toBe(1024)
    expect(sourceNode.audioElement).toBe(audioElement)
    expect(sourceNode.connectedNodes).toContain(audioContext.destination)
    expect(sourceNode.connectedNodes).toContain(audioContext.analyserNode)
    expect([...analyzer.getFrequencyData({ binCount: 3 })]).toEqual([20, 21, 22])
    expect([...analyzer.getWaveformData({ sampleCount: 3 })]).toEqual([120, 121, 122])
  })

  it('resumes and closes the owned audio analysis context with engine lifecycle', async () => {
    const audioContexts: FakeAudioContext[] = []
    class TestAudioContext extends FakeAudioContext {
      constructor() {
        super()
        audioContexts.push(this)
      }
    }
    vi.stubGlobal('AudioContext', TestAudioContext)
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    engine.setCrossOrigin('anonymous')
    engine.createAnalyzer()
    const audioContext = audioContexts[0]

    await engine.play()
    engine.dispose()

    expect(audioContext.resumeCalls).toBe(1)
    expect(audioContext.closeCalls).toBe(1)
    expect(audioContext.sourceNodes[0].isDisconnected).toBe(true)
  })

  it('rewinds a requested seek before metadata has loaded', async () => {
    const audioElement = new FakeAudioElement()
    audioElement.readyState = 0
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    await engine.seek(4)
    engine.stop()
    expect(engine.getCurrentTime()).toBe(0)
    engine.dispose()
  })

  it('uses native fast seek when available', async () => {
    const audioElement = new FakeAudioElement()
    audioElement.fastSeek = seconds => audioElement.fastSeekCalls.push(seconds)
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)

    await engine.fastSeek(12)

    expect(audioElement.fastSeekCalls).toEqual([12])
    expect(audioElement.currentTime).toBe(0)
  })

  it('resolves seek after the browser reports completion', async () => {
    const audioElement = new FakeAudioElement()
    audioElement.seeking = true
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    let hasSeekResolved = false

    const seek = engine.seek(25).then(() => {
      hasSeekResolved = true
    })
    await Promise.resolve()

    expect(audioElement.currentTime).toBe(25)
    expect(hasSeekResolved).toBe(false)

    audioElement.seeking = false
    audioElement.dispatchEvent(new Event('seeked'))
    await seek

    expect(hasSeekResolved).toBe(true)
  })

  it('falls back to regular seek when native fast seek is unavailable', async () => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)

    await engine.fastSeek(18)

    expect(audioElement.currentTime).toBe(18)
  })

  it.each(['dispose', 'unload'] as const)('rejects outstanding seeks on %s', async (action) => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    audioElement.seeking = true
    const seek = engine.seek(12)
    engine[action]()
    await expect(seek).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
  })

  it('settles load when an adapter fails synchronously during attachment', async () => {
    class FailingEngine extends MediaElementAudioEngine {
      protected override attachSourceUrl(): void {
        this.rejectActiveLoad(new GAudioError('MANIFEST_ERROR', 'Manifest rejected'))
      }
    }
    const engine = new FailingEngine(new FakeAudioElement() as unknown as HTMLAudioElement)
    const source = new FakeAudioSource('/stream')
    await expect(engine.load(source)).rejects.toMatchObject({ code: 'MANIFEST_ERROR' })
    engine.dispose()
    expect(source.closeCalls).toBe(1)
  })

  it.each([
    ['AbortError', 'LOAD_ABORTED'],
    ['NotAllowedError', 'PLAYBACK_BLOCKED'],
    ['NotSupportedError', 'UNSUPPORTED_FORMAT'],
    ['InvalidStateError', 'ENGINE_ERROR'],
  ])('classifies a rejected play() with %s', async (name, code) => {
    const audioElement = new FakeAudioElement()
    const cause = new DOMException('Playback failed', name)
    vi.spyOn(audioElement, 'play').mockRejectedValue(cause)
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    await expect(engine.play()).rejects.toMatchObject({ code, cause })
  })

  it('emits typed snapshots for media lifecycle events', () => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const events: string[] = []

    engine.on('loadedmetadata', ({ duration }) => events.push(`metadata:${duration}`))
    engine.on('seeking', ({ currentTime }) => events.push(`seeking:${currentTime}`))
    engine.on('volumechange', ({ volume, isMuted }) => events.push(`volume:${volume}:${isMuted}`))
    engine.on('ratechange', ({ playbackRate }) => events.push(`rate:${playbackRate}`))

    audioElement.currentTime = 12
    audioElement.volume = 0.5
    audioElement.muted = true
    audioElement.playbackRate = 1.25
    audioElement.dispatchEvent(new Event('loadedmetadata'))
    audioElement.dispatchEvent(new Event('seeking'))
    audioElement.dispatchEvent(new Event('volumechange'))
    audioElement.dispatchEvent(new Event('ratechange'))

    expect(events).toEqual(['metadata:120', 'seeking:12', 'volume:0.5:true', 'rate:1.25'])
  })

  it('emits all buffered ranges on progress', () => {
    const audioElement = new FakeAudioElement()
    audioElement.buffered = new FakeTimeRanges([{ start: 0, end: 10 }, { start: 30, end: 40 }])
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const updates: TimeRange[][] = []
    engine.on('bufferupdate', ({ ranges }) => updates.push([...ranges]))

    audioElement.dispatchEvent(new Event('progress'))

    expect(updates).toEqual([[{ start: 0, end: 10 }, { start: 30, end: 40 }]])
  })

  it.each([
    [1, 'LOAD_ABORTED'],
    [2, 'NETWORK_ERROR'],
    [3, 'DECODE_FAILED'],
    [4, 'UNSUPPORTED_FORMAT'],
    [99, 'ENGINE_ERROR'],
  ] as const)('maps media error %s to %s', (mediaErrorCode, expectedCode) => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const errorCodes: GAudioErrorCode[] = []
    engine.on('error', error => errorCodes.push(error.code))
    audioElement.error = mediaError(mediaErrorCode)

    audioElement.dispatchEvent(new Event('error'))

    expect(errorCodes).toEqual([expectedCode])
  })

  it('aborts the previous load and closes its source when a newer load starts', async () => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const firstSource = new FakeAudioSource('https://example.com/first.mp3')
    const secondSource = new FakeAudioSource('https://example.com/second.mp3')

    const firstLoad = engine.load(firstSource)
    const firstLoadExpectation = expect(firstLoad).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    const secondLoad = engine.load(secondSource)
    await Promise.resolve()
    audioElement.dispatchEvent(new Event('loadedmetadata'))

    await firstLoadExpectation
    await expect(secondLoad).resolves.toBeUndefined()
    expect(firstSource.closeCalls).toBe(1)
    expect(audioElement.src).toBe('https://example.com/second.mp3')
  })

  it('releases resources when a cancelled source finishes opening later', async () => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const firstSource = new DelayedResourceAudioSource('https://example.com/first.mp3')
    const secondSource = new FakeAudioSource('https://example.com/second.mp3')

    const firstLoad = engine.load(firstSource)
    const firstLoadExpectation = expect(firstLoad).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    const secondLoad = engine.load(secondSource)
    await Promise.resolve()
    audioElement.dispatchEvent(new Event('loadedmetadata'))
    await secondLoad

    await firstLoadExpectation
    expect(firstSource.closeCalls).toBe(0)
    firstSource.continueOpening()
    await vi.waitFor(() => expect(firstSource.closeCalls).toBe(1))
    expect(firstSource.releaseCalls).toBe(1)
    expect(firstSource.hasAllocatedResource).toBe(false)
  })

  it('settles a load on dispose while its custom source is still opening', async () => {
    const engine = new MediaElementAudioEngine(new FakeAudioElement() as unknown as HTMLAudioElement)
    const source = new DelayedResourceAudioSource('/slow')
    const loading = engine.load(source)
    engine.dispose()
    await expect(loading).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    expect(source.closeCalls).toBe(0)
    source.continueOpening()
    await vi.waitFor(() => expect(source.releaseCalls).toBe(1))
  })

  it('reopens a shared source once its previous asynchronous close settles', async () => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const source = new FakeAudioSource('/same')
    const open = vi.spyOn(source, 'open')
    let failClosing!: (error: Error) => void
    vi.spyOn(source, 'close').mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      failClosing = reject
    }))
    const first = engine.load(source)
    await Promise.resolve()
    audioElement.dispatchEvent(new Event('loadedmetadata'))
    await first
    engine.unload()
    const second = engine.load(source)
    expect(open).toHaveBeenCalledTimes(1)
    failClosing(new Error('Close failed'))
    await vi.waitFor(() => expect(audioElement.src).toBe('/same'))
    audioElement.dispatchEvent(new Event('loadedmetadata'))
    await second
    expect(open).toHaveBeenCalledTimes(2)
    engine.dispose()
  })

  it('retries a rejected open before the first consumer releases its lease', async () => {
    const source = new FakeAudioSource('/retry')
    const open = vi.spyOn(source, 'open').mockRejectedValueOnce(new Error('offline'))
    const first = acquireAudioSource(source)
    await expect(first.opening).rejects.toThrow('offline')
    const second = acquireAudioSource(source)
    first.release()
    await expect(second.opening).resolves.toEqual({ url: '/retry' })
    expect(open).toHaveBeenCalledTimes(2)
    expect(source.closeCalls).toBe(1)
    second.release()
    expect(source.closeCalls).toBe(2)
  })

  it('closes the source immediately when opening fails', async () => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const source = new FakeAudioSource('https://example.com/audio.mp3')
    source.openError = new Error('open failed')

    await expect(engine.load(source)).rejects.toThrow('open failed')

    expect(source.closeCalls).toBe(1)
  })

  it('unloads the current source and removes event listeners on dispose', async () => {
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)
    const source = new FakeAudioSource('https://example.com/audio.mp3')
    const playingEvents: string[] = []
    engine.on('playing', () => playingEvents.push('playing'))

    const loading = engine.load(source)
    await Promise.resolve()
    audioElement.dispatchEvent(new Event('loadedmetadata'))
    await loading
    engine.dispose()
    audioElement.dispatchEvent(new Event('playing'))

    expect(source.closeCalls).toBe(1)
    expect(audioElement.src).toBe('')
    expect(playingEvents).toEqual([])
  })

  it('reuses an analyzed element for blob sources and tolerates malformed URLs', () => {
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('location', new URL('https://app.example/player'))
    const audioElement = new FakeAudioElement()
    const engine = new MediaElementAudioEngine(audioElement as unknown as HTMLAudioElement)

    engine.setCrossOrigin('anonymous')
    engine.createAnalyzer()
    engine.setCrossOrigin(null)

    expect(engine.needsFreshElement(new BlobAudioSource(new Blob(['audio'], { type: 'audio/wav' })))).toBe(false)
    expect(engine.needsFreshElement(new FakeAudioSource('https://cdn.example/track.mp3'))).toBe(true)
    expect(engine.needsFreshElement(new FakeAudioSource('http://[::1'))).toBe(false)
    engine.dispose()
  })
})
