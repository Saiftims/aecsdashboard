"use client";

import { useEffect, useRef, useState } from "react";
import { buildDelegationQuery, type TranscriptTurn } from "@/lib/meet-agent";

interface Props {
  token: string;
  botName: string;
  roleLabel: string;
  visionEnabled?: boolean;
}

type AgentState = "connecting" | "listening" | "thinking" | "speaking" | "ended" | "error";

const DELEGATION_DEBOUNCE_MS = 100;
const BRIEFING_REFRESH_MS = 5 * 60_000;
const MAX_TRANSCRIPT_TURNS = 20;

interface ExtendedRtpReceiver extends RTCRtpReceiver {
  playoutDelayHint?: number;
}

/**
 * Headless bot webpage rendered inside Recall.ai's Google Meet Chromium bot
 * (`output_media.camera.kind = "webpage"`).
 *
 * Pure audio + JSON control plane inside Recall's `web_4_core` container:
 * - ZERO browser-side video/canvas/H.264 encoding (live vision runs server-side
 *   on full-res PNG frames via `inspect_meeting_screen` inside `/api/meet-agent/delegate`).
 * - 180ms WebRTC playout/jitter buffer (`jitterBufferTarget` + `playoutDelayHint`)
 *   so scheduling blips never trigger Opus Packet Loss Concealment (slurring).
 * - Disables redundant browser mic DSP (`echoCancellation/noiseSuppression/AGC: false`,
 *   mono `channelCount: 1`) since Recall already provides a clean echo-free mix.
 * - Flat, static, zero-animation DOM to minimize software repaint CPU.
 * - Pre-warms live GTM pulse briefing on `session.started` for <0.5s instant answers,
 *   plus full-duplex `gpt-live-1.2` client delegation for deep GTM + vision queries.
 */
export function MeetAgentClient({ token, botName, roleLabel, visionEnabled }: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<AgentState>("connecting");
  const [detail, setDetail] = useState<string>("Joining voice session...");
  const [needsClick, setNeedsClick] = useState<boolean>(false);

  useEffect(() => {
    let closed = false;
    let pc: RTCPeerConnection | null = null;
    let micStream: MediaStream | null = null;
    let dc: RTCDataChannel | null = null;
    let eventSeq = 0;

    const transcriptTurns: TranscriptTurn[] = [];
    let pendingUser = "";
    let pendingAssistant = "";
    const handledDelegations = new Set<string>();
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    let briefingLoaded = false;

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

    async function handleDelegation(delegationId: string) {
      if (closed || handledDelegations.has(delegationId)) return;
      handledDelegations.add(delegationId);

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
      setDetail("Checking live data...");

      const progressTimer = setTimer(() => {
        sendEvent({
          type: "session.thinking.append",
          delegation_id: delegationId,
          content: "Still pulling the live answer from Silent Witness systems.",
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
          "I checked the live data, but didn't get a clear result — could you rephrase that?";

        sendEvent({
          type: "session.commentary.append",
          delegation_id: delegationId,
          content: commentary,
        });

        setState("listening");
        setDetail("Live · GTM Data Ready");
      } catch {
        clearTimer(progressTimer);
        if (closed) return;
        sendEvent({
          type: "session.commentary.append",
          delegation_id: delegationId,
          content: "I hit a quick snag reaching the dashboard — could you ask that again in a second?",
        });
        setState("listening");
        setDetail("Live · GTM Data Ready");
      }
    }

    function cleanup() {
      for (const id of activeTimers) clearTimeout(id);
      activeTimers.clear();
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
        {roleLabel} · Live GTM Data{visionEnabled ? " · Vision" : ""}
      </p>

      <div className={`mt-4 text-sm font-medium ${statusColor}`}>{detail}</div>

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
