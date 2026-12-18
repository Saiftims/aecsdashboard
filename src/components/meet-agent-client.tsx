"use client";

import { useEffect, useRef, useState } from "react";

interface Props {
  token: string;
  botName: string;
  roleLabel: string;
}

type AgentState = "connecting" | "listening" | "speaking" | "ended" | "error";

/**
 * Headless bot webpage rendered inside Recall.ai's Google Meet Chromium bot
 * (`output_media.camera.kind = "webpage"`).
 *
 * 1. Requests `getUserMedia({ audio: true })`, which Recall automatically grants
 *    with the mixed meeting audio (excluding this bot's own playback).
 * 2. Opens a WebRTC PeerConnection + `oai-events` data channel to OpenAI
 *    `gpt-live-1.2` via `/api/meet-agent/session` (keeping OPENAI_API_KEY on
 *    the server).
 * 3. Plays the remote OpenAI audio track through an `<audio autoplay>` element,
 *    which Recall streams directly into Google Meet.
 * 4. Displays a clean visual tile for the bot's camera feed.
 */
export function MeetAgentClient({ token, botName, roleLabel }: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<AgentState>("connecting");
  const [detail, setDetail] = useState<string>("Joining voice session...");
  const [needsClick, setNeedsClick] = useState<boolean>(false);

  useEffect(() => {
    let closed = false;
    let pc: RTCPeerConnection | null = null;
    let micStream: MediaStream | null = null;
    let dc: RTCDataChannel | null = null;
    let analyserTimer: ReturnType<typeof setInterval> | null = null;
    let audioCtx: AudioContext | null = null;

    function cleanup() {
      if (analyserTimer) {
        clearInterval(analyserTimer);
        analyserTimer = null;
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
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

        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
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

          // Track remote audio energy so the tile pulses when the agent speaks.
          try {
            audioCtx = new AudioContext();
            const src = audioCtx.createMediaStreamSource(remoteStream);
            const analyser = audioCtx.createAnalyser();
            analyser.fftSize = 256;
            src.connect(analyser);
            const buf = new Uint8Array(analyser.frequencyBinCount);
            analyserTimer = setInterval(() => {
              analyser.getByteTimeDomainData(buf);
              let sum = 0;
              for (let i = 0; i < buf.length; i++) {
                const v = (buf[i] - 128) / 128;
                sum += v * v;
              }
              const rms = Math.sqrt(sum / buf.length);
              setState((prev) => {
                if (prev === "ended" || prev === "error") return prev;
                return rms > 0.015 ? "speaking" : "listening";
              });
            }, 120);
          } catch {
            // AudioContext energy meter is purely cosmetic; ignore if unavailable.
          }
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

        // OpenAI GPT-Live data channel must be created before createOffer().
        dc = pc.createDataChannel("oai-events");
        dc.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as { type?: string; session?: { id?: string }; error?: { message?: string } };
            if (msg.type === "session.started") {
              setState("listening");
              setDetail("Live · Listening");
            } else if (msg.type === "session.closed") {
              setState("ended");
              setDetail("Session ended");
              cleanup();
            } else if (msg.type === "error") {
              setState("error");
              setDetail(msg.error?.message || "Live session error");
            }
          } catch {
            // Ignore non-JSON frames.
          }
        };

        setDetail("Negotiating GPT-Live-1.2 session...");
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        // Wait up to 5s for ICE candidates to gather; proceed with gathered SDP on timeout.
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
  }, [token]);

  const ringClass =
    state === "speaking"
      ? "ring-4 ring-emerald-400/80 scale-105"
      : state === "listening"
        ? "ring-2 ring-sky-400/60"
        : state === "error"
          ? "ring-2 ring-rose-500/70"
          : "ring-2 ring-zinc-600/60 animate-pulse";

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
      <p className="mt-1 text-sm text-zinc-400">{roleLabel} · GPT-Live-1.2</p>

      <div className={`mt-4 text-sm font-medium ${statusColor}`}>
        {state === "speaking" ? "Speaking..." : detail}
      </div>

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
