// Dry-run report for the memories that have no project. Reads an export of the latest memories
// (the JSON of GET /agentmemory/memories?latest=true, paged and merged into one array or
// {memories}), applies the rules in src/fork/memory-project-rules.ts, and prints a Markdown report:
// holdout precision per rule, assignments per rule and per project, a spot-check sample per rule,
// conflicts, and the leftovers. It writes nothing to the server.
//
// Usage:
//   npx tsx scripts/fork/infer-memory-projects.ts --memories memories.json \
//     [--out report.md] [--leftovers leftovers.tsv] [--sample 20] [--min-precision 0.98]
//
// Exits 1 when a rule's holdout precision is under --min-precision, so a rule that decays fails loudly.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  RULE_DESCRIPTIONS,
  RULE_ORDER,
  enforceHoldout,
  extractKeys,
  leaveOneOutHoldout,
  planBackfill,
  type ProjectRuleId,
  type RuleMemory,
} from "../../src/fork/memory-project-rules.js";

interface ExportedMemory extends RuleMemory {
  createdAt?: string;
  content?: string;
}

const { values: args } = parseArgs({
  options: {
    memories: { type: "string" },
    out: { type: "string" },
    leftovers: { type: "string" },
    sample: { type: "string", default: "20" },
    "min-precision": { type: "string", default: "0.98" },
  },
});
if (!args.memories) {
  console.error("usage: infer-memory-projects.ts --memories <file> [--out report.md] [--leftovers leftovers.tsv] [--sample 20] [--min-precision 0.98]");
  process.exit(2);
}
const sampleSize = Number(args.sample);
const minPrecision = Number(args["min-precision"]);
if (!Number.isInteger(sampleSize) || sampleSize < 0 || !(minPrecision > 0 && minPrecision <= 1)) {
  console.error("--sample must be a non-negative integer and --min-precision a number in (0, 1]");
  process.exit(2);
}

const raw = JSON.parse(readFileSync(args.memories, "utf8")) as ExportedMemory[] | { memories?: unknown };
const rows: unknown = Array.isArray(raw) ? raw : raw?.memories;
if (!Array.isArray(rows)) {
  console.error("--memories must hold an array of memories or an object with a `memories` array");
  process.exit(2);
}
const memories = rows as ExportedMemory[];
const byId = new Map(memories.map((m) => [m.id, m]));

function fnv(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}

function cell(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, " ").replace(/\|/g, "/").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function pct(part: number, whole: number): string {
  return whole === 0 ? "n/a" : `${((100 * part) / whole).toFixed(2)}%`;
}

