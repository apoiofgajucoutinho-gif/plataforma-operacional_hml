import { GenerationError, need } from "../integration/generation-v1/canonical";
export async function readJsonBody(request: Request, max = 1100000) {
  need(request.headers.get("content-type")?.split(";")[0] === "application/json", "JSON_REQUIRED", 415);
  const reader = request.body?.getReader(); need(reader, "BODY_REQUIRED"); const chunks: Uint8Array[] = []; let size = 0;
  try { while (true) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; need(size <= max, "BODY_TOO_LARGE", 413); chunks.push(value); } }
  catch (e) { await reader.cancel().catch(() => {}); throw e; }
  const raw = Buffer.concat(chunks).toString("utf8"); let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { throw new GenerationError("INVALID_JSON"); }
  need(body && typeof body === "object" && !Array.isArray(body), "INVALID_JSON"); return { raw, body };
}
export const featuredResponse = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
export function featuredFailure(error: unknown) {
  const e = error instanceof GenerationError ? error : new GenerationError("FEATURED_UNAVAILABLE", 503);
  // IDs, state hashes and short codes belong in the durable journal; no raw
  // requests, credentials, patient data or internal exception text in logs.
  console.warn("featured.hml.request_failed", { code: e.code, status: e.status });
  return featuredResponse({ error: e.code }, e.status);
}
