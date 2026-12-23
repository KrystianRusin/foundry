import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, extname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { isClaimed } from "./claim.ts";
import { config } from "./config.ts";
import type { Availability, Question, Run } from "./domain.ts";
import { Engine, newRun } from "./engine.ts";
import { Repo } from "./repo.ts";
import { roster, type Role } from "./roster.ts";
import type { Store } from "./store.ts";

export type Overview = {
  availability: Availability;
  runs: { run: Run; working: boolean; costUsd: number; pictures: string[] }[];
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
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
};

async function body<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 30_000_000) throw new Error("That is too long");
  }
  return schema.parse(JSON.parse(text));
}

function isLocal(request: IncomingMessage): boolean {
  const port = request.socket.localPort;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const { host, origin } = request.headers;
  return hosts.includes(host ?? "") && (origin === undefined || hosts.some((name) => origin === `http://${name}`));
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
    runs: store.runs().map((run) => ({ run, working: isClaimed(join(config.home, run.id)), costUsd: store.spentUsd(run.id), pictures: new Repo(run.id).pictures.map((path) => basename(path)) })),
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

  const page = (path: string, response: ServerResponse) => {
    const file = join(config.website, normalize(path === "/" ? "/index.html" : path));
    if (!file.startsWith(config.website) || !existsSync(file)) {
      response.writeHead(404).end("Not found. Build the dashboard with npm run build.");
      return;
    }
    response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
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
        const { prompt, pictures } = await body(request, z.object({ prompt: z.string().trim().min(1), pictures: z.array(z.string()).max(6).default([]) }));
        const run = newRun(prompt);
        new Repo(run.id).addPictures(pictures);
        store.save(run);
        start(run);
        return void send({ id: run.id });
      }
      case "GET runs pictures": {
        const picture = new Repo(id).pictures.find((path) => basename(path) === detail);
        if (!picture) throw new Error("No such picture");
        return void response.writeHead(200, { "content-type": types[extname(picture)] }).end(readFileSync(picture));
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
        const { text } = await body(request, z.object({ text: z.string().trim().min(1) }));
        const engine = engines.get(id);
        if (!engine) throw new Error("Resume this job here before sending the team a note");
        engine.note(text);
        return void send({});
      }
      case "POST questions":
        store.answer(Number(id), (await body(request, z.object({ answer: z.string().trim().min(1) }))).answer);
        return void send({});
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
