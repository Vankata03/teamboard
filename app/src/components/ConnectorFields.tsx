import { useEffect, useRef, useState } from "react";
import { ConnectorField, ConnectorInfo, ConnectorOption, ConnectorValue } from "../backend/types";
import { desktop, useModel } from "../model";

/** Only the desktop app runs connectors, and only there does this show. */
const hub = () => desktop!.connectors;

const message = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

/** `saved`, or what was just picked while its save is on its way, so the control doesn't jump back. */
function usePicked<T>(saved: T, save: (value: T) => unknown): [T, (value: T) => void] {
  const [picked, setPicked] = useState<{ value: T } | null>(null);
  const pick = async (value: T) => {
    const mine = { value };
    setPicked(mine);
    await save(value);
    setPicked((now) => (now === mine ? null : now));
  };
  return [picked ? picked.value : saved, pick];
}

/** A checkbox whose change is saved by `save`, which ends once the saved value is loaded again. */
export function SavedCheckbox({ checked, label, save }: { checked: boolean; label?: string; save(on: boolean): Promise<void> }) {
  const [shown, pick] = usePicked(checked, save);
  return <input type="checkbox" aria-label={label} checked={shown} onChange={(event) => pick(event.target.checked)} />;
}

interface Props {
  connector: ConnectorInfo;
  field: ConnectorField;
  /** The project these settings are for; left out for the connector's own. */
  projectId?: string;
  value?: ConnectorValue;
  /** From Validate or the last run, when it points at this field. */
  error?: string;
}

/**
 * One setting of a connector, drawn from its manifest field: the control its type asks for, then an
 * error or its help. Every change saves at once; the core checks the value.
 */
export function ConnectorFieldRow({ connector, field, projectId, value, error }: Props) {
  const { projects, lanes, labels, modules, loadConnectors, openExternal } = useModel();
  const [refused, setRefused] = useState("");
  const id = `connector-${connector.id}-${projectId ?? "own"}-${field.key}`;

  const save = async (next: unknown) => {
    try {
      await hub().setValue(connector.id, field.key, next === null ? null : JSON.stringify(next), projectId ?? null);
      setRefused("");
    } catch (failure) {
      setRefused(message(failure));
    }
    await loadConnectors();
  };
  const saveText = (text: string) => save(text.trim() || null);

  const json = value?.value_json ?? field.default_json;
  const current: unknown = json ? JSON.parse(json) : null;
  const text = typeof current === "string" || typeof current === "number" ? String(current) : "";
  const prompt = field.placeholder || (field.required ? "Required" : "Optional");

  const control = () => {
    switch (field.kind) {
      case "secret":
        return <SecretInput id={id} saved={value?.secret_saved ?? false} save={save} />;
      case "toggle":
        return null;
      case "choice":
        return <ChoiceInput id={id} connector={connector} field={field} selected={text} save={saveText} />;
      case "project":
        return <Select id={id} selected={text} options={projects.map((project) => ({ value: project.key, label: project.name }))} save={saveText} />;
      case "lane":
      case "label":
      case "module": {
        // The project's names to pick from; typed when the setting is the connector's own.
        if (!projectId) break;
        const names = { lane: lanes, label: labels, module: modules }[field.kind].map((each) => ({ value: each.name, label: each.name }));
        return <Select id={id} selected={text} options={names} save={saveText} />;
      }
      case "mapping":
        return <MappingInput label={field.label} mapping={(current as Record<string, string> | null) ?? {}} save={(mapping) => save(Object.keys(mapping).length ? mapping : null)} />;
      case "list": {
        const saveLines = (typed: string) => {
          const items = typed.split("\n").map((line) => line.trim()).filter(Boolean);
          return save(items.length ? items : null);
        };
        return <TextInput id={id} lines text={Array.isArray(current) ? current.join("\n") : ""} prompt={field.placeholder || "One per line"} save={saveLines} />;
      }
      case "number":
        return <TextInput id={id} text={text} prompt={prompt} save={(typed) => save(!typed.trim() ? null : Number.isFinite(Number(typed)) ? Number(typed) : typed.trim())} />;
      case "file":
      case "folder": {
        const choose = async () => {
          try {
            const path = await desktop!.machine.pickPath(field.kind === "folder", text || null);
            if (path) await saveText(path);
          } catch (failure) {
            setRefused(message(failure));
          }
        };
        return (
          <div className="connector-inline">
            <TextInput id={id} text={text} prompt={`Full path to the ${field.kind}`} save={saveText} />
            <button className="button small" aria-label={`Choose ${field.label}`} onClick={choose}>
              Choose…
            </button>
          </div>
        );
      }
    }
    return <TextInput id={id} text={text} prompt={prompt} save={saveText} />;
  };

  return (
    <div className="field connector-field">
      {field.kind === "toggle" ? (
        <label className="choice">
          <SavedCheckbox checked={current === true} save={save} />
          {field.label}
        </label>
      ) : (
        <>
          {field.kind === "mapping" ? <span>{field.label}</span> : <label htmlFor={id}>{field.label}</label>}
          {control()}
        </>
      )}
      {refused || error ? (
        <small className="connector-error" role="alert">
          {refused || error}
        </small>
      ) : (
        field.help && <small>{field.help}</small>
      )}
      {field.link && (
        <button className="connector-link" onClick={() => openExternal(field.link)}>
          {field.link}
        </button>
      )}
    </div>
  );
}

