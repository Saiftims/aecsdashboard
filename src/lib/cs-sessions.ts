/** The customer sessions booked after a demo (owner, 2026-12-30): two first
 * sessions, two departmental trainings and the monthly account review. Each
 * has its own Calendly link.
 *
 * Told apart by NAME, not event-type id: Calendly's API does not list these
 * shared links, and one id has already been renamed from "Silent Witness
 * onboarding" to "Discovery & Next Steps" - an old booking keeps the name it
 * was made under. Renaming a link in Calendly means checking the rules here.
 *
 * The Calendly sync writes the list to the `cs_sessions` setting; the stage
 * moves, the weekly review and the lead count read it.
 */
import { supabaseService } from "@/lib/supabase/server";

export type CsSessionType = "attorney" | "discovery" | "case_manager" | "intake" | "review";

export const CS_SESSION_TYPES: { key: CsSessionType; label: string }[] = [
  { key: "attorney", label: "Attorney onboarding & first case" },
  { key: "discovery", label: "Discovery & next steps" },
  { key: "case_manager", label: "Case manager training" },
  { key: "intake", label: "Intake team training" },
  { key: "review", label: "Monthly account review" },
];
export const CS_SESSION_LABEL = Object.fromEntries(
  CS_SESSION_TYPES.map((t) => [t.key, t.label])) as Record<CsSessionType, string>;

/** Chris's older "Case Submission Call" link. */
const CASE_SUBMISSION_CALL = "https://api.calendly.com/event_types/6b6dbd7d-29b7-420c-bfb2-d2c139fc6385";

/** Which customer session a Calendly event is; null = a demo or anything else. */
export function csSessionType(ev: { event_type?: string; name?: string }): CsSessionType | null {
  const n = ev.name ?? "";
  const training = /\b(training|onboarding)\b/i.test(n);
  if (training && /\bcase managers?\b/i.test(n)) return "case_manager";
  if (training && /\bintake\b/i.test(n)) return "intake";
  if (/\baccount review\b/i.test(n)) return "review";
  if (/\bdiscovery\b.*\bnext steps\b/i.test(n)) return "discovery";
  if (ev.event_type === CASE_SUBMISSION_CALL || /\bonboarding\b|\bcase submission\b/i.test(n)) return "attorney";
  return null;
}

export const isFirstSession = (t: CsSessionType) => t === "attorney" || t === "discovery";
export const isTraining = (t: CsSessionType) => t === "case_manager" || t === "intake";

export interface CsSession {
  /** Calendly event URI. */
  uri: string;
  type: CsSessionType;
  email: string;
  name: string;
  companyId: string | null;
  start: string;
  end: string;
  bookedAt: string | null;
  /** `unconfirmed`: the time has passed and nothing says whether it ran. */
  status: "upcoming" | "held" | "missed" | "unconfirmed";
}

export const CS_SESSIONS_KEY = "cs_sessions";
const KEEP_MS = 400 * 86_400_000;

/** `fresh` is everything Calendly holds from `since` on, so it replaces that
 * part of the list (a cancelled booking drops out); older ones are kept. */
export function mergeSessions(old: CsSession[], fresh: CsSession[], since: string, now: Date): CsSession[] {
  const from = Date.parse(since);
  return [
    ...old.filter((s) => Date.parse(s.start) < from && now.getTime() - Date.parse(s.start) < KEEP_MS),
    ...fresh,
  ].sort((a, b) => a.start.localeCompare(b.start) || a.uri.localeCompare(b.uri));
}

/** Compared field by field: Postgres returns JSON keys in its own order. */
export function sameSessions(a: CsSession[], b: CsSession[]): boolean {
  const flat = (xs: CsSession[]) => JSON.stringify(xs.map((s) =>
    [s.uri, s.type, s.email, s.name, s.companyId, s.start, s.end, s.bookedAt, s.status]));
  return flat(a) === flat(b);
}

export async function loadCsSessions(): Promise<CsSession[]> {
  const { data, error } = await supabaseService().from("settings").select("value").eq("key", CS_SESSIONS_KEY).maybeSingle();
  if (error) throw new Error(`cs_sessions read: ${error.message}`);
  return Array.isArray(data?.value) ? data.value as CsSession[] : [];
}

/** Did this person's deal come from booking a training or a review? HubSpot's
 * Calendly integration opens a sales deal for any new person who books, and a
 * customer's case manager is not a new lead. Someone who had a deal before
 * they booked is. */
export function isCustomerStaffDeal(sessions: CsSession[], emails: string[], dealCreatedAt: string): boolean {
  const created = Date.parse(dealCreatedAt);
  return sessions.some((s) => !isFirstSession(s.type) && emails.includes(s.email) &&
    s.bookedAt !== null && Date.parse(s.bookedAt) <= created + 3_600_000);
}
