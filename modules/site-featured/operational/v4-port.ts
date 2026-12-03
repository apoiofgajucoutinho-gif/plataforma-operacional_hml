import { canonical, clone, need } from "../integration/generation-v1/canonical";
import type { GrantRef, MediaEvidence, Prepared, Receipt } from "../integration/generation-v1/types";
import { OperationalFeaturedGateway } from "./gateway";
import { handlePrivate } from "./private-api";
import type { Principal } from "./types";

/** Async port matched against the actual V4 bridge (SHA da85f069…532e3).
 * This wraps the System's durable gateway; it does not implement another executor.
 * authenticate is supplied by HTTP auth in HML, or trusted fixture identity in tests.
 */
export function createOperationalV4Port(gateway: OperationalFeaturedGateway, authenticate: (context: unknown) => Principal, clock = Date.now) {
  const auth = (value: unknown) => { const principal = authenticate(value); need(principal, "UNAUTHENTICATED", 401); return principal; };
  return {
    async request(context: unknown, request: unknown) { return handlePrivate(gateway, auth(context), request, clock()); },
    async admit(context: unknown, input: { bytes: Uint8Array; attemptId: string }) {
      const principal = auth(context), raw = Buffer.from(input.bytes).toString("utf8"), s = await gateway.read();
      const decisionRef = Object.keys(s.state.requests).find(key => s.state.requests[key].rawEnvelope === raw);
      need(decisionRef, "UNAUTHORIZED_CANDIDATE", 403);
      return clone((await gateway.admit(principal, decisionRef, raw, input.attemptId)).grant);
    },
    async authorizeReplay(context: unknown, input: { attemptId: string }) { await gateway.historical(auth(context), input.attemptId); },
    async mutate(context: unknown, operation: string, input: { attemptId: string; grant: GrantRef; prepared?: Prepared; receipt?: Receipt; evidence?: MediaEvidence | null }) {
      const principal = auth(context), args = [principal, input.attemptId, input.grant] as const;
      if (operation === "prepare") { need(input.prepared, "PREPARED_REQUIRED"); await gateway.prepare(...args, input.prepared); return; }
      if (operation === "activate") {
        const result = await gateway.activate(...args), a = result.state.attempts[input.attemptId];
        return clone({ ...a.activation!, generationId: a.prepared!.generationId, generationManifestSha256: a.prepared!.generationManifestSha256, attemptId: input.attemptId });
      }
      if (operation === "prove") { need(input.receipt, "RECEIPT_REQUIRED"); await gateway.prove(...args, canonical(input.receipt), input.evidence); return; }
      if (operation === "accept") { need(input.receipt, "RECEIPT_REQUIRED"); return (await gateway.accept(...args, canonical(input.receipt))).historicalAcceptance; }
      if (operation === "abort") { await gateway.failBeforeActivation(...args); return; }
      need(false, "OPERATION_NOT_ENABLED", 403);
    },
  };
}
