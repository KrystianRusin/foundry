import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { assign, LimitReached, Unfinished } from "./agent.ts";
import { describeAttachments } from "./attachments.ts";
import { bannedComments } from "./comments.ts";
import { config } from "./config.ts";
import { Brief, Plan, Report, Revision, Verdict, planProblems, readyTasks, type Finding, type Question, type Run, type Stage, type TrackedTask } from "./domain.ts";
import { claim } from "./claim.ts";
import { Phone, resume } from "./phone.ts";
import { Repo } from "./repo.ts";
import { hired, role } from "./roster.ts";
import { sandboxed } from "./shell.ts";
import type { Store } from "./store.ts";

const approve = "Approve";
const tryAgain = "Try again";
const approveAndPublish = "Approve and push to a private GitHub repo";

const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`).join("\n") : "- none");
const section = (title: string, body: string) => `## ${title}\n${body}`;
const fault = (finding: Finding) => `[${finding.severity}] ${finding.title} (${finding.location})\n${finding.detail}`;

export function newRun(prompt: string): Run {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const id = `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  return { id, prompt, stage: "intake", brief: null, plan: null, tasks: [], verdicts: [], fixRounds: 0, feedback: [] };
}

export function describeBrief(brief: Brief): string {
  return [
    `# ${brief.name}`,
    brief.summary,
    section("Acceptance criteria", list(brief.criteria.map((c) => `${c.id}: ${c.statement}`))),
    section("Out of scope", list(brief.outOfScope)),
    section("Cannot be verified here", list(brief.cannotVerify)),
    section("Decided without asking", list(brief.decisions)),
  ].join("\n\n");
}

function describePlan(plan: Plan): string {
  return [
    section("Stack", `${plan.stack}\n\n${plan.rationale}`),
    section("Team", list(plan.tasks.map((t) => `${t.id} (${t.role}): ${t.title}`))),
    section("Checked by", list(["reviewer: every task", ...plan.verifiers.map((v) => `${v.role} (${v.focus}): ${v.covers}`)])),
    section("Automated checks", list(plan.checks)),
    section("How QA will prove it", plan.verification),
  ].join("\n\n");
}

export class Engine {
  #store: Store;
  #run: Run;
  #perform: typeof assign;
  #repo: Repo;
  #phone: Phone;
  #stopping = new AbortController();
  #limitPause: Promise<void> | null = null;

  constructor(store: Store, run: Run, perform: typeof assign = assign) {
    this.#perform = perform;
    this.#store = store;
    this.#run = run;
    this.#repo = new Repo(run.id);
    this.#phone = new Phone((reason) => this.#emit({ type: "agent.said", text: reason }));
  }

  note(text: string): void {
    this.#run.feedback.push(text);
    this.#store.save(this.#run);
    this.#emit({ type: "client.said", text }, "client");
  }

  static reopen(store: Store, run: Run, text: string): void {
    if (run.stage !== "done") throw new Error("This project is not finished yet");
    run.feedback.push(text);
    run.stage = "intake";
    store.save(run);
    store.emit(run.id, "client", { type: "client.said", text });
  }

  stop(): void {
    this.#stopping.abort();
  }

  async work(): Promise<void> {
    const release = claim(this.#repo.runDir);
    try {
      await this.#advance();
    } finally {
      release();
    }
  }

  async #advance(): Promise<void> {
    const stages: Record<Exclude<Stage, "done">, () => Promise<Stage>> = {
      intake: () => this.#intake(),
      design: () => this.#design(),
      approval: () => this.#approval(),
      build: () => this.#build(),
      verify: () => this.#verify(),
      acceptance: () => this.#acceptance(),
      publish: () => this.#publish(),
    };
    this.#store.save(this.#run);
    this.#store.withdrawOpenQuestions(this.#run.id);
    await this.#repo.init();
    try {
      while (this.#run.stage !== "done") {
        this.#stopping.signal.throwIfAborted();
        this.#emit({ type: "stage", stage: this.#run.stage });
        this.#run.stage = await stages[this.#run.stage]();
        this.#store.save(this.#run);
      }
      this.#emit({ type: "stage", stage: "done" });
    } catch (error) {
      const reason = this.#stopping.signal.aborted ? "You stopped it" : error instanceof Error ? error.message : String(error);
      this.#emit({ type: "run.paused", reason });
      throw error;
    }
  }

