import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { config } from "./config.ts";

const Header = z.object({
  title: z.string(),
  kind: z.enum(["lead", "architect", "builder", "verifier"]),
  hireFor: z.string(),
  model: z.enum(["opus", "sonnet", "haiku", "fable"]),
  effort: z.enum(["low", "medium", "high", "xhigh"]),
  pstack: z.array(z.string()),
});
export type Role = z.infer<typeof Header> & { id: string; instructions: string };

const read = (...path: string[]) => readFileSync(join(...path), "utf8");

function split(document: string): { header: unknown; body: string } {
  const [, header, body] = document.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
  if (header === undefined || body === undefined) throw new Error("Expected a frontmatter header");
  return { header: parse(header), body: body.trim() };
}

function load(): Map<string, Role> {
  const house = read(config.roster, "house-rules.md").trim();
  const files = readdirSync(config.roster).filter((file) => file.endsWith(".md") && file !== "house-rules.md");
  return new Map(
    files.map((file) => {
      const id = file.slice(0, -3);
      const { header, body } = split(read(config.roster, file));
      const role = Header.parse(header);
      const skills = role.pstack.map((name) => split(read(config.pstack, "skills", name, "SKILL.md")).body);
      const instructions = [`You are the ${role.title}.`, body, ...skills, house].join("\n\n");
      return [id, { ...role, id, instructions }];
    }),
  );
}

export const roster = load();

export function role(id: string): Role {
  const found = roster.get(id);
  if (!found) throw new Error(`Nobody on the roster is called ${id}`);
  return found;
}

export function hired(kind: Role["kind"]): Role[] {
  return [...roster.values()].filter((r) => r.kind === kind);
}
