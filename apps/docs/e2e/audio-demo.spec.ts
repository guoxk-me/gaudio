import { expect, test } from '@playwright/test'

test('interactive audio demo renders the playable surface', async ({ page }) => {
  await page.goto('/gaudio/examples/')

  await expect(page.getByRole('heading', { name: 'Interactive Demo' })).toBeVisible()
  const musicPlayer = page.getByRole('region', { name: 'Music player demo' })
  const sampleCatalog = page.getByRole('region', { name: 'Sample track catalog' })

  await expect(musicPlayer).toBeVisible()
  await expect(sampleCatalog).toBeVisible()
  await expect(sampleCatalog.getByRole('button', { name: /Signal Bloom/ })).toBeVisible()
  await expect(musicPlayer.getByRole('button', { name: 'Play' })).toBeVisible()
  await expect(page.getByLabel('Audio analyzer visualization')).toBeVisible()
  await expect(musicPlayer.getByLabel('Seek')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start visualizer' })).toHaveCount(0)

  await page.getByRole('tab', { name: 'Source' }).click()
  const sourcePanel = page.getByRole('region', { name: 'Source' })
  await expect(sourcePanel.getByRole('button', { name: 'Load source' })).toBeVisible()
  await expect(sourcePanel.getByText('Audio quality')).toBeVisible()

  await musicPlayer.getByLabel('Seek').scrollIntoViewIfNeeded()
  const isHeaderAboveDemo = await page.evaluate(() => {
    const examplesLink = Array.from(document.querySelectorAll('.VPNav a'))
      .find(link => link.textContent?.includes('Examples'))

    if (!examplesLink) {
      return false
    }

    const headerLinkBounds = examplesLink.getBoundingClientRect()
    const topElement = document.elementFromPoint(
      headerLinkBounds.left + headerLinkBounds.width / 2,
      headerLinkBounds.top + headerLinkBounds.height / 2,
    )

    return topElement?.closest('.VPNav') !== null
  })

  expect(isHeaderAboveDemo).toBe(true)

  await sampleCatalog.getByRole('button', { name: /Signal Bloom/ }).click()
  await expect(page.getByRole('heading', { name: 'Signal Bloom' })).toBeVisible()

  // AI modified: select HLS before opening Adaptive because changing format remounts the tab panel.
  await page.locator('.gaudio-studio').getByRole('button', { name: 'HLS', exact: true }).click()
  await expect(page.locator('.gaudio-studio')).toContainText('hls / hls.js')
  await page.getByRole('tab', { name: 'Adaptive' }).click()
  const adaptiveControls = page.getByRole('region', { name: 'Adaptive' })
  await expect(adaptiveControls).toBeVisible()
  const manualQualityOption = adaptiveControls.locator('button, [role="radio"]').filter({ hasText: /kbps/ }).first()
  await expect.poll(async () => manualQualityOption.count()).toBeGreaterThan(0)
  await manualQualityOption.click()
  await expect(manualQualityOption).toHaveAttribute('data-state', 'on')

  await musicPlayer.getByLabel('Next track').click()

  await page.getByRole('tab', { name: 'Live telemetry' }).click()
  await page.getByRole('tab', { name: 'Events' }).click()
  await expect(page.getByRole('complementary', { name: 'Player status and events' })).toContainText('statechange')
})

test('homepage mini player renders and links to the full demo', async ({ page }) => {
  await page.goto('/gaudio/')

  const miniPlayer = page.getByRole('region', { name: 'GAudio homepage mini player' })
  await expect(miniPlayer).toBeVisible()
  await expect(miniPlayer.getByRole('link', { name: 'Open interactive demo' })).toHaveAttribute('href', /examples/)
  await expect(miniPlayer.getByRole('button', { name: 'Play' })).toBeVisible()
})

for (const sourceMode of ['URL string', 'Source object']) {
  test(`loading a custom MP3 as a ${sourceMode} clears the previous HLS sample`, async ({ page }) => {
    await page.goto('/gaudio/examples/')
    const studio = page.locator('.gaudio-studio')
    const nowPlaying = studio.locator('.gaudio-studio__now-playing')
    const source = studio.getByRole('region', { name: 'Source' })
    const hls = studio.getByRole('button', { name: 'HLS', exact: true })
    await hls.click()
    await expect(nowPlaying).toContainText('hls / hls.js')
    await studio.getByRole('tab', { name: 'Adaptive' }).click()
    const adaptive = studio.getByRole('region', { name: 'Adaptive' })
    const manualQuality = adaptive.locator('button, [role="radio"]').filter({ hasText: /kbps/ }).first()
    await manualQuality.click()
    await expect(manualQuality).toHaveAttribute('data-state', 'on')

    await studio.getByRole('tab', { name: 'Source' }).click()
    const url = '/gaudio/audio/mp3/signal-bloom.mp3'
    await source.getByLabel('Source URL').fill(url)
    if (sourceMode === 'Source object') {
      await source.getByRole('combobox', { name: 'Source mode' }).click()
      await page.getByRole('option', { name: sourceMode }).click()
    }
    await source.getByRole('button', { name: 'Load source' }).click()
    await expect(nowPlaying).toContainText('ready')
    await expect(nowPlaying).toContainText('media element')
    await expect(nowPlaying.getByRole('heading')).toHaveText('Source URL')
    await expect(source.locator('.gaudio-studio__source-summary code')).toHaveText(url)
    await expect(hls).toHaveAttribute('data-state', 'off')
    await studio.getByRole('tab', { name: 'Adaptive' }).click()
    await expect(manualQuality).toHaveCount(0)
    await studio.getByRole('button', { name: 'Play', exact: true }).click()
    await expect(studio.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled()
    await hls.click()
    await expect(nowPlaying).toContainText('hls / hls.js')
  })
}

test('the language menu opens an available translation from API and guide pages', async ({ page }) => {
  const chineseLink = page.locator('.VPNavBarTranslations a').filter({ hasText: '简体中文' })
  await page.goto('/gaudio/api/index/classes/AudioPlayer#play')
  await expect(chineseLink).toHaveAttribute('href', '/gaudio/zh/guide/api-reference')
  await page.locator('.VPNavBarTranslations button').first().hover()
  await chineseLink.click()
  await expect(page.getByRole('heading', { name: 'API 参考', level: 1 })).toBeVisible()
  await page.goto('/gaudio/guide/getting-started')
  await expect(chineseLink).toHaveAttribute('href', '/gaudio/zh/guide/getting-started')
})

test('homepage sample recovers after a failed load when the listener retries', async ({ page }) => {
  const pageErrors: Error[] = []
  page.on('pageerror', error => pageErrors.push(error))
  const samplePath = '**/audio/mp3/aurora-loop.mp3'
  await page.route(samplePath, route => route.fulfill({ status: 503 }))
  await page.goto('/gaudio/zh/')

  const miniPlayer = page.getByRole('region', { name: 'GAudio 首页迷你播放器' })
  await expect(miniPlayer.getByRole('status')).toHaveText('样例暂时无法播放')
  await page.unroute(samplePath)
  await miniPlayer.getByRole('button', { name: '重试' }).click()
  await expect(miniPlayer.getByRole('status')).toHaveText('ready')
  await miniPlayer.getByRole('button', { name: '播放' }).click()
  await expect(miniPlayer.getByRole('button', { name: '暂停' })).toBeEnabled()
  expect(pageErrors).toEqual([])
})

test('choosing a protocol for an extensionless URL routes the demo through that adapter', async ({ page }) => {
  const extensionlessPath = '/gaudio/audio/hls/stream'
  await page.route(`**${extensionlessPath}`, route => route.continue({
    url: new URL('signal-bloom.m3u8', route.request().url()).href,
  }))
  await page.goto('/gaudio/examples/')

  const sourcePanel = page.getByRole('region', { name: 'Source' })
  const sourceMode = sourcePanel.getByRole('combobox', { name: 'Source mode' })
  const protocol = sourcePanel.getByRole('combobox', { name: 'Protocol' })
  await expect(page.getByLabel('Audio analyzer visualization')).toContainText('ready')
  await expect(sourceMode).toHaveText('URL string')
  await sourcePanel.getByLabel('Source URL').fill(extensionlessPath)
  await protocol.click()
  await page.getByRole('option', { name: 'HLS', exact: true }).click()
  await expect(sourceMode).toHaveText('Source object')
  await sourcePanel.getByRole('button', { name: 'Load source' }).click()
  await expect(page.locator('.gaudio-studio')).toContainText('hls / hls.js')
  const transport = page.getByRole('region', { name: 'Music player demo' })
  await transport.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(transport.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled()

  await sourceMode.click()
  await page.getByRole('option', { name: 'URL string' }).click()
  await expect(protocol).toHaveText('auto')
})
