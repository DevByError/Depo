import { describe, expect, test } from "bun:test";
import type { PreviewDetection, RunRecipe } from "@depo/shared";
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
