import { useEffect, useMemo, useState } from "react";
import { SearchResults } from "../backend/types";
import { backend, useModel } from "../model";
import { IS_MAC, MOD } from "../platform";
import { commandShortcut } from "../commands";
import { matchingSettings, PANES, settingLocation } from "../settingsCatalog";

interface Row {
  key: string;
  group: string;
  title: string;
  detail?: string;
  run(): void;
}

/**
 * ⌘K (Ctrl+K): search every project's work items, projects and modules, and run commands.
 * Settings are found too, and open at their row. Every word must match somewhere; the core ranks the results (`core/src/search.rs`).
 */
export function SearchPalette() {
  const model = useModel();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    let current = true;
    const words = query.trim();
    if (!words) {
      setResults(null);
      return;
    }
    backend.search(words, 30).then(
      (found) => current && setResults(found),
      () => current && setResults(null),
    );
    return () => {
      current = false;
    };
  }, [query]);

  const close = () => model.present(null);
  // The selected item, while an agent holds it: release it (⌥⌘L / Ctrl+Alt+L).
  const releaseRows = (): Row[] => {
    const held = model.tasks.find((task) => task.id === model.selectedId && task.agent && (task.agent_session === "working" || task.agent_session === "blocked"));
    if (!held) return [];
    const id = `${keyOf(held.project_id)}-${held.number}`;
    return [{ key: "c-release", group: "Commands", title: `Release ${id} from ${held.agent}`, detail: IS_MAC ? "⌥⌘L" : "Ctrl+Alt+L", run: () => (close(), model.releaseTask(held)) }];
  };
  const keyOf = (projectId: string) => model.projects.find((p) => p.id === projectId)?.key ?? "";

  const rows = useMemo<Row[]>(() => {
    const words = query.trim().toLowerCase();
    const open = model.home ? undefined : model.projects.find((project) => project.id === model.projectId);
    const commands: Row[] = [
      { key: "c-new", group: "Commands", title: "New work item", detail: `${MOD}N`, run: () => (close(), model.createTask()) },
      { key: "c-project", group: "Commands", title: "New project", run: () => model.newProject() },
      { key: "c-home", group: "Commands", title: "Go home", detail: `${MOD}0`, run: () => (close(), model.goHome()) },
      { key: "c-overview", group: "Commands", title: "Show overview", run: () => (close(), model.setView("overview")) },
      { key: "c-board", group: "Commands", title: "Show board", run: () => (close(), model.setDisplay({ ...model.display, layout: "board" }), model.setView("board")) },
      { key: "c-list", group: "Commands", title: "Show list", run: () => (close(), model.setDisplay({ ...model.display, layout: "list" }), model.setView("board")) },
      { key: "c-sidebar", group: "Commands", title: "Hide or show the sidebar", detail: `${MOD}S`, run: () => (close(), model.toggleSidebar()) },
      { key: "c-page-frame", group: "Commands", title: `${model.settings.pageFrame ? "Hide" : "Show"} page frame`, detail: commandShortcut("page-frame") ?? undefined, run: () => (close(), model.setSettings({ ...model.settings, pageFrame: !model.settings.pageFrame })) },
      { key: "c-all-projects", group: "Commands", title: "All projects", detail: commandShortcut("all-projects") ?? undefined, run: () => model.toggleProjectList() },
      { key: "c-shortcuts", group: "Commands", title: "Keyboard shortcuts", detail: `${MOD}/`, run: () => model.present({ kind: "shortcuts" }) },
      { key: "c-backup", group: "Commands", title: "Back up now", run: () => (close(), model.backupNow()) },
      { key: "c-archived", group: "Commands", title: "Show archived work items", run: () => (close(), model.setView("archived")) },
      { key: "c-lane", group: "Commands", title: "New lane", run: () => model.newLane() },
      { key: "c-modules", group: "Commands", title: "Show modules", run: () => (close(), model.setView("modules")) },
      { key: "c-labels", group: "Commands", title: "Show labels", run: () => (close(), model.setView("labels")) },
      { key: "c-theme", group: "Commands", title: "Edit theme", detail: `${IS_MAC ? "⇧⌘" : "Ctrl+Shift+"}T`, run: () => model.present({ kind: "themeEditor" }) },
      ...(open
        ? [
            { key: "c-icon", group: "Commands", title: `Change icon of ${open.name}`, detail: commandShortcut("change-icon") ?? undefined, run: () => model.present({ kind: "projectIcon", projectId: open.id }) },
            { key: "c-rename-project", group: "Commands", title: `Rename ${open.name}`, detail: commandShortcut("rename-project") ?? undefined, run: () => (close(), model.renameProject(open)) },
          ]
        : []),
      { key: "c-commit-date", group: "Commands", title: `${model.settings.showCommitDate ? "Hide" : "Show"} commit dates`, detail: commandShortcut("commit-date") ?? undefined, run: () => (close(), model.setSettings({ ...model.settings, showCommitDate: !model.settings.showCommitDate })) },
      { key: "c-settings", group: "Commands", title: "Settings", detail: `${MOD},`, run: () => model.present({ kind: "settings" }) },
      { key: "c-connectors", group: "Commands", title: "Connectors", run: () => model.present({ kind: "connectors" }) },
      ...(model.connectors.length ? [{ key: "c-run-connectors", group: "Commands", title: "Run all connectors", detail: IS_MAC ? "⌥⌘R" : "Ctrl+Alt+Shift+R", run: () => (close(), model.runAllConnectors()) }] : []),
      { key: "c-export", group: "Commands", title: "Export all data", run: () => (close(), model.exportData(null)) },
      { key: "c-import", group: "Commands", title: "Import data", run: () => (close(), model.importData()) },
      { key: "c-data-file", group: "Commands", title: "Show data file", run: () => (close(), model.showDataFile()) },
      { key: "c-backups", group: "Commands", title: "Show backups", run: () => (close(), model.showBackups()) },
      { key: "c-workspace", group: "Commands", title: "Add workspace", run: () => model.present({ kind: "addWorkspace" }) },
      ...releaseRows(),
    ].filter((row) => !words || words.split(/\s+/).every((word) => row.title.toLowerCase().includes(word)));
    // Each pane and each setting, a connector's own included; only once something is typed.
    const settings: Row[] = [
      ...PANES.map(({ pane, label }) => ({ key: `s-pane-${pane}`, group: "Settings", title: `${label} settings`, run: () => model.present({ kind: "settings", pane }) })).filter(
        (row) => words && words.split(/\s+/).every((word) => row.title.toLowerCase().includes(word)),
      ),
      ...matchingSettings(query, model.connectors).map((entry) => ({
        key: `s-${entry.id}`,
        group: "Settings",
        title: entry.title,
        detail: settingLocation(entry),
        run: () => model.present(entry.connector ? { kind: "connectors", id: entry.connector } : { kind: "settings", reveal: entry.id }),
      })),
    ];
    if (!results) {
      // An empty query lists the projects, to switch quickly.
      const projects = model.projects.map((project) => ({
        key: `p-${project.id}`,
        group: "Projects",
        title: project.name,
        detail: project.key,
        run: () => (close(), model.openProject(project.id)),
      }));
      return words ? [...commands, ...settings] : [...projects, ...commands];
    }
    return [
      ...results.tasks.map((task) => ({
        key: `t-${task.id}`,
        group: "Work items",
        title: task.title,
        detail: `${keyOf(task.project_id)}-${task.number}`,
        run: () => {
          close();
          const open = task.project_id === model.projectId ? Promise.resolve() : model.openProject(task.project_id);
          open.then(() => useModel.getState().select(task.id));
        },
      })),
      ...results.projects.map((project) => ({
        key: `p-${project.id}`,
        group: "Projects",
        title: project.name,
        detail: project.key,
        run: () => (close(), model.openProject(project.id)),
      })),
      ...results.modules.map((module) => ({
        key: `m-${module.id}`,
        group: "Modules",
        title: module.name,
        detail: keyOf(module.project_id),
        run: () => (close(), model.openProject(module.project_id)),
      })),
      ...commands,
      ...settings,
    ];
    // `close` and `keyOf` read the model passed in; the rows only change with these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [results, query, model.projects, model.projectId, model.tasks, model.selectedId, model.connectors]);

  useEffect(() => setActive(0), [rows.length, query]);

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") setActive((at) => Math.min(at + 1, rows.length - 1));
    else if (event.key === "ArrowUp") setActive((at) => Math.max(at - 1, 0));
    else if (event.key === "Enter") rows[active]?.run();
    else if (event.key === "Escape") close();
    else return;
    event.preventDefault();
  };

  return (
    <div className="backdrop top" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search">
        <input
          className="palette-input"
          placeholder="Search work items, projects, modules, or run a command"
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKey}
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-results"
          aria-activedescendant={rows[active]?.key}
        />
        <div className="palette-results" id="palette-results" role="listbox">
          {rows.map((row, index) => (
            <div key={row.key}>
              {(index === 0 || rows[index - 1].group !== row.group) && <div className="palette-group">{row.group}</div>}
              <div
                id={row.key}
                role="option"
                aria-selected={index === active}
                className={`palette-row${index === active ? " active" : ""}`}
                onMouseMove={() => setActive(index)}
                onClick={row.run}
              >
                <span className="palette-title">{row.title}</span>
                {row.detail && <span className="palette-detail">{row.detail}</span>}
              </div>
            </div>
          ))}
          {rows.length === 0 && <div className="empty">Nothing matches “{query}”.</div>}
        </div>
      </div>
    </div>
  );
}
