import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import { execute } from "./shell.ts";

const dependencyFolders = ["node_modules/", ".venv/", "__pycache__/", "target/"];

const pictureTypes: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export class Repo {
  readonly runDir: string;
  readonly path: string;
  #merging: Promise<unknown> = Promise.resolve();

  constructor(runId: string) {
    this.runDir = join(config.home, runId);
    this.path = join(this.runDir, "repo");
  }

  get evidence(): string {
    return join(this.runDir, "evidence");
  }

  get pictures(): string[] {
    const folder = join(this.runDir, "pictures");
    return existsSync(folder) ? readdirSync(folder).sort().map((name) => join(folder, name)) : [];
  }

  addPictures(dataUrls: string[]): void {
    const folder = join(this.runDir, "pictures");
    const files = dataUrls.map((url, i) => {
      const [, type = "", data = ""] = url.match(/^data:([a-z/]+);base64,([A-Za-z0-9+/=]+)$/) ?? [];
      const extension = pictureTypes[type];
      if (!extension) throw new Error("Pictures must be PNG, JPEG or WebP");
      return { path: join(folder, `${i + 1}.${extension}`), content: Buffer.from(data, "base64") };
    });
    if (files.length) mkdirSync(folder, { recursive: true });
    for (const { path, content } of files) writeFileSync(path, content);
  }

  async #git(where: { gitDir: string; tree: string }, ...args: string[]): Promise<string> {
    const { code, output } = await execute(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", `--git-dir=${where.gitDir}`, `--work-tree=${where.tree}`, ...args],
      { cwd: where.tree },
    );
    if (code !== 0) throw new Error(`git ${args.join(" ")}: ${output}`);
    return output.trim();
  }

  #main = () => ({ gitDir: join(this.path, ".git"), tree: this.path });

  #tree = (name: string) => ({ gitDir: join(this.path, ".git", "worktrees", name), tree: this.treePath(name) });

  treePath(name: string): string {
    return join(this.runDir, "trees", name);
  }

  async init(): Promise<void> {
    for (const dir of [this.path, this.evidence, join(this.runDir, "cache")]) mkdirSync(dir, { recursive: true });
    if (!existsSync(join(this.path, ".git"))) {
      await this.#git(this.#main(), "init", "-b", "main");
      appendFileSync(join(this.path, ".git", "info", "exclude"), `${dependencyFolders.join("\n")}\n`);
    }
    const started = await this.#git(this.#main(), "rev-parse", "--verify", "HEAD").then(() => true, () => false);
    if (!started) await this.#git(this.#main(), "commit", "--allow-empty", "-m", "Start project");
  }

  async openTree(name: string, from = "main"): Promise<string> {
    await this.closeTree(name);
    await this.#git(this.#main(), "worktree", "add", "--force", "--detach", this.treePath(name), from);
    return this.treePath(name);
  }

  async closeTree(name: string): Promise<void> {
    rmSync(this.treePath(name), { recursive: true, force: true });
    await this.#git(this.#main(), "worktree", "prune");
  }

  async commit(name: string, message: string): Promise<string> {
    const tree = this.#tree(name);
    await this.#git(tree, "add", "--all");
    const dirty = await this.#git(tree, "status", "--porcelain", "--untracked-files=no");
    if (dirty) await this.#git(tree, "commit", "-m", message);
    return this.#git(tree, "rev-parse", "HEAD");
  }

  async changedFiles(name: string): Promise<string[]> {
    const tree = this.#tree(name);
    await this.#git(tree, "add", "--all", "--intent-to-add");
    const base = await this.#git(tree, "merge-base", "main", "HEAD");
    return (await this.#git(tree, "diff", "--name-only", "--diff-filter=d", base)).split("\n").filter(Boolean);
  }

  async files(): Promise<string[]> {
    return (await this.#git(this.#main(), "ls-files")).split("\n").filter(Boolean);
  }

  async taskDiff(task: string): Promise<string> {
    const where = this.#main();
    const merges = await this.#git(where, "log", "--format=%H", "--fixed-strings", `--grep=Merge ${task}`, "main");
    const merge = merges.split("\n")[0];
    if (merge) return this.#git(where, "diff", `${merge}^1`, merge);
    if (!existsSync(this.treePath(task))) return "";
    return this.#git(this.#tree(task), "diff", await this.#git(this.#tree(task), "merge-base", "main", "HEAD"));
  }

  merge(commit: string, message: string): Promise<{ merged: boolean }> {
    const attempt = this.#merging.then(async () => {
      try {
        await this.#git(this.#main(), "merge", "--no-ff", "-m", message, commit);
        return { merged: true };
      } catch (error) {
        if (!(await this.#git(this.#main(), "diff", "--name-only", "--diff-filter=U"))) throw error;
        await this.#git(this.#main(), "merge", "--abort");
        return { merged: false };
      }
    });
    this.#merging = attempt.catch(() => undefined);
    return attempt;
  }

  async publish(name: string): Promise<string> {
    const { code, output } = await execute("gh", ["repo", "create", name, "--private", "--source", this.path, "--push"]);
    if (code !== 0) throw new Error(`Could not publish: ${output}`);
    return output.trim();
  }
}
