import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "./config.ts";

export type Outcome = { code: number; output: string };

export function execute(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], timeout: config.commandTimeoutMs, killSignal: "SIGKILL" });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const output = Buffer.concat(chunks).toString();
      resolve({ code: code ?? 1, output: signal ? `${output}\nkilled by ${signal}` : output });
    });
  });
}

export function toolEnvironment(runDir: string): Record<string, string> {
  const cache = join(runDir, "cache");
  return {
    PATH: "/usr/local/bin:/usr/bin:/usr/local/sbin:/usr/sbin",
    LANG: "C.UTF-8",
    CI: "1",
    XDG_CACHE_HOME: cache,
    npm_config_cache: join(cache, "npm"),
    npm_config_update_notifier: "false",
    PIP_CACHE_DIR: join(cache, "pip"),
    UV_CACHE_DIR: join(cache, "uv"),
    CARGO_HOME: join(cache, "cargo"),
    GOPATH: join(cache, "go"),
    GOCACHE: join(cache, "go-build"),
    PLAYWRIGHT_BROWSERS_PATH: config.browsers,
  };
}

export function sandboxed(command: string, where: { runDir: string; cwd: string; network: boolean }): Promise<Outcome> {
  const { runDir, cwd, network } = where;
  const environment = Object.entries({ ...toolEnvironment(runDir), HOME: homedir() }).flatMap(([key, value]) => ["--setenv", key, value]);
  const resolver = "/run/systemd/resolve";
  return execute("bwrap", [
    ...["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"],
    ...["--tmpfs", "/tmp", "--tmpfs", "/run", "--tmpfs", homedir()],
    ...(network && existsSync(resolver) ? ["--ro-bind", resolver, resolver] : []),
    ...(existsSync(config.browsers) ? ["--ro-bind", config.browsers, config.browsers] : []),
    ...["--bind", runDir, runDir],
    ...["--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session"],
    ...(network ? [] : ["--unshare-net"]),
    ...["--clearenv", ...environment, "--chdir", cwd],
    ...["bash", "-c", command],
  ]);
}
