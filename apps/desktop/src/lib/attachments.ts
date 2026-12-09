import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_CHARS,
  ATTACHMENT_MAX_FILES,
  type AttachmentInput,
  type AttachmentKind,
  attachmentKind,
} from "@depo/shared";
import { base64Of } from "@/lib/references";

/**
 * Files attached in the composer (code, text, PDF, Word). The engine reads them as text and the
 * agents get that text as data; nothing in a file is run. Pictures are design references instead.
 */
export interface DraftFile {
  key: string;
  name: string;
  bytes: number;
  kind: AttachmentKind;
  input: AttachmentInput;
}

export const UNSUPPORTED_FILE =
  "this kind of file is not supported yet. Attach code or text files (.ts, .py, .md, .json, .csv, .txt and the like), PDF or Word (.docx) files.";

let seq = 0;

/** Why this file cannot be attached, or null. */
export function fileProblem(file: { name: string; size: number }, already: DraftFile[]): string | null {
  if (already.length >= ATTACHMENT_MAX_FILES)
    return `You can attach up to ${ATTACHMENT_MAX_FILES} files to one message.`;
  if (!attachmentKind(file.name)) return `"${file.name}": ${UNSUPPORTED_FILE}`;
  if (file.size > ATTACHMENT_MAX_BYTES)
    return `"${file.name}" is larger than ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB.`;
  if (file.size === 0) return `"${file.name}" is empty.`;
  return null;
}

/** A file from the picker or a drop, ready to send. Throws with the reason when it cannot go. */
export async function fileDraft(file: File, already: DraftFile[] = []): Promise<DraftFile> {
  const problem = fileProblem(file, already);
  if (problem) throw new Error(problem);
  const data = await base64Of(file);
  return {
    key: `file-${++seq}`,
    name: file.name,
    bytes: file.size,
    kind: attachmentKind(file.name) ?? "text",
    input: { name: file.name.slice(0, 200), data },
  };
}

/** "820 B", "14 KB", "2.3 MB". */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A text file this long is cut by the engine (roughly one byte a character). */
export function likelyCut(f: { kind: AttachmentKind; bytes: number }): boolean {
  return f.kind === "text" && f.bytes > ATTACHMENT_MAX_CHARS;
}

/** What to send when the owner attached files but wrote nothing. */
export const DEFAULT_FILE_TEXT = "Read the attached files.";
