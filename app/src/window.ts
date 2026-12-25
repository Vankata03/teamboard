import { getCurrentWindow } from "@tauri-apps/api/window";
import { useModel } from "./model";
import { IS_MAC } from "./platform";

// The app's window itself: full screen, and dragging it by the parts of the page that stand in for a
// title bar on macOS. Outside the Tauri shell (tests in a browser) all of this does nothing.

const inShell = () => "__TAURI_INTERNALS__" in window;

export function setFullScreen(on: boolean) {
  if (!inShell()) return;
  getCurrentWindow()
    .setFullscreen(on)
    .catch((error) => useModel.setState({ error: String(error) }));
}

/** Keeps the model's `fullScreen` in step with the window, however it got there. Returns a cleanup. */
export function followFullScreen(): () => void {
  if (!inShell()) return () => {};
  const shown = getCurrentWindow();
  const read = () =>
    shown.isFullscreen().then(
      (fullScreen) => useModel.getState().fullScreen !== fullScreen && useModel.setState({ fullScreen }),
      () => undefined,
    );
  read();
  const unlisten = shown.onResized(read);
  return () => {
    unlisten.then((stop) => stop());
  };
}

/** On an element that moves the window when dragged. Windows and Linux keep the system's title bar. */
export const DRAG_REGION = IS_MAC ? { "data-tauri-drag-region": true } : {};
