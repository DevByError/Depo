import { describe, expect, test } from "bun:test";
import type { PreviewDetection, PreviewInfo, RunRecipe } from "@depo/shared";
import { diagnosticsProblem, type FinishDeps, runFinishLine } from "../src/agent/finish";
import type { DiagnosticsHooks } from "../src/tools/diagnostics-tools";
import type { ToolContext } from "../src/tools/index";
import { tempDir } from "./helpers";

/**
 * The finish line runs the project's own compilers and linters inside its fix loop, so type and
 * lint errors (which a test runner never reports) go back to the model as problems instead of
 * shipping to review. These tests drive runFinishLine with a fake diagnostics hook and fake
 * previews, so no real tool, app or browser runs.
 */

function diagHook(result: { errors: number; warnings: number; report: string } | null): DiagnosticsHooks {
  return {
    runForAgent: async () => result?.report ?? "clean",
    problemsForFinish: async () => result,
  };
}

function ctxWith(root: string, diagnostics: DiagnosticsHooks | undefined): ToolContext {
  return {
    root,
    projectId: "p1",
    taskId: "t1",
    agent: "depo-tester",
    readPaths: new Set<string>(),
    ...(diagnostics ? { diagnostics } : {}),
  } as unknown as ToolContext;
}

function recipe(over: Partial<RunRecipe> = {}): RunRecipe {
  return {
    id: "node:app",
    kind: "node",
    label: "App",
    command: "bun run dev",
    cwd: "",
    env: {},
    port: 3000,
    readyPath: "/",
    role: "app",
    missing: null,
    ...over,
  } as RunRecipe;
}

function deps(recipes: RunRecipe[]): FinishDeps {
  const detection: PreviewDetection = {
    target: "workspace",
    root: "",
    recipes,
    suggested: recipes.length ? 0 : -1,
    override: "",
    hints: [],
  } as unknown as PreviewDetection;
  return {
    previews: {
      detect: async () => detection,
      list: () => [],
      stop: async () => true,
      settled: async () => null,
      logs: () => ({ lines: [] }),
    },
    autoStart: async () => {
      throw new Error("autoStart must not run when the code checks already failed");
    },
    projectName: "Demo",
  } as unknown as FinishDeps;
}

