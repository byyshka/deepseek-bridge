#!/usr/bin/env node
// deepseek-bridge — exposes the locally installed DeepSeek Harness (DSH) to Claude Code / MCP clients.
//
// Design notes (Windows-specific, deliberate):
//   * DSH may be installed via npm (`@deepseek-ai/dsh`) or DSH Desktop; its CLI profiles live in
//     %USERPROFILE%\.dsh (or $DSH_HOME). We spawn its lib/bin.js directly through node.exe so
//     shell:true is never needed.
//   * On DSH >= 0.3.0 (auto-detected via `--profile headless --help`), the bridge uses:
//       - `-` (stdin) for task delivery, lifting the 28,000-char Windows CreateProcess argv cap;
//       - `--permission-mode read-only --approval-policy never` by default (`read_only: true`),
//         hardware-enforcing DSH's read-only sandbox (`read_only: false` opts into `workspace-write`);
//       - `--json` NDJSON event streaming on stdout, giving exact tool-call, parallelism, error,
//         session-id, and token-usage telemetry while keeping pure `thinking` blocks separate from
//         any MCP/subprocess noise on stderr.
//   * On older DSH (< 0.3.0), it falls back automatically to `--profile headless "<task>"` over
//     argv (capped at 28,000 chars) with plaintext stdout and reasoning on stderr.
//   * Desktop keeps its own credential store; the CLI profile does NOT inherit it and fails with
//     MISSING_CREDENTIAL. DEEPSEEK_API_KEY must be present in the child environment.
//
// Why cwd matters: dsh-agent-instructions loads AGENTS.md / CLAUDE.md walking projectRoot -> cwd
// (plus ~/.dsh/AGENTS.md on DSH >= 0.3.0).

import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const { version: VERSION } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const DEFAULT_TIMEOUT_SEC = 600;
const MAX_ARGV_PROMPT_CHARS = 28_000; // Windows CreateProcess command-line ceiling (32,767 chars)
const MAX_STDIN_PROMPT_CHARS = 512_000; // Safety guard against accidental multi-MB binary dumps
const MAX_FOOTER_TOOLS = 14;
const DEFAULT_CWD = process.env.DEEPSEEK_BRIDGE_CWD || process.cwd();
const LOG_DIR = process.env.DEEPSEEK_BRIDGE_LOG_DIR || path.join(import.meta.dirname, "logs");
const LOGGING_ENABLED = process.env.DEEPSEEK_BRIDGE_LOG === "1";

// MCP hosts built on Electron (e.g. Antigravity's agy-node.cmd) launch stdio Node servers with
// process.execPath pointing at the IDE's Electron binary under ELECTRON_RUN_AS_NODE=1. DSH >= 0.3.0
// loads native V8/loader addons (`node-addon-require-builtin`) that reject foreign Electron builds,
// so when this bridge itself runs under Electron we locate a standalone `node` binary for DSH.
function resolveNodeExecutable({ versions = process.versions, env = process.env, execPath = process.execPath } = {}) {
  if (env.DSH_NODE_BIN) {
    if (!existsSync(env.DSH_NODE_BIN)) {
      throw new Error(`DSH_NODE_BIN points at a missing file: ${env.DSH_NODE_BIN}`);
    }
    return env.DSH_NODE_BIN;
  }

  if (!versions?.electron) {
    return execPath;
  }

  const binName = process.platform === "win32" ? "node.exe" : "node";
  const candidates = [];

  if (process.platform === "win32") {
    if (env.ProgramFiles) {
      candidates.push(path.join(env.ProgramFiles, "nodejs", "node.exe"));
    }
    candidates.push("C:\\Program Files\\nodejs\\node.exe");
    if (env.NVM_SYMLINK) {
      candidates.push(path.join(env.NVM_SYMLINK, "node.exe"));
    }
    if (env.LOCALAPPDATA) {
      candidates.push(path.join(env.LOCALAPPDATA, "Programs", "nodejs", "node.exe"));
    }
  }

  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir || /antigravity/i.test(dir)) {
      continue;
    }
    candidates.push(path.join(dir, binName));
  }

  let selfReal = "";
  try {
    selfReal = realpathSync(execPath).toLowerCase();
  } catch {
    selfReal = execPath.toLowerCase();
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }
    try {
      const real = realpathSync(candidate);
      if (real.toLowerCase() !== selfReal) {
        return real;
      }
    } catch {
      return candidate;
    }
  }

  return execPath;
}

