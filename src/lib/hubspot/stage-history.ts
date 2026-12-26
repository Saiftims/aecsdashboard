/** Reads who last moved a deal, live from HubSpot, before an automatic move.
 * EVERY automatic write of `dealstage` on an existing deal goes through
 * `guardStageMove`; the rule itself is in `lib/stage-guard.ts`. */
import { hsRequest } from "@/lib/hubspot/client";
import { judgeStageMove, type StageVerdict } from "@/lib/stage-guard";
import { supabaseService } from "@/lib/supabase/server";

interface HistoryEntry { value: string; timestamp: string; sourceType?: string; updatedByUserId?: number | string | null }

export async function guardStageMove(dealId: string, i: {
  expected: string | null;
  factAt: Date | string | null;
  /** Date the fact by when this property last changed, instead of `factAt`. */
  factProperty?: string;
}): Promise<StageVerdict> {
  try {
    const names = ["dealstage", ...(i.factProperty ? [i.factProperty] : [])];
    const deal = await hsRequest<{ propertiesWithHistory?: Record<string, HistoryEntry[]> }>(
      "GET", `/crm/v3/objects/deals/${dealId}?propertiesWithHistory=${names.join(",")}`);
    const { data, error } = await supabaseService().from("audit_log")
      .select("payload, created_at").eq("action", "stage_move").eq("object_id", dealId).eq("hubspot_result", "ok");
    if (error) throw new Error(error.message);
    const changed = i.factProperty
      ? (deal.propertiesWithHistory?.[i.factProperty] ?? []).map((e) => e.timestamp).sort().pop() ?? null : null;
    return judgeStageMove({
      history: (deal.propertiesWithHistory?.dealstage ?? []).map((e) => ({
        stage: e.value, at: e.timestamp, source: e.sourceType ?? null,
        userId: e.updatedByUserId ? String(e.updatedByUserId) : null,
      })),
      dashboard: (data ?? []).map((r) => ({ stage: String((r.payload as { stage?: string } | null)?.stage ?? ""), at: r.created_at as string })),
      expected: i.expected,
      factAt: i.factProperty ? changed : i.factAt,
    });
  } catch (e) {
    // Not knowing who moved it is a reason to leave it, not to fail the sync.
    console.error(`guardStageMove ${dealId}`, e);
    return "unreadable";
  }
}
