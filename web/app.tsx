import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import Markdown from "react-markdown";
import type { Availability, Event, Question } from "../src/domain.ts";
import type { Overview } from "../src/server.ts";
import { call, useEvents, useNow, useOverview } from "./api.ts";
import { duration, headline, readBoard, stageNames, stages, type Bay, type Board, type Strip, type Worker } from "./board.ts";

const bays: { id: Bay; name: string; empty: string }[] = [
  { id: "queued", name: "Waiting", empty: "Nothing waiting" },
  { id: "building", name: "Building", empty: "Nobody building" },
  { id: "review", name: "In review", empty: "Nothing to review" },
  { id: "merged", name: "Merged", empty: "Nothing merged yet" },
];

type Act = (path: string, body?: unknown) => Promise<boolean>;
type Job = Overview["runs"][number];

export function App() {
  const { overview, offline, refresh } = useOverview();
  const [chosen, setChosen] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const act: Act = async (path, body = {}) => {
    try {
      const result = await call<{ id?: string }>(path, body);
      if (result.id) setChosen(result.id);
      setProblem(null);
      await refresh();
      return true;
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  if (!overview) return <p className="loading">{offline ? "Foundry is not running. Start it with npm run dashboard." : "Opening Foundry"}</p>;
  const job = overview.runs.find(({ run }) => run.id === chosen) ?? overview.runs[0] ?? null;

  return (
    <div className="desk">
      <header>
        <h1>Foundry</h1>
        {offline && <p className="notice" role="status">Connection lost. Trying again.</p>}
        {problem && (
          <p className="notice" role="alert">
            {problem} <button onClick={() => setProblem(null)}>Dismiss</button>
          </p>
        )}
        <Switch value={overview.availability} act={act} />
      </header>
      <aside>
        <NewJob act={act} />
        <h2>Jobs</h2>
        <ul className="jobs">
          {overview.runs.map((item) => (
            <JobButton key={item.run.id} job={item} asking={overview.questions.some((q) => q.runId === item.run.id)} current={item === job} choose={setChosen} />
          ))}
        </ul>
        {overview.runs.length === 0 && <p className="quiet">Describe something above and the team will take it from there.</p>}
      </aside>
      {job ? <JobView key={job.run.id} job={job} questions={overview.questions.filter((q) => q.runId === job.run.id)} act={act} /> : <main className="blank"><p>The board is clear.</p></main>}
    </div>
  );
}

function Switch({ value, act }: { value: Availability; act: Act }) {
  const choices: { id: Availability; name: string; meaning: string }[] = [
    { id: "available", name: "Available", meaning: "Agents ask you and wait." },
    { id: "away", name: "Away", meaning: "Agents decide and log it. Sign-off still waits for you." },
  ];
  return (
    <fieldset className="switch">
      <legend>{choices.find((c) => c.id === value)?.meaning}</legend>
      {choices.map((choice) => (
        <label key={choice.id}>
          <input type="radio" name="availability" checked={value === choice.id} onChange={() => act("availability", { availability: choice.id })} />
          <span>{choice.name}</span>
        </label>
      ))}
    </fieldset>
  );
}

function submitOnModifierEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) event.currentTarget.form?.requestSubmit();
}

function NewJob({ act }: { act: Act }) {
  const [prompt, setPrompt] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await act("runs", { prompt })) setPrompt("");
  };
  return (
    <form className="new" onSubmit={submit}>
      <label htmlFor="prompt">What should the team build?</label>
      <textarea id="prompt" rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={submitOnModifierEnter} />
      <button className="primary" disabled={!prompt.trim()}>Start job</button>
    </form>
  );
}

function JobButton({ job, asking, current, choose }: { job: Job; asking: boolean; current: boolean; choose: (id: string) => void }) {
  const { run, working } = job;
  const state = run.stage === "done" ? "Done" : !working ? "Stopped" : asking ? "Needs you" : stageNames[run.stage];
  return (
    <li>
      <button aria-current={current} onClick={() => choose(run.id)}>
        <strong>{run.brief?.name ?? run.prompt}</strong>
        <span className={working && asking ? "needs" : undefined}>{state}</span>
      </button>
    </li>
  );
}

