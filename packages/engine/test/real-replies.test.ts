import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { blockCalls } from "../src/agent/blocks";
import { ApprovalCenter } from "../src/approvals";
import { openDatabase } from "../src/db";
import { EventBus } from "../src/events/bus";
import { createLogger } from "../src/logger";
import { unfenced } from "../src/tools/index";
import { tempDir } from "./helpers";

// Replies of qwen2.5-coder:3b and 7b as they were logged in a real run (scripts/real-run.ts).
const TOOLS = ["write_file", "edit_file", "append_file", "read_file"];

function project() {
  const root = tempDir("real replies").dir;
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src/math.ts"),
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
  );
  fs.writeFileSync(
    path.join(root, "src/math.test.ts"),
    'import { expect, test } from "bun:test";\nimport { add } from "./math";\n\ntest("add", () => {\n  expect(add(2, 3)).toBe(5);\n});\n',
  );
  return root;
}

test("a path inside the fence with a second fence for the code is read as a file block", () => {
  const root = project();
  const reply =
    "```ts\nsrc/math.ts\n```ts\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n```";
  // The first time: not saved (it could be a rewrite of the file), the model is told to edit.
  const first = blockCalls(reply, root, TOOLS, { newFiles: true });
  expect(first.calls).toHaveLength(0);
  expect(first.existing).toEqual(["src/math.ts"]);
  const b = blockCalls(reply, root, TOOLS, { newFiles: true, pastedBefore: new Set(first.existing) });
  expect(b.calls).toHaveLength(1);
  // pasted again, only new lines: added at the end, the old code stays
  expect(b.calls[0]?.name).toBe("append_file");
  const args = b.calls[0]?.arguments as { path: string; content: string };
  expect(args.path).toBe("src/math.ts");
  expect(args.content).toContain("multiply");
  expect(args.content).not.toContain("```");
});

test("the test file written whole, with the old test kept, becomes one exact edit", () => {
  const root = project();
  const reply =
    '```ts\nsrc/math.test.ts\n```ts\nimport { expect, test } from "bun:test";\nimport { add, multiply } from "./math";\n\ntest("add", () => {\n  expect(add(2, 3)).toBe(5);\n});\n\ntest("multiply", () => {\n  expect(multiply(2, 3)).toBe(6);\n});\n```';
  const b = blockCalls(reply, root, TOOLS, { newFiles: true });
  expect(b.calls).toHaveLength(1);
  expect(b.calls[0]?.name).toBe("edit_file");
  const args = b.calls[0]?.arguments as { edits: { search: string; replace: string }[] };
  expect(args.edits[0]?.search).toContain('import { add } from "./math"');
  expect(args.edits[0]?.replace).toContain("multiply");
});

test("a whole file that keeps nothing of the old one is left to the model", () => {
  const root = project();
  const reply =
    "```ts\nsrc/math.ts\n```ts\nconst unrelated = 1;\nexport default unrelated;\nconsole.log(unrelated);\n```";
  const b = blockCalls(reply, root, ["write_file", "read_file"], { newFiles: true });
  expect(b.calls).toHaveLength(0);
  expect(b.existing).toContain("src/math.ts");
});

test("a file written inside a fence in write_file content loses the fence", () => {
  expect(unfenced("```ts\nexport const a = 1;\n```")).toBe("export const a = 1;\n");
  expect(unfenced("export const a = 1;\n")).toBe("export const a = 1;\n");
  const md = "```ts\nconst a = 1;\n```\n\ntext\n\n```ts\nconst b = 2;\n```";
  expect(unfenced(md)).toBe(md);
});

test("a write that drops what the file declared is put back once, then goes through", async () => {
  const { executeTool } = await import("../src/tools/index");
  const root = project();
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
    readPaths: new Set<string>(["src/math.ts"]),
  } as never;
  const call = (content: string) => executeTool("write_file", { path: "src/math.ts", content }, ctx);
  const only = "export function multiply(a: number, b: number): number {\n  return a * b;\n}\n";
  const r1 = await call(only);
  expect(r1.isError).toBe(true);
  expect(r1.content).toContain("remove add");
  expect(fs.readFileSync(path.join(root, "src/math.ts"), "utf8")).toContain("function add");
  const r2 = await call(only);
  expect(r2.isError).toBe(false);
});

test("a replacement copied with a list's indentation is dedented", async () => {
  const { dedentCommon } = await import("../src/tools/index");
  expect(dedentCommon("   a\n     b\n\n   c\n")).toBe("a\n  b\n\nc\n");
  expect(dedentCommon("a\n  b\n")).toBe("a\n  b\n");
});
