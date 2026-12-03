import { equal, GenerationError, need } from "../integration/generation-v1/canonical";
import type { Commit, DurableStore, OperationalPolicy, Snapshot } from "./types";

export type RpcPort = (name: string, params: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string } | null }>;
/** All writes are one database RPC. There is no read/modify/write via REST tables. */
export class PostgresFeaturedStore implements DurableStore {
  constructor(private readonly rpc: RpcPort, private readonly policy: OperationalPolicy) {}
  private async call(name: string, args: Record<string, unknown>) {
    const { data, error } = await this.rpc(name, { p_target: this.policy.targetId, p_resource: this.policy.resourceId, ...args });
    if (error) throw new GenerationError(error.code === "40001" ? "CAS_OR_FENCE_CONFLICT" : error.code === "42501" ? "FORBIDDEN" : "DURABLE_STORE_UNAVAILABLE", error.code === "40001" ? 409 : error.code === "42501" ? 403 : 503);
    return data;
  }
  private scoped(value: unknown): Snapshot {
    const snapshot = value as Snapshot & { scope: unknown };
    need(snapshot && equal(snapshot.scope || null, { targetId: this.policy.targetId, resourceId: this.policy.resourceId, tenantId: this.policy.tenantId, physicalGroupId: this.policy.physicalGroupId }), "DURABLE_SCOPE_MISMATCH", 503);
    return snapshot;
  }
  async read(): Promise<Snapshot> { return this.scoped(await this.call("featured_hml_read", {})); }
  async commit(command: Commit): Promise<Snapshot> { return this.scoped(await this.call("featured_hml_commit", { p_command: command, p_epoch: this.policy.writerEpoch })); }
  async consumeNonce(subject: string, nonce: string, expiresAt: string) {
    await this.call("featured_hml_nonce", { p_subject: subject, p_nonce: nonce, p_expires: expiresAt });
  }
}
