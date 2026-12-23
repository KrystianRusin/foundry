import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import Markdown from "react-markdown";
import type { Availability, Event, Question, Stage } from "../src/domain.ts";
import type { Overview } from "../src/server.ts";
import { call, fileTypes, upload, useEvents, useNow, useOverview } from "./api.ts";
import { duration, headline, questionsBySeat, readBoard, stageNames, stages, type Board, type Strip } from "./board.ts";
import { Workshop } from "./workshop.tsx";

type Act = (path: string, body?: unknown | (() => Promise<unknown>)) => Promise<boolean>;
type Job = Overview["runs"][number];

const jobInAddress = () => decodeURIComponent(location.hash.slice(1)) || null;
const goTo = (id: string | null) => {
  location.hash = id ? encodeURIComponent(id) : "";
};

export function App() {
  const { overview, offline, refresh } = useOverview();
  const [chosen, setChosen] = useState(jobInAddress);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const follow = () => setChosen(jobInAddress());
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, []);

  const act: Act = async (path, body = {}) => {
    try {
      const result = await call<{ id?: string }>(path, typeof body === "function" ? await body() : body);
      setProblem(null);
      await refresh();
      if (result.id) goTo(result.id);
      return true;
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  if (!overview) return <p className="loading">{offline ? "Foundry is not running. Start it with npm run dashboard." : "Opening the workshop"}</p>;
  const job = overview.runs.find(({ run }) => run.id === chosen);
  const notice = offline ? "Connection lost. Trying again." : problem;
  return (
    <>
      {notice && <p className="notice" role="alert">{notice}{!offline && <button onClick={() => setProblem(null)}>Dismiss</button>}</p>}
      {job ? <JobPage key={job.run.id} job={job} overview={overview} act={act} /> : <Home overview={overview} act={act} />}
    </>
  );
}

function Presence({ value, act }: { value: Availability; act: Act }) {
  const away = value === "away";
  return (
    <label className="presence">
      <input type="checkbox" role="switch" checked={!away} onChange={() => act("availability", { availability: away ? "available" : "away" })} />
      <span className="track" aria-hidden="true" />
      <span>{away ? "I'm away. Decide without me." : "I'm around. Ask me things."}</span>
    </label>
  );
}

const message = (text: string, files: File[]) => async () => ({ text, attachments: await Promise.all(files.map(upload)) });

function Composer({ label, placeholder, button, rows, send, takesFiles = false, children }: { label: string; placeholder: string; button: string; rows: number; send: (text: string, files: File[]) => Promise<boolean>; takesFiles?: boolean; children?: ReactNode }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<{ file: File; url: string }[]>([]);
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const add = (chosen: FileList) => {
    const accepted = [...chosen].filter((file) => fileTypes.includes(file.type));
    setFiles((known) => [...known, ...accepted.map((file) => ({ file, url: URL.createObjectURL(file) }))].slice(0, 6));
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim() || sending) return;
    setSending(true);
    if (await send(text, files.map(({ file }) => file))) {
      setText("");
      files.forEach(({ url }) => URL.revokeObjectURL(url));
      setFiles([]);
    }
    setSending(false);
  };
  const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };
  return (
    <form
      className="composer"
      onSubmit={submit}
      onPaste={(event) => {
        if (!takesFiles || event.clipboardData.files.length === 0) return;
        event.preventDefault();
        add(event.clipboardData.files);
      }}
      onDragOver={(event) => takesFiles && event.preventDefault()}
      onDrop={(event) => {
        if (!takesFiles || event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        add(event.dataTransfer.files);
      }}
    >
      <textarea aria-label={label} placeholder={placeholder} rows={rows} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={sendOnEnter} />
      {files.length > 0 && (
        <ul className="attached">
          {files.map(({ file, url }) => (
            <li key={url}>
              {file.type.startsWith("video/") ? <video src={url} muted autoPlay loop playsInline /> : <img src={url} alt={file.name} />}
              <button type="button" onClick={() => setFiles(files.filter((other) => other.url !== url))}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      <div>
        {children}
        {takesFiles && (
          <>
            <input ref={picker} type="file" accept={fileTypes.join(",")} multiple hidden onChange={(e) => {
              if (e.target.files) add(e.target.files);
              e.target.value = "";
            }} />
            <button type="button" className="attach" onClick={() => picker.current?.click()}>{children ? "Add pictures or video" : "Attach"}</button>
          </>
        )}
        <button className="primary" disabled={sending || !text.trim()}>{sending && files.length ? "Uploading" : button}</button>
      </div>
    </form>
  );
}

function Home({ overview, act }: { overview: Overview; act: Act }) {
  const { runs, questions, team, availability } = overview;
  return (
    <main className="home">
      <h1>What should we build?</h1>
      <Composer label="What should we build?" placeholder="Describe an app, a game, a tool, a script. Rough ideas are fine." button="Build it" rows={3} takesFiles send={(prompt, files) => act("runs", message(prompt, files))}>
        <Presence value={availability} act={act} />
      </Composer>
      {runs.length > 0 && (
        <nav aria-label="Your projects">
          {runs.map((job) => <JobCard key={job.run.id} job={job} asking={questions.some((q) => q.runId === job.run.id)} />)}
        </nav>
      )}
      <Workshop team={team} seats={new Map()} workers={[]} stage={null} away={availability === "away"} watching={null} watch={() => undefined} questions={new Map()} answer={() => undefined} />
    </main>
  );
}

function JobCard({ job: { run, working }, asking }: { job: Job; asking: boolean }) {
  const state = run.stage === "done" ? "Finished" : !working ? "Stopped" : asking ? "Needs you" : stageNames[run.stage];
  return (
    <a href={`#${encodeURIComponent(run.id)}`} className="card">
      <strong>{run.brief?.name ?? run.prompt}</strong>
      <span className={working && asking ? "needs" : undefined}>{state}</span>
      <progress max={stages.length - 1} value={stages.indexOf(run.stage)} aria-label="Progress" />
    </a>
  );
}

function JobPage({ job, overview, act }: { job: Job; overview: Overview; act: Act }) {
  const { run, working } = job;
  const events = useEvents(run.id);
  const [cursor, setCursor] = useState<number | null>(null);
  const [watching, setWatching] = useState<string | null>(null);
  const [tab, setTab] = useState<"tasks" | "activity" | "results">("tasks");
  const [answering, setAnswering] = useState<number | null>(null);
  const live = cursor === null;
  const questions = working ? overview.questions.filter((q) => q.runId === run.id) : [];
  const answered = questions.find((q) => q.id === answering);
  const shown = useMemo(() => (live ? events : events.slice(0, cursor)), [events, cursor, live]);
  const board = useMemo(() => readBoard(shown, run.tasks), [shown, run.tasks]);
  const workers = live && !working ? [] : board.workers;
  const asking = questionsBySeat(live ? questions : [], workers, run.tasks, overview.team.map((person) => person.id));
  const seats = useMemo(() => readBoard(events, []).seats, [events]);
  const watch = (role: string | null) => {
    setWatching(role);
    if (role) setTab("activity");
  };
  const tabs = [
    { id: "tasks" as const, name: "Tasks" },
    { id: "activity" as const, name: watching ? `${watching}'s activity` : "Activity" },
    ...(board.results.length ? [{ id: "results" as const, name: "Test results" }] : []),
  ];
  return (
    <div className="job">
      <Chat job={job} events={events} questions={questions} availability={overview.availability} act={act} />
      <main className={overview.availability === "away" ? "floor away" : "floor"}>
        <Progress stage={live ? run.stage : board.stage} />
        <Workshop team={overview.team} seats={seats} workers={workers} stage={live ? run.stage : board.stage} away={overview.availability === "away"} watching={watching} watch={watch} questions={asking} answer={(question) => setAnswering(question.id)} />
        {answered && <QuestionDialog key={answered.id} speaker={[...asking].find(([, waiting]) => waiting.includes(answered))?.[0].split("#")[0] ?? "team"} question={answered} act={act} close={() => setAnswering(null)} />}
        <Replay events={events} cursor={cursor} move={setCursor} />
        <section className="details">
          <div className="tabs" role="tablist">
            {tabs.map(({ id, name }) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{name}</button>)}
          </div>
          {tab === "tasks" && <Tasks runId={run.id} strips={board.strips} />}
          {tab === "activity" && <Activity events={shown} role={watching} showAll={() => setWatching(null)} />}
          {tab === "results" && <Results results={board.results} />}
        </section>
      </main>
    </div>
  );
}

function Progress({ stage }: { stage: Stage }) {
  const position = stages.indexOf(stage);
  return (
    <ol className="progress">
      {stages.filter((s) => s !== "publish" || stage === "publish").map((s) => {
        const place = stages.indexOf(s);
        return <li key={s} className={place < position || stage === "done" ? "past" : undefined} aria-current={place === position ? "step" : undefined}>{stageNames[s]}</li>;
      })}
    </ol>
  );
}

const milestones: Partial<Record<Stage, string>> = {
  design: "The brief is written. The architect is drawing up a plan.",
  build: "The builders are on it.",
  verify: "Everything is built. The testers are trying it out.",
  done: "All finished.",
};

function Chat({ job, events, questions, availability, act }: { job: Job; events: Event[]; questions: Question[]; availability: Availability; act: Act }) {
  const { run, working } = job;
  const end = useRef<HTMLDivElement>(null);
  const answers = useMemo(() => new Map(events.flatMap((e) => (e.type === "question.answered" ? [[e.question, e] as const] : []))), [events]);
  const open = questions[0];
  const clock = useNow(working);
  const paused = events.findLast((e) => e.type === "run.paused");
  const messages = events.flatMap((event): ReactNode[] => {
    switch (event.type) {
      case "question.asked": {
        const reply = answers.get(event.question);
        if (!reply) return [];
        return [
          <Message key={event.id} from={event.agent}><LongText text={event.text} /></Message>,
          <Message key={reply.id} from={reply.by === "client" ? "you" : event.agent}>{reply.by === "client" ? <Said runId={run.id} text={reply.answer} /> : "You were away, so I went with my own recommendation."}</Message>,
        ];
      }
      case "client.said":
        return [<Message key={event.id} from="you"><Said runId={run.id} text={event.text} /></Message>];
      case "stage":
        if (event.stage === "intake" && events.some((e) => e.type === "task.finished" && e.id < event.id)) return [<p key={event.id} className="milestone">The lead is going over your feedback.</p>];
        return milestones[event.stage] ? [<p key={event.id} className="milestone">{milestones[event.stage]}</p>] : [];
      default:
        return [];
    }
  });
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages.length, open?.id]);

  const finished = !working && run.stage === "done";
  const send = (text: string, files: File[]) => act(open ? `questions/${open.id}` : `runs/${run.id}/${finished ? "feedback" : "notes"}`, message(text, files));
  const mentioned = new Set(events.flatMap((e) => (e.type === "client.said" ? attachedTo(e.text).names : e.type === "question.answered" ? attachedTo(e.answer).names : [])));
  return (
    <section className="chat" aria-label="Conversation with the team">
      <header>
        <a href="#">All projects</a>
        <h1>{run.brief?.name ?? "New project"}</h1>
      </header>
      <div className="messages" aria-live="polite">
        <Message from="you">{run.prompt}</Message>
        <Attachments runId={run.id} names={job.attachments.filter((name) => !mentioned.has(name))} />
        {messages}
        {open && (
          <Message from={open.agent} asking>
            <LongText text={open.text} />
            <Options question={open} act={act} />
          </Message>
        )}
        {!working && run.stage !== "done" && <p className="milestone">Stopped{paused?.type === "run.paused" ? `: ${paused.reason}` : ""}</p>}
        <div ref={end} />
      </div>
      <footer>
        {working && (
          <p className="status">
            <span>{open ? (questions.length > 1 ? `${questions.length} questions for you` : "Waiting for you") : `Working for ${duration((clock - Date.parse(events.findLast((e) => e.type === "stage")?.at ?? new Date(clock).toISOString())) / 1000)}`}</span>
            <button onClick={() => act(`runs/${run.id}/stop`)}>Stop work</button>
          </p>
        )}
        {!working && run.stage !== "done" && <button className="primary wide" onClick={() => act(`runs/${run.id}/resume`)}>Resume work</button>}
        {(finished || (working && open?.agent !== "engine")) && (
          <Composer
            key={open?.id ?? run.stage}
            label={open ? `Reply to ${open.agent.split(":")[0]}` : finished ? "What should change?" : "Message the team"}
            placeholder={open ? replyHint(open) : finished ? "Tried it? Tell the team what to fix, change or add." : "Tell the team something. They'll see it on their next assignment."}
            button="Send"
            rows={2}
            takesFiles
            send={send}
          />
        )}
        <Presence value={availability} act={act} />
      </footer>
    </section>
  );
}

const replyHint = (question: Question) => (question.kind === "question" ? "Or answer in your own words" : "Or say what to change");

function Options({ question, act }: { question: Question; act: Act }) {
  return (
    <div className="options">
      {question.options.map((option, i) => (
        <button key={option} className={i === 0 ? "primary" : undefined} onClick={() => act(`questions/${question.id}`, { text: option })}>{option}</button>
      ))}
    </div>
  );
}

function QuestionDialog({ speaker, question, act, close }: { speaker: string; question: Question; act: Act; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog ref={dialog} className="question" aria-labelledby="speaker" onClose={close} onClick={(event) => event.target === dialog.current && dialog.current?.close()}>
      <div className="sheet">
        <button onClick={() => dialog.current?.close()}>Later</button>
        <h2 id="speaker">{speaker}</h2>
        <div className="prose"><Markdown>{question.text}</Markdown></div>
        <Options question={question} act={act} />
        {question.agent !== "engine" && (
          <Composer label="Your answer" placeholder={replyHint(question)} button="Send" rows={2} takesFiles send={(text, files) => act(`questions/${question.id}`, message(text, files))} />
        )}
      </div>
    </dialog>
  );
}

function attachedTo(text: string): { said: string; names: string[] } {
  const [, said = text, names = ""] = text.match(/^([\s\S]*)\n\nAttached: ([\w., ]+)$/) ?? [];
  return { said, names: names.split(", ").filter(Boolean) };
}

function Said({ runId, text }: { runId: string; text: string }) {
  const { said, names } = attachedTo(text);
  return (
    <>
      {said}
      <Attachments runId={runId} names={names} />
    </>
  );
}

function Attachments({ runId, names }: { runId: string; names: string[] }) {
  return names.map((name) => {
    const source = `/api/runs/${runId}/attachments/${name}`;
    return /\.(mp4|mov|webm)$/.test(name) ? <video key={name} className="reference" src={source} controls muted /> : <img key={name} className="reference" src={source} alt="Picture you attached" />;
  });
}

function Message({ from, asking = false, children }: { from: string; asking?: boolean; children: ReactNode }) {
  const mine = from === "you";
  return (
    <article className={`message${mine ? " mine" : ""}${asking ? " asking" : ""}`}>
      {!mine && <h2>{from === "engine" ? "Foundry" : from.split(":")[0]}</h2>}
      <div>{children}</div>
    </article>
  );
}

function LongText({ text }: { text: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const body = <div className="prose"><Markdown>{text}</Markdown></div>;
  if (text.length < 1400) return body;
  return (
    <>
      <div className="excerpt">{body}</div>
      <button onClick={() => dialog.current?.showModal()}>Read all of it</button>
      <Sheet dialog={dialog}>{body}</Sheet>
    </>
  );
}

function Sheet({ dialog, children }: { dialog: React.RefObject<HTMLDialogElement | null>; children: ReactNode }) {
  return (
    <dialog ref={dialog} onClick={(event) => event.target === dialog.current && dialog.current?.close()}>
      <div className="sheet">
        <button onClick={() => dialog.current?.close()}>Close</button>
        {children}
      </div>
    </dialog>
  );
}

const bayNames = { queued: "Up next", building: "Being built", review: "In review", merged: "Finished" };

function Tasks({ runId, strips }: { runId: string; strips: Strip[] }) {
  if (strips.length === 0) return <p className="quiet">The architect hasn't split up the work yet.</p>;
  return <ul className="tasks">{strips.map((strip) => <TaskRow key={strip.task.id} runId={runId} strip={strip} />)}</ul>;
}

function TaskRow({ runId, strip: { task, bay, round } }: { runId: string; strip: Strip }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [diff, setDiff] = useState("");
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
    <li>
      <span className={`bay ${bay}`}>{bayNames[bay]}</span>
      <strong>{task.title}</strong>
      <span className="quiet">{task.role}{round > 1 ? `, round ${round}` : ""}</span>
      <button onClick={open}>See the code</button>
      <Sheet dialog={dialog}>
        <h2>{task.title}</h2>
        <pre>
          {diff.split("\n").map((line, i) => (
            <span key={i} className={/^\+(?!\+\+)/.test(line) ? "added" : /^-(?!--)/.test(line) ? "removed" : undefined}>{line}{"\n"}</span>
          ))}
        </pre>
      </Sheet>
    </li>
  );
}

function Activity({ events, role, showAll }: { events: Event[]; role: string | null; showAll: () => void }) {
  const lines = useMemo(
    () =>
      events
        .filter((event) => !role || event.agent.split(":")[0] === role)
        .flatMap((event) => {
          const text = headline(event);
          return text ? [{ event, text }] : [];
        })
        .slice(-200)
        .reverse(),
    [events, role],
  );
  return (
    <>
      {role && <button onClick={showAll}>Show everyone</button>}
      {lines.length === 0 && <p className="quiet">Nothing yet.</p>}
      <ol className="activity">
        {lines.map(({ event, text }) => (
          <li key={event.id} className={event.type === "agent.used" ? "tool" : undefined}>
            <time>{new Date(event.at).toLocaleTimeString([], { hour12: false })}</time>
            <b>{event.agent.split(":")[0]}</b>
            <p>{text.length > 600 ? `${text.slice(0, 600)}…` : text}</p>
          </li>
        ))}
      </ol>
    </>
  );
}

function Results({ results }: { results: Board["results"] }) {
  return results.map((result) => (
    <article key={result.tester} className="result">
      <h2>{result.tester.replace(":", ": ").replaceAll("-", " ")}</h2>
      <div className="prose"><Markdown>{result.summary}</Markdown></div>
      <ul>
        {result.findings.map((finding) => <li key={finding.title}><b className={finding.severity}>{finding.severity === "blocking" ? "Must fix" : "Minor"}</b> {finding.title}</li>)}
      </ul>
    </article>
  ));
}

function Replay({ events, cursor, move }: { events: Event[]; cursor: number | null; move: (cursor: number | null) => void }) {
  const [playing, setPlaying] = useState(false);
  const total = events.length;
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      const next = (cursor ?? 0) + 1;
      if (next < total) return move(next);
      setPlaying(false);
      move(null);
    }, 120);
    return () => clearTimeout(timer);
  }, [playing, cursor, total, move]);
  if (total < 2) return null;
  const at = events[(cursor ?? total) - 1]?.at;
  const seek = (value: number) => {
    setPlaying(false);
    move(value === total ? null : value);
  };
  return (
    <div className="replay">
      <button onClick={() => setPlaying(!playing)}>{playing ? "Pause" : "Replay"}</button>
      <input type="range" min={1} max={total} value={cursor ?? total} aria-label="Moment in the project" aria-valuetext={at && new Date(at).toLocaleTimeString()} onChange={(e) => seek(Number(e.target.value))} />
      <span>{cursor === null ? "Now" : at && new Date(at).toLocaleTimeString()}</span>
      {cursor !== null && <button onClick={() => seek(total)}>Back to now</button>}
    </div>
  );
}
