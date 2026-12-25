import { Me, StoreError, Workspace } from "./backend/types";
import { server, useModel } from "./model";
import { remember } from "./storage";

// Being signed in to a team server, in the browser: who the user is, which screen stands in for the
// app until they are in a workspace (`Gate`), and the live connection that says when somebody changed
// something. In the desktop app `startSession` only starts the model.

const model = useModel.getState;
const set = useModel.setState;

/** Starts the app. Returns a cleanup. */
export function startSession(): () => void {
  if (!server) {
    void model().start();
    return () => {};
  }
  server.whenSignedOut(sessionEnded);
  takeInvite();
  void enter();
  const stopFollowing = useModel.subscribe(follow);
  const linked = () => takeInvite() && void enter();
  window.addEventListener("hashchange", linked);
  document.addEventListener("visibilitychange", seenAgain);
  return () => {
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
  invite = decodeURIComponent(token);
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
  } else await model().start();
}

export async function signIn(email: string, password: string) {
  const { me } = model();
  const found = await server!.signIn(email, password);
  const another = me !== null && me.user.id !== found.user.id;
  // Somebody else: nothing of the last user's stays in this page.
  if (another && !invite) return window.location.reload();
  if (invite) set({ me: found, gate: { kind: "join", token: invite }, ...(another ? { workspaces: null } : {}) });
  else await open(found);
}

export const setUp = async (account: Parameters<NonNullable<typeof server>["setUp"]>[0]) => open(await server!.setUp(account));

/** Opens the workspace an invite led to: a new one, or by its name one the user was in already. */
export async function join(accepted: Me, name: string) {
  const before = model().me?.workspaces.map((each) => each.id) ?? [];
  const added = accepted.workspaces.find((each) => !before.includes(each.id)) ?? accepted.workspaces.find((each) => each.name === name);
  await open(accepted, added?.id);
}

/** Signs out and starts the page anew, so nothing of this user's is left in it. */
export async function signOut() {
  // What is being typed is saved first.
  (document.activeElement as HTMLElement | null)?.blur();
  await new Promise((saved) => window.setTimeout(saved));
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
}

// MARK: What the user may open and do

const asWorkspaces = (me: Me): Workspace[] => me.workspaces.map((each) => ({ ...each, kind: "server", path: "" }));

/**
 * Reads the user's workspaces and roles, and the members, again. `forgive` forgets which projects were
 * found to be read-only, so a grant that was lifted is noticed. One at a time, or two that find a
 * workspace gone would both open the next.
 */
export function refreshAccess(forgive = true): Promise<void> {
  const reading = lastRead.then(() => readAccess(forgive));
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
  await refreshAccess(false).catch(() => undefined);
}

async function readAccess(forgive: boolean) {
  const me = await server!.me();
  const { workspaces, gate } = model();
  if (!workspaces || gate) return set({ me });
  const open = workspaces.workspaces.find((each) => each.id === workspaces.current);
  const lost = open && !me.workspaces.some((each) => each.id === open.id);
  set({ me, ...(forgive ? { readOnly: [] } : {}), workspaces: { ...workspaces, workspaces: asWorkspaces(me), current: lost && me.workspaces.length === 0 ? null : workspaces.current } });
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

export async function loadMembers() {
  const id = model().workspaces?.current;
  if (!id) return;
  try {
    const members = await server!.members(id);
    if (model().workspaces?.current === id) set({ members });
  } catch {
    // History shows handles without them.
  }
}

export async function renameWorkspace(name: string) {
  const id = model().workspaces?.current;
  if (!id) return;
  await server!.renameWorkspace(id, name);
  await refreshAccess(false);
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
    void refreshAccess(false).catch(() => undefined);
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

