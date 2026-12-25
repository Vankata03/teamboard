import { CSSProperties, useEffect, useRef, useState } from "react";
import { withShortcut } from "../commands";
import { DRAFT_ID, server, useModel } from "../model";
import { blendRef, connectPager, isLoaded, pageOf, projectOfPage, stripRef, trackRef, usePager } from "../pager";
import { useWindowTint } from "../theme";
import { newWorkspace } from "../session";
import { DRAG_REGION } from "../window";
import { ProjectIcon } from "./IconPicker";
import { NewProjectPage, PlusPage } from "./NewProjectPage";
import { Menu } from "./Menu";
import { ProjectBar } from "./ProjectBar";
import { SidebarSections } from "./SidebarSections";

/** How long the pointer may be off the peeking sidebar, to cross a gap to a menu or come back. */
const GRACE_MS = 350;
const CLOSE_MS = 160;

/**
 * The sidebar: Home and the projects, the open project's sections, and the project bar. Hidden
 * (Ctrl+S, ⌘S), it slides in over the page while the pointer is at the window's left edge.
 */
export function Sidebar() {
  const model = useModel();
  const { projects, projectId, home, projectDraft, sidebarHidden, sidebarWidth, settings, presentation } = model;
  const leading = usePager((state) => state.leading ?? state.anchor);
  const leavingDraft = usePager((state) => state.leavingDraft);
  const tint = useWindowTint(projectOfPage(leading ?? pageOf(model), model, leavingDraft), settings.themeTint, settings.appearance);
  const nav = useRef<HTMLElement>(null);
  const [peek, setPeek] = useState<"no" | "open" | "closing">("no");
  const [inside, setInside] = useState(false);
  const [dragging, setDragging] = useState(false);

  useEffect(() => connectPager(nav.current!), []);
  useEffect(() => setPeek("no"), [sidebarHidden, settings.sidebarPeeks]);

  // What was opened from the peeking sidebar keeps it: a menu, the project list, the New Project form.
  const held = presentation !== null || projectDraft !== null || dragging;
  useEffect(() => {
    if (peek !== "open" || inside || held) return;
    const timer = window.setInterval(() => {
      // The workspace menu is the system's: the pointer is on it, not on the sidebar.
      if (!nav.current?.querySelector("select:open")) setPeek("closing");
    }, GRACE_MS);
    return () => window.clearInterval(timer);
  }, [peek, inside, held]);
  useEffect(() => {
    if (peek !== "closing") return;
    const timer = window.setTimeout(() => setPeek("no"), CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [peek]);

  const peeking = sidebarHidden && peek !== "no";
  const current = model.workspaces?.workspaces.find((workspace) => workspace.id === model.workspaces?.current);
  const attention = model.connectors.filter((connector) => connector.attention && !connector.running);
  const style: CSSProperties = { width: sidebarWidth, ...(peeking ? (tint.window ?? { background: "var(--bg)" }) : {}) };

  return (
    <>
      {sidebarHidden && settings.sidebarPeeks && !peeking && (
        <div
          className="peek-edge"
          aria-hidden="true"
          onPointerEnter={(event) => {
            // Not while something is being dragged along the edge.
            if (event.buttons !== 0) return;
            setInside(true);
            setPeek("open");
          }}
        />
      )}
      <nav
        ref={nav}
        className={`sidebar${tint.sidebarClass}${peeking ? " peeking" : ""}${peek === "closing" ? " closing" : ""}`}
        aria-label="Projects"
        hidden={sidebarHidden && !peeking}
        style={style}
        onPointerEnter={() => {
          setInside(true);
          if (peek === "closing") setPeek("open");
        }}
        onPointerLeave={() => setInside(false)}
      >
        <div className="title-bar-row" {...DRAG_REGION} />
        {server ? <ServerWorkspaces /> : <WorkspaceSwitcher />}
        <button className={`sidebar-row${home ? " current" : ""}`} onClick={model.goHome} title={withShortcut("Home", "home")}>
          <span className="sidebar-key">⌂</span>
          Home
        </button>
        <div className="sidebar-middle">
          <div ref={trackRef} className="sidebar-track">
            <Pages>
              <div className="sidebar-title">Projects</div>
              <div className="sidebar-projects">
                {projects.map((project) => (
                  <button
                    key={project.id}
                    className={`sidebar-row${!home && project.id === projectId ? " current" : ""}`}
                    onClick={() => model.openProject(project.id)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      model.present({ kind: "projectMenu", projectId: project.id, x: event.clientX, y: event.clientY });
                    }}
                  >
                    <span className={`sidebar-key project-mark color-${project.color}`}>
                      <ProjectIcon icon={project.icon} />
                    </span>
                    {project.name}
                    <span className="sidebar-key trailing">{project.key}</span>
                  </button>
                ))}
              </div>
              {projects.length === 0 && <div className="empty">No projects in {current?.name ?? "this workspace"} yet.</div>}
            </Pages>
          </div>
        </div>
        <ProjectBar onDragging={setDragging} />
        <div className="sidebar-footer">
          <button className="button small" title={withShortcut("Settings", "settings")} onClick={() => model.present({ kind: "settings" })}>
            Settings
          </button>
          <button className="button small" title={withShortcut(sidebarHidden ? "Keep the sidebar open" : "Hide the sidebar", "sidebar")} onClick={model.toggleSidebar}>
            {sidebarHidden ? "Show" : "Hide"}
          </button>
          {attention.length > 0 && (
            <button className="button small connector-attention" title={attention.map((each) => `${each.name}: ${each.attention}`).join("\n")} onClick={() => model.present({ kind: "connectors" })}>
              Connectors need a look
            </button>
          )}
        </div>
      </nav>
      {!sidebarHidden && <SidebarHandle />}
    </>
  );
}

/**
 * The middle of the sidebar: the project list (`children`) over the open project's page, and the
 * page beside it while one slides in. The New Project form takes the whole middle.
 */
function Pages({ children }: { children: React.ReactNode }) {
  const model = useModel();
  const { anchor, neighbor, side, pages, leavingDraft } = usePager();
  const shown = pageOf(model);
  const resting = anchor ?? shown;
  const onDraft = resting === DRAFT_ID;
  const draft = model.projectDraft ?? leavingDraft;
  // The strip holds the project pages: the one at rest, and the one coming in. Beside the New
  // Project form there is only the other one, which moves with the project list over it.
  const strip = onDraft ? [{ id: neighbor, at: 0 }] : [{ id: resting, at: 0 }, ...(neighbor && neighbor !== DRAFT_ID ? [{ id: neighbor, at: side }] : [])];
  return (
    <>
      <div className="sidebar-scroll" inert={shown === DRAFT_ID} style={{ left: onDraft ? "-100%" : 0, visibility: onDraft && !neighbor ? "hidden" : undefined }}>
        {children}
        <div className="sidebar-strip">
          <div ref={stripRef}>
            {strip.map(({ id, at }) => {
              const project = model.projects.find((each) => each.id === id);
              if (!project) return null;
              const page = isLoaded(model, project.id) ? model : pages[project.id];
              // Only the page the model is on takes clicks and the keyboard.
              return (
                <div key={project.id} className={`sidebar-page${at ? " beside" : ""}`} style={at ? { left: `${at * 100}%` } : undefined} inert={project.id !== shown}>
                  {page && <SidebarSections project={project} pins={page.pins} tasks={page.tasks} modules={page.modules} labels={page.labels} />}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {(onDraft || neighbor === DRAFT_ID) && (
        <div className="sidebar-draft" style={{ left: onDraft ? 0 : "100%" }}>
          {draft ? <NewProjectPage draft={draft} leaving={!model.projectDraft} /> : <PlusPage />}
        </div>
      )}
    </>
  );
}

/** The next project's theme over the window or the page, fading in while its page slides in. */
export function ThemeBlend({ over }: { over: "window" | "page" }) {
  const neighbor = usePager((state) => state.neighbor);
  const leavingDraft = usePager((state) => state.leavingDraft);
  const project = useModel((state) => projectOfPage(neighbor, state, leavingDraft));
  const settings = useModel((state) => state.settings);
  const tint = useWindowTint(project, settings.themeTint, settings.appearance);
  if (!neighbor || settings.themeTint === "off" || (over === "page" && settings.themeTint === "sidebar")) return null;
  const style = tint[over] ?? { background: over === "window" ? "var(--bg)" : "var(--surface)" };
  return <div ref={blendRef} className="theme-blend" aria-hidden="true" style={style} />;
}

/** The sidebar's right edge: drag to resize it (210 to 320 pixels, kept between launches). */
function SidebarHandle() {
  const setWidth = useModel((state) => state.setSidebarWidth);
  const start = useRef<{ x: number; width: number } | null>(null);
  return (
    <div
      className="sidebar-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sidebar"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width: useModel.getState().sidebarWidth };
      }}
      onPointerMove={(event) => start.current && setWidth(start.current.width + event.clientX - start.current.x)}
      onPointerUp={() => (start.current = null)}
    />
  );
}

/** The user's workspaces on the team server, the open one's members, and the account. */
function ServerWorkspaces() {
  const { workspaces, me, may, openWorkspace, present } = useModel();
  if (!workspaces || !me) return null;
  const current = workspaces.workspaces.find((each) => each.id === workspaces.current);
  return (
    <div className="workspace-menu">
      <Menu
        className="button"
        title={`Workspace: ${current?.name ?? "none"}`}
        label={
          <>
            <span className="workspace-menu-name">{current?.name}</span>
            <span aria-hidden="true">▾</span>
          </>
        }
        items={[
          ...workspaces.workspaces.map((each) => ({ id: each.id, label: each.name, checked: each.id === workspaces.current, run: () => void (each.id !== workspaces.current && openWorkspace(each.id)) })),
          null,
          { label: "Members…", run: () => present({ kind: "members" }) },
          ...(may("createWorkspace") ? [{ label: "New workspace…", run: newWorkspace }] : []),
          null,
          { label: `Account: ${me.user.name}…`, run: () => present({ kind: "settings", pane: "account" }) },
        ]}
      />
    </div>
  );
}

/** The workspaces on this computer. */
function WorkspaceSwitcher() {
  const workspaces = useModel((state) => state.workspaces);
  const openWorkspace = useModel((state) => state.openWorkspace);
  const present = useModel((state) => state.present);
  if (!workspaces) return null;
  const ADD = "__add__";
  return (
    <label className="workspace-switcher">
      <span className="visually-hidden">Workspace</span>
      <select
        value={workspaces.current ?? ""}
        disabled={workspaces.pinned}
        title={workspaces.pinned ? "Started on one store (OPENBOARD_STORE)" : undefined}
        onChange={(event) => (event.target.value === ADD ? present({ kind: "addWorkspace" }) : openWorkspace(event.target.value))}
      >
        {workspaces.workspaces.map((workspace) => (
          <option key={workspace.id} value={workspace.id}>
            {workspace.name}
          </option>
        ))}
        <option value={ADD}>Add workspace…</option>
      </select>
    </label>
  );
}
