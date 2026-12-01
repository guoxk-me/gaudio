// @env browser

import type { AdaptiveAudioProtocol, AdaptivePlaybackInfo, AdaptiveQualitySelection, AdaptiveVariant } from '../adapters/adaptive-audio-types'
import type { AudioAnalyzer, AudioAnalyzerOptions } from '../analysis/audio-analyzer'
import type { AudioProtocol, AudioSource } from '../source/audio-source'
import type { AudioEngine, AudioEngineEvents } from './audio-engine'
import type { AudioEngineAdapter } from './audio-engine-adapter'
import type { AudioFormatSupport, PreloadMode, TimeRange } from './audio-engine-types'
import { GAudioError } from '../errors/errors'
import { EventEmitter } from '../events/event-emitter'
import { audioProtocolForMimeType, resolveAudioProtocol } from '../source/audio-protocol'
import { audioEngineEventNames } from './audio-engine'
import { MediaElementAudioEngine } from './media-element-audio-engine'

interface AudioEngineRouterOptions {
  adapters?: readonly AudioEngineAdapter[]
  mediaEngineFactory?: () => AudioEngine
}

interface MediaSettings {
  preload: PreloadMode
  autoplay: boolean
  volume: number
  isMuted: boolean
  isLooping: boolean
  playbackRate: number
  preservesPitch: boolean
}

const adapterOwners = new WeakMap<AudioEngineAdapter, AudioEngineRouter>()

export class AudioEngineRouter implements AudioEngine {
  private readonly adapters = new Map<AdaptiveAudioProtocol, AudioEngineAdapter>()
  private readonly events = new EventEmitter<AudioEngineEvents>()
  private readonly mediaEngineFactory: () => AudioEngine
  private readonly settings: MediaSettings = {
    preload: 'metadata',
    autoplay: false,
    volume: 1,
    isMuted: false,
    isLooping: false,
    playbackRate: 1,
    preservesPitch: true,
  }

  private activeEngine?: AudioEngine
  private crossOrigin?: 'anonymous' | 'use-credentials' | null
  private hasAttachedSource = false
  private activeProtocol?: AudioProtocol
  private engineGeneration = 0
  private loadRequestId = 0
  private isDisposed = false
  private capabilityProbe?: HTMLAudioElement
  private removeEngineListeners: Array<() => void> = []

  constructor(options: AudioEngineRouterOptions = {}) {
    this.mediaEngineFactory = options.mediaEngineFactory ?? (() => new MediaElementAudioEngine())
    const adapters = options.adapters ?? []
    const protocols = new Set<AdaptiveAudioProtocol>()

    for (const adapter of adapters) {
      if (protocols.has(adapter.protocol)) {
        throw new TypeError(`Only one ${adapter.protocol} adapter can be registered`)
      }
      if (adapterOwners.has(adapter)) {
        throw new TypeError(`The ${adapter.protocol} adapter is already registered with another player`)
      }
      protocols.add(adapter.protocol)
    }

    for (const adapter of adapters) {
      adapterOwners.set(adapter, this)
      this.adapters.set(adapter.protocol, adapter)
    }
  }

  async load(source: AudioSource): Promise<void> {
    if (this.isDisposed) {
      throw new GAudioError('SOURCE_UNAVAILABLE', 'Audio router has been disposed')
    }
    const protocol = resolveAudioProtocol(source)
    this.stopForwardingEngineEvents()
    const loadRequestId = ++this.loadRequestId
    let engine = this.activeEngine
    const needsFreshMedia = engine instanceof MediaElementAudioEngine && engine.needsFreshElement(source)
    if (!engine || this.activeProtocol !== protocol || needsFreshMedia) {
      let candidate: AudioEngine | undefined
      try {
        candidate = protocol === 'media' ? this.mediaEngineFactory() : await this.createAdaptiveEngine(protocol)
        this.assertCurrentLoad(loadRequestId)
        // AI modified: stage all settings before an engine can become reusable or replace the old source.
        if (this.crossOrigin !== undefined) {
          candidate.setCrossOrigin?.(this.crossOrigin)
        }
        this.applySettings(candidate)
        this.assertCurrentLoad(loadRequestId)
      }
      catch (cause) {
        if (candidate && candidate !== this.activeEngine) {
          candidate.dispose()
        }
        // AI modified: restore a still-attached source only if this replacement still owns the request.
        if (loadRequestId === this.loadRequestId && this.activeEngine && this.hasAttachedSource) {
          this.bindActiveEngineEvents(this.activeEngine, this.engineGeneration)
        }
        throw cause
      }
      if (candidate !== this.activeEngine) {
        this.activeEngine?.dispose()
      }
      engine = candidate
      this.activeEngine = engine
      this.activeProtocol = protocol
    }
    this.bindActiveEngineEvents(engine, this.engineGeneration)
    this.hasAttachedSource = true
    await engine.load(source)
  }

