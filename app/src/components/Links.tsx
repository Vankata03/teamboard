import { useEffect, useRef, useState } from "react";
import { copyText } from "../clipboard";
import { isWebLink } from "../backend/backend";
import { ItemLink, LinkKind, OutsideLink, Task } from "../backend/types";
import { backend, shell, useModel } from "../model";
import { ContextMenu, useOnlyOpen } from "./Menu";

type Choice = "blocks" | "blocked-by" | "relates" | "evidence";

const CHOICES: { value: Choice; label: string }[] = [
  { value: "blocks", label: "Blocks" },
  { value: "blocked-by", label: "Blocked by" },
  { value: "relates", label: "Relates to" },
  { value: "evidence", label: "Evidence (URL or path)" },
];

/** Asks the open panel's Links section for its Add link form (⌘L / Ctrl+L). */
export const ADD_LINK = "openboard:add-link";

/**
 * The item's links: what it blocks, what blocks it, related items, and evidence. A linked item
 * opens on click, in its own project; web evidence opens in the browser, a path in its folder.
 */
export function Links({ task }: { task: Task }) {
  const { tasks, projects, version, reload, openTask, openExternal, noteRefusal } = useModel();
  const may = useModel((state) => state.may("edit", task.project_id));
  const [links, setLinks] = useState<ItemLink[]>([]);
  const [outside, setOutside] = useState<OutsideLink[]>([]);
  const connectors = useModel((state) => state.connectors);
  // Items of other projects that links point at, fetched once each.
  const [elsewhere, setElsewhere] = useState<Record<string, Task | null>>({});
  /** The outside link whose copy menu is open, and where. */
  const [copying, setCopying] = useState<{ link: OutsideLink; x: number; y: number } | null>(null);
  const root = useRef<HTMLElement>(null);
  useOnlyOpen(copying !== null, root, () => setCopying(null));
  const [adding, setAdding] = useState(false);
  const [choice, setChoice] = useState<Choice>("blocks");
  const [target, setTarget] = useState<Task | null>(null);
  const [evidence, setEvidence] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Bumped after this panel's own changes: `version` moves only when another connection writes.
  const [changed, setChanged] = useState(0);

  useEffect(() => {
    let current = true;
    backend.itemLinks(task.id).then((list) => current && setLinks(list), () => undefined);
    backend.outsideLinks(task.id).then((list) => current && setOutside(list), () => undefined);
    return () => {
      current = false;
    };
  }, [task.id, version, changed]);

  useEffect(() => {
    const open = () => may && setAdding(true);
    window.addEventListener(ADD_LINK, open);
    return () => window.removeEventListener(ADD_LINK, open);
  }, [may]);

  const other = (link: ItemLink) => (link.source_item === task.id ? link.target_item : link.source_item);
  useEffect(() => {
    const missing = links.map(other).filter((id): id is string => Boolean(id) && !tasks.some((each) => each.id === id) && !(id! in elsewhere));
    if (missing.length === 0) return;
    let current = true;
    Promise.all(missing.map((id) => backend.task(id).catch(() => null))).then((found) => {
      if (current) setElsewhere((known) => ({ ...known, ...Object.fromEntries(missing.map((id, at) => [id, found[at]])) }));
    });
    return () => {
      current = false;
    };
    // `other` reads only `task.id`, already covered through `links`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [links, tasks, elsewhere]);

  const find = (id: string | null) => (id ? (tasks.find((each) => each.id === id) ?? elsewhere[id] ?? null) : null);
  const label = (item: Task) => `${projects.find((p) => p.id === item.project_id)?.key ?? ""}-${item.number} ${item.title}`;
  const describe = (link: ItemLink): string => {
    if (link.kind === "evidence") return link.target_ref ?? "";
    const item = find(other(link));
    const name = item ? label(item) : "a work item that's gone";
    if (link.kind === "relates") return `Relates to ${name}`;
    return link.source_item === task.id ? `Blocks ${name}` : `Blocked by ${name}`;
  };
  const open = (link: ItemLink) => {
    if (link.kind === "evidence") return link.target_ref && openExternal(link.target_ref);
    const item = find(other(link));
    if (item) openTask(item);
  };

  const close = () => {
    setAdding(false);
    setTarget(null);
    setEvidence("");
    setError(null);
  };

  const add = async () => {
    const to = choice === "evidence" ? evidence.trim() : target?.id;
    if (!to) return;
    setError(null);
    try {
      // "Blocked by X" is stored as X blocks this item.
      const [source, kind, end]: [string, LinkKind, string] = choice === "blocked-by" ? [to, "blocks", task.id] : [task.id, choice as LinkKind, to];
      await backend.createItemLink(source, kind, end);
      close();
      setChanged((n) => n + 1);
      await reload();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      // The other item's project may be the one that's closed to changes.
      noteRefusal(failure, null);
    }
  };

  const remove = async (id: string) => {
    await backend.deleteItemLink(id).catch((failure) => setError(String(failure.message ?? failure)));
    setChanged((n) => n + 1);
    await reload();
  };

  return (
    <section ref={root} className="links" aria-label="Links">
      <div className="links-header">
        <span>Links</span>
        {may && !adding && (
          <button className="button small" onClick={() => setAdding(true)}>
            Add link
          </button>
        )}
      </div>
      <ul className="links-list">
        {links.map((link) => {
          const text = describe(link);
          const opens = link.kind === "evidence" ? Boolean(link.target_ref) : Boolean(find(other(link)));
          const hint = link.kind === "evidence" ? (isWebLink(text) ? "Open in the browser" : shell.pathHint) : "Open the work item";
          return (
            <li key={link.id} className={`link-row link-${link.kind}`}>
              <button className="link-text" title={`${text}\n${hint}`} disabled={!opens} onClick={() => open(link)}>
                {text}
              </button>
              {may && (
                <button className="link-remove" aria-label={`Remove link: ${text}`} onClick={() => remove(link.id)}>
                  ✕
                </button>
              )}
            </li>
          );
        })}
        {/* Made by connectors, so there's nothing to remove here. */}
        {outside.map((link) => {
          const text = `${connectors.find((each) => each.id === link.connector)?.name ?? link.connector}: ${link.outside_id}`;
          return (
            <li key={link.id} className="link-row link-outside">
              {/* Not `disabled` without an address: a disabled button takes no right-click. */}
              <button
                className="link-text"
                title={link.url ? `${text}\nOpen in the browser` : text}
                aria-disabled={!isWebLink(link.url)}
                onClick={() => isWebLink(link.url) && openExternal(link.url)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setCopying({ link, x: event.clientX, y: event.clientY });
                }}
              >
                {text}
              </button>
              <button
                className="link-remove"
                aria-haspopup="menu"
                aria-label={`Copy ${link.outside_id}…`}
                title="Copy the ID or link"
                onClick={(event) => {
                  const box = event.currentTarget.getBoundingClientRect();
                  setCopying({ link, x: box.left, y: box.bottom + 4 });
                }}
              >
                ⋯
              </button>
            </li>
          );
        })}
      </ul>
      {copying && (
        <ContextMenu
          label={`${copying.link.outside_id} actions`}
          items={[
            { label: `Copy ${copying.link.outside_id}`, run: () => copyText(copying.link.outside_id) },
            ...(copying.link.url ? [{ label: "Copy link", run: () => copyText(copying.link.url) }] : []),
          ]}
          x={copying.x}
          y={copying.y}
          onClose={() => setCopying(null)}
        />
      )}
      {adding && (
        <div
          className="link-form"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            // Closes the form only, not the panel around it.
            event.preventDefault();
            close();
          }}
        >
          <select aria-label="Link kind" value={choice} onChange={(event) => setChoice(event.target.value as Choice)}>
            {CHOICES.map((each) => (
              <option key={each.value} value={each.value}>
                {each.label}
              </option>
            ))}
          </select>
          {choice === "evidence" ? (
            <input aria-label="Evidence" autoFocus placeholder="https://… or a file path" value={evidence} onChange={(event) => setEvidence(event.target.value)} onKeyDown={(event) => event.key === "Enter" && add()} />
          ) : (
            <TargetPicker task={task} target={target} label={label} onPick={setTarget} />
          )}
          <button className="button small prominent" disabled={choice === "evidence" ? !evidence.trim() : !target} onClick={add}>
            Add
          </button>
          <button className="button small" onClick={close}>
            Cancel
          </button>
        </div>
      )}
      {error && <div className="error">{error}</div>}
    </section>
  );
}

