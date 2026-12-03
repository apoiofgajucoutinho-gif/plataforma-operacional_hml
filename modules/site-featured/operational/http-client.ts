import { randomBytes } from "node:crypto";
import { canonical, GenerationError, need } from "../integration/generation-v1/canonical";
import { signServiceRequest, type ServiceIdentity } from "./service-auth";

/** Transport for the existing executor, not a publisher. Exactly one fetch per call.
 * No retry on timeout, lost response, HTTP 503 or 8000000. Reconciliation uses
 * the original attempt and a fresh authenticated request, never a new admission.
 */
export class SignedSystemClient {
  constructor(private readonly origin: string, private readonly identity: ServiceIdentity,
    private readonly fetcher: typeof fetch, private readonly clock = Date.now, private readonly timeoutMs = 750) {
    const url = new URL(origin); need(url.protocol === "https:" && url.origin === origin && !url.username && !url.password, "PRIVATE_ORIGIN_INVALID");
  }
  async call(path: "/api/internal/site-featured/v1" | "/api/internal/site-featured/executor", body: unknown) {
    const raw = canonical(body), at = new Date(this.clock()).toISOString(), nonce = randomBytes(24).toString("base64url");
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(this.origin + path, { method: "POST", body: raw, redirect: "manual", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json", ...signServiceRequest(this.identity, "POST", path, raw, at, nonce) } });
      const reader = response.body?.getReader(); need(reader, "PRIVATE_RESPONSE_MISSING", 503);
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 4194304) { await reader.cancel(); throw new GenerationError("PRIVATE_RESPONSE_TOO_LARGE", 503); } chunks.push(part.value); }
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      // A closed private response carries its own operation status, including
      // denied/conflict/unavailable. Preserve it for the V4 reader to interpret.
      if (path.endsWith("/v1") && value.schemaVersion === 1 && value.operation) return value;
      need(response.ok, "PRIVATE_OPERATION_REFUSED", response.status); return value;
    } catch (error) {
      if (error instanceof GenerationError) throw error;
      throw new GenerationError("TRANSPORT_OUTCOME_UNKNOWN", 503);
    } finally { clearTimeout(timer); }
  }
}