  unload(): void {
    this.hasAttachedSource = false
    this.stopForwardingEngineEvents()
    this.loadRequestId += 1
    this.activeEngine?.unload()
  }

  async play(): Promise<void> {
    await this.requireActiveEngine().play()
  }

  pause(): void {
    this.activeEngine?.pause()
  }

  stop(): void {
    this.activeEngine?.stop()
  }

  async seek(seconds: number): Promise<void> {
    await this.requireActiveEngine().seek(seconds)
  }

  async fastSeek(seconds: number): Promise<void> {
    await this.requireActiveEngine().fastSeek(seconds)
  }

  setCrossOrigin(mode: 'anonymous' | 'use-credentials' | null): void {
    this.crossOrigin = mode
    this.activeEngine?.setCrossOrigin?.(mode)
  }

  setPreload(preload: PreloadMode): void {
    this.settings.preload = preload
    this.activeEngine?.setPreload(preload)
  }

  getPreload(): PreloadMode {
    return this.activeEngine?.getPreload() ?? this.settings.preload
  }

  setAutoplay(shouldAutoplay: boolean): void {
    this.settings.autoplay = shouldAutoplay
    this.activeEngine?.setAutoplay(shouldAutoplay)
  }

  getAutoplay(): boolean {
    return this.activeEngine?.getAutoplay() ?? this.settings.autoplay
  }

  setVolume(volume: number): void {
    this.settings.volume = volume
    this.activeEngine?.setVolume(volume)
  }

  getVolume(): number {
    return this.activeEngine?.getVolume() ?? this.settings.volume
  }

  setMuted(isMuted: boolean): void {
    this.settings.isMuted = isMuted
    this.activeEngine?.setMuted(isMuted)
  }

  isMuted(): boolean {
    return this.activeEngine?.isMuted() ?? this.settings.isMuted
  }

  setLoop(isLooping: boolean): void {
    this.settings.isLooping = isLooping
    this.activeEngine?.setLoop(isLooping)
  }

  isLooping(): boolean {
    return this.activeEngine?.isLooping() ?? this.settings.isLooping
  }

  setPlaybackRate(rate: number): void {
    // AI modified: a rate rejected by this engine must not reach the next source.
    this.activeEngine?.setPlaybackRate(rate)
    this.settings.playbackRate = rate
  }

  getPlaybackRate(): number {
    return this.activeEngine?.getPlaybackRate() ?? this.settings.playbackRate
  }

  setPreservesPitch(shouldPreservePitch: boolean): void {
    this.settings.preservesPitch = shouldPreservePitch
    this.activeEngine?.setPreservesPitch(shouldPreservePitch)
  }

  getPreservesPitch(): boolean {
    return this.activeEngine?.getPreservesPitch() ?? this.settings.preservesPitch
  }

  getCurrentTime(): number {
    return this.activeEngine?.getCurrentTime() ?? 0
  }

  getDuration(): number {
    return this.activeEngine?.getDuration() ?? 0
  }

  isPaused(): boolean {
    return this.activeEngine?.isPaused() ?? true
  }

  isEnded(): boolean {
    return this.activeEngine?.isEnded() ?? false
  }

  isSeeking(): boolean {
    return this.activeEngine?.isSeeking() ?? false
  }

  getBufferedRanges(): readonly TimeRange[] {
    return this.activeEngine?.getBufferedRanges() ?? []
  }

  getSeekableRanges(): readonly TimeRange[] {
    return this.activeEngine?.getSeekableRanges() ?? []
  }

  getPlayedRanges(): readonly TimeRange[] {
    return this.activeEngine?.getPlayedRanges() ?? []
  }

