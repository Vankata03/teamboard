import { BridgeBackend, DataFiles, LiveEvents, Shell, TeamServer, Workspaces } from "./backend";
import { listen } from "./live";
import { Grant, ImportSummary, Invite, InviteOffer, Joined, Me, Member, ProjectRole, Role, StoreError, Workspace, WorkspaceList } from "./types";
import { recall, remember } from "../storage";

// The browser's side of the interfaces in `backend.ts`: requests to the team server that served the
// page (docs/architecture/SERVER-API.md). Nothing is kept here but which workspace is open and the
// last revision heard of.

const API = "/api/v1";
const NO_ANSWER = "Can't reach the server. Check the connection and try again.";

/** Told when a request finds that the session has ended. */
let onSignedOut = () => {};

/** The open workspace, and its newest revision that a request or the live connection told of. */
const open = { workspace: null as string | null, revision: 0 };

/** Revisions only grow, so one that arrives late changes nothing. */
function heard(workspaceId: string, revision: number) {
  if (workspaceId === open.workspace && revision > open.revision) open.revision = revision;
}

/** `W` of the contract. */
const at = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}`;

function openWorkspace(): string {
  if (!open.workspace) throw new StoreError("not_found", "No workspace is open.");
  return open.workspace;
}

/** The store's methods that only read (the contract's "Needs viewer"). */
const READS = new Set([
  "projects", "labels", "lanes", "lane_receiving_tasks", "tasks", "task", "archived_tasks", "task_history", "item_links",
  "blocked_task_ids", "outside_links", "search", "search_tasks", "cycles", "modules", "pins", "project_repository", "suggest_project_key",
]);
/** How often a read is sent again while the server is busy, before the user hears of it. */
const PATIENCE = 3;

/**
 * Sends a request and checks how it went. The body is JSON, or a file that holds it. A read that finds
 * the server busy waits as long as the server says and tries again; a change is the user's to repeat.
 */
async function send(method: string, path: string, body?: unknown, reads = method === "GET", tries = PATIENCE): Promise<Response> {
  let answer: Response;
  try {
    answer = await fetch(API + path, {
      method,
      credentials: "same-origin",
      headers: method === "GET" ? undefined : { "Content-Type": "application/json" },
      body: method === "GET" ? undefined : body instanceof Blob ? body : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new StoreError("offline", NO_ANSWER);
  }
  if (answer.ok) return answer;
  const { error } = await answer.json().catch(() => ({ error: null }));
  // Not the server's own answer: a proxy in front of it speaks while it is down.
  if (!error?.kind) throw new StoreError("offline", NO_ANSWER);
  if (error.kind === "rate_limited" && reads && tries > 0) {
    // A little later than asked, and not all at the same moment.
    const seconds = Number(answer.headers.get("Retry-After")) || 1;
    await new Promise((later) => window.setTimeout(later, seconds * 1000 * (1 + Math.random() / 4)));
    return send(method, path, body, reads, tries - 1);
  }
  throw new StoreError(error.kind, error.message);
}

async function answerOf<T>(answer: Response): Promise<T> {
  const body = await answer.json().catch(() => null);
  if (!body || !("ok" in body)) throw new StoreError("offline", NO_ANSWER);
  return body.ok as T;
}

const ask = async <T>(method: string, path: string, body?: unknown) => answerOf<T>(await send(method, path, body));

/** For what only a signed-in user asks: the end of the session is noticed wherever it shows first. */
async function signedIn<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (failure) {
    if (failure instanceof StoreError && failure.kind === "signed_out") onSignedOut();
    throw failure;
  }
}
const askSignedIn = <T>(method: string, path: string, body?: unknown) => signedIn(ask<T>(method, path, body));

/** A request about the store: its answer says which revision the workspace has reached. */
async function askStore<T>(workspaceId: string, path: string, body: unknown, reads = false): Promise<T> {
  const answer = await signedIn(send("POST", at(workspaceId) + path, body, reads));
  heard(workspaceId, Number(answer.headers.get("X-OpenBoard-Revision")) || 0);
  return answerOf<T>(answer);
}

export class HttpBackend extends BridgeBackend {
  protected async call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    return askStore<T>(openWorkspace(), `/call/${method}`, args, READS.has(method));
  }
  async dataVersion() {
    return open.revision;
  }
}

/** The workspaces of the signed-in user, and the one open in this browser. */
export class HttpWorkspaces implements Workspaces {
  async list(): Promise<WorkspaceList> {
    const { workspaces } = await askSignedIn<Me>("GET", "/me");
    const wanted = open.workspace ?? recall("workspace");
    const current = workspaces.find((each) => each.id === wanted)?.id ?? workspaces[0]?.id ?? null;
    this.show(current);
    return { workspaces: workspaces.map((each) => ({ ...each, kind: "server", path: "" })), current, pinned: false, failure: null };
  }
  async create(name: string): Promise<Workspace> {
    const made = await askSignedIn<{ id: string; name: string; role: Role }>("POST", "/workspaces", { name });
    this.show(made.id);
    return { ...made, kind: "server", path: "" };
  }
  async open(id: string): Promise<Workspace> {
    this.show(id);
    return { id, name: "", kind: "server", path: "" };
  }
  async retry() {}

  private show(id: string | null) {
    if (id !== open.workspace) Object.assign(open, { workspace: id, revision: 0 });
    if (id) remember("workspace", id);
  }
}

export class HttpServer implements TeamServer {
  whenSignedOut(tell: () => void) {
    onSignedOut = tell;
  }
  info() {
    return ask<{ version: string; setup_needed: boolean }>("GET", "/server");
  }
  me() {
    return askSignedIn<Me>("GET", "/me");
  }
  setUp(account: Parameters<TeamServer["setUp"]>[0]) {
    return ask<Me>("POST", "/setup", account);
  }
  signIn(email: string, password: string) {
    return ask<Me>("POST", "/session", { email, password });
  }
  async signOut() {
    await ask("DELETE", "/session");
    open.workspace = null;
  }
  rename(name: string) {
    return askSignedIn<Me>("PATCH", "/me", { name });
  }
  async changePassword(current: string, password: string) {
    await askSignedIn("POST", "/me/password", { current, password });
  }

  async renameWorkspace(id: string, name: string) {
    await askSignedIn("PATCH", at(id), { name });
  }
  members(workspaceId: string) {
    return askSignedIn<Member[]>("GET", `${at(workspaceId)}/members`);
  }
  setRole(workspaceId: string, userId: string, role: Role) {
    return askSignedIn<Member>("PATCH", `${at(workspaceId)}/members/${encodeURIComponent(userId)}`, { role });
  }
  async removeMember(workspaceId: string, userId: string) {
    await askSignedIn("DELETE", `${at(workspaceId)}/members/${encodeURIComponent(userId)}`);
  }
  grants(workspaceId: string) {
    return askSignedIn<Grant[]>("GET", `${at(workspaceId)}/grants`);
  }
  async setGrant(workspaceId: string, userId: string, projectId: string, role: ProjectRole | null) {
    await askSignedIn("PUT", `${at(workspaceId)}/grants/${encodeURIComponent(userId)}/${encodeURIComponent(projectId)}`, { role });
  }

  invites(workspaceId: string) {
    return askSignedIn<Invite[]>("GET", `${at(workspaceId)}/invites`);
  }
  async createInvite(workspaceId: string, role: Role, days: number) {
    const { invite, token } = await askSignedIn<{ invite: Invite; token: string }>("POST", `${at(workspaceId)}/invites`, { role, days });
    return { invite, link: `${window.location.origin}/#/join/${token}` };
  }
  async revokeInvite(workspaceId: string, id: string) {
    await askSignedIn("DELETE", `${at(workspaceId)}/invites/${encodeURIComponent(id)}`);
  }
  lookAtInvite(token: string) {
    return ask<InviteOffer>("POST", "/invites/look", { token });
  }
  acceptInvite(token: string) {
    return askSignedIn<Joined>("POST", "/invites/accept", { token });
  }
  joinWithInvite(account: Parameters<TeamServer["joinWithInvite"]>[0]) {
    return ask<Joined>("POST", "/invites/join", account);
  }

  listen(workspaceId: string, events: LiveEvents) {
    const address = new URL(`${API}${at(workspaceId)}/events`, window.location.href);
    address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
    return listen(address.href, (revision) => heard(workspaceId, revision), events);
  }
}

