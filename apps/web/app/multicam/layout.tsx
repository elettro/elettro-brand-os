import { requireSession } from "@/lib/page-guards";
import { redirect } from "next/navigation";

export default async function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  const who = await requireSession();
  if (!who.owner && !who.delegated) redirect("/");
  return children;
}
