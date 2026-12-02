import { test, expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { befriend, dumpDiagnostics, loginViaUi, openChatWith, register, trackedPage } from './support'

test('workspace shows only authorized conversations and reports unconnected channels honestly', async ({ browser, request }, testInfo) => {
  const alice = await register(request, 'workal')
  const bob = await register(request, 'workbo')
  const alicePage = await trackedPage(browser, 'workspace-alice')
  const bobPage = await trackedPage(browser, 'workspace-bob')
  try {
    await loginViaUi(alicePage, alice)
    await loginViaUi(bobPage, bob)
    await befriend(alicePage, bobPage, alice, bob)
    await alicePage.reload()
    await openChatWith(alicePage, bob)
    await alicePage.getByTestId('open-workspace').click()
    const workspace = alicePage.getByTestId('communications-workspace')
    await expect(workspace).toBeVisible()
    await expect(workspace.getByRole('button', { name: new RegExp(bob.name) })).toBeVisible()
    await expect(workspace.getByText(/Email, WhatsApp, Telegram/)).toBeVisible()
    await workspace.getByRole('button', { name: 'Calls', exact: true }).click()
    await expect(workspace.getByText(/Telephone \/ SIP calling is not connected/)).toBeVisible()
    await expect(workspace.getByText(/Group calls and telephone calls are not included/)).toBeVisible()
    await workspace.getByRole('button', { name: 'SMS', exact: true }).click()
    await expect(workspace.getByText(/SMS is restricted to authorized administrators/)).toBeVisible()
    // Ordinary users must not get SMS data from the owner-only route.
    expect((await alicePage.request.get('/api/jara/sms')).status()).toBe(403)
    await workspace.getByRole('button', { name: 'Messages', exact: true }).click()
    await workspace.getByRole('button', { name: new RegExp(bob.name) }).click()
    await expect(workspace).toBeHidden()
    await expect(alicePage.getByTestId('chat-composer-input')).toBeVisible()
  } finally {
    await dumpDiagnostics(testInfo)
    await alicePage.close(); await bobPage.close()
  }
})

test('studio renders and downloads a real silent WebM locally without sending a video', async ({ browser, request }, testInfo) => {
  const user = await register(request, 'studio')
  const page = await trackedPage(browser, 'studio')
  try {
    await loginViaUi(page, user)
    await page.getByTestId('open-workspace').click()
    const workspace = page.getByTestId('communications-workspace')
    await workspace.getByRole('button', { name: 'Video studio' }).click()
    await expect(page.getByLabel('External avatar render')).toHaveCount(0)
    await page.getByLabel('Brand', { exact: true }).fill('ALO Labs')
    await page.getByLabel('Headline').fill('Connect with confidence')
    await page.getByRole('button', { name: 'Create silent WebM' }).click()
    await expect(page.getByRole('status').filter({ hasText: /Video ready/ })).toBeVisible({ timeout: 20_000 })
    const preview = page.getByLabel('Generated video preview')
    await expect(preview).toBeVisible()
    const dimensions = await preview.evaluate(async (el: HTMLVideoElement) => {
      await new Promise<void>((resolve, reject) => {
        if (el.readyState >= 1) return resolve()
        el.onloadedmetadata = () => resolve(); el.onerror = () => reject(new Error('Video cannot be decoded'))
      })
      return { width: el.videoWidth, height: el.videoHeight }
    })
    expect(dimensions).toEqual({ width: 960, height: 540 })
    const link = page.getByRole('link', { name: 'Download WebM' })
    await expect(link).toHaveAttribute('download', 'friendconnect-promo.webm')
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
    const path = await download.path()
    expect(path).not.toBeNull()
    const file = await readFile(path!)
    expect(file.length).toBeGreaterThan(1000)
    expect([...file.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3])
    await expect(workspace.getByText(/No upload or publishing occurred/)).toBeVisible()
  } finally {
    await dumpDiagnostics(testInfo)
    await page.close()
  }
})

test('leaving the studio stops its active canvas recording track', async ({ browser, request }, testInfo) => {
  const user = await register(request, 'stclose')
  const page = await trackedPage(browser, 'studio-close')
  try {
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.captureStream
      HTMLCanvasElement.prototype.captureStream = function (...args) {
        const stream = original.apply(this, args)
        ;(window as unknown as { recordedStream: MediaStream }).recordedStream = stream
        return stream
      }
    })
    await loginViaUi(page, user)
    await page.getByTestId('open-workspace').click()
    const workspace = page.getByTestId('communications-workspace')
    await workspace.getByRole('button', { name: 'Video studio' }).click()
    await page.getByRole('button', { name: 'Create silent WebM' }).click()
    await expect(page.getByRole('button', { name: 'Rendering…' })).toBeDisabled()
    const before = await page.evaluate(() => (window as unknown as { recordedStream: MediaStream }).recordedStream.getTracks().map((track) => track.readyState))
    expect(before).toContain('live')
    await workspace.getByRole('button', { name: 'Messages', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as unknown as { recordedStream: MediaStream }).recordedStream.getTracks().map((track) => track.readyState))).toEqual(['ended'])
  } finally {
    await dumpDiagnostics(testInfo)
    await page.close()
  }
})
