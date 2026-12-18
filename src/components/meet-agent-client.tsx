"use client";

import { useEffect, useRef, useState } from "react";
import { buildDelegationQuery, type TranscriptTurn } from "@/lib/meet-agent";

interface Props {
  token: string;
  botName: string;
  roleLabel: string;
  videoRelayWsUrl?: string | null;
}

type AgentState = "connecting" | "listening" | "thinking" | "speaking" | "ended" | "error";

const VIDEO_IDLE_DETACH_MS = 25_000;
const CANVAS_W = 320;
const CANVAS_H = 180;
const DELEGATION_DEBOUNCE_MS = 100;
const BRIEFING_REFRESH_MS = 5 * 60_000;
const MAX_TRANSCRIPT_TURNS = 20;

interface CanvasCaptureTrack extends MediaStreamTrack {
  requestFrame?: () => void;
}

interface ExtendedRtpReceiver extends RTCRtpReceiver {
  playoutDelayHint?: number;
}

function base64ToBlob(b64: string, mime = "image/png"): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/**
 * Headless bot webpage rendered inside Recall.ai's Google Meet Chromium bot
 * (`output_media.camera.kind = "webpage"`).
 *
 * Audio-quality & CPU design for Recall's software-rendered Chromium container:
 * - Configures a 180ms WebRTC playout/jitter buffer (`jitterBufferTarget` +
 *   `playoutDelayHint`) on OpenAI's incoming audio receiver so CPU/network jitter
 *   never triggers Opus Packet Loss Concealment (robotic/choppy voice).
 * - No `AudioContext` tap on the remote WebRTC `<audio>` track.
 * - Disables redundant browser mic DSP (`echoCancellation/noiseSuppression/AGC: false`,
 *   mono `channelCount: 1`) since Recall already provides clean echo-free meeting mix.
 * - Demand-driven `canvas.captureStream(0)` + `requestFrame()` at 320x180 (<=150 kbps)
 *   with off-main-thread `createImageBitmap` decoding and a completely flat, static
 *   DOM (zero shadows/gradients/CSS transitions) so Recall's 1280x720@15fps compositor
 *   and H.264 encoder never starve audio.
 * - Full-duplex `gpt-live-1.2` client delegation (`session.delegation.created` ->
 *   `POST /api/meet-agent/delegate` -> `session.commentary.append`) giving Newton
 *   live read-only access to all 10 Silent Witness GTM data sources.
 */
