import { test, expect } from '@playwright/test'
import { dumpDiagnostics, loginViaUi, register, trackedPage } from './support'

test('Jara voice and camera analysis require affirmative session consent', async ({ browser, request }, testInfo) => {
  const account = await register(request, 'jaracns')
  const page = await trackedPage(browser, 'jara-consent')
  try {
    await loginViaUi(page, account)
    await page.goto('/?view=jara')
    const videoCall = page.getByTitle('Full-Body Office Video Call with Jara')
    await expect(videoCall).toBeVisible({ timeout: 30_000 })
    await videoCall.click()

    const transcription = page.getByLabel(/Explicit transcription consent \(required\)/)
    const retention = page.getByLabel(/Save text transcript turns/)
    const vision = page.getByLabel(/Allow live camera snapshots/)
    const start = page.getByRole('button', { name: 'Start Office Video Call' })
    await expect(transcription).not.toBeChecked()
    await expect(retention).not.toBeChecked()
    await expect(vision).not.toBeChecked()
    await expect(start).toBeDisabled()

    // Switching modes must not silently consent to camera analysis.
    await page.getByRole('button', { name: 'Audio Call', exact: true }).click()
    await page.getByRole('button', { name: 'Office Video Presentation' }).click()
    await expect(vision).not.toBeChecked()
    await expect(transcription).not.toBeChecked()
    await transcription.check()
    await expect(start).toBeEnabled()
    await expect(vision).not.toBeChecked()
    await expect(retention).not.toBeChecked()
    // Do not place a call or send camera/audio data in this test.
  } finally {
    await dumpDiagnostics(testInfo)
    await page.close()
  }
})

test('Jara renderer loads the 3D model and produces capturable nonempty pixels', async ({ browser, request }, testInfo) => {
  const account = await register(request, 'jararnd')
  const page = await trackedPage(browser, 'jara-renderer')
  try {
    await loginViaUi(page, account)
    await page.goto('/?view=jara')
    await page.getByTitle('Audio call with Jara').click()
    const avatar = page.locator('[data-renderer-status="3d"]')
    await expect(avatar).toBeVisible({ timeout: 30_000 })
    const result = await avatar.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
      const snapshot = document.createElement('canvas')
      snapshot.width = canvas.width
      snapshot.height = canvas.height
      const context = snapshot.getContext('2d')!
      context.drawImage(canvas, 0, 0)
      const pixels = context.getImageData(0, 0, snapshot.width, snapshot.height).data
      let visible = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) visible++
      const stream = canvas.captureStream(10)
      const tracks = stream.getVideoTracks()
      const live = tracks.length === 1 && tracks[0].readyState === 'live'
      tracks.forEach((track) => track.stop())
      return { visible, live }
    })
    expect(result.visible).toBeGreaterThan(100)
    expect(result.live).toBe(true)
    // The server speech path uses data: URLs; verify the actual browser CSP
    // permits decoding one real PCM WAV, not merely a successful HTTP probe.
    const wavLoads = await page.evaluate(async () => {
      const samples = 1600
      const bytes = new Uint8Array(44 + samples * 2)
      const view = new DataView(bytes.buffer)
      const str = (offset: number, value: string) => [...value].forEach((ch, i) => { bytes[offset + i] = ch.charCodeAt(0) })
      str(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); str(8, 'WAVE'); str(12, 'fmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
      str(36, 'data'); view.setUint32(40, samples * 2, true)
      for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, Math.round(6000 * Math.sin(2 * Math.PI * 440 * i / 16000)), true)
      const url = `data:audio/wav;base64,${btoa(String.fromCharCode(...bytes))}`
      const audio = new Audio()
      audio.preload = 'auto'
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 5000)
        audio.onloadeddata = () => { clearTimeout(timer); resolve(true) }
        audio.onerror = () => { clearTimeout(timer); resolve(false) }
        audio.src = url
        audio.load()
      })
    })
    expect(wavLoads).toBe(true)
    // This verifies local browser decoding, not SFU delivery or an AI speech provider.
  } finally {
    await dumpDiagnostics(testInfo)
    await page.close()
  }
})

