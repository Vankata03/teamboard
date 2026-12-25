import { Role } from "./backend/types";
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

/** The user's role in the open workspace; undefined in a local one, where they may do anything. */
export const roleOf = (state: Pick<State, "workspaces">): Role | undefined => state.workspaces?.workspaces.find((each) => each.id === state.workspaces?.current)?.role;

export function may(state: Pick<State, "workspaces" | "projectId" | "readOnly" | "me">, what: Permission, projectId = state.projectId): boolean {
  if (what === "createWorkspace") return state.me ? state.me.user.server_admin : !state.workspaces?.pinned;
  const role = roleOf(state);
  if (!role) return true;
  if (!NEEDS[what].includes(role)) return false;
  // A grant can make one project read-only. The client learns of it from the server's refusal.
  return what !== "edit" || role !== "member" || !projectId || !state.readOnly.includes(projectId);
}
