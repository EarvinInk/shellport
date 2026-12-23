import clsx from "clsx";
import { useEffect, useRef, useState } from "react";

/** A small menu at the pointer; closes on Escape, a click elsewhere or losing focus. */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: { label: string; action: () => void; danger?: boolean }[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  useEffect(() => {
    // Keep the menu inside the window.
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ x: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), y: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
    ref.current?.querySelector("button")?.focus();
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    window.addEventListener("mousedown", close, true);
    window.addEventListener("keydown", close, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("blur", onClose);
    };
  }, [x, y, onClose]);
  return (
    <div ref={ref} role="menu" className="fixed z-50 max-h-[calc(100vh-16px)] min-w-44 max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg border border-border bg-surface-2 p-1 shadow-2xl" style={{ left: pos.x, top: pos.y }}>
      {items.map((it) => (
        <button
          key={it.label}
          role="menuitem"
          className={clsx("flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-surface-4 focus:bg-surface-4 focus:outline-none cursor-pointer", it.danger ? "text-danger" : "text-fg")}
          onClick={() => {
            onClose();
            it.action();
          }}
          onKeyDown={(e) => {
            const sib = e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.key === "ArrowUp" ? e.currentTarget.previousElementSibling : null;
            if (sib instanceof HTMLElement) {
              e.preventDefault();
              sib.focus();
            }
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}
