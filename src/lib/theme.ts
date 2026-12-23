// Light and dark (PL.3). The choice is one attribute on <html>; index.css holds
// the colours. Imported first in main.tsx, so the last theme is set before
// anything is drawn.
import { useSyncExternalStore } from "react";

const KEY = "shellport.theme";
const listeners = new Set<() => void>();

export type Theme = "light" | "dark";
export const currentTheme = (): Theme => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

function show(t: Theme) {
  if (document.documentElement.dataset.theme === t) return;
  document.documentElement.dataset.theme = t;
  localStorage.setItem(KEY, t);
  listeners.forEach((f) => f());
}
show(localStorage.getItem(KEY) === "light" ? "light" : "dark");

/** Show the saved choice; "system" follows what the desktop prefers. */
export const applyTheme = (appearance: string, systemDark: boolean) => show(appearance === "light" || appearance === "dark" ? appearance : systemDark ? "dark" : "light");

/** The theme on screen now; the component redraws when it changes. */
export const useTheme = (): Theme =>
  useSyncExternalStore((f) => {
    listeners.add(f);
    return () => listeners.delete(f);
  }, currentTheme);
