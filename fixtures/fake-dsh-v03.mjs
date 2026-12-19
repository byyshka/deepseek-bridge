#!/usr/bin/env node
// Stand-in for DeepSeek Harness >= 0.3.0 (`--profile headless --json --permission-mode ... -`).
// Exercises stdin prompt delivery (>28,000 chars), permission flags, and NDJSON tool/token telemetry.

const argv = process.argv.slice(2);

if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(
    [
      "Usage: dsh --profile headless [options] [task...]",
      "Arguments:",
      "  task  the task text; multiple words are joined by spaces, and `-` reads stdin",
      "Options:",
      "  --json                      write newline-delimited run events to stdout",
      "  --permission-mode <preset>  select a configured permission preset",
      "  --approval-policy <policy>  set approval behavior",
    ].join("\n") + "\n",
  );
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const task = Buffer.concat(chunks).toString("utf8");

const permIdx = argv.indexOf("--permission-mode");
const mode = permIdx !== -1 ? argv[permIdx + 1] : "unknown";
const approvalIdx = argv.indexOf("--approval-policy");
const approval = approvalIdx !== -1 ? argv[approvalIdx + 1] : "unknown";
const hasJson = argv.includes("--json");
const hasStdinArg = argv.at(-1) === "-";

if (!hasJson || !hasStdinArg) {
  process.stderr.write(`fake-dsh-v03: expected --json and trailing '-', got ${JSON.stringify(argv)}\n`);
  process.exit(64);
}

const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

emit({ type: "session", sessionId: "session-test-v03", cwd: process.cwd() });
emit({ type: "status", phase: "turn_start", turn: 1 });
emit({ type: "status", phase: "step_start", turn: 1, step: 1 });
emit({ type: "thinking", text: `planning in ${mode}/${approval} for ${task.length} chars` });

if (!task.includes("NOTOOLS")) {
  emit({
    type: "tool_call",
    callId: "c1",
    tool: "read",
    input: { file_path: "D:\\repo\\ObjectModule.bsl", offset: 1, limit: 200 },
  });
  emit({
    type: "tool_call",
    callId: "c2",
    tool: "mcp__1c_metadata__search_metadata",
    input: { project_id: "demo-cfg", query: "Номенклатура" },
  });
  emit({ type: "tool_result", callId: "c1", status: "completed", result: "lines 1..200" });
  emit({
    type: "tool_result",
    callId: "c2",
    status: task.includes("TOOLERR") ? "error" : "completed",
    result: "ok",
  });
}

emit({
  type: "status",
  phase: "step_end",
  turn: 1,
  step: 1,
  usage: { inputTokens: 4200, outputTokens: 180, cacheReadTokens: 12000, cacheWriteTokens: 0 },
});
emit({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } });
emit({
  type: "final",
  sessionId: "session-test-v03",
  reason: { kind: "completed" },
  text: `ok:${mode}:${approval}:len=${task.length}`,
});
