import type { AudioAnalyzer } from '../analysis/audio-analyzer'
import type { AudioEngine } from '../engine/audio-engine'
import type { AudioEngineAdapter } from '../engine/audio-engine-adapter'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GAudioError } from '../errors/errors'
import { FakeAudioEngine } from '../test-support/fake-audio-engine'
import { AudioPlayer } from './audio-player'

class FakeHlsAdapter implements AudioEngineAdapter {
  readonly protocol = 'hls'
  createCalls = 0

  constructor(private readonly engine: AudioEngine) {}

  createEngine(): AudioEngine {
    this.createCalls += 1
    return this.engine
  }

  isSupported(): boolean {
    return true
  }
}

class FakeDashAdapter implements AudioEngineAdapter {
  readonly protocol = 'dash'
  createCalls = 0

  constructor(private readonly engine: AudioEngine) {}

  createEngine(): AudioEngine {
    this.createCalls += 1
    return this.engine
  }

  isSupported(): boolean {
    return true
  }
}

class FakeAnalyzer {
  disposeCalls = 0

  connect(): void {}

  getFrequencyData(): Uint8Array {
    return new Uint8Array()
  }

  getWaveformData(): Uint8Array {
    return new Uint8Array()
  }

  dispose(): void {
    this.disposeCalls += 1
  }
}

class AnalyzerAudioEngine extends FakeAudioEngine {
  readonly analyzers: FakeAnalyzer[] = []
  readonly analyzerFftSizes: Array<number | undefined> = []

  createAnalyzer(options: { fftSize?: number } = {}): AudioAnalyzer {
    const analyzer = new FakeAnalyzer()
    this.analyzers.push(analyzer)
    this.analyzerFftSizes.push(options.fftSize)
    return analyzer as unknown as AudioAnalyzer
  }
}

class FakeMediaMetadata implements MediaMetadata {
  album: string
  artist: string
  artwork: MediaImage[]
  title: string

  constructor(init: MediaMetadataInit = {}) {
    this.album = init.album ?? ''
    this.artist = init.artist ?? ''
    this.artwork = init.artwork ? [...init.artwork] : []
    this.title = init.title ?? ''
  }
}

class FakeMediaSession implements MediaSession {
  metadata: MediaMetadata | null = null
  playbackState: MediaSessionPlaybackState = 'none'
  readonly actionHandlers = new Map<MediaSessionAction, MediaSessionActionHandler>()
  positionState?: MediaPositionState

  setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null): void {
    if (handler) {
      this.actionHandlers.set(action, handler)
      return
    }

    this.actionHandlers.delete(action)
  }

  async setCameraActive(): Promise<void> {}

  async setMicrophoneActive(): Promise<void> {}

  setPositionState(state?: MediaPositionState): void {
    this.positionState = state
  }

  runAction(action: MediaSessionAction, details: Partial<MediaSessionActionDetails> = {}): void {
    this.actionHandlers.get(action)?.({
      action,
      ...details,
    })
  }
}

