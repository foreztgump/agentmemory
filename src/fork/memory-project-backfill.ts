import { recordAudit } from "../functions/audit.js";
import { logger } from "../logger.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { StateKV, collectAll } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { Memory } from "../types.js";
import { planBackfill, type ProjectRuleId } from "./memory-project-rules.js";

const MEMORY_LOCK = "mem:remember";

export interface ContentBackfillResult {
  updated: number;
  skipped: number;
  ambiguous: number;
  conflicts: number;
  byRule: Partial<Record<ProjectRuleId, number>>;
  byProject: Record<string, number>;
  assignments?: Array<{ id: string; project: string; rule: ProjectRuleId; evidence: string }>;
}

function tally<K extends string>(counts: Partial<Record<K, number>>, key: K): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/**
 * Gives a project to memories that have none, from their own tags, ticket ids and concepts and from the
 * memories that are scoped (see memory-project-rules.ts). Each write re-reads the memory under the memory
 * lock and skips one that gained a project meanwhile, so a rerun, or a save in between, never loses an update.
 * A dry run returns the assignments it would make.
 */
export async function backfillMemoryProjects(kv: StateKV, dryRun: boolean): Promise<ContentBackfillResult> {
  const memories = await collectAll<Memory>(kv, KV.memories);
  const plan = planBackfill(memories);

  const written: typeof plan.assignments = [];
  if (dryRun) written.push(...plan.assignments);
  else {
    for (const assignment of plan.assignments) {
      const done = await withKeyedLock(MEMORY_LOCK, async () => {
        const fresh = await kv.get<Memory>(KV.memories, assignment.id);
        if (!fresh || fresh.project) return false;
        await kv.set(KV.memories, fresh.id, { ...fresh, project: assignment.project });
        return true;
      });
      if (done) written.push(assignment);
    }
    if (written.length > 0) {
      await recordAudit(kv, "memory_project_infer", "mem::migrate", written.map((a) => a.id), {
        source: "content",
        assignments: written.map(({ id, project, rule }) => ({ id, project, rule })),
      });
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
    byRule,
    byProject,
    ...(dryRun && { assignments: written }),
  };
  logger.info("backfillMemoryProjects complete", { ...result, assignments: undefined, dryRun });
  return result;
}