function childEnvForNode(nodeBin, baseEnv = process.env) {
  if (!process.versions?.electron || nodeBin === process.execPath) {
    return baseEnv;
  }
  const copy = { ...baseEnv };
  delete copy.ELECTRON_RUN_AS_NODE;
  return copy;
}

function dshEntryCandidates() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const tail = path.join("@deepseek-ai", "dsh", "lib", "bin.js");
  const candidates = [path.join(home, "profiles", "node_modules", tail)];

  if (process.platform === "win32" && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "dsh-desktop", "harness", "profiles", "node_modules", tail));
  }

  const nodeDir = path.dirname(resolveNodeExecutable());

  if (process.platform === "win32") {
    candidates.push(path.join(nodeDir, "node_modules", tail));

    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", tail));
    }
  } else {
    candidates.push(path.join(path.dirname(nodeDir), "lib", "node_modules", tail));
    candidates.push(path.join("/usr/local/lib", "node_modules", tail));
    candidates.push(path.join(os.homedir(), ".local", "lib", "node_modules", tail));
  }

  return [...new Set(candidates)];
}

function resolveDshEntry() {
  const override = process.env.DSH_BIN;

  if (override) {
    if (!existsSync(override)) {
      throw new Error(`DSH_BIN points at a missing file: ${override}`);
    }

    return override;
  }

  const candidates = dshEntryCandidates();
  const found = candidates.find((candidate) => existsSync(candidate));

  if (!found) {
    throw new Error(
      "DeepSeek Harness entry point not found. Looked in:\n" +
        candidates.map((candidate) => `  ${candidate}`).join("\n") +
        "\nInstall it (npm i -g @deepseek-ai/dsh) or point DSH_BIN at its lib/bin.js.",
    );
  }

  return found;
}

const capabilityCache = new Map();

function detectHeadlessCapabilities(entry) {
  const forced = process.env.DSH_BRIDGE_PROTOCOL;
  if (forced === "json") {
    return { jsonStream: true, stdinTask: true, permissionMode: true };
  }
  if (forced === "legacy") {
    return { jsonStream: false, stdinTask: false, permissionMode: false };
  }

  let cacheKey = entry;
  try {
    cacheKey = `${entry}:${statSync(entry).mtimeMs}`;
  } catch {
    // Fall back to path-only key if stat fails.
  }

  const cached = capabilityCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  let caps = { jsonStream: false, stdinTask: false, permissionMode: false };
  try {
    const nodeBin = resolveNodeExecutable();
    const probe = spawnSync(nodeBin, [entry, "--profile", "headless", "--help"], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      env: childEnvForNode(nodeBin),
    });
    const helpText = `${probe.stdout || ""}\n${probe.stderr || ""}`;
    if (probe.status === 0 && helpText.includes("--json") && helpText.includes("--permission-mode")) {
      caps = {
        jsonStream: true,
        stdinTask: helpText.includes("reads stdin") || helpText.includes("[task...]"),
        permissionMode: true,
      };
    }
  } catch {
    // Keep safe legacy fallback if probe fails.
  }

  capabilityCache.set(cacheKey, caps);
  return caps;
}

function writeLog(entry) {
  if (!LOGGING_ENABLED) {
    return;
  }

  try {
    if (!existsSync(LOG_DIR)) {
      mkdirSync(LOG_DIR, { recursive: true });
    }

    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Logging must never break a call.
  }
}

function extractFailureHint(stderr) {
  const line = stderr
    .split(/\r?\n/)
    .find((candidate) => /dsh:\s*[A-Z_]+:/.test(candidate));

  return line ? line.trim() : null;
}

