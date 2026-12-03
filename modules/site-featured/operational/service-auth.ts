import { createHmac, timingSafeEqual } from "node:crypto";
import { digest, GenerationError, need } from "../integration/generation-v1/canonical";
import type { DurableStore, Principal } from "./types";

export type ServiceIdentity = Principal & { keyId: string; secret: string; authScheme?: "hmac" | "bearer"; issuedAt?: string; expiresAt?: string };
const signingInput = (method: string, path: string, timestamp: string, nonce: string, body: string) =>
  ["norwyn-featured-hml-auth-v1", method.toUpperCase(), path, timestamp, nonce, digest(body)].join("\n");
export function signServiceRequest(identity: ServiceIdentity, method: string, path: string, body: string, timestamp: string, nonce: string) {
  need(identity.secret.length >= 43 && /^[A-Za-z0-9_-]{16,96}$/.test(nonce), "AUTH_CONFIG_INVALID", 503);
  const signature = createHmac("sha256", identity.secret).update(signingInput(method, path, timestamp, nonce, body)).digest("hex");
  return { "x-norwyn-key-id": identity.keyId, "x-norwyn-timestamp": timestamp, "x-norwyn-nonce": nonce, "x-norwyn-signature": signature };
}
/** Key lookup is server-owned. Scope, role and capabilities never come from request JSON. */
export async function authenticateService(request: Request, body: string, identities: readonly ServiceIdentity[], store: DurableStore, now: number, skewMs: number): Promise<Principal> {
  const authorization = request.headers.get("authorization");
  if (authorization) {
    need(new URL(request.url).pathname.endsWith("/v1") && !request.headers.has("x-norwyn-signature"), "UNAUTHENTICATED", 401);
    const token = /^Bearer ([A-Za-z0-9_.~+\/=-]{24,4096})$/.exec(authorization)?.[1]; need(token, "UNAUTHENTICATED", 401);
    const supplied = Buffer.from(digest(token), "hex");
    const identity = identities.find(x => x.authScheme === "bearer" && timingSafeEqual(Buffer.from(digest(x.secret), "hex"), supplied));
    need(identity, "UNAUTHENTICATED", 401);
    need((!identity.issuedAt || Date.parse(identity.issuedAt) <= now) && (!identity.expiresAt || Date.parse(identity.expiresAt) > now), "AUTH_EXPIRED", 401);
    let wire: { requestId?: unknown; requestedAt?: unknown }; try { wire = JSON.parse(body); } catch { throw new GenerationError("UNAUTHENTICATED", 401); }
    need(typeof wire.requestId === "string" && wire.requestId.length <= 128 && typeof wire.requestedAt === "string" && Math.abs(now - Date.parse(wire.requestedAt)) <= skewMs, "AUTH_EXPIRED", 401);
    // Compatible with the existing V4 Bearer reader: replay protection uses the
    // closed request's ID/time. No extra header or DTO field is required.
    try { await store.consumeNonce(identity.subject, digest("bearer\n" + wire.requestId), new Date(now + 2 * skewMs).toISOString()); }
    catch { throw new GenerationError("AUTH_REPLAY_OR_STORE_UNAVAILABLE", 503); }
    const { secret: _, keyId: __, authScheme: ___, issuedAt: ____, expiresAt: _____, ...principal } = identity; return principal;
  }
  const id = request.headers.get("x-norwyn-key-id"), timestamp = request.headers.get("x-norwyn-timestamp") || "", nonce = request.headers.get("x-norwyn-nonce") || "";
  const identity = identities.find(x => x.keyId === id && x.authScheme !== "bearer"), supplied = request.headers.get("x-norwyn-signature") || "";
  need(identity && /^[a-f0-9]{64}$/.test(supplied) && /^[A-Za-z0-9_-]{16,96}$/.test(nonce), "UNAUTHENTICATED", 401);
  const instant = Date.parse(timestamp);
  need(Number.isFinite(instant) && new Date(instant).toISOString() === timestamp && Math.abs(now - instant) <= skewMs, "AUTH_EXPIRED", 401);
  need((!identity.issuedAt || Date.parse(identity.issuedAt) <= now) && (!identity.expiresAt || Date.parse(identity.expiresAt) > now), "AUTH_EXPIRED", 401);
  const expected = signServiceRequest(identity, request.method, new URL(request.url).pathname, body, timestamp, nonce)["x-norwyn-signature"];
  need(timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex")), "UNAUTHENTICATED", 401);
  // Durable unique insertion, not a process-local replay cache. Fail closed on DB failure.
  try { await store.consumeNonce(identity.subject, nonce, new Date(now + 2 * skewMs).toISOString()); }
  catch { throw new GenerationError("AUTH_REPLAY_OR_STORE_UNAVAILABLE", 503); }
  const { secret: _, keyId: __, authScheme: ___, issuedAt: ____, expiresAt: _____, ...principal } = identity;
  return principal;
}
