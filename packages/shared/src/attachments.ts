import { z } from "zod";

/**
 * File attachments: the owner attaches code, text, PDF or Word files to a message. The engine reads
 * them as text and gives the agents that text as untrusted data. Pictures are not attachments: they
 * stay design references (see references.ts).
 */

export const ATTACHMENT_MAX_FILES = 8;
/** Largest file accepted, in bytes before base64. */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Text kept from one file; the rest is cut with a notice (a 9B model has about 120k characters of room). */
export const ATTACHMENT_MAX_CHARS = 24_000;
/** Text kept from all files of one message together. */
export const ATTACHMENT_TOTAL_CHARS = 60_000;

/** Files read as plain text, by extension. */
export const ATTACHMENT_TEXT_EXTENSIONS = [
  "txt",
  "md",
  "markdown",
  "rst",
  "log",
  "csv",
  "tsv",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "ini",
  "env",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "svg",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "vue",
  "svelte",
  "astro",
  "py",
  "pyi",
  "rb",
  "php",
  "java",
  "kt",
  "kts",
  "scala",
  "go",
  "rs",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "swift",
  "m",
  "dart",
  "lua",
  "r",
  "pl",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "psm1",
  "bat",
  "cmd",
  "sql",
  "prisma",
  "graphql",
  "gql",
  "proto",
  "tf",
  "dockerfile",
  "gradle",
  "lock",
  "gitignore",
  "editorconfig",
] as const;
/** Documents turned into text by the engine. */
export const ATTACHMENT_DOC_EXTENSIONS = ["pdf", "docx"] as const;

export type AttachmentKind = "text" | "pdf" | "docx";

/** The extension of a file name, lower case ("Dockerfile" -> "dockerfile", ".env" -> "env"). */
export function attachmentExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return (dot >= 0 ? base.slice(dot + 1) : base).toLowerCase();
}

/** How Depo reads a file, or null when that kind of file is not supported yet. */
export function attachmentKind(name: string): AttachmentKind | null {
  const ext = attachmentExtension(name);
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  return (ATTACHMENT_TEXT_EXTENSIONS as readonly string[]).includes(ext) ? "text" : null;
}

/** What the composer sends with a message. */
export const AttachmentInputSchema = z
  .object({
    name: z.string().min(1).max(200),
    /** The file, base64 without a data: prefix. */
    data: z.string().max(Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 4),
  })
  .strict();
export type AttachmentInput = z.infer<typeof AttachmentInputSchema>;

export const AttachmentInputsSchema = z.array(AttachmentInputSchema).max(ATTACHMENT_MAX_FILES, {
  message: `At most ${ATTACHMENT_MAX_FILES} files per message.`,
});

/** One attached file as shown in the chat (the text itself goes to the agents only). */
export const AttachmentSchema = z.object({
  name: z.string(),
  kind: z.enum(["text", "pdf", "docx"]),
  /** Size of the file. */
  bytes: z.number().int().nonnegative(),
  /** Characters of text the agents get. */
  chars: z.number().int().nonnegative(),
  /** True when the text was cut to fit. */
  truncated: z.boolean(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;
