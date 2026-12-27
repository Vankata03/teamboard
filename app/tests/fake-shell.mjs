// A stand-in for the desktop app's Rust side, for `team-screens.mjs`: `window.__TAURI_INTERNALS__` with
// the commands of the shell over a little state in memory. It answers `team_call` by the contract
// (docs/architecture/SYNC.md, "Desktop shell commands") and keeps no rules beyond what the screens show.
// `fakeShell` runs in the page before the app does, so it can use nothing from this module. The checks
// reach it as `window.fake`.

/**
 * `start.workspaces` are the ones on this computer, each with `data` (an export file's lists, or null for
 * none), `start.current` the open one's id, `start.team` its `TeamState`, `start.host` the server in the
 * app, and `start.link` an invite link the app was opened with.
 */
export function fakeShell(start) {
  const callbacks = new Map();
  const listeners = new Map();
  let next = 1;
  const emit = (event, payload) => (listeners.get(event) ?? []).forEach(({ id, handler }) => callbacks.get(handler)?.({ event, id, payload }));
  const copy = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
  class Refusal extends Error {
    constructor(kind, message) {
      super(message);
      this.kind = kind;
    }
  }
  const refuse = (kind, message) => {
    throw new Refusal(kind, message);
  };

  const EMPTY = { projects: [], lanes: [], tasks: [], labels: [], modules: [], pins: [], history: [] };
  const DAY = 86_400_000;
  const sam = { id: "u-sam", email: "sam@example.com", name: "Sam Stone", handle: "sam", server_admin: false };
  const fake = (window.fake = {
    workspaces: start.workspaces ?? [],
    current: start.current ?? null,
    pinned: Boolean(start.pinned),
    team: start.team ?? null,
    host: { made: false, running: false, port: 7443, addresses: [], error: null, keep_awake: false, server: "", cert: null, ...start.host },
    link: start.link ?? null,
    refused: start.refused ?? [],
    members: [
      { user_id: "u-ann", email: "ann@example.com", name: "Ann Lee", handle: "ann", role: "owner", joined_at: 1 },
      { user_id: "u-sam", email: "sam@example.com", name: "Sam Stone", handle: "sam", role: "member", joined_at: 2 },
    ],
    invites: [],
    devices: [
      { id: "d-here", name: "Studio PC", created_at: Date.now() - 9 * DAY, last_used: Date.now(), current: true },
      { id: "d-old", name: "Old laptop", created_at: Date.now() - 90 * DAY, last_used: Date.now() - 20 * DAY, current: false },
    ],
    /** What the server at an address is: `look` answers it. */
    servers: start.servers ?? {},
    password: "a long password",
    /** Every call, in order: `[name, arguments]`. */
    calls: [],
    /** The next answer of a team method: an error, instead of what it would do. */
    fails: {},
    /** How long the next team calls take. */
    delay: 0,
    menu: null,
    emit,
    /** Changes the sync state and says so, as the shell does. */
    sync(change) {
      fake.team = change && { workspace: fake.current, phase: "synced", message: null, progress: null, pending: 0, refused: fake.refused.length, last_sync: Date.now(), ...fake.team, ...change };
      emit("team_state", copy(fake.team));
    },
    /** Somebody else changed the open store. */
    change(edit) {
      edit(open().data);
      open().version++;
    },
  });
  for (const each of fake.workspaces) Object.assign(each, { data: { ...EMPTY, ...each.data }, version: 1 });

  const open = () => fake.workspaces.find((each) => each.id === fake.current);
  const listed = ({ data: _data, version: _version, ...workspace }) => ({ path: `C:\\Users\\sam\\AppData\\Roaming\\OpenBoard\\${workspace.id}.sqlite`, ...workspace });
  const add = (workspace) => {
    fake.workspaces.push({ data: { ...EMPTY }, version: 1, ...workspace });
    fake.current = workspace.id;
    return listed(open());
  };

  // MARK: The store

  const byOrder = (a, b) => a.sort_order - b.sort_order;
  const of = (list, id) => list.filter((each) => each.project_id === id);
  const store = {
    data_version: () => open().version,
    projects: (data) => data.projects.filter((each) => !each.archived).sort(byOrder),
    lanes: (data, { project_id }) => of(data.lanes, project_id),
    tasks: (data, { project_id }) => of(data.tasks, project_id).filter((each) => !each.archived_at),
    task: (data, { id }) => data.tasks.find((each) => each.id === id) ?? null,
    labels: (data, { project_id }) => of(data.labels, project_id),
    modules: (data, { project_id }) => of(data.modules, project_id),
    pins: (data, { project_id }) => of(data.pins, project_id),
    archived_tasks: () => [],
    blocked_task_ids: () => [],
    item_links: () => [],
    outside_links: () => [],
    project_repository: () => null,
    task_history: (data, { task_id }) => (data.history ?? []).filter((each) => each.task_id === task_id),
    search: (data, { query }) => ({ projects: [], modules: [], tasks: data.tasks.filter((each) => each.title.toLowerCase().includes(query.toLowerCase())) }),
    update_task_from: (data, { base, task }) => {
      const row = data.tasks.find((each) => each.id === task.id) ?? refuse("not_found", "No such work item.");
      for (const field of Object.keys(task)) if (JSON.stringify(task[field]) !== JSON.stringify(base[field])) row[field] = task[field];
      open().version++;
      return row;
    },
    create_task: (data, { lane_id, title }) => {
      const lane = data.lanes.find((each) => each.id === lane_id);
      const number = 1 + Math.max(0, ...of(data.tasks, lane.project_id).map((each) => each.number));
      const row = { id: `t-${next++}`, project_id: lane.project_id, lane_id, number, title, notes: "", status: lane.status, priority: "none", kind: "task", sort_order: -number, label_ids: [], module_id: null, due_date: null, created_at: Date.now(), completed_at: null, agent: "", agent_session: "", commit_id: null, commit_date: null };
      data.tasks.push(row);
      open().version++;
      return row;
    },
  };

  // MARK: Team servers

  const account = (email, name = "Sam Stone", handle = "sam") => ({ ...sam, email, name, handle });
  const visits = new Map();
  const visit = (server, user, workspace_id = null) => {
    const at = fake.servers[server] ?? {};
    const made = { visit: `v-${next++}`, server, user, workspaces: at.workspaces ?? [], can_create: Boolean(at.can_create), workspace_id };
    visits.set(made.visit, made);
    return made;
  };
  const signedIn = (password) => password === fake.password || refuse("invalid_input", "The email or the password isn't right.");
  const team = {
    look: ({ link }) => {
      const deep = /^teamboard:/.test(link) ? new URL(link).searchParams : null;
      const url = new URL(deep ? deep.get("server") : /^https?:/.test(link) ? link : `https://${link}`);
      const token = deep?.get("invite") ?? /^#\/join\/(.+)/.exec(url.hash)?.[1];
      const at = fake.servers[url.origin] ?? refuse("offline", "Can't reach the server. Check the address and your connection.");
      if (at.kind) refuse(at.kind, at.message);
      const invite = token ? (at.invites?.[token] ?? refuse("not_found", "This invite doesn't work any more. Ask for a new one.")) : null;
      return { server: url.origin, cert: deep?.get("cert") ?? null, setup_needed: Boolean(at.setup_needed), invite: invite && { token, ...invite } };
    },
    sign_in: ({ server, email, password }) => signedIn(password) && visit(server, account(email)),
    sign_up: ({ server, invite, email, name, handle }) => visit(server, account(email, name, handle), fake.servers[server].invites[invite].id),
    set_up: ({ server, code, email, name, workspace }) => {
      if (code !== "the-code") refuse("forbidden", "That isn't the setup code.");
      Object.assign(fake.servers[server], { setup_needed: false, can_create: true, workspaces: [{ id: "w-first", name: workspace, role: "owner", read_only: [] }] });
      return visit(server, account(email, name));
    },
    accept_invite: ({ visit: id, invite }) => {
      const at = visits.get(id);
      return { ...at, workspace_id: fake.servers[at.server].invites[invite].id };
    },
    join: ({ visit: id, workspace_id }) => {
      const at = visits.get(id);
      const found = at.workspaces.find((each) => each.id === workspace_id);
      const made = add({ id: `here-${workspace_id}`, name: found.name, kind: "joined", server: at.server, workspace_id, user: at.user, role: found.role, read_only: found.read_only });
      fake.team = { workspace: fake.current, phase: "loading", message: null, progress: null, pending: 0, refused: 0, last_sync: null };
      return made;
    },
    share: ({ visit: id, name }) => {
      const at = visits.get(id);
      Object.assign(open(), { name, kind: at.server === fake.host.server ? "hosted" : "joined", server: at.server, workspace_id: "w-shared", user: at.user, role: "owner", read_only: [] });
      fake.team = { workspace: fake.current, phase: "synced", message: null, progress: null, pending: 0, refused: 0, last_sync: Date.now() };
      return listed(open());
    },
    leave_visit: ({ visit: id }) => void visits.delete(id),
    host_start: ({ email, name, handle, workspace, port, share }) => {
      const url = `https://127.0.0.1:${port}`;
      fake.host = { ...fake.host, made: true, running: true, port, addresses: [`https://192.168.1.20:${port}`, `https://10.8.0.2:${port}`], server: url, cert: "sha256:ab12" };
      fake.members = [{ user_id: "u-sam", email, name, handle: handle ?? "sam", role: "owner", joined_at: 1 }];
      const hosted = { name: workspace, kind: "hosted", server: url, workspace_id: "w-hosted", user: { ...account(email, name, handle), server_admin: true }, role: "owner", read_only: [] };
      fake.team = { workspace: "here-hosted", phase: "synced", message: null, progress: null, pending: 0, refused: 0, last_sync: Date.now() };
      if (!share) return add({ id: "here-hosted", ...hosted });
      fake.team.workspace = fake.current;
      return listed(Object.assign(open(), hosted));
    },
    host_status: () => fake.host,
    host_set: (change) => Object.assign(fake.host, change),
    sign_in_again: ({ password }) => {
      signedIn(password);
      fake.sync({ phase: "synced" });
      return null;
    },
    leave: ({ keep }) => {
      const { id, name, data, version } = open();
      fake.workspaces = fake.workspaces.filter((each) => each.id !== id);
      if (keep) add({ id, name, kind: "local", data, version });
      else fake.current = null;
      fake.team = null;
      emit("team_state", null);
      return null;
    },
    sync_now: () => null,
    refused: () => fake.refused,
    clear_refused: ({ ids }) => {
      fake.refused = fake.refused.filter((each) => !ids.includes(each.id));
      fake.sync({ refused: fake.refused.length });
      return null;
    },
    me: () => ({ user: open().user, workspaces: [] }),
    rename: ({ name }) => {
      open().user = { ...open().user, name };
      return { user: open().user, workspaces: [] };
    },
    change_password: ({ current }) => signedIn(current) && null,
    rename_workspace: ({ name }) => void (open().name = name),
    members: () => fake.members,
    set_role: ({ user_id, role }) => Object.assign(fake.members.find((each) => each.user_id === user_id), { role }),
    remove_member: ({ user_id }) => void (fake.members = fake.members.filter((each) => each.user_id !== user_id)),
    grants: () => [],
    set_grant: () => null,
    invites: () => fake.invites,
    create_invite: ({ role, days }) => {
      const invite = { id: `i-${next++}`, role, created_by: "sam", created_at: Date.now(), expires_at: Date.now() + days * DAY };
      fake.invites.push(invite);
      const link = open().kind === "hosted" ? `teamboard://join?server=${encodeURIComponent(fake.host.addresses[0])}&invite=tok-${invite.id}&cert=sha256:ab12` : `${open().server}/#/join/tok-${invite.id}`;
      return { invite, link };
    },
    revoke_invite: ({ id }) => void (fake.invites = fake.invites.filter((each) => each.id !== id)),
    devices: () => fake.devices,
    end_device: ({ id }) => void (fake.devices = fake.devices.filter((each) => each.id !== id)),
  };

  // MARK: The shell's commands

  const connector = { poll: () => ({ runs: true, generation: 1 }), list: () => [] };
  /** Runs one method and wraps the answer as the bridge does. */
  const bridge = (what, work) => {
    try {
      return { ok: copy(work() ?? null) };
    } catch (failure) {
      if (failure instanceof Refusal) return { error: { kind: failure.kind, message: failure.message } };
      console.error(`the fake shell's ${what}`, failure);
      return { error: { kind: "app", message: String(failure) } };
    }
  };
  const unknown = (what) => () => {
    throw new Error(`no ${what}`);
  };
  const commands = {
    store_call: ({ method, args }) => bridge(method, () => (store[method] ?? unknown(method))(open().data, args)),
    connector_call: ({ method, args }) => bridge(method, () => (connector[method] ?? unknown(method))(args)),
    team_call: async ({ method, args }) => {
      if (fake.delay) await new Promise((later) => setTimeout(later, fake.delay));
      return bridge(method, () => {
        const failure = fake.fails[method];
        delete fake.fails[method];
        if (failure) refuse(...failure);
        return (team[method] ?? unknown(method))(args);
      });
    },
    team_state: () => fake.team,
    team_link_take: () => {
      const { link } = fake;
      fake.link = null;
      return link;
    },
    workspace_list: () => ({ workspaces: fake.workspaces.map(listed), current: fake.current, pinned: fake.pinned, failure: null }),
    workspace_create_local: ({ name }) => add({ id: `here-${next++}`, name: name || "Personal", kind: "local" }),
    workspace_open: ({ id }) => {
      fake.current = id;
      return listed(open());
    },
    set_menu: ({ spec }) => void (fake.menu = spec),
    close_ready: () => null,
    drafts_read: () => null,
    drafts_keep: () => null,
    backup_if_due: () => null,
    backup_now: () => "C:\\Backups\\today.sqlite",
    app_icon: () => "default",
    command_status: () => ({ executable: "openboard", installed: true, can_change: true, detail: "On your PATH.", mcp: "claude mcp add openboard -- openboard mcp", mcp_wsl: null }),
    pick_import_file: () => "C:\\Users\\sam\\Downloads\\plan.json",
    import_file: () => ({ projects: 1, tasks: 2, backup: null }),
    "plugin:event|listen": ({ event, handler }) => {
      const id = next++;
      listeners.set(event, [...(listeners.get(event) ?? []), { id, handler }]);
      return id;
    },
    "plugin:event|unlisten": ({ event, eventId }) => void listeners.set(event, (listeners.get(event) ?? []).filter(({ id }) => id !== eventId)),
    "plugin:window|is_fullscreen": () => false,
  };

  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback: (callback) => {
      const id = next++;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: (id) => callbacks.delete(id),
    invoke: async (name, args = {}) => {
      // An IPC answer never comes within the call.
      await new Promise((later) => setTimeout(later));
      fake.calls.push([name === "team_call" ? args.method : name, copy(name === "team_call" ? args.args : args)]);
      if (!commands[name]) throw `the fake shell has no ${name}`;
      return copy(await commands[name](args)) ?? null;
    },
  };
}