function summarizeToolCall(tool, input) {
  if (!input || typeof input !== "object") {
    return tool;
  }

  const shortBase = (p) => (typeof p === "string" && p ? path.basename(p) : "");

  if (tool === "read" && typeof input.file_path === "string") {
    const base = shortBase(input.file_path);
    if (typeof input.offset === "number" || typeof input.limit === "number") {
      const start = input.offset ?? 1;
      const span = typeof input.limit === "number" ? `+${input.limit}` : "";
      return `read(${base}:${start}${span})`;
    }
    return `read(${base})`;
  }

  if (tool === "grep" && typeof input.pattern === "string") {
    const pat = input.pattern.length > 28 ? `${input.pattern.slice(0, 25)}...` : input.pattern;
    const where = input.path ? `,${shortBase(input.path)}` : "";
    return `grep(${JSON.stringify(pat)}${where})`;
  }

  if (tool === "glob" && typeof input.pattern === "string") {
    return `glob(${input.pattern})`;
  }

  if ((tool === "write" || tool === "edit") && typeof input.file_path === "string") {
    return `${tool}(${shortBase(input.file_path)})`;
  }

  if (tool.endsWith("__load_tools") && Array.isArray(input.tools)) {
    return `${tool}(${input.tools.join(",")})`;
  }

  if (tool.startsWith("mcp__")) {
    const hint =
      input.project_id ||
      input.object_name ||
      input.qualified_name ||
      input.datasets ||
      (typeof input.query === "string" ? input.query.slice(0, 24) : "");
    return hint ? `${tool}(${hint})` : tool;
  }

  return tool;
}

function parseNdjsonStream(rawStdout) {
  const lines = rawStdout.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
  let sessionId = null;
  let finalAnswer = null;
  const textBlocks = [];
  const thinkingBlocks = [];
  const callsById = new Map();
  const orderedCalls = [];
  let steps = 0;
  let callsInCurrentStep = 0;
  let maxParallel = 0;
  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let parsedEvents = 0;

  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== "object" || typeof ev.type !== "string") {
      continue;
    }
    parsedEvents += 1;

    if (ev.type === "session" && typeof ev.sessionId === "string") {
      sessionId = ev.sessionId;
    } else if (ev.type === "status") {
      if (ev.phase === "step_start") {
        steps += 1;
        callsInCurrentStep = 0;
      } else if (ev.phase === "step_end") {
        if (callsInCurrentStep > maxParallel) {
          maxParallel = callsInCurrentStep;
        }
        if (ev.usage && typeof ev.usage === "object") {
          usage.inputTokens += Number(ev.usage.inputTokens || 0);
          usage.outputTokens += Number(ev.usage.outputTokens || 0);
          usage.cacheReadTokens += Number(ev.usage.cacheReadTokens || 0);
          usage.cacheWriteTokens += Number(ev.usage.cacheWriteTokens || 0);
        }
      }
    } else if (ev.type === "thinking" && typeof ev.text === "string") {
      thinkingBlocks.push(ev.text);
    } else if (ev.type === "text" && typeof ev.text === "string") {
      textBlocks.push(ev.text);
    } else if (ev.type === "tool_call" && typeof ev.tool === "string") {
      callsInCurrentStep += 1;
      if (callsInCurrentStep > maxParallel) {
        maxParallel = callsInCurrentStep;
      }
      const record = {
        callId: ev.callId || String(orderedCalls.length),
        tool: ev.tool,
        label: summarizeToolCall(ev.tool, ev.input),
        status: "pending",
      };
      callsById.set(record.callId, record);
      orderedCalls.push(record);
    } else if (ev.type === "tool_result" && ev.callId && callsById.has(ev.callId)) {
      const record = callsById.get(ev.callId);
      record.status = ev.status || "completed";
    } else if (ev.type === "final") {
      if (typeof ev.sessionId === "string") {
        sessionId = ev.sessionId;
      }
      if (typeof ev.text === "string") {
        finalAnswer = ev.text.trim();
      }
    }
  }

  const answer = (finalAnswer !== null ? finalAnswer : textBlocks.join("\n").trim());
  const errorCalls = orderedCalls.filter((c) => c.status === "error").length;

  return {
    parsedEvents,
    answer,
    reasoning: thinkingBlocks.join("\n\n").trim(),
    telemetry: {
      sessionId,
      steps,
      maxParallel,
      totalCalls: orderedCalls.length,
      errorCalls,
      calls: orderedCalls,
      usage,
    },
  };
}

