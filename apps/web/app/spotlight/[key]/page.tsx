import { redirect, notFound } from "next/navigation";
import { session } from "@/lib/cognito-auth";
import { canAccessBrand, selectedBrands } from "@/lib/brand-access";
import { brandConfigs } from "@/lib/brand-config";
import { SPOTLIGHTS, type SpotlightList, reviewCall } from "@/lib/planner-review";
import { SpotlightClient } from "./spotlight-client";

// One spotlight: each brand's drafts in rounds (the video, link posts, in case you missed it). Owner or delegated admin.
export default async function SpotlightPage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const who = await session();
  if (!who) redirect("/api/auth/login");
  if (!who.owner && !who.delegated) notFound();
  const { key } = await params;
  const spotlight = SPOTLIGHTS.find((s) => s.key === key);
  if (!spotlight) notFound();
  const { brand: requested } = await searchParams;
  const allowed = spotlight.brands.filter((id) => canAccessBrand(who, id));
  const single = requested && requested !== "all" ? requested : "";
  const wanted = selectedBrands(who, allowed, single);
  if (!wanted.length) return <main className="main"><h1>Spotlight</h1>
    <p className="card">No posts for this campaign under the selected brand.</p></main>;
  const results = await Promise.all(wanted.map(async (brand) => {
    try {
      const { data } = await reviewCall<SpotlightList>({ brand, action: "spotlight-list", key });
      return data.ok && data.brand === brand ? data : null;
    } catch { return null; }
  }));
  const lists = results.filter((l): l is SpotlightList => !!l);
  const names = Object.fromEntries(brandConfigs.filter(b => wanted.includes(b.id)).map((b) => [b.id, b.name]));
  return <main className="main">
    <div className="eyebrow"><a href={single ? "/spotlight?brand=" + encodeURIComponent(single) : "/spotlight"}>Spotlight</a> · {spotlight.name}</div>
    <h1>{spotlight.name}</h1>
    <p className="muted">Round 1 posts the video itself on every video network. Round 2, two days later, shares a link to its page on Facebook, LinkedIn, Threads, Bluesky and Mastodon (never X or Instagram). Round 3, a week after the start, is an &quot;in case you missed it&quot; post. Captions never carry a link. Approving puts a post on the Calendar for that network&apos;s connected account.</p>
    {lists.length === 0 ? <p className="card" style={{ marginTop: 16 }}>No {spotlight.name} drafts could be loaded.</p>
      : <SpotlightClient key={single || "all"} spotlight={spotlight.key} initial={lists} names={names} />}
  </main>;
}
