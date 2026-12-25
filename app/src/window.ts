import { getCurrentWindow } from "@tauri-apps/api/window";
import { desktop, useModel } from "./model";
import { IS_MAC } from "./platform";

// The app's window itself: full screen, and dragging it by the parts of the page that stand in for a
// title bar on macOS. A browser's window is its own, so there all of this does nothing.

export function setFullScreen(on: boolean) {
  if (!desktop) return;
  getCurrentWindow()
    .setFullscreen(on)
    .catch((error) => useModel.setState({ error: String(error) }));
}

/** Keeps the model's `fullScreen` in step with the window, however it got there. Returns a cleanup. */
export function followFullScreen(): () => void {
  if (!desktop) return () => {};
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
export const DRAG_REGION = IS_MAC && desktop ? { "data-tauri-drag-region": true } : {};

/** macOS draws the window's buttons over the page, which leaves them room. */
export const OVERLAY_TITLE_BAR = IS_MAC && desktop !== null;
