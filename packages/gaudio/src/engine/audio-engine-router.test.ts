import type { AudioAnalyzer } from '../analysis/audio-analyzer'
import type { AudioEngine } from './audio-engine'
import type { AudioEngineAdapter } from './audio-engine-adapter'
import { describe, expect, it, vi } from 'vitest'
import { GAudioError } from '../errors/errors'
import { HttpAudioSource } from '../source/http-audio-source'
import { FakeAudioEngine } from '../test-support/fake-audio-engine'
import { AudioEngineRouter } from './audio-engine-router'

class FakeAdapter implements AudioEngineAdapter {
  createCalls = 0

  constructor(
    readonly protocol: 'hls' | 'dash',
    private readonly engine: FakeAudioEngine,
    private readonly supported = true,
  ) {}

  createEngine(): AudioEngine {
    this.createCalls += 1
    return this.engine
  }

  isSupported(): boolean {
    return this.supported
  }
}

class FakeAnalyzer {
  dispose(): void {}

  connect(): void {}

  getFrequencyData(): Uint8Array {
    return new Uint8Array()
  }

  getWaveformData(): Uint8Array {
    return new Uint8Array()
  }
}

class AnalyzerAudioEngine extends FakeAudioEngine {
  readonly analyzerFftSizes: Array<number | undefined> = []

  createAnalyzer(options: { fftSize?: number } = {}): AudioAnalyzer {
    this.analyzerFftSizes.push(options.fftSize)
    return new FakeAnalyzer() as unknown as AudioAnalyzer
  }
}