const liveChildren = new Set();

function killTree(child) {
  if (!child.pid) {
    return;
  }

  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      return;
    } catch {
      // Fall through if process already exited.
    }
  }

  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

function killAllChildren() {
  for (const child of liveChildren) {
    killTree(child);
  }
}

process.on("exit", killAllChildren);
process.on("SIGINT", () => {
  killAllChildren();
  process.exit(130);
});
process.on("SIGTERM", () => {
  killAllChildren();
  process.exit(143);
});

function runDsh({ prompt, cwd, timeoutSec, readOnly = true }) {
  const entry = resolveDshEntry();
  const workingDir = cwd || DEFAULT_CWD;

  if (!existsSync(workingDir)) {
    return Promise.reject(new Error(`cwd does not exist: ${workingDir}`));
  }

  if (!process.env.DEEPSEEK_API_KEY) {
    return Promise.reject(
      new Error(
        "DEEPSEEK_API_KEY is not set for this server. The DSH CLI profile does not inherit the key " +
          "stored by DSH Desktop and will fail with MISSING_CREDENTIAL. Add it to the server's env block.",
      ),
    );
  }

  const caps = detectHeadlessCapabilities(entry);
  const maxChars = caps.stdinTask ? MAX_STDIN_PROMPT_CHARS : MAX_ARGV_PROMPT_CHARS;
  if (prompt.length > maxChars) {
    return Promise.reject(
      new Error(
        `Prompt is ${prompt.length} chars, over the ${maxChars} limit.` +
          (caps.stdinTask
            ? " Name files by path instead of pasting huge payloads."
            : " The headless profile takes the task through argv and offers no --prompt-file. Name files by path instead of pasting them."),
      ),
    );
  }

  const permissionMode = readOnly !== false ? "read-only" : "workspace-write";
  const args = [entry, "--profile", "headless"];
  if (caps.jsonStream) {
    args.push("--json");
  }
  if (caps.permissionMode) {
    args.push("--permission-mode", permissionMode, "--approval-policy", "never");
  }
  args.push(caps.stdinTask ? "-" : prompt);

  const startedAt = Date.now();
  const nodeBin = resolveNodeExecutable();
  const spawnEnv = childEnvForNode(nodeBin);

  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin, args, {
      cwd: workingDir,
      env: spawnEnv,
      windowsHide: true,
      stdio: [caps.stdinTask ? "pipe" : "ignore", "pipe", "pipe"],
    });

    liveChildren.add(child);

    if (caps.stdinTask && child.stdin) {
      child.stdin.on("error", () => {
        // Child may exit early on bad config before reading all stdin; close handler reports the error.
      });
      child.stdin.end(prompt, "utf8");
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutSec * 1000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const baseLog = () => ({
      ts: new Date().toISOString(),
      duration_ms: Date.now() - startedAt,
      cwd: workingDir,
      mode: caps.permissionMode ? permissionMode : "legacy",
      prompt_chars: prompt.length,
      prompt: prompt.slice(0, 2000),
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      liveChildren.delete(child);
      writeLog({ ...baseLog(), status: "spawn_error", error: error.message });
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      liveChildren.delete(child);

      const parsed = caps.jsonStream ? parseNdjsonStream(stdout) : null;
      const answer = parsed ? parsed.answer : stdout.trim();
      const reasoning = parsed ? parsed.reasoning : stderr.trim();
      const telemetry = parsed
        ? { ...parsed.telemetry, permissionMode: caps.permissionMode ? permissionMode : null }
        : null;

      const log = {
        ...baseLog(),
        exit_code: code,
        timed_out: timedOut,
        answer_chars: answer.length,
        stderr_chars: stderr.length,
        ...(telemetry
          ? {
              session_id: telemetry.sessionId,
              steps: telemetry.steps,
              tool_calls: telemetry.totalCalls,
              max_parallel: telemetry.maxParallel,
              tool_errors: telemetry.errorCalls,
              tokens: telemetry.usage,
            }
          : {}),
      };

      if (timedOut) {
        writeLog({ ...log, status: "timeout", partial_answer: answer || null, stderr: stderr.slice(0, 4000) });
        const partialInfo = answer
          ? `Partial output (${answer.length} chars)`
          : telemetry && telemetry.totalCalls > 0
            ? `Partial run (${telemetry.totalCalls} tool calls across ${telemetry.steps} steps, no final text yet)`
            : "";

        reject(
          new Error(
            `DSH was killed by the ${timeoutSec}s timeout. ` +
              (partialInfo
                ? `${partialInfo} was produced` +
                  (LOGGING_ENABLED
                    ? " and kept in the log — treat it as incomplete."
                    : " and discarded; set DEEPSEEK_BRIDGE_LOG=1 to keep partial output.")
                : "No answer had been produced."),
          ),
        );
        return;
      }

      if (!answer) {
        const hint = extractFailureHint(stderr);
        writeLog({ ...log, status: "no_answer", stderr: stderr.slice(0, 4000) });

        reject(
          new Error(
            `DSH returned no answer (exit ${code}).` +
              (hint ? `\n${hint}` : "") +
              `\nstderr: ${stderr.slice(0, 2000) || "(empty)"}`,
          ),
        );
        return;
      }

      writeLog({ ...log, status: "ok", answer: answer.slice(0, 8000) });

      resolve({
        answer,
        reasoning,
        exitCode: code,
        durationMs: Date.now() - startedAt,
        cwd: workingDir,
        telemetry,
      });
    });
  });
}

