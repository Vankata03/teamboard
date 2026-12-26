import { Joined, Me, StoreError, Workspace } from "./backend/types";
import { editsSettled, server, team, useModel } from "./model";
import { remember } from "./storage";
import { followTeams, loadMembers, readTeam } from "./teams";
import { forgetAllText, saveAllText, useUnsaved, watchUnsaved } from "./unsaved";

// Being signed in to a team server, in the browser: who the user is, which screen stands in for the
// app until they are in a workspace (`Gate`), and the live connection that says when somebody changed
// something. In the desktop app `startSession` starts the model and follows its team servers (`teams.ts`).

const model = useModel.getState;
const set = useModel.setState;

/** Starts the app. Returns a cleanup. */
export function startSession(): () => void {
  const stopWatching = watchUnsaved();
  if (!server) {
    const stopFollowing = followTeams();
    void model().start();
    return () => {
      stopWatching();
      stopFollowing();
    };
  }
  server.whenSignedOut(sessionEnded);
  server.whenAnotherUser(startAnew);
  takeInvite();
  void enter();
  const stopFollowing = useModel.subscribe(follow);
  const linked = () => takeInvite() && void enter();
  window.addEventListener("hashchange", linked);
  document.addEventListener("visibilitychange", seenAgain);
  return () => {
    stopWatching();
    stopFollowing();
    window.removeEventListener("hashchange", linked);
    document.removeEventListener("visibilitychange", seenAgain);
    live?.connection.stop();
    live = null;
  };
}

// MARK: Coming in

/** The token of the invite link the page was opened with. It is kept only here. */
let invite: string | null = null;

/** Reads an invite link's token and takes it out of the address bar and the browser's history. */
function takeInvite(): boolean {
  const [, token] = /^#\/join\/([^/?#]+)/.exec(window.location.hash) ?? [];
  if (!token) return false;
  try {
    invite = decodeURIComponent(token);
  } catch {
    // A mangled link: the server says that it doesn't work.
    invite = token;
  }
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}

/** Finds out who is signed in and shows the app, or the screen that comes before it. */
export async function enter() {
  try {
    const me = await server!.me();
    if (invite) return set({ me, gate: { kind: "join", token: invite } });
    await open(me);
  } catch (failure) {
    if (failure instanceof StoreError && failure.kind === "signed_out") await askWho();
    else set({ gate: { kind: "unreachable" } });
  }
}

/** Nobody is signed in: an invite, the first account, or the sign-in form. */
async function askWho() {
  if (invite) return set({ me: null, gate: { kind: "join", token: invite } });
  try {
    const { setup_needed } = await server!.info();
    set({ me: null, gate: { kind: setup_needed ? "setUp" : "signIn" } });
  } catch {
    set({ gate: { kind: "unreachable" } });
  }
}

/**
 * The browser is somebody else's now. Nothing of the last user's stays in this page, and nothing they
 * typed is sent; an invite they were following is still there, unless it was how they came in.
 */
function startAnew(joined: boolean) {
  live?.connection.stop();
  live = null;
  forgetAllText();
  if (invite && !joined) window.history.replaceState(null, "", `#/join/${encodeURIComponent(invite)}`);
  window.location.reload();
}

/** Puts an invite aside: back to the app, or to the sign-in form. */
export async function leaveInvite() {
  invite = null;
  await enter();
}

/** Shows the user's workspaces: the one named, or the one open last. */
async function open(me: Me, workspaceId?: string) {
  // The page may already show it: a session that ended, or an invite opened over the app.
  const before = model();
  const waiting = before.me?.user.id === me.user.id && Boolean(before.workspaces?.current);
  invite = null;
  if (workspaceId) remember("workspace", workspaceId);
  set({ me, gate: null, error: null });
  if (waiting && workspaceId) await model().openWorkspace(workspaceId);
  else if (waiting) {
    await refreshAccess();
    await model().reload();
  } else {
    await model().start();
    // The desktop app's screen for this speaks of files.
    if (!model().workspaces && !model().gate) set({ error: null, gate: { kind: "unreachable" } });
  }
}

export async function signIn(email: string, password: string) {
  const found = await server!.signIn(email, password);
  if (invite) set({ me: found, gate: { kind: "join", token: invite } });
  else await open(found);
}

export const setUp = async (account: Parameters<NonNullable<typeof server>["setUp"]>[0]) => open(await server!.setUp(account));

/** Opens the workspace an invite led to. */
export const join = ({ workspace_id, ...me }: Joined) => open(me, workspace_id);

/** Signs out and starts the page anew, so nothing of this user's is left in it. */
export async function signOut() {
  // What is being typed and what is on its way is saved first, or it would be gone.
  (document.activeElement as HTMLElement | null)?.blur();
  await new Promise((saved) => window.setTimeout(saved));
  const arriving = Promise.all([editsSettled(), server!.changesArrived()]);
  await saveAllText();
  const arrived = [...(await arriving), await editsSettled()];
  const [left] = Object.values(useUnsaved.getState().texts);
  if (left) throw new Error(`You are still signed in: the ${left.field} you typed for ${left.name} couldn't be saved. Try again, or discard it first.`);
  if (arrived.includes(false)) throw new Error("You are still signed in: your last change couldn't be saved. Check it, then sign out again.");
  live?.connection.stop();
  live = null;
  try {
    await server!.signOut();
  } catch (failure) {
    if (!(failure instanceof StoreError && failure.kind === "signed_out")) {
      follow();
      throw failure;
    }
  }
  window.location.reload();
}

