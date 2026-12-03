import { randomUUID } from "node:crypto";
import { canonical, clone, digest, equal, etag, need, parseCanonical } from "../integration/generation-v1/canonical";
import { fingerprint, safeDestination, schema, selectWithV4Rules, validateAck } from "../integration/generation-v1/contracts";
import type { Approval, Catalog, Envelope, GrantRef, Media, MediaEvidence, Prepared, Proof, Receipt } from "../integration/generation-v1/types";
import { approvalIssues, currentRevision, normalizeFeatured, type FeaturedDraft, type FeaturedRole } from "../model";
import type { Commit, DurableAttempt, DurableState, DurableStore, OperationalPolicy, Principal, Snapshot } from "./types";

/** Independent verification must read immutable bytes, not trust an executor's upload claim. */
export interface GenerationVerifier {
  verifyPrepared(prepared: Prepared, envelope: Envelope): Promise<Media[] | void>;
  verifyExposure(receipt: Receipt, state: DurableState, checkedAt: number): Promise<void>;
  verifyMediaEvidence?(evidence: MediaEvidence, expected: Media): Promise<void>;
}
export type MediaSealer = (draft: FeaturedDraft) => Promise<{ row: Media; base64: string }>;
export const emptyOperationalState = (): DurableState => ({ schemaVersion: 1,
  ui: { schemaVersion: 1, synthetic: true, campaigns: [] }, approvals: {}, decisions: {}, requests: {}, attempts: {}, receipts: {},
  activeHead: null, confirmedHead: null, activeCatalog: null, activeInventory: [], authorizationRevision: 1, readProofs: {}, readAuthorizations: {}, mediaEvidence: {}, sealedMedia: {} });
const draftHash = (content: FeaturedDraft) => digest(canonical(content));
const approvalRef = (id: string, revision: number) => id + "-v" + revision;
const selection = (state: DurableState, origin: string, now: number) => {
  const item = selectWithV4Rules((state.activeCatalog?.campaigns || []).map(x => x.approval.publicItem), origin, now);
  return { item, selected: item ? { publicId: item.id, version: item.versao_publicacao } : null, representationSha256: digest(canonical({ schema_version: 1, destaque: item })) };
};

