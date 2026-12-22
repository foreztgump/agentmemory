import type { StateKV } from "./kv.js";
import { collectAll } from "./kv.js";
import { KV } from "./schema.js";
import { getGraphGeneration, pinGraphStateGeneration } from "./graph-generation.js";
import { getGraphIndexStatus } from "./graph-retrieval-index.js";
import { getAgentId, isAgentScopeIsolated } from "../config.js";
import type {
  GraphSnapshot,
  Lesson,
  Memory,
  Session,
} from "../types.js";

export interface ViewerCounts {
  sessions: number;
  activeSessions: number;
  observations: number;
  memories: number;
  latestMemories: number;
  lessons: number;
  actions: number;
  crystals: number;
  semantic: number;
  procedural: number;
  graphNodes: number | null;
  graphEdges: number | null;
  updatedAt: string;
}

export type CountedKind = "lessons" | "actions" | "crystals" | "semantic" | "procedural";

const EMIT_DELAY_MS = 500;
const MAX_LOAD_ATTEMPTS = 2;

let counts: ViewerCounts | null = null;
let loading: Promise<ViewerCounts> | null = null;
let changedWhileLoading = false;
/** Rows that changed during the current read, by scope and id, in their latest state (null once deleted). */
const changedRows = new Map<string, Map<string, unknown>>();
let changedGraphStats: GraphSnapshot["stats"] | null | undefined;
let emitter: ((counts: ViewerCounts) => void) | null = null;
let emitTimer: ReturnType<typeof setTimeout> | null = null;

export function setViewerCountsEmitter(fn: ((counts: ViewerCounts) => void) | null): void {
  emitter = fn;
}

export function invalidateViewerCounts(): void {
  counts = null;
  if (loading) changedWhileLoading = true;
}

function inAgentScope(record: { agentId?: string } | null | undefined): boolean {
  if (!record) return false;
  return !isAgentScopeIsolated() || record.agentId === getAgentId();
}

function isLiveLesson(lesson: Lesson | null | undefined): boolean {
  return Boolean(lesson) && lesson!.deleted !== true;
}

async function listOrEmpty<T>(kv: StateKV, scope: string): Promise<T[]> {
  const rows = await collectAll<T>(kv, scope).catch(() => [] as T[]);
  return Array.isArray(rows) ? rows : [];
}

function rowId(row: unknown): string | undefined {
  const id = (row as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? id : undefined;
}

/**
 * A row that changed during the read may be in `rows` in its old state, its new one, or not at all.
 * Its latest state replaces it, so each row counts once whichever the read saw.
 */
function withChangedRows<T>(scope: string, rows: T[]): T[] {
  const changed = changedRows.get(scope);
  if (!changed) return rows;
  const unchanged = rows.filter((row) => !changed.has(rowId(row) ?? ""));
  return unchanged.concat([...changed.values()].filter(Boolean) as T[]);
}

function forgetChanges(): void {
  changedWhileLoading = false;
  changedRows.clear();
  changedGraphStats = undefined;
}

export async function readViewerGraphMetadata(kv: StateKV): Promise<{
  generation: string | null;
  stats: GraphSnapshot["stats"] | null;
  updatedAt: string | null;
  graphIndex: { status: string; incomplete: boolean };
}> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const generation = await getGraphGeneration(kv);
    const control = await getGraphIndexStatus(pinGraphStateGeneration(kv, generation));
    if (generation !== await getGraphGeneration(kv)) continue;
    const ready = control?.status === "ready" && !control.pending && !control.batchPending;
    return {
      generation,
      stats: ready ? { totalNodes: control.nodes, totalEdges: control.edges,
        nodesByType: control.nodesByType, edgesByType: control.edgesByType } : null,
      updatedAt: control?.updatedAt ?? null,
      graphIndex: { status: control?.pending || control?.batchPending ? "dirty" : control?.status ?? "needs-migration",
        incomplete: (control?.incompleteRecords ?? 0) > 0 },
    };
  }
  throw new Error("Graph generation changed while reading index metadata");
}

async function readCounts(kv: StateKV): Promise<ViewerCounts> {
  const [sessionRows, memoryRows, lessonRows, actionRows, crystalRows, semanticRows, proceduralRows, graph] =
    await Promise.all([
      listOrEmpty<Session>(kv, KV.sessions),
      listOrEmpty<Memory>(kv, KV.memories),
      listOrEmpty<Lesson>(kv, KV.lessons),
      listOrEmpty<unknown>(kv, KV.actions),
      listOrEmpty<unknown>(kv, KV.crystals),
      listOrEmpty<unknown>(kv, KV.semantic),
      listOrEmpty<unknown>(kv, KV.procedural),
      readViewerGraphMetadata(kv).catch(() => null),
    ]);
  const scopedSessions = withChangedRows(KV.sessions, sessionRows).filter(inAgentScope);
  const scopedMemories = withChangedRows(KV.memories, memoryRows).filter(inAgentScope);
  const graphStats = changedGraphStats === undefined ? graph?.stats : changedGraphStats;
  return {
    sessions: scopedSessions.length,
    activeSessions: scopedSessions.filter((s) => s.status === "active").length,
    observations: scopedSessions.reduce((sum, s) => sum + (s.observationCount || 0), 0),
    memories: scopedMemories.length,
    latestMemories: scopedMemories.filter((m) => m.isLatest !== false).length,
    lessons: withChangedRows(KV.lessons, lessonRows).filter(isLiveLesson).length,
    actions: withChangedRows(KV.actions, actionRows).length,
    crystals: withChangedRows(KV.crystals, crystalRows).length,
    semantic: withChangedRows(KV.semantic, semanticRows).length,
    procedural: withChangedRows(KV.procedural, proceduralRows).length,
    graphNodes: graphStats?.totalNodes ?? null,
    graphEdges: graphStats?.totalEdges ?? null,
    updatedAt: new Date().toISOString(),
  };
}

