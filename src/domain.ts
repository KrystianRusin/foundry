import { z } from "zod";

export const Brief = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{1,38}$/).describe("kebab-case project name"),
  kind: z.string().describe("what sort of software this is"),
  summary: z.string(),
  criteria: z
    .array(z.object({ id: z.string(), statement: z.string() }))
    .min(1)
    .describe("observable acceptance criteria, each checkable by running the product"),
  outOfScope: z.array(z.string()),
  cannotVerify: z.array(z.string()).describe("anything this machine cannot prove works"),
  decisions: z.array(z.string()).describe("small choices made without asking the client"),
});
export type Brief = z.infer<typeof Brief>;

export const Revision = z.object({
  brief: Brief.describe("the whole brief, updated so testers check the new behaviour and nothing that was replaced"),
  size: z
    .enum(["small", "large"])
    .describe("small: one builder can do it within the current design. large: it needs a new plan, which the client approves first"),
  title: z.string().describe("the change in a few words"),
  instructions: z.string().describe("what to change, for the builder or the architect"),
});
export type Revision = z.infer<typeof Revision>;

export const Task = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  title: z.string(),
  role: z.string().describe("a builder from the roster"),
  instructions: z.string(),
  paths: z.array(z.string()).min(1).describe("files or directories this task owns"),
  dependsOn: z.array(z.string()),
  checks: z.array(z.string()).describe("shell commands that must exit 0 once this task is finished"),
});
export type Task = z.infer<typeof Task>;

export const Inspection = z.object({
  role: z.string().describe("a verifier from the roster"),
  focus: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/).describe("short kebab-case name for this tester's share"),
  covers: z.string().describe("the criteria ids and areas this tester checks"),
});
export type Inspection = z.infer<typeof Inspection>;

export const Plan = z.object({
  stack: z.string(),
  rationale: z.string(),
  contracts: z.string().describe("types, signatures, endpoints and file layout shared between tasks"),
  setup: z.string().describe("shell command that installs dependencies in a fresh checkout, or an empty string"),
  checks: z.array(z.string()).min(1).describe("offline shell commands that must exit 0 on the finished product"),
  runInstructions: z.string().describe("how the client starts and uses the product"),
  verification: z.string().describe("how QA exercises the real product, step by step"),
  verifiers: z.array(Inspection).min(1).describe("testers who work at the same time, each with a separate share"),
  fixer: z.string().describe("the builder who handles findings after integration"),
  tasks: z.array(Task).min(1),
});
export type Plan = z.infer<typeof Plan>;

export const Report = z.object({
  summary: z.string(),
  decisions: z.array(z.string()),
  evidence: z.string().describe("commands run and what they showed"),
});
export type Report = z.infer<typeof Report>;

export const Finding = z.object({
  severity: z.enum(["blocking", "minor"]),
  title: z.string(),
  detail: z.string(),
  location: z.string(),
});
export type Finding = z.infer<typeof Finding>;

export const Verdict = z.object({
  summary: z.string(),
  evidence: z.string().describe("commands run and what they showed"),
  findings: z.array(Finding),
});
export type Verdict = z.infer<typeof Verdict>;

export type Stage =
  | "intake"
  | "design"
  | "approval"
  | "build"
  | "verify"
  | "acceptance"
  | "publish"
  | "done";

export type TrackedTask = Task & { status: "pending" | "done"; session?: string };

export type Run = {
  id: string;
  prompt: string;
  stage: Stage;
  brief: Brief | null;
  plan: Plan | null;
  tasks: TrackedTask[];
  verdicts: { tester: string; verdict: Verdict }[];
  fixRounds: number;
  feedback: string[];
  change?: string;
};

export type Availability = "available" | "away";

export type Question = {
  id: number;
  runId: string;
  agent: string;
  kind: "question" | "approval" | "hold";
  text: string;
  options: string[];
  answer: string | null;
};

export type EventData =
  | { type: "stage"; stage: Stage }
  | { type: "agent.started"; role: string; label: string; model: string }
  | { type: "agent.said"; text: string }
  | { type: "agent.used"; tool: string; detail: string }
  | { type: "agent.finished"; costUsd: number; seconds: number; outcome: string }
  | { type: "task.finished"; task: string; commit: string }
  | { type: "gate"; label: string; problems: string[] }
  | { type: "verdict"; role: string; summary: string; findings: Finding[] }
  | { type: "decision"; text: string }
  | { type: "client.said"; text: string }
  | { type: "question.asked"; question: number; text: string }
  | { type: "question.answered"; question: number; answer: string; by: "client" | "away" }
  | { type: "limit"; window: string; status: string; usedFraction: number | null; resetsAt: string | null; paidUsage: boolean }
  | { type: "run.paused"; reason: string };

export type Event = { id: number; runId: string; at: string; agent: string } & EventData;

export function overlaps(a: string[], b: string[]): boolean {
  const clean = (path: string) => path.replace(/^\.\//, "").replace(/\/?\*.*$/, "").replace(/\/$/, "");
  return a.map(clean).some((x) =>
    b.map(clean).some((y) => x === y || x === "" || y === "" || x === "." || y === "." || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)),
  );
}

export function readyTasks(tasks: TrackedTask[], active: Task[], slots: number): TrackedTask[] {
  const done = new Set(tasks.filter((t) => t.status === "done").map((t) => t.id));
  const chosen: TrackedTask[] = [];
  for (const task of tasks) {
    if (chosen.length >= slots) break;
    if (task.status === "done" || active.some((a) => a.id === task.id)) continue;
    if (!task.dependsOn.every((id) => done.has(id))) continue;
    if ([...active, ...chosen].some((other) => overlaps(other.paths, task.paths))) continue;
    chosen.push(task);
  }
  return chosen;
}

export function planProblems(plan: Plan, builders: string[], verifiers: string[], testerLimit: number, taken: string[] = []): string[] {
  const ids = plan.tasks.map((t) => t.id);
  const problems = ids.filter((id, i) => ids.indexOf(id) !== i).map((id) => `duplicate task id ${id}`);
  problems.push(...ids.filter((id) => taken.includes(id)).map((id) => `task id ${id} was used in an earlier round`));
  for (const task of plan.tasks) {
    if (!builders.includes(task.role)) problems.push(`${task.id}: ${task.role} is not a builder (${builders.join(", ")})`);
    for (const dep of task.dependsOn) if (!ids.includes(dep)) problems.push(`${task.id}: unknown dependency ${dep}`);
  }
  if (!builders.includes(plan.fixer)) problems.push(`fixer ${plan.fixer} is not a builder (${builders.join(", ")})`);
  const testers = plan.verifiers.map(({ role, focus }) => `${role}:${focus}`);
  for (const { role } of plan.verifiers) if (!verifiers.includes(role)) problems.push(`${role} is not a verifier (${verifiers.join(", ")})`);
  if (new Set(testers).size < testers.length) problems.push("two testers of the same role share a focus");
  if (testers.length > testerLimit) problems.push(`more than ${testerLimit} testers`);
  const settled = new Set<string>();
  for (let grew = true; grew; ) {
    const next = plan.tasks.filter((t) => !settled.has(t.id) && t.dependsOn.every((d) => settled.has(d)));
    next.forEach((t) => settled.add(t.id));
    grew = next.length > 0;
  }
  if (problems.length === 0 && settled.size < plan.tasks.length) problems.push("task dependencies form a cycle");
  return problems;
}
