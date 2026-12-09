import { CheckCircle2, Download, Loader2, XCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

export interface BulkItem {
  id: string;
  name: string;
  /** One line under the name: size, permissions… */
  detail?: ReactNode;
  /** Ticked when the dialog opens (large packs start unticked). */
  defaultOn: boolean;
  /** Megabytes, summed in the total when given. */
  sizeMb?: number;
}

export interface BulkResult {
  id: string;
  name: string;
  error: string | null;
}

/**
 * "Install all": one dialog that lists what will be installed (untick to leave out), shows the
 * total, then installs one after another with progress, keeps going when one fails and lists the
 * failures at the end.
 */
export function BulkInstall({
  label,
  title,
  description,
  items,
  install,
  onDone,
}: {
  label: string;
  title: string;
  description: ReactNode;
  items: BulkItem[];
  install: (id: string) => Promise<unknown>;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState<{ at: number; of: number; name: string } | null>(null);
  const [results, setResults] = useState<BulkResult[] | null>(null);

  const start = () => {
    setPicked(new Set(items.filter((i) => i.defaultOn).map((i) => i.id)));
    setResults(null);
    setOpen(true);
  };
  const chosen = items.filter((i) => picked.has(i.id));
  const totalMb = chosen.reduce((n, i) => n + (i.sizeMb ?? 0), 0);
  const hasSizes = items.some((i) => i.sizeMb !== undefined);

  const run = async () => {
    const out: BulkResult[] = [];
    for (const [n, item] of chosen.entries()) {
      setRunning({ at: n + 1, of: chosen.length, name: item.name });
      try {
        await install(item.id);
        out.push({ id: item.id, name: item.name, error: null });
      } catch (err) {
        out.push({ id: item.id, name: item.name, error: err instanceof Error ? err.message : String(err) });
      }
      onDone();
    }
    setRunning(null);
    setResults(out);
  };

  const failed = results?.filter((r) => r.error) ?? [];
  return (
    <>
      <Button size="sm" disabled={items.length === 0 || !!running} onClick={start}>
        {running ? <Loader2 className="animate-spin" aria-hidden /> : <Download aria-hidden />}
        {running ? `Installing ${running.at} of ${running.of}…` : `${label} (${items.length})`}
      </Button>
      <Modal
        open={open}
        onOpenChange={(v) => {
          if (!running) setOpen(v);
        }}
        title={title}
        description={description}
      >
        {results ? (
          <div className="flex flex-col gap-2 text-[13px]">
            <p className="text-fg">
              Installed {results.length - failed.length} of {results.length}.
            </p>
            {failed.length > 0 && (
              <ul aria-label="Failed installs" className="flex flex-col gap-1.5">
                {failed.map((f) => (
                  <li key={f.id} className="flex gap-2 text-xs">
                    <XCircle className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden />
                    <span>
                      <span className="font-medium text-fg">{f.name}:</span>{" "}
                      <span className="text-muted">{f.error}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex justify-end">
              <Button size="sm" onClick={() => setOpen(false)}>
                Close
              </Button>
            </div>
          </div>
        ) : running ? (
          <p role="status" className="flex items-center gap-2 text-[13px] text-fg">
            <Loader2 className="size-4 animate-spin text-accent" aria-hidden />
            Installing {running.at} of {running.of}: {running.name}
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto pr-1">
              {items.map((i) => (
                <li key={i.id}>
                  <label className="flex items-start gap-2 rounded-md px-1.5 py-1 hover:bg-hover">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={picked.has(i.id)}
                      onChange={(e) => {
                        const next = new Set(picked);
                        if (e.target.checked) next.add(i.id);
                        else next.delete(i.id);
                        setPicked(next);
                      }}
                    />
                    <span className="flex min-w-0 flex-col">
                      <span className="text-[13px] text-fg">{i.name}</span>
                      {i.detail && <span className="text-[11.5px] text-muted">{i.detail}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted">
                {chosen.length} selected
                {hasSizes ? ` · about ${totalMb.toLocaleString("en-US")} MB of documents` : ""}
              </span>
              <span className="flex-1" />
              <Button size="sm" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" disabled={chosen.length === 0} onClick={() => void run()}>
                <CheckCircle2 aria-hidden /> Install {chosen.length}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
