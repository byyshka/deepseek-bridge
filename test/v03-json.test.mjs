// Exercises the DSH >= 0.3.0 protocol path: auto-detected `--json` + stdin (`-`),
// `--permission-mode read-only` default, >28,000-char prompts via stdin, and verified tool/token telemetry.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { detectHeadlessCapabilities, formatResult, resolveNodeExecutable, runDsh } from "../index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureV03 = path.join(here, "..", "fixtures", "fake-dsh-v03.mjs");
const saved = {};

before(() => {
  saved.bin = process.env.DSH_BIN;
  saved.key = process.env.DEEPSEEK_API_KEY;
  process.env.DSH_BIN = fixtureV03;
  process.env.DEEPSEEK_API_KEY = "test-key-v03";
});

after(() => {
  if (saved.bin === undefined) {
    delete process.env.DSH_BIN;
  } else {
    process.env.DSH_BIN = saved.bin;
  }
  if (saved.key === undefined) {
    delete process.env.DEEPSEEK_API_KEY;
  } else {
    process.env.DEEPSEEK_API_KEY = saved.key;
  }
});

test("detectHeadlessCapabilities auto-detects DSH 0.3.0 --json, stdin, and --permission-mode", () => {
  const caps = detectHeadlessCapabilities(fixtureV03);
  assert.deepEqual(caps, { jsonStream: true, stdinTask: true, permissionMode: true });
});

test("runDsh defaults to read-only sandbox and reports exact tool, parallelism, and token telemetry", async () => {
  const res = await runDsh({ prompt: "inspect module", cwd: here, timeoutSec: 15 });
  assert.equal(res.answer, "ok:read-only:never:len=14");
  assert.match(res.reasoning, /planning in read-only\/never/);
  assert.equal(res.telemetry.totalCalls, 2);
  assert.equal(res.telemetry.maxParallel, 2);
  assert.equal(res.telemetry.errorCalls, 0);

  const formatted = formatResult(res, false);
  assert.match(formatted, /mode: read-only, session: session-test-v03/);
  assert.match(formatted, /Tools: 2 call\(s\) across 1 step\(s\) \(max 2 parallel\/step, 0 error\(s\)\)/);
  assert.match(formatted, /read\(ObjectModule\.bsl:1\+200\)/);
  assert.match(formatted, /mcp__1c_metadata__search_metadata\(demo-cfg\)/);
  assert.match(formatted, /Tokens: in=4200 \(\+12000 cache_read\), out=180\./);
});

test("readOnly: false switches permission-mode to workspace-write", async () => {
  const res = await runDsh({ prompt: "write draft", cwd: here, readOnly: false, timeoutSec: 15 });
  assert.equal(res.answer, "ok:workspace-write:never:len=11");
});

test("prompts over 28,000 chars succeed over stdin on DSH 0.3.0", async () => {
  const bigPrompt = "A".repeat(45_000);
  const res = await runDsh({ prompt: bigPrompt, cwd: here, timeoutSec: 15 });
  assert.equal(res.answer, "ok:read-only:never:len=45000");
});

test("zero tool calls and tool errors are surfaced plainly in telemetry footer", async () => {
  const noTools = await runDsh({ prompt: "NOTOOLS", cwd: here, timeoutSec: 15 });
  assert.match(formatResult(noTools, false), /Tools: 0 calls — answered without reading files/);

  const withErr = await runDsh({ prompt: "TOOLERR", cwd: here, timeoutSec: 15 });
  assert.match(formatResult(withErr, false), /1 error\(s\)\).*\[ERR\]/);
});

test("resolveNodeExecutable escapes an Electron MCP host to standalone system Node", () => {
  const resolved = resolveNodeExecutable({
    versions: { node: "24.22.0", electron: "35.0.0" },
    env: process.env,
    execPath: process.execPath + ".fake-electron",
  });
  assert.match(path.basename(resolved).toLowerCase(), /^node(\.exe)?$/);
});
