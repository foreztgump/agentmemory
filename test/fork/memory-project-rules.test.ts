import { describe, expect, it } from "vitest";
import {
  ProjectEvidenceIndex,
  enforceHoldout,
  evidenceOf,
  extractKeys,
  inferProject,
  leaveOneOutHoldout,
  planBackfill,
  type RuleMemory,
} from "../../src/fork/memory-project-rules.js";

let seq = 0;
function memory(over: Partial<RuleMemory> & { title?: string }): RuleMemory {
  return { id: `mem_${++seq}`, title: "plain title", concepts: [], ...over };
}

function scopedMany(count: number, project: string, over: Partial<RuleMemory> = {}): RuleMemory[] {
  return Array.from({ length: count }, () => memory({ project, ...over }));
}

function verdictOf(scoped: RuleMemory[], target: RuleMemory) {
  return inferProject(ProjectEvidenceIndex.from(evidenceOf(scoped)), target);
}

describe("project-concept", () => {
  const scoped = [memory({ project: "propvision" })];

  it("assigns the project a concept names when scoped memories use that name", () => {
    const verdict = verdictOf(scoped, memory({ concepts: ["migrated", "project:PropVision"] }));
    expect(verdict).toMatchObject({ kind: "assigned", rule: "project-concept", project: "propvision" });
  });

  it("leaves a name no scoped memory uses", () => {
    expect(verdictOf(scoped, memory({ concepts: ["project:output"] })).kind).toBe("none");
  });

  it("calls two different known projects a conflict", () => {
    const both = [memory({ project: "propvision" }), memory({ project: "beacon" })];
    const verdict = verdictOf(both, memory({ concepts: ["project:propvision", "project:beacon"] }));
    expect(verdict).toMatchObject({ kind: "conflict", rule: "project-concept" });
  });

  it("returns the most common spelling of the project", () => {
    const spelled = [memory({ project: "KCC-Echo" }), memory({ project: "KCC-Echo" }), memory({ project: "kcc-echo" })];
    const verdict = verdictOf(spelled, memory({ concepts: ["project:kcc-echo"] }));
    expect(verdict).toMatchObject({ kind: "assigned", project: "KCC-Echo" });
  });
});

describe("title-tag", () => {
  const scoped = [memory({ project: "claude-design" })];

  it("assigns when the first word of the leading tag is a project name", () => {
    const verdict = verdictOf(scoped, memory({ title: "[claude-design roadmap 2026-04-26] 5-change roadmap" }));
    expect(verdict).toMatchObject({ kind: "assigned", rule: "title-tag", project: "claude-design" });
  });

  it("does not match a tag that only starts with a project name", () => {
    expect(verdictOf(scoped, memory({ title: "[claude-design-extras done] text" })).kind).toBe("none");
  });

  it("ignores a name that is not in the leading bracket", () => {
    expect(verdictOf(scoped, memory({ title: "notes on claude-design [claude-design]" })).kind).toBe("none");
  });
});

describe("assoc-title-tag", () => {
  const tagged = (project: string, n: number) => scopedMany(n, project, { title: "[mission-42 milestone] text" });

  it("needs 3 scoped memories on the tag", () => {
    const target = memory({ title: "[mission-42 milestone] more" });
    expect(verdictOf(tagged("tender", 2), target).kind).toBe("none");
    expect(verdictOf(tagged("tender", 3), target)).toMatchObject({ kind: "assigned", rule: "assoc-title-tag", project: "tender" });
  });

  it("needs the tag to sit at least 98% on one project", () => {
    const mixed = [...tagged("tender", 3), ...tagged("carte", 1)];
    expect(verdictOf(mixed, memory({ title: "[mission-42 x] y" })).kind).toBe("none");
  });
});

describe("assoc-ticket", () => {
  const tracker = Array.from({ length: 20 }, (_, i) => memory({ project: "beacon", concepts: [`PRO-${100 + i}`] }));
  const steps = Array.from({ length: 5 }, (_, i) => memory({ project: "beacon", concepts: [`PHASE-${i}`] }));

  it("maps a ticket on a tracker through the scoped memories that carry it", () => {
    const scoped = [...tracker, memory({ project: "tender", concepts: ["PRO-500"] }), memory({ project: "tender", title: "PRO-500 done" })];
    const verdict = verdictOf(scoped, memory({ title: "[PRO-500 complete] shipped" }));
    expect(verdict).toMatchObject({ kind: "assigned", rule: "assoc-ticket", project: "tender" });
  });

  it("reads a ticket id written in lower case", () => {
    const scoped = [...tracker, memory({ project: "tender", concepts: ["PRO-500"] }), memory({ project: "tender", concepts: ["PRO-500"] })];
    expect(verdictOf(scoped, memory({ concepts: ["pro-500"] }))).toMatchObject({ project: "tender" });
  });

  it("needs 2 scoped memories on the ticket", () => {
    const scoped = [...tracker, memory({ project: "tender", concepts: ["PRO-500"] })];
    expect(verdictOf(scoped, memory({ concepts: ["PRO-500"] })).kind).toBe("none");
  });

  it("ignores a prefix that is not a tracker", () => {
    const scoped = [...steps, memory({ project: "beacon", concepts: ["PHASE-9"] }), memory({ project: "beacon", concepts: ["PHASE-9"] })];
    expect(verdictOf(scoped, memory({ concepts: ["PHASE-9"] })).kind).toBe("none");
  });
});

