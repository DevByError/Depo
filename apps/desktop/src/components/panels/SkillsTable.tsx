import type { SkillDto } from "@depo/shared";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { call } from "@/lib/engine";

export type StatusFilter = "all" | "on" | "off";
export type ScanFilter = "all" | "clean" | "warnings" | "blocked";
export interface SkillFilter {
  query: string;
  /** An agent id, or "" for every agent. */
  agent: string;
  status: StatusFilter;
  scan: ScanFilter;
}

/** The agents a skill is given to everywhere ("*" = every agent). */
export function globalAgents(s: SkillDto): string[] {
  return s.assignments.filter((a) => a.scope === "global").map((a) => a.agent);
}

export function usesAgent(s: SkillDto, agent: string): boolean {
  return s.assignments.some((a) => a.agent === "*" || a.agent === agent);
}

export function filterSkills(list: SkillDto[], f: SkillFilter): SkillDto[] {
  const q = f.query.trim().toLowerCase();
  return list.filter(
    (s) =>
      (!q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)) &&
      (!f.agent || usesAgent(s, f.agent)) &&
      (f.status === "all" || (f.status === "on") === s.enabled) &&
      (f.scan === "all" || s.vetting.verdict === f.scan),
  );
}

/** "folder · Backend", "github · owner/repo", "created". */
export function sourceLabel(s: SkillDto): string {
  if (s.sourceKind === "created") return "created in Depo";
  if (s.sourceKind === "github") return `github · ${s.source.replace(/^https?:\/\/github\.com\//i, "")}`;
  const base = s.source.split(/[\\/]/).filter(Boolean).at(-1) ?? s.source;
  return `${s.sourceKind} · ${base}`;
}

const VERDICT: Record<SkillDto["vetting"]["verdict"], { text: string; tone: string }> = {
  clean: { text: "Clean", tone: "bg-success/10 text-success" },
  warnings: { text: "Warnings", tone: "bg-warning/10 text-warning" },
  blocked: { text: "Blocked", tone: "bg-danger/10 text-danger" },
};

function Select({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  children: ReactNode;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 rounded-md border border-border bg-bg px-2 text-xs text-fg outline-none focus:border-accent"
    >
      {children}
    </select>
  );
}

/**
 * Installed skills as a compact table: search, filters by agent, status and scan result, bulk
 * Enable all / Disable all over the rows shown, and a row that opens the full details.
 */
