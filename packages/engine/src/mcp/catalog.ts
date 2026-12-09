/**
 * Recommended MCP servers: free, run on this PC, and either the official reference servers or
 * maintained by the company behind the tool. Each one is added disabled; the owner tests (scan)
 * and enables it like any other server. Checked on npm, PyPI and GitHub on 2026-12-09.
 */

export type McpAccess = "files" | "network" | "commands" | "browser" | "database" | "account";

/** A value the owner gives when adding the server. */
export interface McpInputSpec {
  key: string;
  label: string;
  /** "folder" defaults to the open project; "secret" is typed by the owner and stored as an env value. */
  kind: "folder" | "file" | "secret";
  /** For secrets: the environment variable the server reads. */
  env?: string;
  placeholder?: string;
}

export interface McpCatalogEntry {
  id: string;
  /** The server name in Depo (lowercase). */
  name: string;
  title: string;
  description: string;
  access: McpAccess[];
  /** What it can reach, in plain words. */
  accessNote: string;
  repo: string;
  licence: string;
  maintainer: string;
  /** Program that must be on PATH to start it. */
  runtime: "npx" | "uvx" | "docker";
  command: string;
  /** `{key}` is replaced by the input with that key. */
  args: string[];
  inputs: McpInputSpec[];
  /** How well a ~9B local model uses it. */
  smallModel: "good" | "fair" | "hard";
  smallModelNote: string;
}

