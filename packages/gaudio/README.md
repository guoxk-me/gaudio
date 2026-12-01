# GAudio

A browser-first TypeScript audio streaming library with optional HLS and DASH adapters.

GAudio is currently pre-release. Use the documented API directly, but expect intentional API adjustments before the first official release.

## Install

```bash
pnpm add gaudio
```

Install only the adaptive dependency your application uses:

```bash
pnpm add gaudio hls.js
pnpm add gaudio dashjs
```

## Migrating playback configuration

- Pass a preset string such as `'balanced'`, or import `AdaptivePlaybackPresets.Balanced` via the named `AdaptivePlaybackPresets` object. The singular `AdaptivePlaybackPreset` is a string union type.
- Set `crossOrigin: 'anonymous'` for cross-origin Web Audio analysis, or `'use-credentials'` when the media element needs authenticated CORS. Omitting the option preserves the element's setting. For native media with ordinary requests, GAudio samples a captured stream when the browser supports it, so a redirect to a non-CORS CDN can still play through the element. `getAnalyzer()` can return `undefined` when capture is unavailable or blocked. Set an explicit CORS mode for reliable native analysis, including same-origin tracks. Custom analyzer factories do not change the request mode.
- Pass `{ autoAdvance: false }` as the second argument to `setPlaylist()` to stop after a track, or select `repeatMode: 'one' | 'all' | 'off'` for automatic playback.
- Reuse a byte buffer with `analyzer.getFrequencyData({ target })` or `getWaveformData({ target })`. Convert a frequency bin to Hz using `index * analyzer.binWidthHz`.
- For same-page retries of a failed vendor module, either adapter accepts `loadRuntime(attempt)`. Supply the module namespace from the deployment's loader. Each retry can use an authorized alternate specifier without rewriting signed URLs.
- After `dispose()`, player commands reject or throw `SOURCE_UNAVAILABLE`. Calling `dispose()` again is safe.

## Entry points

| Import | Contents |
| --- | --- |
| `gaudio` | `AudioPlayer`, `HttpAudioSource`, `BlobAudioSource`, `AudioAnalyzer`, `EventEmitter`, `AdaptivePlaybackPresets`, core types, adaptive event types, `AdaptiveContentType`, `AdaptivePlaybackPreset` |
| `gaudio/hls` | `createHlsAdapter`, HLS adapter types, `HlsConfig` |
| `gaudio/dash` | `createDashAdapter`, DASH adapter types, dash.js type re-exports |

The root entry does not import `hls.js` or `dashjs`.

## Capability map

GAudio combines a small high-level player with lower-level escape hatches for audio-heavy applications:

| Capability | APIs to reach for |
| --- | --- |
| Native browser playback | `AudioPlayer`, `MediaElementAudioEngine`, `canPlayType()`, `getBufferedRanges()`, `getSeekableRanges()`, `getPlayedRanges()` |
| Product playback controls | `load()`, `play()`, `pause()`, `stop()`, `seek()`, `fastSeek()`, volume, mute, loop, autoplay, preload, playback-rate, and pitch-preservation APIs |
| Queue and catalog flows | `setPlaylist()`, `next()`, `previous()`, `setAutoAdvance()`, `setRepeatMode()`, `fallbackSources`, `metadata`, `audioTracks`, and `selectAudioTrack()` |
| Source ownership | URL strings, `AudioSourceDescription`, `HttpAudioSource`, `BlobAudioSource`, and custom lazy `AudioSource` objects with `open()` and `close()` |
| System media controls | `mediaSession`, `setMediaSessionMetadata()`, browser action handlers, headset controls, keyboard media keys, and lock-screen metadata where supported |
| Visualization and metering | `analyzer: true`, `getAnalyzer()`, `AudioAnalyzer`, frequency data, waveform data, and custom analyzer factories |
| Adaptive audio streaming | `createHlsAdapter()`, `createDashAdapter()`, `AdaptivePlaybackPresets`, `AdaptivePlaybackPreset`, `contentType`, manifest events, segment events, variant events, and `setAdaptiveQuality()` |
| Observability and cleanup | Typed `AudioPlayerEvents`, `once()`, `removeAllListeners()`, `GAudioError` codes, active source inspection, active protocol inspection, and `dispose()` |

