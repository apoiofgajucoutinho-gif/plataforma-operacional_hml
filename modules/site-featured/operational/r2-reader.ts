import { createHmac } from "node:crypto";
import { digest, GenerationError, need } from "../integration/generation-v1/canonical";
import { ImmutableGenerationVerifier, type ImmutableArtifactReader } from "./artifacts";
import type { OperationalPolicy } from "./types";

export type PrivateR2Config = {
  endpoint: string; bucket: string; prefix: string;
  targetId: string; resourceId: string; physicalGroupId: string;
  timeoutMs: number;
};
type Credentials = { accessKeyId: string; secretAccessKey: string };
const kinds = ["manifest", "catalog", "inventory", "media"] as const;
const hmac = (key: string | Uint8Array, value: string) => createHmac("sha256", key).update(value).digest();
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, x => "%" + x.charCodeAt(0).toString(16).toUpperCase());

/** Server-side GetObject only. No list/write/delete, public URL or presigned URL.
 * Scope comes from trusted configuration, never from caller-supplied URLs.
 * Authentication is S3 SigV4 (R2 region auto), independent of service HMAC/Bearer.
 */
export function createPrivateR2Reader(config: PrivateR2Config, credentials: Credentials,
  fetcher: typeof fetch = fetch, clock = Date.now): ImmutableArtifactReader {
  need(config && typeof config === "object" && Object.keys(config).sort().join(",") ===
    "bucket,endpoint,physicalGroupId,prefix,resourceId,targetId,timeoutMs", "R2_READER_CONFIG_INVALID", 503);
  const c = Object.freeze({ ...config }), keys = Object.freeze({ ...credentials });
  need(/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(c.endpoint)
    && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(c.bucket)
    && /^featured-hml\/[A-Za-z0-9_-]+\/$/.test(c.prefix)
    && [c.targetId, c.resourceId, c.physicalGroupId].every(x => typeof x === "string"
      && /^[A-Za-z0-9_.:-]{1,128}$/.test(x) && x !== "." && x !== "..")
    && Number.isSafeInteger(c.timeoutMs) && c.timeoutMs > 0 && c.timeoutMs <= 5000,
  "R2_READER_CONFIG_INVALID", 503);
  need(/^[A-Za-z0-9]{16,128}$/.test(keys.accessKeyId) && /^[A-Za-z0-9/+_=.-]{32,128}$/.test(keys.secretAccessKey),
    "R2_READER_CREDENTIALS_PENDING", 503);
  return Object.freeze({
    async read(resourceId: string, kind: (typeof kinds)[number], hash: string) {
      need(resourceId === c.resourceId && kinds.includes(kind) && /^[a-f0-9]{64}$/.test(hash), "R2_OBJECT_SCOPE_DENIED", 403);
      const objectKey = c.prefix + encode(resourceId) + "/" + kind + "/" + hash;
      const pathname = "/" + c.bucket + "/" + objectKey;
      const url = new URL(c.endpoint + pathname), at = new Date(clock()).toISOString().replace(/[:-]|\.\d{3}/g, "");
      const date = at.slice(0, 8), scope = date + "/auto/s3/aws4_request", payloadHash = digest("");
      const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
      const canonicalHeaders = "host:" + url.host + "\nx-amz-content-sha256:" + payloadHash + "\nx-amz-date:" + at + "\n";
      const canonicalRequest = ["GET", pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
      const signingKey = hmac(hmac(hmac(hmac("AWS4" + keys.secretAccessKey, date), "auto"), "s3"), "aws4_request");
      const signature = hmac(signingKey, ["AWS4-HMAC-SHA256", at, scope, digest(canonicalRequest)].join("\n")).toString("hex");
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const timeout = setTimeout(() => { controller.abort(); void reader?.cancel().catch(() => {}); }, c.timeoutMs);
      try {
        const response = await fetcher(url, { method: "GET", redirect: "manual", cache: "no-store", signal: controller.signal,
          headers: { "x-amz-date": at, "x-amz-content-sha256": payloadHash,
            Authorization: "AWS4-HMAC-SHA256 Credential=" + keys.accessKeyId + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature } });
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel().catch(() => {});
          // Missing/denied private objects are authority failure, never proof
          // that a public media request is unauthorized.
          throw new GenerationError("R2_PRIVATE_OBJECT_UNAVAILABLE", 503);
        }
        const max = 262144, declared = response.headers.get("content-length");
        if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max)) {
          await response.body.cancel().catch(() => {}); throw new GenerationError("R2_OBJECT_SIZE_INVALID", 503);
        }
        reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
        while (true) {
          const part = await reader.read(); need(!controller.signal.aborted, "R2_PRIVATE_OBJECT_UNAVAILABLE", 503);
          if (part.done) break;
          size += part.value.byteLength; need(size <= max, "R2_OBJECT_SIZE_INVALID", 503); chunks.push(part.value);
        }
        need(declared === null || Number(declared) === size, "R2_OBJECT_SIZE_INVALID", 503);
        const bytes = Buffer.concat(chunks);
        need(digest(bytes) === hash, "AUTHORIZED_OBJECT_DIVERGENT", 503);
        return bytes;
      } catch (error) {
        if (error instanceof GenerationError) throw error;
        throw new GenerationError("R2_PRIVATE_OBJECT_UNAVAILABLE", 503);
      } finally {
        clearTimeout(timeout); await reader?.cancel().catch(() => {}); reader?.releaseLock();
      }
    },
  });
}

/** Optional until configured; absent configuration preserves the closed gate.
 * It does not provision a credential, inspect env files or contact R2 here.
 */
export function configuredR2Verifier(policy: OperationalPolicy, configUtf8: string | undefined,
  accessKeyId: string | undefined, secretAccessKey: string | undefined, serviceSecrets: readonly string[], fetcher: typeof fetch = fetch) {
  if (!configUtf8) return null;
  let config: PrivateR2Config;
  try { config = JSON.parse(configUtf8); } catch { throw new GenerationError("R2_READER_CONFIG_INVALID", 503); }
  need(config && config.targetId === policy.targetId && config.resourceId === policy.resourceId
    && config.physicalGroupId === policy.physicalGroupId, "R2_READER_SCOPE_MISMATCH", 503);
  need(accessKeyId && secretAccessKey && !serviceSecrets.includes(secretAccessKey) && !serviceSecrets.includes(accessKeyId), "R2_READER_IDENTITY_NOT_SEGREGATED", 503);
  return new ImmutableGenerationVerifier(createPrivateR2Reader(config, { accessKeyId, secretAccessKey }, fetcher));
}
