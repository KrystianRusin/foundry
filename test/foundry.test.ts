import type { Assignment } from "../src/agent.ts";
import assert from "node:assert/strict";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const home = mkdtempSync(join(tmpdir(), "foundry-"));
process.env.FOUNDRY_HOME = home;
const { isInside, LimitReached, mustStop, Unfinished } = await import("../src/agent.ts");
const { commentsIn, isBanned } = await import("../src/comments.ts");
const { attach, attachmentPath, attachments, describeAttachments, receive } = await import("../src/attachments.ts");
const { claim } = await import("../src/claim.ts");
const { overlaps, planProblems, readyTasks } = await import("../src/domain.ts");
const { Engine, newRun } = await import("../src/engine.ts");
const { Phone, resume } = await import("../src/phone.ts");
const { Repo } = await import("../src/repo.ts");
const { roster } = await import("../src/roster.ts");
const { dashboard } = await import("../src/server.ts");
const { execute, sandboxed } = await import("../src/shell.ts");
const { readBoard } = await import("../web/board.ts");
const { Store } = await import("../src/store.ts");

const task = (id: string, paths: string[], dependsOn: string[] = [], status: "pending" | "done" = "pending") => ({
  id, paths, dependsOn, status, title: id, role: "generalist", instructions: "", checks: [],
});

test("every role loads with its pstack skills", () => {
  assert.equal(roster.size, 11);
  for (const role of roster.values()) assert.match(role.instructions, /Laziness Protocol|Prove It Works|Boundary Discipline|Experience First/i);
});

test("comments are found by grammar, not by guessing", async () => {
  const lines = async (source: string, language: Parameters<typeof commentsIn>[1]) =>
    (await commentsIn(source, language)).filter((c) => isBanned(c.text)).map((c) => c.line);
  assert.deepEqual(await lines('const url = "http://x.dev // no";\nconst a = /\\/\\/x/;\nlet b = 1; // why\n', "ts"), [3]);
  assert.deepEqual(await lines('#!/usr/bin/env python3\ndef f():\n    """Doc."""\n    return "# no"  # yes\n', "python"), [3, 4]);
  assert.deepEqual(await lines("a { color: red; }\n/* note */\n", "css"), [2]);
  assert.deepEqual(await lines("package main\n\n//go:build linux\n// hack\n", "go"), [4]);
});

test("suppressions are banned even with a link", () => {
  assert.equal(isBanned("// @ts-ignore https://example.com/issue"), true);
  assert.equal(isBanned("// https://example.com/rfc"), false);
});

test("tasks that share files never run together", () => {
  assert.equal(overlaps(["src/api/**"], ["src/api/users.ts"]), true);
  assert.equal(overlaps(["src/api"], ["src/api-client"]), false);
  const tasks = [task("base", ["package.json"], [], "done"), task("a", ["src/a"], ["base"]), task("a2", ["src/a/x.ts"], ["base"]), task("b", ["src/b"], ["base"]), task("c", ["src/c"], ["a"])];
  assert.deepEqual(readyTasks(tasks, [], 3).map((t) => t.id), ["a", "b"]);
});

test("invalid plans are explained", () => {
  const plan = { stack: "", rationale: "", contracts: "", setup: "", checks: ["true"], runInstructions: "", verification: "", verifiers: [{ role: "qa", focus: "all", covers: "everything" }], fixer: "generalist", tasks: [task("a", ["a"], ["b"]), task("b", ["b"], ["a"])] };
  assert.deepEqual(planProblems(plan, ["generalist"], ["qa"], 4), ["task dependencies form a cycle"]);
  assert.equal(planProblems({ ...plan, verifiers: [{ role: "wizard", focus: "all", covers: "" }] }, ["generalist"], ["qa"], 4).length, 1);
});

test("going away releases questions and approvals but never holds", async () => {
  const store = new Store(join(home, "availability.db"));
  store.save({ id: "r", prompt: "", stage: "intake", brief: null, plan: null, tasks: [], verdicts: [], fixRounds: 0, feedback: [] });
  const ask = (kind: "question" | "approval" | "hold") => store.reply(store.open({ runId: "r", agent: "lead", kind, text: kind, options: [] }));
  const [question, approval, hold] = [ask("question"), ask("approval"), ask("hold")];
  assert.equal(store.questions("r").filter((q) => q.answer === null).length, 3);
  store.availability = "away";
  assert.match(await question, /client is away/);
  assert.equal(await approval, "Approve");
  const open = store.questions("r").filter((q) => q.answer === null);
  assert.deepEqual(open.map((q) => q.kind), ["hold"]);
  store.answer(open[0]!.id, "ship it");
  assert.equal(await hold, "ship it");
});

