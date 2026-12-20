import type { IIIClient } from "iii-sdk";
import { markCaptureEventDeleted } from "../../capture/event-record.js";
import { logger } from "../../logger.js";
import { safeAudit } from "../../functions/audit.js";
import { observationSourceTotals, type SessionSourceTotals } from "../../functions/observation-source-budget.js";
import { getSearchIndex, scheduleIndexSave, vectorIndexRemove } from "../../functions/search.js";
import type { StateKV } from "../../state/kv.js";
import { unindexObservationSession } from "../../state/obs-index.js";
import { KV } from "../../state/schema.js";
import type { CompressedObservation } from "../../types.js";
import { RETENTION_KV, itemKey } from "../retention/scopes.js";
import { scanRows } from "./paged-scan.js";

const DEFAULT_IMPORTANCE = 5;
/** One scan serves this share of the cap in captures, at most WINDOW_MAX of them. */
const WINDOW_DIVISOR = 20;
const WINDOW_MAX = 250;
/** Scans one capture may run: one to refill the queue, one more when rows it chose could not be taken. */
const MAX_SCANS_PER_CAPTURE = 2;
const SESSIONS_REMEMBERED = 64;

type Candidate = { id: string; importance: number; at: number };

const importanceOf = (row: { importance?: number }): number => row.importance ?? DEFAULT_IMPORTANCE;

function candidateOf(row: CompressedObservation): Candidate {
  const at = Date.parse(row.timestamp);
  return { id: row.id, importance: importanceOf(row), at: Number.isFinite(at) ? at : 0 };
}

