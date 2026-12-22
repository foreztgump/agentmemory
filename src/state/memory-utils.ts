import type { CompressedObservation, Lesson, Memory } from "../types.js";
import type { StateKV } from "./kv.js";
import { withKeyedLock } from "./keyed-mutex.js";

const MAX_DATE_MS = 8.64e15;

/** Returns the record it deleted, or null when it is gone or no longer eligible. The caller must not hold `mem:remember`. */
export function deleteMemoryUnderLock(
  kv: StateKV,
  scope: string,
  id: string,
  eligible: (current: Memory) => boolean = () => true,
): Promise<Memory | null> {
  return withKeyedLock("mem:remember", async () => {
    const current = await kv.get<Memory>(scope, id);
    if (!current || !eligible(current)) return null;
    await kv.delete(scope, id);
    return current;
  });
}

export function supersededAt(previous: string | undefined, now: string): string {
  const prior = previous ? Date.parse(previous) : Number.NaN;
  const current = Date.parse(now);
  if (Number.isNaN(prior) || current > prior) return now;
  return new Date(Math.min(prior + 1, MAX_DATE_MS)).toISOString();
}

// An unscoped memory (legacy, no project field) is a project wildcard, so pre-existing data is not stranded.
export function sharesMemoryScope(
  a: Pick<Memory, "project" | "agentId">,
  b: Pick<Memory, "project" | "agentId">,
): boolean {
  if ((a.agentId || undefined) !== (b.agentId || undefined)) return false;
  return !(a.project && b.project && a.project !== b.project);
}

// Wraps a Memory record in the CompressedObservation shape that
// SearchIndex / VectorIndex / enrichment paths consume. Memories share
// the same searchable fields as observations (title + content +
// ("memory" or memory.sessionIds[0]) is what enrich-side fallbacks key
// off of when looking up the source record in KV.memories.
export function memoryToObservation(memory: Memory): CompressedObservation {
  return {
    id: memory.id,
    sessionId: memory.sessionIds?.[0] ?? "memory",
    timestamp: memory.createdAt,
    type: "decision",
    memoryType: memory.type,
    title: memory.title,
    facts: [memory.content],
    narrative: memory.content,
    concepts: memory.concepts,
    files: memory.files,
    importance: memory.strength,
    // Carry the owning agent through so agent-scoped search filters see
    // memories, not just raw observations. Dropping it made every memory
    // invisible to any agentId-scoped query.
    ...(memory.agentId ? { agentId: memory.agentId } : {}),
  };
}

// Same adapter for lessons, kept beside memoryToObservation so a new
// CompressedObservation field has one obvious place to be threaded
// through both record kinds.
export function lessonToObservation(l: Lesson): CompressedObservation {
  return {
    id: l.id,
    sessionId: "lesson",
    timestamp: l.createdAt,
    type: "decision",
    title: l.content.slice(0, 120),
    facts: [l.content],
    narrative: l.context || "",
    concepts: l.tags,
    files: [],
    importance: l.confidence,
  };
}

export function observationEmbedText(
  record: Pick<CompressedObservation, "title" | "narrative" | "concepts">,
): string {
  return [record.title, ...(record.concepts || []), record.narrative || ""]
    .filter((part) => part && part.trim())
    .join(" ")
    .trim();
}