/**
 * Text that saves on Return (one line), when the field loses focus, and when it goes away with
 * something typed: its row folds, or the dialog closes with the caret still in it.
 */
export function TextInput({ id, text, prompt, lines, label, save }: { id?: string; text: string; prompt?: string; lines?: boolean; label?: string; save(text: string): unknown }) {
  const [draft, setDraft] = useState<string | null>(null);
  const latest = useRef({ draft, text, save });
  latest.current = { draft, text, save };
  const commit = () => {
    const { draft, text, save } = latest.current;
    if (draft === null) return;
    latest.current.draft = null;
    setDraft(null);
    if (draft !== text) save(draft);
  };
  const leave = useRef(commit);
  leave.current = commit;
  useEffect(() => () => leave.current(), []);

  const shared = {
    id,
    "aria-label": label,
    value: draft ?? text,
    placeholder: prompt,
    spellCheck: false,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.target.value),
    onBlur: commit,
  };
  return lines ? <textarea rows={3} {...shared} /> : <input {...shared} onKeyDown={(event) => event.key === "Enter" && commit()} />;
}

/** A menu that also shows a saved value it doesn't list. */
function Select({ id, selected, options, required, save }: { id: string; selected: string; options: ConnectorOption[]; required?: boolean; save(value: string): unknown }) {
  const [shown, pick] = usePicked(selected, save);
  const all = shown && !options.some((option) => option.value === shown) ? [{ value: shown, label: shown }, ...options] : options;
  return (
    <select id={id} value={shown} onChange={(event) => pick(event.target.value)}>
      {(!required || !shown) && <option value="">None</option>}
      {all.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

/** The field's options, or ones the connector looks up (`options_from`), loaded when asked: that runs its program. */
function ChoiceInput({ id, connector, field, selected, save }: { id: string; connector: ConnectorInfo; field: ConnectorField; selected: string; save(value: string): unknown }) {
  const [loaded, setLoaded] = useState<ConnectorOption[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  if (!field.options_from) return <Select id={id} selected={selected} required={field.required} options={field.options.map((value) => ({ value, label: value }))} save={save} />;

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      setLoaded(await hub().options(connector.id, field.options_from));
    } catch (failure) {
      setError(message(failure));
    }
    setLoading(false);
  };
  return (
    <>
      <div className="connector-inline">
        <Select id={id} selected={selected} required={field.required} options={loaded ?? []} save={save} />
        <button className="button small" disabled={loading} onClick={load}>
          {loading ? "Loading…" : loaded ? "Reload choices" : "Load choices"}
        </button>
      </div>
      {error && <small className="connector-error">{error}</small>}
    </>
  );
}

/** A secret: never shown once saved, only that it is, with Replace and Remove. */
function SecretInput({ id, saved, save }: { id: string; saved: boolean; save(value: string | null): Promise<void> }) {
  const [replacing, setReplacing] = useState(false);
  const [draft, setDraft] = useState("");
  const done = () => {
    setDraft("");
    setReplacing(false);
  };
  const commit = async () => {
    if (!draft) return;
    await save(draft);
    done();
  };
  if (saved && !replacing) {
    return (
      <div className="connector-inline">
        <span id={id} className="connector-saved">
          Saved
        </span>
        <button className="button small" onClick={() => setReplacing(true)}>
          Replace…
        </button>
        <button className="button small" onClick={() => save(null)}>
          Remove
        </button>
      </div>
    );
  }
  return (
    <div className="connector-inline">
      <input id={id} type="password" autoComplete="off" autoFocus={replacing} value={draft} placeholder={saved ? "New value" : "Not saved"} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => event.key === "Enter" && commit()} />
      <button className="button small" disabled={!draft} onClick={commit}>
        Save
      </button>
      {replacing && (
        <button className="button small" onClick={done}>
          Cancel
        </button>
      )}
    </div>
  );
}

/** A table from outside values to OpenBoard ones, like an issue tracker's statuses to lanes. */
function MappingInput({ label, mapping, save }: { label: string; mapping: Record<string, string>; save(mapping: Record<string, string>): void }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const add = () => {
    if (!from.trim() || !to.trim()) return;
    save({ ...mapping, [from.trim()]: to.trim() });
    setFrom("");
    setTo("");
  };
  return (
    <div className="connector-mapping" role="group" aria-label={label}>
      {Object.keys(mapping)
        .sort()
        .map((key) => (
          <div key={key} className="connector-inline">
            <span>{key}</span>
            <span aria-hidden>→</span>
            <span>{mapping[key]}</span>
            <button className="button small" aria-label={`Remove ${key}`} onClick={() => save(Object.fromEntries(Object.entries(mapping).filter(([other]) => other !== key)))}>
              Remove
            </button>
          </div>
        ))}
      <div className="connector-inline">
        <input aria-label={`${label}: from`} placeholder="From" value={from} onChange={(event) => setFrom(event.target.value)} />
        <span aria-hidden>→</span>
        <input aria-label={`${label}: to`} placeholder="To" value={to} onChange={(event) => setTo(event.target.value)} onKeyDown={(event) => event.key === "Enter" && add()} />
        <button className="button small" disabled={!from.trim() || !to.trim()} onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}
