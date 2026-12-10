import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import type { ToolDefinition } from "@depo/model-gateway";
import { type JsonValue, newId, type SearchHit } from "@depo/shared";
import { z } from "zod";
import { indexFor, snippetsText } from "../agent/codeindex-lite";
import type { ApprovalCenter } from "../approvals";
import type { EventBus } from "../events/bus";
import { firstLine, getLogger } from "../logger";
import { readPlaybook } from "../playbooks";
import { normalizeArgs } from "./args";
import { CODE_MAP_TOOLS } from "./codemap-tools";
import { DEVDB_TOOLS, type DevDbHooks } from "./devdb-tools";
import { DIAGNOSTICS_TOOLS, type DiagnosticsHooks } from "./diagnostics-tools";
import {
  appendFileTool,
  DEFAULT_IGNORES,
  deleteFileTool,
  editFileTool,
  listDirTool,
  readFileTool,
  replaceLinesTool,
  writeFileTool,
} from "./fs-tools";
import { gitDiff, gitStatus, isGitRepo } from "./git";
import { resolveInside, ToolError } from "./paths";
import { PREVIEW_TOOLS, type PreviewHooks } from "./preview-tools";
import type { QaHooks } from "./qa-tools";
import { REFERENCE_TOOLS, type ReferenceHooks } from "./reference-tools";
import { mainSchemaFile } from "./schema-files";
import { findFilesTool, searchTool } from "./search";
import { classifyCommand } from "./shell/policy";
import { runShell } from "./shell/run";
import {
  foreignKeyProblems,
  invalidStatements,
  longIdentifiers,
  matchForeignKeyTypes,
  onlyTables,
  withoutExistingTables,
} from "./sqlcheck";
import { checkable, compileProblem, describeCompileProblem } from "./syntax";

export { ToolError } from "./paths";

/** Everything a tool call needs: where it may act and whom to tell. */
export interface ToolContext {
  /** The folder the agent works in (the shadow workspace). */
  root: string;
  bus: EventBus;
  approvals: ApprovalCenter;
  projectId: string | null;
  taskId: string | null;
  agent: string;
  signal?: AbortSignal;
  /** Called after a file is created, changed or deleted. */
  onFileChanged?: (path: string) => void;
  /** Extra environment for commands (e.g. the project's virtual environment). */
  env?: Record<string, string>;
  /** Project command rules on top of the built-in policy (prefix match). */
  commandRules?: { allow: string[]; deny: string[] };
  /** Code index and memory of the project, when available. */
  knowledge?: ProjectKnowledge;
  /**
   * Files read (or written) in this task. When set, editing or overwriting an existing file that
   * was not read first is refused: small models otherwise guess the contents and break the file.
   */
  readPaths?: Set<string>;
  /** The owner's request (set by the loop): a removal the request does not ask for is never allowed. */
  request?: string;
  /** Tools added for this run only (MCP servers, skills). */
  extraTools?: AgentTool<z.ZodType>[];
  /** Team hooks: the blackboard and agent messages (set when an agent works in a team). */
  team?: TeamHooks;
  /** Ask the vision model about images (base64). Returns null when no vision model is set up. */
  vision?: (prompt: string, images: string[]) => Promise<string | null>;
  /** Called after each test run; may return text to add to what the model sees (lessons learned). */
  onTestResult?: (r: { command: string; passed: boolean; output: string }) => string | undefined;
  /** Start, check and stop the app from the workspace (start_preview, http_check, stop_preview). */
  previews?: PreviewHooks;
  /** Look at the running app in a headless browser (check_page). */
  qa?: QaHooks;
  /** Run the project's installed compilers and linters in the workspace (diagnostics). */
  diagnostics?: DiagnosticsHooks;
  /** The owner's design references for this task (compare_to_reference). */
  references?: ReferenceHooks;
  /** The project's test MySQL database (dev_database). */
  devdb?: DevDbHooks;
  /**
   * The step of Depo's plan being built (ADR-0086): a table step's appends to the schema keep
   * only its tables, and an append_file call without a path goes to the step's main file.
   */
  step?: StepScope;
}

export interface StepScope {
  /** Tables this step adds (lower case). */
  tables?: string[];
  /** The file the step works on first. */
  mainFile?: string;
  /** The project's schema file. */
  schemaFile?: string;
}

export interface TeamHooks {
  read(section: string): { content: string; version: number; owner: string } | null;
  list(): { section: string; owner: string; version: number; size: number }[];
  write(section: string, content: string, mode: "replace" | "append"): string;
  send(msg: {
    to: string;
    type: "handoff" | "request" | "review" | "question" | "result" | "blocker";
    summary: string;
    artifacts?: string[];
    criteria?: string[];
    confidence?: number;
  }): string;
}

export interface ProjectKnowledge {
  repoMap(prefix: string): string;
  findSymbols(name: string): SearchHit[];
  search(query: string, limit: number, signal?: AbortSignal): Promise<SearchHit[]>;
  remember(kind: "fact" | "decision" | "preference", text: string): void;
  /** The code map as short text (code_map tool): overview, a folder, or one file's neighbours. */
  codeMap?(a: { path?: string; folder?: string }): Promise<string>;
}

/** Does a project rule (a command prefix) match this command? */
export function matchesRule(command: string, rule: string): boolean {
  const c = command.trim().replace(/\s+/g, " ").toLowerCase();
  const r = rule.trim().replace(/\s+/g, " ").toLowerCase();
  return r.length > 0 && (c === r || c.startsWith(`${r} `));
}

export interface ToolResult {
  /** What the model sees. */
  content: string;
  isError: boolean;
}

export interface AgentTool<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** A ready-made JSON Schema for the model (MCP tools bring their own). */
  jsonSchema?: Record<string, unknown>;
  run(args: z.infer<S>, ctx: ToolContext): Promise<string>;
}

export function tool<S extends z.ZodType>(t: AgentTool<S>): AgentTool<z.ZodType> {
  return t as unknown as AgentTool<z.ZodType>;
}

const MAX_TOOL_OUTPUT = 24_000;
const log = getLogger({ component: "tools" });

function emit(ctx: ToolContext, e: Omit<Parameters<EventBus["emit"]>[0], "agent">) {
  return ctx.bus.emit({ projectId: ctx.projectId, taskId: ctx.taskId, ...e, agent: ctx.agent });
}

/** Parse common test runner summaries (pytest, jest/vitest, bun, cargo, go). */
export function summarizeTests(output: string): { passed: number; failed: number; text: string } | null {
  // pytest, with or without -q: "1 failed, 1 passed in 0.01s" (optionally framed by =====)
  const pyLine = output
    .split("\n")
    .reverse()
    .find((l) => /\d+ (passed|failed|errors?)\b.* in [\d.]+s/.test(l));
  if (pyLine) {
    const passed = Number(pyLine.match(/(\d+) passed/)?.[1] ?? 0);
    const failed =
      Number(pyLine.match(/(\d+) failed/)?.[1] ?? 0) + Number(pyLine.match(/(\d+) errors?/)?.[1] ?? 0);
    return { passed, failed, text: pyLine.replace(/=+/g, "").trim() };
  }
  const js = output.match(/Tests?:?\s+(?:(\d+) failed[, |]+)?(\d+) passed/);
  if (js) return { passed: Number(js[2]), failed: Number(js[1] ?? 0), text: js[0].trim() };
  const bun = output.match(/(\d+) pass\s+(\d+) fail/);
  if (bun) return { passed: Number(bun[1]), failed: Number(bun[2]), text: `${bun[1]} pass, ${bun[2]} fail` };
  const cargo = output.match(/test result: \w+\. (\d+) passed; (\d+) failed/);
  if (cargo) return { passed: Number(cargo[1]), failed: Number(cargo[2]), text: cargo[0] };
  return null;
}

