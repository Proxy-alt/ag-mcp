#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { runAgy, listModels } from "./agy.js";
import { createTask, attachChild, recordEvent, completeTask, listTasks, cancelTask, waitForTask } from "./tasks.js";

const LOG_DONE_MARKER = "###AGY_TASK_DONE###";
const LOG_ERROR_MARKER = "###AGY_TASK_ERROR###";
const LOG_RESPONSE_START = "###AGY_RESPONSE_START###";
const LOG_RESPONSE_END = "###AGY_RESPONSE_END###";

// Best-effort append — a broken log path must never take down the actual
// agy call.
function appendLog(logFile, text) {
  if (!logFile || !text) return;
  try {
    fs.appendFileSync(logFile, text.endsWith("\n") ? text : `${text}\n`);
  } catch {
    // ignore
  }
}

// Creates (and touches) the log file synchronously, before any async work
// starts. Without this, a Bash wait-loop grepping for the file could spin
// forever if it doesn't exist yet — or silently forever if its parent
// directory doesn't exist and every later appendLog call quietly no-ops.
function initLog(logFile) {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, `agy task starting: ${new Date().toISOString()}\n`, { flag: "a" });
}

// Writes the terminal state to the log: the raw response text in its own
// delimited block (so it can be pulled out with sed/awk instead of JSON
// parsing), the full JSON result for anything that wants it programmatically,
// and — always — a closing marker. This is called from runOrBackground's
// catch-all, so even a thrown exception before the task properly started
// still produces a marker: a Bash loop grepping for either marker can never
// spin forever waiting on one that will never come.
function finalizeLog(logFile, result) {
  if (!logFile) return;
  const ok = !!result?.ok;
  const marker = ok ? LOG_DONE_MARKER : LOG_ERROR_MARKER;
  const responseText = result?.response || result?.error || "(no response)";
  appendLog(logFile, `${LOG_RESPONSE_START}\n${responseText}\n${LOG_RESPONSE_END}`);
  appendLog(logFile, JSON.stringify(result, null, 2));
  appendLog(logFile, `\n${marker} status=${result?.status || (ok ? "SUCCESS" : "ERROR")} ${marker}`);
}

const HALLUCINATION_NOTE =
  "agy is a cheap, fast model and explores well, but it fabricates file paths, line " +
  "numbers, function names, and quoted code with some regularity. Treat everything in " +
  "`response` as an unverified lead, not fact: before repeating a specific claim (a path, " +
  "a symbol, a line number, an exact quote) to the user or acting on it, confirm it " +
  "yourself with Read/Grep/Glob.";

const PERMISSION_DESCRIPTIONS = {
  none: "agy answers from context only — no tools at all (even reading files is denied).",
  read_only:
    "agy may read files, glob, and search the codebase, plus run a curated set of read-only shell " +
    "commands (ls, cat, head, tail, wc, pwd, file, stat, du, and git log/diff/show/status/blame) " +
    "with any arguments but no chaining/piping/substitution/redirection. It cannot write files, " +
    "edit files, or run anything else. Safe default for exploration.",
  read_write:
    "agy gets full tool access (read, write, edit, run shell commands) via --dangerously-skip-permissions — no guardrails. Only use when you specifically want agy to make changes.",
};

const permissionSchema = z
  .enum(["none", "read_only", "read_write"])
  .default("read_only")
  .describe(
    "Tool-access level for this call. none: " +
      PERMISSION_DESCRIPTIONS.none +
      " read_only: " +
      PERMISSION_DESCRIPTIONS.read_only +
      " read_write: " +
      PERMISSION_DESCRIPTIONS.read_write
  );

