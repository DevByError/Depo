import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { cleanExit, runScanner, SCANNER_COMMANDS } from "../src/security/scanners";
import { tempDir } from "./helpers";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("how Depo calls the real scanners", () => {
  test("Semgrep uses a named rule set (auto needs metrics, which Depo turns off)", () => {
    const cmd = SCANNER_COMMANDS.semgrep?.(".", "out.json") ?? "";
    expect(cmd).toContain("--metrics off");
    expect(cmd).toContain("--config p/default");
    expect(cmd).not.toContain("--config auto");
  });

  test("OSV-Scanner uses the v2 'scan source' command and --output-file", () => {
    const cmd = SCANNER_COMMANDS["osv-scanner"]?.(".", "out.json") ?? "";
    expect(cmd).toStartWith("osv-scanner scan source ");
    expect(cmd).toContain('--output-file "out.json"');
    expect(cmd).not.toMatch(/--output "/);
  });

  test("OSV-Scanner's exit 128 (no package files) is a clean run with no findings", async () => {
    expect(cleanExit("osv-scanner", 128)).toContain("No package files");
    expect(cleanExit("osv-scanner", 1)).toBeNull();
    expect(cleanExit("semgrep", 128)).toBeNull();

    const t = tempDir("depo osv fake");
    cleanups.push(t.cleanup);
    const bin = path.join(t.dir, "bin");
    fs.mkdirSync(bin);
    if (process.platform === "win32") {
      fs.writeFileSync(
        path.join(bin, "osv-scanner.cmd"),
        "@echo No package sources found.\r\n@exit /b 128\r\n",
      );
    } else {
      fs.writeFileSync(
        path.join(bin, "osv-scanner"),
        "#!/bin/sh\necho 'No package sources found.'\nexit 128\n",
      );
      fs.chmodSync(path.join(bin, "osv-scanner"), 0o755);
    }
    const project = path.join(t.dir, "project");
    fs.mkdirSync(project);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${saved ?? ""}`;
    cleanups.push(() => {
      process.env.PATH = saved;
    });
    const run = await runScanner("osv-scanner", project, path.join(t.dir, "tmp"));
    expect(run.ran).toBe(true);
    expect(run.findings).toEqual([]);
    expect(run.note).toBe("No package files to check (0 finding(s)).");
  });
});
