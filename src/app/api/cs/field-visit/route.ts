/** Schedule a multi-firm field visit from the /cs US Map and email a live
 * LLM-researched visit briefing dossier (via Resend). */
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  buildFieldVisitBriefs,
  logFieldVisitHubSpotTasks,
  renderFieldVisitEmail,
  sendFieldVisitEmail,
} from "@/lib/field-visit";
import { currentAppUser, supabaseService } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const scheduleSchema = z.object({
  recipientEmail: z.string().trim().email(),
  ccEmails: z.array(z.string().trim().email()).max(5).optional(),
  visitDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Visit date must be YYYY-MM-DD"),
  generalNotes: z.string().max(2000).optional(),
  logToHubSpot: z.boolean().optional().default(true),
  stops: z
    .array(
      z.object({
        companyId: z.string().trim().min(1),
        stopTime: z.string().trim().min(1).max(40),
        note: z.string().max(500).optional(),
      }),
    )
    .min(1)
    .max(10),
});

export async function POST(req: Request) {
  const user = await currentAppUser();
  if (!user) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = scheduleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid field visit request", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { recipientEmail, ccEmails, visitDate, generalNotes, logToHubSpot, stops } = parsed.data;

  try {
    // Look up recipient's HubSpot owner id (e.g. Nick Salazar -> 42491520) for task assignment
    const sb = supabaseService();
    const { data: recipUser } = await sb
      .from("app_users")
      .select("full_name, hubspot_owner_id")
      .ilike("email", recipientEmail)
      .maybeSingle();

    const briefs = await buildFieldVisitBriefs(stops, visitDate, generalNotes);
    const rendered = renderFieldVisitEmail({
      visitDate,
      recipientName: recipUser?.full_name ?? recipientEmail,
      scheduledByName: user.full_name ?? user.email,
      generalNotes,
      briefs,
    });

    const sent = await sendFieldVisitEmail({
      to: recipientEmail,
      cc: ccEmails,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });

    let hubspotTasksCreated = 0;
    if (logToHubSpot) {
      hubspotTasksCreated = await logFieldVisitHubSpotTasks({
        visitDate,
        ownerId: recipUser?.hubspot_owner_id ?? user.hubspot_owner_id ?? null,
        briefs,
      });
    }

    if (!sent.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: sent.error,
          subject: rendered.subject,
          routeUrl: rendered.routeUrl,
          briefs,
          hubspotTasksCreated,
        },
        { status: 502 },
      );
    }

    return NextResponse.json({
      ok: true,
      emailId: sent.emailId,
      recipientEmail,
      ccEmails: ccEmails ?? [],
      subject: rendered.subject,
      routeUrl: rendered.routeUrl,
      hubspotTasksCreated,
      briefs,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: msg.slice(0, 300) }, { status: 500 });
  }
}
