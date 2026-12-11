import { NextRequest, NextResponse } from "next/server";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { APP_OPS, MULTICAM_APP_BRAND, PUBLIC_APP_OPS, clientIpOf, multicamCall } from "@/lib/multicam";
export const runtime = "nodejs";

// Stashbox Radio app side of Elettro MultiCam (2026-12-03). Any signed-in Stashbox listener can film for a public
// session, or for one whose QR they scanned. The app sends its Stashbox Cognito access token; we check it here and pass
// only the user's id (sub) as appUser, the brand pinned to MULTICAM_APP_BRAND, and an allow-list of fields.
// The pool and app client are the public ones the Stashbox API publishes at /radio/auth/config.
const POOL_ID = process.env.STASHBOX_COGNITO_POOL_ID || "us-east-1_WVKcj6G77";
const CLIENT_ID = process.env.STASHBOX_COGNITO_CLIENT_ID || "5md8r5578qagt6cu83c6i3tgtg";
const ISSUER = `https://cognito-idp.${POOL_ID.split("_")[0]}.amazonaws.com/${POOL_ID}`;
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));

// Capacitor's web views: iOS capacitor://localhost, Android https://localhost. Native requests send no Origin.
const APP_ORIGINS = ["capacitor://localhost", "https://localhost", "http://localhost"];
const FIELDS = ["op", "sessionId", "code", "songId", "contributor", "angle", "filename", "size", "contentType", "clipId", "recordedLive"];

// Every phone with the camera open polls app-live about once a second; one answer per session per second is enough.
const LIVE_TTL_MS = 1000;
const liveCache = new Map<string, { at: number; status: number; data: unknown }>();
// Every app asks app-config when it opens and on the Shows tab; ticking "Public in the Stashbox app" shows up this fast.
const CONFIG_TTL_MS = 30_000;
let configCache: { at: number; status: number; data: unknown } | null = null;

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !APP_ORIGINS.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "600",
    vary: "Origin"
  };
}

function reply(origin: string | null, data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: corsHeaders(origin) });
}

async function appUserFrom(request: NextRequest): Promise<string | null> {
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") || "")?.[1];
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: ISSUER });
    if (payload.token_use !== "access" || payload.client_id !== CLIENT_ID || typeof payload.sub !== "string") return null;
    return payload.sub;
  } catch {
    return null;
  }
}

export async function OPTIONS(request: NextRequest) {
  const origin = request.headers.get("origin");
  return new NextResponse(null, { status: origin && APP_ORIGINS.includes(origin) ? 204 : 403, headers: corsHeaders(origin) });
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (origin && !APP_ORIGINS.includes(origin)) return reply(null, { ok: false, error: "Invalid request origin" }, 403);
  const raw = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!raw || !(APP_OPS as readonly string[]).includes(String(raw.op))) return reply(origin, { ok: false, error: "Unknown MultiCam action" }, 400);
  // Is any show public in the app (so "Film the show" appears)? Answered signed out, cached: one database read per 30 s.
  if ((PUBLIC_APP_OPS as readonly string[]).includes(String(raw.op))) {
    if (configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return reply(origin, configCache.data, configCache.status);
    try {
      const { status, data } = await multicamCall({ op: "app-config", brand: MULTICAM_APP_BRAND });
      configCache = { at: Date.now(), status, data };
      return reply(origin, data, status);
    } catch {
      return reply(origin, { ok: false, error: "Could not reach MultiCam" }, 502);
    }
  }
  const appUser = await appUserFrom(request);
  if (!appUser) return reply(origin, { ok: false, error: "Sign in to Stashbox to film" }, 401);
  if (raw.code !== undefined && (typeof raw.code !== "string" || raw.code.length > 20)) return reply(origin, { ok: false, error: "This MultiCam code is not valid" }, 400);
  const body: Record<string, unknown> = Object.fromEntries(FIELDS.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]]));

  const liveKey = body.op === "app-live" ? `${body.sessionId ?? ""}|${body.code ?? ""}` : "";
  const cached = liveKey ? liveCache.get(liveKey) : undefined;
  if (cached && Date.now() - cached.at < LIVE_TTL_MS) return reply(origin, cached.data, cached.status);

  try {
    const { status, data } = await multicamCall({ ...body, appUser, brand: MULTICAM_APP_BRAND, clientIp: clientIpOf(request.headers) });
    if (liveKey) {
      if (liveCache.size > 500) liveCache.clear();
      liveCache.set(liveKey, { at: Date.now(), status, data });
    }
    return reply(origin, data, status);
  } catch (error) {
    console.error("MultiCam app call failed", error instanceof Error ? error.name : "UnknownError");
    return reply(origin, { ok: false, error: "Could not reach MultiCam. Check your connection and try again." }, 502);
  }
}
