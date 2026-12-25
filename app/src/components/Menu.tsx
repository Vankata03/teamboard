import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useModel } from "../model";

export interface MenuItem {
  /** Tells apart two items that may read the same. */
  id?: string;
  label: string;
  run(): void;
  /** Shown checked, for a choice among several. */
  checked?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  /** The shortcut that does the same, shown at the right. */
  shortcut?: string | null;
}

/**
 * Closes on a click outside `root` or on Escape while `open`. The Escape goes no further, so it
 * doesn't also close the work item under the menu; a dialog opened over the menu gets it too.
 */
export function useDismiss(open: boolean, root: React.RefObject<HTMLDivElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key !== "Escape" : root.current?.contains(event.target as Node)) return;
      if (event instanceof KeyboardEvent) {
        const modal = document.querySelector('[aria-modal="true"]');
        if (!modal || modal.contains(root.current)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
      close();
    };
    document.addEventListener("mousedown", dismiss);
    // While capturing: before the page's own Escape.
    document.addEventListener("keydown", dismiss, true);
    return () => {
      document.removeEventListener("mousedown", dismiss);
      document.removeEventListener("keydown", dismiss, true);
    };
  }, [open, root, close]);
}

/** Gives the focus back to where it was once what's `open` has closed, unless something took it. */
export function useFocusReturn(open: boolean) {
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    return () => {
      if (!document.activeElement || document.activeElement === document.body) before?.focus({ preventScroll: true });
    };
  }, [open]);
}

/** Focuses the first item of an open menu; the arrow keys, Home and End move through the items. */
export function useMenuKeys(open: boolean, root: React.RefObject<HTMLDivElement | null>) {
  useFocusReturn(open);
  useEffect(() => {
    const menu = root.current;
    if (!open || !menu) return;
    const items = () => [...menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')];
    items()[0]?.focus({ preventScroll: true });
    const move = (event: KeyboardEvent) => {
      const all = items();
      const at = all.indexOf(document.activeElement as HTMLButtonElement);
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key];
      if (to === undefined || all.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      all[(to + all.length) % all.length].focus();
    };
    menu.addEventListener("keydown", move);
    return () => menu.removeEventListener("keydown", move);
  }, [open, root]);
}

/**
 * True when what opens under `root` would be cut off by the window, dialog or panel, and fits above.
 * One taller than the window's room for it gets that height and scrolls; a dialog or panel scrolls itself.
 */
export function useOpensUp(open: boolean, root: React.RefObject<HTMLElement | null>, list: React.RefObject<HTMLElement | null>): boolean {
  const [up, setUp] = useState(false);
  useLayoutEffect(() => {
    if (!open || !root.current || !list.current) return;
    const box = root.current.closest(".dialog, .panel")?.getBoundingClientRect();
    const button = root.current.getBoundingClientRect();
    const height = list.current.offsetHeight + 8;
    const below = (box?.bottom ?? window.innerHeight) - button.bottom;
    const above = button.top - (box?.top ?? 0);
    setUp(below < height && above >= height);
    if (!box && below < height && above < height) {
      list.current.style.maxHeight = `${below - 12}px`;
      list.current.style.overflowY = "auto";
    }
  }, [open, root, list]);
  return up;
}

/** Where a menu opened at `x`, `y` goes to stay inside the window, by the size it has once `shown`. */
export function usePlaceInside(shown: boolean, menu: React.RefObject<HTMLElement | null>, x: number, y: number) {
  const [place, setPlace] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    if (!shown || !menu.current) return;
    const { offsetWidth, offsetHeight } = menu.current;
    setPlace({
      left: Math.max(8, Math.min(x, window.innerWidth - offsetWidth - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - offsetHeight - 8)),
    });
  }, [shown, menu, x, y]);
  return place;
}

/**
 * One thing open at a time: a menu or popover in the page closes when anything opens over the window
 * (from the keyboard, the menu bar, or a connector's question), and opening one closes what is open.
 * One inside a dialog belongs to it and leaves the dialog alone.
 */
export function useOnlyOpen(open: boolean, root: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    if (!root.current?.closest("[role=dialog]") && useModel.getState().presentation) useModel.getState().present(null);
    return useModel.subscribe((state, before) => {
      if (state.presentation && state.presentation !== before.presentation) close();
    });
    // `close` only sets the caller's state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}

/** The items of a menu; a `null` item draws a separator. */
function MenuItems({ items, close }: { items: (MenuItem | null)[]; close(): void }) {
  return items.map((item, index) =>
    item ? (
      <button
        key={item.id ?? item.label}
        role={item.checked === undefined ? "menuitem" : "menuitemradio"}
        aria-checked={item.checked}
        className={`menu-item${item.destructive ? " destructive" : ""}`}
        disabled={item.disabled}
        onClick={() => {
          close();
          item.run();
        }}
      >
        <span className="menu-check">{item.checked ? "✓" : ""}</span>
        {item.label}
        {item.shortcut && <span className="menu-shortcut">{item.shortcut}</span>}
      </button>
    ) : (
      <div key={`separator-${index}`} className="menu-separator" role="separator" />
    ),
  );
}

/** A button that opens a list of actions. `className` replaces the look of a small round button. */
export function Menu({ label, title, items, className = "button icon" }: { label: React.ReactNode; title: string; items: (MenuItem | null)[]; className?: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useDismiss(open, root, () => setOpen(false));
  useOnlyOpen(open, root, () => setOpen(false));
  useMenuKeys(open, root);
  const up = useOpensUp(open, root, list);

  return (
    <div className="menu" ref={root}>
      <button className={className} aria-haspopup="menu" aria-expanded={open} aria-label={title} title={title} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <div ref={list} className={`menu-list${up ? " up" : ""}`} role="menu">
          <MenuItems items={items} close={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

/** A right-click menu at a point in the window, kept inside it. */
export function ContextMenu({ label, items, x, y, onClose }: { label: string; items: (MenuItem | null)[]; x: number; y: number; onClose(): void }) {
  const root = useRef<HTMLDivElement>(null);
  useDismiss(true, root, onClose);
  useMenuKeys(true, root);
  const style = usePlaceInside(true, root, x, y);
  return (
    <div ref={root} className="menu-list context-menu" role="menu" aria-label={label} style={style}>
      <MenuItems items={items} close={onClose} />
    </div>
  );
}