test('Jara shows a labeled fallback when its real model cannot load', async ({ browser, request }, testInfo) => {
  const account = await register(request, 'jarafbk')
  const page = await trackedPage(browser, 'jara-renderer-fallback')
  try {
    // Simulate a network failure of the model asset; the application and
    // browser renderer remain real, and must not claim an available 3D face.
    await page.route('**/avatar/facecap.glb', (route) => route.abort('failed'))
    await loginViaUi(page, account)
    await page.goto('/?view=jara')
    await page.getByTitle('Audio call with Jara').click()
    await expect(page.getByRole('img', { name: 'Jara AI is ready' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(/SVG office avatar — 3D renderer unavailable/)).toBeVisible()
    await expect(page.locator('[data-renderer-status="3d"]')).toHaveCount(0)
  } finally {
    await dumpDiagnostics(testInfo)
    await page.close()
  }
})

test('closing a pending Jara call releases late media and the real server session', async ({ browser, request }, testInfo) => {
  const account = await register(request, 'jaralate')
  const page = await trackedPage(browser, 'jara-call-late-cleanup')
  try {
    await page.context().grantPermissions(['microphone'])
    await loginViaUi(page, account)
    await page.goto('/?view=jara')
    await page.getByTitle('Audio call with Jara').click()
    await page.getByLabel(/Explicit transcription consent \(required\)/).check()
    await page.evaluate(() => {
      const w = window as any
      const originalMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await originalMedia(constraints)
        w.__jaraLateTracks = stream.getTracks()
        await new Promise<void>((resolve) => { w.__jaraReleaseMedia = resolve })
        return stream
      }
      const originalFetch = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const response = await originalFetch(input, init)
        if (typeof input === 'string' && input === '/api/jara/call' && init?.method === 'POST') {
          w.__jaraSessionReady = true
          await new Promise<void>((resolve) => { w.__jaraReleaseSession = resolve })
        }
        return response
      }
    })
    await page.getByRole('button', { name: 'Start Audio Call' }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__jaraLateTracks?.length ?? 0)).toBe(1)
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__jaraSessionReady))).toBe(true)
    await expect.poll(async () => (await (await page.request.get('/api/jara/call')).json()).sessions.length).toBe(1)
    await page.getByRole('heading', { name: 'Audio Call with Jara' }).locator('..').getByRole('button', { name: 'Close' }).click()
    await page.evaluate(() => { (window as any).__jaraReleaseMedia(); (window as any).__jaraReleaseSession() })
    await expect.poll(() => page.evaluate(() => (window as any).__jaraLateTracks.map((t: MediaStreamTrack) => t.readyState))).toEqual(['ended'])
    await expect.poll(async () => (await (await page.request.get('/api/jara/call')).json()).sessions.length).toBe(0)
  } finally {
    await dumpDiagnostics(testInfo)
    await page.close()
  }
})

test('ending a call closes actual playback resources even when play rejects late', async ({ browser, request }, testInfo) => {
  const account = await register(request, 'jaraaudio')
  const page = await trackedPage(browser, 'jara-playback-cleanup')
  try {
    // Fault injection: return a real PCM WAV as a deterministic call response.
    // This exercises browser playback/lifecycle, not a real AI or TTS provider.
    const samples = 16000 * 4
    const wav = Buffer.alloc(44 + samples * 2)
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
    wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40)
    for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * 440 * i / 16000)), 44 + 2 * i)
    await page.route('**/api/jara/call/*', async (route) => {
      if (route.request().method() === 'POST' && route.request().url().includes('stream=1')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ replyText: 'Test audio reply', audioBase64: wav.toString('base64'), audioMimeType: 'audio/wav' }) })
      } else await route.continue()
    })
    await page.context().grantPermissions(['microphone'])
    await loginViaUi(page, account)
    await page.goto('/?view=jara')
    await page.getByTitle('Audio call with Jara').click()
    await page.getByLabel(/Explicit transcription consent \(required\)/).check()
    await page.getByRole('button', { name: 'Start Audio Call' }).click()
    const input = page.getByPlaceholder('Speak or type to talk live with Jara…')
    await expect(input).toBeVisible({ timeout: 30_000 })
    // Let the real call's greeting finish its scheduled initialization first.
    await expect.poll(async () => (await (await page.request.get('/api/jara/call')).json()).sessions.length).toBe(1)
    await page.waitForTimeout(1000)
    await page.evaluate(() => {
      const w = window as any
      const OriginalContext = window.AudioContext
      w.__contexts = []
      w.AudioContext = class extends OriginalContext {
        constructor(...args: ConstructorParameters<typeof AudioContext>) { super(...args); w.__contexts.push(this) }
      }
      const play = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function () {
        if (!this.src.startsWith('data:audio/wav')) return play.call(this)
        w.__audio = this
        const started = play.call(this)
        return new Promise<void>((resolve, reject) => {
          w.__releasePlay = () => reject(new DOMException('Injected late play rejection', 'NotAllowedError'))
          started.catch(reject)
          void resolve
        })
      }
      const originalSpeak = speechSynthesis.speak.bind(speechSynthesis)
      w.__speechAfterInstall = 0
      speechSynthesis.speak = (utterance) => { w.__speechAfterInstall++; originalSpeak(utterance) }
    })
    await input.fill('Please respond')
    await input.press('Enter')
    await expect.poll(() => page.evaluate(() => (window as any).__audio?.currentTime ?? 0)).toBeGreaterThan(0)
    await expect.poll(() => page.evaluate(() => (window as any).__contexts?.length ?? 0)).toBe(1)
    await page.getByTitle('End call', { exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__audio.paused)).toBe(true)
    await expect.poll(() => page.evaluate(() => (window as any).__contexts[0].state)).toBe('closed')
    await page.evaluate(() => (window as any).__releasePlay())
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => (window as any).__speechAfterInstall)).toBe(0)
    await expect.poll(async () => (await (await page.request.get('/api/jara/call')).json()).sessions.length).toBe(0)
  } finally {
    await dumpDiagnostics(testInfo)
    await page.close()
  }
})
