import type {
  MediaPlayerClass,
  MediaPlayerErrors,
  MediaPlayerEvents,
  MediaPlayerSettingClass,
  Representation,
} from 'dashjs'
import type { AudioEngineEvents } from '../../engine/audio-engine'
import type { MediaElementAudioEngine } from '../../engine/media-element-audio-engine'
import type { AdaptivePlaybackPreset } from '../adaptive-audio-types'
import { describe, expect, it, vi } from 'vitest'
import { HttpAudioSource } from '../../source/http-audio-source'
import { FakeAudioElement } from '../../test-support/fake-media'
import { AdaptivePlaybackPresets } from '../adaptive-audio-types'
import { DashAudioAdapterImpl } from './dash-audio-adapter'

type DashListener = (payload: unknown) => void

const dashEvents: MediaPlayerEvents = {
  ERROR: 'error',
  FRAGMENT_LOADING_COMPLETED: 'fragmentLoadingCompleted',
  FRAGMENT_LOADING_STARTED: 'fragmentLoadingStarted',
  MANIFEST_LOADED: 'manifestLoaded',
  PERIOD_SWITCH_COMPLETED: 'periodSwitchCompleted',
  QUALITY_CHANGE_RENDERED: 'qualityChangeRendered',
  STREAM_INITIALIZED: 'streamInitialized',
  STREAM_UPDATED: 'streamUpdated',
} as MediaPlayerEvents

class FakeDashPlayer {
  readonly listeners = new Map<string, DashListener[]>()
  readonly initializeCalls: Array<{ media: HTMLMediaElement, url: string, autoplay: boolean }> = []
  readonly settingsUpdates: MediaPlayerSettingClass[] = []
  readonly representationSelections: Array<{ type: string, id: string, shouldSwitch: boolean }> = []
  representations: Representation[] = []
  periodId = 'first'
  private maxAudioBitrate = -1
  private isAutoAudio = true
  destroyCalls = 0

  initialize(media: HTMLMediaElement, url: string, autoplay: boolean): void {
    this.initializeCalls.push({ media, url, autoplay })
  }

  on(eventName: string, listener: DashListener): void {
    const listeners = this.listeners.get(eventName) ?? []
    listeners.push(listener)
    this.listeners.set(eventName, listeners)
  }

  updateSettings(settings: MediaPlayerSettingClass): void {
    this.settingsUpdates.push(settings)
    const abr = settings.streaming?.abr
    this.maxAudioBitrate = abr?.maxBitrate?.audio ?? this.maxAudioBitrate
    this.isAutoAudio = abr?.autoSwitchBitrate?.audio ?? this.isAutoAudio
  }

  getSettings(): MediaPlayerSettingClass {
    return { streaming: { abr: { autoSwitchBitrate: { audio: this.isAutoAudio } } } }
  }

  isReady(): boolean {
    return this.initializeCalls.length > 0
  }

  getActiveStream(): { getId: () => string } {
    return { getId: () => this.periodId }
  }

  getCurrentRepresentationForType(_type: string): Representation | undefined {
    return this.getRepresentationsByType('audio')[0]
  }

  getRepresentationsByType(_type: string): Representation[] {
    return this.representations.filter(representation => this.maxAudioBitrate < 0 || representation.bandwidth <= this.maxAudioBitrate * 1000)
  }

  setRepresentationForTypeById(type: string, id: string, shouldSwitch: boolean): void {
    this.representationSelections.push({ type, id, shouldSwitch })
  }

  off(eventName: string, listener: DashListener): void {
    this.listeners.set(eventName, this.listeners.get(eventName)?.filter(active => active !== listener) ?? [])
  }

  destroy(): void {
    this.destroyCalls += 1
  }

  emit(eventName: string, payload: unknown): void {
    for (const listener of this.listeners.get(eventName) ?? []) {
      listener(payload)
    }
  }
}

interface DashHarness {
  adapter: DashAudioAdapterImpl
  audioElements: FakeAudioElement[]
  dashPlayers: FakeDashPlayer[]
}