export function MeetAgentClient({ token, botName, roleLabel, videoRelayWsUrl }: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<AgentState>("connecting");
  const [detail, setDetail] = useState<string>("Joining voice session...");
  const [visionLabel, setVisionLabel] = useState<string | null>(null);
  const [needsClick, setNeedsClick] = useState<boolean>(false);

  useEffect(() => {
    let closed = false;
    let pc: RTCPeerConnection | null = null;
    let micStream: MediaStream | null = null;
    let dc: RTCDataChannel | null = null;
    let videoWs: WebSocket | null = null;
    let videoReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let videoIdleTimer: ReturnType<typeof setTimeout> | null = null;
    let canvasStream: MediaStream | null = null;
    let canvasTrack: CanvasCaptureTrack | null = null;
    let videoTrackAttached = false;
    let lastVisionLabel: string | null = null;
    let frameBusy = false;
    let eventSeq = 0;

    // Rolling transcript history for `gpt-live-1.2` client delegation (stored in
    // closures rather than React state to avoid per-token DOM repaints).
    const transcriptTurns: TranscriptTurn[] = [];
    let pendingUser = "";
    let pendingAssistant = "";
    const handledDelegations = new Set<string>();
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    let briefingLoaded = false;

    async function injectLiveBriefing() {
      if (closed) return;
      try {
        const res = await fetch("/api/meet-agent/briefing", {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok || closed) return;
        const data = (await res.json()) as { chunks?: string[] };
        for (const chunk of data.chunks ?? []) {
          if (chunk && !closed) {
            sendEvent({
              type: "session.thinking.append",
              delegation_id: null,
              content: chunk,
            });
          }
        }
      } catch {
        // Non-fatal: delegation backend can still answer any question on demand.
      }
      if (!closed) {
        setTimer(() => {
          injectLiveBriefing().catch(() => {});
        }, BRIEFING_REFRESH_MS);
      }
    }

    function setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        fn();
      }, ms);
      activeTimers.add(id);
      return id;
    }

    function clearTimer(id: ReturnType<typeof setTimeout> | null) {
      if (!id) return;
      clearTimeout(id);
      activeTimers.delete(id);
    }

    function pushTurn(role: "user" | "assistant", text: string) {
      const clean = text.replace(/\s+/g, " ").trim();
      if (!clean) return;
      const last = transcriptTurns[transcriptTurns.length - 1];
      if (last && last.role === role) {
        last.content = `${last.content} ${clean}`.trim();
      } else {
        transcriptTurns.push({ role, content: clean });
        if (transcriptTurns.length > MAX_TRANSCRIPT_TURNS) {
          transcriptTurns.splice(0, transcriptTurns.length - MAX_TRANSCRIPT_TURNS);
        }
      }
    }

    function sendEvent(payload: Record<string, unknown>) {
      if (closed || !dc || dc.readyState !== "open") return;
      try {
        dc.send(JSON.stringify({ event_id: `sw_${++eventSeq}`, ...payload }));
      } catch {
        // Ignore transient channel errors.
      }
    }

    async function handleDelegation(delegationId: string) {
      if (closed || handledDelegations.has(delegationId)) return;
      handledDelegations.add(delegationId);

      // Brief debounce so any final input_transcript.delta fragment arrives.
      await new Promise<void>((resolve) => {
        setTimer(resolve, DELEGATION_DEBOUNCE_MS);
      });
      if (closed) return;

      const { question, history } = buildDelegationQuery(transcriptTurns, pendingUser);
      if (pendingUser.trim()) {
        pushTurn("user", pendingUser);
        pendingUser = "";
      }

      setState("thinking");
      setDetail("Checking live GTM data...");

      const progressTimer = setTimer(() => {
        sendEvent({
          type: "session.thinking.append",
          delegation_id: delegationId,
          content: "Still querying live Silent Witness GTM systems.",
        });
      }, 5000);

      try {
        const res = await fetch("/api/meet-agent/delegate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ delegationId, question, history }),
        });

        clearTimer(progressTimer);
        if (closed) return;

        const data = (await res.json().catch(() => ({}))) as {
          commentary?: string;
          background?: string | null;
        };

        if (data.background) {
          sendEvent({
            type: "session.thinking.append",
            delegation_id: delegationId,
            content: data.background,
          });
        }

        const commentary =
          data.commentary ||
          "I checked the live GTM data, but didn't get a clear result — could you rephrase that?";

        sendEvent({
          type: "session.commentary.append",
          delegation_id: delegationId,
          content: commentary,
        });

        setState("listening");
        setDetail("Live · Listening");
      } catch {
        clearTimer(progressTimer);
        if (closed) return;
        sendEvent({
          type: "session.commentary.append",
          delegation_id: delegationId,
          content: "I hit a quick snag reaching the GTM dashboard — could you ask that again in a second?",
        });
        setState("listening");
        setDetail("Live · Listening");
      }
    }

    function cleanup() {
      for (const id of activeTimers) clearTimeout(id);
      activeTimers.clear();
      if (videoReconnectTimer) {
        clearTimeout(videoReconnectTimer);
        videoReconnectTimer = null;
      }
      if (videoIdleTimer) {
        clearTimeout(videoIdleTimer);
        videoIdleTimer = null;
      }
      if (videoWs) {
        try {
          videoWs.close();
        } catch {}
        videoWs = null;
      }
      if (canvasStream) {
        for (const t of canvasStream.getTracks()) t.stop();
        canvasStream = null;
        canvasTrack = null;
      }
      if (dc) {
        try {
          dc.close();
        } catch {}
        dc = null;
      }
      if (pc) {
        try {
          pc.close();
        } catch {}
        pc = null;
      }
      if (micStream) {
        for (const t of micStream.getTracks()) t.stop();
        micStream = null;
      }
    }

    async function connect() {
      try {
        setState("connecting");
        setDetail("Connecting to meeting audio...");

        // Recall's virtual meeting mic is already echo-free and mono-mixed; disable
        // Chromium's software DSP so it doesn't distort audio or burn CPU.
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1,
          },
        });
        if (closed) {
          cleanup();
          return;
        }

        pc = new RTCPeerConnection();

        pc.ontrack = (ev) => {
          if (ev.track.kind !== "audio") return;
          const receiver = ev.receiver as ExtendedRtpReceiver | undefined;
          if (receiver) {
            // Give Chromium a 180ms jitter buffer cushion so scheduling spikes on
            // Recall's 4-core container never trigger Opus PLC (robotic/choppy voice).
            try {
              if ("jitterBufferTarget" in receiver) {
                receiver.jitterBufferTarget = 180;
              }
              if ("playoutDelayHint" in receiver) {
                receiver.playoutDelayHint = 0.18;
              }
            } catch {}
          }
          const el = audioRef.current;
          if (!el) return;
          el.srcObject = new MediaStream([ev.track]);
          el.play().catch(() => {
            setNeedsClick(true);
          });
        };

        pc.onconnectionstatechange = () => {
          if (!pc || closed) return;
          if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
            setState("error");
            setDetail(`WebRTC ${pc.connectionState}`);
          }
        };

        for (const track of micStream.getAudioTracks()) {
          pc.addTrack(track, micStream);
        }

        let videoTransceiver: RTCRtpTransceiver | null = null;
        if (videoRelayWsUrl) {
          videoTransceiver = pc.addTransceiver("video", { direction: "sendonly" });
          try {
            const caps = RTCRtpSender.getCapabilities?.("video");
            if (caps?.codecs?.length && typeof videoTransceiver.setCodecPreferences === "function") {
              const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === "video/h264");
              const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== "video/h264");
              if (h264.length > 0) {
                videoTransceiver.setCodecPreferences([...h264, ...rest]);
              }
            }
          } catch {
            // Default Chromium SDP already includes H.264.
          }
        }

        dc = pc.createDataChannel("oai-events");
        dc.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as {
              type?: string;
              delta?: string;
              delegation?: { id?: string; target?: string };
              error?: { message?: string };
            };
            const t = msg.type || "";

            if (t === "session.started") {
              setState("listening");
              setDetail("Live · GTM Data Ready");
              if (!briefingLoaded) {
                briefingLoaded = true;
                injectLiveBriefing().catch(() => {});
              }
            } else if (t === "session.closed") {
              setState("ended");
              setDetail("Session ended");
              cleanup();
            } else if (t === "error") {
              setState("error");
              setDetail(msg.error?.message || "Live session error");
            } else if (t === "session.input_transcript.delta" && typeof msg.delta === "string") {
              if (pendingAssistant.trim()) {
                pushTurn("assistant", pendingAssistant);
                pendingAssistant = "";
              }
              pendingUser += msg.delta;
            } else if (t === "session.output_transcript.delta" && typeof msg.delta === "string") {
              if (pendingUser.trim()) {
                pushTurn("user", pendingUser);
                pendingUser = "";
              }
              pendingAssistant += msg.delta;
            } else if (t === "session.delegation.created" && msg.delegation?.id) {
              handleDelegation(msg.delegation.id).catch(() => {});
            }
          } catch {
            // Ignore non-JSON frames.
          }
        };

        setDetail("Negotiating GPT-Live-1.2 session...");
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        if (pc.iceGatheringState !== "complete") {
          await new Promise<void>((resolve) => {
            const conn = pc!;
            const timer = setTimeout(() => {
              conn.removeEventListener("icegatheringstatechange", onIce);
              resolve();
            }, 5000);
            function onIce() {
              if (conn.iceGatheringState !== "complete") return;
              clearTimeout(timer);
              conn.removeEventListener("icegatheringstatechange", onIce);
              resolve();
            }
            conn.addEventListener("icegatheringstatechange", onIce);
            onIce();
          });
        }

        const localSdp = pc.localDescription?.sdp;
        if (!localSdp) throw new Error("Missing local SDP offer");

        const res = await fetch("/api/meet-agent/session", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ sdp: localSdp }),
        });

        if (!res.ok) {
          const text = await res.text();
          throw new Error(`Session handshake failed (${res.status}): ${text.slice(0, 240)}`);
        }

        const data = (await res.json()) as { sessionId?: string; sdp?: string };
        if (!data.sdp) throw new Error("OpenAI returned no SDP answer");
        if (closed || !pc) return;

        await pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
        setState("listening");
        setDetail("Live · GTM Data Ready");

        if (videoRelayWsUrl && videoTransceiver) {
          const canvas = document.createElement("canvas");
          canvas.width = CANVAS_W;
          canvas.height = CANVAS_H;
          const ctx2d = canvas.getContext("2d", { alpha: false });
          if (ctx2d) {
            ctx2d.fillStyle = "#000000";
            ctx2d.fillRect(0, 0, canvas.width, canvas.height);
          }

          const attachTrack = async (label: string) => {
            if (videoTrackAttached || closed || !videoTransceiver) return;
            // captureStream(0) emits frames ONLY on explicit requestFrame() — zero idle H.264 CPU.
            canvasStream = canvas.captureStream(0);
            const track = (canvasStream.getVideoTracks()[0] ?? null) as CanvasCaptureTrack | null;
            if (track) {
              canvasTrack = track;
              await videoTransceiver.sender.replaceTrack(track);
              try {
                const params = videoTransceiver.sender.getParameters();
                if (params.encodings && params.encodings.length > 0) {
                  params.encodings[0].maxBitrate = 150_000;
                  params.encodings[0].maxFramerate = 1;
                  await videoTransceiver.sender.setParameters(params);
                }
              } catch {}
              videoTrackAttached = true;
              sendEvent({
                type: "session.thinking.append",
                delegation_id: null,
                content: `Live video feed resumed (${label}). Use new frames to describe what is visible.`,
              });
            }
          };

          const detachTrack = async () => {
            if (!videoTrackAttached || !videoTransceiver) return;
            videoTrackAttached = false;
            if (lastVisionLabel !== null) {
              lastVisionLabel = null;
              setVisionLabel(null);
            }
            try {
              await videoTransceiver.sender.replaceTrack(null);
            } catch {}
            if (canvasStream) {
              for (const t of canvasStream.getTracks()) t.stop();
              canvasStream = null;
              canvasTrack = null;
            }
            sendEvent({
              type: "session.thinking.append",
              delegation_id: null,
              content: "Camera and screen share are now off. Treat earlier video frames as history.",
            });
          };

          const openRelay = () => {
            if (closed) return;
            const ws = new WebSocket(videoRelayWsUrl);
            videoWs = ws;
            ws.onmessage = async (ev) => {
              if (closed || !ctx2d || frameBusy) return;
              frameBusy = true;
              try {
                const msg = JSON.parse(String(ev.data)) as {
                  type?: string;
                  kind?: "webcam" | "screenshare";
                  participant?: string;
                  png?: string;
                };
                if (msg.type !== "frame" || !msg.png) return;

                const blob = base64ToBlob(msg.png, "image/png");
                const bitmap = await createImageBitmap(blob);
                try {
                  if (closed) return;
                  ctx2d.fillStyle = "#000000";
                  ctx2d.fillRect(0, 0, canvas.width, canvas.height);
                  const scale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
                  const w = bitmap.width * scale;
                  const h = bitmap.height * scale;
                  ctx2d.drawImage(bitmap, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);

                  const label =
                    msg.kind === "screenshare"
                      ? `${msg.participant || "Participant"} · Screen`
                      : msg.participant || "Participant";
                  ctx2d.font = "600 11px sans-serif";
                  const padX = 5;
                  const textW = ctx2d.measureText(label).width;
                  ctx2d.fillStyle = "rgba(0,0,0,0.7)";
                  ctx2d.fillRect(6, 6, textW + padX * 2, 18);
                  ctx2d.fillStyle = "#ffffff";
                  ctx2d.fillText(label, 6 + padX, 19);

                  if (label !== lastVisionLabel) {
                    lastVisionLabel = label;
                    setVisionLabel(label);
                  }
                  await attachTrack(label);
                  canvasTrack?.requestFrame?.();

                  if (videoIdleTimer) clearTimeout(videoIdleTimer);
                  videoIdleTimer = setTimeout(() => {
                    detachTrack().catch(() => {});
                  }, VIDEO_IDLE_DETACH_MS);
                } finally {
                  bitmap.close();
                }
              } catch {
                // Ignore malformed frame.
              } finally {
                frameBusy = false;
              }
            };
            ws.onclose = () => {
              if (!closed) {
                videoReconnectTimer = setTimeout(openRelay, 3000);
              }
            };
          };

          openRelay();
        }
      } catch (err) {
        if (closed) return;
        setState("error");
        setDetail(err instanceof Error ? err.message : String(err));
        cleanup();
      }
    }

    connect();
    return () => {
      closed = true;
      cleanup();
    };
  }, [token, videoRelayWsUrl]);

  const badgeBorder =
    state === "thinking"
      ? "border-amber-400"
      : state === "listening" || state === "speaking"
        ? "border-sky-400"
        : state === "error"
          ? "border-rose-500"
          : "border-zinc-700";

  const statusColor =
    state === "thinking"
      ? "text-amber-300"
      : state === "listening" || state === "speaking"
        ? "text-sky-300"
        : state === "error"
          ? "text-rose-400"
          : "text-zinc-400";

  // Flat, zero-animation, zero-shadow DOM to minimize software repaint CPU on Recall web_4_core.
  return (
    <main className="min-h-screen w-full bg-zinc-950 text-zinc-100 flex flex-col items-center justify-center p-8 select-none">
      <audio ref={audioRef} autoPlay playsInline />
      <div
        className={`w-32 h-32 rounded-full bg-indigo-600 border-4 flex items-center justify-center ${badgeBorder}`}
      >
        <span className="text-5xl font-semibold text-white">
          {botName.slice(0, 1).toUpperCase()}
        </span>
      </div>

      <h1 className="mt-5 text-2xl font-semibold text-white">{botName}</h1>
      <p className="mt-1 text-sm text-zinc-400">
        {roleLabel} · Live GTM Data{videoRelayWsUrl ? " · Vision" : ""}
      </p>

      <div className={`mt-4 text-sm font-medium ${statusColor}`}>{detail}</div>

      {visionLabel && (
        <div className="mt-2 px-3 py-1 rounded bg-zinc-900 border border-zinc-800 text-xs text-emerald-300">
          Seeing: {visionLabel}
        </div>
      )}

      {needsClick && (
        <button
          type="button"
          onClick={() => {
            audioRef.current?.play().catch(() => {});
            setNeedsClick(false);
          }}
          className="mt-4 px-4 py-2 rounded bg-sky-600 text-white text-sm font-medium"
        >
          Enable Audio
        </button>
      )}
    </main>
  );
}
