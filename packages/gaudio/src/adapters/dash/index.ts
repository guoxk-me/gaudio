// @env browser

import type { DashAdapterOptions, DashAudioAdapter, DashRuntime } from './dash-audio-adapter'
import { lazyRuntime } from '../lazy-runtime'
import { DashAudioAdapterImpl } from './dash-audio-adapter'

export type { DashAdapterOptions, DashAudioAdapter } from './dash-audio-adapter'
export type { MediaPlayerClass, MediaPlayerSettingClass } from 'dashjs'

const importDash = lazyRuntime(() => import('dashjs'))

function hasMediaSourceSupport(): boolean {
  const mediaGlobal = globalThis as typeof globalThis & {
    ManagedMediaSource?: unknown
    WebKitMediaSource?: unknown
  }
  return typeof mediaGlobal.MediaSource !== 'undefined'
    || typeof mediaGlobal.ManagedMediaSource !== 'undefined'
    || typeof mediaGlobal.WebKitMediaSource !== 'undefined'
}

async function loadDashRuntime(importModule: typeof importDash): Promise<DashRuntime> {
  // AI modified: keep the optional import lazy and allow a failed chunk request to retry.
  const dashModule = await importModule()
  return {
    createDashPlayer: () => dashModule.MediaPlayer().create(),
    events: dashModule.MediaPlayer.events,
    errors: dashModule.MediaPlayer.errors,
  }
}

/**
 * Creates a DASH adapter for use in `AudioPlayerOptions.adapters`.
 *
 * Creating a DASH engine lazily imports the optional `dashjs` peer dependency.
 *
 * @param options Initial dash.js playback settings.
 * @returns A reusable DASH adapter. One adapter can be owned by only one active player router.
 */
export function createDashAdapter(options: DashAdapterOptions = {}): DashAudioAdapter {
  const importModule = options.loadRuntime ? lazyRuntime(options.loadRuntime) : importDash
  return new DashAudioAdapterImpl(options, {
    audioElementFactory: () => new Audio(),
    loadDashRuntime: () => loadDashRuntime(importModule),
    isDashSupported: hasMediaSourceSupport,
  })
}