function dashHarness(options: {
  supported?: boolean
  contentType?: 'vod' | 'long-form' | 'live'
  settings?: MediaPlayerSettingClass
  preset?: AdaptivePlaybackPreset
} = {}): DashHarness {
  const audioElements: FakeAudioElement[] = []
  const dashPlayers: FakeDashPlayer[] = []
  const adapter = new DashAudioAdapterImpl({
    contentType: options.contentType,
    settings: options.settings,
    preset: options.preset,
  }, {
    audioElementFactory: () => {
      const audioElement = new FakeAudioElement()
      audioElements.push(audioElement)
      return audioElement as unknown as HTMLAudioElement
    },
    loadDashRuntime: () => ({
      createDashPlayer: () => {
        const dashPlayer = new FakeDashPlayer()
        dashPlayers.push(dashPlayer)
        return dashPlayer as unknown as MediaPlayerClass
      },
      events: dashEvents,
      errors: { DOWNLOAD_ERROR_ID_INITIALIZATION_CODE: 28, TIME_SYNC_FAILED_ERROR_CODE: 16, TIMED_TEXT_ERROR_ID_PARSE_CODE: 33 } as MediaPlayerErrors,
    }),
    isDashSupported: () => options.supported ?? true,
  })

  return { adapter, audioElements, dashPlayers }
}

async function loadDashEngine(harness: DashHarness) {
  const engine = await harness.adapter.createEngine()
  const load = engine.load(new HttpAudioSource('/stream.mpd'))
  await Promise.resolve()
  harness.audioElements[0].dispatchEvent(new Event('loadedmetadata'))
  await load
  return engine
}

