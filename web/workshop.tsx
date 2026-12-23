import type { ReactNode } from "react";
import type { Question, Stage } from "../src/domain.ts";
import type { Overview } from "../src/server.ts";
import { activity, spoken, stages, type Worker } from "./board.ts";

type Teammate = Overview["team"][number];
type Point = [x: number, y: number, z: number];
type Station = { person: Teammate; x: number; y: number; look: (typeof looks)[number] };

const unit = 34;
const floor = { width: 21.5, depth: 10.4 };
const margin = { left: 12, top: 92, right: 12, bottom: 34 };
const view = {
  width: (floor.width + floor.depth) * 0.866 * unit + margin.left + margin.right,
  height: (floor.width + floor.depth) * 0.5 * unit + margin.top + margin.bottom,
};
const looks = [
  { shirt: "#ff5a2c", hair: "#2d1e1a", skin: "#e8b48c" },
  { shirt: "#7a4fd0", hair: "#c9702f", skin: "#f3cdb0" },
  { shirt: "#1f9d74", hair: "#17171f", skin: "#8a5a3c" },
  { shirt: "#e23d6d", hair: "#e8c15a", skin: "#f3cdb0" },
  { shirt: "#2878e0", hair: "#4a2c20", skin: "#c98d62" },
  { shirt: "#f0a81c", hair: "#17171f", skin: "#e8b48c" },
  { shirt: "#12a5b5", hair: "#8a8f9c", skin: "#6d4530" },
  { shirt: "#c2452d", hair: "#2d1e1a", skin: "#f3cdb0" },
];
const zones = [
  { name: "Planning", x: 0.5, width: 4.2, color: "#ffd35c" },
  { name: "Workshop", x: 5.3, width: 9.2, color: "#8fd0f5" },
  { name: "Test lab", x: 15.1, width: 5.9, color: "#9fe0b4" },
];

function project([x, y, z]: Point): [number, number] {
  return [(x - y + floor.depth) * 0.866 * unit + margin.left, (x + y) * 0.5 * unit - z * unit + margin.top];
}

const points = (...corners: Point[]) => corners.map((corner) => project(corner).map((n) => n.toFixed(1)).join(",")).join(" ");

function shade(hex: string, amount: number): string {
  const channels = [1, 3, 5].map((i) => Math.min(255, Math.round(parseInt(hex.slice(i, i + 2), 16) * amount)));
  return `rgb(${channels.join(" ")})`;
}

function Box({ at: [x, y, z], size: [w, d, h], color }: { at: Point; size: Point; color: string }) {
  const [X, Y, Z] = [x + w, y + d, z + h];
  return (
    <>
      <polygon points={points([x, y, Z], [X, y, Z], [X, Y, Z], [x, Y, Z])} fill={color} />
      <polygon points={points([x, Y, Z], [X, Y, Z], [X, Y, z], [x, Y, z])} fill={shade(color, 0.86)} />
      <polygon points={points([X, y, Z], [X, Y, Z], [X, Y, z], [X, y, z])} fill={shade(color, 0.7)} />
    </>
  );
}

function FrontText({ at, size, color, children }: { at: Point; size: number; color: string; children: ReactNode }) {
  const [x, y] = project(at);
  return <text transform={`matrix(0.866 0.5 0 1 ${x} ${y})`} fontSize={size} fill={color} fontWeight="700">{children}</text>;
}

function arrange(team: Teammate[]): Station[] {
  const planners = team.filter((p) => p.kind === "lead" || p.kind === "architect").sort((a) => (a.kind === "lead" ? -1 : 1));
  const builders = team.filter((p) => p.kind === "builder");
  const verifiers = team.filter((p) => p.kind === "verifier").sort((a) => (a.id === "reviewer" ? -1 : 1));
  const seat = (people: Teammate[], x: number, columns: number) =>
    people.map((person, i) => ({ person, x: x + (i % columns) * 2.95, y: 0.7 + Math.floor(i / columns) * 3.7 }));
  return [...seat(planners, 1.4, 1), ...seat(builders, 5.8, 3), ...seat(verifiers, 15.5, 2)]
    .map((spot, i) => ({ ...spot, look: looks[i % looks.length]! }))
    .sort((a, b) => a.x + a.y - b.x - b.y);
}

