// @env browser

import type {
  ErrorEvent as DashErrorEvent,
  FragmentLoadingCompletedEvent,
  FragmentRequest,
  MediaPlayerClass,
  MediaPlayerErrors,
  MediaPlayerEvent,
  MediaPlayerEvents,
  MediaPlayerSettingClass,
  QualityChangeRenderedEvent,
  Representation,
} from 'dashjs'
import type { GAudioErrorCode } from '../../errors/errors'
import type {
  AdaptivePlaybackInfo,
  AdaptiveQualitySelection,
  AdaptiveStreamError,
  AdaptiveVariant,
} from '../adaptive-audio-types'
import { MediaElementAudioEngine } from '../../engine/media-element-audio-engine'
import { GAudioError } from '../../errors/errors'

interface DashAudioEngineOptions {
  getSettings: () => MediaPlayerSettingClass
  audioElement: HTMLAudioElement
  createDashPlayer: () => MediaPlayerClass
  events: MediaPlayerEvents
  errors: MediaPlayerErrors
  onDashInstanceChange: (instance: MediaPlayerClass | undefined) => void
  onDispose: () => void
}

interface DashFragmentRequest extends Pick<FragmentRequest, 'duration' | 'mediaType' | 'url'> {
  // AI modified: dash.js 5 attaches the representation object; some request shapes expose its ID directly.
  representation?: Pick<Representation, 'id'> | null
  representationId?: string
}

export class DashAudioEngine extends MediaElementAudioEngine {
  protected override readonly isMediaSourcePlayback = true
  private readonly createDashPlayer: () => MediaPlayerClass
  private readonly dashEvents: MediaPlayerEvents
  private readonly dashErrors: MediaPlayerErrors
  private readonly onDashInstanceChange: (instance: MediaPlayerClass | undefined) => void
  private readonly onDispose: () => void
  private readonly getSettings: () => MediaPlayerSettingClass
  private dashPlayer?: MediaPlayerClass
  private activeUrl?: string
  private publishedVariants?: readonly AdaptiveVariant[]
  private manualQuality?: { id: string, periodId: string }

  constructor(options: DashAudioEngineOptions) {
    super(options.audioElement)
    this.getSettings = options.getSettings
    this.createDashPlayer = options.createDashPlayer
    this.dashEvents = options.events
    this.dashErrors = options.errors
    this.onDashInstanceChange = options.onDashInstanceChange
    this.onDispose = options.onDispose
  }

  updateSettings(settings: MediaPlayerSettingClass): void {
    this.dashPlayer?.updateSettings(settings)
    if (settings.streaming?.abr?.autoSwitchBitrate?.audio === true) {
      this.manualQuality = undefined
    }
    this.syncAudioVariants()
  }

  getActiveAdaptivePlayback(): AdaptivePlaybackInfo | undefined {
    return this.activeUrl
      ? { protocol: 'dash', implementation: 'dash.js' }
      : undefined
  }

  getAdaptiveVariants(): readonly AdaptiveVariant[] {
    // AI modified: the filtered DASH catalog is available before STREAM_INITIALIZED and changes with ABR limits.
    return this.dashPlayer?.isReady()
      ? this.dashPlayer.getRepresentationsByType('audio').map(representation => ({
          id: representation.id,
          bitrate: representation.bandwidth,
          codecs: representation.codecs ?? undefined,
        }))
      : []
  }

  getAdaptiveQualitySelection(): AdaptiveQualitySelection {
    const player = this.dashPlayer
    if (!player?.isReady() || player.getSettings().streaming?.abr?.autoSwitchBitrate?.audio !== false) {
      return 'auto'
    }
    return this.manualQuality?.id ?? player.getCurrentRepresentationForType('audio')?.id ?? 'auto'
  }

  async setAdaptiveQuality(variantId: AdaptiveQualitySelection): Promise<void> {
    if (!this.dashPlayer) {
      throw new GAudioError('PROTOCOL_UNSUPPORTED', 'Manual DASH quality selection requires active dash.js playback')
    }

    if (variantId === 'auto') {
      this.enableAutomaticQuality()
      return
    }

    const isAvailable = this.getAdaptiveVariants().some(variant => variant.id === variantId)
    const activeStream = isAvailable && this.dashPlayer.getActiveStream()
    if (!activeStream) {
      throw new GAudioError('ADAPTIVE_STREAM_ERROR', `DASH variant ${variantId} is unavailable`)
    }

    // AI modified: let the vendor accept the current Period's ID before committing the manual mode.
    this.dashPlayer.setRepresentationForTypeById('audio', variantId, true)
    this.dashPlayer.updateSettings({ streaming: { abr: { autoSwitchBitrate: { audio: false } } } })
    this.manualQuality = { id: variantId, periodId: activeStream.getId() }
  }

  override dispose(): void {
    super.dispose()
    this.onDispose()
  }

