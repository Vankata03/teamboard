import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface MenuItem {
  label: string;
  run(): void;
  /** Shown checked, for a choice among several. */
  checked?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  /** The shortcut that does the same, shown at the right. */
  shortcut?: string;
}

/** Closes on a click outside `root` or on Escape while `open`. */
function useDismiss(open: boolean, root: React.RefObject<HTMLDivElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("mousedown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("mousedown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [open, root, close]);
}

/** The items of a menu; a `null` item draws a separator. */
function MenuItems({ items, close }: { items: (MenuItem | null)[]; close(): void }) {
  return items.map((item, index) =>
    item ? (
      <button
        key={item.label}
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

/** A button that opens a list of actions. */
export function Menu({ label, title, items }: { label: string; title: string; items: (MenuItem | null)[] }) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useDismiss(open, root, () => setOpen(false));

  // Opens upward when the window, or the dialog it is in (which scrolls), would cut it off.
  useLayoutEffect(() => {
    if (!open || !root.current || !list.current) return;
    const dialog = root.current.closest(".dialog")?.getBoundingClientRect();
    const button = root.current.getBoundingClientRect();
    const height = list.current.offsetHeight + 8;
    const below = (dialog?.bottom ?? window.innerHeight) - button.bottom;
    setUp(below < height && button.top - (dialog?.top ?? 0) >= height);
  }, [open]);

  return (
    <div className="menu" ref={root}>
      <button className="button icon" aria-haspopup="menu" aria-expanded={open} aria-label={title} title={title} onClick={() => setOpen(!open)}>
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
  const style = { left: Math.min(x, window.innerWidth - 230), top: Math.max(8, Math.min(y, window.innerHeight - 24 - items.length * 30)) };
  return (
    <div ref={root} className="menu-list context-menu" role="menu" aria-label={label} style={style}>
      <MenuItems items={items} close={onClose} />
    </div>
  );
}
