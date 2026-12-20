// Who may see which brand. Cognito owns the accounts: a user in the "owner" group (or the owner email) sees every
// brand; anyone else sees only the brands whose "brand-<id>" group they belong to. Kept free of Next.js imports so the
// plain Node tests can load it.

export const OWNER_GROUP = "owner";
export const BRAND_GROUP_PREFIX = "brand-";

export type Access = { owner: boolean; delegated?: boolean; brands: string[] };

export function accessFromClaims(email: string, groups: unknown, ownerEmail: string, knownBrands: readonly string[]): Access {
  const names = Array.isArray(groups) ? groups.filter((g): g is string => typeof g === "string") : [];
  const owner = (!!ownerEmail && email.toLowerCase() === ownerEmail.toLowerCase()) || names.includes(OWNER_GROUP);
  const brands = [...new Set(
    names.filter((g) => g.startsWith(BRAND_GROUP_PREFIX)).map((g) => g.slice(BRAND_GROUP_PREFIX.length)).filter((id) => knownBrands.includes(id))
  )];
  if (!owner && names.includes("delegated-admin") && brands.length) return { owner, brands, delegated: true };
  return { owner, brands };
}

// What the signed session cookie stores: "*" for the owner, else a comma-separated brand list.
export function encodeScope(access: Access): string {
  return access.owner ? "*" : (access.delegated ? "admin:" : "") + access.brands.join(",");
}

// Sessions signed before brand access existed carry no scope; they keep working for the owner email only.
export function decodeScope(scope: string | undefined, email: string, ownerEmail: string): Access | null {
  if (scope === undefined) return ownerEmail && email.toLowerCase() === ownerEmail.toLowerCase() ? { owner: true, brands: [] } : null;
  if (scope === "*") return { owner: true, brands: [] };
  const delegated = scope.startsWith("admin:");
  const brands = (delegated ? scope.slice(6) : scope).split(",").filter(Boolean);
  if (delegated && brands.length) return { owner: false, brands, delegated: true };
  return brands.length ? { owner: false, brands } : null;
}

export function canAccessBrand(access: Access | null, brand: string): boolean {
  return !!access && (access.owner || access.brands.includes(brand));
}

export function visibleBrands<T extends { id: string }>(access: Access | null, all: readonly T[]): T[] {
  return all.filter((b) => canAccessBrand(access, b.id));
}

// Intersect the user's grants and the feature's supported brands before loading data.
// An explicit unsupported selection must never widen to the full list.
export function selectedBrands(access: Access, supported: readonly string[], requested?: string): string[] {
  return supported.filter(id => canAccessBrand(access, id) &&
    (!requested || requested === "all" || requested === id));
}

export const DELEGATED_SECTIONS = ["/holidays", "/spotlight", "/analytics", "/multicam"];

export function canHostMultiCam(who: Access, brand: string, enabled: readonly string[]): boolean {
  return (who.owner || who.delegated === true) && enabled.includes(brand) && canAccessBrand(who, brand);
}