export class OperationalFeaturedGateway {
  constructor(readonly store: DurableStore, readonly policy: OperationalPolicy, private readonly verifier: GenerationVerifier, private readonly clock = Date.now, private readonly sealMedia?: MediaSealer) {}
  gate() { need(this.policy.environment === "hml" && this.policy.enabled && this.policy.isolationVerified && this.policy.coordinationVerified, "HML_GATE_CLOSED", 503); }
  private scoped(principal: Principal, capability: string) {
    this.gate(); need(principal.targetId === this.policy.targetId && principal.resourceId === this.policy.resourceId && principal.capabilities.includes(capability), "FORBIDDEN", 403);
  }
  async read() { this.gate(); return this.store.read(); }
  async confirmPublic(principal: Principal, payload: Record<string, unknown>) {
    this.scoped(principal, "confirm-public"); need(principal.kind === "function" && principal.pagesDeploymentId === this.policy.source.pagesDeploymentId, "FORBIDDEN", 403);
    const s = await this.read(), checkedAt = this.clock(), head = s.state.activeHead;
    need(head && equal(head, payload.expectedActiveHead), "ACTIVE_HEAD_CHANGED", 409);
    need(payload.pagesDeploymentId === this.policy.source.pagesDeploymentId && payload.authorizationRevision === s.state.authorizationRevision, "AUTHORIZATION_OR_RUNTIME_CHANGED", 409);
    const current = selection(s.state, this.policy.canonicalOrigin, checkedAt);
    need(equal(current.selected, payload.selected) && current.representationSha256 === payload.representationSha256, "SELECTION_CHANGED", 409);
    let media: Media | null = null;
    if (payload.mediaPath) {
      need(current.item?.imagem_url === payload.mediaPath, "MEDIA_NOT_AUTHORIZED", 404);
      media = s.state.activeInventory.find(x => x.path === payload.mediaPath) || null;
      need(media, "AUTHORIZED_OBJECT_MISSING", 503);
    }
    const proof: Proof = { canonicalOrigin: this.policy.canonicalOrigin, pagesDeploymentId: this.policy.source.pagesDeploymentId,
      generationId: head.generationId, activationRevision: head.activationRevision, representationSha256: current.representationSha256,
      etag: etag(head.generationId, current.representationSha256), readAuthorityRef: "read-" + randomUUID(),
      checkedAt: new Date(checkedAt).toISOString(), checkNonce: String(payload.checkNonce), mediaStatus: "not-applicable" };
    if (media) {
      const previous = Object.values(s.state.readAuthorizations).find(x => x.proof.checkNonce === payload.checkNonce && x.media.path === media!.path && equal(x.head, head));
      s.state.readAuthorizations[proof.readAuthorityRef] = { proof, head: clone(head), authorizationRevision: s.state.authorizationRevision, media: clone(media), preauthorizedAt: previous?.preauthorizedAt || proof.checkedAt };
    } else if (!current.item?.imagem_url) s.state.readProofs[proof.readAuthorityRef] = proof;
    for (const [key, value] of Object.entries(s.state.readProofs)) if (checkedAt - Date.parse(value.checkedAt) > this.policy.proofMaxAgeMs) delete s.state.readProofs[key];
    for (const [key, value] of Object.entries(s.state.readAuthorizations)) if (checkedAt - Date.parse(value.proof.checkedAt) > this.policy.proofMaxAgeMs) delete s.state.readAuthorizations[key];
    need(Object.keys(s.state.readProofs).length <= 2048 && Object.keys(s.state.readAuthorizations).length <= 2048, "PROOF_STORE_LIMIT", 503);
    const boundaries = (s.state.activeCatalog?.campaigns || []).flatMap(x => [Date.parse(x.approval.publicItem.inicio_em), Date.parse(x.approval.publicItem.fim_em)]).filter(x => x > checkedAt);
    const validUntil = new Date(Math.min(checkedAt + this.policy.publicCycleMs, ...boundaries)).toISOString();
    await this.store.commit({ expectedRevision: s.revision, expectedFence: s.fence, state: s.state, phase: "proof", event: "public-selection-confirmed", attemptId: null, actorId: null, validUntil });
    return { head, authorizationRevision: s.state.authorizationRevision, selected: current.selected, representationSha256: current.representationSha256,
      etag: proof.etag, readAuthorityRef: proof.readAuthorityRef, media: media ? { ...media, allowed: true } : null, checkedAt: proof.checkedAt };
  }
  private commit(s: Snapshot, phase: Commit["phase"], event: string, attemptId: string | null, actorId: string | null = null) {
    return this.store.commit({ expectedRevision: s.revision, expectedFence: s.fence, state: s.state, phase, event, attemptId, actorId });
  }
  private async project(id: string, revision: number, content: FeaturedDraft, state: DurableState): Promise<Approval> {
    let media: Awaited<ReturnType<MediaSealer>> | null = null;
    if (content.image) {
      need(this.sealMedia && content.mediaAuthorized && content.imageAlt, "IMMUTABLE_MEDIA_MAPPING_REQUIRED", 409);
      media = await this.sealMedia(content); need(digest(Buffer.from(media.base64, "base64")) === media.row.sha256, "MEDIA_SEAL_CHANGED", 409);
      const old = state.sealedMedia[media.row.sha256]; need(!old || equal(old, media), "MEDIA_SEAL_IMMUTABLE", 409); state.sealedMedia[media.row.sha256] = media;
    }
    const a: Approval = { schemaVersion: 1, resourceId: this.policy.resourceId, mediaSha256: media?.row.sha256 || null, rightsRef: media ? "rights-" + approvalRef(id, revision) : null,
      clinicalPolicyRef: content.clinical ? "clinical-review-" + approvalRef(id, revision) : null,
      publicItem: { id, versao_publicacao: "v" + revision, tipo: content.type || "campanha", status: "publicado", titulo: content.title,
        descricao: content.description, imagem_url: media?.row.path || null, imagem_alt: media ? content.imageAlt : null, indicadores: content.indicators || [],
        cta_primario_label: content.ctaLabel, cta_primario_url: content.ctaUrl,
        cta_secundario_label: content.cta2Label || null, cta_secundario_url: content.cta2Url || null,
        inicio_em: content.startsAt, fim_em: content.endsAt, prioridade: content.priority } };
    schema("approval", a);
    for (const destination of [a.publicItem.cta_primario_url, a.publicItem.cta_secundario_url].filter(Boolean)) need(safeDestination(destination!, this.policy.canonicalOrigin), "UNSAFE_DESTINATION");
    return a;
  }
  async edit(actor: { id: string; role: FeaturedRole }, input: { action: string; id: string | null; expectedVersion: number; draft?: unknown; reviewed?: boolean }) {
    this.gate(); need(["ADMIN", "ESPECIALISTA"].includes(actor.role), "FORBIDDEN", 403);
    need(["save", "review", "approve", "request-publish", "request-pause", "request-resume"].includes(input.action), "OPERATION_NOT_ENABLED", 403);
    need(["save", "review"].includes(input.action) || actor.role === "ADMIN", "ADMIN_REQUIRED", 403);
    const s = await this.store.read(), now = new Date(this.clock()).toISOString();
    let c = s.state.ui.campaigns.find(x => x.id === input.id);
    need(c ? c.version === input.expectedVersion : input.id === null && input.expectedVersion === 0, "CAMPAIGN_CAS", 409);
    if (input.action === "save") {
      const content = normalizeFeatured(input.draft);
      if (!c) { c = { id: "campaign-" + randomUUID(), version: 0, revisions: [], delivery: null, history: [] }; s.state.ui.campaigns.unshift(c); }
      c.revisions.push({ number: c.revisions.length + 1, content, hash: draftHash(content), status: "draft", createdAt: now });
    }
    need(c, "CAMPAIGN_NOT_FOUND", 404); const r = currentRevision(c);
    if (input.action === "review" || input.action === "approve") {
      need(!approvalIssues(r.content, now).length && draftHash(r.content) === r.hash, "REVIEW_REQUIRED", 409);
      if (input.action === "review") { need(r.status === "draft", "REVIEW_STATE", 409); r.status = "review"; r.reviewedAt = now; }
      else {
        need(r.status === "review" && input.reviewed === true, "REVIEW_REQUIRED", 409);
        const approval = await this.project(c.id, r.number, r.content, s.state), ref = approvalRef(c.id, r.number);
        need(!s.state.approvals[ref], "APPROVAL_IMMUTABLE", 409);
        s.state.approvals[ref] = { approval, sha256: digest(canonical(approval)), actor: actor.id };
        r.status = "approved"; r.approvedAt = now; r.approvedBy = actor.id;
      }
    }
    if (input.action.startsWith("request-")) {
      need(!s.pendingAttemptId && !s.state.ui.campaigns.some(x => x.pending), "DESTINATION_RESERVED", 409);
      const operation = input.action.slice(8) as "publish" | "pause" | "resume";
      // A new approved draft may never implicitly resume a paused public ID.
      need(operation !== "publish" || c.delivery?.status !== "paused", "RESUME_DECISION_REQUIRED", 409);
      need(operation !== "pause" || c.delivery?.status === "confirmed", "PAUSE_STATE", 409);
      need(operation !== "resume" || c.delivery?.status === "paused", "RESUME_STATE", 409);
      const version = operation === "publish" ? r.number : c.delivery!.revision, ref = approvalRef(c.id, version), approved = s.state.approvals[ref];
      need(approved && (operation === "pause" || Date.parse(approved.approval.publicItem.fim_em) > this.clock()), "APPROVAL_REQUIRED", 409);
      const decision = "decision-" + randomUUID();
      s.state.decisions[decision] = { actor: actor.id, operation, publicId: c.id, approvalRef: ref };
      const catalog: Catalog = clone(s.state.activeCatalog || { schemaVersion: 1, resourceId: this.policy.resourceId, campaigns: [], exclusions: [] });
      catalog.campaigns = catalog.campaigns.filter(x => x.approval.publicItem.id !== c!.id);
      catalog.exclusions = catalog.exclusions.filter(x => x.publicId !== c!.id);
      if (operation === "pause") catalog.exclusions.push({ publicId: c.id, reason: "paused", decisionRef: decision });
      else catalog.campaigns.push({ revisionId: ref, approvedRevisionSha256: approved.sha256, approvalRef: ref, approval: approved.approval });
      catalog.campaigns.sort((a, b) => a.approval.publicItem.id < b.approval.publicItem.id ? -1 : 1); catalog.exclusions.sort((a, b) => a.publicId < b.publicId ? -1 : 1);
      const utf8 = canonical(catalog), envelope: Envelope = { schemaVersion: 1, candidateId: "candidate-" + randomUUID(), idempotencyKey: "key-" + randomUUID(), writerEpoch: this.policy.writerEpoch,
        targetId: this.policy.targetId, resourceId: this.policy.resourceId, operation, source: clone(this.policy.source), expectedHead: clone(s.state.confirmedHead),
        catalog: { utf8, byteLength: Buffer.byteLength(utf8), sha256: digest(utf8) }, inputsFingerprintSha256: "" };
      envelope.inputsFingerprintSha256 = fingerprint(envelope); schema("envelope", envelope);
      s.state.requests[decision] = { rawEnvelope: canonical(envelope), campaignId: c.id, revision: version };
      c.pending = { kind: operation, revision: version, hash: approved.sha256, at: now };
    }
    c.version++; c.history.unshift({ at: now, actor: actor.id, label: input.action, revision: r.number });
    return this.commit(s, "edit", input.action, null, actor.id);
  }
  private bound(principal: Principal, s: Snapshot, id: string, ref: GrantRef, capability: string) {
    this.scoped(principal, capability); need(principal.kind !== "function", "FORBIDDEN", 403);
    const a = s.state.attempts[id]; need(a, "ATTEMPT_NOT_FOUND", 404);
    need(s.pendingAttemptId === id && a.grant.subjectId === principal.subject && a.grant.fence === s.fence && equal(ref, { grantId: a.grant.grantId, grantRevision: a.grant.grantRevision, fence: a.grant.fence }), "WRITER_FENCED", 409);
    const requiredGrantCapability = capability === "prepare" ? "activate" : capability;
    need(a.grant.capabilities.some(x => x === requiredGrantCapability), "GRANT_CAPABILITY_DENIED", 403);
    need(Date.parse(a.grant.expiresAt) > this.clock(), "LEASE_EXPIRED", 409); return a;
  }
  async admit(principal: Principal, decisionRef: string, rawEnvelope: string, attemptId: string) {
    this.scoped(principal, "admit"); need(principal.kind === "executor", "FORBIDDEN", 403);
    const s = await this.store.read(), request = s.state.requests[decisionRef];
    need(request && request.rawEnvelope === rawEnvelope, "UNAUTHORIZED_CANDIDATE", 403);
    const envelope = parseCanonical(rawEnvelope, 524288) as unknown as Envelope; schema("envelope", envelope);
    const previous = Object.values(s.state.attempts).find(x => x.envelope.idempotencyKey === envelope.idempotencyKey);
    if (previous) { need(previous.rawEnvelope === rawEnvelope, "IDEMPOTENCY_CONFLICT", 409); return clone(previous); }
    need(s.state.confirmedHead !== null || this.policy.bootstrapAllowed === true, "BASE_ADOPTION_REQUIRED", 409);
    need(!s.pendingAttemptId && !s.state.attempts[attemptId] && /^[a-zA-Z0-9-]{8,128}$/.test(attemptId), "DESTINATION_RESERVED", 409);
    need(equal(envelope.expectedHead, s.state.confirmedHead) && equal(envelope.source, this.policy.source) && envelope.writerEpoch === this.policy.writerEpoch && envelope.inputsFingerprintSha256 === fingerprint(envelope), "BASE_OR_SOURCE_CHANGED", 409);
    const now = this.clock(); const a: DurableAttempt = { attemptId, rawEnvelope, envelope, envelopeSha256: digest(rawEnvelope), decisionRef,
      state: "validado", outcome: "progress", prepared: null, activation: null, inventory: null, receipt: null, ack: null,
      grant: { schemaVersion: 1, grantId: "grant-" + randomUUID(), targetId: this.policy.targetId, resourceId: this.policy.resourceId, attemptId, subjectId: principal.subject,
        grantRevision: 1, fence: s.fence + 1, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + this.policy.leaseMs).toISOString(), capabilities: ["reconcile", "activate", "prove", "accept"], originalEnvelopeSha256: digest(rawEnvelope) } };
    s.state.attempts[attemptId] = a; const result = await this.commit(s, "reserve", "attempt-admitted", attemptId); return result.state.attempts[attemptId];
  }
  async prepare(principal: Principal, id: string, ref: GrantRef, prepared: Prepared) {
    const s = await this.read(), a = this.bound(principal, s, id, ref, "prepare");
    schema("prepared", prepared);
    // A lost HTTP response must not repeat the durable transition. The current
    // grant/fence above still applies; matching descriptors bind every immutable
    // byte stream that was independently verified before the original commit.
    if (a.prepared) {
      need(s.leaseUntil && Date.parse(s.leaseUntil) > this.clock(), "LEASE_EXPIRED", 409);
      need(equal(a.prepared, prepared) && Array.isArray(a.inventory)
        && !["failed", "rejected"].includes(a.outcome), "PREPARATION_BINDING_CONFLICT", 409);
      return s;
    }
    need(a.state === "validado" && !a.activation, "PREPARE_STATE", 409);
    need(prepared.catalogSha256 === a.envelope.catalog.sha256, "CATALOG_CHANGED", 409);
    const inventory = await this.verifier.verifyPrepared(prepared, a.envelope); this.bound(principal, s, id, ref, "prepare");
    need(Array.isArray(inventory), "IMMUTABLE_INVENTORY_UNVERIFIED", 503);
    a.prepared = clone(prepared); a.inventory = clone(inventory); a.state = "preparado"; return this.commit(s, "prepare", "artifacts-verified", id);
  }
  async activate(principal: Principal, id: string, ref: GrantRef) {
    const s = await this.read(), a = this.bound(principal, s, id, ref, "activate");
    need(a.state === "preparado" && a.prepared && !a.activation && equal(a.envelope.expectedHead, s.state.confirmedHead), "ACTIVATION_STATE", 409);
    const previousActivationRevision = s.state.activeHead?.activationRevision || 0;
    need(previousActivationRevision === (s.state.confirmedHead?.activationRevision || 0), "UNCONFIRMED_EFFECT", 409);
    a.activation = { effectRef: "effect-" + randomUUID(), previousActivationRevision, activationRevision: previousActivationRevision + 1 };
    s.state.activeHead = { resourceId: this.policy.resourceId, generationId: a.prepared.generationId, generationManifestSha256: a.prepared.generationManifestSha256, activationRevision: a.activation.activationRevision, attemptId: id };
    s.state.activeCatalog = parseCanonical(a.envelope.catalog.utf8, 262144) as unknown as Catalog;
    s.state.activeInventory = clone(a.inventory || []);
    s.state.authorizationRevision++; a.state = "ativado";
    return this.commit(s, "activate", "generation-activated", id);
  }
  async recover(principal: Principal, id: string, expectedGrantRevision: number) {
    this.scoped(principal, "recover-attempt"); need(principal.kind === "recovery", "FORBIDDEN", 403);
    need(Number.isSafeInteger(expectedGrantRevision) && expectedGrantRevision > 0
      && expectedGrantRevision < Number.MAX_SAFE_INTEGER, "RECOVERY_CONFLICT", 409);
    const s = await this.read(), a = s.state.attempts[id]; need(a, "ATTEMPT_NOT_FOUND", 404);
    if (a.ack) return { historicalAcceptance: clone(a.ack), currentConfirmedHead: clone(s.state.confirmedHead) };
    // Replay the immediately preceding recovery only to its current owner, while
    // its reservation/fence/lease still hold. No new grant, lease or journal row.
    if (a.grant.grantRevision === expectedGrantRevision + 1) {
      need(s.pendingAttemptId === id && a.grant.subjectId === principal.subject
        && a.grant.fence === s.fence && a.grant.originalEnvelopeSha256 === a.envelopeSha256
        && s.leaseUntil && Date.parse(s.leaseUntil) > this.clock()
        && Date.parse(a.grant.expiresAt) > this.clock()
        && !["failed", "rejected"].includes(a.outcome), "RECOVERY_CONFLICT", 409);
      return s;
    }
    need(s.pendingAttemptId === id && a.grant.grantRevision === expectedGrantRevision && Date.parse(a.grant.expiresAt) <= this.clock(), "RECOVERY_CONFLICT", 409);
    // The authoritative DB commit invalidates the old fence before any continuation.
    if (a.prepared && !a.activation) await this.verifier.verifyPrepared(a.prepared, a.envelope);
    const now = this.clock(); a.grant = { ...a.grant, grantId: "grant-" + randomUUID(), subjectId: principal.subject, grantRevision: expectedGrantRevision + 1, fence: s.fence + 1,
      issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + this.policy.leaseMs).toISOString(), capabilities: a.activation ? ["reconcile", "prove", "accept"] : ["reconcile", "activate", "prove", "accept"] };
    a.state = a.activation ? "ativado" : a.prepared ? "preparado" : "validado"; a.outcome = "progress";
    return this.commit(s, "recover", "same-attempt-recovered", id);
  }
  async inconclusive(principal: Principal, id: string, ref: GrantRef) {
    const s = await this.read(), a = this.bound(principal, s, id, ref, "reconcile");
    a.state = "a_conciliar"; a.outcome = "inconclusive";
    return this.commit(s, "inconclusive", "reconciliation-required", id);
  }
  async failBeforeActivation(principal: Principal, id: string, ref: GrantRef) {
    const s = await this.read(), a = this.bound(principal, s, id, ref, "reconcile");
    need(!a.activation && s.state.activeHead?.attemptId !== id && a.outcome !== "accepted", "EFFECT_REQUIRES_RECONCILIATION", 409);
    a.outcome = "failed";
    const request = s.state.requests[a.decisionRef], campaign = s.state.ui.campaigns.find(x => x.id === request.campaignId);
    if (campaign) {
      delete campaign.pending; campaign.version++;
      campaign.history.unshift({ at: new Date(this.clock()).toISOString(), actor: principal.subject, label: "Falha conclusiva sem ativação · entrega anterior preservada", revision: request.revision });
    }
    return this.commit(s, "fail", "effect-absent-conclusively", id);
  }
  async prove(principal: Principal, id: string, ref: GrantRef, rawReceipt: string, evidence?: MediaEvidence | null) {
    const s = await this.read(), a = this.bound(principal, s, id, ref, "prove");
    need(["ativado", "servido_verificado"].includes(a.state) && a.activation && a.prepared, "PROVE_STATE", 409);
    const receipt = parseCanonical(rawReceipt, 131072) as unknown as Receipt; schema("receipt", receipt);
    const { schemaVersion: _, catalog: __, ...binding } = a.envelope;
    need(equal(receipt.originalBindings, { ...binding, attemptId: id, envelopeSha256: a.envelopeSha256 }) && equal(receipt.prepared, a.prepared) && equal(receipt.activation, a.activation) && receipt.proof, "RECEIPT_BINDING_CONFLICT", 409);
    if (receipt.proof.mediaStatus === "verified") {
      need(evidence && this.verifier.verifyMediaEvidence, "MEDIA_PROOF_REQUIRED", 409); schema("mediaEvidence", evidence);
      const authorized = s.state.readAuthorizations[receipt.proof.readAuthorityRef];
      need(authorized && equal({ ...authorized.proof, mediaStatus: "verified" }, receipt.proof) && equal(authorized.head, s.state.activeHead) && authorized.authorizationRevision === s.state.authorizationRevision, "MEDIA_AUTHORIZATION_CHANGED", 409);
      const current = selection(s.state, this.policy.canonicalOrigin, this.clock());
      need(equal(evidence.head, authorized.head) && evidence.targetId === this.policy.targetId && evidence.resourceId === this.policy.resourceId && evidence.authorizationRevision === authorized.authorizationRevision
        && equal(evidence.selected, current.selected) && evidence.representationSha256 === current.representationSha256 && evidence.checkedAt === receipt.proof.checkedAt && evidence.checkNonce === receipt.proof.checkNonce
        && Date.parse(evidence.media.readStartedAt) >= Date.parse(authorized.preauthorizedAt) && Date.parse(evidence.media.readCompletedAt) <= Date.parse(evidence.checkedAt), "MEDIA_EVIDENCE_CHANGED", 409);
      await this.verifier.verifyMediaEvidence(evidence, authorized.media);
      s.state.mediaEvidence[receipt.proof.readAuthorityRef] = clone(evidence); s.state.readProofs[receipt.proof.readAuthorityRef] = clone(receipt.proof);
    }
    need(equal(s.state.readProofs[receipt.proof.readAuthorityRef] || null, receipt.proof), "PROOF_NOT_REGISTERED", 409);
    need(receipt.proofRevision > (a.receipt?.proofRevision || 0), "PROOF_REVISION_CONFLICT", 409);
    need(!s.state.receipts[receipt.receiptId] || equal(s.state.receipts[receipt.receiptId], receipt), "RECEIPT_IMMUTABLE", 409);
    await this.verifier.verifyExposure(receipt, s.state, this.clock()); this.bound(principal, s, id, ref, "prove");
    need(selection(s.state, this.policy.canonicalOrigin, this.clock()).representationSha256 === receipt.proof.representationSha256, "SELECTION_CHANGED", 409);
    s.state.receipts[receipt.receiptId] = clone(receipt);
    a.receipt = receipt; a.state = "servido_verificado"; a.outcome = "awaiting-system-acceptance";
    return this.commit(s, "prove", "served-proof-registered", id);
  }
  async historical(principal: Principal, id: string) {
    this.scoped(principal, "read-acceptance"); need(principal.kind !== "function", "FORBIDDEN", 403);
    const s = await this.read(), a = s.state.attempts[id]; need(a?.ack && a.receipt, "ACCEPTANCE_NOT_FOUND", 404);
    return { schemaVersion: 1, responseId: "historical-" + a.ack.acceptanceId, disposition: "recovered", admitted: true,
      state: a.state, outcome: a.outcome, receipt: clone(a.receipt), receiptSha256: digest(canonical(a.receipt)), systemAcceptance: clone(a.ack),
      error: null, operationError: null, queryBinding: { operation: "read-acceptance", originalEnvelopeSha256: a.envelopeSha256, originalAttemptId: id } };
  }
  async accept(principal: Principal, id: string, ref: GrantRef, rawReceipt: string) {
    this.scoped(principal, "accept"); const s = await this.read(), stored = s.state.attempts[id]; need(stored, "ATTEMPT_NOT_FOUND", 404);
    if (stored.ack) { need(stored.receipt && canonical(stored.receipt) === rawReceipt, "ACCEPTED_RECEIPT_CHANGED", 409); return { historicalAcceptance: clone(stored.ack), currentConfirmedHead: clone(s.state.confirmedHead) }; }
    const a = this.bound(principal, s, id, ref, "accept"), receipt = parseCanonical(rawReceipt, 131072) as unknown as Receipt;
    schema("receipt", receipt); const { schemaVersion: _, catalog: __, ...bindings } = a.envelope;
    need(equal(receipt.originalBindings, { ...bindings, attemptId: id, envelopeSha256: a.envelopeSha256 }) && equal(receipt.prepared, a.prepared) && equal(receipt.activation, a.activation) && receipt.proof && a.prepared && a.activation, "RECEIPT_BINDING_CONFLICT", 409);
    const p = receipt.proof, now = this.clock(), selected = selection(s.state, this.policy.canonicalOrigin, now);
    need(p.generationId === a.prepared.generationId && p.activationRevision === a.activation.activationRevision && p.canonicalOrigin === this.policy.canonicalOrigin && p.pagesDeploymentId === this.policy.source.pagesDeploymentId,
      "PROOF_RUNTIME_CHANGED", 409);
    need(now >= Date.parse(p.checkedAt) && now - Date.parse(p.checkedAt) <= this.policy.proofMaxAgeMs && p.representationSha256 === selected.representationSha256 && p.etag === etag(p.generationId, p.representationSha256), "PROOF_STALE_OR_SELECTION_CHANGED", 409);
    need(p.mediaStatus === (selected.item?.imagem_url ? "verified" : "not-applicable"), "MEDIA_PROOF_REQUIRED", 409);
    need(a.state === "servido_verificado" && a.receipt && canonical(a.receipt) === rawReceipt && equal(s.state.readProofs[p.readAuthorityRef] || null, p), "PROOF_NOT_REGISTERED", 409);
    await this.verifier.verifyExposure(receipt, s.state, now); this.bound(principal, s, id, ref, "accept");
    const acceptingAt = this.clock();
    need(selection(s.state, this.policy.canonicalOrigin, acceptingAt).representationSha256 === p.representationSha256 && acceptingAt - Date.parse(p.checkedAt) <= this.policy.proofMaxAgeMs, "PROOF_STALE_OR_SELECTION_CHANGED", 409);
    const ack = { acceptanceId: "acceptance-" + randomUUID(), acceptedAt: new Date(this.clock()).toISOString(), targetId: this.policy.targetId, resourceId: this.policy.resourceId,
      candidateId: a.envelope.candidateId, attemptId: id, idempotencyKey: a.envelope.idempotencyKey, writerEpoch: a.envelope.writerEpoch, receiptId: receipt.receiptId, receiptSha256: digest(rawReceipt),
      previousActivationRevision: a.activation.previousActivationRevision, activationRevision: a.activation.activationRevision, generationId: a.prepared.generationId, generationManifestSha256: a.prepared.generationManifestSha256 };
    validateAck(ack, receipt); a.receipt = receipt; a.ack = ack; a.state = "confirmado_pelo_sistema"; a.outcome = "accepted";
    s.state.confirmedHead = { activationRevision: ack.activationRevision, generationId: ack.generationId, generationManifestSha256: ack.generationManifestSha256, reference: { type: "acceptance", id: ack.acceptanceId } };
    const request = s.state.requests[a.decisionRef], campaign = s.state.ui.campaigns.find(x => x.id === request.campaignId)!;
    campaign.delivery = { simulated: false, revision: request.revision, hash: s.state.approvals[s.state.decisions[a.decisionRef].approvalRef].sha256,
      status: a.envelope.operation === "pause" ? "paused" : "confirmed", at: ack.acceptedAt };
    delete campaign.pending; delete s.state.ui.observation; campaign.version++; campaign.history.unshift({ at: ack.acceptedAt, actor: principal.subject, label: "Entrega HML confirmada", revision: request.revision });
    const boundaries = (s.state.activeCatalog?.campaigns || []).flatMap(x => [Date.parse(x.approval.publicItem.inicio_em), Date.parse(x.approval.publicItem.fim_em)]).filter(x => x > acceptingAt);
    const validUntil = new Date(Math.min(Date.parse(p.checkedAt) + this.policy.proofMaxAgeMs, acceptingAt + this.policy.publicCycleMs, ...boundaries)).toISOString();
    const result = await this.store.commit({ expectedRevision: s.revision, expectedFence: s.fence, state: s.state, phase: "accept", event: "acceptance-durable", attemptId: id, actorId: null, validUntil });
    return { historicalAcceptance: clone(ack), currentConfirmedHead: clone(result.state.confirmedHead) };
  }
}
