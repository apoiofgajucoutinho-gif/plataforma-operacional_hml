import { featuredAccess } from "@/modules/site-featured/operational/runtime";
import { featuredFailure, featuredResponse } from "@/modules/site-featured/operational/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    const { gateway, actor } = await featuredAccess();
    if (actor.role !== "ADMIN") return featuredResponse({ error: "ADMIN_REQUIRED" }, 403);
    const s = await gateway.read(), counts: Record<string, number> = {};
    for (const attempt of Object.values(s.state.attempts)) counts[attempt.outcome] = (counts[attempt.outcome] || 0) + 1;
    const reconciliationRequired = !!s.pendingAttemptId && !!s.leaseUntil && Date.parse(s.leaseUntil) <= Date.now();
    return featuredResponse({ environment: "hml", scope: "featured-only", revision: s.revision, fence: s.fence, updatedAt: s.updatedAt,
      pending: !!s.pendingAttemptId, reconciliationRequired, attempts: counts, activeRevision: s.state.activeHead?.activationRevision || null,
      confirmedRevision: s.state.confirmedHead?.activationRevision || null, remotePublicationEnabled: false,
      immutableReader: "pending-v4-operational-binding" });
  } catch (error) { return featuredFailure(error); }
}
