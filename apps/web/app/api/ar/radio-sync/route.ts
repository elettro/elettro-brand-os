import { NextResponse } from "next/server";
import { session } from "@/lib/cognito-auth";
import { arRadioSync, ArNotConfigured } from "@/lib/ar-api";
import { canToggleAr, RADIO_AR_BRANDS } from "@/lib/ar-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Owner only: bring the AR song covers in step with the Stashbox Radio song list now (publishes the Radio scanner sets).
export async function POST(request: Request) {
  const who = await session();
  if (!who) return NextResponse.json({ ok: false, error: "Sign in first" }, { status: 401 });
  if (!canToggleAr(who)) return NextResponse.json({ ok: false, error: "Only the owner can sync Radio songs" }, { status: 403 });
  const body = (await request.json().catch(() => null)) as { brand?: unknown } | null;
  const brand = typeof body?.brand === "string" ? body.brand : "";
  if (!RADIO_AR_BRANDS.includes(brand)) return NextResponse.json({ ok: false, error: "Radio songs sync only for Stashbox" }, { status: 400 });
  try {
    return NextResponse.json(await arRadioSync(brand, who.email));
  } catch (error) {
    const message = error instanceof ArNotConfigured ? "AR is not connected to this environment yet" : error instanceof Error ? error.message : "The AR service did not answer";
    return NextResponse.json({ ok: false, error: message }, { status: 502 });
  }
}
