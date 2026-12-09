import type { Task } from "@depo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDrafts } from "@/store/composer";
import { useEngine } from "@/store/engine";
import { useUi } from "@/store/ui";

const calls: { method: string; params: unknown }[] = [];
vi.mock("@/lib/engine", () => ({
  call: (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "tasks.send") return Promise.resolve(task("queued"));
    if (method === "projects.settings.get") return Promise.resolve({ fullAccess: true });
    return Promise.reject(new Error(`unmocked ${method}`));
  },
}));

import { DEFAULT_FILE_TEXT, fileProblem, likelyCut, sizeLabel } from "@/lib/attachments";
import { MessageFiles } from "./Attachments";
import { Composer } from "./Composer";

function wrap(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const now = "2026-12-09T10:00:00.000Z";
const task = (status: Task["status"]): Task => ({
  id: "tsk_1",
  projectId: "prj_1",
  title: "Build the shop",
  prompt: "Build the shop",
  status,
  mode: "single",
  model: null,
  summary: null,
  error: null,
  createdAt: now,
  updatedAt: now,
});

const drop = (files: File[]) => {
  const frame = screen.getByLabelText("Message the coding agent").parentElement as HTMLElement;
  fireEvent.drop(frame, { dataTransfer: { files, types: ["Files"], getData: () => "" } });
};

beforeEach(() => {
  calls.length = 0;
  useDrafts.setState({ drafts: {} });
  useEngine.setState({ status: "open" });
  useUi.setState({ projectId: "prj_1", taskId: null });
});
afterEach(cleanup);

describe("attachment helpers", () => {
  it("says why a file cannot be attached", () => {
    expect(fileProblem({ name: "a.ts", size: 10 }, [])).toBeNull();
    expect(fileProblem({ name: "spec.pdf", size: 10 }, [])).toBeNull();
    expect(fileProblem({ name: "a.xlsx", size: 10 }, [])).toMatch(/not supported yet/);
    expect(fileProblem({ name: "a.txt", size: 0 }, [])).toMatch(/is empty/);
    expect(fileProblem({ name: "big.log", size: 11 * 1024 * 1024 }, [])).toMatch(/larger than 10 MB/);
    expect(sizeLabel(820)).toBe("820 B");
    expect(sizeLabel(14 * 1024)).toBe("14 KB");
    expect(likelyCut({ kind: "text", bytes: 100_000 })).toBe(true);
    expect(likelyCut({ kind: "pdf", bytes: 100_000 })).toBe(false);
  });
});

describe("files in the composer", () => {
  it("dropped files become chips that can be removed, and are sent as attachments", async () => {
    wrap(<Composer task={undefined} />);
    drop([
      new File(["export const a = 1;\n"], "math.ts", { type: "text/plain" }),
      new File(["# Notes"], "notes.md", { type: "text/markdown" }),
    ]);
    expect(await screen.findByRole("button", { name: "Remove math.ts" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Remove notes.md" })).toBeTruthy();
    expect(screen.getByText(/Nothing in them is run/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove notes.md" }));
    expect(screen.queryByRole("button", { name: "Remove notes.md" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls.some((c) => c.method === "tasks.send")).toBe(true));
    const sent = calls.find((c) => c.method === "tasks.send")?.params as {
      text: string;
      attachments: { name: string; data: string }[];
      references?: unknown;
    };
    expect(sent.text).toBe(DEFAULT_FILE_TEXT);
    expect(sent.references).toBeUndefined();
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0]?.name).toBe("math.ts");
    expect(atob(sent.attachments[0]?.data ?? "")).toBe("export const a = 1;\n");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove math.ts" })).toBeNull());
  });

  it("an unsupported file is refused with a clear message, the others still attach", async () => {
    wrap(<Composer task={undefined} />);
    drop([
      new File(["x"], "sheet.xlsx", { type: "application/vnd.ms-excel" }),
      new File(["a,b\n1,2"], "data.csv", { type: "text/csv" }),
    ]);
    expect(await screen.findByText(/"sheet.xlsx": this kind of file is not supported yet/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Remove data.csv" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove sheet.xlsx" })).toBeNull();
  });

  it("the attach menu offers files", async () => {
    wrap(<Composer task={task("review")} />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Attach" }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole("menuitem", { name: /Files/ })).toBeTruthy();
    expect(screen.getByLabelText("Choose files")).toBeTruthy();
  });

  it("while the agent works, notes cannot carry files", async () => {
    wrap(<Composer task={task("running")} />);
    drop([new File(["x"], "a.ts")]);
    expect(screen.queryByRole("button", { name: "Remove a.ts" })).toBeNull();
  });
});

describe("files under a sent message", () => {
  it("shows each file with its size and whether it was cut", () => {
    wrap(
      <MessageFiles
        items={[
          { name: "math.ts", kind: "text", bytes: 2048, chars: 2000, truncated: false },
          { name: "spec.pdf", kind: "pdf", bytes: 300_000, chars: 24_000, truncated: true },
        ]}
      />,
    );
    const list = screen.getByRole("list", { name: "Attached files" });
    expect(list.textContent).toContain("math.ts");
    expect(list.textContent).toContain("2 KB");
    expect(list.textContent).toContain("cut");
  });
});
