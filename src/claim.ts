import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isClaimed(runDir: string): boolean {
  try {
    return isAlive(Number(readFileSync(join(runDir, "worker.pid"), "utf8")));
  } catch {
    return false;
  }
}

export function claim(runDir: string): () => void {
  mkdirSync(runDir, { recursive: true });
  const file = join(runDir, "worker.pid");
  if (isClaimed(runDir)) throw new Error("This run is already being worked on");
  rmSync(file, { force: true });
  writeFileSync(file, String(process.pid), { flag: "wx" });
  return () => rmSync(file, { force: true });
}
