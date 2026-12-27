import { useEffect, useId, useState } from "react";
import { copyText } from "../clipboard";
import { RefusedChange, TeamState } from "../backend/types";
import { desktop, useModel } from "../model";
import { openWorkspace } from "../permissions";
import { PasswordField, useSubmit } from "../setup/fields";
import { leaveServer, syncNow } from "../teams";
import { Modal } from "./Dialogs";

// How the open workspace's sync goes: one quiet line in the sidebar, and behind it a dialog that says
// what it means and what to do.

const count = (number: number, thing: string) => `${number} ${thing}${number === 1 ? "" : "s"}`;

/** The phases that wait for the user. */
const STUCK: TeamState["phase"][] = ["signed_out", "removed", "untrusted", "incompatible", "failed"];
export const isStuck = (team: TeamState) => STUCK.includes(team.phase);

/** The state in a few words. */
export function syncTitle({ phase, progress, pending }: TeamState): string {
  switch (phase) {
    case "loading":
      return progress?.of ? `Loading project ${Math.min(progress.done + 1, progress.of)} of ${progress.of}` : "Loading…";
    case "synced":
      return "Synced";
    case "sending":
      return pending ? `Sending ${count(pending, "edit")}` : "Syncing…";
    case "offline":
      return pending ? `Offline, ${count(pending, "edit")} to send` : "Offline";
    case "signed_out":
      return "Signed out: sign in again";
    case "removed":
      return "You're no longer a member";
    case "incompatible":
      return "Sync needs an update";
    case "untrusted":
      return "Server not trusted";
    case "failed":
      return "Sync stopped";
  }
}

