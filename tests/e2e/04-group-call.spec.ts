import { test, expect } from '@playwright/test'
import { dumpDiagnostics, loginViaUi, register, trackedPage } from './support'

/**
 * Group call overlay end-to-end.
 *
 * THIS ENVIRONMENT HAS NO LiveKit SFU — so this spec verifies the honest
 * degradation path: an authorized group member opens the call and sees the
 * explicit "LiveKit SFU Not Configured" disclosure, never a simulated
 * connected call. Media flows (publishing/subscribing, Jara as an AI
 * participant) cannot be asserted here and are NOT claimed as passing.
 *
 * Media verification requires a LiveKit SFU (CI's coturn-livekit-runtime job
 * proves the SFU boots and validates tokens, but single-host CI fake media is
 * not a device-level verification either).
 */
test.describe('group call overlay (SFU unconfigured path)', () => {
  test.afterEach(async ({}, testInfo) => {
    await dumpDiagnostics(testInfo)
  })

  test('an authorized group member sees the honest SFU-not-configured state, not a fake call', async ({
    request,
    browser,
  }) => {
    const alice = await register(request, 'gcalice')
    const bob = await register(request, 'gcbob')
    const carol = await register(request, 'gcccarol')

    // Alice signs in and sends friend requests to bob and carol.
    const alicePage = await trackedPage(browser, 'gcalice')
    await loginViaUi(alicePage, alice)
    for (const peer of [bob, carol]) {
      const res = await alicePage.request.post('/api/friends', {
        data: { action: 'request', targetId: peer.id },
      })
      expect(res.status(), await res.text()).toBe(200)
    }

    // Bob and carol accept from their own sessions.
    for (const peer of [bob, carol]) {
      const page = await trackedPage(browser, `accept-${peer.username.slice(0, 10)}`)
      await loginViaUi(page, peer)
      const accept = await page.request.post(`/api/friends/request/${alice.id}/accept`)
      expect(accept.status(), await accept.text()).toBe(200)
      await page.close()
    }

    // Alice creates a group conversation with bob + carol.
    const groupRes = await alicePage.request.post('/api/conversations', {
      data: { type: 'group', title: 'E2E Group Call', memberIds: [bob.id, carol.id] },
    })
    expect([200, 201]).toContain(groupRes.status())

    // Open the group from the sidebar and start an audio group call.
    const row = alicePage.getByTestId('sidebar-conversation').filter({ hasText: 'E2E Group Call' }).first()
    await expect(row).toBeVisible({ timeout: 30_000 })
    await row.click()
    await alicePage.getByTestId('chat-group-audio-call').click()

    const overlay = alicePage.getByTestId('group-call-view')
    await expect(overlay).toBeVisible({ timeout: 15_000 })
    await expect(overlay.getByText('LiveKit SFU Not Configured')).toBeVisible({ timeout: 20_000 })
    await expect(overlay.getByText(/LIVEKIT_URL/)).toBeVisible()
    // Honest state: no simulated connected UI, no fake participants.
    await expect(overlay.getByText('Waiting for other participants')).not.toBeVisible()
    await alicePage.close()
  })
})
