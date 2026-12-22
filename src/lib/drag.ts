export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Drag helper: calls `onMove` with the pointer delta since mousedown. */
export function startDrag(e: MouseEvent | React.MouseEvent, cursor: string, onMove: (dx: number, dy: number) => void, onEnd?: () => void) {
  e.preventDefault();
  const x0 = e.clientX;
  const y0 = e.clientY;
  const prev = document.body.style.cursor;
  document.body.style.cursor = cursor;
  document.body.style.userSelect = "none";
  const move = (ev: MouseEvent) => onMove(ev.clientX - x0, ev.clientY - y0);
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    document.body.style.cursor = prev;
    document.body.style.userSelect = "";
    onEnd?.();
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
}
