import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createSdkMcpServer, query, tool, type HookCallback, type SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { config } from "./config.ts";
import type { Role } from "./roster.ts";
import { toolEnvironment } from "./shell.ts";
import type { Store } from "./store.ts";

export type Assignment<T> = {
  store: Store;
  runId: string;
  runDir: string;
  role: Role;
  label: string;
  cwd: string;
  prompt: string;
  output: z.ZodType<T>;
  resume: string | null;
  signal: AbortSignal;
  onSession?: (id: string) => void;
  ask: (question: string, options: string[]) => Promise<string>;
};

export class Unfinished extends Error {
  readonly sessionId: string | null;

  constructor(label: string, sessionId: string | null) {
    super(`${label} ended without a result`);
    this.sessionId = sessionId;
  }
}

export class LimitReached extends Error {
  readonly resetsAt: string | null;
  readonly sessionId: string | null;

  constructor(resetsAt: string | null, sessionId: string | null) {
    super("Claude subscription limit reached");
    this.resetsAt = resetsAt;
    this.sessionId = sessionId;
  }
}

export function mustStop(info: SDKRateLimitInfo): boolean {
  return info.status === "rejected" || info.isUsingOverage === true || info.overageInUse === true || info.rateLimitType === "overage";
}

function readLimit(info: SDKRateLimitInfo) {
  return {
    window: info.rateLimitType ?? "unknown",
    status: info.status,
    usedFraction: info.utilization ?? null,
    resetsAt: info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : null,
    paidUsage: info.isUsingOverage === true || info.overageInUse === true,
  };
}

const fileTools = ["Read", "Glob", "Grep"];
const toolsFor: Record<Role["kind"], string[]> = {
  lead: [...fileTools, "WebSearch", "WebFetch"],
  architect: [...fileTools, "Bash", "WebSearch", "WebFetch"],
  builder: [...fileTools, "Bash", "Edit", "Write"],
  verifier: [...fileTools, "Bash", "Write"],
};

function realLocation(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realLocation(parent), path.slice(parent.length));
}

export function isInside(path: string, roots: string[]): boolean {
  const target = realLocation(path);
  return roots.map(realLocation).some((root) => target === root || target.startsWith(root + sep));
}

function guardFiles(cwd: string, readable: string[], writable: string[]): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const { file_path, path } = input.tool_input as { file_path?: string; path?: string };
    const target = resolve(cwd, file_path ?? path ?? ".");
    const roots = ["Edit", "Write"].includes(input.tool_name) ? writable : readable;
    if (isInside(target, roots)) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${target} is outside your workspace`,
      },
    };
  };
}

function clientDesk(ask: Assignment<unknown>["ask"]) {
  return createSdkMcpServer({
    name: "client",
    tools: [
      tool(
        "ask_client",
        "Ask the client something and wait for the reply. Use it whenever the answer would change what they get.",
        {
          question: z.string().describe("plain language, with any context the client needs to answer"),
          options: z.array(z.string()).describe("suggested answers, your recommendation first; may be empty"),
        },
        async ({ question, options }) => ({
          content: [{ type: "text", text: await ask(question, options) }],
        }),
        { alwaysLoad: true, annotations: { readOnlyHint: true } },
      ),
    ],
  });
}

function describe(input: unknown): string {
  const fields = input as Record<string, unknown>;
  const main = fields.command ?? fields.file_path ?? fields.pattern ?? fields.query ?? fields.url ?? fields.question ?? "";
  return String(main).slice(0, 400);
}

export async function assign<T>(work: Assignment<T>): Promise<T> {
  const { store, runId, runDir, role, label, cwd, output } = work;
  const evidence = join(runDir, "evidence");
  const cache = join(runDir, "cache");
  const writable = role.kind === "verifier" ? [cwd, evidence] : [cwd];
  const { $schema: _, ...schema } = z.toJSONSchema(output) as Record<string, unknown>;
  const tools = toolsFor[role.kind];
  const permitted = new Set([...tools, "mcp__client__ask_client"]);
  const started = Date.now();
  const abort = new AbortController();
  const stop = () => abort.abort();
  work.signal.throwIfAborted();
  work.signal.addEventListener("abort", stop);
  let sessionId = work.resume;
  store.emit(runId, label, { type: "agent.started", role: role.id, label, model: role.model });

  const session = query({
    prompt: work.resume ? "You were interrupted. Carry on from where you stopped and finish the assignment." : work.prompt,
    options: {
      cwd,
      model: role.model,
      effort: role.effort,
      systemPrompt: role.instructions,
      settingSources: [],
      settingsDelivery: "initialize",
      strictMcpConfig: true,
      tools,
      permissionMode: "default",
      canUseTool: async (name, input) =>
        permitted.has(name) ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: `${name} is not permitted here` },
      hooks: { PreToolUse: [{ matcher: "Read|Glob|Grep|Edit|Write", hooks: [guardFiles(cwd, [runDir], writable)] }] },
      mcpServers: { client: clientDesk(work.ask) },
      outputFormat: { type: "json_schema", schema },
      abortController: abort,
      ...(work.resume ? { resume: work.resume } : {}),
      env: {
        ...toolEnvironment(runDir),
        HOME: homedir(),
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        MCP_TOOL_TIMEOUT: String(7 * 24 * 3600_000),
      },
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        network: { allowedDomains: config.allowedDomains, strictAllowlist: true },
        filesystem: {
          denyRead: [homedir(), "/run/docker.sock", "/run/user"],
          allowRead: [runDir, config.browsers],
          allowWrite: [...writable, cache],
        },
      },
    },
  });

  let costUsd = 0;
  let outcome = "crashed";
  try {
    for await (const message of session) {
      if (message.session_id && message.session_id !== sessionId) {
        sessionId = message.session_id;
        work.onSession?.(sessionId);
      }
      if (message.type === "rate_limit_event") {
        const limit = readLimit(message.rate_limit_info);
        store.emit(runId, label, { type: "limit", ...limit });
        if (mustStop(message.rate_limit_info)) throw new LimitReached(limit.resetsAt, sessionId);
      }
      if (message.type === "assistant") {
        for (const block of message.message.content) {
          if (block.type === "text" && block.text.trim()) store.emit(runId, label, { type: "agent.said", text: block.text });
          if (block.type === "tool_use") store.emit(runId, label, { type: "agent.used", tool: block.name, detail: describe(block.input) });
        }
      }
      if (message.type === "result") {
        costUsd = message.total_cost_usd;
        outcome = message.subtype;
        if (message.is_error && "api_error_status" in message && message.api_error_status === 429) throw new LimitReached(null, sessionId);
        if (message.subtype !== "success") throw new Error(`${label} stopped: ${message.subtype}`);
        if (message.is_error) throw new Error(`${label} stopped: ${message.result}`);
        if (message.structured_output === undefined) {
          outcome = "no result yet";
          continue;
        }
        return output.parse(message.structured_output);
      }
    }
    throw new Unfinished(label, sessionId);
  } catch (error) {
    if (work.signal.aborted) outcome = "stopped";
    if (error instanceof LimitReached) outcome = "limit reached";
    throw error;
  } finally {
    work.signal.removeEventListener("abort", stop);
    stop();
    const seconds = Math.round((Date.now() - started) / 1000);
    store.emit(runId, label, { type: "agent.finished", costUsd, seconds, outcome });
  }
}