function formatResult(result, includeReasoning) {
  const parts = [result.answer];
  const tel = result.telemetry;

  const metaTags = [];
  if (tel?.permissionMode) {
    metaTags.push(`mode: ${tel.permissionMode}`);
  }
  if (tel?.sessionId) {
    metaTags.push(`session: ${tel.sessionId}`);
  }
  const tagSuffix = metaTags.length > 0 ? ` [${metaTags.join(", ")}]` : "";
  const footer = [`Took ${(result.durationMs / 1000).toFixed(1)}s in ${result.cwd}${tagSuffix}.`];

  if (tel) {
    if (tel.totalCalls > 0) {
      const shown = tel.calls
        .slice(0, MAX_FOOTER_TOOLS)
        .map((c) => (c.status === "error" ? `${c.label}[ERR]` : c.label));
      const more = tel.calls.length > MAX_FOOTER_TOOLS ? `, ... (+${tel.calls.length - MAX_FOOTER_TOOLS} more)` : "";
      footer.push(
        `Tools: ${tel.totalCalls} call(s) across ${tel.steps} step(s) ` +
          `(max ${tel.maxParallel} parallel/step, ${tel.errorCalls} error(s)): ${shown.join(", ")}${more}.`,
      );
    } else {
      footer.push("Tools: 0 calls — answered without reading files or calling MCP (verify any codebase claims).");
    }

    const u = tel.usage;
    if (u && (u.inputTokens > 0 || u.outputTokens > 0 || u.cacheReadTokens > 0)) {
      const cacheNote = u.cacheReadTokens > 0 ? ` (+${u.cacheReadTokens} cache_read)` : "";
      footer.push(`Tokens: in=${u.inputTokens}${cacheNote}, out=${u.outputTokens}.`);
    }
  } else {
    // Legacy DSH (< 0.3.0) without --json event streaming.
    if (result.reasoning) {
      footer.push(
        `DSH produced ${result.reasoning.length} chars of reasoning on stderr. ` +
          "Tool calls are NOT reported by the headless profile — if the answer states a fact about " +
          "this codebase, confirm it was read rather than recalled.",
      );
    } else {
      footer.push("No reasoning on stderr — likely answered directly, without inspecting anything.");
    }
  }

  if (result.exitCode !== 0) {
    footer.push(`Exit code was ${result.exitCode} despite an answer — treat the result with care.`);
  }

  if (includeReasoning && result.reasoning) {
    const label = tel ? "reasoning" : "reasoning (stderr)";
    parts.push(`\n--- ${label} ---\n${result.reasoning}`);
  }

  parts.push(`\n---\n${footer.join("\n")}`);

  return parts.join("\n");
}