export const TOOLS: AgentTool<z.ZodType>[] = [
  tool({
    name: "read_file",
    description:
      "Read a text file with line numbers. For large files, read only the lines you need with start_line/end_line.",
    schema: z.object({
      path: z.string().describe("Path relative to the project root"),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
    }),
    async run(a, ctx) {
      const r = readFileTool(ctx.root, a.path, a.start_line, a.end_line);
      ctx.readPaths?.add(r.path);
      const again = repeatedRead(ctx, `${r.path}:${r.startLine}-${r.endLine}`, r.text);
      if (again) {
        emit(ctx, {
          type: "reading_file",
          text: `Reading ${r.path} (unchanged since a moment ago)`,
          details: { path: r.path, unchanged: true },
          status: "succeeded",
        });
        return again;
      }
      emit(ctx, {
        type: "reading_file",
        text: `Reading ${r.path}${r.startLine > 1 || r.endLine < r.totalLines ? ` (lines ${r.startLine}–${r.endLine})` : ""}`,
        details: { path: r.path, startLine: r.startLine, endLine: r.endLine, totalLines: r.totalLines },
        status: "succeeded",
      });
      const more =
        r.truncated || r.endLine < r.totalLines
          ? `\n[showing lines ${r.startLine}-${r.endLine} of ${r.totalLines}]`
          : "";
      return `${r.path} (${r.totalLines} lines)\n${r.text}${more}`;
    },
  }),
  tool({
    name: "find_code",
    description:
      "Find the parts of this project most about some words (a route, a table, a function, a feature), ranked, with file and line numbers. Use it before you write something similar to what exists.",
    schema: z.object({
      query: z.string().min(2).describe("Words or identifiers, e.g. 'login route session cookie'"),
      limit: z.number().int().min(1).max(8).default(4),
    }),
    async run(a, ctx) {
      const found = indexFor(ctx.root).search(a.query, { k: a.limit, budget: 4000 });
      emit(ctx, {
        type: "searching",
        text: `Looking for code about "${a.query.slice(0, 60)}"`,
        details: { query: a.query, hits: found.length },
        status: "succeeded",
      });
      return found.length
        ? snippetsText(found)
        : "Nothing in this project matches those words. Try other words, or list_dir and read_file.";
    },
  }),
  tool({
    name: "list_dir",
    description: "List files and folders. Common build and dependency folders are skipped.",
    schema: z.object({ path: z.string().default("."), depth: z.number().int().min(1).max(4).default(2) }),
    async run(a, ctx) {
      const r = listDirTool(ctx.root, a.path, a.depth);
      emit(ctx, {
        type: "reading_file",
        text: `Listing ${a.path === "." ? "project" : a.path}`,
        details: { path: a.path, entries: r.entries.length },
        status: "succeeded",
      });
      return r.entries.map((e) => e.path).join("\n") + (r.truncated ? "\n[list truncated]" : "") || "(empty)";
    },
  }),
  tool({
    name: "find_files",
    description: "Find files by glob pattern, e.g. `**/*.py` or `tests/test_*.py`.",
    schema: z.object({ glob: z.string().min(1) }),
    async run(a, ctx) {
      const r = await findFilesTool(ctx.root, a.glob);
      emit(ctx, {
        type: "searching",
        text: `Finding files ${a.glob}`,
        details: { glob: a.glob, found: r.files.length },
        status: "succeeded",
      });
      return r.files.length
        ? r.files.join("\n") + (r.truncated ? "\n[more results omitted]" : "")
        : "No files match.";
    },
  }),
  tool({
    name: "search",
    description: "Search file contents with a regular expression (or literal text). Returns path:line: text.",
    schema: z.object({
      pattern: z.string().min(1),
      literal: z.boolean().default(false),
      path: z.string().optional(),
      glob: z.string().optional().describe("Only files matching this glob, e.g. `*.py`"),
      case_sensitive: z.boolean().default(true),
    }),
    async run(a, ctx) {
      const t0 = performance.now();
      const r = await searchTool(ctx.root, {
        pattern: a.pattern,
        literal: a.literal,
        ...(a.path ? { path: a.path } : {}),
        ...(a.glob ? { glob: a.glob } : {}),
        caseSensitive: a.case_sensitive,
      });
      emit(ctx, {
        type: "searching",
        text: `Searching for ${JSON.stringify(a.pattern)}: ${r.matches.length}${r.truncated ? "+" : ""} matches`,
        details: { pattern: a.pattern, matches: r.matches.length, engine: r.engine },
        durationMs: Math.round(performance.now() - t0),
        status: "succeeded",
      });
      if (!r.matches.length) return "No matches.";
      return (
        r.matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n") +
        (r.truncated ? "\n[more matches omitted]" : "")
      );
    },
  }),
  tool({
    name: "write_file",
    description:
      "Create a file or replace its whole content. Prefer edit_file for changes to existing files.",
    schema: z.object({ path: z.string().min(1), content: z.string() }),
    async run(raw, ctx) {
      // A small model wraps the file in a code fence inside the JSON string: the fence is not code.
      const a = { ...raw, content: unfenced(raw.content) };
      refuseFolderOrPlaceholder(ctx.root, a.path, a.content);
      refuseWrongPlace(ctx.root, a.path, a.content);
      mustHaveRead(ctx, a.path, "replacing");
      const before = currentText(ctx.root, a.path);
      if (before === null) refuseStrayFile(ctx, a.path);
      const r = writeFileTool(ctx.root, a.path, dedentCommon(a.content));
      keepsNamesShort(ctx.root, r.path, before);
      keepsDeclarations(ctx, r.path, before);
      const compiled = keepsCompiling(ctx.root, r.path, before);
      ctx.readPaths?.add(r.path);
      ctx.onFileChanged?.(r.path);
      emit(ctx, {
        type: "writing_file",
        text: `${r.created ? "Created" : "Rewrote"} ${r.path}`,
        details: { path: r.path, created: r.created, bytes: r.bytes },
        status: "succeeded",
      });
      return `${r.created ? "Created" : "Wrote"} ${r.path} (${r.bytes} bytes).${compiled}${schemaWarnings(ctx.root, r.path)}`;
    },
  }),
  tool({
    name: "edit_file",
    description:
      "Edit a file with search/replace blocks. Each `search` must match the current file text exactly once (copy it from read_file without the line numbers). Use several small edits rather than one large one.",
    schema: z.object({
      path: z.string().min(1),
      edits: z
        .array(
          z.object({ search: z.string().min(1), replace: z.string(), replace_all: z.boolean().optional() }),
        )
        .min(1)
        .max(20),
    }),
    async run(a, ctx) {
      // resolveInside refuses bad paths with a clear message before anything else.
      if (!fs.existsSync(resolveInside(ctx.root, a.path).abs))
        throw new ToolError(
          `${a.path} does not exist yet, so there is nothing to edit. Create it with write_file (path and the whole content).`,
        );
      mustHaveRead(ctx, a.path, "editing");
      const before = currentText(ctx.root, a.path);
      const r = editFileTool(
        ctx.root,
        a.path,
        a.edits.map((e) => ({
          search: stripLineNumbers(e.search),
          replace: indentLike(stripLineNumbers(e.replace, e.search), stripLineNumbers(e.search)),
          ...(e.replace_all ? { replaceAll: true } : {}),
        })),
      );
      keepsNamesShort(ctx.root, r.path, before);
      keepsDeclarations(
        ctx,
        r.path,
        before,
        a.edits
          .map((e) => e.search)
          .filter((s) => s.split("\n").length <= 2)
          .join("\n"),
      );
      const compiled = keepsCompiling(ctx.root, r.path, before);
      ctx.onFileChanged?.(r.path);
      emit(ctx, {
        type: "editing_file",
        text: `Edited ${r.path} (${r.applied} change${r.applied === 1 ? "" : "s"})`,
        details: { path: r.path, edits: r.applied },
        status: "succeeded",
      });
      ctx.readPaths?.add(r.path);
      return `Applied ${r.applied} edit(s) to ${r.path}.${r.notes.length ? ` (${r.notes.join("; ")}; your search text was not exact, so read the file again before the next edit.)` : ""}${compiled}${schemaWarnings(ctx.root, r.path)}`;
    },
  }),
  tool({
    name: "replace_lines",
    description:
      "Replace whole lines start_line to end_line of a file with new text. Use it when edit_file keeps saying the search text was not found: read the file, then give the line numbers you saw.",
    schema: z.object({
      path: z.string().min(1),
      start_line: z.number().int().min(1),
      end_line: z.number().int().min(1),
      content: z.string(),
    }),
    async run(a, ctx) {
      if (!fs.existsSync(resolveInside(ctx.root, a.path).abs))
        throw new ToolError(`${a.path} does not exist yet. Create it with write_file.`);
      mustHaveRead(ctx, a.path, "editing");
      const before = currentText(ctx.root, a.path);
      const r = replaceLinesTool(ctx.root, a.path, a.start_line, a.end_line, stripLineNumbers(a.content));
      keepsNamesShort(ctx.root, r.path, before);
      const compiled = keepsCompiling(ctx.root, r.path, before);
      ctx.onFileChanged?.(r.path);
      emit(ctx, {
        type: "editing_file",
        text: `Replaced lines ${a.start_line}-${a.end_line} of ${r.path}`,
        details: { path: r.path, removed: r.removed, added: r.added },
        status: "succeeded",
      });
      ctx.readPaths?.add(r.path);
      return `Replaced ${r.removed} line(s) with ${r.added} in ${r.path}. Line numbers below this point have moved: read the file again before the next replace_lines.${compiled}${schemaWarnings(ctx.root, r.path)}`;
    },
  }),
  tool({
    name: "append_file",
    description:
      "Add text to the end of a file (the file is created when it is missing). Use it to add new tables at the end of schema.sql or new entries at the end of a file, without copying the old text.",
    schema: z.object({ path: z.string().min(1), content: z.string().min(1) }),
    async run(a, ctx) {
      refuseFolderOrPlaceholder(ctx.root, a.path, a.content);
      if (onlyComments(a.content, a.path))
        throw new ToolError(
          `Nothing was added: that text is only a comment. Add the real content to ${a.path} (for example the CREATE TABLE statements), or go on with the next part of the request.`,
        );
      // New tables in a schema: the ones already there are left out, and integer foreign key
      // columns get the type of the column they reference (small models guess INT).
      const { content, notes } = sqlAppend(ctx.root, a.path, dedentCommon(a.content), ctx.step);
      const before = currentText(ctx.root, a.path);
      if (before === null) refuseStrayFile(ctx, a.path);
      const r = appendFileTool(ctx.root, a.path, content);
      const compiled = keepsCompiling(ctx.root, r.path, before);
      // After the compile check: appended code that imports this file and clashes with its names is
      // refused there with the error; a self-import that compiles is only taken out.
      const selfImports = dropSelfImports(ctx.root, r.path);
      ctx.readPaths?.add(r.path);
      ctx.onFileChanged?.(r.path);
      emit(ctx, {
        type: "editing_file",
        text: `${r.created ? "Created" : "Added to the end of"} ${r.path}`,
        details: { path: r.path, created: r.created, added: r.added },
        status: "succeeded",
      });
      if (selfImports.length)
        notes.push(
          `Depo took out ${selfImports.join(" ")}: a file does not import itself, its own names are already there.`,
        );
      return `${r.created ? "Created" : "Added"} ${r.added} line${r.added === 1 ? "" : "s"} ${r.created ? "in" : "at the end of"} ${r.path} (now ${r.total} lines).${notes.map((n) => ` ${n}`).join("")}${compiled}${schemaWarnings(ctx.root, r.path)}`;
    },
  }),
  tool({
    name: "delete_file",
    description: "Delete one file.",
    schema: z.object({ path: z.string().min(1) }),
    async run(a, ctx) {
      const r = deleteFileTool(ctx.root, a.path);
      ctx.onFileChanged?.(r.path);
      emit(ctx, {
        type: "writing_file",
        text: `Deleted ${r.path}`,
        details: { path: r.path, deleted: true },
        status: "succeeded",
      });
      return `Deleted ${r.path}.`;
    },
  }),
  tool({
    name: "run_command",
    description:
      "Run a shell command in the project folder (cmd.exe on Windows, sh elsewhere) and return its output. Use it to run tests, linters and builds. Installs, network access and unknown programs need the user's approval; destructive commands are refused. No interactive input is possible.",
    schema: z.object({
      command: z.string().min(1).max(4000),
      timeout_seconds: z.number().int().min(1).max(1800).default(300),
      cwd: z
        .string()
        .max(300)
        .optional()
        .describe("Sub-folder to run in, relative to the project root, e.g. fe or be/api"),
    }),
    async run(a, ctx) {
      const sub = a.cwd?.trim() ?? "";
      const cwd = sub && sub !== "." ? resolveInside(ctx.root, sub).abs : ctx.root;
      if (cwd !== ctx.root && !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
        throw new ToolError(
          `The folder ${a.cwd} does not exist. Create it first (write_file creates folders).`,
        );
      let verdict = classifyCommand(a.command, cwd);
      const rules = ctx.commandRules;
      if (rules?.deny.some((r) => matchesRule(a.command, r)))
        verdict = { ...verdict, decision: "deny", reason: "blocked by this project's command rules" };
      else if (verdict.decision === "ask" && rules?.allow.some((r) => matchesRule(a.command, r)))
        verdict = { ...verdict, decision: "allow", reason: "allowed by this project's command rules" };
      if (verdict.decision === "deny") {
        emit(ctx, {
          type: "error",
          text: `Refused to run: ${a.command} (${verdict.reason})`,
          details: { command: a.command, reason: verdict.reason },
          status: "failed",
        });
        throw new ToolError(`This command is not allowed: ${verdict.reason}. Find another way.`);
      }
      if (verdict.decision === "ask") {
        const ok = await ctx.approvals.request(
          {
            projectId: ctx.projectId,
            taskId: ctx.taskId,
            agent: ctx.agent,
            kind: "command",
            title: `Run "${a.command}"?`,
            reason: verdict.reason,
            details: { command: a.command, category: verdict.category },
          },
          ctx.signal,
        );
        if (!ok)
          throw new ToolError(
            `The user declined to run "${a.command}". Continue without it or try another approach.`,
          );
      }
      const runId = newId("job");
      const isTest = verdict.category === "test";
      emit(ctx, {
        type: isTest
          ? "testing"
          : verdict.category === "install"
            ? "installing_dependency"
            : "running_command",
        text: isTest ? `Running tests: ${a.command}` : `Running ${a.command}`,
        details: { command: a.command, category: verdict.category, jobId: runId },
        status: "started",
      });
      let pending = "";
      let last = 0;
      const flush = () => {
        if (!pending) return;
        emit(ctx, {
          type: "command_output",
          // The last line that says something (pytest's progress dots alone do not).
          text:
            pending
              .split("\n")
              .map((l) => l.trim())
              .filter((l) => /[\p{L}\p{N}]/u.test(l))
              .at(-1)
              ?.slice(0, 200) ?? `Output from ${a.command.slice(0, 120)}`,
          details: { jobId: runId, chunk: pending.slice(-4000) },
          ephemeral: true,
          status: "running",
        });
        pending = "";
        last = Date.now();
      };
      const res = await runShell({
        command: a.command,
        cwd,
        timeoutMs: a.timeout_seconds * 1000,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        memoryLimitBytes: 8 * 1024 ** 3,
        ...(ctx.env ? { env: ctx.env } : {}),
        onOutput: (s) => {
          pending += s;
          if (Date.now() - last > 300) flush();
        },
      });
      pending = "";
      const summary = isTest ? summarizeTests(res.output) : null;
      const ok = res.exitCode === 0;
      log[ok || res.cancelled ? "info" : "warn"]("command finished", {
        projectId: ctx.projectId,
        taskId: ctx.taskId,
        agent: ctx.agent,
        command: a.command,
        category: verdict.category,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        cancelled: res.cancelled,
        durationMs: res.durationMs,
        lastLine: firstLine(res.output.trimEnd().split("\n").at(-1) ?? ""),
      });
      const tail = res.output.slice(-MAX_TOOL_OUTPUT);
      const details: Record<string, JsonValue> = {
        command: a.command,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        cancelled: res.cancelled,
        containment: res.containment,
        jobId: runId,
        outputTail: res.output.slice(-4000),
      };
      if (isTest) {
        emit(ctx, {
          type: "test_result",
          text: summary ? `Tests: ${summary.text}` : ok ? "Tests passed" : "Tests failed",
          details: { ...details, ...(summary ? { passed: summary.passed, failed: summary.failed } : {}) },
          durationMs: res.durationMs,
          status: ok ? "succeeded" : "failed",
        });
      } else {
        emit(ctx, {
          type: "running_command",
          text: `${a.command} ${res.timedOut ? "timed out" : res.cancelled ? "was cancelled" : `exited with ${res.exitCode}`}`,
          details,
          durationMs: res.durationMs,
          status: ok ? "succeeded" : res.cancelled ? "cancelled" : "failed",
        });
      }
      const head = res.timedOut
        ? `Timed out after ${a.timeout_seconds}s.`
        : res.cancelled
          ? "Cancelled."
          : `Exit code ${res.exitCode}.`;
      const extra =
        isTest && !res.cancelled
          ? ctx.onTestResult?.({ command: a.command, passed: ok, output: res.output })
          : undefined;
      // Lessons go right after the exit code, where they are seen even when the output is long.
      return `${head}\n${extra ? `${extra}\n\n` : ""}${res.output.length > MAX_TOOL_OUTPUT ? "[earlier output omitted]\n" : ""}${tail}`.trimEnd();
    },
  }),
  tool({
    name: "git_status",
    description: "Show which files changed in the working folder compared with git.",
    schema: z.object({}),
    async run(_a, ctx) {
      if (!(await isGitRepo(ctx.root))) return "This folder is not a git repository.";
      const s = await gitStatus(ctx.root);
      return `Branch: ${s.branch ?? "(none)"}\n${s.entries.map((e) => `${e.code} ${e.path}`).join("\n") || "No changes."}`;
    },
  }),
  tool({
    name: "git_diff",
    description: "Show the git diff of the working folder, optionally for some paths.",
    schema: z.object({ paths: z.array(z.string()).default([]) }),
    async run(a, ctx) {
      if (!(await isGitRepo(ctx.root))) return "This folder is not a git repository.";
      const d = await gitDiff(ctx.root, a.paths);
      return d ? d.slice(0, MAX_TOOL_OUTPUT) : "No differences.";
    },
  }),
  tool({
    name: "repo_map",
    description:
      "Show the project's files with their classes, functions and methods (name and line). Use it first to find where things are instead of reading whole files. Optionally limit to a folder.",
    schema: z.object({ folder: z.string().max(300).default("") }),
    async run(a, ctx) {
      const k = needKnowledge(ctx);
      const prefix = a.folder
        .replace(/\\/g, "/")
        .replace(/^\.\/?/, "")
        .replace(/\/?$/, a.folder ? "/" : "");
      const map = k.repoMap(prefix === "/" ? "" : prefix);
      emit(ctx, {
        type: "searching",
        text: `Repo map${a.folder ? ` of ${a.folder}` : ""}`,
        status: "succeeded",
      });
      return (
        map || "The code index is empty (still indexing, or no source files). Use list_dir and find_files."
      );
    },
  }),
  tool({
    name: "find_symbol",
    description: "Find where a class, function, method or type is declared, by name (partial names work).",
    schema: z.object({ name: z.string().min(1).max(200) }),
    async run(a, ctx) {
      const hits = needKnowledge(ctx).findSymbols(a.name);
      emit(ctx, {
        type: "searching",
        text: `Finding symbol ${a.name}`,
        details: { hits: hits.length },
        status: "succeeded",
      });
      if (hits.length === 0) return `No declaration named like "${a.name}". Try search for usages.`;
      return hits
        .map((h) => `${h.path}:${h.startLine}-${h.endLine}  ${h.title}\n    ${h.preview}`)
        .join("\n");
    },
  }),
  tool({
    name: "semantic_search",
    description:
      "Search the code by meaning, e.g. 'where are users authenticated' or 'database connection setup'. Returns the most relevant file ranges. Use search for exact text.",
    schema: z.object({
      query: z.string().min(3).max(300),
      limit: z.number().int().min(1).max(20).default(8),
    }),
    async run(a, ctx) {
      const hits = await needKnowledge(ctx).search(a.query, a.limit, ctx.signal);
      emit(ctx, {
        type: "searching",
        text: `Searching for "${a.query}"`,
        details: { hits: hits.length },
        status: "succeeded",
      });
      if (hits.length === 0)
        return "Nothing found. The index may still be building, or no embedding model is installed; use search instead.";
      return hits
        .map(
          (h) =>
            `${h.path}:${h.startLine}-${h.endLine}  (${h.kind}, ${h.score.toFixed(2)})\n${indent(h.preview)}`,
        )
        .join("\n");
    },
  }),
  tool({
    name: "remember",
    description:
      "Save a lasting fact about this project to its memory (a convention, a decision and why, or a user preference), so future tasks know it. Keep it to one sentence. Do not save things that are obvious from the code.",
    schema: z.object({ kind: z.enum(["fact", "decision", "preference"]), text: z.string().min(5).max(500) }),
    async run(a, ctx) {
      needKnowledge(ctx).remember(a.kind, a.text);
      return "Saved to project memory.";
    },
  }),
  tool({
    name: "read_playbook",
    description:
      "Read Depo's engineering playbooks: concrete, current practice for stacks and tasks (FastAPI, Django, Express, NestJS, Next.js, React, PostgreSQL, MongoDB, Redis, auth, roles, testing, OWASP, performance, accessibility, Docker, docs, local AI). Give a topic to read it, a query to find the best match, or nothing to list the topics.",
    schema: z.object({
      topic: z.string().max(80).optional().describe("Topic id, e.g. fastapi, auth, postgres, or an agent id"),
      query: z.string().max(200).optional().describe("What you need, e.g. 'refresh token rotation'"),
    }),
    async run(a, ctx) {
      const r = readPlaybook(a);
      emit(ctx, {
        type: "searching",
        text: r.found ? `Playbook: ${r.title}` : `Playbook: nothing for "${a.topic ?? a.query ?? ""}"`,
        details: { topic: a.topic ?? null, query: a.query ?? null, found: r.found },
        status: "succeeded",
      });
      return r.text;
    },
  }),
  tool({
    name: "bb_read",
    description:
      "Read a section of the project blackboard (shared notes between agents), e.g. brief.md, options.md, design-system.json, openapi.yaml, decisions.md. Call with no section to list what exists.",
    schema: z.object({ section: z.string().max(200).optional() }),
    async run(a, ctx) {
      const team = needTeam(ctx);
      if (!a.section) {
        const l = team.list();
        return l.length
          ? l.map((e) => `${e.section}  (v${e.version}, by ${e.owner}, ${e.size} chars)`).join("\n")
          : "The blackboard is empty.";
      }
      const e = team.read(a.section);
      if (!e) return `No section named ${a.section}. Call bb_read with no section to list what exists.`;
      return `${a.section} (v${e.version}, by ${e.owner})
${e.content.slice(0, 20_000)}`;
    },
  }),
  tool({
    name: "bb_write",
    description:
      "Write a section of the project blackboard that you own (your output files, e.g. brief.md). Use mode append for decisions.md, which every agent may add to.",
    schema: z.object({
      section: z.string().min(1).max(200),
      content: z.string().min(1).max(60_000),
      mode: z.enum(["replace", "append"]).default("replace"),
    }),
    async run(a, ctx) {
      return needTeam(ctx).write(a.section, a.content, a.mode);
    },
  }),
  tool({
    name: "send_message",
    description:
      "Send a typed message to another agent through the Manager: a handoff (work ready for you), request, question, result, or blocker. Name the recipient by id (e.g. backend, testing) or 'manager'.",
    schema: z.object({
      to: z.string().min(1).max(60),
      type: z.enum(["handoff", "request", "review", "question", "result", "blocker"]),
      summary: z.string().min(1).max(2000),
      artifacts: z.array(z.string().max(300)).max(30).default([]),
      criteria: z.array(z.string().max(300)).max(20).default([]),
      confidence: z.number().min(0).max(1).default(0.7),
    }),
    async run(a, ctx) {
      return needTeam(ctx).send(a);
    },
  }),
];

function needTeam(ctx: ToolContext): TeamHooks {
  if (!ctx.team) throw new ToolError("The blackboard is only available when you work as part of the team.");
  return ctx.team;
}

/** Add tools to the built-in set (later phases register theirs here). A tool with the same name is replaced. */
export function registerTools(...tools: AgentTool<z.ZodType>[]): void {
  for (const t of tools) {
    const i = TOOLS.findIndex((x) => x.name === t.name);
    if (i >= 0) TOOLS[i] = t;
    else TOOLS.push(t);
  }
}

const LINE_NO = /^\s*\d+\s*[│|:]\s?/;

/**
 * Models sometimes copy read_file's line numbers ("  7│ ", "12: ") into search text. When every
 * line of `of` carries one, remove them (from `s`, which is `of` itself or its replacement).
 */
export function stripLineNumbers(s: string, of = s): string {
  const lines = of.split("\n").filter((l) => l.trim());
  if (lines.length === 0 || !lines.every((l) => LINE_NO.test(l))) return s;
  return s
    .split("\n")
    .map((l) => l.replace(LINE_NO, ""))
    .join("\n");
}

/** Extra help when a model gets a tool's arguments wrong (small models mix up the file tools). */
const ARGUMENT_HINTS: Record<string, string> = {
  edit_file:
    'edit_file needs {"path", "edits": [{"search": exact current text, "replace": new text}]}. To create a new file or replace a whole file, use write_file with path and content.',
  write_file: 'write_file needs {"path": "relative/path", "content": "the whole file"}.',
  run_command: 'run_command needs {"command": "..."}; add "cwd": "sub/folder" to run it in a sub-folder.',
};

/** Content small models write instead of a file ("Folder created.", "// your code here"). */
const PLACEHOLDER =
  /^\s*(folder created\.?|file created\.?|created\.?|\.\.\.|…|todo\.?|\/\/ ?(your )?code( goes)? here\.?|<[a-z _-]*content[a-z _-]*>|\(?content\)?|placeholder\.?)\s*$/i;

/**
 * Small models "create folders" with write_file and write a note instead of the file. Folders are
 * made by themselves; say so, list what is already there, and ask for the real content.
 */
export function refuseFolderOrPlaceholder(root: string, rel: string, content: string): void {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  const abs = resolveInside(root, norm).abs;
  let isDir = false;
  try {
    isDir = fs.statSync(abs).isDirectory();
  } catch {
    isDir = false;
  }
  if (isDir || /\/$/.test(norm)) {
    const name = norm.replace(/\/+$/, "") || ".";
    let inside = "";
    if (isDir) {
      try {
        const entries = fs
          .readdirSync(abs, { withFileTypes: true })
          .filter((e) => !/^(node_modules|\.git|\.next|dist|build)$/.test(e.name))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort();
        inside = entries.length
          ? ` It already exists and has: ${entries.slice(0, 20).join(", ")}${entries.length > 20 ? ", …" : ""}.`
          : " It already exists and is empty.";
      } catch {
        inside = "";
      }
    }
    throw new ToolError(
      `${name}/ is a folder, not a file.${inside} Folders are created by themselves when you write a file inside them: call write_file with a file path such as ${name}/index.ts and its whole content. Use list_dir to see what a folder holds.`,
    );
  }
  if (PLACEHOLDER.test(content))
    throw new ToolError(
      `Nothing was written: "${content.trim().slice(0, 40)}" is not file content. Write the whole, real content of ${norm} (the code or text the file should hold).`,
    );
}

/** A file's text now, or null when it does not exist (or cannot be read). */
/** A replacement indented as a whole (by a list) while the old text is not: dedented to match. */
function indentLike(replace: string, search: string): string {
  const first = (s: string) => /^ */.exec(s.split("\n").find((l) => l.trim()) ?? "")?.[0].length ?? 0;
  return first(search) === 0 ? dedentCommon(replace) : replace;
}

/** The text with the indentation every line shares removed (a model copied a list's indent). */
export function dedentCommon(text: string): string {
  const lines = text.split("\n");
  const indents = lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)?.[0].length ?? 0);
  const min = indents.length ? Math.min(...indents) : 0;
  if (min < 2) return text;
  return lines.map((l) => (l.trim() ? l.slice(min) : l)).join("\n");
}

