import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ApprovalCenter } from "../src/approvals";
import { openDatabase } from "../src/db";
import { EventBus } from "../src/events/bus";
import { createLogger } from "../src/logger";
import { addedAfterLast } from "../src/tools/fs-tools";
import { dropSelfImports, executeTool } from "../src/tools/index";
import { tempDir } from "./helpers";

// From the real runs with qwen2.5-coder:3b (CLAUDE.md "Next", item 0): it loops on edit_file with
// a search found several times, writes a stray test.ts at the project root, and imports a file
// from itself.

const MATH = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
const TESTS =
  'import { expect, test } from "bun:test";\nimport { add } from "./math";\n\ntest("add", () => {\n  expect(add(2, 3)).toBe(5);\n});\n\ntest("add again", () => {\n  expect(add(1, 1)).toBe(2);\n});\n';

function setup(request = "Add a multiply function to src/math.ts with a test.") {
  const root = tempDir("item0").dir;
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "calc" }));
  fs.writeFileSync(path.join(root, "src/math.ts"), MATH);
  fs.writeFileSync(path.join(root, "src/math.test.ts"), TESTS);
  const dir = tempDir("ctx").dir;
  const logger = createLogger({ dir: path.join(dir, "logs"), level: "error", stderr: false });
  const db = openDatabase({ file: path.join(dir, "db", "t.db"), backupsDir: path.join(dir, "bk"), logger });
  const bus = new EventBus(db.db, logger);
  const ctx = {
    root,
    bus,
    approvals: new ApprovalCenter(bus),
    projectId: null,
    taskId: null,
    agent: "coder",
    request,
    readPaths: new Set<string>(["src/math.ts", "src/math.test.ts"]),
  } as never;
  return { root, ctx };
}
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

test("new top-level code after a line found several times goes after the last match", () => {
  const text = "a();\n});\nb();\n});\n";
  expect(addedAfterLast(text, "});\n", '});\n\ntest("x", () => {});\n')).toBe(
    'a();\n});\nb();\n});\n\ntest("x", () => {});\n',
  );
  // A change to the lines, not only an addition: no guess.
  expect(addedAfterLast(text, "});\n", "}, 10);\n")).toBeNull();
  // Added code that is not top-level code (a line inside a block): no guess.
  expect(addedAfterLast(text, "});\n", "});\n  more();\n")).toBeNull();
  // An indented closing line could be inside a block: no guess.
  expect(addedAfterLast("x\n  });\ny\n  });\n", "  });\n", '  });\ntest("x", () => {});\n')).toBeNull();
});

test("edit_file adds a test after the last `});` instead of failing with 'appears 2 times'", async () => {
  const { root, ctx } = setup();
  const r = await executeTool(
    "edit_file",
    {
      path: "src/math.test.ts",
      edits: [
        { search: "});\n", replace: '});\n\ntest("add zero", () => {\n  expect(add(0, 0)).toBe(0);\n});\n' },
      ],
    },
    ctx,
  );
  expect(r.isError).toBe(false);
  expect(r.content).toContain("append_file");
  const after = read(root, "src/math.test.ts");
  expect(after.startsWith(TESTS)).toBe(true);
  expect(after.trimEnd().endsWith("expect(add(0, 0)).toBe(0);\n});")).toBe(true);
});

test("edit_file still refuses a change (not an addition) to a line found several times", async () => {
  const { root, ctx } = setup();
  const r = await executeTool(
    "edit_file",
    { path: "src/math.test.ts", edits: [{ search: "});\n", replace: "}, 1000);\n" }] },
    ctx,
  );
  expect(r.isError).toBe(true);
  expect(r.content).toContain("appears 2 times");
  expect(read(root, "src/math.test.ts")).toBe(TESTS);
});

test("a file that imports itself has the import taken out", async () => {
  const { root, ctx } = setup();
  const r = await executeTool(
    "write_file",
    {
      path: "src/math.ts",
      content: `import { add } from "./math";\n\n${MATH}\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n`,
    },
    ctx,
  );
  expect(r.isError).toBe(false);
  const after = read(root, "src/math.ts");
  expect(after).not.toContain("import");
  expect(after).toContain("export function multiply");
  // The test file's import of ./math is not a self-import and stays.
  expect(dropSelfImports(root, "src/math.test.ts")).toEqual([]);
  expect(read(root, "src/math.test.ts")).toBe(TESTS);
});

test("append_file takes out a self-import too, and says so", async () => {
  const { root, ctx } = setup();
  fs.writeFileSync(path.join(root, "src/math.ts"), `import { add } from "./math.js";\n${MATH}`);
  const r = await executeTool(
    "append_file",
    {
      path: "src/math.ts",
      content: "export function multiply(a: number, b: number): number {\n  return a * b;\n}\n",
    },
    ctx,
  );
  expect(r.isError).toBe(false);
  expect(r.content).toContain("does not import itself");
  expect(read(root, "src/math.ts")).not.toContain("import");
});

test("a stray test.ts at the root of a project that keeps its code in src/ is refused once", async () => {
  const { root, ctx } = setup();
  const content =
    'import { expect, test } from "bun:test";\nimport { add } from "./src/math";\n\ntest("add", () => {\n  expect(add(1, 2)).toBe(3);\n});\n';
  const r1 = await executeTool("write_file", { path: "test.ts", content }, ctx);
  expect(r1.isError).toBe(true);
  expect(r1.content).toContain("src/");
  expect(fs.existsSync(path.join(root, "test.ts"))).toBe(false);
  // Written again on purpose: it goes through.
  const r2 = await executeTool("write_file", { path: "test.ts", content }, ctx);
  expect(r2.isError).toBe(false);
  expect(fs.existsSync(path.join(root, "test.ts"))).toBe(true);
});

test("a root file the request names, a config file, or a project with code at the root is not stray", async () => {
  const named = setup("Add a script check.ts at the top of the project.");
  expect(
    (await executeTool("write_file", { path: "check.ts", content: "export const a = 1;\n" }, named.ctx))
      .isError,
  ).toBe(false);
  const config = setup();
  expect(
    (await executeTool("write_file", { path: "vite.config.ts", content: "export default {};\n" }, config.ctx))
      .isError,
  ).toBe(false);
  const flat = setup();
  fs.writeFileSync(path.join(flat.root, "index.ts"), "export const x = 1;\n");
  expect(
    (await executeTool("write_file", { path: "util.ts", content: "export const y = 2;\n" }, flat.ctx))
      .isError,
  ).toBe(false);
});

test("a bare component at the root of an fe/+be/ project is refused and pointed at fe/ (T6)", async () => {
  const { root, ctx } = setup("Add a DonutChart component to the dashboard.");
  // An fe/ + be/ project whose UI code lives in fe/components/.
  fs.mkdirSync(path.join(root, "fe", "components"), { recursive: true });
  fs.mkdirSync(path.join(root, "be", "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "fe", "components", "LineChart.tsx"),
    "export function LineChart() {\n  return null;\n}\n",
  );
  fs.writeFileSync(path.join(root, "be", "src", "app.ts"), "export const app = {};\n");
  const content = "export function DonutChart() {\n  return <div />;\n}\n";
  const r = await executeTool("write_file", { path: "DonutChart.tsx", content }, ctx);
  expect(r.isError).toBe(true);
  expect(r.content).toContain("fe/");
  expect(fs.existsSync(path.join(root, "DonutChart.tsx"))).toBe(false);
});
