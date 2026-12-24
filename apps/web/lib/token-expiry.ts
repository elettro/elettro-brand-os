// Tokens that expire without a refresh token (LinkedIn members today, Meta next): warn across the app
// 14 days out, alarm at 3. Pure so the client countdown and banner can share it.
export const REMIND_DAYS = 14;
export const URGENT_DAYS = 3;
export const DAY = 86_400_000;

export type ExpiryLevel = "ok" | "soon" | "urgent" | "expired";

export function expiryLevel(expiresAt: string | Date, now = Date.now()): ExpiryLevel {
  const left = new Date(expiresAt).getTime() - now;
  if (left <= 0) return "expired";
  if (left <= URGENT_DAYS * DAY) return "urgent";
  if (left <= REMIND_DAYS * DAY) return "soon";
  return "ok";
}

export function daysLeft(expiresAt: string | Date, now = Date.now()) {
  return Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / DAY));
}

// ---------- wording of the app-wide login banner ----------

const NETWORK: Record<string, string> = {
  youtube: "YouTube", instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", x: "X", linkedin: "LinkedIn", threads: "Threads",
  bluesky: "Bluesky", pinterest: "Pinterest", gmb: "Google Business", reddit: "Reddit", mastodon: "Mastodon", snapchat: "Snapchat", substack: "Substack"
};
const FORMAT: Record<string, string> = { post: "photo ", carousel: "multi-photo ", video: "video ", songlink: "song link ", story: "Story ", reel: "Reel ", short: "Short " };

export type LoginProblem = { kind: "login" | "posts"; since: string | null; count?: number; placement?: string };
export type BannerFeed = {
  generatedAt?: string;
  brands?: Array<{ slug: string; name: string; profiles: Array<{ destination: string; tokenExpiresAt?: string | null; loginProblem?: LoginProblem | null }> }>;
};
/** href: where Reconnect goes. failing: posts keep failing, and the banner looks up the reason itself. */
export type Notice = { key: string; network: string; brand: string; brandSlug: string; level: ExpiryLevel; text: string; href?: string; failing?: Failing };
/** The page a connect flow just returned to: ?connected=…&network=…&brand=…, opened at `at`. */
export type JustConnected = { brand: string; network: string; at: number };
export type Failing = { destination: string; placement: string; since: string | null };

/** The network's section on Connections (Facebook and Instagram share one login card). */
const section = (destination: string) => (destination === "instagram" || destination === "facebook" ? "meta" : destination);

/** One notice per account, the most serious first: expired, stopped working, posts failing, expiring soon. */
export function bannerNotices(feed: BannerFeed, now = Date.now()): Notice[] {
  return (feed.brands || []).flatMap((b) => b.profiles.flatMap((p): Notice[] => {
    const who = { key: `${b.slug}:${p.destination}`, network: NETWORK[p.destination] || p.destination, brand: b.name, brandSlug: b.slug };
    const reconnect = { href: `/connections?brand=${encodeURIComponent(b.slug)}#${section(p.destination)}` };
    const level = p.tokenExpiresAt ? expiryLevel(p.tokenExpiresAt, now) : "ok";
    if (level === "expired") return [{ ...who, ...reconnect, level, text: "login has expired; posting is paused." }];
    if (p.loginProblem?.kind === "login") return [{ ...who, ...reconnect, level: "expired", text: "login stopped working; posts are not going out." }];
    if (p.loginProblem?.kind === "posts") {
      const { count = 2, placement = "", since } = p.loginProblem;
      return [{ ...who, level: "urgent", text: `the last ${count} ${FORMAT[placement] || ""}posts failed.`, failing: { destination: p.destination, placement, since } }];
    }
    if (level === "ok") return [];
    const days = daysLeft(p.tokenExpiresAt as string, now);
    return [{ ...who, ...reconnect, level, text: `login expires in ${days} day${days === 1 ? "" : "s"}.` }];
  }));
}

/** The feed can be a minute old, so right after a reconnect it still calls that login dead; leave those warnings out until a newer one. */
export function withoutJustConnected(notices: Notice[], feed: BannerFeed, just: JustConnected | null): Notice[] {
  if (!just || Date.parse(feed.generatedAt || "") >= just.at) return notices;
  return notices.filter((n) => !(n.brandSlug === just.brand && n.href?.endsWith(`#${just.network}`)));
}

type ListedPost = { destination: string; placement: string; status: string; scheduledFor: string; failureReason: string | null };
/** The newest failed post behind a "posts failed" warning. */
export function newestFailure<T extends ListedPost>(posts: T[], f: Failing): T | null {
  return posts.filter((p) => p.status === "failed" && p.destination === f.destination && p.placement === f.placement)
    .sort((a, b) => b.scheduledFor.localeCompare(a.scheduledFor))[0] || null;
}
