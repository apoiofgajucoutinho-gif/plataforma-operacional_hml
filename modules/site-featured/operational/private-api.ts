import { canonical, clone, digest, GenerationError, need } from "../integration/generation-v1/canonical";
import { schema } from "../integration/generation-v1/contracts";
import type { Json, PrivateRequest, PrivateResponse } from "../integration/generation-v1/types";
import type { Principal } from "./types";
import { OperationalFeaturedGateway } from "./gateway";

/** Authentication failures also preserve the closed private response envelope. */
export function privateFailure(value: unknown, error: unknown): PrivateResponse | null {
  try { schema("privateRequest", value); } catch { return null; }
  const r = value as PrivateRequest, e = error instanceof GenerationError ? error : new GenerationError("AUTHORITY_UNAVAILABLE", 503);
  const out: PrivateResponse = { schemaVersion: 1, requestId: r.requestId, operation: r.operation, targetId: r.targetId, resourceId: r.resourceId,
    status: e.status === 401 || e.status === 403 ? "denied" : "unavailable", data: null, checkedAt: null, checkNonce: null,
    error: { code: e.code, operation: r.operation, message: e.code, retryableOperation: e.status !== 401 && e.status !== 403 } };
  schema("privateResponse", out); return clone(out);
}

/** RC private v1 DTOs stay closed. HTTP service authentication is outside the body. */
export async function handlePrivate(gateway: OperationalFeaturedGateway, principal: Principal, value: unknown, now = Date.now()): Promise<PrivateResponse> {
  schema("privateRequest", value); const r = value as PrivateRequest, p = gateway.policy;
  const out: PrivateResponse = { schemaVersion: 1, requestId: r.requestId, operation: r.operation, targetId: r.targetId, resourceId: r.resourceId, status: "ok", data: null, checkedAt: null, checkNonce: null, error: null };
  try {
    gateway.gate(); need(r.targetId === p.targetId && r.resourceId === p.resourceId && principal.targetId === p.targetId && principal.resourceId === p.resourceId && principal.capabilities.includes(r.operation), "FORBIDDEN", 403);
    need(Math.abs(now - Date.parse(r.requestedAt)) <= p.requestSkewMs, "REQUEST_EXPIRED", 409);
    const s = await gateway.read(), payload = r.payload;
    if (r.operation === "read-active") {
      need(principal.kind === "function" && principal.pagesDeploymentId === p.source.pagesDeploymentId && payload.pagesDeploymentId === p.source.pagesDeploymentId, "RUNTIME_MISMATCH", 403);
      const head = s.state.activeHead, campaigns = s.state.activeCatalog?.campaigns || [];
      const authorization = head ? { revision: s.state.authorizationRevision, allowedRevisions: campaigns.map(x => ({ publicId: x.approval.publicItem.id, version: x.approval.publicItem.versao_publicacao })),
        authorizedMedia: campaigns.filter(x => x.approval.publicItem.imagem_url).map(x => ({ publicId: x.approval.publicItem.id, version: x.approval.publicItem.versao_publicacao, path: x.approval.publicItem.imagem_url, sha256: x.approval.mediaSha256 })) } : null;
      out.status = head ? "ok" : "bootstrap";
      out.data = { head, authorization, readAuthorityRef: "read-" + digest(canonical({ head, at: now, nonce: payload.checkNonce })) } as unknown as Json;
      out.checkNonce = String(payload.checkNonce);
    } else if (r.operation === "confirm-public") {
      const { checkedAt, ...data } = await gateway.confirmPublic(principal, payload); out.data = data as unknown as Json; out.checkedAt = checkedAt; out.checkNonce = String(payload.checkNonce);
    } else if (r.operation === "read-heads") {
      need(principal.kind !== "function", "FORBIDDEN", 403);
      out.data = { activeHead: s.state.activeHead, confirmedHead: s.state.confirmedHead, pendingAttemptId: s.pendingAttemptId, authorizationRevision: s.state.authorizationRevision } as unknown as Json;
    } else {
      need(principal.kind !== "function", "FORBIDDEN", 403);
      const a = s.state.attempts[String(payload.attemptId)]; need(a, "ATTEMPT_NOT_FOUND", 404);
      need(payload.candidateId === a.envelope.candidateId && payload.idempotencyKey === a.envelope.idempotencyKey && payload.originalWriterEpoch === a.envelope.writerEpoch && payload.envelopeSha256 === a.envelopeSha256 && payload.inputsFingerprintSha256 === a.envelope.inputsFingerprintSha256, "IMMUTABLE_BINDING_CONFLICT", 409);
      if (r.operation === "read-acceptance") {
        need(a.receipt?.receiptId === payload.receiptId && digest(canonical(a.receipt)) === payload.receiptSha256, "RECEIPT_BINDING_CONFLICT", 409);
        out.data = { historicalResponse: await gateway.historical(principal, a.attemptId) } as unknown as Json;
      } else {
        const recovered = await gateway.recover(principal, a.attemptId, Number(payload.expectedGrantRevision));
        const current = "state" in recovered ? recovered.state.attempts[a.attemptId] : a;
        const effect = current.activation && current.prepared ? { ...current.activation, generationId: current.prepared.generationId, generationManifestSha256: current.prepared.generationManifestSha256, attemptId: a.attemptId } : null;
        out.data = { grant: current.ack ? null : current.grant, resolution: current.ack ? "already-accepted" : effect ? "effect-recorded" : "continue-same-attempt", effect, historicalAcceptance: current.ack } as unknown as Json;
      }
    }
    out.checkedAt ||= new Date(now).toISOString();
  } catch (error) {
    const e = error instanceof GenerationError ? error : new GenerationError("AUTHORITY_UNAVAILABLE", 503);
    out.status = e.status === 404 ? e.code === "MEDIA_NOT_AUTHORIZED" ? "denied" : "not-found" : e.status === 401 || e.status === 403 ? "denied" : e.status === 409 ? "conflict" : "unavailable";
    out.data = null; out.checkNonce = null; out.checkedAt = e.status === 409 || e.code === "MEDIA_NOT_AUTHORIZED" ? new Date(now).toISOString() : null;
    out.error = { code: e.code, operation: r.operation, message: e.code, retryableOperation: out.status === "unavailable" || out.status === "conflict" };
  }
  schema("privateResponse", out); return clone(out);
}