function table(header: string[], rows: Array<Array<string | number>>): string[] {
  return [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...rows.map((row) => `| ${row.join(" | ")} |`)];
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const holdout = leaveOneOutHoldout(memories);
const enforced = enforceHoldout(memories, minPrecision);
const plan = planBackfill(memories, enforced.disabled);
const unscoped = memories.filter((m) => !m.project);
const lines: string[] = [];
const emit = (...text: string[]) => lines.push(...text);

emit(
  "# Memory project backfill, dry run",
  "",
  `Memories exported: ${memories.length}. Scoped: ${memories.length - unscoped.length}. Without a project: ${unscoped.length}.`,
  `**Would get a project: ${plan.assignments.length} of ${unscoped.length} (${pct(plan.assignments.length, unscoped.length)}).** Conflicts (rules disagree, left alone): ${plan.conflicts.length}. Leftovers (no rule fires): ${plan.leftovers.length}.`,
  "",
  "## Rules, in the order they run",
  "",
  "The first rule that fires decides. If the signals of one rule point at two projects, the memory is a conflict and nothing runs after it. Evidence is the scoped latest memories.",
  "",
  ...RULE_ORDER.map((rule, i) => `${i + 1}. \`${rule}\`: ${RULE_DESCRIPTIONS[rule]}`),
  "",
  "## Holdout precision",
  "",
  `Rules dropped for holdout precision under ${(minPrecision * 100).toFixed(0)}% (the server drops them too, in a dry run and in a real one): ${enforced.dropped.length === 0 ? "none" : enforced.dropped.map((d) => `${d.rule} (${d.correct}/${d.predicted})`).join(", ")}.`,
  "",
  `Holdout: each of the ${holdout.scoped} scoped latest memories is removed from the evidence, run through the rules, and compared with its true project (case-insensitive). Rules under ${(minPrecision * 100).toFixed(0)}% are not kept. Near-duplicate memories in the holdout can make a rule look better than it will on unlike memories, so check the samples below too.`,
  "",
);
const assignedByRule = new Map(countBy(plan.assignments, (a) => a.rule));
emit(
  ...table(
    ["Rule", "Holdout fired", "Holdout correct", "Precision", "Assigned here"],
    holdout.rules.map((row) => [
      row.rule,
      row.predicted,
      row.correct,
      `${pct(row.correct, row.predicted)}${row.predicted > 0 && row.correct / row.predicted < minPrecision ? " BELOW MINIMUM" : ""}`,
      assignedByRule.get(row.rule) ?? 0,
    ]),
  ),
  "",
);
const wrong = holdout.rules.flatMap((row) => row.wrong.map((w) => ({ rule: row.rule, ...w })));
if (wrong.length > 0) {
  emit("Holdout misses:", "", ...table(["Rule", "Memory", "Predicted", "True", "Evidence"], wrong.slice(0, 20).map((w) => [w.rule, w.id, w.predicted, w.actual, cell(w.evidence, 80)])), "");
}
emit(
  `On the holdout the rules fired on ${holdout.rules.reduce((n, r) => n + r.predicted, 0)} of ${holdout.scoped} scoped memories, saw ${holdout.conflicts} conflicts, and left ${holdout.none} alone.`,
  "",
  "Rejected when this was first built, on the 2026-12-20 export (below the minimum): a project-directory path found in content or files (77.65%, 170 fired), a known project name found anywhere in title, concepts or content (about 88 to 91%), a bare concept shared by memories of one project (91.65%), a `project:` concept naming a project no scoped memory uses (69 of 74, 93.2%).",
  "",
  "## Assigned per project",
  "",
  ...table(["Project", "Memories"], countBy(plan.assignments, (a) => a.project)),
  "",
  "## Assigned per rule and project",
  "",
);
emit(
  ...table(
    ["Rule", "Projects"],
    RULE_ORDER.map((rule) => [
      rule,
      countBy(plan.assignments.filter((a) => a.rule === rule), (a) => a.project)
        .map(([project, n]) => `${project} ${n}`)
        .join(", ") || "none",
    ]),
  ),
  "",
);

emit("## Spot-check samples", "", `${sampleSize} per rule, chosen by a hash of the memory id so a rerun shows the same ones.`, "");
for (const rule of RULE_ORDER) {
  const hits = plan.assignments.filter((a) => a.rule === (rule as ProjectRuleId));
  const sample = [...hits].sort((a, b) => fnv(a.id) - fnv(b.id)).slice(0, sampleSize);
  emit(`### ${rule} (${hits.length})`, "");
  if (sample.length === 0) emit("No assignments.", "");
  else {
    emit(
      ...table(
        ["Memory", "Assigned", "Evidence", "Title"],
        sample.map((a) => [a.id, a.project, cell(a.evidence, 70), cell(byId.get(a.id)?.title ?? "", 90)]),
      ),
      "",
    );
  }
}

emit("## Conflicts", "");
if (plan.conflicts.length === 0) emit("None.", "");
else emit(...table(["Memory", "Rule", "Projects", "Title"], plan.conflicts.map((c) => [c.id, c.rule, c.projects.join(" vs "), cell(byId.get(c.id)?.title ?? "", 80)])), "");

const leftovers = plan.leftovers.map((id) => byId.get(id)!);
const known = new Set(plan.index.projectNames());
const proposed = countBy(
  leftovers.flatMap((m) => extractKeys(m).pc.filter((name) => !known.has(name)).map((name) => ({ name }))),
  (hit) => hit.name,
);
emit(
  "## Leftovers",
  "",
  `${leftovers.length} memories have no rule that fires with enough evidence.`,
  "",
  "### Proposed new projects (not applied)",
  "",
  "These carry an explicit `project:<name>` concept, but no scoped memory uses that name. On the holdout such a name was the true project in 69 of 74 cases, so a person should decide.",
  "",
  ...(proposed.length === 0 ? ["None."] : table(["Name in concept", "Memories"], proposed)),
  "",
  "### Clusters by title tag",
  "",
  "Leftovers whose title starts with `[tag ...]`, largest first. One decision on a tag settles the whole cluster.",
  "",
);
const tagged = leftovers.filter((m) => extractKeys(m).tag.length > 0);
const clusters = countBy(tagged, (m) => extractKeys(m).tag[0]);
emit(
  ...table(
    ["Tag", "Memories", "Example title"],
    clusters.slice(0, 40).map(([tag, n]) => [tag, n, cell(tagged.find((m) => extractKeys(m).tag[0] === tag)!.title, 80)]),
  ),
  "",
  `${tagged.length} leftovers have a title tag across ${clusters.length} tags. ${leftovers.length - tagged.length} have none.`,
  "",
  "### Leftovers by month",
  "",
  ...table(["Month", "Memories"], countBy(leftovers, (m) => (m.createdAt ?? "unknown").slice(0, 7)).sort((a, b) => a[0].localeCompare(b[0]))),
  "",
);

const text = `${lines.join("\n")}\n`;
if (args.out) writeFileSync(args.out, text);
else process.stdout.write(text);
if (args.leftovers) {
  const rows = leftovers.map((m) => [m.id, (m.createdAt ?? "").slice(0, 10), extractKeys(m).tag[0] ?? "", cell(m.title, 120)].join("\t"));
  writeFileSync(args.leftovers, `id\tcreated\ttag\ttitle\n${rows.join("\n")}\n`);
}

const failing = holdout.rules.filter((row) => row.predicted > 0 && row.correct / row.predicted < minPrecision);
if (failing.length > 0) {
  console.error(`holdout precision under ${minPrecision}: ${failing.map((row) => row.rule).join(", ")}`);
  process.exit(1);
}