const commonInput = {
  permission: permissionSchema,
  cwd: z
    .string()
    .optional()
    .describe("Working directory / project root for agy to run in. Defaults to this server's own working directory."),
  add_dir: z
    .array(z.string())
    .optional()
    .describe("Extra directories to add to agy's workspace (repeatable --add-dir)."),
  model: z.string().optional().describe("Override agy's model, e.g. 'gemini-3.8-flash-low' for the cheapest/fastest option. Use agy_list_models to see choices."),
  effort: z.enum(["low", "medium", "high"]).optional().describe("Reasoning effort."),
  mode: z.enum(["accept-edits", "plan"]).optional().describe("agy execution mode. Only meaningful with permission=read_write."),
  timeout_seconds: z
    .number()
    .int()
    .positive()
    .max(3600)
    .optional()
    .default(120)
    .describe(
      "Max seconds to wait for agy to finish. For anything that might run longer than a couple " +
        "minutes, prefer background:true instead of raising this — a blocking call that hits this " +
        "timeout kills the underlying agy process and the work is lost, whereas a background task " +
        "keeps running and you just check back later."
    ),
  background: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Run this as a background task instead of blocking the call: returns a task_id immediately " +
        "(status \"running\") instead of waiting for agy to finish. Poll it with agy_status " +
        "(optionally long-polling via its wait_seconds) to check progress or retrieve the final " +
        "result once done. Use this for anything that seems likely to take a while — exploring a " +
        "large codebase, a multi-step task — so a slow run doesn't cost you the whole call to a " +
        "timeout."
    ),
  log_file: z
    .string()
    .optional()
    .describe(
      "If set, also stream this task's activity to this file as plain text lines. The file is " +
        "created immediately (so a wait-loop never spins on a nonexistent file), and once the task " +
        "reaches a terminal state — success, a real error, or even a crash before it properly " +
        "started — the raw response/error text is appended between " +
        `"${LOG_RESPONSE_START}"/"${LOG_RESPONSE_END}" lines (for extracting just that text without ` +
        "JSON-parsing), then the full JSON result, then a closing marker: " +
        `"${LOG_DONE_MARKER}" on success or "${LOG_ERROR_MARKER}" on any failure — always exactly ` +
        "one of the two, guaranteed. Meant to be paired with background:true and your own Bash " +
        "tool's run_in_background, instead of polling agy_status in a loop: after starting this " +
        `call, run \`until grep -qE '${LOG_DONE_MARKER}|${LOG_ERROR_MARKER}' <file>; do sleep 5; done\` ` +
        "with run_in_background:true — you'll get an automatic completion notification (success or " +
        "failure) the same way any other background shell command notifies you when it exits."
    ),
};

function formatResult(result) {
  const payload = { ...result };
  if (payload.ok) payload.note = HALLUCINATION_NOTE;
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: !payload.ok,
  };
}

// Turns one raw agy stream-json event into a short human-readable status
// line, or null if it's not worth surfacing as progress.
function describeEvent(event) {
  if (event.event === "init") {
    const { model, cwd } = event.init || {};
    return `agy started (model: ${model || "default"}${cwd ? `, cwd: ${cwd}` : ""})`;
  }
  if (event.event === "step_update") {
    const s = event.step_update || {};
    if (s.step_type === "tool") {
      const name = s.tool_name || "tool";
      if (s.state === "ACTIVE") {
        const params = s.tool_info?.parameters;
        const paramStr = params ? ` ${JSON.stringify(params)}`.slice(0, 200) : "";
        return `→ running ${name}${paramStr}`;
      }
      if (s.state === "DONE") {
        const dur = typeof s.duration_seconds === "number" ? ` (${s.duration_seconds.toFixed(2)}s)` : "";
        return `✓ ${name} finished${dur}`;
      }
    }
    if (s.step_type === "agent_response" && s.text_delta) {
      return s.text_delta;
    }
  }
  return null;
}

// Builds an onEvent callback that forwards agy's live progress to the
// client. Modern clients that request progress tracking (send a
// progressToken) get real per-call notifications/progress. Older clients
// that never send a progressToken don't support that, so they instead get
// notifications/message (logging) — a connection-level stream that isn't
// tied to a specific call, but requires no client opt-in to receive and is
// widely supported for "show me what's happening" logging/console panels.
// Either way, onEvent is never undefined, so runAgy always streams.
function makeProgressForwarder(extra) {
  const progressToken = extra?._meta?.progressToken;
  let progress = 0;
  return (event) => {
    const message = describeEvent(event);
    if (!message) return;
    progress += 1;
    if (progressToken) {
      extra
        .sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress, message },
        })
        .catch(() => {});
    } else {
      server.server.sendLoggingMessage({ level: "info", logger: "ag-mcp", data: message }).catch(() => {});
    }
  };
}

