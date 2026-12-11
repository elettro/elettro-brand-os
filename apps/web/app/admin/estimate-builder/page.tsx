import { redirect } from "next/navigation";
import { authenticated, session } from "@/lib/cognito-auth";

export const metadata = { title: "Estimate Builder | Elettro OS", robots: { index: false, follow: false } };

// Private owner-only playground for services, pricing, packages and estimates.
// Standalone: the estimator is a self-contained page shown in a frame, with no data, APIs or accounts behind it.
// Elettro's own services and pricing: the page belongs to the Elettro brand only, so any other ?brand= is put back to Elettro.
export default async function EstimateBuilderPage({ searchParams }: { searchParams: Promise<{ brand?: string }> }) {
  if (!(await authenticated())) {
    // Signed in but not the owner (a client): nothing here for them, send them home.
    if (await session()) redirect("/");
    redirect("/api/auth/login");
  }
  if ((await searchParams).brand !== "elettro") redirect("/admin/estimate-builder?brand=elettro");
  return <iframe src="/admin/estimate-builder/frame" title="Elettro Estimate Builder" style={{ display: "block", width: "100%", height: "calc(100vh - 60px)", border: 0 }} />;
}
