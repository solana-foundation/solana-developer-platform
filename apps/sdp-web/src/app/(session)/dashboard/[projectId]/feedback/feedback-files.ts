import { z } from "zod";
import { SENTRY_ENVELOPE_OVERHEAD_BYTES, SENTRY_TUNNEL_MAX_BYTES } from "@/lib/sentry-tunnel";

export const FEEDBACK_CATEGORIES = ["problem", "idea", "question"] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

/** The API's limit on the message (`FEEDBACK_MESSAGE_MAX_LENGTH` in sdp-api). */
export const FEEDBACK_MESSAGE_MAX_LENGTH = 5000;

export const FEEDBACK_FILE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
] as const;
const FEEDBACK_FILE_TYPE_SET: ReadonlySet<string> = new Set(FEEDBACK_FILE_TYPES);
/**
 * The most the attached files may hold together: what fits in one envelope
 * through the Sentry tunnel beside the report itself (9 MiB).
 */
export const FEEDBACK_FILES_MAX_BYTES = SENTRY_TUNNEL_MAX_BYTES - SENTRY_ENVELOPE_OVERHEAD_BYTES;
export const FEEDBACK_FILES_MAX = 5;

export interface AttachedFile {
  key: string;
  file: File;
}

/** The category a segmented-control value names, or none for anything else. */
export function feedbackCategoryOf(value: string): FeedbackCategory | "" {
  return FEEDBACK_CATEGORIES.find((category) => category === value) ?? "";
}

/** Why a picked file was left out, naming it where the message does. */
const FILE_REFUSAL_SCHEMA = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("type"), name: z.string() }),
  z.object({ reason: z.literal("size"), name: z.string() }),
  z.object({ reason: z.literal("count") }),
]);
export type FileRefusal = z.infer<typeof FILE_REFUSAL_SCHEMA>;

/**
 * Adds the picked files the screen takes, in order, and reports the last one it left out: not a
 * picture or a PDF, past 9 MB with the files before it, or past the fifth file.
 */
export function addFeedbackFiles(
  attached: readonly AttachedFile[],
  picked: readonly File[]
): { files: AttachedFile[]; refusal: FileRefusal | null } {
  const files = [...attached];
  let total = files.reduce((sum, entry) => sum + entry.file.size, 0);
  let refusal: FileRefusal | null = null;
  for (const file of picked) {
    if (!FEEDBACK_FILE_TYPE_SET.has(file.type)) {
      refusal = { reason: "type", name: file.name };
    } else {
      // The same file picked twice is kept once: its key names it, and a list keys by it.
      const key = `${file.name}-${file.size}-${file.lastModified}`;
      if (files.some((entry) => entry.key === key)) continue;
      if (total + file.size > FEEDBACK_FILES_MAX_BYTES) {
        refusal = { reason: "size", name: file.name };
      } else if (files.length >= FEEDBACK_FILES_MAX) {
        refusal = { reason: "count" };
      } else {
        files.push({ key, file });
        total += file.size;
      }
    }
  }
  return { files, refusal };
}

const FEEDBACK_FROM_MAX_LENGTH = 1024;

/** A `from` value the screen takes: a path on the dashboard itself, never another site. */
const FEEDBACK_FROM_SCHEMA = z
  .string()
  .max(FEEDBACK_FROM_MAX_LENGTH)
  .startsWith("/dashboard/")
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  .refine((value) => !/[\\\u0000-\u001f\u007f]/.test(value) && !value.includes("//"));

/**
 * The dashboard page a `from` value names, or none: only a path on the dashboard itself, so the
 * value can never point the email at another site.
 */
export function feedbackFromPath(value: unknown): string | null {
  const parsed = FEEDBACK_FROM_SCHEMA.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function feedbackFileSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