test("a used-up limit or any paid usage stops work", () => {
  assert.equal(mustStop({ status: "allowed_warning", utilization: 0.9 }), false);
  assert.equal(mustStop({ status: "rejected" }), true);
  assert.equal(mustStop({ status: "allowed", isUsingOverage: true }), true);
});

test("the phone's Resume button answers the paused run", async () => {
  const sent: { topic?: string; title?: string; actions?: { url: string; body: string }[] }[] = [];
  const listener = Promise.withResolvers<(message: string) => void>();
  const server = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200);
      response.flushHeaders();
      listener.resolve((message) => response.write(`${JSON.stringify({ event: "message", message })}\n`));
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      sent.push(JSON.parse(body));
      response.end("{}");
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFileSync(join(home, "phone.json"), JSON.stringify({ server: address, alerts: "alerts", buttons: "buttons" }));
  const answered = Promise.withResolvers<string>();
  const phone = new Phone(assert.fail);
  const confidential = { id: 6, runId: "r", agent: "lead", kind: "question" as const, text: "secret project details", options: [resume], answer: null };
  const asking = phone.ring(confidential, assert.fail);
  while (sent.length === 0) await sleep(10);
  asking.hangUp();
  assert.equal(JSON.stringify(sent).includes("secret"), false);
  assert.deepEqual(sent.pop()!.actions, []);
  const pause = { id: 7, runId: "r", agent: "engine", kind: "hold" as const, text: "Limit reached.", options: [resume], answer: null };
  const ringing = phone.ring(pause, answered.resolve);
  while (sent.length === 0) await sleep(10);
  const action = sent[0]!.actions![0]!;
  assert.equal(action.url, `${address}/buttons`);
  const press = await listener.promise;
  press("a stranger's guess");
  press(action.body);
  assert.equal(await answered.promise, resume);
  ringing.hangUp();
  server.closeAllConnections();
  server.close();
});

test("feedback changes the product before and after approval", async () => {
  const store = new Store(join(home, "feedback.db"));
  const run = newRun("a greeting");
  const calls: string[] = [];
  const brief = (statement: string) => ({ name: "greeting", kind: "script", summary: "", criteria: [{ id: "greets", statement }], outOfScope: [], cannotVerify: [], decisions: [] });
  const plan = (id: string) => ({
    stack: "sh", rationale: "", contracts: "", setup: "", checks: ["sh hi.sh"], runInstructions: "", verification: "", verifiers: [{ role: "qa", focus: "all", covers: "everything" }], fixer: "generalist",
    tasks: [{ id, title: id, role: "generalist", instructions: "", paths: ["hi.sh"], dependsOn: [], checks: [] }],
  });
  const revise = (statement: string, size: string) => ({ brief: { ...brief(statement), name: "renamed" }, size, title: statement, instructions: statement });
  const script: Record<string, unknown[]> = {
    lead: [brief("says hi"), revise("says HI", "small"), revise("sings", "large")],
    architect: [plan("hi"), plan("hi"), plan("sing")],
  };
  const perform = async <T>(work: Assignment<T>): Promise<T> => {
    const id = work.role.id;
    calls.push(id);
    const turn = calls.filter((other) => other === id).length;
    if (id === "generalist") writeFileSync(join(work.cwd, "hi.sh"), `echo version ${turn}\n`);
    if (id === "qa" && turn === 2) assert.match(work.prompt, /greets: says HI/);
    return work.output.parse(script[id]?.[turn - 1] ?? { summary: "", evidence: "", decisions: [], findings: [] });
  };
  const respond = async (replies: string[]) => {
    for (const reply of replies) {
      let open = store.openQuestions()[0];
      for (; !open; open = store.openQuestions()[0]) await sleep(10);
      store.answer(open.id, reply);
    }
  };
  await Promise.all([new Engine(store, run, perform).work(), respond(["Approve", "Louder please", "Approve"])]);
  assert.deepEqual(calls, ["lead", "architect", "generalist", "reviewer", "qa", "lead", "generalist", "reviewer", "qa"]);

  calls.length = 0;
  script.lead!.splice(0, 2);
  script.architect!.shift();
  const finished = store.run(run.id);
  Engine.reopen(store, finished, "Make it sing");
  await Promise.all([new Engine(store, finished, perform).work(), respond(["Approve", "Approve"])]);
  assert.deepEqual(calls, ["lead", "architect", "architect", "generalist", "reviewer", "qa"]);
  assert.deepEqual(finished.tasks.map((t) => [t.id, t.status]), [["hi", "done"], ["rework-1", "done"], ["sing", "done"]]);
  assert.equal(finished.brief?.name, "greeting");
  assert.throws(() => Engine.reopen(store, { ...finished, stage: "build" }, "again"), /not finished/);
});

