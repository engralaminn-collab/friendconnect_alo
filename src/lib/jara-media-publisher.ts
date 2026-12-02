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
  /**
   * Subscribe/unsubscribe the room's remote AUDIO tracks mid-session (ears
   * toggle). Idempotent. When turning listening on after a publish-only join,
   * existing publications are subscribed now, and audio publications that
   * appear later (new participants/tracks) are auto-subscribed while enabled.
   */
  setListen(on: boolean): Promise<void>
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
  /** Remove a departed/unsubscribed track from the listening mix. */
  onRemoteAudioTrackRemoved?: (track: MediaStreamTrack, participantIdentity: string) => void
}

export async function publishJaraToRoom(options: PublishJaraOptions): Promise<JaraPublisherHandle> {
  const { url, token, canvas, audioTrack, onState, videoFps = 30, listen = true, onRemoteAudioTrack, onRemoteAudioTrackRemoved } = options
  const report = (state: JaraPublisherState, detail?: string) => onState?.(state, detail)

  // Load before allocating an owned canvas track, so a failed import cannot leak it.
  const livekit = await import('livekit-client')
  const { Room, RoomEvent, LocalVideoTrack, LocalAudioTrack, Track } = livekit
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
  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
    // The audio track belongs to the shared bus, not this room. The SDK's
    // default stops tracks on unpublish/disconnect, breaking the next join.
    stopLocalTrackOnUnpublish: false,
    // If Jara is kicked (e.g. a duplicate identity won the room, or the single-
    // publisher grant changed hands), do NOT auto-reconnect into a fight.
    // The stage reports the disconnect; a fresh user action can re-publish.
    reconnectPolicy: {
      nextRetryDelayInMs: () => null,
    },
  })

  // Tracks whether remote audio should be subscribed; flipped by setListen.
  let listenEnabled = listen

  let state: JaraPublisherState = 'connecting'
  const handle: JaraPublisherHandle = {
    get state() {
      return state
    },
    setListen: async (on: boolean) => {
      listenEnabled = on
      try {
        const participants = Array.from((room as any).remoteParticipants?.values?.() ?? [])
        for (const participant of participants) {
          const publications = Array.from((participant as any)?.trackPublications?.values?.() ?? [])
          for (const pub of publications) {
            if ((pub as any)?.kind === 'audio') {
              try {
                ;(pub as any).setSubscribed?.(on)
              } catch {
                /* per-track subscribe failure — keep flipping the rest */
              }
            }
          }
        }
      } catch {
        /* best effort */
      }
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
        await room.disconnect(false)
      } catch {
        /* already gone */
      }
      // The canvas capture is owned by this publisher, unlike the shared audio bus.
      videoTrack?.stop()
      state = 'idle'
      report('idle')
    },
  }

  // Register the track hooks BEFORE connecting so no remote track is missed.
  if (onRemoteAudioTrack) {
    room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      try {
        if ((track as any)?.kind === 'audio' && (track as any)?.mediaStreamTrack) {
          if (!listenEnabled) {
            pub.setSubscribed(false)
            return
          }
          onRemoteAudioTrack((track as any).mediaStreamTrack as MediaStreamTrack, String(participant?.identity ?? 'unknown'))
        }
      } catch {
        /* ignore malformed track events */
      }
    })
    room.on(RoomEvent.TrackUnsubscribed, (track, _pub, participant) => {
      if (track.kind === Track.Kind.Audio && track.mediaStreamTrack) {
        onRemoteAudioTrackRemoved?.(track.mediaStreamTrack, String(participant?.identity ?? 'unknown'))
      }
    })
    // When listening is (re)enabled mid-session, audio tracks published LATER
    // (new participant, or a re-published track) must be subscribed on demand.
    room.on(RoomEvent.TrackPublished, (pub, participant) => {
      try {
        if (!listenEnabled) return
        if (participant && (participant as any) === (room as any).localParticipant) return
        if ((pub as any)?.kind === 'audio') {
          ;(pub as any)?.setSubscribed?.(true)
        }
      } catch {
        /* best effort */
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
        videoTrack?.stop()
        state = 'idle'
        report('idle', 'SFU disconnected')
      }
    })
    return handle
  } catch (error) {
    videoTrack?.stop()
    state = 'error'
    const detail = error instanceof Error ? error.message : String(error)
    report('error', detail)
    try {
      await room.disconnect(false)
    } catch {
      /* already gone */
    }
    throw error
  }
}