// Shared by agy_ask and agy_continue: runs agy either inline (blocking, same
// as before) or, if background:true, fires it off and returns a task_id
// immediately so a long run can't cost the caller a timed-out tool call.
async function runOrBackground({ background, extra, log_file, ...runArgs }) {
  if (log_file) initLog(log_file);

  const progressForward = makeProgressForwarder(extra);
  const buildOnEvent = (recordFn) => (event) => {
    progressForward(event);
    appendLog(log_file, describeEvent(event));
    if (recordFn) recordFn(event);
  };

  try {
    if (!background) {
      const result = await runAgy({ ...runArgs, onEvent: buildOnEvent() });
      finalizeLog(log_file, result);
      return formatResult(result);
    }

    const taskId = createTask({ permission: runArgs.permission, cwd: runArgs.cwd, prompt: runArgs.prompt });
    const onEvent = buildOnEvent((event) => recordEvent(taskId, describeEvent(event)));

    runAgy({ ...runArgs, onEvent, onChild: (child) => attachChild(taskId, child) })
      .then((result) => {
        completeTask(taskId, result);
        finalizeLog(log_file, result);
      })
      .catch((err) => {
        const result = { ok: false, error: String(err.message || err) };
        completeTask(taskId, result);
        finalizeLog(log_file, result);
      });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: true,
              background: true,
              task_id: taskId,
              status: "running",
              log_file: log_file || null,
              note: log_file
                ? `Streaming to ${log_file}. Wait for either "${LOG_DONE_MARKER}" (success) or ` +
                  `"${LOG_ERROR_MARKER}" (failure) — e.g. run ` +
                  `\`until grep -qE '${LOG_DONE_MARKER}|${LOG_ERROR_MARKER}' '${log_file}'; do sleep 5; done\` ` +
                  "with your Bash tool's run_in_background:true. The raw response/error text is also " +
                  `written on its own between "${LOG_RESPONSE_START}" / "${LOG_RESPONSE_END}" lines, so ` +
                  "you can pull just that out without JSON-parsing the full result block."
                : "Running in the background. Call agy_status with this task_id to check progress or get the result once done.",
            },
            null,
            2
          ),
        },
      ],
    };
  } catch (err) {
    // Covers a synchronous failure before (or instead of) the background
    // task ever starting — e.g. createTask throwing. Still guarantee a
    // terminal marker so a Bash loop grepping log_file can't spin forever
    // waiting on one that will never come.
    const result = { ok: false, error: String(err?.message || err) };
    finalizeLog(log_file, result);
    throw err;
  }
}

const server = new McpServer({ name: "ag-mcp", version: "1.0.0" }, { capabilities: { logging: {} } });

server.registerTool(
  "agy_ask",
  {
    title: "Ask agy",
    description:
      "Delegate a task to agy (Google's Antigravity CLI), a cheap agentic model that's good at " +
      "broad exploration but prone to hallucination. Use it to cast a wide net over a codebase " +
      "or question — locating candidate files, summarizing structure, drafting an approach — " +
      "before you commit your own more expensive tool calls to verifying and acting on it. " +
      "Starts a brand-new agy conversation; use agy_continue to follow up on this one. " +
      HALLUCINATION_NOTE,
    inputSchema: {
      prompt: z.string().describe("The task or question to give agy."),
      ...commonInput,
    },
  },
  async ({ prompt, permission, cwd, add_dir, model, effort, mode, timeout_seconds, background, log_file }, extra) =>
    runOrBackground({
      prompt,
      permission,
      cwd,
      addDir: add_dir || [],
      model,
      effort,
      mode,
      timeoutSeconds: timeout_seconds,
      background,
      log_file,
      extra,
    })
);

