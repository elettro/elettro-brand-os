"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { brandInView } from "@/components/brand-switcher";
import { bannerNotices, newestFailure, withoutJustConnected, DAY, type BannerFeed, type Notice } from "@/lib/token-expiry";

const apiBaseUrl = process.env.NEXT_PUBLIC_BRAND_OS_API_BASE_URL || "https://zkjngy7rdd.execute-api.us-east-1.amazonaws.com";

async function failureReason(n: Notice): Promise<string> {
  const f = n.failing!;
  // Review's own list starts at this week; the failures can be up to 14 days old, so ask from the day before the first one.
  const from = new Date((f.since ? Date.parse(f.since) : Date.now() - 14 * DAY) - DAY).toISOString().slice(0, 10);
  const response = await fetch("/api/planner/review", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ brand: n.brandSlug, action: "list", weekStart: from, weeks: 4 }) });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; posts?: Parameters<typeof newestFailure>[0] };
  if (!response.ok || !data.ok) return `Could not look up the reason: ${data.error || `HTTP ${response.status}`}`;
  const post = newestFailure(data.posts || [], f);
  if (!post) return "The failed posts are no longer in the plan.";
  const when = new Date(post.scheduledFor).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return `Last one, ${when}: ${post.failureReason || "no reason was recorded."}`;
}

// App-wide reminder on every page: logins about to expire, logins the daily 7 AM check found dead, and posts that keep failing.
export function ReconnectBanner() {
  const [notices, setNotices] = useState<Notice[]>([]);
  // Dismissed warnings stay away until the page is refreshed (Dean 2026-12-24), so nothing is stored.
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  useEffect(() => {
    // A connect flow comes back with a full page load, so the address at this moment says what was just reconnected.
    const q = new URLSearchParams(window.location.search);
    const just = q.get("connected") && q.get("brand") && q.get("network") ? { brand: q.get("brand")!, network: q.get("network")!, at: Date.now() } : null;
    const load = () => fetch(`${apiBaseUrl}/status/connections`, { cache: "no-store" })
      .then((r) => r.json() as Promise<BannerFeed>)
      .then((feed) => setNotices(withoutJustConnected(bannerNotices(feed), feed, just)))
      .catch(() => { /* keep what is shown; the next minute asks again */ });
    load();
    // Fixed logins drop off, and new problems show up, without a refresh.
    const t = setInterval(() => { if (!document.hidden) load(); }, 60_000);
    return () => clearInterval(t);
  }, []);
  // Same brand as the header dropdown: every brand's warnings on All Brands, only the picked brand's otherwise (Dean 2026-12-24).
  const { brandId } = brandInView(usePathname() || "/", useSearchParams().get("brand"));
  const visible = notices.filter((n) => !dismissed.includes(n.key) && (brandId === "all" || n.brandSlug === brandId));

  function toggleReason(n: Notice) {
    if (reasons[n.key]) return setReasons(({ [n.key]: _, ...rest }) => rest);
    setReasons((now) => ({ ...now, [n.key]: "Looking up the reason…" }));
    failureReason(n).catch(() => "Could not look up the reason. Try again in a moment.")
      .then((text) => setReasons((now) => (now[n.key] ? { ...now, [n.key]: text } : now)));
  }

  if (!visible.length) return null;
  return (
    <div className="reconnect-banner" role="status">
      {visible.map((n) => (
        <div key={n.key} className={`reconnect-banner-row countdown-${n.level}`}>
          <div>
            <b>{n.network} ({n.brand})</b> {n.text}{" "}
            {/* A plain link, not next/link: on Connections already, a same-address soft navigation did nothing. */}
            {n.href && <a href={n.href}>Reconnect</a>}
            {n.failing && <button type="button" className="reconnect-banner-why" aria-expanded={!!reasons[n.key]} onClick={() => toggleReason(n)}>
              {reasons[n.key] ? "Hide" : "See why"}</button>}
            {reasons[n.key] && <p>{reasons[n.key]}</p>}
          </div>
          <button type="button" className="reconnect-banner-dismiss" onClick={() => setDismissed((now) => [...now, n.key])}
            aria-label={`Dismiss the ${n.network} warning for ${n.brand}`}>Dismiss ✕</button>
        </div>
      ))}
    </div>
  );
}
