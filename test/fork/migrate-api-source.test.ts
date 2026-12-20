import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerApiTriggers } from "../../src/triggers/api.js";

function migrateEndpoint() {
  const fns = new Map<string, (req: unknown) => Promise<{ status_code: number; body: unknown }>>();
  const trigger = vi.fn(async (_call: { function_id: string; payload: unknown }) => ({ success: true }));
  const sdk = {
    registerFunction: (id: string | { id: string }, fn: never) => void fns.set(typeof id === "string" ? id : id.id, fn),
    registerTrigger: () => {},
    trigger,
  };
  registerApiTriggers(sdk as never, {} as never);
  return { call: (body: Record<string, unknown>) => fns.get("api::migrate")!({ headers: {}, body }), trigger };
}

describe("POST /agentmemory/migrate", () => {
  it.each([null, 3, false, {}, ["content"]])("forwards a source of %j so mem::migrate can refuse it", async (source) => {
    const { call, trigger } = migrateEndpoint();

    await call({ step: "infer-memory-projects", source });

    expect(trigger.mock.calls[0][0].payload).toMatchObject({ step: "infer-memory-projects", source });
  });

  it("leaves source out when the caller sent none", async () => {
    const { call, trigger } = migrateEndpoint();

    await call({ step: "infer-memory-projects" });

    expect(trigger.mock.calls[0][0].payload).not.toHaveProperty("source");
  });
});
