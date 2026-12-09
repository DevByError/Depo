import type { McpCatalogEntry } from "@depo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEngine } from "@/store/engine";
import { useUi } from "@/store/ui";

const calls: { method: string; params: Record<string, unknown> }[] = [];
const responses: Record<string, (p: Record<string, unknown>) => unknown> = {};
vi.mock("@/lib/engine", () => ({
  call: (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    const f = responses[method];
    if (!f) return Promise.reject(new Error(`unmocked ${method}`));
    try {
      return Promise.resolve(f(params));
    } catch (err) {
      return Promise.reject(err);
    }
  },
}));

import { BulkInstall } from "./BulkInstall";
import { McpRecommended, McpRegistrySearch, serverNameFor } from "./McpCatalog";

function wrap(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const entry = (over: Partial<McpCatalogEntry>): McpCatalogEntry => ({
  id: "time",
  name: "time",
  title: "Time",
  description: "Current time.",
  access: [],
  accessNote: "Nothing outside itself.",
  repo: "https://github.com/modelcontextprotocol/servers",
  licence: "MIT",
  maintainer: "MCP project",
  runtime: "uvx",
  command: "uvx",
  args: ["mcp-server-time"],
  inputs: [],
  smallModel: "good",
  smallModelNote: "",
  installed: false,
  ready: true,
  ...over,
});

beforeEach(() => {
  calls.length = 0;
  for (const k of Object.keys(responses)) delete responses[k];
  useEngine.setState({ status: "open" });
  useUi.setState({ projectId: "prj_1" });
  responses["projects.list"] = () => ({ projects: [{ id: "prj_1", rootPath: "C:\\work\\shop" }] });
});
afterEach(cleanup);

describe("Install all", () => {
  it("lists what will be installed with large ones unticked, installs one by one and lists failures", async () => {
    const installed: string[] = [];
    const done = vi.fn();
    wrap(
      <BulkInstall
        label="Install all"
        title="Install knowledge packs"
        description="desc"
        items={[
          { id: "a", name: "Pack A", sizeMb: 3, defaultOn: true },
          { id: "b", name: "Pack B", sizeMb: 5, defaultOn: true },
          { id: "big", name: "Big pack", sizeMb: 250, defaultOn: false },
        ]}
        install={async (id) => {
          installed.push(id);
          if (id === "b") throw new Error("No documents found at docs. The catalog path may have moved.");
        }}
        onDone={done}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Install all (3)" }));
    const big = screen.getByRole("checkbox", { name: /Big pack/ }) as HTMLInputElement;
    expect(big.checked).toBe(false);
    expect(screen.getByText(/2 selected · about 8 MB/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Install 2/ }));
    expect(await screen.findByText("Installed 1 of 2.")).toBeTruthy();
    expect(installed).toEqual(["a", "b"]);
    expect(done).toHaveBeenCalledTimes(2);
    const failures = screen.getByRole("list", { name: "Failed installs" });
    expect(within(failures).getByText(/Pack B:/)).toBeTruthy();
    expect(within(failures).getByText(/may have moved/)).toBeTruthy();
  });
});

describe("recommended MCP servers", () => {
  it("shows access, licence and small-model fit; a server with a token asks for it and sends it as a value", async () => {
    responses["mcp.catalog"] = () => ({
      entries: [
        entry({}),
        entry({
          id: "github",
          name: "github",
          title: "GitHub",
          access: ["network", "account"],
          runtime: "docker",
          ready: false,
          smallModel: "hard",
          inputs: [
            {
              key: "token",
              label: "GitHub personal access token",
              kind: "secret",
              env: "GITHUB_PERSONAL_ACCESS_TOKEN",
            },
          ],
        }),
      ],
    });
    responses["mcp.addRecommended"] = () => ({});
    wrap(<McpRecommended onAdded={() => {}} />);
    expect(await screen.findByText("Small models: hard")).toBeTruthy();
    expect(screen.getByText("Your account")).toBeTruthy();
    expect(screen.getByText(/Needs Docker Desktop running/)).toBeTruthy();
    const addGithub = screen.getByRole("button", { name: "Add GitHub" }) as HTMLButtonElement;
    expect(addGithub.disabled).toBe(true);
    const token = screen.getByLabelText("GitHub: GitHub personal access token") as HTMLInputElement;
    expect(token.type).toBe("password");
    fireEvent.change(token, { target: { value: "github_pat_TEST" } });
    fireEvent.click(addGithub);
    await waitFor(() => expect(calls.some((c) => c.method === "mcp.addRecommended")).toBe(true));
    expect(calls.find((c) => c.method === "mcp.addRecommended")?.params).toEqual({
      id: "github",
      values: { token: "github_pat_TEST" },
    });
  });

  it("Install all recommended adds the servers without tokens, folder ones in the open project", async () => {
    responses["mcp.catalog"] = () => ({
      entries: [
        entry({}),
        entry({
          id: "filesystem",
          name: "filesystem",
          title: "Filesystem",
          access: ["files"],
          inputs: [{ key: "folder", label: "Folder it may use", kind: "folder" }],
        }),
        entry({
          id: "github",
          name: "github",
          title: "GitHub",
          inputs: [{ key: "token", label: "Token", kind: "secret" }],
        }),
        entry({ id: "memory", name: "memory", title: "Memory", installed: true }),
      ],
    });
    responses["mcp.addRecommended"] = () => ({});
    wrap(<McpRecommended onAdded={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Install all recommended (2)" }));
    expect(await screen.findByText(/C:\\work\\shop/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Install 2/ }));
    expect(await screen.findByText("Installed 2 of 2.")).toBeTruthy();
    const added = calls.filter((c) => c.method === "mcp.addRecommended").map((c) => c.params);
    expect(added).toEqual([
      { id: "time", values: {} },
      { id: "filesystem", values: { folder: "C:\\work\\shop" } },
    ]);
  });
});

describe("MCP Registry search", () => {
  it("names a server from its registry name and adds a local one; an online-only one says why not", async () => {
    expect(serverNameFor("io.github.someone/Notes MCP")).toBe("notes-mcp");
    responses["mcp.registrySearch"] = () => ({
      hits: [
        {
          name: "io.github.a/notes",
          description: "Notes",
          version: "1.0.0",
          repo: null,
          command: "npx",
          args: ["-y", "notes-mcp"],
          note: null,
        },
        {
          name: "ai.example/hosted",
          description: "Hosted",
          version: "2.0.0",
          repo: null,
          command: null,
          args: [],
          note: "Runs online only: Depo connects only to servers on this PC.",
        },
      ],
    });
    responses["mcp.add"] = () => ({});
    wrap(<McpRegistrySearch onAdded={() => {}} />);
    fireEvent.change(screen.getByLabelText("Search the MCP Registry"), { target: { value: "notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add io.github.a/notes" }));
    await waitFor(() => expect(calls.some((c) => c.method === "mcp.add")).toBe(true));
    expect(calls.find((c) => c.method === "mcp.add")?.params).toEqual({
      name: "notes",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notes-mcp"],
    });
    expect(screen.getByText(/Runs online only/)).toBeTruthy();
  });
});
