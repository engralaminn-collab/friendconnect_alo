"use client"

/**
 * JaraHumanAvatar — real human-like, real-time 3D avatar renderer for Jara AI.
 *
 * What this is (and is not):
 * - This IS a real WebGL 3D renderer. It loads a photoscanned human head model
 *   (public/avatar/facecap.glb) with 52 ARKit-style blendshapes and animates it
 *   per frame: amplitude-driven pseudo-phoneme lip sync, natural blinks,
 *   breathing sway, and mood-aware brow/eye expressions.
 * - It is NOT a pre-rendered video, NOT a canvas 2D drawing, NOT an SVG
 *   illustration, and NOT a remote avatar service.
 * - It CAN be an outgoing media track: `HTMLCanvasElement.captureStream()` on
 *   this renderer's canvas carries the live frames into a LiveKit/WebRTC video
 *   track (see `src/lib/jara-media-publisher.ts`). The component exposes its
 *   canvas via the `onCanvas` prop for exactly that purpose. Capture requires
 *   `preserveDrawingBuffer: true`, which is set unconditionally below.
 *
 * Asset: facecap.glb ships in this repository (see public/avatar/NOTICE.md).
 * Deployments may substitute their own ARKit-blendshape-compatible human GLB by
 * setting NEXT_PUBLIC_JARA_AVATAR_GLB_URL at build time.
 *
 * Failure behavior: if WebGL is unavailable or the model fails to load, the
 * component reports status "fallback" via onRendererStatus and renders an
 * explicit, labeled fallback — it never silently substitutes another graphic.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import * as THREE from "three"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js"
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js"
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js"
import {
  blinkAmount,
  computeVisemes,
  nextBlinkDelayMs,
  smoothLevel,
  VISME_TO_MORPH_NAME,
  VISEME_KEYS,
} from "@/lib/jara-lipsync"
import { expressionWeights, gazeTarget, type EmotionInference } from "@/lib/jara-expression"
import { JaraMynahAvatar, type JaraMynahAvatarStatus } from "./JaraMynahAvatar"

export type JaraHumanMood = "idle" | "listening" | "thinking" | "speaking" | "interrupted"
export type JaraRendererStatus = "loading" | "3d" | "fallback"
/** Which renderer is asked to produce Jara's picture. */
export type JaraAvatarProvider = "local" | "mynah"

export interface JaraHumanAvatarProps {
  mood?: JaraHumanMood
  /** Normalized 0..1 speech amplitude (AnalyserNode or simulated). */
  speakingLevel?: number
  /** Display pixel box for the head crop. */
  size?: "sm" | "md" | "lg"
  /** Render a single static frame (no animation loop) for low-resource devices. */
  lowResource?: boolean
  /** Force-reduce motion (also honors prefers-reduced-motion). */
  reducedMotion?: boolean
  className?: string
  /** Called when the renderer settles into "3d" or "fallback". */
  onRendererStatus?: (status: JaraRendererStatus) => void
  /** Optional emotion inference (e.g. from the latest utterance) applied as a deterministic face layer. */
  emotion?: EmotionInference | null
  /**
   * Called with the live WebGL canvas once rendering starts (and with null on
   * teardown). Used to capture outgoing media tracks; callers must not mutate
   * the canvas.
   */
  onCanvas?: (canvas: HTMLCanvasElement | null) => void
  /**
   * Optional external realtime avatar provider. Omitted (the default) keeps this
   * component's behaviour identical to before. `mynah` opens a Mynah WebRTC
   * session and only falls back to this Three.js renderer when that fails.
   */
  provider?: JaraAvatarProvider
  /** Browser-facing Mynah origin + channel, from JaraMynahPublicConfig. */
  mynah?: {
    endpoint: string
    slug: string
    token?: string
    muteRemoteAudio: boolean
    chroma: { keyColor: string; similarity: number; smoothness: number; spill: number }
    backgroundUrl?: string | null
    requestMic?: boolean
  } | null
}

const SIZE_PX: Record<"sm" | "md" | "lg", { w: number; h: number }> = {
  sm: { w: 180, h: 180 },
  md: { w: 250, h: 250 },
  lg: { w: 330, h: 330 },
}

const AVATAR_GLB_URL =
  (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_JARA_AVATAR_GLB_URL) || "/avatar/facecap.glb"

function supportsWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas")
    return Boolean(canvas.getContext("webgl2") || canvas.getContext("webgl") || canvas.getContext("experimental-webgl"))
  } catch {
    return false
  }
}

