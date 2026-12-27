import { create } from "zustand";
import { Task } from "./backend/types";
import { backend, desktop, editsSettled, server, useModel } from "./model";

// What is typed into a work item's title and notes, from the first key until the store has it. The
// fields that edit them (the panel, the title in place, the rename question) keep their text here, so
// closing one, a refused save, a lost connection or another workspace loses nothing. An entry goes
// only when the store has answered with exactly its text, or when the user discards it.

export type TextField = "title" | "notes";

export interface Unsaved {
  /** Whose text it is: no other user's session ever sends it. Null in the desktop app. */
  user: string | null;
  workspace: string;
  /** The item as it was when the typing began. */
  task: Task;
  /** Its id as people read it, `WEB-12`. */
  name: string;
  field: TextField;
  value: string;
  /**
   * Set once a save didn't go through: `waiting` is tried again, `refused` only when asked. So is `changed`:
   * the app ended before it saved, and somebody has edited the same text since.
   */
  trouble: null | "waiting" | "refused" | "changed";
  /** Typed before the app ended, and not compared with the store yet. */
  before?: true;
}

/** How long typing rests before it saves. */
const PAUSE_MS = 2000;
/** How long a save that didn't get through waits for the next try. */
const RETRY_MS = 5000;

export const useUnsaved = create<{ texts: Record<string, Unsaved> }>(() => ({ texts: {} }));

// Asked at each use: the two modules load each other.
const model = () => useModel.getState();
const texts = () => useUnsaved.getState().texts;
/** The desktop app's workspaces each belong to one user, so there the workspace alone says whose it is. */
export const user = () => (server ? (model().me?.user.id ?? null) : null);
const keyOf = (text: Unsaved) => [text.user, text.workspace, text.task.id, text.field].join("|");
const keyHere = (taskId: string, field: TextField) => [user(), model().workspaces?.current, taskId, field].join("|");

function put(key: string, text: Unsaved | null) {
  const { [key]: _, ...rest } = texts();
  useUnsaved.setState({ texts: text ? { ...texts(), [key]: text } : rest });
}

/** The unsaved text of a field of an item in the open workspace. */
export const useUnsavedText = (taskId: string, field: TextField): Unsaved | undefined => {
  // Another user or workspace has other keys.
  useModel((state) => `${state.me?.user.id} ${state.workspaces?.current}`);
  return useUnsaved((state) => state.texts[keyHere(taskId, field)]);
};

export const unsavedText = (taskId: string, field: TextField): Unsaved | undefined => texts()[keyHere(taskId, field)];
export const hasUnsavedText = (taskId: string) => Boolean(unsavedText(taskId, "title") ?? unsavedText(taskId, "notes"));
const ofUser = () => Object.values(texts()).filter((text) => text.user === user());

const timers = new Map<string, number>();
function clearTimer(key: string) {
  window.clearTimeout(timers.get(key));
  timers.delete(key);
}
function saveAfter(key: string, ms: number, quiet = false) {
  clearTimer(key);
  timers.set(key, window.setTimeout(() => void send(key, quiet), ms));
}

/**
 * Keeps what a field now holds. It saves after a pause, or only when asked with `pause` false. A title
 * is kept without the spaces around it, and an empty one is none: the item keeps the title it has.
 */
export function keepText(task: Task, field: TextField, typed: string, pause = true) {
  const workspace = model().workspaces?.current;
  if (!workspace) return;
  const key = keyHere(task.id, field);
  const before = texts()[key];
  const value = field === "title" ? typed.trim() : typed;
  clearTimer(key);
  // While a save runs, the page shows its text before the store has it, so nothing is known to be saved.
  if ((field === "title" && !value) || (value === task[field] && !saving.has(key))) {
    if (before) put(key, null);
    return;
  }
  const project = model().projects.find((each) => each.id === task.project_id);
  const name = before?.name ?? (project ? `${project.key}-${task.number}` : `#${task.number}`);
  put(key, { user: user(), workspace, task: before?.task ?? task, name, field, value, trouble: before?.trouble ?? null });
  if (pause) saveAfter(key, PAUSE_MS);
}

/** Saves the text of one of the item's fields soon, unless a field takes it up again before. */
export const saveTextSoon = (taskId: string, field: TextField) => {
  const key = keyHere(taskId, field);
  if (texts()[key]) saveAfter(key, 1000);
};
export const holdText = (taskId: string, field: TextField) => clearTimer(keyHere(taskId, field));

/** Saves an item's title and notes now; true when nothing is left unsaved. */
export async function saveText(taskId: string): Promise<boolean> {
  const saved = await Promise.all((["title", "notes"] as const).map((field) => send(keyHere(taskId, field))));
  return saved.every(Boolean);
}

/** Saves everything this user has typed; true when nothing is left unsaved. */
export async function saveAllText(): Promise<boolean> {
  await Promise.all(ofUser().map((text) => send(keyOf(text))));
  return ofUser().length === 0;
}

export function discardText(text: Unsaved) {
  clearTimer(keyOf(text));
  put(keyOf(text), null);
}
export const discardTextOf = (taskId: string) => ofUser().filter((text) => text.task.id === taskId).forEach(discardText);

/** Before the page starts anew for somebody else: nothing is left to send or to ask about. */
export function forgetAllText() {
  Object.keys(texts()).forEach(clearTimer);
  useUnsaved.setState({ texts: {} });
}

/** Whether this page may send the text now: its user is signed in, and its workspace can be reached. */
function sendable(text: Unsaved) {
  const { gate, workspaces } = model();
  return !gate && text.user === user() && (server !== null || text.workspace === workspaces?.current);
}

