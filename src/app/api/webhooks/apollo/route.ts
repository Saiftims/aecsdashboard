import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { must, supabaseService } from "@/lib/supabase/server";

export const maxDuration = 60;

type ApolloPerson = { id?: string; status?: string; phone_numbers?: unknown };
type Row = { person_id: string; status: string | null; phone_numbers: unknown[]; payload: Record<string, unknown> | null; received_at: string };

const same = (a: string | null, b: string) => Boolean(a) && a!.length === b.length && timingSafeEqual(Buffer.from(a!), Buffer.from(b));

/** Apollo phone-number deliveries.
 *
 * Apollo never returns a revealed phone number in the response to
 * `people/bulk_match`; it posts it, minutes later, to the `webhook_url` the
 * request named. This stores each delivery in `apollo_phone_reveals` (one row
 * per Apollo person id, latest delivery wins) for the pull script to read
 * back. Nothing else reads the table and nothing here writes to HubSpot.
 *
 * The URL carries `?key=` equal to APOLLO_WEBHOOK_KEY; with the key unset the
 * endpoint refuses everything. A delivery in a shape this does not recognise
 * is kept whole under a `raw:` id rather than dropped - the number was paid
 * for. */
export async function POST(req: NextRequest) {
  const key = env.apolloWebhookKey();
  if (!key || !same(req.nextUrl.searchParams.get("key"), key)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  const people: ApolloPerson[] = Array.isArray(body.people) ? body.people : Array.isArray(body.matches) ? body.matches : body.person ? [body.person as ApolloPerson] : [];
  const at = new Date().toISOString();
  const rows: Row[] = people
    .filter((p) => p && typeof p.id === "string" && p.id)
    .map((p) => ({ person_id: p.id!, status: typeof p.status === "string" ? p.status : null, phone_numbers: Array.isArray(p.phone_numbers) ? p.phone_numbers : [], payload: null, received_at: at }));
  // One delivery can name a person twice; an upsert may not touch a row twice.
  const unique = [...new Map(rows.map((r) => [r.person_id, r])).values()];
  const toStore: Row[] = unique.length ? unique : [{ person_id: `raw:${at}:${Math.random().toString(36).slice(2, 8)}`, status: "unrecognised", phone_numbers: [], payload: body, received_at: at }];

  await must("apollo phone reveals upsert", supabaseService().from("apollo_phone_reveals").upsert(toStore, { onConflict: "person_id" }));
  return NextResponse.json({ stored: unique.length, raw: unique.length ? 0 : 1 });
}
