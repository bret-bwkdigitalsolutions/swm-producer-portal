import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { createStorageClient, generateSignedDownloadUrl, getGcsObjectSize } from "@/lib/gcs";
import { derivedOutputBucket } from "./gcs-location";
import { isVideoWorker, mediaToolTimeoutMs } from "./processing-runtime";
import {
  TRANSISTOR_VIDEO_MAX_BYTES,
  TRANSISTOR_VIDEO_URL_TTL_MS,
  buildTransistorEncodeArgs,
  decideTransistorVideo,
  derivedTransistorVideoPath,
  formatBytes,
  transistorVideoRecord,
  videoBitrateKbpsForDuration,
  videoExtension,
  type TransistorVideoRecord,
} from "@/lib/platforms/transistor-video";

const execFileAsync = promisify(execFile);

export interface PrepareTransistorVideoInput {
  /** Producer upload. Null for a YouTube or Vimeo URL source. */
  gcsPath: string | null;
  bucket?: string;
  /** GCS FUSE path of the producer upload, when this process can see it. */
  fusePath: string | null;
  urlOnlySource: boolean;
  /**
   * Cloud Run can spend hours re-encoding. Railway's media timeout is 30
   * minutes and its disk cannot hold a second copy of a ~90 GB upload.
   */
  canEncode?: boolean;
  /** Called once we know a file will be signed or encoded, before that work. */
  onAttempt?: (info: { method: "passthrough" | "encode"; reason: string }) => Promise<void>;
  /**
   * When true, an encode is reported and not started. The caller publishes
   * the audio episode first. A multi-hour encode must not sit in front of
   * that publish: the job timeout would fail the audio episode.
   */
  deferEncode?: boolean;
}

export interface PreparedTransistorVideo {
  videoFileUrl?: string;
  record: TransistorVideoRecord;
  /** The file needs a re-encode that this call did not start. */
  encodeDeferred?: boolean;
}

export interface TransistorVideoFileDeps {
  objectSize: (gcsPath: string, bucket?: string) => Promise<number | null>;
  fuseSize: (fusePath: string) => Promise<number | null>;
  signUrl: (gcsPath: string, bucket?: string) => Promise<string>;
  probeDuration: (inputPath: string) => Promise<number | null>;
  encode: (inputPath: string, outputPath: string, videoBitrateKbps: number) => Promise<void>;
  uploadFile: (localPath: string, gcsPath: string, bucket: string) => Promise<void>;
  deleteObject: (gcsPath: string, bucket: string) => Promise<void>;
  outputBucket: () => string;
  makeTempOutput: () => Promise<{ file: string; cleanup: () => Promise<void> }>;
}

async function defaultFuseSize(fusePath: string): Promise<number | null> {
  try {
    const info = await stat(fusePath);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

async function defaultProbeDuration(inputPath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        inputPath,
      ],
      { timeout: mediaToolTimeoutMs(), maxBuffer: 1024 * 1024 }
    );
    const duration = Number(String(stdout).trim());
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  } catch (error) {
    console.warn("[transistor-video] ffprobe failed:", error);
    return null;
  }
}

async function defaultEncode(
  inputPath: string,
  outputPath: string,
  videoBitrateKbps: number
): Promise<void> {
  await execFileAsync(
    "ffmpeg",
    buildTransistorEncodeArgs(inputPath, outputPath, videoBitrateKbps),
    { timeout: mediaToolTimeoutMs(), maxBuffer: 10 * 1024 * 1024 }
  );
}

function defaultDeps(): TransistorVideoFileDeps {
  return {
    objectSize: (gcsPath, bucket) => getGcsObjectSize(gcsPath, bucket),
    fuseSize: defaultFuseSize,
    signUrl: (gcsPath, bucket) =>
      generateSignedDownloadUrl(gcsPath, TRANSISTOR_VIDEO_URL_TTL_MS, bucket),
    probeDuration: defaultProbeDuration,
    encode: defaultEncode,
    uploadFile: async (localPath, gcsPath, bucket) => {
      const storage = createStorageClient();
      await storage.bucket(bucket).upload(localPath, {
        destination: gcsPath,
        metadata: { contentType: "video/mp4" },
      });
    },
    deleteObject: async (gcsPath, bucket) => {
      const storage = createStorageClient();
      await storage.bucket(bucket).file(gcsPath).delete({ ignoreNotFound: true });
    },
    outputBucket: () => derivedOutputBucket(),
    makeTempOutput: async () => {
      const dir = await mkdtemp(join(tmpdir(), "swm-transistor-video-"));
      return {
        file: join(dir, "episode.mp4"),
        cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}),
      };
    },
  };
}

/**
 * Produce a URL Transistor can fetch as episode[video_url].
 *
 * An mp4 or mov already under 5 GB is signed in place. Anything larger, or
 * another container, is re-encoded from the FUSE mount when this process is
 * the Cloud Run worker. Failures come back as a record. They do not throw,
 * so the caller can still publish the audio episode.
 */
