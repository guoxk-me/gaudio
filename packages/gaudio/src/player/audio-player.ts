import type { AdaptivePlaybackInfo, AdaptiveQualitySelection, AdaptiveVariant } from '../adapters/adaptive-audio-types'
import type { AudioAnalyzer } from '../analysis/audio-analyzer'
import type { AudioEngine, AudioEngineEvents } from '../engine/audio-engine'
import type { AudioFormatSupport, PreloadMode, TimeRange } from '../engine/audio-engine-types'
import type { AudioSource, AudioSourceInput } from '../source/audio-source'
import type { AudioPlayerEvents } from './audio-player-events'
import type { AudioPlayerAnalyzerOptions, AudioPlayerOptions, PlaybackState } from './audio-player-options'
import type { AudioPlaylistNavigationOptions, AudioPlaylistOptions, AudioPlaylistRepeatMode, AudioPlaylistTrack, AudioTrack, AudioTrackSelectionOptions } from './audio-playlist'
import type { AudioMediaSessionMetadata, AudioMediaSessionOptions } from './browser-media-session'
import { audioEngineEventNames } from '../engine/audio-engine'
import { AudioEngineRouter } from '../engine/audio-engine-router'
import { GAudioError } from '../errors/errors'
import { EventEmitter } from '../events/event-emitter'
import { HttpAudioSource } from '../source/http-audio-source'
import { BrowserMediaSession } from './browser-media-session'

const defaultAnalyzerFftSize = 2048

interface LoadPosition {
  seconds: number
  method: 'seek' | 'fastSeek'
  resolve?: () => void
  reject?: (cause: unknown) => void
}

/** High-level controller for loading, playing, observing, and switching audio sources. */
export class AudioPlayer {
  private readonly events = new EventEmitter<AudioPlayerEvents>()
  private readonly removeEngineListeners: Array<() => void> = []
  private readonly engine: AudioEngine
  private readonly analyzerOptions?: AudioPlayerAnalyzerOptions
  private readonly mediaSession?: BrowserMediaSession
  private analyzer?: AudioAnalyzer
  private mediaSessionMetadata?: AudioMediaSessionMetadata
  private source?: AudioSource
  private playlist: readonly AudioPlaylistTrack[] = []
  private autoAdvance = true
  private repeatMode: AudioPlaylistRepeatMode = 'off'
  private playlistIndex = -1
  private selectedAudioTrackId?: string
  private state: PlaybackState = 'idle'
  private loadRequestId = 0
  private playbackIntentId = 0
  private publishedErrorCount = 0
  private pendingLoad?: { completion: Promise<void>, shouldPlay: boolean, position?: LoadPosition }
  private rejectCandidate?: (error: GAudioError) => void
  private isDisposed = false
  private hasLoadedSource = false
  private shouldAutoplay: boolean

  /**
   * Creates an audio player.
   *
   * @param options Initial source, playback settings, and adaptive adapters.
   * @param engine Optional custom engine. It cannot be combined with `options.adapters`.
   * @throws {TypeError} When both a custom engine and adaptive adapters are supplied.
   * @throws {RangeError} When the initial volume or playback rate is invalid.
   */
  constructor(options: AudioPlayerOptions = {}, engine?: AudioEngine) {
    if (engine && options.adapters?.length) {
      throw new TypeError('AudioPlayer cannot combine adapters with an explicit custom engine')
    }

    this.analyzerOptions = this.playerAnalyzerOptions(options.analyzer)
    this.engine = engine ?? new AudioEngineRouter({ adapters: options.adapters })
    this.mediaSessionMetadata = typeof options.mediaSession === 'object' && options.mediaSession.metadata
      ? {
          title: options.mediaSession.metadata.title,
          artist: options.mediaSession.metadata.artist,
          album: options.mediaSession.metadata.album,
          artwork: options.mediaSession.metadata.artwork?.map(artwork => ({
            src: artwork.src,
            sizes: artwork.sizes,
            type: artwork.type,
          })),
        }
      : undefined
    this.shouldAutoplay = options.autoplay ?? false

    try {
      if (options.source) {
        this.source = this.audioSourceForInput(options.source)
      }

      // AI modified: CORS is a transport decision shared by current and future media elements.
      if (options.crossOrigin !== undefined) {
        this.engine.setCrossOrigin?.(options.crossOrigin)
      }
      this.engine.setPreload(options.preload ?? 'metadata')
      // AI modified: disable engine-native autoplay so load() owns the observable playback attempt.
      this.engine.setAutoplay(false)
      this.engine.setMuted(options.muted ?? false)
      this.engine.setLoop(options.loop ?? false)
      this.setVolume(options.volume ?? 1)
      this.setPlaybackRate(options.playbackRate ?? 1)
      this.engine.setPreservesPitch(options.preservesPitch ?? true)

      // AI modified: derive public state from engine lifecycle events instead of method calls.
      this.connectEngineEvents()
      // AI modified: opt-in Media Session support lets system controls call the stable AudioPlayer API.
      this.mediaSession = this.createMediaSession(options.mediaSession)
      this.mediaSession?.setPlaybackState(this.state)
      this.updateMediaSessionMetadata()
      this.updateMediaSessionPosition()
    }
    catch (error) {
      // AI modified: failed construction must release adapters claimed by an internally owned router.
      if (!engine) {
        this.engine.dispose()
      }
      throw error
    }
  }

