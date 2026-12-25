import { useLayoutEffect, useRef, useState } from "react";
import { useDismiss, useFocusReturn, useOnlyOpen, useOpensUp } from "./Menu";

interface Props {
  label: React.ReactNode;
  title: string;
  /** What the button is called when its label alone doesn't say. */
  name?: string;
  active?: boolean;
  /** Lines the panel up with the button's left edge; without it, with the right one. */
  fromLeft?: boolean;
  children: React.ReactNode | ((close: () => void) => React.ReactNode);
}

/** A button that opens a panel of controls; Escape or a click outside closes it. */
export function Popover({ label, title, name, active, fromLeft, children }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  useDismiss(open, root, close);
  useOnlyOpen(open, root, close);
  useFocusReturn(open);
  const up = useOpensUp(open, root, panel);
  // One that starts at the button moves left as far as it must to stay inside the panel or dialog.
  useLayoutEffect(() => {
    if (!open || !fromLeft || !root.current || !panel.current) return;
    const edge = root.current.closest(".dialog, .panel")?.getBoundingClientRect().right ?? window.innerWidth;
    const over = panel.current.getBoundingClientRect().right - (edge - 12);
    if (over > 0) panel.current.style.left = `${-over}px`;
  }, [open, fromLeft]);

  return (
    <div className="menu" ref={root}>
      <button className={`button${active ? " active" : ""}`} aria-haspopup="dialog" aria-expanded={open} aria-label={name} title={title} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <div ref={panel} className={`menu-list popover${up ? " up" : ""}${fromLeft ? " from-left" : ""}`} role="dialog" aria-label={title}>
          {typeof children === "function" ? children(close) : children}
        </div>
      )}
    </div>
  );
}
