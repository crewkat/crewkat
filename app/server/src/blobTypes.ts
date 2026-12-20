// Blob content-type safety (security audit 2026-12-19, F-03/F-26).
//
// Upload actions must never trust a caller-supplied contentType string:
// the claimed type is checked against a per-action allowlist AND the
// actual bytes are sniffed for their magic-byte family. A mismatch is
// rejected before anything reaches the blob store, so an HTML page can
// never be stored under (or later served as) a trusted type.
//
// The same module defines the serve-side allowlist used when restoring
// backups: any stored type outside SAFE_SERVE_CONTENT_TYPES is coerced
// to application/octet-stream, which browsers download instead of
// rendering. server.mjs applies the identical list when serving blobs.

/** Magic-byte families the sniffer can identify. */
export type BlobFamily = "jpeg" | "png" | "gif" | "webp" | "pdf" | "ebml" | "mp4" | "ogg" | "mp3" | "wav";

/** Identify a buffer's format family from its leading bytes. */
export function sniffBlobFamily(bytes: Uint8Array): BlobFamily | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "png";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "webp";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) return "wav";
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) return "pdf";
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "ebml";
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return "mp4";
  if (bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return "ogg";
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return "mp3";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 0x06) !== 0) return "mp3";
  return null;
}

/** Claimed/stored content type -> magic-byte family. */
export const CONTENT_TYPE_FAMILY: Record<string, BlobFamily> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "audio/webm": "ebml",
  "video/webm": "ebml",
  "audio/mp4": "mp4",
  "audio/x-m4a": "mp4",
  "video/mp4": "mp4",
  "video/quicktime": "mp4",
  "audio/ogg": "ogg",
  "video/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
};

/** Strip parameters ("audio/webm;codecs=opus" -> "audio/webm") and normalize case. */
export function normalizeContentType(raw: string): string {
  return String(raw ?? "").split(";")[0]!.trim().toLowerCase();
}

const MISMATCH_MESSAGE = "That file's contents don't match its file type. Please choose a different file.";

export interface ValidatedBlob {
  /** Canonical content type to store with the blob. */
  contentType: string;
  family: BlobFamily;
}

/**
 * Validate uploaded bytes against a caller-claimed type and the action's
 * allowlist. Returns the canonical type to store. Throws on a type that
 * is not allowed for the action, on unrecognized bytes, and on any
 * claimed/sniffed mismatch.
 */
export function validateUploadBytes(bytes: Uint8Array, claimedRaw: string, allowed: readonly string[]): ValidatedBlob {
  const claimed = normalizeContentType(claimedRaw);
  const canonical = allowed.map(normalizeContentType).find((type) => type === claimed);
  if (!canonical) throw new Error("That file type isn't supported here.");
  const expected = CONTENT_TYPE_FAMILY[canonical];
  const sniffed = sniffBlobFamily(bytes);
  if (!expected || !sniffed || sniffed !== expected) throw new Error(MISMATCH_MESSAGE);
  return { contentType: canonical, family: sniffed };
}

/**
 * Validate uploaded bytes for an action whose stored type is fixed
 * server-side (signatures are always PNG, scans always PDF, ...).
 * Throws when the bytes are not actually that format.
 */
export function assertBlobFamily(bytes: Uint8Array, contentType: string): void {
  const expected = CONTENT_TYPE_FAMILY[normalizeContentType(contentType)];
  if (!expected || sniffBlobFamily(bytes) !== expected) throw new Error(MISMATCH_MESSAGE);
}

/**
 * Detect the audio type of a voice recording from its bytes. Browsers
 * record via MediaRecorder as WebM (Chrome) or MP4/M4A (Safari); the
 * stored type must come from the bytes, never from a fixed label.
 */
export function detectVoiceContentType(bytes: Uint8Array): "audio/webm" | "audio/mp4" {
  const family = sniffBlobFamily(bytes);
  if (family === "ebml") return "audio/webm";
  if (family === "mp4") return "audio/mp4";
  throw new Error(MISMATCH_MESSAGE);
}

/** Per-action allowlists. */
export const IMAGE_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
export const PHOTO_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const JOB_FILE_CONTENT_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;
export const VOICE_CONTENT_TYPES = ["audio/webm", "audio/mp4", "audio/x-m4a", "audio/mpeg", "audio/ogg", "audio/wav", "audio/x-wav"] as const;
export const VIDEO_CONTENT_TYPES = ["video/webm", "video/mp4", "video/quicktime"] as const;

/**
 * Types that may be served from blob storage under their own name.
 * Anything else (text/html, image/svg+xml, text/plain, unknown) is
 * served as application/octet-stream. Mirrored in server.mjs serveBlob.
 */
export const SAFE_SERVE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif",
  "application/pdf",
  "audio/webm", "video/webm", "audio/mp4", "audio/x-m4a", "video/mp4", "video/quicktime",
  "audio/mpeg", "audio/ogg", "video/ogg", "audio/wav", "audio/x-wav",
]);

/** Coerce a stored/restored content type to one that is safe to serve. */
export function safeServeContentType(stored: string): string {
  const normalized = normalizeContentType(stored);
  return SAFE_SERVE_CONTENT_TYPES.has(normalized) ? normalized : "application/octet-stream";
}
