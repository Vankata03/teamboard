import { IS_MAC, MOD } from "../platform";
import { useModel } from "../model";
import { Modal } from "./Dialogs";

const ALT = IS_MAC ? "⌃" : "Alt+";

/** Every keyboard shortcut, in one table (Ctrl+/ or ⌘/). */
export function ShortcutsDialog() {
  const present = useModel((state) => state.present);
  const rows: [string, string][] = [
    [`${MOD}K`, "Search and commands"],
    [`${MOD}N`, "New work item"],
    [`${MOD}0`, "Home"],
    [`${MOD}1 – ${MOD}4`, "Overview, Board, Modules, Labels"],
    [`${ALT}1 – ${ALT}9`, "Open the first to ninth project"],
    [`${MOD}${IS_MAC ? "⌥" : "Alt+"}← / →`, "Previous or next project"],
    [`${MOD}S`, "Hide or show the sidebar"],
    [`${IS_MAC ? "⇧⌘" : "Ctrl+Shift+"}T`, "Edit the project's theme"],
    [`${MOD},`, "Settings"],
    [`${MOD}/`, "Keyboard shortcuts"],
    [`${MOD}B / ${MOD}I`, "Bold or italic in notes"],
    [`${MOD}[ / ${MOD}]`, "Move the selected work item a lane left or right"],
    [`${MOD}Enter`, "Mark the selected work item done"],
    [`${MOD}L`, "Add a link to the selected work item"],
    [IS_MAC ? "⌥⌘L" : "Ctrl+Alt+L", "Release the selected work item from its agent"],
    ["Delete", "Delete the selected work item"],
    ["Esc", "Close what's open, or the work item"],
  ];
  return (
    <Modal title="Keyboard shortcuts">
      <table className="shortcuts">
        <tbody>
          {rows.map(([keys, action]) => (
            <tr key={action}>
              <td>
                <kbd>{keys}</kbd>
              </td>
              <td>{action}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="dialog-buttons">
        <button className="button prominent" autoFocus onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}