  override needsFreshElement(): boolean {
    // AI modified: dash.js always feeds the media element through a same-origin MediaSource stream.
    return false
  }

  protected override attachSourceUrl(url: string): void {
    // AI modified: dash.js CMCD code expects an absolute URL even when callers pass app-relative paths.
    const playbackUrl = globalThis.location === undefined
      ? url
      : new URL(url, globalThis.location.href).href
    this.activeUrl = playbackUrl
    this.publishedVariants = undefined
    this.manualQuality = undefined
    const dashPlayer = this.createDashPlayer()
    this.dashPlayer = dashPlayer
    this.onDashInstanceChange(dashPlayer)
    dashPlayer.on(this.dashEvents.STREAM_INITIALIZED, this.syncAudioVariants)
    dashPlayer.on(this.dashEvents.PERIOD_SWITCH_COMPLETED, this.syncAudioVariants)
    dashPlayer.on(this.dashEvents.STREAM_UPDATED, this.syncAudioVariants)
    dashPlayer.on(this.dashEvents.QUALITY_CHANGE_RENDERED, this.handleQualityChangeRendered)
    dashPlayer.on(this.dashEvents.FRAGMENT_LOADING_STARTED, this.handleFragmentLoadingStarted)
    dashPlayer.on(this.dashEvents.FRAGMENT_LOADING_COMPLETED, this.handleFragmentLoadingCompleted)
    dashPlayer.on(this.dashEvents.ERROR, this.handleDashError)
    // AI modified: same-protocol loads reuse this engine but create a new vendor player.
    dashPlayer.updateSettings(this.getSettings())
    dashPlayer.initialize(this.audioElement, playbackUrl, false)
    this.events.emit('adaptivechange', {
      protocol: 'dash',
      implementation: 'dash.js',
    })
  }

  protected override detachSourceUrl(): void {
    this.activeUrl = undefined
    this.publishedVariants = undefined
    this.manualQuality = undefined
    // AI modified: each source owns a dash.js instance; remove our callbacks before destroying it.
    if (this.dashPlayer) {
      this.dashPlayer.off(this.dashEvents.STREAM_INITIALIZED, this.syncAudioVariants)
      this.dashPlayer.off(this.dashEvents.PERIOD_SWITCH_COMPLETED, this.syncAudioVariants)
      this.dashPlayer.off(this.dashEvents.STREAM_UPDATED, this.syncAudioVariants)
      this.dashPlayer.off(this.dashEvents.QUALITY_CHANGE_RENDERED, this.handleQualityChangeRendered)
      this.dashPlayer.off(this.dashEvents.FRAGMENT_LOADING_STARTED, this.handleFragmentLoadingStarted)
      this.dashPlayer.off(this.dashEvents.FRAGMENT_LOADING_COMPLETED, this.handleFragmentLoadingCompleted)
      this.dashPlayer.off(this.dashEvents.ERROR, this.handleDashError)
      this.dashPlayer.destroy()
    }
    this.dashPlayer = undefined
    this.onDashInstanceChange(undefined)
    super.detachSourceUrl()
  }

  private enableAutomaticQuality(): void {
    this.dashPlayer?.updateSettings({ streaming: { abr: { autoSwitchBitrate: { audio: true } } } })
    this.manualQuality = undefined
  }

  private readonly syncAudioVariants = (event?: MediaPlayerEvent): void => {
    const player = this.dashPlayer
    const stream = player?.isReady() && player.getActiveStream()
    if (!player || !stream) {
      return
    }
    const variants = this.getAdaptiveVariants()
    const previous = this.publishedVariants
    const manual = this.manualQuality
    // AI modified: a bitrate cap or new Period can remove a previously selected representation.
    if (manual) {
      if (!variants.some(variant => variant.id === manual.id)) {
        this.enableAutomaticQuality()
      }
      else if (manual.periodId !== stream.getId()) {
        player.setRepresentationForTypeById('audio', manual.id, true)
        manual.periodId = stream.getId()
      }
    }
    // A completed manifest can contain no audio; earlier updates may simply be waiting for its tracks.
    if (!previous && !variants.length && event?.type !== this.dashEvents.STREAM_INITIALIZED) {
      return
    }
    this.publishedVariants = variants
    if (!previous) {
      this.events.emit('manifestloaded', { protocol: 'dash', implementation: 'dash.js', url: this.activeUrl ?? '', variants })
    }
    else if (variants.length !== previous.length || variants.some((variant, index) => {
      const old = previous[index]
      return variant.id !== old.id || variant.bitrate !== old.bitrate || variant.codecs !== old.codecs
    })) {
      this.events.emit('variantschange', variants)
    }
  }