async function waitForMediaSessionAction(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('audioPlayer', () => {
  it('applies media options and exposes engine capabilities', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({
      preload: 'auto',
      autoplay: true,
      muted: true,
      loop: true,
      volume: 0.6,
      playbackRate: 1.5,
      preservesPitch: false,
    }, engine)

    expect(player.getPreload()).toBe('auto')
    expect(player.getAutoplay()).toBe(true)
    expect(player.getVolume()).toBe(0.6)
    expect(player.isMuted()).toBe(true)
    expect(player.isLooping()).toBe(true)
    expect(player.getPlaybackRate()).toBe(1.5)
    expect(player.getPreservesPitch()).toBe(false)
    expect(player.getBufferedRanges()).toEqual([{ start: 0, end: 30 }])
    expect(player.getSeekableRanges()).toEqual([{ start: 0, end: 120 }])
    expect(player.getPlayedRanges()).toEqual([{ start: 5, end: 25 }])
    expect(player.canPlayType('audio/mpeg')).toBe('probably')
  })

  it('updates autoplay and pitch preservation at runtime', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    player.setAutoplay(true)
    player.setPreservesPitch(false)

    expect(player.getAutoplay()).toBe(true)
    expect(player.getPreservesPitch()).toBe(false)
  })

  it('creates a configured analyzer after a source loads', async () => {
    const engine = new AnalyzerAudioEngine()
    const player = new AudioPlayer({
      source: 'https://example.com/audio.mp3',
      analyzer: {
        fftSize: 1024,
      },
    }, engine)

    expect(player.getAnalyzer()).toBeUndefined()

    await player.load()

    expect(player.getAnalyzer()).toBe(engine.analyzers[0])
    expect(engine.analyzerFftSizes).toEqual([1024])
  })

  it('uses the default analyzer configuration for boolean analyzer options', async () => {
    const engine = new AnalyzerAudioEngine()
    const player = new AudioPlayer({
      source: 'https://example.com/audio.mp3',
      analyzer: true,
    }, engine)

    await player.load()

    expect(player.getAnalyzer()).toBe(engine.analyzers[0])
    expect(engine.analyzerFftSizes).toEqual([2048])
  })

  it('supports custom analyzer factories for injected engines', async () => {
    const engine = new FakeAudioEngine()
    const analyzer = new FakeAnalyzer()
    const player = new AudioPlayer({
      source: 'https://example.com/audio.mp3',
      analyzer: {
        fftSize: 512,
        createAnalyzer: (context) => {
          expect(context.engine).toBe(engine)
          expect(context.fftSize).toBe(512)
          return analyzer as unknown as AudioAnalyzer
        },
      },
    }, engine)

    await player.load()

    expect(player.getAnalyzer()).toBe(analyzer)
  })

  it('releases player analyzers when sources change or the player is disposed', async () => {
    const engine = new AnalyzerAudioEngine()
    const player = new AudioPlayer({
      source: 'https://example.com/first.mp3',
      analyzer: true,
    }, engine)

    await player.load()
    const firstAnalyzer = engine.analyzers[0]

    player.setSource('https://example.com/second.mp3')

    expect(firstAnalyzer.disposeCalls).toBe(1)
    expect(player.getAnalyzer()).toBeUndefined()

    await player.load()
    const secondAnalyzer = engine.analyzers[1]
    player.dispose()

    expect(secondAnalyzer.disposeCalls).toBe(1)
  })

  it('does not create analyzer when analyzer options are disabled', async () => {
    const engine = new AnalyzerAudioEngine()
    const player = new AudioPlayer({
      source: 'https://example.com/audio.mp3',
      analyzer: {
        enabled: false,
      },
    }, engine)

    await player.load()

    expect(player.getAnalyzer()).toBeUndefined()
    expect(engine.analyzers).toHaveLength(0)
  })

  it('publishes Media Session metadata, playback state, and position when enabled', async () => {
    const mediaSession = new FakeMediaSession()
    vi.stubGlobal('navigator', { mediaSession })
    vi.stubGlobal('MediaMetadata', FakeMediaMetadata)
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({
      source: 'https://example.com/audio.mp3',
      mediaSession: {
        metadata: {
          title: 'Episode 1',
          artist: 'GAudio',
          album: 'Browser Integration',
          artwork: [
            { src: 'https://example.com/cover.png', sizes: '512x512', type: 'image/png' },
          ],
        },
      },
    }, engine)

    expect(player.getMediaSessionMetadata()).toMatchObject({
      title: 'Episode 1',
      artist: 'GAudio',
      album: 'Browser Integration',
    })
    expect(mediaSession.metadata).toMatchObject({
      title: 'Episode 1',
      artist: 'GAudio',
      album: 'Browser Integration',
      artwork: [
        { src: 'https://example.com/cover.png', sizes: '512x512', type: 'image/png' },
      ],
    })
    expect(mediaSession.playbackState).toBe('none')

    await player.load()

    expect(mediaSession.playbackState).toBe('paused')
    expect(mediaSession.positionState).toEqual({
      duration: 120,
      playbackRate: 1,
      position: 0,
    })

    engine.currentTime = 25
    engine.emit('timeupdate', { currentTime: 25, duration: 120 })
    engine.emit('playing', undefined)

    expect(mediaSession.playbackState).toBe('playing')
    expect(mediaSession.positionState).toEqual({
      duration: 120,
      playbackRate: 1,
      position: 25,
    })

    engine.emit('pause', undefined)
    player.dispose()

    expect(mediaSession.playbackState).toBe('none')
    expect(mediaSession.metadata).toBeNull()
    expect(mediaSession.actionHandlers.size).toBe(0)
  })

  it('clears system position for an empty playlist and a new track of unknown duration', async () => {
    const session = new FakeMediaSession()
    vi.stubGlobal('navigator', { mediaSession: session })
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: '/episode', mediaSession: true }, engine)
    await player.load()
    await player.seek(2)
    expect(session.positionState).toMatchObject({ position: 2 })
    player.setPlaylist([])
    expect(session.positionState).toBeUndefined()
    player.setSource('/next')
    await player.load()
    expect(session.positionState).toBeDefined()
    engine.duration = Number.POSITIVE_INFINITY
    engine.emit('durationchange', { duration: engine.duration })
    expect(session.positionState).toBeUndefined()
    player.dispose()
  })

  it('keeps system controls attached to the player that took ownership', async () => {
    const mediaSession = new FakeMediaSession()
    vi.stubGlobal('navigator', { mediaSession })
    vi.stubGlobal('MediaMetadata', FakeMediaMetadata)
    const first = new AudioPlayer({ mediaSession: true }, new FakeAudioEngine())
    const engine = new FakeAudioEngine()
    const second = new AudioPlayer({ mediaSession: { metadata: { title: 'Second' } }, source: '/second' }, engine)
    await second.play()
    engine.emit('playing', undefined)
    first.setMediaSessionMetadata({ title: 'Old title' })
    first.dispose()
    expect(() => first.setMediaSessionMetadata({ title: 'Disposed' })).toThrow(/disposed/)
    expect(mediaSession.metadata?.title).toBe('Second')
    expect(mediaSession.playbackState).toBe('playing')
    mediaSession.actionHandlers.get('pause')?.({ action: 'pause' })
    expect(engine.isPaused()).toBe(true)
    second.dispose()
    expect(mediaSession.actionHandlers.size).toBe(0)
  })

  it('updates Media Session metadata from playlist tracks and default metadata', async () => {
    const mediaSession = new FakeMediaSession()
    vi.stubGlobal('navigator', { mediaSession })
    vi.stubGlobal('MediaMetadata', FakeMediaMetadata)
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({
      mediaSession: {
        metadata: {
          title: 'Default title',
          artist: 'Default artist',
        },
      },
    }, engine)

    player.setPlaylist([
      {
        source: 'https://example.com/first.mp3',
        metadata: {
          title: 'First track',
          artist: 'GAudio',
        },
      },
      {
        source: 'https://example.com/second.mp3',
        metadata: {
          title: 'Second track',
          artist: 'GAudio',
        },
      },
    ])

    expect(mediaSession.metadata).toMatchObject({ title: 'First track' })

    await player.next()

    expect(mediaSession.metadata).toMatchObject({ title: 'Second track' })

    player.setPlaylist([])

    expect(mediaSession.metadata).toMatchObject({ title: 'Default title' })

    player.setMediaSessionMetadata({
      title: 'Direct source title',
      artist: 'Direct source artist',
    })

    expect(mediaSession.metadata).toMatchObject({ title: 'Direct source title' })
  })

  it('handles Media Session system media actions through the player API', async () => {
    const mediaSession = new FakeMediaSession()
    vi.stubGlobal('navigator', { mediaSession })
    vi.stubGlobal('MediaMetadata', FakeMediaMetadata)
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({
      mediaSession: {
        seekOffset: 15,
      },
    }, engine)

    player.setPlaylist([
      { source: 'https://example.com/first.mp3' },
      { source: 'https://example.com/second.mp3' },
    ])
    await player.load()

    mediaSession.runAction('play')
    await waitForMediaSessionAction()

    expect(engine.playCalls).toBe(1)

    mediaSession.runAction('pause')

    expect(engine.isPlaying).toBe(false)

    engine.currentTime = 20
    mediaSession.runAction('seekforward')
    await waitForMediaSessionAction()

    expect(engine.currentTime).toBe(35)

    mediaSession.runAction('seekbackward', { seekOffset: 50 })
    await waitForMediaSessionAction()

    expect(engine.currentTime).toBe(0)

    mediaSession.runAction('seekto', { seekTime: 44, fastSeek: true })
    await waitForMediaSessionAction()

    expect(engine.fastSeekCalls).toEqual([44])
    expect(engine.currentTime).toBe(44)

    mediaSession.runAction('nexttrack')
    await waitForMediaSessionAction()

    expect(player.getPlaylistIndex()).toBe(1)
    expect(engine.playCalls).toBe(2)

    mediaSession.runAction('previoustrack')
    await waitForMediaSessionAction()

    expect(player.getPlaylistIndex()).toBe(0)
    expect(engine.playCalls).toBe(3)
  })

  it('disables engine-native autoplay so player orchestration remains observable', () => {
    const engine = new FakeAudioEngine()
    engine.setAutoplay(true)

    const player = new AudioPlayer({ autoplay: true }, engine)

    expect(player.getAutoplay()).toBe(true)
    expect(engine.getAutoplay()).toBe(false)
  })

  it('fast seeks through the engine', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    await player.fastSeek(24)

    expect(engine.fastSeekCalls).toEqual([24])
    expect(player.getCurrentTime()).toBe(24)
  })

  it('loads a URL source and reports ready state', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3' }, engine)
    const states: string[] = []

    player.on('statechange', (state) => {
      states.push(state)
    })

    await player.load()

    expect(engine.loadedSources).toHaveLength(1)
    expect(player.getState()).toBe('ready')
    expect(states).toEqual(['loading', 'ready'])
  })

  it('routes source descriptions through registered adapters', async () => {
    const engine = new FakeAudioEngine()
    const adapter = new FakeHlsAdapter(engine)
    const player = new AudioPlayer({ adapters: [adapter] })

    player.setSource({
      url: 'https://example.com/stream?id=1',
      protocol: 'hls',
    })
    await player.load()

    expect(adapter.createCalls).toBe(1)
    expect(engine.loadedSources[0]).toMatchObject({
      url: 'https://example.com/stream?id=1',
      protocol: 'hls',
    })
  })

  it('switches between HLS and DASH sources through the registered adapters', async () => {
    const hlsEngine = new FakeAudioEngine()
    const dashEngine = new FakeAudioEngine()
    const hlsAdapter = new FakeHlsAdapter(hlsEngine)
    const dashAdapter = new FakeDashAdapter(dashEngine)
    const player = new AudioPlayer({ adapters: [hlsAdapter, dashAdapter] })

    player.setSource({ url: 'https://example.com/audio.m3u8', protocol: 'hls' })
    await player.load()
    player.setSource({ url: 'https://example.com/audio.mpd', protocol: 'dash' })
    await player.load()

    expect(hlsAdapter.createCalls).toBe(1)
    expect(dashAdapter.createCalls).toBe(1)
    expect(hlsEngine.loadedSources).toHaveLength(1)
    expect(dashEngine.loadedSources).toHaveLength(1)
    expect(hlsEngine.isUnloaded).toBe(true)
    expect(hlsEngine.disposeCalls).toBe(1)
    expect(player.getState()).toBe('ready')
  })

  it('rejects adapters combined with an explicit custom engine', () => {
    const engine = new FakeAudioEngine()
    const adapter = new FakeHlsAdapter(new FakeAudioEngine())

    expect(() => new AudioPlayer({ adapters: [adapter] }, engine)).toThrow(TypeError)
  })

  it('releases adapter ownership when player construction fails', () => {
    const adapter = new FakeHlsAdapter(new FakeAudioEngine())

    expect(() => new AudioPlayer({ adapters: [adapter], volume: 2 })).toThrow(RangeError)

    const player = new AudioPlayer({ adapters: [adapter] })
    player.dispose()
  })

  it('forwards adaptive events and uses the error event for fatal state changes', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    const implementations: string[] = []
    const streamErrors: boolean[] = []

    player.on('adaptivechange', ({ implementation }) => implementations.push(implementation))
    player.on('streamerror', ({ isFatal }) => streamErrors.push(isFatal))

    engine.emit('adaptivechange', { protocol: 'hls', implementation: 'hls.js' })
    engine.emit('streamerror', {
      protocol: 'hls',
      implementation: 'hls.js',
      category: 'segment',
      isFatal: true,
    })

    expect(player.getState()).toBe('idle')

    engine.emit('error', new GAudioError('SEGMENT_ERROR', 'Segment loading failed'))

    expect(implementations).toEqual(['hls.js'])
    expect(streamErrors).toEqual([true])
    expect(player.getState()).toBe('error')
  })

  it('starts playback after loading when autoplay is enabled', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3', autoplay: true }, engine)

    await player.load()

    expect(engine.loadedSources).toHaveLength(1)
    expect(engine.playCalls).toBe(1)
  })

  it.each([false, true])('applies autoplay changes to the next load when this load started with %s', async (shouldAutoplay) => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: '/song', autoplay: shouldAutoplay }, engine)
    const loading = player.load()
    player.setAutoplay(!shouldAutoplay)
    await loading
    expect(engine.playCalls).toBe(shouldAutoplay ? 1 : 0)

    player.setSource('/next')
    await player.load()
    expect(engine.playCalls).toBe(1)
    player.dispose()
  })

  it('preserves pending playback intent when switching audio tracks before the first load finishes', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ autoplay: true }, engine)
    player.setPlaylist([{ source: '/episode', audioTracks: [{ id: 'en', source: '/en' }, { id: 'fr', source: '/fr' }] }])
    const firstLoad = player.load()
    player.setAutoplay(false)
    const switching = player.selectAudioTrack('fr')

    await expect(firstLoad).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    await switching
    expect(player.getSource()?.url).toBe('/fr')
    expect(engine.playCalls).toBe(1)
    player.dispose()
  })

  it('does not duplicate playback when play loads with autoplay enabled', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3', autoplay: true }, engine)

    await player.play()

    expect(engine.loadedSources).toHaveLength(1)
    expect(engine.playCalls).toBe(1)
  })

  it('publishes one error when play both emits the error and rejects', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: '/song' }, engine)
    await player.load()
    const failure = new GAudioError('ENGINE_ERROR', 'Playback failed')
    vi.spyOn(engine, 'play').mockImplementation(async () => {
      engine.emit('error', failure)
      throw failure
    })
    const onError = vi.fn()
    player.on('error', onError)
    await expect(player.play()).rejects.toBe(failure)
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
    player.dispose()
  })

  it('keeps the loaded source available after autoplay is blocked', async () => {
    const engine = new FakeAudioEngine()
    engine.playError = new GAudioError('PLAYBACK_BLOCKED', 'Browser blocked audio playback')
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3', autoplay: true }, engine)
    const errors: GAudioError[] = []
    player.on('error', error => errors.push(error))

    await expect(player.load()).rejects.toMatchObject({ code: 'PLAYBACK_BLOCKED' })
    expect(player.getState()).toBe('error')
    expect(errors).toHaveLength(1)

    engine.playError = undefined
    await player.play()

    expect(engine.loadedSources).toHaveLength(1)
    expect(engine.playCalls).toBe(2)
  })

  it('rejects invalid numeric controls before mutating the engine', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    expect(() => player.setVolume(Number.NaN)).toThrow(RangeError)
    expect(() => player.setVolume(1.1)).toThrow(RangeError)
    expect(() => player.setPlaybackRate(0)).toThrow(RangeError)
    await expect(player.seek(-1)).rejects.toThrow(RangeError)
    await expect(player.fastSeek(Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError)

    expect(engine.volume).toBe(1)
    expect(engine.playbackRate).toBe(1)
    expect(player.getCurrentTime()).toBe(0)
    expect(engine.fastSeekCalls).toEqual([])
  })

  it('uses engine lifecycle events as the playback state source', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3' }, engine)

    await player.load()
    await player.play()
    expect(player.getState()).toBe('ready')

    engine.emit('playing', undefined)
    expect(player.getState()).toBe('playing')

    engine.emit('waiting', undefined)
    expect(player.getState()).toBe('buffering')

    engine.emit('playing', undefined)
    expect(player.getState()).toBe('playing')

    engine.emit('pause', undefined)
    expect(player.getState()).toBe('paused')
  })

  it('forwards typed lifecycle events', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    const receivedEvents: string[] = []

    player.on('seeking', ({ currentTime }) => receivedEvents.push(`seeking:${currentTime}`))
    player.on('volumechange', ({ volume, isMuted }) => receivedEvents.push(`volume:${volume}:${isMuted}`))
    player.on('ratechange', ({ playbackRate }) => receivedEvents.push(`rate:${playbackRate}`))

    engine.emit('seeking', { currentTime: 12, duration: 120 })
    engine.emit('volumechange', { volume: 0.5, isMuted: true })
    engine.emit('ratechange', { playbackRate: 1.25 })

    expect(receivedEvents).toEqual(['seeking:12', 'volume:0.5:true', 'rate:1.25'])
  })

  it('returns the current source object', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3' }, engine)

    expect(player.getSource()).toMatchObject({
      url: 'https://example.com/audio.mp3',
      kind: 'url',
    })

    player.setSource({
      url: 'https://example.com/stream.m3u8',
      protocol: 'hls',
    })

    expect(player.getSource()).toMatchObject({
      url: 'https://example.com/stream.m3u8',
      protocol: 'hls',
    })
  })

  it('reports adapter MIME support before an adaptive source is loaded', () => {
    const hlsAdapter = new FakeHlsAdapter(new FakeAudioEngine())
    const dashAdapter = new FakeDashAdapter(new FakeAudioEngine())
    const player = new AudioPlayer({ adapters: [hlsAdapter, dashAdapter] })

    expect(player.canPlayType('application/vnd.apple.mpegurl')).toBe('probably')
    expect(player.canPlayType('application/dash+xml')).toBe('probably')
    expect(player.canPlayType('audio/unknown')).toBe('')
  })

  it('exposes active adaptive playback and unified quality selection', async () => {
    const engine = new FakeAudioEngine()
    engine.activeAdaptivePlayback = { protocol: 'hls', implementation: 'hls.js' }
    engine.adaptiveVariants.push(
      { id: 'low', bitrate: 64_000, codecs: 'mp4a.40.2' },
      { id: 'high', bitrate: 192_000, codecs: 'mp4a.40.2' },
    )
    const player = new AudioPlayer({}, engine)

    expect(player.getActiveAdaptivePlayback()).toEqual({ protocol: 'hls', implementation: 'hls.js' })
    expect(player.getAdaptiveVariants()).toEqual([
      { id: 'low', bitrate: 64_000, codecs: 'mp4a.40.2' },
      { id: 'high', bitrate: 192_000, codecs: 'mp4a.40.2' },
    ])
    expect(player.getAdaptiveQualitySelection()).toBe('auto')

    await player.setAdaptiveQuality('high')

    expect(player.getAdaptiveQualitySelection()).toBe('high')
  })

  it('supports one-time player event listeners', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    const states: string[] = []

    player.once('statechange', state => states.push(state))

    engine.emit('playing', undefined)
    engine.emit('pause', undefined)

    expect(states).toEqual(['playing'])
  })

  it('removes player listeners by event name or all at once', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    const states: string[] = []
    const playEvents: string[] = []

    player.on('statechange', state => states.push(state))
    player.on('play', () => playEvents.push('play'))

    player.removeAllListeners('statechange')
    engine.emit('playing', undefined)
    engine.emit('play', undefined)

    expect(states).toEqual([])
    expect(playEvents).toEqual(['play'])

    player.removeAllListeners()
    engine.emit('play', undefined)

    expect(playEvents).toEqual(['play'])
  })

  it('stops at ready without loading the source again', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3' }, engine)

    await player.load()
    engine.emit('playing', undefined)
    player.stop()
    await player.play()

    expect(player.getState()).toBe('ready')
    expect(engine.loadedSources).toHaveLength(1)
  })

  it('remains idle when stopped before a source is loaded', () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3' }, engine)

    player.stop()

    expect(player.getState()).toBe('idle')
  })

  it('unloads the active engine when the source changes', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: 'https://example.com/first.mp3' }, engine)

    await player.load()
    player.setSource('https://example.com/second.mp3')

    expect(engine.isUnloaded).toBe(true)
    expect(player.getState()).toBe('idle')
  })

  it('throws a typed error when no source is available', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    await expect(player.load()).rejects.toMatchObject({
      code: 'SOURCE_UNAVAILABLE',
    })
    expect(player.getState()).toBe('error')
  })

  it('does not publish aborted loads as player errors', async () => {
    class AbortingEngine extends FakeAudioEngine {
      override async load(): Promise<void> {
        throw new GAudioError('LOAD_ABORTED', 'Superseded by a newer source')
      }
    }

    const engine = new AbortingEngine()
    const player = new AudioPlayer({ source: 'https://example.com/audio.mp3' }, engine)
    const errors: GAudioError[] = []
    player.on('error', error => errors.push(error))

    await expect(player.load()).rejects.toMatchObject({ code: 'LOAD_ABORTED' })

    expect(errors).toEqual([])
    expect(player.getState()).toBe('idle')
  })

  it('selects playlist tracks with next and previous', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    player.setPlaylist([
      { source: 'https://example.com/first.mp3' },
      { source: 'https://example.com/second.mp3' },
      { source: 'https://example.com/third.mp3' },
    ])

    expect(player.getPlaylistIndex()).toBe(0)
    expect(player.getSource()).toMatchObject({ url: 'https://example.com/first.mp3' })

    await player.load()
    await player.next()
    await player.previous()

    expect(player.getPlaylist().map(track => track.source)).toEqual([
      'https://example.com/first.mp3',
      'https://example.com/second.mp3',
      'https://example.com/third.mp3',
    ])
    expect(engine.loadedSources.map(source => source.url)).toEqual([
      'https://example.com/first.mp3',
      'https://example.com/second.mp3',
      'https://example.com/first.mp3',
    ])
    expect(player.getPlaylistIndex()).toBe(0)
  })

  it.each([
    { autoAdvance: false, repeatMode: 'all', startIndex: 1, expectedIndex: 1, playCalls: 0 },
    { autoAdvance: true, repeatMode: 'one', startIndex: 1, expectedIndex: 1, playCalls: 1 },
    { autoAdvance: true, repeatMode: 'all', startIndex: 1, expectedIndex: 0, playCalls: 1 },
    { autoAdvance: true, repeatMode: 'off', startIndex: 1, expectedIndex: 1, playCalls: 0 },
  ] as const)('applies end-of-track policy $autoAdvance / $repeatMode', async (settings) => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    player.setPlaylist([{ source: '/a' }, { source: '/b' }], settings)
    await player.load()
    engine.emit('ended', undefined)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(player.getPlaylistIndex()).toBe(settings.expectedIndex)
    expect(engine.playCalls).toBe(settings.playCalls)
    player.dispose()
  })

  it('keeps a stopped in-flight load observable until it is ready', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: '/slow', autoplay: true }, engine)
    const states: string[] = []
    player.on('statechange', state => states.push(state))
    const loading = player.load()
    player.stop()
    expect(player.getState()).toBe('loading')
    await loading
    expect(states).toEqual(['loading', 'ready'])
    expect(engine.playCalls).toBe(0)
  })

  it('lets a playing peer reclaim system controls after another player leaves', async () => {
    const session = new FakeMediaSession()
    vi.stubGlobal('navigator', { mediaSession: session })
    vi.stubGlobal('MediaMetadata', FakeMediaMetadata)
    const firstEngine = new FakeAudioEngine()
    const first = new AudioPlayer({ source: '/a', mediaSession: { metadata: { title: 'A' } } }, firstEngine)
    await first.play()
    firstEngine.emit('playing', undefined)
    const secondEngine = new FakeAudioEngine()
    const second = new AudioPlayer({ source: '/b', mediaSession: { metadata: { title: 'B' } } }, secondEngine)
    expect(session.metadata?.title).toBe('A')
    expect(session.playbackState).toBe('playing')
    await second.play()
    secondEngine.emit('playing', undefined)
    expect(session.metadata?.title).toBe('B')
    firstEngine.emit('pause', undefined)
    expect(session.playbackState).toBe('playing')
    second.dispose()
    firstEngine.emit('playing', undefined)
    expect(session.metadata?.title).toBe('A')
    expect(session.actionHandlers.has('play')).toBe(true)
    first.dispose()
  })

  it('continues with the next playlist track after playback ends', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    player.setPlaylist([
      { source: 'https://example.com/first.mp3' },
      { source: 'https://example.com/second.mp3' },
    ])

    await player.load()
    engine.emit('ended', undefined)
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(player.getPlaylistIndex()).toBe(1)
    expect(engine.loadedSources.map(source => source.url)).toEqual([
      'https://example.com/first.mp3',
      'https://example.com/second.mp3',
    ])
    expect(engine.playCalls).toBe(1)
  })

  it('loads a playlist fallback source when the primary source fails', async () => {
    class FallbackAudioEngine extends FakeAudioEngine {
      override async load(source: Parameters<FakeAudioEngine['load']>[0]): Promise<void> {
        await super.load(source)

        if (source.url === 'https://example.com/primary.mp3') {
          const error = new GAudioError('NETWORK_ERROR', 'Primary source failed')
          this.emit('error', error)
          throw error
        }
      }
    }

    const engine = new FallbackAudioEngine()
    const player = new AudioPlayer({}, engine)
    const errors: GAudioError[] = []

    player.on('error', error => errors.push(error))
    player.setPlaylist([
      {
        source: 'https://example.com/primary.mp3',
        fallbackSources: ['https://example.com/fallback.mp3'],
      },
    ])

    await player.load()

    expect(engine.loadedSources.map(source => source.url)).toEqual([
      'https://example.com/primary.mp3',
      'https://example.com/fallback.mp3',
    ])
    expect(player.getSource()).toMatchObject({ url: 'https://example.com/fallback.mp3' })
    expect(player.getPlaylistIndex()).toBe(0)
    expect(errors).toEqual([])
  })

  it('reports one terminal error after all candidates fail and reloads on play', async () => {
    const engine = new FakeAudioEngine()
    const failure = new GAudioError('NETWORK_ERROR', 'Source is offline')
    const load = vi.spyOn(engine, 'load').mockImplementation(async () => {
      engine.emit('error', failure)
      throw failure
    })
    const player = new AudioPlayer({}, engine)
    const errors = vi.fn()
    const states: string[] = []
    player.on('error', errors)
    player.on('statechange', state => states.push(state))
    player.setPlaylist([{ source: '/primary', fallbackSources: ['/backup'] }])
    await expect(player.load()).rejects.toBe(failure)
    expect(errors).toHaveBeenCalledTimes(1)
    expect(states).toEqual(['loading', 'error'])
    expect(load).toHaveBeenCalledTimes(2)

    load.mockResolvedValueOnce(undefined)
    await player.play()
    expect(load).toHaveBeenCalledTimes(3)
    expect(engine.playCalls).toBe(1)
  })

  it('cancels the pending position restore when stopped during a track switch', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    player.setPlaylist([{ source: '/first', audioTracks: [{ id: 'a', source: '/a' }, { id: 'b', source: '/b' }] }])
    await player.play()
    await player.seek(5)
    const switching = player.selectAudioTrack('b')
    player.stop()
    await switching
    expect(player.getCurrentTime()).toBe(0)
    expect(player.isPaused()).toBe(true)
    player.dispose()
  })

  it.each(['seek', 'fastSeek'] as const)('honors a newer %s on the replacement audio track before resuming', async (method) => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    player.setPlaylist([{ source: '/first', audioTracks: [{ id: 'a', source: '/a' }, { id: 'b', source: '/b' }] }])
    await player.play()
    await player.seek(2)
    let finishLoad!: () => void
    vi.spyOn(engine, 'load').mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishLoad = resolve
    }))
    const seek = vi.spyOn(engine, method)
    const play = vi.spyOn(engine, 'play')
    const switching = player.selectAudioTrack('b')
    await Promise.resolve()
    const superseded = expect(player.seek(4)).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    const latest = player[method](7)
    expect(seek).not.toHaveBeenCalled()
    finishLoad()
    await Promise.all([switching, superseded, latest])
    expect(seek).toHaveBeenCalledExactlyOnceWith(7)
    expect(seek.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0])
    expect(player.getCurrentTime()).toBe(7)
    player.dispose()
  })

  it('applies a user seek issued while the old position is being restored', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    player.setPlaylist([{ source: '/first', audioTracks: [{ id: 'alternate', source: '/alternate' }] }])
    await player.play()
    await player.seek(3)
    let rejectRestore!: (reason: Error) => void
    // AI modified: the restore can fail after a listener has already requested a different position.
    const restore = vi.spyOn(engine, 'seek').mockImplementationOnce(() => new Promise<void>((_, reject) => {
      rejectRestore = reject
    }))
    const switching = player.selectAudioTrack('alternate')
    await vi.waitFor(() => expect(restore).toHaveBeenCalledWith(3))
    const seeking = player.fastSeek(7)
    rejectRestore(new Error('Seek interrupted'))
    await Promise.all([switching, seeking])
    expect(player.getCurrentTime()).toBe(7)
    expect(player.isPaused()).toBe(false)
    player.dispose()
  })

  it('aborts a queued seek when its source is replaced', async () => {
    const player = new AudioPlayer({ source: '/old.wav' }, new FakeAudioEngine())
    const loading = expect(player.load()).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    const seeking = expect(player.seek(4)).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    player.setSource('/new.wav')
    await Promise.all([loading, seeking])
    await player.load()
    expect(player.getCurrentTime()).toBe(0)
    player.dispose()
  })

  it('shares one playback attempt while loading with autoplay', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({ source: '/song', autoplay: true }, engine)
    await Promise.all([player.load(), player.play(), player.play()])
    expect(engine.loadedSources).toHaveLength(1)
    expect(engine.playCalls).toBe(1)
  })

  it('lets navigation override autoplay and seeks before resuming an alternate track', async () => {
    const engine = new FakeAudioEngine()
    const play = vi.spyOn(engine, 'play')
    const seek = vi.spyOn(engine, 'seek')
    const player = new AudioPlayer({ autoplay: true }, engine)
    player.setPlaylist([{ source: '/episode', audioTracks: [{ id: 'en', source: '/en' }] }])
    await player.selectPlaylistTrack(0, { autoplay: false })
    await player.selectAudioTrack('en')
    expect(play).not.toHaveBeenCalled()
    await player.selectPlaylistTrack(0)
    expect(play).toHaveBeenCalledTimes(1)
    engine.currentTime = 37
    await player.selectAudioTrack('en')
    expect(seek).toHaveBeenLastCalledWith(37)
    expect(seek.mock.invocationCallOrder.at(-1)).toBeLessThan(play.mock.invocationCallOrder[1])
    expect(play).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('aborts a superseded track switch before fallback, seek or play (old source succeeds: %s)', async (succeeds) => {
    const engine = new FakeAudioEngine()
    let finishOldLoad!: () => void
    const oldLoad = new Promise<void>((resolve, reject) => {
      finishOldLoad = succeeds ? resolve : () => reject(new Error('old source failed'))
    })
    const load = vi.spyOn(engine, 'load').mockImplementationOnce(() => oldLoad)
    const player = new AudioPlayer({}, engine)
    player.setPlaylist([{
      source: '/a',
      audioTracks: [{ id: 'en', source: '/en', fallbackSources: ['/backup'] }],
    }])
    const switched = player.selectAudioTrack('en', { autoplay: true })
    const aborted = expect(switched).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    await Promise.resolve()
    player.setSource('/new')
    await aborted
    await player.load()
    const seek = vi.spyOn(engine, 'seek')
    finishOldLoad()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(2)
    expect(player.getSource()?.url).toBe('/new')
    expect(player.getState()).toBe('ready')
    expect(seek).not.toHaveBeenCalled()
    expect(engine.playCalls).toBe(0)
  })

  it('releases the playlist and prevents a disposed player from restarting', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    player.setPlaylist([{ source: '/episode' }])
    player.dispose()
    player.dispose()
    expect(engine.disposeCalls).toBe(1)
    expect(player.getPlaylist()).toEqual([])
    expect(player.getPlaylistIndex()).toBe(-1)
    expect(() => player.setSource('/other')).toThrow(/disposed/)
    expect(() => player.setVolume(0.1)).toThrow(/disposed/)
    await expect(player.selectPlaylistTrack(0)).rejects.toThrow(/disposed/)
    await expect(player.seek(1)).rejects.toThrow(/disposed/)
    await expect(player.fastSeek(1)).rejects.toThrow(/disposed/)
    await expect(player.play()).rejects.toThrow(/disposed/)
    await expect(player.load()).rejects.toThrow(/disposed/)
  })

  it('selects the default audio track for a playlist track', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    player.setPlaylist([
      {
        source: 'https://example.com/episode.zh-CN.m4a',
        defaultAudioTrackId: 'en',
        audioTracks: [
          {
            id: 'zh-CN',
            label: '简体中文',
            language: 'zh-CN',
            source: 'https://example.com/episode.zh-CN.m4a',
          },
          {
            id: 'en',
            label: 'English',
            language: 'en',
            source: 'https://example.com/episode.en.m4a',
          },
        ],
      },
    ])

    expect(player.getAudioTracks().map(audioTrack => audioTrack.id)).toEqual(['zh-CN', 'en'])
    expect(player.getSelectedAudioTrack()).toMatchObject({ id: 'en', language: 'en' })
    expect(player.getSource()).toMatchObject({ url: 'https://example.com/episode.en.m4a' })

    await player.load()

    expect(engine.loadedSources.map(source => source.url)).toEqual([
      'https://example.com/episode.en.m4a',
    ])
  })

  it('switches audio tracks while preserving time and playback state', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    player.setPlaylist([
      {
        source: 'https://example.com/episode.zh-CN.m4a',
        audioTracks: [
          {
            id: 'zh-CN',
            label: '简体中文',
            language: 'zh-CN',
            source: 'https://example.com/episode.zh-CN.m4a',
          },
          {
            id: 'ko',
            label: '한국어',
            language: 'ko',
            source: 'https://example.com/episode.ko.m4a',
          },
        ],
      },
    ])

    await player.load()
    await player.play()
    await player.seek(42)

    await player.selectAudioTrack('ko')

    expect(player.getSelectedAudioTrack()).toMatchObject({ id: 'ko' })
    expect(engine.loadedSources.map(source => source.url)).toEqual([
      'https://example.com/episode.zh-CN.m4a',
      'https://example.com/episode.ko.m4a',
    ])
    expect(player.getCurrentTime()).toBe(42)
    expect(engine.playCalls).toBe(2)
  })

  it('replays a loaded track in repeat-one mode without reloading or recreating the analyzer', async () => {
    const engine = new AnalyzerAudioEngine()
    const player = new AudioPlayer({ analyzer: true }, engine)

    player.setPlaylist([{ source: '/a' }, { source: '/b' }], { repeatMode: 'one' })
    await player.load()
    await player.seek(18)
    const initialAnalyzer = player.getAnalyzer()

    engine.emit('ended', undefined)
    await vi.waitFor(() => expect(engine.playCalls).toBe(1))

    expect(engine.loadedSources).toHaveLength(1)
    expect(player.getCurrentTime()).toBe(0)
    expect(player.getAnalyzer()).toBe(initialAnalyzer)
    expect(engine.analyzers[0].disposeCalls).toBe(0)
    player.dispose()
  })

  it('updates auto-advance and repeat mode at runtime without unloading', async () => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)

    player.setPlaylist([{ source: '/a' }, { source: '/b' }])
    await player.load()

    expect(player.getAutoAdvance()).toBe(true)
    expect(player.getRepeatMode()).toBe('off')

    player.setRepeatMode('one')
    expect(player.getRepeatMode()).toBe('one')
    expect(engine.unloadCalls).toBe(1)

    player.setAutoAdvance(false)
    expect(player.getAutoAdvance()).toBe(false)
    engine.emit('ended', undefined)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(engine.playCalls).toBe(0)

    player.setAutoAdvance(true)
    player.setRepeatMode('all')
    await player.selectPlaylistTrack(1)
    engine.emit('ended', undefined)
    await vi.waitFor(() => expect(engine.playCalls).toBe(1))
    expect(player.getPlaylistIndex()).toBe(0)

    player.dispose()
    expect(() => player.setAutoAdvance(false)).toThrow(/disposed/)
    expect(() => player.setRepeatMode('off')).toThrow(/disposed/)
  })

  it.each(['stop', 'pause'] as const)('honors %s in an ended listener before auto-advance', async (command) => {
    const engine = new FakeAudioEngine()
    const player = new AudioPlayer({}, engine)
    player.setPlaylist([{ source: '/a' }, { source: '/b' }])
    await player.load()
    player.once('ended', () => player[command]())
    engine.emit('ended', undefined)
    expect(player.getPlaylistIndex()).toBe(0)
    expect(engine.playCalls).toBe(0)
    player.dispose()
  })

  it('aborts a pending repeat-one replay when another source is selected during seek', async () => {
    const engine = new FakeAudioEngine()
    let finishSeek!: () => void
    vi.spyOn(engine, 'seek').mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishSeek = resolve
    }))
    const player = new AudioPlayer({}, engine)

    player.setPlaylist([{ source: '/a' }, { source: '/b' }], { repeatMode: 'one' })
    await player.load()
    engine.emit('ended', undefined)
    player.setSource('/other')
    finishSeek()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(player.getSource()?.url).toBe('/other')
    expect(engine.playCalls).toBe(0)
    player.dispose()
  })
})
