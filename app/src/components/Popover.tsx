import { useEffect, useRef, useState } from "react";
import { useOnlyOpen } from "./Menu";

/** A button that opens a panel of controls; Escape or a click outside closes it. */
export function Popover({ label, title, active, children }: { label: string; title: string; active?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useOnlyOpen(open, root, () => setOpen(false));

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
      <button className={`button${active ? " active" : ""}`} aria-haspopup="dialog" aria-expanded={open} title={title} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <div className="menu-list popover" role="dialog" aria-label={title}>
          {children}
        </div>
      )}
    </div>
  );
}