export function JaraHumanAvatar({
  mood = "idle",
  speakingLevel = 0,
  size = "md",
  lowResource = false,
  reducedMotion = false,
  className = "",
  onRendererStatus,
  onCanvas,
  emotion = null,
  provider = "local",
  mynah = null,
}: JaraHumanAvatarProps) {
  const mountRef = useRef<HTMLDivElement>(null)
  const onCanvasRef = useRef(onCanvas)
  const moodRef = useRef(mood)
  const levelRef = useRef(speakingLevel)
  const emotionRef = useRef<EmotionInference | null>(emotion)
  useEffect(() => {
    onCanvasRef.current = onCanvas
  }, [onCanvas])
  const [status, setStatus] = useState<JaraRendererStatus>("loading")
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false)
  // External provider state. `mynahLive` short-circuits the Three.js mount:
  // we do not spin up a second renderer while Mynah is on screen.
  const [mynahLive, setMynahLive] = useState(false)
  const [mynahNote, setMynahNote] = useState<string | null>(null)
  const useMynah = provider === "mynah" && Boolean(mynah?.endpoint)
  // True while the Mynah provider owns the picture. On any reported failure we
  // flip back to false and the built-in renderer takes over (labelled).
  const mynahActive = useMynah && !mynahNote

  const handleMynahStatus = useCallback((next: JaraMynahAvatarStatus, detail?: string) => {
    setMynahLive(next === "live")
    setMynahNote(next === "fallback" ? detail || "Mynah session unavailable" : null)
    // Surface the *observed* picture for callers that publish Jara's video.
    if (next === "live") onRendererStatus?.("3d")
    else if (next === "fallback") onRendererStatus?.("fallback")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider])

  useEffect(() => {
    moodRef.current = mood
  }, [mood])
  useEffect(() => {
    levelRef.current = speakingLevel
  }, [speakingLevel])
  useEffect(() => {
    emotionRef.current = emotion
  }, [emotion])
  useEffect(() => {
    if (typeof window === "undefined") return
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    const update = () => setPrefersReducedMotion(mq.matches)
    update()
    mq.addEventListener?.("change", update)
    return () => mq.removeEventListener?.("change", update)
  }, [])

  useEffect(() => {
    if (status === "fallback") onRendererStatus?.("fallback")
    else if (status === "3d") onRendererStatus?.("3d")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status])

  useEffect(() => {
    if (!mynahActive) return
    // The local renderer must not keep running behind a live Mynah video: it
    // would burn GPU/battery and, worse, `onCanvas` consumers (the LiveKit
    // publisher) could capture a canvas nobody sees.
    onCanvasRef.current?.(null)
  }, [mynahActive])

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    // While the Mynah provider holds the picture, do not build a WebGL scene.
    if (mynahActive) return

    if (!supportsWebGL()) {
      setStatus("fallback")
      return
    }

    const box = SIZE_PX[size]
    const staticFrame = lowResource || reducedMotion || prefersReducedMotion

    let renderer: THREE.WebGLRenderer | null = null
    let raf = 0
    let disposed = false
    const cleanup: Array<() => void> = []

    try {
      // preserveDrawingBuffer is required so the canvas can be captured into a
      // WebRTC/LiveKit video track (captureStream). Without it, captured frames
      // can come back blank. The cost is one extra buffer copy per frame.
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance", preserveDrawingBuffer: true })
    } catch {
      setStatus("fallback")
      return
    }
    renderer.setPixelRatio(Math.min(2, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1))
    renderer.setSize(box.w, box.h)
    renderer.setClearColor(0x000000, 0)
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.05
    mount.appendChild(renderer.domElement)

    const scene = new THREE.Scene()

    const camera = new THREE.PerspectiveCamera(34, box.w / box.h, 0.1, 20)
    camera.position.set(0, 0.12, 2.35)
    camera.lookAt(0, 0.02, 0)

    // Studio-style three-point lighting for skin.
    const key = new THREE.DirectionalLight(0xfff1e0, 1.5)
    key.position.set(1.6, 2.1, 2.4)
    const fill = new THREE.DirectionalLight(0xdfe8ff, 0.75)
    fill.position.set(-2.1, 0.4, 1.6)
    const rim = new THREE.DirectionalLight(0xffffff, 1.1)
    rim.position.set(0.2, 1.6, -2.4)
    const hemi = new THREE.HemisphereLight(0xffffff, 0x3a3a44, 0.55)
    scene.add(key, fill, rim, hemi)

    const pmrem = new THREE.PMREMGenerator(renderer)
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.05).texture
    scene.environment = envTex
    cleanup.push(() => {
      envTex.dispose()
      pmrem.dispose()
    })

    let headMesh: THREE.Mesh | null = null
    let headRoot: THREE.Object3D | null = null
    let morphIndex: Record<string, number> = {}
    let smoothed = 0
    // Animation time is relative to startedAt, not the page's absolute clock.
    let nextBlinkAt = nextBlinkDelayMs()
    let blinkStartedAt = -1

    const applyMorph = (name: string, value: number) => {
      if (!headMesh) return
      const idx = morphIndex[name]
      if (idx === undefined) return
      const infl = headMesh.morphTargetInfluences
      if (!infl) return
      const v = Math.max(0, Math.min(1, value))
      infl[idx] = infl[idx] + (v - infl[idx]) * (staticFrame ? 1 : 0.55)
    }

    const ktx2Loader = new KTX2Loader()
    ktx2Loader.setTranscoderPath("/avatar/")
    try {
      ktx2Loader.detectSupport(renderer)
    } catch {
      /* transcoder fallback: renderer will fail the load and we degrade */
    }

    const gltfLoader = new GLTFLoader()
    gltfLoader.setKTX2Loader(ktx2Loader)
    gltfLoader.setMeshoptDecoder(MeshoptDecoder)

    const startedAt = performance.now()
    gltfLoader.load(
      AVATAR_GLB_URL,
      (gltf) => {
        if (disposed) return
        const root = gltf.scene
        scene.add(root)
        headRoot = root
        root.traverse((obj) => {
          const mesh = obj as THREE.Mesh
          if (!headMesh && mesh.isMesh && Array.isArray(mesh.morphTargetInfluences) && mesh.morphTargetInfluences.length >= 50) {
            headMesh = mesh
          }
        })
        if (!headMesh || !headMesh.morphTargetDictionary) {
          disposed = true
          cancelAnimationFrame(raf)
          onCanvasRef.current?.(null)
          setStatus("fallback")
          return
        }
        morphIndex = { ...headMesh.morphTargetDictionary }
        // Only expose a canvas after a valid head has loaded and been rendered;
        // otherwise the publisher could claim an empty pre-load frame as Jara.
        renderFrame(staticFrame ? 0 : performance.now() - startedAt)
        onCanvasRef.current?.(renderer?.domElement ?? null)
        setStatus("3d")
      },
      undefined,
      () => {
        if (!disposed) {
          disposed = true
          cancelAnimationFrame(raf)
          onCanvasRef.current?.(null)
          setStatus("fallback")
        }
      },
    )

    const renderFrame = (tMs: number) => {
      if (!renderer) return
      const t = tMs / 1000
      const level = smoothLevel(smoothed, moodRef.current === "speaking" ? levelRef.current : 0)
      smoothed = level

      // Pseudo-phoneme visemes from the (smoothed) amplitude envelope.
      const visemes = computeVisemes(t, smoothed)
      for (const key of VISEME_KEYS) {
        applyMorph(VISME_TO_MORPH_NAME[key], visemes[key])
      }

      // Mood-aware brow/eyes layered on top.
      const m = moodRef.current
      if (m === "thinking") {
        applyMorph("browDown_L", 0.32)
        applyMorph("browDown_R", 0.32)
        applyMorph("browInnerUp", 0.25)
        applyMorph("eyeSquint_L", 0.2)
        applyMorph("eyeSquint_R", 0.2)
      } else if (m === "interrupted") {
        applyMorph("mouthFrown_L", 0.45)
        applyMorph("mouthFrown_R", 0.45)
        applyMorph("browDown_L", 0.2)
        applyMorph("browDown_R", 0.2)
      } else if (m === "listening") {
        applyMorph("mouthSmile_L", Math.max(visemes.mouthSmileL, 0.22))
        applyMorph("mouthSmile_R", Math.max(visemes.mouthSmileR, 0.22))
      }

      // Deterministic emotion layer — subtle brow/mouth offsets inferred from
      // the latest utterance text (see src/lib/jara-expression.ts).
      const em = emotionRef.current
      if (em && em.emotion !== "neutral") {
        const w = expressionWeights(em.emotion, em.intensity)
        applyMorph("browInnerUp", w.browInnerUp)
        applyMorph("browDown_L", w.browDown_L)
        applyMorph("browDown_R", w.browDown_R)
        applyMorph("eyeSquint_L", w.eyeSquint_L)
        applyMorph("eyeSquint_R", w.eyeSquint_R)
        applyMorph("mouthFrown_L", w.mouthFrown_L)
        applyMorph("mouthFrown_R", w.mouthFrown_R)
        applyMorph("mouthPress_L", w.mouthPress_L)
        applyMorph("mouthPress_R", w.mouthPress_R)
        applyMorph("cheekSquint_L", w.cheekSquint_L)
        applyMorph("cheekSquint_R", w.cheekSquint_R)
        if (w.mouthSmileBoost_L > visemes.mouthSmileL) {
          applyMorph("mouthSmile_L", w.mouthSmileBoost_L)
          applyMorph("mouthSmile_R", w.mouthSmileBoost_R)
        }
      }

      // Blink: human cadence, both eyes.
      if (!staticFrame) {
        if (blinkStartedAt < 0 && tMs >= nextBlinkAt) {
          blinkStartedAt = tMs
        }
        if (blinkStartedAt >= 0) {
          const elapsed = tMs - blinkStartedAt
          const amt = blinkAmount(elapsed)
          applyMorph("eyeBlink_L", amt)
          applyMorph("eyeBlink_R", amt)
          if (elapsed >= 240) {
            blinkStartedAt = -1
            nextBlinkAt = tMs + nextBlinkDelayMs()
          }
        }
      }

      // Breathing sway + bounded gaze drift so the head/eyes never look frozen.
      const gaze = gazeTarget(t)
      if (headRoot) {
        headRoot.rotation.y = Math.sin(t * 0.55) * 0.045 + gaze.x * 0.14
        headRoot.rotation.x = Math.sin(t * 0.8 + 0.7) * 0.02 + gaze.y * 0.08
        headRoot.position.y = Math.sin(t * 1.05) * 0.012
      }

      renderer.render(scene, camera)
    }

    const animate = () => {
      if (disposed) return
      renderFrame(performance.now() - startedAt)
      if (!staticFrame) raf = requestAnimationFrame(animate)
    }
    raf = requestAnimationFrame(animate)

    cleanup.push(() => {
      disposed = true
      cancelAnimationFrame(raf)
      if (headMesh) {
        const geom = (headMesh as THREE.Mesh).geometry as THREE.BufferGeometry | undefined
        geom?.dispose?.()
        const mat = (headMesh as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined
        if (Array.isArray(mat)) mat.forEach((mm) => mm.dispose())
        else mat?.dispose?.()
      }
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh
        if (mesh.isMesh) {
          mesh.geometry?.dispose?.()
          const mat = mesh.material as THREE.Material | THREE.Material[] | undefined
          if (Array.isArray(mat)) mat.forEach((mm) => mm.dispose())
          else mat?.dispose?.()
        }
      })
      renderer?.dispose()
      ktx2Loader.dispose?.()
      if (renderer?.domElement?.parentElement === mount) {
        mount.removeChild(renderer.domElement)
      }
    })

    return () => {
      while (cleanup.length) {
        try {
          cleanup.pop()!()
        } catch {
          /* best effort */
        }
      }
      try {
        onCanvasRef.current?.(null)
      } catch {
        /* best effort */
      }
    }
  }, [size, lowResource, reducedMotion, prefersReducedMotion, mynahActive])

  const box = SIZE_PX[size]

  // Mynah provider holds the picture (or is still connecting). The Three.js
  // renderer is intentionally not mounted above, so there is exactly one
  // avatar on screen at any moment.
  if (mynahActive) {
    return (
      <div className="relative" style={{ width: box.w, height: box.h }}>
        {mynah ? (
          <JaraMynahAvatar
            endpoint={mynah.endpoint}
            slug={mynah.slug}
            token={mynah.token}
            muteRemoteAudio={mynah.muteRemoteAudio}
            chroma={mynah.chroma}
            backgroundUrl={mynah.backgroundUrl ?? null}
            requestMic={mynah.requestMic}
            onStatus={handleMynahStatus}
            className="h-full w-full"
          />
        ) : null}
        {!mynahLive ? (
          <div className="absolute inset-0 flex items-center justify-center rounded-2xl bg-black/60 text-[10px] uppercase tracking-[0.18em] text-emerald-300">
            Connecting Mynah…
          </div>
        ) : null}
      </div>
    )
  }

  if (status === "fallback") {
    return (
      <div
        className={`flex flex-col items-center justify-center rounded-2xl border border-amber-400/30 bg-zinc-900/80 text-center px-4 ${className}`}
        style={{ width: box.w, height: box.h }}
        role="img"
        data-renderer-status="fallback"
        aria-label="Jara AI avatar — 3D renderer unavailable on this device"
      >
        <div className="text-amber-300 text-xs font-semibold uppercase tracking-wide">Jara · AI Assistant</div>
        <p className="mt-2 text-[11px] text-zinc-300 leading-snug">
          3D human renderer is unavailable on this device (WebGL or model failed to load).
          No image has been substituted.
        </p>
      </div>
    )
  }

  return (
    <div
      className={`relative rounded-2xl overflow-hidden bg-gradient-to-b from-zinc-800 via-zinc-900 to-black ${className}`}
      style={{ width: box.w, height: box.h }}
      role="img"
      data-renderer-status={status}
      aria-label="Jara — AI digital human assistant (real-time 3D renderer)"
    >
      <div ref={mountRef} className="absolute inset-0" />
      <div className="absolute left-1/2 top-2 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/55 px-2.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.18em] text-emerald-300 border border-emerald-400/30">
        Jara · AI Assistant
      </div>
    </div>
  )
}

export default JaraHumanAvatar
