import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerSmartSearchFunction } from "../src/functions/smart-search.js";
import type { CompressedObservation, Memory, Session } from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  const observationReads: string[] = [];
  return {
    observationReads,
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      if (scope.startsWith("mem:obs:")) observationReads.push(scope);
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      functions.set(typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

type ExpandResult = { results: Array<{ obsId: string; observation: CompressedObservation }> };

describe("smart-search expandIds for ids that are not stored", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    for (let i = 0; i < 50; i++) {
      const session: Session = {
        id: `ses_${i}`,
        project: "p",
        cwd: "/tmp",
        startedAt: "2026-02-01T00:00:00Z",
        status: "completed",
        observationCount: 1,
      };
      await kv.set("mem:sessions", session.id, session);
    }
    const obs: CompressedObservation = {
      id: "obs_unindexed",
      sessionId: "ses_42",
      timestamp: "2026-02-01T10:00:00Z",
      type: "file_edit",
      title: "Unindexed observation",
      facts: [],
      narrative: "stored without an obs-session index entry",
      concepts: [],
      files: [],
      importance: 5,
    };
    await kv.set("mem:obs:ses_42", obs.id, obs);
    registerSmartSearchFunction(sdk as never, kv as never, async () => []);
  });

  it("returns nothing for a missing memory id without reading any session's observations", async () => {
    const result = (await sdk.trigger("mem::smart-search", {
      expandIds: ["mem_does_not_exist"],
    })) as ExpandResult;

    expect(result.results).toHaveLength(0);
    expect(kv.observationReads).toHaveLength(0);
  });

  it("still expands a stored memory", async () => {
    const memory: Memory = {
      id: "mem_present",
      createdAt: "2026-07-19T00:00:00Z",
      updatedAt: "2026-07-19T00:00:00Z",
      type: "fact",
      title: "Present memory",
      content: "present",
      concepts: [],
      files: [],
      sessionIds: [],
      strength: 5,
      version: 1,
      supersedes: [],
      sourceObservationIds: [],
      isLatest: true,
    };
    await kv.set("mem:memories", memory.id, memory);

    const result = (await sdk.trigger("mem::smart-search", {
      expandIds: [memory.id],
    })) as ExpandResult;

    expect(result.results.map((r) => r.obsId)).toEqual(["mem_present"]);
  });

  it("still finds an observation that is missing from the obs-session index", async () => {
    const result = (await sdk.trigger("mem::smart-search", {
      expandIds: ["obs_unindexed"],
    })) as ExpandResult;

    expect(result.results.map((r) => r.obsId)).toEqual(["obs_unindexed"]);
  });
});