describe("the finish line runs the code checks inside the fix loop", () => {
  const signal = new AbortController().signal;

  test("a type error becomes a problem before the app is ever started (app project)", async () => {
    const t = tempDir("depo finish diag app");
    try {
      const diag = diagHook({
        errors: 2,
        warnings: 0,
        report:
          "Checked with tsc (fe): 2 errors.\nerror fe/api/client.ts:1 TS2307 Cannot find module 'openapi-fetch'.\nerror fe/app/dashboard/layout.tsx:4 TS2307 Cannot find module '../components/Sidebar'.",
      });
      const r = await runFinishLine(ctxWith(t.dir, diag), deps([recipe()]), signal);
      expect(r.problems.length).toBe(1);
      expect(r.problems[0]).toContain("code checks found 2 errors");
      expect(r.problems[0]).toContain("TS2307");
      // The app is never started while the code does not even typecheck.
      expect(r.running.length).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  test("a type error becomes a problem for a library project too (no app to start)", async () => {
    const t = tempDir("depo finish diag lib");
    try {
      const diag = diagHook({
        errors: 1,
        warnings: 0,
        report: "Checked with tsc: 1 error.\nerror src/math.ts:3 TS2365 Operator '+' cannot be applied.",
      });
      const r = await runFinishLine(ctxWith(t.dir, diag), deps([]), signal);
      expect(r.problems.length).toBe(1);
      expect(r.problems[0]).toContain("an error");
      expect(r.problems[0]).toContain("TS2365");
    } finally {
      t.cleanup();
    }
  });

  test("clean code checks add no problem", async () => {
    const t = tempDir("depo finish diag clean");
    try {
      const r = await runFinishLine(ctxWith(t.dir, diagHook(null)), deps([]), signal);
      expect(r.problems.length).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  test("no diagnostics hook means no code-check problem (older engines)", async () => {
    const t = tempDir("depo finish diag none");
    try {
      const r = await runFinishLine(ctxWith(t.dir, undefined), deps([]), signal);
      expect(r.problems.length).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  test("a high security finding becomes a problem once the app builds and runs", async () => {
    const t = tempDir("depo finish security");
    try {
      // A backend-only preview that starts cleanly, so the finish line reaches the security step
      // (no diagnostics errors, no mysql, no test script, page check skipped for a backend).
      const preview = {
        id: "pv1",
        projectId: "p1",
        taskId: "t1",
        role: "backend",
        label: "API",
        state: "running",
        url: "http://localhost:4000",
      } as unknown as PreviewInfo;
      const scans: { high: number } = { high: 2 };
      const d = {
        previews: {
          detect: async () => ({
            target: "workspace",
            root: "",
            recipes: [recipe({ role: "backend" })],
            suggested: 0,
            override: "",
            hints: [],
          }),
          list: () => [],
          stop: async () => true,
          settled: async () => preview,
          logs: () => ({ lines: [] }),
        },
        autoStart: async () => ({ started: true as const, previews: [preview] }),
        startTimeoutMs: 50,
        projectName: "Demo",
        security: {
          scan: async () => ({
            findings:
              scans.high > 0
                ? [
                    {
                      severity: "high",
                      file: "api/app/main.py",
                      line: 12,
                      rule: "B608",
                      title: "Possible SQL injection",
                      fix: "Use a parameterised query.",
                    },
                    {
                      severity: "critical",
                      file: "api/app/auth.py",
                      line: 3,
                      rule: "secret",
                      title: "Hard-coded secret",
                      fix: "Move it to an environment variable.",
                    },
                  ]
                : [],
            score:
              scans.high > 0
                ? { overall: 55, grade: "F", blocksRelease: true, reasons: ["2 high severity finding(s)."] }
                : { overall: 100, grade: "A", blocksRelease: false, reasons: [] },
          }),
        },
      } as unknown as FinishDeps;

      const r = await runFinishLine(ctxWith(t.dir, diagHook(null)), d, signal);
      expect(r.problems.length).toBe(1);
      expect(r.problems[0]).toContain("high or critical");
      expect(r.problems[0]).toContain("SQL injection");
      expect(r.running.map((p) => p.role)).toEqual(["backend"]);

      // With the findings gone, the security step adds a note, not a problem.
      scans.high = 0;
      const clean = await runFinishLine(ctxWith(t.dir, diagHook(null)), d, signal);
      expect(clean.problems.length).toBe(0);
      expect(clean.notes.some((n) => n.includes("Security scan"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  test("a serious accessibility issue on the page becomes a problem (T13)", async () => {
    const t = tempDir("depo finish a11y");
    try {
      const preview = {
        id: "pv1",
        projectId: "p1",
        taskId: "t1",
        role: "app",
        label: "App",
        state: "running",
        url: "http://localhost:3000",
      } as unknown as PreviewInfo;
      const bad: { serious: boolean } = { serious: true };
      const pageCheck = () => ({
        url: "http://localhost:3000/",
        views: [
          {
            loaded: true,
            status: 200,
            consoleErrors: [],
            failedRequests: [],
            a11y: {
              ran: true,
              counts: { critical: 0, serious: bad.serious ? 1 : 0, moderate: 2, minor: 1 },
              violations: bad.serious
                ? [
                    {
                      id: "aria-hidden-focus",
                      impact: "serious",
                      help: "ARIA hidden element must not be focusable or contain focusable elements",
                      helpUrl: "https://dequeuniversity.com/rules/axe/aria-hidden-focus",
                      count: 1,
                      targets: ["button.menu-toggle"],
                    },
                    // A moderate one must not count as a problem.
                    {
                      id: "landmark-one-main",
                      impact: "moderate",
                      help: "Document should have one main landmark",
                      helpUrl: "",
                      count: 1,
                      targets: ["body"],
                    },
                  ]
                : [
                    {
                      id: "landmark-one-main",
                      impact: "moderate",
                      help: "Document should have one main landmark",
                      helpUrl: "",
                      count: 1,
                      targets: ["body"],
                    },
                  ],
            },
          },
        ],
      });
      const d = {
        previews: {
          detect: async () => ({
            target: "workspace",
            root: "",
            recipes: [recipe({ role: "app" })],
            suggested: 0,
            override: "",
            hints: [],
          }),
          list: () => [],
          stop: async () => true,
          settled: async () => preview,
          logs: () => ({ lines: [] }),
        },
        autoStart: async () => ({ started: true as const, previews: [preview] }),
        startTimeoutMs: 50,
        projectName: "Demo",
        qa: { check: async () => pageCheck() },
      } as unknown as FinishDeps;

      const r = await runFinishLine(ctxWith(t.dir, diagHook(null)), d, signal);
      expect(r.problems.length).toBe(1);
      expect(r.problems[0]).toContain("accessibility");
      expect(r.problems[0]).toContain("aria-hidden-focus");
      // The moderate issue is not named as something to fix.
      expect(r.problems[0]).not.toContain("landmark-one-main");

      // With the serious issue gone, the page check adds a note, not a problem.
      bad.serious = false;
      const clean = await runFinishLine(ctxWith(t.dir, diagHook(null)), d, signal);
      expect(clean.problems.length).toBe(0);
      expect(clean.notes.some((n) => n.includes("serious accessibility"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  test("diagnosticsProblem never throws and reports only on errors", async () => {
    const t = tempDir("depo finish diag helper");
    try {
      const ok = ctxWith(t.dir, diagHook({ errors: 3, warnings: 1, report: "three errors" }));
      expect(await diagnosticsProblem(ok, signal)).toContain("3 errors");
      const clean = ctxWith(t.dir, diagHook(null));
      expect(await diagnosticsProblem(clean, signal)).toBeNull();
      const thrower = ctxWith(t.dir, {
        runForAgent: async () => "",
        problemsForFinish: async () => {
          throw new Error("tool crashed");
        },
      });
      expect(await diagnosticsProblem(thrower, signal)).toBeNull();
      // An aborted run does not even call the hook.
      const aborted = new AbortController();
      aborted.abort();
      expect(await diagnosticsProblem(ok, aborted.signal)).toBeNull();
    } finally {
      t.cleanup();
    }
  });
});
