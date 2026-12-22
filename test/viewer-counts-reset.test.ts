import { afterEach, describe, expect, it, vi } from "vitest";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";
import {
  getViewerCounts, invalidateViewerCounts, noteGraphStats, noteMemoryChange, noteRowChange, noteSessionChange,
  readViewerGraphMetadata, resetViewerCounts, setViewerCountsEmitter,
} from "../src/state/viewer-counts.js";
import type { Lesson, Memory, Session } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";

const control = (nodes: number) => ({ schema: 2, buildId: "test", status: "ready", revision: 0, nodes, edges: 0, historyEdges: 0, incompleteRecords: 0, nodesByType: {}, edgesByType: {}, otherTypes: 0, updatedAt: "now" });

const stats = (totalNodes: number) => ({ totalNodes, totalEdges: 0, nodesByType: {}, edgesByType: {} });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

afterEach(() => { resetViewerCounts(); vi.useRealTimers(); });

describe("viewer count invalidation", () => {
  it.each([null, { status: "building" }, { status: "paused" }, { pending: { kind: "node", id: "a" } }, { batchPending: true }, { revision: -1 }])(
    "keeps unknown or unavailable graph counts unknown without touching the legacy snapshot: %j", async (overrides) => {
      const { kv, store, calls } = createGraphIndexState();
      store.set(KV.graphSnapshot, new Map([["current", { stats: stats(9000), payload: "x".repeat(512 * 1024) }]]));
      if (overrides) store.set(KV.graphRetrievalControl, new Map([["current", { ...control(5), ...overrides }]]));
      expect(await getViewerCounts(kv)).toMatchObject({ graphNodes: null, graphEdges: null });
      expect(calls.some((call) => call.scope === KV.graphSnapshot || call.scope === KV.graphNodes || call.scope === KV.graphEdges)).toBe(false);
    },
  );

  it("refreshes cached graph totals from maintained control without rescanning other scopes", async () => {
    const { kv, store, calls } = createGraphIndexState();
    store.set(KV.graphRetrievalControl, new Map([["current", control(2)]]));
    expect((await getViewerCounts(kv)).graphNodes).toBe(2);
    calls.length = 0;
    store.get(KV.graphRetrievalControl)!.set("current", control(3));
    expect((await getViewerCounts(kv)).graphNodes).toBe(3);
    expect(calls.every((call) => call.id === "state::get" && [KV.graphControl, KV.graphRetrievalControl].includes(call.scope))).toBe(true);
    expect(await readViewerGraphMetadata(kv)).toMatchObject({ stats: { totalNodes: 3 }, graphIndex: { status: "ready" } });
  });

  it("reloads reset counts and preserves the live emitter", async () => {
    vi.useFakeTimers();
    let total = 2;
    const kv = { list: async () => [], get: async (scope: string) => scope === KV.graphRetrievalControl ? control(total) : null } as unknown as StateKV;
    const emit = vi.fn();
    setViewerCountsEmitter(emit);
    expect((await getViewerCounts(kv)).graphNodes).toBe(2);
    total = 0;
    invalidateViewerCounts();
    expect((await getViewerCounts(kv)).graphNodes).toBe(0);
    noteGraphStats(stats(1));
    await vi.advanceTimersByTimeAsync(500);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ graphNodes: 1 }));
  });

  it("does not retain stale counts when invalidated during both load attempts", async () => {
    const entered = [deferred(), deferred()];
    const release = [deferred(), deferred()];
    let reads = 0;
    let total = 2;
    const kv = {
      list: async () => [],
      get: async (scope: string) => {
        if (scope !== KV.graphRetrievalControl) return null;
        const result = control(total);
        const index = reads++;
        if (index < 2) { entered[index].resolve(); await release[index].promise; }
        return result;
      },
    } as unknown as StateKV;
    const pending = getViewerCounts(kv);
    await entered[0].promise;
    total = 1;
    invalidateViewerCounts();
    release[0].resolve();
    await entered[1].promise;
    total = 0;
    invalidateViewerCounts();
    release[1].resolve();
    await pending;
    expect((await getViewerCounts(kv)).graphNodes).toBe(0);
    expect(reads).toBe(3);
  });

  it("finishes and keeps one count while sessions keep changing under it", async () => {
    const session = (id: string, observationCount: number, status = "active") => ({ id, observationCount, status }) as Session;
    const memory = (id: string, isLatest = true) => ({ id, isLatest }) as Memory;
    const lesson = (id: string, deleted = false) => ({ id, deleted }) as Lesson;
    const rows: Record<string, unknown[]> = {
      [KV.sessions]: [session("seen-old", 1), session("seen-new", 7), session("ended", 2), session("deleted", 50), session("still", 3)],
      [KV.memories]: [memory("retired"), memory("still")],
      [KV.lessons]: [lesson("dropped"), lesson("still")],
      [KV.semantic]: [{ id: "seen" }],
    };
    const entered = deferred();
    const release = deferred();
    const lists: string[] = [];
    const kv = {
      list: async (scope: string) => {
        lists.push(scope);
        if (scope === KV.sessions) { entered.resolve(); await release.promise; }
        return rows[scope] ?? [];
      },
      get: async (scope: string) => scope === KV.graphRetrievalControl ? control(2) : null,
    } as unknown as StateKV;

    const pending = getViewerCounts(kv);
    await entered.promise;
    noteSessionChange(session("seen-old", 1), session("seen-old", 2));
    noteSessionChange(session("seen-old", 2), session("seen-old", 4));
    noteSessionChange(session("seen-new", 6), session("seen-new", 7));
    noteSessionChange(session("ended", 2), session("ended", 2, "completed"));
    noteSessionChange(session("deleted", 50), null);
    noteSessionChange(null, session("created", 1));
    noteMemoryChange(memory("retired"), memory("retired", false));
    noteRowChange("lessons", lesson("dropped"), lesson("dropped", true));
    noteRowChange("semantic", null, { id: "seen" });
    noteRowChange("semantic", null, { id: "missed" });
    noteGraphStats(stats(9));
    release.resolve();

    const expected = {
      sessions: 5, activeSessions: 4, observations: 4 + 7 + 2 + 1 + 3,
      memories: 2, latestMemories: 1, lessons: 1, semantic: 2, graphNodes: 9,
    };
    expect(await pending).toMatchObject(expected);
    noteSessionChange(session("still", 3), session("still", 4));
    expect(await getViewerCounts(kv)).toMatchObject({ sessions: 5, observations: expected.observations + 1, semantic: 2 });
    expect(lists.filter((scope) => scope === KV.sessions)).toHaveLength(1);
  });
});
