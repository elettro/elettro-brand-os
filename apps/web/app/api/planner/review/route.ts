import { connectionsReadOnly } from "@/lib/connection-permissions";
import { NextRequest, NextResponse } from "next/server";
import { session, allowedOrigin } from "@/lib/cognito-auth";
import { canAccessBrand } from "@/lib/brand-access";
import { SPOTLIGHTS, HOLIDAY_ONLY_BRANDS, HOLIDAYS, REVIEW_BRANDS, HOLIDAY_BRANDS, SPOTLIGHT_BRANDS, reviewCall } from "@/lib/planner-review";
export const runtime = "nodejs";

// "asset" and "record-publication" stay server-only (test-post route), so the browser cannot forge the publication log.
const ACTIONS = ["list", "set-status", "approve-range", "reset-week", "edit", "tiktok-approve", "tiktok-defaults", "swap", "reschedule", "queue-custom", "cadence", "slides", "plan", "assets", "recent-publications", "calendar", "replan-slot", "holiday-list", "holiday-edit", "holiday-skip", "holiday-swap", "holiday-approve", "spotlight-list", "spotlight-edit", "spotlight-skip", "spotlight-date", "spotlight-approve"];

// Same-origin proxy for the Review page; the browser never sees the connect key.
export async function POST(request: NextRequest) {
  const who = await session();
  if (!who) return NextResponse.json({ ok: false, error: "Log in to Elettro OS first" }, { status: 401 });
  if (!allowedOrigin(request.headers.get("origin"))) return NextResponse.json({ ok: false, error: "Invalid request origin" }, { status: 403 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || !(REVIEW_BRANDS.includes(String(body.brand)) || (String(body.action).startsWith("holiday-") && HOLIDAY_BRANDS.includes(String(body.brand))) || (String(body.action).startsWith("spotlight-") && SPOTLIGHT_BRANDS.includes(String(body.brand)))) || !ACTIONS.includes(String(body.action))) {
    return NextResponse.json({ ok: false, error: "Unknown brand or action" }, { status: 400 });
  }
  if (typeof body.brand !== "string" || typeof body.action !== "string")
    return NextResponse.json({ ok: false }, { status: 400 });
  if (body.action.startsWith("spotlight-") || body.action.startsWith("holiday-")) {
    const id = body.brand;
    const supported = body.action.startsWith("spotlight-")
      ? SPOTLIGHTS.some(s => s.key === body.key && s.brands.includes(id))
      : HOLIDAYS.some(h => h.key === body.key && (HOLIDAY_ONLY_BRANDS[h.key] ?? HOLIDAY_BRANDS).includes(id));
    if ((!who.owner && !who.delegated) || !supported)
      return NextResponse.json({ ok: false, error: "No access to this campaign" }, { status: 403 });
  }
  // The LinkedIn writer on Connections queues a custom post through this shared endpoint.
  if (body.action === "queue-custom" && connectionsReadOnly(who.email, body.brand))
    return NextResponse.json({ ok: false, error: "Connections are view only" }, { status: 403 });
  if (!canAccessBrand(who, String(body.brand))) return NextResponse.json({ ok: false, error: "No access to this brand" }, { status: 403 });
  try {
    const { status, data } = await reviewCall(body);
    return NextResponse.json(data, { status });
  } catch (error) {
    console.error("Review action failed", error instanceof Error ? error.name : "UnknownError");
    return NextResponse.json({ ok: false, error: "Elettro OS could not reach the planner" }, { status: 502 });
  }
}
