import { test, expect } from '@playwright/test'
import {
  befriend,
  dumpDiagnostics,
  loginViaUi,
  openChatWith,
  register,
  trackedPage,
} from './support'

/**
 * Two-browser WebRTC 1:1 calling & block-enforcement end-to-end test.
 *
 * Uses two isolated Chromium contexts with Chromium fake media devices
 * (`--use-fake-ui-for-media-stream`, `--use-fake-device-for-media-stream`)
 * to verify real SDP offer/answer + ICE candidate exchange, active peer
 * connection, clean call termination, and blocked-user call rejection.
 */
test.describe('two-browser WebRTC calling', () => {
  test.afterEach(async ({}, testInfo) => {
    await dumpDiagnostics(testInfo)
  })

  test('two users establish a WebRTC video call, connect, terminate cleanly, and blocked calls are rejected', async ({
    browser,
    request,
  }) => {
    const alice = await register(request, 'callalice')
    const bob = await register(request, 'callbob')

    const alicePage = await trackedPage(browser, 'callalice')
    await alicePage.context().grantPermissions(['microphone', 'camera'])
    await loginViaUi(alicePage, alice)

    const bobPage = await trackedPage(browser, 'callbob')
    await bobPage.context().grantPermissions(['microphone', 'camera'])
    await loginViaUi(bobPage, bob)

    await befriend(alicePage, bobPage, alice, bob)

    await alicePage.reload()
    await expect(alicePage.getByTestId('app-shell')).toBeVisible({ timeout: 30_000 })
    await openChatWith(alicePage, bob)

    await bobPage.reload()
    await expect(bobPage.getByTestId('app-shell')).toBeVisible({ timeout: 30_000 })
    // Wait until Bob's socket indicator reports "Live" so incoming call reaches him
    await expect(bobPage.getByText('Live', { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(alicePage.getByText('Live', { exact: true })).toBeVisible({ timeout: 20_000 })

    // Verify /api/webrtc/config returns ICE servers for authenticated callers
    const cfgRes = await alicePage.request.get('/api/webrtc/config')
    expect(cfgRes.status()).toBe(200)
    const cfg = await cfgRes.json()
    expect(Array.isArray(cfg.iceServers)).toBe(true)
    expect(cfg.iceServers.length).toBeGreaterThan(0)

    // Alice starts a video call to Bob
    await alicePage.getByTestId('chat-video-call').click()
    await expect(alicePage.getByTestId('call-view')).toBeVisible({ timeout: 15_000 })

    // Bob receives IncomingCallModal and accepts
    await expect(bobPage.getByTestId('incoming-call-accept')).toBeVisible({ timeout: 20_000 })
    await bobPage.getByTestId('incoming-call-accept').click()
    await expect(bobPage.getByTestId('call-view')).toBeVisible({ timeout: 15_000 })

    // Wait for real ICE + DTLS RTCPeerConnection state === "connected" on both browsers
    await expect(alicePage.getByTestId('call-view')).toHaveAttribute('data-connection-state', 'connected', { timeout: 25_000 })
    await expect(bobPage.getByTestId('call-view')).toHaveAttribute('data-connection-state', 'connected', { timeout: 25_000 })
    await expect(alicePage.getByTestId('call-status')).toContainText('Connected', { timeout: 10_000 })
    await expect(bobPage.getByTestId('call-status')).toContainText('Connected', { timeout: 10_000 })

    // Alice hangs up -> both CallViews tear down
    await alicePage.getByTestId('call-end').click()
    await expect(alicePage.getByTestId('call-view')).toBeHidden({ timeout: 10_000 })
    await expect(bobPage.getByTestId('call-view')).toBeHidden({ timeout: 15_000 })

    // Blocked-user call rejection: Bob blocks Alice via REST API
    const blockRes = await bobPage.request.post('/api/blocks', {
      data: { userId: alice.id },
    })
    expect(blockRes.ok()).toBe(true)

    // Alice tries to call Bob again; Bob must NOT receive an incoming call modal
    await alicePage.getByTestId('chat-audio-call').click()
    await bobPage.waitForTimeout(2500)
    await expect(bobPage.getByTestId('incoming-call-accept')).toBeHidden()
  })
})