  private readonly handleQualityChangeRendered = (payload: QualityChangeRenderedEvent): void => {
    if (payload.mediaType !== 'audio') {
      return
    }

    this.events.emit('variantchange', {
      protocol: 'dash',
      implementation: 'dash.js',
      previousVariantId: payload.oldRepresentation?.id,
      variantId: payload.newRepresentation?.id,
      bitrate: payload.newRepresentation?.bandwidth,
      reason: payload.newRepresentation?.id === this.getAdaptiveQualitySelection() ? 'manual' : payload.oldRepresentation ? 'automatic' : 'initial',
    })
  }

  private readonly handleFragmentLoadingStarted = (payload: { request: DashFragmentRequest }): void => {
    this.publishAudioSegment('segmentloadstart', payload.request)
  }

  private readonly handleFragmentLoadingCompleted = (payload: FragmentLoadingCompletedEvent & { error?: unknown }): void => {
    // AI modified: dash.js also emits completion when the fragment request fails.
    if (payload.error || !payload.response) {
      return
    }
    this.publishAudioSegment('segmentloaded', payload.request)
  }

  private publishAudioSegment(eventName: 'segmentloadstart' | 'segmentloaded', request: DashFragmentRequest): void {
    if (request.mediaType !== 'audio') {
      return
    }
    this.events.emit(eventName, {
      protocol: 'dash',
      implementation: 'dash.js',
      url: request.url ?? undefined,
      variantId: request.representation?.id ?? request.representationId,
      // AI modified: initialization segments have no playback duration and dash.js reports NaN.
      ...(Number.isFinite(request.duration) && request.duration >= 0 ? { duration: request.duration } : {}),
    })
  }

  private readonly handleDashError = (payload: DashErrorEvent): void => {
    const category = this.errorCategory(payload)
    // AI modified: dash.js continues composing periods after clock sync fails and can play audio without captions.
    const isAdvisory = typeof payload.error === 'object' && (
      payload.error.code === this.dashErrors.TIME_SYNC_FAILED_ERROR_CODE
      || payload.error.code === this.dashErrors.TIMED_TEXT_ERROR_ID_PARSE_CODE
    )
    const isFatal = !isAdvisory && (payload.error !== 'download' || category === 'manifest' || this.audioElement.readyState === 0)
    const streamError: AdaptiveStreamError = {
      protocol: 'dash',
      implementation: 'dash.js',
      category,
      isFatal,
      code: this.dashErrorCode(payload),
      cause: payload,
    }
    this.events.emit('streamerror', streamError)

    if (isFatal) {
      const errorCode = this.fatalErrorCode(category)
      const error = new GAudioError(errorCode, `DASH playback failed: ${streamError.code ?? 'unknown error'}`, payload)
      this.events.emit('error', error)
      this.rejectActiveLoad(error)
    }
  }

  private errorCategory(payload: DashErrorEvent): AdaptiveStreamError['category'] {
    if (payload.error === 'manifestError') {
      return 'manifest'
    }
    if (payload.error === 'download') {
      const downloadId = payload.event.id.toLowerCase()
      if (downloadId.includes('manifest')) {
        return 'manifest'
      }
      return downloadId.includes('content') || downloadId.includes('initialization')
        ? 'segment'
        : 'network'
    }
    if (typeof payload.error === 'object') {
      switch (payload.error.code) {
        case this.dashErrors.DOWNLOAD_ERROR_ID_MANIFEST_CODE:
        case this.dashErrors.MANIFEST_LOADER_LOADING_FAILURE_ERROR_CODE:
        case this.dashErrors.MANIFEST_LOADER_PARSING_FAILURE_ERROR_CODE:
        case this.dashErrors.MANIFEST_ERROR_ID_PARSE_CODE:
        case this.dashErrors.MANIFEST_ERROR_ID_NOSTREAMS_CODE:
          return 'manifest'
        case this.dashErrors.DOWNLOAD_ERROR_ID_CONTENT_CODE:
        case this.dashErrors.DOWNLOAD_ERROR_ID_INITIALIZATION_CODE:
        case this.dashErrors.FRAGMENT_LOADER_LOADING_FAILURE_ERROR_CODE:
          return 'segment'
        case this.dashErrors.URL_RESOLUTION_FAILED_GENERIC_ERROR_CODE:
          return 'network'
        default:
          return 'media'
      }
    }
    return 'other'
  }

  private dashErrorCode(payload: DashErrorEvent): string | undefined {
    if (typeof payload.error === 'object') {
      return String(payload.error.code)
    }
    if ('event' in payload && typeof payload.event === 'object' && payload.event && 'id' in payload.event) {
      return String(payload.event.id)
    }
    return payload.error
  }

  private fatalErrorCode(category: AdaptiveStreamError['category']): GAudioErrorCode {
    if (category === 'manifest') {
      return 'MANIFEST_ERROR'
    }
    if (category === 'segment') {
      return 'SEGMENT_ERROR'
    }
    if (category === 'network') {
      return 'NETWORK_ERROR'
    }
    return 'ADAPTIVE_STREAM_ERROR'
  }
}
