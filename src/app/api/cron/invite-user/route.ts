import { NextRequest, NextResponse } from "next/server";
import { randomInt } from "node:crypto";
import { cronUnauthorized, env } from "@/lib/env";
import { must, supabaseService } from "@/lib/supabase/server";

export const maxDuration = 60;

const LOGIN_URL = "https://gtm-dashboard-fawn.vercel.app/login";
const TEAM_DOMAIN = "silentwitness.ai";
const ROLES = ["executive", "ae", "cs"] as const;
type Role = (typeof ROLES)[number];

// No look-alike characters (0/O, 1/l/I): the password is read off an email and typed.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const newPassword = () => Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

type ResendDomain = { name: string; status: string };

async function resend(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`https://api.resend.com${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.resendApiKey()}`, "content-type": "application/json" },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

/** Whether an email can be sent, and from which domain. A send-only Resend
 * key may not list domains (401/403) - then the caller has to name `from`. */
async function mailer(): Promise<{ ready: boolean; domains: ResendDomain[]; note?: string }> {
  if (!env.resendApiKey()) return { ready: false, domains: [], note: "RESEND_API_KEY is not set" };
  const { status, body } = await resend("/domains");
  if (status !== 200) return { ready: true, domains: [], note: `key cannot list domains (${status} ${String(body.name ?? body.message ?? "")}) - pass "from"` };
  const domains = ((body.data as ResendDomain[] | undefined) ?? []).map((d) => ({ name: d.name, status: d.status }));
  return { ready: domains.some((d) => d.status === "verified"), domains };
}

function emailBody(name: string, email: string, password: string): { html: string; text: string } {
  const text = [
    `Hi ${name},`,
    "",
    "Your login for the Silent Witness GTM dashboard:",
    "",
    `  ${LOGIN_URL}`,
    `  Email: ${email}`,
    `  Password: ${password}`,
    "",
    "Reply to this email if it does not let you in.",
  ].join("\n");
  const cell = "padding:6px 12px 6px 0;font-size:14px;color:#424245";
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#061022;font-size:15px;line-height:1.5">
<p>Hi ${name},</p>
<p>Your login for the Silent Witness GTM dashboard:</p>
<table style="border-collapse:collapse">
<tr><td style="${cell}">Link</td><td><a href="${LOGIN_URL}">${LOGIN_URL}</a></td></tr>
<tr><td style="${cell}">Email</td><td>${email}</td></tr>
<tr><td style="${cell}">Password</td><td style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:15px">${password}</td></tr>
</table>
<p>Reply to this email if it does not let you in.</p>
</div>`;
  return { html, text };
}

/** `GET` - can this deployment send email (Resend key present, which domains
 * are verified)? `GET ?emailId=<id from a POST>` - what became of that email
 * (`delivered`, `bounced` ...): a login mailed to a mailbox that does not
 * exist yet looks exactly like a success at send time. Read-only; names no
 * secret and never returns the email's body. */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;
  const emailId = req.nextUrl.searchParams.get("emailId");
  if (!emailId) return NextResponse.json(await mailer());
  if (!/^[0-9a-f-]{36}$/i.test(emailId)) return NextResponse.json({ error: "not an email id" }, { status: 400 });
  const { status, body } = await resend(`/emails/${emailId}`);
  if (status !== 200) return NextResponse.json({ error: "resend", status, name: body.name, message: body.message }, { status: 502 });
  return NextResponse.json({ emailId, to: body.to, from: body.from, subject: body.subject, lastEvent: body.last_event, createdAt: body.created_at });
}

/** Create a dashboard login and email it to the person.
 *
 * `POST {email, fullName?, role?, hubspotOwnerId?, from?, replyTo?, reset?}`
 * with the cron secret. The password is generated HERE and goes only into
 * Supabase and the email - it is never returned, logged or stored anywhere
 * else, so no script, terminal or chat ever holds it. Order matters: the
 * mailer is checked before anything is created, and a user whose email could
 * not be sent is deleted again, so a failed call leaves nothing behind (an
 * account nobody knows the password to).
 *
 * Team addresses only. An address that already has a login is refused unless
 * `reset: true`, which gives it a new password and emails that. `role` is a
 * label (there are no page permissions); default `ae`, as the table's. */
export async function POST(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!/^[a-z0-9._+-]+@[a-z0-9.-]+$/.test(email) || !email.endsWith(`@${TEAM_DOMAIN}`)) {
    return NextResponse.json({ error: `only @${TEAM_DOMAIN} addresses can be given a login` }, { status: 400 });
  }
  const role = (ROLES as readonly string[]).includes(String(body.role)) ? (body.role as Role) : "ae";
  const local = email.split("@")[0];
  const fullName = String(body.fullName ?? "").trim() || local.charAt(0).toUpperCase() + local.slice(1);
  const hubspotOwnerId = body.hubspotOwnerId ? String(body.hubspotOwnerId) : null;

  const mail = await mailer();
  const verified = mail.domains.find((d) => d.status === "verified")?.name;
  const from = String(body.from ?? "").trim() || (verified ? `Silent Witness <dashboard@${verified}>` : "");
  if (!mail.ready || !from) return NextResponse.json({ error: "cannot send email", mailer: mail }, { status: 503 });

  const sb = supabaseService();
  const listed = await sb.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (listed.error) return NextResponse.json({ error: `auth list: ${listed.error.message}` }, { status: 500 });
  const existing = listed.data.users.find((u) => (u.email ?? "").toLowerCase() === email);
  if (existing && body.reset !== true) return NextResponse.json({ error: "this address already has a login - pass reset: true to email a new password" }, { status: 409 });

  const password = newPassword();
  let userId: string;
  if (existing) {
    const upd = await sb.auth.admin.updateUserById(existing.id, { password });
    if (upd.error) return NextResponse.json({ error: `auth update: ${upd.error.message}` }, { status: 500 });
    userId = existing.id;
  } else {
    const made = await sb.auth.admin.createUser({ email, password, email_confirm: true });
    if (made.error || !made.data.user) return NextResponse.json({ error: `auth create: ${made.error?.message ?? "no user returned"}` }, { status: 500 });
    userId = made.data.user.id;
  }

  const undo = async () => {
    if (!existing) await sb.auth.admin.deleteUser(userId); // the app_users row cascades
  };

  try {
    await must("app_users upsert", sb.from("app_users").upsert({ id: userId, email, full_name: fullName, role, hubspot_owner_id: hubspotOwnerId }, { onConflict: "id" }));
  } catch (e) {
    await undo();
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }

  const { html, text } = emailBody(fullName.split(" ")[0], email, password);
  const sent = await resend("/emails", {
    method: "POST",
    body: JSON.stringify({ from, to: [email], reply_to: String(body.replyTo ?? "") || `saif@${TEAM_DOMAIN}`, subject: "Your Silent Witness GTM dashboard login", html, text }),
  });
  if (sent.status >= 300) {
    await undo();
    return NextResponse.json({ error: existing ? "email was not sent; the password WAS changed - run reset again" : "email was not sent; no login was left behind", resend: { status: sent.status, name: sent.body.name, message: sent.body.message } }, { status: 502 });
  }

  return NextResponse.json({ ok: true, created: !existing, reset: Boolean(existing), userId, email, fullName, role, hubspotOwnerId, from, emailId: sent.body.id });
}
