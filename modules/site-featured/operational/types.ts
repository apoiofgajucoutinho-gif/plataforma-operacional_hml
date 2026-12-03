import type { Ack, Approval, Base, Catalog, Envelope, Grant, Head, Media, MediaEvidence, Proof, Receipt, Source } from "../integration/generation-v1/types";
import type { FeaturedState } from "../model";

export type Principal = { subject: string; kind: "function" | "executor" | "recovery"; targetId: string; resourceId: string; audience?: string; pagesDeploymentId?: string | null; capabilities: readonly string[] };
/** Operational configuration is independent of the frozen synthetic-local profile. */
export type OperationalPolicy = {
  environment: "hml"; enabled: boolean; isolationVerified: boolean; coordinationVerified: boolean;
  tenantId: string; targetId: string; resourceId: string; physicalGroupId: string;
  canonicalOrigin: string; source: Source; writerEpoch: number;
  leaseMs: number; proofMaxAgeMs: number; requestSkewMs: number; publicCycleMs: number;
  supabaseProjectRef?: string; allowedHmlUserIds?: string[]; isolationEvidenceId?: string;
  authAudience?: string;
  bootstrapAllowed?: boolean;
};
export type DurableAttempt = {
  attemptId: string; rawEnvelope: string; envelope: Envelope; envelopeSha256: string;
  decisionRef: string; grant: Grant; state: string; outcome: string;
  prepared: Receipt["prepared"]; activation: Receipt["activation"];
  inventory: Media[] | null;
  receipt: Receipt | null; ack: Ack | null;
};
export type DurableState = {
  schemaVersion: 1; ui: FeaturedState;
  approvals: Record<string, { approval: Approval; sha256: string; actor: string }>;
  decisions: Record<string, { actor: string; operation: "publish" | "pause" | "resume"; publicId: string; approvalRef: string }>;
  requests: Record<string, { rawEnvelope: string; campaignId: string; revision: number }>;
  attempts: Record<string, DurableAttempt>; activeHead: Head | null; confirmedHead: Base | null;
  receipts: Record<string, Receipt>;
  activeCatalog: Catalog | null; activeInventory: Media[]; authorizationRevision: number;
  readProofs: Record<string, Proof>;
  readAuthorizations: Record<string, { proof: Proof; head: Head; authorizationRevision: number; media: Media; preauthorizedAt: string }>;
  mediaEvidence: Record<string, MediaEvidence>;
  sealedMedia: Record<string, { row: Media; base64: string }>;
};
export type Snapshot = { revision: number; fence: number; pendingAttemptId: string | null; leaseUntil?: string | null; updatedAt?: string; state: DurableState };
export type Commit = {
  expectedRevision: number; expectedFence: number; attemptId: string | null;
  phase: "edit" | "proof" | "prove" | "reserve" | "recover" | "prepare" | "activate" | "accept" | "inconclusive" | "fail";
  actorId: string | null; event: string; state: DurableState;
  validUntil?: string;
};
export interface DurableStore {
  read(): Promise<Snapshot>;
  commit(command: Commit): Promise<Snapshot>;
  consumeNonce(subject: string, nonce: string, expiresAt: string): Promise<void>;
}
