import { NextRequest, NextResponse } from "next/server";
import { allowedOrigin, session } from "@/lib/cognito-auth";
import { canAccessBrand } from "@/lib/brand-access";
import { brandConfigs } from "@/lib/brand-config";
import { reviewCall } from "@/lib/planner-review";
import { FINE_TUNING_BRANDS } from "@/lib/fine-tuning";
export const runtime = "nodejs";

// Fine Tuning (services/dev-api-lambda/fine-tuning.mjs): same-origin proxy, signed-in users only, each limited to their own
// brands. Saves are recorded with the signed-in email; the browser never sees the connect key.
const ACTIONS = ["fine-tuning-get", "fine-tuning-save", "fine-tuning-reset", "fine-tuning-dismiss", "fine-tuning-suggest"];

export async function POST(request: NextRequest) {
  const who = await session();
  if (!who) return NextResponse.json({ ok: false, error: "Log in to Elettro OS first" }, { status: 401 });
  if (!allowedOrigin(request.headers.get("origin"))) return NextResponse.json({ ok: false, error: "Invalid request origin" }, { status: 403 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const brand = String(body?.brand || "");
  const action = String(body?.action || "");
  if (!body || !FINE_TUNING_BRANDS.includes(brand) || !ACTIONS.includes(action)) return NextResponse.json({ ok: false, error: "Unknown brand or action" }, { status: 400 });
  if (!canAccessBrand(who, brand)) return NextResponse.json({ ok: false, error: "No access to this brand" }, { status: 403 });
  try {
    const name = brandConfigs.find((b) => b.id === brand)?.name || brand;
    const { status, data } = await reviewCall({ brand, action, name, by: who.email, docs: body.docs, baseVersion: body.baseVersion, file: body.file, id: body.id, restore: body.restore });
    return NextResponse.json(data, { status });
  } catch (error) {
    console.error("Fine Tuning action failed", error instanceof Error ? error.name : "UnknownError");
    return NextResponse.json({ ok: false, error: "Elettro OS could not reach the API" }, { status: 502 });
  }
}
