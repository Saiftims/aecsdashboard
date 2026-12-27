/** "Demo booked" posts for #sales (owner, 2026-12-27). Pure; the Calendly sync
 * gathers the bookings and sends the result. Hiring interviews and onboarding
 * calls never reach this file. */
import type { SlackMessagePayload } from "@/lib/slack/client";

export interface NewBooking {
  /** Calendly event URI: a re-booking is a new event, so it is announced again. */
  uri: string;
  email: string;
  name: string;
  start: Date;
  bookedAt: Date;
  hosts: string[];
  rescheduled: boolean;
}

export interface BookingDeal {
  id: string; name: string | null; company: string | null; phone: string | null;
  source: string | null; ad: string | null;
}

/** Older bookings are never announced, so the first run posts no backlog. */
export const ANNOUNCE_WITHIN_HOURS = 24;
/** HubSpot makes the deal a few minutes after the booking; wait this long for
 * it so the post can link to it, then post without. */
export const WAIT_FOR_DEAL_MIN = 15;

export const bookingKey = (b: { uri: string; email: string }) => `${b.uri.split("/").pop()}|${b.email}`;

export function bookingsToAnnounce(
  bookings: NewBooking[], announced: Record<string, string>, hasDeal: (email: string) => boolean, now: Date,
): NewBooking[] {
  const seen = new Set<string>();
  return bookings.filter((b) => {
    const key = bookingKey(b);
    const age = now.getTime() - b.bookedAt.getTime();
    if (seen.has(key) || announced[key] || b.email.endsWith("@silentwitness.ai")) return false;
    if (!(age <= ANNOUNCE_WITHIN_HOURS * 3_600_000)) return false;
    if (!hasDeal(b.email) && age < WAIT_FOR_DEAL_MIN * 60_000) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.bookedAt.getTime() - b.bookedAt.getTime());
}

/** Drop keys old enough that the booking can no longer be announced anyway. */
export function pruneAnnounced(announced: Record<string, string>, now: Date): Record<string, string> {
  return Object.fromEntries(Object.entries(announced).filter(([, at]) => now.getTime() - Date.parse(at) < 7 * 86_400_000));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function demoBookedMessage(b: NewBooking, deal: BookingDeal | null, portalId: string): SlackMessagePayload {
  const when = b.start.toLocaleString("en-US", {
    timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  const who = b.name || b.email;
  const title = deal?.name || who;
  const link = deal ? `<https://app-eu1.hubspot.com/contacts/${portalId}/record/0-3/${deal.id}|${esc(title)}>` : esc(title);
  const label = b.rescheduled ? "Demo rescheduled" : "Demo booked";
  const lines = [
    `*When:* ${when} PT${b.hosts.length ? ` with ${esc(b.hosts.join(", "))}` : ""}`,
    `*Contact:* ${esc(who)}  (${[b.email, deal?.phone].filter(Boolean).map((s) => esc(s!)).join(" · ")})`,
    deal?.company ? `*Company:* ${esc(deal.company)}` : "",
    deal?.source ? `*Source:* ${esc(deal.source.replace(/_/g, " "))}${deal.ad ? ` · ${esc(deal.ad)}` : ""}` : "",
    deal ? "" : "_No HubSpot deal found for this person yet_",
  ].filter(Boolean);
  return {
    text: `:calendar: ${label}: ${title} - ${when} PT`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `:calendar: *${label}*\n*${link}*` } },
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
    ],
  };
}
