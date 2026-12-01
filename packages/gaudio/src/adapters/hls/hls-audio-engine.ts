// @env browser

import type Hls from 'hls.js'
import type {
  ErrorData,
  ErrorDetails,
  FragLoadedData,
  FragLoadingData,
  HlsConfig,
  Level,
  LevelsUpdatedData,
  LevelSwitchedData,
  ManifestParsedData,
} from 'hls.js'
import type { GAudioErrorCode } from '../../errors/errors'
import type { AudioSource } from '../../source/audio-source'
import type {
  AdaptivePlaybackInfo,
  AdaptiveQualitySelection,
  AdaptiveStreamError,
  AdaptiveVariant,
} from '../adaptive-audio-types'
import { MediaElementAudioEngine } from '../../engine/media-element-audio-engine'
import { GAudioError } from '../../errors/errors'

type HlsEvents = typeof import('hls.js').Events
type HlsErrorTypes = typeof import('hls.js').ErrorTypes

export type HlsPlaybackImplementation = 'native' | 'hls.js'

export interface HlsEngineRuntime {
  createHls: (config: Partial<HlsConfig>) => Hls
  events: HlsEvents
  errorTypes: HlsErrorTypes
}

interface HlsAudioEngineOptions {
  implementation: HlsPlaybackImplementation
  getConfig: () => Partial<HlsConfig>
  audioElement: HTMLAudioElement
  hlsRuntime?: HlsEngineRuntime
  onHlsInstanceChange: (instance: Hls | undefined) => void
  onDispose: () => void
}

export interface HlsReloadOptions {
  restorePosition: boolean
  resumePlayback?: boolean
}

interface PendingHlsRestore {
  seekTarget?: { seconds: number, fast: boolean }
  resumePlayback: boolean
  waitingForPosition?: Promise<void>
}

export class HlsAudioEngine extends MediaElementAudioEngine {
  protected override readonly isMediaSourcePlayback: boolean
  private readonly implementation: HlsPlaybackImplementation
  private readonly hlsRuntime?: HlsEngineRuntime
  private readonly onHlsInstanceChange: (instance: Hls | undefined) => void
  private readonly onDispose: () => void
  private readonly getConfig: () => Partial<HlsConfig>
  private hls?: Hls
  private activeUrl?: string
  private previousVariantId?: string
  private adaptiveVariants: AdaptiveVariant[] = []
  private requestedVariantId?: string
  private rejectMetadataWait?: (error: GAudioError) => void
  private levelIds = new WeakMap<Level, string>()
  private readonly usedLevelIds = new Set<string>()
  private reloadRequestId = 0
  private pendingRestore?: PendingHlsRestore

  constructor(options: HlsAudioEngineOptions) {
    super(options.audioElement)
    this.implementation = options.implementation
    this.isMediaSourcePlayback = options.implementation === 'hls.js'
    this.getConfig = options.getConfig
    this.hlsRuntime = options.hlsRuntime
    this.onHlsInstanceChange = options.onHlsInstanceChange
    this.onDispose = options.onDispose
  }

  async reload(options: HlsReloadOptions): Promise<void> {
    if (this.implementation !== 'hls.js' || !this.activeUrl) {
      return
    }

    // AI modified: a superseded reload has already detached the element; keep its latest playback intent.
    const previous = this.pendingRestore
    const restore: PendingHlsRestore = {
      seekTarget: options.restorePosition
        ? previous ? previous.seekTarget : { seconds: this.getCurrentTime(), fast: false }
        : undefined,
      resumePlayback: options.resumePlayback ?? previous?.resumePlayback ?? !this.isPaused(),
    }
    this.pendingRestore = restore
    const reloadRequestId = ++this.reloadRequestId
    this.rejectMetadataWait?.(new GAudioError('LOAD_ABORTED', 'HLS reload was superseded'))
    // AI modified: native media and hls.js both use the engine error channel during a reload.
    let reportedError: GAudioError | undefined
    const unsubscribe = this.on('error', (error) => {
      reportedError = error
      this.rejectMetadataWait?.(error)
    })

    try {
      // AI modified: a reloaded hls.js instance starts a fresh manifest and variant lifecycle.
      this.previousVariantId = undefined
      this.adaptiveVariants = []
      this.requestedVariantId = undefined
      restore.waitingForPosition = this.restoreAfterMetadata(this.activeUrl, restore, reloadRequestId)
      await restore.waitingForPosition
      this.assertCurrentReload(reloadRequestId)
      if (restore.resumePlayback) {
        await super.play()
        this.assertCurrentReload(reloadRequestId)
      }
    }
    catch (error) {
      this.assertCurrentReload(reloadRequestId)
      const playerError = error instanceof GAudioError
        ? error
        : new GAudioError('ADAPTIVE_STREAM_ERROR', 'HLS configuration reload failed', error)
      if (playerError.code !== 'LOAD_ABORTED' && !reportedError) {
        this.events.emit('error', playerError)
      }
      throw reportedError ?? playerError
    }
    finally {
      unsubscribe()
      if (this.pendingRestore === restore) {
        this.pendingRestore = undefined
      }
    }
  }

