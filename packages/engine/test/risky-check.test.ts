import { describe, expect, test } from "bun:test";
import { type FileLike, lockfileNotes, riskyCheck } from "../src/readiness/checks";

/** A lockfile change should be surfaced with its cause, not silently shipped (roadmap T14). */

function f(path: string, kind: FileLike["kind"] = "modified"): FileLike {
  return { path, kind, additions: 1, deletions: 0, binary: false };
}

describe("lockfile changes are surfaced with their cause", () => {
  test("a lockfile that changed alongside its manifest is explained", () => {
    const notes = lockfileNotes([f("package.json"), f("bun.lock"), f("src/app.ts")]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("bun.lock");
    expect(notes[0]).toContain("package.json");
    expect(notes[0]).toContain("dependency was added or updated");
  });

  test("a lockfile that changed on its own is flagged for a check", () => {
    const notes = lockfileNotes([f("bun.lock")]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("its manifest did not");
  });

  test("manifest and lockfile are matched within the same directory", () => {
    // A web/ lockfile is explained by web/package.json, not a root one.
    const notes = lockfileNotes([f("web/package.json"), f("web/package-lock.json")]);
    expect(notes[0]).toContain("web/package-lock.json changed because web/package.json did");
  });

  test("Python and Rust lockfiles map to their own manifests", () => {
    expect(lockfileNotes([f("pyproject.toml"), f("uv.lock")])[0]).toContain("pyproject.toml");
    expect(lockfileNotes([f("Cargo.lock")])[0]).toContain("its manifest did not");
    expect(lockfileNotes([f("Cargo.toml"), f("Cargo.lock")])[0]).toContain("Cargo.toml");
  });

  test("a deleted lockfile is not reported as a dependency change", () => {
    expect(lockfileNotes([f("bun.lock", "deleted")])).toHaveLength(0);
  });

  test("riskyCheck carries the lockfile note as evidence", () => {
    const r = riskyCheck([f("package.json"), f("bun.lock")]);
    expect(r.state).toBe("warn");
    expect(r.evidence?.some((e) => e.includes("bun.lock"))).toBe(true);
  });

  test("riskyCheck with no risky files passes and has no lockfile note", () => {
    const r = riskyCheck([f("src/app.ts")]);
    expect(r.state).toBe("pass");
  });
});