export async function prepareTransistorVideoFile(
  input: PrepareTransistorVideoInput,
  deps: TransistorVideoFileDeps = defaultDeps()
): Promise<PreparedTransistorVideo> {
  const canEncode = input.canEncode ?? isVideoWorker();
  let bytes: number | null = null;
  if (input.fusePath) {
    bytes = await deps.fuseSize(input.fusePath).catch(() => null);
  }
  if (bytes == null && input.gcsPath && !input.urlOnlySource) {
    try {
      bytes = await deps.objectSize(input.gcsPath, input.bucket);
    } catch (error) {
      console.warn("[transistor-video] Could not read object size:", error);
      bytes = null;
    }
  }

  const decision = decideTransistorVideo({
    urlOnlySource: input.urlOnlySource,
    hasVideoFile: Boolean(input.gcsPath) && !input.urlOnlySource,
    extension: input.gcsPath ? videoExtension(input.gcsPath) : "",
    bytes,
    canEncode,
    hasFusePath: Boolean(input.fusePath),
  });

  if (decision.kind === "skip") {
    return { record: transistorVideoRecord({ status: "skipped", reason: decision.reason, bytes: bytes ?? undefined }) };
  }
  if (decision.kind === "fail") {
    return { record: transistorVideoRecord({ status: "failed", reason: decision.reason }) };
  }
  if (decision.kind === "encode" && input.deferEncode) {
    return {
      encodeDeferred: true,
      record: transistorVideoRecord({
        status: "pending",
        reason: decision.reason,
        method: "encode",
        bytes: bytes ?? undefined,
        gcsPath: input.gcsPath ?? undefined,
      }),
    };
  }

  const sourcePath = input.gcsPath;
  if (!sourcePath) {
    return {
      record: transistorVideoRecord({
        status: "skipped",
        reason: "No producer video file is available, so this episode was sent as audio.",
      }),
    };
  }

  try {
    await input.onAttempt?.({ method: decision.kind, reason: decision.reason });
  } catch (error) {
    console.warn("[transistor-video] Could not record that video preparation started:", error);
  }

  if (decision.kind === "passthrough") {
    try {
      const videoFileUrl = await deps.signUrl(sourcePath, input.bucket);
      return {
        videoFileUrl,
        record: transistorVideoRecord({
          status: "ready",
          reason: decision.reason,
          method: "passthrough",
          bytes: bytes ?? undefined,
          gcsPath: sourcePath,
        }),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not sign the video URL";
      return {
        record: transistorVideoRecord({
          status: "failed",
          reason: `The video file was not sent: ${message}`,
          method: "passthrough",
          bytes: bytes ?? undefined,
          gcsPath: sourcePath,
        }),
      };
    }
  }

  if (!input.fusePath) {
    return {
      record: transistorVideoRecord({
        status: "skipped",
        reason: decision.reason,
        bytes: bytes ?? undefined,
      }),
    };
  }

  let outputBucket: string;
  try {
    outputBucket = deps.outputBucket();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Upload bucket is not configured";
    return {
      record: transistorVideoRecord({
        status: "failed",
        reason: `The video file was not sent: ${message}`,
        method: "encode",
      }),
    };
  }

  const encodedPath = derivedTransistorVideoPath(sourcePath);
  try {
    const existing = await deps.objectSize(encodedPath, outputBucket);
    if (existing != null && existing > 0 && existing <= TRANSISTOR_VIDEO_MAX_BYTES) {
      const videoFileUrl = await deps.signUrl(encodedPath, outputBucket);
      return {
        videoFileUrl,
        record: transistorVideoRecord({
          status: "ready",
          reason: `Reused the ${formatBytes(existing)} MP4 prepared for Transistor.`,
          method: "encode",
          bytes: existing,
          gcsPath: encodedPath,
        }),
      };
    }
  } catch (error) {
    console.warn("[transistor-video] Could not check for an existing encode:", error);
  }

  const temp = await deps.makeTempOutput();
  try {
    const duration = await deps.probeDuration(input.fusePath);
    const bitrate = duration == null ? null : videoBitrateKbpsForDuration(duration);
    if (bitrate == null) {
      return {
        record: transistorVideoRecord({
          status: "skipped",
          reason: duration == null
            ? "The video duration could not be read, so it was not re-encoded to fit Transistor's 5 GB API limit. Audio was still published."
            : `The episode is too long to re-encode under Transistor's 5 GB API limit (about ${Math.round(duration / 60)} minutes). Audio was still published.`,
          method: "encode",
          bytes: bytes ?? undefined,
        }),
      };
    }

    await deps.encode(input.fusePath, temp.file, bitrate);
    const encodedBytes = await deps.fuseSize(temp.file);
    if (encodedBytes == null || encodedBytes <= 0 || encodedBytes > TRANSISTOR_VIDEO_MAX_BYTES) {
      return {
        record: transistorVideoRecord({
          status: "skipped",
          reason: `Re-encoding did not produce an MP4 under 5 GB${encodedBytes != null ? ` (got ${formatBytes(encodedBytes)})` : ""}. Audio was still published.`,
          method: "encode",
          bytes: encodedBytes ?? undefined,
        }),
      };
    }

    await deps.uploadFile(temp.file, encodedPath, outputBucket);
    const videoFileUrl = await deps.signUrl(encodedPath, outputBucket);
    return {
      videoFileUrl,
      record: transistorVideoRecord({
        status: "ready",
        reason: `Re-encoded to a ${formatBytes(encodedBytes)} H.264 MP4 for Transistor.`,
        method: "encode",
        bytes: encodedBytes,
        gcsPath: encodedPath,
      }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Video re-encode failed";
    return {
      record: transistorVideoRecord({
        status: "failed",
        reason: `The video file was not sent: ${message}`,
        method: "encode",
        bytes: bytes ?? undefined,
      }),
    };
  } finally {
    await temp.cleanup();
  }
}