test("several people of one role work at the same time and all their work lands", async () => {
  const store = new Store(join(home, "crowd.db"));
  const run = newRun("three greetings");
  const names = ["one", "two", "three"];
  const present = { generalist: 0, qa: 0 };
  const peak = { generalist: 0, qa: 0 };
  const perform = async <T>(work: Assignment<T>): Promise<T> => {
    const id = work.role.id;
    if (id === "generalist" || id === "qa") {
      peak[id] = Math.max(peak[id], ++present[id]);
      store.emit(run.id, work.label, { type: "agent.started", role: id, label: work.label, model: "none" });
      await sleep(150);
      if (id === "generalist") writeFileSync(join(work.cwd, `${work.label.split(":")[1]}.sh`), "echo hi\n");
      present[id]--;
      store.emit(run.id, work.label, { type: "agent.finished", costUsd: 0, seconds: 0, outcome: "success" });
    }
    const replies: Record<string, unknown> = {
      lead: { name: "crowd", kind: "script", summary: "", criteria: [{ id: "a", statement: "" }], outOfScope: [], cannotVerify: [], decisions: [] },
      architect: {
        stack: "", rationale: "", contracts: "", setup: "", checks: ["sh one.sh && sh two.sh && sh three.sh"], runInstructions: "", verification: "", fixer: "generalist",
        verifiers: [{ role: "qa", focus: "happy", covers: "a" }, { role: "qa", focus: "sad", covers: "errors" }],
        tasks: names.map((name) => ({ id: name, title: name, role: "generalist", instructions: "", paths: [`${name}.sh`], dependsOn: [], checks: [] })),
      },
    };
    return work.output.parse(replies[id] ?? { summary: "", evidence: "", decisions: [], findings: [] });
  };
  store.availability = "away";
  const working = new Engine(store, run, perform).work();
  let open = store.openQuestions()[0];
  for (; open?.kind !== "hold"; open = store.openQuestions()[0]) await sleep(10);
  assert.match(open.text, /qa:happy: /);
  store.answer(open.id, "Approve");
  await working;
  assert.deepEqual(peak, { generalist: 3, qa: 2 });
  assert.deepEqual((await new Repo(run.id).files()).sort(), ["one.sh", "three.sh", "two.sh"]);
  const board = readBoard(store.events(run.id), run.tasks);
  assert.equal(board.seats.get("generalist"), 3);
  assert.equal(board.seats.get("qa"), 2);
  assert.deepEqual(board.results.map((r) => r.tester).sort(), ["qa:happy", "qa:sad"]);
});

