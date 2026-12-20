import { redirect } from "next/navigation";
import { session } from "@/lib/cognito-auth";
import { brandConfigs } from "@/lib/brand-config";
import { reviewCall } from "@/lib/planner-review";
import { FINE_TUNING_BRANDS, type FtState } from "@/lib/fine-tuning";
import { FineTuning } from "./fine-tuning";
import "./fine-tuning.css";

export const metadata = { title: "Fine Tuning · Elettro OS" };
export const dynamic = "force-dynamic";

// Fine Tuning (Dean, 2026-12-11): each brand's intelligence notes, split into their sections, editable in place.
// One brand at a time, picked by ?brand= (the header switcher and the row of brand pills share it). Owner: every brand;
// a client: their own brands only.
export default async function FineTuningPage({ searchParams }: { searchParams: Promise<{ brand?: string }> }) {
  const who = await session();
  if (!who) redirect("/api/auth/login");
  const brands = brandConfigs.filter((b) => FINE_TUNING_BRANDS.includes(b.id) && (who.owner || who.brands.includes(b.id))).map((b) => ({ id: b.id as string, name: b.name as string }));
  const requested = (await searchParams).brand;
  if (requested && requested !== "all" && !brands.map(b => b.id).includes(requested))
    return <main className="main"><h1>Fine Tuning</h1><p className="card">This feature is unavailable for the selected brand.</p></main>;
  const brand = brands.find((b) => b.id === requested) ?? brands.find((b) => b.id === "stashbox") ?? brands[0];

  const header = <>
    <div className="eyebrow">Intelligence · Fine Tuning</div>
    <h1>Fine Tuning</h1>
    <p className="muted ft-sub">Fine tune your brand&apos;s personality.</p>
  </>;
  if (!brand) return <main className="main">{header}<p className="muted">No brand on this account has notes to tune yet.</p></main>;

  let state: FtState | null = null;
  let failed = "";
  try {
    const r = await reviewCall<FtState>({ brand: brand.id, action: "fine-tuning-get", name: brand.name });
    if (r.data.ok) state = r.data;
    else failed = r.data.error || "The API did not answer";
  } catch {
    failed = "Elettro OS could not reach the API";
  }

  return <main className="main ft-main">
    <div className="ft-head">
      <div>{header}</div>
      <nav className="review-brands" aria-label="Brand">
        {brands.map((b) => <a key={b.id} href={`/fine-tuning?brand=${b.id}`} className={b.id === brand.id ? "active" : undefined}>{b.name}</a>)}
      </nav>
    </div>
    {state
      ? <FineTuning key={brand.id} brand={brand.id} brandName={brand.name} initial={state} />
      : <p className="ft-note bad" role="alert">The notes for {brand.name} could not be loaded: {failed}.</p>}
  </main>;
}
