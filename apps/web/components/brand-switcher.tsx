"use client";

import { usePathname, useSearchParams } from "next/navigation";

export type BrandOption = {
  id: string;
  name: string;
  timezone: string;
};

// Pages that always show one brand (no "all brands" view) and open on this one when ?brand= is absent.
const SINGLE_BRAND_PAGES = ["/calendar", "/review", "/planner", "/ar", "/multicam", "/link-in-bio", "/fine-tuning"];
const DEFAULT_SINGLE_BRAND = "stashbox";
// Pages whose content belongs to one brand only: the dropdown offers just that brand (Dean 2026-12-11: the Estimate Builder
// is Elettro's own services and pricing, not All brands info).
const FIXED_BRAND_PAGES: Record<string, string> = { "/admin/estimate-builder": "elettro" };

/** What the dropdown shows for this address: a brand id, or "all". The login banner uses it too, so both always agree. */
export function brandInView(pathname: string, requested: string | null) {
  const fixed = Object.entries(FIXED_BRAND_PAGES).find(([p]) => pathname.startsWith(p))?.[1];
  const singleBrand = !!fixed || SINGLE_BRAND_PAGES.some((p) => pathname.startsWith(p));
  const fallback = fixed ?? (singleBrand ? DEFAULT_SINGLE_BRAND : "all");
  return { fixed, singleBrand, fallback, brandId: fixed ?? (requested || fallback) };
}

// The header dropdown and each page's own brand row share one value: the ?brand= query.
export function BrandSwitcher({
  brands
}: {
  brands: BrandOption[];
}) {
  const pathname = usePathname() || "/";
  const params = useSearchParams();
  const { fixed, singleBrand, fallback } = brandInView(pathname, params.get("brand"));
  const options = fixed ? brands.filter((b) => b.id === fixed) : brands;
  const requested = params.get("brand") ?? "";
  const brandId = options.some((b) => b.id === requested) ? requested : options.some((b) => b.id === fallback) ? fallback : options[0]?.id ?? "";

  return (
    <select
      className="brand-select"
      aria-label="Select brand"
      value={brandId}
      onChange={(event) => {
        if (singleBrand && event.target.value === "all") {
          window.location.assign("/");
          return;
        }
        const next = new URLSearchParams(params.toString());
        // One-shot result params from a connect/disconnect redirect belong to the brand that was just handled; carrying them over made
        // the Connections page paint that handle on the newly picked brand (Dean 2026-11-07: Elettro showed @stashboxband).
        for (const key of ["connected", "disconnected", "network", "expires", "error", "posted", "at"]) next.delete(key);
        if (event.target.value === "all") next.delete("brand");
        else next.set("brand", event.target.value);
        const query = next.toString();
        // A full page load, not router.push: a soft navigation keeps client state (Review holds the old brand's plan in
        // useState), so the page kept showing the previous brand's accounts and posts under the new brand's name (Dean 2026-11-06).
        window.location.assign(query ? `${pathname}?${query}` : pathname);
      }}
    >
      {options.map((brand) => (
        <option key={brand.id} value={brand.id}>
          {brand.name}
        </option>
      ))}
    </select>
  );
}