/** The server no longer knows the session. The open page waits behind the sign-in form. */
function sessionEnded() {
  if (!model().me || model().gate) return;
  set({ gate: { kind: "signIn", ended: true } });
  // Another tab may have signed in since: as somebody else, which starts this page anew, or again.
  void server!.me().then(enter, () => undefined);
}

// MARK: What the user may open and do

const asWorkspaces = (me: Me): Workspace[] => me.workspaces.map((each) => ({ ...each, kind: "server", path: "" }));

/**
 * Reads the user's workspaces, roles and read-only projects, and the members, again. One at a time, or
 * two that find a workspace gone would both open the next.
 */
export function refreshAccess(): Promise<void> {
  const reading = lastRead.then(readAccess);
  lastRead = reading.catch(() => undefined);
  return reading;
}
let lastRead: Promise<void> = Promise.resolve();

/** The same after a change to the workspace, which may have been one of these. Quick changes share a read. */
let accessDue = false;
async function accessMayHaveChanged() {
  if (accessDue) return;
  accessDue = true;
  await lastRead;
  accessDue = false;
  await refreshAccess().catch(() => undefined);
}

async function readAccess() {
  if (!server) {
    await team.me();
    await readTeam();
    return void loadMembers();
  }
  const me = await server.me();
  const { workspaces, gate } = model();
  if (!workspaces || gate) return set({ me });
  const open = workspaces.workspaces.find((each) => each.id === workspaces.current);
  const lost = open && !me.workspaces.some((each) => each.id === open.id);
  set({ me, workspaces: { ...workspaces, workspaces: asWorkspaces(me), current: lost && me.workspaces.length === 0 ? null : workspaces.current } });
  if (!lost) return void loadMembers();
  const next = me.workspaces[0];
  const gone = `You no longer have access to ${open.name}.`;
  set({ presentation: null, selectedId: null });
  if (!next) return set({ error: gone });
  await model().openWorkspace(next.id);
  model().present({ kind: "message", title: "Workspace closed", message: `${gone} ${next.name} is open now.` });
}

/** Asks for a new workspace's name; only the server's administrator may create one. */
export const newWorkspace = () =>
  model().present({
    kind: "prompt",
    title: "New workspace",
    label: "Name",
    initial: "",
    action: "Create workspace",
    submit: (name) => model().createWorkspace(name),
  });

export async function renameWorkspace(name: string) {
  const id = model().workspaces?.current;
  if (!id) return;
  await team.renameWorkspace(id, name);
  await refreshAccess();
}

// MARK: Live updates

/** The connection of the open workspace. */
let live: { workspace: string; connection: { stop(): void; retryNow(): void } } | null = null;

/** A short break says nothing: most are over before anybody would read about them. */
const QUIET_MS = 1500;
let notice = 0;
function connected(yes: boolean) {
  window.clearTimeout(notice);
  if (yes) {
    if (model().offline) set({ offline: false });
  } else notice = window.setTimeout(() => live && set({ offline: true }), QUIET_MS);
}

let refusals = 0;

/** Keeps the connection on the workspace the model has open, and reads the roles after a refusal. */
function follow() {
  const { gate, workspaces, refusals: counted } = model();
  const wanted = gate ? null : (workspaces?.current ?? null);
  if (wanted !== (live?.workspace ?? null)) {
    live?.connection.stop();
    // Before anything is set: every `set` comes back here.
    live = wanted ? { workspace: wanted, connection: listenTo(wanted) } : null;
    connected(true);
    if (wanted) {
      set({ members: [] });
      void loadMembers();
    }
  }
  if (counted !== refusals) {
    refusals = counted;
    void refreshAccess().catch(() => undefined);
  }
}

function listenTo(workspace: string) {
  return server!.listen(workspace, {
    changed: () => {
      void model().poll();
      void accessMayHaveChanged();
    },
    connected: (again) => {
      connected(true);
      // Changes may have been missed.
      if (again) void refreshAccess().then(() => model().reload(), () => undefined);
    },
    disconnected: () => connected(false),
    ended: (why) => {
      if (why === "signed_out") sessionEnded();
      else void refreshAccess().catch(() => undefined);
    },
  });
}

export const retryNow = () => live?.connection.retryNow();

/** How long a page is out of sight before it's read again: a sleeping computer hears of nothing. */
const AWAY_MS = 60_000;
let hidden = 0;
function seenAgain() {
  if (document.visibilityState === "hidden") {
    hidden = Date.now();
    return;
  }
  if (!live || Date.now() - hidden < AWAY_MS) return;
  void refreshAccess().then(() => model().reload(), () => undefined);
}

