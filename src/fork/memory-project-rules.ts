// Rules that infer the `project` of a memory that has none, from the memory itself and from
// memories that are already scoped. Shared by `mem::migrate` (step `infer-memory-projects`,
// source `content`) and scripts/fork/infer-memory-projects.ts, so both give the same answer.
//
// A rule fires only when it is unambiguous. Each association rule needs a key seen on enough
// scoped memories, nearly all of them on one project. A memory whose keys point at two
// projects is a conflict and is left alone.

export interface RuleMemory {
  id: string;
  title: string;
  concepts: readonly string[];
  project?: string;
  isLatest?: boolean;
}

export type ProjectRuleId =
  | "project-concept"
  | "title-tag"
  | "assoc-title-tag"
  | "assoc-ticket"
  | "assoc-concept";

export interface ProjectInference {
  project: string;
  rule: ProjectRuleId;
  evidence: string;
}

export type ProjectVerdict =
  | ({ kind: "assigned" } & ProjectInference)
  | { kind: "conflict"; rule: ProjectRuleId; projects: string[] }
  | { kind: "none" };

type KeyKind = "pc" | "tag" | "tk" | "c";

interface AssocRule {
  id: ProjectRuleId;
  kind: KeyKind;
  minSupport: number;
  minPurity: number;
  minKeys: number;
}

// Ordered from the most specific signal to the weakest. Thresholds were set against the
// leave-one-out holdout over scoped memories (see the TEE-2268 report).
export const ASSOC_RULES: readonly AssocRule[] = [
  { id: "assoc-title-tag", kind: "tag", minSupport: 3, minPurity: 0.98, minKeys: 1 },
  { id: "assoc-ticket", kind: "tk", minSupport: 2, minPurity: 0.98, minKeys: 1 },
  { id: "assoc-concept", kind: "c", minSupport: 3, minPurity: 0.98, minKeys: 2 },
];

export const RULE_ORDER: readonly ProjectRuleId[] = [
  "project-concept",
  "title-tag",
  ...ASSOC_RULES.map((rule) => rule.id),
];

const MIN_TRACKER_TICKETS = 20;

const ASSOC = Object.fromEntries(ASSOC_RULES.map((rule) => [rule.id, rule])) as Record<AssocRule["id"], AssocRule>;
const percent = (rule: AssocRule): string => `${Math.round(rule.minPurity * 100)}%`;

export const RULE_DESCRIPTIONS: Record<ProjectRuleId, string> = {
  "project-concept": "A `project:<name>` concept whose name is the exact name of a project scoped memories use. All such concepts must agree.",
  "title-tag": "The first word of a leading `[tag ...]` in the title is the exact name of a project scoped memories use.",
  "assoc-title-tag": `That first word is not a project name, but ${ASSOC["assoc-title-tag"].minSupport} or more scoped memories carry it, at least ${percent(ASSOC["assoc-title-tag"])} on one project.`,
  "assoc-ticket": `A ticket id such as PRO-325 or TEE-120 in the title or concepts, on a tracker (a prefix with ${MIN_TRACKER_TICKETS} or more distinct ids among scoped memories), seen on ${ASSOC["assoc-ticket"].minSupport} or more scoped memories, at least ${percent(ASSOC["assoc-ticket"])} on one project.`,
  "assoc-concept": `${ASSOC["assoc-concept"].minKeys} or more concepts that each appear on ${ASSOC["assoc-concept"].minSupport} or more scoped memories, at least ${percent(ASSOC["assoc-concept"])} on one project, all pointing at the same project.`,
};
const PROJECT_CONCEPT = /^project:(.+)$/i;
const TITLE_TAG = /^\[([^\]\s]+)[^\]]*\]/;
const TICKET = /\b([A-Za-z]{2,6})-(\d{1,5})\b/g;

export interface MemoryKeys {
  pc: string[];
  tag: string[];
  tk: string[];
  c: string[];
}

