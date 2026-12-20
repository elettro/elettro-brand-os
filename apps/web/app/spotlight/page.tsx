import { redirect, notFound } from "next/navigation";
import { selectedBrands } from "@/lib/brand-access";
import { session } from "@/lib/cognito-auth";
import { SPOTLIGHTS } from "@/lib/planner-review";

// Spotlights (Dean, 2026-12-04): promote one finished video everywhere, in rounds, approved by hand. Owner or delegated admin.
export default async function SpotlightsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const who = await session();
  if (!who) redirect("/api/auth/login");
  if (!who.owner && !who.delegated) notFound();
  const { brand } = await searchParams;
  const campaigns = SPOTLIGHTS.filter(item => selectedBrands(who, item.brands, brand).length > 0);
  if (!campaigns.length) return <main className="main"><h1>Spotlight</h1><p className="card">No campaigns for the selected brand.</p></main>;
  const q = brand ? `?brand=${encodeURIComponent(brand)}` : "";
  return <main className="main">
    <div className="eyebrow">Publishing · Spotlight</div>
    <h1>Spotlight</h1>
    <p className="muted">Promote one video on every network: the video itself first, then link posts to its page, then a reminder a week later. Every post is written out for you to edit, skip or approve.</p>
    <div className="hol-cards">
      {campaigns.map((s) => <a key={s.key} className="hol-tile" href={`/spotlight/${s.key}${q}`}>
        <div className="eyebrow">{s.label}</div>
        <h2>{s.name}</h2>
        <span className="muted">Open the {s.name} posts →</span>
      </a>)}
    </div>
  </main>;
}