  /** @returns The current public playback lifecycle state. */
  getState(): PlaybackState {
    return this.state
  }

  /** @returns The current configured source, or `undefined` when none is configured. */
  getSource(): AudioSource | undefined {
    return this.source
  }

  /** @returns The current playlist tracks. */
  getPlaylist(): readonly AudioPlaylistTrack[] {
    return this.playlist
  }

  /** @returns The selected playlist index, or `-1` when no playlist is active. */
  getPlaylistIndex(): number {
    return this.playlistIndex
  }

  /** @returns Whether playlist playback automatically continues when a track ends. */
  getAutoAdvance(): boolean {
    return this.autoAdvance
  }

  /**
   * Controls whether playlist playback automatically continues when a track ends.
   *
   * @param shouldAutoAdvance `true` to continue playlist playback automatically after `ended`.
   */
  setAutoAdvance(shouldAutoAdvance: boolean): void {
    this.assertActive()
    // AI modified: allow toggling playlist auto-advance without replacing or unloading the active track.
    this.autoAdvance = shouldAutoAdvance
  }

  /** @returns The current playlist repeat mode used while auto-advance is enabled. */
  getRepeatMode(): AudioPlaylistRepeatMode {
    return this.repeatMode
  }

  /**
   * Updates playlist end-of-track repeat behavior without unloading the current track.
   *
   * @param repeatMode Repeat policy (`'off'`, `'one'`, or `'all'`).
   */
  setRepeatMode(repeatMode: AudioPlaylistRepeatMode): void {
    this.assertActive()
    // AI modified: allow switching repeat mode live from player controls without resetting playback.
    this.repeatMode = repeatMode
  }

  /** @returns Audio tracks available for the selected playlist track. */
  getAudioTracks(): readonly AudioTrack[] {
    return this.activePlaylistTrack()?.audioTracks ?? []
  }

  /** @returns The selected alternate audio track, or `undefined` when none is active. */
  getSelectedAudioTrack(): AudioTrack | undefined {
    const selectedAudioTrackId = this.selectedAudioTrackId
    if (!selectedAudioTrackId) {
      return undefined
    }

    return this.getAudioTracks().find(audioTrack => audioTrack.id === selectedAudioTrackId)
  }

  /** @returns The current playback position in seconds. */
  getCurrentTime(): number {
    return this.engine.getCurrentTime()
  }

  /** @returns The media duration in seconds, or `0` when it is not known. */
  getDuration(): number {
    return this.engine.getDuration()
  }

  /** @returns The current browser preload hint. */
  getPreload(): PreloadMode {
    return this.engine.getPreload()
  }

  /**
   * Changes the browser preload hint for current and future sources.
   *
   * @param preload Amount of media data the browser should preload.
   */
  setPreload(preload: PreloadMode): void {
    this.assertActive()
    this.engine.setPreload(preload)
  }

  /** @returns Whether future calls to {@link load} should attempt playback automatically. */
  getAutoplay(): boolean {
    return this.shouldAutoplay
  }

  /**
   * Controls whether future loads attempt playback after becoming ready.
   *
   * @param shouldAutoplay `true` to make {@link load} call {@link play} after loading.
   */
  setAutoplay(shouldAutoplay: boolean): void {
    this.assertActive()
    // AI modified: player-managed autoplay keeps browser policy failures observable through load().
    this.shouldAutoplay = shouldAutoplay
  }

  /** @returns Linear output volume between `0` and `1`. */
  getVolume(): number {
    return this.engine.getVolume()
  }

