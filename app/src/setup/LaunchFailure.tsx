import { useState } from "react";
import { LaunchFailure as Failure } from "../backend/types";
import { AppMark } from "../icons/AppMark";
import { forgetting, useModel } from "../model";
import { DRAG_REGION } from "../window";

/**
 * Shown in place of the window when the workspace used last didn't open on start: why, where its
 * file is, and what to do. `failure` is null when the app couldn't even say which workspaces there are.
 */
export function LaunchFailure({ failure }: { failure: Failure | null }) {
  const { workspaces, error, retryLaunch, openWorkspace, forgetWorkspace, openExternal } = useModel();
  const [busy, setBusy] = useState(false);
  const missing = failure?.missing ? failure.workspace : null;
  const others = workspaces?.workspaces.filter((workspace) => workspace.id !== failure?.workspace?.id) ?? [];

  const wait = async (work: Promise<void>) => {
    setBusy(true);
    await work;
    setBusy(false);
  };

  return (
    <div className="setup" {...DRAG_REGION}>
      <div className="setup-box launch-failure">
        <AppMark />
        <h1>Can't open your data</h1>
        <p className="setup-lead">
          {failure?.workspace ? `The workspace “${failure.workspace.name}” didn't open.` : "The list of your workspaces didn't open."}
          {failure?.workspace && !missing && " If it has backups, they are in the Backups folder beside its file."}
        </p>
        {failure && (
          <div className="error" role="alert">
            {failure.message}
          </div>
        )}
        {failure && <code className="launch-failure-path">{failure.path}</code>}
        {missing && <p className="setup-lead">{forgetting(missing)}</p>}
        {error && error !== failure?.message && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="launch-failure-buttons">
          <button className="button prominent" autoFocus disabled={busy} onClick={() => wait(retryLaunch())}>
            Try again
          </button>
          {missing && (
            <button className="button" disabled={busy} onClick={() => wait(forgetWorkspace(missing.id))}>
              Take off the list
            </button>
          )}
          {failure && !missing && (
            <button className="button" onClick={() => openExternal(failure.path)}>
              Show in folder
            </button>
          )}
        </div>
        {others.length > 0 && (
          <section className="launch-failure-others" aria-label="Other workspaces">
            <h2>Open another workspace</h2>
            {others.map((workspace) => (
              <button key={workspace.id} className="button" disabled={busy} onClick={() => wait(openWorkspace(workspace.id))}>
                {workspace.name}
              </button>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
