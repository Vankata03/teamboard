import { useEffect, useRef, useState } from "react";
import { copyText } from "../clipboard";
import { isWebLink } from "../backend/backend";
import { ConnectorAction, ConnectorAnswer, ConnectorInfo, ConnectorProposal } from "../backend/types";
import { desktop, shell, useModel } from "../model";
import { ConnectorFieldRow, SavedCheckbox, TextInput } from "./ConnectorFields";
import { modeTitle, relativeTime, summary } from "./connectorText";
import { Modal } from "./Dialogs";
import { Menu, MenuItem } from "./Menu";

/** Only the desktop app runs connectors, and only there does this show. */
const hub = () => desktop!.connectors;

const message = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
const bare = (label: string) => label.replace(/…$/, "");

/** What the dialog shows over its list: one step at a time, each going back to the list. */
type Step =
  | { kind: "add"; folder: string; proposal: ConnectorProposal }
  | { kind: "log"; id: string; name: string }
  | { kind: "permissions"; id: string }
  | { kind: "remove" | "reset"; id: string };

/**
 * Connectors: every installed one as a row that folds open to its settings, how it runs, Validate,
 * its actions, Run now, the log, Reset and Remove. Add connector… shows what one asks for first.
 */
export function ConnectorsDialog({ id }: { id?: string }) {
  const { connectors, connectorsRun, runAllConnectors, loadConnectors, present } = useModel();
  const [step, setStep] = useState<Step | null>(null);
  const [error, setError] = useState("");
  // Rows that need a look open on their own.
  const [open, setOpen] = useState<string[]>(() => [...connectors.filter((each) => each.attention).map((each) => each.id), ...(id ? [id] : [])]);
  useEffect(() => {
    void loadConnectors();
  }, [loadConnectors]);

  const attempt = async (work: () => Promise<unknown>) => {
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(message(failure));
    }
    await loadConnectors();
  };
  const choose = () =>
    attempt(async () => {
      const folder = await desktop!.machine.pickPath(true, null);
      if (folder) setStep({ kind: "add", folder, proposal: await hub().inspect(folder) });
    });
  const back = () => setStep(null);

  if (step?.kind === "add") {
    const { folder, proposal } = step;
    const add = async () => {
      await attempt(async () => {
        const added = await hub().add(folder);
        setOpen((ids) => [...ids, added.id]);
      });
      back();
    };
    return <AddStep proposal={proposal} add={add} back={back} />;
  }
  const subject = step && "id" in step ? connectors.find((each) => each.id === step.id) : undefined;
  if (step?.kind === "log") return <LogStep id={step.id} name={step.name} back={back} />;
  if (step?.kind === "permissions" && subject) return <PermissionsStep connector={subject} back={back} />;
  if ((step?.kind === "remove" || step?.kind === "reset") && subject) {
    const clear = async () => {
      await attempt(async () => {
        const untidy = await (step.kind === "remove" ? hub().remove(subject.id) : hub().reset(subject.id));
        if (untidy) throw new Error(`${subject.name} was ${step.kind === "remove" ? "removed" : "reset"}, but it couldn't tidy up outside OpenBoard: ${untidy}`);
      });
      back();
    };
    return <ClearStep kind={step.kind} connector={subject} clear={clear} back={back} />;
  }

  return (
    <Modal title="Connectors" wide>
      {connectors.length === 0 ? (
        <p className="dialog-message">Connectors keep OpenBoard in step with your other devices and the services you use. Add one from its folder.</p>
      ) : (
        <ul className="connector-list">
          {connectors.map((connector) => (
            <ConnectorRow
              key={connector.id}
              connector={connector}
              open={open.includes(connector.id)}
              onToggle={() => setOpen((ids) => (ids.includes(connector.id) ? ids.filter((each) => each !== connector.id) : [...ids, connector.id]))}
              attempt={attempt}
              show={setStep}
            />
          ))}
        </ul>
      )}
      {!connectorsRun && <p className="settings-path">Another OpenBoard process runs the connectors now (another window, or openboard connector serve).</p>}
      <p className="settings-path">A connector is a program in a folder, with a connector.json that says what it asks for. It runs as you: OpenBoard limits what it does here, not on your computer.</p>
      {error && (
        <p className="connector-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-buttons">
        <button className="button" onClick={choose}>
          Add connector…
        </button>
        {connectors.length > 0 && (
          <button className="button" disabled={!connectorsRun} onClick={runAllConnectors}>
            Run all
          </button>
        )}
        <button className="button prominent" onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

function ConnectorRow({ connector, open, onToggle, attempt, show }: { connector: ConnectorInfo; open: boolean; onToggle(): void; attempt(work: () => Promise<unknown>): Promise<void>; show(step: Step): void }) {
  const { connectorsRun, projects, openExternal } = useModel();
  const [answer, setAnswer] = useState<ConnectorAnswer | null>(null);
  const [busy, setBusy] = useState("");

  const ask = async (name: string, work: () => Promise<ConnectorAnswer>) => {
    setBusy(name);
    setAnswer(null);
    await attempt(async () => setAnswer(await work()));
    setBusy("");
  };
  const act = async (action: ConnectorAction) => {
    let input: string | null = null;
    if (action.input) {
      await attempt(async () => {
        input = await desktop!.machine.pickPath(action.input === "folder", null);
      });
      if (!input) return;
    }
    await ask(action.id, () => hub().runAction(connector.id, action.id, input));
  };
  // From Validate, or from the last run.
  const errorFor = (key: string) => {
    if (answer && !answer.ok && answer.setting === key) return answer.message;
    return connector.last_run?.setting === key ? connector.last_run.error : undefined;
  };
  const more: (MenuItem | null)[] = [
    { label: "Show log", run: () => show({ kind: "log", id: connector.id, name: connector.name }) },
    { label: "Show permissions", run: () => show({ kind: "permissions", id: connector.id }) },
    { label: "Show its folder", run: () => attempt(() => shell.revealPath(connector.folder)) },
    ...(isWebLink(connector.homepage) ? [{ label: "Open homepage", run: () => openExternal(connector.homepage) }] : []),
    null,
    { label: "Reset…", destructive: true, run: () => show({ kind: "reset", id: connector.id }) },
    { label: "Remove…", destructive: true, run: () => show({ kind: "remove", id: connector.id }) },
  ];
  const on = connector.projects.map((id) => projects.find((project) => project.id === id)?.name).filter(Boolean);

  return (
    <li className="connector" aria-label={connector.name}>
      <div className="connector-header">
        <button className="connector-title" aria-expanded={open} onClick={onToggle}>
          <span aria-hidden>{open ? "▾" : "▸"}</span>
          <span className="connector-name">
            <span>
              {connector.name} <small>{connector.version}</small>
            </span>
            <small className={connector.attention && !connector.running ? "connector-attention" : undefined}>{summary(connector)}</small>
          </span>
        </button>
        {connector.running && <progress aria-label={`${connector.name} progress`} value={connector.progress ?? undefined} />}
        <label className="choice" title={modeTitle(connector)}>
          <SavedCheckbox label={`Turn on ${connector.name}`} checked={connector.enabled} save={(on) => attempt(() => hub().setEnabled(connector.id, on, null))} />
          On
        </label>
      </div>
      {open && (
        <div className="connector-body">
          {connector.settings.map((field) => (
            <ConnectorFieldRow key={field.key} connector={connector} field={field} value={connector.values.find((value) => value.key === field.key)} error={errorFor(field.key)} />
          ))}
          {connector.mode === "schedule" ? <EveryPicker connector={connector} /> : <p className="settings-path">Runs: {modeTitle(connector).toLowerCase()}.</p>}
          {connector.project_settings.length > 0 && <p className="settings-path">Projects: {on.length ? on.join(", ") : "none yet. Turn it on in a project's settings."}</p>}
          {connector.question && !connector.running && <Question connector={connector} />}
          {answer && (
            <p className={answer.ok ? "connector-ok" : "connector-error"} role="status">
              {answer.message || "Done."}
            </p>
          )}
          <div className="preset-row">
            {connector.check && (
              <button className="button" disabled={busy !== ""} onClick={() => ask("check", () => hub().check(connector.id))}>
                {busy === "check" ? "Validating…" : "Validate"}
              </button>
            )}
            {connector.actions.map((action) => (
              <button key={action.id} className="button" disabled={busy !== "" || connector.running} onClick={() => act(action)}>
                {busy === action.id ? `${bare(action.label)}…` : action.label}
              </button>
            ))}
            {connector.running ? (
              <button className="button" onClick={() => attempt(() => hub().stopRun(connector.id))}>
                Stop
              </button>
            ) : (
              <button className="button" disabled={connector.missing.length > 0 || !connectorsRun} title={connector.missing.length ? `Needs ${connector.missing.join(", ")}` : undefined} onClick={() => attempt(() => hub().runNow(connector.id))}>
                Run now
              </button>
            )}
            <Menu label="⋯" title={`More for ${connector.name}`} items={more} />
          </div>
        </div>
      )}
    </li>
  );
}

/** What a run asked, with its choices; used on the row and over the window. */
function Question({ connector, onAnswered }: { connector: ConnectorInfo; onAnswered?(): void }) {
  const answerConnector = useModel((state) => state.answerConnector);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const question = connector.question!;
  const pick = async (action: string) => {
    setBusy(action);
    setError("");
    const failed = await answerConnector(connector.id, action);
    setBusy("");
    if (failed) setError(failed);
    else onAnswered?.();
  };
  return (
    <div className="connector-question" role="group" aria-label={question.title}>
      {!onAnswered && <strong>{question.title}</strong>}
      <p className="dialog-message">{question.message}</p>
      {error && <p className="connector-error">{error}</p>}
      <div className="preset-row">
        {question.choices.map((choice) => (
          <button key={choice.action} className={`button${choice.destructive ? " destructive" : ""}`} disabled={busy !== ""} onClick={() => pick(choice.action)}>
            {busy === choice.action ? `${bare(choice.label)}…` : choice.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** A connector's question over the window. Decide later leaves it on the connector's row. */
export function ConnectorQuestionDialog({ id }: { id: string }) {
  const { connectors, putOffQuestion, present } = useModel();
  // Kept, so the dialog stays whole while the picked action runs and the question goes.
  const [connector] = useState(() => connectors.find((each) => each.id === id && each.question));
  if (!connector) return null;
  const later = () => {
    putOffQuestion(connector);
    present(null);
  };
  return (
    <Modal title={connector.question!.title} onClose={later}>
      <p className="settings-path">{connector.name} asks:</p>
      <Question connector={connector} onAnswered={() => present(null)} />
      <div className="dialog-buttons">
        <button className="button" autoFocus onClick={later}>
          Decide later
        </button>
      </div>
    </Modal>
  );
}

const PACES: [every: string, seconds: number, label: string][] = [
  ["1m", 60, "Every minute"],
  ["5m", 300, "Every 5 minutes"],
  ["15m", 900, "Every 15 minutes"],
  ["30m", 1800, "Every 30 minutes"],
  ["1h", 3600, "Every hour"],
  ["6h", 21_600, "Every 6 hours"],
  ["1d", 86_400, "Every day"],
];

/** How often a scheduled connector runs: its own pace, a slower one, or a duration or cron line typed in. */
function EveryPicker({ connector }: { connector: ConnectorInfo }) {
  const loadConnectors = useModel((state) => state.loadConnectors);
  const [custom, setCustom] = useState(false);
  const [refused, setRefused] = useState("");
  const choices = PACES.filter(([, seconds]) => seconds >= connector.fastest_seconds).map(([every, , label]) => [every, label]);
  if (connector.fastest && !choices.some(([every]) => every === connector.fastest)) choices.unshift([connector.fastest, `As often as it allows (${connector.fastest})`]);
  const typed = custom || !choices.some(([every]) => every === connector.every);

  const save = async (every: string) => {
    try {
      await hub().setEvery(connector.id, !every.trim() || every.trim() === connector.fastest ? null : every.trim());
      setRefused("");
    } catch (failure) {
      setRefused(message(failure));
    }
    await loadConnectors();
  };
  const id = `connector-${connector.id}-every`;
  return (
    <div className="field connector-field">
      <label htmlFor={id}>How often</label>
      <select
        id={id}
        value={typed ? "custom" : connector.every}
        onChange={(event) => {
          setCustom(event.target.value === "custom");
          setRefused("");
          if (event.target.value !== "custom") void save(event.target.value);
        }}
      >
        {choices.map(([every, label]) => (
          <option key={every} value={every}>
            {label}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </select>
      {typed && (
        <>
          <TextInput label="Schedule" text={connector.every} prompt="0 9 * * 1-5 or 2h" save={save} />
          <small>A duration (30m, 2h) or a cron line in local time: minute, hour, day, month, weekday. 0 9 * * 1-5 is weekdays at 9.</small>
        </>
      )}
      {refused && (
        <small className="connector-error" role="alert">
          {refused}
        </small>
      )}
      {connector.next_run !== null && <small>Next run {connector.next_run - Date.now() < 60_000 ? "within a minute" : `${relativeTime(connector.next_run)}, ${new Date(connector.next_run).toLocaleString()}`}</small>}
    </div>
  );
}

/** Who made it and every permission it asks for, new ones marked, before it's added. */
function AddStep({ proposal, add, back }: { proposal: ConnectorProposal; add(): Promise<void>; back(): void }) {
  const [busy, setBusy] = useState(false);
  const update = proposal.installed_version !== null;
  const version = update ? `Version ${proposal.installed_version} → ${proposal.version}` : `Version ${proposal.version}`;
  return (
    <Modal title={`${update ? "Update" : "Add"} ${proposal.name}?`} onClose={back}>
      <p className="settings-path">
        {version}
        {proposal.author && ` by ${proposal.author}`}
      </p>
      <p className="dialog-message">{update ? "It keeps its settings. It will be able to:" : "It will be able to:"}</p>
      <ul className="connector-permissions">
        {proposal.permissions.map((permission) => (
          <li key={permission.name}>
            {permission.means}
            {update && permission.is_new && <strong> (new)</strong>}
          </li>
        ))}
      </ul>
      <p className="settings-path">It runs as a program on this computer, as you. Add connectors only from people you trust.</p>
      <div className="dialog-buttons">
        <button className="button" autoFocus onClick={back}>
          Cancel
        </button>
        <button
          className="button prominent"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void add();
          }}
        >
          {update ? "Update" : "Add connector"}
        </button>
      </div>
    </Modal>
  );
}

function PermissionsStep({ connector, back }: { connector: ConnectorInfo; back(): void }) {
  return (
    <Modal title={`What ${connector.name} can do`} onClose={back}>
      <ul className="connector-permissions">
        {connector.permissions.map((permission) => (
          <li key={permission.name}>{permission.means}</li>
        ))}
      </ul>
      <div className="dialog-buttons">
        <button className="button prominent" autoFocus onClick={back}>
          Back
        </button>
      </div>
    </Modal>
  );
}

function LogStep({ id, name, back }: { id: string; name: string; back(): void }) {
  const [text, setText] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    hub().log(id).then(setText, (failure) => setText(message(failure)));
  }, [id]);
  // Opens at its end, where the newest lines are.
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <Modal title={`${name} log`} wide onClose={back}>
      <pre ref={box} className="connector-log" tabIndex={0}>
        {text === null ? "Loading…" : text || "Nothing logged yet."}
      </pre>
      <div className="dialog-buttons">
        <button className="button" disabled={!text} onClick={() => copyText(text ?? "").then(() => setCopied(true))}>
          {copied ? "Copied" : "Copy"}
        </button>
        <button className="button prominent" autoFocus onClick={back}>
          Back
        </button>
      </div>
    </Modal>
  );
}

function ClearStep({ kind, connector, clear, back }: { kind: "remove" | "reset"; connector: ConnectorInfo; clear(): Promise<void>; back(): void }) {
  const [busy, setBusy] = useState(false);
  const verb = kind === "remove" ? "Remove" : "Reset";
  const what =
    kind === "remove"
      ? "Its settings and saved secrets on this computer are deleted. Work items it made stay."
      : "Its settings, saved secrets, and what it keeps on this computer (such as how far it has synced) are deleted, and it's turned off, as when it was just added. Work items stay.";
  const tidies = connector.on_remove && connector.missing.length === 0;
  return (
    <Modal title={`${verb} ${connector.name}?`} onClose={back}>
      <p className="dialog-message">
        {what}
        {tidies && " It tidies up outside OpenBoard first, which can take up to 30 seconds."}
      </p>
      <div className="dialog-buttons">
        <button className="button" autoFocus disabled={busy} onClick={back}>
          Cancel
        </button>
        <button
          className="button destructive"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void clear();
          }}
        >
          {busy ? `${verb}…` : verb}
        </button>
      </div>
    </Modal>
  );
}