describe('dashAudioAdapter', () => {
  it.each([
    [AdaptivePlaybackPresets.FastStart, 8, 12, 20, 15, 5, 0.95, 3, 8_000, 15_000, 2, 30],
    [AdaptivePlaybackPresets.Balanced, 18, 30, 60, 30, 10, 0.9, 4, 10_000, 20_000, 3, 60],
    [AdaptivePlaybackPresets.Stable, 30, 60, 120, 60, 15, 0.8, 6, 15_000, 30_000, 5, 120],
  ] as const)(
    'applies the %s audio VOD preset',
    (preset, bufferTimeDefault, bufferTimeAtTopQuality, bufferTimeAtTopQualityLongForm, bufferToKeep, bufferPruningInterval, bandwidthSafetyFactor, vodSamples, manifestRequestTimeout, fragmentRequestTimeout, requestAttempts, blacklistExpiryTime) => {
      const harness = dashHarness({ preset })
      const settings = harness.adapter.getSettings()

      expect(settings).toMatchObject({
        streaming: {
          buffer: {
            bufferTimeDefault,
            bufferTimeAtTopQuality,
            bufferTimeAtTopQualityLongForm,
            bufferToKeep,
            bufferPruningInterval,
          },
          scheduling: {
            scheduleWhilePaused: true,
          },
          abr: {
            throughput: {
              bandwidthSafetyFactor,
              sampleSettings: { vod: vodSamples },
            },
          },
          manifestRequestTimeout,
          fragmentRequestTimeout,
          retryAttempts: {
            MPD: requestAttempts,
            MediaSegment: requestAttempts,
          },
          blacklistExpiryTime,
        },
      })
    },
  )

  it.each([16, 33])('continues startup after dash.js advisory error %i', async (code) => {
    const harness = dashHarness()
    const engine = await harness.adapter.createEngine()
    const streamErrors: AudioEngineEvents['streamerror'][] = []
    const fatalErrors: string[] = []
    engine.on('streamerror', failure => streamErrors.push(failure))
    engine.on('error', error => fatalErrors.push(error.code))
    const loading = engine.load(new HttpAudioSource('/stream.mpd'))
    await Promise.resolve()
    harness.dashPlayers[0].emit(dashEvents.ERROR, { error: { code, message: 'Recoverable' } })
    harness.audioElements[0].dispatchEvent(new Event('loadedmetadata'))
    await loading
    expect(streamErrors).toMatchObject([{ isFatal: false }])
    expect(fatalErrors).toEqual([])
    engine.dispose()
  })

  it('provides a complete balanced DASH audio VOD baseline', () => {
    const settings = dashHarness().adapter.getSettings()

    expect(settings).toMatchObject({
      streaming: {
        abandonLoadTimeout: 10_000,
        cacheInitSegments: true,
        cacheInitSegmentsLimit: 20,
        enableManifestDurationMismatchFix: true,
        capabilities: {
          useMediaCapabilitiesApi: true,
          filterAudioChannelConfiguration: false,
        },
        buffer: {
          fastSwitchEnabled: true,
          flushBufferAtTrackSwitch: false,
          reuseExistingSourceBuffers: true,
          longFormContentDurationThreshold: 600,
          stallThreshold: 0.3,
          useAppendWindow: true,
          setStallState: true,
          avoidCurrentTimeRangePruning: false,
          useChangeType: true,
          mediaSourceDurationInfinity: true,
          resetSourceBuffersForTrackSwitch: false,
          syntheticStallEvents: { enabled: false, ignoreReadyState: false },
        },
        gaps: {
          jumpGaps: true,
          jumpLargeGaps: true,
          smallGapLimit: 1.5,
          threshold: 0.3,
          enableSeekFix: true,
          enableStallFix: true,
          stallSeek: 0.1,
          seekOffset: 0,
        },
        scheduling: { defaultTimeout: 500, scheduleWhilePaused: true },
        lastBitrateCachingInfo: { enabled: true, ttl: 360_000 },
        lastMediaSettingsCachingInfo: { enabled: true, ttl: 360_000 },
        saveLastMediaSettingsForCurrentStreamingSession: true,
        cacheLoadThresholds: { audio: 5 },
        trackSwitchMode: { audio: 'alwaysReplace' },
        includePreselectionsForInitialTrackSelection: false,
        ignoreSelectionPriority: false,
        prioritizeRoleMain: true,
        assumeDefaultRoleAsMain: true,
        fragmentRequestProgressTimeout: 12_000,
        retryIntervals: {
          MPD: 500,
          MediaSegment: 1_000,
          InitializationSegment: 1_000,
          IndexSegment: 1_000,
        },
        abr: {
          rules: {
            throughputRule: { active: true },
            bolaRule: { active: true },
            insufficientBufferRule: {
              active: true,
              parameters: { throughputSafetyFactor: 0.7, segmentIgnoreCount: 2 },
            },
            switchHistoryRule: { active: true },
            droppedFramesRule: { active: false },
            abandonRequestsRule: { active: true },
            l2ARule: { active: false },
            loLPRule: { active: false },
          },
          throughput: {
            averageCalculationMode: 'throughputCalculationModeEwma',
            useResourceTimingApi: true,
            useNetworkInformationApi: { xhr: false, fetch: false },
            useDeadTimeLatency: true,
          },
          maxBitrate: { audio: -1 },
          minBitrate: { audio: -1 },
          initialBitrate: { audio: -1 },
          autoSwitchBitrate: { audio: true },
        },
      },
      errors: { recoverAttempts: { mediaErrorDecode: 5 } },
    })
    for (const excludedSetting of ['delay', 'protection', 'text', 'liveCatchup', 'cmcd', 'cmsd', 'enhancement']) {
      expect(settings.streaming).not.toHaveProperty(excludedSetting)
    }
    expect(settings.streaming?.abr?.maxBitrate).not.toHaveProperty('video')
    expect(settings.streaming?.abr?.autoSwitchBitrate).not.toHaveProperty('video')
  })

  it('uses the balanced preset by default and deeply applies caller settings', () => {
    const harness = dashHarness({
      settings: {
        streaming: {
          buffer: {
            bufferTimeDefault: 24,
          },
        },
      },
    })

    expect(harness.adapter.getSettings()).toMatchObject({
      streaming: {
        buffer: {
          bufferTimeDefault: 24,
          bufferTimeAtTopQuality: 30,
          bufferTimeAtTopQualityLongForm: 60,
        },
        scheduling: {
          scheduleWhilePaused: true,
        },
      },
    })
  })

  it('applies the DASH long-form audio profile for extended playback', () => {
    const settings = dashHarness({ contentType: 'long-form' }).adapter.getSettings()

    expect(settings).toMatchObject({
      streaming: {
        buffer: {
          bufferTimeDefault: 45,
          bufferTimeAtTopQuality: 90,
          bufferTimeAtTopQualityLongForm: 180,
          bufferToKeep: 180,
          longFormContentDurationThreshold: 120,
        },
        fragmentRequestTimeout: 60_000,
        fragmentRequestProgressTimeout: 30_000,
        retryAttempts: {
          MediaSegment: 8,
          InitializationSegment: 8,
        },
      },
    })
  })

  it('applies the DASH live profile for latency catch-up and reconnects', () => {
    const settings = dashHarness({ contentType: 'live' }).adapter.getSettings()

    expect(settings).toMatchObject({
      streaming: {
        delay: {
          useSuggestedPresentationDelay: true,
          liveDelayFragmentCount: 4,
        },
        liveCatchup: {
          enabled: true,
          maxDrift: 12,
          playbackRate: {
            min: -0.1,
            max: 0.1,
          },
        },
        buffer: {
          bufferTimeDefault: 6,
          bufferTimeAtTopQuality: 12,
          bufferToKeep: 45,
        },
        manifestRequestTimeout: 8_000,
        fragmentRequestTimeout: 20_000,
        retryAttempts: {
          MPD: 10,
          MediaSegment: 10,
        },
      },
    })
  })

  it('isolates DASH preset settings between adapters', () => {
    const firstSettings = dashHarness().adapter.getSettings() as {
      streaming?: { buffer?: { bufferTimeDefault?: number } }
    }
    if (!firstSettings.streaming?.buffer) {
      throw new Error('Expected preset buffer settings')
    }
    firstSettings.streaming.buffer.bufferTimeDefault = 999

    expect(dashHarness().adapter.getSettings()).toMatchObject({
      streaming: { buffer: { bufferTimeDefault: 18 } },
    })
  })

  it('initializes dash.js with autoplay disabled and exposes its instance', async () => {
    const harness = dashHarness()
    const engine = await loadDashEngine(harness)

    expect(harness.adapter.dashInstance).toBe(harness.dashPlayers[0])
    expect(harness.dashPlayers[0].initializeCalls[0]).toMatchObject({
      url: '/stream.mpd',
      autoplay: false,
    })

    engine.dispose()
    expect(harness.dashPlayers[0].destroyCalls).toBe(1)
    expect(harness.adapter.dashInstance).toBeUndefined()
  })

  it('rejects unsupported browsers', async () => {
    const harness = dashHarness({ supported: false })

    expect(harness.adapter.isSupported()).toBe(false)
    await expect(harness.adapter.createEngine()).rejects.toMatchObject({
      code: 'PROTOCOL_UNSUPPORTED',
    })
  })

  it('stores deeply merged settings and updates the active player', async () => {
    const harness = dashHarness({
      settings: {
        streaming: {
          buffer: {
            bufferTimeDefault: 20,
            bufferTimeAtTopQuality: 30,
          },
        },
      },
    })

    harness.adapter.updateSettings({
      streaming: {
        buffer: {
          bufferTimeDefault: 40,
        },
      },
    })
    const engine = await loadDashEngine(harness)

    expect(harness.dashPlayers[0].settingsUpdates[0]).toMatchObject({
      streaming: {
        buffer: {
          bufferTimeDefault: 40,
          bufferTimeAtTopQuality: 30,
        },
      },
    })

    harness.adapter.updateSettings({
      streaming: {
        buffer: {
          bufferTimeAtTopQuality: 60,
        },
      },
    })

    expect(harness.dashPlayers[0].settingsUpdates.at(-1)).toMatchObject({
      streaming: {
        buffer: {
          bufferTimeAtTopQuality: 60,
        },
      },
    })
    expect(harness.adapter.getSettings()).toMatchObject({
      streaming: {
        buffer: {
          bufferTimeDefault: 40,
          bufferTimeAtTopQuality: 60,
        },
      },
    })

    const nextLoad = engine.load(new HttpAudioSource('/next.mpd'))
    await Promise.resolve()
    harness.audioElements[0].dispatchEvent(new Event('loadedmetadata'))
    await nextLoad
    expect(harness.dashPlayers[0].destroyCalls).toBe(1)
    expect(harness.dashPlayers[1].settingsUpdates[0]).toMatchObject({
      streaming: { buffer: { bufferTimeDefault: 40, bufferTimeAtTopQuality: 60 } },
    })
    engine.dispose()
  })

  it('translates manifest, quality, segment, and recoverable errors', async () => {
    const harness = dashHarness()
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

    const load = engine.load(new HttpAudioSource('/stream.mpd'))
    await Promise.resolve()
    const dashPlayer = harness.dashPlayers[0]
    dashPlayer.representations = [
      { id: 'audio-64', bandwidth: 64_000, codecs: 'mp4a.40.2' } as Representation,
      { id: 'audio-128', bandwidth: 128_000, codecs: 'mp4a.40.2' } as Representation,
    ]
    dashPlayer.emit(dashEvents.STREAM_INITIALIZED, { error: null, streamInfo: { id: 'stream-1' } })
    dashPlayer.emit(dashEvents.QUALITY_CHANGE_RENDERED, {
      mediaType: 'audio',
      oldRepresentation: dashPlayer.representations[0],
      newRepresentation: dashPlayer.representations[1],
    })
    const request = {
      url: '/segment-1.m4s',
      representation: dashPlayer.representations[1],
      duration: 4,
      mediaType: 'audio',
    }
    dashPlayer.emit(dashEvents.FRAGMENT_LOADING_STARTED, { request })
    dashPlayer.emit(dashEvents.FRAGMENT_LOADING_COMPLETED, { request, error: new Error('404') })
    expect(segmentLoads).toHaveLength(0)
    dashPlayer.emit(dashEvents.FRAGMENT_LOADING_COMPLETED, { request, response: new ArrayBuffer(4) })
    const initRequest = { ...request, url: '/init.m4s', duration: Number.NaN }
    dashPlayer.emit(dashEvents.FRAGMENT_LOADING_STARTED, { request: initRequest })
    dashPlayer.emit(dashEvents.FRAGMENT_LOADING_COMPLETED, { request: initRequest, response: new ArrayBuffer(4) })
    harness.audioElements[0].dispatchEvent(new Event('loadedmetadata'))
    await load
    dashPlayer.emit(dashEvents.ERROR, {
      error: 'download',
      event: { id: 'content', url: '/segment-1.m4s' },
    })

    expect(manifests[0]).toMatchObject({
      protocol: 'dash',
      implementation: 'dash.js',
      url: '/stream.mpd',
      variants: [
        { id: 'audio-64', bitrate: 64_000, codecs: 'mp4a.40.2' },
        { id: 'audio-128', bitrate: 128_000, codecs: 'mp4a.40.2' },
      ],
    })
    expect(variants[0]).toMatchObject({
      previousVariantId: 'audio-64',
      variantId: 'audio-128',
      bitrate: 128_000,
      reason: 'automatic',
    })
    expect(segmentStarts[0]).toMatchObject({ url: '/segment-1.m4s', variantId: 'audio-128', duration: 4 })
    expect(segmentLoads[0]).toMatchObject({ url: '/segment-1.m4s', variantId: 'audio-128', duration: 4 })
    for (const initSegment of [segmentStarts[1], segmentLoads[1]]) {
      expect(initSegment).toMatchObject({ url: '/init.m4s', variantId: 'audio-128' })
      expect(initSegment).not.toHaveProperty('duration')
    }
    expect(streamErrors[0]).toMatchObject({ category: 'segment', isFatal: false })
    expect(fatalErrors).toEqual([])
  })

  it('selects DASH variants through the unified adaptive quality API', async () => {
    const harness = dashHarness()
    const engine = await harness.adapter.createEngine()
    const variantChanges: AudioEngineEvents['variantchange'][] = []
    engine.on('variantchange', payload => variantChanges.push(payload))
    const load = engine.load(new HttpAudioSource('/stream.mpd'))
    await Promise.resolve()
    const dashPlayer = harness.dashPlayers[0]
    dashPlayer.representations = [
      { id: 'audio-low', bandwidth: 64_000, codecs: 'mp4a.40.2' } as Representation,
      { id: 'audio-high', bandwidth: 192_000, codecs: 'mp4a.40.2' } as Representation,
    ]
    dashPlayer.emit(dashEvents.STREAM_INITIALIZED, { error: null, streamInfo: { id: 'stream-1' } })
    harness.audioElements.at(-1)?.dispatchEvent(new Event('loadedmetadata'))
    await load

    expect(engine.getAdaptiveVariants?.()).toEqual([
      { id: 'audio-low', bitrate: 64_000, codecs: 'mp4a.40.2' },
      { id: 'audio-high', bitrate: 192_000, codecs: 'mp4a.40.2' },
    ])

    await engine.setAdaptiveQuality?.('audio-high')
    expect(variantChanges).toHaveLength(0)
    dashPlayer.emit(dashEvents.QUALITY_CHANGE_RENDERED, {
      mediaType: 'audio',
      newRepresentation: dashPlayer.representations[1],
    })
    expect(variantChanges).toHaveLength(1)

    expect(dashPlayer.settingsUpdates.at(-1)).toMatchObject({
      streaming: {
        abr: {
          autoSwitchBitrate: {
            audio: false,
          },
        },
      },
    })
    expect(dashPlayer.representationSelections).toEqual([
      { type: 'audio', id: 'audio-high', shouldSwitch: true },
    ])
    expect(engine.getAdaptiveQualitySelection?.()).toBe('audio-high')
    expect(variantChanges.at(-1)).toMatchObject({
      variantId: 'audio-high',
      bitrate: 192_000,
      reason: 'manual',
    })

    await engine.setAdaptiveQuality?.('auto')

    expect(engine.getAdaptiveQualitySelection?.()).toBe('auto')
    expect(dashPlayer.settingsUpdates.at(-1)).toMatchObject({
      streaming: {
        abr: {
          autoSwitchBitrate: {
            audio: true,
          },
        },
      },
    })
  })

  it('validates early and runtime selections against the vendor bitrate limits', async () => {
    const harness = dashHarness()
    const engine = await loadDashEngine(harness)
    const vendor = harness.dashPlayers[0]
    vendor.representations = [
      { id: 'low', bandwidth: 64_000 } as Representation,
      { id: 'high', bandwidth: 192_000 } as Representation,
    ]
    const manifests = vi.fn()
    const changes = vi.fn()
    engine.on('manifestloaded', manifests)
    engine.on('variantschange', changes)

    // AI modified: metadata can resolve load() before dash.js announces STREAM_INITIALIZED.
    expect(engine.getAdaptiveVariants?.().map(variant => variant.id)).toEqual(['low', 'high'])
    await engine.setAdaptiveQuality?.('high')
    vendor.emit(dashEvents.STREAM_INITIALIZED, {})
    harness.adapter.updateSettings({ streaming: { abr: { maxBitrate: { audio: 64 } } } })
    expect(changes).toHaveBeenCalledExactlyOnceWith([{ id: 'low', bitrate: 64_000, codecs: undefined }])
    expect(engine.getAdaptiveQualitySelection?.()).toBe('auto')
    await expect(engine.setAdaptiveQuality?.('high')).rejects.toMatchObject({ code: 'ADAPTIVE_STREAM_ERROR' })
    expect(vendor.getSettings().streaming?.abr?.autoSwitchBitrate?.audio).toBe(true)
    expect(engine.getAdaptiveVariants?.().map(variant => variant.id)).toEqual(['low'])
    expect(manifests).toHaveBeenCalledTimes(1)
    engine.dispose()
  })

  it('retains manual quality across Periods only while the selected ID remains available', async () => {
    const harness = dashHarness()
    const engine = await loadDashEngine(harness)
    const vendor = harness.dashPlayers[0]
    const manifests = vi.fn()
    const changes = vi.fn()
    engine.on('manifestloaded', manifests)
    engine.on('variantschange', changes)

    vendor.representations = [{ id: 'low', bandwidth: 64_000 } as Representation]
    vendor.emit(dashEvents.STREAM_INITIALIZED, {})
    await engine.setAdaptiveQuality?.('low')
    vendor.periodId = 'second'
    vendor.emit(dashEvents.PERIOD_SWITCH_COMPLETED, {})
    expect(vendor.representationSelections.map(selection => selection.id)).toEqual(['low', 'low'])
    expect(changes).not.toHaveBeenCalled()

    vendor.periodId = 'third'
    vendor.representations = [{ id: 'second-low', bandwidth: 64_000 } as Representation]
    vendor.emit(dashEvents.PERIOD_SWITCH_COMPLETED, {})
    vendor.emit(dashEvents.STREAM_INITIALIZED, {})
    expect(manifests).toHaveBeenCalledTimes(1)
    expect(changes).toHaveBeenCalledExactlyOnceWith([{ id: 'second-low', bitrate: 64_000, codecs: undefined }])
    expect(engine.getAdaptiveQualitySelection?.()).toBe('auto')
    expect(vendor.getSettings().streaming?.abr?.autoSwitchBitrate?.audio).toBe(true)
    engine.dispose()
  })

  it('publishes fatal manifest errors', async () => {
    const harness = dashHarness()
    const engine = await harness.adapter.createEngine()
    const errorCodes: string[] = []
    engine.on('error', error => errorCodes.push(error.code))
    const load = engine.load(new HttpAudioSource('/stream.mpd'))
    const loadExpectation = expect(load).rejects.toMatchObject({ code: 'MANIFEST_ERROR' })
    await Promise.resolve()

    harness.dashPlayers[0].emit(dashEvents.ERROR, {
      error: 'manifestError',
      event: { id: 'parse', message: 'invalid manifest' },
    })
    await loadExpectation

    expect(errorCodes).toEqual(['MANIFEST_ERROR'])
  })

  it.each([
    { error: { code: 28, message: 'initialization segment unavailable' } },
    { error: 'download', event: { id: 'content', url: '/first.m4s' } },
  ])('rejects a failed startup segment before metadata', async (failure) => {
    const harness = dashHarness()
    const engine = await harness.adapter.createEngine()
    const load = engine.load(new HttpAudioSource('/stream.mpd'))
    await Promise.resolve()
    harness.dashPlayers[0].emit(dashEvents.ERROR, failure)
    await expect(load).rejects.toMatchObject({ code: 'SEGMENT_ERROR' })
  })

  it('rejects manifest download failures as fatal errors', async () => {
    const harness = dashHarness()
    const engine = await harness.adapter.createEngine()
    const load = engine.load(new HttpAudioSource('/stream.mpd'))
    const loadExpectation = expect(load).rejects.toMatchObject({ code: 'MANIFEST_ERROR' })
    await Promise.resolve()

    harness.dashPlayers[0].emit(dashEvents.ERROR, {
      error: 'download',
      event: { id: 'manifest', url: '/stream.mpd' },
    })

    await loadExpectation
  })

  it('reuses an analyzed dash.js engine across cross-origin manifests', async () => {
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
      const dashEngine = await loadDashEngine(dashHarness())
      dashEngine.createAnalyzer?.()

      expect((dashEngine as MediaElementAudioEngine).needsFreshElement(new HttpAudioSource('https://cdn.example/stream.mpd'))).toBe(false)
      dashEngine.dispose()
    }
    finally {
      vi.unstubAllGlobals()
    }
  })
})
