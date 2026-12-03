import { featuredAccess } from "@/modules/site-featured/operational/runtime";
import { featuredFailure, featuredResponse, readJsonBody } from "@/modules/site-featured/operational/http";
import { need } from "@/modules/site-featured/integration/generation-v1/canonical";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET() {
  try { const { gateway } = await featuredAccess(); const s = await gateway.read(); return featuredResponse({ state: s.state.ui, now: new Date().toISOString() }); }
  catch (error) { return featuredFailure(error); }
}
export async function POST(request: Request) {
  try {
    const { gateway, actor, policy } = await featuredAccess();
    need(request.headers.get("origin") === new URL(process.env.NEXT_PUBLIC_APP_URL || "").origin && request.headers.get("sec-fetch-site") !== "cross-site", "ORIGIN_DENIED", 403);
    const { body } = await readJsonBody(request);
    need(Object.keys(body).every(x => ["action", "id", "expectedVersion", "draft", "reviewed"].includes(x)) && Number.isSafeInteger(body.expectedVersion) && (body.id === null || typeof body.id === "string"), "INVALID_COMMAND");
    const s = await gateway.edit(actor, { action: String(body.action), id: body.id as string | null, expectedVersion: Number(body.expectedVersion), draft: body.draft, reviewed: body.reviewed === true });
    return featuredResponse({ state: s.state.ui, now: new Date().toISOString(), environment: policy.environment });
  } catch (error) { return featuredFailure(error); }
}
