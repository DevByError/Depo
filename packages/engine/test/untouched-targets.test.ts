import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { stillToDo, targetFiles, untouchedTargets } from "../src/agent/request-check";
import { tempDir } from "./helpers";

const REQUEST =
  "Add a multiply(a, b) function to src/math.ts and a test for it in src/math.test.ts. Run the tests with bun test.";

function project() {
  const root = tempDir("untouched").dir;
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/math.ts"), "export const add = (a: number, b: number) => a + b;\n");
  fs.writeFileSync(path.join(root, "src/math.test.ts"), "// tests\n");
  return root;
}

test("the files a request puts work in are found", () => {
  expect(targetFiles(REQUEST)).toEqual(["src/math.ts", "src/math.test.ts"]);
  expect(targetFiles("look at src/math.ts and explain it")).toEqual([]);
});

test("a named test file that was not changed keeps the step open", () => {
  const root = project();
  fs.appendFileSync(
    path.join(root, "src/math.ts"),
    "export function multiply(a: number, b: number) {\n  return a * b;\n}\n",
  );
  const left = stillToDo(REQUEST, root, ["src/math.ts"]);
  expect(left).toHaveLength(1);
  expect(left[0]).toContain("src/math.test.ts");
  expect(stillToDo(REQUEST, root, ["src/math.ts", "src/math.test.ts"])).toEqual([]);
});

test("a named file that does not exist must be written", () => {
  const root = project();
  fs.rmSync(path.join(root, "src/math.test.ts"));
  expect(untouchedTargets(REQUEST, root, ["src/math.ts"])[0]).toContain("does not exist");
});

test("a request for a test with no test file written is not done", async () => {
  const { missingTest } = await import("../src/agent/request-check");
  const ask = "Now also add divide(a, b) that throws an Error when b is 0, with a test.";
  expect(missingTest(ask, ["src/math.ts"])).toHaveLength(1);
  expect(missingTest(ask, ["src/math.ts", "src/math.test.ts"])).toEqual([]);
  expect(missingTest("Add divide to src/math.ts. Run the tests with bun test.", ["src/math.ts"])).toEqual([]);
  expect(missingTest("Fix the login page", ["src/a.ts"])).toEqual([]);
});

test("a function the request names must be defined, even when the tests pass", async () => {
  const { missingFunctions } = await import("../src/agent/request-check");
  const root = project();
  const ask = "Now also add divide(a, b) that throws an Error when b is 0, with a test.";
  expect(missingFunctions(ask, root, ["src/math.test.ts"])[0]).toContain("divide(a, b)");
  fs.appendFileSync(
    path.join(root, "src/math.ts"),
    "export function divide(a: number, b: number) {\n  return a / b;\n}\n",
  );
  expect(missingFunctions(ask, root, ["src/math.ts"])).toEqual([]);
  expect(missingFunctions("Add a multiply(a, b) function", root, [])).toEqual([]);
});
