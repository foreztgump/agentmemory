import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { backfillMemoryProjects } from "../../src/fork/memory-project-backfill.js";
import { registerMigrateFunction } from "../../src/functions/migrate.js";
import { KV } from "../../src/state/schema.js";
import type { StateKV } from "../../src/state/kv.js";
import type { AuditEntry, Memory } from "../../src/types.js";

function makeKV() {
  const store = new Map<string, Map<string, unknown>>();
  const kv = {
    get: vi.fn(async <T>(scope: string, key: string): Promise<T | null> => (store.get(scope)?.get(key) as T) ?? null),
    set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    }),
    delete: vi.fn(async (scope: string, key: string) => {
      store.get(scope)?.delete(key);
    }),
    list: vi.fn(async <T>(scope: string): Promise<T[]> => Array.from((store.get(scope) ?? new Map()).values()) as T[]),
  };
  return { kv: kv as unknown as StateKV, mock: kv, store };
}

function makeMemory(id: string, over: Partial<Memory> = {}): Memory {
  return {
    id,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-02T00:00:00.000Z",
    type: "fact",
    title: `Memory ${id}`,
    content: `Content ${id}`,
    concepts: [],
    files: [],
    sessionIds: [],
    strength: 5,
    version: 1,
    isLatest: true,
    ...over,
  };
}

async function seed(kv: StateKV, memories: Memory[]): Promise<void> {
  for (const memory of memories) await kv.set(KV.memories, memory.id, memory);
}

function auditEntries(store: Map<string, Map<string, unknown>>): AuditEntry[] {
  return [...store.entries()].filter(([scope]) => scope.startsWith("mem:audit:20")).flatMap(([, rows]) => [...rows.values()] as AuditEntry[]);
}

const scoped = makeMemory("mem_scoped", { project: "propvision" });
const target = makeMemory("mem_target", { concepts: ["project:propvision"], title: "[x] untouched title" });
const stranger = makeMemory("mem_stranger", { concepts: ["project:nowhere"] });

describe("backfillMemoryProjects", () => {
  it("writes nothing on a dry run and returns what it would do", async () => {
    const { kv, mock, store } = makeKV();
    await seed(kv, [scoped, target, stranger]);
    mock.set.mockClear();

    const result = await backfillMemoryProjects(kv, true);

    expect(mock.set).not.toHaveBeenCalled();
    expect(auditEntries(store)).toEqual([]);
    expect(result).toMatchObject({
      updated: 1,
      skipped: 1,
      ambiguous: 1,
      conflicts: 0,
      byRule: { "project-concept": 1 },
      byProject: { propvision: 1 },
      assignments: [{ id: "mem_target", project: "propvision", rule: "project-concept" }],
    });
  });

  it("sets only the project, leaves the rest of the memory alone and audits the run", async () => {
    const { kv, store } = makeKV();
    await seed(kv, [scoped, target, stranger]);

    const result = await backfillMemoryProjects(kv, false);

    expect(result.updated).toBe(1);
    expect(result.assignments).toBeUndefined();
    expect(await kv.get<Memory>(KV.memories, "mem_target")).toEqual({ ...target, project: "propvision" });
    expect((await kv.get<Memory>(KV.memories, "mem_stranger"))?.project).toBeUndefined();
    const audits = auditEntries(store);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      operation: "memory_project_infer",
      functionId: "mem::migrate",
      targetIds: ["mem_target"],
      details: { source: "content", assignments: [{ id: "mem_target", project: "propvision", rule: "project-concept" }] },
    });
  });

  it("changes nothing the second time", async () => {
    const { kv, mock, store } = makeKV();
    await seed(kv, [scoped, target]);
    await backfillMemoryProjects(kv, false);
    mock.set.mockClear();

    const again = await backfillMemoryProjects(kv, false);

    expect(again.updated).toBe(0);
    expect(mock.set).not.toHaveBeenCalled();
    expect(auditEntries(store)).toHaveLength(1);
  });

  it("skips a memory that gained a project after the scan", async () => {
    const { kv, mock, store } = makeKV();
    await seed(kv, [scoped, target]);
    mock.get.mockImplementation(async <T>(scope: string, key: string): Promise<T | null> => {
      const row = store.get(scope)?.get(key) as Memory | undefined;
      return (row && key === "mem_target" ? { ...row, project: "beacon" } : row ?? null) as T | null;
    });
    mock.set.mockClear();

    const result = await backfillMemoryProjects(kv, false);

    expect(result.updated).toBe(0);
    expect(mock.set).not.toHaveBeenCalled();
    expect(auditEntries(store)).toEqual([]);
  });
});

describe("mem::migrate infer-memory-projects", () => {
  function handler(kv: StateKV) {
    let fn: ((data: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
    const sdk = { registerFunction: (id: string, f: typeof fn) => id === "mem::migrate" && (fn = f) };
    registerMigrateFunction(sdk as never, kv);
    return fn!;
  }

  it("runs the content rules when source is content", async () => {
    const { kv } = makeKV();
    await seed(kv, [scoped, target]);

    const result = await handler(kv)({ step: "infer-memory-projects", source: "content", dryRun: true });

    expect(result).toMatchObject({ success: true, source: "content", updated: 1 });
  });

  it("keeps the session rules as the default", async () => {
    const { kv } = makeKV();
    await seed(kv, [scoped, target]);

    const result = await handler(kv)({ step: "infer-memory-projects", dryRun: true });

    expect(result).toMatchObject({ success: true, source: "sessions", updated: 0, ambiguous: 1, skipped: 1 });
  });

  it("refuses an unknown source", async () => {
    const { kv } = makeKV();

    const result = await handler(kv)({ step: "infer-memory-projects", source: "guess" });

    expect(result).toMatchObject({ success: false });
  });
});
