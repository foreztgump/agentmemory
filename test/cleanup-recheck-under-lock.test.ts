import { describe, it, expect, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerAutoForgetFunction } from "../src/functions/auto-forget.js";
import { registerEvictFunction } from "../src/functions/evict.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import type { Memory } from "../src/types.js";

function setup() {
  const store = new Map<string, Map<string, unknown>>();
  const functions = new Map<string, Function>();
  const kv = {
    get: async (scope: string, key: string) => structuredClone(store.get(scope)?.get(key) ?? null) as never,
    set: async (scope: string, key: string, data: unknown) => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, structuredClone(data));
      return data;
    },
    delete: async (scope: string, key: string) => { store.get(scope)?.delete(key); },
    list: async (scope: string) => structuredClone([...(store.get(scope)?.values() ?? [])]) as never,
  };
  const sdk = {
    registerFunction: (id: string, fn: Function) => functions.set(id, fn),
    registerTrigger: () => {},
    trigger: async () => undefined,
  };
  registerAutoForgetFunction(sdk as never, kv as never);
  registerEvictFunction(sdk as never, kv as never);
  const run = (id: string) => functions.get(id)!({});
  const put = (id: string, over: Partial<Memory>) =>
    kv.set(KV.memories, id, {
      id, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", type: "fact", title: id,
      content: "always run the full test suite before pushing any commit", concepts: ["c"], files: [], sessionIds: [],
      strength: 5, version: 1, isLatest: true, ...over,
    });
  const read = (id: string): Promise<Memory | null> => kv.get(KV.memories, id);
  const editWhileSweepWaits = async (id: string, over: Partial<Memory>, sweep: string) => {
    const holder = withKeyedLock("mem:remember", async () => {
      await new Promise((r) => setTimeout(r, 20));
      await kv.set(KV.memories, id, { ...(await read(id))!, ...over });
    });
    const result = await run(sweep);
    await holder;
    return result;
  };
  return { run, put, read, editWhileSweepWaits };
}

const PAST = "2020-01-01T00:00:00Z";
const FUTURE = "2099-01-01T00:00:00Z";

describe("cleanup re-checks a memory under the lock", () => {
  it.each(["mem::auto-forget", "mem::evict"])("%s keeps a memory whose expiry was extended while it waited", async (sweep) => {
    const t = setup();
    await t.put("mem_a", { forgetAfter: PAST });
    const result = await t.editWhileSweepWaits("mem_a", { forgetAfter: FUTURE }, sweep);
    expect((await t.read("mem_a"))?.forgetAfter).toBe(FUTURE);
    expect(result.ttlExpired ?? result.expiredMemories).toEqual(sweep === "mem::evict" ? 0 : []);
  });

  it("evict keeps an old version that became latest again while it waited", async () => {
    const t = setup();
    await t.put("mem_a", { isLatest: false, createdAt: PAST });
    await t.editWhileSweepWaits("mem_a", { isLatest: true }, "mem::evict");
    expect((await t.read("mem_a"))?.isLatest).toBe(true);
  });

  it("contradiction pass keeps a memory whose content or project changed while it waited", async () => {
    for (const over of [{ content: "something else" }, { project: "beta" }]) {
      const t = setup();
      await t.put("mem_old", {});
      await t.put("mem_new", { createdAt: "2026-02-01T00:00:00Z", project: "alpha" });
      await t.editWhileSweepWaits("mem_old", over, "mem::auto-forget");
      expect(await t.read("mem_old")).toMatchObject({ isLatest: true, ...over });
    }
  });

  it("does not retire a memory through an unscoped one retired by another project", async () => {
    const t = setup();
    await t.put("mem_alpha", { project: "alpha", createdAt: "2026-01-01T00:00:00Z" });
    await t.put("mem_unscoped", { createdAt: "2026-02-01T00:00:00Z" });
    await t.put("mem_beta", { project: "beta", createdAt: "2026-03-01T00:00:00Z" });
    await t.run("mem::auto-forget");
    expect((await t.read("mem_unscoped"))?.isLatest).toBe(false);
    expect((await t.read("mem_alpha"))?.isLatest).toBe(true);
  });
});
