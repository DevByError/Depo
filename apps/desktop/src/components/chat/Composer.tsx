import { referenceHost, STEER_MAX_CHARS, type Task, type WorkMode } from "@depo/shared";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileText,
  Globe,
  ImagePlus,
  Loader2,
  Palette,
  Paperclip,
  Square,
  User,
  Users,
} from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { FileChips } from "@/components/chat/Attachments";
import { DraftChips } from "@/components/chat/References";
import { Kbd } from "@/components/ui/kbd";
import { Modal } from "@/components/ui/modal";
import { DEFAULT_FILE_TEXT, type DraftFile, fileDraft } from "@/lib/attachments";
import { cn } from "@/lib/cn";
import { call } from "@/lib/engine";
import {
  DEFAULT_REFERENCE_TEXT,
  type DraftReference,
  isPicture,
  limitReason,
  linkDraft,
  linksIn,
  normaliseLink,
  pictureDraft,
  releaseDraft,
} from "@/lib/references";
import { draftKey, draftOf, useComposer, useDrafts } from "@/store/composer";
import { useEngine } from "@/store/engine";
import { useUi } from "@/store/ui";

export const MODES: { id: WorkMode; label: string; description: string }[] = [
  {
    id: "single",
    label: "Single agent",
    description: "One coding agent makes the change and runs your tests.",
  },
  {
    id: "full",
    label: "Full system",
    description: "The whole team plans, designs, builds, tests and documents.",
  },
  {
    id: "backend",
    label: "Backend only",
    description: "Data model, API and server logic, then the full test suite.",
  },
  {
    id: "frontend",
    label: "Frontend only",
    description: "Design system and screens, then tests and a UX check.",
  },
  { id: "ai", label: "AI integration", description: "Adds a local AI feature and wires it into your app." },
  {
    id: "import",
    label: "Study project",
    description: "Learns how the project works and writes an overview.",
  },
  { id: "fix", label: "Fix / debug", description: "Reproduces the bug with a test, then fixes the cause." },
  {
    id: "refactor",
    label: "Refactor / upgrade",
    description: "Plans the change and checks the tests before and after.",
  },
  { id: "ask", label: "Ask / explain", description: "Answers a question about the code. Changes nothing." },
  { id: "business", label: "Business", description: "Writes a business brief with a roadmap and risks." },
];

/** About 8 lines of text, then the box scrolls. */
const MAX_TEXTAREA_PX = 172;

const isRunning = (s: Task["status"] | undefined) => s === "queued" || s === "running" || s === "waiting";