export const MCP_CATALOG: McpCatalogEntry[] = [
  {
    id: "filesystem",
    name: "filesystem",
    title: "Filesystem",
    description: "Read, write, move and search files inside one folder you choose.",
    access: ["files"],
    accessNote: "Only the folder you give (the open project by default).",
    repo: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
    licence: "MIT / Apache-2.0",
    maintainer: "MCP project (official reference server)",
    runtime: "npx",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "{folder}"],
    inputs: [{ key: "folder", label: "Folder it may use", kind: "folder" }],
    smallModel: "good",
    smallModelNote:
      "Simple tools; Depo's own file tools already cover the project, so this is mostly for other folders.",
  },
  {
    id: "git",
    name: "git",
    title: "Git",
    description: "Status, diff, log, branches and commits of one repository.",
    access: ["files", "commands"],
    accessNote: "The repository folder you give; it can commit there.",
    repo: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
    licence: "MIT / Apache-2.0",
    maintainer: "MCP project (official reference server)",
    runtime: "uvx",
    command: "uvx",
    args: ["mcp-server-git", "--repository", "{folder}"],
    inputs: [{ key: "folder", label: "Repository folder", kind: "folder" }],
    smallModel: "good",
    smallModelNote: "Clear, small tools.",
  },
  {
    id: "fetch",
    name: "fetch",
    title: "Fetch",
    description: "Download a web page and turn it into Markdown for the agent to read.",
    access: ["network"],
    accessNote: "Any web address the agent asks for.",
    repo: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
    licence: "MIT / Apache-2.0",
    maintainer: "MCP project (official reference server)",
    runtime: "uvx",
    command: "uvx",
    args: ["mcp-server-fetch"],
    inputs: [],
    smallModel: "good",
    smallModelNote: "One tool. Long pages use a lot of the context window.",
  },
  {
    id: "memory",
    name: "memory",
    title: "Memory (knowledge graph)",
    description: "Lets agents keep facts as a small knowledge graph between tasks.",
    access: ["files"],
    accessNote: "Writes one memory file in the server's own folder.",
    repo: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
    licence: "MIT / Apache-2.0",
    maintainer: "MCP project (official reference server)",
    runtime: "npx",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    inputs: [],
    smallModel: "fair",
    smallModelNote: "Small models often forget to use it; Depo's own Memory works without it.",
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    title: "Sequential thinking",
    description: "A step-by-step thinking scratchpad for hard problems.",
    access: [],
    accessNote: "Nothing outside itself.",
    repo: "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
    licence: "MIT / Apache-2.0",
    maintainer: "MCP project (official reference server)",
    runtime: "npx",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    inputs: [],
    smallModel: "fair",
    smallModelNote:
      "Works, but costs many extra calls; thinking models like ornith already reason on their own.",
  },
  {
    id: "time",
    name: "time",
    title: "Time",
    description: "Current time and time-zone conversion.",
    access: [],
    accessNote: "Nothing outside itself.",
    repo: "https://github.com/modelcontextprotocol/servers/tree/main/src/time",
    licence: "MIT / Apache-2.0",
    maintainer: "MCP project (official reference server)",
    runtime: "uvx",
    command: "uvx",
    args: ["mcp-server-time"],
    inputs: [],
    smallModel: "good",
    smallModelNote: "Two simple tools.",
  },
  {
    id: "sqlite",
    name: "sqlite",
    title: "SQLite",
    description: "Look at tables and run queries on one SQLite database file.",
    access: ["database", "files"],
    accessNote: "The database file you give; it can change data.",
    repo: "https://github.com/jparkerweb/mcp-sqlite",
    licence: "ISC",
    maintainer: "Community (jparkerweb), updated 2026",
    runtime: "npx",
    command: "npx",
    args: ["-y", "mcp-sqlite", "{database}"],
    inputs: [
      { key: "database", label: "SQLite database file", kind: "file", placeholder: "C:\\work\\app.db" },
    ],
    smallModel: "fair",
    smallModelNote: "Fine for simple queries; check any query that changes data.",
  },
  {
    id: "playwright",
    name: "playwright",
    title: "Playwright browser",
    description: "Opens a real browser: click, type, read pages and take screenshots.",
    access: ["browser", "network"],
    accessNote: "Any website, in its own browser profile.",
    repo: "https://github.com/microsoft/playwright-mcp",
    licence: "Apache-2.0",
    maintainer: "Microsoft",
    runtime: "npx",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    inputs: [],
    smallModel: "hard",
    smallModelNote:
      "About 20 tools and long page snapshots: a 9B model gets lost on multi-step browsing. Depo's own page check covers testing your app.",
  },
  {
    id: "github",
    name: "github",
    title: "GitHub",
    description: "Issues, pull requests, code search and repositories on GitHub.",
    access: ["network", "account"],
    accessNote: "Your GitHub account, with what your token allows. Needs a personal access token.",
    repo: "https://github.com/github/github-mcp-server",
    licence: "MIT",
    maintainer: "GitHub",
    runtime: "docker",
    command: "docker",
    args: ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
    inputs: [
      {
        key: "token",
        label: "GitHub personal access token",
        kind: "secret",
        env: "GITHUB_PERSONAL_ACCESS_TOKEN",
        placeholder: "github_pat_…",
      },
    ],
    smallModel: "hard",
    smallModelNote:
      "Dozens of tools fill a small model's context; give the token only the repositories and rights it needs.",
  },
  {
    id: "docker",
    name: "docker",
    title: "Docker MCP Toolkit",
    description:
      "Docker's own gateway to the MCP servers you turn on in Docker Desktop, each in a container.",
    access: ["commands", "network"],
    accessNote: "Whatever servers you enable in Docker Desktop's MCP Toolkit.",
    repo: "https://github.com/docker/mcp-gateway",
    licence: "MIT",
    maintainer: "Docker",
    runtime: "docker",
    command: "docker",
    args: ["mcp", "gateway", "run"],
    inputs: [],
    smallModel: "hard",
    smallModelNote:
      "Its tool list depends on what you enable in Docker Desktop; keep it short for a small model.",
  },
];

/** The command line of a catalog server with the owner's values put in. */
export function catalogCommand(
  e: McpCatalogEntry,
  values: Record<string, string>,
): { command: string; args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  for (const i of e.inputs) {
    const v = values[i.key]?.trim();
    if (!v) throw new Error(`${e.title} needs ${i.label.toLowerCase()}.`);
    if (i.kind === "secret" && i.env) env[i.env] = v;
  }
  const args = e.args.map((a) => a.replace(/\{(\w+)\}/g, (_m, k: string) => values[k]?.trim() ?? ""));
  return { command: e.command, args, env };
}
