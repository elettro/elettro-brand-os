import { canHostMultiCam } from "@/lib/brand-access";
import { NextRequest, NextResponse } from "next/server";
import { session, allowedOrigin } from "@/lib/cognito-auth";
import { HOST_OPS, MULTICAM_BRANDS, multicamCall } from "@/lib/multicam";
export const runtime = "nodejs";

// Host operations require a role and an explicit brand check.
export async function POST(request: NextRequest) {
  const who = await session();
  if (!who) return NextResponse.json({ ok: false, error: "Log in to Elettro OS first" }, { status: 401 });
  if (!who.owner && !who.delegated) return NextResponse.json({ ok: false, error: "Only the session host can do this" }, { status: 403 });
  if (!allowedOrigin(request.headers.get("origin"))) return NextResponse.json({ ok: false, error: "Invalid request origin" }, { status: 403 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body.brand !== "string" || typeof body.op !== "string" || !(HOST_OPS as readonly string[]).includes(String(body.op)) || !MULTICAM_BRANDS.includes(String(body.brand))) {
    return NextResponse.json({ ok: false, error: "Unknown brand or MultiCam action" }, { status: 400 });
  }
  if (!canHostMultiCam(who, body.brand, MULTICAM_BRANDS))
    return NextResponse.json({ ok: false, error: "No access to this brand" }, { status: 403 });
  if (body.brand === "silverback-music" && body.op === "set-public")
    return NextResponse.json({ ok: false, error: "Radio publishing is unavailable for this brand" }, { status: 403 });
  try {
    const { status, data } = await multicamCall({ ...body, requestedBy: who.email });
    return NextResponse.json(data, { status });
  } catch (error) {
    console.error("MultiCam host call failed", error instanceof Error ? error.name : "UnknownError");
    return NextResponse.json({ ok: false, error: "Elettro OS could not reach MultiCam" }, { status: 502 });
  }
}