test("a failed task asks for help while others finish, and stopping keeps unfinished work", async () => {
  const store = new Store(join(home, "trouble.db"));
  const run = newRun("two files");
  run.stage = "build";
  run.brief = { name: "trouble", kind: "script", summary: "", criteria: [], outOfScope: [], cannotVerify: [], decisions: [] };
  run.plan = { stack: "", rationale: "", contracts: "", setup: "", checks: ["true"], runInstructions: "", verification: "", fixer: "generalist", verifiers: [{ role: "qa", focus: "all", covers: "" }], tasks: [] };
  run.tasks = [task("shaky", ["shaky.sh"]), task("steady", ["steady.sh"])];
  const resumed: (string | null)[] = [];
  let stopNext = () => {};
  const perform = async <T>(work: Assignment<T>): Promise<T> => {
    if (work.role.id === "generalist") {
      const id = work.label.split(":")[1]!;
      const file = join(work.cwd, `${id}.sh`);
      if (id === "shaky") {
        resumed.push(work.resume);
        if (resumed.length === 1) throw new Unfinished("shaky", "first");
        if (resumed.length === 2) throw new Error("the network vanished");
        if (resumed.length === 3) {
          work.onSession?.("second");
          writeFileSync(file, "echo half\n");
          stopNext();
          throw new Error("stopped");
        }
        assert.equal(readFileSync(file, "utf8"), "echo half\n");
      }
      writeFileSync(file, "echo hi\n");
    }
    return work.output.parse({ summary: "", evidence: "", decisions: [], findings: [] });
  };
  const first = new Engine(store, run, perform);
  stopNext = () => first.stop();
  const working = assert.rejects(first.work());
  const statuses = () => store.run(run.id).tasks.map((t) => t.status);
  while (store.openQuestions().length === 0 || statuses()[1] !== "done") await sleep(10);
  assert.match(store.openQuestions()[0]!.text, /the network vanished/);
  assert.deepEqual(statuses(), ["pending", "done"]);
  store.answer(store.openQuestions()[0]!.id, "Try again");
  await working;

  const second = new Engine(store, store.run(run.id), perform);
  const finishing = second.work();
  while (store.openQuestions()[0]?.agent !== "lead") await sleep(10);
  assert.deepEqual(resumed, [null, "first", null, "second"]);
  assert.deepEqual((await new Repo(run.id).files()).sort(), ["shaky.sh", "steady.sh"]);
  store.answer(store.openQuestions()[0]!.id, "Approve");
  await finishing;
});

test("two processes cannot work on the same run", () => {
  const dir = join(home, "claimed");
  const release = claim(dir);
  assert.throws(() => claim(dir), /already being worked on/);
  release();
  claim(dir)();
  writeFileSync(join(dir, "worker.pid"), "999999999");
  claim(dir)();
});

test("a job survives a usage limit, a rejected comment and a failed review", async () => {
  const store = new Store(join(home, "job.db"));
  const run = newRun("a greeting");
  const calls: string[] = [];
  const replies: Record<string, (work: Assignment<unknown>, turn: number) => unknown> = {
    lead: () => ({ name: "greeting", kind: "script", summary: "", criteria: [{ id: "greets", statement: "says hi" }], outOfScope: [], cannotVerify: [], decisions: ["lowercase"] }),
    architect: () => ({
      stack: "sh", rationale: "", contracts: "", setup: "", checks: ["test \"$(sh hi.sh)\" = hi"], runInstructions: "sh hi.sh", verification: "", verifiers: [{ role: "qa", focus: "all", covers: "everything" }], fixer: "generalist",
      tasks: [{ id: "hi", title: "Greet", role: "generalist", instructions: "", paths: ["hi.sh"], dependsOn: [], checks: ["sh hi.sh"] }],
    }),
    generalist: ({ cwd, resume: session }, turn) => {
      if (turn === 1) throw new LimitReached("2030-01-01T00:00:00.000Z", "session-1");
      if (turn === 2) assert.equal(session, "session-1");
      writeFileSync(join(cwd, "hi.sh"), turn === 2 ? "echo hi # temporary hack\n" : "echo hi\n");
      return { summary: "", decisions: [], evidence: "" };
    },
    reviewer: (_, turn) => ({ summary: "", evidence: "", findings: [{ severity: turn === 1 ? "blocking" : "minor", title: turn === 1 ? "wrong" : "terse", detail: "", location: "hi.sh" }] }),
    qa: () => ({ summary: "it greets", evidence: "", findings: [] }),
  };
  const perform = async <T>(work: Assignment<T>): Promise<T> => {
    calls.push(work.role.id);
    const turn = calls.filter((id) => id === work.role.id).length;
    return work.output.parse(replies[work.role.id]!(work as Assignment<unknown>, turn));
  };
  const working = new Engine(store, run, perform).work();
  const client = async () => {
    const holds: string[] = [];
    store.availability = "away";
    while (store.run(run.id).stage !== "done") {
      for (const question of store.questions(run.id).filter((q) => q.kind === "hold" && q.answer === null)) {
        holds.push(question.options[0]!);
        store.answer(question.id, question.options[0]!);
      }
      await sleep(20);
    }
    return holds;
  };
  const [holds] = await Promise.all([client(), working]);
  assert.deepEqual(holds, ["Resume", "Approve"]);
  assert.match(store.questions(run.id).at(-1)!.text, /Known minor issues\n- terse\n/);
  assert.deepEqual(calls, ["lead", "architect", "generalist", "generalist", "generalist", "reviewer", "generalist", "reviewer", "qa"]);
  assert.deepEqual(await new Repo(run.id).files(), ["hi.sh"]);
});

