import { devices, expect, test } from '@playwright/test'

test.use({ ...devices['iPhone 13'], defaultBrowserType: 'chromium' })

test('selecting Pocket on iPhone does not initialize the model before Play', async ({ page }) => {
  const modelRequests: string[] = []
  page.on('request', request => {
    if (/pocket-tts-js|pocket-tts-onnx/.test(request.url())) modelRequests.push(request.url())
  })
  await page.goto('/app/settings')
  await page.getByText('TTS Engine', { exact: true }).first().click()
  await Promise.all([
    page.waitForNavigation(),
    page.getByText('Pocket TTS', { exact: true }).click(),
  ])
  await expect(page.getByText('Leo', { exact: true })).toBeVisible()
  await expect(page.getByText('Loading TTS engine...', { exact: true })).toHaveCount(0)
  // Allow the AppShell preload poll to run, too.
  await page.waitForTimeout(1000)
  await expect(page.getByText('Loading TTS engine...', { exact: true })).toHaveCount(0)
  expect(modelRequests).toEqual([])
})
