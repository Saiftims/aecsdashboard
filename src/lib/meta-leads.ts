/** The marketing team's Meta lead sheet: tab 1 holds ad-form fills, the
 * "Calendly" tab holds people who booked straight onto the calendar from an ad.
 * It is the only record of which HubSpot deals came from paid social, since
 * `sw_lead_source` is stamped by hand and missing on most older deals. */
const SHEET_ID = process.env.META_LEADS_SHEET_ID ?? "1gR7fl8X5bditzRafuMgDKocEQhHcbPw1Wn63KTHEigo";
const FORM_GID = "0";
const BOOKING_GID = "1980897641";

export type MetaLeadIndex = {
  formEmails: Set<string>;
  formNames: Set<string>;
  bookingEmails: Set<string>;
  bookingNames: Set<string>;
};

export const normName = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z]/g, "");

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function colCI(header: string[], name: string): number {
  const target = name.trim().toLowerCase();
  return header.findIndex((h) => h.trim().toLowerCase() === target);
}

async function loadTab(gid: string, emailCol: string, nameCol: string) {
  const emails = new Set<string>();
  const names = new Set<string>();
  const res = await fetch(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${gid}`, {
    next: { revalidate: 300 },
  });
  if (!res.ok) throw new Error(`meta sheet tab ${gid}: HTTP ${res.status}`);
  const [header, ...rows] = parseCsv(await res.text());
  const e = colCI(header, emailCol);
  const n = colCI(header, nameCol);
  for (const r of rows) {
    const email = e >= 0 ? (r[e] ?? "").trim().toLowerCase() : "";
    if (email) emails.add(email);
    const name = n >= 0 ? normName(r[n]) : "";
    if (name) names.add(name);
  }
  return { emails, names };
}

/** Null when the sheet cannot be read, so the chart falls back to one series
 * instead of reporting every lead as non-Meta. */
export async function loadMetaLeadIndex(): Promise<MetaLeadIndex | null> {
  try {
    const [form, booking] = await Promise.all([
      loadTab(FORM_GID, "Email", "Name"),
      loadTab(BOOKING_GID, "Invitee email", "Invitee name"),
    ]);
    return { formEmails: form.emails, formNames: form.names, bookingEmails: booking.emails, bookingNames: booking.names };
  } catch (err) {
    console.error("loadMetaLeadIndex", err);
    return null;
  }
}

export interface MetaSheetRow {
  tab: "form" | "booking";
  name: string;
  email: string;
  phone?: string;
  company?: string;
  firmType?: string;
  adName?: string;
  adSetName?: string;
  formName?: string;
  platform?: string;
  /** ISO timestamp, or null when the row's date cannot be read. */
  at: string | null;
}

/** Convert a Pacific-time wall clock timestamp to UTC ISO. */
function pacificWallToIso(naiveUtcMs: number): string {
  const asLa = new Date(new Date(naiveUtcMs).toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const asUtc = new Date(new Date(naiveUtcMs).toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(naiveUtcMs + (asUtc.getTime() - asLa.getTime())).toISOString();
}

/** "Sun Oct 4, 2026 5:26 PM" in Pacific time -> ISO. */
function pacificToIso(s: string): string | null {
  const naive = Date.parse(`${s.replace(/^[A-Za-z]{3,}\s+/, "")} UTC`);
  if (Number.isNaN(naive)) return null;
  return pacificWallToIso(naive);
}

/** Parse any date cell found on the FlyTech form tab:
 *   - "2026-12-17 0:30:07" or "2026-12-14 19:19:55" (UTC, single- or double-digit hour)
 *   - "2026-12-13 6:15 AM PT" / "2026-12-12 12:01 PM PT" (Pacific time)
 *   - standard ISO strings */
export function parseSheetDate(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;

  // 1. "YYYY-MM-DD H:MM AM/PM PT" (FlyTech webinar rows)
  const pt = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\s*(?:PT|PST|PDT)?$/i.exec(s);
  if (pt) {
    let hr = Number(pt[4]) % 12;
    if (pt[7].toUpperCase() === "PM") hr += 12;
    const sec = Number(pt[6] ?? "0");
    const naive = Date.UTC(Number(pt[1]), Number(pt[2]) - 1, Number(pt[3]), hr, Number(pt[5]), sec);
    return pacificWallToIso(naive);
  }

  // 2. "YYYY-MM-DD H:MM:SS" or "YYYY-MM-DD HH:MM:SS" (UTC)
  const utc = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (utc) {
    const ms = Date.UTC(
      Number(utc[1]), Number(utc[2]) - 1, Number(utc[3]),
      Number(utc[4]), Number(utc[5]), Number(utc[6] ?? "0"),
    );
    return new Date(ms).toISOString();
  }

  // 3. Fallback ISO / RFC date
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Every dated row on both tabs. The form tab's "Date created" is UTC (or
 * explicit PT on webinar rows); the Calendly tab's "Booked at (PT)" is Pacific.
 * Null when the sheet cannot be read. */
export async function loadMetaSheetRows(opts: { noStore?: boolean } = {}): Promise<MetaSheetRow[] | null> {
  try {
    const read = async (gid: string) => {
      const res = await fetch(
        `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${gid}`,
        opts.noStore ? { cache: "no-store" } : { next: { revalidate: 300 } },
      );
      if (!res.ok) throw new Error(`meta sheet tab ${gid}: HTTP ${res.status}`);
      return parseCsv(await res.text());
    };
    const [[fh, ...form], [bh, ...booking]] = await Promise.all([read(FORM_GID), read(BOOKING_GID)]);
    const phoneCol = (h: string[]) => h.findIndex((c) => /phone|text reminder/i.test(c));
    const fName = colCI(fh, "Name");
    const fEmail = colCI(fh, "Email");
    const fPhone = phoneCol(fh);
    const fCompany = colCI(fh, "Company");
    const fFirmType = colCI(fh, "Firm Type");
    const fAdName = colCI(fh, "Ad name");
    const fAdSet = colCI(fh, "Ad Set name");
    const fDate = colCI(fh, "Date created");
    const fForm = colCI(fh, "Form name");
    const fPlatform = colCI(fh, "Platform");

    const bStatus = colCI(bh, "Status");
    const bName = colCI(bh, "Invitee name");
    const bEmail = colCI(bh, "Invitee email");
    const bPhone = phoneCol(bh);
    const bBooked = colCI(bh, "Booked at (PT)");

    const cell = (r: string[], idx: number) => (idx >= 0 ? (r[idx] ?? "").trim() : "");
    const out: MetaSheetRow[] = [];
    for (const r of form) {
      out.push({
        tab: "form",
        name: cell(r, fName),
        email: cell(r, fEmail).toLowerCase(),
        phone: cell(r, fPhone) || undefined,
        company: cell(r, fCompany) || undefined,
        firmType: cell(r, fFirmType) || undefined,
        adName: cell(r, fAdName) || undefined,
        adSetName: cell(r, fAdSet) || undefined,
        formName: cell(r, fForm) || undefined,
        platform: cell(r, fPlatform) || undefined,
        at: parseSheetDate(cell(r, fDate)),
      });
    }
    for (const r of booking) {
      if (cell(r, bStatus).toLowerCase() === "canceled") continue;
      out.push({
        tab: "booking",
        name: cell(r, bName),
        email: cell(r, bEmail).toLowerCase(),
        phone: cell(r, bPhone) || undefined,
        at: pacificToIso(cell(r, bBooked)),
      });
    }
    return out.filter((r) => r.name || r.email);
  } catch (err) {
    console.error("loadMetaSheetRows", err);
    return null;
  }
}

export type MqlSource = "metaForm" | "metaBooking" | "other";

/** A lead who filled the form and then booked counts as a form fill: the form
 * is where they entered the funnel. */
export function classifyMql(idx: MetaLeadIndex, emails: string[], names: string[]): MqlSource {
  if (emails.some((e) => idx.formEmails.has(e)) || names.some((n) => idx.formNames.has(n))) return "metaForm";
  if (emails.some((e) => idx.bookingEmails.has(e)) || names.some((n) => idx.bookingNames.has(n))) return "metaBooking";
  return "other";
}
