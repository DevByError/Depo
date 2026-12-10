import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChatMessage } from "@depo/model-gateway";
import {
  type ChatItem,
  type JsonValue,
  newId,
  PlanSchema,
  type PlanStep,
  type ProjectSettings,
  type ReferenceInput,
  type StepPlan,
  StepPlanSchema,
  type Task,
  TaskSchema,
  type TaskStatus,
  type WorkMode,
  WorkModeSchema,
} from "@depo/shared";
import { asc, desc, eq, inArray } from "drizzle-orm";
import "../tools/block-tools";
import "../tools/design-tools";
import "../tools/qa-tools";
import { Blackboard } from "../agents/blackboard";
import type { EtaService } from "../agents/eta";
import { firstStepRole } from "../agents/first-step";
import { agentTag, manifestOf } from "../agents/manifests";
import { agentStatuses, TeamRunner } from "../agents/team";
import { buildTimeline, loadTeamEvents, loadTimelineEvents } from "../agents/timeline";
import type { ApprovalCenter } from "../approvals";
import type { CodeIndexer } from "../codeindex/indexer";
import type { AppDb } from "../db";
import { messages, projects, tasks } from "../db/schema";
import type { EventBus } from "../events/bus";
import { type Logger, withLogContext } from "../logger";
import { AutoMemory } from "../memory/auto";
import type { MemoryStore } from "../memory/store";
import type { ModelManager } from "../models/manager";
import type { ModelWarmup } from "../models/speed";
import { type DepoEntry, depoMdForPrompt, recordInDepoMd } from "../projectdoc/depomd";
import type { ReadinessHooks } from "../readiness/service";
import type { ReferenceService } from "../references/service";
import { ReviewStore } from "../review/comments";
import type { ModelScheduler } from "../scheduler/scheduler";
import type { SettingsRepo } from "../settings";
import { TOOLS, type ToolContext } from "../tools/index";
import type { PreviewHooks } from "../tools/preview-tools";
import { describeError } from "../util/errors";
import { computeChanges } from "../workspace/changes";
import type { ProjectService, Workspace } from "../workspace/service";
import { attachmentMeta, attachmentsPrompt, type StoredAttachment, withoutAttachments } from "./attachments";
import { isCodeDump } from "./codedump";
import {
  type FinishDeps,
  type FinishResult,
  FixRounds,
  finishSummary,
  problemKey,
  problemsPrompt,
  runFinishLine,
  withCodeFrames,
} from "./finish";
import { compactEarlierTurns, copyRepoMap, copyTree, forRetry, isFollowUp } from "./followup";
import { kickstart } from "./kickstart";
import { FIX_STEPS, type LoopParams, type LoopResult, runAgentLoop } from "./loop";
import { buildPlan, isGoOn, type RequestPlan } from "./plan";
import { codingSystemPrompt, venvEnv } from "./prompt";
import { missingParts, NOTHING_CHANGED, stillToDo } from "./request-check";
import { restoreSavePoint, type SavePoint, takeSavePoint } from "./savepoint";
import { isSmallModel, pickStepUp, SMALL_MODEL_TOOLS } from "./small";
import { SteerInbox, type StoredNote, steerPrompt } from "./steer";
import { newStepPlan, REPEATED, runStepPlan } from "./step-runner";

export const CODER_AGENT = "coder@1.0.0";
const DEFAULT_MAX_STEPS = 40;
const DEFAULT_CONTEXT = 16_384;
/** Tools that change one file named by `path`. */
const FILE_WRITERS = new Set(["write_file", "edit_file", "append_file"]);

export interface TaskManagerOptions {
  settings?: SettingsRepo;
  /** A task was stopped: its running apps stop too (the engine wires the previews in). */
  onStopped?: (taskId: string, projectId: string) => Promise<void> | void;
  db: AppDb;
  bus: EventBus;
  logger: Logger;
  models: Pick<ModelManager, "resolve">;
  projects: ProjectService;
  approvals: ApprovalCenter;
  memory?: MemoryStore;
  scheduler?: ModelScheduler;
  indexer?: CodeIndexer;
  projectSettings?: (projectId: string) => ProjectSettings;
  maxSteps?: number;
  retryDelayMs?: number;
  /** How long the Manager may think about a team plan, and take for it in all (tests shorten them). */
  planLimits?: { thinkMs?: number; totalMs?: number };
  /** Skills and MCP tools for team agents (Phase 5). */
  extras?: NonNullable<ConstructorParameters<typeof TeamRunner>[0]["extras"]>;
  /** Active agent manifests from the Agent Lab (Phase 7). */
  manifest?: ConstructorParameters<typeof TeamRunner>[0]["manifest"];
  /** Previews of the app agents build (start_preview, http_check, stop_preview). */
  previews?: PreviewHooks;
  /** Time estimates learned on this PC (team.eta, the plan approval message). */
  eta?: EtaService;
  /** Page checks in a headless browser (check_page). */
  qa?: ToolContext["qa"];
  /** Loads the first step's model early, at background priority (models.preload). */
  warmup?: Pick<ModelWarmup, "warm">;
  /** The readiness report: a decision at review, a note for reviewers, the verdict at release. */
  readiness?: ReadinessHooks;
  /** The project's installed compilers and linters (diagnostics). */
  diagnostics?: ToolContext["diagnostics"];
  /** Pictures and links the owner sends as design references (studied before the agents start). */
  references?: ReferenceService;
  /** The project's test MySQL database (dev_database). */
  devdb?: ToolContext["devdb"];
  /** Install, start the database, start and check the app when an agent says it is done. */
  finishLine?: Omit<FinishDeps, "projectName">;
}

/** Depo's own steps, shown under their own names next to the agents. */
export const DEPO_STARTER = "starter@depo";
export const DEPO_TESTER = "tester@depo";

/** Budgets (characters) for what is added to the system prompt. */
const MEMORY_BUDGET = 5000;
const REPO_MAP_BUDGET = 3500;
/** The index's whole map, trimmed afterwards to what the private copy holds. */
const FULL_MAP = 200_000;

/** Small contexts (8k) get smaller memory and repo map blocks, so the conversation still fits. */
export function promptBudgets(contextLength: number): { memory: number; repoMap: number } {
  return contextLength <= 8192
    ? { memory: 2000, repoMap: 1500 }
    : { memory: MEMORY_BUDGET, repoMap: REPO_MAP_BUDGET };
}

/**
 * Runs coding tasks: one agent, one shadow workspace per task, a tool loop until the model
 * stops calling tools, then a change set for review. Follow-up messages continue the same task.
 */
export class TaskManager {
  private readonly running = new Map<string, AbortController>();
  /** A new task's request (text and pictures) -> the task working on it; a resend opens that task. */
  private readonly bySignature = new Map<string, string>();
  private readonly done = new Map<string, Promise<void>>();
  private readonly log: Logger;
  readonly blackboard: Blackboard;
  private readonly team: TeamRunner;
  /** Remembers what finished tasks taught (memory.auto); null without a memory store. */
  readonly autoMemory: AutoMemory | null;
  /** Notes the owner sends while a task works, one inbox per running task (steering). */
  private readonly inboxes = new Map<string, SteerInbox>();
  /** Line comments on change sets and "Request changes" (Diff Review). */
  readonly reviews: ReviewStore;

  constructor(private readonly o: TaskManagerOptions) {
    this.log = o.logger.child({ component: "tasks" });
    this.blackboard = new Blackboard(o.db);
    this.reviews = new ReviewStore({
      db: o.db,
      bus: o.bus,
      changeSet: (id) => o.projects.getChangeSet(id),
      deliver: (taskId, text) => this.steer(taskId, text).delivery,
    });
    this.autoMemory = o.memory
      ? new AutoMemory({
          db: o.db,
          logger: this.log,
          memory: o.memory,
          models: o.models,
          scheduler: o.scheduler,
          enabled: () => o.settings?.get("memory.auto") !== false,
        })
      : null;
    this.team = new TeamRunner({
      db: o.db,
      bus: o.bus,
      logger: this.log,
      models: o.models,
      approvals: o.approvals,
      scheduler: o.scheduler,
      blackboard: this.blackboard,
      retryDelayMs: o.retryDelayMs,
      maxSteps: o.maxSteps,
      ...(o.planLimits ? { planLimits: o.planLimits } : {}),
      options: () => this.teamOptions(),
      projectSettings: (id) => o.projectSettings?.(id),
      addMessage: (taskId, msg, agent) => this.addMessage(taskId, msg as ChatMessage, undefined, agent),
      knowledge: (id, root) => this.knowledge(id, root),
      lessons: (id) => this.lessonTracker(id),
      memoryContext: (id) => o.memory?.contextFor(id, this.teamBudgets().memory).trim() ?? "",
      repoMap: (id, root) =>
        root
          ? copyRepoMap(root, o.indexer?.repoMap(id, FULL_MAP) ?? "", this.teamBudgets().repoMap).trim()
          : (o.indexer?.repoMap(id, this.teamBudgets().repoMap).trim() ?? ""),
      ...(o.extras ? { extras: o.extras } : {}),
      manifest: o.manifest,
      ...(o.previews ? { previews: o.previews } : {}),
      ...(o.eta ? { eta: o.eta } : {}),
      ...(o.qa ? { qa: o.qa } : {}),
      ...(o.readiness ? { readiness: o.readiness } : {}),
      ...(o.diagnostics ? { diagnostics: o.diagnostics } : {}),
      ...(o.references ? { references: o.references } : {}),
      ...(o.devdb ? { devdb: o.devdb } : {}),
    });
  }

  /** Prompt budgets for team agents, from the coder model's context (the smallest usually). */
  private teamBudgets() {
    return promptBudgets(this.o.models.resolve("coder")?.contextLength ?? DEFAULT_CONTEXT);
  }

  /** Skills, MCP tools and knowledge for the single coding agent. */
  private coderExtras(projectId: string, taskId: string, signal: AbortSignal) {
    return this.o.extras?.("coder", projectId, { taskId, signal });
  }

