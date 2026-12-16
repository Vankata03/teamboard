import { useEffect, useState } from "react";
import { ItemLink, LinkKind, Task } from "../backend/types";
import { backend, useModel } from "../model";

type Choice = "blocks" | "blocked-by" | "relates" | "evidence";

const CHOICES: { value: Choice; label: string }[] = [
  { value: "blocks", label: "Blocks" },
  { value: "blocked-by", label: "Blocked by" },
  { value: "relates", label: "Relates to" },
  { value: "evidence", label: "Evidence (URL or path)" },
];

/** The item's links: what it blocks, what blocks it, related items, and evidence. */
export function Links({ task, projectKey }: { task: Task; projectKey: string }) {
  const { tasks, version, reload } = useModel();
  const [links, setLinks] = useState<ItemLink[]>([]);
  const [adding, setAdding] = useState(false);
  const [choice, setChoice] = useState<Choice>("blocks");
  const [target, setTarget] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Bumped after this panel's own changes: `version` moves only when another connection writes.
  const [changed, setChanged] = useState(0);

  useEffect(() => {
    let current = true;
    backend.itemLinks(task.id).then((list) => current && setLinks(list), () => undefined);
    return () => {
      current = false;
    };
  }, [task.id, version, changed]);

  const name = (id: string | null) => {
    const other = tasks.find((each) => each.id === id);
    return other ? `${projectKey}-${other.number} ${other.title}` : "A work item in another project";
  };
  const describe = (link: ItemLink): string => {
    if (link.kind === "evidence") return link.target_ref ?? "";
    const outgoing = link.source_item === task.id;
    const other = name(outgoing ? link.target_item : link.source_item);
    if (link.kind === "relates") return `Relates to ${other}`;
    return outgoing ? `Blocks ${other}` : `Blocked by ${other}`;
  };

  const add = async () => {
    if (!target.trim()) return;
    setError(null);
    try {
      // "Blocked by X" is stored as X blocks this item.
      const [source, kind, to]: [string, LinkKind, string] =
        choice === "blocked-by" ? [target, "blocks", task.id] : [task.id, choice as LinkKind, target.trim()];
      await backend.createItemLink(source, kind, to);
      setTarget("");
      setAdding(false);
      setChanged((n) => n + 1);
      await reload();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const remove = async (id: string) => {
    await backend.deleteItemLink(id).catch((failure) => setError(String(failure.message ?? failure)));
    setChanged((n) => n + 1);
    await reload();
  };

  const others = tasks.filter((each) => each.id !== task.id).sort((a, b) => a.number - b.number);
  return (
    <section className="links" aria-label="Links">
      <div className="links-header">
        <span>Links</span>
        {!adding && (
          <button className="button small" onClick={() => setAdding(true)}>
            Add link
          </button>
        )}
      </div>
      <ul className="links-list">
        {links.map((link) => (
          <li key={link.id} className={`link-row link-${link.kind}`}>
            <span className="link-text" title={describe(link)}>
              {describe(link)}
            </span>
            <button className="link-remove" aria-label={`Remove link: ${describe(link)}`} onClick={() => remove(link.id)}>
              ✕
            </button>
          </li>
        ))}
      </ul>
      {adding && (
        <div className="link-form">
          <select aria-label="Link kind" value={choice} onChange={(event) => (setChoice(event.target.value as Choice), setTarget(""))}>
            {CHOICES.map((each) => (
              <option key={each.value} value={each.value}>
                {each.label}
              </option>
            ))}
          </select>
          {choice === "evidence" ? (
            <input aria-label="Evidence" placeholder="https://… or a file path" value={target} onChange={(event) => setTarget(event.target.value)} onKeyDown={(event) => event.key === "Enter" && add()} />
          ) : (
            <select aria-label="Link target" value={target} onChange={(event) => setTarget(event.target.value)}>
              <option value="">Choose a work item…</option>
              {others.map((each) => (
                <option key={each.id} value={each.id}>
                  {projectKey}-{each.number} {each.title}
                </option>
              ))}
            </select>
          )}
          <button className="button small prominent" disabled={!target.trim()} onClick={add}>
            Add
          </button>
          <button className="button small" onClick={() => (setAdding(false), setError(null))}>
            Cancel
          </button>
        </div>
      )}
      {error && <div className="error">{error}</div>}
    </section>
  );
}
