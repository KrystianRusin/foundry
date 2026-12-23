import type { Event, Finding, Question, Stage, TrackedTask } from "../src/domain.ts";

export const stages: Stage[] = ["intake", "design", "approval", "build", "verify", "acceptance", "publish", "done"];
export const stageNames: Record<Stage, string> = {
  intake: "Intake",
  design: "Design",
  approval: "Your approval",
  build: "Build",
  verify: "Test",
  acceptance: "Your sign-off",
  publish: "Publish",
  done: "Done",
};

export type Worker = { label: string; role: string; seat: number; model: string; since: string; doing: string; waiting: boolean };
export type Bay = "queued" | "building" | "review" | "merged";
export type Strip = { task: TrackedTask; bay: Bay; round: number; worker: Worker | null };
export type Board = {
  stage: Stage;
  workers: Worker[];
  strips: Strip[];
  costUsd: number;
  paused: string | null;
  seats: Map<string, number>;
  results: { tester: string; summary: string; findings: Finding[] }[];
};

const subject = (label: string) => label.split(":")[1] ?? null;

export function readBoard(events: Event[], tasks: TrackedTask[]): Board {
  const workers = new Map<string, Worker>();
  const progress = new Map<string, { bay: Bay; round: number }>();
  const results: Board["results"] = [];
  const seats = new Map<string, number>();
  let stage: Stage = "intake";
  let costUsd = 0;
  let paused: string | null = null;

  for (const event of events) {
    const worker = workers.get(event.agent);
    switch (event.type) {
      case "stage":
        stage = event.stage;
        paused = null;
        if (stage === "verify") results.length = 0;
        break;
      case "agent.started": {
        const taken = [...workers.values()].filter((w) => w.role === event.role).map((w) => w.seat);
        let seat = 0;
        while (taken.includes(seat)) seat++;
        seats.set(event.role, Math.max(seats.get(event.role) ?? 1, seat + 1));
        workers.set(event.agent, { label: event.label, role: event.role, seat, model: event.model, since: event.at, doing: "Reading the assignment", waiting: false });
        const task = subject(event.label);
        if (task) {
          const before = progress.get(task);
          const reviewing = event.role === "reviewer";
          progress.set(task, { bay: reviewing ? "review" : "building", round: (before?.round ?? 0) + (reviewing ? 0 : 1) });
        }
        break;
      }
      case "agent.said":
        if (worker) worker.doing = event.text;
        break;
      case "agent.used":
        if (worker && event.tool !== "StructuredOutput") worker.doing = `${event.tool.replace("mcp__client__", "")} ${event.detail}`;
        break;
      case "agent.finished":
        workers.delete(event.agent);
        costUsd += event.costUsd;
        break;
      case "question.asked":
        if (worker) worker.waiting = true;
        break;
      case "question.answered":
        if (worker) worker.waiting = false;
        break;
      case "task.finished":
        progress.set(event.task, { bay: "merged", round: progress.get(event.task)?.round ?? 1 });
        break;
      case "verdict":
        if (event.role !== "reviewer") results.push({ tester: event.agent, summary: event.summary, findings: event.findings });
        break;
      case "run.paused":
        paused = event.reason;
        workers.clear();
        break;
    }
  }

  const active = [...workers.values()];
  const strips = tasks.map((task) => ({
    task,
    ...(progress.get(task.id) ?? { bay: "queued" as const, round: 0 }),
    worker: active.find((w) => subject(w.label) === task.id) ?? null,
  }));
  return { stage, workers: active, strips, costUsd, paused, seats, results };
}

export const seatKey = (role: string, seat: number) => `${role}#${seat}`;

export function questionsBySeat(questions: Question[], workers: Worker[], tasks: TrackedTask[], team: string[]): Map<string, Question[]> {
  const asking = new Map<string, Question[]>();
  for (const question of questions) {
    const worker = workers.find((w) => w.label === question.agent);
    const role = worker?.role ?? tasks.find((task) => task.id === question.agent)?.role ?? "lead";
    const key = seatKey(team.includes(role) ? role : "lead", worker?.seat ?? 0);
    asking.set(key, [...(asking.get(key) ?? []), question]);
  }
  return asking;
}

export function spoken(question: Question): string {
  if (question.kind === "approval") return "The plan is ready. Want to look it over?";
  return question.text.split("\n")[0]?.replace(/[*`#]/g, "").trim() ?? "";
}

export function activity(doing: string): string {
  const [tool, ...rest] = doing.split(" ");
  const detail = rest.join(" ").trim();
  const file = detail.split("/").at(-1);
  switch (tool) {
    case "Write":
    case "Edit":
      return `Writing ${file}`;
    case "Read":
      return `Reading ${file}`;
    case "Glob":
    case "Grep":
      return "Searching the code";
    case "WebSearch":
    case "WebFetch":
      return "Looking something up";
    case "Bash":
      return /pytest|vitest|jest|cargo test|go test|npm (run )?test/.test(detail) ? "Running the tests" : "Running a command";
    default:
      return doing.split(/(?<=[.!?])\s/)[0] ?? doing;
  }
}

export function headline(event: Event): string | null {
  switch (event.type) {
    case "stage":
      return `Moved to ${stageNames[event.stage].toLowerCase()}`;
    case "agent.started":
      return "Started work";
    case "agent.said":
      return event.text;
    case "agent.used":
      return event.tool === "StructuredOutput" || event.tool.startsWith("mcp__") ? null : `${event.tool}  ${event.detail}`;
    case "agent.finished":
      return event.outcome === "success" ? `Finished in ${duration(event.seconds)}` : `Stopped: ${event.outcome.replaceAll("_", " ")}`;
    case "task.finished":
      return `Merged ${event.task}`;
    case "gate":
      return event.problems.length ? `Checks failed for ${event.label}\n${event.problems.join("\n")}` : `Checks passed for ${event.label}`;
    case "verdict":
      return [event.summary, ...event.findings.map((f) => `${f.severity === "blocking" ? "Must fix" : "Minor"}: ${f.title}`)].join("\n");
    case "decision":
      return `Decided: ${event.text}`;
    case "client.said":
      return event.text;
    case "question.asked":
      return `Asked you: ${event.text.split("\n")[0]?.replace(/^#+ /, "")}`;
    case "question.answered":
      return event.by === "away" ? "You were away, so it decided for itself" : `You answered: ${event.answer}`;
    case "limit":
      return event.status === "allowed" && !event.paidUsage ? null : `Subscription ${event.window.replaceAll("_", " ")} limit: ${event.status.replaceAll("_", " ")}`;
    case "run.paused":
      return `Paused: ${event.reason}`;
  }
}

export function duration(seconds: number): string {
  return seconds < 60 ? `${Math.max(0, Math.round(seconds))}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}
