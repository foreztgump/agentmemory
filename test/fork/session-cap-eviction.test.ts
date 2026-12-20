import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { KV } from "../../src/state/schema.js";
import { indexObservationSession, lookupObservationSession } from "../../src/state/obs-index.js";
import { observationStatsOf, withObservationStats } from "../../src/fork/kv/observation-stats.js";
import { RETENTION_KV, itemKey } from "../../src/fork/retention/scopes.js";
import { registerObserveFunction } from "../../src/functions/observe.js";
import { observationSourceTotals } from "../../src/functions/observation-source-budget.js";
import { getSearchIndex, setEmbeddingProvider, setVectorIndex } from "../../src/functions/search.js";
import { buildSyntheticCompression } from "../../src/functions/compress-synthetic.js";
import type { AuditEntry, CompressedObservation, RawObservation } from "../../src/types.js";
import { retentionHarness } from "./retention/harness.js";

type Captured = { observationId?: string; success?: boolean; error?: string };
type Seed = { importance: number; at: number };

function setup(cap: number) {
  const h = retentionHarness();
  const kv = withObservationStats(h.kv);
  registerObserveFunction(h.sdk as never, kv, undefined, cap);
  const capture = (sessionId: string, i: number) =>
    h.call("mem::observe", {
      sessionId,
      project: "proj",
      cwd: "/tmp/proj",
      hookType: "post_tool_use",
      timestamp: new Date().toISOString(),
      data: { tool_name: "Read", tool_input: { file: `${sessionId}-${i}.ts` }, tool_output: "x".repeat(200) },
    }) as Promise<Captured>;
  const seed = async (sessionId: string, rows: Seed[]) => {
    for (const [i, { importance, at }] of rows.entries()) {
      const id = `obs_seed_${String(i).padStart(4, "0")}`;
      const row = {
        ...buildSyntheticCompression({ id, sessionId, timestamp: new Date(at).toISOString(), hookType: "post_tool_use", raw: {} } as RawObservation),
        title: `seed ${i}`,
        importance,
      } as CompressedObservation;
      await kv.set(KV.observations(sessionId), id, row);
      await indexObservationSession(kv, id, sessionId);
      getSearchIndex().add(row);
    }
    await kv.set(KV.sessions, sessionId, { id: sessionId, project: "proj", cwd: "/tmp/proj", startedAt: new Date(0).toISOString(), status: "active", observationCount: rows.length });
  };
  const stored = (sessionId: string) => [...(h.store.get(KV.observations(sessionId))?.values() ?? [])] as CompressedObservation[];
  const listKeysOf = (sessionId: string) => h.stateOps.filter((op) => op === `state::list_keys ${KV.observations(sessionId)}`).length;
  return { ...h, kv, capture, seed, stored, listKeysOf };
}

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const ranked = (n: number, importanceOf: (i: number) => number): Seed[] =>
  Array.from({ length: n }, (_, i) => ({ importance: importanceOf(i), at: BASE + i * 1000 }));

beforeEach(() => {
  vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "false");
  getSearchIndex().clear();
  setVectorIndex(null);
  setEmbeddingProvider(null);
});

