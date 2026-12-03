import { featuredRuntime, serviceIdentities } from "@/modules/site-featured/operational/runtime";
import { authenticateService } from "@/modules/site-featured/operational/service-auth";
import { createOperationalV4Port } from "@/modules/site-featured/operational/v4-port";
import { featuredFailure, featuredResponse, readJsonBody } from "@/modules/site-featured/operational/http";
import { need, parseCanonical } from "@/modules/site-featured/integration/generation-v1/canonical";
import type { GrantRef, MediaEvidence, Prepared, Receipt } from "@/modules/site-featured/integration/generation-v1/types";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  try {
    const r = featuredRuntime(), { raw, body } = await readJsonBody(request, 1100000);
    const principal = await authenticateService(request, raw, serviceIdentities(), r.store, Date.now(), r.policy.requestSkewMs);
    need(principal.kind !== "function", "FORBIDDEN", 403);
    need(Object.keys(body).every(x => ["action", "attemptId", "envelopeUtf8", "grant", "prepared", "receiptUtf8", "evidence"].includes(x)), "INVALID_COMMAND");
    const port = createOperationalV4Port(r.gateway, () => principal);
    if (body.action === "work") {
      need(principal.capabilities.includes("work"), "FORBIDDEN", 403);
      const s = await r.gateway.read();
      const work = Object.entries(s.state.requests).filter(([decision, request]) =>
        !Object.values(s.state.attempts).some(a => a.decisionRef === decision && ["accepted", "failed"].includes(a.outcome)) &&
        s.state.ui.campaigns.some(c => c.id === request.campaignId && c.pending?.revision === request.revision && c.pending.kind === s.state.decisions[decision].operation));
      // This is the coordinator's durable pending work, consumed by the ONE V4
      // executor. There is no cron, deployment sender or second queue here.
      const required = new Set(work.flatMap(([, request]) => JSON.parse(JSON.parse(request.rawEnvelope).catalog.utf8).campaigns.map((c: { approval: { mediaSha256: string | null } }) => c.approval.mediaSha256).filter(Boolean)));
      return featuredResponse({ requests: Object.fromEntries(work), pendingAttemptId: s.pendingAttemptId,
        sealedMedia: Object.fromEntries(Object.entries(s.state.sealedMedia).filter(([hash]) => required.has(hash))) });
    }
    if (body.action === "admit") {
      need(typeof body.envelopeUtf8 === "string" && typeof body.attemptId === "string", "INVALID_COMMAND");
      return featuredResponse({ grant: await port.admit(principal, { bytes: Buffer.from(body.envelopeUtf8), attemptId: body.attemptId }) });
    }
    need(["prepare", "activate", "prove", "accept", "abort"].includes(String(body.action)) && typeof body.attemptId === "string" && body.grant, "OPERATION_NOT_ENABLED", 403);
    const receipt = typeof body.receiptUtf8 === "string" ? parseCanonical(body.receiptUtf8, 131072) as unknown as Receipt : undefined;
    const result = await port.mutate(principal, String(body.action), { attemptId: body.attemptId, grant: body.grant as GrantRef, prepared: body.prepared as Prepared | undefined, receipt, evidence: body.evidence as MediaEvidence | undefined });
    return featuredResponse({ result: result ?? null });
  } catch (error) { return featuredFailure(error); }
}