test("pictures and videos reach the team, and a failed one leaves nothing behind", async () => {
  const runDir = join(home, "attachments-test");
  mkdirSync(runDir);
  await assert.rejects(receive("text/html", Readable.from([Buffer.from("<b>")])), /Attach PNG/);
  const clip = join(runDir, "clip.webm");
  assert.equal((await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=270x480:rate=10", clip])).code, 0);
  const video = await receive("video/webm", createReadStream(clip));
  const picture = await receive("image/png", Readable.from([Buffer.from("picture")]));
  const broken = await receive("video/mp4", Readable.from([Buffer.from("not a video")]));
  await assert.rejects(attach(runDir, [picture, broken]), /could not be read/);
  assert.deepEqual(attachments(runDir), []);
  await attach(runDir, [picture, video]);
  assert.deepEqual(attachments(runDir), ["1.png", "2.webm"]);
  const [first, second] = describeAttachments(runDir);
  assert.match(first!, /^Picture: .*1\.png$/);
  assert.match(second!, /01-from-0\.0s-to-2\.0s\.jpg\n.*02-from-2\.0s-to-3\.0s\.jpg$/);
  assert.throws(() => attachmentPath(runDir, "../repo"), /No such attachment/);
  await assert.rejects(attach(runDir, ["../../secret.png"]), /missing/);
  const brokenAgain = await receive("video/mp4", Readable.from([Buffer.from("not a video")]));
  await assert.rejects(attach(runDir, [brokenAgain]), /could not be read/);
  assert.deepEqual(await attach(runDir, [await receive("image/png", Readable.from([Buffer.from("later")]))]), ["3.png"]);
  assert.deepEqual(attachments(runDir), ["1.png", "2.webm", "3.png"]);
});

test("the dashboard refuses other websites", async () => {
  const store = new Store(join(home, "server.db"));
  const server = dashboard(store);
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as AddressInfo;
  const go = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const call = request({ port, host: "127.0.0.1", path: "/api/availability", method: "POST", headers }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      call.on("error", reject);
      call.end(JSON.stringify({ availability: "away" }));
    });
  assert.equal(await go({ host: "evil.example" }), 403);
  assert.equal(await go({ origin: "https://evil.example" }), 403);
  assert.equal(store.availability, "available");
  assert.equal(await go({ origin: `http://127.0.0.1:${port}` }), 200);
  assert.equal(store.availability, "away");
  server.close();
});

test("file access cannot escape through dots or links", () => {
  const root = join(home, "inside");
  mkdirSync(root);
  symlinkSync(homedir(), join(root, "link"));
  assert.equal(isInside(join(root, "new/file.ts"), [root]), true);
  assert.equal(isInside(join(root, "../outside"), [root]), false);
  assert.equal(isInside(join(root, "link/.ssh/id"), [root]), false);
});

test("checks run without the home folder or a network", async () => {
  const runDir = join(home, "sandbox");
  mkdirSync(runDir);
  const where = { runDir, cwd: runDir, network: false };
  const { output } = await sandboxed(`cd ${homedir()} && find . -mindepth 1 -maxdepth 2`, where);
  assert.deepEqual(output.split("\n").filter((path) => !["", "./.cache", "./.cache/ms-playwright"].includes(path)), []);
  assert.equal((await sandboxed("touch made && test ! -e /run/docker.sock", where)).code, 0);
  assert.equal(existsSync(join(runDir, "made")), true);
  assert.notEqual((await sandboxed("curl -sm 3 https://registry.npmjs.org", where)).code, 0);
});

test("conflicting work is refused and leaves main clean", async () => {
  const repo = new Repo("repo-test");
  await repo.init();
  const commitIn = async (name: string, text: string) => {
    writeFileSync(join(await repo.openTree(name), "shared.txt"), text);
    assert.deepEqual(await repo.changedFiles(name), ["shared.txt"]);
    return repo.commit(name, name);
  };
  const [first, second] = [await commitIn("one", "one\n"), await commitIn("two", "two\n")];
  assert.deepEqual(await repo.merge(first, "one"), { merged: true });
  assert.deepEqual(await repo.merge(second, "two"), { merged: false });
  assert.deepEqual(await repo.files(), ["shared.txt"]);
  assert.deepEqual(await repo.merge(await commitIn("three", "three\n"), "three"), { merged: true });
});
