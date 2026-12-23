import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { attach, attachmentPath, attachments, attachmentTypes, receive } from "./attachments.ts";
import { isClaimed } from "./claim.ts";
import { config } from "./config.ts";
import type { Availability, Question, Run } from "./domain.ts";
import { Engine, newRun } from "./engine.ts";
import { Repo } from "./repo.ts";
import { roster, type Role } from "./roster.ts";
import type { Store } from "./store.ts";

export type Overview = {
  availability: Availability;
  runs: { run: Run; working: boolean; costUsd: number; attachments: string[] }[];
  questions: Question[];
  team: { id: string; title: string; kind: Role["kind"]; hireFor: string }[];
};

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
};

const Message = z.object({ text: z.string().trim().min(1), attachments: z.array(z.string()).max(6).default([]) });

async function withAttachments(runId: string, text: string, names: string[]): Promise<string> {
  const added = await attach(join(config.home, runId), names);
  return added.length ? `${text}\n\nAttached: ${added.join(", ")}` : text;
}

async function body<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 200_000) throw new Error("That is too long");
  }
  return schema.parse(JSON.parse(text));
}

function isLocal(request: IncomingMessage): boolean {
  const port = request.socket.localPort;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const { host, origin } = request.headers;
  return hosts.includes(host ?? "") && (origin === undefined || hosts.some((name) => origin === `http://${name}`));
}

function loadWebsite(): Map<string, { type: string; content: Buffer }> {
  if (!existsSync(config.website)) return new Map();
  const files = readdirSync(config.website, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return new Map(
    files.map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const type = types[extname(path)] ?? "application/octet-stream";
      return [`/${relative(config.website, path)}`, { type, content: readFileSync(path) }];
    }),
  );
}

export function dashboard(store: Store): Server {
  const engines = new Map<string, Engine>();

  const start = (run: Run) => {
    if (isClaimed(join(config.home, run.id))) throw new Error("This run is already being worked on");
    const engine = new Engine(store, run);
    engines.set(run.id, engine);
    engine
      .work()
      .catch((error) => console.error(`${run.id}: ${error.message}`))
      .finally(() => engines.delete(run.id));
  };

  const overview = (): Overview => ({
    availability: store.availability,
    runs: store.runs().map((run) => ({ run, working: isClaimed(join(config.home, run.id)), costUsd: store.spentUsd(run.id), attachments: attachments(join(config.home, run.id)) })),
    questions: store.openQuestions(),
    team: [...roster.values()].map(({ id, title, kind, hireFor }) => ({ id, title, kind, hireFor })),
  });

  const stream = async (runId: string, request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    let seen = Number(request.headers["last-event-id"] ?? 0);
    while (!response.destroyed) {
      for (const event of store.events(runId, seen)) {
        response.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
        seen = event.id;
      }
      await sleep(300);
    }
  };

  const website = loadWebsite();
  const page = (path: string, response: ServerResponse) => {
    const file = website.get(path === "/" ? "/index.html" : path);
    if (!file) return void response.writeHead(404).end("Not found. Build the dashboard with npm run build, then start it again.");
    response.writeHead(200, { "content-type": file.type, "cache-control": "no-cache" }).end(file.content);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (!isLocal(request)) return void response.writeHead(403).end();
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const [area, kind, id = "", action, detail = ""] = pathname.split("/").slice(1).map(decodeURIComponent);
    const send = (value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (area !== "api") return page(pathname, response);

    const route = [request.method, kind, ...(action ? [action] : [])].join(" ");
    switch (route) {
      case "GET overview":
        return void send(overview());
      case "GET runs events":
        return stream(id, request, response);
      case "GET runs diff":
        if (!store.run(id).tasks.some((task) => task.id === detail)) throw new Error("No such task");
        return void send({ diff: await new Repo(id).taskDiff(detail) });
      case "POST runs": {
        const { text, attachments: names } = await body(request, Message);
        const run = newRun(text);
        await attach(join(config.home, run.id), names);
        store.save(run);
        start(run);
        return void send({ id: run.id });
      }
      case "POST attachments":
        return void send({ id: await receive(request.headers["content-type"] ?? "", request) });
      case "GET runs attachments": {
        const path = attachmentPath(join(config.home, id), detail);
        response.writeHead(200, { "content-type": attachmentTypes[extname(path)], "content-length": statSync(path).size });
        return pipeline(createReadStream(path), response);
      }
      case "POST runs resume":
        start(store.run(id));
        return void send({});
      case "POST runs stop": {
        const engine = engines.get(id);
        if (!engine) throw new Error("This run was started in a terminal, so stop it there");
        engine.stop();
        return void send({});
      }
      case "POST runs notes": {
        const { text, attachments: names } = await body(request, Message);
        const engine = engines.get(id);
        if (!engine) throw new Error("Resume this job here before sending the team a note");
        engine.note(await withAttachments(id, text, names));
        return void send({});
      }
      case "POST runs feedback": {
        const { text, attachments: names } = await body(request, Message);
        const run = store.run(id);
        Engine.reopen(store, run, await withAttachments(id, text, names));
        start(run);
        return void send({});
      }
      case "POST questions": {
        const { text, attachments: names } = await body(request, Message);
        const question = store.openQuestions().find((open) => open.id === Number(id));
        if (!question) throw new Error("That question is no longer open");
        store.answer(question.id, await withAttachments(question.runId, text, names));
        return void send({});
      }
      case "POST availability":
        store.availability = (await body(request, z.object({ availability: z.enum(["available", "away"]) }))).availability;
        return void send({});
      default:
        response.writeHead(404).end();
    }
  };

  return createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (response.headersSent) response.destroy();
      else response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
}

export async function serve(store: Store): Promise<void> {
  const server = dashboard(store);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", resolve);
  });
  console.log(`Foundry is open at http://localhost:${config.port}`);
}
