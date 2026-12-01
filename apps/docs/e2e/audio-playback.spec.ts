import type { AdaptiveSegmentUpdate } from 'gaudio'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'

// AI modified: exercise the built package against real browser media events and vendor runtimes.
const packageBase = '/gaudio/node_modules/gaudio/dist/'

// AI modified: Chromium may still have media range fetches in flight when a playback test finishes.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
})

for (const mode of ['built-in', 'factory fallback'] as const) {
  test(`the ${mode} analyzer receives a signal after a cross-origin fallback and seek`, async ({ page }) => {
    await page.route('**/broken-audio.wav', route => route.fulfill({ status: 404 }))
    await page.route('http://localhost:4173/cors-audio.wav', async (route) => {
      const sample = await route.fetch({ url: 'http://127.0.0.1:4173/gaudio/audio/wav/signal-bloom.wav' })
      await route.fulfill({ response: sample, headers: { ...sample.headers(), 'access-control-allow-origin': '*' } })
    })
    await page.goto('/gaudio/')
    await page.mouse.click(1, 1)
    const playback = await page.evaluate(async ({ base, mode }) => {
      const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
      const player = new AudioPlayer({ crossOrigin: 'anonymous', analyzer: mode === 'built-in' ? true : { createAnalyzer: () => undefined } })
      const errors: string[] = []
      player.on('error', error => errors.push(error.code))
      try {
        const wavSupport = player.canPlayType('audio/wav')
        player.setPlaylist([{ source: '/broken-audio.wav', fallbackSources: ['http://localhost:4173/cors-audio.wav'] }])
        await player.load()
        await player.seek(2)
        await player.play()
        const analyzer = player.getAnalyzer()
        if (!analyzer) {
          throw new Error('Expected an analyzer after loading the fallback')
        }
        const deadline = performance.now() + 3000
        while (performance.now() < deadline) {
          if (analyzer.getFrequencyData().some(bin => bin > 0)) {
            return { wavSupport, position: player.getCurrentTime(), errors, hasSignal: true }
          }
          await new Promise(requestAnimationFrame)
        }
        return { wavSupport, position: player.getCurrentTime(), errors, hasSignal: false }
      }
      finally {
        player.dispose()
      }
    }, { base: packageBase, mode })
    expect(playback.wavSupport).toBeTruthy()
    expect(playback.position).toBeGreaterThanOrEqual(2)
    expect(playback.errors).toEqual([])
    expect(playback.hasSignal).toBe(true)
  })
}

test('keeps opaque cross-origin audio playable after analyzing a same-origin track', async ({ page }) => {
  await page.route('http://localhost:4173/opaque.wav', async (route) => {
    const wav = await route.fetch({ url: 'http://127.0.0.1:4173/gaudio/audio/wav/signal-bloom.wav' })
    await route.fulfill({ contentType: 'audio/wav', body: await wav.body() })
  })
  await page.goto('/gaudio/')
  await page.mouse.click(1, 1)
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
    const player = new AudioPlayer({ analyzer: true, source: '/gaudio/audio/wav/signal-bloom.wav' })
    try {
      await player.load()
      const firstAnalyzed = !!player.getAnalyzer()
      player.setSource('http://localhost:4173/opaque.wav')
      await player.play()
      return { firstAnalyzed, secondAnalyzed: !!player.getAnalyzer(), playing: !player.isPaused() }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback).toEqual({ firstAnalyzed: true, secondAnalyzed: false, playing: true })
})

