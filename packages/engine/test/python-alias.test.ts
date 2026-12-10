import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  isStorePythonAlias,
  prependPath,
  pythonOnPath,
  realPythonDirsForEnv,
  runShell,
} from "../src/tools/shell/run";
import { tempDir } from "./helpers";

/**
 * On Windows, bare `python` on PATH is often the Microsoft Store "App execution alias" stub, which
 * prints "Python was not found" and runs no code. Depo puts the real interpreter first on the PATH
 * of the commands it runs (never the user's own PATH), so projects and the diagnostics can run
 * Python and pytest.
 */

describe("the Windows Store python alias is detected and worked around", () => {
  test("the Store alias path is recognised", () => {
    expect(isStorePythonAlias("C:\\Users\\U\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe")).toBe(true);
    expect(isStorePythonAlias("C:/Users/U/AppData/Local/Programs/Python/Python312/python.exe")).toBe(false);
    expect(isStorePythonAlias("C:\\Python312\\python.exe")).toBe(false);
  });

  test("prependPath puts dirs first, moving any already present ahead of the rest", () => {
    expect(prependPath("C:\\a;C:\\b", ["C:\\py", "C:\\py\\Scripts"])).toBe(
      "C:\\py;C:\\py\\Scripts;C:\\a;C:\\b",
    );
    // Already present but behind the stub: moved to the front.
    expect(prependPath("C:\\WindowsApps;C:\\py;C:\\a", ["C:\\py"])).toBe("C:\\py;C:\\WindowsApps;C:\\a");
    // Already first: unchanged.
    expect(prependPath("C:\\py;C:\\a", ["C:\\py"])).toBe("C:\\py;C:\\a");
    expect(prependPath("", ["C:\\py"])).toBe("C:\\py");
  });

  test("pythonOnPath finds the first python.exe on a PATH", () => {
    const t = tempDir("depo pyonpath");
    try {
      const real = path.join(t.dir, "real");
      const empty = path.join(t.dir, "empty");
      fs.mkdirSync(real, { recursive: true });
      fs.mkdirSync(empty, { recursive: true });
      fs.writeFileSync(path.join(real, "python.exe"), "");
      expect(pythonOnPath(`${empty};${real}`)).toBe(path.join(real, "python.exe"));
      expect(pythonOnPath(empty)).toBeNull();
    } finally {
      t.cleanup();
    }
  });

  // The real proof: run `python` through Depo's shell and confirm a real interpreter answers, even
  // where bare `python` would be the Store stub. Skipped on non-Windows and where no real Python is
  // installed (then there is nothing to fall back to).
  const hasReal = process.platform === "win32" && realPythonDirsForEnv().length > 0;
  test.skipIf(!hasReal)(
    "Depo runs the real python, not the Store stub",
    async () => {
      const r = await runShell({
        command: "python -c \"print('depo-ok-1337')\"",
        cwd: tempDir("depo pyrun").dir,
        timeoutMs: 30_000,
        maxOutputBytes: 100_000,
      });
      expect(r.output).toContain("depo-ok-1337");
      expect(r.output).not.toContain("Python was not found");
      expect(r.exitCode).toBe(0);
    },
    40_000,
  );
});
