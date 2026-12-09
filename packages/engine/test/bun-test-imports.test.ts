import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { inventsToolResult, withoutInventedResults } from "../src/agent/textcalls";
import { ApprovalCenter } from "../src/approvals";
import { openDatabase } from "../src/db";
import { EventBus } from "../src/events/bus";
import { createLogger } from "../src/logger";
import { executeTool, usesBunTest } from "../src/tools/index";
import { tempDir } from "./helpers";

function setup(pkg: Record<string, unknown>) {
  const root = tempDir("buntest").dir;
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg));
  fs.writeFileSync(path.join(root, "src/math.ts"), "export const add = (a: number, b: number) => a + b;\n");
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
    readPaths: new Set<string>(),
  } as never;
  return { root, ctx };
}

const VITEST_TEST =
  "import { describe, it, expect } from 'vitest';\nimport { add } from './math';\n\ndescribe('add', () => {\n  it('adds', () => {\n    expect(add(1, 2)).toBe(3);\n  });\n});\n";

test("a new test file importing vitest in a bun test project gets the bun:test import", async () => {
  const { root, ctx } = setup({ name: "calc", scripts: { test: "bun test" } });
  expect(usesBunTest(root, "src/math.test.ts")).toBe(true);
  const r = await executeTool("write_file", { path: "src/math.test.ts", content: VITEST_TEST }, ctx);
  expect(r.isError).toBe(false);
  const text = fs.readFileSync(path.join(root, "src/math.test.ts"), "utf8");
  expect(text).toContain('from "bun:test"');
  expect(text).not.toContain("vitest");
});

test("@jest/globals is rewritten the same way, and a project with vitest is left alone", async () => {
  const a = setup({ name: "calc", scripts: { test: "bun test" } });
  await executeTool(
    "write_file",
    { path: "src/math.test.ts", content: VITEST_TEST.replace("vitest", "@jest/globals") },
    a.ctx,
  );
  expect(fs.readFileSync(path.join(a.root, "src/math.test.ts"), "utf8")).toContain('from "bun:test"');
  const b = setup({ name: "calc", scripts: { test: "vitest" }, devDependencies: { vitest: "1" } });
  expect(usesBunTest(b.root, "src/math.test.ts")).toBe(false);
  expect(usesBunTest(a.root, "src/math.ts")).toBe(false);
});

test("a function the test calls and its import lacks is added to the import", async () => {
  const { root, ctx } = setup({ name: "calc", scripts: { test: "bun test" } });
  fs.writeFileSync(
    path.join(root, "src/math.ts"),
    "export function add(a: number, b: number) { return a + b; }\nexport function divide(a: number, b: number) { return a / b; }\n",
  );
  const t =
    'import { test, expect } from "bun:test";\nimport { add } from "./math";\n\ntest("d", () => {\n  expect(add(1, 1)).toBe(2);\n  expect(divide(6, 3)).toBe(2);\n});\n';
  const r = await executeTool("write_file", { path: "src/math.test.ts", content: t }, ctx);
  expect(r.isError).toBe(false);
  expect(fs.readFileSync(path.join(root, "src/math.test.ts"), "utf8")).toContain(
    "import { add, divide } from",
  );
});

test("a test titled multiply that only calls add is refused once", async () => {
  const { root, ctx } = setup({ name: "calc", scripts: { test: "bun test" } });
  fs.writeFileSync(
    path.join(root, "src/math.ts"),
    "export const add = (a: number, b: number) => a + b;\nexport const multiply = (a: number, b: number) => a * b;\n",
  );
  const t =
    'import { test, expect } from "bun:test";\nimport { add } from "./math";\n\ntest("multiply", () => {\n  expect(add(2, 3)).toBe(5);\n});\n';
  const r1 = await executeTool("write_file", { path: "src/math.test.ts", content: t }, ctx);
  expect(r1.isError).toBe(true);
  expect(r1.content).toContain("never calls multiply");
  expect(fs.existsSync(path.join(root, "src/math.test.ts"))).toBe(false);
  const ok = t.replace("expect(add(2, 3)).toBe(5)", "expect(multiply(2, 3)).toBe(6)");
  fs.writeFileSync(
    path.join(root, "src/math.ts"),
    "export const add = (a: number, b: number) => a + b;\nexport const multiply = (a: number, b: number) => a * b;\n",
  );
  const r2 = await executeTool("write_file", { path: "src/math.test.ts", content: ok }, ctx);
  expect(r2.isError).toBe(false);
});