test('keeps native output on an injected element across an opaque redirect', async ({ page }) => {
  await page.route('**/redirect.wav', route => route.fulfill({
    status: 302,
    headers: { location: 'http://localhost:4173/gaudio/audio/wav/signal-bloom.wav' },
  }))
  await page.goto('/gaudio/')
  await page.mouse.click(1, 1)
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer, MediaElementAudioEngine }: typeof import('gaudio') = await import(`${base}index.js`)
    const audio = new Audio()
    const player = new AudioPlayer({ analyzer: true, source: '/gaudio/audio/wav/signal-bloom.wav' }, new MediaElementAudioEngine(audio))
    try {
      const hasSignal = async (): Promise<boolean> => {
        const analyzer = player.getAnalyzer()
        if (!analyzer) {
          return false
        }
        const deadline = performance.now() + 3000
        while (performance.now() < deadline) {
          if (analyzer.getFrequencyData().some(Boolean)) {
            return true
          }
          await new Promise(requestAnimationFrame)
        }
        return false
      }
      await player.play()
      const firstHasSignal = await hasSignal()
      player.setSource('/redirect.wav')
      await player.play()
      const redirectedIsPlaying = !audio.paused
      player.setSource('/gaudio/audio/wav/signal-bloom.wav?third')
      await player.play()
      const thirdHasSignal = await hasSignal()
      // A permanently rerouted element rejects a second createMediaElementSource call.
      const probe = new AudioContext()
      try {
        probe.createMediaElementSource(audio).disconnect()
      }
      finally {
        await probe.close()
      }
      return { firstHasSignal, redirectedIsPlaying, thirdHasSignal, cors: audio.crossOrigin }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback).toEqual({ firstHasSignal: true, redirectedIsPlaying: true, thirdHasSignal: true, cors: null })
})

test('retains playback rate and delivers the first pause after switching sources', async ({ page }) => {
  await page.goto('/gaudio/')
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
    const wav = '/gaudio/audio/wav/signal-bloom.wav'
    const player = new AudioPlayer({ source: wav, muted: true, playbackRate: 1.75 })
    try {
      await player.play()
      const firstRate = player.getPlaybackRate()
      player.setPlaybackRate(2)
      player.setSource(`${wav}?second`)
      await player.play()
      const paused = new Promise<void>(resolve => player.once('pause', () => resolve()))
      player.pause()
      await paused
      return { firstRate, secondRate: player.getPlaybackRate(), state: player.getState() }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback).toEqual({ firstRate: 1.75, secondRate: 2, state: 'paused' })
})

test('disposes a playing element after its analyzer has already been released', async ({ page }) => {
  await page.goto('/gaudio/')
  await page.mouse.click(1, 1)
  const released = await page.evaluate(async (base) => {
    const { AudioPlayer, MediaElementAudioEngine }: typeof import('gaudio') = await import(`${base}index.js`)
    const audio = new Audio()
    const player = new AudioPlayer({ source: '/gaudio/audio/wav/signal-bloom.wav', analyzer: true, crossOrigin: 'anonymous' }, new MediaElementAudioEngine(audio))
    await player.play()
    const analyzer = player.getAnalyzer()
    analyzer?.dispose()
    player.dispose()
    player.dispose()
    return !!analyzer && audio.paused && !audio.hasAttribute('src')
  }, packageBase)
  expect(released).toBe(true)
})

