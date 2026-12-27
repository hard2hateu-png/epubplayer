import { devices, expect, test } from '@playwright/test'

test.use({ ...devices['iPhone 13'], defaultBrowserType: 'chromium' })

function syntheticWav(): Buffer {
  const n = 24000 * 2, wav = Buffer.alloc(44 + 2 * n)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8)
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(2 * n, 40)
  return wav // a local synthetic fixture; no actual voice or external sample
}

test('select and install Pocket 18M locally, then switch to original Pocket without preloading', async ({ page }) => {
  const requests: string[] = []
  page.on('request', request => { if (/pocket-tts-js|pocket-tts-onnx|pocket-tts-18m-onnx/.test(request.url())) requests.push(request.url()) })
  await page.goto('/app/settings')
  await page.getByText('TTS Engine', { exact: true }).first().click()
  await Promise.all([page.waitForNavigation(), page.getByText('Pocket 18M — Leo', { exact: true }).click()])
  await expect(page.getByText('Leo', { exact: true })).toBeVisible()
  await page.getByText('Leo', { exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await Promise.all([page.waitForNavigation(), page.locator('input[type=file]').setInputFiles({ name: 'synthetic.wav', mimeType: 'audio/wav', buffer: syntheticWav() })])
  await expect(page.getByText('Leo', { exact: true })).toBeVisible()
  await expect(page.getByText('Loading TTS engine...', { exact: true })).toHaveCount(0)
  await page.getByText('TTS Engine', { exact: true }).first().click()
  await Promise.all([page.waitForNavigation(), page.getByText('Pocket TTS', { exact: true }).click()])
  await expect(page.getByText('Leo', { exact: true })).toBeVisible()
  await page.getByText('Leo', { exact: true }).click()
  await expect(page.getByText('Leo reference', { exact: true })).toBeVisible()
  await expect(page.getByText('Active', { exact: true })).toBeVisible()
  expect(requests).toEqual([])
})
