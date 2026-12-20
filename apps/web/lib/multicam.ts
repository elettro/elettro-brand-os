import { serverSetting } from "@/lib/cognito-auth";

// Elettro MultiCam: server-side calls to the dev-api's POST /multicam (spec: docs/multicam/ELETTRO-MULTICAM-SPEC.md).
// The browser never sees the connect key; the host and band pages go through /api/multicam/{host,band}.

const apiBaseUrl =
  process.env.BRAND_OS_API_BASE_URL ||
  process.env.NEXT_PUBLIC_BRAND_OS_API_BASE_URL ||
  "https://zkjngy7rdd.execute-api.us-east-1.amazonaws.com";

// Kept in step with HOST_OPS / BAND_OPS in services/dev-api-lambda/multicam.mjs.
export const HOST_OPS = [
  "create-session", "list-sessions", "get-session", "add-song", "end-session", "reopen-session", "request-make", "clip-download",
  "set-public", "start-song", "stop-song", "hide-clip", "block-user", "unblock-user", "delete-clip"
] as const;
export const BAND_OPS = ["join", "band-add-song", "start-upload", "complete-upload", "abort-upload"] as const;
// The Stashbox Radio app (2026-12-03): signed-in listeners film for public sessions or ones whose QR they scanned.
export const APP_OPS = [
  "app-shows", "app-session", "app-live", "app-start-upload", "app-retry-upload", "app-complete-upload", "app-abort-upload", "app-my-clips", "app-config"
] as const;
// app-config works signed out: it only says whether any show is public in the app right now (2026-12-10).
export const PUBLIC_APP_OPS = ["app-config"] as const;
// The one brand whose sessions the Stashbox app can see and film for.
export const MULTICAM_APP_BRAND = process.env.MULTICAM_APP_BRAND || "stashbox";

// Brands that can run a MultiCam session (Stashbox first; add a brand here to open it up).
export const MULTICAM_BRANDS = ["stashbox", "elettro", "silverback-music"];

// Which brand /multicam shows: the header's ?brand=, else Stashbox (the page has no "all brands" view).
export function multicamBrandFor(requested: string | undefined): { id: string; enabled: boolean } {
  const id = requested && requested !== "all" ? requested : MULTICAM_BRANDS[0];
  return { id, enabled: MULTICAM_BRANDS.includes(id) };
}

// The phone's IP, for the dev-api's wrong-code counter (6-digit codes, 2026-12-11). Set here on the server, never taken
// from the request body. CloudFront's own viewer header comes first because a phone can put anything at the front of
// x-forwarded-for. Which of these Amplify passes through has not been checked on the live site.
export function clientIpOf(headers: Headers): string {
  const viewer = headers.get("cloudfront-viewer-address");
  if (viewer) return viewer.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").slice(0, 64);
  const real = headers.get("x-real-ip");
  if (real) return real.trim().slice(0, 64);
  return (headers.get("x-forwarded-for") || "").split(",")[0].trim().slice(0, 64);
}

// The address band members open; the QR code encodes it.
export const MULTICAM_PUBLIC_ORIGIN = process.env.MULTICAM_PUBLIC_ORIGIN || "https://os.elettro.com";
export function bandLink(code: string): string { return `${MULTICAM_PUBLIC_ORIGIN}/mc/${code}`; }

export async function multicamCall<T = Record<string, unknown>>(body: Record<string, unknown>): Promise<{ status: number; data: T }> {
  const key = await serverSetting("CONNECTIONS_API_SHARED_SECRET");
  const response = await fetch(`${apiBaseUrl}/multicam`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-elettro-connect-key": key },
    body: JSON.stringify(body),
    cache: "no-store"
  });
  const data = await response.json().catch(() => ({ ok: false, error: `MultiCam API returned HTTP ${response.status}` })) as T;
  return { status: response.status, data };
}

export type McClip = {
  id: string; songId: string; contributor: string; angle: string; kind: string; filename: string; sizeBytes: number; status: string; createdAt: string; completedAt: string | null;
  // Stashbox app clips (2026-12-03): source "app", the filmer's account, filmed on a Start-song cue, hidden by the host, account blocked.
  source: "band" | "app"; appUser: string | null; recordedLive: boolean; hidden: boolean; blocked: boolean;
};
// What "Make it" renders (kept in step with makeRequest in multicam.mjs; defaults live in the host component,
// because this file is server-only).
export type McOutputs = { full: boolean; shorts: number; stills: boolean; quality: "1080p" | "1080p+4k" | "4k" };
export type McSong = {
  id: string; title: string; slug: string; status: string; makeRequestedAt: string | null; makeRequestedBy: string | null;
  makeStyle: string | null; makeOutputs: McOutputs | null; longTake: boolean; clips: McClip[];
};
export type McSession = {
  id: string; brand: string; brandName: string; code: string; title: string | null; location: string; sessionDate: string;
  status: string; expiresAt: string; open: boolean; folder: string; deliveryFolder: string;
  public: boolean; uploadsUntil: string | null; lateOpen: boolean; live: { songId: string; startAt: string } | null;
};
export type McSessionDetail = { ok: boolean; error?: string; session: McSession; songs: McSong[] };
export type McSessionRow = { id: string; title: string | null; location: string; sessionDate: string; status: string; open: boolean; songCount: number; clipCount: number; public: boolean };
