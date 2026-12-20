"use client";

import { DELEGATED_SECTIONS } from "@/lib/brand-access";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { BrandSwitcher } from "@/components/brand-switcher";
import { NavLink } from "@/components/nav-link";
import { ReconnectBanner } from "@/components/reconnect-banner";
import { brandConfigs } from "@/lib/brand-config";

// One frame for every logged-in page: header on top, grouped rail on the left.
// Items without an href are planned pages, shown greyed as "soon".
type NavItem = { label: string; href?: string; badge?: string; children?: Array<{ label: string; href: string }> };
type NavSection = { label: string; items: NavItem[] };
const NAV: NavSection[] = [
  { label: "Workspace", items: [
    { label: "Dashboard", href: "/" },
    { label: "Assets", href: "/assets" },
    { label: "Upload", href: "/assets/add" },
    { label: "Content Pool", href: "/content-pool" },
    { label: "Link In Bio", href: "/link-in-bio" },
    { label: "MultiCam", href: "/multicam" }
  ] },
  { label: "Publishing", items: [
    { label: "Review", href: "/review" },
    { label: "Holidays", href: "/holidays" },
    { label: "Spotlight", href: "/spotlight" },
    { label: "Calendar", href: "/calendar" },
    { label: "Connections", href: "/connections" }
  ] },
  { label: "Intelligence", items: [
    { label: "Analytics", href: "/analytics" },
    { label: "Fine Tuning", href: "/fine-tuning", badge: "New" }
  ] },
  { label: "Settings", items: [
    { label: "Brands" }
  ] },
  // Super admin only (owner): hidden from every client in CLIENT_NAV, and the page and its API are owner-only on the server.
  { label: "Admin", items: [
    { label: "AI Gateway", href: "/ai-gateway" },
    { label: "Planner", href: "/planner" },
    { label: "Estimate Builder", href: "/admin/estimate-builder" },
    { label: "Bugs", href: "/bugs" }
  ] }
];

// The AR section: shown to the owner always, and to a client only when one of their brands has AR on.
const AR_SECTION: NavSection = { label: "AR", items: [
  { label: "Experiences", href: "/ar" },
  { label: "Actions" },
  { label: "Scan sets", href: "/ar/sets" },
  { label: "QR codes", href: "/ar/qr" },
  { label: "Settings" }
] };

// Pages that stand alone (sign-in errors) keep no frame.
const BARE = ["/auth", "/welcome", "/mc/", "/bio", "/link-bio"];

const BRANDS = [{ id: "all", name: "All brands", timezone: "" }, ...brandConfigs.map(({ id, name, timezone }) => ({ id, name, timezone }))];

// What a user who is not the owner (a client) sees in the rail. Pages not listed show greyed as "soon";
// each follow-up that opens a page for clients flips it to "active" here.
const CLIENT_NAV: Record<string, "active" | "soon" | "hidden"> = {
  "/assets/add": "hidden",
  "/": "active", "/ar": "active", "/ar/qr": "active", "/ar/sets": "active", "/review": "active", "/calendar": "active", "/assets": "active", "/content-pool": "active", "/link-in-bio": "active", "/connections": "active", "/fine-tuning": "active",
  "/multicam": "hidden", "/holidays": "hidden", "/spotlight": "hidden", "/ai-gateway": "hidden", "/planner": "hidden", "/admin/estimate-builder": "hidden", "/bugs": "hidden", "/analytics": "hidden"
};

