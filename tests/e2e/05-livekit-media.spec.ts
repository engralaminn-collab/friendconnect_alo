import { test, expect } from '@playwright/test'
import { dumpDiagnostics, loginViaUi, register, trackedPage } from './support'

/**
 * REAL LiveKit media end-to-end: Jara publishes her rendered avatar frames
 * (canvas.captureStream) and her voice tracks into the same SFU room the
 * human participants joined. Bob, in a separate browser context, must receive
 * Jara as a remote AI participant with a video tile labelled "Jara · AI
 * Assistant" and an AI disclosure note.
 *
 * Requires E2E_LIVEKIT_URL / E2E_LIVEKIT_API_KEY / E2E_LIVEKIT_API_SECRET.
 * Skips itself entirely when absent. CI's `livekit-media-e2e` job runs a real
 * LiveKit SFU (bounded UDP range) and sets these — see .github/workflows/ci.yml.
 *
 * Honest boundaries of this test:
 * - Single host, Chromium fake devices — proves the pipeline
 *   (canvas → WebRTC track → SFU → remote <video>), NOT device-level media
 *   quality, TURN traversal of real networks, or audio on real speakers.
 * - It does not exercise speechSynthesis publication (browser TTS is never
 *   captured by design); server-TTS audibility is asserted only as far as
 *   track presence, not by ear.
 */

const livekitReady = Boolean(
  process.env.E2E_LIVEKIT_URL && process.env.E2E_LIVEKIT_API_KEY && process.env.E2E_LIVEKIT_API_SECRET,
)

test.describe('LiveKit media: Jara publishes as an AI participant', () => {
  test.skip(!livekitReady, 'E2E_LIVEKIT_URL/KEY/SECRET not set — LiveKit media path not exercised in this environment')

  test.afterEach(async ({}, testInfo) => {
    await dumpDiagnostics(testInfo)
  })

  test('Alice brings Jara into a group call; Bob receives Jara\'s avatar video tile and AI disclosure', async ({
    request,
    browser,
  }) => {
    test.setTimeout(120_000)
    const alice = await register(request, 'lkjalia')
    const bob = await register(request, 'lkjbob')

    // Alice signs in; Bob signs in in a separate context (separate device stand-in).
    const alicePage = await trackedPage(browser, 'lkjalia')
    await loginViaUi(alicePage, alice)
    const bobPage = await trackedPage(browser, 'lkjbob')
    await loginViaUi(bobPage, bob)

    // Friends (so group creation passes block checks), then a group that
    // includes Jara — the only way Jara is authorized into a call.
    const friendRes = await alicePage.request.post('/api/friends', {
      data: { action: 'request', targetId: bob.id },
    })
    expect(friendRes.status(), await friendRes.text()).toBe(200)
    const acceptRes = await bobPage.request.post(`/api/friends/request/${alice.id}/accept`)
    expect(acceptRes.status(), await acceptRes.text()).toBe(200)

    const groupRes = await alicePage.request.post('/api/conversations', {
      data: { type: 'group', title: 'LiveKit Jara E2E', memberIds: [bob.id, 'jara-ai-system-001'] },
    })
    expect([200, 201]).toContain(groupRes.status())

    // --- Alice opens the group and starts the audio call ---
    const aliceRow = alicePage.getByTestId('sidebar-conversation').filter({ hasText: 'LiveKit Jara E2E' }).first()
    await expect(aliceRow).toBeVisible({ timeout: 30_000 })
    await aliceRow.click()
    await alicePage.getByTestId('chat-group-audio-call').click()

    const aliceOverlay = alicePage.getByTestId('group-call-view')
    await expect(aliceOverlay).toBeVisible({ timeout: 15_000 })
    // Connected to the SFU (status ready) — either waiting-for-others text or
    // the Jara stage publishing, both only rendered in the ready state.
    await expect(aliceOverlay.getByTestId('jara-call-stage')).toBeVisible({ timeout: 45_000 })
    // Jara publishes: live status text appears once LiveKit acks the track.
    await expect(aliceOverlay.getByText(/Live in the room/)).toBeVisible({ timeout: 60_000 })

    // --- Bob opens the same group and joins the call ---
    const bobRow = bobPage.getByTestId('sidebar-conversation').filter({ hasText: 'LiveKit Jara E2E' }).first()
    await expect(bobRow).toBeVisible({ timeout: 30_000 })
    await bobRow.click()
    await bobPage.getByTestId('chat-group-audio-call').click()

    const bobOverlay = bobPage.getByTestId('group-call-view')
    await expect(bobOverlay).toBeVisible({ timeout: 15_000 })

    // Bob must see Jara as a remote AI participant: a video tile named
    // "Jara · AI Assistant" (rendered via LiveKit track subscription), plus the
    // AI disclosure line under the tiles.
    await expect(bobOverlay.getByText('Jara · AI Assistant').first()).toBeVisible({ timeout: 60_000 })
    await expect(bobOverlay.locator('video').first()).toBeVisible({ timeout: 60_000 })

    // Bob is a spectator (Alice's device publishes Jara) — the stage must say so.
    await expect(bobOverlay.getByText(/already presenting/)).toBeVisible({ timeout: 30_000 })

    // Leave and rejoin JARA from the presenting device. The shared Web Audio
    // bus track must survive unpublish; otherwise the second join publishes an
    // already-ended track and listeners receive no voice. This checks track
    // lifecycle only, not audible TTS or separate physical devices.
    const jaraAudio = bobOverlay.locator('audio[data-participant-identity="jara-ai-system-001"]')
    const isLiveAudio = () => jaraAudio.evaluate((el: HTMLAudioElement) =>
      (el.srcObject as MediaStream | null)?.getAudioTracks().some((track) => track.readyState === 'live') ?? false)
    await expect(jaraAudio).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(isLiveAudio, { timeout: 30_000 }).toBe(true)
    await aliceOverlay.getByRole('button', { name: /In room · tap to leave/ }).click()
    await expect(jaraAudio).toHaveCount(0, { timeout: 30_000 })
    await aliceOverlay.getByRole('button', { name: /Out of room · tap to join/ }).click()
    await expect(aliceOverlay.getByText(/Live in the room/)).toBeVisible({ timeout: 60_000 })
    await expect(jaraAudio).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(isLiveAudio, { timeout: 30_000 }).toBe(true)

    await alicePage.close()
    await bobPage.close()
  })
})