const DECLARED =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum|def)\s+([A-Za-z_$][\w$]*)/gm;
const TEST_TITLE = /^\s*(?:test|it|describe)(?:\.\w+)?\(\s*(["'`])(.+?)\1/gm;
const declaredNames = (text: string) =>
  new Set([
    ...[...text.matchAll(DECLARED)].map((m) => m[1] as string),
    // A test or suite by its title: dropping `test("add")` from a test file loses a test.
    ...[...text.matchAll(TEST_TITLE)].map((m) => `test "${m[2]}"`),
  ]);

const BUN_TEST_SRC = String.raw`(from\s*|import\s*)["'](?:vitest|@jest\/globals|@vitest\/[\w-]+)["']`;
const BUN_TEST_LIBS = new RegExp(BUN_TEST_SRC);
const BUN_TEST_LIBS_G = new RegExp(BUN_TEST_SRC, "g");

/** A test file in a project whose test script is `bun test` (no vitest or jest installed). */
export function usesBunTest(root: string, rel: string): boolean {
  if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.vitest || deps.jest || deps["@jest/globals"]) return false;
    return /\bbun test\b/.test(pkg.scripts?.test ?? "");
  } catch {
    return false;
  }
}

/** Names of `function name(...) … {` declarations that have a body (not `function name(...): T;`). */
export function functionsWithBody(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/\bfunction\*?\s+(\w+)\s*(?:<[^>\n]*>)?\s*\([^)]*\)[^;{\n]*\{/g)].map(
      (m) => m[1] as string,
    ),
  );
}