describe('audioEngineRouter', () => {
  it.each(['load', 'unload', 'dispose'] as const)('discards delayed adaptive engines after %s', async (action) => {
    const hlsEngine = new FakeAudioEngine()
    const mediaEngine = new FakeAudioEngine()
    let finishCreation!: (engine: AudioEngine) => void
    const creation = new Promise<AudioEngine>((resolve) => {
      finishCreation = resolve
    })
    const router = new AudioEngineRouter({
      adapters: [{ protocol: 'hls', isSupported: () => true, createEngine: () => creation }],
      mediaEngineFactory: () => mediaEngine,
    })
    const pending = router.load(new HttpAudioSource('/audio.m3u8'))
    if (action === 'load') {
      await router.load(new HttpAudioSource('/new.mp3'))
    }
    else {
      router[action]()
    }
    finishCreation(hlsEngine)
    await expect(pending).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    expect(hlsEngine.loadedSources).toHaveLength(0)
    expect(hlsEngine.disposeCalls).toBe(1)
    expect(mediaEngine.disposeCalls).toBe(0)
  })

  it('ignores old media errors while waiting for the replacement adapter', async () => {
    const mediaEngine = new FakeAudioEngine()
    const hlsEngine = new FakeAudioEngine()
    let finishCreation!: (engine: AudioEngine) => void
    const creation = new Promise<AudioEngine>((resolve) => {
      finishCreation = resolve
    })
    const router = new AudioEngineRouter({
      mediaEngineFactory: () => mediaEngine,
      adapters: [{ protocol: 'hls', isSupported: () => true, createEngine: () => creation }],
    })
    const onError = vi.fn()
    router.on('error', onError)
    await router.load(new HttpAudioSource('/first.mp3'))
    router.unload()
    const loading = router.load(new HttpAudioSource('/second.m3u8'))
    const failure = new GAudioError('ENGINE_ERROR', 'media failed')
    mediaEngine.emit('error', failure)
    finishCreation(hlsEngine)
    await loading
    expect(onError).not.toHaveBeenCalled()
    hlsEngine.emit('error', failure)
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
    router.dispose()
  })

  it('disposes incomplete engines on every retry until the deferred settings are valid', async () => {
    const engines: FakeAudioEngine[] = []
    const router = new AudioEngineRouter({
      mediaEngineFactory() {
        const engine = new FakeAudioEngine()
        vi.spyOn(engine, 'setPlaybackRate').mockImplementation((rate) => {
          if (rate > 16) {
            throw new RangeError('Unsupported playback rate')
          }
          engine.playbackRate = rate
        })
        engines.push(engine)
        return engine
      },
    })
    const source = new HttpAudioSource('/first.wav')
    router.setPlaybackRate(1000)
    router.setPreservesPitch(false)
    await expect(router.load(source)).rejects.toThrow('Unsupported playback rate')
    await expect(router.load(source)).rejects.toThrow('Unsupported playback rate')
    expect(engines.map(engine => engine.disposeCalls)).toEqual([1, 1])
    router.setPlaybackRate(1.5)
    await router.load(source)
    expect(router.getPlaybackRate()).toBe(1.5)
    expect(router.getPreservesPitch()).toBe(false)
    router.dispose()
  })

  it('restores the attached engine after a failed replacement and reports only routable formats', async () => {
    const mime = 'application/vnd.apple.mpegurl'
    const media = new FakeAudioEngine({ mimeTypeSupport: { [mime]: 'maybe' } })
    const router = new AudioEngineRouter({ mediaEngineFactory: () => media })
    const onPlaying = vi.fn()
    router.on('playing', onPlaying)
    expect(router.canPlayType(mime)).toBe('')
    await router.load(new HttpAudioSource('/first.mp3'))
    expect(router.canPlayType(mime)).toBe('')
    await expect(router.load(new HttpAudioSource('/missing.m3u8'))).rejects.toMatchObject({ code: 'ADAPTER_UNAVAILABLE' })
    media.emit('playing', undefined)
    expect(onPlaying).toHaveBeenCalledOnce()
    router.unload()
    await expect(router.load(new HttpAudioSource('/missing.m3u8'))).rejects.toMatchObject({ code: 'ADAPTER_UNAVAILABLE' })
    media.emit('playing', undefined)
    expect(onPlaying).toHaveBeenCalledOnce()
    router.dispose()
  })

  it('keeps the attached source usable when the replacement engine rejects the settings', async () => {
    const current = new FakeAudioEngine()
    const replacement = new FakeAudioEngine()
    vi.spyOn(replacement, 'setPreload').mockImplementation(() => {
      throw new Error('Invalid preload')
    })
    const router = new AudioEngineRouter({
      mediaEngineFactory: () => current,
      adapters: [new FakeAdapter('hls', replacement)],
    })
    await router.load(new HttpAudioSource('/current.wav'))
    await expect(router.load(new HttpAudioSource('/next.m3u8'))).rejects.toThrow('Invalid preload')
    expect(replacement.disposeCalls).toBe(1)
    expect(current.disposeCalls).toBe(0)
    const onPlaying = vi.fn()
    router.on('playing', onPlaying)
    current.emit('playing', undefined)
    expect(onPlaying).toHaveBeenCalledOnce()
    await router.play()
    expect(current.isPlaying).toBe(true)
    router.dispose()
  })

  it('passes the complete MIME string to native capability probing before loading', () => {
    const canPlayType = vi.fn(() => 'maybe')
    vi.stubGlobal('Audio', class { canPlayType = canPlayType })
    try {
      const player = new AudioEngineRouter()
      expect(player.canPlayType('audio/ogg; codecs="opus"')).toBe('maybe')
      expect(canPlayType).toHaveBeenCalledWith('audio/ogg; codecs="opus"')
    }
    finally {
      vi.unstubAllGlobals()
    }
  })
  it('routes adaptive and ordinary sources to matching engines', async () => {
    const mediaEngine = new FakeAudioEngine()
    const hlsEngine = new FakeAudioEngine()
    const dashEngine = new FakeAudioEngine()
    const hlsAdapter = new FakeAdapter('hls', hlsEngine)
    const dashAdapter = new FakeAdapter('dash', dashEngine)
    const router = new AudioEngineRouter({
      adapters: [hlsAdapter, dashAdapter],
      mediaEngineFactory: () => mediaEngine,
    })

    await router.load(new HttpAudioSource('/stream.m3u8'))
    expect(hlsAdapter.createCalls).toBe(1)
    expect(hlsEngine.loadedSources).toHaveLength(1)

    await router.load(new HttpAudioSource('/stream.mpd'))
    expect(dashAdapter.createCalls).toBe(1)
    expect(dashEngine.loadedSources).toHaveLength(1)

    await router.load(new HttpAudioSource('/episode.mp3'))
    expect(mediaEngine.loadedSources).toHaveLength(1)
  })

  it('transfers media settings before loading a replacement engine', async () => {
    const hlsEngine = new FakeAudioEngine()
    const dashEngine = new FakeAudioEngine()
    const router = new AudioEngineRouter({
      adapters: [new FakeAdapter('hls', hlsEngine), new FakeAdapter('dash', dashEngine)],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })

    router.setPreload('auto')
    router.setVolume(0.4)
    router.setMuted(true)
    router.setLoop(true)
    router.setPlaybackRate(1.5)
    router.setPreservesPitch(false)
    await router.load(new HttpAudioSource('/stream.m3u8'))
    await router.load(new HttpAudioSource('/stream.mpd'))

    expect(dashEngine.preload).toBe('auto')
    expect(dashEngine.volume).toBe(0.4)
    expect(dashEngine.muted).toBe(true)
    expect(dashEngine.looping).toBe(true)
    expect(dashEngine.playbackRate).toBe(1.5)
    expect(dashEngine.preservesPitch).toBe(false)
    expect(hlsEngine.disposeCalls).toBe(1)
  })

  it('transfers the last accepted playback rate after the active engine rejects a rate', async () => {
    const mediaEngine = new FakeAudioEngine()
    const hlsEngine = new FakeAudioEngine()
    const router = new AudioEngineRouter({
      mediaEngineFactory: () => mediaEngine,
      adapters: [new FakeAdapter('hls', hlsEngine)],
    })
    await router.load(new HttpAudioSource('/first.mp3'))
    router.setPlaybackRate(1.5)
    const unsupportedRate = new DOMException('Unsupported playback rate', 'NotSupportedError')
    vi.spyOn(mediaEngine, 'setPlaybackRate').mockImplementationOnce(() => {
      throw unsupportedRate
    })
    expect(() => router.setPlaybackRate(1000)).toThrow(unsupportedRate)

    await router.load(new HttpAudioSource('/next.m3u8'))
    expect(router.getPlaybackRate()).toBe(1.5)
    router.dispose()
  })

  it('fails clearly when a selected adapter is missing or unsupported', async () => {
    const missingRouter = new AudioEngineRouter({
      adapters: [],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })
    const unsupportedRouter = new AudioEngineRouter({
      adapters: [new FakeAdapter('dash', new FakeAudioEngine(), false)],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })

    await expect(missingRouter.load(new HttpAudioSource('/stream.m3u8'))).rejects.toMatchObject({
      code: 'ADAPTER_UNAVAILABLE',
    })
    await expect(unsupportedRouter.load(new HttpAudioSource('/stream.mpd'))).rejects.toMatchObject({
      code: 'PROTOCOL_UNSUPPORTED',
    })
  })

  it('rejects duplicate protocols and concurrent adapter ownership', async () => {
    const sharedAdapter = new FakeAdapter('hls', new FakeAudioEngine())

    expect(() => new AudioEngineRouter({
      adapters: [sharedAdapter, new FakeAdapter('hls', new FakeAudioEngine())],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })).toThrow(TypeError)

    const firstRouter = new AudioEngineRouter({
      adapters: [sharedAdapter],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })
    expect(() => new AudioEngineRouter({
      adapters: [sharedAdapter],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })).toThrow(TypeError)

    firstRouter.dispose()

    expect(() => new AudioEngineRouter({
      adapters: [sharedAdapter],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })).not.toThrow()
  })

  it('forwards only events from the active engine', async () => {
    const hlsEngine = new FakeAudioEngine()
    const dashEngine = new FakeAudioEngine()
    const router = new AudioEngineRouter({
      adapters: [new FakeAdapter('hls', hlsEngine), new FakeAdapter('dash', dashEngine)],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })
    const durations: number[] = []
    router.on('durationchange', ({ duration }) => durations.push(duration))

    await router.load(new HttpAudioSource('/stream.m3u8'))
    hlsEngine.emit('durationchange', { duration: 10 })
    await router.load(new HttpAudioSource('/stream.mpd'))
    hlsEngine.emit('durationchange', { duration: 20 })
    dashEngine.emit('durationchange', { duration: 30 })

    expect(durations).toEqual([10, 30])
  })

  it('creates analyzers from the active routed engine', async () => {
    const mediaEngine = new AnalyzerAudioEngine()
    const hlsEngine = new AnalyzerAudioEngine()
    const router = new AudioEngineRouter({
      adapters: [new FakeAdapter('hls', hlsEngine)],
      mediaEngineFactory: () => mediaEngine,
    })

    expect(router.createAnalyzer({ fftSize: 512 })).toBeUndefined()

    await router.load(new HttpAudioSource('/episode.mp3'))
    expect(router.createAnalyzer({ fftSize: 1024 })).toBeDefined()
    await router.load(new HttpAudioSource('/stream.m3u8'))
    expect(router.createAnalyzer({ fftSize: 2048 })).toBeDefined()

    expect(mediaEngine.analyzerFftSizes).toEqual([1024])
    expect(hlsEngine.analyzerFftSizes).toEqual([2048])
  })

  it('forwards adaptive quality controls to the active routed engine', async () => {
    const hlsEngine = new FakeAudioEngine()
    hlsEngine.activeAdaptivePlayback = { protocol: 'hls', implementation: 'hls.js' }
    hlsEngine.adaptiveVariants.push({ id: '128k', bitrate: 128_000 })
    const router = new AudioEngineRouter({
      adapters: [new FakeAdapter('hls', hlsEngine)],
      mediaEngineFactory: () => new FakeAudioEngine(),
    })

    expect(router.getAdaptiveVariants()).toEqual([])
    expect(router.getAdaptiveQualitySelection()).toBe('auto')
    expect(router.getActiveAdaptivePlayback()).toBeUndefined()

    await router.load(new HttpAudioSource('/stream.m3u8'))
    await router.setAdaptiveQuality('128k')

    expect(router.getActiveAdaptivePlayback()).toEqual({ protocol: 'hls', implementation: 'hls.js' })
    expect(router.getAdaptiveVariants()).toEqual([{ id: '128k', bitrate: 128_000 }])
    expect(router.getAdaptiveQualitySelection()).toBe('128k')
  })
})