  private async restoreAfterMetadata(url: string, restore: PendingHlsRestore, reloadRequestId: number): Promise<void> {
    await this.reloadManifest(url)
    this.assertCurrentReload(reloadRequestId)
    restore.waitingForPosition = undefined
    const target = restore.seekTarget
    if (target && Number.isFinite(target.seconds)) {
      try {
        if (target.fast && typeof this.audioElement.fastSeek === 'function') {
          await super.fastSeek(target.seconds)
        }
        else {
          await super.seek(target.seconds)
        }
      }
      catch (error) {
        if (restore.seekTarget === target || !(error instanceof GAudioError && error.code === 'LOAD_ABORTED')) {
          throw error
        }
      }
    }
  }

  override async play(): Promise<void> {
    if (this.pendingRestore) {
      this.pendingRestore.resumePlayback = true
    }
    await super.play()
  }

  override pause(): void {
    if (this.pendingRestore) {
      this.pendingRestore.resumePlayback = false
    }
    super.pause()
  }

  override stop(): void {
    if (this.pendingRestore) {
      this.pendingRestore.seekTarget = undefined
      this.pendingRestore.resumePlayback = false
    }
    super.stop()
  }

  override async seek(seconds: number): Promise<void> {
    await (this.deferReloadSeek(seconds, false) ?? super.seek(seconds))
  }

  override async fastSeek(seconds: number): Promise<void> {
    await (this.deferReloadSeek(seconds, true) ?? super.fastSeek(seconds))
  }

  private deferReloadSeek(seconds: number, fast: boolean): Promise<void> | undefined {
    const restore = this.pendingRestore
    if (!restore) {
      return undefined
    }
    // AI modified: wait for the replacement media; superseded seeks must not report success.
    const target = { seconds, fast }
    restore.seekTarget = target
    return restore.waitingForPosition?.then(() => {
      if (restore.seekTarget !== target) {
        throw new GAudioError('LOAD_ABORTED', 'HLS seek was superseded')
      }
    })
  }

  override dispose(): void {
    super.dispose()
    this.onDispose()
  }

  override needsFreshElement(source: AudioSource): boolean {
    // AI modified: hls.js feeds a same-origin MediaSource stream, whereas native HLS attaches the URL directly.
    return this.implementation === 'native' ? super.needsFreshElement(source) : false
  }

  getActiveAdaptivePlayback(): AdaptivePlaybackInfo | undefined {
    return this.activeUrl
      ? { protocol: 'hls', implementation: this.implementation }
      : undefined
  }

  getAdaptiveVariants(): readonly AdaptiveVariant[] {
    return this.adaptiveVariants
  }

  getAdaptiveQualitySelection(): AdaptiveQualitySelection {
    // AI modified: hls.js may return to ABR after a failed manual level without a new application request.
    return this.adaptiveVariants[this.hls?.manualLevel ?? -1]?.id ?? 'auto'
  }

