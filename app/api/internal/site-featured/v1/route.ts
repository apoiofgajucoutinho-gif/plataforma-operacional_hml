import { featuredRuntime, serviceIdentities } from "@/modules/site-featured/operational/runtime";
import { authenticateService } from "@/modules/site-featured/operational/service-auth";
import { handlePrivate, privateFailure } from "@/modules/site-featured/operational/private-api";
import { featuredFailure, featuredResponse, readJsonBody } from "@/modules/site-featured/operational/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  let requestBody: unknown;
  try {
    const r = featuredRuntime(), { raw, body } = await readJsonBody(request, 16384);
    requestBody = body;
    const principal = await authenticateService(request, raw, serviceIdentities(), r.store, Date.now(), r.policy.requestSkewMs);
    const result = await handlePrivate(r.gateway, principal, body);
    return featuredResponse(result, result.status === "unavailable" ? 503 : result.error?.code === "MEDIA_NOT_AUTHORIZED" ? 404 : result.status === "denied" ? 403 : result.status === "not-found" ? 404 : result.status === "conflict" ? 409 : 200);
  } catch (error) {
    const closed = privateFailure(requestBody, error);
    if (closed) return featuredResponse(closed, closed.status === "denied" ? (error && typeof error === "object" && "status" in error && error.status === 401 ? 401 : 403) : 503);
    return featuredFailure(error);
  }
}