function JobView({ job, questions, act }: { job: Job; questions: Question[]; act: Act }) {
  const { run, working } = job;
  const events = useEvents(run.id);
  const [cursor, setCursor] = useState<number | null>(null);
  const [watching, setWatching] = useState<string | null>(null);
  const live = cursor === null;
  const shown = useMemo(() => (live ? events : events.slice(0, cursor)), [events, cursor, live]);
  const board = useMemo(() => readBoard(shown, run.tasks), [shown, run.tasks]);
  const clock = useNow(live && working);
  const now = live ? clock : Date.parse(shown.at(-1)?.at ?? new Date().toISOString());
  const workers = live && !working ? [] : board.workers;

  return (
    <>
      <main>
        <div className="title">
          <div>
            <h2>{run.brief?.name ?? "New job"}</h2>
            <p>{run.prompt}</p>
          </div>
          <dl>
            <dt>Usage at API prices</dt>
            <dd>${board.costUsd.toFixed(2)}</dd>
          </dl>
          {working && <button onClick={() => act(`runs/${run.id}/stop`)}>Stop</button>}
          {!working && run.stage !== "done" && <button className="primary" onClick={() => act(`runs/${run.id}/resume`)}>Resume</button>}
        </div>
        <Rail board={board} />
        {live && !working && board.paused && <p className="paused">Stopped: {board.paused}</p>}
        {live && working && questions.map((question) => <Ask key={question.id} question={question} act={act} />)}
        <section>
          <h3>On shift</h3>
          {workers.length === 0 && <p className="quiet">Nobody is working right now.</p>}
          <ul className="shift">
            {workers.map((worker) => (
              <WorkerStrip key={worker.label} worker={worker} now={now} watched={watching === worker.label} watch={setWatching} />
            ))}
          </ul>
        </section>
        {board.strips.length > 0 && (
          <section>
            <h3>Tasks</h3>
            <div className="bays">
              {bays.map((bay) => {
                const strips = board.strips.filter((strip) => strip.bay === bay.id);
                return (
                  <div key={bay.id} className="bay">
                    <h4>{bay.name}</h4>
                    {strips.length === 0 && <p className="quiet">{bay.empty}</p>}
                    {strips.map((strip) => <TaskStrip key={strip.task.id} runId={run.id} strip={strip} />)}
                  </div>
                );
              })}
            </div>
          </section>
        )}
        {board.results.length > 0 && (
          <section>
            <h3>Test results</h3>
            {board.results.map((result) => (
              <article key={result.role} className="result">
                <h4>{result.role}</h4>
                <div className="prose"><Markdown>{result.summary}</Markdown></div>
                <ul>
                  {result.findings.map((finding) => (
                    <li key={finding.title}><b className={finding.severity}>{finding.severity === "blocking" ? "Must fix" : "Minor"}</b> {finding.title}</li>
                  ))}
                </ul>
              </article>
            ))}
          </section>
        )}
        <Replay total={events.length} cursor={cursor} at={shown.at(-1)?.at} move={setCursor} />
      </main>
      <Log events={shown} watching={watching} watch={setWatching} />
    </>
  );
}

function Rail({ board }: { board: Board }) {
  const position = stages.indexOf(board.stage);
  return (
    <ol className="rail">
      {stages.filter((stage) => stage !== "publish" || board.stage === "publish").map((stage) => {
        const place = stages.indexOf(stage);
        return (
          <li key={stage} className={place < position || board.stage === "done" ? "past" : undefined} aria-current={place === position ? "step" : undefined}>
            {stageNames[stage]}
          </li>
        );
      })}
    </ol>
  );
}

function Ask({ question, act }: { question: Question; act: Act }) {
  const [words, setWords] = useState("");
  const [sending, setSending] = useState(false);
  const send = async (answer: string) => {
    setSending(true);
    if (!(await act(`questions/${question.id}`, { answer }))) setSending(false);
  };
  return (
    <section className="ask" aria-label={`Question from ${question.agent}`}>
      <h3>{question.agent === "engine" ? "Paused" : `${question.agent} is asking you`}</h3>
      <div className="prose"><Markdown>{question.text}</Markdown></div>
      <div className="options">
        {question.options.map((option, i) => (
          <button key={option} className={i === 0 ? "primary" : undefined} disabled={sending} onClick={() => send(option)}>{option}</button>
        ))}
      </div>
      {question.agent !== "engine" && (
        <form onSubmit={(event) => { event.preventDefault(); void send(words); }}>
          <label htmlFor={`answer-${question.id}`}>{question.kind === "question" ? "Or answer in your own words" : "Or say what to change"}</label>
          <textarea id={`answer-${question.id}`} rows={2} value={words} onChange={(e) => setWords(e.target.value)} onKeyDown={submitOnModifierEnter} />
          <button disabled={sending || !words.trim()}>Send</button>
        </form>
      )}
    </section>
  );
}

