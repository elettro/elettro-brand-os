import { brandConfigs } from "@/lib/brand-config";
import { MULTICAM_BRANDS, MULTICAM_PUBLIC_ORIGIN, multicamBrandFor } from "@/lib/multicam";
import { MultiCamHost } from "./multicam-host";

export const metadata = { title: "MultiCam · Elettro OS" };
export const dynamic = "force-dynamic";

// The header brand switcher (?brand=) picks the brand; the page shows only that brand's sessions (Dean 2026-12-11:
// Stashbox shows were listed under every brand because the page kept its own brand menu, default Stashbox).
export default async function MultiCamPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { brand: requested } = await searchParams;
  const brand = multicamBrandFor(requested);
  const name = brandConfigs.find((b) => b.id === brand.id)?.name || brand.id;
  if (!brand.enabled) {
    return <main className="main"><div className="eyebrow">Workspace</div><h1>MultiCam</h1>
      <p>MultiCam isn&apos;t switched on for {name} yet. It runs for {MULTICAM_BRANDS.map((b) => brandConfigs.find((c) => c.id === b)?.name || b).join(" and ")}; pick one of those in the brand menu at the top.</p></main>;
  }
  return <MultiCamHost key={brand.id} brand={brand.id} brandName={name} publicOrigin={MULTICAM_PUBLIC_ORIGIN} />;
}