  private teamOptions() {
    const st = this.o.settings;
    const num = (k: string, d: number) => {
      const v = st?.get(k);
      return typeof v === "number" && v >= 1 ? Math.floor(v) : d;
    };
    const reviews = st?.get("team.reviews");
    return {
      approvePlan: st?.get("team.approve_plan") !== false,
      reviews: (reviews === "key" || reviews === "off" ? reviews : "all") as "all" | "key" | "off",
      fixLoops: num("team.fix_loops", 5),
      parallel: num("team.parallel", 2),
      exportDocs: st?.get("team.export_docs") !== false,
    };
  }

  /** The private workspace folder of a task, when it still exists. */
  workspaceRoot(taskId: string): string | null {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row?.workspacePath || !fs.existsSync(path.join(row.workspacePath, "manifest.json"))) return null;
    return this.o.projects.loadWorkspace(row.workspacePath).root;
  }

  /** The agent team's view of a task: plan, board states and typed messages. */
  teamState(taskId: string) {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) throw new Error(`Unknown task: ${taskId}`);
    const plan = row.plan ? PlanSchema.safeParse(JSON.parse(row.plan)) : null;
    const waiting = new Set(
      this.o.approvals
        .list()
        .filter((a) => a.taskId === taskId)
        .map((a) => a.agent.split("@")[0] ?? ""),
    );
    return {
      mode: WorkModeSchema.catch("single").parse(row.mode),
      plan: plan?.success ? plan.data : null,
      agents: agentStatuses(plan?.success ? plan.data : null, waiting),
      messages: this.blackboard.messages(taskId),
    };
  }

  /** The Team screen: the plan, each agent's stats and every decision, from the plan and the audit log. */
  teamTimeline(taskId: string) {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) throw new Error(`Unknown task: ${taskId}`);
    const state = this.teamState(taskId);
    const waiting = new Set(state.agents.filter((a) => a.state === "waiting").map((a) => a.id as string));
    const status = TaskSchema.shape.status.catch("done").parse(row.status);
    const timeline = buildTimeline({
      taskId,
      mode: state.mode,
      status,
      plan: state.plan,
      waiting,
      ...loadTimelineEvents(this.o.db, row.projectId, taskId),
      manifest: (id) => this.o.manifest?.(id) ?? manifestOf(id),
      now: Date.now(),
    });
    return { ...timeline, status };
  }

  /** A page of a task's stored events for the Team screen's replay. */
  teamEvents(taskId: string, after: number | undefined, limit: number) {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) throw new Error(`Unknown task: ${taskId}`);
    return loadTeamEvents(this.o.db, row.projectId, taskId, { after, limit });
  }

  /** How long the task's work takes on this PC (team.eta). */
  teamEta(taskId: string) {
    if (!this.o.eta) throw new Error("Time estimates are not available in this engine.");
    const state = this.teamState(taskId);
    return this.o.eta.forTask({ taskId, mode: state.mode, plan: state.plan });
  }

  list(projectId: string): Task[] {
    return this.o.db
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .orderBy(desc(tasks.createdAt))
      .limit(100)
      .all()
      .map((r) => toTask(r));
  }

  /**
   * Tasks left "working" by an engine that stopped (crash, closed window, taskkill) can never
   * finish: mark them stopped so they leave the Running list. A follow-up message resumes them.
   */
  recoverInterrupted(): number {
    const stale = this.o.db
      .select()
      .from(tasks)
      .where(inArray(tasks.status, ["queued", "running", "waiting"]))
      .all()
      .filter((t) => !this.running.has(t.id));
    for (const t of stale) {
      this.setStatus(t.id, "cancelled");
      this.addMessage(t.id, {
        role: "assistant",
        content:
          "Depo was closed while this task was working, so it stopped here. Send a follow-up message to continue.",
        isError: true,
      } as ChatMessage);
      this.o.bus.emit({
        agent: CODER_AGENT,
        projectId: t.projectId,
        taskId: t.id,
        type: "info",
        text: "Stopped: Depo was closed while this task was working",
        status: "cancelled",
      });
    }
    return stale.length;
  }

  /** Tasks that are queued, running or waiting for approval, across every project. */
  active(): Task[] {
    return this.o.db
      .select()
      .from(tasks)
      .where(inArray(tasks.status, ["queued", "running", "waiting"]))
      .orderBy(desc(tasks.updatedAt))
      .all()
      .map((r) => toTask(r));
  }

  get(id: string): { task: Task; messages: ChatItem[]; plans: StepPlan[] } {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) throw new Error(`Unknown task: ${id}`);
    const msgs = this.o.db
      .select()
      .from(messages)
      .where(eq(messages.taskId, id))
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .all();
    const items: ChatItem[] = [];
    const refs = this.o.references?.list(id) ?? [];
    // Tool results carry only the call id; the arguments live on the assistant message that made the call.
    const callArgs = new Map<string, Record<string, JsonValue>>();
    for (const m of msgs) {
      const c = JSON.parse(m.content) as ChatMessage & { isError?: boolean; agent?: string };
      if (c.role === "system") continue;
      if (c.role === "tool") {
        const args = callArgs.get(c.toolCallId);
        items.push({
          id: m.id,
          role: "tool",
          text: c.content.slice(0, 2000),
          toolName: c.name,
          isError: c.isError === true,
          agent: c.agent ?? null,
          createdAt: m.createdAt,
          ...(args ? { args } : {}),
        });
      } else if (c.role === "assistant") {
        for (const call of c.toolCalls ?? []) {
          const args = clipArgs(call.arguments);
          if (args) callArgs.set(call.id, args);
        }
        if (c.content.trim())
          items.push({
            id: m.id,
            role: "assistant",
            text: c.content,
            toolName: null,
            isError: c.isError === true,
            agent: c.agent ?? null,
            createdAt: m.createdAt,
          });
      } else if ((c as { fromDepo?: boolean }).fromDepo) {
        // Depo's own message to the model (a check that failed): a step of the work, not the owner.
        items.push({
          id: m.id,
          role: "assistant",
          text: c.content,
          toolName: null,
          isError: false,
          agent: DEPO_TESTER,
          createdAt: m.createdAt,
        });
      } else {
        const steer = (c as Partial<StoredNote>).steer;
        const refIds = (c as { references?: string[] }).references ?? [];
        const mine = refIds.length ? refs.filter((r) => refIds.includes(r.id)) : [];
        const files = (c as { attachments?: StoredAttachment[] }).attachments ?? [];
        items.push({
          id: m.id,
          role: "user",
          text: c.content,
          toolName: null,
          isError: false,
          agent: null,
          createdAt: m.createdAt,
          // A note still queued by an engine that has since stopped will never be read.
          ...(steer
            ? {
                steer:
                  steer.state === "queued" && !this.inboxes.has(id) ? { ...steer, state: "dropped" } : steer,
              }
            : {}),
          ...(mine.length ? { references: mine } : {}),
          ...(files.length ? { attachments: attachmentMeta(files) } : {}),
        });
      }
    }
    return { task: toTask(row), messages: items, plans: this.plans(row) };
  }

  /**
   * Steering: while the task works, the note is queued and read by the agents at their next step;
   * otherwise it is a normal follow-up message that continues the task.
   */
  steer(
    taskId: string,
    text: string,
  ): { delivery: "queued" | "followup"; taskId: string; noteId: string | null } {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) throw new Error(`Unknown task: ${taskId}`);
    const inbox = this.inboxes.get(taskId);
    if (inbox && this.running.has(taskId)) {
      const note = inbox.add(text.trim());
      this.log.info("steering note queued", { taskId, projectId: row.projectId, noteId: note.id });
      return { delivery: "queued", taskId, noteId: note.id };
    }
    this.send(row.projectId, text, taskId);
    return { delivery: "followup", taskId, noteId: null };
  }

  /**
   * The owner declined an approval and said why: the agent that asked reads the reason at its
   * next step. A declined plan ends the run, so the reason becomes the next turn and the Manager
   * plans again with it.
   */
  noteDecline(req: { taskId: string | null; title: string }, reason: string): void {
    const why = reason.trim();
    if (!req.taskId || !why || !this.running.has(req.taskId)) return;
    this.steer(req.taskId, `Declined: ${req.title.trim().replace(/\?$/, "")}. Reason: ${why}`);
  }

  /** Ids of the tasks working right now. */
  runningIds(): string[] {
    return [...this.running.keys()];
  }

  /** Start a new task, or continue an existing one with a follow-up message. */
  send(
    projectId: string,
    text: string,
    taskId?: string,
    mode?: WorkMode,
    references: ReferenceInput[] = [],
    attachments: StoredAttachment[] = [],
  ): Task {
    if (references.length && !this.o.references) throw new Error("Design references are not available.");
    const project = this.o.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!project) throw new Error(`Unknown project: ${projectId}`);
    if (!fs.existsSync(project.rootPath))
      throw new Error(`The project folder is missing: ${project.rootPath}`);
    const now = new Date().toISOString();
    let id = taskId;
    let refIds: string[] = [];
    if (id) {
      const row = this.o.db.select().from(tasks).where(eq(tasks.id, id)).get();
      if (!row || row.projectId !== projectId) throw new Error(`Unknown task: ${id}`);
      if (this.running.has(id)) throw new Error("This task is still working. Wait for it or stop it first.");
      refIds = this.saveReferences(id, references);
      if (mode && mode !== row.mode) {
        this.o.db.update(tasks).set({ mode }).where(eq(tasks.id, id)).run();
      }
    } else {
      // The same request again while the first copy still works (the owner thought it was stuck,
      // or the link dropped while sending): open the working task instead of starting a second
      // run that competes for the same model and GPU.
      const sig = requestSignature(
        projectId,
        attachments.length ? `${text}\n${attachments.map((a) => a.name).join("\n")}` : text,
        references,
      );
      for (const [k, t] of this.bySignature) if (!this.running.has(t)) this.bySignature.delete(k);
      const same = this.bySignature.get(sig);
      if (same) {
        this.log.info("same request sent again; the working task is kept", { taskId: same, projectId });
        this.o.bus.emit({
          agent: "engine",
          projectId,
          taskId: same,
          type: "info",
          text: "You sent the same request again. Depo is still working on it here, so it did not start a second copy.",
          details: { duplicateSend: true },
          status: "info",
        });
        return this.get(same).task;
      }
      id = newId("tsk");
      this.bySignature.set(sig, id);
      // Checked and stored before the task exists, so a bad picture never leaves an empty task.
      refIds = this.saveReferences(id, references);
      const title = text.trim().split("\n")[0]?.slice(0, 80) ?? "Task";
      this.o.db
        .insert(tasks)
        .values({
          id,
          projectId,
          title,
          prompt: text,
          status: "queued",
          mode: mode ?? "single",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    this.addMessage(id, {
      role: "user",
      content: text,
      ...(refIds.length ? { references: refIds } : {}),
      ...(attachments.length ? { attachments } : {}),
    } as ChatMessage);
    this.launch(id, projectId, taskId ? "task continued" : "task started", mode);
    return this.get(id).task;
  }

  /** Tasks whose next run repeats the owner's last request (Retry). */
  private retrying = new Set<string>();

  /**
   * Run the owner's last request again, after the task failed or was stopped, without typing it
   * again. Files changed so far stay in the private copy; the failed attempt stays in the
   * transcript but the model starts the request afresh.
   */
  retry(id: string): Task {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) throw new Error(`Unknown task: ${id}`);
    if (this.running.has(id)) throw new Error("This task is still working. Wait for it or stop it first.");
    if (row.status !== "failed" && row.status !== "cancelled")
      throw new Error(
        "Only a task that failed or was stopped can be retried. Send a message to continue it.",
      );
    const project = this.o.db.select().from(projects).where(eq(projects.id, row.projectId)).get();
    if (!project) throw new Error(`Unknown project: ${row.projectId}`);
    if (!fs.existsSync(project.rootPath))
      throw new Error(`The project folder is missing: ${project.rootPath}`);
    this.o.db
      .update(tasks)
      .set({ error: null, updatedAt: new Date().toISOString() })
      .where(eq(tasks.id, id))
      .run();
    this.retrying.add(id);
    this.o.bus.emit({
      agent: CODER_AGENT,
      projectId: row.projectId,
      taskId: id,
      type: "planning",
      text: "Trying your last message again (files changed so far are kept)",
      status: "info",
    });
    this.launch(id, row.projectId, "task retried", WorkModeSchema.parse(row.mode));
    return this.get(id).task;
  }

  private saveReferences(taskId: string, inputs: ReferenceInput[]): string[] {
    if (!inputs.length || !this.o.references) return [];
    return this.o.references.save(taskId, inputs).map((r) => r.id);
  }

  /**
   * Before the agents start: study new design references (colours, styles, the vision model's
   * notes) and copy their pictures into the private copy. Failures are shown, never fatal.
   */
  private async prepareReferences(
    taskId: string,
    projectId: string,
    root: string,
    agent: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const refs = this.o.references;
    if (!refs) return false;
    const fresh = refs.pending(taskId);
    if (fresh) await refs.study({ taskId, projectId, agent, signal });
    try {
      refs.copyInto(taskId, root);
    } catch (err) {
      this.log.warn("could not copy design references into the private copy", { taskId, err });
    }
    return fresh;
  }

  /** Run the finish line, with a start and an end in the activity feed. Never throws. */
  private async finish(
    coderCtx: ToolContext,
    deps: FinishDeps,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof runFinishLine>>> {
    // Depo's own tester does this, under its own name in the activity feed and the Team view.
    const ctx: ToolContext = { ...coderCtx, agent: DEPO_TESTER };
    const emit = (e: Omit<Parameters<EventBus["emit"]>[0], "agent" | "projectId" | "taskId">) =>
      this.o.bus.emit({ ...e, agent: DEPO_TESTER, projectId: ctx.projectId, taskId: ctx.taskId });
    emit({
      type: "testing",
      text: "Depo is installing, testing, starting and checking the app",
      status: "started",
    });
    const t0 = performance.now();
    try {
      const r = await runFinishLine(ctx, deps, signal);
      // Not a test_result: the real test runs inside are recorded on their own.
      emit({
        type: "info",
        text: r.problems.length
          ? `The app does not run yet: ${r.problems[0]?.split("\n")[0] ?? ""}`
          : r.blocked.length
            ? `Depo could not check the app: ${r.blocked[0]?.split("\n")[0] ?? ""}`
            : r.running.length
              ? `The app runs: ${r.running.map((p) => p.url).join(", ")}`
              : "Nothing to start for this work",
        details: {
          problems: r.problems.length,
          blocked: r.blocked.length,
          running: r.running.map((p) => p.url),
        },
        durationMs: Math.round(performance.now() - t0),
        status: r.problems.length || r.blocked.length ? "failed" : "succeeded",
      });
      return r;
    } catch (err) {
      this.log.warn("finish line failed", { taskId: ctx.taskId, err });
      return { problems: [], running: [], notes: [], blocked: [] };
    }
  }

  /**
   * Before the agents start: the blueprint for the requested stack (empty projects only) and the
   * reference's colours in its design tokens, done by Depo itself. Returns the note for the
   * agents' prompt ("" when nothing was done). Failures are logged, never fatal.
   */
  private kickstart(
    row: typeof tasks.$inferSelect,
    project: typeof projects.$inferSelect,
    ws: Workspace,
    newReferences: boolean,
    emit: (e: Omit<Parameters<EventBus["emit"]>[0], "agent" | "projectId" | "taskId">) => void,
  ): string {
    const mode = WorkModeSchema.parse(row.mode);
    const text = requestText(row.prompt, this.loadHistory(row.id));
    let r: ReturnType<typeof kickstart>;
    try {
      r = kickstart({
        mode,
        text,
        root: ws.root,
        projectName: project.name,
        references: this.o.references?.list(row.id) ?? [],
        newReferences,
        starter: this.o.projectSettings?.(project.id)?.starter ?? "",
      });
    } catch (err) {
      this.log.warn("could not start from a blueprint", { taskId: row.id, err });
      return "";
    }
    if (!r) return "";
    if (r.blueprint) {
      emit({
        type: "writing_file",
        text: `Started from Depo's ${r.blueprint.title} blueprint (${r.files.length} files, tested)`,
        details: { blueprint: r.blueprint.id, files: r.files.length },
        status: "succeeded",
      });
      this.o.memory?.add(
        project.id,
        "decision",
        `Started from Depo's ${r.blueprint.title} blueprint (${r.blueprint.id}). Run: ${r.blueprint.runCommand}. Test: ${r.blueprint.testCommand}.`,
        "system",
      );
    }
    if (r.themed.length && r.tokens) {
      emit({
        type: "writing_file",
        text: `Applied the reference's colours to ${r.themed.join(", ")} (primary ${r.tokens.primary}, background ${r.tokens.bg})`,
        details: { files: r.themed, primary: r.tokens.primary, background: r.tokens.bg },
        status: "succeeded",
      });
    }
    return r.note;
  }

  /** Start a run of the task (its newest user message is the request). */
  private launch(id: string, projectId: string, what: string, mode?: WorkMode): void {
    this.setStatus(id, "queued");
    const ctl = new AbortController();
    this.running.set(id, ctl);
    const inbox = new SteerInbox({
      db: this.o.db,
      bus: this.o.bus,
      taskId: id,
      projectId,
      stamp: () => this.stamp(),
    });
    this.inboxes.set(id, inbox);
    const started = performance.now();
    this.log.info(what, { taskId: id, projectId, mode: mode ?? null });
    // Everything logged while the task runs carries its id and project.
    const run = withLogContext({ taskId: id, projectId }, () => this.run(id, ctl.signal))
      .catch(async (err: unknown) => {
        // The owner pressed Stop and the model call ended with "Cancelled": a stop, not a crash.
        if (ctl.signal.aborted) {
          this.log.info("task stopped while a model call was running", { taskId: id });
          const title = this.o.db.select().from(tasks).where(eq(tasks.id, id)).get()?.title ?? "";
          await this.stopped(id, projectId, title, (e) =>
            this.o.bus.emit({ ...e, agent: CODER_AGENT, projectId, taskId: id }),
          );
          return;
        }
        this.log.error("task crashed", { taskId: id, err });
        const d = describeError(err);
        this.fail(
          id,
          projectId,
          d.detail && d.detail !== `Error: ${d.message}`
            ? `${d.message}

${d.detail}`
            : d.message,
        );
      })
      .finally(() => {
        this.running.delete(id);
        this.done.delete(id);
        this.inboxes.delete(id);
        this.runCopies.delete(id);
        const status = this.o.db.select().from(tasks).where(eq(tasks.id, id)).get()?.status ?? null;
        this.log[status === "failed" ? "warn" : "info"]("task finished", {
          taskId: id,
          projectId,
          status,
          durationMs: Math.round(performance.now() - started),
        });
        // Notes nobody read: a finished run continues with them; a stopped one marks them unread.
        // ("Nothing was built" is a failed result, not a crash: notes can still continue it.)
        const error = this.o.db.select().from(tasks).where(eq(tasks.id, id)).get()?.error ?? "";
        const followup =
          (status === "review" ||
            status === "done" ||
            (status === "failed" && error.startsWith("Nothing was built"))) &&
          !ctl.signal.aborted &&
          !this.stopping;
        const left = inbox.settle(followup);
        if (followup && left.length > 0) {
          this.log.info("unread notes continue the task", { taskId: id, projectId, notes: left.length });
          this.launch(id, projectId, "task continued with notes");
        }
      });
    this.done.set(id, run);
  }

  cancel(id: string): boolean {
    const ctl = this.running.get(id);
    if (ctl) {
      ctl.abort();
      return true;
    }
    // Not running in this engine but still marked as working (left over from a stopped engine).
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row || !["queued", "running", "waiting"].includes(row.status)) return false;
    this.setStatus(id, "cancelled");
    void Promise.resolve()
      .then(() => this.o.onStopped?.(id, row.projectId))
      .catch((err: unknown) => this.log.warn("could not stop the task's apps", { taskId: id, err }));
    this.o.bus.emit({
      agent: CODER_AGENT,
      projectId: row.projectId,
      taskId: id,
      type: "info",
      text: "Stopped by the user",
      status: "cancelled",
    });
    return true;
  }

  /**
   * The owner discarded the task's changes: its private copy goes too, so the next message builds
   * from the project as it is, not on top of the discarded work. Not while the task works.
   */
  resetCopy(taskId: string): boolean {
    if (this.running.has(taskId)) return false;
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row?.workspacePath) return false;
    try {
      this.o.projects.discardWorkspace(row.workspacePath);
    } catch (err) {
      this.log.warn("could not remove the discarded private copy", { taskId, err });
      return false;
    }
    this.o.db.update(tasks).set({ workspacePath: null }).where(eq(tasks.id, taskId)).run();
    this.log.info("private copy removed after a discard", { taskId });
    return true;
  }

  /** The readiness decision being recorded after a run reached review (code checks run first). */
  private readonly afterReview = new Map<string, Promise<unknown>>();

  /** Resolves when the task has finished, including a run that unread notes started and its readiness decision (tests). */
  async settled(id: string): Promise<void> {
    for (let run = this.done.get(id); run; run = this.done.get(id)) await run;
    await this.afterReview.get(id);
  }

  /** Set while the engine stops: no run starts any more. */
  private stopping = false;

  async cancelAll(): Promise<void> {
    this.stopping = true;
    for (const ctl of this.running.values()) ctl.abort();
    await Promise.allSettled([...this.done.values()]);
    await this.autoMemory?.stop();
  }

  // ---- the loop --------------------------------------------------------------------------

  /** The coder's tool context in a task's private copy. */
  private coderContext(
    project: typeof projects.$inferSelect,
    ws: Workspace,
    taskId: string,
    signal: AbortSignal,
    extras: ReturnType<TaskManager["coderExtras"]>,
  ): ToolContext {
    const settings = this.o.projectSettings?.(project.id);
    return {
      root: ws.root,
      bus: this.o.bus,
      approvals: this.o.approvals,
      projectId: project.id,
      taskId,
      agent: CODER_AGENT,
      signal,
      env: venvEnv(ws.root),
      ...(settings ? { commandRules: { allow: settings.commandAllow, deny: settings.commandDeny } } : {}),
      ...(this.knowledge(project.id) ? { knowledge: this.knowledge(project.id, ws.root) } : {}),
      readPaths: new Set<string>(),
      ...(extras?.tools.length ? { extraTools: extras.tools } : {}),
      ...(this.o.previews ? { previews: this.o.previews } : {}),
      ...(this.o.qa ? { qa: this.o.qa } : {}),
      ...(this.o.diagnostics ? { diagnostics: this.o.diagnostics } : {}),
      ...(this.o.references ? { references: this.o.references } : {}),
      ...(this.o.devdb ? { devdb: this.o.devdb } : {}),
    };
  }

  /**
   * Depo runs the app in the copy (the finish line). Problems go back to the model while
   * `rounds` says fixing still gets somewhere ("again": the same problems, for the larger model);
   * otherwise the run report is added to the answer.
   */
  private appChecker(
    ctx: ToolContext,
    projectName: string,
    finishLine: TaskManagerOptions["finishLine"],
    rounds: FixRounds,
    signal: AbortSignal,
    observe?: (r: FinishResult, verdict: "fix" | "again" | "stop" | "ok") => void,
  ): FixCheck {
    return async () => {
      if (!finishLine) return null;
      const r = await this.finish(ctx, { ...finishLine, projectName }, signal);
      if (r.problems.length && !signal.aborted) {
        const step = rounds.next(r.problems);
        observe?.(r, step);
        if (step !== "stop")
          return {
            // The lines each error points at go with it, so the model sees what to change.
            retry: problemsPrompt(
              { ...r, problems: r.problems.map((p) => withCodeFrames(p, ctx.root)) },
              { again: step === "again" },
            ),
            ...(step === "again" ? { stepUp: true } : {}),
          };
      }
      if (!r.problems.length) observe?.(r, "ok");
      const text = finishSummary(r, rounds.stopped);
      return text ? { append: text } : null;
    };
  }

  /**
   * Team modes: the problems Depo found when it ran the team's work go to the coder model, which
   * fixes them the way a single-agent run does. Returns the text for the owner.
   */
  private async fixAfterTeam(
    row: typeof tasks.$inferSelect,
    project: typeof projects.$inferSelect,
    ws: Workspace,
    signal: AbortSignal,
    request: string,
    first: FinishResult,
  ): Promise<string> {
    const resolved = this.o.models.resolve("coder");
    const finishLine = this.o.finishLine;
    if (!resolved || !finishLine) return finishSummary(first);
    const taskId = row.id;
    const emit = (e: Omit<Parameters<EventBus["emit"]>[0], "agent" | "projectId" | "taskId">) =>
      this.o.bus.emit({ ...e, agent: CODER_AGENT, projectId: project.id, taskId });
    const { provider, model } = resolved;
    const contextLength = resolved.contextLength ?? DEFAULT_CONTEXT;
    const installed = await Promise.resolve()
      .then(() => provider.listModels(AbortSignal.timeout(5000)))
      .catch(() => []);
    const small = isSmallModel(model, installed.find((m) => m.name === model)?.parameterSize);
    const stepUp =
      small && this.o.settings?.get("agent.step_up") !== false ? pickStepUp(model, installed) : null;
    const extras = this.coderExtras(project.id, taskId, signal);
    const ctx = this.coderContext(project, ws, taskId, signal, extras);
    const rounds = new FixRounds();
    rounds.next(first.problems);
    const report = problemsPrompt({
      ...first,
      problems: first.problems.map((p) => withCodeFrames(p, ws.root)),
    });
    emit({
      type: "retrying",
      text: `Depo ran the team's work and found ${first.problems.length === 1 ? "a problem" : `${first.problems.length} problems`}; the Coder (${model}) fixes ${first.problems.length === 1 ? "it" : "them"}.`,
      status: "running",
    });
    const history: ChatMessage[] = [
      {
        role: "system",
        content: [
          this.systemPrompt(project.id, project.name, ws.root, contextLength, request, small),
          extras?.prompt ?? "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
      {
        role: "user",
        content: `The team built this request in the private copy, and its files are there now:\n${request}\n\n${report}`,
      },
    ];
    this.addMessage(taskId, { role: "user", content: report }, undefined, CODER_AGENT);
    const checkApp = this.appChecker(ctx, project.name, finishLine, rounds, signal);
    const settings = this.o.projectSettings?.(project.id);
    const { result, report: tail } = await runUntilWorking({
      params: {
        provider,
        model,
        contextLength,
        history,
        toolNames: [
          ...TOOLS.map((t) => t.name).filter((n) => !small || SMALL_MODEL_TOOLS.includes(n)),
          ...(extras?.allow ?? []).filter((n) => !small || /^mcp__|skill/.test(n)),
        ],
        ctx,
        maxSteps: this.o.maxSteps ?? settings?.maxSteps ?? DEFAULT_MAX_STEPS,
        ...(stepUp ? { stepUp: { model: stepUp } } : {}),
        fileBlocks: small,
        checkDone: () => missingParts(request, ws.root),
        signal,
        scheduler: this.o.scheduler,
        job: { projectId: project.id, taskId, label: row.title },
        retryDelayMs: this.o.retryDelayMs,
        emit,
        persist: (m) => this.addMessage(taskId, m as ChatMessage, undefined, CODER_AGENT),
        fixing: { report },
        beforeFinish: () => checkApp(),
      },
      checkApp,
      hasChanges: () => true,
      addMessage: (m) => this.addMessage(taskId, m, undefined, CODER_AGENT),
      emit,
      signal,
    });
    return [result.finalText, tail].filter(Boolean).join("\n\n");
  }

  private async run(taskId: string, signal: AbortSignal): Promise<void> {
    const retry = this.retrying.delete(taskId);
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return;
    const project = this.o.db.select().from(projects).where(eq(projects.id, row.projectId)).get();
    if (!project) return;
    const emit = (e: Omit<Parameters<EventBus["emit"]>[0], "agent" | "projectId" | "taskId">) =>
      this.o.bus.emit({ ...e, agent: CODER_AGENT, projectId: project.id, taskId });

    const resolved = this.o.models.resolve("coder");
    if (!resolved) {
      throw new Error(
        "No coding model is set up yet. Open the Models tab, check your hardware and download the suggested coder.",
      );
    }
    const { provider, model } = resolved;
    const contextLength = resolved.contextLength ?? DEFAULT_CONTEXT;
    // Warm-up: load the first step's model while the private copy and the prompt are prepared.
    void this.o.warmup?.warm(
      firstStepRole(WorkModeSchema.parse(row.mode), row.prompt, this.o.manifest),
      { projectId: project.id, taskId },
      signal,
    );
    this.o.db
      .update(tasks)
      .set({ model, updatedAt: new Date().toISOString() })
      .where(eq(tasks.id, taskId))
      .run();

    // One shadow workspace per task, reused by follow-up messages.
    let ws: Workspace;
    const reused = !!row.workspacePath && fs.existsSync(path.join(row.workspacePath, "manifest.json"));
    if (reused && row.workspacePath) {
      ws = this.o.projects.loadWorkspace(row.workspacePath);
    } else {
      emit({ type: "planning", text: `Preparing a private copy of ${project.name}`, status: "started" });
      ws = this.o.projects.createWorkspace(project.rootPath, taskId);
      this.o.db.update(tasks).set({ workspacePath: ws.dir }).where(eq(tasks.id, taskId)).run();
    }
    // What a Stop puts back: a new copy is removed, a reused one goes back to how it was now.
    this.runCopies.set(taskId, { ws, fresh: !reused, savePoint: reused ? takeSavePoint(ws.root) : null });

    this.setStatus(taskId, "running");
    const newReferences = await this.prepareReferences(
      taskId,
      project.id,
      ws.root,
      row.mode === "single" ? CODER_AGENT : agentTag("manager"),
      signal,
    );
    if (signal.aborted) {
      await this.stopped(taskId, project.id, row.title, emit);
      return;
    }
    const startNote = this.kickstart(row, project, ws, newReferences, (e) =>
      this.o.bus.emit({ ...e, agent: DEPO_STARTER, projectId: project.id, taskId }),
    );
    if (row.mode !== "single") {
      await this.runTeam(row, project, ws, signal, startNote);
      return;
    }
    let history = this.loadHistory(taskId);
    if (retry) history = forRetry(history);
    const followUp = isFollowUp(history);
    const asked = followUp
      ? withoutAttachments(history.at(-1)?.content ?? "")
          .replace(/\s+/g, " ")
          .trim()
      : "";
    emit({
      type: "planning",
      text: `Working on: ${asked ? (asked.length > 120 ? `${asked.slice(0, 119)}…` : asked) : row.title}`,
      details: { model, contextLength },
      status: "started",
    });

    const settings = this.o.projectSettings?.(project.id);
    this.o.indexer?.ensure(project.id);
    const request = requestText(row.prompt, history);
    // Whether this turn asks for a change is judged by its own words (a follow-up question asks for
    // none); attached pictures or links always ask for one.
    const judged = { latest: asked || row.prompt, hasReferences: newReferences };
    // Depo's step plan for this turn (ADR-0086): from the request's own text, shown before any
    // model starts. "go on" picks up the unfinished steps of the last plan.
    const messageId = this.latestRequestId(taskId);
    const earlier = followUp && isGoOn(asked) ? this.unfinishedPlan(row) : null;
    const planned = earlier
      ? earlier.plan
      : buildPlan(followUp ? withoutAttachments(history.at(-1)?.content ?? asked) : row.prompt);
    const state = newStepPlan(planned, messageId);
    if (earlier)
      for (const s of state.steps)
        if (earlier.done.has(`${s.id}|${s.title}`))
          Object.assign(s, { status: "done", note: "Done in the last run" });
    const stepMode = planned.steps.filter((s) => s.kind !== "check").length >= 2 || !!earlier;
    this.savePlan(taskId, state);
    // A follow-up: the earlier turns become a short summary with the copy's files, so the model
    // builds on them instead of starting the first request again.
    if (followUp && !stepMode) {
      history = compactEarlierTurns(history, {
        tree: copyTree(ws.root, promptBudgets(contextLength).repoMap),
        brief: this.o.references?.brief(taskId) ?? "",
      });
      emit({
        type: "planning",
        text: "Follow-up: the model sees the earlier work as a summary and the files as they are now",
        status: "info",
      });
    }
    // A small model (4B or less) gets fewer tools, a shorter prompt and file blocks for code; a
    // larger installed model of the same kind takes a step it keeps failing.
    const installed = await Promise.resolve()
      .then(() => provider.listModels(AbortSignal.timeout(5000)))
      .catch(() => []);
    const small = isSmallModel(model, installed.find((m) => m.name === model)?.parameterSize);
    const stepUp =
      small && this.o.settings?.get("agent.step_up") !== false ? pickStepUp(model, installed) : null;
    if (small)
      emit({
        type: "planning",
        text: `${model} is a small model: Depo gives it a shorter list of tools and lets it write code as file blocks${stepUp ? `; ${stepUp} takes over a step it gets stuck on` : ""}.`,
        details: { small: true, stepUp },
        status: "info",
      });
    // The system prompt is rebuilt on every run so it carries the latest memory and repo map.
    const sys: ChatMessage = {
      role: "system",
      content: this.systemPrompt(project.id, project.name, ws.root, contextLength, request, small, stepMode),
    };
    if (history[0]?.role !== "system") {
      history.unshift(sys);
      this.addMessage(taskId, { role: "system", content: "(system prompt, rebuilt for each run)" }, "0");
    } else {
      history[0] = sys;
    }
    if (startNote && history[0]?.role === "system")
      history[0].content += `\n\n# Already done by Depo\n${startNote}`;

    const lessons = this.lessonTracker(project.id);
    const extras = this.coderExtras(project.id, taskId, signal);
    if (extras?.prompt && history[0]?.role === "system") history[0].content += `\n\n${extras.prompt}`;
    const ctx = this.coderContext(project, ws, taskId, signal, extras);
    const maxSteps = this.o.maxSteps ?? settings?.maxSteps ?? DEFAULT_MAX_STEPS;
    const inbox = this.inboxes.get(taskId)?.reader(CODER_AGENT);
    const finishLine = this.o.settings?.get("agent.finish_line") === false ? undefined : this.o.finishLine;
    const toolNames = [
      ...TOOLS.map((t) => t.name).filter((n) => !small || SMALL_MODEL_TOOLS.includes(n)),
      // A small model keeps the owner's skills and MCP tools, not the built-in scanners.
      ...(extras?.allow ?? []).filter((n) => !small || /^mcp__|skill/.test(n)),
    ];
    // Depo's feedback is saved as Depo's, so the chat shows it as a step and not as the owner.
    const persist = (m: ChatMessage & { isError?: boolean }) =>
      this.addMessage(taskId, (m.role === "user" ? { ...m, fromDepo: true } : m) as ChatMessage);

    let finalText = "";
    let builtNothing = false;
    if (stepMode) {
      const r = await runStepPlan({
        plan: planned,
        state,
        root: ws.root,
        system: history[0]?.content ?? sys.content,
        base: {
          provider,
          model,
          contextLength,
          toolNames,
          ctx,
          fileBlocks: small,
          signal,
          scheduler: this.o.scheduler,
          job: { projectId: project.id, taskId, label: row.title },
          retryDelayMs: this.o.retryDelayMs,
          emit,
          persist,
          lessons,
          inbox,
        },
        stepUp,
        save: (p) => this.savePlan(taskId, p),
        checkApp: finishLine
          ? () => this.finish(ctx, { ...finishLine, projectName: project.name }, signal)
          : null,
        budget: Math.max(4000, Math.min(16_000, Math.round(contextLength * 0.9))),
        design: this.o.references?.brief(taskId) ?? "",
        generateTables: this.o.settings?.get("agent.generate_tables") !== false,
        // Pages are built side by side when the model queue allows more than one job at a time.
        parallel: Math.min(
          typeof this.o.settings?.get("agent.parallel_steps") === "number"
            ? (this.o.settings.get("agent.parallel_steps") as number)
            : 2,
          this.o.scheduler?.capacity(project.id) ?? 1,
        ),
      });
      if (signal.aborted) {
        await this.stopped(taskId, project.id, row.title, emit);
        return;
      }
      finalText = r.finalText;
      this.addMessage(taskId, { role: "assistant", content: r.finalText });
      if (r.report) {
        finalText += `\n\n${r.report}`;
        this.addMessage(taskId, { role: "assistant", content: r.report });
      }
    } else {
      const build = state.steps.find((s) => s.kind !== "check");
      const checkStep = state.steps.find((s) => s.kind === "check");
      const mark = (id: string | undefined, patch: Partial<PlanStep>) => {
        const s = state.steps.find((x) => x.id === id);
        if (!s) return;
        Object.assign(s, patch);
        this.savePlan(taskId, state);
      };
      mark(build?.id, { status: "running", tries: 1, model });
      /** The problem each fix step was for (its first line), to see when it comes back. */
      const fixProblems = new Map<string, string>();
      // Depo runs the app; problems go back to the model for as long as fixing gets somewhere. The
      // plan card follows: each round of problems is a fix step.
      const checkApp = this.appChecker(
        ctx,
        project.name,
        finishLine,
        new FixRounds(),
        signal,
        (r, verdict) => {
          // A fix step whose problem came back is not done: it is marked blocked, not done.
          const again = new Set(r.problems.map(problemKey));
          for (const s of state.steps)
            if (s.status === "running" && s.kind !== "check")
              Object.assign(
                s,
                s.kind === "fix" && again.has(fixProblems.get(s.id) ?? "")
                  ? { status: "blocked", note: REPEATED }
                  : { status: "done" },
              );
          // Every problem is gone now: a later fix step got it, so the earlier ones count as done.
          if (!r.problems.length)
            for (const s of state.steps)
              if (s.kind === "fix" && s.note === REPEATED)
                Object.assign(s, { status: "done", note: "Fixed by a later fix step" });
          if (verdict === "fix" || verdict === "again") {
            fixProblems.set(`f${state.steps.length + 1}`, problemKey(r.problems[0] ?? ""));
            state.steps.splice(state.steps.length - 1, 0, {
              id: `f${state.steps.length + 1}`,
              title: `Fix: ${(r.problems[0] ?? "").split("\n")[0]?.slice(0, 90) ?? ""}`,
              kind: "fix",
              status: "running",
              note: r.problems.length > 1 ? `and ${r.problems.length - 1} more` : null,
              tries: 1,
              model,
              added: true,
            });
            mark(checkStep?.id, { status: "pending", tries: (checkStep?.tries ?? 0) + 1 });
          } else
            mark(checkStep?.id, {
              status: r.problems.length || r.blocked.length ? "blocked" : "done",
              tries: (checkStep?.tries ?? 0) + 1,
              note: r.problems.length
                ? ((r.problems[0] ?? "").split("\n")[0]?.slice(0, 200) ?? null)
                : r.blocked.length
                  ? ((r.blocked[0] ?? "").split("\n")[0]?.slice(0, 200) ?? null)
                  : null,
            });
        },
      );
      const beforeFinish = finishLine
        ? async ({ changed }: { changed: string[] }) => {
            // Depo's own starting project and earlier turns count too, not only this turn's edits.
            if (!changed.length && !computeChanges(project.rootPath, ws.root, ws.manifest).length)
              return null;
            mark(checkStep?.id, { status: "running" });
            return checkApp();
          }
        : undefined;
      const loopParams: LoopParams = {
        provider,
        model,
        contextLength,
        history,
        toolNames,
        ctx,
        maxSteps,
        ...(stepUp ? { stepUp: { model: stepUp } } : {}),
        fileBlocks: small,
        // Routes and pages the request names that the copy does not have yet, or, for a request
        // to build or change something, the change itself while no file has changed.
        checkDone: ({ changed }) => stillToDo(request, ws.root, changed, judged),
        signal,
        scheduler: this.o.scheduler,
        job: { projectId: project.id, taskId, label: row.title },
        retryDelayMs: this.o.retryDelayMs,
        emit,
        persist,
        lessons,
        inbox,
        ...(beforeFinish ? { beforeFinish } : {}),
      };
      const { result, steps, report } = await runUntilWorking({
        params: loopParams,
        checkApp: finishLine ? checkApp : null,
        hasChanges: () => computeChanges(project.rootPath, ws.root, ws.manifest).length > 0,
        addMessage: (m) => this.addMessage(taskId, m),
        emit,
        signal,
      });
      finalText = result.finalText;

      if (signal.aborted) {
        await this.stopped(taskId, project.id, row.title, emit);
        return;
      }
      if (!finalText) {
        finalText = `I stopped after ${steps} steps without finishing. The changes so far are ready for review; send a follow-up message to continue.`;
        this.addMessage(taskId, { role: "assistant", content: finalText });
        // What Depo found when it ran the app (installed, tested, started and checked).
        if (report) {
          finalText += `\n\n${report}`;
          this.addMessage(taskId, { role: "assistant", content: report });
        }
      }
      // Whatever the model said: parts the request names that are not in the code are not done,
      // and neither is a request for a change that changed nothing.
      const missing = stillToDo(request, ws.root, result.changed, judged);
      // The answer comes from what the tools did: an apology or an empty line from the model is
      // replaced by the list of files that really changed.
      if (
        /\b(sorry|apolog|unable to|i can'?t|i cannot)/i.test(finalText) ||
        finalText.trim().length < 8 ||
        isCodeDump(finalText)
      ) {
        finalText = result.changed.length
          ? `Depo's record of this run: ${result.changed.length} file${result.changed.length === 1 ? "" : "s"} changed (${result.changed.slice(0, 12).join(", ")}).`
          : "Depo's record of this run: no file changed.";
        this.addMessage(taskId, { role: "assistant", content: finalText });
      }
      builtNothing = missing.length > 0 && missing.every((m) => m === NOTHING_CHANGED);
      if (missing.length) {
        const note = `Not finished: the request asks for ${missing.length === 1 ? "this, and it is" : "these, and they are"} not in the code yet:\n${missing
          .slice(0, 12)
          .map((m) => `- ${m}`)
          .join(
            "\n",
          )}${missing.length > 12 ? `\n- and ${missing.length - 12} more` : ""}\nSend "go on" to continue from here.`;
        emit({
          type: "info",
          text: `Not finished: ${missing.length} part${missing.length === 1 ? "" : "s"} of the request ${missing.length === 1 ? "is" : "are"} not in the code yet.`,
          details: { missing },
          status: "info",
        });
        finalText += `\n\n${note}`;
        this.addMessage(taskId, { role: "assistant", content: note });
      }
      // The plan card's end state: what is still running did not finish.
      const unfinished = !result.finalText || missing.length > 0;
      for (const s of state.steps) {
        if (s.status === "running" || (s.status === "pending" && s.kind === "check"))
          Object.assign(
            s,
            unfinished
              ? { status: "blocked", note: s.note ?? "Not finished in this run" }
              : { status: finishLine ? "done" : "skipped" },
          );
      }
      if (build && build.status === "done" && missing.length)
        Object.assign(build, { status: "blocked", note: `Missing: ${missing.slice(0, 3).join(", ")}` });
      this.savePlan(taskId, state);
    }
    this.o.db
      .update(tasks)
      .set({ summary: finalText.slice(0, 4000), updatedAt: new Date().toISOString() })
      .where(eq(tasks.id, taskId))
      .run();
    const cs = this.finishChanges(project.id, taskId, ws, row.title, emit, (c) =>
      c ? "review" : builtNothing ? "failed" : "done",
    );
    if (builtNothing && !cs)
      this.o.db
        .update(tasks)
        .set({ error: "Nothing was built: the model changed no file. Send a follow-up to try again." })
        .where(eq(tasks.id, taskId))
        .run();
    this.autoMemory?.afterTask({
      projectId: project.id,
      taskId,
      request,
      finalText,
      root: ws.root,
      files: cs?.files ?? [],
    });
  }

  /** The newest message of the owner that is a request (not a note read while working, not Depo's). */
  private latestRequestId(taskId: string): string | null {
    const rows = this.o.db
      .select()
      .from(messages)
      .where(eq(messages.taskId, taskId))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .all();
    for (const m of rows) {
      if (m.role !== "user") continue;
      const c = JSON.parse(m.content) as { steer?: { state?: string }; fromDepo?: boolean };
      if (c.fromDepo || (c.steer && c.steer.state !== "followup")) continue;
      return m.id;
    }
    return null;
  }

  /** The step plans of a task, oldest first. */
  private plans(row: Pick<typeof tasks.$inferSelect, "stepPlans">): StepPlan[] {
    if (!row.stepPlans) return [];
    try {
      const raw = JSON.parse(row.stepPlans) as unknown[];
      return raw.flatMap((p) => {
        const r = StepPlanSchema.safeParse(p);
        return r.success ? [r.data] : [];
      });
    } catch {
      return [];
    }
  }

  /** Saves a turn's plan (replacing the one for the same message) and tells the app. */
  private savePlan(taskId: string, plan: StepPlan): void {
    const row = this.o.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return;
    const all = this.plans(row);
    const i = all.findIndex((p) => p.messageId === plan.messageId && p.createdAt === plan.createdAt);
    const copy = StepPlanSchema.parse(JSON.parse(JSON.stringify(plan)));
    if (i >= 0) all[i] = copy;
    else all.push(copy);
    // The newest plans are enough: a long task keeps the last 20 turns' plans.
    this.o.db
      .update(tasks)
      .set({ stepPlans: JSON.stringify(all.slice(-20)) })
      .where(eq(tasks.id, taskId))
      .run();
    this.o.bus.emit({
      agent: CODER_AGENT,
      projectId: row.projectId,
      taskId,
      type: "planning",
      text: "Plan updated",
      // A progress "clear": the app refreshes the plan card, and the activity feed keeps no line.
      details: { stepPlan: true, jobId: `plan-${taskId}`, clear: true },
      ephemeral: true,
      status: "info",
    });
  }

  /**
   * "go on": the last plan rebuilt from the request it answered, with the steps that were done
   * then. Null when the last plan has nothing left to do.
   */
  private unfinishedPlan(row: typeof tasks.$inferSelect): { plan: RequestPlan; done: Set<string> } | null {
    const all = this.plans(row);
    // The last plan that was not itself only a "go on" of nothing.
    const last = all.at(-1);
    if (!last || last.steps.every((s) => s.status === "done" || s.status === "skipped")) return null;
    let text = row.prompt;
    // The request the plan answered: its message, or the first request of the task.
    for (const p of [...all].reverse()) {
      if (!p.messageId) break;
      const m = this.o.db.select().from(messages).where(eq(messages.id, p.messageId)).get();
      const content = m ? ((JSON.parse(m.content) as { content?: string }).content ?? "") : "";
      if (content && !isGoOn(content)) {
        text = content;
        break;
      }
    }
    const plan = buildPlan(text);
    const done = new Set(
      last.steps
        .filter((s) => s.status === "done" || s.status === "skipped")
        .map((s) => `${s.id}|${s.title}`),
    );
    return { plan, done };
  }

  /** Team modes: the Manager plans, the agents work through the task graph, reviewers sign off. */
  private async runTeam(
    row: typeof tasks.$inferSelect,
    project: typeof projects.$inferSelect,
    ws: Workspace,
    signal: AbortSignal,
    startNote = "",
  ): Promise<void> {
    const taskId = row.id;
    const mode = WorkModeSchema.parse(row.mode) as Exclude<WorkMode, "single">;
    const emit = (e: Omit<Parameters<EventBus["emit"]>[0], "agent" | "projectId" | "taskId">) =>
      this.o.bus.emit({ ...e, agent: agentTag("manager"), projectId: project.id, taskId });
    // The newest user message is the request; earlier ones stay in the blackboard and transcript.
    // Notes that became the next turn (nobody read them in time) are part of it.
    const lastUser = latestRequest(this.get(taskId).messages);
    this.o.indexer?.ensure(project.id);
    emit({ type: "planning", text: `Team mode "${mode}": ${row.title}`, status: "started" });
    // The owner's design references: one brief for every agent, also kept on the blackboard.
    const brief = [
      startNote && `Already done by Depo:\n${startNote}`,
      this.o.references?.brief(taskId) ?? "",
      this.attachedFiles(taskId),
    ]
      .filter(Boolean)
      .join("\n\n");
    if (brief) this.blackboard.write(project.id, "design-reference.md", brief, "engine", taskId);
    const asked = lastUser
      ? lastUser.fromNotes
        ? `${row.prompt}\n\n${lastUser.text}`
        : lastUser.text
      : row.prompt;
    const res = await this.team.run({
      taskId,
      projectId: project.id,
      projectName: project.name,
      // A turn made only of late notes (or a declined plan's reason) keeps the original request.
      text: brief ? `${asked}\n\n${brief}` : asked,
      mode,
      ws,
      signal,
      notes: this.inboxes.get(taskId),
    });
    if (signal.aborted) {
      await this.stopped(taskId, project.id, row.title, emit);
      return;
    }
    this.addMessage(taskId, { role: "assistant", content: res.finalText }, undefined, agentTag("manager"));
    this.o.db
      .update(tasks)
      .set({ summary: res.finalText.slice(0, 4000), updatedAt: new Date().toISOString() })
      .where(eq(tasks.id, taskId))
      .run();
    if (res.declined) {
      this.setStatus(taskId, "done");
      emit({ type: "handoff", text: "Plan declined: nothing was built", status: "cancelled" });
      return;
    }
    if (
      this.o.finishLine &&
      this.o.settings?.get("agent.finish_line") !== false &&
      computeChanges(project.rootPath, ws.root, ws.manifest).length > 0
    ) {
      const settings = this.o.projectSettings?.(project.id);
      const ctx: ToolContext = {
        root: ws.root,
        bus: this.o.bus,
        approvals: this.o.approvals,
        projectId: project.id,
        taskId,
        agent: agentTag("integration"),
        signal,
        env: venvEnv(ws.root),
        ...(settings ? { commandRules: { allow: settings.commandAllow, deny: settings.commandDeny } } : {}),
      };
      const r = await this.finish(ctx, { ...this.o.finishLine, projectName: project.name }, signal);
      // Problems are fixed, not only reported: the coder model works on them until the app runs.
      const extra =
        r.problems.length && !signal.aborted
          ? await this.fixAfterTeam(row, project, ws, signal, asked, r)
          : finishSummary(r);
      if (signal.aborted) {
        await this.stopped(taskId, project.id, row.title, emit);
        return;
      }
      if (extra) {
        this.addMessage(taskId, { role: "assistant", content: extra }, undefined, agentTag("manager"));
        this.o.db
          .update(tasks)
          .set({
            summary: `${res.finalText}\n\n${extra}`.slice(0, 4000),
            updatedAt: new Date().toISOString(),
          })
          .where(eq(tasks.id, taskId))
          .run();
      }
    }
    const cs = this.finishChanges(project.id, taskId, ws, row.title, emit, (c) => (c ? "review" : "done"));
    this.autoMemory?.afterTask({
      projectId: project.id,
      taskId,
      request: lastUser?.text ?? row.prompt,
      finalText: res.finalText,
      notes: this.blackboard.read(project.id, "decisions.md")?.content ?? "",
      root: ws.root,
      files: cs?.files ?? [],
    });
  }

  /** The private copy as each running task found it, for Stop. */
  private readonly runCopies = new Map<
    string,
    { ws: Workspace; fresh: boolean; savePoint: SavePoint | null }
  >();

  /**
   * The owner pressed Stop (or Depo closed): the task's running app stops, and unless the owner
   * keeps stopped work (`tasks.keep_stopped_work`), what this run wrote is removed from the private
   * copy, so the next run builds from the start instead of from half-done work.
   */
  private async stopped(
    taskId: string,
    projectId: string,
    title: string,
    emit: (e: Omit<Parameters<EventBus["emit"]>[0], "agent" | "projectId" | "taskId">) => unknown,
  ): Promise<void> {
    this.setStatus(taskId, "cancelled");
    const copy = this.runCopies.get(taskId);
    this.runCopies.delete(taskId);
    // The apps stop first, so nothing holds the copy's files open while they are put back.
    try {
      await this.o.onStopped?.(taskId, projectId);
    } catch (err) {
      this.log.warn("could not stop the task's apps", { taskId, err });
    }
    const keep = this.o.settings?.get("tasks.keep_stopped_work") === true;
    let undone: "removed" | "restored" | null = null;
    if (copy && !keep) {
      try {
        if (copy.fresh) {
          this.o.projects.discardWorkspace(copy.ws.dir);
          this.o.db.update(tasks).set({ workspacePath: null }).where(eq(tasks.id, taskId)).run();
          undone = "removed";
        } else if (copy.savePoint) {
          restoreSavePoint(copy.ws.root, copy.savePoint);
          undone = "restored";
        }
      } catch (err) {
        this.log.warn("could not clear the stopped run from the private copy", { taskId, err });
      }
    }
    emit({ type: "info", text: "Stopped by the user", details: { stopped: true }, status: "cancelled" });
    if (undone)
      emit({
        type: "info",
        text:
          undone === "removed"
            ? "Cleared the private copy: the next run starts from your project as it is"
            : "Took this run's work out of the private copy; the earlier work is kept",
        details: { copy: undone },
        status: "succeeded",
      });
    // Earlier turns' changes stay reviewable; a removed copy has nothing to review.
    if (copy && undone !== "removed")
      this.finishChanges(projectId, taskId, copy.ws, title, emit, () => "cancelled");
  }

  private finishChanges(
    projectId: string,
    taskId: string,
    ws: Workspace,
    title: string,
    emit: (e: Omit<Parameters<EventBus["emit"]>[0], "agent" | "projectId" | "taskId">) => unknown,
    statusFor: (cs: unknown) => TaskStatus,
  ) {
    let cs = this.o.projects.collectChanges(projectId, taskId, ws, title);
    // DEPO.md is brought up to date inside the private copy (so it is part of the diff the owner
    // reviews), only when the task changed something else.
    if (cs && this.o.settings?.get("depomd.auto") !== false) {
      try {
        recordInDepoMd(
          ws.root,
          this.projectName(projectId),
          this.depoEntry(taskId, title, statusFor(cs), cs),
        );
        cs = this.o.projects.collectChanges(projectId, taskId, ws, title) ?? cs;
      } catch (err) {
        this.log.warn("DEPO.md could not be updated", { taskId, err });
      }
    }
    // Review comments on the previous version: addressed, outdated, or moved to this one.
    this.reviews.onChangeSet(taskId, cs, this.latestReplies(taskId));
    // Set the final status before the handoff event, so a UI refreshing on that event sees it.
    this.setStatus(taskId, statusFor(cs));
    if (cs) {
      const add = cs.files.reduce((n, f) => n + f.additions, 0);
      const del = cs.files.reduce((n, f) => n + f.deletions, 0);
      emit({
        type: "handoff",
        text: `Changes ready for review: ${cs.files.length} file${cs.files.length === 1 ? "" : "s"} (+${add} −${del})`,
        details: { changeSetId: cs.id, files: cs.files.map((f) => f.path) },
        status: "succeeded",
      });
      // One honest verdict at review time, recorded as a decision (no model call).
      if (statusFor(cs) === "review") {
        const at = Promise.resolve(
          this.o.readiness?.atReview({ projectId, taskId, changeSetId: cs.id }),
        ).catch((err: unknown) => this.log.warn("readiness at review failed", { taskId, err }));
        this.afterReview.set(taskId, at);
        void at.finally(() => {
          if (this.afterReview.get(taskId) === at) this.afterReview.delete(taskId);
        });
      }
    } else {
      emit({ type: "handoff", text: "Finished with no file changes", status: "succeeded" });
    }
    return cs;
  }

  private projectName(projectId: string): string {
    return this.o.db.select().from(projects).where(eq(projects.id, projectId)).get()?.name ?? "Project";
  }

  /** What happened in this task, for DEPO.md: the request, the answer, the steps that passed and did not. */
  private depoEntry(
    taskId: string,
    title: string,
    outcome: TaskStatus,
    cs: { files: { path: string }[] },
  ): DepoEntry {
    const t = this.get(taskId);
    const plan = t.plans.at(-1);
    const steps = plan?.steps ?? [];
    return {
      at: new Date().toISOString(),
      title,
      request: latestRequest(t.messages)?.text ?? t.task.prompt,
      answer: t.task.summary ?? "",
      outcome,
      done: steps.filter((s) => s.status === "done").map((s) => s.title),
      blocked: steps
        .filter((s) => s.status === "blocked")
        .map((s) => ({ title: s.title, note: s.note ?? "not finished" })),
      pending: steps.filter((s) => s.status === "pending" || s.status === "running").map((s) => s.title),
      files: cs.files.map((f) => f.path).filter((f) => f !== "DEPO.md"),
    };
  }

  /** What the agents wrote since the newest request (they may say "Addressed: 1, 3"). */
  private latestReplies(taskId: string): string[] {
    const items = this.get(taskId).messages;
    let i = items.length - 1;
    const isRequest = (m: ChatItem | undefined) =>
      m?.role === "user" && (!m.steer || m.steer.state === "followup");
    while (i >= 0 && !isRequest(items[i])) i--;
    return items
      .slice(i + 1)
      .filter((m) => m.role === "assistant" && !m.isError)
      .map((m) => m.text);
  }

  // ---- memory, index and lessons ---------------------------------------------------------

  private systemPrompt(
    projectId: string,
    projectName: string,
    root: string,
    contextLength: number = DEFAULT_CONTEXT,
    request = "",
    small = false,
    steps = false,
  ): string {
    const budgets = promptBudgets(contextLength);
    const context: string[] = [];
    // The project's own memory file, read first in every task (like CLAUDE.md for Claude Code).
    const depo = depoMdForPrompt(root, budgets.memory + 1000).trim();
    if (depo)
      context.push(
        `# DEPO.md (this project's own notes: what it is, how to run it, what happened, what is next)\n${depo}\nKeep to its rules. Depo updates the status log, Next and Known issues when the task ends.`,
      );
    const memory = this.o.memory?.contextFor(projectId, budgets.memory).trim();
    if (memory) context.push(`# What you know about this project\n${memory}`);
    // The map describes the private copy as it is now (the index describes the project folder,
    // which misses a starting project written into the copy and earlier turns' work).
    const map = copyRepoMap(root, this.o.indexer?.repoMap(projectId, FULL_MAP) ?? "", budgets.repoMap).trim();
    if (map) {
      context.push(
        `# Files in your copy now (with their main symbols; use ${small ? "list_dir, read_file" : "repo_map, find_symbol"} and search for more)\n${map}`,
      );
    }
    // Static parts first, then the project, memory and repo map, then the task's playbook topics,
    // so runtimes can reuse the cached start of the prompt (see codingSystemPrompt).
    return codingSystemPrompt({
      projectName,
      root,
      contextLength,
      request,
      remember: !!this.o.memory,
      context,
      small,
      steps,
    });
  }

  private knowledge(projectId: string, root?: string): ToolContext["knowledge"] | undefined {
    const { indexer, memory } = this.o;
    if (!indexer && !memory) return undefined;
    return {
      repoMap: (prefix) =>
        root
          ? copyRepoMap(root, indexer?.repoMap(projectId, FULL_MAP, prefix) ?? "", 6000, prefix)
          : (indexer?.repoMap(projectId, 6000, prefix) ?? ""),
      findSymbols: (name) => indexer?.findSymbols(projectId, name) ?? [],
      search: (query, limit, signal) =>
        indexer?.search(projectId, query, limit, signal) ?? Promise.resolve([]),
      remember: (kind, text) => {
        if (!memory) throw new Error("Memory is not available here.");
        memory.add(projectId, kind, text, "agent");
      },
      ...(indexer
        ? { codeMap: (a: { path?: string; folder?: string }) => indexer.map.text(projectId, a) }
        : {}),
    };
  }

  /**
   * Lessons learned: when tests fail, show fixes that worked before for the same error; when
   * they pass again, store what changed in between as a new lesson.
   */
  private lessonTracker(projectId: string) {
    const memory = this.o.memory;
    let failure: string | null = null;
    const touched = new Set<string>();
    return {
      onCall: (name: string, args: Record<string, unknown>) => {
        if (failure && FILE_WRITERS.has(name) && typeof args.path === "string") touched.add(args.path);
      },
      onTest: (r: { passed: boolean; output: string }): string | undefined => {
        if (!memory) return undefined;
        if (!r.passed) {
          if (!failure) touched.clear();
          failure = r.output;
          const found = memory.findLessons(projectId, r.output);
          if (!found.length) return undefined;
          return `Lessons from earlier fixes of a similar error:\n${found.map((f) => `- ${f.text}`).join("\n")}`;
        }
        if (failure && touched.size > 0) {
          memory.recordLesson(
            projectId,
            failure,
            `fixed by changing ${[...touched].slice(0, 6).join(", ")}.`,
          );
        }
        failure = null;
        touched.clear();
        return undefined;
      },
    };
  }

  // ---- persistence -----------------------------------------------------------------------

  /** Every file the owner attached in this task, as the agents read them (team modes). */
  private attachedFiles(taskId: string): string {
    const files: StoredAttachment[] = [];
    for (const m of this.o.db.select().from(messages).where(eq(messages.taskId, taskId)).all()) {
      const c = JSON.parse(m.content) as { role?: string; attachments?: StoredAttachment[] };
      if (c.role === "user" && c.attachments) files.push(...c.attachments);
    }
    return attachmentsPrompt(files);
  }

  private loadHistory(taskId: string): ChatMessage[] {
    const out: ChatMessage[] = [];
    let withRefs = -1;
    for (const m of this.o.db
      .select()
      .from(messages)
      .where(eq(messages.taskId, taskId))
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .all()) {
      const {
        isError: _e,
        fromDepo: _d,
        steer,
        references,
        attachments,
        ...c
      } = JSON.parse(m.content) as ChatMessage & {
        isError?: boolean;
        fromDepo?: boolean;
        steer?: StoredNote["steer"];
        references?: string[];
        attachments?: StoredAttachment[];
      };
      // Attached files travel with the message that brought them, as marked untrusted data.
      if (attachments?.length && c.role === "user")
        (c as ChatMessage).content = `${c.content}\n\n${attachmentsPrompt(attachments)}`;
      // Steering notes: read ones as the agent saw them, ones that became a turn as plain
      // requests; queued and unread notes are not part of the conversation.
      if (steer?.state === "delivered") out.push({ role: "user", content: steerPrompt([c.content]) });
      else if (!steer || steer.state === "followup") {
        if (references?.length) withRefs = out.length;
        out.push(c as ChatMessage);
      }
    }
    // The design brief goes with the newest message that brought references. It is the same text
    // on every run, so the prompt prefix stays reusable.
    const brief = withRefs >= 0 ? (this.o.references?.brief(taskId) ?? "") : "";
    const target = out[withRefs];
    if (brief && target?.role === "user")
      out[withRefs] = { ...target, content: `${target.content}\n\n${brief}` };
    return out;
  }

  /** Strictly increasing timestamps, so messages written in the same millisecond keep their order. */
  private lastStamp = 0;
  private stamp(): string {
    let t = Date.now();
    if (t <= this.lastStamp) t = this.lastStamp + 1;
    this.lastStamp = t;
    return new Date(t).toISOString();
  }

  private addMessage(taskId: string, msg: ChatMessage, at?: string, agent?: string) {
    const now = this.stamp();
    this.o.db
      .insert(messages)
      .values({
        id: newId("msg"),
        taskId,
        role: msg.role,
        content: JSON.stringify(agent ? { ...msg, agent } : msg),
        createdAt: at ?? now,
        updatedAt: now,
      })
      .run();
  }

  private setStatus(taskId: string, status: TaskStatus) {
    this.o.db
      .update(tasks)
      .set({ status, updatedAt: new Date().toISOString() })
      .where(eq(tasks.id, taskId))
      .run();
  }

  private fail(taskId: string, projectId: string, message: string) {
    this.o.db
      .update(tasks)
      .set({ status: "failed", error: message, updatedAt: new Date().toISOString() })
      .where(eq(tasks.id, taskId))
      .run();
    this.addMessage(taskId, { role: "assistant", content: message, isError: true } as ChatMessage);
    this.o.bus.emit({
      agent: CODER_AGENT,
      projectId,
      taskId,
      type: "error",
      text: message,
      status: "failed",
    });
  }
}

/**
 * The newest request in a transcript: the last user message, joined with notes that were sent
 * right before it and became part of the same turn. Notes read during a run are not requests.
 */
export function latestRequest(items: ChatItem[]): { text: string; fromNotes: boolean } | null {
  const isRequest = (m: ChatItem) => m.role === "user" && (!m.steer || m.steer.state === "followup");
  let end = items.length - 1;
  while (end >= 0 && !isRequest(items[end] as ChatItem)) end--;
  if (end < 0) return null;
  let start = end;
  while (start > 0 && isRequest(items[start - 1] as ChatItem)) start--;
  const turn = items.slice(start, end + 1);
  return { text: turn.map((m) => m.text).join("\n\n"), fromNotes: turn.every((m) => !!m.steer) };
}

/** The task's request: the first message, plus the newest follow-up when there is one. */
type FixCheck = () => Promise<{ retry: string; stepUp?: boolean } | { append: string } | null>;

/**
 * Runs the agent loop, and when it ends out of steps, runs the app (`checkApp`): while that finds
 * problems fixing can still get past, the loop goes on with FIX_STEPS fresh steps and the report
 * open. `report` is the run report when the steps ran out and Depo stopped fixing (or all ran).
 */
export async function runUntilWorking(o: {
  params: LoopParams;
  checkApp: FixCheck | null;
  hasChanges: () => boolean;
  addMessage: (m: ChatMessage) => void;
  emit: LoopParams["emit"];
  signal: AbortSignal;
}): Promise<{ result: LoopResult; steps: number; report: string }> {
  let result = await runAgentLoop(o.params);
  let steps = result.steps;
  let report = "";
  while (o.checkApp && result.hitLimit && !o.signal.aborted && o.hasChanges()) {
    const next = await o.checkApp();
    if (o.signal.aborted) break;
    if (next && "retry" in next) {
      o.emit({
        type: "retrying",
        text: `The model used its ${steps} step${steps === 1 ? "" : "s"} and Depo found problems in the app, so it goes on fixing them with ${FIX_STEPS} more steps.`,
        status: "running",
      });
      o.params.history.push({ role: "user", content: next.retry });
      o.addMessage({ role: "user", content: next.retry });
      result = await runAgentLoop({
        ...o.params,
        maxSteps: FIX_STEPS,
        fixing: { report: next.retry, ...(next.stepUp ? { stepUp: true } : {}) },
      });
      steps += result.steps;
      continue;
    }
    report = next && "append" in next ? next.append : "";
    break;
  }
  return { result, steps, report };
}

function requestText(prompt: string, history: ChatMessage[]): string {
  const last = withoutAttachments([...history].reverse().find((m) => m.role === "user")?.content ?? "");
  return last && last !== prompt ? `${prompt}\n${last}` : prompt;
}

function toTask(r: typeof tasks.$inferSelect): Task {
  return TaskSchema.parse({
    id: r.id,
    projectId: r.projectId,
    title: r.title,
    prompt: r.prompt,
    status: r.status,
    mode: r.mode,
    model: r.model,
    summary: r.summary,
    error: r.error,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });
}

/**
 * A tool call's arguments as JSON the chat can show: an object, long strings clipped, nesting and
 * list lengths capped. Returns null for anything that is not an object (a call that failed to parse).
 */
export function clipArgs(value: unknown, maxString = 4000): Record<string, JsonValue> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const clip = (v: unknown, depth: number): JsonValue => {
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string") return v.length > maxString ? `${v.slice(0, maxString)}\n…` : v;
    if (depth >= 4) return null;
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => clip(x, depth + 1));
    if (typeof v === "object") {
      const out: Record<string, JsonValue> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 30))
        out[k] = clip(x, depth + 1);
      return out;
    }
    return null;
  };
  return clip(value, 0) as Record<string, JsonValue>;
}

export { compressHistory, isBadModelOutput } from "./loop";

/** What makes two new-task requests the same: project, text (spacing aside) and the same pictures and links. */
export function requestSignature(projectId: string, text: string, references: ReferenceInput[]): string {
  const h = createHash("sha256");
  h.update(projectId);
  h.update("\0");
  h.update(text.trim().replace(/\s+/g, " "));
  for (const r of references) {
    h.update("\0");
    if (r.kind === "image") h.update(createHash("sha256").update(r.data).digest("hex"));
    else h.update(r.url);
  }
  return h.digest("hex");
}
