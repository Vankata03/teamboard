import { useEffect, useMemo, useState } from "react";
import { SearchResults } from "../backend/types";
import { backend, useModel } from "../model";
import { matchingCommands, PaletteCommand, paletteCommands, startsLikeCommand } from "../paletteCommands";
import { matchingSettings, PANES, settingLocation, words } from "../settingsCatalog";

interface Row {
  key: string;
  group: string;
  title: string;
  detail?: string;
  run(): void;
}

/**
 * ⌘K (Ctrl+K): search every project's work items, projects and modules, and run commands
 * (`paletteCommands.ts`). Settings are found too, and open at their row. Every word must match
 * somewhere; the core ranks the results (`core/src/search.rs`). With nothing typed it lists the
 * projects, to switch quickly.
 */
export function SearchPalette() {
  const model = useModel();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    let current = true;
    const text = query.trim();
    if (!text) {
      setResults(null);
      return;
    }
    backend.search(text, 40).then(
      (found) => current && setResults(found),
      () => current && setResults(null),
    );
    return () => {
      current = false;
    };
  }, [query]);

  const close = () => model.present(null);

  const rows = useMemo<Row[]>(() => {
    const keyOf = (projectId: string) => model.projects.find((p) => p.id === projectId)?.key ?? "";
    const commands = paletteCommands(model);
    const commandRow = (command: PaletteCommand): Row => ({
      key: `c-${command.id}`,
      group: "Commands",
      title: command.title,
      detail: command.shortcut ?? undefined,
      run: () => (close(), void command.run()),
    });
    const projectRows = (projects: typeof model.projects): Row[] =>
      projects.map((project) => ({ key: `p-${project.id}`, group: "Projects", title: project.name, detail: project.key, run: () => (close(), void model.openProject(project.id)) }));
    if (!query.trim()) {
      return [...projectRows(model.projects), ...commands.filter((command) => command.id === "new-task" || command.id === "new-project").map(commandRow)];
    }

    const found = matchingCommands(query, commands);
    const wanted = words(query);
    // Each pane and each setting, a connector's own included.
    const settings: Row[] = [
      ...PANES.filter(({ label }) => wanted.length > 0 && wanted.every((word) => words(`${label} settings`).some((each) => each.startsWith(word)))).map(({ pane, label }) => ({
        key: `s-pane-${pane}`,
        group: "Settings",
        title: `${label} settings`,
        run: () => model.present({ kind: "settings", pane }),
      })),
      ...matchingSettings(query, model.connectors).map((entry) => ({
        key: `s-${entry.id}`,
        group: "Settings",
        title: entry.title,
        detail: settingLocation(entry),
        run: () => model.present(entry.connector ? { kind: "connectors", id: entry.connector } : { kind: "settings", reveal: entry.id }),
      })),
    ];
    const data: Row[] = results
      ? [
          ...results.tasks.map((task) => ({ key: `t-${task.id}`, group: "Work items", title: task.title, detail: `${keyOf(task.project_id)}-${task.number}`, run: () => (close(), void model.openTask(task)) })),
          ...projectRows(results.projects),
          ...results.modules.map((module) => ({ key: `m-${module.id}`, group: "Modules", title: module.name, detail: keyOf(module.project_id), run: () => (close(), void model.openModule(module)) })),
        ]
      : [];
    const actions = found.map(commandRow);
    return startsLikeCommand(query, found) ? [...actions, ...data, ...settings] : [...data, ...actions, ...settings];
    // `close` only reads the model.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [results, query, model]);

  useEffect(() => setActive(0), [rows.length, query]);

  const move = (to: number) => {
    const at = Math.max(0, Math.min(to, rows.length - 1));
    setActive(at);
    document.getElementById(rows[at]?.key)?.scrollIntoView({ block: "nearest" });
  };
  const onKey = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") move(active + 1);
    else if (event.key === "ArrowUp") move(active - 1);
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