describe("session cap eviction on the fork's stats-backed kv", () => {
  it("keeps the session at the cap, evicts the lowest value first, and keeps stats, indexes and the session count exact", async () => {
    const h = setup(100);
    await h.seed("ses_cap", ranked(100, (i) => (i % 10) + 1));
    expect(h.stored("ses_cap")).toHaveLength(100);

    const results: Captured[] = [];
    for (let i = 0; i < 10; i++) results.push(await h.capture("ses_cap", i));

    expect(results.every((r) => typeof r.observationId === "string" && r.success !== false)).toBe(true);
    const rows = h.stored("ses_cap");
    expect(rows).toHaveLength(100);
    const evicted = Array.from({ length: 100 }, (_, i) => `obs_seed_${String(i).padStart(4, "0")}`).filter(
      (id) => !rows.some((r) => r.id === id),
    );
    expect(evicted).toEqual(Array.from({ length: 10 }, (_, k) => `obs_seed_${String(k * 10).padStart(4, "0")}`));
    for (const id of evicted) {
      expect(getSearchIndex().has(id)).toBe(false);
      expect(await lookupObservationSession(h.kv, id)).toBeNull();
    }
    expect(getSearchIndex().has("obs_seed_0001")).toBe(true);
    for (const r of results) expect(getSearchIndex().has(r.observationId!)).toBe(true);

    const totals = await observationStatsOf(h.kv)!.totals("ses_cap");
    expect(totals).toMatchObject({ rows: 100, sourceBytes: observationSourceTotals(rows).sourceBytes, summaryBytes: observationSourceTotals(rows).summaryBytes });
    expect(h.store.get(KV.sessions)?.get("ses_cap")).toMatchObject({ observationCount: 100 });

    const audits = [...(h.store.values())].flatMap((scope) => [...scope.values()]).filter(
      (v): v is AuditEntry => (v as AuditEntry | undefined)?.functionId === "mem::observe" && (v as AuditEntry).operation === "delete",
    );
    expect(audits.flatMap((a) => a.targetIds).sort()).toEqual([...evicted].sort());
    expect(audits.every((a) => (a.details as { reason?: string }).reason === "session_observation_cap")).toBe(true);
  });

  it("scans the session once per window of captures, not once per capture", async () => {
    const h = setup(100);
    await h.seed("ses_win", ranked(100, () => 5));
    h.stateOps.length = 0;

    for (let i = 0; i < 40; i++) expect(await h.capture("ses_win", i)).toMatchObject({ observationId: expect.any(String) });

    expect(h.stored("ses_win")).toHaveLength(100);
    expect(h.listKeysOf("ses_win")).toBeLessThanOrEqual(Math.ceil(40 / 5) + 1);
    expect(h.listKeysOf("ses_win")).toBeGreaterThan(0);
  });

  it("skips a row that was deleted or promoted after the window was read", async () => {
    const h = setup(100);
    await h.seed("ses_stale", ranked(100, (i) => (i < 8 ? 1 : 5)));
    await h.capture("ses_stale", 0);
    expect(h.stored("ses_stale").some((r) => r.id === "obs_seed_0000")).toBe(false);

    await h.kv.delete(KV.observations("ses_stale"), "obs_seed_0001");
    await h.kv.update(KV.observations("ses_stale"), "obs_seed_0002", [{ type: "set", path: "importance", value: 9 }]);
    await h.capture("ses_stale", 1);
    await h.capture("ses_stale", 2);
    await h.capture("ses_stale", 3);

    const ids = h.stored("ses_stale").map((r) => r.id);
    expect(ids).toContain("obs_seed_0002");
    expect(ids).not.toContain("obs_seed_0003");
    expect(ids).not.toContain("obs_seed_0004");
    expect(ids).toHaveLength(100);
    expect(await observationStatsOf(h.kv)!.totals("ses_stale")).toMatchObject({ rows: 100 });
  });

  it("never evicts a pinned observation", async () => {
    const h = setup(100);
    await h.seed("ses_pin", ranked(100, (i) => (i === 0 ? 1 : 5)));
    const ref = { kind: "observation", sessionId: "ses_pin", id: "obs_seed_0000" } as const;
    await h.kv.set(RETENTION_KV.pins, itemKey(ref), { ref, who: "test", reason: "keep", pinnedAt: new Date().toISOString() });

    expect(await h.capture("ses_pin", 0)).toMatchObject({ observationId: expect.any(String) });

    const ids = h.stored("ses_pin").map((r) => r.id);
    expect(ids).toContain("obs_seed_0000");
    expect(ids).not.toContain("obs_seed_0001");
    expect(h.stored("ses_pin")).toHaveLength(100);
  });

  it("stops rescanning pinned rows, so pinned low-value rows cannot block eviction for good", async () => {
    const h = setup(20);
    await h.seed("ses_pins", ranked(20, (i) => (i < 6 ? 1 : 5)));
    for (let i = 0; i < 6; i++) {
      const ref = { kind: "observation", sessionId: "ses_pins", id: `obs_seed_000${i}` } as const;
      await h.kv.set(RETENTION_KV.pins, itemKey(ref), { ref, who: "test", reason: "keep", pinnedAt: new Date().toISOString() });
    }

    for (let i = 0; i < 6; i++) await h.capture("ses_pins", i);

    const ids = h.stored("ses_pins").map((r) => r.id);
    for (let i = 0; i < 6; i++) expect(ids).toContain(`obs_seed_000${i}`);
    expect(ids).toHaveLength(23);
  });

  it("leaves the session over the cap, not dead-lettered, when every row is pinned", async () => {
    const h = setup(3);
    await h.seed("ses_all", ranked(3, () => 5));
    for (let i = 0; i < 3; i++) {
      const ref = { kind: "observation", sessionId: "ses_all", id: `obs_seed_000${i}` } as const;
      await h.kv.set(RETENTION_KV.pins, itemKey(ref), { ref, who: "test", reason: "keep", pinnedAt: new Date().toISOString() });
    }

    expect(await h.capture("ses_all", 0)).toMatchObject({ observationId: expect.any(String) });

    expect(h.stored("ses_all")).toHaveLength(4);
    expect(h.store.get(KV.sessions)?.get("ses_all")).toMatchObject({ observationCount: 4 });
  });
});
