import type { McpCatalogEntry, McpRegistryHit } from "@depo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Search, Sparkles } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { call } from "@/lib/engine";
import { useEngine } from "@/store/engine";
import { useUi } from "@/store/ui";
import { BulkInstall } from "./BulkInstall";

const ACCESS_LABEL: Record<McpCatalogEntry["access"][number], string> = {
  files: "Files",
  network: "Internet",
  commands: "Runs commands",
  browser: "Browser",
  database: "Database",
  account: "Your account",
};

const RUNTIME_HINT: Record<McpCatalogEntry["runtime"], string> = {
  npx: "Needs Node.js (npx).",
  uvx: "Needs uv: run pip install uv, then restart Depo.",
  docker: "Needs Docker Desktop running.",
};

const SMALL_LABEL: Record<McpCatalogEntry["smallModel"], string> = {
  good: "Small models: good",
  fair: "Small models: fair",
  hard: "Small models: hard",
};

/** A registry name ("io.github.owner/some-server") as a Depo server name ("some-server"). */
export function serverNameFor(registryName: string): string {
  const last = registryName.split("/").pop() ?? registryName;
  return (
    last
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "")
      .slice(0, 31) || "server"
  );
}

/** The open project's folder, for servers that work in one folder. */
function useProjectFolder(): string {
  const projectId = useUi((s) => s.projectId);
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => call("projects.list", { includeArchived: true }),
    enabled: useEngine((s) => s.status === "open"),
  });
  return projects.data?.projects.find((p) => p.id === projectId)?.rootPath ?? "";
}

export function McpRecommended({ onAdded }: { onAdded: () => void }) {
  const status = useEngine((s) => s.status);
  const qc = useQueryClient();
  const folder = useProjectFolder();
  const catalog = useQuery({
    queryKey: ["mcp", "catalog"],
    queryFn: () => call("mcp.catalog", {}),
    enabled: status === "open",
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["mcp"] });
    onAdded();
  };
  const entries = catalog.data?.entries ?? [];
  // "Install all" adds the servers that need no file or token; folder servers use the open project.
  const bulk = entries.filter((e) => !e.installed && e.inputs.every((i) => i.kind === "folder"));
  return (
    <section aria-labelledby="mcp-rec" className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 id="mcp-rec" className="flex items-center gap-2 text-sm font-semibold text-fg">
          <Sparkles className="size-4 text-accent" aria-hidden /> Recommended MCP servers
        </h2>
        <span className="flex-1" />
        <BulkInstall
          label="Install all recommended"
          title="Add the recommended MCP servers"
          description={
            <>
              Each server is added switched off. Before an agent can use one, test it (Depo connects, lists
              its tools and scans them) and switch it on yourself. Folder servers get the open project
              {folder ? ` (${folder})` : " (open a project first)"}. GitHub and SQLite need a token or a file,
              so add those from their cards.
            </>
          }
          items={bulk.map((e) => ({
            id: e.id,
            name: e.title,
            defaultOn: true,
            detail: `Can reach: ${e.access.length ? e.access.map((a) => ACCESS_LABEL[a]).join(", ") : "nothing outside itself"} · ${e.accessNote}${e.ready ? "" : ` · ${RUNTIME_HINT[e.runtime]}`}`,
          }))}
          install={(id) => {
            const e = entries.find((x) => x.id === id);
            const values: Record<string, string> = {};
            for (const i of e?.inputs ?? []) {
              if (!folder) throw new Error("Open a project first: this server works in one folder.");
              values[i.key] = folder;
            }
            return call("mcp.addRecommended", { id, values });
          }}
          onDone={refresh}
        />
      </div>
      <p className="text-xs text-muted">
        Free servers that run on this PC, from the MCP project or the company behind the tool. Every tool of
        an enabled server is added to each agent prompt, so a small model works best with only two or three
        switched on.
      </p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {entries.map((e) => (
          <RecommendedCard key={e.id} entry={e} folder={folder} onAdded={refresh} />
        ))}
      </ul>
    </section>
  );
}

