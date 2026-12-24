"use client";

import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useEffect, useState } from "react";
import { bannerNotices, type BannerFeed, type Notice } from "@/lib/token-expiry";

const apiBaseUrl = process.env.NEXT_PUBLIC_BRAND_OS_API_BASE_URL || "https://zkjngy7rdd.execute-api.us-east-1.amazonaws.com";

// App-wide reminder on every page: logins about to expire, logins the daily 7 AM check found dead, and posts that keep failing.
export function ReconnectBanner() {
  const [notices, setNotices] = useState<Notice[]>([]);
  useEffect(() => {
    fetch(`${apiBaseUrl}/status/connections`, { cache: "no-store" })
      .then((r) => r.json() as Promise<BannerFeed>)
      .then((feed) => setNotices(bannerNotices(feed)))
      .catch(() => setNotices([]));
  }, []);
  const selected = useSearchParams().get("brand");
  const visible = selected && selected !== "all" ? notices.filter((n) => n.brandSlug === selected) : notices;
  if (!visible.length) return null;
  return (
    <div className="reconnect-banner" role="status">
      {visible.map((n) => (
        <div key={n.network + n.brandSlug} className={`reconnect-banner-row countdown-${n.level}`}>
          <b>{n.network} ({n.brand})</b> {n.text}{" "}
          <Link href={`${n.page}?brand=${encodeURIComponent(n.brandSlug)}`}>{n.action}</Link>
        </div>
      ))}
    </div>
  );
}
