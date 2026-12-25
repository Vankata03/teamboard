import { useEffect, useRef, useState } from "react";

const CONTROLS = 'button, input, select, textarea, a[href], [contenteditable="true"], [tabindex="0"]';
const controls = (box: HTMLElement) =>
  [...box.querySelectorAll<HTMLElement>(CONTROLS)].filter((each) => !each.matches(":disabled") && each.getClientRects().length > 0);

/**
 * Keeps the keyboard in a dialog or a form that stands alone: it takes the focus when it opens, unless
 * a field in it did, and when the control that had it is disabled or goes away the focus comes back to
 * that control, or to the one in its place. `returns` gives it back when the dialog closes.
 */
export function useKeptFocus<T extends HTMLElement>(returns = false): React.RefObject<T | null> {
  const box = useRef<T>(null);
  // Read before a field in the dialog takes it.
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const element = box.current!;
    const lost = () => !document.activeElement || document.activeElement === document.body;
    if (!element.contains(document.activeElement)) element.focus({ preventScroll: true });

    let last: HTMLElement | null = null;
    let place = 0;
    let timer = 0;
    const note = (event: FocusEvent) => {
      last = event.target as HTMLElement;
      place = Math.max(0, controls(element).indexOf(last));
    };
    const look = () => {
      if (!last || !lost()) return;
      if (!element.contains(last)) {
        const left = controls(element);
        last = left[Math.min(place, left.length - 1)] ?? element;
      }
      // One that's disabled takes it once it works again.
      last.focus({ preventScroll: true });
    };
    // After React's own effects: a menu that closes gives the focus back to its button first.
    const changed = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(look, 30);
    });
    element.addEventListener("focusin", note);
    changed.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden"] });
    if (element.contains(document.activeElement)) note({ target: document.activeElement } as unknown as FocusEvent);
    return () => {
      window.clearTimeout(timer);
      changed.disconnect();
      element.removeEventListener("focusin", note);
      if (returns) window.setTimeout(() => lost() && before?.isConnected && before.focus({ preventScroll: true }));
    };
  }, [before, returns]);
  return box;
}
