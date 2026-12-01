import type { HlsConfig, VideoRange } from 'hls.js'
import type { AudioEngineEvents } from '../../engine/audio-engine'
import type { MediaElementAudioEngine } from '../../engine/media-element-audio-engine'
import type { AdaptivePlaybackPreset } from '../adaptive-audio-types'
import type { HlsAdapterConfig } from './hls-audio-adapter'
import Hls, { ErrorDetails, ErrorTypes, Events } from 'hls.js'
import { describe, expect, it, vi } from 'vitest'
import { HttpAudioSource } from '../../source/http-audio-source'
import { FakeAudioElement } from '../../test-support/fake-media'
import { AdaptivePlaybackPresets } from '../adaptive-audio-types'
import { HlsAudioAdapterImpl } from './hls-audio-adapter'
import { createHlsAdapter } from './index'

type HlsListener = (event: Events, payload: unknown) => void

class FakeHls {
  readonly listeners = new Map<Events, HlsListener[]>()
  readonly loadedSources: string[] = []
  levels: Array<{ id: number, bitrate: number, codecSet: string }> = []
  manualLevel = -1
  get autoLevelEnabled(): boolean { return this.manualLevel === -1 }
  get nextLevel(): number { return this.manualLevel }
  set nextLevel(index: number) { this.manualLevel = index }
  get loadLevel(): number { return this.manualLevel }
  set loadLevel(index: number) { this.manualLevel = index }
  attachedMedia?: HTMLMediaElement
  destroyCalls = 0

  constructor(readonly config: Partial<HlsConfig>) {}

  on(event: Events, listener: HlsListener): void {
    const listeners = this.listeners.get(event) ?? []
    listeners.push(listener)
    this.listeners.set(event, listeners)
  }

  attachMedia(media: HTMLMediaElement): void {
    this.attachedMedia = media
  }

  loadSource(url: string): void {
    this.loadedSources.push(url)
  }

  destroy(): void {
    this.destroyCalls += 1
  }

  emit(event: Events, payload: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(event, payload)
    }
  }
}

interface AdapterHarness {
  adapter: HlsAudioAdapterImpl
  audioElements: FakeAudioElement[]
  hlsInstances: FakeHls[]
  hlsRuntimeLoadCalls: () => number
}

function adapterHarness(options: {
  strategy?: 'native-first' | 'hls-first' | 'native-only' | 'hls-only'
  nativeSupport?: CanPlayTypeResult
  hlsSupport?: boolean
  mediaSourceSupport?: boolean
  beforeRuntimeLoad?: () => Promise<void>
  config?: HlsAdapterConfig
  contentType?: 'vod' | 'long-form' | 'live'
  preset?: AdaptivePlaybackPreset
} = {}): AdapterHarness {
  const audioElements: FakeAudioElement[] = []
  const hlsInstances: FakeHls[] = []
  let hlsRuntimeLoadCalls = 0
  const adapter = new HlsAudioAdapterImpl({
    playbackStrategy: options.strategy,
    config: options.config,
    contentType: options.contentType,
    preset: options.preset,
  }, {
    audioElementFactory: () => {
      const audioElement = new FakeAudioElement({ nativeHlsSupport: options.nativeSupport })
      audioElements.push(audioElement)
      return audioElement as unknown as HTMLAudioElement
    },
    loadHlsRuntime: async () => {
      hlsRuntimeLoadCalls += 1
      await options.beforeRuntimeLoad?.()
      return {
        createHls: (config) => {
          const hls = new FakeHls(config)
          hlsInstances.push(hls)
          return hls as unknown as Hls
        },
        events: Events,
        errorTypes: ErrorTypes,
        isSupported: () => options.hlsSupport ?? true,
      }
    },
    hasHlsRuntimeSupport: () => options.mediaSourceSupport ?? options.hlsSupport ?? true,
  })

  return {
    adapter,
    audioElements,
    hlsInstances,
    hlsRuntimeLoadCalls: () => hlsRuntimeLoadCalls,
  }
}