function StripCard({ tone, children }: { tone: string; children: ReactNode }) {
  return <div className="strip" data-tone={tone}>{children}</div>;
}

function WorkerStrip({ worker, now, watched, watch }: { worker: Worker; now: number; watched: boolean; watch: (label: string | null) => void }) {
  const [name, task] = worker.label.split(":");
  return (
    <li>
      <button className="plain" aria-pressed={watched} onClick={() => watch(watched ? null : worker.label)}>
        <StripCard tone={worker.role}>
          <span className="who">{name}<small>{task ?? worker.model}</small></span>
          <span className="doing">{worker.waiting ? "Waiting for your answer" : worker.doing}</span>
          <time>{duration((now - Date.parse(worker.since)) / 1000)}</time>
        </StripCard>
      </button>
    </li>
  );
}

function TaskStrip({ runId, strip }: { runId: string; strip: Strip }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [diff, setDiff] = useState("");
  const { task, round } = strip;
  const open = async () => {
    setDiff("Loading the changes");
    dialog.current?.showModal();
    try {
      setDiff((await call<{ diff: string }>(`runs/${runId}/diff/${task.id}`)).diff || "No changes yet.");
    } catch (error) {
      setDiff(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <>
      <button className="plain" onClick={open}>
        <StripCard tone={task.role}>
          <span className="who">{task.role}<small>{round > 1 ? `Round ${round}` : task.id}</small></span>
          <span className="doing">{task.title}</span>
        </StripCard>
      </button>
      <dialog ref={dialog} onClick={(event) => event.target === dialog.current && dialog.current?.close()}>
        <div className="sheet">
          <h3>{task.title}</h3>
          <button onClick={() => dialog.current?.close()}>Close</button>
          <pre>
            {diff.split("\n").map((line, i) => (
              <span key={i} className={/^\+(?!\+\+)/.test(line) ? "added" : /^-(?!--)/.test(line) ? "removed" : undefined}>{line}{"\n"}</span>
            ))}
          </pre>
        </div>
      </dialog>
    </>
  );
}

function Replay({ total, cursor, at, move }: { total: number; cursor: number | null; at: string | undefined; move: (cursor: number | null) => void }) {
  if (total < 2) return null;
  return (
    <div className="replay">
      <label htmlFor="replay">Replay</label>
      <input
        id="replay"
        type="range"
        min={1}
        max={total}
        value={cursor ?? total}
        aria-valuetext={at ? new Date(at).toLocaleTimeString() : undefined}
        onChange={(e) => move(Number(e.target.value) === total ? null : Number(e.target.value))}
      />
      <time>{at && new Date(at).toLocaleTimeString()}</time>
      <button disabled={cursor === null} onClick={() => move(null)}>Back to now</button>
    </div>
  );
}

function Log({ events, watching, watch }: { events: Event[]; watching: string | null; watch: (label: string | null) => void }) {
  const lines = useMemo(
    () =>
      events
        .filter((event) => !watching || event.agent === watching)
        .flatMap((event) => {
          const text = headline(event);
          return text ? [{ event, text }] : [];
        })
        .slice(-300)
        .reverse(),
    [events, watching],
  );
  return (
    <section className="log" aria-label="Activity">
      <h3>{watching ? `Activity: ${watching}` : "Activity"}</h3>
      {watching && <button onClick={() => watch(null)}>Show everyone</button>}
      <ol>
        {lines.map(({ event, text }) => (
          <li key={event.id} className={event.type === "agent.used" ? "tool" : undefined}>
            <time>{new Date(event.at).toLocaleTimeString([], { hour12: false })}</time>
            <b>{event.agent}</b>
            <p>{text.length > 600 ? `${text.slice(0, 600)}…` : text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
