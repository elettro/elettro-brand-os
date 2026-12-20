import { selectedBrands } from "@/lib/brand-access";
import { brandConfigs } from "@/lib/brand-config";
import Link from "next/link";
import { getAssets } from "@/lib/dev-api-server";
import { requireSession, scopeOf } from "@/lib/page-guards";
import { AssetLibraryClient } from "./asset-library-client";

export default async function AssetsPage({ searchParams }: { searchParams: Promise<{ brand?: string }> }) {
  const who = await requireSession();
  const { brand } = await searchParams;
  const single = brand && brand !== "all" ? brand : "";
  const ids = selectedBrands(who, brandConfigs.map(b => b.id), single);
  let assets: Awaited<ReturnType<typeof getAssets>>["assets"] = [];
  try {
    if (ids.length) {
      assets = (await getAssets(single ? ids : scopeOf(who))).assets;
      if (single || !who.owner) assets = assets.filter(a => ids.includes(a.brandSlug));
    }
  } catch {
    assets = [];
  }

  return (
    <main className="main">
      <div className="topbar">
        <div>
          <div className="eyebrow">Content</div>
          <h1>Asset Library</h1>
          <p className="muted">Live indexed assets from Dropbox and Shopify. Source files remain in their original libraries.</p>
        </div>
        {who.owner && <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Link className="status-chip" href="/assets/shopify">Shopify</Link>
          <Link className="status-chip" href="/assets/needs-metadata">Needs Metadata</Link>
          <Link className="status-chip" href={single ? "/assets/add?brand=" + encodeURIComponent(single) : "/assets/add"}>Add Assets</Link>
        </div>}
      </div>

      <AssetLibraryClient key={single} assets={assets} />
    </main>
  );
}