function Bench({ station, worker, question, watched, choose }: { station: Station; worker: Worker | null; question: Question | null; watched: boolean; choose: () => void }) {
  const { person, x, y, look } = station;
  const asks = question !== null || worker?.waiting === true;
  const busy = worker !== null && !asks;
  const state = asks ? "asking" : busy ? "busy" : "idle";
  const px = x + 0.75;
  return (
    <g
      className={`bench ${state}`}
      role="button"
      tabIndex={0}
      aria-pressed={watched}
      aria-label={`${person.title}, ${asks ? "has a question for you" : worker ? activity(worker.doing) : "idle"}`}
      onClick={choose}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        choose();
      }}
    >
      <title>{`${person.title}: ${person.hireFor}`}</title>
      <polygon className="pad" points={points([x - 0.25, y - 0.2, 0.01], [x + 2.45, y - 0.2, 0.01], [x + 2.45, y + 2.55, 0.01], [x - 0.25, y + 2.55, 0.01])} />
      <g className="person">
        <Box at={[px, y + 0.35, 0]} size={[0.7, 0.45, 0.55]} color="#34406b" />
        <Box at={[px - 0.05, y + 0.3, 0.55]} size={[0.8, 0.5, 0.75]} color={look.shirt} />
        <g className="arm left"><Box at={[px - 0.25, y + 0.4, 0.8]} size={[0.2, 0.6, 0.22]} color={look.shirt} /></g>
        <Box at={[px + 0.05, y + 0.3, 1.3]} size={[0.6, 0.5, 0.6]} color={look.skin} />
        <Box at={[px, y + 0.22, 1.72]} size={[0.7, 0.55, 0.28]} color={look.hair} />
        <g className="eyes">
          <polygon points={points([px + 0.17, y + 0.8, 1.6], [px + 0.26, y + 0.8, 1.6], [px + 0.26, y + 0.8, 1.45], [px + 0.17, y + 0.8, 1.45])} fill="#1b2142" />
          <polygon points={points([px + 0.45, y + 0.8, 1.6], [px + 0.54, y + 0.8, 1.6], [px + 0.54, y + 0.8, 1.45], [px + 0.45, y + 0.8, 1.45])} fill="#1b2142" />
        </g>
        <g className="arm right">
          <Box at={state === "asking" ? [px + 0.75, y + 0.45, 1.2] : [px + 0.75, y + 0.4, 0.8]} size={state === "asking" ? [0.2, 0.22, 1] : [0.2, 0.6, 0.22]} color={look.shirt} />
        </g>
      </g>
      <Box at={[x, y + 1.25, 0]} size={[2.2, 0.95, 0.72]} color="#fff4de" />
      <Box at={[x - 0.06, y + 1.2, 0.72]} size={[2.32, 1.05, 0.1]} color="#e9a765" />
      <Box at={[x + 0.7, y + 1.5, 0.82]} size={[0.85, 0.08, 0.52]} color={busy ? "#fff2a8" : "#4b5788"} />
      <Box at={[x + 1.85, y + 1.6, 0.82]} size={[0.18, 0.18, 0.24]} color={look.shirt} />
      <FrontText at={[x + 0.14, y + 2.2, 0.25]} size={13} color="#1b2142">{person.id}</FrontText>
      {busy && <polygon className="glow" points={points([x + 0.2, y + 1.25, 0.83], [x + 2, y + 1.25, 0.83], [x + 2, y + 1.5, 0.83], [x + 0.2, y + 1.5, 0.83])} />}
    </g>
  );
}

