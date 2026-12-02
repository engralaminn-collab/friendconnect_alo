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
    // A human can have Jara in their display name; identity must be ID-based.
    const bob = await register(request, 'jarabob')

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

    // Prove that actual fake-device video is decoded by both browsers, not
    // merely that signaling reached the connected state. Audio is played only
    // through the dedicated audio element, not again through the video element.
    for (const page of [alicePage, bobPage]) {
      const remoteVideo = page.getByTestId('call-remote-video')
      await expect.poll(() => remoteVideo.evaluate((el: HTMLVideoElement) => ({
        width: el.videoWidth,
        frames: el.getVideoPlaybackQuality().totalVideoFrames,
      })), { timeout: 20_000 }).toMatchObject({ width: expect.any(Number), frames: expect.any(Number) })
      await expect.poll(() => remoteVideo.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0)
      await expect.poll(() => remoteVideo.evaluate((el: HTMLVideoElement) => el.getVideoPlaybackQuality().totalVideoFrames)).toBeGreaterThan(0)
      expect(await remoteVideo.evaluate((el: HTMLVideoElement) => el.muted)).toBe(true)
      await expect.poll(() => page.getByTestId('call-remote-audio').evaluate((el: HTMLAudioElement) =>
        (el.srcObject as MediaStream | null)?.getAudioTracks().length ?? 0)).toBeGreaterThan(0)
    }

    // Camera off affects Alice's outgoing video only: Bob stays visible, and
    // turning it on again reuses the live stream instead of a blank new element.
    await alicePage.getByTitle('Turn off camera').click()
    await expect(alicePage.getByTestId('call-remote-video')).toBeVisible()
    await expect(alicePage.getByTestId('call-local-video')).toBeHidden()
    await expect.poll(() => alicePage.getByTestId('call-local-video').evaluate((el: HTMLVideoElement) =>
      (el.srcObject as MediaStream).getVideoTracks()[0].enabled)).toBe(false)
    await alicePage.getByTitle('Turn on camera').click()
    await expect(alicePage.getByTestId('call-local-video')).toBeVisible()
    await expect.poll(() => alicePage.getByTestId('call-local-video').evaluate((el: HTMLVideoElement) =>
      (el.srcObject as MediaStream).getVideoTracks()[0].enabled)).toBe(true)
    await expect.poll(() => alicePage.getByTestId('call-remote-video').evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0)

    // Alice hangs up -> both CallViews tear down
    await alicePage.getByTestId('call-end').click()
    await expect(alicePage.getByTestId('call-view')).toBeHidden({ timeout: 10_000 })
    await expect(bobPage.getByTestId('call-view')).toBeHidden({ timeout: 15_000 })

    // Blocked-user call rejection: Bob blocks Alice via REST API
    const blockRes = await bobPage.request.post('/api/blocks', {
      data: { toId: alice.id },
    })
    expect(blockRes.ok()).toBe(true)

    // Alice tries to call Bob again; Bob must NOT receive an incoming call modal
    await alicePage.getByTestId('chat-audio-call').click()
    await bobPage.waitForTimeout(2500)
    await expect(bobPage.getByTestId('incoming-call-accept')).toBeHidden()
  })

  test('hanging up while camera permission is pending stops late-acquired tracks', async ({ browser, request }) => {
    const alice = await register(request, 'pendal')
    const bob = await register(request, 'pendbo')
    const alicePage = await trackedPage(browser, 'pendingalice')
    const bobPage = await trackedPage(browser, 'pendingbob')
    await alicePage.context().grantPermissions(['microphone', 'camera'])
    await loginViaUi(alicePage, alice)
    await loginViaUi(bobPage, bob)
    await befriend(alicePage, bobPage, alice, bob)
    await alicePage.reload()
    await openChatWith(alicePage, bob)
    await expect(alicePage.getByText('Live', { exact: true })).toBeVisible({ timeout: 20_000 })

    // Acquire actual Chromium fake-device tracks, but hold the asynchronous
    // getUserMedia result until AFTER the UI has hung up. This exercises the
    // real CallView + WebRTCManager lifecycle, not a mocked media stream.
    await alicePage.evaluate(() => {
      const state = window as typeof window & { __fcTracks?: MediaStreamTrack[]; __fcRelease?: () => void }
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await original(constraints)
        state.__fcTracks = stream.getTracks()
        await new Promise<void>((resolve) => { state.__fcRelease = resolve })
        return stream
      }
    })
    await alicePage.getByTestId('chat-video-call').click()
    await expect(alicePage.getByTestId('call-view')).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => alicePage.evaluate(() => (window as any).__fcTracks?.length ?? 0)).toBe(2)
    await alicePage.getByTestId('call-end').click()
    await expect(alicePage.getByTestId('call-view')).toBeHidden()
    await alicePage.evaluate(() => (window as any).__fcRelease())
    await expect.poll(() => alicePage.evaluate(() => (window as any).__fcTracks.map((t: MediaStreamTrack) => t.readyState))).toEqual(['ended', 'ended'])
    await alicePage.close()
    await bobPage.close()
  })

})
