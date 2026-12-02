"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

/** A local-only promotional title card renderer; no external video is invented. */
export function CreativeStudio({ canSubmitRender }: { canSubmitRender: boolean }) {
  const [brand, setBrand] = useState("FriendConnect")
  const [headline, setHeadline] = useState("Connect with the people who matter")
  const [caption, setCaption] = useState("Conversations, together.")
  const [brief, setBrief] = useState("")
  const [drafting, setDrafting] = useState(false)
  const [draft, setDraft] = useState("")
  const [rendering, setRendering] = useState(false)
  const [message, setMessage] = useState("")
  const [renderConsent, setRenderConsent] = useState(false)
  const [jobId, setJobId] = useState("")
  const [jobMessage, setJobMessage] = useState("")
  const [jobBusy, setJobBusy] = useState(false)
  const [videoUrl, setVideoUrl] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const frameRef = useRef<number | null>(null)
  const generationRef = useRef(0)
  const imageGenerationRef = useRef(0)
  const draftAbortRef = useRef<AbortController | null>(null)
  const jobAbortRef = useRef<AbortController | null>(null)
  const fileUrlRef = useRef<string | null>(null)
  const outputUrlRef = useRef<string | null>(null)

  useEffect(() => () => {
    generationRef.current++
    imageGenerationRef.current++
    draftAbortRef.current?.abort()
    jobAbortRef.current?.abort()
    if (timeoutRef.current) clearTimeout(timeoutRef.current)
    if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.onstop = null
      recorderRef.current.onerror = null
      recorderRef.current.ondataavailable = null
      try { recorderRef.current.stop() } catch { /* already stopped */ }
    }
    streamRef.current?.getTracks().forEach((t) => t.stop())
    if (fileUrlRef.current) URL.revokeObjectURL(fileUrlRef.current)
    if (outputUrlRef.current) URL.revokeObjectURL(outputUrlRef.current)
  }, [])

  async function chooseImage(file: File | undefined) {
    if (!file) return
    const generation = ++imageGenerationRef.current
    if (!file.type.startsWith("image/") || file.size > 10 * 1024 * 1024) {
      setMessage("Choose an image no larger than 10 MB.")
      return
    }
    const url = URL.createObjectURL(file)
    const image = new Image()
    try {
      await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error("Image could not be read")); image.src = url })
      if (generation !== imageGenerationRef.current) { URL.revokeObjectURL(url); return }
      if (fileUrlRef.current) URL.revokeObjectURL(fileUrlRef.current)
      fileUrlRef.current = url
      imageRef.current = image
      setMessage("Image selected. It stays on this device.")
    } catch {
      URL.revokeObjectURL(url)
      if (generation === imageGenerationRef.current) setMessage("Image could not be read.")
    }
  }

  async function suggestScript() {
    if (!brief.trim() || drafting) return
    setDrafting(true)
    setMessage("")
    const controller = new AbortController()
    draftAbortRef.current = controller
    try {
      const response = await fetch("/api/ai/chat", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ messages: [{ role: "user", content: `Write a concise marketing video script for ${brand.slice(0, 80)}. Include a headline, a short visual description, narration, and a call to action. Avoid unsupported claims. Brief: ${brief.slice(0, 1200)}` }] }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || typeof data.response !== "string") throw new Error(data.error || "AI script service unavailable")
      if (!controller.signal.aborted) setDraft(data.response)
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "AI script service unavailable")
    } finally { if (!controller.signal.aborted) { draftAbortRef.current = null; setDrafting(false) } }
  }

  async function externalRender(checkStatus: boolean) {
    if (jobBusy || (checkStatus ? !jobId.trim() : !renderConsent || !draft.trim())) return
    setJobBusy(true)
    setJobMessage("")
    const controller = new AbortController()
    jobAbortRef.current = controller
    try {
      const response = await fetch(checkStatus ? `/api/jara/renderer/render?jobId=${encodeURIComponent(jobId.trim())}` : "/api/jara/renderer/render", checkStatus ? { cache: "no-store", signal: controller.signal } : {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ expectedBackend: "gpu_worker", title: headline.slice(0, 120), script: draft.slice(0, 4000) }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "Renderer request failed")
      if (controller.signal.aborted) return
      if (!checkStatus) {
        setJobId(typeof data.jobId === "string" ? data.jobId : "")
        setJobMessage(data.jobId ? `Submitted to ${data.backend}; provider status: ${data.status || "unknown"}. This is not proof of a completed video.` : "Provider accepted the request without a job ID; status cannot be checked here.")
      } else {
        setJobMessage(`Provider status: ${String(data.status || "unknown")}. Output details: ${JSON.stringify(data.outputs ?? null).slice(0, 4000)}. Verify any output independently before use.`)
      }
    } catch (error) {
      if (!controller.signal.aborted) setJobMessage(error instanceof Error ? error.message : "Renderer request failed")
    } finally { if (!controller.signal.aborted) { jobAbortRef.current = null; setJobBusy(false) } }
  }

  function renderVideo() {
    const canvas = canvasRef.current
    if (!canvas || rendering) return
    if (!brand.trim() || !headline.trim()) { setMessage("Brand and headline are required."); return }
    if (typeof MediaRecorder === "undefined" || typeof canvas.captureStream !== "function") {
      setMessage("This browser does not support local WebM recording.")
      return
    }
    const mime = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((type) => MediaRecorder.isTypeSupported(type))
    if (!mime) { setMessage("This browser cannot encode WebM video."); return }
    const context = canvas.getContext("2d")
    if (!context) { setMessage("Canvas rendering is unavailable."); return }
    if (outputUrlRef.current) URL.revokeObjectURL(outputUrlRef.current)
    outputUrlRef.current = null
    setVideoUrl(null)
    setRendering(true)
    setMessage("Rendering locally. Keep this tab open until recording finishes.")
    const generation = ++generationRef.current
    const chunks: Blob[] = []
    const durationMs = 3000
    const started = performance.now()
    let stream: MediaStream | null = null
    try {
      stream = canvas.captureStream(30)
      streamRef.current = stream
      const activeStream = stream
      const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_000_000 })
      recorderRef.current = recorder
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data) }
      recorder.onerror = () => {
        generationRef.current++
        if (timeoutRef.current) clearTimeout(timeoutRef.current)
        if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
        recorder.onstop = null
        if (recorder.state !== "inactive") { try { recorder.stop() } catch { /* already stopped */ } }
        activeStream.getTracks().forEach((track) => track.stop())
        streamRef.current = null
        recorderRef.current = null
        setMessage("Video encoding failed in this browser.")
        setRendering(false)
      }
      recorder.onstop = () => {
        activeStream.getTracks().forEach((track) => track.stop())
        streamRef.current = null
        recorderRef.current = null
        if (generation !== generationRef.current) return
        const blob = new Blob(chunks, { type: "video/webm" })
        if (!blob.size) { setMessage("The browser produced an empty video."); setRendering(false); return }
        const url = URL.createObjectURL(blob)
        outputUrlRef.current = url
        setVideoUrl(url)
        setMessage("Video ready: 3-second silent WebM. No upload or publishing occurred.")
        setRendering(false)
      }
      const draw = () => {
        const w = canvas.width, h = canvas.height
        const gradient = context.createLinearGradient(0, 0, w, h)
        gradient.addColorStop(0, "#071d29"); gradient.addColorStop(1, "#087b6a")
        context.fillStyle = gradient; context.fillRect(0, 0, w, h)
        const image = imageRef.current
        if (image) {
          const scale = Math.max(w / image.naturalWidth, h / image.naturalHeight)
          const iw = image.naturalWidth * scale, ih = image.naturalHeight * scale
          context.drawImage(image, (w - iw) / 2, (h - ih) / 2, iw, ih)
          context.fillStyle = "rgba(3, 18, 27, 0.66)"; context.fillRect(0, 0, w, h)
        }
        context.fillStyle = "#a7f3d0"; context.font = "600 27px sans-serif"
        context.fillText(brand.trim().slice(0, 60), 55, 75, w - 110)
        context.fillStyle = "#ffffff"; context.font = "bold 48px sans-serif"
        wrapText(context, headline.trim(), 55, 180, w - 110, 60, 3)
        context.font = "28px sans-serif"; context.fillStyle = "#d1fae5"
        wrapText(context, caption.trim(), 55, 400, w - 110, 38, 2)
        if (performance.now() - started < durationMs) frameRef.current = requestAnimationFrame(draw)
      }
      recorder.start(250)
      draw()
      timeoutRef.current = setTimeout(() => { if (recorder.state !== "inactive") recorder.stop() }, durationMs)
    } catch {
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        recorderRef.current.onstop = null
        recorderRef.current.onerror = null
        recorderRef.current.ondataavailable = null
        try { recorderRef.current.stop() } catch { /* already stopped */ }
      }
      recorderRef.current = null
      stream?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      setRendering(false)
      setMessage("Could not start WebM recording on this device.")
    }
  }

  return (
    <section className="space-y-4" aria-label="Marketing video studio">
      <p className="text-sm text-muted-foreground">Create a branded, silent three-second title-card video locally. AI can suggest a script when a provider is configured; it does not generate footage or audio here.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1"><Label htmlFor="creative-brand">Brand</Label><Input id="creative-brand" maxLength={60} value={brand} onChange={(e) => setBrand(e.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="creative-image">Background image (optional, local only)</Label><Input id="creative-image" type="file" accept="image/*" onChange={(e) => void chooseImage(e.target.files?.[0])} /></div>
      </div>
      <div className="space-y-1"><Label htmlFor="creative-headline">Headline</Label><Input id="creative-headline" maxLength={180} value={headline} onChange={(e) => setHeadline(e.target.value)} /></div>
      <div className="space-y-1"><Label htmlFor="creative-caption">Caption</Label><Input id="creative-caption" maxLength={160} value={caption} onChange={(e) => setCaption(e.target.value)} /></div>
      <canvas ref={canvasRef} width={960} height={540} className="w-full rounded-lg bg-slate-950" aria-label="Video rendering canvas" />
      <Button type="button" onClick={renderVideo} disabled={rendering}>{rendering ? "Rendering…" : "Create silent WebM"}</Button>
      {videoUrl && <div className="space-y-2"><video src={videoUrl} controls className="w-full rounded-lg" aria-label="Generated video preview" /><a href={videoUrl} download="friendconnect-promo.webm" className="text-sm underline">Download WebM</a></div>}
      <div className="space-y-2 rounded-lg border p-3">
        <Label htmlFor="creative-brief">Optional AI script brief</Label>
        <textarea id="creative-brief" className="w-full min-h-20 rounded-md border bg-background p-2 text-sm" maxLength={1200} value={brief} onChange={(e) => setBrief(e.target.value)} />
        <p className="text-xs text-muted-foreground">Clicking below sends this brief to your configured AI provider. Do not include private customer data without authorization. Review all claims before use.</p>
        <Button type="button" variant="outline" onClick={suggestScript} disabled={!brief.trim() || drafting}>{drafting ? "Drafting…" : "Suggest script with AI"}</Button>
        <div className="space-y-1"><Label htmlFor="creative-draft">Editable script (write your own or use an AI draft)</Label><textarea id="creative-draft" maxLength={4000} className="w-full min-h-32 rounded-md border bg-background p-2 text-sm" value={draft} onChange={(e) => setDraft(e.target.value)} /></div>
      </div>
      {canSubmitRender && <div className="space-y-2 rounded-lg border p-3" aria-label="External avatar render">
        <h3 className="font-medium">External avatar render (administrator)</h3>
        <p className="text-xs text-muted-foreground">Optional: submit the editable script and headline to the configured GPU worker. This requires a compatible worker; a request or status is not proof of video generation. It may incur costs. ComfyUI and RunningHub workflows are not submitted from this form. No media is published.</p>
        <label className="flex gap-2 text-sm"><input type="checkbox" checked={renderConsent} onChange={(e) => setRenderConsent(e.target.checked)} />I authorize sending this headline and script to the configured worker and have rights to the content.</label>
        <Button type="button" variant="outline" disabled={!renderConsent || !draft.trim() || !headline.trim() || jobBusy} onClick={() => void externalRender(false)}>Submit external render</Button>
        <div className="space-y-1"><Label htmlFor="render-job">Worker job ID</Label><Input id="render-job" maxLength={200} value={jobId} onChange={(e) => setJobId(e.target.value)} /></div>
        <Button type="button" variant="outline" disabled={!jobId.trim() || jobBusy} onClick={() => void externalRender(true)}>Check render status</Button>
        {jobMessage && <p role="status" className="text-sm whitespace-pre-wrap break-words">{jobMessage}</p>}
      </div>}
      {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
    </section>
  )
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, lineHeight: number, maxLines: number) {
  const words = text.split(/\s+/).filter(Boolean)
  let line = "", lines = 0
  for (const word of words) {
    const next = line ? `${line} ${word}` : word
    if (line && ctx.measureText(next).width > maxWidth) {
      ctx.fillText(line, x, y + lines++ * lineHeight, maxWidth)
      if (lines >= maxLines) return
      line = word
    } else line = next
  }
  if (line && lines < maxLines) ctx.fillText(line, x, y + lines * lineHeight, maxWidth)
}