Core-only applications can stay on the root `gaudio` import. Adaptive applications opt into `gaudio/hls` or `gaudio/dash` so vendor code and configuration stay out of native-media bundles.

## Quick start

```ts
import { AudioPlayer } from 'gaudio'

const player = new AudioPlayer({
  source: 'https://example.com/audio.mp3',
  preload: 'auto',
  volume: 0.8,
  mediaSession: {
    metadata: {
      title: 'Episode 1',
      artist: 'Example Studio',
      album: 'Example Podcast',
      artwork: [
        { src: '/cover-512.png', sizes: '512x512', type: 'image/png' },
      ],
    },
  },
  analyzer: true,
})

player.on('statechange', state => console.log(state))
player.on('error', error => console.error(error.code))

await player.load()
await player.play()
```

## Core controls

```ts
player.pause()
player.stop()
await player.seek(30)
await player.fastSeek(45)

player.setVolume(0.6)
player.setMuted(false)
player.setLoop(false)
player.setAutoplay(false)
player.setPlaybackRate(1.25)
player.setPreservesPitch(true)
player.setPreload('metadata')

player.getBufferedRanges()
player.getSeekableRanges()
player.getPlayedRanges()
player.getAnalyzer()
player.getSource()
player.dispose()
```

Volume must be between `0` and `1`. Playback rate must be greater than `0`. Seek targets must be non-negative.

## Playlists and fallback sources

Use a playlist when an application owns track order, previous/next controls, and automatic continuation:

```ts
player.setPlaylist([
  {
    source: 'https://example.com/episode-1.mp3',
    fallbackSources: ['https://cdn.example.com/episode-1.mp3'],
    metadata: {
      title: 'Episode 1',
      artist: 'Example Studio',
    },
  },
  {
    source: 'https://example.com/episode-2.mp3',
    metadata: {
      title: 'Episode 2',
      artist: 'Example Studio',
    },
  },
])

await player.load()
await player.next()
await player.previous()
```

When a playlist track ends, GAudio automatically loads and plays the next track. If a track fails to load, its `fallbackSources` are attempted in order before an error is emitted.

For video companion audio or dubbed language selection, put alternate audio tracks inside a playlist track:

```ts
player.setPlaylist([
  {
    source: 'https://example.com/episode.zh-CN.m4a',
    defaultAudioTrackId: 'zh-CN',
    audioTracks: [
      {
        id: 'zh-CN',
        label: '简体中文',
        language: 'zh-CN',
        source: 'https://example.com/episode.zh-CN.m4a',
      },
      {
        id: 'en',
        label: 'English',
        language: 'en',
        source: 'https://example.com/episode.en.m4a',
      },
    ],
  },
])

await player.selectAudioTrack('en')
```

`selectAudioTrack()` keeps the current time and previous paused/playing state by default, so language changes stay on the same program timeline.

## Browser Media Session

Enable `mediaSession` to connect GAudio with browser and operating-system media controls. Supported browsers can show title, artist, album, and artwork in lock-screen or system media surfaces, and headset or keyboard media keys can trigger play, pause, stop, previous, next, seek forward, seek backward, and seek-to actions.

```ts
const player = new AudioPlayer({
  source: 'https://example.com/audio.mp3',
  mediaSession: true,
})

player.setMediaSessionMetadata({
  title: 'Episode 1',
  artist: 'Example Studio',
  album: 'Example Podcast',
})
```

Playlist track `metadata` takes priority while that track is active. `setMediaSessionMetadata()` updates the default metadata used by direct sources and playlist tracks that do not provide their own metadata.

## Source inputs

