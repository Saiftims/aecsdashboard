"use client";

import { clsx } from "clsx";
import {
  ArrowUp, Loader2, Maximize2, MessageSquare, Minimize2, RotateCcw, Sparkles, X,
} from "lucide-react";
import Link from "next/link";
import {
  Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode,
} from "react";
import { usePageChatContext } from "@/components/chat-context";
import { suggestedPromptsForContext } from "@/lib/chat-context";

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolsUsed?: string[];
  error?: boolean;
}

const STORAGE_KEY = "sw_gtm_chat_history_v1";

const TOOL_LABELS: Record<string, string> = {
  get_cs_portfolio: "CS portfolio",
  get_gtm_dashboard: "GTM dashboard",
  search_crm: "HubSpot search",
  get_firm_dossier: "Firm 360° dossier",
  search_calls_and_questions: "Read.ai & SMS",
  get_customer_behavior: "Stripe & cases",
  get_pipeline_and_tasks: "Pipeline & tasks",
  get_daily_call_prep: "Call prep",
  get_missed_opportunities: "Missed opportunities",
  web_search: "Web search",
};

function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name.replace(/_/g, " ");
}

/** Render inline Markdown (`**bold**`, `*italic*`, `` `code` ``, `[label](url)`). */
function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`|\*([^*]+)\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[2] && m[3]) {
      const href = m[3];
      const isInternal = href.startsWith("/");
      nodes.push(
        isInternal ? (
          <Link
            key={`l-${key++}`}
            href={href}
            className="font-medium text-blue-600 underline decoration-blue-300 underline-offset-2 hover:text-blue-800 dark:text-blue-400 dark:decoration-blue-700 dark:hover:text-blue-300"
          >
            {m[2]}
          </Link>
        ) : (
          <a
            key={`a-${key++}`}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-blue-600 underline decoration-blue-300 underline-offset-2 hover:text-blue-800 dark:text-blue-400 dark:decoration-blue-700 dark:hover:text-blue-300"
          >
            {m[2]}
          </a>
        ),
      );
    } else if (m[4]) {
      nodes.push(<strong key={`b-${key++}`} className="font-semibold text-zinc-900 dark:text-zinc-50">{m[4]}</strong>);
    } else if (m[5]) {
      nodes.push(
        <code
          key={`c-${key++}`}
          className="rounded bg-zinc-200/70 px-1 py-0.5 font-mono text-[11px] text-zinc-800 dark:bg-zinc-700/70 dark:text-zinc-100"
        >
          {m[5]}
        </code>,
      );
    } else if (m[6]) {
      nodes.push(<em key={`i-${key++}`}>{m[6]}</em>);
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** Lightweight safe Markdown block renderer for assistant messages. */
function MarkdownMessage({ content }: { content: string }) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let bKey = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Heading (# / ## / ###)
    const hMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (hMatch) {
      blocks.push(
        <div key={`h-${bKey++}`} className="mt-2 mb-1 text-xs font-semibold text-zinc-900 first:mt-0 dark:text-zinc-50">
          {renderInline(hMatch[1])}
        </div>,
      );
      i += 1;
      continue;
    }

    // Unordered list (- / * / •)
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${bKey++}`} className="my-1.5 list-disc space-y-1 pl-4">
          {items.map((it, idx) => (
            <li key={idx} className="leading-relaxed">{renderInline(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list (1. / 2.)
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${bKey++}`} className="my-1.5 list-decimal space-y-1 pl-4">
          {items.map((it, idx) => (
            <li key={idx} className="leading-relaxed">{renderInline(it)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`p-${bKey++}`} className="my-1.5 leading-relaxed first:mt-0 last:mb-0">
        {para.map((pl, idx) => (
          <Fragment key={idx}>
            {idx > 0 ? <br /> : null}
            {renderInline(pl)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="space-y-1 text-[13px]">{blocks}</div>;
}

export function ChatWidget({ userName }: { userName?: string }) {
  const pageContext = usePageChatContext();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Restore session conversation across route navigation (e.g. /cs -> /firms/[id])
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as ChatMsg[];
        if (Array.isArray(parsed)) setMessages(parsed.slice(-20));
      }
    } catch {
      // ignore storage errors
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-20)));
    } catch {
      // ignore storage errors
    }
  }, [messages, hydrated]);

  // Auto-scroll when new messages arrive or panel opens
  useEffect(() => {
    if (!open) return;
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, loading, open]);

  // Focus input when opened
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  // Escape closes widget
  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const prompts = useMemo(() => suggestedPromptsForContext(pageContext), [pageContext]);

  const sendMessage = async (textOverride?: string) => {
    const text = (textOverride ?? input).trim();
    if (!text || loading) return;

    const userMsg: ChatMsg = { id: `u-${Date.now()}`, role: "user", content: text };
    const priorHistory = messages
      .filter((m) => !m.error)
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }));

    setMessages((prev) => [...prev, userMsg]);
    if (!textOverride) setInput("");
    setLoading(true);
    setOpen(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: text,
          history: priorHistory,
          pageContext,
        }),
      });
      const data = (await res.json()) as {
        reply?: string;
        toolsUsed?: string[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: data.reply || "I checked the data but didn't get a response back.",
          toolsUsed: data.toolsUsed ?? [],
        },
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: "assistant",
          content: `Couldn't complete that request: ${msg}`,
          error: true,
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  const clearChat = () => {
    setMessages([]);
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  };

  const contextBadge = pageContext.badgeLabel || pageContext.pageTitle;
  const firstName = userName?.split(/\s+/)[0];

  return (
    <div
      className={clsx(
        "pointer-events-none fixed right-4 bottom-4 z-40 flex flex-col items-end gap-2.5 sm:right-5 sm:bottom-5",
        expanded ? "w-[min(560px,calc(100vw-24px))]" : "w-[min(410px,calc(100vw-24px))]",
      )}
    >
      {open ? (
        <section
          role="dialog"
          aria-label="GTM AI Assistant"
          className={clsx(
            "pointer-events-auto flex w-full flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl shadow-zinc-950/15 dark:border-zinc-700 dark:bg-zinc-900 dark:shadow-black/50",
            expanded ? "max-h-[min(720px,82vh)]" : "max-h-[min(580px,74vh)]",
          )}
        >
          {/* Header */}
          <header className="flex items-start justify-between gap-2 border-b border-zinc-100 bg-white px-3.5 py-3 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <Sparkles className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                <h2 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  GTM Assistant
                </h2>
              </div>
              <div className="mt-1 flex items-center gap-1.5">
                <span className="inline-flex max-w-full items-center gap-1 truncate rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:bg-blue-950/70 dark:text-blue-300">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500" />
                  <span className="truncate">{contextBadge}</span>
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {messages.length > 0 ? (
                <button
                  type="button"
                  onClick={clearChat}
                  title="Clear conversation"
                  aria-label="Clear conversation"
                  className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                title={expanded ? "Compact size" : "Expand size"}
                aria-label={expanded ? "Compact size" : "Expand size"}
                className="hidden rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 sm:inline-flex dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                title="Close assistant"
                aria-label="Close assistant"
                className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>

          {/* Messages */}
          <div
            ref={logRef}
            className="min-h-[140px] flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3"
          >
            {messages.length === 0 ? (
              <div className="space-y-3">
                <div className="rounded-xl bg-zinc-50 p-3 text-[13px] leading-relaxed text-zinc-700 dark:bg-zinc-800/70 dark:text-zinc-300">
                  <p>
                    {firstName ? `Hi ${firstName} — ` : ""}I have live read access to HubSpot notes, Read.ai meetings &amp; transcripts, Quo calls/SMS, Stripe plans, cases, and this{" "}
                    <span className="font-medium text-zinc-900 dark:text-zinc-100">
                      {pageContext.pageTitle}
                    </span>{" "}
                    view. Ask about any account, last meeting, notes, renewal, or metric.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <div className="px-0.5 text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
                    Suggested for {pageContext.pageTitle}
                  </div>
                  {prompts.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      disabled={loading}
                      onClick={() => void sendMessage(p.prompt)}
                      className="block w-full rounded-xl border border-zinc-200 bg-white px-3 py-2 text-left text-xs font-medium text-zinc-700 transition hover:border-blue-300 hover:bg-blue-50/60 hover:text-blue-800 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-blue-700 dark:hover:bg-blue-950/40 dark:hover:text-blue-200"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={clsx(
                    "flex flex-col",
                    m.role === "user" ? "items-end" : "items-start",
                  )}
                >
                  <div
                    className={clsx(
                      "rounded-2xl px-3 py-2.5",
                      m.role === "user"
                        ? "max-w-[88%] bg-zinc-900 text-[13px] leading-relaxed text-white dark:bg-blue-600 dark:text-white"
                        : m.error
                          ? "w-full border border-red-200 bg-red-50 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
                          : "w-full bg-zinc-50 text-zinc-800 dark:bg-zinc-800/80 dark:text-zinc-200",
                    )}
                  >
                    {m.role === "user" ? (
                      <div className="whitespace-pre-wrap">{m.content}</div>
                    ) : (
                      <MarkdownMessage content={m.content} />
                    )}
                  </div>
                  {m.role === "assistant" && m.toolsUsed && m.toolsUsed.length > 0 ? (
                    <div className="mt-1 flex flex-wrap gap-1 px-1">
                      {m.toolsUsed.map((t) => (
                        <span
                          key={t}
                          className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                        >
                          {toolLabel(t)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))
            )}

            {loading ? (
              <div className="flex items-center gap-2 rounded-2xl bg-zinc-50 px-3 py-2.5 text-xs text-zinc-500 dark:bg-zinc-800/80 dark:text-zinc-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600 dark:text-blue-400" />
                <span>Checking live CRM, meetings &amp; notes…</span>
              </div>
            ) : null}
          </div>

          {/* Input composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
            className="border-t border-zinc-100 bg-white p-2.5 dark:border-zinc-800 dark:bg-zinc-900"
          >
            <div className="flex items-end gap-2 rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 focus-within:border-blue-500 focus-within:bg-white focus-within:ring-2 focus-within:ring-blue-500/15 dark:border-zinc-700 dark:bg-zinc-800/60 dark:focus-within:border-blue-500 dark:focus-within:bg-zinc-900">
              <textarea
                ref={inputRef}
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={loading}
                placeholder={
                  pageContext.firm
                    ? `Ask about ${pageContext.firm.name}…`
                    : `Ask about accounts, meetings, notes…`
                }
                className="max-h-28 min-h-[32px] flex-1 resize-none bg-transparent py-1 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:outline-none disabled:opacity-60 dark:text-zinc-100 dark:placeholder:text-zinc-500"
              />
              <button
                type="submit"
                disabled={loading || !input.trim()}
                aria-label="Send message"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-white transition hover:bg-zinc-700 disabled:opacity-40 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </div>
          </form>
        </section>
      ) : null}

      {/* Floating pill launcher */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={open ? "Hide GTM Assistant" : "Open GTM Assistant"}
        className="pointer-events-auto inline-flex min-h-[44px] items-center gap-2 rounded-full bg-zinc-900 px-4 py-2.5 text-sm font-medium text-white shadow-lg shadow-zinc-950/25 transition hover:bg-zinc-800 active:scale-[0.98] dark:bg-blue-600 dark:shadow-black/40 dark:hover:bg-blue-500"
      >
        <MessageSquare className="h-4 w-4" />
        <span>{open ? "Hide" : "Ask"}</span>
      </button>
    </div>
  );
}
