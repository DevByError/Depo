import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createEngine, type Engine } from "../src/engine";
import { PACK_CATALOG } from "../src/knowledge/catalog";
import { catalogCommand, MCP_CATALOG } from "../src/mcp/catalog";
import { registryHit } from "../src/mcp/manager";
import { parseGithubUrl } from "../src/util/github";
import { TEST_TOKEN, tempDir } from "./helpers";

let engine: Engine | null = null;
let cleanup = () => {};
afterEach(async () => {
  await engine?.stop("test");
  engine = null;
  cleanup();
  cleanup = () => {};
});

async function start() {
  const t = tempDir("depo catalogs");
  cleanup = t.cleanup;
  const e = createEngine({ dataRoot: path.join(t.dir, "data"), token: TEST_TOKEN, heartbeatMs: 60_000 });
  engine = e;
  await e.start();
  return { e, dir: t.dir };
}

describe("knowledge pack catalog", () => {
  test("every pack has a GitHub folder address, its file types, and a unique id and name", () => {
    expect(PACK_CATALOG.length).toBeGreaterThanOrEqual(40);
    expect(new Set(PACK_CATALOG.map((c) => c.id)).size).toBe(PACK_CATALOG.length);
    expect(new Set(PACK_CATALOG.map((c) => c.name)).size).toBe(PACK_CATALOG.length);
    for (const c of PACK_CATALOG) {
      const gh = parseGithubUrl(c.url);
      expect(gh?.subpath, c.id).toBeTruthy();
      expect(c.extensions.length, c.id).toBeGreaterThan(0);
      expect(c.verified, c.id).toBe(true);
      expect(c.licence, c.id).toBeTruthy();
    }
    // The big downloads start unticked in "Install all".
    for (const id of ["mdn-web", "nextjs"]) expect(PACK_CATALOG.find((c) => c.id === id)?.large).toBe(true);
    // Express moved its docs off the gh-pages branch.
    expect(PACK_CATALOG.find((c) => c.id === "express")?.url).toContain("/tree/main/src/content/docs/en/5x");
  });

  test("AsciiDoc (Pro Git) and DocBook SGML (PostgreSQL) files are indexed with their headings", async () => {
    const { e, dir } = await start();
    const docs = path.join(dir, "docs");
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(
      path.join(docs, "branching.asc"),
      "== Git Branching\n\nA branch in Git is simply a lightweight movable pointer to a commit.\n",
    );
    fs.writeFileSync(
      path.join(docs, "indexes.sgml"),
      "<chapter id='indexes'><title>Indexes</title><para>A B-tree index speeds up equality and range queries &mdash; most of the time.</para></chapter>",
    );
    const pack = await e.knowledge.importPath({ name: "Mixed", path: docs });
    expect(pack.docCount).toBe(2);
    const git = e.knowledge.search("movable pointer commit");
    expect(git[0]?.title).toBe("Git Branching");
    const pg = e.knowledge.search("B-tree index range queries");
    expect(pg[0]?.title).toBe("Indexes");
    expect(pg[0]?.snippet).not.toContain("<para>");
  });
});

describe("recommended MCP servers", () => {
  test("each entry fills in the owner's values; secrets go to the environment, never the command line", () => {
    const fsEntry = MCP_CATALOG.find((x) => x.id === "filesystem");
    const gh = MCP_CATALOG.find((x) => x.id === "github");
    if (!fsEntry || !gh) throw new Error("catalog incomplete");
    expect(catalogCommand(fsEntry, { folder: "C:\\work\\shop" }).args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "C:\\work\\shop",
    ]);
    expect(() => catalogCommand(fsEntry, {})).toThrow(/needs folder it may use/);
    const run = catalogCommand(gh, { token: "github_pat_TEST" });
    expect(run.env).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: "github_pat_TEST" });
    expect(run.args.join(" ")).not.toContain("github_pat_TEST");
  });

  test("every recommended server can be added; it starts disabled and untested; adding twice is refused", async () => {
    const { e, dir } = await start();
    const values = { folder: dir, database: path.join(dir, "app.db"), token: "github_pat_TEST" };
    for (const entry of MCP_CATALOG) {
      const s = e.mcp.addFromCatalog(entry.id, values);
      expect(s.name).toBe(entry.name);
      expect(s.enabled).toBe(false);
      expect(s.vetting).toBeNull();
    }
    expect(e.mcp.list()).toHaveLength(MCP_CATALOG.length);
    expect(e.mcp.list().find((s) => s.name === "github")?.envKeys).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);
    expect(() => e.mcp.addFromCatalog("time", {})).toThrow(/already exists/);
    const listed = e.mcp.catalog((exe) => (exe === "npx" ? "C:\\node\\npx.cmd" : null));
    expect(listed.every((x) => x.installed)).toBe(true);
    expect(listed.find((x) => x.id === "memory")?.ready).toBe(true);
    expect(listed.find((x) => x.id === "fetch")?.ready).toBe(false);
  });

  test("registry entries map to npx, uvx or docker; online-only servers say why they cannot be added", async () => {
    expect(
      registryHit({
        name: "io.github.a/notes",
        packages: [{ registryType: "npm", identifier: "notes-mcp" }],
      }),
    ).toMatchObject({ command: "npx", args: ["-y", "notes-mcp"], note: null });
    expect(
      registryHit({ name: "b/py", packages: [{ registry_type: "pypi", identifier: "py-mcp" }] }),
    ).toMatchObject({
      command: "uvx",
      args: ["py-mcp"],
    });
    expect(
      registryHit({ name: "c/img", packages: [{ registryType: "oci", identifier: "ghcr.io/c/img" }] }),
    ).toMatchObject({ command: "docker", args: ["run", "-i", "--rm", "ghcr.io/c/img"] });
    expect(
      registryHit({ name: "d/hosted", remotes: [{ type: "streamable-http", url: "https://x.example/mcp" }] }),
    ).toMatchObject({ command: null, note: expect.stringContaining("online only") });

    const { e } = await start();
    let asked = "";
    const fake = (async (url: string) => {
      asked = String(url);
      return new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "a/one",
                description: "first",
                packages: [{ registryType: "npm", identifier: "one" }],
              },
            },
            { server: { name: "a/one", description: "duplicate version" } },
          ],
        }),
      );
    }) as unknown as typeof fetch;
    const hits = await e.mcp.registrySearch("sql lite", fake);
    expect(asked).toBe("https://registry.modelcontextprotocol.io/v0/servers?search=sql%20lite&limit=30");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.command).toBe("npx");
  });
});
