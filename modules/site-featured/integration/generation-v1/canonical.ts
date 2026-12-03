import { createHash } from "node:crypto";

export class GenerationError extends Error {
  constructor(public readonly code: string, public readonly status = 422) { super(code); }
}
export function need(condition: unknown, code: string, status = 422): asserts condition { if (!condition) throw new GenerationError(code, status); }
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") { need(value.isWellFormed(), "INVALID_UNICODE"); return JSON.stringify(value); }
  if (typeof value === "number") { need(Number.isSafeInteger(value), "UNSAFE_NUMBER"); return String(value); }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  need(value && Object.prototype.toString.call(value) === "[object Object]", "INVALID_JSON_VALUE");
  const object = value as Record<string, unknown>;
  return "{" + Object.keys(object).sort().map(k => { need(/^[\x20-\x7e]+$/.test(k), "NON_ASCII_KEY"); return JSON.stringify(k) + ":" + canonical(object[k]); }).join(",") + "}";
}
export const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
export const clone = <T>(value: T): T => structuredClone(value);
export function parseCanonical(raw: string, maxBytes: number): unknown {
  need(typeof raw === "string" && raw.isWellFormed() && !raw.startsWith("\ufeff"), "INVALID_UTF8");
  need(Buffer.byteLength(raw, "utf8") <= maxBytes, "PAYLOAD_TOO_LARGE", 413);
  let value: unknown; try { value = JSON.parse(raw); } catch { throw new GenerationError("INVALID_JSON"); }
  // Exact canonical comparison also rejects duplicate keys, BOM, whitespace and noncanonical escapes/numbers.
  need(canonical(value) === raw, "NON_CANONICAL_JSON"); return value;
}
export function instant(value: string, privateDate = true) {
  need((privateDate ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/).test(value), "INVALID_DATE");
  const n = Date.parse(value); need(Number.isFinite(n) && new Date(n).toISOString() === (value.length === 20 ? value.replace("Z", ".000Z") : value), "INVALID_DATE"); return n;
}
export const etag = (generationId: string, representationSha256: string) => '"' + digest(generationId + "\n" + representationSha256) + '"';
