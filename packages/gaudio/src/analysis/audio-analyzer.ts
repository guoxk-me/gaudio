// @env browser

/** Configures frequency-domain samples returned by {@link AudioAnalyzer.getFrequencyData}. */
export interface FrequencyDataOptions {
  /** Reuse this buffer. Its length determines the number of samples. */
  target?: Uint8Array<ArrayBuffer>
  /** Number of frequency bins to return. Defaults to the analyzer node's `frequencyBinCount`. */
  binCount?: number
}

/** Configures time-domain samples returned by {@link AudioAnalyzer.getWaveformData}. */
export interface WaveformDataOptions {
  /** Reuse this buffer. Its length determines the number of samples. */
  target?: Uint8Array<ArrayBuffer>
  /** Number of waveform samples to return. Defaults to the analyzer node's `fftSize`. */
  sampleCount?: number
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

/** Provides byte-based frequency and waveform samples from a Web Audio graph. */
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

  /** Frequency interval in Hz between adjacent FFT bins. */
  get binWidthHz(): number {
    return this.analyserNode.context.sampleRate / this.analyserNode.fftSize
  }

  /**
   * Connects analyzed audio to another Web Audio node.
   *
   * @param destinationNode Node that should receive the analyzer output.
   */
  connect(destinationNode: AudioNode): void {
    this.analyserNode.connect(destinationNode)
  }

  /**
   * Reads the current frequency spectrum as unsigned byte magnitudes.
   *
   * @param options Controls the number of returned frequency bins.
   * @returns An ArrayBuffer-backed array that can be passed as the next call's target.
   */
  getFrequencyData(options: FrequencyDataOptions = {}): Uint8Array<ArrayBuffer> {
    const dataLength = options.binCount ?? this.analyserNode.frequencyBinCount
    const frequencyData = options.target ?? new Uint8Array(dataLength)
    this.analyserNode.getByteFrequencyData(frequencyData)
    return frequencyData
  }

  /**
   * Reads the current time-domain waveform as unsigned byte samples.
   *
   * @param options Controls the number of returned waveform samples.
   * @returns An ArrayBuffer-backed array centered around `128`, reusable as a sampling target.
   */
  getWaveformData(options: WaveformDataOptions = {}): Uint8Array<ArrayBuffer> {
    const dataLength = options.sampleCount ?? this.analyserNode.fftSize
    const waveformData = options.target ?? new Uint8Array(dataLength)
    this.analyserNode.getByteTimeDomainData(waveformData)
    return waveformData
  }

  /** Disconnects the source input and internal analyzer output destinations. */
  dispose(): void {
    // AI modified: a consumer and the owning player may both release this connection.
    if (this.isDisposed) {
      return
    }
    this.isDisposed = true
    this.sourceNode.disconnect(this.analyserNode)
    this.analyserNode.disconnect()
  }
}
