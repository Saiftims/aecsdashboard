"use client";

import { useEffect, useRef, useState } from "react";

interface Props {
  token: string;
  botName: string;
  roleLabel: string;
  videoRelayWsUrl?: string | null;
}

type AgentState = "connecting" | "listening" | "speaking" | "ended" | "error";

const VIDEO_IDLE_DETACH_MS = 20_000;
const CANVAS_W = 480;
const CANVAS_H = 270;

/**
 * Headless bot webpage rendered inside Recall.ai's Google Meet Chromium bot
 * (`output_media.camera.kind = "webpage"`).
 *
 * Audio-quality design for Recall's `web_4_core` Linux Chromium container:
 * - No `AudioContext` tap on the remote WebRTC `<audio>` track (avoids Chromium's
 *   buffer resampling/slurring bug on WebRTC remote tracks).
 * - Disables redundant browser mic DSP (`echoCancellation/noiseSuppression/AGC: false`)
 *   because Recall already delivers clean mixed meeting audio excluding bot playback.
 * - Caps video canvas stream to 1 fps at 480x270 (<=250 kbps) so H.264 encoding never
 *   starves WebRTC Opus audio decoding.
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
    let videoTrackAttached = false;

    function cleanup() {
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

        // Recall's virtual meeting mic is already echo-free and mixed; disable
        // Chromium's software DSP so it doesn't distort or add latency.
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        });
        if (closed) {
          cleanup();
          return;
        }

        pc = new RTCPeerConnection();

        pc.ontrack = (ev) => {
          const remoteStream = ev.streams[0];
          const el = audioRef.current;
          if (!el || !remoteStream) return;
          el.srcObject = remoteStream;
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
              session?: { id?: string };
              error?: { message?: string };
            };
            const t = msg.type || "";
            if (t === "session.started") {
              setState("listening");
              setDetail("Live · Listening");
            } else if (t === "session.closed") {
              setState("ended");
              setDetail("Session ended");
              cleanup();
            } else if (t === "error") {
              setState("error");
              setDetail(msg.error?.message || "Live session error");
            } else if (t.includes("output_audio") && (t.includes("started") || t.includes("delta"))) {
              setState("speaking");
            } else if (t.includes("output_audio") && (t.includes("done") || t.includes("stopped") || t.includes("ended"))) {
              setState("listening");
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
        setDetail("Live · Listening");

        if (videoRelayWsUrl && videoTransceiver) {
          const canvas = document.createElement("canvas");
          canvas.width = CANVAS_W;
          canvas.height = CANVAS_H;
          const ctx2d = canvas.getContext("2d");
          if (ctx2d) {
            ctx2d.fillStyle = "#000000";
            ctx2d.fillRect(0, 0, canvas.width, canvas.height);
          }

          const attachTrack = async () => {
            if (videoTrackAttached || closed || !videoTransceiver) return;
            canvasStream = canvas.captureStream(1);
            const track = canvasStream.getVideoTracks()[0];
            if (track) {
              await videoTransceiver.sender.replaceTrack(track);
              // Cap video bitrate/fps so H.264 never competes with Opus audio on web_4_core.
              try {
                const params = videoTransceiver.sender.getParameters();
                if (params.encodings && params.encodings.length > 0) {
                  params.encodings[0].maxBitrate = 250_000;
                  params.encodings[0].maxFramerate = 1;
                  await videoTransceiver.sender.setParameters(params);
                }
              } catch {}
              videoTrackAttached = true;
            }
          };

          const detachTrack = async () => {
            if (!videoTrackAttached || !videoTransceiver) return;
            videoTrackAttached = false;
            setVisionLabel(null);
            try {
              await videoTransceiver.sender.replaceTrack(null);
            } catch {}
            if (canvasStream) {
              for (const t of canvasStream.getTracks()) t.stop();
              canvasStream = null;
            }
          };

          const openRelay = () => {
            if (closed) return;
            const ws = new WebSocket(videoRelayWsUrl);
            videoWs = ws;
            ws.onmessage = (ev) => {
              if (closed || !ctx2d) return;
              try {
                const msg = JSON.parse(String(ev.data)) as {
                  type?: string;
                  kind?: "webcam" | "screenshare";
                  participant?: string;
                  png?: string;
                };
                if (msg.type !== "frame" || !msg.png) return;

                const img = new Image();
                img.onload = () => {
                  if (closed) return;
                  ctx2d.fillStyle = "#000000";
                  ctx2d.fillRect(0, 0, canvas.width, canvas.height);
                  const scale = Math.min(canvas.width / img.width, canvas.height / img.height);
                  const w = img.width * scale;
                  const h = img.height * scale;
                  ctx2d.drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);

                  const label =
                    msg.kind === "screenshare"
                      ? `${msg.participant || "Participant"} · Screen`
                      : msg.participant || "Participant";
                  ctx2d.font = "600 12px sans-serif";
                  const padX = 6;
                  const textW = ctx2d.measureText(label).width;
                  ctx2d.fillStyle = "rgba(0,0,0,0.65)";
                  ctx2d.fillRect(8, 8, textW + padX * 2, 20);
                  ctx2d.fillStyle = "#ffffff";
                  ctx2d.fillText(label, 8 + padX, 22);

                  setVisionLabel(label);
                  attachTrack().catch(() => {});

                  if (videoIdleTimer) clearTimeout(videoIdleTimer);
                  videoIdleTimer = setTimeout(() => {
                    detachTrack().catch(() => {});
                  }, VIDEO_IDLE_DETACH_MS);
                };
                img.src = `data:image/png;base64,${msg.png}`;
              } catch {
                // Ignore malformed frame.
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

  const ringClass =
    state === "speaking"
      ? "ring-4 ring-emerald-400/80 scale-105"
      : state === "listening"
        ? "ring-2 ring-sky-400/60"
        : state === "error"
          ? "ring-2 ring-rose-500/70"
          : "ring-2 ring-zinc-600/60";

  const statusColor =
    state === "speaking"
      ? "text-emerald-300"
      : state === "listening"
        ? "text-sky-300"
        : state === "error"
          ? "text-rose-400"
          : "text-zinc-400";

  return (
    <main className="min-h-screen w-full bg-zinc-950 text-zinc-100 flex flex-col items-center justify-center p-8 select-none">
      <audio ref={audioRef} autoPlay playsInline />
      <div
        className={`w-36 h-36 rounded-full bg-gradient-to-br from-sky-500 via-indigo-600 to-violet-700 flex items-center justify-center shadow-2xl transition-all duration-150 ${ringClass}`}
      >
        <span className="text-5xl font-semibold tracking-tight text-white">
          {botName.slice(0, 1).toUpperCase()}
        </span>
      </div>

      <h1 className="mt-6 text-2xl font-semibold tracking-tight text-white">{botName}</h1>
      <p className="mt-1 text-sm text-zinc-400">
        {roleLabel} · GPT-Live-1.2{videoRelayWsUrl ? " · Vision" : ""}
      </p>

      <div className={`mt-4 text-sm font-medium ${statusColor}`}>
        {state === "speaking" ? "Speaking..." : detail}
      </div>

      {visionLabel && (
        <div className="mt-2 px-3 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-xs text-emerald-300">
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
          className="mt-4 px-4 py-2 rounded-md bg-sky-600 text-white text-sm font-medium"
        >
          Enable Audio
        </button>
      )}
    </main>
  );
}