function uniq(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

export function extractKeys(m: RuleMemory): MemoryKeys {
  const concepts = m.concepts ?? [];
  const title = m.title ?? "";
  const pc: string[] = [];
  const c: string[] = [];
  for (const concept of concepts) {
    const trimmed = concept.trim();
    const explicit = PROJECT_CONCEPT.exec(trimmed);
    if (explicit) pc.push(explicit[1].trim().toLowerCase());
    else if (trimmed.length >= 3) c.push(trimmed.toLowerCase());
  }

  const tagHit = TITLE_TAG.exec(title);
  const tag = tagHit ? [tagHit[1].toLowerCase()] : [];

  const tickets = [`${title}\n${concepts.join("\n")}`]
    .flatMap((text) => [...text.matchAll(TICKET)])
    .map((hit) => `${hit[1].toUpperCase()}-${Number(hit[2])}`);

  return { pc: uniq(pc), tag: uniq(tag), tk: uniq(tickets), c: uniq(c) };
}

export interface KeySupport {
  total: number;
  top: string;
  topCount: number;
}

/** Counts, per scoped memory, which project each of its keys appears on. Case-insensitive on project names. */
export class ProjectEvidenceIndex {
  private readonly spellings = new Map<string, Map<string, number>>();
  private readonly assoc = new Map<string, Map<string, number>>();
  private readonly ticketsByPrefix = new Map<string, Map<string, number>>();

  static from(scoped: Iterable<RuleMemory>): ProjectEvidenceIndex {
    const index = new ProjectEvidenceIndex();
    for (const memory of scoped) index.add(memory);
    return index;
  }

  add(m: RuleMemory): void {
    this.apply(m, 1);
  }

  remove(m: RuleMemory): void {
    this.apply(m, -1);
  }

  private apply(m: RuleMemory, delta: 1 | -1): void {
    if (!m.project) return;
    const key = m.project.toLowerCase();
    bump(this.spellings, key, m.project, delta);
    const keys = extractKeys(m);
    for (const kind of Object.keys(keys) as KeyKind[]) {
      for (const value of keys[kind]) bump(this.assoc, `${kind}:${value}`, key, delta);
    }
    for (const ticket of keys.tk) bump(this.ticketsByPrefix, ticket.slice(0, ticket.lastIndexOf("-")), ticket, delta);
  }

  /** The most common spelling of a project, keyed by its lower-case name. */
  canonical(lowerName: string): string | null {
    const spellings = this.spellings.get(lowerName);
    if (!spellings) return null;
    return [...spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
  }

  knows(lowerName: string): boolean {
    return this.spellings.has(lowerName);
  }

  projectNames(): string[] {
    return [...this.spellings.keys()];
  }

  support(kind: KeyKind, value: string): KeySupport | null {
    const counts = this.assoc.get(`${kind}:${value}`);
    if (!counts) return null;
    let total = 0;
    let top = "";
    let topCount = 0;
    for (const [project, count] of counts) {
      total += count;
      if (count > topCount || (count === topCount && project < top)) {
        top = project;
        topCount = count;
      }
    }
    return { total, top, topCount };
  }

  /** Real trackers (PRO, TEE) number many tickets. WAVE-3 or PHASE-2 name a step, not an issue. */
  isTracker(ticket: string): boolean {
    const numbers = this.ticketsByPrefix.get(ticket.slice(0, ticket.lastIndexOf("-")));
    return (numbers?.size ?? 0) >= MIN_TRACKER_TICKETS;
  }
}

function bump(map: Map<string, Map<string, number>>, outer: string, inner: string, delta: 1 | -1): void {
  let counts = map.get(outer);
  if (!counts) {
    if (delta < 0) return;
    counts = new Map();
    map.set(outer, counts);
  }
  const next = (counts.get(inner) ?? 0) + delta;
  if (next > 0) counts.set(inner, next);
  else counts.delete(inner);
  if (counts.size === 0) map.delete(outer);
}

type RuleResult = { kind: "assigned"; project: string; evidence: string } | { kind: "conflict"; projects: string[] } | null;

function settle(hits: Map<string, string>): RuleResult {
  if (hits.size === 0) return null;
  if (hits.size > 1) return { kind: "conflict", projects: [...hits.keys()] };
  const [[project, evidence]] = hits;
  return { kind: "assigned", project, evidence };
}

function nameRule(index: ProjectEvidenceIndex, label: string, slugs: string[]): RuleResult {
  const hits = new Map<string, string>();
  for (const slug of slugs) {
    if (index.knows(slug) && !hits.has(slug)) hits.set(slug, `${label} ${slug}`);
  }
  return settle(hits);
}

function assocRule(index: ProjectEvidenceIndex, rule: AssocRule, values: string[]): RuleResult {
  const hits = new Map<string, string>();
  let votes = 0;
  for (const value of values) {
    if (rule.kind === "tk" && !index.isTracker(value)) continue;
    const support = index.support(rule.kind, value);
    if (!support || support.total < rule.minSupport) continue;
    if (support.topCount / support.total < rule.minPurity) continue;
    const evidence = `${rule.kind}:${value} ${support.topCount}/${support.total}`;
    hits.set(support.top, hits.has(support.top) ? `${hits.get(support.top)}; ${evidence}` : evidence);
    votes++;
  }
  if (votes < rule.minKeys) return null;
  return settle(hits);
}

const NO_RULES: ReadonlySet<ProjectRuleId> = new Set();

/** Runs the rules in order, skipping the disabled ones. The first rule with a hit decides; a rule whose hits disagree stops the run as a conflict. */
export function inferProject(index: ProjectEvidenceIndex, m: RuleMemory, disabled: ReadonlySet<ProjectRuleId> = NO_RULES): ProjectVerdict {
  const keys = extractKeys(m);
  const steps: Array<[ProjectRuleId, () => RuleResult]> = [
    ["project-concept", () => nameRule(index, "concept project:", keys.pc)],
    ["title-tag", () => nameRule(index, "title tag", keys.tag)],
    ...ASSOC_RULES.map((rule): [ProjectRuleId, () => RuleResult] => [rule.id, () => assocRule(index, rule, keys[rule.kind])]),
  ];
  for (const [rule, run] of steps) {
    if (disabled.has(rule)) continue;
    const result = run();
    if (!result) continue;
    if (result.kind === "conflict") {
      return { kind: "conflict", rule, projects: result.projects.map((p) => index.canonical(p) ?? p) };
    }
    const project = index.canonical(result.project);
    if (!project) continue;
    return { kind: "assigned", project, rule, evidence: result.evidence };
  }
  return { kind: "none" };
}

export interface RuleHoldout {
  rule: ProjectRuleId;
  predicted: number;
  correct: number;
  wrong: Array<{ id: string; predicted: string; actual: string; evidence: string }>;
}

/** Only the latest version of a scoped memory is evidence, so a superseded copy does not count twice. */
export function evidenceOf<T extends RuleMemory>(memories: readonly T[]): T[] {
  return memories.filter((m) => !!m.project && m.isLatest !== false);
}

/** Leave-one-out: each scoped memory is taken out of the index, inferred, and compared with its true project. */
export function leaveOneOutHoldout(memories: readonly RuleMemory[], disabled: ReadonlySet<ProjectRuleId> = NO_RULES): { rules: RuleHoldout[]; scoped: number; conflicts: number; none: number } {
  const scoped = evidenceOf(memories);
  const index = ProjectEvidenceIndex.from(scoped);
  const byRule = new Map<ProjectRuleId, RuleHoldout>(
    RULE_ORDER.map((rule) => [rule, { rule, predicted: 0, correct: 0, wrong: [] }]),
  );
  let conflicts = 0;
  let none = 0;
  for (const memory of scoped) {
    index.remove(memory);
    const verdict = inferProject(index, memory, disabled);
    index.add(memory);
    if (verdict.kind === "conflict") conflicts++;
    else if (verdict.kind === "none") none++;
    else {
      const row = byRule.get(verdict.rule)!;
      row.predicted++;
      if (verdict.project.toLowerCase() === memory.project!.toLowerCase()) row.correct++;
      else row.wrong.push({ id: memory.id, predicted: verdict.project, actual: memory.project!, evidence: verdict.evidence });
    }
  }
  return { rules: [...byRule.values()], scoped: scoped.length, conflicts, none };
}

export const MIN_HOLDOUT_PRECISION = 0.98;

export interface DroppedRule {
  rule: ProjectRuleId;
  predicted: number;
  correct: number;
  precision: number;
}

/**
 * Drops, one at a time, the first rule whose leave-one-out precision is under the minimum, and re-measures,
 * because a dropped rule hands its memories to the rules after it. What is left clears the minimum as configured.
 */
export function enforceHoldout(
  memories: readonly RuleMemory[],
  minPrecision: number = MIN_HOLDOUT_PRECISION,
): { disabled: ReadonlySet<ProjectRuleId>; dropped: DroppedRule[] } {
  const disabled = new Set<ProjectRuleId>();
  const dropped: DroppedRule[] = [];
  for (let round = 0; round < RULE_ORDER.length; round++) {
    const failing = leaveOneOutHoldout(memories, disabled).rules.find(
      (row) => row.predicted > 0 && row.correct / row.predicted < minPrecision,
    );
    if (!failing) break;
    disabled.add(failing.rule);
    dropped.push({ rule: failing.rule, predicted: failing.predicted, correct: failing.correct, precision: failing.correct / failing.predicted });
  }
  return { disabled, dropped };
}

export interface BackfillPlan {
  assignments: Array<{ id: string } & ProjectInference>;
  conflicts: Array<{ id: string; rule: ProjectRuleId; projects: string[] }>;
  leftovers: string[];
  alreadyScoped: number;
  index: ProjectEvidenceIndex;
}

/** Plans the backfill without writing, over latest versions only: which unscoped memory gets which project, and which are left. */
export function planBackfill(all: readonly RuleMemory[], disabled: ReadonlySet<ProjectRuleId> = NO_RULES): BackfillPlan {
  const memories = all.filter((m) => m.isLatest !== false);
  const index = ProjectEvidenceIndex.from(evidenceOf(memories));
  const plan: BackfillPlan = { assignments: [], conflicts: [], leftovers: [], alreadyScoped: 0, index };
  for (const memory of memories) {
    if (memory.project) {
      plan.alreadyScoped++;
      continue;
    }
    const verdict = inferProject(index, memory, disabled);
    if (verdict.kind === "assigned") {
      plan.assignments.push({ id: memory.id, project: verdict.project, rule: verdict.rule, evidence: verdict.evidence });
    } else if (verdict.kind === "conflict") {
      plan.conflicts.push({ id: memory.id, rule: verdict.rule, projects: verdict.projects });
    } else {
      plan.leftovers.push(memory.id);
    }
  }
  return plan;
}
