import { requireSession } from "@/lib/page-guards";
import { canAccessBrand, canHostMultiCam } from "@/lib/brand-access";
import { notFound } from "next/navigation";
import { brandConfigs } from "@/lib/brand-config";
import { MULTICAM_BRANDS, MULTICAM_PUBLIC_ORIGIN, multicamBrandFor } from "@/lib/multicam";
import { MultiCamHost } from "./multicam-host";

export const metadata = { title: "MultiCam · Elettro OS" };
export const dynamic = "force-dynamic";

// The header brand switcher (?brand=) picks the brand; the page shows only that brand's sessions (Dean 2026-12-11:
// Stashbox shows were listed under every brand because the page kept its own brand menu, default Stashbox).
export default async function MultiCamPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { brand: requested } = await searchParams;
  const who = await requireSession();
  const assigned = brandConfigs.filter(b => canAccessBrand(who, b.id));
  const enabled = MULTICAM_BRANDS.filter(id => canHostMultiCam(who, id, MULTICAM_BRANDS));
  const id = requested && requested !== "all" ? requested : enabled[0] ?? assigned[0]?.id;
  if (!id || !assigned.some(b => b.id === id) || (!who.owner && !who.delegated)) notFound();
  const brand = multicamBrandFor(id);
  const name = brandConfigs.find((b) => b.id === brand.id)?.name || brand.id;
  if (!brand.enabled || !enabled.includes(brand.id)) {
    return <main className="main"><div className="eyebrow">Workspace</div><h1>MultiCam</h1>
      <p>MultiCam isn&apos;t switched on for {name} yet.</p></main>;
  }
  return <MultiCamHost key={brand.id} brand={brand.id} brandName={name} publicOrigin={MULTICAM_PUBLIC_ORIGIN} />;
}
