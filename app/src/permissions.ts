import { Role } from "./backend/types";
import { host } from "./host";
import type { State } from "./model";

// What the user may do, in one place: the screens, the commands and the menus ask `may` and leave
// out what the answer is no to. It only decides what to show. The server checks every call itself
// (docs/architecture/SERVER-API.md, "Store calls"), and what it refuses is shown and undone.

export type Permission =
  /** Change a project and what's in it: the open one, unless another is named. */
  | "edit"
  /** Create projects and put them in order. */
  | "arrangeProjects"
  | "deleteProject"
  /** Import, and export the whole workspace. */
  | "transferAll"
  /** Rename the workspace; manage members, invites and project access. */
  | "manageWorkspace"
  | "createWorkspace";

const NEEDS: Record<Exclude<Permission, "createWorkspace">, Role[]> = {
  edit: ["owner", "admin", "member"],
  arrangeProjects: ["owner", "admin", "member"],
  deleteProject: ["owner", "admin"],
  transferAll: ["owner", "admin"],
  manageWorkspace: ["owner", "admin"],
};

export const openWorkspace = (state: Pick<State, "workspaces">) => state.workspaces?.workspaces.find((each) => each.id === state.workspaces?.current);

/** A part of the app that a control works on. Some are there only while a certain kind of workspace is open. */
export type Part =
  | "desktop"
  /** The page of a team server, with a session of its own to sign out of. */
  | "browser"
  /** The account and the members on a team server: always in a browser, for a joined or hosted workspace on the desktop. */
  | "server"
  /** A copy of a team server's workspace on this computer. */
  | "replica"
  /** A workspace only on this computer, which can be shared. */
  | "local"
  /** Adding workspaces to this computer, and hosting them. */
  | "adding";

/** Whether the part is here now. */
export function has(state: Pick<State, "workspaces">, part: Part): boolean {
  if (part === "browser") return host.server !== null;
  if (part === "server" && host.server) return true;
  if (!host.desktop) return false;
  if (part === "desktop") return true;
  if (part === "adding") return !state.workspaces?.pinned;
  const kind = openWorkspace(state)?.kind;
  if (part === "local") return kind === "local" && !state.workspaces?.pinned;
  return kind === "joined" || kind === "hosted";
}

/** The user's role in the open workspace; undefined in a local one, where they may do anything. */
export const roleOf = (state: Pick<State, "workspaces">): Role | undefined => openWorkspace(state)?.role;

export function may(state: Pick<State, "workspaces" | "projectId" | "me">, what: Permission, projectId = state.projectId): boolean {
  // In a browser a workspace is the server's; on the desktop it is a file here, whatever is open.
  if (what === "createWorkspace") return host.server ? Boolean(state.me?.user.server_admin) : !state.workspaces?.pinned;
  const workspace = openWorkspace(state);
  if (!workspace?.role) return true;
  if (!NEEDS[what].includes(workspace.role)) return false;
  // A grant can make one project read-only.
  return what !== "edit" || !projectId || !workspace.read_only?.includes(projectId);
}
