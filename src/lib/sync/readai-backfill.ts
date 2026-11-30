/** Read.ai history import.
 *
 * The webhook only sees meetings recorded after it was added, and Read.ai's
 * REST API only shows a user their own reports, so each rep connects once
 * at /api/readai/connect (OAuth 2.1, authorization code + PKCE). The
 * refresh token is kept in `readai_accounts` and rotated on every use.
 *
 * `backfillAccount` walks that user's meetings newest-first, ten per page,
 * skips what is obviously internal (standups, interviews, only our own
 * emails on the attendee list), fetches the transcript for the rest and
 * hands them to the same `processMeeting` the webhook uses - so the model's
 * "is this a sales/CS call" gate, HubSpot matching and write rules are
 * identical. It stops when the time budget runs out and resumes from the
 * stored cursor on the next cron tick.
 */
import { createHash, randomBytes } from "node:crypto";
import { env } from "@/lib/env";
import { must, supabaseService } from "@/lib/supabase/server";
import {
  EXCLUDED_TITLE_RE, internalEmailSet, internalOnly, processMeeting, storeMeeting, storeSkipped, type ReadAiPayload,
} from "@/lib/sync/readai";

const AUTHORIZE_URL = "https://authn.read.ai/oauth2/auth";
const TOKEN_URL = "https://authn.read.ai/oauth2/token";
const API = "https://api.read.ai";
const SCOPE = "openid email profile offline_access meeting:read";
/** Holds state + PKCE verifier between /connect and /oauth/callback. */
export const OAUTH_COOKIE = "readai_oauth";

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function authorizeUrl(state: string, challenge: string): string {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("client_id", env.readaiClientId());
  u.searchParams.set("redirect_uri", env.readaiRedirectUri());
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", SCOPE);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

interface TokenResponse { access_token: string; refresh_token?: string; expires_in?: number; id_token?: string; scope?: string }

async function tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
  const basic = Buffer.from(`${env.readaiClientId()}:${env.readaiClientSecret()}`).toString("base64");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`read.ai token -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json() as Promise<TokenResponse>;
}

export const exchangeCode = (code: string, verifier: string) =>
  tokenRequest({ grant_type: "authorization_code", code, redirect_uri: env.readaiRedirectUri(), code_verifier: verifier });

/** Email/name from the id_token (a JWT; the signature was already checked
 * by the token endpoint we fetched it from over TLS). */
export function identityFromIdToken(idToken: string | undefined): { email: string | null; name: string | null } {
  try {
    const payload = JSON.parse(Buffer.from((idToken ?? "").split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    return { email: typeof payload.email === "string" ? payload.email.toLowerCase() : null, name: typeof payload.name === "string" ? payload.name : null };
  } catch {
    return { email: null, name: null };
  }
}

async function userinfo(accessToken: string): Promise<{ email: string | null; name: string | null }> {
  const res = await fetch("https://authn.read.ai/userinfo", { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res?.ok) return { email: null, name: null };
  const d = await res.json() as Record<string, unknown>;
  return { email: typeof d.email === "string" ? d.email.toLowerCase() : null, name: typeof d.name === "string" ? d.name : null };
}

const CONNECTABLE_DOMAIN = "silentwitness.ai";
export const isConnectableEmail = (email: string) => email.trim().toLowerCase().endsWith(`@${CONNECTABLE_DOMAIN}`);

type Sb = ReturnType<typeof supabaseService>;
interface Account {
  email: string; name: string | null; refresh_token: string; access_token: string | null; access_expires_at: string | null;
  backfill_cursor: string | null; backfill_done: boolean; backfill_seen: number;
}

/** Finish the OAuth dance: store the tokens under the Read.ai user's email. */
export async function connectAccount(code: string, verifier: string): Promise<{ email: string; name: string | null }> {
  const t = await exchangeCode(code, verifier);
  if (!t.refresh_token) throw new Error("read.ai did not return a refresh token (offline_access scope missing?)");
  let who = identityFromIdToken(t.id_token);
  if (!who.email) who = await userinfo(t.access_token);
  if (!who.email) throw new Error("could not determine the Read.ai account email");
  // The connect link gets passed around in chat; only our own people's
  // Read.ai accounts may be attached with it.
  if (!isConnectableEmail(who.email)) throw new Error(`Only ${CONNECTABLE_DOMAIN} Read.ai accounts can be connected - you are signed in to Read.ai as ${who.email}. Sign out of Read.ai, sign in with your work address and open the link again.`);
  const sb = supabaseService();
  await must("readai_accounts upsert", sb.from("readai_accounts").upsert({
    email: who.email, name: who.name, refresh_token: t.refresh_token, access_token: t.access_token,
    access_expires_at: new Date(Date.now() + ((t.expires_in ?? 600) - 30) * 1000).toISOString(),
    connected_at: new Date().toISOString(), error: null,
    // A reconnect restarts the walk so anything recorded since is picked up.
    backfill_cursor: null, backfill_done: false,
  }, { onConflict: "email" }));
  return { email: who.email, name: who.name };
}

/** A usable access token, refreshing (and persisting the rotated refresh
 * token) when the stored one has under a minute left. */
async function accessTokenFor(sb: Sb, a: Account): Promise<string> {
  const ttl = a.access_expires_at ? Date.parse(a.access_expires_at) - Date.now() : -1;
  if (a.access_token && ttl > 60_000) return a.access_token;
  const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: a.refresh_token });
  a.access_token = t.access_token;
  a.access_expires_at = new Date(Date.now() + ((t.expires_in ?? 600) - 30) * 1000).toISOString();
  if (t.refresh_token) a.refresh_token = t.refresh_token;
  await must("readai_accounts token", sb.from("readai_accounts").update({
    access_token: a.access_token, access_expires_at: a.access_expires_at, refresh_token: a.refresh_token, error: null,
  }).eq("email", a.email));
  return a.access_token;
}

// ---------------------------------------------------------------------------
// REST API
// ---------------------------------------------------------------------------
interface ApiParticipant { name?: string; email?: string; invited?: boolean; attended?: boolean }
export interface ApiMeeting {
  id: string; title?: string; start_time_ms?: number; end_time_ms?: number | null; platform?: string; report_url?: string;
  participants?: ApiParticipant[]; owner?: { name?: string; email?: string };
  summary?: string | { text?: string } | null;
  action_items?: unknown; key_questions?: unknown; topics?: unknown;
  chapter_summaries?: { title?: string; description?: string }[] | null;
  transcript?: { turns?: { speaker?: { name?: string }; text?: string; start_time_ms?: number }[]; text?: string } | null;
}

async function api<T>(token: string, path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
    if (res.status === 429 || (res.status >= 500 && attempt < 2)) {
      await new Promise((r) => setTimeout(r, res.status === 429 ? 15_000 : 3_000));
      if (attempt < 3) continue;
    }
    if (!res.ok) throw new Error(`read.ai ${path.split("?")[0]} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json() as Promise<T>;
  }
}

