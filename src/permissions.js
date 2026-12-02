import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SETTINGS_PATH = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");

// Bare, argument-agnostic commands that are safe to allow no matter what flags
// or arguments follow them — none of these can delete, write, or modify
// anything by themselves. Verified empirically (see README) that agy's
// command(X) matcher only allows the literal single command X: chaining
// (&&, ;), piping (|), substitution ($()), and redirection (>) all get
// rejected outright rather than partially executing, and subcommand-scoped
// rules like "git log" don't grant sibling subcommands like "git push".
// Do NOT add commands whose bare form can be destructive via flags alone
// (e.g. find, which supports -delete; git bare, which includes push/reset).
const SAFE_READONLY_COMMANDS = [
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "file",
  "stat",
  "du",
  "git log",
  "git diff",
  "git show",
  "git status",
  "git blame",
];

// Tool-permission allow-lists injected into agy's settings.json for the
// duration of a single call. "read_write" doesn't use this at all — it goes
// through --dangerously-skip-permissions instead, which bypasses settings.json.
export const PRESET_ALLOW_LISTS = {
  none: [],
  read_only: [
    "read_file(*)",
    "glob(*)",
    "codebase_search(*)",
    ...SAFE_READONLY_COMMANDS.map((cmd) => `command(${cmd})`),
  ],
};

// Serializes settings.json mutations so concurrent tool calls can't race and
// clobber each other's backup/restore.
let queue = Promise.resolve();
function withLock(fn) {
  const result = queue.then(fn, fn);
  queue = result.then(
    () => {},
    () => {}
  );
  return result;
}

/**
 * Runs `fn` with agy's real settings.json temporarily patched so that only
 * the tools for `preset` are auto-approved, then restores the file byte-for-byte
 * (or removes it if it didn't previously exist) once `fn` settles.
 *
 * Only call this for presets "none" and "read_only". "read_write" should
 * bypass this entirely and use --dangerously-skip-permissions.
 */
export async function withPermissionPreset(preset, fn) {
  if (!(preset in PRESET_ALLOW_LISTS)) {
    throw new Error(`withPermissionPreset called with unsupported preset "${preset}"`);
  }
  return withLock(async () => {
    const existed = fs.existsSync(SETTINGS_PATH);
    const backup = existed ? fs.readFileSync(SETTINGS_PATH, "utf8") : null;

    let parsed = {};
    if (existed) {
      try {
        parsed = JSON.parse(backup);
      } catch (e) {
        throw new Error(
          `Refusing to modify ${SETTINGS_PATH}: it is not valid JSON (${e.message}). ` +
            `Fix or back up that file before using permission preset "${preset}".`
        );
      }
    } else {
      fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    }

    const merged = {
      ...parsed,
      permissions: { ...(parsed.permissions || {}), allow: PRESET_ALLOW_LISTS[preset] },
    };
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(merged, null, 2));

    const restore = () => {
      if (existed) fs.writeFileSync(SETTINGS_PATH, backup);
      else fs.rmSync(SETTINGS_PATH, { force: true });
    };

    // Best-effort restore if the process gets killed mid-call.
    const onSignal = () => {
      restore();
      process.exit(1);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
      return await fn();
    } finally {
      restore();
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  });
}
