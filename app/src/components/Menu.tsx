import { useEffect, useRef, useState } from "react";

export interface MenuItem {
  label: string;
  run(): void;
  /** Shown checked, for a choice among several. */
  checked?: boolean;
  destructive?: boolean;
  disabled?: boolean;
}

/** A button that opens a list of actions; a `null` item draws a separator. */
export function Menu({ label, title, items }: { label: string; title: string; items: (MenuItem | null)[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  return (
    <div className="menu" ref={root}>
      <button className="button icon" aria-haspopup="menu" aria-expanded={open} aria-label={title} title={title} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <div className="menu-list" role="menu">
          {items.map((item, index) =>
            item ? (
              <button
                key={item.label}
                role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                aria-checked={item.checked}
                className={`menu-item${item.destructive ? " destructive" : ""}`}
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.run();
                }}
              >
                <span className="menu-check">{item.checked ? "✓" : ""}</span>
                {item.label}
              </button>
            ) : (
              <div key={`separator-${index}`} className="menu-separator" role="separator" />
            ),
          )}
        </div>
      )}
    </div>
  );
}