export const listMeetings = (token: string, cursor: string | null) =>
  api<{ data: ApiMeeting[]; has_more: boolean }>(token, `/v1/meetings?limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);

export const getMeeting = (token: string, id: string) =>
  api<ApiMeeting>(token, `/v1/meetings/${encodeURIComponent(id)}?expand[]=summary&expand[]=action_items&expand[]=transcript&expand[]=chapter_summaries`);

const textItems = (v: unknown): { text: string }[] => {
  if (!Array.isArray(v)) return [];
  return v.map((i) => typeof i === "string" ? i : (i as Record<string, unknown>)?.text ?? (i as Record<string, unknown>)?.description ?? (i as Record<string, unknown>)?.title)
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((text) => ({ text }));
};

/** Reshape an API meeting into the webhook payload shape `processMeeting`
 * expects, so one code path serves live and historical calls. */
export function meetingToPayload(m: ApiMeeting): ReadAiPayload {
  const iso = (ms: number | null | undefined) => typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : undefined;
  const participants = (m.participants ?? []).filter((p) => p.attended !== false).map((p) => ({ name: p.name ?? null, email: p.email ?? null }));
  const summary = typeof m.summary === "string" ? m.summary : m.summary?.text;
  return {
    session_id: m.id, request_id: `backfill:${m.id}`, trigger: "meeting_end", title: m.title,
    start_time: iso(m.start_time_ms), end_time: iso(m.end_time_ms), platform: m.platform, report_url: m.report_url,
    participants, owner: m.owner ? { name: m.owner.name ?? null, email: m.owner.email ?? null } : undefined,
    summary, action_items: textItems(m.action_items), key_questions: textItems(m.key_questions), topics: textItems(m.topics),
    chapter_summaries: m.chapter_summaries ?? undefined,
    transcript: { speaker_blocks: (m.transcript?.turns ?? []).map((t) => ({ speaker: { name: t.speaker?.name }, words: t.text, start_time: iso(t.start_time_ms) })) },
  };
}

// ---------------------------------------------------------------------------
// Walk
// ---------------------------------------------------------------------------
export interface BackfillStats {
  email: string; listed: number; already: number; filtered: number; processed: number; synced: number; skipped: number; failed: number;
  /** Ended, but Read.ai has no transcript for it yet: left for the next run. */
  pending: number;
  fields_new: number; done: boolean; errors: string[];
}

const HOUR_MS = 3_600_000;
/** A call read within this long of ending is LIVE: stored as `poll`, so it
 * posts to Slack like a webhook delivery. Older ones are history. */
export const LIVE_WINDOW_HOURS = 48;
/** How long after a call ends Read.ai is given to produce its transcript
 * before an empty report is taken to mean there never will be one. */
export const REPORT_GRACE_HOURS = 3;

export function importSource(endMs: number | null | undefined, now: number): "poll" | "backfill" {
  return typeof endMs === "number" && now - endMs < LIVE_WINDOW_HOURS * HOUR_MS ? "poll" : "backfill";
}

/** True for a call that has ended but whose transcript Read.ai is still
 * writing. Storing it as "no transcript" would be permanent - a stored
 * meeting is never fetched again - so it is left alone until the next run. */
export function reportPending(p: ReadAiPayload, endMs: number | null | undefined, now: number): boolean {
  if (p.transcript?.speaker_blocks?.length) return false;
  return typeof endMs === "number" && now - endMs < REPORT_GRACE_HOURS * HOUR_MS;
}

/** One listed meeting we have not stored yet: filter it, or fetch its
 * transcript and run it through `processMeeting`. Shared by the history
 * walk and the poll so both judge a meeting identically. */
async function importOne(sb: Sb, a: Account, m: ApiMeeting, internal: Set<string>, s: BackfillStats, live: boolean): Promise<void> {
  if (!m.end_time_ms) { s.filtered++; return; }  // still running
  const now = Date.now();
  const source = live ? importSource(m.end_time_ms, now) : "backfill";
  const stub = meetingToPayload(m);
  if (m.title && EXCLUDED_TITLE_RE.test(m.title)) { await storeSkipped(stub, `title filter: ${m.title}`, source); s.filtered++; return; }
  if (internalOnly(stub.participants, internal)) { await storeSkipped(stub, "internal attendees only", source); s.filtered++; return; }
  try {
    const full = meetingToPayload(await getMeeting(await accessTokenFor(sb, a), m.id));
    if (reportPending(full, m.end_time_ms, now)) { s.pending++; return; }
    // Some reports hold no transcript at all (restricted access, failed
    // recording). Nothing to read, so do not spend a model call.
    if (!full.transcript?.speaker_blocks?.length && !full.summary) { await storeSkipped(full, "no transcript available in Read.ai", source); s.filtered++; return; }
    await storeMeeting(full, source);
    s.processed++;
    const r = await processMeeting(m.id);
    if (r.status === "synced") { s.synced++; s.fields_new += Number(r.fields_new ?? 0); } else s.skipped++;
  } catch (e) {
    s.processed++; s.failed++;
    s.errors.push(`${m.id} ${m.title ?? ""}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
}

