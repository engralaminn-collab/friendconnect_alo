/**
 * Jara outgoing-media publisher.
 *
 * Connects to an SFU room (LiveKit) as the Jara participant and publishes the
 * *actual rendered avatar frames* and Jara's *actual spoken audio* — this is a
 * real WebRTC `PublishTrack`, not a placeholder or a recording. Other authorized
 * participants in the same room subscribe to these tracks like any other
 * publisher.
 *
 * Video source: the WebGL canvas owned by <JaraHumanAvatar> via
 * `HTMLCanvasElement.captureStream()`. The canvas is rendered with
 * `preserveDrawingBuffer: true` precisely so captured frames are never blank.
 *
 * Audio source: the shared Jara audio bus (`jara-audio-bus.ts`), i.e. the same
 * TTS element the local listener hears — so lip sync and published audio are
 * one and the same stream, never a re-synthesis.
 *
 * honesty contract:
 * - If there is no canvas AND no audio track, publishing fails loudly.
 * - State transitions are reported via `onState`; callers must surface
 *   'error' to the user instead of silently degrading.
 * - The publisher never claims a track was sent before LiveKit acks it.
 */

export type JaraPublisherState = 'idle' | 'connecting' | 'publishing' | 'error'

export interface JaraPublisherHandle {
  readonly state: JaraPublisherState
  /** Unpublish all tracks and disconnect. Safe to call multiple times. */
  disconnect(): Promise<void>
}

export interface PublishJaraOptions {
  url: string
  token: string
  /** Avatar WebGL canvas to capture; null publishes audio only. */
  canvas?: HTMLCanvasElement | null
  /** Outgoing audio track (defaults to the shared Jara audio bus track). */
  audioTrack?: MediaStreamTrack | null
  videoFps?: number
  onState?: (state: JaraPublisherState, detail?: string) => void
  /**
   * Subscribe to the room's remote tracks so JARA can HEAR participants
   * (hands-free voice turns). Default true. Set false to join publish-only.
   * The token itself must carry canSubscribe — mint it with canListen (see
   * livekit-jara-token.ts); this flag only controls the client behaviour.
   */
  listen?: boolean
  /**
   * Called for every remote AUDIO track subscribed (initial + later joins).
   * Used by the call stage to build a mixdown capture graph; audio is never
   * attached to speakers here (that would echo the room back).
   */
  onRemoteAudioTrack?: (track: MediaStreamTrack, participantIdentity: string) => void
}

export async function publishJaraToRoom(options: PublishJaraOptions): Promise<JaraPublisherHandle> {
  const { url, token, canvas, audioTrack, onState, videoFps = 30, listen = true, onRemoteAudioTrack } = options
  const report = (state: JaraPublisherState, detail?: string) => onState?.(state, detail)

  let videoTrack: MediaStreamTrack | null = null
  if (canvas) {
    const stream = canvas.captureStream?.(videoFps)
    videoTrack = stream?.getVideoTracks()[0] ?? null
    if (!videoTrack) throw new Error('Avatar canvas captureStream returned no video track — cannot publish Jara video')
  }

  const roomAudioTrack = audioTrack ?? null
  if (!videoTrack && !roomAudioTrack) {
    throw new Error('Nothing to publish: avatar canvas unavailable and no outgoing audio track')
  }

  report('connecting')
  const livekit = await import('livekit-client')
  const { Room, RoomEvent, LocalVideoTrack, LocalAudioTrack, Track } = livekit

  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
    // If Jara is kicked (e.g. a duplicate identity won the room, or the single-
    // publisher grant changed hands), do NOT auto-reconnect into a fight.
    // The stage reports the disconnect; a fresh user action can re-publish.
    reconnectPolicy: {
      nextRetryDelayInMs: () => null,
    },
  })

  let state: JaraPublisherState = 'connecting'
  const handle: JaraPublisherHandle = {
    get state() {
      return state
    },
    disconnect: async () => {
      try {
        const tracks = Array.from(room.localParticipant?.trackPublications?.values?.() ?? [])
          .map((pub: any) => pub?.track)
          .filter(Boolean)
        if (tracks.length) await room.localParticipant?.unpublishTracks?.(tracks)
      } catch {
        /* best effort */
      }
      try {
        room.disconnect()
      } catch {
        /* already gone */
      }
      state = 'idle'
      report('idle')
    },
  }

  // Register the track hook BEFORE connecting so no remote track is missed.
  if (listen && onRemoteAudioTrack) {
    room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
      try {
        if ((track as any)?.kind === 'audio' && (track as any)?.mediaStreamTrack) {
          onRemoteAudioTrack((track as any).mediaStreamTrack as MediaStreamTrack, String(participant?.identity ?? 'unknown'))
        }
      } catch {
        /* ignore malformed track events */
      }
    })
  }

  try {
    await room.connect(url, token, { autoSubscribe: listen })

    if (videoTrack) {
      const track = new LocalVideoTrack(videoTrack)
      await room.localParticipant.publishTrack(track, {
        name: 'jara-video',
        source: Track.Source.Camera,
      })
    }
    if (roomAudioTrack) {
      const track = new LocalAudioTrack(roomAudioTrack)
      await room.localParticipant.publishTrack(track, {
        name: 'jara-voice',
        source: Track.Source.Microphone,
      })
    }

    state = 'publishing'
    report('publishing')
    room.on(RoomEvent.Disconnected, () => {
      if (state === 'publishing') {
        state = 'idle'
        report('idle', 'SFU disconnected')
      }
    })
    return handle
  } catch (error) {
    state = 'error'
    const detail = error instanceof Error ? error.message : String(error)
    report('error', detail)
    try {
      room.disconnect()
    } catch {
      /* already gone */
    }
    throw error
  }
}
