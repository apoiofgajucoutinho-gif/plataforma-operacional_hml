import { notFound } from "next/navigation";
import { FeaturedWorkspace } from "@/modules/site-featured/components/FeaturedWorkspace";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Destaques do Site · Homologação",
  robots: { index: false, follow: false },
};

export default async function FeaturedPage() {
  if (process.env.JULIANA_FEATURED_HML_ENABLED !== "true") notFound();
  const { featuredAccess } = await import("@/modules/site-featured/operational/runtime");
  const { actor } = await featuredAccess();
  return <FeaturedWorkspace initialRole={actor.role} operational />;
}
