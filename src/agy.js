import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { withPermissionPreset } from "./permissions.js";

const execFileP = promisify(execFile);
const AGY_BIN = process.env.AGY_MCP_BIN || "agy";

// Prepended to the prompt so agy knows up front what it can and can't reach —
// without this, cheap/low-effort models tend to reach for a shell command
// first, get silently denied, and give up instead of falling back to a tool
// that's actually allowed.
const PROMPT_PREFIXES = {
  none:
    "You have no tool access for this task: reading files, searching, and running commands " +
    "will all be denied. Answer from your own knowledge and reasoning only, and say so if you " +
    "can't complete the task without tools.\n\n",
  read_only:
    "Tool access for this task is read-only. Prefer your file-read and search tools (read_file, " +
    "glob, codebase_search) over shell commands. You may also run these exact commands as-is, with " +
    "any flags/arguments but with NO chaining, piping, substitution, or redirection (&&, ;, |, $(), " +
    "> are all denied): ls, cat, head, tail, wc, pwd, file, stat, du, and `git log` / `git diff` / " +
    "`git show` / `git status` / `git blame`. Any other command — including any other git " +
    "subcommand — will be silently denied. If a command gets denied, don't give up: fall back to " +
    "read_file/glob to get the same information. You cannot write, edit, or delete anything.\n\n",
};

// Spawns agy in --output-format stream-json mode and reads its NDJSON events
// line by line as they arrive, instead of buffering the whole run and parsing
// one blob at the end. Each parsed event is handed to `onEvent` (if given) as
// it streams in — the caller uses this to forward live progress. Resolves
// once the child exits; never rejects (spawn/timeout failures come back as
// fields on the resolved object instead).
function runAgyProcess({ args, cwd, timeoutSeconds, onEvent, onChild }) {
  return new Promise((resolve) => {
    const child = spawn(AGY_BIN, args, { cwd });
    if (onChild) onChild(child);

    let stderr = "";
    let resultEvent = null;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 5000);
      killTimer.unref?.();
    }, (timeoutSeconds + 15) * 1000);
    timer.unref?.();

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return; // ignore non-JSON noise on stdout
      }
      if (event.event === "result") resultEvent = event.result;
      if (onEvent) {
        try {
          onEvent(event);
        } catch {
          // a broken progress callback must never take down the underlying call
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      finish({ resultEvent: null, stderr, timedOut: false, spawnError: err });
    });

    child.on("close", (code, signal) => {
      // A SIGTERM/SIGKILL we didn't send ourselves (via the timeout above)
      // means something external killed it — i.e. agy_cancel on a
      // background task. Surface that distinctly from a generic parse
      // failure so the caller knows it was intentional.
      const cancelled = !timedOut && !resultEvent && (signal === "SIGTERM" || signal === "SIGKILL");
      finish({ resultEvent, stderr, timedOut, cancelled });
    });
  });
}

/**
 * Runs `agy -p <prompt> --output-format stream-json ...` under the requested
 * permission preset and returns a parsed result object. Never throws for
 * "expected" failure modes (denied tools, bad JSON, timeouts) — those come
 * back as { ok:false, ... } so the caller can report them as tool content
 * instead of a hard MCP error. If `onEvent` is given, it's called with each
 * raw NDJSON event (init / step_update / result) as agy emits it, so the
 * caller can stream progress instead of waiting for the whole run.
 */
export async function runAgy({
  prompt,
  conversationId,
  permission = "read_only",
  cwd,
  addDir = [],
  model,
  effort,
  mode,
  timeoutSeconds = 120,
  onEvent,
  onChild,
}) {
  if (!["none", "read_only", "read_write"].includes(permission)) {
    throw new Error(`Invalid permission "${permission}"; must be none, read_only, or read_write`);
  }

  const effectivePrompt = (PROMPT_PREFIXES[permission] || "") + prompt;

  const args = ["-p", effectivePrompt, "--output-format", "stream-json", "--print-timeout", `${timeoutSeconds}s`];
  if (conversationId) args.push("--conversation", conversationId);
  // The command tool defaults to an internal scratch directory unless the
  // target dir is explicitly added to the workspace, even though read_file/
  // glob/codebase_search already correctly scope to the process cwd. Add cwd
  // itself so allowed shell commands (read_only) and general tool use land in
  // the right place too.
  const dirs = cwd ? [cwd, ...addDir.filter((d) => d !== cwd)] : addDir;
  for (const dir of dirs) args.push("--add-dir", dir);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  if (mode) args.push("--mode", mode);
  if (permission === "read_write") args.push("--dangerously-skip-permissions");

  const invoke = () => runAgyProcess({ args, cwd, timeoutSeconds, onEvent, onChild });

  const { resultEvent, stderr, timedOut, cancelled, spawnError } =
    permission === "read_write" ? await invoke() : await withPermissionPreset(permission, invoke);

  if (spawnError) {
    return { ok: false, error: `failed to launch agy: ${String(spawnError.message || spawnError)}`, permission };
  }

  if (timedOut) {
    return {
      ok: false,
      error: `agy timed out or was killed after ~${timeoutSeconds}s`,
      stderr: (stderr || "").trim() || null,
      permission,
    };
  }

  if (cancelled) {
    return { ok: false, error: "cancelled", stderr: (stderr || "").trim() || null, permission };
  }

  if (!resultEvent) {
    return {
      ok: false,
      error: "agy did not emit a parseable result event on stdout",
      stderr: (stderr || "").trim() || null,
      permission,
    };
  }

  return {
    ok: resultEvent.status === "SUCCESS",
    permission,
    conversation_id: resultEvent.conversation_id || null,
    status: resultEvent.status,
    response: resultEvent.response ?? "",
    error: resultEvent.error || null,
    duration_seconds: resultEvent.duration_seconds,
    num_turns: resultEvent.num_turns,
    usage: resultEvent.usage,
    stderr_notice: (stderr || "").trim() || null,
  };
}

export async function listModels() {
  const { stdout } = await execFileP(AGY_BIN, ["models"], { timeout: 30000 });
  const models = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.endsWith("...")) continue;
    const tabIdx = trimmed.indexOf("\t");
    if (tabIdx === -1) continue;
    models.push({
      id: trimmed.slice(0, tabIdx).trim(),
      label: trimmed.slice(tabIdx + 1).trim(),
    });
  }
  return models;
}