server.registerTool(
  "agy_continue",
  {
    title: "Continue an agy conversation",
    description:
      "Send a follow-up prompt into an existing agy conversation (from a prior agy_ask/agy_continue " +
      "result's conversation_id), keeping its prior context. " +
      HALLUCINATION_NOTE,
    inputSchema: {
      conversation_id: z.string().describe("conversation_id returned by a previous agy_ask or agy_continue call."),
      prompt: z.string().describe("The follow-up message to send."),
      ...commonInput,
    },
  },
  async (
    { conversation_id, prompt, permission, cwd, add_dir, model, effort, mode, timeout_seconds, background, log_file },
    extra
  ) =>
    runOrBackground({
      prompt,
      conversationId: conversation_id,
      permission,
      cwd,
      addDir: add_dir || [],
      model,
      effort,
      mode,
      timeoutSeconds: timeout_seconds,
      background,
      log_file,
      extra,
    })
);

server.registerTool(
  "agy_list_models",
  {
    title: "List agy models",
    description:
      "List the models available to agy (mostly cheap Gemini Flash tiers, plus a couple of " +
      "Claude/GPT-OSS options), for use with the `model` parameter on agy_ask / agy_continue.",
    inputSchema: {},
  },
  async () => {
    try {
      const models = await listModels();
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, models }, null, 2) }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(err.message || err) }, null, 2) }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "agy_status",
  {
    title: "Check a background agy task",
    description:
      "Check on a background agy task started with agy_ask/agy_continue's background:true. Returns " +
      "its current status, recent activity (tool calls, response text as it streams in), and — once " +
      "it's done or errored — the same result object a blocking call would have returned. Pass the " +
      "response's next_cursor back as after_cursor on your next call so repeat polls only show what's " +
      "new, instead of re-showing the same overlapping window of recent activity every time. " +
      HALLUCINATION_NOTE,
    inputSchema: {
      task_id: z.string().describe("task_id returned when the task was started with background:true."),
      after_cursor: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          "Pass the next_cursor from a previous agy_status call on this task to get only activity " +
            "newer than that, instead of the default last-20-events snapshot. With this set, a " +
            "wait_seconds long-poll also returns as soon as any new activity shows up, not just on " +
            "completion — so repeated polling stays cheap and non-redundant."
        ),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(25)
        .optional()
        .default(0)
        .describe(
          "If the task is still running (and, when after_cursor is set, has no new activity yet), " +
            "long-poll for up to this many seconds before returning. 0 (default) returns the current " +
            "status right away. Keep this well under your own client's tool-call timeout — if this " +
            "call itself times out while the underlying agy process is still running, the client may " +
            "kill/restart this MCP server to recover, which kills every task tracked in it (background " +
            "tasks are in-memory only). For a long-running task, prefer several short polls over one " +
            "long one."
        ),
    },
  },
  async ({ task_id, wait_seconds, after_cursor }) => {
    const snapshot = await waitForTask(task_id, wait_seconds, after_cursor ?? null);
    if (!snapshot) {
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: `unknown task_id: ${task_id}` }, null, 2) }],
        isError: true,
      };
    }
    const payload = { ok: snapshot.status !== "error", ...snapshot };
    if (snapshot.status !== "running" && snapshot.result?.ok) payload.note = HALLUCINATION_NOTE;
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      isError: snapshot.status === "error",
    };
  }
);

server.registerTool(
  "agy_list_tasks",
  {
    title: "List background agy tasks",
    description:
      "List every background agy task started in this session (running, done, or errored) with its " +
      "task_id, so you can recover a task_id you've lost track of and check it with agy_status.",
    inputSchema: {},
  },
  async () => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, tasks: listTasks() }, null, 2) }] })
);

server.registerTool(
  "agy_cancel",
  {
    title: "Cancel a background agy task",
    description: "Kill a still-running background agy task started with agy_ask/agy_continue's background:true.",
    inputSchema: {
      task_id: z.string().describe("task_id of the running background task to kill."),
    },
  },
  async ({ task_id }) => {
    const outcome = cancelTask(task_id);
    return { content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }], isError: !outcome.ok };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