test('honors an explicit credentialed CORS mode on the supplied media element', async ({ page }) => {
  await page.route('http://localhost:4173/credentials.wav', async (route) => {
    const wav = await route.fetch({ url: 'http://127.0.0.1:4173/gaudio/audio/wav/signal-bloom.wav' })
    await route.fulfill({
      contentType: 'audio/wav',
      body: await wav.body(),
      headers: { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Allow-Credentials': 'true' },
    })
  })
  await page.goto('/gaudio/')
  const mode = await page.evaluate(async (base) => {
    const { AudioPlayer, MediaElementAudioEngine }: typeof import('gaudio') = await import(`${base}index.js`)
    const audio = new Audio()
    const player = new AudioPlayer({ source: 'http://localhost:4173/credentials.wav', crossOrigin: 'use-credentials' }, new MediaElementAudioEngine(audio))
    try {
      await player.load()
      return audio.crossOrigin
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(mode).toBe('use-credentials')
})

test('keeps the play position and playback state across two immediate track switches', async ({ page }) => {
  await page.goto('/gaudio/')
  await page.mouse.click(1, 1)
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer, GAudioError }: typeof import('gaudio') = await import(`${base}index.js`)
    const player = new AudioPlayer({ muted: true })
    const source = '/gaudio/audio/wav/signal-bloom.wav'
    try {
      player.setPlaylist([{ source, audioTracks: ['a', 'b', 'c'].map(id => ({ id, source: `${source}?${id}` })) }])
      await player.play()
      await player.seek(5)
      const interrupted = player.selectAudioTrack('b').catch((error: unknown) => error instanceof GAudioError ? error.code : Promise.reject(error))
      await player.selectAudioTrack('c')
      return {
        interrupted: await interrupted,
        selected: player.getSelectedAudioTrack()?.id,
        position: player.getCurrentTime(),
        paused: player.isPaused(),
      }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback).toMatchObject({ interrupted: 'LOAD_ABORTED', selected: 'c', paused: false })
  expect(playback.position).toBeGreaterThanOrEqual(5)
})

for (const method of ['seek', 'fastSeek'] as const) {
  test(`honors an explicit ${method} while switching to another audio track`, async ({ page }) => {
    await page.goto('/gaudio/')
    const playback = await page.evaluate(async ({ base, method }) => {
      const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
      const source = '/gaudio/audio/wav/signal-bloom.wav'
      const player = new AudioPlayer()
      try {
        player.setPlaylist([{ source, audioTracks: [{ id: 'main', source }, { id: 'alternate', source: `${source}?alternate` }] }])
        await player.load()
        await player.seek(2)
        // AI modified: both operations start before the alternate file has any metadata.
        const switched = player.selectAudioTrack('alternate')
        await Promise.all([switched, player[method](7)])
        return { selected: player.getSelectedAudioTrack()?.id, position: player.getCurrentTime(), paused: player.isPaused() }
      }
      finally {
        player.dispose()
      }
    }, { base: packageBase, method })
    expect(playback).toMatchObject({ selected: 'alternate', paused: true })
    expect(playback.position).toBeCloseTo(7, 1)
  })
}

test('honors pause during the seek that starts a single-track repeat', async ({ page }) => {
  await page.goto('/gaudio/')
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
    const player = new AudioPlayer({ muted: true })
    player.setPlaylist([{ source: '/gaudio/audio/wav/signal-bloom.wav' }], { repeatMode: 'one' })
    try {
      await player.play()
      const sought = new Promise<void>((resolve) => {
        player.once('ended', () => player.once('seeking', () => {
          player.pause()
          player.once('seeked', () => resolve())
        }))
      })
      await player.seek(player.getDuration() - 0.1)
      await sought
      await new Promise(requestAnimationFrame)
      return player.isPaused()
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback).toBe(true)
})

test('keeps a stopped HLS track at the beginning after config reload', async ({ page }) => {
  await page.goto('/gaudio/')
  await page.mouse.click(1, 1)
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
    const { createHlsAdapter }: typeof import('gaudio/hls') = await import(`${base}hls.js`)
    const adapter = createHlsAdapter({ playbackStrategy: 'hls-only' })
    const player = new AudioPlayer({ adapters: [adapter], source: '/gaudio/audio/hls/signal-bloom.m3u8' })
    try {
      await player.play()
      await player.seek(4)
      const reloaded = adapter.updateConfig({}, { apply: 'reload' })
      player.stop()
      await reloaded
      return { paused: player.isPaused(), position: player.getCurrentTime(), state: player.getState() }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback).toEqual({ paused: true, position: 0, state: 'ready' })
})

test('resumes at the original HLS position after two consecutive config reloads', async ({ page }) => {
  await page.goto('/gaudio/')
  await page.mouse.click(1, 1)
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer, GAudioError }: typeof import('gaudio') = await import(`${base}index.js`)
    const { createHlsAdapter }: typeof import('gaudio/hls') = await import(`${base}hls.js`)
    const adapter = createHlsAdapter({ playbackStrategy: 'hls-only' })
    const player = new AudioPlayer({ adapters: [adapter], source: '/gaudio/audio/hls/signal-bloom.m3u8' })
    try {
      await player.play()
      await player.seek(6)
      const interrupted = adapter.updateConfig({ maxBufferLength: 12 }, { apply: 'reload' })
        .catch((error: unknown) => error instanceof GAudioError ? error.code : Promise.reject(error))
      await adapter.updateConfig({ maxBufferLength: 14 }, { apply: 'reload' })
      return { interrupted: await interrupted, position: player.getCurrentTime(), paused: player.isPaused() }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback).toMatchObject({ interrupted: 'LOAD_ABORTED', paused: false })
  expect(playback.position).toBeGreaterThanOrEqual(6)
})

test('reports automatic HLS quality after hls.js recovers from a failed manual level', async ({ page }) => {
  await page.route('**/signal-bloom-128k.m3u8', route => route.fulfill({ status: 404 }))
  await page.goto('/gaudio/')
  await page.mouse.click(1, 1)
  const selection = await page.evaluate(async (base) => {
    const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
    const { createHlsAdapter }: typeof import('gaudio/hls') = await import(`${base}hls.js`)
    const adapter = createHlsAdapter({
      playbackStrategy: 'hls-only',
      config: { startLevel: 0, maxBufferLength: 2, maxMaxBufferLength: 2, playlistLoadPolicy: { default: { errorRetry: null } } },
    })
    const player = new AudioPlayer({ adapters: [adapter], source: '/gaudio/audio/hls/signal-bloom.m3u8' })
    // AI modified: reserve the broken playlist for an explicit manual selection.
    player.on('manifestloaded', () => {
      if (adapter.hlsInstance) {
        adapter.hlsInstance.autoLevelCapping = 0
      }
    })
    try {
      await player.play()
      const highest = player.getAdaptiveVariants()[2].id
      const failed = new Promise<string>((resolve, reject) => {
        player.on('streamerror', (failure) => {
          if (failure.isFatal) {
            reject(new Error(failure.code))
          }
          else if (failure.code === 'levelLoadError') {
            resolve(failure.code)
          }
        })
      })
      await player.setAdaptiveQuality(highest)
      const before = player.getAdaptiveQualitySelection()
      await player.seek(10)
      const errorCode = await failed
      return { highest, before, after: player.getAdaptiveQualitySelection(), auto: adapter.hlsInstance?.autoLevelEnabled, errorCode, paused: player.isPaused() }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(selection.before).toBe(selection.highest)
  expect(selection).toMatchObject({ after: 'auto', auto: true, errorCode: 'levelLoadError', paused: false })
})

test('retains the active object URL when two loads share a BlobAudioSource', async ({ page }) => {
  await page.goto('/gaudio/')
  const playback = await page.evaluate(async (base) => {
    const { BlobAudioSource, GAudioError, MediaElementAudioEngine }: typeof import('gaudio') = await import(`${base}index.js`)
    const wav = await fetch('/gaudio/audio/wav/signal-bloom.wav')
    const source = new BlobAudioSource(await wav.blob())
    const engine = new MediaElementAudioEngine()
    const interrupted = engine.load(source).catch((error: unknown) => error instanceof GAudioError ? error.code : Promise.reject(error))
    await engine.load(source)
    const duration = engine.getDuration()
    const hasUrl = !!source.url
    engine.dispose()
    return { interrupted: await interrupted, hasUrl, duration, isReleased: !source.url }
  }, packageBase)
  expect(playback).toMatchObject({ interrupted: 'LOAD_ABORTED', hasUrl: true, isReleased: true })
  expect(playback.duration).toBeGreaterThan(0)
})

test('recovers in the same document after the first native HLS and DASH imports return 503', async ({ page }) => {
  const packageRoot = fileURLToPath(new URL('../../../packages/gaudio/', import.meta.url))
  const attempts = { hls: 0, dash: 0 }
  const imports: Record<string, string> = {}
  const integrity: Record<string, string> = {}
  await page.route('**/retry.html', route => route.fulfill({
    contentType: 'text/html',
    body: `<script type="importmap">${JSON.stringify({ imports, integrity })}</script>`,
  }))
  await page.route('**/retry-dist/*.js', route => route.fulfill({
    contentType: 'text/javascript',
    path: join(packageRoot, 'dist', basename(new URL(route.request().url()).pathname)),
  }))
  for (const protocol of ['hls', 'dash'] as const) {
    const peer = protocol === 'hls' ? 'hls.js/dist/hls.mjs' : 'dashjs/dist/modern/esm/dash.all.min.js'
    const path = join(packageRoot, 'node_modules', peer)
    const url = `/peer/${protocol}.mjs?signature=fixture`
    const retryUrl = `${url}#retry`
    const hash = `sha384-${createHash('sha384').update(await readFile(path)).digest('base64')}`
    imports[protocol === 'hls' ? 'hls.js' : 'dashjs'] = url
    imports[`retry-${protocol}`] = retryUrl
    integrity[url] = hash
    integrity[retryUrl] = hash
    await page.route(`**/peer/${protocol}.mjs*`, (route) => {
      if (new URL(route.request().url()).search !== '?signature=fixture') {
        return route.fulfill({ status: 403 })
      }
      attempts[protocol] += 1
      return attempts[protocol] === 1
        ? route.fulfill({ status: 503 })
        : route.fulfill({ contentType: 'text/javascript', path })
    })
  }
  await page.goto('/retry.html')
  const attemptsRejected = await page.evaluate(async (base) => {
    const { createHlsAdapter }: typeof import('gaudio/hls') = await import(`${base}hls.js`)
    const { createDashAdapter }: typeof import('gaudio/dash') = await import(`${base}dash.js`)
    const adapters = [
      createHlsAdapter({ playbackStrategy: 'hls-only', loadRuntime: attempt => import(attempt ? 'retry-hls' : 'hls.js') }),
      createDashAdapter({ loadRuntime: attempt => import(attempt ? 'retry-dash' : 'dashjs') }),
    ]
    const firstAttempts = await Promise.allSettled(adapters.map(adapter => adapter.createEngine()))
    for (const adapter of adapters) {
      const engine = await adapter.createEngine()
      engine.dispose()
    }
    return firstAttempts.map(attempt => attempt.status)
  }, '/retry-dist/')
  expect(attemptsRejected).toEqual(['rejected', 'rejected'])
  expect(attempts).toEqual({ hls: 2, dash: 2 })
})

test('retries a failed vendor chunk in the built demo without reloading the page', async ({ page }) => {
  const dist = fileURLToPath(new URL('../.vitepress/dist/', import.meta.url))
  expect(existsSync(join(dist, 'examples/index.html')), 'Build the docs with pnpm docs:build before running this production test directly').toBe(true)
  const attempts = { hls: 0, dash: 0 }
  let documentRequests = 0
  await page.route('**/gaudio/examples/', (route) => {
    documentRequests += 1
    return route.fulfill({ path: join(dist, 'examples/index.html') })
  })
  await page.route('**/gaudio/assets/**', (route) => {
    const { pathname } = new URL(route.request().url())
    const vendor = basename(pathname).split(/[.-]/)[0]
    if (vendor === 'hls' || vendor === 'dash') {
      attempts[vendor] += 1
      if (attempts[vendor] === 1) {
        return route.fulfill({ status: 503 })
      }
    }
    return route.fulfill({ path: join(dist, pathname.slice('/gaudio/'.length)) })
  })
  await page.goto('/gaudio/examples/')
  const studio = page.locator('.gaudio-studio')
  for (const protocol of ['hls', 'dash'] as const) {
    const selectProtocol = studio.getByRole('button', { name: protocol.toUpperCase(), exact: true })
    await selectProtocol.click()
    await expect.poll(() => attempts[protocol]).toBe(1)
    await studio.getByRole('button', { name: 'MP3', exact: true }).click()
    await selectProtocol.click()
    await expect(studio).toContainText(`${protocol} / ${protocol}.js`)
    expect(attempts[protocol]).toBe(2)
  }
  expect(documentRequests).toBe(1)
})

test('loads and releases the signed HLS source from the bilingual recipe', async ({ page }) => {
  const manifest = '/gaudio/audio/hls/signal-bloom.m3u8?signature=recipe'
  await page.route('**/api/audio-url', route => route.fulfill({
    json: { url: manifest, expiresAt: Date.now() + 60_000 },
  }))
  await page.route('**/api/audio-url/release', route => route.fulfill({ status: 204 }))
  await page.goto('/gaudio/guide/recipes')
  const released = page.waitForRequest(request => request.url().endsWith('/api/audio-url/release') && request.method() === 'POST')
  const manifestRequest = page.waitForRequest(request => request.url().endsWith(manifest))
  // AI modified: run the same source file that VitePress includes in both recipe pages.
  const loaded = page.evaluate(async (recipeUrl) => {
    const { createSignedAudioPlayer }: typeof import('../examples/signed-audio-player') = await import(recipeUrl)
    const player = createSignedAudioPlayer()
    try {
      await player.load()
      return { state: player.getState(), protocol: player.getActiveAdaptivePlayback()?.protocol }
    }
    finally {
      player.dispose()
    }
  }, '/gaudio/examples/signed-audio-player.ts')
  const [playback] = await Promise.all([loaded, manifestRequest, released])
  expect(playback).toEqual({ state: 'ready', protocol: 'hls' })
})

test('falls back after dash.js exhausts an initialization segment request', async ({ page }) => {
  await page.route('**/dash/*-init-*.m4s', route => route.fulfill({ status: 404 }))
  await page.goto('/gaudio/')
  const playback = await page.evaluate(async (base) => {
    const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
    const { createDashAdapter }: typeof import('gaudio/dash') = await import(`${base}dash.js`)
    const player = new AudioPlayer({
      adapters: [createDashAdapter({ settings: { streaming: { retryAttempts: { InitializationSegment: 0 } } } })],
    })
    const errors: string[] = []
    const failedRequests: string[] = []
    const loadedSegments: Array<string | undefined> = []
    player.on('segmentloaded', segment => loadedSegments.push(segment.url))
    player.on('error', error => errors.push(error.code))
    player.on('streamerror', failure => failedRequests.push(failure.category))
    try {
      player.setPlaylist([{
        source: '/gaudio/audio/dash/signal-bloom.mpd',
        fallbackSources: ['/gaudio/audio/mp3/signal-bloom.mp3'],
      }])
      await player.load()
      return { source: player.getSource()?.url, state: player.getState(), errors, failedRequests, loadedSegments }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(playback.source).toBe('/gaudio/audio/mp3/signal-bloom.mp3')
  expect(playback.state).toBe('ready')
  expect(playback.errors).toEqual([])
  expect(playback.failedRequests).toContain('segment')
  expect(playback.loadedSegments.filter(url => url?.includes('-init-'))).toEqual([])
})

test('releases an unavailable manual DASH quality when the bitrate cap changes', async ({ page }) => {
  await page.goto('/gaudio/')
  const selection = await page.evaluate(async (base) => {
    const { AudioPlayer, GAudioError }: typeof import('gaudio') = await import(`${base}index.js`)
    const { createDashAdapter }: typeof import('gaudio/dash') = await import(`${base}dash.js`)
    const adapter = createDashAdapter()
    const player = new AudioPlayer({ adapters: [adapter], source: '/gaudio/audio/dash/signal-bloom.mpd' })
    try {
      await player.load()
      await player.setAdaptiveQuality('2')
      const before = player.getAdaptiveQualitySelection()
      const published: string[][] = []
      player.on('variantschange', variants => published.push(variants.map(variant => variant.id)))
      // AI modified: the fixture offers 48, 96 and 128 kbps, so the cap removes the manual selection.
      adapter.updateSettings({ streaming: { abr: { maxBitrate: { audio: 64 } } } })
      const available = player.getAdaptiveVariants().map(variant => variant.id)
      const after = player.getAdaptiveQualitySelection()
      const rejected = await player.setAdaptiveQuality('2')
        .catch((error: unknown) => error instanceof GAudioError ? error.code : Promise.reject(error))
      const auto = adapter.dashInstance?.getSettings().streaming?.abr?.autoSwitchBitrate?.audio
      adapter.updateSettings({ streaming: { abr: { maxBitrate: { audio: -1 } } } })
      return { before, after, available, published, rejected, auto }
    }
    finally {
      player.dispose()
    }
  }, packageBase)
  expect(selection).toEqual({
    before: '2',
    after: 'auto',
    available: ['0'],
    published: [['0'], ['0', '1', '2']],
    rejected: 'ADAPTIVE_STREAM_ERROR',
    auto: true,
  })
})

for (const protocol of ['hls', 'dash'] as const) {
  test(`plays and seeks a local ${protocol} manifest`, async ({ page }) => {
    await page.goto('/gaudio/')
    await page.mouse.click(1, 1)
    const playback = await page.evaluate(async ({ base, protocol }) => {
      const { AudioPlayer }: typeof import('gaudio') = await import(`${base}index.js`)
      const { createHlsAdapter }: typeof import('gaudio/hls') = await import(`${base}hls.js`)
      const { createDashAdapter }: typeof import('gaudio/dash') = await import(`${base}dash.js`)
      const isHls = protocol === 'hls'
      const hlsAdapter = isHls ? createHlsAdapter({ playbackStrategy: 'hls-only' }) : undefined
      const player = new AudioPlayer({
        source: `/gaudio/audio/${protocol}/signal-bloom.${isHls ? 'm3u8' : 'mpd'}`,
        adapters: [hlsAdapter ?? createDashAdapter()],
      })
      // AI modified: real dash.js requests expose fields that differ from its TypeScript declarations.
      const started: AdaptiveSegmentUpdate[] = []
      const completed: AdaptiveSegmentUpdate[] = []
      player.on('segmentloadstart', segment => started.push(segment))
      player.on('segmentloaded', segment => completed.push(segment))
      try {
        await player.load()
        await player.play()
        await player.seek(3)
        const events: string[] = []
        player.on('manifestloaded', () => events.push('manifestloaded'))
        player.on('variantschange', () => events.push('variantschange'))
        const originalIds = player.getAdaptiveVariants().map(variant => variant.id)
        if (hlsAdapter?.hlsInstance) {
          hlsAdapter.hlsInstance.removeLevel(0)
          await player.setAdaptiveQuality(originalIds[1])
        }
        return {
          originalIds,
          events,
          started,
          completed,
          selected: player.getAdaptiveQualitySelection(),
          implementation: player.getActiveAdaptivePlayback()?.implementation,
          variantIds: player.getAdaptiveVariants().map(variant => variant.id),
          position: player.getCurrentTime(),
          isPaused: player.isPaused(),
        }
      }
      finally {
        player.dispose()
      }
    }, { base: packageBase, protocol })
    expect(playback.implementation).toBe(protocol === 'hls' ? 'hls.js' : 'dash.js')
    expect(playback.originalIds.length).toBeGreaterThan(1)
    if (protocol === 'hls') {
      expect(playback.events).toEqual(['variantschange'])
      expect(playback.variantIds).toEqual(playback.originalIds.slice(1))
      expect(playback.selected).toBe(playback.originalIds[1])
    }
    else {
      for (const segments of [playback.started, playback.completed]) {
        const init = segments.find(segment => segment.url?.includes('-init-'))
        const media = segments.find(segment => segment.url?.includes('-segment-'))
        expect(playback.originalIds).toContain(init?.variantId)
        expect(init).not.toHaveProperty('duration')
        expect(playback.originalIds).toContain(media?.variantId)
        expect(media?.duration).toBeGreaterThan(0)
      }
    }
    expect(new Set(playback.variantIds).size).toBe(playback.variantIds.length)
    expect(playback.position).toBeGreaterThanOrEqual(3)
    expect(playback.isPaused).toBe(false)
  })
}
