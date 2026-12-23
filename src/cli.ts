#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { bannedComments } from "./comments.ts";
import { config } from "./config.ts";
import type { Event, Question } from "./domain.ts";
import { Engine, newRun } from "./engine.ts";
import { Phone, resume } from "./phone.ts";
import { execute } from "./shell.ts";
import { serve } from "./server.ts";
import { Store } from "./store.ts";

const usage = `foundry serve                     open the dashboard
foundry new "<what you want>"     start a project
foundry resume <run>              carry on after a stop
foundry runs                      list projects
foundry log <run>                 show what happened
foundry answer <question> <text>  reply from another terminal
foundry away | available          say whether agents may interrupt you
foundry ring                      send a test alert with a Resume button to your phone
foundry comments <folder>         check a git checkout for comments`;

function describe(event: Event): string | null {
  switch (event.type) {
    case "stage":
      return `== ${event.stage}`;
    case "agent.started":
      return `started (${event.model})`;
    case "agent.said":
      return event.text;
    case "agent.used":
      return `${event.tool} ${event.detail.split("\n")[0]}`;
    case "agent.finished":
      return `finished: ${event.outcome}, ${event.seconds}s, $${event.costUsd.toFixed(2)}`;
    case "task.finished":
      return `merged ${event.task}`;
    case "gate":
      return event.problems.length ? `gate failed for ${event.label}\n${event.problems.join("\n")}` : `gate passed for ${event.label}`;
    case "verdict":
      return [event.summary, ...event.findings.map((f) => `[${f.severity}] ${f.title}`)].join("\n");
    case "decision":
      return `decided: ${event.text}`;
    case "client.said":
      return event.text;
    case "question.asked":
      return `asks (question ${event.question}): ${event.text}`;
    case "question.answered":
      return event.by === "away" ? `question ${event.question}: you are away, so the agent decides` : `question ${event.question} answered`;
    case "limit":
      return `subscription ${event.window}: ${event.status}${event.paidUsage ? ", paid usage detected" : ""}`;
    case "run.paused":
      return `paused: ${event.reason}`;
  }
}

function print(event: Event): void {
  console.log(`${event.at.slice(11, 19)} ${event.agent.padEnd(12)} ${describe(event)}`);
}

async function answerInTerminal(store: Store, question: Question, signal: AbortSignal): Promise<void> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  question.options.forEach((option, i) => console.log(`  ${i + 1}. ${option}`));
  try {
    const reply = (await terminal.question("Your answer (a number or your own words): ", { signal })).trim();
    if (reply) store.answer(question.id, question.options[Number(reply) - 1] ?? reply);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    terminal.close();
  }
}

async function follow(store: Store, runId: string, signal: AbortSignal): Promise<void> {
  let seen = store.events(runId).at(-1)?.id ?? 0;
  let prompt: { id: number; cancel: AbortController } | null = null;
  while (!signal.aborted) {
    for (const event of store.events(runId, seen)) {
      print(event);
      seen = event.id;
    }
    const open = store.questions(runId).find((q) => q.answer === null);
    if (prompt && prompt.id !== open?.id) {
      prompt.cancel.abort();
      prompt = null;
    }
    if (open && !prompt && process.stdin.isTTY) {
      const current: { id: number; cancel: AbortController } = { id: open.id, cancel: new AbortController() };
      prompt = current;
      void answerInTerminal(store, open, current.cancel.signal).finally(() => {
        if (prompt === current) prompt = null;
      });
    }
    await sleep(300);
  }
  prompt?.cancel.abort();
  store.events(runId, seen).forEach(print);
}

async function work(store: Store, engine: Engine, runId: string): Promise<void> {
  const finished = new AbortController();
  const following = follow(store, runId, finished.signal);
  try {
    await engine.work();
  } catch {
    process.exitCode = 1;
    console.log(`Carry on with: foundry resume ${runId}`);
  } finally {
    finished.abort();
    await following;
  }
}

const [command, ...rest] = process.argv.slice(2);
const argument = rest.join(" ").trim();
const store = () => new Store(config.database);

if (command === "serve") {
  await serve(store());
} else if (command === "new" && argument) {
  const db = store();
  const run = newRun(argument);
  console.log(`Run ${run.id}`);
  await work(db, new Engine(db, run), run.id);
} else if (command === "resume" && argument) {
  const db = store();
  await work(db, new Engine(db, db.run(argument)), argument);
} else if (command === "runs") {
  const db = store();
  console.log(`You are ${db.availability}`);
  for (const run of db.runs()) console.log(`${run.id}  ${run.stage.padEnd(10)} $${db.spentUsd(run.id).toFixed(2).padStart(6)}  ${run.brief?.name ?? run.prompt.slice(0, 60)}`);
} else if (command === "log" && argument) {
  store().events(argument).forEach(print);
} else if (command === "answer" && rest.length > 1) {
  store().answer(Number(rest[0]), rest.slice(1).join(" "));
} else if (command === "away" || command === "available") {
  store().availability = command;
  console.log(command === "away" ? "Agents will decide for themselves and log their assumptions." : "Agents will ask you.");
} else if (command === "ring") {
  const test = { id: 0, runId: "", agent: "engine", kind: "hold" as const, text: "", options: [resume], answer: null };
  const pressed = Promise.withResolvers<string>();
  const ringing = new Phone(console.log).ring(test, pressed.resolve);
  console.log("Press Resume on your phone within five minutes.");
  const outcome = await Promise.race([pressed.promise, sleep(300_000, "timed out", { ref: false })]);
  ringing.hangUp();
  console.log(outcome === resume ? "The button works." : "No button press arrived.");
  process.exitCode = outcome === resume ? 0 : 1;
} else if (command === "comments" && argument) {
  const { output } = await execute("git", ["-C", argument, "ls-files", "--cached", "--others", "--exclude-standard", "--", ".", ":!vendor"]);
  const found = await bannedComments(argument, output.split("\n").filter(Boolean));
  found.forEach((line) => console.log(line));
  process.exitCode = found.length ? 1 : 0;
} else {
  console.log(usage);
  process.exitCode = command ? 1 : 0;
}