export async function getViewerCounts(kv: StateKV): Promise<ViewerCounts> {
  if (counts) {
    noteGraphStats((await readViewerGraphMetadata(kv).catch(() => null))?.stats);
    if (counts) return { ...counts };
  }
  if (!loading) {
    forgetChanges();
    loading = (async () => {
      let result = await readCounts(kv);
      for (let attempt = 1; attempt < MAX_LOAD_ATTEMPTS && changedWhileLoading; attempt++) {
        forgetChanges();
        result = await readCounts(kv);
      }
      // A second concurrent invalidation can exhaust the bounded refresh attempts.
      // Return this read, but let the next request refresh instead of caching it.
      counts = changedWhileLoading ? null : result;
      forgetChanges();
      return result;
    })().finally(() => {
      loading = null;
    });
  }
  return { ...(await loading) };
}

function scheduleEmit(): void {
  if (!emitter || emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    if (counts && emitter) emitter({ ...counts });
  }, EMIT_DELAY_MS);
  if (typeof emitTimer === "object" && emitTimer && "unref" in emitTimer) emitTimer.unref();
}

function holdRowChange(scope: string, before: unknown, after: unknown): void {
  if (counts || !loading) return;
  const id = rowId(after) ?? rowId(before);
  if (id === undefined) {
    changedWhileLoading = true;
    return;
  }
  const changed = changedRows.get(scope);
  if (changed) changed.set(id, after ?? null);
  else changedRows.set(scope, new Map([[id, after ?? null]]));
}

function applyDelta(apply: (current: ViewerCounts) => boolean): void {
  if (!counts) return;
  if (!apply(counts)) return;
  counts.updatedAt = new Date().toISOString();
  scheduleEmit();
}

function presence(before: unknown, after: unknown): number {
  return (after ? 1 : 0) - (before ? 1 : 0);
}

export function noteSessionChange(before: Session | null | undefined, after: Session | null | undefined): void {
  holdRowChange(KV.sessions, before, after);
  const prev = inAgentScope(before) ? before : null;
  const next = inAgentScope(after) ? after : null;
  applyDelta((c) => {
    const sessions = presence(prev, next);
    const active = presence(prev?.status === "active", next?.status === "active");
    const observations = (next?.observationCount || 0) - (prev?.observationCount || 0);
    if (sessions === 0 && active === 0 && observations === 0) return false;
    c.sessions += sessions;
    c.activeSessions += active;
    c.observations += observations;
    return true;
  });
}

export function noteMemoryChange(before: Memory | null | undefined, after: Memory | null | undefined): void {
  holdRowChange(KV.memories, before, after);
  const prev = inAgentScope(before) ? before : null;
  const next = inAgentScope(after) ? after : null;
  applyDelta((c) => {
    const total = presence(prev, next);
    const latest = presence(prev && prev.isLatest !== false, next && next.isLatest !== false);
    if (total === 0 && latest === 0) return false;
    c.memories += total;
    c.latestMemories += latest;
    return true;
  });
}

export function noteRowChange(kind: CountedKind, before: unknown, after: unknown): void {
  holdRowChange(KV[kind], before, after);
  const alive = (row: unknown) =>
    kind === "lessons" ? isLiveLesson(row as Lesson | null | undefined) : Boolean(row);
  applyDelta((c) => {
    const delta = presence(alive(before), alive(after));
    if (delta === 0) return false;
    c[kind] += delta;
    return true;
  });
}

export function noteGraphStats(stats: GraphSnapshot["stats"] | null | undefined): void {
  if (loading && !counts) changedGraphStats = stats ?? null;
  applyDelta((c) => {
    const nodes = stats?.totalNodes ?? null, edges = stats?.totalEdges ?? null;
    if (c.graphNodes === nodes && c.graphEdges === edges) return false;
    c.graphNodes = nodes;
    c.graphEdges = edges;
    return true;
  });
}

export function resetViewerCounts(): void {
  counts = null;
  loading = null;
  forgetChanges();
  emitter = null;
  if (emitTimer) clearTimeout(emitTimer);
  emitTimer = null;
}
