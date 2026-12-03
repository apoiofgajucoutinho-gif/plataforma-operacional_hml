import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { env } from "@/lib/env";
import { extractSupabaseProjectRef } from "@/lib/supabase/environment-guard";
import { digest, GenerationError, need, parseCanonical } from "../integration/generation-v1/canonical";
import { schema } from "../integration/generation-v1/contracts";
import { OperationalFeaturedGateway, type GenerationVerifier } from "./gateway";
import { PostgresFeaturedStore } from "./store";
import type { OperationalPolicy } from "./types";
import type { ServiceIdentity } from "./service-auth";
import { sealFeaturedMedia } from "./media-seal";
import { configuredR2Verifier } from "./r2-reader";

/** Defaults closed. No synthetic profile is promoted to HML by changing a flag. */
export function operationalPolicy(): OperationalPolicy {
  need(process.env.JULIANA_FEATURED_HML_ENABLED === "true", "HML_GATE_CLOSED", 503);
  let policy: OperationalPolicy; try { policy = JSON.parse(process.env.JULIANA_FEATURED_HML_POLICY || ""); } catch { throw new GenerationError("HML_CONFIG_PENDING", 503); }
  need(policy.environment === "hml" && policy.enabled && policy.isolationVerified && policy.coordinationVerified && policy.isolationEvidenceId && policy.allowedHmlUserIds?.length, "HML_CONFIG_PENDING", 503);
  need(policy.supabaseProjectRef && extractSupabaseProjectRef(env.supabaseUrl) === policy.supabaseProjectRef, "DATABASE_TARGET_MISMATCH", 503);
  schema("source", policy.source);
  const profileUtf8 = process.env.JULIANA_FEATURED_HML_PROFILE_UTF8 || "";
  need(profileUtf8, "HML_PROFILE_PENDING", 503);
  let approvedProfile: Record<string, unknown>;
  try { approvedProfile = parseCanonical(profileUtf8, 131072) as Record<string, unknown>; }
  catch { throw new GenerationError("HML_PROFILE_INVALID", 503); }
  need(approvedProfile && typeof approvedProfile === "object" && digest(profileUtf8) === policy.source.profileSha256
    && approvedProfile.profileId === policy.source.profileId && approvedProfile.targetId === policy.targetId && approvedProfile.resourceId === policy.resourceId
    && approvedProfile.pagesDeploymentId === policy.source.pagesDeploymentId && approvedProfile.purpose === "featured-hml"
    && approvedProfile.physicalGroupId === policy.physicalGroupId && approvedProfile.canonicalOrigin === policy.canonicalOrigin && approvedProfile.adapterVersion === policy.source.adapterVersion
    && approvedProfile.publishable === false && approvedProfile.bootstrapAllowed === false && approvedProfile.adoptionFixtureAllowed === false
    && policy.bootstrapAllowed === false
    && typeof approvedProfile.authAudience === "string" && approvedProfile.authAudience === policy.authAudience
    && !String(approvedProfile.profileId).startsWith("fixture-"), "HML_PROFILE_NOT_APPROVED", 503);
  need(JSON.stringify(approvedProfile.allowedOperations) === JSON.stringify(["publish", "pause", "resume"]), "HML_OPERATION_SCOPE_INVALID", 503);
  const timing = approvedProfile.timingMs as Record<string, unknown> | undefined;
  need(timing && timing.lease === policy.leaseMs && timing.acceptanceProofMaxAge === policy.proofMaxAgeMs && timing.publicRequestDeadline === policy.publicCycleMs && timing.requestClockSkew === policy.requestSkewMs, "HML_TIMING_MISMATCH", 503);
  need(policy.canonicalOrigin === new URL(policy.canonicalOrigin).origin && policy.canonicalOrigin.endsWith(".pages.dev"), "HML_ORIGIN_INVALID", 503);
  for (const value of [policy.leaseMs, policy.proofMaxAgeMs, policy.requestSkewMs, policy.publicCycleMs]) need(Number.isSafeInteger(value) && value > 0, "HML_TIMING_UNDEFINED", 503);
  return policy;
}
// Missing reader configuration still refuses verification. Configuring the
// read-only adapter never bypasses operationalPolicy or enables the feature.
const pendingVerifier: GenerationVerifier = {
  async verifyPrepared() { throw new GenerationError("V4_IMMUTABLE_READER_PENDING", 503); },
  async verifyExposure() { throw new GenerationError("V4_EXPOSURE_VERIFIER_PENDING", 503); },
};
export function featuredRuntime() {
  const policy = operationalPolicy(), admin = createAdminClient(); need(admin, "SERVICE_IDENTITY_PENDING", 503);
  const store = new PostgresFeaturedStore(async (name, args) => { const result = await admin.rpc(name, args); return { data: result.data, error: result.error }; }, policy);
  const verifier = configuredR2Verifier(policy, process.env.JULIANA_FEATURED_HML_R2_READER_CONFIG,
    process.env.JULIANA_FEATURED_HML_R2_READER_ACCESS_KEY_ID, process.env.JULIANA_FEATURED_HML_R2_READER_SECRET_ACCESS_KEY,
    process.env.JULIANA_FEATURED_HML_R2_READER_CONFIG ? serviceIdentities().map(x => x.secret) : []) || pendingVerifier;
  return { policy, store, gateway: new OperationalFeaturedGateway(store, policy, verifier, Date.now, sealFeaturedMedia) };
}
export async function featuredAccess() {
  const runtime = featuredRuntime(), client = await createClient();
  const { data: { user }, error } = await client.auth.getUser(); need(!error && user, "UNAUTHENTICATED", 401);
  need(runtime.policy.allowedHmlUserIds!.includes(user.id), "HML_TESTER_ONLY", 403);
  const admin = createAdminClient(); need(admin, "SERVICE_IDENTITY_PENDING", 503);
  const { data, error: membershipError } = await admin.from("tenant_members").select("role").eq("tenant_id", runtime.policy.tenantId).eq("user_id", user.id).eq("ativo", true).limit(2);
  need(!membershipError && data?.length === 1 && ["ADMIN", "ESPECIALISTA"].includes(data[0].role), "FORBIDDEN", 403);
  if (data[0].role !== "ADMIN") {
    const permission = await admin.from("tenant_module_permissions").select("can_read,can_write").eq("tenant_id", runtime.policy.tenantId).eq("role", data[0].role).eq("module", "instagram").maybeSingle();
    need(!permission.error && permission.data?.can_read && permission.data?.can_write, "FORBIDDEN", 403);
  }
  return { ...runtime, actor: { id: user.id, role: data[0].role as "ADMIN" | "ESPECIALISTA" } };
}
export function serviceIdentities(): ServiceIdentity[] {
  let identities: ServiceIdentity[]; try { identities = JSON.parse(process.env.JULIANA_FEATURED_HML_IDENTITIES || ""); } catch { throw new GenerationError("SERVICE_IDENTITY_PENDING", 503); }
  need(Array.isArray(identities) && identities.length > 0, "SERVICE_IDENTITY_PENDING", 503);
  const allowed: Record<string, string[]> = { function: ["read-active", "confirm-public"], executor: ["admit", "prepare", "activate", "prove", "accept", "reconcile", "read-heads", "read-acceptance", "work"], recovery: ["recover-attempt", "read-heads", "read-acceptance", "prepare", "activate", "prove", "accept", "reconcile"] };
  const p = operationalPolicy();
  for (const i of identities) need(allowed[i.kind] && i.secret.length >= 43 && i.targetId === p.targetId && i.resourceId === p.resourceId && i.capabilities.every(x => allowed[i.kind].includes(x)), "SERVICE_IDENTITY_INVALID", 503);
  for (const i of identities) need(i.audience === p.authAudience && !!i.issuedAt && !!i.expiresAt && Number.isFinite(Date.parse(i.issuedAt)) && Number.isFinite(Date.parse(i.expiresAt)) && Date.parse(i.issuedAt) < Date.parse(i.expiresAt), "SERVICE_IDENTITY_LIFETIME_INVALID", 503);
  for (const i of identities) need(i.kind !== "function" || i.pagesDeploymentId === p.source.pagesDeploymentId, "FUNCTION_IDENTITY_RUNTIME_MISMATCH", 503);
  need(new Set(identities.map(x => x.keyId)).size === identities.length && new Set(identities.map(x => x.secret)).size === identities.length, "SERVICE_IDENTITIES_NOT_SEGREGATED", 503);
  return identities;
}