test("a removal the request does not ask for is refused every time", async () => {
  const { root, ctx } = setup({ name: "calc", scripts: { test: "bun test" } });
  fs.writeFileSync(
    path.join(root, "src/math.ts"),
    "export function add(a: number, b: number) { return a + b; }\n",
  );
  (ctx as { readPaths: Set<string> }).readPaths.add("src/math.ts");
  (ctx as { request?: string }).request = "Now also add divide(a, b) with a test.";
  const only = "export function divide(a: number, b: number) { return a / b; }\n";
  for (let i = 0; i < 2; i++) {
    const r = await executeTool("write_file", { path: "src/math.ts", content: only }, ctx);
    expect(r.isError).toBe(true);
  }
  expect(fs.readFileSync(path.join(root, "src/math.ts"), "utf8")).toContain("function add");
  (ctx as { request?: string }).request = "Replace add with divide.";
  // The owner asked for a replacement: the warning already given counts, the change goes through.
  const r1 = await executeTool("write_file", { path: "src/math.ts", content: only }, ctx);
  expect(r1.isError).toBe(false);
});

test("the same function written twice letter for letter keeps one copy", async () => {
  const { root, ctx } = setup({ name: "calc", scripts: { test: "bun test" } });
  const one = "export function multiply(a: number, b: number): number {\n  return a * b;\n}\n";
  const src = `export function add(a: number, b: number): number {\n  return a + b;\n}\n\n${one}\n${one}`;
  const r = await executeTool("write_file", { path: "src/other.ts", content: src }, ctx);
  expect(r.isError).toBe(false);
  const text = fs.readFileSync(path.join(root, "src/other.ts"), "utf8");
  expect(text.match(/function multiply/g)?.length).toBe(1);
  expect(text).toContain("function add");
});

test("a function turned into a bare signature loses its body and is refused", async () => {
  const { root, ctx } = setup({ name: "calc", scripts: { test: "bun test" } });
  const full = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
  fs.writeFileSync(path.join(root, "src/math.ts"), full);
  (ctx as { readPaths: Set<string> }).readPaths.add("src/math.ts");
  const r = await executeTool(
    "write_file",
    { path: "src/math.ts", content: "export function add(a: number, b: number): number;\n" },
    ctx,
  );
  expect(r.isError).toBe(true);
  expect(r.content).toContain("add");
  expect(fs.readFileSync(path.join(root, "src/math.ts"), "utf8")).toBe(full);
});

test("expect(call()).toThrow is wrapped in a function", async () => {
  const { root, ctx } = setup({ name: "calc", scripts: { test: "bun test" } });
  const t =
    'import { test, expect } from "bun:test";\nimport { add } from "./math";\n\ntest("add", () => {\n  expect(add(1, 2)).toBe(3);\n  expect(add(1, 0)).toThrow("x");\n});\n';
  const r = await executeTool("write_file", { path: "src/math.test.ts", content: t }, ctx);
  expect(r.isError).toBe(false);
  const text = fs.readFileSync(path.join(root, "src/math.test.ts"), "utf8");
  expect(text).toContain('expect(() => add(1, 0)).toThrow("x")');
  expect(text).toContain("expect(add(1, 2)).toBe(3)");
});

test("an echoed tool result before a real change is dropped and the change kept", () => {
  const reply =
    "<tool_response>\nDepo ran your file blocks:\n- append_file src/math.ts: Added 3 lines\n</tool_response>\n<search>\nexport function a() {\n</search>\n<replace>\nexport function b() {\n</replace>";
  expect(inventsToolResult(reply)).toBe(true);
  const cleaned = withoutInventedResults(reply);
  expect(cleaned).toContain("<search>");
  expect(cleaned).not.toContain("tool_response");
});