/** An edit is sent in a moment, so the line says so only when it takes longer. */
const PATIENCE_MS = 800;
function useSettled(team: TeamState | null): TeamState | null {
  const [shown, setShown] = useState(team);
  const brief = team?.phase === "sending" && shown?.phase === "synced" && team.workspace === shown.workspace;
  useEffect(() => {
    if (!brief) return setShown(team);
    const timer = window.setTimeout(() => setShown(team), PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, [team, brief]);
  return team && (brief ? shown : team);
}

/** The line in the sidebar, or in the page's header while the sidebar is hidden. */
export function SyncStatus() {
  const team = useSettled(useModel((state) => state.team));
  const present = useModel((state) => state.present);
  if (!team) return null;
  const look = isStuck(team) ? "stuck" : team.phase;
  return (
    <button className={`sync-status ${look}`} aria-haspopup="dialog" title="How this workspace's sync goes" onClick={() => present({ kind: "sync" })}>
      <span className="sync-mark" aria-hidden="true" />
      <span>
        {syncTitle(team)}
        {team.refused > 0 && ` · ${team.refused} refused`}
      </span>
    </button>
  );
}

/** What the page shows of a workspace whose projects are still arriving. */
export function LoadingWorkspace({ team, name }: { team: TeamState; name: string }) {
  const { progress } = team;
  const id = useId();
  return (
    <div className="loading-workspace">
      <h2 id={id}>Loading {name}</h2>
      <progress aria-labelledby={id} max={progress?.of || undefined} value={progress?.of ? progress.done : undefined} />
      <p role="status">{progress?.of ? `${progress.done} of ${count(progress.of, "project")}. You can start with those that are here.` : "Asking the server for its projects…"}</p>
    </div>
  );
}

export function SyncDialog() {
  const { team, present, workspaces } = useModel();
  const workspace = openWorkspace({ workspaces });
  const [asked, setAsked] = useState(false);
  if (!team || !workspace) return null;
  const { phase, message, pending, refused, last_sync } = team;
  const own = workspace.kind === "hosted";
  const waiting = pending > 0 && <p>{count(pending, "edit")} made here {pending === 1 ? "hasn't" : "haven't"} been sent. {pending === 1 ? "It is" : "They are"} kept on this computer.</p>;
  return (
    <Modal title={syncTitle(team)} className="sync-dialog">
      {phase === "untrusted" ? (
        <div className="error" role="alert">
          {message ?? "The server's certificate isn't the one this workspace was joined with."}
        </div>
      ) : (
        message && <p>{message}</p>
      )}
      {phase === "synced" && <p>Everything you see here is what the team has.</p>}
      {phase === "loading" && <p>The workspace's projects are being copied to this computer. You can work in those that are here.</p>}
      {phase === "sending" && <p>Your edits are on their way to the server.</p>}
      {phase === "offline" && (
        <p>
          {own ? "The server in this app isn't answering. It may be off, or still starting." : "The server can't be reached. It or your connection may be down."} Keep working: edits are sent when it's back.
        </p>
      )}
      {phase === "untrusted" && (
        <p>
          Another computer may be answering in the server's place, or the server was set up anew. Sync has stopped and nothing is sent. Ask whoever runs the server, over a channel you trust. If it was set up anew, leave this server, keep the copy, and join again with a new invite link.
        </p>
      )}
      {phase === "incompatible" && <p>This app and the server have versions that can't sync with each other. Update OpenBoard here, or ask whoever runs the server to update it.</p>}
      {phase === "removed" && (
        <p>
          The copy of {workspace.name} on this computer no longer syncs. Keep it as a workspace of your own, or remove it.
        </p>
      )}
      {phase === "signed_out" && <SignInAgain email={workspace.user?.email ?? ""} />}
      {waiting}
      {refused > 0 && (
        <p>
          The server didn't take {count(refused, "change")} of yours.{" "}
          <button className="button small" onClick={() => present({ kind: "refused" })}>
            Show {refused === 1 ? "it" : "them"}
          </button>
        </p>
      )}
      <p className="settings-path">
        {workspace.user?.email} on <code>{workspace.server}</code>
        {last_sync ? `. Last synced ${new Date(last_sync).toLocaleString()}.` : ". Not synced yet."}
      </p>
      <div className="dialog-buttons">
        {phase === "offline" && own && (
          <button className="button" onClick={() => present({ kind: "settings", pane: "hosting" })}>
            Hosting settings
          </button>
        )}
        {["removed", "untrusted"].includes(phase) && (
          <button className="button" onClick={() => present({ kind: "leaveServer" })}>
            {phase === "removed" ? "Keep or remove…" : "Leave server…"}
          </button>
        )}
        {!["removed", "signed_out", "loading"].includes(phase) && (
          <button
            className="button"
            disabled={asked}
            onClick={async () => {
              setAsked(true);
              await syncNow();
              setAsked(false);
            }}
          >
            {phase === "synced" || phase === "sending" ? "Sync now" : "Try again"}
          </button>
        )}
        <button className={`button${phase === "signed_out" ? "" : " prominent"}`} onClick={() => present(null)}>
          {phase === "signed_out" ? "Not now" : "Done"}
        </button>
      </div>
    </Modal>
  );
}

function SignInAgain({ email }: { email: string }) {
  const present = useModel((state) => state.present);
  const [password, setPassword] = useState("");
  const { busy, error, submit } = useSubmit(async () => {
    await desktop!.teams.signInAgain(password);
    present(null);
  });
  return (
    <form className="dialog-form" onSubmit={submit}>
      <p>Your sign-in on this computer ended. Enter the password of {email} to sync again. Your work here is safe meanwhile.</p>
      <input type="text" autoComplete="username" value={email} readOnly hidden />
      <PasswordField label="Password" autoComplete="current-password" autoFocus value={password} onChange={setPassword} />
      {error}
      <button className="button prominent" disabled={busy}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}

/** The edits the server refused, to read, copy and clear: nothing else shows them. */
export function RefusedDialog() {
  const present = useModel((state) => state.present);
  const refused = useModel((state) => state.team?.refused);
  const [changes, setChanges] = useState<RefusedChange[] | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    setBusy(false);
  };
  const read = async () => setChanges(await desktop!.teams.refused());
  useEffect(() => {
    void attempt(read);
    // Again when another one is refused meanwhile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refused]);
  const clear = (ids: number[]) =>
    attempt(async () => {
      await desktop!.teams.clearRefused(ids);
      await read();
    });
  const copy = (change: RefusedChange) =>
    attempt(async () => {
      await copyText(change.value);
      setCopied(change.id);
    });

  return (
    <Modal title="Changes the server didn't take" wide>
      <p className="dialog-message">Your screen shows what the server has. Copy what you still need before you clear it here.</p>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <ul className="refused-list" aria-label="Refused changes">
        {changes?.map((change) => {
          const what = `${change.item || change.project}${change.field ? `, ${change.field}` : ""}`;
          return (
            <li key={change.id} aria-label={what}>
              <div className="refused-head">
                <strong>
                  {change.item} {change.title}
                </strong>
                <small>
                  {change.project} · {new Date(change.at).toLocaleString()}
                </small>
              </div>
              <p className="refused-reason">{change.reason}</p>
              {(change.field || change.value) && (
                <div className="refused-value">
                  <span>{change.field}</span>
                  {/* Long notes scroll, with the keys too. */}
                  <pre tabIndex={0} aria-label={`Your ${change.field || "value"}`}>
                    {change.value || "(empty)"}
                  </pre>
                </div>
              )}
              <div className="preset-row">
                {change.value && (
                  <button className="button small" aria-label={`Copy your value for ${what}`} onClick={() => copy(change)}>
                    {copied === change.id ? "Copied" : "Copy"}
                  </button>
                )}
                <button className="button small" disabled={busy} aria-label={`Clear ${what}`} onClick={() => clear([change.id])}>
                  Clear
                </button>
              </div>
            </li>
          );
        })}
        {changes?.length === 0 && <li className="empty">Nothing here. The server has taken everything you changed.</li>}
      </ul>
      <div className="dialog-buttons">
        {changes && changes.length > 1 && (
          <button className="button" disabled={busy} onClick={() => clear(changes.map((change) => change.id))}>
            Clear all
          </button>
        )}
        <button className="button prominent" onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

/** Ends syncing: what happens to the copy here and to the membership, and what would be lost. */
export function LeaveServerDialog() {
  const { team, present, workspaces } = useModel();
  const workspace = openWorkspace({ workspaces });
  const removed = team?.phase === "removed";
  const [keep, setKeep] = useState(true);
  const [leaveTeam, setLeaveTeam] = useState(false);
  const { busy, error, submit } = useSubmit(() => leaveServer(keep, leaveTeam && !removed));
  if (!workspace) return null;
  const pending = team?.pending ?? 0;
  const refused = team?.refused ?? 0;
  const some = pending + refused > 0;
  const choices = [
    { keep: true, label: "Keep a copy on this computer", hint: "It becomes a workspace of your own and no longer syncs." },
    {
      keep: false,
      label: "Remove it from this computer",
      hint: `${workspace.kind === "hosted" ? "The server in this app keeps its own." : removed ? "The team keeps theirs." : "The server keeps its own. You can join again."} ${
        // A workspace made later has a folder of its own, which goes as a whole. The first one lies in the app's.
        /[\\/]Workspaces[\\/][^\\/]+[\\/]OpenBoard\.sqlite$/.test(workspace.path) ? "Its backups and connectors on this computer go too." : "Its backups and connectors stay in OpenBoard's data folder, and the connectors are turned off."
      }`,
    },
  ];
  return (
    <Modal title={removed ? `You're no longer in ${workspace.name}` : `Stop syncing ${workspace.name}?`}>
      <form className="dialog-form" onSubmit={submit}>
        <fieldset className="leave-choices">
          <legend className="visually-hidden">The copy on this computer</legend>
          {choices.map((each) => (
            <label key={String(each.keep)} className="choice">
              <input type="radio" name="keep" autoFocus={each.keep} checked={keep === each.keep} onChange={() => setKeep(each.keep)} />
              <span>
                {each.label}
                <small>{each.hint}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {!removed && (
          <label className="choice">
            <input type="checkbox" checked={leaveTeam} onChange={() => setLeaveTeam(!leaveTeam)} />
            <span>
              Also leave the team
              <small>You need a new invite to come back.</small>
            </span>
          </label>
        )}
        {some && (
          <div className={keep ? "dialog-message" : "error"} role="status">
            {[pending > 0 && `${count(pending, "edit")} ${pending === 1 ? "hasn't" : "haven't"} been sent`, refused > 0 && `${count(refused, "change")} ${refused === 1 ? "was" : "were"} refused`].filter(Boolean).join(", and ")}.{" "}
            {keep
              ? pending > 0
                ? "What isn't sent stays in your copy."
                : "Look at the refused ones first if you still need them."
              : removed
                ? "They are gone when you remove the copy."
                : "What can't be sent first is gone with the copy."}
          </div>
        )}
        {error}
        <div className="dialog-buttons">
          {refused > 0 && (
            <button type="button" className="button" onClick={() => present({ kind: "refused" })}>
              Show refused
            </button>
          )}
          <button type="button" className="button" onClick={() => present(null)}>
            Cancel
          </button>
          <button className={`button ${keep && !leaveTeam ? "prominent" : "destructive"}`} disabled={busy}>
            {busy ? "Leaving…" : keep ? "Keep and stop syncing" : "Remove"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