  #emit(data: Parameters<Store["emit"]>[2], agent = "engine"): void {
    this.#store.emit(this.#run.id, agent, data);
  }

  get #brief(): Brief {
    if (!this.#run.brief) throw new Error("There is no brief yet");
    return this.#run.brief;
  }

  get #plan(): Plan {
    if (!this.#run.plan) throw new Error("There is no plan yet");
    return this.#run.plan;
  }

  #background(): string {
    const { prompt, feedback, brief } = this.#run;
    const attached = describeAttachments(this.#repo.runDir);
    const answers = this.#store.questions(this.#run.id).filter((q) => q.kind === "question" && q.answer !== null);
    return [
      section("The client's request", prompt),
      ...(attached.length ? [section("Attached by the client", `Look at every image with the Read tool before you start.
${list(attached)}`)] : []),
      section("Questions already answered", list(answers.map((q) => `${q.text}\n  Answer: ${q.answer}`))),
      ...(feedback.length ? [section("Feedback from the client, latest last", list(feedback))] : []),
      ...(brief ? [section("Brief", describeBrief(brief))] : []),
    ].join("\n\n");
  }

  async #ask(question: Omit<Question, "id" | "answer" | "runId">): Promise<string> {
    const opened = this.#store.open({ ...question, runId: this.#run.id });
    const interrupts = question.kind === "hold" || this.#store.availability === "available";
    const ringing = interrupts ? this.#phone.ring(opened, (answer) => this.#store.answer(opened.id, answer)) : null;
    try {
      return await this.#store.reply(opened, this.#stopping.signal);
    } finally {
      ringing?.hangUp();
    }
  }

  #pauseForLimit(resetsAt: string | null): Promise<void> {
    this.#limitPause ??= this.#ask({
      agent: "engine",
      kind: "hold",
      text: `Claude subscription limit reached. ${resetsAt ? `It resets at ${new Date(resetsAt).toLocaleString()}.` : "The reset time is unknown."} Work is paused and nothing is lost.`,
      options: [resume],
    }).then(() => {
      this.#limitPause = null;
    });
    return this.#limitPause;
  }

  async #assign<T>(roleId: string, label: string, cwd: string, prompt: string, output: z.ZodType<T>, task?: TrackedTask): Promise<T> {
    const work = {
      store: this.#store,
      runId: this.#run.id,
      runDir: this.#repo.runDir,
      role: role(roleId),
      label,
      cwd,
      prompt,
      output,
      signal: this.#stopping.signal,
      onSession: (id: string) => {
        if (!task) return;
        task.session = id;
        this.#store.save(this.#run);
      },
      ask: async (text: string, options: string[]) => {
        const before = describeAttachments(this.#repo.runDir);
        const answer = await this.#ask({ agent: label, kind: "question", text, options });
        const added = describeAttachments(this.#repo.runDir).filter((item) => !before.includes(item));
        return added.length ? `${answer}\n\nThe client attached these. Look at them with the Read tool:\n${list(added)}` : answer;
      },
    };
    let result: T | undefined;
    let unfinished = 0;
    for (let session: string | null = task?.session ?? null; result === undefined; ) {
      await this.#limitPause;
      try {
        result = await this.#perform({ ...work, resume: session });
      } catch (error) {
        if (error instanceof Unfinished && error.sessionId && ++unfinished < config.roundsBeforeAsking) {
          session = error.sessionId;
          continue;
        }
        if (task && !this.#stopping.signal.aborted && !(error instanceof LimitReached)) delete task.session;
        if (!(error instanceof LimitReached)) throw error;
        session = error.sessionId;
        await this.#pauseForLimit(error.resetsAt);
      }
    }
    if (task) delete task.session;
    for (const text of (result as { decisions?: string[] }).decisions ?? []) this.#emit({ type: "decision", text }, label);
    return result;
  }

  get #delivered(): TrackedTask[] {
    return this.#run.tasks.filter((task) => task.status === "done");
  }

  async #intake(): Promise<Stage> {
    if (this.#delivered.length) return this.#revise();
    this.#run.brief = await this.#assign("lead", "lead", this.#repo.path, `${this.#background()}\n\nWrite the brief.`, Brief);
    return "design";
  }

  async #revise(): Promise<Stage> {
    const report = this.#store.questions(this.#run.id).findLast((q) => q.kind === "hold" && q.agent === "lead" && q.answer !== null);
    const prompt = `${this.#background()}\n\n${section("The last report the client saw", report?.text ?? "none")}\n\nThe product exists in your working directory, and the client has tried it. Work out what their latest feedback asks for, ask if it is unclear, and describe the change.`;
    const { brief, size, title, instructions } = await this.#assign("lead", "lead", this.#repo.path, prompt, Revision);
    this.#run.brief = { ...brief, name: this.#brief.name };
    this.#run.fixRounds = 0;
    this.#run.tasks = this.#delivered;
    if (size === "small") return this.#rework(title, instructions);
    this.#run.change = `${title}\n\n${instructions}`;
    return "design";
  }

  async #design(): Promise<Stage> {
    const { change } = this.#run;
    const builders = hired("builder");
    const verifiers = hired("verifier").filter((r) => r.id !== "reviewer");
    const roles = [...builders, ...verifiers].map((r) => `${r.id} (${r.kind}): ${r.hireFor}`);
    let problems: string[] = [];
    for (let attempt = 0; attempt < config.roundsBeforeAsking; attempt++) {
      const prompt = [
        this.#background(),
        section("Roster", list(roles)),
        section("Working at once", `Up to ${config.parallelBuilders} builders and ${config.parallelVerifiers} testers. You can hire the same role several times.`),
        ...(problems.length ? [section("Your last plan was invalid", list(problems))] : []),
        ...(change ? [section("The change to plan", change)] : []),
        change
          ? "The product already exists in your working directory. Plan only the tasks this change needs, with new task ids. Describe the whole product in the other fields, since they replace the old plan."
          : "Design the product and write the plan.",
      ].join("\n\n");
      const plan = await this.#assign("architect", "architect", this.#repo.path, prompt, Plan);
      problems = planProblems(plan, builders.map((r) => r.id), verifiers.map((r) => r.id), config.parallelVerifiers, this.#delivered.map((task) => task.id));
      if (problems.length === 0) {
        this.#run.plan = plan;
        this.#run.tasks = [...this.#delivered, ...plan.tasks.map((task) => ({ ...task, status: "pending" as const }))];
        return "approval";
      }
    }
    throw new Error(`The architect could not produce a valid plan: ${problems.join("; ")}`);
  }

  async #approval(): Promise<Stage> {
    const text = `${describeBrief(this.#brief)}\n\n${describePlan(this.#plan)}`;
    writeFileSync(join(this.#repo.runDir, "brief.md"), `${text}\n`);
    const answer = await this.#ask({
      agent: "lead",
      kind: "approval",
      text: `${text}\n\nApprove this, or say what to change.`,
      options: [approve],
    });
    if (answer === approve) return "build";
    this.#run.feedback.push(answer);
    return "intake";
  }

  async #build(): Promise<Stage> {
    const active = new Map<TrackedTask, Promise<TrackedTask>>();
    try {
      while (this.#run.tasks.some((task) => task.status === "pending")) {
        for (const task of readyTasks(this.#run.tasks, [...active.keys()], config.parallelBuilders - active.size))
          active.set(task, this.#complete(task).then(() => task));
        if (active.size === 0) throw new Error("The remaining tasks can never start");
        const finished = await Promise.race(active.values());
        active.delete(finished);
      }
    } finally {
      await Promise.allSettled(active.values());
    }
    return "verify";
  }

  async #complete(task: TrackedTask): Promise<void> {
    let guidance: string[] = [];
    while (task.status === "pending") {
      try {
        await this.#deliver(task, guidance);
        task.status = "done";
        this.#store.save(this.#run);
      } catch (error) {
        if (this.#stopping.signal.aborted) throw error;
        const answer = await this.#ask({
          agent: task.id,
          kind: "hold",
          text: `"${task.title}" ran into a problem and is waiting. Its work so far is kept, and the rest of the team carries on.\n\n${error instanceof Error ? error.message : error}`,
          options: [tryAgain],
        });
        guidance = answer === tryAgain ? [] : [`The client's guidance: ${answer}`];
      }
    }
  }

  async #deliver(task: TrackedTask, problems: string[]): Promise<void> {
    let { tree, kept } = await this.#repo.keepTree(task.id);
    for (let round = 1; ; round++) {
      if (round > config.roundsBeforeAsking) {
        const guidance = await this.#ask({
          agent: task.id,
          kind: "hold",
          text: `"${task.title}" still has problems after ${config.roundsBeforeAsking} rounds:\n\n${list(problems)}\n\nHow should the team proceed?`,
          options: ["Keep trying with a different approach"],
        });
        problems.push(`The client's guidance: ${guidance}`);
        round = 1;
      }
      const prompt = [
        this.#background(),
        section("Stack", this.#plan.stack),
        section("Shared contracts", this.#plan.contracts),
        section(`Your task: ${task.title}`, task.instructions),
        section("Files you own", list(task.paths)),
        section("Must pass when you finish", list([this.#plan.setup, ...task.checks].filter(Boolean))),
        ...(problems.length ? [section("Problems found in the current state of your checkout", list(problems))] : []),
        ...(kept ? ["This checkout already holds unfinished work on this task. Look at it first and carry on from there."] : []),
        problems.length ? "Fix these problems at their cause." : "Do the task.",
      ].join("\n\n");
      const report = await this.#assign(task.role, `${task.role}:${task.id}`, tree, prompt, Report, task);
      kept = false;

      problems = await this.#gate(task.id, tree, task.checks, await this.#repo.changedFiles(task.id));
      if (problems.length) continue;

      const commit = await this.#repo.commit(task.id, `${task.title}\n\n${report.summary}`);
      const verdict = await this.#inspect("reviewer", `reviewer:${task.id}`, commit, [
        section(`The change: ${task.title}`, task.instructions),
        section("Files it owns", list(task.paths)),
        section("Shared contracts", this.#plan.contracts),
        `Review the change with \`git diff $(git merge-base main HEAD) HEAD\`. Other tasks may be unfinished, so judge only this one.`,
      ]);
      problems = verdict.findings.filter((f) => f.severity === "blocking").map(fault);
      if (problems.length) continue;

      if ((await this.#repo.merge(commit, `Merge ${task.id}`)).merged) {
        this.#emit({ type: "task.finished", task: task.id, commit });
        await this.#repo.closeTree(task.id);
        return;
      }
      tree = await this.#repo.openTree(task.id);
      problems = ["Your earlier version conflicted with work merged since. This checkout has the latest code without your change, so do the task again on top of it."];
    }
  }

  async #gate(label: string, tree: string, checks: string[], files: string[]): Promise<string[]> {
    const problems = (await bannedComments(tree, files)).map((found) => `Comment not allowed: ${found}`);
    const where = { runDir: this.#repo.runDir, cwd: tree };
    const commands = [{ command: this.#plan.setup, network: true }, ...checks.map((command) => ({ command, network: false }))];
    for (const { command, network } of commands.filter((c) => c.command)) {
      const { code, output } = await sandboxed(command, { ...where, network });
      if (code === 0) continue;
      problems.push(`\`${command}\` exited ${code}${network ? "" : " (run without a network)"}:\n${output.slice(-3000)}`);
      if (network) break;
    }
    this.#emit({ type: "gate", label, problems });
    return problems;
  }

  async #inspect(roleId: string, label: string, commit: string, details: string[]): Promise<Verdict> {
    const name = `check-${label.replace(":", "-")}`;
    const tree = await this.#repo.openTree(name, commit);
    const evidence = join(this.#repo.evidence, label.replace(":", "-"));
    mkdirSync(evidence, { recursive: true });
    if (this.#plan.setup) await sandboxed(this.#plan.setup, { runDir: this.#repo.runDir, cwd: tree, network: true });
    const prompt = [this.#background(), ...details, section("Evidence folder", evidence)].join("\n\n");
    const verdict = await this.#assign(roleId, label, tree, prompt, Verdict);
    this.#emit({ type: "verdict", role: roleId, summary: verdict.summary, findings: verdict.findings }, label);
    await this.#repo.closeTree(name);
    return verdict;
  }

  async #verify(): Promise<Stage> {
    const plan = this.#plan;
    const tree = await this.#repo.openTree("integration");
    const problems = await this.#gate("integration", tree, plan.checks, await this.#repo.files());
    await this.#repo.closeTree("integration");
    if (problems.length) return this.#sendBack(problems);

    const details = [section("How to run it", plan.runInstructions), section("Verification plan", plan.verification)];
    const results = await Promise.allSettled(
      plan.verifiers.map(async ({ role: id, focus, covers }) => {
        const tester = `${id}:${focus}`;
        const share = section("Your share", `${covers}\n\nOther testers cover the rest at the same time.`);
        return { tester, verdict: await this.#inspect(id, tester, "main", plan.verifiers.length > 1 ? [...details, share] : details) };
      }),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    this.#run.verdicts = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const blocking = this.#run.verdicts.flatMap(({ verdict }) => verdict.findings.filter((f) => f.severity === "blocking"));
    return blocking.length ? this.#sendBack(blocking.map(fault)) : "acceptance";
  }

  async #sendBack(problems: string[]): Promise<Stage> {
    if (++this.#run.fixRounds > config.roundsBeforeAsking) {
      const guidance = await this.#ask({
        agent: "lead",
        kind: "hold",
        text: `The finished product still fails after ${config.roundsBeforeAsking} rounds of fixes:\n\n${list(problems)}\n\nHow should the team proceed?`,
        options: ["Keep trying with a different approach"],
      });
      this.#run.feedback.push(guidance);
      this.#run.fixRounds = 1;
    }
    return this.#rework("Fix what testing found", problems.join("\n\n"));
  }

  #rework(title: string, instructions: string): Stage {
    const { fixer, checks } = this.#plan;
    const id = `rework-${this.#run.tasks.filter((t) => t.id.startsWith("rework-")).length + 1}`;
    this.#run.tasks.push({ id, title, role: fixer, instructions, paths: ["."], dependsOn: [], checks, status: "pending" });
    return "build";
  }

  async #acceptance(): Promise<Stage> {
    const events = this.#store.events(this.#run.id);
    const reviews = new Map(events.flatMap((e) => (e.type === "verdict" && e.role === "reviewer" ? [[e.agent, e.findings] as const] : [])));
    const minor = [...reviews.values(), ...this.#run.verdicts.map((v) => v.verdict.findings)].flat().filter((f) => f.severity === "minor");
    const decisions = events.flatMap((e) => (e.type === "decision" ? [e.text] : []));
    const text = [
      `${this.#brief.name} is ready for you to try.`,
      section("Where it is", this.#repo.path),
      section("How to run it", this.#plan.runInstructions),
      section("What the testers did", list(this.#run.verdicts.map((v) => `${v.tester}: ${v.verdict.summary}`))),
      section("Known minor issues", list(minor.map((f) => f.title))),
      section("Decided without asking you", list([...new Set(decisions)])),
      `Used $${this.#store.spentUsd(this.#run.id).toFixed(2)} of subscription usage, measured at API prices. Approve it, or say what to change.`,
    ].join("\n\n");
    const answer = await this.#ask({ agent: "lead", kind: "hold", text, options: [approve, approveAndPublish] });
    if (answer === approve) return "done";
    if (answer === approveAndPublish) return "publish";
    this.#run.feedback.push(answer);
    return "intake";
  }

  async #publish(): Promise<Stage> {
    const url = await this.#repo.publish(this.#brief.name);
    this.#emit({ type: "agent.said", text: `Published to ${url}` });
    return "done";
  }
}
