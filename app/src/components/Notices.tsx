import { copyText } from "../clipboard";
import { useModel } from "../model";
import { retryNow } from "../session";
import { discardText, Unsaved, useUnsaved } from "../unsaved";

/**
 * What the page has to say at the bottom of the window: the server can't be reached, and which work
 * items have typing that didn't save, wherever the user is now.
 */
export function Notices() {
  const { me, offline, workspaces, selectedId, openTask, openWorkspace, present } = useModel();
  const texts = useUnsaved((state) => state.texts);
  const stuck = Object.values(texts).filter((text) => text.trouble && text.user === (me?.user.id ?? null));

  const open = async (text: Unsaved) => {
    present(null);
    if (workspaces?.current !== text.workspace) await openWorkspace(text.workspace);
    if (useModel.getState().workspaces?.current === text.workspace) await openTask(text.task);
  };
  const discard = (text: Unsaved) =>
    present({
      kind: "confirm",
      title: `Discard the unsaved ${text.field}?`,
      message: `${text.name} keeps the ${text.field} it has. What you typed is gone.`,
      action: "Discard",
      confirm: async () => discardText(text),
    });

  return (
    <div className="notices" role="status">
      {offline && (
        <div className="notice">
          Not connected to the server. Trying again…
          <button className="button small" onClick={retryNow}>
            Try now
          </button>
        </div>
      )}
      {stuck.map((text) => {
        const what = `the ${text.field} of ${text.name}`;
        return (
          <div className="notice" key={`${text.workspace} ${text.task.id} ${text.field}`}>
            {text.trouble === "waiting" ? `Your change to ${what} isn't saved yet. Trying again…` : `Your change to ${what} couldn't be saved.`}
            {(selectedId !== text.task.id || workspaces?.current !== text.workspace) && (
              <button className="button small" aria-label={`Open ${text.name}`} onClick={() => open(text)}>
                Open
              </button>
            )}
            <button className="button small" aria-label={`Copy ${what} as typed`} onClick={() => copyText(text.value)}>
              Copy
            </button>
            <button className="button small" aria-label={`Discard ${what} as typed`} onClick={() => discard(text)}>
              Discard…
            </button>
          </div>
        );
      })}
    </div>
  );
}
