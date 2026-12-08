import { NextResponse } from "next/server";
import { closeOrder, shopifyConfigured } from "@/lib/shopify";
import { adminClient, requireRole } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const maxDuration = 60;

interface Row {
  id: string;
  trk: string;
  status: string;
  cod: number;
  rider_id: string | null;
  shopify_order_id: string | null;
  shopify_outcome: string | null;
  attempt: { outcome: "delivered" | "returned"; at: number; reason?: string; byAdmin?: string } | null;
}

/**
 * Tells Shopify how a parcel ended. Called by the rider's phone right after Delivered / Returned
 * (and by an admin's Retry). Body: { ids: string[] }.
 * Delivered → order marked paid (COD) + shipment Delivered. Returned → tag rider_returned + note.
 */
export async function POST(req: Request) {
  const who = await requireRole(req, ["admin", "warehouse", "rider"]);
  if (!who) return NextResponse.json({ ok: false, message: "Sign in first." }, { status: 403 });
  if (!shopifyConfigured()) return NextResponse.json({ ok: false, message: "Shopify is not set up on the server yet." });

  const { ids } = (await req.json().catch(() => ({}))) as { ids?: string[] };
  if (!Array.isArray(ids) || ids.length === 0) return NextResponse.json({ ok: false, message: "No parcels given." }, { status: 400 });

  const db = adminClient();
  let riderOnly: string | null = null;
  if (who.role === "rider") {
    const { data } = await db.from("staff").select("rider_id").eq("user_id", who.userId).maybeSingle();
    riderOnly = data?.rider_id ?? "-";
  }

  const { data: rows, error } = await db
    .from("parcels")
    .select("id,trk,status,cod,rider_id,shopify_order_id,shopify_outcome,attempt")
    .in("id", ids.slice(0, 50));
  if (error) {
    const msg = /shopify_outcome/.test(error.message) ? "Run supabase/migrations/008_shopify_outcome.sql in Supabase first." : error.message;
    return NextResponse.json({ ok: false, message: msg }, { status: 500 });
  }
  const { data: riders } = await db.from("riders").select("id,name");
  const riderName = (id: string | null) => riders?.find((r) => r.id === id)?.name ?? "rider";

  const results: { id: string; ok: boolean; retry?: boolean; message: string }[] = [];
  for (const p of (rows ?? []) as Row[]) {
    if (riderOnly && p.rider_id !== riderOnly) {
      results.push({ id: p.id, ok: false, message: "Not your parcel." });
      continue;
    }
    if (!p.shopify_order_id) {
      results.push({ id: p.id, ok: true, message: "Not a Shopify order." });
      continue;
    }
    const closed = ["delivered", "returned", "received"].includes(p.status) && p.attempt;
    if (!closed) {
      // the phone has not finished saving the outcome yet: it will try again
      results.push({ id: p.id, ok: false, retry: true, message: "Outcome not saved yet." });
      continue;
    }
    const want = p.attempt!.outcome;
    if (p.shopify_outcome === want) {
      results.push({ id: p.id, ok: true, message: "Shopify already updated." });
      continue;
    }

    const r = await closeOrder(p.shopify_order_id, want, {
      trk: p.trk,
      at: p.attempt!.at,
      rider: p.attempt!.byAdmin ? `${p.attempt!.byAdmin} (admin)` : riderName(p.rider_id),
      reason: p.attempt!.reason,
      cod: Number(p.cod) || 0,
    });
    const now = new Date().toISOString();
    if (r.ok) {
      await db.from("parcels").update({ shopify_outcome: want, shopify_outcome_at: now }).eq("id", p.id);
      if (r.done.length) {
        await db.from("parcel_events").insert({ parcel_id: p.id, at: now, what: `Shopify updated: ${r.done.join(", ")}`, by: "Shopify", kind: "good" });
      }
      results.push({ id: p.id, ok: true, message: r.done.length ? `Shopify: ${r.done.join(", ")}.` : "Shopify already up to date." });
    } else {
      await db.from("parcels").update({ shopify_outcome: `error: ${r.message}`.slice(0, 300), shopify_outcome_at: now }).eq("id", p.id);
      await db.from("parcel_events").insert({ parcel_id: p.id, at: now, what: `Shopify not updated (${want}): ${r.message}`.slice(0, 300), by: "System", kind: "bad" });
      results.push({ id: p.id, ok: false, message: r.message });
    }
  }
  const failed = results.filter((r) => !r.ok && !r.retry).length;
  return NextResponse.json({ ok: failed === 0, results, message: failed ? `${failed} order${failed > 1 ? "s" : ""} not updated in Shopify.` : "Shopify updated." });
}
