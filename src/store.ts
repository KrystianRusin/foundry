import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { Availability, Event, EventData, Question, Run } from "./domain.ts";

export const awayAnswers = {
  question:
    "The client is away and trusts your judgement. Go with the option you would recommend, prefer whatever is easiest to change later, and record the assumption under `decisions` if your output has that field. Do not ask this again.",
  approval: "Approve",
};

type Row = Record<string, string | number | null>;

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, created TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs, at TEXT NOT NULL, agent TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_by_run ON events (run_id, id);
      CREATE TABLE IF NOT EXISTS questions (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs, agent TEXT NOT NULL, kind TEXT NOT NULL,
        text TEXT NOT NULL, options TEXT NOT NULL, answer TEXT, withdrawn INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS client (id INTEGER PRIMARY KEY CHECK (id = 1), availability TEXT NOT NULL);
      INSERT OR IGNORE INTO client VALUES (1, 'available');
    `);
  }

  get availability(): Availability {
    return (this.#db.prepare("SELECT availability FROM client").get() as Row).availability as Availability;
  }

  set availability(value: Availability) {
    this.#db.prepare("UPDATE client SET availability = ?").run(value);
  }

  save(run: Run): void {
    this.#db
      .prepare("INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body")
      .run(run.id, new Date().toISOString(), JSON.stringify(run));
  }

  run(id: string): Run {
    const row = this.#db.prepare("SELECT body FROM runs WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new Error(`No run called ${id}`);
    return JSON.parse(String(row.body));
  }

  runs(): Run[] {
    const rows = this.#db.prepare("SELECT body FROM runs ORDER BY created DESC").all() as Row[];
    return rows.map((row) => JSON.parse(String(row.body)));
  }

  emit(runId: string, agent: string, data: EventData): void {
    this.#db
      .prepare("INSERT INTO events (run_id, at, agent, body) VALUES (?, ?, ?, ?)")
      .run(runId, new Date().toISOString(), agent, JSON.stringify(data));
  }

  events(runId: string, after = 0): Event[] {
    const rows = this.#db.prepare("SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id").all(runId, after) as Row[];
    return rows.map((row) => ({
      id: Number(row.id),
      runId,
      at: String(row.at),
      agent: String(row.agent),
      ...(JSON.parse(String(row.body)) as EventData),
    }));
  }

  spentUsd(runId: string): number {
    return this.events(runId).reduce((sum, e) => sum + (e.type === "agent.finished" ? e.costUsd : 0), 0);
  }

  openQuestions(): Question[] {
    return this.runs().flatMap((run) => this.questions(run.id).filter((q) => q.answer === null));
  }

  questions(runId: string): Question[] {
    const rows = this.#db.prepare("SELECT * FROM questions WHERE run_id = ? AND withdrawn = 0 ORDER BY id").all(runId) as Row[];
    return rows.map((row) => ({
      id: Number(row.id),
      runId,
      agent: String(row.agent),
      kind: row.kind as Question["kind"],
      text: String(row.text),
      options: JSON.parse(String(row.options)),
      answer: row.answer === null ? null : String(row.answer),
    }));
  }

  answer(id: number, answer: string): void {
    const { changes } = this.#db
      .prepare("UPDATE questions SET answer = ? WHERE id = ? AND answer IS NULL AND withdrawn = 0")
      .run(answer, id);
    if (changes === 0) throw new Error(`Question ${id} is not open`);
  }

  withdrawOpenQuestions(runId: string): void {
    this.#db.prepare("UPDATE questions SET withdrawn = 1 WHERE run_id = ? AND answer IS NULL").run(runId);
  }

  open({ runId, agent, kind, text, options }: Omit<Question, "id" | "answer">): Question {
    const id = Number(
      this.#db
        .prepare("INSERT INTO questions (run_id, agent, kind, text, options) VALUES (?, ?, ?, ?, ?)")
        .run(runId, agent, kind, text, JSON.stringify(options)).lastInsertRowid,
    );
    this.emit(runId, agent, { type: "question.asked", question: id, text });
    return { id, runId, agent, kind, text, options, answer: null };
  }

  async reply({ id, runId, agent, kind }: Question, signal?: AbortSignal): Promise<string> {
    const read = this.#db.prepare("SELECT answer FROM questions WHERE id = ?");
    for (;;) {
      const { answer } = read.get(id) as Row;
      if (typeof answer === "string") {
        this.emit(runId, agent, { type: "question.answered", question: id, answer, by: "client" });
        return answer;
      }
      if (kind !== "hold" && this.availability === "away") {
        const assumed = awayAnswers[kind];
        this.answer(id, assumed);
        this.emit(runId, agent, { type: "question.answered", question: id, answer: assumed, by: "away" });
        return assumed;
      }
      await sleep(400, undefined, { signal });
    }
  }
}