describe("assoc-concept", () => {
  const scoped = [...scopedMany(3, "pilot", { concepts: ["pty", "terminal"] })];

  it("needs two informative concepts", () => {
    expect(verdictOf(scoped, memory({ concepts: ["pty", "terminal"] }))).toMatchObject({ kind: "assigned", rule: "assoc-concept", project: "pilot" });
    expect(verdictOf(scoped, memory({ concepts: ["pty", "unrelated"] })).kind).toBe("none");
  });

  it("calls informative concepts that point at two projects a conflict", () => {
    const both = [...scoped, ...scopedMany(3, "parrot", { concepts: ["overlay", "wgpu"] })];
    expect(verdictOf(both, memory({ concepts: ["pty", "terminal", "overlay", "wgpu"] })).kind).toBe("conflict");
  });
});

describe("evidence", () => {
  it("does not count a superseded copy of a scoped memory", () => {
    const stale = scopedMany(3, "tender", { title: "[mission-42 a] x", isLatest: false });
    expect(verdictOf(stale, memory({ title: "[mission-42 b] y" })).kind).toBe("none");
  });

  it("never reads an unscoped memory as evidence", () => {
    const unscoped = scopedMany(3, "tender", { title: "[mission-42 a] x" }).map(({ project: _p, ...rest }) => rest);
    expect(verdictOf(unscoped, memory({ title: "[mission-42 b] y" })).kind).toBe("none");
  });
});

describe("leaveOneOutHoldout", () => {
  it("scores each scoped memory without itself", () => {
    const scoped = scopedMany(4, "tender", { title: "[mission-42 a] x" });
    const result = leaveOneOutHoldout(scoped);
    const row = result.rules.find((r) => r.rule === "assoc-title-tag")!;
    expect(result.scoped).toBe(4);
    expect(row).toMatchObject({ predicted: 4, correct: 4, wrong: [] });
  });

  it("reports the true and the predicted project when a rule is wrong", () => {
    const scoped = [
      ...scopedMany(3, "tender", { title: "[mission-42 a] x" }),
      memory({ project: "carte", title: "[mission-42 b] x" }),
    ];
    const row = leaveOneOutHoldout(scoped).rules.find((r) => r.rule === "assoc-title-tag")!;
    expect(row).toMatchObject({ predicted: 1, correct: 0 });
    expect(row.wrong).toMatchObject([{ predicted: "tender", actual: "carte" }]);
  });

  it("matches project names case-insensitively", () => {
    const scoped = [memory({ project: "KCC-Echo" }), memory({ project: "kcc-echo", concepts: ["project:KCC-Echo"] })];
    const row = leaveOneOutHoldout(scoped).rules.find((r) => r.rule === "project-concept")!;
    expect(row).toMatchObject({ predicted: 1, correct: 1 });
  });
});

describe("planBackfill", () => {
  it("separates assignments, conflicts, leftovers and scoped memories", () => {
    const scoped = [memory({ project: "propvision" }), memory({ project: "beacon" })];
    const assigned = memory({ concepts: ["project:propvision"] });
    const conflicting = memory({ concepts: ["project:propvision", "project:beacon"] });
    const left = memory({});
    const plan = planBackfill([...scoped, assigned, conflicting, left]);
    expect(plan.alreadyScoped).toBe(2);
    expect(plan.assignments).toEqual([{ id: assigned.id, project: "propvision", rule: "project-concept", evidence: "concept project: propvision" }]);
    expect(plan.conflicts.map((c) => c.id)).toEqual([conflicting.id]);
    expect(plan.leftovers).toEqual([left.id]);
  });
});

describe("planBackfill scope", () => {
  it("neither assigns nor counts a superseded memory", () => {
    const scoped = [memory({ project: "propvision" }), memory({ project: "propvision", isLatest: false })];
    const stale = memory({ concepts: ["project:propvision"], isLatest: false });
    const fresh = memory({ concepts: ["project:propvision"] });
    const plan = planBackfill([...scoped, stale, fresh]);
    expect(plan.alreadyScoped).toBe(1);
    expect(plan.assignments.map((a) => a.id)).toEqual([fresh.id]);
    expect(plan.leftovers).toEqual([]);
  });

  it("skips a disabled rule", () => {
    const scoped = [memory({ project: "propvision" })];
    const target = memory({ concepts: ["project:propvision"] });
    expect(planBackfill([...scoped, target], new Set(["project-concept"])).leftovers).toEqual([target.id]);
  });
});

describe("enforceHoldout", () => {
  it("keeps every rule that clears the minimum", () => {
    const scoped = scopedMany(4, "tender", { title: "[mission-42 a] x" });
    expect(enforceHoldout(scoped).dropped).toEqual([]);
  });

  it("drops a failing rule and re-measures the rules after it", () => {
    const scoped = [
      ...scopedMany(3, "beacon"),
      ...scopedMany(3, "propvision", { concepts: ["project:beacon"] }),
    ];
    const { disabled, dropped } = enforceHoldout(scoped);
    expect(dropped).toMatchObject([{ rule: "project-concept", predicted: 3, correct: 0, precision: 0 }]);
    expect([...disabled]).toEqual(["project-concept"]);
  });
});

describe("raw records", () => {
  it("reads a record with no concepts or title as having no keys", () => {
    const raw = { id: "mem_raw" } as unknown as RuleMemory;
    expect(extractKeys(raw)).toEqual({ pc: [], tag: [], tk: [], c: [] });
    expect(planBackfill([raw, memory({ project: "a" })]).leftovers).toEqual(["mem_raw"]);
  });
});