/**
 * `expect(divide(1, 0)).toThrow(...)` can never pass (the call throws before expect runs): in a
 * test file the call is wrapped, `expect(() => divide(1, 0)).toThrow(...)`.
 */
export function wrapThrowingCalls(root: string, rel: string): void {
  if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel)) return;
  const text = currentText(root, rel);
  if (text === null) return;
  const out = text.replace(
    /expect\(\s*((?!\s*\()[A-Za-z_$][\w$.]*\([^()\n]*\))\s*\)\s*\.(toThrow\w*)\(/g,
    "expect(() => $1).$2(",
  );
  if (out !== text) fs.writeFileSync(resolveInside(root, rel).abs, out, "utf8");
}

/**
 * The same top-level function written twice, letter for letter (a small model appends what is
 * already there): the second copy is dropped. Different bodies are left for the model to sort out.
 */
export function dropDuplicateFunctions(root: string, rel: string): void {
  if (!/\.[cm]?[jt]sx?$/i.test(rel)) return;
  const text = currentText(root, rel);
  if (text === null) return;
  const seen = new Set<string>();
  const out = text.replace(
    /^(?:export\s+)?(?:async\s+)?function\*?\s+\w+[^\n]*\{\n[\s\S]*?\n\}[ \t]*(?:\n|$)\n?/gm,
    (block) => {
      const key = block.trim();
      if (seen.has(key)) return "";
      seen.add(key);
      return block;
    },
  );
  if (out !== text) fs.writeFileSync(resolveInside(root, rel).abs, out, "utf8");
}

/** Test titles that are a bare identifier (`test("multiply", …)`) whose body never calls it. */
export function testsNotCalling(text: string, rel: string, root: string): string[] {
  if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel)) return [];
  // Only names the imported module really exports (a title like "d" or "works" is just a title).
  const exported = new Set<string>();
  for (const im of text.matchAll(/from\s*(["'])(\.{1,2}\/[^"']+)\1/g)) {
    const base = path.posix.join(path.posix.dirname(rel.replace(/\\/g, "/")), im[2] ?? "");
    for (const c of [base, ...[".ts", ".tsx", ".js", ".mts", ".mjs"].map((e) => base + e)]) {
      const mod = currentText(root, c);
      if (mod === null) continue;
      for (const x of mod.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+(\w+)/g))
        exported.add(x[1] as string);
      break;
    }
  }
  if (!exported.size) return [];
  const starts = [...text.matchAll(/(?:^|\n)\s*(?:test|it)\(\s*(["'`])([A-Za-z_]\w*)\1/g)];
  const out: string[] = [];
  starts.forEach((m, i) => {
    const name = m[2] as string;
    const body = text.slice((m.index ?? 0) + m[0].length, starts[i + 1]?.index ?? text.length);
    if (exported.has(name) && !new RegExp(`(?<![\\w$])${name}\\s*\\(`).test(body)) out.push(name);
  });
  return out;
}

/**
 * A file that calls a function its own relative import exports but does not list (a test that
 * imports `add` and then calls `divide`): the name is added to that import. Only names the module
 * really exports, only a `import { … } from "./x"` line, only when the file does not declare it.
 */
export function completeImports(root: string, rel: string): void {
  if (!/\.[cm]?[jt]sx?$/i.test(rel)) return;
  const text = currentText(root, rel);
  if (text === null) return;
  const re = /import\s*\{([^}]*)\}\s*from\s*(["'])(\.{1,2}\/[^"']+)\2/g;
  let out = text;
  for (const m of text.matchAll(re)) {
    const listed = (m[1] ?? "")
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/)[0] ?? "")
      .filter(Boolean);
    const base = path.posix.join(path.posix.dirname(rel.replace(/\\/g, "/")), m[3] ?? "");
    const candidates = [base, ...[".ts", ".tsx", ".js", ".mts", ".mjs"].map((e) => base + e)];
    const file = candidates.find((c) => {
      try {
        return fs.statSync(path.join(root, c)).isFile();
      } catch {
        return false;
      }
    });
    if (!file) continue;
    const mod = currentText(root, file) ?? "";
    const exported = [...mod.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+(\w+)/g)].map(
      (x) => x[1] as string,
    );
    const body = text.replace(re, "");
    const missing = exported.filter(
      (n) =>
        !listed.includes(n) &&
        new RegExp(`(?<![\\w.$])${n}\\s*\\(`).test(body) &&
        !new RegExp(`\\b(?:function\\*?|const|let|var|class)\\s+${n}\\b`).test(body) &&
        !new RegExp(`\\bimport\\b[^;\\n]*\\b${n}\\b`).test(body),
    );
    if (!missing.length) continue;
    out = out.replace(m[0], m[0].replace(m[1] ?? "", ` ${[...listed, ...missing].join(", ")} `));
  }
  if (out !== text) fs.writeFileSync(resolveInside(root, rel).abs, out, "utf8");
}

/**
 * A file that imports itself (`import { add } from "./math"` inside math.ts): it compiles, but it
 * is wrong, and the names are declared right there. The import line is taken out. Returns the
 * removed lines (empty when there were none).
 */
export function dropSelfImports(root: string, rel: string): string[] {
  if (!/\.[cm]?[jt]sx?$/i.test(rel)) return [];
  const text = currentText(root, rel);
  if (text === null) return [];
  const self = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  const selfNoExt = self.replace(/\.[cm]?[jt]sx?$/i, "");
  const dropped: string[] = [];
  const out = text.replace(
    /^[ \t]*import\b[^;\n]*?\bfrom\s*(["'])(\.{1,2}\/[^"']+)\1[ \t]*;?[ \t]*(?:\r?\n|$)/gm,
    (line, _q: string, spec: string) => {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(self), spec));
      const same =
        target === self || target === selfNoExt || target.replace(/\.[cm]?[jt]sx?$/i, "") === selfNoExt;
      if (!same) return line;
      dropped.push(line.trim());
      return "";
    },
  );
  if (dropped.length) fs.writeFileSync(resolveInside(root, rel).abs, out, "utf8");
  return dropped;
}

/** Packages a file imports that the project does not have (not in package.json, not installed). */
export function unknownPackages(root: string, rel: string, text: string): string[] {
  if (!/\.[cm]?[jt]sx?$/i.test(rel)) return [];
  const deps = new Set<string>();
  let dir = path.dirname(path.join(root, rel));
  const top = path.resolve(root);
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Record<
        string,
        unknown
      >;
      for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])
        for (const n of Object.keys((pkg[k] as Record<string, string> | undefined) ?? {})) deps.add(n);
      if (typeof pkg.name === "string") deps.add(pkg.name);
    } catch {
      // no package.json here
    }
    if (path.resolve(dir) === top) break;
    dir = path.dirname(dir);
  }
  const bad = new Set<string>();
  for (const m of text.matchAll(
    /(?:^|\n)\s*(?:import\b[^'"\n]*?from\s*|import\s*|export\b[^'"\n]*?from\s*)["']([^"']+)["']/g,
  )) {
    const spec = m[1] ?? "";
    if (/^(\.|\/|#|~|@\/|node:|bun:|file:|https?:)/.test(spec) || spec === "bun") continue;
    const pkgName = spec.startsWith("@")
      ? spec.split("/").slice(0, 2).join("/")
      : (spec.split("/")[0] ?? spec);
    if (builtinModules.includes(pkgName) || deps.has(pkgName)) continue;
    if (fs.existsSync(path.join(root, "node_modules", pkgName))) continue;
    bad.add(pkgName);
  }
  return [...bad];
}

const REMOVAL_WORDS =
  /\b(remov\w*|delet\w*|replac\w*|renam\w*|drop\w*|rewrit\w*|refactor\w*|clean\w*|get rid|discard\w*|swap\w*|instead)\b/i;

const lostWarned = new WeakMap<object, Map<string, string>>();

/**
 * A write or edit that takes the names the file declared (a function, a class) out of it: a small
 * model rewrites a file with only the new part. The first time the file is put back and the model
 * told which names would be lost; the same change made again goes through (a real removal).
 */
function keepsDeclarations(
  ctx: ToolContext,
  rel: string,
  before: string | null,
  /** Short search texts of an edit: a name declared there is meant to change (a rename). */
  targeted = "",
): void {
  if (!/\.(?:[cm]?[jt]sx?|py)$/i.test(rel)) return;
  const after = currentText(ctx.root, rel);
  if (after === null) return;
  const seen = lostWarned.get(ctx) ?? new Map<string, string>();
  lostWarned.set(ctx, seen);
  const restore = () => {
    const { abs } = resolveInside(ctx.root, rel);
    if (before === null) fs.rmSync(abs, { force: true });
    else fs.writeFileSync(abs, before, "utf8");
  };
  // A test file for a project that runs `bun test` importing vitest or jest: the runner is bun's,
  // so the import is put right instead of sending the small model round again.
  if (usesBunTest(ctx.root, rel) && BUN_TEST_LIBS.test(currentText(ctx.root, rel) ?? "")) {
    const { abs } = resolveInside(ctx.root, rel);
    fs.writeFileSync(
      abs,
      (currentText(ctx.root, rel) ?? "").replace(BUN_TEST_LIBS_G, '$1"bun:test"'),
      "utf8",
    );
  }
  completeImports(ctx.root, rel);
  dropSelfImports(ctx.root, rel);
  dropDuplicateFunctions(ctx.root, rel);
  wrapThrowingCalls(ctx.root, rel);
  // A test titled with a function's name that never calls it (the old test renamed).
  const wrongTests = testsNotCalling(currentText(ctx.root, rel) ?? "", rel, ctx.root);
  if (wrongTests.length && seen.get(`calls:${rel}`) !== wrongTests.join(",")) {
    seen.set(`calls:${rel}`, wrongTests.join(","));
    if (before === null) fs.rmSync(resolveInside(ctx.root, rel).abs, { force: true });
    else fs.writeFileSync(resolveInside(ctx.root, rel).abs, before, "utf8");
    throw new ToolError(
      `Nothing was changed: in ${rel} the test "${wrongTests[0]}" never calls ${wrongTests[0]}(...), so it does not test it. Write the test body so it calls ${wrongTests[0]} and checks its result, and keep the other tests as they are.`,
    );
  }
  // Packages the project does not have: a small model invents a test library or a framework.
  const known = new Set(before === null ? [] : unknownPackages(ctx.root, rel, before));
  const invented = before === null ? [] : unknownPackages(ctx.root, rel, after).filter((n) => !known.has(n));
  if (invented.length && seen.get(`imports:${rel}`) !== invented.join(",")) {
    seen.set(`imports:${rel}`, invented.join(","));
    restore();
    const them = invented.length === 1 ? "it" : "them";
    throw new ToolError(
      `Nothing was changed: ${rel} imports ${invented.join(", ")}, which this project does not have (it is not in package.json and not installed). Use what the project already uses (look at the other files and tests for their imports; tests for bun use "bun:test"). If you do need ${them}, add ${them} to package.json and make the same change again.`,
    );
  }
  if (before === null) return;
  const had = declaredNames(after);
  const meant = declaredNames(targeted);
  const bodiesAfter = functionsWithBody(after);
  const lost = [
    ...new Set([
      ...[...declaredNames(before)].filter((n) => !had.has(n) && !meant.has(n)),
      // A function that kept its name but lost its body (turned into a bare signature).
      ...[...functionsWithBody(before)].filter((n) => !bodiesAfter.has(n) && !meant.has(n)),
    ]),
  ].sort();
  if (!lost.length) return;
  const removalAsked = ctx.request === undefined || REMOVAL_WORDS.test(ctx.request);
  if (seen.get(rel) === lost.join(",") && removalAsked) return;
  seen.set(rel, lost.join(","));
  restore();
  if (!removalAsked)
    throw new ToolError(
      `Nothing was changed: this would remove ${lost.join(", ")} from ${rel}, and the request does not ask to remove anything. Keep ${lost.length === 1 ? "it" : "them"}: add your code next to the old code (append_file, or an edit that leaves it in place).`,
    );
  const them = lost.length === 1 ? "it" : "them";
  throw new ToolError(
    `Nothing was changed: this would remove ${lost.join(", ")} from ${rel}. Keep ${them}: add your code next to the old code (append_file, or an edit that leaves it in place). If you do mean to remove ${them}, make the same change again.`,
  );
}

function currentText(root: string, rel: string): string | null {
  try {
    const { abs } = resolveInside(root, rel);
    return fs.statSync(abs).isFile() ? fs.readFileSync(abs, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * After a JS/TS file changed: when it compiled before and does not now, the change is undone and
 * refused with the compile error and its lines (a broken file breaks the whole app). A new file,
 * or one that did not compile before either, is kept with a warning to fix it.
 */
function keepsCompiling(root: string, rel: string, before: string | null): string {
  if (!checkable(rel)) return "";
  const after = currentText(root, rel);
  if (after === null) return "";
  const problem = compileProblem(rel, after);
  if (!problem) return "";
  const what = describeCompileProblem(rel, after, problem);
  if (before !== null && !compileProblem(rel, before)) {
    fs.writeFileSync(resolveInside(root, rel).abs, before, "utf8");
    throw new ToolError(
      `Nothing was changed: with this change ${what}\n${rel} is as it was before. Make the change again without that mistake${/already been declared/i.test(problem.message) ? " (leave out what the file already has)" : ""}.`,
    );
  }
  return `\nWarning from Depo: ${what}\nFix it now with an edit to ${rel}.`;
}

/**
 * After a .sql file changed: a table, column, index or implied foreign key name longer than MySQL
 * allows (64 characters) makes the migration fail, so a change that adds one is undone and refused.
 */
function keepsNamesShort(root: string, rel: string, before: string | null): void {
  if (!/\.sql$/i.test(rel)) return;
  const after = currentText(root, rel);
  if (after === null) return;
  const had = new Set(before === null ? [] : longIdentifiers(before));
  const added = longIdentifiers(after).filter((p) => !had.has(p));
  if (!added.length) return;
  const { abs } = resolveInside(root, rel);
  if (before === null) fs.rmSync(abs, { force: true });
  else fs.writeFileSync(abs, before, "utf8");
  throw new ToolError(
    `Nothing was changed: ${added.join(" ")} ${rel} is as it was before. Make the change again with shorter names.`,
  );
}

/**
 * append_file called without a path (small models forget it): SQL goes to the project's schema
 * file, anything else to the file the current step works on. Returns the arguments with the
 * path, or null when there is nothing sensible to use.
 */
export function inferAppendPath(
  args: unknown,
  ctx: Pick<ToolContext, "root" | "step">,
): Record<string, unknown> | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const a = args as Record<string, unknown>;
  if (typeof a.path === "string" && a.path.trim()) return null;
  if (typeof a.content !== "string" || !a.content.trim()) return null;
  const sql = /\b(CREATE|ALTER)\s+TABLE\b/i.test(a.content);
  const target = sql ? (ctx.step?.schemaFile ?? mainSchemaFile(ctx.root)) : (ctx.step?.mainFile ?? null);
  return target ? { ...a, path: target } : null;
}

/** Code with functions left empty for later ("// Add implementation here"). */
const STUB =
  /^\s*(?:\/\/|#|\*|\/\*)\s*(?:TODO:?\s*)?(?:add|write|put|insert)?\s*(?:your|the)?\s*(?:real\s+)?(?:implementation|logic)\s*(?:here|goes here|later)[.!]?\s*(?:\*\/)?\s*$|^\s*(?:\/\/|#)\s*TODO:?\s*implement\b/im;

/**
 * Files a small model puts where the project does not look for them: Next.js pages in pages/
 * when the app uses the app router (app/), and code files left as stubs.
 */
export function refuseWrongPlace(root: string, rel: string, content: string): void {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  const m = /^(.*?)(?:^|\/)pages\/(.+)\.(tsx|jsx|ts|js)$/.exec(norm);
  if (m) {
    const base = m[1] ? `${m[1]}/` : "";
    const appDir = ["app", "src/app"]
      .map((d) => `${base}${d}`)
      .find((d) =>
        ["layout", "page"].some((f) =>
          [".tsx", ".jsx", ".ts", ".js"].some((x) => fs.existsSync(path.join(root, d, f + x))),
        ),
      );
    if (appDir && !/^api\//.test(m[2] ?? "")) {
      const route = (m[2] ?? "").replace(/(^|\/)(index|page)$/, "").replace(/\/$/, "");
      const target = `${appDir}/${route ? `${route}/` : ""}page.${m[3] === "js" || m[3] === "jsx" ? "jsx" : "tsx"}`;
      throw new ToolError(
        `Nothing was written: this Next.js app uses the app router (${appDir}), so ${norm} would not be a page (and can clash with ${appDir}). Write the page as ${target}, a file whose default export is the page component.`,
      );
    }
  }
  const api = /^((?:[\w.-]+\/)*?)(?:src\/)?(?:app|pages)\/api\/.+\.(tsx|jsx|ts|js)$/.exec(norm);
  if (api) {
    const base = api[1] ?? "";
    const routes = backendRouteFile(root, base);
    if (routes)
      throw new ToolError(
        `Nothing was written: ${base || "this folder"} is not a Next.js app, so ${norm} would never be loaded. Its routes are in ${routes}: add the route there the way the other routes are added, and put its handler next to the code of its area (for example ${base}src/<area>/).`,
      );
  }
  if (checkable(norm) && STUB.test(content))
    throw new ToolError(
      `Nothing was written: ${norm} has code left for later ("${STUB.exec(content)?.[0].trim()}"). Write the real code of each function now, or leave a function out until you write it.`,
    );
}

const strayWarned = new WeakMap<object, Set<string>>();
const CODE_FAMILY: [RegExp, string][] = [
  [/\.[cm]?[jt]sx?$/i, "js"],
  [/\.py$/i, "py"],
];
const familyOf = (name: string) => CODE_FAMILY.find(([re]) => re.test(name))?.[1] ?? null;
/** Root files that belong at the top of a project (tool configs, setup scripts). */
const ROOT_FILES = /(?:^\.|config|setup|^conftest\.py$|^manage\.py$|^next-env\.d\.ts$|\.d\.ts$)/i;

/**
 * A new code file at the top of the project that the request does not name, while the project
 * keeps that kind of code in folders (a small model writes `test.ts` at the root of a project
 * whose code and tests are in src/). Refused once with where to put it; the same file written
 * again goes through.
 */
export function refuseStrayFile(ctx: ToolContext, rel: string): void {
  if (ctx.request === undefined) return;
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.includes("/") || ROOT_FILES.test(norm)) return;
  const family = familyOf(norm);
  if (!family) return;
  if (ctx.request.toLowerCase().includes(norm.toLowerCase())) return;
  const seen = strayWarned.get(ctx) ?? new Set<string>();
  strayWarned.set(ctx, seen);
  if (seen.has(norm)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(ctx.root, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((e) => e.isFile() && familyOf(e.name) === family && !ROOT_FILES.test(e.name))) return;
  const homes: string[] = [];
  const holds = (dir: string, depth: number): boolean => {
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    return list.some((e) =>
      e.isFile()
        ? familyOf(e.name) === family
        : e.isDirectory() &&
          depth > 0 &&
          !DEFAULT_IGNORES.has(e.name) &&
          holds(path.join(dir, e.name), depth - 1),
    );
  };
  for (const e of entries)
    if (
      e.isDirectory() &&
      !DEFAULT_IGNORES.has(e.name) &&
      !e.name.startsWith(".") &&
      holds(path.join(ctx.root, e.name), 2)
    )
      homes.push(`${e.name}/`);
  if (!homes.length) return;
  seen.add(norm);
  throw new ToolError(
    `Nothing was written: ${norm} would be a new file at the top of the project, but this project keeps its code in ${homes.slice(0, 4).join(", ")} and the request does not name ${norm}. Put it next to the files it belongs with (a test goes next to the code it tests, named after it, for example ${homes[0]}<name>.test${path.extname(norm)}). If it really belongs at the top, write the same file again.`,
  );
}

/**
 * The file that holds a backend's routes (src/app.ts, src/server.ts, src/index.ts) when the folder
 * `base` (with a trailing slash, or "") is a Node/Bun backend rather than a Next.js app.
 */
function backendRouteFile(root: string, base: string): string | null {
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, base, "package.json"), "utf8")) as typeof pkg;
  } catch {
    return null;
  }
  if (pkg.dependencies?.next || pkg.devDependencies?.next) return null;
  for (const f of [
    "src/app.ts",
    "src/app.js",
    "src/server.ts",
    "src/server.js",
    "src/index.ts",
    "src/index.js",
  ]) {
    const abs = path.join(root, base, f);
    try {
      if (fs.statSync(abs).isFile() && /\/api\//.test(fs.readFileSync(abs, "utf8"))) return `${base}${f}`;
    } catch {
      // not there
    }
  }
  return null;
}

/**
 * Text with nothing but comments and blank lines ("-- Additional tables as needed"). Prose and
 * data files have no comments ("# Notes" is a Markdown heading), so they never count.
 */
export function onlyComments(text: string, rel = ""): boolean {
  if (/\.(md|mdx|markdown|txt|rst|csv|tsv|json|log)$/i.test(rel)) return false;
  const body = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .filter((l) => !/^\s*((--|#|\/\/|;).*)?$/.test(l));
  return body.length === 0;
}

/**
 * What append_file adds to a .sql file: CREATE TABLE statements for tables the file already has
 * are left out (nothing left is an error), and integer foreign key columns are typed like the
 * columns they reference. Other files are added as they are.
 */
function sqlAppend(
  root: string,
  rel: string,
  text: string,
  step?: StepScope,
): { content: string; notes: string[] } {
  if (!/\.sql$/i.test(rel)) return { content: text, notes: [] };
  let before = "";
  try {
    const { abs } = resolveInside(root, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) before = fs.readFileSync(abs, "utf8");
  } catch {
    return { content: text, notes: [] };
  }
  const notes: string[] = [];
  // A step that adds named tables: only those tables (small models invent more, and ALTERs).
  if (step?.tables?.length) {
    const o = onlyTables(text, step.tables);
    const want = step.tables.join(", ");
    if (!o.sql.trim())
      throw new ToolError(
        `Nothing was added: this step adds the ${want} table${step.tables.length === 1 ? "" : "s"}, and the text has no CREATE TABLE for ${step.tables.length === 1 ? "it" : "them"}. Append one CREATE TABLE IF NOT EXISTS ${step.tables[0]} (...) statement with the columns the request lists.`,
      );
    if (o.dropped.length || o.other) {
      const left = [
        ...(o.dropped.length
          ? [`the table${o.dropped.length === 1 ? "" : "s"} ${o.dropped.join(", ")}`]
          : []),
        ...(o.other ? [`${o.other} other statement${o.other === 1 ? "" : "s"}`] : []),
      ].join(" and ");
      notes.push(`Depo left out ${left}: this step adds only ${want}. Do not add anything else to ${rel}.`);
    }
    text = o.sql;
  } else {
    const bad = invalidStatements(text);
    if (bad.dropped.length) {
      text = bad.sql;
      notes.push(
        `Depo left out ${bad.dropped.length} ALTER TABLE IF NOT EXISTS statement${bad.dropped.length === 1 ? "" : "s"}: MySQL has no such statement.`,
      );
      if (!text.trim() || onlyComments(text, rel))
        throw new ToolError(
          "Nothing was added: MySQL has no ALTER TABLE IF NOT EXISTS. Put new columns in the CREATE TABLE of a new table, or go on with the next part of the request.",
        );
    }
  }
  const long = longIdentifiers(text);
  if (long.length)
    throw new ToolError(`Nothing was added: ${long.join(" ")} Write it again with shorter names.`);
  const w = withoutExistingTables(before, text);
  let content = w.sql;
  const names = w.skipped.join(", ");
  if (w.skipped.length && (!content.trim() || onlyComments(content, rel)))
    throw new ToolError(
      `Nothing was added: ${names} ${w.skipped.length === 1 ? "is" : "are"} already in ${rel}. Go on with the next part of the request.`,
    );
  if (w.skipped.length)
    notes.push(
      `Depo left out ${names}: ${w.skipped.length === 1 ? "that table is" : "those tables are"} already in the file.`,
    );
  const m = matchForeignKeyTypes(before, content);
  if (m.changes.length) {
    content = m.sql;
    notes.push(
      `Depo changed ${m.changes.join("; ")}, because MySQL needs a foreign key column to have the same type as the column it references.`,
    );
  }
  return { content, notes };
}

/** After a .sql file changed: foreign keys MySQL will refuse, as a warning in the tool result. */
function schemaWarnings(root: string, rel: string): string {
  if (!/\.sql$/i.test(rel)) return "";
  try {
    const problems = foreignKeyProblems(fs.readFileSync(resolveInside(root, rel).abs, "utf8"));
    return problems.length
      ? `\nWarning from Depo: the migration will fail. ${problems.join(" ")} Fix it now with an edit to ${rel}.`
      : "";
  } catch {
    return "";
  }
}

const readLog = new WeakMap<object, { n: number; seen: Map<string, { hash: number; at: number }> }>();

/**
 * A file read again with nothing changed, a moment after the first read, costs the model its whole
 * text a second time. The first copy is still in the conversation: say so in one line instead.
 */
function repeatedRead(ctx: ToolContext, key: string, text: string): string | null {
  let log = readLog.get(ctx);
  if (!log) {
    log = { n: 0, seen: new Map() };
    readLog.set(ctx, log);
  }
  log.n++;
  const hash = Number(Bun.hash(text) % 2147483647n);
  const prev = log.seen.get(key);
  log.seen.set(key, { hash, at: log.n });
  if (prev && prev.hash === hash && log.n - prev.at <= 3)
    return `${key.split(":")[0]} has not changed since you read it ${log.n - prev.at} read(s) ago. Its text is in the conversation above; use it.`;
  return null;
}

/** The text of a file written inside one code fence (```ts ... ```): the fence lines removed. */
export function unfenced(content: string): string {
  const m = /^\s*(```+|~~~+)[\w+#-]*[ \t]*\n([\s\S]*?)\n?[ \t]*\1[ \t]*\n?\s*$/.exec(content);
  if (!m) return content;
  const body = m[2] ?? "";
  // Only when the fence is the whole content (not a Markdown file with code samples in it).
  return /(^|\n)(```|~~~)/.test(body) ? content : `${body}\n`;
}

function mustHaveRead(ctx: ToolContext, rel: string, what: string): void {
  if (!ctx.readPaths) return;
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (ctx.readPaths.has(norm)) return;
  if (!fs.existsSync(path.join(ctx.root, norm))) return; // a new file needs no reading
  // Small models often ignore "read it first". Show the file right here, so the next try can
  // copy the exact text, and count it as read.
  let shown = "";
  try {
    const r = readFileTool(ctx.root, norm);
    ctx.readPaths.add(r.path);
    shown = `\nHere is the current ${r.path} (${r.totalLines} lines). Copy the exact text you want to change into \`search\`, without the line numbers:\n${r.text}${r.endLine < r.totalLines ? `\n[showing lines 1-${r.endLine}; read_file for the rest]` : ""}`;
  } catch {
    // fall back to the plain refusal
  }
  throw new ToolError(
    `Nothing was changed: you had not read ${norm} before ${what} it in this task.${shown}`,
  );
}

function needKnowledge(ctx: ToolContext): ProjectKnowledge {
  if (!ctx.knowledge)
    throw new ToolError("The code index is not available here. Use list_dir, find_files and search.");
  return ctx.knowledge;
}

function indent(s: string): string {
  return s
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

/** Tool definitions in the provider-neutral format the model gateway sends to the model. */
export function toolDefinitions(names?: string[], extra: AgentTool<z.ZodType>[] = []): ToolDefinition[] {
  return [...TOOLS, ...extra]
    .filter((t) => !names || names.includes(t.name))
    .map((t) => {
      const { $schema: _s, ...parameters } =
        t.jsonSchema ?? (z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>);
      return { name: t.name, description: t.description, parameters };
    });
}

/**
 * Run one tool call from the model. Never throws: bad arguments, refused commands and tool
 * failures come back as an error result the model can read and react to.
 */
export async function executeTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  const started = performance.now();
  const res = await runTool(name, rawArgs, ctx);
  const fields = {
    projectId: ctx.projectId,
    taskId: ctx.taskId,
    agent: ctx.agent,
    tool: name,
    ok: !res.isError,
    durationMs: Math.round(performance.now() - started),
    result: firstLine(res.content),
  };
  if (res.isError) log.warn("tool call failed", fields);
  else log.info("tool call", fields);
  return res;
}

async function runTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  const all = [...TOOLS, ...(ctx.extraTools ?? [])];
  const t = all.find((x) => x.name === name);
  if (!t)
    return {
      content: `Unknown tool "${name}". Available: ${all.map((x) => x.name).join(", ")}`,
      isError: true,
    };
  const parsed = t.schema.safeParse(normalizeArgs(name, rawArgs ?? {}, ctx.root) ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(arguments)"}: ${i.message}`)
      .join("; ");
    const hint = ARGUMENT_HINTS[name] ? ` ${ARGUMENT_HINTS[name]}` : "";
    return { content: `Invalid arguments for ${name}: ${issues}.${hint}`, isError: true };
  }
  try {
    return { content: await t.run(parsed.data, ctx), isError: false };
  } catch (err) {
    if (err instanceof ToolError) return { content: err.message, isError: true };
    const msg = err instanceof Error ? err.message : String(err);
    log.error("tool crashed", {
      projectId: ctx.projectId,
      taskId: ctx.taskId,
      agent: ctx.agent,
      tool: name,
      err,
    });
    emit(ctx, { type: "error", text: `${name} failed: ${msg}`, details: { tool: name }, status: "failed" });
    return { content: `${name} failed: ${msg}`, isError: true };
  }
}

// Previews: start the app, smoke-test it over HTTP on 127.0.0.1, stop it.
registerTools(...PREVIEW_TOOLS);
// Code map: modules, imports, entry points and hot spots, in a few hundred tokens.
registerTools(...CODE_MAP_TOOLS);
// Diagnostics: the project's installed compilers and linters, run in the workspace.
registerTools(...DIAGNOSTICS_TOOLS);
// Design references: compare a screenshot with the picture or site the owner sent.
registerTools(...REFERENCE_TOOLS);
// Test database: a MySQL-compatible database Depo runs on 127.0.0.1 for the project.
registerTools(...DEVDB_TOOLS);
