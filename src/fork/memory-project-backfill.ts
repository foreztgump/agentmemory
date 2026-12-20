import { recordAudit } from "../functions/audit.js";
import { logger } from "../logger.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { StateKV, collectAll } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { Memory } from "../types.js";
import { MEMORY_LOCK } from "./retention/demote.js";
import { enforceHoldout, planBackfill, type DroppedRule, type ProjectRuleId } from "./memory-project-rules.js";

export const AUDIT_BATCH = 200;

type Assignment = ReturnType<typeof planBackfill>["assignments"][number];

export interface ContentBackfillResult {
  updated: number;
  skipped: number;
  ambiguous: number;
  conflicts: number;
  raced: number;
  rulesDropped: DroppedRule[];
  byRule: Partial<Record<ProjectRuleId, number>>;
  byProject: Record<string, number>;
  assignments?: Array<{ id: string; project: string; rule: ProjectRuleId; evidence: string }>;
}

function tally<K extends string>(counts: Partial<Record<K, number>>, key: K): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

async function writeBatch(
  kv: StateKV,
  batch: readonly Assignment[],
  written: Assignment[],
  counts: { raced: number },
): Promise<void> {
  const done: Assignment[] = [];
  let failure: unknown;
  try {
    for (const assignment of batch) {
      const wrote = await withKeyedLock(MEMORY_LOCK, async () => {
        const fresh = await kv.get<Memory>(KV.memories, assignment.id);
        if (!fresh || fresh.project || fresh.isLatest === false) return false;
        await kv.set(KV.memories, fresh.id, { ...fresh, project: assignment.project });
        return true;
      });
      if (wrote) done.push(assignment);
      else counts.raced++;
    }
  } catch (error) {
    failure = error;
  }
  for (const assignment of done) written.push(assignment);
  if (done.length > 0) {
    const assignments = done.map(({ id, project, rule }) => ({ id, project, rule }));
    try {
      await recordAudit(kv, "memory_project_infer", "mem::migrate", done.map((a) => a.id), { source: "content", assignments });
    } catch (error) {
      logger.error("Memory project backfill audit failed; these writes are unaudited", {
        assignments,
        error: error instanceof Error ? error.message : String(error),
      });
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

/**
 * Gives a project to latest memories that have none, from their own tags, ticket ids and concepts and from the
 * memories that are scoped (see memory-project-rules.ts). A rule whose leave-one-out precision on the scoped
 * memories is under 98% is dropped first, for a dry run as well as a real one. Each write re-reads the memory
 * under the memory lock and counts one that gained a project meanwhile as raced, so a rerun, or a save in between,
 * never loses an update. Each batch is audited as soon as it is written, so the audit holds every row that was
 * written even when a later write throws. A dry run returns the assignments it would make.
 */
export async function backfillMemoryProjects(kv: StateKV, dryRun: boolean): Promise<ContentBackfillResult> {
  const memories = await collectAll<Memory>(kv, KV.memories);
  const { disabled, dropped } = enforceHoldout(memories);
  const plan = planBackfill(memories, disabled);

  const written: Assignment[] = [];
  const counts = { raced: 0 };
  if (dryRun) {
    for (const assignment of plan.assignments) written.push(assignment);
  } else {
    for (let start = 0; start < plan.assignments.length; start += AUDIT_BATCH) {
      await writeBatch(kv, plan.assignments.slice(start, start + AUDIT_BATCH), written, counts);
    }
  }

  const byRule: ContentBackfillResult["byRule"] = {};
  const byProject: Record<string, number> = {};
  for (const assignment of written) {
    tally(byRule, assignment.rule);
    byProject[assignment.project] = (byProject[assignment.project] ?? 0) + 1;
  }

  const result: ContentBackfillResult = {
    updated: written.length,
    skipped: plan.alreadyScoped,
    ambiguous: plan.leftovers.length,
    conflicts: plan.conflicts.length,
    raced: counts.raced,
    rulesDropped: dropped,
    byRule,
    byProject,
    ...(dryRun && { assignments: written }),
  };
  logger.info("backfillMemoryProjects complete", { ...result, assignments: undefined, dryRun });
  return result;
}
