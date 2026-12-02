/**
 * Jara voice bus — single shared Web Audio graph for Jara's spoken audio.
 *
 * Why this exists: when Jara's reply is synthesized with real server TTS (Piper
 * / OpenAI-compatible speech), the same audio element must BOTH reach the human
 * speakers AND the outgoing WebRTC/LiveKit media track that other call
 * participants receive. Routing speakers through one AudioContext and the room
 * through another would double-play or desync the lip sync, so this module owns
 * one shared graph:
 *
 *   source ──► analyser ──► speakerGain ──► ctx.destination   (local listeners)
 *                    └────► mediaDestination                (room track)
 *
 * The media destination produces a silent-but-live audio track at all times, so
 * the published "jara-voice" track exists (and participants hear silence) before
 * the first turn is spoken.
 *
 * Browser speechSynthesis (the no-server-TTS fallback) is NOT routable through
 * Web Audio — its output cannot be captured. Callers must treat that case as
 * local-only audio and label it honestly rather than pretend the room hears it.
 */

export interface JaraAudioBus {
  ctx: AudioContext
  /** Connect any source node here to fan out to speakers AND the room track. */
  tap: GainNode
  /** Shared destination whose track is published to the room as `jara-voice`. */
  mediaDestination: MediaStreamAudioDestinationNode
}

let bus: JaraAudioBus | null = null

function createBus(): JaraAudioBus {
  if (typeof window === 'undefined') throw new Error('Jara audio bus is browser-only')
  const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new AC()
  const tap = ctx.createGain()
  const speakerGain = ctx.createGain()
  const mediaDestination = ctx.createMediaStreamDestination()
  tap.connect(speakerGain)
  tap.connect(mediaDestination)
  speakerGain.connect(ctx.destination)
  return { ctx, tap, mediaDestination }
}

export function getJaraAudioBus(): JaraAudioBus {
  if (!bus) bus = createBus()
  // Autoplay policies can leave the context suspended until a user gesture.
  if (bus.ctx.state === 'suspended') void bus.ctx.resume().catch(() => {})
  return bus
}

/** Outgoing audio track for publication. Always available in the browser. */
export function jaraOutgoingAudioTrack(): MediaStreamTrack | null {
  try {
    const { mediaDestination } = getJaraAudioBus()
    return mediaDestination.stream.getAudioTracks()[0] ?? null
  } catch {
    return null
  }
}

/** Route audio to the outgoing track and, by default, local speakers. */
export function attachElementToJaraBus(audio: HTMLAudioElement, options: { localPlayback?: boolean } = {}): AnalyserNode | null {
  try {
    const { ctx, tap, mediaDestination } = getJaraAudioBus()
    const source = ctx.createMediaElementSource(audio)
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 256
    source.connect(analyser)
    // In a LiveKit call the human participant hears Jara's subscribed track.
    // Sending the same source to speakers here too causes a delayed double echo.
    analyser.connect(options.localPlayback === false ? mediaDestination : tap)
    return analyser
  } catch {
    return null
  }
}

/** Tear the shared graph down (call teardown only on full sign-out/unmount of the last consumer). */
export function closeJaraAudioBus(): void {
  const b = bus
  bus = null
  if (b) b.ctx.close().catch(() => {})
}