  /**
   * Sets linear output volume.
   *
   * @param volume Volume between `0` and `1`.
   * @throws {RangeError} When `volume` is not finite or is outside `0` through `1`.
   */
  setVolume(volume: number): void {
    this.assertActive()
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
      throw new RangeError('Volume must be a finite number between 0 and 1')
    }
    this.engine.setVolume(volume)
  }

  /** @returns Whether audio output is muted. */
  isMuted(): boolean {
    return this.engine.isMuted()
  }

  /**
   * Enables or disables muted output.
   *
   * @param isMuted `true` to suppress audio output without changing volume.
   */
  setMuted(isMuted: boolean): void {
    this.assertActive()
    this.engine.setMuted(isMuted)
  }

  /** @returns Whether playback restarts automatically after reaching the end. */
  isLooping(): boolean {
    return this.engine.isLooping()
  }

  /**
   * Enables or disables playback looping.
   *
   * @param isLooping `true` to restart playback after the source ends.
   */
  setLoop(isLooping: boolean): void {
    this.assertActive()
    this.engine.setLoop(isLooping)
  }

  /** @returns The playback speed multiplier, where `1` is normal speed. */
  getPlaybackRate(): number {
    return this.engine.getPlaybackRate()
  }

  /**
   * Sets the playback speed multiplier.
   *
   * @param rate Finite multiplier greater than `0`.
   * @throws {RangeError} When `rate` is not finite or is not greater than `0`.
   */
  setPlaybackRate(rate: number): void {
    this.assertActive()
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new RangeError('Playback rate must be a finite number greater than 0')
    }
    this.engine.setPlaybackRate(rate)
    this.updateMediaSessionPosition()
  }

  /** @returns Whether pitch remains stable when playback speed changes. */
  getPreservesPitch(): boolean {
    return this.engine.getPreservesPitch()
  }

  /**
   * Controls pitch preservation during playback-rate changes.
   *
   * @param shouldPreservePitch `true` to preserve the original audio pitch.
   */
  setPreservesPitch(shouldPreservePitch: boolean): void {
    this.assertActive()
    this.engine.setPreservesPitch(shouldPreservePitch)
  }

  /** @returns Whether the underlying media engine is currently paused. */
  isPaused(): boolean {
    return this.engine.isPaused()
  }

  /** @returns Whether playback has reached the end of the current source. */
  isEnded(): boolean {
    return this.engine.isEnded()
  }

  /** @returns Whether a seek operation is currently in progress. */
  isSeeking(): boolean {
    return this.engine.isSeeking()
  }

  /** @returns Buffered media ranges in seconds. */
  getBufferedRanges(): readonly TimeRange[] {
    return this.engine.getBufferedRanges()
  }

  /** @returns Media ranges that can currently be sought without failing. */
  getSeekableRanges(): readonly TimeRange[] {
    return this.engine.getSeekableRanges()
  }

  /** @returns Media ranges played during the current source lifecycle. */
  getPlayedRanges(): readonly TimeRange[] {
    return this.engine.getPlayedRanges()
  }

  /**
   * Checks browser support for an audio MIME type.
   *
   * @param mimeType MIME type with optional codec parameters.
   * @returns `''`, `'maybe'`, or `'probably'` using HTML media capability semantics.
   */
  canPlayType(mimeType: string): AudioFormatSupport {
    return this.engine.canPlayType(mimeType)
  }

  /**
   * Returns the analyzer created for the loaded source, when enabled and supported.
   *
   * The analyzer is created after a successful {@link load}. Custom engines can support this by exposing
   * `createAnalyzer`, or callers can provide `options.analyzer.createAnalyzer`.
   */
  getAnalyzer(): AudioAnalyzer | undefined {
    return this.analyzer
  }

  /** @returns Default Media Session metadata used when the active playlist track does not provide metadata. */
  getMediaSessionMetadata(): AudioMediaSessionMetadata | undefined {
    return this.mediaSessionMetadata
  }

  /**
   * Updates default Media Session metadata for direct sources and playlist tracks without their own metadata.
   *
   * @param metadata Metadata shown by browser and operating-system media controls.
   */
  setMediaSessionMetadata(metadata: AudioMediaSessionMetadata | undefined): void {
    this.assertActive()
    this.mediaSessionMetadata = metadata
      ? {
          title: metadata.title,
          artist: metadata.artist,
          album: metadata.album,
          artwork: metadata.artwork?.map(artwork => ({
            src: artwork.src,
            sizes: artwork.sizes,
            type: artwork.type,
          })),
        }
      : undefined
    this.updateMediaSessionMetadata()
  }

  /** @returns Active adaptive playback implementation details, when an adaptive source is loaded. */
  getActiveAdaptivePlayback(): AdaptivePlaybackInfo | undefined {
    return this.engine.getActiveAdaptivePlayback?.()
  }

  /** @returns Variants discovered for the active adaptive source. */
  getAdaptiveVariants(): readonly AdaptiveVariant[] {
    return this.engine.getAdaptiveVariants?.() ?? []
  }

  /** @returns `'auto'` for automatic ABR or the selected variant identifier. */
  getAdaptiveQualitySelection(): AdaptiveQualitySelection {
    return this.engine.getAdaptiveQualitySelection?.() ?? 'auto'
  }

  /**
   * Selects automatic adaptive quality or a specific variant identifier.
   *
   * @param variantId `'auto'` for automatic ABR or a variant identifier from {@link getAdaptiveVariants}.
   */
  async setAdaptiveQuality(variantId: AdaptiveQualitySelection): Promise<void> {
    this.assertActive()
    if (!this.engine.setAdaptiveQuality) {
      throw new GAudioError('PROTOCOL_UNSUPPORTED', 'Adaptive quality selection is unavailable for the active source')
    }

    await this.engine.setAdaptiveQuality(variantId)
  }

  /**
   * Replaces the current source without loading it.
   *
   * Any active load is cancelled, the current engine is unloaded, and state returns to `idle`.
   *
   * @param source URL, source description, or custom source implementation.
   */
  setSource(source: AudioSourceInput): void {
    this.assertActive()
    this.playlist = []
    this.playlistIndex = -1
    this.selectedAudioTrackId = undefined
    this.selectSource(source)
  }

  /**
   * Replaces the current playlist and selects a track without loading it.
   *
   * @param playlist Tracks to make available for sequential playback.
   * @param options Selection options for the initial track.
   */
  setPlaylist(playlist: readonly AudioPlaylistTrack[], options: AudioPlaylistOptions = {}): void {
    this.assertActive()
    const startIndex = options.startIndex ?? 0
    if (playlist.length && (!Number.isInteger(startIndex) || startIndex < 0 || startIndex >= playlist.length)) {
      throw new RangeError('Playlist index must reference an existing track')
    }
    this.autoAdvance = options.autoAdvance ?? true
    this.repeatMode = options.repeatMode ?? 'off'
    this.playlist = playlist.map(track => ({
      source: track.source,
      fallbackSources: track.fallbackSources ? [...track.fallbackSources] : undefined,
      metadata: track.metadata
        ? {
            title: track.metadata.title,
            artist: track.metadata.artist,
            album: track.metadata.album,
            artwork: track.metadata.artwork?.map(artwork => ({
              src: artwork.src,
              sizes: artwork.sizes,
              type: artwork.type,
            })),
          }
        : undefined,
      audioTracks: track.audioTracks?.map(audioTrack => ({
        id: audioTrack.id,
        label: audioTrack.label,
        language: audioTrack.language,
        source: audioTrack.source,
        fallbackSources: audioTrack.fallbackSources ? [...audioTrack.fallbackSources] : undefined,
      })),
      defaultAudioTrackId: track.defaultAudioTrackId,
    }))

    if (this.playlist.length === 0) {
      this.playlistIndex = -1
      this.selectedAudioTrackId = undefined
      this.cancelLoad()
      this.releaseAnalyzer()
      this.engine.unload()
      this.source = undefined
      this.hasLoadedSource = false
      this.setState('idle')
      this.updateMediaSessionMetadata()
      this.updateMediaSessionPosition()
      return
    }

    this.playlistIndex = startIndex
    this.selectedAudioTrackId = this.defaultAudioTrackId(this.playlist[startIndex])
    // AI modified: playlist selection reuses the same source lifecycle as direct source changes.
    this.selectSource(this.activePlaylistSource())
  }

  /**
   * Loads the next playlist track when one is available.
   *
   * @param options Playback behavior after the track loads.
   * @returns `true` when a next track was selected.
   */
  async next(options: AudioPlaylistNavigationOptions = {}): Promise<boolean> {
    this.assertActive()
    if (this.playlistIndex < 0 || this.playlistIndex >= this.playlist.length - 1) {
      return false
    }

    await this.selectPlaylistTrack(this.playlistIndex + 1, options)
    return true
  }

  /**
   * Loads the previous playlist track when one is available.
   *
   * @param options Playback behavior after the track loads.
   * @returns `true` when a previous track was selected.
   */
  async previous(options: AudioPlaylistNavigationOptions = {}): Promise<boolean> {
    this.assertActive()
    if (this.playlistIndex <= 0) {
      return false
    }

    await this.selectPlaylistTrack(this.playlistIndex - 1, options)
    return true
  }

  /**
   * Selects and loads a playlist track by index.
   *
   * @param index Zero-based playlist track index.
   * @param options Playback behavior after the track loads.
   */
  async selectPlaylistTrack(index: number, options: AudioPlaylistNavigationOptions = {}): Promise<void> {
    this.assertActive()
    this.assertPlaylistIndex(index)
    this.playlistIndex = index
    this.selectedAudioTrackId = this.defaultAudioTrackId(this.playlist[index])
    this.selectSource(this.activePlaylistSource())

    await this.startLoad(options.autoplay)
  }

  /**
   * Selects an alternate audio track for the active playlist item.
   *
   * @param audioTrackId Audio track identifier from {@link getAudioTracks}.
   * @param options Continuity behavior while switching sources.
   */
  async selectAudioTrack(audioTrackId: string, options: AudioTrackSelectionOptions = {}): Promise<void> {
    this.assertActive()
    const audioTrack = this.getAudioTracks().find(track => track.id === audioTrackId)
    if (!audioTrack) {
      throw new RangeError('Audio track id must reference an available audio track')
    }

    // AI modified: another switch can begin while the element is unloaded and its time and play state are reset.
    const previousTime = this.pendingLoad?.position?.seconds ?? this.getCurrentTime()
    const wasPlaying = this.pendingLoad?.shouldPlay ?? !this.isPaused()
    const shouldPreserveTime = options.preserveTime ?? true
    const shouldResumePlayback = options.autoplay === 'preserve' || options.autoplay === undefined
      ? wasPlaying
      : options.autoplay

    this.selectedAudioTrackId = audioTrack.id
    // AI modified: alternate audio tracks are same-program source switches, so keep playlist context intact.
    this.selectSource(audioTrack.source)
    await this.startLoad(shouldResumePlayback, shouldPreserveTime ? previousTime : undefined)
  }

  private selectSource(source: AudioSourceInput): void {
    this.cancelLoad()
    this.releaseAnalyzer()
    this.engine.unload()
    this.source = this.audioSourceForInput(source)
    this.hasLoadedSource = false
    this.setState('idle')
    this.updateMediaSessionMetadata()
    this.updateMediaSessionPosition()
  }

  /**
   * Loads the configured source and resolves when it is ready.
   *
   * When autoplay is enabled, this method also attempts playback before resolving.
   *
   * @throws {@link GAudioError} When no source is configured, loading fails, loading is superseded, or autoplay is blocked.
   */
  async load(): Promise<void> {
    await this.startLoad()
  }

  // AI modified: capture the autoplay default at load start so only playback controls can override this request.
  private async startLoad(shouldPlay = this.shouldAutoplay, resumeTime?: number): Promise<void> {
    this.assertActive()
    if (!this.source) {
      const error = new GAudioError('SOURCE_UNAVAILABLE', 'Audio source is required before loading')
      this.publishError(error)
      throw error
    }

    this.cancelLoad()
    const loadRequestId = this.loadRequestId
    this.hasLoadedSource = false
    this.releaseAnalyzer()
    // AI modified: register the operation before notifying listeners so play() can join this load.
    const completion = Promise.resolve().then(() => this.finishLoad(loadRequestId))
    this.pendingLoad = { completion, shouldPlay, position: resumeTime === undefined ? undefined : { seconds: resumeTime, method: 'seek' } }
    this.updateMediaSessionPosition()
    this.setState('loading')
    try {
      await completion
    }
    catch (error) {
      if (loadRequestId === this.loadRequestId) {
        this.pendingLoad?.position?.reject?.(error)
      }
      throw error
    }
    finally {
      if (loadRequestId === this.loadRequestId) {
        this.pendingLoad = undefined
      }
    }
  }

  private async finishLoad(loadRequestId: number): Promise<void> {
    try {
      await this.loadCurrentSource(loadRequestId)
      this.assertCurrentLoad(loadRequestId)
      this.ensureAnalyzer()
      this.hasLoadedSource = true
      this.updateMediaSessionPosition()
      this.setState('ready')
      this.assertCurrentLoad(loadRequestId)
      // AI modified: later seeks replace the old track's resume position and settle on the replacement source.
      const pending = this.pendingLoad
      while (pending?.position) {
        const position = pending.position
        try {
          await this.engine[position.method](position.seconds)
        }
        catch (error) {
          if (position === pending.position) {
            throw error
          }
        }
        this.assertCurrentLoad(loadRequestId)
        if (position === pending.position) {
          pending.position = undefined
          this.updateMediaSessionPosition()
          position.resolve?.()
        }
      }
    }
    catch (error) {
      this.assertCurrentLoad(loadRequestId)
      if (error instanceof GAudioError && error.code === 'LOAD_ABORTED') {
        this.setState('idle')
        throw error
      }

      const playerError = error instanceof GAudioError
        ? error
        : new GAudioError('ENGINE_ERROR', 'Audio source could not be loaded', error)

      if (this.state !== 'error') {
        this.publishError(playerError)
      }
      throw playerError
    }
    if (this.pendingLoad?.shouldPlay) {
      await this.playLoadedSource(loadRequestId)
    }
  }

  /**
   * Starts or resumes playback, loading first when the player is idle.
   *
   * @throws {@link GAudioError} When loading fails or the browser rejects playback.
   */
  async play(): Promise<void> {
    this.assertActive()
    this.playbackIntentId += 1
    if (this.pendingLoad && this.state !== 'error') {
      this.pendingLoad.shouldPlay = true
      return this.pendingLoad.completion
    }
    if (!this.hasLoadedSource) {
      return this.startLoad(true)
    }
    await this.playLoadedSource(this.loadRequestId)
  }

  private async playLoadedSource(loadRequestId: number): Promise<void> {
    // AI modified: an engine may both emit and reject for the same playback attempt.
    const previousErrorCount = this.publishedErrorCount
    try {
      await this.engine.play()
      this.assertCurrentLoad(loadRequestId)
      // A player can reclaim media keys even when play() on a playing element emits no new event.
      if (!this.engine.isPaused()) {
        this.mediaSession?.setPlaybackState('playing')
      }
    }
    catch (error) {
      this.assertCurrentLoad(loadRequestId)
      const playerError = error instanceof GAudioError
        ? error
        : new GAudioError('ENGINE_ERROR', 'Audio playback failed', error)
      if (playerError.code !== 'LOAD_ABORTED' && previousErrorCount === this.publishedErrorCount) {
        this.publishError(playerError)
      }
      throw playerError
    }
  }

  /** Pauses playback while retaining the current position and loaded source. */
  pause(): void {
    this.assertActive()
    this.playbackIntentId += 1
    if (this.pendingLoad) {
      this.pendingLoad.shouldPlay = false
    }
    this.engine.pause()
  }

  /** Pauses playback and returns to `0` seconds while retaining the loaded source. */
  stop(): void {
    this.assertActive()
    this.playbackIntentId += 1
    if (this.pendingLoad) {
      // AI modified: stopping during a track switch also cancels its pending position restore.
      this.cancelLoadPosition()
      this.pendingLoad.shouldPlay = false
    }
    this.engine.stop()
    // AI modified: ready means a source is loaded and can resume without another load.
    this.setState(this.hasLoadedSource ? 'ready' : this.pendingLoad ? 'loading' : 'idle')
    this.updateMediaSessionPosition()
  }

  /**
   * Seeks to an exact playback position.
   *
   * @param seconds Non-negative target position in seconds.
   * @throws {RangeError} When `seconds` is negative or not finite.
   */
  async seek(seconds: number): Promise<void> {
    this.assertActive()
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new RangeError('Seek position must be a finite number greater than or equal to 0')
    }
    await this.seekLoadedSource(seconds, 'seek')
  }

  /**
   * Seeks using the browser's optimized seek operation when available.
   *
   * @param seconds Non-negative target position in seconds.
   * @throws {RangeError} When `seconds` is negative or not finite.
   */
  async fastSeek(seconds: number): Promise<void> {
    this.assertActive()
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new RangeError('Fast seek position must be a finite number greater than or equal to 0')
    }
    await this.seekLoadedSource(seconds, 'fastSeek')
  }

  private async seekLoadedSource(seconds: number, method: LoadPosition['method']): Promise<void> {
    const pending = this.pendingLoad
    if (pending && (!this.hasLoadedSource || pending.position)) {
      this.cancelLoadPosition()
      return new Promise<void>((resolve, reject) => {
        pending.position = { seconds, method, resolve, reject }
      })
    }
    await this.engine[method](seconds)
    this.updateMediaSessionPosition()
  }

  private cancelLoadPosition(): void {
    if (this.pendingLoad?.position) {
      this.pendingLoad.position.reject?.(new GAudioError('LOAD_ABORTED', 'The pending seek was superseded'))
      this.pendingLoad.position = undefined
    }
  }

  /**
   * Registers a typed player event listener.
   *
   * @param eventName Event to observe.
   * @param handler Listener invoked with the event payload.
   * @returns A function that removes this listener.
   */
  on<EventName extends keyof AudioPlayerEvents>(
    eventName: EventName,
    handler: (payload: AudioPlayerEvents[EventName]) => void,
  ): () => void {
    this.assertActive()
    return this.events.on(eventName, handler)
  }

  /**
   * Registers a typed listener that is removed after the next matching player event.
   *
   * @param eventName Event to observe once.
   * @param handler Listener invoked with the next event payload.
   * @returns A function that removes this listener before it runs.
   */
  once<EventName extends keyof AudioPlayerEvents>(
    eventName: EventName,
    handler: (payload: AudioPlayerEvents[EventName]) => void,
  ): () => void {
    this.assertActive()
    return this.events.once(eventName, handler)
  }

  /**
   * Removes player event listeners.
   *
   * @param eventName Optional event name. When omitted, every player listener is removed.
   */
  removeAllListeners<EventName extends keyof AudioPlayerEvents>(eventName?: EventName): void {
    // AI modified: expose scoped listener cleanup without forcing applications to dispose playback.
    this.events.clear(eventName)
  }

  /**
   * Permanently releases the player, its active engine, source, and event listeners.
   *
   * Create a new player instance before attempting further playback.
   */
  dispose(): void {
    if (this.isDisposed) {
      return
    }
    this.isDisposed = true
    this.cancelLoad()
    try {
      this.releaseAnalyzer()
    }
    finally {
      // AI modified: a failing application-owned analyzer must still release the playback engine.
      this.mediaSession?.dispose()
      for (const removeListener of this.removeEngineListeners.splice(0)) {
        removeListener()
      }
      this.engine.dispose()
      this.events.clear()
      this.source = undefined
      this.playlist = []
      this.playlistIndex = -1
      this.selectedAudioTrackId = undefined
      this.hasLoadedSource = false
      this.state = 'idle'
    }
  }

  private playerAnalyzerOptions(
    analyzerOption: AudioPlayerOptions['analyzer'],
  ): AudioPlayerAnalyzerOptions | undefined {
    if (analyzerOption === undefined || analyzerOption === false) {
      return undefined
    }
    if (analyzerOption === true) {
      return { enabled: true, fftSize: defaultAnalyzerFftSize }
    }

    return analyzerOption.enabled === false
      ? undefined
      : {
          ...analyzerOption,
          fftSize: analyzerOption.fftSize ?? defaultAnalyzerFftSize,
        }
  }

  private createMediaSession(
    option: AudioPlayerOptions['mediaSession'],
  ): BrowserMediaSession | undefined {
    if (option === undefined || option === false) {
      return undefined
    }

    const mediaSessionOptions: AudioMediaSessionOptions = option === true
      ? {}
      : option

    if (mediaSessionOptions.enabled === false) {
      return undefined
    }

    return new BrowserMediaSession(mediaSessionOptions, {
      play: () => this.play(),
      pause: () => this.pause(),
      stop: () => this.stop(),
      previous: () => this.previous({ autoplay: true }),
      next: () => this.next({ autoplay: true }),
      seek: seconds => this.seek(seconds),
      fastSeek: seconds => this.fastSeek(seconds),
      getCurrentTime: () => this.getCurrentTime(),
      // AI modified: the old element may retain a finite duration while its replacement is loading.
      getDuration: () => this.hasLoadedSource ? this.getDuration() : 0,
      getPlaybackRate: () => this.getPlaybackRate(),
    })
  }

  private ensureAnalyzer(): void {
    if (!this.analyzerOptions || this.analyzer) {
      return
    }

    const fftSize = this.analyzerOptions.fftSize ?? defaultAnalyzerFftSize
    // AI modified: player-level analyzer config supports both engine-native and caller-supplied Web Audio hooks.
    this.analyzer = this.analyzerOptions.createAnalyzer?.({
      engine: this.engine,
      fftSize,
    }) ?? this.engine.createAnalyzer?.({ fftSize })
  }

  private releaseAnalyzer(): void {
    const analyzer = this.analyzer
    this.analyzer = undefined
    analyzer?.dispose()
  }

  private connectEngineEvents(): void {
    for (const eventName of audioEngineEventNames) {
      switch (eventName) {
        case 'loadedmetadata':
        case 'seeked':
        case 'timeupdate':
        case 'durationchange':
        case 'ratechange':
          this.removeEngineListeners.push(this.engine.on(eventName, (payload) => {
            this.updateMediaSessionPosition()
            this.events.emit(eventName, payload)
          }))
          break
        case 'playing':
          this.removeEngineListeners.push(this.engine.on(eventName, (payload) => {
            this.setState('playing')
            this.events.emit(eventName, payload)
          }))
          break
        case 'pause':
          this.removeEngineListeners.push(this.engine.on(eventName, (payload) => {
            this.setState('paused')
            this.events.emit(eventName, payload)
          }))
          break
        case 'waiting':
          this.removeEngineListeners.push(this.engine.on(eventName, (payload) => {
            this.setState('buffering')
            this.events.emit(eventName, payload)
          }))
          break
        case 'ended':
          this.removeEngineListeners.push(this.engine.on(eventName, (payload) => {
            // AI modified: explicit controls in ended listeners take precedence over continuation.
            const endedRequestId = this.loadRequestId
            const playbackIntentId = this.playbackIntentId
            this.setState('ended')
            this.events.emit(eventName, payload)
            if (endedRequestId === this.loadRequestId && playbackIntentId === this.playbackIntentId) {
              this.continuePlaylistAfterEnded()
            }
          }))
          break
        case 'error':
          this.removeEngineListeners.push(this.engine.on(eventName, (error) => {
            // AI modified: the load promise reports candidate failures after fallback sources are exhausted.
            if (this.rejectCandidate) {
              this.rejectCandidate(error)
            }
            else if (error.code !== 'LOAD_ABORTED') {
              this.hasLoadedSource = false
              this.publishError(error)
            }
          }))
          break
        default:
          this.forwardEngineEvent(eventName)
      }
    }
  }

  private forwardEngineEvent<EventName extends keyof AudioEngineEvents>(eventName: EventName): void {
    this.removeEngineListeners.push(this.engine.on(eventName, payload => this.events.emit(eventName, payload as AudioPlayerEvents[EventName])))
  }

  private publishError(error: GAudioError): void {
    this.publishedErrorCount += 1
    this.setState('error')
    this.events.emit('error', error)
  }

  private assertActive(): void {
    if (this.isDisposed) {
      throw new GAudioError('SOURCE_UNAVAILABLE', 'Audio player has been disposed')
    }
  }

  private assertCurrentLoad(loadRequestId: number): void {
    if (loadRequestId !== this.loadRequestId) {
      throw new GAudioError('LOAD_ABORTED', 'Audio load was superseded')
    }
  }

  private cancelLoad(): void {
    this.loadRequestId += 1
    this.rejectCandidate?.(new GAudioError('LOAD_ABORTED', 'Audio load was superseded'))
    this.rejectCandidate = undefined
    this.cancelLoadPosition()
    this.pendingLoad = undefined
  }

  private async loadCurrentSource(loadRequestId: number): Promise<void> {
    this.assertCurrentLoad(loadRequestId)
    const sources = this.playlistSourceCandidates()
    let loadError: unknown

    for (const source of sources) {
      this.source = source

      try {
        // AI modified: custom engines may report a failure through either channel or finish after cancellation.
        await new Promise<void>((resolve, reject) => {
          this.rejectCandidate = reject
          this.engine.load(source).then(resolve, reject)
        })
        return
      }
      catch (error) {
        this.assertCurrentLoad(loadRequestId)
        if (error instanceof GAudioError && error.code === 'LOAD_ABORTED') {
          throw error
        }

        loadError = error
        this.engine.unload()
        this.assertCurrentLoad(loadRequestId)
      }
      finally {
        if (loadRequestId === this.loadRequestId) {
          this.rejectCandidate = undefined
        }
      }
    }

    throw loadError
  }

  private playlistSourceCandidates(): AudioSource[] {
    if (this.playlistIndex < 0) {
      return this.source ? [this.source] : []
    }

    const playlistTrack = this.playlist[this.playlistIndex]
    if (!playlistTrack) {
      return this.source ? [this.source] : []
    }

    const audioTrack = this.getSelectedAudioTrack()
    const source = audioTrack?.source ?? playlistTrack.source
    const fallbackSources = audioTrack?.fallbackSources ?? playlistTrack.fallbackSources ?? []

    return [
      source,
      ...fallbackSources,
    ].map(sourceInput => this.audioSourceForInput(sourceInput))
  }

  private audioSourceForInput(source: AudioSourceInput): AudioSource {
    return typeof source === 'string' || !('open' in source)
      ? new HttpAudioSource(source)
      : source
  }

  private assertPlaylistIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.playlist.length) {
      throw new RangeError('Playlist index must reference an existing track')
    }
  }

  private activePlaylistTrack(): AudioPlaylistTrack | undefined {
    return this.playlistIndex >= 0 ? this.playlist[this.playlistIndex] : undefined
  }

  private activeMediaSessionMetadata(): AudioMediaSessionMetadata | undefined {
    return this.activePlaylistTrack()?.metadata ?? this.mediaSessionMetadata
  }

  private activePlaylistSource(): AudioSourceInput {
    const playlistTrack = this.activePlaylistTrack()
    if (!playlistTrack) {
      throw new GAudioError('SOURCE_UNAVAILABLE', 'Playlist track is required before selecting a playlist source')
    }

    return this.getSelectedAudioTrack()?.source ?? playlistTrack.source
  }

  private defaultAudioTrackId(playlistTrack: AudioPlaylistTrack): string | undefined {
    const audioTracks = playlistTrack.audioTracks ?? []
    const preferredAudioTrack = playlistTrack.defaultAudioTrackId
      ? audioTracks.find(audioTrack => audioTrack.id === playlistTrack.defaultAudioTrackId)
      : undefined

    return preferredAudioTrack?.id ?? audioTracks[0]?.id
  }

  private continuePlaylistAfterEnded(): void {
    // AI modified: manual navigation stays bounded; only end-of-track handling wraps or repeats.
    if (this.isDisposed || !this.autoAdvance || this.playlistIndex < 0) {
      return
    }
    if (this.repeatMode === 'one') {
      void this.replayCurrentTrack(this.loadRequestId).catch(() => {})
      return
    }
    const next = this.repeatMode === 'all' && this.playlistIndex === this.playlist.length - 1
      ? this.selectPlaylistTrack(0, { autoplay: true })
      : this.next({ autoplay: true })
    void next.catch(() => {
      // AI modified: load() already emits the terminal error; suppress the background promise.
    })
  }

  private async replayCurrentTrack(loadRequestId: number): Promise<void> {
    if (!this.hasLoadedSource) {
      await this.startLoad(true, 0)
      return
    }
    const playbackIntentId = this.playbackIntentId
    const previousErrorCount = this.publishedErrorCount
    try {
      // AI modified: repeat-one reuses the loaded source and analyzer instead of triggering a full reload.
      await this.seek(0)
    }
    catch (error) {
      if (this.isDisposed || loadRequestId !== this.loadRequestId) {
        return
      }
      const playerError = error instanceof GAudioError
        ? error
        : new GAudioError('ENGINE_ERROR', 'Audio replay failed', error)
      if (playerError.code !== 'LOAD_ABORTED' && previousErrorCount === this.publishedErrorCount) {
        this.publishError(playerError)
      }
      throw playerError
    }
    if (this.isDisposed || loadRequestId !== this.loadRequestId || playbackIntentId !== this.playbackIntentId || !this.autoAdvance || this.repeatMode !== 'one') {
      return
    }
    await this.playLoadedSource(loadRequestId)
  }

  private setState(state: PlaybackState): void {
    if (this.state === state) {
      return
    }

    this.state = state
    this.mediaSession?.setPlaybackState(state)
    this.events.emit('statechange', state)
  }

  private updateMediaSessionMetadata(): void {
    this.mediaSession?.setMetadata(this.activeMediaSessionMetadata())
  }

  private updateMediaSessionPosition(): void {
    this.mediaSession?.setPositionState()
  }
}