```ts
import { AudioPlayer, BlobAudioSource, HttpAudioSource } from 'gaudio'

player.setSource('https://example.com/audio.mp3')

player.setSource({
  url: 'https://example.com/media?id=42',
  protocol: 'hls',
  mimeType: 'application/vnd.apple.mpegurl',
})

player.setSource(new HttpAudioSource({
  url: 'https://example.com/program.mpd',
  protocol: 'dash',
  mimeType: 'application/dash+xml',
}))

const fileSource = new BlobAudioSource(file)
player.setSource(fileSource)
```

`HttpAudioSource` is only a URL wrapper; it does not attach headers, set credentials, or refresh expired tokens. Custom `AudioSource` objects can lazily open signed URLs, local object URLs, or app-owned resources through `open()` and `close()`. For HLS/DASH manifests and segments that need authentication after playback starts, use the selected vendor's request hooks through the adapter configuration.

## Adaptive playback

```ts
import { AdaptivePlaybackPresets, AudioPlayer } from 'gaudio'
import { createDashAdapter } from 'gaudio/dash'
import { createHlsAdapter } from 'gaudio/hls'

const hlsAdapter = createHlsAdapter({
  playbackStrategy: 'native-first',
  contentType: 'vod',
  preset: AdaptivePlaybackPresets.Balanced,
})

const dashAdapter = createDashAdapter({
  contentType: 'vod',
  preset: AdaptivePlaybackPresets.Balanced,
})

const player = new AudioPlayer({
  adapters: [hlsAdapter, dashAdapter],
})
```

`Balanced` is used when `preset` is omitted. Choose `FastStart` for smaller startup buffers or `Stable` for weak and variable networks. Use `contentType: 'long-form'` for audiobooks and multi-hour programs, or `contentType: 'live'` for HLS/DASH live streams with latency and reconnect tuning. Explicit vendor configuration overrides the selected preset and content type.

GAudio emits `manifestloaded` for the initial list, `variantschange` for a subsequent change in available qualities, and `variantchange` for the rendered quality. Use the player-level API for protocol-neutral quality controls:

```ts
const variants = player.getAdaptiveVariants()
await player.setAdaptiveQuality('auto')
await player.setAdaptiveQuality(variants[0].id)
```

Native HLS still uses browser-owned ABR and does not expose manual variants. Advanced integrations can still inspect the exposed `hlsInstance` or `dashInstance` from adapter subpaths.

## Events

```ts
const unsubscribe = player.on('playing', () => console.log('playing'))

player.once('ended', () => console.log('done'))
player.removeAllListeners('timeupdate')
unsubscribe()
```

## Audio analysis

Use the player-level analyzer option for the built-in media element, HLS, and DASH engines:

```ts
const player = new AudioPlayer({
  source: 'https://example.com/audio.mp3',
  analyzer: {
    fftSize: 1024,
  },
})

await player.load()

const analyzer = player.getAnalyzer()
const frequency = analyzer?.getFrequencyData({ binCount: 64 })
const waveform = analyzer?.getWaveformData({ sampleCount: 128 })
```

Custom engines can expose `createAnalyzer`, or applications can pass `analyzer.createAnalyzer` to connect their own Web Audio graph.

For lower-level Web Audio usage, `AudioAnalyzer` reads frequency and waveform byte samples from an `AudioNode`:

```ts
import { AudioAnalyzer } from 'gaudio'

const audioContext = new AudioContext()
const oscillator = audioContext.createOscillator()
const analyzer = new AudioAnalyzer(audioContext, oscillator, 2048)

oscillator.start()

const frequency = analyzer.getFrequencyData({ binCount: 64 })
const waveform = analyzer.getWaveformData({ sampleCount: 128 })

analyzer.dispose()
oscillator.stop()
await audioContext.close()
```

See the [GAudio documentation](https://guoxk.github.io/gaudio/) for bilingual guides, API reference, and interactive examples with adaptive quality controls and a canvas spectrum visualizer.
