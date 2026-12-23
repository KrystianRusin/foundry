import { randomUUID } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import type { Readable } from "node:stream";
import { basename, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { config } from "./config.ts";
import { sandboxed } from "./shell.ts";

const extensions: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
};
export const attachmentTypes = Object.fromEntries(Object.entries(extensions).map(([type, extension]) => [extension, type]));

const uploads = join(config.home, "uploads");
const folder = (runDir: string) => join(runDir, "attachments");
const isVideo = (name: string) => attachmentTypes[extname(name)]?.startsWith("video/") === true;
const framesPerSheet = 4;

export async function receive(type: string, content: Readable): Promise<string> {
  const extension = extensions[type];
  if (!extension) throw new Error("Attach PNG, JPEG or WebP pictures, or MP4, MOV or WebM videos");
  mkdirSync(uploads, { recursive: true });
  const name = `${randomUUID()}${extension}`;
  let size = 0;
  const limited = async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > config.attachmentLimitBytes) throw new Error(`Attachments can be up to ${config.attachmentLimitBytes / 1024 ** 2} MB each`);
      yield chunk;
    }
  };
  try {
    await pipeline(content, limited, createWriteStream(join(uploads, name)));
  } catch (error) {
    rmSync(join(uploads, name), { force: true });
    throw error;
  }
  return name;
}

async function extractFrames(runDir: string, name: string): Promise<void> {
  const cwd = folder(runDir);
  const run = (command: string) => sandboxed(command, { runDir, cwd, network: false });
  const probe = await run(`ffprobe -v error -show_entries format=duration -of csv=p=0 ${name}`);
  const seconds = Number(probe.output.trim());
  if (probe.code !== 0 || !(seconds > 0)) throw new Error("That video could not be read. Try an MP4 recording instead.");
  const frames = Math.min(32, Math.max(framesPerSheet, Math.ceil(seconds * 2)));
  const sheets = `${basename(name, extname(name))}-frames`;
  mkdirSync(join(cwd, sheets));
  const filter = `fps=${frames / seconds},scale=480:640:force_original_aspect_ratio=decrease,tile=${framesPerSheet}x1`;
  const { code, output } = await run(`ffmpeg -v error -i ${name} -vf "${filter}" -q:v 3 ${sheets}/%02d.jpg`);
  const made = readdirSync(join(cwd, sheets)).sort();
  if (code !== 0 || made.length === 0) throw new Error(`That video could not be decoded. Try converting it to H.264 MP4 or WebM. ${output.slice(-200)}`);
  const span = (seconds / frames) * framesPerSheet;
  made.forEach((sheet, i) => {
    const times = `from-${(i * span).toFixed(1)}s-to-${Math.min(seconds, (i + 1) * span).toFixed(1)}s`;
    renameSync(join(cwd, sheets, sheet), join(cwd, sheets, `${sheet.slice(0, 2)}-${times}.jpg`));
  });
}

export async function attach(runDir: string, names: string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const available = existsSync(uploads) ? readdirSync(uploads) : [];
  if (names.some((name) => !available.includes(name))) throw new Error("An attachment is missing. Add it again.");
  mkdirSync(folder(runDir), { recursive: true });
  const before = readdirSync(folder(runDir));
  const last = Math.max(0, ...before.map((name) => Number.parseInt(name)));
  const added = names.map((name, i) => `${last + i + 1}${extname(name)}`);
  try {
    for (const [i, name] of names.entries()) {
      const kept = added[i]!;
      copyFileSync(join(uploads, name), join(folder(runDir), kept));
      if (isVideo(kept)) await extractFrames(runDir, kept);
    }
  } catch (error) {
    for (const name of readdirSync(folder(runDir))) if (!before.includes(name)) rmSync(join(folder(runDir), name), { recursive: true });
    throw error;
  }
  for (const name of names) rmSync(join(uploads, name));
  return added;
}

export function attachments(runDir: string): string[] {
  return existsSync(folder(runDir)) ? readdirSync(folder(runDir)).filter((name) => extname(name) in attachmentTypes).sort((a, b) => Number.parseInt(a) - Number.parseInt(b)) : [];
}

export function attachmentPath(runDir: string, name: string): string {
  if (!attachments(runDir).includes(name)) throw new Error("No such attachment");
  return join(folder(runDir), name);
}

export function describeAttachments(runDir: string): string[] {
  return attachments(runDir).map((name) => {
    if (!isVideo(name)) return `Picture: ${join(folder(runDir), name)}`;
    const sheets = join(folder(runDir), `${basename(name, extname(name))}-frames`);
    const files = readdirSync(sheets).sort().map((sheet) => `  ${join(sheets, sheet)}`);
    return `Video, shown as sheets of ${framesPerSheet} frames in order from left to right, without sound:\n${files.join("\n")}`;
  });
}
