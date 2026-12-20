import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { AUDIT_BATCH, backfillMemoryProjects } from "../../src/fork/memory-project-backfill.js";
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

describe("backfillMemoryProjects durability and scope", () => {
  const assignedIds = (store: Map<string, Map<string, unknown>>) =>
    [...(store.get(KV.memories) ?? new Map()).values()].filter((m) => (m as Memory).project === "propvision" && (m as Memory).concepts.length > 0).map((m) => (m as Memory).id);
  const auditedIds = (store: Map<string, Map<string, unknown>>) =>
    auditEntries(store).flatMap((e) => (e.details as { assignments: Array<{ id: string }> }).assignments.map((a) => a.id));

  it("audits each batch as it is written, so a failed write later still leaves the earlier rows on record", async () => {
    const { kv, mock, store } = makeKV();
    const total = AUDIT_BATCH + 20;
    await seed(kv, [scoped, ...Array.from({ length: total }, (_, i) => makeMemory(`mem_t${String(i).padStart(4, "0")}`, { concepts: ["project:propvision"] }))]);
    const failAt = AUDIT_BATCH + 5;
    let writes = 0;
    const realSet = mock.set.getMockImplementation()!;
    mock.set.mockImplementation(async (scope: string, key: string, data: unknown) => {
      if (scope === KV.memories && ++writes === failAt) throw new Error("disk full");
      return realSet(scope, key, data);
    });

    await expect(backfillMemoryProjects(kv, false)).rejects.toThrow("disk full");

    const written = assignedIds(store);
    expect(written).toHaveLength(failAt - 1);
    expect(auditedIds(store).sort()).toEqual(written.sort());
  });

  it("assigns only latest memories and keeps the dry run equal to the real run", async () => {
    const { kv, store } = makeKV();
    const stale = makeMemory("mem_stale", { concepts: ["project:propvision"], isLatest: false });
    await seed(kv, [scoped, target, stale]);

    const dry = await backfillMemoryProjects(kv, true);
    const real = await backfillMemoryProjects(kv, false);

    expect(dry.assignments?.map((a) => a.id)).toEqual(["mem_target"]);
    expect(dry.updated).toBe(real.updated);
    expect(dry.skipped).toBe(1);
    expect((store.get(KV.memories)!.get("mem_stale") as Memory).project).toBeUndefined();
  });

  it("skips a memory superseded between plan and write", async () => {
    const { kv, mock, store } = makeKV();
    await seed(kv, [scoped, target]);
    mock.get.mockImplementation(async <T>(scope: string, key: string): Promise<T | null> => {
      const row = store.get(scope)?.get(key) as Memory | undefined;
      return (row && key === "mem_target" ? { ...row, isLatest: false } : row ?? null) as T | null;
    });

    const result = await backfillMemoryProjects(kv, false);

    expect(result).toMatchObject({ updated: 0, raced: 1 });
    expect((store.get(KV.memories)?.get("mem_target") as Memory).project).toBeUndefined();
  });

  it("fails loudly and logs the unaudited writes when the audit itself cannot be written", async () => {
    const { kv, mock, store } = makeKV();
    await seed(kv, [scoped, target]);
    const realSet = mock.set.getMockImplementation()!;
    mock.set.mockImplementation(async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (scope.startsWith("mem:audit")) throw new Error("audit store down");
      return realSet(scope, key, data) as Promise<T>;
    });
    const { logger } = await import("../../src/logger.js");

    await expect(backfillMemoryProjects(kv, false)).rejects.toThrow("audit store down");

    expect((store.get(KV.memories)?.get("mem_target") as Memory).project).toBe("propvision");
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("unaudited"),
      expect.objectContaining({ assignments: [expect.objectContaining({ id: "mem_target", project: "propvision" })] }),
    );
  });

  it("counts a memory that gained a project between plan and write as raced", async () => {
    const { kv, mock, store } = makeKV();
    await seed(kv, [scoped, target]);
    mock.get.mockImplementation(async <T>(scope: string, key: string): Promise<T | null> => {
      const row = store.get(scope)?.get(key) as Memory | undefined;
      return (row && key === "mem_target" ? { ...row, project: "beacon" } : row ?? null) as T | null;
    });

    const result = await backfillMemoryProjects(kv, false);

    expect(result).toMatchObject({ updated: 0, raced: 1 });
  });

  it("drops a rule whose holdout precision is under 98% and reports it, for dry and real runs", async () => {
    const { kv, store } = makeKV();
    const beacon = Array.from({ length: 3 }, (_, i) => makeMemory(`mem_b${i}`, { project: "beacon" }));
    const misleading = Array.from({ length: 3 }, (_, i) => makeMemory(`mem_m${i}`, { project: "propvision", concepts: ["project:beacon"] }));
    const unscoped = makeMemory("mem_u", { concepts: ["project:beacon"] });
    await seed(kv, [...beacon, ...misleading, unscoped]);

    const dry = await backfillMemoryProjects(kv, true);
    const real = await backfillMemoryProjects(kv, false);

    for (const result of [dry, real]) {
      expect(result.rulesDropped).toMatchObject([{ rule: "project-concept", predicted: 3, correct: 0 }]);
      expect(result.updated).toBe(0);
    }
    expect((store.get(KV.memories)!.get("mem_u") as Memory).project).toBeUndefined();
  });

  it("keeps a rule whose holdout is clean", async () => {
    const { kv } = makeKV();
    await seed(kv, [scoped, target]);

    const result = await backfillMemoryProjects(kv, true);

    expect(result.rulesDropped).toEqual([]);
  });

  it("holds the holdout on a few thousand scoped memories to a few seconds", async () => {
    const { kv } = makeKV();
    const rows = Array.from({ length: 4000 }, (_, i) =>
      makeMemory(`mem_p${i}`, { project: `proj${i % 12}`, title: `[tag${i % 40} note] item ${i}`, concepts: [`concept-${i % 90}`, `kw-${i % 55}`, `PRO-${i % 300}`] }),
    );
    await seed(kv, rows);

    const started = performance.now();
    await backfillMemoryProjects(kv, true);

    expect(performance.now() - started).toBeLessThan(8000);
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

  it.each([null, 3, {}, ""])("refuses a source of %j instead of reading it as sessions", async (source) => {
    const { kv, mock } = makeKV();
    mock.set.mockClear();

    const result = await handler(kv)({ step: "infer-memory-projects", source });

    expect(result).toMatchObject({ success: false });
    expect(mock.set).not.toHaveBeenCalled();
  });

  it.each(["false", 0, null, "yes"])("refuses a dryRun of %j that is not a boolean", async (dryRun) => {
    const { kv, mock } = makeKV();
    await seed(kv, [scoped, target]);
    mock.set.mockClear();

    for (const source of ["content", "sessions", undefined]) {
      const result = await handler(kv)({ step: "infer-memory-projects", source, dryRun });
      expect(result).toEqual({ success: false, error: "dryRun must be a boolean" });
    }
    expect(mock.set).not.toHaveBeenCalled();
  });

  it("refuses an unknown source", async () => {
    const { kv } = makeKV();

    const result = await handler(kv)({ step: "infer-memory-projects", source: "guess" });

    expect(result).toMatchObject({ success: false });
  });
});