// Who is signed in: owner sees everything; a client sees only the listed brands.
type Scope = { delegated: boolean; owner: boolean; superAdmin: boolean; brands: string[] | null };

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/";
  const [scope, setScope] = useState<Scope | null>(null);
  const [showAr, setShowAr] = useState(false);
  const bare = pathname === "/mc" || BARE.some((p) => pathname.startsWith(p));
  useEffect(() => {
    if (bare) return;
    const refresh = () => fetch("/api/auth/status", { cache: "no-store" })
      .then((r) => r.json() as Promise<{ signedIn?: boolean; delegated?: boolean; owner?: boolean; superAdmin?: boolean; brands?: string[] | null }>)
      .then((s) => setScope(s.signedIn ? { delegated: !!s.delegated, owner: !!s.owner, superAdmin: !!s.superAdmin, brands: s.brands ?? null } : null))
      .catch(() => setScope(null));
    void refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [bare]);
  useEffect(() => {
    if (bare || !scope) return;
    if (scope.owner) { setShowAr(true); return; }
    fetch("/api/ar/brands", { cache: "no-store" })
      .then((r) => r.json() as Promise<{ brands?: string[] }>)
      .then((d) => setShowAr((d.brands?.length ?? 0) > 0))
      .catch(() => setShowAr(false));
  }, [bare, scope]);
  if (bare) return <>{children}</>;
  const client = !!scope && !scope.owner;
  const itemState = (item: NavItem) => scope?.delegated && item.href && DELEGATED_SECTIONS.includes(item.href) ? "active" : item.href === "/bugs" && !scope?.superAdmin ? "hidden" : (item.children ? (client ? "hidden" : "active") : !client ? "active" : item.href ? CLIENT_NAV[item.href] ?? "soon" : "soon");
  const brands = scope?.owner ? BRANDS : BRANDS.filter(b => b.id === "all" || scope?.brands?.includes(b.id));
  // Upload (/assets/add) sits under /assets, so Assets is not also lit on it.
  const isActive = (href: string) => (href === "/" || href === "/ar" ? pathname === href : href === "/assets" && pathname.startsWith("/assets/add") ? false : pathname.startsWith(href));

  return (
    <div className="app">
      <header className="app-header">
        <Link className="brandmark" href="/" aria-label="Elettro OS home"><img src="/brand/elettro-logo-white.png" alt="Elettro" width="407" height="161" /><span>OS</span></Link>
        <div className="app-header-tools">
          {scope && <Suspense fallback={null}><BrandSwitcher brands={brands} /></Suspense>}
          <a className="app-ar" href="https://elettro.com/ar/" target="_blank" rel="noreferrer">AR</a>
          <a className="app-live" href="https://elettro.com/dash/" target="_blank" rel="noreferrer">
            <i aria-hidden="true" /> Live status
          </a>
          {client && !scope?.delegated && <a className="app-logout" href="/api/auth/login" title="Sign in again to load updated brand permissions">Refresh access</a>}
          <a className="app-logout" href="/api/auth/logout">Log out</a>
        </div>
      </header>
      <div className="shell">
        <nav className="sidebar" aria-label="Main">
          {(showAr ? [...NAV.slice(0, 2), AR_SECTION, ...NAV.slice(2)] : NAV).filter((section) => section.items.some((item) => itemState(item) !== "hidden")).map((section) => (
            <div className="nav-section" key={section.label}>
              <div className="nav-label">{section.label}</div>
              {section.items.filter((item) => itemState(item) !== "hidden").map((item) =>
                item.children ? (
                  <details className="nav-drop" key={item.label} open={item.children.some((c) => isActive(c.href))}>
                    <summary className="nav-item">{item.label}</summary>
                    {item.children.map((c) => (
                      <Suspense key={c.label} fallback={<Link href={c.href} className={`nav-item nav-sub${isActive(c.href) ? " active" : ""}`}>{c.label}</Link>}>
                        <NavLink href={c.href} className={`nav-item nav-sub${isActive(c.href) ? " active" : ""}`}>{c.label}</NavLink>
                      </Suspense>
                    ))}
                  </details>
                ) :
                item.href && itemState(item) === "active" ? (
                  <Suspense key={item.label} fallback={<Link href={item.href} className={`nav-item${isActive(item.href) ? " active" : ""}`}>{item.label}{item.badge && <small className="nav-new">{item.badge}</small>}</Link>}>
                    <NavLink href={item.href} className={`nav-item${isActive(item.href) ? " active" : ""}`}>
                      {item.label}{item.badge && <small className="nav-new">{item.badge}</small>}
                    </NavLink>
                  </Suspense>
                ) : (
                  <span key={item.label} className="nav-item soon" aria-disabled="true">
                    {item.label} <small>soon</small>
                  </span>
                )
              )}
            </div>
          ))}
          {scope?.superAdmin && (
            <div className="nav-bottom">
              <Link href="/bugs" className={`nav-item${isActive("/bugs") ? " active" : ""}`}>Bug Tracker</Link>
            </div>
          )}
        </nav>
        <div className="app-content">{scope?.owner && <Suspense fallback={null}><ReconnectBanner /></Suspense>}{children}</div>
      </div>
    </div>
  );
}
