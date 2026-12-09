import type { SkillDto } from "@depo/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const calls: { method: string; params: Record<string, unknown> }[] = [];
vi.mock("@/lib/engine", () => ({
  call: (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    return Promise.resolve({});
  },
}));

import { filterSkills, SkillsTable, sourceLabel } from "./SkillsTable";

function skill(name: string, over: Partial<SkillDto> & { agents?: string[] } = {}): SkillDto {
  const { agents = ["*"], ...rest } = over;
  return {
    id: `skl_${name}`,
    name,
    description: `About ${name}`,
    sourceKind: "folder",
    source: "E:\\very important\\Depo-skills\\Backend",
    ref: null,
    commit: null,
    versionId: "v1",
    versions: [{ id: "v1", commit: null, ref: null, at: "2026-12-09T00:00:00Z" }],
    enabled: false,
    vetting: { verdict: "clean", findings: [], files: 1, scripts: 0, scannedAt: "2026-12-09T00:00:00Z" },
    assignments: agents.map((agent) => ({ scope: "global" as const, projectId: null, agent })),
    files: ["SKILL.md"],
    createdAt: "2026-12-09T00:00:00Z",
    updatedAt: "2026-12-09T00:00:00Z",
    ...rest,
  };
}

const blocked = (s: SkillDto): SkillDto => ({ ...s, vetting: { ...s.vetting, verdict: "blocked" } });

const SKILLS = [
  skill("api-design", { agents: ["backend", "integration"] }),
  skill("frontend-design", { agents: ["frontend", "ui-ux-design"], enabled: true }),
  blocked(skill("security-audit", { agents: ["security"] })),
  skill("karpathy-guidelines", { agents: ["coder", "backend"] }),
];

function show(skills = SKILLS) {
  const onChange = vi.fn();
  render(
    <SkillsTable
      skills={skills}
      agentIds={["backend", "frontend", "security"]}
      onChange={onChange}
      renderDetails={(s) => <div>details of {s.name}</div>}
    />,
  );
  return onChange;
}

beforeEach(() => {
  calls.length = 0;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("filterSkills", () => {
  test("searches name and description, filters by agent, status and scan", () => {
    const base = { query: "", agent: "", status: "all", scan: "all" } as const;
    expect(filterSkills(SKILLS, { ...base, query: "DESIGN" }).map((s) => s.name)).toEqual([
      "api-design",
      "frontend-design",
    ]);
    expect(filterSkills(SKILLS, { ...base, agent: "backend" }).map((s) => s.name)).toEqual([
      "api-design",
      "karpathy-guidelines",
    ]);
    expect(filterSkills(SKILLS, { ...base, status: "on" }).map((s) => s.name)).toEqual(["frontend-design"]);
    expect(filterSkills(SKILLS, { ...base, scan: "blocked" }).map((s) => s.name)).toEqual(["security-audit"]);
    // A skill given to every agent matches any agent filter.
    expect(filterSkills([skill("all")], { ...base, agent: "testing" })).toHaveLength(1);
  });

  test("labels the source briefly", () => {
    expect(sourceLabel(SKILLS[0] as SkillDto)).toBe("folder · Backend");
    expect(
      sourceLabel(skill("g", { sourceKind: "github", source: "https://github.com/obra/superpowers" })),
    ).toBe("github · obra/superpowers");
  });
});

describe("skills table", () => {
  test("shows one row per skill with status, scan and agents, and filters by agent", () => {
    show();
    expect(screen.getByText("Showing 4 of 4 · 1 on, 3 off")).toBeTruthy();
    const row = screen.getByRole("button", { name: "Details of api-design" }).closest("tr") as HTMLElement;
    expect(within(row).getByText("backend")).toBeTruthy();
    expect(within(row).getByText("integration")).toBeTruthy();
    expect(within(row).getByRole("switch", { name: "api-design enabled" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    fireEvent.change(screen.getByLabelText("Filter by agent"), { target: { value: "security" } });
    expect(screen.getByText("Showing 1 of 4 · 0 on, 1 off")).toBeTruthy();
    expect(screen.queryByText("api-design")).toBeNull();
    fireEvent.change(screen.getByLabelText("Search skills"), { target: { value: "nothing here" } });
    expect(screen.getByText("No skills match these filters.")).toBeTruthy();
  });

  test("a row opens the details", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Details of frontend-design" }));
    expect(screen.getByText("details of frontend-design")).toBeTruthy();
  });

  test("Enable all enables the shown skills and asks once before the blocked ones", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const onChange = show();
    fireEvent.click(screen.getByRole("button", { name: "Enable all (3)" }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0]).toContain("- security-audit");
    expect(calls.map((c) => c.params)).toEqual([
      { id: "skl_api-design", enabled: true, force: false },
      { id: "skl_karpathy-guidelines", enabled: true, force: false },
      { id: "skl_security-audit", enabled: true, force: true },
    ]);
  });

  test("Cancel on the blocked question still enables the clean and warning ones", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const onChange = show();
    fireEvent.click(screen.getByRole("button", { name: "Enable all (3)" }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(calls.map((c) => c.params.id)).toEqual(["skl_api-design", "skl_karpathy-guidelines"]);
  });

  test("Enable all only acts on the filtered rows; Disable all turns the shown ones off", async () => {
    const onChange = show();
    fireEvent.change(screen.getByLabelText("Filter by agent"), { target: { value: "backend" } });
    fireEvent.click(screen.getByRole("button", { name: "Enable all shown (2)" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(calls.map((c) => c.params.id)).toEqual(["skl_api-design", "skl_karpathy-guidelines"]);
    calls.length = 0;
    fireEvent.change(screen.getByLabelText("Filter by agent"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Disable all (1)" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    expect(calls.map((c) => c.params)).toEqual([{ id: "skl_frontend-design", enabled: false, force: false }]);
  });
});