  canPlayType(mimeType: string): AudioFormatSupport {
    if (this.isDisposed) {
      return ''
    }
    // AI modified: manifest capability must agree with the route that load() would choose.
    const protocol = audioProtocolForMimeType(mimeType)
    if (protocol === 'dash' || protocol === 'hls') {
      return this.adapters.get(protocol)?.isSupported() ? 'probably' : ''
    }
    if (this.activeEngine) {
      return this.activeEngine.canPlayType(mimeType)
    }
    if (typeof Audio === 'undefined') {
      return ''
    }
    this.capabilityProbe ??= new Audio()
    return this.capabilityProbe.canPlayType(mimeType)
  }

  createAnalyzer(options: AudioAnalyzerOptions = {}): AudioAnalyzer | undefined {
    return this.activeEngine?.createAnalyzer?.(options)
  }

  getActiveAdaptivePlayback(): AdaptivePlaybackInfo | undefined {
    return this.activeEngine?.getActiveAdaptivePlayback?.()
  }

  getAdaptiveVariants(): readonly AdaptiveVariant[] {
    return this.activeEngine?.getAdaptiveVariants?.() ?? []
  }

  getAdaptiveQualitySelection(): AdaptiveQualitySelection {
    return this.activeEngine?.getAdaptiveQualitySelection?.() ?? 'auto'
  }

  async setAdaptiveQuality(variantId: AdaptiveQualitySelection): Promise<void> {
    if (!this.activeEngine?.setAdaptiveQuality) {
      throw new GAudioError('PROTOCOL_UNSUPPORTED', 'Adaptive quality selection is unavailable for the active source')
    }

    await this.activeEngine.setAdaptiveQuality(variantId)
  }

  on<EventName extends keyof AudioEngineEvents>(
    eventName: EventName,
    handler: (payload: AudioEngineEvents[EventName]) => void,
  ): () => void {
    return this.events.on(eventName, handler)
  }

  dispose(): void {
    if (this.isDisposed) {
      return
    }
    this.isDisposed = true
    this.loadRequestId += 1
    this.capabilityProbe = undefined
    this.stopForwardingEngineEvents()
    this.activeEngine?.dispose()
    this.activeEngine = undefined
    this.activeProtocol = undefined
    for (const adapter of this.adapters.values()) {
      adapterOwners.delete(adapter)
    }
    this.adapters.clear()
    this.events.clear()
  }

  private async createAdaptiveEngine(protocol: AdaptiveAudioProtocol): Promise<AudioEngine> {
    const adapter = this.adapters.get(protocol)
    if (!adapter) {
      throw new GAudioError('ADAPTER_UNAVAILABLE', `No ${protocol.toUpperCase()} adapter is registered`)
    }
    if (!adapter.isSupported()) {
      throw new GAudioError('PROTOCOL_UNSUPPORTED', `${protocol.toUpperCase()} playback is not supported in this browser`)
    }
    return adapter.createEngine()
  }

  private assertCurrentLoad(loadRequestId: number): void {
    if (loadRequestId !== this.loadRequestId) {
      throw new GAudioError('LOAD_ABORTED', 'Audio engine creation was superseded')
    }
  }

  private applySettings(engine: AudioEngine): void {
    engine.setPreload(this.settings.preload)
    engine.setAutoplay(this.settings.autoplay)
    engine.setVolume(this.settings.volume)
    engine.setMuted(this.settings.isMuted)
    engine.setLoop(this.settings.isLooping)
    engine.setPlaybackRate(this.settings.playbackRate)
    engine.setPreservesPitch(this.settings.preservesPitch)
  }

  private bindActiveEngineEvents(engine: AudioEngine, generation: number): void {
    const forward = <EventName extends keyof AudioEngineEvents>(eventName: EventName): void => {
      const removeListener = engine.on(eventName, (payload) => {
        if (generation === this.engineGeneration) {
          this.events.emit(eventName, payload)
        }
      })
      this.removeEngineListeners.push(removeListener)
    }

    for (const eventName of audioEngineEventNames) {
      forward(eventName)
    }
  }

  private stopForwardingEngineEvents(): void {
    // AI modified: silence the old source before unloading it or awaiting the next adapter.
    this.engineGeneration += 1
    for (const removeListener of this.removeEngineListeners) {
      removeListener()
    }
    this.removeEngineListeners = []
  }

  private requireActiveEngine(): AudioEngine {
    if (!this.activeEngine) {
      throw new GAudioError('SOURCE_UNAVAILABLE', 'Audio source is required before playback')
    }
    return this.activeEngine
  }
}