async function knownSessionIds(sb: Sb, ids: string[]): Promise<Set<string>> {
  const { data } = await sb.from("readai_meetings").select("session_id").in("session_id", ids);
  return new Set(((data ?? []) as { session_id: string }[]).map((k) => k.session_id));
}

/** Import one account's history. `max` caps meetings sent to the model
 * this run; `deadline` (epoch ms) stops the walk early so a cron tick never
 * outlives its function. Progress is saved per page. */
export async function backfillAccount(email: string, opts: { max?: number; deadline?: number } = {}): Promise<BackfillStats> {
  const sb = supabaseService();
  const max = opts.max ?? 5;
  const deadline = opts.deadline ?? Date.now() + 240_000;
  const { data } = await must("readai_accounts read", sb.from("readai_accounts").select("*").eq("email", email).single());
  const a = data as Account;
  const s: BackfillStats = { email, listed: 0, already: 0, filtered: 0, processed: 0, synced: 0, skipped: 0, failed: 0, pending: 0, fields_new: 0, done: a.backfill_done, errors: [] };
  if (a.backfill_done) return s;

  const internal = await internalEmailSet();
  let cursor = a.backfill_cursor;
  try {
    while (s.processed < max && Date.now() < deadline) {
      const token = await accessTokenFor(sb, a);
      const page = await listMeetings(token, cursor);
      if (!page.data.length) { s.done = true; break; }
      s.listed += page.data.length;

      const knownIds = await knownSessionIds(sb, page.data.map((m) => m.id));

      let stoppedEarly = false;
      for (const m of page.data) {
        if (s.processed >= max || Date.now() >= deadline) { stoppedEarly = true; break; }
        if (knownIds.has(m.id)) { s.already++; continue; }
        await importOne(sb, a, m, internal, s, false);
      }

      if (stoppedEarly) {
        // Mid-page stop: Read.ai pages by id, so the same page is re-listed
        // next run and the meetings already stored are skipped cheaply.
        await sb.from("readai_accounts").update({ last_backfill_at: new Date().toISOString() }).eq("email", email);
        break;
      }
      // Whole page walked: move the saved cursor past it.
      cursor = page.data[page.data.length - 1].id;
      a.backfill_seen += page.data.length;
      if (!page.has_more) s.done = true;
      await sb.from("readai_accounts").update({ backfill_cursor: cursor, backfill_seen: a.backfill_seen, backfill_done: s.done, last_backfill_at: new Date().toISOString() }).eq("email", email);
      if (s.done) break;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    s.errors.push(msg.slice(0, 300));
    await sb.from("readai_accounts").update({ error: msg.slice(0, 500), last_backfill_at: new Date().toISOString() }).eq("email", email);
  }
  return s;
}

/** How many pages (ten meetings each, newest first) one poll reads at most. */
const POLL_MAX_PAGES = 3;

/** Read a connected account's NEWEST meetings and import the ones we have
 * not seen. This is what makes the connect link the only thing a rep has to
 * do (owner, 2026-11-30: "i want to send him a link to authenticate"):
 * until then a rep's calls only arrived if they also added a webhook in
 * Read.ai, or if a colleague with one was on the call - Alex's solo calls
 * had been missed since 12 Nov for exactly that reason.
 *
 * Walks from the top and stops at the first page that held nothing new, so
 * a quiet tick costs one list request. Only for accounts whose history walk
 * has finished; that walk starts from the newest meeting itself. A call
 * whose transcript is not ready is left for the next tick. */
export async function pollAccount(email: string, opts: { max?: number; deadline?: number } = {}): Promise<BackfillStats & { newest: string | null }> {
  const sb = supabaseService();
  const max = opts.max ?? 3;
  const deadline = opts.deadline ?? Date.now() + 60_000;
  const { data } = await must("readai_accounts read", sb.from("readai_accounts").select("*").eq("email", email).single());
  const a = data as Account;
  const s = { email, listed: 0, already: 0, filtered: 0, processed: 0, synced: 0, skipped: 0, failed: 0, pending: 0, fields_new: 0, done: a.backfill_done, errors: [] as string[], newest: null as string | null };
  if (!a.backfill_done) return s;

  try {
    const internal = await internalEmailSet();
    let cursor: string | null = null;
    let newestMs = 0;
    for (let pageNo = 0; pageNo < POLL_MAX_PAGES; pageNo++) {
      if (s.processed >= max || Date.now() >= deadline) break;
      const page = await listMeetings(await accessTokenFor(sb, a), cursor);
      if (!page.data.length) break;
      s.listed += page.data.length;
      for (const m of page.data) newestMs = Math.max(newestMs, m.start_time_ms ?? 0);
      const knownIds = await knownSessionIds(sb, page.data.map((m) => m.id));
      let fresh = 0;
      let stoppedEarly = false;
      for (const m of page.data) {
        if (knownIds.has(m.id)) { s.already++; continue; }
        if (s.processed >= max || Date.now() >= deadline) { stoppedEarly = true; break; }
        fresh++;
        await importOne(sb, a, m, internal, s, true);
      }
      if (stoppedEarly || !fresh || !page.has_more) break;
      cursor = page.data[page.data.length - 1].id;
    }
    s.newest = newestMs ? new Date(newestMs).toISOString() : null;
    await must("readai_accounts poll", sb.from("readai_accounts").update({ last_poll_at: new Date().toISOString(), error: null }).eq("email", email));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    s.errors.push(msg.slice(0, 300));
    await sb.from("readai_accounts").update({ error: msg.slice(0, 500) }).eq("email", email);
  }
  return s;
}

/** Cron: poll every connected account whose history has been walked. */
export async function pollConnected(opts: { maxPerAccount?: number; deadline?: number } = {}): Promise<Record<string, unknown>> {
  const sb = supabaseService();
  const { data } = await must("readai_accounts connected", sb.from("readai_accounts").select("email").eq("backfill_done", true));
  const accounts = ((data ?? []) as { email: string }[]).map((a) => a.email);
  const out: Record<string, unknown> = { accounts: accounts.length };
  for (const email of accounts) {
    if (opts.deadline && Date.now() >= opts.deadline) { out[email] = "skipped: out of time"; continue; }
    const r = await pollAccount(email, { max: opts.maxPerAccount ?? 3, deadline: opts.deadline });
    // Keep the run's stats small: only what moved, plus the newest meeting
    // listed (which is how to tell the listing really is newest-first).
    out[email] = { listed: r.listed, already: r.already, filtered: r.filtered, pending: r.pending, synced: r.synced, skipped: r.skipped, failed: r.failed, newest: r.newest, ...(r.errors.length ? { errors: r.errors } : {}) };
  }
  return out;
}

/** Cron: advance every connected account that still has history to walk. */
export async function backfillPending(opts: { maxPerAccount?: number; deadline?: number } = {}): Promise<Record<string, unknown>> {
  const sb = supabaseService();
  const { data } = await must("readai_accounts pending", sb.from("readai_accounts").select("email").eq("backfill_done", false));
  const accounts = ((data ?? []) as { email: string }[]).map((a) => a.email);
  const out: Record<string, unknown> = { accounts: accounts.length };
  for (const email of accounts) {
    out[email] = await backfillAccount(email, { max: opts.maxPerAccount ?? 4, deadline: opts.deadline });
  }
  return out;
}
