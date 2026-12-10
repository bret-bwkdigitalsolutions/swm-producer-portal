/**
 * Decide whether a distribution job should hand Transistor a video file.
 *
 * Transistor's API (https://developers.transistor.fm/) says:
 * - episode[video_url] is the URL of a new video file (.mp4 or .mov), and
 *   requires a video-enabled plan. It is not a YouTube link.
 * - episode[youtube_url] is the YouTube URL embedded on sharing pages.
 * - authorize_upload accepts a local audio or video file up to 5 GB, or you
 *   may skip that step and pass a URL the service can fetch.
 * - Video is not available for private or unlisted podcasts.
 *
 * The portal keeps today's behavior (YouTube link in video_url, audio only)
 * until ShowMetadata.transistorVideoEnabled is turned on for that show.
 */

/** Transistor's API limit. The dashboard accepts 30 GB; this path uses the API. */
export const TRANSISTOR_VIDEO_MAX_BYTES = 5_000_000_000;

/**
 * Encode target. Stays under the 5 GB cap with container overhead, and the
 * output file has to fit on the Cloud Run worker: 16 GiB of memory, with a
 * memory-backed disk. The source video is read from the GCS FUSE mount and
 * is not copied locally (producer uploads can be ~90 GB).
 */
export const TRANSISTOR_VIDEO_TARGET_BYTES = 3_500_000_000;

/** GCS V4 signed URLs last at most 7 days. Leave a day for clock skew. */
export const TRANSISTOR_VIDEO_URL_TTL_MS = 6 * 24 * 60 * 60 * 1000;

const AUDIO_BITRATE_BPS = 160_000;
const MAX_VIDEO_BITRATE_BPS = 5_000_000;
const MIN_VIDEO_BITRATE_BPS = 400_000;

const PASSTHROUGH_EXTENSIONS = new Set([".mp4", ".mov"]);

const VIDEO_STATUSES = ["pending", "ready", "sent", "skipped", "failed"] as const;

export type TransistorVideoStatus = (typeof VIDEO_STATUSES)[number];

export interface TransistorVideoRecord {
  status: TransistorVideoStatus;
  reason: string;
  at: string;
  method?: "passthrough" | "encode";
  bytes?: number;
  gcsPath?: string;
}

export type TransistorVideoDecision =
  | { kind: "skip"; reason: string }
  | { kind: "fail"; reason: string }
  | { kind: "passthrough"; reason: string }
  | { kind: "encode"; reason: string };

const YOUTUBE_OR_VIMEO = /(?:youtube\.com|youtu\.be|vimeo\.com)/i;

export function videoExtension(objectPath: string): string {
  const base = objectPath.split("/").pop() ?? objectPath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

export function derivedTransistorVideoPath(gcsVideoPath: string): string {
  const slash = gcsVideoPath.lastIndexOf("/");
  const dot = gcsVideoPath.lastIndexOf(".");
  if (dot > slash) return `${gcsVideoPath.slice(0, dot)}.transistor.mp4`;
  return `${gcsVideoPath}.transistor.mp4`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes >= 1_000_000_000) {
    const gb = bytes / 1_000_000_000;
    return `${gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  }
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes)} B`;
}

/**
 * Video bitrate in kbps that keeps a CBR-ish H.264 + 160 kbps AAC file near
 * TRANSISTOR_VIDEO_TARGET_BYTES. Null when even the minimum bitrate would
 * pass the API limit.
 */
export function videoBitrateKbpsForDuration(durationSeconds: number): number | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  const minBytes = ((MIN_VIDEO_BITRATE_BPS + AUDIO_BITRATE_BPS) * durationSeconds) / 8;
  if (minBytes > TRANSISTOR_VIDEO_MAX_BYTES) return null;
  const targetBps =
    (TRANSISTOR_VIDEO_TARGET_BYTES * 8) / durationSeconds - AUDIO_BITRATE_BPS;
  const clamped = Math.min(
    MAX_VIDEO_BITRATE_BPS,
    Math.max(MIN_VIDEO_BITRATE_BPS, targetBps)
  );
  return Math.floor(clamped / 1000);
}