function RecommendedCard({
  entry: e,
  folder,
  onAdded,
}: {
  entry: McpCatalogEntry;
  folder: string;
  onAdded: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const inputValue = (key: string, kind: string) => values[key] ?? (kind === "folder" ? folder : "");
  const add = useMutation({
    mutationFn: () =>
      call("mcp.addRecommended", {
        id: e.id,
        values: Object.fromEntries(e.inputs.map((i) => [i.key, inputValue(i.key, i.kind)])),
      }),
    onSuccess: onAdded,
  });
  const missing = e.inputs.some((i) => !inputValue(i.key, i.kind).trim());
  return (
    <li className="flex flex-col gap-1.5 rounded-lg border border-border bg-panel p-3">
      <div className="flex items-baseline gap-2">
        <span className="text-[13px] font-medium text-fg">{e.title}</span>
        <span className="truncate text-[11px] text-subtle">{e.maintainer}</span>
      </div>
      <p className="text-xs text-muted">{e.description}</p>
      <div className="flex flex-wrap gap-1">
        {(e.access.length ? e.access : (["none"] as const)).map((a) => (
          <span
            key={a}
            className="rounded border border-border px-1.5 py-px text-[10.5px] text-muted"
            title={e.accessNote}
          >
            {a === "none" ? "No outside access" : ACCESS_LABEL[a]}
          </span>
        ))}
        <span
          title={e.smallModelNote}
          className={cn(
            "rounded px-1.5 py-px text-[10.5px]",
            e.smallModel === "good" && "bg-success/15 text-success",
            e.smallModel === "fair" && "bg-warning/15 text-warning",
            e.smallModel === "hard" && "bg-danger/15 text-danger",
          )}
        >
          {SMALL_LABEL[e.smallModel]}
        </span>
      </div>
      <p className="text-[11px] text-subtle">{e.accessNote}</p>
      {!e.ready && <p className="text-[11px] text-warning">{RUNTIME_HINT[e.runtime]}</p>}
      {!e.installed &&
        e.inputs.map((i) => (
          <input
            key={i.key}
            aria-label={`${e.title}: ${i.label}`}
            type={i.kind === "secret" ? "password" : "text"}
            autoComplete="off"
            placeholder={i.placeholder ?? i.label}
            value={inputValue(i.key, i.kind)}
            onChange={(ev) => setValues({ ...values, [i.key]: ev.target.value })}
            className="h-8 rounded-md border border-border bg-bg px-2 font-mono text-xs text-fg"
          />
        ))}
      <div className="mt-auto flex items-center gap-2 pt-1 text-[11px] text-subtle">
        <a
          href={e.repo}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 hover:text-fg"
        >
          Source <ExternalLink className="size-3" aria-hidden />
        </a>
        <span>· {e.licence}</span>
        <Button
          size="sm"
          className="ml-auto"
          disabled={e.installed || missing || add.isPending}
          onClick={() => add.mutate()}
          aria-label={e.installed ? `${e.title} added` : `Add ${e.title}`}
        >
          {e.installed ? "Added" : add.isPending ? "Adding…" : "Add"}
        </Button>
      </div>
      {add.isError && (
        <p role="alert" className="text-xs text-danger">
          {(add.error as Error).message}
        </p>
      )}
    </li>
  );
}

/** Search the official MCP Registry and add one server at a time. */
export function McpRegistrySearch({ onAdded }: { onAdded: () => void }) {
  const [query, setQuery] = useState("");
  const search = useMutation({ mutationFn: () => call("mcp.registrySearch", { query: query.trim() }) });
  return (
    <section aria-labelledby="mcp-reg" className="rounded-lg border border-border bg-panel p-4">
      <h2 id="mcp-reg" className="text-sm font-semibold text-fg">
        Find more in the MCP Registry
      </h2>
      <p className="mt-1 text-xs text-muted">
        The official, vendor-neutral list of MCP servers. Add one at a time: anyone can publish there, so read
        the source before you switch a server on. Servers that run online only cannot be added.{" "}
        <a
          href="https://registry.modelcontextprotocol.io"
          target="_blank"
          rel="noreferrer"
          className="text-accent hover:underline"
        >
          Open the registry
        </a>
      </p>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (query.trim().length > 1) search.mutate();
        }}
      >
        <input
          aria-label="Search the MCP Registry"
          value={query}
          onChange={(ev) => setQuery(ev.target.value)}
          placeholder="e.g. postgres, notion, excel"
          className="h-9 min-w-0 flex-1 rounded-md border border-border bg-bg px-3 text-[13px] text-fg"
        />
        <Button type="submit" disabled={query.trim().length < 2 || search.isPending}>
          <Search aria-hidden /> Search
        </Button>
      </form>
      {search.isError && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {(search.error as Error).message}
        </p>
      )}
      <ul className="mt-2 flex flex-col gap-2">
        {(search.data?.hits ?? []).map((h) => (
          <RegistryRow key={h.name} hit={h} onAdded={onAdded} />
        ))}
        {search.data && search.data.hits.length === 0 && (
          <li className="text-[13px] text-muted">Nothing found.</li>
        )}
      </ul>
    </section>
  );
}

function RegistryRow({ hit, onAdded }: { hit: McpRegistryHit; onAdded: () => void }) {
  const add = useMutation({
    mutationFn: () =>
      call("mcp.add", {
        name: serverNameFor(hit.name),
        transport: "stdio",
        command: hit.command ?? "",
        args: hit.args,
      }),
    onSuccess: onAdded,
  });
  return (
    <li className="flex flex-col gap-1 rounded-md border border-border bg-bg p-2.5">
      <div className="flex items-center gap-2">
        <span className="truncate text-[13px] font-medium text-fg">{hit.name}</span>
        {hit.version && <span className="text-[11px] text-subtle">{hit.version}</span>}
        <span className="flex-1" />
        {hit.command ? (
          <Button
            size="sm"
            disabled={add.isPending || add.isSuccess}
            onClick={() => add.mutate()}
            aria-label={`Add ${hit.name}`}
          >
            {add.isSuccess ? "Added" : "Add"}
          </Button>
        ) : (
          <span className="text-[11px] text-subtle">{hit.note}</span>
        )}
      </div>
      {hit.description && <p className="text-xs text-muted">{hit.description}</p>}
      <div className="flex items-center gap-2 text-[11px] text-subtle">
        {hit.command && <code className="truncate font-mono">{[hit.command, ...hit.args].join(" ")}</code>}
        {hit.repo && (
          <a
            href={hit.repo}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 hover:text-fg"
          >
            Source <ExternalLink className="size-3" aria-hidden />
          </a>
        )}
      </div>
      {add.isError && (
        <p role="alert" className="text-xs text-danger">
          {(add.error as Error).message}
        </p>
      )}
    </li>
  );
}