  async setAdaptiveQuality(variantId: AdaptiveQualitySelection): Promise<void> {
    if (this.implementation !== 'hls.js' || !this.hls) {
      throw new GAudioError('PROTOCOL_UNSUPPORTED', 'Manual HLS quality selection requires hls.js playback')
    }

    if (variantId === 'auto') {
      this.hls.loadLevel = -1
      this.requestedVariantId = undefined
      return
    }

    const levelIndex = this.adaptiveVariants.findIndex(variant => variant.id === variantId)
    if (levelIndex < 0) {
      throw new GAudioError('ADAPTIVE_STREAM_ERROR', `HLS variant ${variantId} is unavailable`)
    }

    // AI modified: let LEVEL_SWITCHED publish the actual change, including synchronous vendor callbacks.
    this.requestedVariantId = variantId
    this.hls.nextLevel = levelIndex
  }

  protected override attachSourceUrl(url: string): void {
    this.activeUrl = url
    this.previousVariantId = undefined
    this.adaptiveVariants = []
    this.requestedVariantId = undefined

    if (this.implementation === 'native') {
      super.attachSourceUrl(url)
    }
    else {
      this.createHlsInstance(url)
    }

    this.events.emit('adaptivechange', {
      protocol: 'hls',
      implementation: this.implementation,
    })
  }

  protected override detachSourceUrl(): void {
    this.reloadRequestId += 1
    this.rejectMetadataWait?.(new GAudioError('LOAD_ABORTED', 'HLS reload was interrupted by source removal'))
    this.pendingRestore = undefined
    this.activeUrl = undefined
    this.previousVariantId = undefined
    this.adaptiveVariants = []
    this.requestedVariantId = undefined
    this.destroyHlsInstance()
    super.detachSourceUrl()
  }

  private createHlsInstance(url: string): void {
    if (!this.hlsRuntime) {
      throw new GAudioError('PROTOCOL_UNSUPPORTED', 'hls.js runtime is unavailable')
    }

    const hls = this.hlsRuntime.createHls(this.getConfig())
    const events = this.hlsRuntime.events
    this.hls = hls
    this.onHlsInstanceChange(hls)
    hls.on(events.MANIFEST_PARSED, this.handleManifestParsed)
    hls.on(events.LEVELS_UPDATED, this.handleLevelsChanged)
    hls.on(events.LEVEL_SWITCHED, this.handleLevelSwitched)
    hls.on(events.FRAG_LOADING, this.handleFragmentLoading)
    hls.on(events.FRAG_LOADED, this.handleFragmentLoaded)
    hls.on(events.ERROR, this.handleHlsError)
    hls.attachMedia(this.audioElement)
    hls.loadSource(url)
  }

  private destroyHlsInstance(): void {
    this.levelIds = new WeakMap()
    this.usedLevelIds.clear()
    this.hls?.destroy()
    this.hls = undefined
    this.onHlsInstanceChange(undefined)
  }

  private assertCurrentReload(reloadRequestId: number): void {
    if (reloadRequestId !== this.reloadRequestId) {
      throw new GAudioError('LOAD_ABORTED', 'HLS reload was superseded')
    }
  }