function ModePicker({ mode, onChange }: { mode: WorkMode; onChange: (m: WorkMode) => void }) {
  const current = MODES.find((m) => m.id === mode) ?? MODES[0];
  const Icon = mode === "single" ? User : Users;
  return (
    // Not modal: the rest of the window stays readable to screen readers while the small menu is open.
    <Menu.Root modal={false}>
      <Menu.Trigger
        aria-label={`Work mode: ${current?.label ?? ""}`}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-fg transition-colors hover:bg-hover data-[state=open]:bg-hover"
      >
        <Icon className="size-3.5" aria-hidden />
        {current?.label}
        <ChevronDown className="size-3 text-subtle" aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] w-80 overflow-y-auto rounded-lg border border-border bg-panel p-1 shadow-pop"
        >
          <Menu.Label className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-subtle">
            How should Depo work?
          </Menu.Label>
          <Menu.RadioGroup value={mode} onValueChange={(v) => onChange(v as WorkMode)}>
            {MODES.map((m, i) => (
              <div key={m.id}>
                {i === 1 && (
                  <>
                    <Menu.Separator className="my-1 h-px bg-border" />
                    <Menu.Label className="px-2 pt-1 pb-1 text-[11px] font-medium text-subtle">
                      With the team
                    </Menu.Label>
                  </>
                )}
                <Menu.RadioItem
                  value={m.id}
                  className="flex cursor-default items-start gap-2 rounded-md px-2 py-1.5 outline-none data-[highlighted]:bg-hover"
                >
                  <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
                    <Menu.ItemIndicator>
                      <Check className="size-3.5 text-accent" aria-hidden />
                    </Menu.ItemIndicator>
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="text-[13px] text-fg">{m.label}</span>
                    <span className="text-[11.5px] leading-snug text-muted">{m.description}</span>
                  </span>
                </Menu.RadioItem>
              </div>
            ))}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

function AttachMenu({
  onFile,
  onPicture,
  onLink,
}: {
  onFile: () => void;
  onPicture: () => void;
  onLink: () => void;
}) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        aria-label="Attach"
        title="Attach files, or a picture or website whose look you want"
        className="inline-flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg data-[state=open]:bg-hover"
      >
        <Paperclip className="size-3.5" aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 w-72 rounded-lg border border-border bg-panel p-1 shadow-pop"
        >
          <Menu.Item
            onSelect={onFile}
            className="flex cursor-default items-start gap-2 rounded-md px-2 py-1.5 outline-none data-[highlighted]:bg-hover"
          >
            <FileText className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
            <span className="flex flex-col">
              <span className="text-[13px] text-fg">Files…</span>
              <span className="text-[11.5px] leading-snug text-muted">
                Code, text, PDF or Word. The agents read them; nothing in them is run. You can also drop files
                here.
              </span>
            </span>
          </Menu.Item>
          <Menu.Separator className="my-1 h-px bg-border" />
          <Menu.Label className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-subtle">
            Copy the look of a design
          </Menu.Label>
          <Menu.Item
            onSelect={onPicture}
            className="flex cursor-default items-start gap-2 rounded-md px-2 py-1.5 outline-none data-[highlighted]:bg-hover"
          >
            <ImagePlus className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
            <span className="flex flex-col">
              <span className="text-[13px] text-fg">Picture…</span>
              <span className="text-[11.5px] leading-snug text-muted">
                A screenshot or mock-up. You can also paste or drop one here.
              </span>
            </span>
          </Menu.Item>
          <Menu.Item
            onSelect={onLink}
            className="flex cursor-default items-start gap-2 rounded-md px-2 py-1.5 outline-none data-[highlighted]:bg-hover"
          >
            <Globe className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
            <span className="flex flex-col">
              <span className="text-[13px] text-fg">Website link…</span>
              <span className="text-[11.5px] leading-snug text-muted">
                Depo opens only that page to read its colours and fonts.
              </span>
            </span>
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Tasks the owner allowed everything for (their follow-up messages carry the same "yes"). */
const allowedTasks = new Set<string>();

export function Composer({ task, onSent }: { task: Task | undefined; onSent?: () => void }) {
  const connected = useEngine((s) => s.status === "open");
  const projectId = useUi((s) => s.projectId);
  const setTaskId = useUi((s) => s.setTaskId);
  const qc = useQueryClient();
  // The draft belongs to this task (or to the new-task composer of this project): it stays when
  // the chat screen closes or another task opens, and never shows up in another task.
  const key = draftKey(projectId, task?.id);
  const draft = useDrafts((s) => draftOf(s.drafts, key));
  const updateDraft = useDrafts((s) => s.update);
  const { text, mode, refs: drafts } = draft;
  const files = draft.files ?? [];
  const setText = (v: string) => updateDraft(key, { text: v });
  const setMode = (m: WorkMode) => updateDraft(key, { mode: m });
  const keyRef = useRef(key);
  keyRef.current = key;
  const running = isRunning(task?.status);
  // While the task works, the composer adds a note the agents read at their next step.
  const steering = running && !!task;
  const team = !!task && task.mode !== "single";
  const [sentNote, setSentNote] = useState(false);
  const [askAllow, setAskAllow] = useState<{
    body: string;
    key: string;
    refs: DraftReference[];
    files: DraftFile[];
  } | null>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  // Design references waiting to be sent (pictures and links) are part of the draft.
  const setRefs = (k: string, list: DraftReference[]) => updateDraft(k, { refs: list });
  const [refError, setRefError] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkText, setLinkText] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const docRef = useRef<HTMLInputElement>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  // A switch to another task closes the link box and the last error, which were about this one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the draft's owner changes
  useEffect(() => {
    setRefError(null);
    setLinkOpen(false);
    setLinkText("");
  }, [key]);
  useEffect(() => {
    if (linkOpen) linkRef.current?.focus();
  }, [linkOpen]);
  // Text another screen left for the composer ("Change this" in Files): taken once, caret placed.
  const prefilled = useComposer((s) => s.pending);
  const caret = useRef<number | null>(null);
  useEffect(() => {
    if (!prefilled) return;
    const p = useComposer.getState().take();
    if (!p) return;
    caret.current = p.cursor;
    useDrafts.getState().update(keyRef.current, { text: p.text, ...(p.mode ? { mode: p.mode } : {}) });
  }, [prefilled]);

  // "Note sent" shows for a few seconds, then the usual hint comes back.
  useEffect(() => {
    if (!sentNote) return;
    const t = setTimeout(() => setSentNote(false), 4000);
    return () => clearTimeout(t);
  }, [sentNote]);

  // Grow with the text, up to about 8 lines.
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure again whenever the text changes
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "0px";
    const h = Math.min(el.scrollHeight, MAX_TEXTAREA_PX);
    el.style.height = `${Math.max(h, 24)}px`;
    el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_PX ? "auto" : "hidden";
    if (caret.current !== null) {
      el.focus();
      el.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  }, [text]);

  const send = useMutation({
    mutationFn: async ({
      body,
      refs,
      files: attached,
      allowAll,
    }: {
      body: string;
      key: string;
      refs: DraftReference[];
      files: DraftFile[];
      allowAll?: boolean;
    }): Promise<{ taskId: string; queued: boolean }> => {
      // A working task gets a steering note (it becomes a follow-up if the task just finished).
      if (task && steering) {
        const r = await call("tasks.steer", { taskId: task.id, text: body });
        return { taskId: r.taskId, queued: r.delivery === "queued" };
      }
      // Pictures make a big message and a busy PC answers slowly: wait longer than for a click.
      // A send that still fails is safe to repeat (the engine opens the working task instead).
      const t = await call(
        "tasks.send",
        {
          projectId: projectId ?? "",
          text: body,
          ...(task ? { taskId: task.id } : {}),
          ...(!task && mode !== "single" ? { mode } : {}),
          ...(refs.length ? { references: refs.map((d) => d.input) } : {}),
          ...(attached.length ? { attachments: attached.map((f) => f.input) } : {}),
          ...(allowAll || (task && allowedTasks.has(task.id)) ? { allowAll: true } : {}),
        },
        { timeoutMs: 60_000 },
      );
      if (allowAll) allowedTasks.add(t.id);
      return { taskId: t.id, queued: false };
    },
    onSuccess: (r, sent) => {
      // Only the draft that was sent is cleared (the owner may have opened another task since).
      for (const d of sent.refs) releaseDraft(d);
      useDrafts.getState().clear(sent.key);
      setRefError(null);
      setLinkOpen(false);
      setTaskId(r.taskId);
      setSentNote(r.queued);
      onSent?.();
      void qc.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
  const stop = useMutation({
    mutationFn: () => call("tasks.cancel", { id: task?.id ?? "" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["tasks"] }),
  });

  const typed = text.trim();
  // References can go with a new message or a follow-up, not with a note to a working agent.
  const canAttach = !steering && !!projectId && connected;
  const body =
    typed || (steering ? "" : drafts.length ? DEFAULT_REFERENCE_TEXT : files.length ? DEFAULT_FILE_TEXT : "");
  const tooLong = steering && body.length > STEER_MAX_CHARS;
  const canSend = connected && !!projectId && body.length > 0 && !tooLong && !send.isPending;
  const submit = async () => {
    if (!canSend) return;
    const refs = steering ? [] : drafts;
    const sentFiles = steering ? [] : files;
    // A new task starts with one question: may the agents run everything without asking again?
    if (!task && !steering) {
      const settings = await call("projects.settings.get", { id: projectId ?? "" }).catch(() => null);
      if (settings && settings.fullAccess === false) {
        setAskAllow({ body, key, refs, files: sentFiles });
        return;
      }
    }
    send.mutate({ body, key, refs, files: sentFiles });
  };
  const answerAllow = (choice: "task" | "project" | "ask") => {
    const pending = askAllow;
    if (!pending) return;
    setAskAllow(null);
    if (choice === "project")
      void call("projects.settings.set", { id: projectId ?? "", patch: { fullAccess: true } }).catch(
        () => undefined,
      );
    send.mutate({ ...pending, allowAll: choice !== "ask" });
  };

  const addPictures = async (files: File[]) => {
    if (!canAttach) {
      setRefError("Pictures can go with your next message, once the agents finish.");
      return;
    }
    setRefError(null);
    // Pictures load one by one: they go to the draft that was open when they were added.
    const k = key;
    let list = draftOf(useDrafts.getState().drafts, k).refs;
    for (const f of files) {
      const full = limitReason(list, "image");
      if (full) {
        setRefError(full);
        break;
      }
      try {
        const d = await pictureDraft(f);
        list = [...draftOf(useDrafts.getState().drafts, k).refs, d];
        setRefs(k, list);
      } catch (err) {
        setRefError(err instanceof Error ? err.message : String(err));
      }
    }
  };
  const addFiles = async (picked: File[]) => {
    if (!canAttach) {
      setRefError("Files can go with your next message, once the agents finish.");
      return;
    }
    setRefError(null);
    const k = key;
    const problems: string[] = [];
    for (const f of picked) {
      try {
        const now = draftOf(useDrafts.getState().drafts, k).files ?? [];
        const d = await fileDraft(f, now);
        updateDraft(k, { files: [...(draftOf(useDrafts.getState().drafts, k).files ?? []), d] });
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (problems.length) setRefError(problems.join(" "));
  };
  const removeFile = (fileKey: string) => {
    updateDraft(key, { files: files.filter((f) => f.key !== fileKey) });
    setRefError(null);
  };
  const addLink = (raw: string): boolean => {
    const url = normaliseLink(raw);
    if (!url) {
      setRefError("That does not look like a web address. Try something like https://example.com.");
      return false;
    }
    const list = draftOf(useDrafts.getState().drafts, key).refs;
    if (list.some((d) => d.input.kind === "link" && d.input.url === url)) return true;
    const full = limitReason(list, "link");
    if (full) {
      setRefError(full);
      return false;
    }
    setRefError(null);
    setRefs(key, [...list, linkDraft(url)]);
    return true;
  };
  const removeDraft = (refKey: string) => {
    const d = drafts.find((x) => x.key === refKey);
    if (d) releaseDraft(d);
    setRefs(
      key,
      drafts.filter((x) => x.key !== refKey),
    );
    setRefError(null);
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(e.clipboardData.files);
    if (!pasted.length) return;
    e.preventDefault();
    const pictures = pasted.filter(isPicture);
    if (pictures.length) void addPictures(pictures);
    const others = pasted.filter((f) => !isPicture(f));
    if (others.length) void addFiles(others);
  };
  const dropKinds = (e: DragEvent) => {
    const types = Array.from(e.dataTransfer.types);
    return types.includes("Files") || types.includes("text/uri-list");
  };
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!canAttach || !dropKinds(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDragging(true);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    if (!canAttach || !dropKinds(e)) return;
    e.preventDefault();
    // Pictures become design references; every other file is read as text for the agents.
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length) {
      const pictures = dropped.filter(isPicture);
      if (pictures.length) void addPictures(pictures);
      const others = dropped.filter((f) => !isPicture(f));
      if (others.length) void addFiles(others);
      return;
    }
    const uri = e.dataTransfer
      .getData("text/uri-list")
      .split(/\r?\n/)
      .find((l) => l && !l.startsWith("#"));
    if (uri) addLink(uri);
  };
  // A link typed in the message: offer to use it as a design reference.
  const linkSuggestion = canAttach
    ? linksIn(text).find(
        (u) => !drafts.some((d) => d.input.kind === "link" && d.input.url === normaliseLink(u)),
      )
    : undefined;
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };
  const note = !projectId
    ? "Open a project to start."
    : drafts.length && !steering
      ? "Depo reads the colours, fonts and layout of your reference, and the agents build with that look."
      : files.length && !steering
        ? "The agents read your files as data. Nothing in them is run, and long files are cut."
        : tooLong
          ? `Notes can be up to ${STEER_MAX_CHARS.toLocaleString()} characters. Shorten it, or send it once the work is done.`
          : sentNote
            ? "Note sent. It will be read at the next step."
            : steering
              ? team
                ? "The team is working. Add a note and the Manager and the agents at work read it at their next step."
                : "The agent is working. Add a note and it reads it at its next step."
              : task
                ? "A follow-up continues this task in the same private copy."
                : "Depo works in a private copy. You approve every change.";

  return (
    <div className="border-t border-border bg-panel px-6 pt-3 pb-3">
      <div className="mx-auto max-w-3xl">
        <label htmlFor="composer" className="sr-only">
          Message the coding agent
        </label>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: dropping is an extra; the attach menu does the same by keyboard */}
        <div
          onDragOver={onDragOver}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cn(
            "flex flex-col rounded-xl border border-border bg-bg px-2.5 pt-2 pb-1.5 transition-colors focus-within:border-accent focus-within:ring-1 focus-within:ring-accent",
            !projectId && "opacity-70",
            dragging && "border-accent bg-accent-soft ring-1 ring-accent",
          )}
        >
          <DraftChips drafts={drafts} onRemove={removeDraft} />
          <FileChips files={files} onRemove={removeFile} />
          <textarea
            ref={boxRef}
            id="composer"
            rows={1}
            value={text}
            disabled={!projectId || !connected}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            onPaste={onPaste}
            aria-describedby="composer-note composer-keys"
            placeholder={
              steering
                ? team
                  ? "Add a note for the team…"
                  : "Add a note for the agent…"
                : drafts.length
                  ? "Say what to build with this look, or just send"
                  : task
                    ? "Ask for a follow-up change…"
                    : "Describe the change, e.g. Add a /health endpoint"
            }
            className="field-in-frame w-full resize-none bg-transparent px-1 py-0.5 text-[13px] leading-5 text-fg outline-none placeholder:text-subtle"
          />
          {linkOpen && (
            <form
              aria-label="Add a website link"
              noValidate
              className="mt-1.5 flex items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (addLink(linkText)) {
                  setLinkText("");
                  setLinkOpen(false);
                  boxRef.current?.focus();
                }
              }}
            >
              <label htmlFor="composer-link" className="sr-only">
                Website link
              </label>
              <Globe className="size-3.5 shrink-0 text-subtle" aria-hidden />
              <input
                ref={linkRef}
                id="composer-link"
                type="text"
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                value={linkText}
                onChange={(e) => setLinkText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setLinkOpen(false);
                    boxRef.current?.focus();
                  }
                }}
                placeholder="https://example.com"
                className="h-7 min-w-0 flex-1 rounded-md border border-border bg-panel px-2 text-xs text-fg outline-none placeholder:text-subtle focus:border-accent"
              />
              <button
                type="submit"
                className="h-7 rounded-md bg-accent px-2.5 text-xs font-medium text-accent-fg hover:opacity-90"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => {
                  setLinkOpen(false);
                  boxRef.current?.focus();
                }}
                className="h-7 rounded-md px-2 text-xs text-muted hover:bg-hover hover:text-fg"
              >
                Cancel
              </button>
            </form>
          )}
          <div className="mt-1.5 flex items-center gap-2">
            {canAttach && (
              <>
                <AttachMenu
                  onFile={() => docRef.current?.click()}
                  onPicture={() => fileRef.current?.click()}
                  onLink={() => setLinkOpen(true)}
                />
                <input
                  ref={docRef}
                  type="file"
                  multiple
                  hidden
                  aria-label="Choose files"
                  onChange={(e) => {
                    const picked = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    const pictures = picked.filter(isPicture);
                    if (pictures.length) void addPictures(pictures);
                    const others = picked.filter((f) => !isPicture(f));
                    if (others.length) void addFiles(others);
                  }}
                />
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  hidden
                  aria-label="Choose pictures"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    void addPictures(files);
                  }}
                />
              </>
            )}
            {!task && <ModePicker mode={mode} onChange={setMode} />}
            {linkSuggestion && (
              <button
                type="button"
                onClick={() => addLink(linkSuggestion)}
                className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted hover:bg-hover hover:text-fg"
                title={`Depo opens ${linkSuggestion} once to read its colours, fonts and layout`}
              >
                <Palette className="size-3.5 shrink-0 text-accent" aria-hidden />
                <span className="truncate">Copy the look of {referenceHost(linkSuggestion)}</span>
              </button>
            )}
            <span className="flex-1" />
            {running && (
              <button
                type="button"
                onClick={() => stop.mutate()}
                disabled={stop.isPending}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-strong bg-raised px-2.5 text-xs font-medium text-fg transition-colors hover:bg-hover disabled:opacity-50"
              >
                {stop.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                ) : (
                  <Square className="size-3 fill-current text-danger" aria-hidden />
                )}
                Stop
              </button>
            )}
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!canSend}
              aria-label={steering ? "Send note" : "Send"}
              title={steering ? "Send note (Enter)" : undefined}
              className="flex size-8 items-center justify-center rounded-lg bg-accent text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {send.isPending ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <ArrowUp className="size-4" aria-hidden />
              )}
            </button>
          </div>
        </div>
        <div className="mt-1.5 flex items-start gap-3 px-1 text-[11px]">
          <p
            id="composer-note"
            className={cn(
              "min-w-0 flex-1",
              send.isError || tooLong || refError ? "text-danger" : sentNote ? "text-success" : "text-subtle",
            )}
          >
            {send.isError ? (send.error as Error).message : (refError ?? note)}
          </p>
          <p id="composer-keys" className="hidden shrink-0 text-subtle sm:block">
            <Kbd>Enter</Kbd> to send, <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> for a new line
          </p>
        </div>
        <Modal
          open={askAllow !== null}
          onOpenChange={(o) => !o && setAskAllow(null)}
          title="Let Depo work without asking?"
          description="Agents install packages, run builds and tests, and start servers. If you say yes, they do all of this without asking again. Blocked commands stay blocked, and nothing reaches your real files until you approve the changes in Diff Review."
        >
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => answerAllow("task")}
              className="rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-fg hover:opacity-90"
            >
              Yes, allow everything in this task
            </button>
            <button
              type="button"
              onClick={() => answerAllow("project")}
              className="rounded-lg border border-border px-3 py-2 text-sm text-fg hover:bg-hover"
            >
              Yes, and for every task in this project
            </button>
            <button
              type="button"
              onClick={() => answerAllow("ask")}
              className="rounded-lg px-3 py-2 text-sm text-muted hover:bg-hover"
            >
              No, ask me each time
            </button>
          </div>
        </Modal>
        <p className="sr-only" role="status" aria-live="polite">
          {sentNote ? "Note sent. It will be read at the next step." : ""}
        </p>
      </div>
    </div>
  );
}
