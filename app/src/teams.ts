import { TeamState } from "./backend/types";
import { betweenWorkspaces, desktop, showing, team, useModel, workspaces } from "./model";
import { has } from "./permissions";

// Team servers in the desktop app: how the open workspace's sync goes, what the user may do in it, and
// invite links the system opens. The shell syncs and keeps the tokens; what it changes in the store
// reaches the screens like any other program's change. `session.ts` is the browser's side.

const model = useModel.getState;
const set = useModel.setState;

/** Follows the shell's news about teams. Returns a cleanup. */
export function followTeams(): () => void {
  if (!desktop) return () => {};
  const { teams } = desktop;
  const stops = [teams.whenState(hear), teams.whenLink(arrive), useModel.subscribe(follow), useModel.subscribe(takeWaiting)];
  teams.takeLink().then((link) => link && arrive(link), () => undefined);
  return () => stops.forEach((stop) => stop());
}

/** The workspace whose state was asked for, with its kind: sharing or leaving changes only that. */
let followed = "";
function follow() {
  const list = model().workspaces;
  const open = list?.workspaces.find((each) => each.id === list.current);
  const now = open ? `${open.id} ${open.kind}` : "";
  if (now === followed) return;
  followed = now;
  membersRead = 0;
  if (has(model(), "replica")) desktop!.teams.state().then((state) => followed === now && hear(state), () => undefined);
}

function hear(state: TeamState | null) {
  const { workspaces: list, team: before } = model();
  // About the one that was open a moment ago, or one the page hasn't got to yet: that one is asked then.
  if (state && state.workspace !== list?.current) return;
  set({ team: state });
  if (!state) return;
  // A sync ended, maybe with others' edits: they show now, not at the next look at the store.
  if (state.last_sync !== before?.last_sync) void model().poll();
  void readTeam().catch(() => undefined);
  if (before?.phase === "loading" && state.phase !== "loading") void openFirstProject();
  if (state.phase === "synced" && Date.now() - membersRead > MEMBERS_MS) void loadMembers();
}

/** A copy starts empty, with no project to show. */
async function openFirstProject() {
  await model().reload();
  const { projects, projectId, home } = model();
  if (!home && !projectId && projects.length) await model().openProject(projects[0].id);
}

let reading: Promise<void> | null = null;
let again = false;
/** Reads the workspaces, and with them the user's role and read-only projects. Quick news share a read. */
export function readTeam(): Promise<void> {
  if (reading) again = true;
  return (reading ??= readUntilSettled().finally(() => (reading = null)));
}

async function readUntilSettled() {
  do {
    again = false;
    const list = await workspaces.list();
    if (betweenWorkspaces || list.current !== model().workspaces?.current) return;
    if (JSON.stringify(list) !== JSON.stringify(model().workspaces)) set(showing(list));
  } while (again);
}

/** Every edit ends in `synced`, and the members rarely change. */
const MEMBERS_MS = 60_000;
let membersRead = 0;

/** Reads the open workspace's members, for the names History shows. */
export async function loadMembers() {
  const id = model().workspaces?.current;
  if (!id || !has(model(), "server")) return;
  try {
    membersRead = Date.now();
    const members = await team.members(id);
    if (model().workspaces?.current === id) set({ members });
  } catch {
    // History shows handles without them.
  }
}

/** Dialogs with typed text that is saved by their button only. A link can come from anyone, so it waits for them. */
const TYPED_IN = ["newTask", "editTask", "prompt", "projectSettings", "themeEditor", "module", "shareWorkspace", "connectorQuestion"];
let waiting: string | null = null;

function takeWaiting() {
  const { presentation } = model();
  if (waiting === null || TYPED_IN.includes(presentation?.kind ?? "")) return;
  const link = waiting;
  waiting = null;
  arrive(link);
}

/** An invite link was opened: its form comes up filled in, and nothing is sent. */
function arrive(link: string) {
  if (TYPED_IN.includes(model().presentation?.kind ?? "")) {
    waiting = link;
    return;
  }
  if (model().workspaces?.pinned) {
    return model().present({ kind: "message", title: "Can't join from this window", message: "OpenBoard was started on one data file, so it can't add workspaces. Start it the usual way and open the invite link again." });
  }
  set({ teamLink: link, presentation: { kind: "addWorkspace", way: "join" }, error: null });
}

/** Stops syncing the open workspace. When its copy goes too, another one opens, if there is one. */
export const leaveServer = (keep: boolean, leaveTeam: boolean) =>
  model().enterWorkspace(async () => {
    await desktop!.teams.leave(keep, leaveTeam);
    if (keep) return;
    const { current, workspaces: left } = await workspaces.list();
    if (!current && left.length) await workspaces.open(left[0].id);
  });

export const syncNow = () => desktop!.teams.syncNow().catch((failure) => set({ error: failure.message }));