  private reloadManifest(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const abortController = new AbortController()
      const finish = (): void => {
        abortController.abort()
        this.rejectMetadataWait = undefined
        resolve()
      }
      this.rejectMetadataWait = (error): void => {
        abortController.abort()
        this.rejectMetadataWait = undefined
        reject(error)
      }
      this.audioElement.addEventListener('loadedmetadata', finish, {
        once: true,
        signal: abortController.signal,
      })
      try {
        // AI modified: synchronous vendor failures must settle the same wait as metadata and fatal events.
        this.destroyHlsInstance()
        this.createHlsInstance(url)
      }
      catch (cause) {
        this.rejectMetadataWait?.(new GAudioError('ADAPTIVE_STREAM_ERROR', 'HLS reload failed to attach', cause))
      }
    })
  }

  private readonly handleManifestParsed = (_event: HlsEvents['MANIFEST_PARSED'], payload: ManifestParsedData): void => {
    this.updatePlayableLevels(payload.levels)
    this.events.emit('manifestloaded', {
      protocol: 'hls',
      implementation: 'hls.js',
      url: this.hls?.url ?? this.activeUrl ?? '',
      variants: this.adaptiveVariants,
    })
  }

  private readonly handleLevelsChanged = (_event: HlsEvents['LEVELS_UPDATED'], payload: LevelsUpdatedData): void => {
    // AI modified: level availability can change without loading another manifest.
    this.updatePlayableLevels(payload.levels)
    this.events.emit('variantschange', this.adaptiveVariants)
  }

  private updatePlayableLevels(levels: Level[]): void {
    // AI modified: hls.js can remove or reorder levels while a stream is playing. Keep surviving IDs stable.
    this.adaptiveVariants = levels.map((level, index) => {
      let id = this.levelIds.get(level)
      if (id === undefined) {
        let candidate = level.id ?? index
        while (this.usedLevelIds.has(String(candidate))) {
          candidate += 1
        }
        id = String(candidate)
        this.usedLevelIds.add(id)
        this.levelIds.set(level, id)
      }
      return { id, bitrate: level.bitrate, codecs: level.audioCodec ?? level.videoCodec }
    })
    if (this.hls?.autoLevelEnabled) {
      this.requestedVariantId = undefined
    }
    if (this.hls && this.requestedVariantId !== undefined) {
      const index = this.adaptiveVariants.findIndex(variant => variant.id === this.requestedVariantId)
      if (index < 0) {
        this.requestedVariantId = undefined
        this.hls.loadLevel = -1
      }
      else if (this.hls.manualLevel !== index) {
        this.hls.nextLevel = index
      }
    }
  }

  private readonly handleLevelSwitched = (_event: HlsEvents['LEVEL_SWITCHED'], payload: LevelSwitchedData): void => {
    const variantId = this.adaptiveVariants[payload.level]?.id ?? String(payload.level)
    const level = this.hls?.levels[payload.level]
    this.events.emit('variantchange', {
      protocol: 'hls',
      implementation: 'hls.js',
      previousVariantId: this.previousVariantId,
      variantId,
      bitrate: level?.bitrate,
      reason: this.getAdaptiveQualitySelection() === variantId ? 'manual' : this.previousVariantId === undefined ? 'initial' : 'automatic',
    })
    this.previousVariantId = variantId
  }

  private readonly handleFragmentLoading = (_event: HlsEvents['FRAG_LOADING'], payload: FragLoadingData): void => {
    this.events.emit('segmentloadstart', {
      protocol: 'hls',
      implementation: 'hls.js',
      url: payload.frag.url,
      variantId: this.adaptiveVariants[payload.frag.level]?.id,
      duration: payload.frag.duration,
    })
  }

  private readonly handleFragmentLoaded = (_event: HlsEvents['FRAG_LOADED'], payload: FragLoadedData): void => {
    this.events.emit('segmentloaded', {
      protocol: 'hls',
      implementation: 'hls.js',
      url: payload.frag.url,
      variantId: this.adaptiveVariants[payload.frag.level]?.id,
      duration: payload.frag.duration,
    })
  }

  private readonly handleHlsError = (_event: HlsEvents['ERROR'], payload: ErrorData): void => {
    const streamError: AdaptiveStreamError = {
      protocol: 'hls',
      implementation: 'hls.js',
      category: this.errorCategory(payload),
      isFatal: payload.fatal,
      code: payload.details,
      cause: payload,
    }
    this.events.emit('streamerror', streamError)

    if (payload.fatal) {
      const errorCode = this.fatalErrorCode(payload.details)
      const error = new GAudioError(errorCode, `HLS playback failed: ${payload.details}`, payload)
      this.events.emit('error', error)
      this.rejectActiveLoad(error)
    }
  }

  private errorCategory(payload: ErrorData): AdaptiveStreamError['category'] {
    if (payload.details.includes('manifest')) {
      return 'manifest'
    }
    if (payload.details.includes('frag')) {
      return 'segment'
    }
    if (this.hlsRuntime && payload.type === this.hlsRuntime.errorTypes.NETWORK_ERROR) {
      return 'network'
    }
    if (this.hlsRuntime && payload.type === this.hlsRuntime.errorTypes.MEDIA_ERROR) {
      return 'media'
    }
    return 'other'
  }

  private fatalErrorCode(details: ErrorDetails): GAudioErrorCode {
    if (details.includes('manifest')) {
      return 'MANIFEST_ERROR'
    }
    if (details.includes('frag')) {
      return 'SEGMENT_ERROR'
    }
    return 'ADAPTIVE_STREAM_ERROR'
  }
}
