// A query plan as a readable tree (M6.4), slowest steps highlighted.
import clsx from "clsx";
import { AlertTriangle, ChevronDown, ChevronRight, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { PlanNode, QueryPlan } from "../lib/types";
import { IconButton } from "./ui";

const num = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}k` : Math.round(n).toLocaleString());
const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n >= 10 ? n.toFixed(0) : n.toFixed(2)} ms`);

/** The estimate was far off, which often leads to a bad plan. */
function misjudged(n: PlanNode): string | null {
  if (n.rowsEstimated == null || n.rowsActual == null) return null;
  const [est, real] = [Math.max(1, n.rowsEstimated * (n.loops || 1)), Math.max(1, n.rowsActual)];
  const off = Math.max(est / real, real / est);
  return off >= 10 && Math.max(est, real) >= 100 ? `The planner expected ${num(est)} rows but got ${num(n.rowsActual)}; the table's statistics may be out of date` : null;
}

export function PlanView({ plan, onClose }: { plan: QueryPlan; onClose: () => void }) {
  const [raw, setRaw] = useState(false);
  /** The step with the biggest share, if one stands out. */
  const slowest = useMemo(() => {
    let best: PlanNode | null = null;
    const walk = (n: PlanNode) => {
      if ((n.share ?? 0) > (best?.share ?? 0.2)) best = n;
      n.children.forEach(walk);
    };
    plan.nodes.forEach(walk);
    return best;
  }, [plan]);
  const measured = plan.basis === "time";
  return (
    <div className="@container flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex shrink-0 items-center gap-3 border-b border-border bg-surface-1 px-3 py-1.5 text-fg-muted">
        <span className="shrink-0 font-medium text-fg">Query plan</span>
        <span className="min-w-0 truncate" title={measured ? undefined : "Use the arrow beside Explain to measure it"}>{measured ? "measured by running the query" : plan.basis === "cost" ? "estimated, the query did not run" : "the query did not run"}</span>
        {plan.executionMs != null && <span>took {ms(plan.executionMs)}</span>}
        {plan.planningMs != null && <span>planning {ms(plan.planningMs)}</span>}
        <div className="flex-1" />
        <button className="shrink-0 rounded px-1.5 py-0.5 hover:bg-surface-3 hover:text-fg cursor-pointer" onClick={() => setRaw(!raw)}>
          {raw ? "Show as tree" : "Show original"}
        </button>
        <IconButton title="Close the plan" className="h-6 w-6" onClick={onClose}>
          <X size={12} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {raw ? (
          <pre className="select-text whitespace-pre-wrap break-words p-1 font-mono">{plan.raw}</pre>
        ) : (
          <div role="tree" aria-label="Query plan">
            {plan.nodes.map((n, i) => (
              <Step key={i} n={n} depth={0} slowest={slowest} measured={measured} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Step({ n, depth, slowest, measured }: { n: PlanNode; depth: number; slowest: PlanNode | null; measured: boolean }) {
  const [open, setOpen] = useState(false);
  const share = n.share ?? 0;
  const top = n === slowest;
  const warning = n.warning ?? misjudged(n);
  const rows =
    n.rowsActual != null ? `${num(n.rowsActual)} rows` : n.rowsEstimated != null ? `~${num(n.rowsEstimated)} rows` : null;
  const more = n.extra.length > 0;
  return (
    <>
      <div
        role="treeitem"
        aria-expanded={more ? open : undefined}
        tabIndex={0}
        className={clsx("flex items-start gap-2 rounded px-2 py-1 outline-none focus-visible:ring-1 focus-visible:ring-accent", top ? "bg-warn/10" : "hover:bg-surface-2", more && "cursor-pointer")}
        style={{ paddingLeft: 8 + depth * 18 }}
        onClick={() => more && setOpen(!open)}
        onKeyDown={(e) => {
          if (more && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            setOpen(!open);
          }
        }}
      >
        <span className="mt-0.5 w-3 shrink-0 text-fg-subtle">{more ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}</span>
        <div className="min-w-0 flex-1">
          <span className={clsx("font-medium", top && "text-warn")}>{n.title}</span>
          {n.detail && <span className="ml-2 break-words font-mono text-2xs text-fg-muted">{n.detail}</span>}
          {warning && (
            <div className="mt-0.5 flex items-center gap-1 text-2xs text-warn">
              <AlertTriangle size={11} className="shrink-0" /> {warning}
            </div>
          )}
        </div>
        <span className="w-20 shrink-0 text-right @[560px]:w-24 tabular-nums text-fg-muted" title={n.rowsEstimated != null ? `Estimated ${num(n.rowsEstimated)} rows${(n.loops ?? 1) > 1 ? ` each time, run ${num(n.loops!)} times` : ""}` : undefined}>
          {rows}
        </span>
        <span className="w-20 shrink-0 text-right @[560px]:w-24 tabular-nums text-fg-muted" title={measured ? "Time including the steps below" : "Cost including the steps below"}>
          {measured ? n.timeMs != null && ms(n.timeMs) : n.cost != null && `cost ${num(n.cost)}`}
        </span>
        <span className="hidden w-28 shrink-0 items-center @[560px]:flex gap-1.5" title={n.share == null ? undefined : `This step's own part of the ${measured ? "time" : "cost"}`}>
          {n.share != null && (
            <>
              <span className="mt-px h-1.5 flex-1 overflow-hidden rounded-full bg-surface-3">
                <span className={clsx("block h-full rounded-full", top ? "bg-warn" : "bg-accent/60")} style={{ width: `${Math.round(share * 100)}%` }} />
              </span>
              <span className={clsx("w-8 text-right tabular-nums", top ? "text-warn" : "text-fg-subtle")}>{Math.round(share * 100)}%</span>
            </>
          )}
        </span>
      </div>
      {open && (
        <dl className="mb-1 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-2xs" style={{ paddingLeft: 36 + depth * 18 }}>
          {n.extra.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-fg-subtle">{k}</dt>
              <dd className="select-text break-words font-mono text-fg-muted">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {n.children.map((c, i) => (
        <Step key={i} n={c} depth={depth + 1} slowest={slowest} measured={measured} />
      ))}
    </>
  );
}
