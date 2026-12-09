import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ApprovalCenter } from "../src/approvals";
import { openDatabase } from "../src/db";
import { EventBus } from "../src/events/bus";
import { createLogger } from "../src/logger";
import { executeTool, unknownPackages } from "../src/tools/index";
import { tempDir } from "./helpers";

function setup() {
  const root = tempDir("invented").dir;
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "calc", devDependencies: { vitest: "1" } }),
  );
  fs.writeFileSync(
    path.join(root, "src/math.test.ts"),
    'import { expect, test } from "bun:test";\nimport { add } from "./math";\n\ntest("add", () => {\n  expect(add(2, 3)).toBe(5);\n});\n',
  );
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
    readPaths: new Set<string>(["src/math.test.ts"]),
  } as never;
  return { root, ctx };
}

test("packages the project has, built-ins and relative files are known; others are not", () => {
  const { root } = setup();
  const text =
    'import { test } from "bun:test";\nimport fs from "node:fs";\nimport path from "path";\nimport v from "vitest";\nimport a from "./a";\nimport { expect } from "@playwright/test";\nimport x from "left-pad/lib/x";\n';
  expect(unknownPackages(root, "src/a.test.ts", text)).toEqual(["@playwright/test", "left-pad"]);
});

test("a test file that imports a library the project does not have is refused once", async () => {
  const { root, ctx } = setup();
  const text =
    'import { expect } from "@playwright/test";\nimport { add } from "./math";\n\ntest("add", () => {\n  expect(add(2, 3)).toBe(5);\n});\n';
  const r1 = await executeTool("write_file", { path: "src/math.test.ts", content: text }, ctx);
  expect(r1.isError).toBe(true);
  expect(r1.content).toContain("@playwright/test");
  expect(fs.readFileSync(path.join(root, "src/math.test.ts"), "utf8")).toContain("bun:test");
  const r2 = await executeTool("write_file", { path: "src/math.test.ts", content: text }, ctx);
  expect(r2.isError).toBe(false);
});

test("a test file that loses an existing test is refused once", async () => {
  const { root, ctx } = setup();
  const text =
    'import { expect, test } from "bun:test";\nimport { multiply } from "./math";\n\ntest("multiply", () => {\n  expect(multiply(2, 3)).toBe(6);\n});\n';
  const r1 = await executeTool("write_file", { path: "src/math.test.ts", content: text }, ctx);
  expect(r1.isError).toBe(true);
  expect(r1.content).toContain('test "add"');
  expect(fs.readFileSync(path.join(root, "src/math.test.ts"), "utf8")).toContain('test("add"');
});