export function SkillsTable({
  skills,
  agentIds,
  onChange,
  renderDetails,
}: {
  skills: SkillDto[];
  agentIds: string[];
  onChange: () => void;
  renderDetails: (s: SkillDto) => ReactNode;
}) {
  const [filter, setFilter] = useState<SkillFilter>({ query: "", agent: "", status: "all", scan: "all" });
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = useMemo(() => filterSkills(skills, filter), [skills, filter]);
  const agents = useMemo(() => [...new Set(["coder", ...agentIds])], [agentIds]);
  const set = (patch: Partial<SkillFilter>) => setFilter((f) => ({ ...f, ...patch }));

  async function setMany(list: SkillDto[], enabled: boolean, verb: string) {
    setError(null);
    try {
      for (const [i, s] of list.entries()) {
        setBusy(`${verb} ${i + 1} of ${list.length}…`);
        await call("skills.setEnabled", {
          id: s.id,
          enabled,
          force: enabled && s.vetting.verdict === "blocked",
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      onChange();
    }
  }

  async function enableAll() {
    const off = shown.filter((s) => !s.enabled);
    const safe = off.filter((s) => s.vetting.verdict !== "blocked");
    const blocked = off.filter((s) => s.vetting.verdict === "blocked");
    const withBlocked =
      blocked.length > 0 &&
      window.confirm(
        `The security scan blocked ${blocked.length} of these skill${blocked.length === 1 ? "" : "s"}:\n\n${blocked
          .map((s) => `- ${s.name}`)
          .join(
            "\n",
          )}\n\nRead their security reports first. Enable them too?\nOK enables them as well; Cancel enables only the ${safe.length} clean and warning skill${safe.length === 1 ? "" : "s"}.`,
      );
    const list = withBlocked ? [...safe, ...blocked] : safe;
    if (list.length) await setMany(list, true, "Enabling");
  }

  async function toggle(s: SkillDto) {
    if (
      !s.enabled &&
      s.vetting.verdict === "blocked" &&
      !window.confirm(`The scan found serious problems in "${s.name}". Enable it anyway?`)
    )
      return;
    await setMany([s], !s.enabled, s.enabled ? "Disabling" : "Enabling");
  }

  const offCount = shown.filter((s) => !s.enabled).length;
  const onCount = shown.length - offCount;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[12rem] flex-1">
          <Search className="pointer-events-none absolute top-2 left-2 size-4 text-subtle" aria-hidden />
          <input
            type="search"
            aria-label="Search skills"
            placeholder="Search skills"
            value={filter.query}
            onChange={(e) => set({ query: e.target.value })}
            className="h-8 w-full rounded-md border border-border bg-bg pr-2 pl-8 text-xs text-fg outline-none focus:border-accent"
          />
        </div>
        <Select label="Filter by agent" value={filter.agent} onChange={(agent) => set({ agent })}>
          <option value="">All agents</option>
          {agents.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </Select>
        <Select
          label="Filter by status"
          value={filter.status}
          onChange={(v) => set({ status: v as StatusFilter })}
        >
          <option value="all">On and off</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </Select>
        <Select
          label="Filter by scan result"
          value={filter.scan}
          onChange={(v) => set({ scan: v as ScanFilter })}
        >
          <option value="all">Any scan result</option>
          <option value="clean">Clean</option>
          <option value="warnings">Warnings</option>
          <option value="blocked">Blocked</option>
        </Select>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-muted" aria-live="polite">
          {busy ?? `Showing ${shown.length} of ${skills.length} · ${onCount} on, ${offCount} off`}
        </p>
        <div className="ml-auto flex gap-2">
          <Button
            size="sm"
            variant="primary"
            disabled={!!busy || offCount === 0}
            onClick={() => void enableAll()}
          >
            Enable all{shown.length < skills.length ? " shown" : ""} ({offCount})
          </Button>
          <Button
            size="sm"
            disabled={!!busy || onCount === 0}
            onClick={() =>
              void setMany(
                shown.filter((s) => s.enabled),
                false,
                "Disabling",
              )
            }
          >
            Disable all{shown.length < skills.length ? " shown" : ""} ({onCount})
          </Button>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-left text-[13px]">
          <thead className="bg-panel text-xs text-muted">
            <tr>
              <th className="px-3 py-2 font-medium">Skill</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Scan</th>
              <th className="px-3 py-2 font-medium">Agents</th>
              <th className="px-3 py-2 font-medium">Source</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-xs text-muted">
                  {skills.length === 0 ? "No skills installed yet." : "No skills match these filters."}
                </td>
              </tr>
            )}
            {shown.map((s) => {
              const isOpen = open === s.id;
              const who = globalAgents(s);
              const v = VERDICT[s.vetting.verdict];
              return (
                <Fragment key={s.id}>
                  <tr className={cn("border-t border-border align-top", isOpen && "bg-hover/50")}>
                    <td className="max-w-[18rem] px-3 py-2">
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        aria-label={`Details of ${s.name}`}
                        onClick={() => setOpen(isOpen ? null : s.id)}
                        className="flex w-full items-start gap-1 text-left"
                      >
                        {isOpen ? (
                          <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-subtle" aria-hidden />
                        ) : (
                          <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-subtle" aria-hidden />
                        )}
                        <span className="min-w-0">
                          <span className="block font-medium text-fg">{s.name}</span>
                          <span className="block truncate text-xs text-muted" title={s.description}>
                            {s.description}
                          </span>
                        </span>
                      </button>
                    </td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={s.enabled}
                        aria-label={`${s.name} enabled`}
                        disabled={!!busy}
                        onClick={() => void toggle(s)}
                        className={cn(
                          "inline-flex h-6 min-w-[3rem] items-center justify-center rounded-full px-2 text-xs font-medium",
                          s.enabled
                            ? "bg-accent text-accent-fg"
                            : "border border-border text-muted hover:text-fg",
                        )}
                      >
                        {s.enabled ? "On" : "Off"}
                      </button>
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={cn("rounded px-1.5 py-0.5 text-xs font-medium", v.tone)}
                        data-testid="verdict"
                      >
                        {v.text}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1">
                        {who.length === 0 && <span className="text-xs text-subtle">none</span>}
                        {who.map((a) => (
                          <span key={a} className="rounded bg-hover px-1.5 py-0.5 text-xs text-fg">
                            {a === "*" ? "All agents" : a}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-xs whitespace-nowrap text-muted">{sourceLabel(s)}</td>
                  </tr>
                  {isOpen && (
                    <tr className="border-t border-border">
                      <td colSpan={5} className="p-3">
                        {renderDetails(s)}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
