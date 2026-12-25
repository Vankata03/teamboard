import { COMMANDS, commandShortcut, label } from "../commands";
import { IS_MAC, MOD } from "../platform";
import { useModel } from "../model";
import { Modal } from "./Dialogs";

/** Every keyboard shortcut, in one table (Ctrl+/ or ⌘/): the commands', then the editor's and Esc. */
export function ShortcutsDialog() {
  const present = useModel((state) => state.present);
  const state = useModel();
  // The numbered runs (projects, swimlanes) show as one row each.
  const ranged = (prefix: string, what: string): [string, string] | null => {
    const run = COMMANDS.filter((command) => command.id.startsWith(prefix));
    const first = commandShortcut(run[0].id);
    const last = commandShortcut(run[run.length - 1].id);
    return first && last ? [`${first} – ${last}`, what] : null;
  };
  const rows: [string, string][] = [];
  for (const command of COMMANDS) {
    const keys = commandShortcut(command.id);
    if (command.may && !state.may(command.may)) continue;
    if (command.id === "go-project-1") {
      const row = ranged("go-project-", "Open the first to ninth project");
      if (row) rows.push(row);
    } else if (command.id === "swimlanes-none") {
      const row = ranged("swimlanes-", "Swimlanes: none, module, priority, label");
      if (row) rows.push(row);
    } else if (keys && !command.id.startsWith("go-project-") && !command.id.startsWith("swimlanes-")) {
      rows.push([keys, command.help ?? label(command, state).replace(/…$/, "")]);
    }
  }
  rows.push([`${MOD}B / ${MOD}I`, "Bold or italic in notes"], [IS_MAC ? "⌥↩" : "Alt+Enter", "Open the link at the caret in notes"], ["Esc", "Close what's open, or the work item"]);
  return (
    <Modal title="Keyboard shortcuts">
      <div className="shortcuts-scroll">
        <table className="shortcuts">
          <tbody>
            {rows.map(([keys, action]) => (
              <tr key={keys}>
                <td>
                  <kbd>{keys}</kbd>
                </td>
                <td>{action}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dialog-buttons">
        <button className="button prominent" autoFocus onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}