/** Lowest importance first, then oldest, then by id so equal rows have one order. */
function byValue(a: Candidate, b: Candidate): number {
  if (a.importance !== b.importance) return a.importance - b.importance;
  if (a.at !== b.at) return a.at - b.at;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The totals of a session once `rows` leave it. */
function without(totals: SessionSourceTotals, rows: CompressedObservation[]): SessionSourceTotals {
  const gone = observationSourceTotals(rows);
  return {
    rows: Math.max(0, totals.rows - gone.rows),
    sourceBytes: Math.max(0, totals.sourceBytes - gone.sourceBytes),
    summaryBytes: Math.max(0, totals.summaryBytes - gone.summaryBytes),
  };
}

export interface CapEviction {
  /** Rows the capture displaces: one, so a session never shrinks, including one an import left over its cap. */
  readonly needed: number;
  /** The rows chosen before the capture is stored, so its source is budgeted against what will remain. */
  readonly planned: readonly CompressedObservation[];
  /** `totals` of the session with the planned rows removed. */
  retained(totals: SessionSourceTotals): SessionSourceTotals;
  /** Removes the planned rows, standing in the next candidate for each one that cannot be removed. Never throws. */
  commit(): Promise<CompressedObservation[]>;
}

/**
 * Makes room for a capture in a session that holds its cap, by removing the lowest-value rows (lowest importance,
 * then oldest) instead of refusing the capture. The caller holds the session's capture lock.
 *
 * Choosing victims needs importance and age of every row, which only a read of the session gives. That read
 * (one paged scan keeping three fields per row) runs once per window of captures: it ranks the session, and the
 * lowest `window` rows wait in a per-session in-process queue that later captures take from. A row is read by key
 * and checked when it is taken, so one that was deleted, pinned or promoted since the scan is skipped. A row that
 * turns low-value after the scan is not considered until the queue is spent and the next scan runs.
 * A capture at the cap therefore costs two point reads per displaced row, plus a scan every `window` captures.
 */
export class SessionCapEvictor {
  private readonly queues = new Map<string, Candidate[]>();
  /** Rows found pinned, kept out of later scans so pinned rows never crowd the queue. */
  private readonly pinned = new Map<string, Set<string>>();

  constructor(
    private readonly sdk: IIIClient,
    private readonly kv: StateKV,
    private readonly cap: number,
  ) {}

  private get window(): number {
    return Math.max(1, Math.min(WINDOW_MAX, Math.ceil(this.cap / WINDOW_DIVISOR)));
  }

  /** Null when the session has room. */
  async plan(sessionId: string, incomingId: string, rows: number): Promise<CapEviction | null> {
    if (rows < this.cap) return null;
    const needed = 1;
    const candidates = this.candidates(sessionId, incomingId, needed);
    const planned = await this.take(candidates, sessionId, needed);
    return {
      needed,
      planned,
      retained: (totals) => without(totals, planned),
      commit: () => this.commit(candidates, sessionId, needed, planned),
    };
  }

  private async take(
    candidates: AsyncGenerator<CompressedObservation>,
    sessionId: string,
    count: number,
  ): Promise<CompressedObservation[]> {
    const taken: CompressedObservation[] = [];
    try {
      while (taken.length < count) {
        const next = await candidates.next();
        if (next.done) break;
        taken.push(next.value);
      }
    } catch (error) {
      logger.warn("Session cap eviction could not choose rows", { sessionId, cap: this.cap, error: messageOf(error) });
    }
    return taken;
  }

  private async commit(
    candidates: AsyncGenerator<CompressedObservation>,
    sessionId: string,
    needed: number,
    planned: readonly CompressedObservation[],
  ): Promise<CompressedObservation[]> {
    const evicted: CompressedObservation[] = [];
    let queue = [...planned];
    while (queue.length > 0) {
      for (const victim of queue) if (await this.remove(sessionId, victim)) evicted.push(victim);
      queue = evicted.length < needed ? await this.take(candidates, sessionId, needed - evicted.length) : [];
    }
    await candidates.return(undefined);
    if (evicted.length > 0) {
      await this.release(sessionId, evicted).catch((error) =>
        logger.warn("Session cap eviction cleanup failed", { sessionId, error: messageOf(error) }),
      );
    }
    if (evicted.length < needed) {
      logger.warn("Session observation cap eviction freed fewer slots than needed", {
        sessionId,
        cap: this.cap,
        evicted: evicted.length,
        needed,
      });
    }
    return evicted;
  }

  private async remove(sessionId: string, victim: CompressedObservation): Promise<boolean> {
    try {
      await markCaptureEventDeleted(this.kv, victim);
      await this.kv.delete(KV.observations(sessionId), victim.id);
    } catch (error) {
      logger.warn("Session cap eviction delete failed", { sessionId, obsId: victim.id, error: messageOf(error) });
      return false;
    }
    try {
      getSearchIndex().remove(victim.id);
      vectorIndexRemove(victim.id);
    } catch (error) {
      logger.warn("Session cap eviction search removal failed", { sessionId, obsId: victim.id, error: messageOf(error) });
    }
    return true;
  }

  private async release(sessionId: string, evicted: CompressedObservation[]): Promise<void> {
    scheduleIndexSave();
    const { decrementImageRef } = await import("../../functions/image-refs.js");
    await Promise.all(
      evicted.map(async (victim) => {
        await unindexObservationSession(this.kv, victim.id).catch(() => {});
        const refs = new Set(
          [victim.imageData, victim.imageRef].filter((ref): ref is string => typeof ref === "string" && ref.length > 0),
        );
        for (const ref of refs) {
          await decrementImageRef(this.kv, this.sdk, ref).catch((error) =>
            logger.warn("Session cap eviction image ref release failed", { sessionId, obsId: victim.id, error: messageOf(error) }),
          );
        }
      }),
    );
    await safeAudit(this.kv, "delete", "mem::observe", evicted.map((row) => row.id), {
      resource: "observation",
      reason: "session_observation_cap",
      sessionId,
      cap: this.cap,
      evicted: evicted.length,
    });
    logger.info("Session observation cap reached, evicted lowest-value observations", {
      sessionId,
      cap: this.cap,
      evicted: evicted.length,
    });
  }

  /** Live rows in eviction order. Rescans at most once per capture, and never yields a row twice. */
  private async *candidates(sessionId: string, incomingId: string, needed: number): AsyncGenerator<CompressedObservation> {
    const queue = this.queues.get(sessionId) ?? [];
    const tried = new Set([incomingId]);
    let scans = 0;
    try {
      for (;;) {
        const next = queue.shift();
        if (next === undefined) {
          if (scans >= MAX_SCANS_PER_CAPTURE) return;
          scans++;
          const found = await this.scan(sessionId, tried, Math.max(needed, this.window));
          if (found.length === 0) return;
          queue.push(...found);
          continue;
        }
        if (tried.has(next.id)) continue;
        tried.add(next.id);
        const row = await this.live(sessionId, next);
        if (row) yield row;
      }
    } finally {
      this.remember(sessionId, queue);
    }
  }

  private async scan(sessionId: string, tried: Set<string>, size: number): Promise<Candidate[]> {
    const rows = await scanRows<CompressedObservation, Candidate>(this.kv, KV.observations(sessionId), candidateOf);
    const pinned = this.pinned.get(sessionId);
    return rows
      .filter((row) => typeof row.id === "string" && !tried.has(row.id) && !pinned?.has(row.id))
      .sort(byValue)
      .slice(0, size);
  }

  private async live(sessionId: string, candidate: Candidate): Promise<CompressedObservation | null> {
    const pin = itemKey({ kind: "observation", sessionId, id: candidate.id });
    const [row, pinned] = await Promise.all([
      this.kv.get<CompressedObservation>(KV.observations(sessionId), candidate.id),
      this.kv.get(RETENTION_KV.pins, pin),
    ]);
    if (pinned) this.markPinned(sessionId, candidate.id);
    if (!row || pinned || importanceOf(row) > candidate.importance) return null;
    return row;
  }

  private markPinned(sessionId: string, id: string): void {
    const ids = this.pinned.get(sessionId) ?? new Set<string>();
    ids.add(id);
    this.pinned.delete(sessionId);
    this.pinned.set(sessionId, ids);
    if (this.pinned.size > SESSIONS_REMEMBERED) this.pinned.delete(this.pinned.keys().next().value!);
  }

  private remember(sessionId: string, queue: Candidate[]): void {
    this.queues.delete(sessionId);
    if (queue.length === 0) return;
    this.queues.set(sessionId, queue);
    if (this.queues.size > SESSIONS_REMEMBERED) this.queues.delete(this.queues.keys().next().value!);
  }
}
