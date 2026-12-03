import Ajv from "ajv";
import schemas from "./contracts.schema.json";
import { canonical, clone, digest, equal, etag, instant, need, parseCanonical } from "./canonical";
import type { Ack, Approval, Auth, Catalog, Delivery, Envelope, Grant, Head, Media, MediaEvidence, PrivateRequest, PrivateResponse, Profile, PublicItem, Receipt, Selector, Source } from "./types";

const ajv = new Ajv({ allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false, ownProperties: true, jsonPointers: true });
ajv.addSchema(schemas);
export const LOCAL_PROFILE_SHA256 = "d098c6ae5190ac19582c81ed474998718eb9f66a048c1fdbdbaf7fe57ab4a130";
export function schema(name: string, value: unknown) {
  const validate = ajv.getSchema(schemas.$id + "#/definitions/" + name);
  need(validate, "UNKNOWN_SCHEMA"); need(validate(value), "SCHEMA_" + name.toUpperCase());
}
export function localProfile(value: unknown): Profile {
  schema("profile", value); need(digest(canonical(value)) === LOCAL_PROFILE_SHA256, "UNAPPROVED_PROFILE"); return clone(value as Profile);
}
export function fingerprint(envelope: Envelope) {
  const { targetId, resourceId, operation, source, expectedHead, catalog } = envelope;
  return digest("norwyn-featured-inputs-v1\n" + canonical({ targetId, resourceId, operation, source, expectedHead, catalog: { byteLength: catalog.byteLength, sha256: catalog.sha256 } }));
}
export function safeDestination(raw: string, origin: string) {
  if (!raw || /[\s\\\u0000-\u001f\u007f]/.test(raw)) return false;
  try { const url = new URL(raw, origin);
    if ((raw.startsWith("#") || raw.startsWith("/") && !raw.startsWith("//")) && url.origin === origin) return true;
    return raw.startsWith("https://") && url.protocol === "https:" && !url.port && !url.username && !url.password && ["pay.hotmart.com", "hotmart.com", "www.hotmart.com"].includes(url.hostname);
  } catch { return false; }
}
export function publicItem(value: unknown, profile: Profile): PublicItem {
  schema("publicItem", value); const item = value as PublicItem;
  for (const [text, max] of [[item.titulo,180],[item.descricao,520],[item.cta_primario_label,44],...item.indicadores.map(x => [x,64]), ...(item.imagem_alt ? [[item.imagem_alt,160]] : []), ...(item.cta_secundario_label ? [[item.cta_secundario_label,44]] : [])] as Array<[string, number]>) need(text.trim() && text.length <= max && !/[\u0000-\u001f\u007f]/.test(text), "INVALID_PUBLIC_TEXT");
  need(instant(item.inicio_em, false) < instant(item.fim_em, false), "INVALID_INTERVAL");
  need(safeDestination(item.cta_primario_url, profile.canonicalOrigin), "UNSAFE_DESTINATION");
  need((item.cta_secundario_label === null) === (item.cta_secundario_url === null), "CTA_PAIR_MISMATCH");
  if (item.cta_secundario_url) need(safeDestination(item.cta_secundario_url, profile.canonicalOrigin), "UNSAFE_DESTINATION");
  need((item.imagem_url === null) === (item.imagem_alt === null), "MEDIA_PAIR_MISMATCH"); return clone(item);
}
export function approval(value: unknown, profile: Profile): Approval {
  schema("approval", value); const a = value as Approval; need(a.resourceId === profile.resourceId, "RESOURCE_MISMATCH"); publicItem(a.publicItem, profile);
  const image = a.publicItem.imagem_url !== null;
  need(image ? !!a.mediaSha256 && !!a.rightsRef : a.mediaSha256 === null && a.rightsRef === null, "RIGHTS_MEDIA_MISMATCH"); return clone(a);
}
function orderedUnique(values: string[], code: string) { need(values.every((x, i) => !i || values[i - 1] < x), code); }
export function catalog(value: unknown, profile: Profile): Catalog {
  schema("catalog", value); const c = value as Catalog; need(c.resourceId === profile.resourceId, "RESOURCE_MISMATCH");
  orderedUnique(c.campaigns.map(x => x.approval.publicItem.id), "CATALOG_ORDER_DUPLICATE"); orderedUnique(c.exclusions.map(x => x.publicId), "EXCLUSION_ORDER_DUPLICATE");
  const ids = new Set(c.campaigns.map(x => x.approval.publicItem.id)); need(c.exclusions.every(x => !ids.has(x.publicId)), "CATALOG_OVERLAP");
  need(new Set(c.campaigns.map(x => x.revisionId)).size === c.campaigns.length, "DUPLICATE_REVISION");
  for (const row of c.campaigns) { approval(row.approval, profile); need(digest(canonical(row.approval)) === row.approvedRevisionSha256, "APPROVAL_HASH_CHANGED"); }
  return clone(c);
}
export function parseEnvelope(raw: string, profile: Profile, expectedSource: Source): Envelope {
  const value = parseCanonical(raw, profile.limits.submissionBytes) as Record<string, unknown>;
  need(value && typeof value==="object" && !Array.isArray(value),"EXPECTED_OBJECT");
  need(!Object.hasOwn(value, "attemptId"), "INITIAL_ATTEMPT_ID_FORBIDDEN");
  need(["publish", "pause", "resume"].includes(String(value.operation)), "OPERATION_NOT_ENABLED"); schema("envelope", value); const e = value as unknown as Envelope;
  need(e.targetId === profile.targetId && e.resourceId === profile.resourceId, "TARGET_RESOURCE_MISMATCH");
  need(equal(e.source, expectedSource) && e.source.profileSha256 === digest(canonical(profile)) && e.source.profileId === profile.profileId && e.source.pagesDeploymentId === profile.pagesDeploymentId && e.source.adapterVersion === profile.adapterVersion, "SOURCE_PROFILE_MISMATCH");
  need(e.catalog.byteLength === Buffer.byteLength(e.catalog.utf8, "utf8") && digest(e.catalog.utf8) === e.catalog.sha256, "CATALOG_BYTES_CHANGED");
  catalog(parseCanonical(e.catalog.utf8, profile.limits.catalogBytes), profile);
  need(e.inputsFingerprintSha256 === fingerprint(e), "FINGERPRINT_CHANGED"); return clone(e);
}
export function inventory(value: unknown, c: Catalog, profile: Profile): Media[] {
  schema("inventory", value); const rows = value as Media[]; orderedUnique(rows.map(x => x.path), "MEDIA_ORDER_DUPLICATE");
  need(rows.every(x => x.byteLength <= profile.limits.mediaBytesPerItem && profile.mediaContentTypes.includes(x.contentType)) && rows.reduce((n, x) => n+x.byteLength, 0) <= profile.limits.mediaTotalBytes, "MEDIA_LIMIT");
  const expected = new Map<string, string>(); for (const row of c.campaigns) { const a = row.approval; if (a.publicItem.imagem_url) { const previous = expected.get(a.publicItem.imagem_url); need(!previous || previous === a.mediaSha256, "MEDIA_PATH_COLLISION"); expected.set(a.publicItem.imagem_url, a.mediaSha256!); } }
  need(rows.length === expected.size && rows.every(row => expected.get(row.path) === row.sha256), "MEDIA_INVENTORY_MISMATCH");
  for (const row of rows) need(({ "image/png":"png", "image/jpeg":"jpg", "image/webp":"webp", "image/avif":"avif" } as Record<string,string>)[row.contentType] === row.path.split(".").pop(), "MEDIA_EXTENSION_MISMATCH");
  return clone(rows);
}
export function verifyBytes(row: Media, bytes: Uint8Array) {
  need(bytes.byteLength === row.byteLength && digest(bytes) === row.sha256, "AUTHORIZED_MEDIA_DIVERGENT", 503);
  const b = Buffer.from(bytes); const valid = row.contentType === "image/png" ? b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : row.contentType === "image/jpeg" ? b[0] === 255 && b[1] === 216 && b[2] === 255 : row.contentType === "image/webp" ? b.toString("ascii",0,4) === "RIFF" && b.toString("ascii",8,12) === "WEBP" : b.toString("ascii",4,8) === "ftyp" && b.subarray(8,40).toString("ascii").includes("avif");
  need(valid, "MEDIA_SIGNATURE_MISMATCH", 503);
}
/** Reference algorithm from the supplied V4 contract. Counterpart execution remains a separate gate. */
export const selectWithV4Rules: Selector = (items, _origin, now) => {
  const valid = items.filter(x => instant(x.inicio_em, false) <= now && now < instant(x.fim_em, false));
  valid.sort((a,b) => b.prioridade-a.prioridade || instant(b.inicio_em,false)-instant(a.inicio_em,false) || a.id.localeCompare(b.id,"en")); return clone(valid[0] ?? null);
};
export function authenticate(value: unknown, profile: Profile, now: number, capability?: string): Auth {
  // Context is injected by the trusted local harness; never parsed out of a request body.
  schema("auth", value); const a = value as Auth;
  need(a.audience === profile.authAudience && a.targetId === profile.targetId && a.resourceId === profile.resourceId, "FORBIDDEN", 403);
  const start = instant(a.issuedAt), end = instant(a.expiresAt); need(start <= now && now < end && end-start <= profile.timingMs.authContextLifetime, "AUTH_EXPIRED", 401);
  const allowed: Record<string,string[]> = { function:["read-active","confirm-public"], executor:["read-heads","read-acceptance"], "system-recovery":["read-heads","read-acceptance","recover-attempt"] };
  need(a.capabilities.every(x => allowed[a.principalType].includes(x)) && new Set(a.capabilities).size === a.capabilities.length, "FORBIDDEN", 403);
  need(a.principalType === "function" ? a.pagesDeploymentId === profile.pagesDeploymentId : a.pagesDeploymentId === null, "RUNTIME_MISMATCH", 403);
  if (capability) need(a.capabilities.includes(capability), "FORBIDDEN", 403); return clone(a);
}
export function privateRequest(value: unknown, profile: Profile, now: number): PrivateRequest {
  schema("privateRequest", value); const r = value as PrivateRequest;
  need(Buffer.byteLength(canonical(r)) <= profile.limits.privateRequestBytes, "PAYLOAD_TOO_LARGE",413);
  need(r.targetId === profile.targetId && r.resourceId === profile.resourceId, "FORBIDDEN",403); need(Math.abs(now-instant(r.requestedAt)) <= profile.timingMs.requestClockSkew,"REQUEST_EXPIRED"); return clone(r);
}
export function privateResponse(value: unknown, profile: Profile): PrivateResponse { schema("privateResponse", value); need(Buffer.byteLength(canonical(value)) <= profile.limits.privateResponseBytes, "PAYLOAD_TOO_LARGE",413); return clone(value as PrivateResponse); }
export function validateReceipt(value: unknown, profile: Profile): Receipt {
  schema("receipt", value); need(Buffer.byteLength(canonical(value)) <= profile.limits.receiptBytes,"PAYLOAD_TOO_LARGE",413); const r = value as Receipt;
  if (r.activation) need(r.activation.activationRevision === r.activation.previousActivationRevision+1,"ACTIVATION_SEQUENCE");
  if(r.activation)need(r.prepared,"ACTIVATION_WITHOUT_PREPARATION");
  need(r.proof?r.proofRevision>0:r.proofRevision===0,"PROOF_REVISION_INVALID");
  if (r.proof) { const p = r.proof; instant(p.checkedAt); need(r.prepared && r.activation && p.generationId === r.prepared.generationId && p.activationRevision === r.activation.activationRevision,"PROOF_EFFECT_MISMATCH"); need(p.etag === etag(p.generationId,p.representationSha256),"ETAG_MISMATCH"); need(p.canonicalOrigin === profile.canonicalOrigin && p.pagesDeploymentId === r.originalBindings.source.pagesDeploymentId,"PROOF_RUNTIME_MISMATCH"); }
  return clone(r);
}
export function receiptAgainstEnvelope(raw:string,rawEnvelope:string,attemptId:string,profile:Profile,source:Source):Receipt {
  const e=parseEnvelope(rawEnvelope,profile,source),r=validateReceipt(parseCanonical(raw,profile.limits.receiptBytes),profile);
  const {schemaVersion:_,catalog:__,...binding}=e;
  need(equal(r.originalBindings,{...binding,attemptId,envelopeSha256:digest(rawEnvelope)}),"IMMUTABLE_BINDING_CONFLICT",409);
  if(r.prepared)need(r.prepared.catalogSha256===e.catalog.sha256,"PREPARED_CATALOG_CHANGED");
  if(r.activation)need(r.activation.previousActivationRevision===(e.expectedHead?.activationRevision??0),"ACTIVATION_BASE_CHANGED");return r;
}
export function validateAck(value: unknown, r: Receipt) {
  schema("ack", value); const a = value as Ack, b = r.originalBindings;
  need(r.prepared && r.activation && r.proof && a.receiptId === r.receiptId && a.receiptSha256 === digest(canonical(r)),"ACK_RECEIPT_MISMATCH");
  need(["candidateId","attemptId","idempotencyKey","writerEpoch","targetId","resourceId"].every(k => (a as unknown as Record<string,unknown>)[k] === (b as unknown as Record<string,unknown>)[k]),"ACK_BINDING_MISMATCH");
  need(a.previousActivationRevision === r.activation.previousActivationRevision && a.activationRevision === r.activation.activationRevision && a.generationId === r.prepared.generationId && a.generationManifestSha256 === r.prepared.generationManifestSha256,"ACK_HEAD_MISMATCH"); instant(a.acceptedAt); return clone(a);
}
export function validateDelivery(value: unknown, profile: Profile): Delivery {
  schema("delivery", value); const d = value as Delivery;
  if (!d.admitted) need(d.state === null && d.outcome === "rejected" && d.receipt === null && d.receiptSha256 === null && d.systemAcceptance === null && d.error === null && d.operationError !== null && d.queryBinding === null,"REJECTION_SHAPE");
  else { need(d.receipt && d.receiptSha256 === digest(canonical(d.receipt)) && d.state !== null,"RECEIPT_HASH_MISMATCH"); validateReceipt(d.receipt,profile);
    if (d.outcome === "failed") need(d.error?.definitive === true,"CONCLUSIVE_EVIDENCE_REQUIRED");
    if (d.state === "confirmado_pelo_sistema" || d.outcome === "accepted") { need(d.state === "confirmado_pelo_sistema" && d.outcome === "accepted" && d.systemAcceptance,"ACK_REQUIRED"); validateAck(d.systemAcceptance,d.receipt); }
    else need(d.systemAcceptance === null,"PREMATURE_ACK");
  } return clone(d);
}
export function mediaEvidence(value: unknown, profile: Profile): MediaEvidence {
  schema("mediaEvidence",value); const e = value as MediaEvidence, m = e.media;
  need(e.targetId === profile.targetId && e.resourceId === profile.resourceId && e.head.resourceId === profile.resourceId,"RESOURCE_MISMATCH");
  need(m.expectedByteLength === m.observedByteLength && m.expectedSha256 === m.observedSha256,"MEDIA_EVIDENCE_DIVERGENT");
  need(instant(m.readStartedAt) <= instant(m.readCompletedAt) && instant(m.readCompletedAt) <= instant(e.checkedAt),"MEDIA_EVIDENCE_TIME"); return clone(e);
}
