import type { Attachment } from "@depo/shared";
import { ATTACHMENT_MAX_CHARS } from "@depo/shared";
import { FileText, X } from "lucide-react";
import { type DraftFile, likelyCut, sizeLabel } from "@/lib/attachments";

/** Files waiting in the composer, each with a remove button. */
export function FileChips({ files, onRemove }: { files: DraftFile[]; onRemove: (key: string) => void }) {
  if (!files.length) return null;
  return (
    <ul aria-label="Files to send" className="mb-1.5 flex flex-wrap gap-1.5">
      {files.map((f) => (
        <li
          key={f.key}
          className="flex h-10 max-w-60 items-center gap-2 rounded-lg border border-border bg-raised py-1 pr-1 pl-1"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
            <FileText className="size-4" aria-hidden />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-xs font-medium text-fg" title={f.name}>
              {f.name}
            </span>
            <span className="text-[10.5px] text-subtle">
              {sizeLabel(f.bytes)}
              {likelyCut(f) && ` · first ${ATTACHMENT_MAX_CHARS.toLocaleString("en-US")} characters`}
            </span>
          </span>
          <button
            type="button"
            onClick={() => onRemove(f.key)}
            aria-label={`Remove ${f.name}`}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Files that went with a sent message. */
export function MessageFiles({ items }: { items: Attachment[] }) {
  if (!items.length) return null;
  return (
    <ul aria-label="Attached files" className="mt-1.5 flex flex-wrap justify-end gap-1.5">
      {items.map((f, i) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: the same file can be attached twice
          key={`${f.name}-${i}`}
          className="flex items-center gap-1.5 rounded-md border border-border bg-raised px-2 py-1 text-[11.5px] text-muted"
          title={
            f.truncated
              ? `The agents read the first ${f.chars.toLocaleString("en-US")} characters of this file.`
              : `The agents read all ${f.chars.toLocaleString("en-US")} characters of this file.`
          }
        >
          <FileText className="size-3.5 shrink-0 text-accent" aria-hidden />
          <span className="max-w-48 truncate text-fg">{f.name}</span>
          <span>{sizeLabel(f.bytes)}</span>
          {f.truncated && <span className="text-warning">cut</span>}
        </li>
      ))}
    </ul>
  );
}