const ASK_DESCRIPTION = [
  "Delegate one self-contained task to DeepSeek through the locally installed DeepSeek Harness (DSH).",
  "",
  "DSH runs as its own agent: it reads AGENTS.md / CLAUDE.md from the project (plus ~/.dsh/AGENTS.md on DSH >= 0.3.0)",
  "and opens files itself. Name the files in the prompt instead of pasting their contents — that is the whole",
  "point, since their text then never enters this conversation's context.",
  "",
  "SANDBOX & SAFETY: On DSH >= 0.3.0, `read_only` defaults to `true` (`--permission-mode read-only --approval-policy never`),",
  "blocking file writes/edits in DSH's sandbox. When `read_only` is set to `false` (or on legacy DSH < 0.3.0), IT IS NOT A READER:",
  "DSH has write and shell tools, and the child process inherits this server's whole environment, credentials included.",
  "",
  "TELEMETRY: On DSH >= 0.3.0 (`--json`), the reply footer reports exact tool calls, step parallelism, errors, and token usage;",
  "on legacy DSH < 0.3.0, the reply cannot show which tools it used, so factual claims need checking against the file yourself.",
  "",
  "Best for bulk, cheap, read-heavy work: summarising large modules, extracting data, building architectural map sections,",
  "and routine passes over many files. One shot per call — state everything the task needs.",
].join("\n");

const server = new McpServer({ name: "deepseek-bridge", version: VERSION });

server.registerTool(
  "deepseek_ask",
  {
    description: ASK_DESCRIPTION,
    inputSchema: {
      prompt: z
        .string()
        .min(1)
        .describe(
          "The full, self-contained task. Name files by path rather than pasting them. " +
            `Delivered via stdin on DSH >= 0.3.0 (up to ${MAX_STDIN_PROMPT_CHARS} chars; ${MAX_ARGV_PROMPT_CHARS} on legacy DSH).`,
        ),
      cwd: z
        .string()
        .optional()
        .describe(
          `Working directory. Defaults to ${DEFAULT_CWD}. DSH loads project rules by walking ` +
            "projectRoot -> cwd, so pointing this outside the project drops project standards.",
        ),
      read_only: z
        .boolean()
        .optional()
        .describe(
          "Enforce DSH's read-only sandbox (`--permission-mode read-only --approval-policy never` on DSH >= 0.3.0). " +
            "Defaults to true. Set to false only when you explicitly want DSH to write files inside cwd.",
        ),
      timeout_sec: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(`Wall-clock limit for the run. Default ${DEFAULT_TIMEOUT_SEC}.`),
      include_reasoning: z
        .boolean()
        .optional()
        .describe("Append DSH's reasoning to the answer. Off by default; useful when debugging a bad answer."),
    },
  },
  async ({ prompt, cwd, read_only, timeout_sec, include_reasoning }) => {
    const result = await runDsh({
      prompt,
      cwd,
      readOnly: read_only !== false,
      timeoutSec: timeout_sec || DEFAULT_TIMEOUT_SEC,
    });

    return { content: [{ type: "text", text: formatResult(result, include_reasoning === true) }] };
  },
);

async function main() {
  const transport = new StdioServerTransport();

  await server.connect(transport);
  console.error(
    `deepseek-bridge ${VERSION} on stdio, default cwd: ${DEFAULT_CWD} ` +
      `(logs: ${LOGGING_ENABLED ? LOG_DIR : "disabled"})`,
  );
}

function startedDirectly() {
  if (!process.argv[1]) {
    return false;
  }

  try {
    const entry = realpathSync(process.argv[1]);
    const self = realpathSync(fileURLToPath(import.meta.url));

    if (process.platform === "win32") {
      return entry.toLowerCase() === self.toLowerCase();
    }

    return entry === self;
  } catch (error) {
    console.error(`deepseek-bridge: cannot resolve entry path, not starting — ${error.message}`);
    return false;
  }
}

if (startedDirectly()) {
  main().catch((error) => {
    console.error("Fatal error in deepseek-bridge:", error);
    process.exit(1);
  });
}

export {
  resolveDshEntry,
  resolveNodeExecutable,
  detectHeadlessCapabilities,
  parseNdjsonStream,
  summarizeToolCall,
  formatResult,
  extractFailureHint,
  runDsh,
};
