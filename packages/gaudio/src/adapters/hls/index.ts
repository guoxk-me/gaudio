// @env browser

import type { HlsAdapterOptions, HlsAdapterRuntime, HlsAudioAdapter } from './hls-audio-adapter'
import { lazyRuntime } from '../lazy-runtime'
import { HlsAudioAdapterImpl } from './hls-audio-adapter'

export type {
  HlsAdapterConfig,
  HlsAdapterOptions,
  HlsAudioAdapter,
  HlsConfigUpdateOptions,
  HlsLoaderConfigChanges,
  HlsLoadPolicyChanges,
  HlsPlaybackStrategy,
  HlsRetryConfigChanges,
} from './hls-audio-adapter'
export type { HlsConfig } from 'hls.js'

const importHls = lazyRuntime(() => import('hls.js'))

function hasMediaSourceSupport(): boolean {
  const mediaGlobal = globalThis as typeof globalThis & {
    ManagedMediaSource?: unknown
    WebKitMediaSource?: unknown
  }
  return typeof mediaGlobal.MediaSource !== 'undefined'
    || typeof mediaGlobal.ManagedMediaSource !== 'undefined'
    || typeof mediaGlobal.WebKitMediaSource !== 'undefined'
}

async function loadHlsRuntime(importModule: typeof importHls): Promise<HlsAdapterRuntime> {
  // AI modified: the module loader caches successful imports; allow a failed chunk request to retry.
  const hlsModule = await importModule()
  const HlsConstructor = hlsModule.default
  return {
    createHls: config => new HlsConstructor(config),
    events: hlsModule.Events,
    errorTypes: hlsModule.ErrorTypes,
    isSupported: () => HlsConstructor.isSupported(),
  }
}

/**
 * Creates an HLS adapter for use in `AudioPlayerOptions.adapters`.
 *
 * Creating an HLS engine with `hls.js` lazily imports the optional `hls.js` peer dependency.
 *
 * @param options Playback strategy and initial `hls.js` configuration.
 * @returns A reusable HLS adapter. One adapter can be owned by only one active player router.
 */
export function createHlsAdapter(options: HlsAdapterOptions = {}): HlsAudioAdapter {
  const importModule = options.loadRuntime ? lazyRuntime(options.loadRuntime) : importHls
  return new HlsAudioAdapterImpl(options, {
    // AI modified: SSR and workers can query support before a media element is available.
    audioElementFactory: () => typeof Audio === 'undefined' ? undefined : new Audio(),
    loadHlsRuntime: () => loadHlsRuntime(importModule),
    hasHlsRuntimeSupport: hasMediaSourceSupport,
  })
}