export function buildTransistorEncodeArgs(
  inputPath: string,
  outputPath: string,
  videoBitrateKbps: number
): string[] {
  const kbps = String(videoBitrateKbps);
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0",
    "-vf",
    "scale=w=1920:h=1080:force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-c:v",
    "libx264",
    "-profile:v",
    "high",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "veryfast",
    "-b:v",
    `${kbps}k`,
    "-maxrate",
    `${kbps}k`,
    "-bufsize",
    `${videoBitrateKbps * 2}k`,
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

export function decideTransistorVideo(input: {
  urlOnlySource: boolean;
  hasVideoFile: boolean;
  extension: string;
  bytes: number | null;
  canEncode: boolean;
  hasFusePath: boolean;
}): TransistorVideoDecision {
  if (input.urlOnlySource || !input.hasVideoFile) {
    return {
      kind: "skip",
      reason:
        "No producer video file is available. A YouTube or Vimeo link is stored as audio only, so this episode was sent as audio.",
    };
  }

  if (input.bytes == null) {
    return {
      kind: "fail",
      reason:
        "The video file size could not be read, so the file was not sent. Audio was still published.",
    };
  }

  if (input.bytes <= 0) {
    return {
      kind: "skip",
      reason: "The video file is empty, so it was not sent.",
    };
  }

  const extension = input.extension.toLowerCase();
  const fits = input.bytes <= TRANSISTOR_VIDEO_MAX_BYTES;
  const containerOk = PASSTHROUGH_EXTENSIONS.has(extension);

  if (fits && containerOk) {
    return {
      kind: "passthrough",
      reason: `The ${extension} file is ${formatBytes(input.bytes)}, under Transistor's 5 GB API limit.`,
    };
  }

  const why = !fits
    ? `The video is ${formatBytes(input.bytes)}, over Transistor's 5 GB API limit.`
    : `Transistor accepts an mp4 or mov file. This one is ${extension || "an unknown type"} (${formatBytes(input.bytes)}).`;

  if (!input.canEncode) {
    return {
      kind: "skip",
      reason:
        `${why} It was not re-encoded. Re-encoding runs on the Cloud Run video worker, which can read the file from its GCS mount. ` +
        "This job is not on that worker. A full copy is not made: producer uploads can be about 90 GB, which does not fit the worker disk or Railway's 30 minute limit. Audio was still published.",
    };
  }

  if (!input.hasFusePath) {
    return {
      kind: "skip",
      reason:
        `${why} It was not re-encoded because the file is not on this worker's GCS mount, and it is not copied onto the worker disk. Audio was still published.`,
    };
  }

  return {
    kind: "encode",
    reason: `${why} Re-encoding to an H.264 1080p AAC MP4 under 5 GB.`,
  };
}

export function episodeHasAttachedVideo(
  attributes:
    | {
        video_url?: string | null;
        hls_manifest_url?: string | null;
        video_processing?: boolean | null;
        processing_failure?: string | null;
      }
    | null
    | undefined
): boolean {
  if (!attributes) return false;
  if (typeof attributes.processing_failure === "string" && attributes.processing_failure.length > 0) {
    return false;
  }
  if (attributes.video_processing) return true;
  if (typeof attributes.hls_manifest_url === "string" && attributes.hls_manifest_url.length > 0) {
    return true;
  }
  const url = attributes.video_url;
  if (typeof url !== "string" || url.length === 0) return false;
  if (YOUTUBE_OR_VIMEO.test(url)) return false;
  return true;
}

export function readTransistorVideoRecord(metadata: unknown): TransistorVideoRecord | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const raw = (metadata as { transistorVideo?: unknown }).transistorVideo;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Partial<TransistorVideoRecord>;
  if (typeof record.status !== "string" || !VIDEO_STATUSES.includes(record.status as TransistorVideoStatus)) {
    return null;
  }
  if (typeof record.reason !== "string" || typeof record.at !== "string") return null;
  return {
    status: record.status as TransistorVideoStatus,
    reason: record.reason,
    at: record.at,
    ...(record.method === "passthrough" || record.method === "encode"
      ? { method: record.method }
      : {}),
    ...(typeof record.bytes === "number" ? { bytes: record.bytes } : {}),
    ...(typeof record.gcsPath === "string" ? { gcsPath: record.gcsPath } : {}),
  };
}

export function shouldRetryTransistorVideo(metadata: unknown): boolean {
  const status = readTransistorVideoRecord(metadata)?.status;
  return status === "failed" || status === "pending" || status === "ready";
}

export function transistorVideoStatusNote(metadata: unknown): string | null {
  const record = readTransistorVideoRecord(metadata);
  if (!record) return null;
  if (record.status === "sent") return record.reason;
  if (record.status === "skipped") return `Video was not sent. ${record.reason}`;
  if (record.status === "failed") {
    return `Video was not sent. ${record.reason} Retry sends the video to the same Transistor episode.`;
  }
  return `Video is not on Transistor yet. ${record.reason}`;
}

export function finalizeTransistorVideoRecord(
  record: TransistorVideoRecord,
  attachment: { ok: true } | { ok: false; error: string } | undefined,
  at: string
): TransistorVideoRecord {
  if (record.status === "skipped" || record.status === "failed") {
    return record;
  }
  if (attachment?.ok) {
    return {
      ...record,
      status: "sent",
      at,
      reason: "The video file was sent to this show's Transistor episode, along with the audio.",
    };
  }
  return {
    ...record,
    status: "failed",
    at,
    reason: attachment
      ? `The video file was not attached: ${attachment.error}`
      : "The video file was prepared but was not attached.",
  };
}

export function transistorVideoRecord(input: {
  status: TransistorVideoStatus;
  reason: string;
  at?: string;
  method?: "passthrough" | "encode";
  bytes?: number;
  gcsPath?: string;
}): TransistorVideoRecord {
  return {
    status: input.status,
    reason: input.reason,
    at: input.at ?? new Date().toISOString(),
    ...(input.method ? { method: input.method } : {}),
    ...(typeof input.bytes === "number" ? { bytes: input.bytes } : {}),
    ...(input.gcsPath ? { gcsPath: input.gcsPath } : {}),
  };
}