/** Downloads, and files picked in the browser's own chooser. The server keeps the backups. */
export class BrowserDataFiles implements DataFiles {
  private picked: File | null = null;

  async exportFile(projectId: string | null, suggested: string) {
    const query = projectId ? `?project=${encodeURIComponent(projectId)}` : "";
    const answer = await signedIn(send("GET", `${at(openWorkspace())}/export${query}`));
    const content = await answer.blob().catch(() => {
      throw new StoreError("offline", NO_ANSWER);
    });
    // Characters a file name can't have on some system; the browser would pick its own replacement.
    const name = suggested.replace(/[\\/:*?"<>|]+/g, "-");
    const address = URL.createObjectURL(content);
    follow(address, { download: name });
    window.setTimeout(() => URL.revokeObjectURL(address), 60_000);
    return `Downloaded as ${name}`;
  }
  pickImportFile() {
    return new Promise<string | null>((done) => {
      const chooser = document.createElement("input");
      chooser.type = "file";
      chooser.accept = ".json,application/json";
      chooser.addEventListener("change", () => {
        this.picked = chooser.files?.[0] ?? null;
        done(this.picked?.name ?? null);
      });
      chooser.addEventListener("cancel", () => done(null));
      chooser.click();
    });
  }
  async importFile(name: string, mode: "merge" | "replace") {
    if (!this.picked || this.picked.name !== name) throw new StoreError("import", "Choose the file again.");
    const summary = await askStore<ImportSummary>(openWorkspace(), `/import?mode=${mode}`, this.picked);
    this.picked = null;
    // The backup is a file on the server, which its path would only confuse here.
    return { ...summary, backup: summary.backup && "a backup on the server" };
  }
}

export class BrowserShell implements Shell {
  pathHint = "A file path. A browser can't open it";
  async openUrl(url: string) {
    if (/^mailto:/i.test(url)) follow(url, {});
    else follow(url, { target: "_blank", rel: "noopener noreferrer" });
  }
  async revealPath(path: string) {
    throw new StoreError("app", `${path} is a file path. A browser can't open files on a computer.`);
  }
}

/** A click on a link that isn't on the page: a tab opened this way is never taken for a pop-up. */
function follow(href: string, attributes: Partial<HTMLAnchorElement>) {
  Object.assign(document.createElement("a"), { href, ...attributes }).click();
}
