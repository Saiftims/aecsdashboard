import { redirect } from "next/navigation";
import { CsWorkspace } from "@/components/cs-workspace";
import { csPortfolio } from "@/lib/cs-portfolio";
import { currentAppUser } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function CsPage() {
  const user = await currentAppUser();
  if (!user) redirect("/login");

  const portfolio = await csPortfolio();
  return <CsWorkspace data={portfolio} />;
}
