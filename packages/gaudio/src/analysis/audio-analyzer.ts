// @env browser

import { GAudioError } from '../errors/errors'

/** Configures frequency-domain samples returned by {@link AudioAnalyzer.getFrequencyData}. */
export interface FrequencyDataOptions {
  /** Number of bins to allocate without a target. Defaults to the node's `frequencyBinCount`. */
  binCount?: number
  /** Reusable destination. Its length overrides `binCount`. Bytes beyond the available bins are zeroed. */
  target?: Uint8Array<ArrayBuffer>
}

/** Configures time-domain samples returned by {@link AudioAnalyzer.getWaveformData}. */
export interface WaveformDataOptions {
  /** Number of samples to allocate without a target. Defaults to the node's `fftSize`. */
  sampleCount?: number
  /** Reusable destination. Its length overrides `sampleCount`. Bytes beyond the available samples are zeroed. */
  target?: Uint8Array<ArrayBuffer>
}

/** Configures an {@link AudioAnalyzer} created by a player or engine. */
export interface AudioAnalyzerOptions {
  /**
   * FFT window size supported by [AnalyserNode.fftSize](https://developer.mozilla.org/docs/Web/API/AnalyserNode/fftSize).
   *
   * @defaultValue `2048`
   */
  fftSize?: number
}

/**
 * Provides byte-based frequency and waveform samples from a Web Audio graph.
 *
 * Use this concrete utility directly or through composition. Subclassing is not a supported
 * compatibility contract; provide a custom analyzer through `AudioPlayerOptions.analyzer` instead.
 */
export class AudioAnalyzer {
  private readonly analyserNode: AnalyserNode
  private readonly sourceNode: AudioNode
  private isDisposed = false

  /**
   * Creates and connects an analyzer node to an existing source node.
   *
   * @param audioContext Context used to create the analyzer node.
   * @param sourceNode Node whose audio signal should be analyzed.
   * @param fftSize FFT window size supported by [AnalyserNode.fftSize](https://developer.mozilla.org/docs/Web/API/AnalyserNode/fftSize).
   * @defaultValue `2048`
   * @throws A DOM exception when `fftSize` is outside the browser-supported range or is not a power of two.
   */
  constructor(audioContext: AudioContext, sourceNode: AudioNode, fftSize = 2048) {
    this.analyserNode = audioContext.createAnalyser()
    this.sourceNode = sourceNode
    this.analyserNode.fftSize = fftSize
    sourceNode.connect(this.analyserNode)
  }

  /**
   * Connects analyzed audio to another Web Audio node.
   *
   * @param destinationNode Node that should receive the analyzer output.
   */
  connect(destinationNode: AudioNode): void {
    if (this.isDisposed) {
      throw new GAudioError('ENGINE_ERROR', 'AudioAnalyzer has been disposed')
    }
    this.analyserNode.connect(destinationNode)
  }

  /**
   * Reads the current frequency spectrum as unsigned byte magnitudes.
   *
   * @param options Selects a destination or the number of frequency bins to allocate.
   * @returns The supplied target or a fresh array of byte magnitudes.
   */
  getFrequencyData(options: FrequencyDataOptions = {}): Uint8Array<ArrayBuffer> {
    const target = options.target
    const frequencyData = target ?? new Uint8Array(options.binCount ?? this.analyserNode.frequencyBinCount)
    this.analyserNode.getByteFrequencyData(frequencyData)
    // AI modified: Web Audio leaves excess bytes untouched when a buffer outlives a larger FFT.
    if (target && target.length > this.analyserNode.frequencyBinCount) {
      target.fill(0, this.analyserNode.frequencyBinCount)
    }
    return frequencyData
  }

  /**
   * Reads the current time-domain waveform as unsigned byte samples.
   *
   * @param options Selects a destination or the number of waveform samples to allocate.
   * @returns The supplied target or a fresh array of samples centered around `128`.
   */
  getWaveformData(options: WaveformDataOptions = {}): Uint8Array<ArrayBuffer> {
    const target = options.target
    const waveformData = target ?? new Uint8Array(options.sampleCount ?? this.analyserNode.fftSize)
    this.analyserNode.getByteTimeDomainData(waveformData)
    // AI modified: match the zero-filled tail of a fresh array when reusing an oversized target.
    if (target && target.length > this.analyserNode.fftSize) {
      target.fill(0, this.analyserNode.fftSize)
    }
    return waveformData
  }

  /** Disconnects the source input and internal analyzer output destinations. */
  dispose(): void {
    if (this.isDisposed) {
      return
    }

    // AI modified: disposal is terminal while both graph edges still get an independent cleanup attempt.
    this.isDisposed = true
    try {
      this.sourceNode.disconnect(this.analyserNode)
    }
    catch {
      // Web Audio cleanup is best-effort and must not block the remaining graph teardown.
    }

    try {
      this.analyserNode.disconnect()
    }
    catch {
      // Disposal remains complete even when the browser reports an already-removed output edge.
    }
  }
}
