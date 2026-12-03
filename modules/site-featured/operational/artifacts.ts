import { canonical, digest, equal, need, parseCanonical } from "../integration/generation-v1/canonical";
import { schema, verifyBytes } from "../integration/generation-v1/contracts";
import type { Catalog, Envelope, Generation, Media, MediaEvidence, Prepared, Receipt } from "../integration/generation-v1/types";
import type { DurableState } from "./types";
import type { GenerationVerifier } from "./gateway";

export interface ImmutableArtifactReader { read(resourceId: string, kind: "manifest" | "catalog" | "inventory" | "media", hash: string): Promise<Uint8Array> }
export class ImmutableGenerationVerifier implements GenerationVerifier {
  constructor(private readonly reader: ImmutableArtifactReader) {}
  private async bytes(resource: string, kind: "manifest" | "catalog" | "inventory" | "media", hash: string) {
    const bytes = await this.reader.read(resource, kind, hash); need(digest(bytes) === hash, "AUTHORIZED_OBJECT_DIVERGENT", 503); return bytes;
  }
  async verifyPrepared(prepared: Prepared, envelope: Envelope) {
    schema("prepared", prepared); const resource = envelope.resourceId;
    const manifestBytes = await this.bytes(resource, "manifest", prepared.generationManifestSha256);
    const generation = parseCanonical(Buffer.from(manifestBytes).toString("utf8"), 262144) as unknown as Generation; schema("generation", generation);
    need(equal(generation, { schemaVersion: 1, resourceId: resource, generationId: prepared.generationId, catalogSha256: prepared.catalogSha256, mediaInventorySha256: prepared.mediaInventorySha256 }), "GENERATION_CHANGED", 409);
    const catalogBytes = await this.bytes(resource, "catalog", prepared.catalogSha256);
    need(Buffer.from(catalogBytes).toString("utf8") === envelope.catalog.utf8 && catalogBytes.byteLength === envelope.catalog.byteLength, "CATALOG_BYTES_CHANGED", 409);
    const catalog = parseCanonical(envelope.catalog.utf8, 262144) as unknown as Catalog; schema("catalog", catalog);
    const inventoryBytes = await this.bytes(resource, "inventory", prepared.mediaInventorySha256);
    const inventory = parseCanonical(Buffer.from(inventoryBytes).toString("utf8"), 262144) as unknown as Media[]; schema("inventory", inventory);
    const paths = inventory.map(x => x.path); need(paths.every((x, i) => !i || paths[i - 1] < x), "INVENTORY_ORDER_DUPLICATE");
    const images = new Map(catalog.campaigns.filter(x => x.approval.publicItem.imagem_url).map(x => [x.approval.publicItem.imagem_url!, x.approval.mediaSha256]));
    need(images.size === inventory.length && inventory.length <= 32, "MEDIA_INVENTORY_MISMATCH");
    for (const row of inventory) {
      need(images.get(row.path) === row.sha256 && row.byteLength <= 262144, "MEDIA_INVENTORY_MISMATCH");
      const bytes = await this.bytes(resource, "media", row.sha256); verifyBytes(row, bytes);
    }
    for (const row of catalog.campaigns) need(digest(canonical(row.approval)) === row.approvedRevisionSha256, "APPROVAL_HASH_CHANGED");
    return inventory;
  }
  async verifyExposure(receipt: Receipt, state: DurableState, now: number) {
    const proof = receipt.proof; need(proof && equal(state.readProofs[proof.readAuthorityRef] || null, proof), "PROOF_NOT_REGISTERED", 409);
    need(state.activeHead?.generationId === proof.generationId && state.activeHead.activationRevision === proof.activationRevision && Date.parse(proof.checkedAt) <= now, "PROOF_HEAD_CHANGED", 409);
    if (proof.mediaStatus === "verified") {
      const evidence = state.mediaEvidence[proof.readAuthorityRef]; need(evidence, "MEDIA_PROOF_REQUIRED", 409);
      const media = state.activeInventory.find(x => x.path === evidence.media.path); need(media, "AUTHORIZED_MEDIA_MISSING", 503);
      await this.verifyMediaEvidence(evidence, media);
    }
  }
  async verifyMediaEvidence(evidence: MediaEvidence, expected: Media) {
    schema("mediaEvidence", evidence); const m = evidence.media;
    need(m.path === expected.path && m.contentType === expected.contentType && m.observedByteLength === expected.byteLength && m.expectedByteLength === expected.byteLength
      && m.observedSha256 === expected.sha256 && m.expectedSha256 === expected.sha256, "MEDIA_EVIDENCE_CHANGED", 409);
    verifyBytes(expected, await this.bytes(evidence.resourceId, "media", expected.sha256));
  }
}