/**
 * Finds the item to link to: the open project's items while the field is empty, then a search of
 * every project (ids like `WEB-12` match too).
 */
function TargetPicker({ task, target, label, onPick }: { task: Task; target: Task | null; label(item: Task): string; onPick(item: Task | null): void }) {
  const tasks = useModel((state) => state.tasks);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Task[] | null>(null);

  useEffect(() => {
    if (!query.trim()) {
      setFound(null);
      return;
    }
    let current = true;
    const timer = window.setTimeout(() => {
      backend.search(query, 20).then((results) => current && setFound(results.tasks), () => undefined);
    }, 120);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  if (target) {
    return (
      <div className="link-target-chosen">
        <span title={label(target)}>{label(target)}</span>
        <button className="link-remove" aria-label="Choose another work item" onClick={() => onPick(null)}>
          ✕
        </button>
      </div>
    );
  }
  const choices = (found ?? [...tasks].sort((a, b) => a.number - b.number)).filter((each) => each.id !== task.id).slice(0, 12);
  return (
    <div className="link-picker">
      <input aria-label="Link target" placeholder="Search work items in any project…" value={query} autoFocus onChange={(event) => setQuery(event.target.value)} />
      <div className="link-choices" role="listbox" aria-label="Work items">
        {choices.map((each) => (
          <button key={each.id} role="option" aria-selected={false} className="link-choice" onClick={() => onPick(each)}>
            {label(each)}
          </button>
        ))}
        {choices.length === 0 && <div className="empty">No matching work items</div>}
      </div>
    </div>
  );
}
