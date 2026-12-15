// @env browser

/**
 * Native browser playback for a single source at a time.
 *
 * @module lite
 */

import type { AudioEngineLoadOptions } from './engine/audio-engine-types'
import type { AudioSource } from './source/audio-source'
import { MediaElementAudioEngine } from './engine/media-element-audio-engine'
import { HttpAudioSource } from './source/http-audio-source'

/**
 * Plays browser-supported media using the native engine and its events.
 * Call `load(url)` before `play()`. Use the root `AudioPlayer` for playlists,
 * Media Session integration or adaptive adapters.
 */
export class LiteAudioPlayer extends MediaElementAudioEngine {
  /**
   * Replaces the current source and resolves when metadata is available.
   *
   * @param source URL or source opened directly by the native engine.
   * @param options Browser request policy applied before attaching the URL.
   */
  override load(source: string | AudioSource, options?: AudioEngineLoadOptions): Promise<void> {
    // AI modified: keep cancellation and cleanup in the engine for both URL and custom sources.
    return super.load(typeof source === 'string' ? new HttpAudioSource(source) : source, options)
  }
}