function Product({ stage }: { stage: Stage }) {
  const step = stages.indexOf(stage);
  const position = { intake: 1.3, design: 3, approval: 4.4, build: 9.4, verify: 16.6, acceptance: 19, publish: 19.6, done: 19.6 }[stage];
  const [dx, dy] = [position * 0.866 * unit, position * 0.5 * unit];
  const y = 8.75;
  return (
    <g className="product" style={{ transform: `translate(${dx}px, ${dy}px)` }}>
      {step <= 2 && <Box at={[0, y, 0.6]} size={[0.95, 0.75, 0.08]} color="#4f8df0" />}
      {step === 3 && (
        <>
          <Box at={[0, y, 0.6]} size={[0.95, 0.75, 0.3]} color="#ffc93c" />
          <Box at={[0.1, y + 0.05, 0.9]} size={[0.35, 0.6, 0.35]} color="#ff5a2c" />
        </>
      )}
      {step >= 4 && (
        <>
          <Box at={[0, y, 0.6]} size={[0.95, 0.75, 0.8]} color="#ffc93c" />
          <Box at={[0.37, y - 0.01, 0.6]} size={[0.22, 0.78, 0.83]} color={step >= 5 ? "#ff5a2c" : "#f0a81c"} />
        </>
      )}
    </g>
  );
}

export function Workshop({ team, workers, stage, away, watching, watch, questions, answer }: { team: Teammate[]; workers: Worker[]; stage: Stage | null; away: boolean; watching: string | null; watch: (role: string | null) => void; questions: Map<string, Question>; answer: (question: Question) => void }) {
  const stations = arrange(team);
  const workerAt = (id: string) => workers.filter((w) => w.role === id).sort((a, b) => Number(b.waiting) - Number(a.waiting))[0] ?? null;
  const { width, depth } = floor;
  return (
    <div className={`workshop${away ? " away" : ""}`} style={{ aspectRatio: `${view.width} / ${view.height}` }}>
      <svg viewBox={`0 0 ${view.width} ${view.height}`} role="group" aria-label="The workshop">
        <Box at={[0, 0, -0.5]} size={[width, depth, 0.5]} color="#fbe7c6" />
        {zones.map((zone) => (
          <g key={zone.name}>
            <polygon points={points([zone.x, 0.3, 0], [zone.x + zone.width, 0.3, 0], [zone.x + zone.width, 8, 0], [zone.x, 8, 0])} fill={zone.color} />
            <FrontText at={[zone.x + 0.1, depth, -0.12]} size={14} color="#7a5a34">{zone.name}</FrontText>
          </g>
        ))}
        {stations.map((station) => (
          <Bench
            key={station.person.id}
            station={station}
            worker={workerAt(station.person.id)}
            watched={watching === station.person.id}
            question={questions.get(station.person.id) ?? null}
            choose={() => {
              const question = questions.get(station.person.id);
              if (question) answer(question);
              else watch(watching === station.person.id ? null : station.person.id);
            }}
          />
        ))}
        <Box at={[0.5, 8.6, 0]} size={[width - 1, 1.05, 0.5]} color="#5c6796" />
        <polygon className="belt" points={points([0.5, 8.7, 0.51], [width - 0.5, 8.7, 0.51], [width - 0.5, 9.55, 0.51], [0.5, 9.55, 0.51])} />
        <line className={`tread${workers.length ? " moving" : ""}`} x1={project([0.5, 9.1, 0.52])[0]} y1={project([0.5, 9.1, 0.52])[1]} x2={project([width - 0.5, 9.1, 0.52])[0]} y2={project([width - 0.5, 9.1, 0.52])[1]} />
        {stage && <Product stage={stage} />}
      </svg>
      {stations.map(({ person, x, y }) => {
        const worker = workerAt(person.id);
        const question = questions.get(person.id);
        if (!worker && !question) return null;
        const [left, top] = project([x + 1.1, y + 0.4, 2.15]);
        const place = { left: `${(left / view.width) * 100}%`, top: `${(top / view.height) * 100}%` };
        if (question)
          return (
            <button key={person.id} className="bubble asking" style={place} onClick={() => answer(question)}>
              <span>{spoken(question)}</span>
              <u>Answer</u>
            </button>
          );
        return worker && <p key={person.id} className={`bubble${worker.waiting ? " asking" : ""}`} style={place}>{worker.waiting ? "I have a question" : activity(worker.doing)}</p>;
      })}
    </div>
  );
}
