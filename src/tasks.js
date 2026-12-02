import { randomUUID } from "node:crypto";

// In-memory registry for background agy runs, scoped to this server
// process's lifetime. Not persisted — if the MCP connection restarts, any
// tasks tracked here (and their underlying agy child processes) are gone
// along with it, same as the Bash tool's background tasks are scoped to a
// session.
const tasks = new Map();
const MAX_EVENTS_KEPT = 200;
const PROMPT_PREVIEW_LEN = 200;

export function createTask({ permission, cwd, prompt }) {
  const id = randomUUID();
  tasks.set(id, {
    id,
    status: "running",
    permission,
    cwd: cwd || null,
    promptPreview: prompt.length > PROMPT_PREVIEW_LEN ? `${prompt.slice(0, PROMPT_PREVIEW_LEN)}…` : prompt,
    startedAt: Date.now(),
    finishedAt: null,
    result: null,
    events: [],
    nextSeq: 1,
    child: null,
  });
  return id;
}

export function attachChild(id, child) {
  const task = tasks.get(id);
  if (task) task.child = child;
}

export function recordEvent(id, message) {
  const task = tasks.get(id);
  if (!task || !message) return;
  task.events.push({ seq: task.nextSeq++, t: Date.now(), message });
  // Events older than MAX_EVENTS_KEPT are dropped (not just untracked), so a
  // cursor pointing further back than that just means "everything still
  // available" — the seq is still monotonic even though old entries are gone.
  if (task.events.length > MAX_EVENTS_KEPT) task.events.shift();
}

export function completeTask(id, result) {
  const task = tasks.get(id);
  if (!task) return;
  task.status = result?.ok ? "done" : "error";
  task.result = result;
  task.finishedAt = Date.now();
  task.child = null;
}

function elapsedSeconds(task) {
  return ((task.finishedAt || Date.now()) - task.startedAt) / 1000;
}

export function listTasks() {
  return [...tasks.values()].map((t) => ({
    task_id: t.id,
    status: t.status,
    permission: t.permission,
    cwd: t.cwd,
    prompt_preview: t.promptPreview,
    elapsed_seconds: elapsedSeconds(t),
  }));
}

export function cancelTask(id) {
  const task = tasks.get(id);
  if (!task) return { ok: false, error: `unknown task_id: ${id}` };
  if (task.status !== "running") return { ok: false, error: `task is already ${task.status}, nothing to cancel` };
  if (task.child) {
    try {
      task.child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  return { ok: true, task_id: id };
}

// Returns the task's current snapshot, optionally long-polling up to
// waitSeconds. Returns null if task_id is unknown.
//
// afterSeq (from a previous call's next_cursor) makes repeat polls only
// report activity that's new since then, instead of the same overlapping
// "last 20 events" window every time. When given, the long-poll also wakes
// up early as soon as any new activity appears, not just on completion —
// so a poll returns as soon as there's something new to show, rather than
// always sitting out the full waitSeconds.
export async function waitForTask(id, waitSeconds = 0, afterSeq = null) {
  const task = tasks.get(id);
  if (!task) return null;
  const hasCursor = afterSeq != null;
  const hasNewActivity = () => {
    const last = task.events[task.events.length - 1];
    return hasCursor && last && last.seq > afterSeq;
  };
  const deadline = Date.now() + waitSeconds * 1000;
  while (task.status === "running" && Date.now() < deadline && !hasNewActivity()) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const newEvents = hasCursor ? task.events.filter((e) => e.seq > afterSeq) : task.events.slice(-20);
  const lastSeq = task.events.length ? task.events[task.events.length - 1].seq : afterSeq || 0;
  return {
    task_id: task.id,
    status: task.status,
    permission: task.permission,
    cwd: task.cwd,
    elapsed_seconds: elapsedSeconds(task),
    recent_activity: newEvents.map((e) => e.message),
    next_cursor: lastSeq,
    result: task.status === "running" ? null : task.result,
  };
}