/** Saves that run, and whether another was asked for meanwhile. */
const saving = new Map<string, { done: Promise<boolean>; again: boolean }>();

/** One save of a text at a time: one asked for meanwhile sends what was typed since. */
function send(key: string, quiet = false): Promise<boolean> {
  clearTimer(key);
  const running = saving.get(key);
  if (running) {
    running.again = true;
    return running.done;
  }
  if (!texts()[key]) return Promise.resolve(true);
  const mine = { done: Promise.resolve(false), again: false };
  saving.set(key, mine);
  mine.done = sendUntilSaved(key, quiet, mine).finally(() => saving.delete(key));
  return mine.done;
}

async function sendUntilSaved(key: string, quiet: boolean, turn: { again: boolean }): Promise<boolean> {
  for (;;) {
    const text = texts()[key];
    if (!text) return true;
    turn.again = false;
    const result = !sendable(text) ? "waiting" : text.before ? await saveFromBefore(text) : await model().saveTextOf(text, quiet);
    const now = texts()[key];
    if (!now) return true;
    if (result !== "saved") {
      put(key, { ...now, trouble: result, before: result === "waiting" ? now.before : undefined });
      // Typing that goes on has its own pause running.
      if (result === "waiting" && sendable(now) && !timers.has(key)) saveAfter(key, RETRY_MS, true);
      return false;
    }
    if (now.value === text.value) {
      clearTimer(key);
      put(key, null);
      return true;
    }
    // From here on this is the text the item began with.
    put(key, { ...now, task: { ...now.task, [text.field]: text.value }, trouble: null, before: undefined });
    if (!turn.again) return false;
  }
}

/** Saves a text from before the app ended, unless somebody has changed the same one since. */
async function saveFromBefore(text: Unsaved): Promise<"saved" | "waiting" | "refused" | "changed"> {
  let there: Task | null;
  try {
    there = await backend.within(text.workspace).task(text.task.id);
  } catch {
    return "waiting";
  }
  // It was saved after all, and only the note of that is missing.
  if (there?.[text.field] === text.value) return "saved";
  if (there && there[text.field] !== text.task[text.field]) return "changed";
  return model().saveTextOf(there ? { ...text, task: there } : text, true);
}

// The desktop app keeps the unsaved texts on the disk too, a moment after each key: logging out, a crash or
// a power cut ends it without the question that closing the window asks.

/** How long after a key the texts go to the disk. */
const KEEP_MS = 250;
/** What is on the disk; undefined until that was read, and until then nothing is written over it. */
let kept: string | undefined;
let keeping: Promise<void> | null = null;
let keepTimer: number | undefined;

function keepSoon() {
  // Long notes less often: they go whole each time.
  if (kept !== undefined) keepTimer ??= window.setTimeout(() => void keepOnDisk(), KEEP_MS + kept.length / 20_000);
}

/** Brings the disk up to date; one write at a time, the last one with the latest texts. */
function keepOnDisk(): Promise<void> {
  window.clearTimeout(keepTimer);
  keepTimer = undefined;
  return (keeping ??= writeUntilKept().finally(() => (keeping = null)));
}

async function writeUntilKept() {
  for (;;) {
    const all = Object.values(texts());
    const now = all.length ? JSON.stringify(all) : "";
    if (kept === undefined || now === kept) return;
    try {
      await desktop!.machine.keepDrafts(now || null);
    } catch {
      // A full disk, perhaps. The next key tries again, and the save says what is wrong.
      return;
    }
    kept = now;
  }
}

/** Brings back what was typed and not saved when the app ended. */
async function restoreText() {
  const before = await desktop!.machine.readDrafts().catch(() => null);
  try {
    for (const text of JSON.parse(before || "[]") as Unsaved[]) {
      // What is being typed already is newer.
      if (!texts()[keyOf(text)]) put(keyOf(text), { ...text, trouble: "waiting", before: true });
    }
  } catch {
    // Not a list of texts: there is nothing to bring back.
  }
  kept = before ?? "";
  keepSoon();
  resume();
}

/** Sends again what didn't get through, when this page can reach the store once more. */
function resume() {
  for (const text of ofUser()) if (text.trouble === "waiting" && sendable(text)) void send(keyOf(text), true);
}

/** Follows the page: back online, signed in again or in another workspace. Returns a cleanup. */
export function watchUnsaved(): () => void {
  const stop = useModel.subscribe((now, before) => {
    if (now.gate !== before.gate || now.offline !== before.offline || now.workspaces?.current !== before.workspaces?.current) if (!now.gate && !now.offline) resume();
  });
  if (desktop) {
    const stopAsking = desktop.machine.whenClosing(async () => {
      const saved = await saveAllText();
      await editsSettled();
      await keepOnDisk();
      return saved;
    });
    const stopKeeping = useUnsaved.subscribe(keepSoon);
    void restoreText();
    return () => {
      stop();
      stopAsking();
      stopKeeping();
    };
  }
  // A browser tab can go at any moment.
  const hide = () => document.visibilityState === "hidden" && void saveAllText();
  const leave = (event: BeforeUnloadEvent) => {
    if (Object.keys(texts()).length === 0) return;
    void saveAllText();
    event.preventDefault();
  };
  document.addEventListener("visibilitychange", hide);
  window.addEventListener("beforeunload", leave);
  return () => {
    stop();
    document.removeEventListener("visibilitychange", hide);
    window.removeEventListener("beforeunload", leave);
  };
}