async function loadEngine(harness: AdapterHarness, url = '/stream.m3u8') {
  const engine = await harness.adapter.createEngine()
  const load = engine.load(new HttpAudioSource(url))
  await Promise.resolve()
  harness.audioElements.at(-1)?.dispatchEvent(new Event('loadedmetadata'))
  await load
  return engine
}

describe('hlsAudioAdapter', () => {
  it.each([
    [AdaptivePlaybackPresets.FastStart, 12, 30, 15, 16 * 1024 * 1024, 256_000, 0.9, 0.7, 2, 6_000, 30_000, 2],
    [AdaptivePlaybackPresets.Balanced, 30, 90, 30, 32 * 1024 * 1024, 384_000, 0.9, 0.65, 4, 10_000, 60_000, 4],
    [AdaptivePlaybackPresets.Stable, 60, 180, 60, 48 * 1024 * 1024, 256_000, 0.8, 0.55, 8, 15_000, 120_000, 6],
  ] as const)(
    'applies the %s audio VOD preset',
    (preset, maxBufferLength, maxMaxBufferLength, backBufferLength, maxBufferSize, abrEwmaDefaultEstimate, abrBandWidthFactor, abrBandWidthUpFactor, maxLoadingDelay, fragmentFirstByteTimeout, fragmentLoadTimeout, fragmentErrorRetries) => {
      const harness = adapterHarness({ preset })
      const config = harness.adapter.getConfig()

      expect(config).toMatchObject({
        maxBufferLength,
        maxMaxBufferLength,
        backBufferLength,
        maxBufferSize,
        abrEwmaDefaultEstimate,
        abrBandWidthFactor,
        abrBandWidthUpFactor,
        maxStarvationDelay: maxLoadingDelay,
        maxLoadingDelay,
        lowLatencyMode: false,
      })
      expect(config.fragLoadPolicy?.default).toMatchObject({
        maxTimeToFirstByteMs: fragmentFirstByteTimeout,
        maxLoadTimeMs: fragmentLoadTimeout,
        errorRetry: {
          maxNumRetry: fragmentErrorRetries,
          backoff: 'exponential',
        },
      })
    },
  )

  it('provides a complete balanced HLS audio VOD baseline', () => {
    const config = adapterHarness().adapter.getConfig()

    expect(config).toMatchObject({
      autoStartLoad: true,
      startPosition: -1,
      debug: false,
      preferManagedMediaSource: true,
      maxFragLookUpTolerance: 0.25,
      maxBufferHole: 0.1,
      detectStallWithCurrentTimeMs: 1250,
      highBufferWatchdogPeriod: 2,
      nudgeOffset: 0.1,
      nudgeMaxRetry: 3,
      enableWorker: true,
      enableSoftwareAES: true,
      startFragPrefetch: false,
      appendErrorMaxRetry: 3,
      ignorePlaylistParsingErrors: false,
      maxAudioFramesDrift: 1,
      abrEwmaFastVoD: 3,
      abrEwmaSlowVoD: 9,
      abrEwmaDefaultEstimateMax: 1_500_000,
      abrMaxWithRealBitrate: true,
      minAutoBitrate: 0,
      testBandwidth: true,
      progressive: false,
      useMediaCapabilities: true,
      preserveManualLevelOnError: false,
    })
    expect(config.manifestLoadPolicy?.default).toMatchObject({
      maxTimeToFirstByteMs: 10_000,
      maxLoadTimeMs: 20_000,
      timeoutRetry: { maxNumRetry: 2, backoff: 'exponential' },
      errorRetry: { maxNumRetry: 2, backoff: 'exponential' },
    })
    expect(config.playlistLoadPolicy?.default).toMatchObject({
      maxTimeToFirstByteMs: 10_000,
      maxLoadTimeMs: 20_000,
      timeoutRetry: { maxNumRetry: 2, backoff: 'exponential' },
      errorRetry: { maxNumRetry: 2, backoff: 'exponential' },
    })
    expect(config.keyLoadPolicy?.default).toMatchObject({
      maxTimeToFirstByteMs: 8_000,
      maxLoadTimeMs: 20_000,
      timeoutRetry: { maxNumRetry: 1, backoff: 'exponential' },
      errorRetry: { maxNumRetry: 4, backoff: 'exponential' },
    })
    for (const excludedSetting of [
      'initialLiveManifestSize',
      'liveSyncMode',
      'emeEnabled',
      'enableInterstitialPlayback',
      'capLevelToPlayerSize',
      'capLevelOnFPSDrop',
    ]) {
      expect(config).not.toHaveProperty(excludedSetting)
    }
  })

  it('deeply applies HLS request policy overrides at runtime', async () => {
    const harness = adapterHarness()

    await harness.adapter.updateConfig({
      fragLoadPolicy: {
        default: {
          errorRetry: { maxNumRetry: 9 },
        },
      },
    })

    expect(harness.adapter.getConfig().fragLoadPolicy?.default).toMatchObject({
      maxTimeToFirstByteMs: 10_000,
      maxLoadTimeMs: 60_000,
      timeoutRetry: { maxNumRetry: 3 },
      errorRetry: {
        maxNumRetry: 9,
        retryDelayMs: 1_000,
        maxRetryDelayMs: 8_000,
        backoff: 'exponential',
      },
    })
  })

  it('uses the balanced preset by default and lets caller config override it', () => {
    const harness = adapterHarness({ config: { maxBufferLength: 75 } })

    expect(harness.adapter.getConfig()).toMatchObject({
      maxBufferLength: 75,
      maxMaxBufferLength: 90,
      backBufferLength: 30,
      lowLatencyMode: false,
    })
  })

  it('applies the HLS long-form audio profile for extended playback', () => {
    const config = adapterHarness({ contentType: 'long-form' }).adapter.getConfig()

    expect(config).toMatchObject({
      maxBufferLength: 120,
      maxMaxBufferLength: 300,
      backBufferLength: 120,
      maxBufferSize: 64 * 1024 * 1024,
      maxStarvationDelay: 10,
      maxLoadingDelay: 10,
      lowLatencyMode: false,
    })
    expect(config.fragLoadPolicy?.default).toMatchObject({
      maxLoadTimeMs: 180_000,
      errorRetry: { maxNumRetry: 8 },
    })
  })

  it('applies the HLS live profile for low-latency recovery', () => {
    const config = adapterHarness({ contentType: 'live' }).adapter.getConfig()

    expect(config).toMatchObject({
      maxBufferLength: 18,
      maxMaxBufferLength: 45,
      backBufferLength: 45,
      liveBackBufferLength: 45,
      lowLatencyMode: true,
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 8,
      maxStarvationDelay: 3,
      maxLoadingDelay: 3,
    })
    expect(config.playlistLoadPolicy?.default).toMatchObject({
      maxLoadTimeMs: 10_000,
      errorRetry: { maxNumRetry: 10 },
    })
    expect(config.fragLoadPolicy?.default).toMatchObject({
      maxLoadTimeMs: 30_000,
      errorRetry: { maxNumRetry: 10 },
    })
  })

  it('isolates HLS preset configuration between adapters', () => {
    const firstHarness = adapterHarness()
    const firstConfig = firstHarness.adapter.getConfig() as {
      maxBufferLength?: number
      fragLoadPolicy?: { default?: { errorRetry?: { maxNumRetry?: number } } }
    }
    firstConfig.maxBufferLength = 999
    if (firstConfig.fragLoadPolicy?.default?.errorRetry) {
      firstConfig.fragLoadPolicy.default.errorRetry.maxNumRetry = 999
    }

    expect(adapterHarness().adapter.getConfig()).toMatchObject({ maxBufferLength: 30 })
    expect(adapterHarness().adapter.getConfig().fragLoadPolicy?.default.errorRetry?.maxNumRetry).toBe(4)
  })

  it('isolates input and snapshot arrays while keeping vendor callbacks and loader classes', async () => {
    const allowedVideoRanges: VideoRange[] = ['SDR']
    const xhrSetup = vi.fn()
    const loader = Hls.DefaultConfig.loader
    const { adapter } = adapterHarness({ config: { videoPreference: { allowedVideoRanges }, xhrSetup, loader } })
    allowedVideoRanges.push('PQ')
    const snapshot = adapter.getConfig()
    expect(snapshot.videoPreference?.allowedVideoRanges).toEqual(['SDR'])
    snapshot.videoPreference?.allowedVideoRanges?.push('HLG')
    expect(adapter.getConfig().videoPreference?.allowedVideoRanges).toEqual(['SDR'])
    expect(snapshot.xhrSetup).toBe(xhrSetup)
    expect(snapshot.loader).toBe(loader)

    await adapter.updateConfig({ videoPreference: { allowedVideoRanges } })
    allowedVideoRanges.pop()
    expect(adapter.getConfig().videoPreference?.allowedVideoRanges).toEqual(['SDR', 'PQ'])
  })

  it('reports HLS as unavailable when no media element can be created on the server', async () => {
    vi.stubGlobal('Audio', undefined)
    vi.stubGlobal('MediaSource', class {})
    try {
      const adapter = createHlsAdapter()
      expect(adapter.isSupported()).toBe(false)
      await expect(adapter.createEngine()).rejects.toMatchObject({ code: 'PROTOCOL_UNSUPPORTED' })
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    ['native-first', 'probably', true, 'native'],
    ['native-first', '', true, 'hls.js'],
    ['hls-first', 'probably', true, 'hls.js'],
    ['hls-first', 'probably', false, 'native'],
    ['native-only', 'probably', true, 'native'],
    ['hls-only', 'probably', true, 'hls.js'],
  ] as const)('selects %s as %s', async (strategy, nativeSupport, hlsSupport, expected) => {
    const harness = adapterHarness({ strategy, nativeSupport, hlsSupport })
    const engine = await loadEngine(harness)

    expect(harness.adapter.implementation).toBe(expected)
    expect(harness.adapter.hlsInstance === undefined).toBe(expected === 'native')

    engine.dispose()
    expect(harness.adapter.hlsInstance).toBeUndefined()
  })

  it('does not load hls.js runtime for native-first native playback', async () => {
    const harness = adapterHarness({ strategy: 'native-first', nativeSupport: 'probably' })

    await loadEngine(harness)

    expect(harness.hlsRuntimeLoadCalls()).toBe(0)
    expect(harness.hlsInstances).toHaveLength(0)
    expect(harness.adapter.implementation).toBe('native')
  })

  it('recognizes a native browser that only supports the audio/mpegurl MIME type', () => {
    vi.stubGlobal('Audio', class {
      canPlayType(mimeType: string): CanPlayTypeResult {
        return mimeType === 'audio/mpegurl' ? 'probably' : ''
      }
    })
    try {
      expect(createHlsAdapter({ playbackStrategy: 'native-only' }).isSupported()).toBe(true)
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('falls back to native playback when hls-first runtime support fails', async () => {
    const harness = adapterHarness({
      strategy: 'hls-first',
      nativeSupport: 'probably',
      mediaSourceSupport: true,
      hlsSupport: false,
    })

    await loadEngine(harness)

    expect(harness.hlsRuntimeLoadCalls()).toBe(1)
    expect(harness.hlsInstances).toHaveLength(0)
    expect(harness.adapter.implementation).toBe('native')
  })

  it('plays natively when the preferred HLS runtime fails to download', async () => {
    const harness = adapterHarness({
      strategy: 'hls-first',
      nativeSupport: 'probably',
      beforeRuntimeLoad: vi.fn().mockRejectedValue(new Error('Chunk unavailable')),
    })
    const engine = await loadEngine(harness)
    expect(harness.adapter.implementation).toBe('native')
    expect(harness.hlsInstances).toHaveLength(0)
    engine.dispose()
  })

  it.each([
    ['hls-only', 'probably'],
    ['hls-first', ''],
  ] as const)('preserves the runtime download error when %s cannot fall back', async (strategy, nativeSupport) => {
    const downloadError = new Error('Chunk unavailable')
    const { adapter } = adapterHarness({ strategy, nativeSupport, beforeRuntimeLoad: vi.fn().mockRejectedValue(downloadError) })
    await expect(adapter.createEngine()).rejects.toBe(downloadError)
  })

  it('prevents a superseded failed import from replacing the newer HLS engine with native playback', async () => {
    let rejectFirstDownload!: (error: Error) => void
    const firstDownload = new Promise<void>((_, reject) => {
      rejectFirstDownload = reject
    })
    const beforeRuntimeLoad = vi.fn<() => Promise<void>>().mockReturnValueOnce(firstDownload).mockResolvedValue(undefined)
    const { adapter } = adapterHarness({ strategy: 'hls-first', nativeSupport: 'probably', beforeRuntimeLoad })
    const firstEngine = adapter.createEngine()
    const activeEngine = await adapter.createEngine()
    rejectFirstDownload(new Error('Stale chunk'))
    await expect(firstEngine).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    expect(adapter.implementation).toBe('hls.js')
    activeEngine.dispose()
  })

  it.each([
    ['native-only', '', true],
    ['hls-only', 'probably', false],
  ] as const)('rejects unsupported %s playback', async (strategy, nativeSupport, hlsSupport) => {
    const harness = adapterHarness({ strategy, nativeSupport, hlsSupport })

    await expect(harness.adapter.createEngine()).rejects.toMatchObject({
      code: 'PROTOCOL_UNSUPPORTED',
    })
  })

  it('translates manifest, variant, segment, and recoverable error events', async () => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await harness.adapter.createEngine()
    const manifests: AudioEngineEvents['manifestloaded'][] = []
    const variants: AudioEngineEvents['variantchange'][] = []
    const segmentStarts: AudioEngineEvents['segmentloadstart'][] = []
    const segmentLoads: AudioEngineEvents['segmentloaded'][] = []
    const streamErrors: AudioEngineEvents['streamerror'][] = []
    const fatalErrors: string[] = []
    engine.on('manifestloaded', payload => manifests.push(payload))
    engine.on('variantchange', payload => variants.push(payload))
    engine.on('segmentloadstart', payload => segmentStarts.push(payload))
    engine.on('segmentloaded', payload => segmentLoads.push(payload))
    engine.on('streamerror', payload => streamErrors.push(payload))
    engine.on('error', error => fatalErrors.push(error.code))

    const load = engine.load(new HttpAudioSource('/stream.m3u8'))
    await Promise.resolve()
    const hls = harness.hlsInstances[0]
    hls.levels = [
      { id: 0, bitrate: 64_000, codecSet: 'mp4a.40.2' },
      { id: 1, bitrate: 128_000, codecSet: 'mp4a.40.2' },
    ]
    hls.emit(Events.MANIFEST_PARSED, {
      url: '/stream.m3u8',
      levels: [
        { id: 0, bitrate: 64_000, audioCodec: 'mp4a.40.2' },
        { id: 0, bitrate: 128_000, audioCodec: 'mp4a.40.2' },
      ],
    })
    hls.emit(Events.LEVEL_SWITCHED, { level: 1 })
    hls.emit(Events.FRAG_LOADING, { frag: { url: '/segment-1.m4s', level: 1, duration: 4 } })
    hls.emit(Events.FRAG_LOADED, { frag: { url: '/segment-1.m4s', level: 1, duration: 4 } })
    hls.emit(Events.ERROR, {
      type: ErrorTypes.NETWORK_ERROR,
      details: ErrorDetails.FRAG_LOAD_ERROR,
      fatal: false,
      error: new Error('retrying'),
    })
    harness.audioElements.at(-1)?.dispatchEvent(new Event('loadedmetadata'))
    await load

    expect(manifests[0]).toMatchObject({
      protocol: 'hls',
      implementation: 'hls.js',
      url: '/stream.m3u8',
      variants: [
        { id: '0', bitrate: 64_000, codecs: 'mp4a.40.2' },
        { id: '1', bitrate: 128_000, codecs: 'mp4a.40.2' },
      ],
    })
    expect(variants[0]).toMatchObject({ variantId: '1', bitrate: 128_000, reason: 'initial' })
    expect(segmentStarts[0]).toMatchObject({ url: '/segment-1.m4s', variantId: '1', duration: 4 })
    expect(segmentLoads[0]).toMatchObject({ url: '/segment-1.m4s', variantId: '1', duration: 4 })
    expect(streamErrors[0]).toMatchObject({ category: 'segment', isFatal: false })
    expect(fatalErrors).toEqual([])
  })

  it('selects HLS variants through the unified adaptive quality API', async () => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await loadEngine(harness)
    const variantChanges: AudioEngineEvents['variantchange'][] = []
    engine.on('variantchange', payload => variantChanges.push(payload))
    const hls = harness.hlsInstances[0]
    hls.levels = [
      { id: 10, bitrate: 64_000, codecSet: 'mp4a.40.2' },
      { id: 20, bitrate: 128_000, codecSet: 'mp4a.40.2' },
    ]
    hls.emit(Events.MANIFEST_PARSED, {
      url: '/stream.m3u8',
      levels: [
        { id: 10, bitrate: 64_000, audioCodec: 'mp4a.40.2' },
        { id: 20, bitrate: 128_000, audioCodec: 'mp4a.40.2' },
      ],
    })

    expect(engine.getAdaptiveVariants?.()).toEqual([
      { id: '10', bitrate: 64_000, codecs: 'mp4a.40.2' },
      { id: '20', bitrate: 128_000, codecs: 'mp4a.40.2' },
    ])

    await engine.setAdaptiveQuality?.('20')

    expect(variantChanges).toHaveLength(0)
    hls.emit(Events.LEVEL_SWITCHED, { level: 1 })
    expect(variantChanges).toHaveLength(1)
    const segmentLoads: AudioEngineEvents['segmentloaded'][] = []
    engine.on('segmentloaded', payload => segmentLoads.push(payload))
    hls.emit(Events.FRAG_LOADED, { frag: { level: 1, url: '/sample.ts', duration: 4 } })
    expect(segmentLoads[0].variantId).toBe('20')
    expect(hls.nextLevel).toBe(1)
    expect(engine.getAdaptiveQualitySelection?.()).toBe('20')
    expect(variantChanges.at(-1)).toMatchObject({
      variantId: '20',
      bitrate: 128_000,
      reason: 'manual',
    })

    // AI modified: the hls.js error controller sets loadLevel to -1 when abandoning a failed manual level.
    hls.loadLevel = -1
    hls.emit(Events.ERROR, { type: ErrorTypes.NETWORK_ERROR, details: ErrorDetails.LEVEL_LOAD_ERROR, fatal: false })
    expect(engine.getAdaptiveQualitySelection?.()).toBe('auto')
    hls.emit(Events.LEVELS_UPDATED, { levels: hls.levels })
    expect(hls.manualLevel).toBe(-1)
    hls.emit(Events.LEVEL_SWITCHED, { level: 1 })
    expect(variantChanges.at(-1)?.reason).toBe('automatic')

    await engine.setAdaptiveQuality?.('auto')

    expect(hls.loadLevel).toBe(-1)
    expect(engine.getAdaptiveQualitySelection?.()).toBe('auto')
  })

  it.each([
    [ErrorDetails.MANIFEST_LOAD_ERROR, 'MANIFEST_ERROR'],
    [ErrorDetails.FRAG_LOAD_ERROR, 'SEGMENT_ERROR'],
    [ErrorDetails.BUFFER_APPEND_ERROR, 'ADAPTIVE_STREAM_ERROR'],
  ] as const)('publishes fatal %s errors as %s', async (details, errorCode) => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await harness.adapter.createEngine()
    const errorCodes: string[] = []
    engine.on('error', error => errorCodes.push(error.code))
    const load = engine.load(new HttpAudioSource('/stream.m3u8'))
    const loadExpectation = expect(load).rejects.toMatchObject({ code: errorCode })
    await Promise.resolve()

    harness.hlsInstances[0].emit(Events.ERROR, {
      type: ErrorTypes.NETWORK_ERROR,
      details,
      fatal: true,
      error: new Error('fatal'),
    })
    await loadExpectation

    expect(errorCodes).toEqual([errorCode])
  })

  it('stores next-load config and explicitly reloads active hls.js playback', async () => {
    const harness = adapterHarness({
      strategy: 'hls-only',
      config: { maxBufferLength: 20 },
    })
    const engine = await loadEngine(harness)
    const variantChanges: AudioEngineEvents['variantchange'][] = []
    engine.on('variantchange', payload => variantChanges.push(payload))
    harness.hlsInstances[0].levels = [
      { id: 0, bitrate: 64_000, codecSet: 'mp4a.40.2' },
      { id: 1, bitrate: 128_000, codecSet: 'mp4a.40.2' },
    ]
    harness.hlsInstances[0].emit(Events.LEVEL_SWITCHED, { level: 0 })
    const audioElement = harness.audioElements.at(-1)
    if (!audioElement) {
      throw new Error('Expected an active audio element')
    }
    audioElement.currentTime = 42
    audioElement.paused = false

    await harness.adapter.updateConfig({ maxBufferLength: 30 })
    expect(harness.hlsInstances).toHaveLength(1)
    expect(harness.adapter.getConfig()).toMatchObject({ maxBufferLength: 30 })

    const reload = harness.adapter.updateConfig({ backBufferLength: 15 }, { apply: 'reload' })
    await Promise.resolve()
    const reloadedHls = harness.hlsInstances.at(-1)
    if (!reloadedHls) {
      throw new Error('Expected a reloaded HLS instance')
    }
    reloadedHls.levels = [
      { id: 0, bitrate: 64_000, codecSet: 'mp4a.40.2' },
      { id: 1, bitrate: 128_000, codecSet: 'mp4a.40.2' },
    ]
    reloadedHls.emit(Events.LEVEL_SWITCHED, { level: 1 })
    audioElement.dispatchEvent(new Event('loadedmetadata'))
    await reload

    expect(harness.hlsInstances).toHaveLength(2)
    expect(harness.hlsInstances[0].destroyCalls).toBe(1)
    expect(audioElement.currentTime).toBe(42)
    expect(audioElement.playCalls).toBe(1)
    expect(harness.adapter.getConfig()).toMatchObject({ maxBufferLength: 30, backBufferLength: 15 })
    expect(variantChanges).toMatchObject([
      { variantId: '0', reason: 'initial' },
      { previousVariantId: undefined, variantId: '1', reason: 'initial' },
    ])

    engine.dispose()
  })

  it('retains position without resuming when paused during a reload', async () => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await loadEngine(harness)
    await engine.seek(15)
    const reload = harness.adapter.updateConfig({}, { apply: 'reload', resumePlayback: true })
    engine.pause()
    harness.audioElements.at(-1)?.dispatchEvent(new Event('loadedmetadata'))
    await reload
    expect(engine.getCurrentTime()).toBe(15)
    expect(harness.audioElements.at(-1)?.playCalls).toBe(0)
    engine.dispose()
  })

  it.each(['continue', 'seek and pause', 'stop'] as const)('retains the latest intent across overlapping reloads: %s', async (action) => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await loadEngine(harness)
    const audio = harness.audioElements.at(-1)!
    await engine.seek(6)
    await engine.play()
    const first = expect(harness.adapter.updateConfig({}, { apply: 'reload' })).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    // AI modified: detaching the real MediaSource resets the audio element before a second update can snapshot it.
    audio.currentTime = 0
    audio.paused = true
    let interruptedSeek: PromiseLike<unknown> | undefined
    if (action === 'seek and pause') {
      interruptedSeek = expect(engine.seek(9)).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
      engine.pause()
    }
    else if (action === 'stop') {
      engine.stop()
    }
    const second = harness.adapter.updateConfig({}, { apply: 'reload' })
    audio.dispatchEvent(new Event('loadedmetadata'))
    await Promise.all([first, interruptedSeek, second])
    expect(engine.getCurrentTime()).toBe(action === 'continue' ? 6 : action === 'stop' ? 0 : 9)
    expect(engine.isPaused()).toBe(action !== 'continue')
    engine.dispose()
  })

  it('does not reload native playback when HLS config changes', async () => {
    const harness = adapterHarness({ strategy: 'native-only', nativeSupport: 'probably' })
    await loadEngine(harness)

    await harness.adapter.updateConfig({ maxBufferLength: 45 }, { apply: 'reload' })

    expect(harness.hlsInstances).toHaveLength(0)
    expect(harness.adapter.getConfig()).toMatchObject({ maxBufferLength: 45 })
  })

  it('applies only the newest seek after replacement metadata arrives', async () => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await loadEngine(harness)
    const audio = harness.audioElements.at(-1)!
    audio.fastSeek = vi.fn((seconds) => {
      audio.currentTime = seconds
    })
    const reload = harness.adapter.updateConfig({}, { apply: 'reload' })
    const older = expect(engine.seek(7)).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    const newest = engine.fastSeek(8)
    audio.dispatchEvent(new Event('loadedmetadata'))
    await Promise.all([reload, older, newest])
    expect(audio.fastSeek).toHaveBeenCalledWith(8)
    expect(engine.getCurrentTime()).toBe(8)
    engine.dispose()
  })

  it('cancels a superseded reload without seeking or resuming the replacement', async () => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await loadEngine(harness)
    const errors: string[] = []
    engine.on('error', error => errors.push(error.code))
    const interrupted = harness.adapter.updateConfig({}, { apply: 'reload', resumePlayback: true })
    const next = harness.adapter.updateConfig({}, { apply: 'reload', restorePosition: false, resumePlayback: false })
    await expect(interrupted).rejects.toMatchObject({ code: 'LOAD_ABORTED' })
    harness.audioElements.at(-1)?.dispatchEvent(new Event('loadedmetadata'))
    await next
    expect(harness.audioElements.at(-1)?.playCalls).toBe(0)
    expect(errors).toEqual([])
  })

  it('reports a native media failure only once during an HLS config reload', async () => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    const engine = await loadEngine(harness)
    const errors: string[] = []
    engine.on('error', failure => errors.push(failure.code))
    const reload = harness.adapter.updateConfig({}, { apply: 'reload' })
    harness.audioElements.at(-1)?.dispatchEvent(new Event('error'))
    await expect(reload).rejects.toMatchObject({ code: 'ENGINE_ERROR' })
    expect(errors).toEqual(['ENGINE_ERROR'])
    engine.dispose()
  })

  it('rejects an HLS config reload when the replacement manifest fails', async () => {
    const harness = adapterHarness({ strategy: 'hls-only' })
    await loadEngine(harness)

    const reload = harness.adapter.updateConfig({ maxBufferLength: 50 }, { apply: 'reload' })
    const reloadExpectation = expect(reload).rejects.toMatchObject({ code: 'MANIFEST_ERROR' })
    await Promise.resolve()
    harness.hlsInstances.at(-1)?.emit(Events.ERROR, {
      type: ErrorTypes.NETWORK_ERROR,
      details: ErrorDetails.MANIFEST_LOAD_ERROR,
      fatal: true,
      error: new Error('replacement failed'),
    })

    await reloadExpectation
  })

  it('reuses an analyzed hls.js engine across cross-origin manifests while refreshing native HLS', async () => {
    vi.stubGlobal('location', new URL('https://app.example/player'))
    vi.stubGlobal('AudioContext', class {
      readonly destination = {}
      createMediaElementSource(): { connect: () => void, disconnect: () => void } {
        return { connect: () => {}, disconnect: () => {} }
      }

      createAnalyser(): { fftSize: number, disconnect: () => void } {
        return { fftSize: 2048, disconnect: () => {} }
      }

      async close(): Promise<void> {}
    })
    try {
      const hlsEngine = await loadEngine(adapterHarness({ strategy: 'hls-only' }))
      const nativeEngine = await loadEngine(adapterHarness({ strategy: 'native-only', nativeSupport: 'maybe' }))
      const crossOriginSource = new HttpAudioSource('https://cdn.example/stream.m3u8')

      hlsEngine.createAnalyzer?.()
      nativeEngine.setCrossOrigin?.('anonymous')
      nativeEngine.createAnalyzer?.()
      nativeEngine.setCrossOrigin?.(null)

      expect((hlsEngine as MediaElementAudioEngine).needsFreshElement(crossOriginSource)).toBe(false)
      expect((nativeEngine as MediaElementAudioEngine).needsFreshElement(crossOriginSource)).toBe(true)
      hlsEngine.dispose()
      nativeEngine.dispose()
    }
    finally {
      vi.unstubAllGlobals()
    }
  })
})
