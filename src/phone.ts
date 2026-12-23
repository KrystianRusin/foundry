import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { config } from "./config.ts";
import type { Question } from "./domain.ts";

export const resume = "Resume";

const Line = z.object({ server: z.url(), alerts: z.string(), buttons: z.string() });
type Line = z.infer<typeof Line>;

export type Ringing = { hangUp: () => void };

const isLimitPause = (question: Question) => question.kind === "hold" && question.options[0] === resume;

function wording(question: Question): { title: string; message: string } {
  if (isLimitPause(question)) return { title: "Foundry paused", message: `${question.text} Press Resume when you want it to carry on.` };
  if (question.kind === "question") return { title: "Foundry has a question", message: "Work that depends on it is waiting." };
  if (question.kind === "approval") return { title: "Foundry has a plan for you", message: "Read it and approve it to start the build." };
  return { title: "Foundry needs you", message: "A run is waiting for your decision." };
}

export class Phone {
  #line: Line | null;
  #report: (problem: string) => void;

  constructor(report: (problem: string) => void) {
    this.#line = existsSync(config.phone) ? Line.parse(JSON.parse(readFileSync(config.phone, "utf8"))) : null;
    this.#report = report;
  }

  ring(question: Question, answer: (text: string) => void): Ringing {
    const call = new AbortController();
    const line = this.#line;
    if (line) {
      const secret = randomUUID();
      void this.#alert(line, question, secret, call.signal);
      if (isLimitPause(question)) void this.#listen(line, secret, call.signal, () => answer(resume));
    } else {
      this.#report(`No phone alert was sent, because ${config.phone} does not exist`);
    }
    return { hangUp: () => call.abort() };
  }

  async #alert(line: Line, question: Question, secret: string, signal: AbortSignal): Promise<void> {
    const button = { action: "http", label: resume, url: `${line.server}/${line.buttons}`, method: "POST", body: secret, clear: true };
    const actions = isLimitPause(question) ? [button] : [];
    const body = JSON.stringify({ topic: line.alerts, ...wording(question), priority: 4, actions });
    await this.#persist("send a phone alert", signal, async () => {
      const response = await fetch(line.server, { method: "POST", body, signal });
      if (!response.ok) throw new Error(`the server replied ${response.status}`);
      return true;
    });
  }

  async #listen(line: Line, secret: string, signal: AbortSignal, pressed: () => void): Promise<void> {
    const since = Math.floor(Date.now() / 1000);
    await this.#persist("listen for the Resume button", signal, async () => {
      const response = await fetch(`${line.server}/${line.buttons}/json?since=${since}`, { signal });
      if (!response.ok || !response.body) throw new Error(`the server replied ${response.status}`);
      let pending = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        if (lines.some((text) => text && JSON.parse(text).message === secret)) {
          pressed();
          return true;
        }
      }
      return false;
    });
  }

  async #persist(purpose: string, signal: AbortSignal, attempt: () => Promise<boolean>): Promise<void> {
    let reported = false;
    while (!signal.aborted) {
      try {
        if (await attempt()) return;
      } catch (error) {
        if (signal.aborted) return;
        if (!reported) this.#report(`Could not ${purpose}, still trying: ${error instanceof Error ? error.message : error}`);
        reported = true;
      }
      await sleep(15_000, undefined, { signal }).catch(() => undefined);
    }
  }
}
