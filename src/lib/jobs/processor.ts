import { db } from "@/lib/db";
import type { DistributionJobPlatform } from "@prisma/client";
import { generateAiSuggestions } from "./ai-processor";
import { derivedGcsAudioPath, extractAudio } from "./audio-extractor";
import { transcribeAudio, formatTranscriptForAI, formatTranscriptForDisplay, formatTranscriptAsVtt } from "@/lib/transcription";
import { uploadToYouTube, addToPlaylist, setThumbnail } from "@/lib/platforms/youtube";
import {
  attachTransistorEpisodeVideo,
  setTransistorEpisodeWebsite,
  uploadToTransistor,
} from "@/lib/platforms/transistor";
import {
  finalizeTransistorVideoRecord,
  shouldRetryTransistorVideo,
  transistorVideoRecord,
  type TransistorVideoRecord,
} from "@/lib/platforms/transistor-video";
import { prepareTransistorVideoFile } from "@/lib/jobs/transistor-video-file";
import { publishToWordPress } from "@/lib/platforms/wordpress";
import { publishOgEpisode } from "@/lib/platforms/wordpress-og";
import { isOgDistribution } from "@/lib/og-episode";
import { parseOgVimeoUrl } from "@/lib/vimeo-url";
import { liveStreamReplacementNote } from "@/lib/live-stream-note";
import { sendDistributionErrorNotification, sendVerificationFailureNotification } from "@/lib/notifications";
import { runVerificationTier, type TierResult } from "./verify-distribution";
import { mergeJobMetadata } from "./job-metadata";
import { resolvePlatformId } from "@/lib/analytics/credentials";
import { gcsObjectExists, generateSignedDownloadUrl, uploadBuffer } from "@/lib/gcs";
import { extractYoutubeVideoId } from "@/lib/youtube-url";
import { reusedLiveYoutubeUrl } from "./live-youtube-reuse";
import { toAirDate } from "@/lib/wordpress/live-candidate";
import { findEpisodeByTitleOrSlug } from "@/lib/wordpress/client";
import { downloadVideoToGcs, downloadFullVideoToGcs } from "./video-downloader";
import { downloadGcsObjectToFile } from "./gcs-download";
import {
  audioBucketHint,
  bucketHint,
  locateProducerVideo,
  recordedDerivedBucket,
} from "./gcs-location";
import { formatDuration, isVideoWorker, jobTimeoutMs } from "./processing-runtime";
import { startWorkerHeartbeat } from "./worker-heartbeat";
import { createWriteStream } from "node:fs";
import { unlink, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";

/**
 * Refresh the worker heartbeat while a multi-gigabyte upload is in flight.
 * The interval in startWorkerHeartbeat covers gaps between chunks; this
 * also records how far the upload got. Throttled so a fast link does not
 * open a metadata transaction per chunk.
 */
function createUploadHeartbeat(jobId: string) {
  let last = 0;
  return async (patch: Record<string, unknown>) => {
    const now = Date.now();
    if (last !== 0 && now - last < 30_000) return;
    last = now;
    await mergeJobMetadata(jobId, {
      workerHeartbeat: new Date().toISOString(),
      ...patch,
    }).catch((error) => {
      console.error("[processor] upload heartbeat failed:", error);
    });
  };
}

export interface ProcessingResult {
  jobId: string;
  status: "completed" | "awaiting_review" | "failed";
  platformResults: {
    platform: string;
    status: "completed" | "failed";
    error?: string;
  }[];
}

/**
 * The stored mp3 is not in the video's bucket. A recorded audio bucket wins.
 * Otherwise, when a regional bucket is configured, look there first and then
 * on the legacy bucket so an mp3 written before this change is still reused.
 * With a single bucket, this stays a one-argument exists check.
 */
async function extractedAudioExists(
  objectPath: string,
  metadata: Record<string, unknown>
): Promise<boolean> {
  const hinted = audioBucketHint(metadata);
  if (hinted) return gcsObjectExists(objectPath, hinted);
  const upload = process.env.GCS_UPLOAD_BUCKET_NAME?.trim();
  const legacy = process.env.GCS_BUCKET_NAME?.trim();
  if (upload && legacy && upload !== legacy) {
    if (await gcsObjectExists(objectPath, upload)) return true;
    return gcsObjectExists(objectPath, legacy);
  }
  return gcsObjectExists(objectPath);
}

/**
 * Process a specific distribution job by ID.
 * Uploads to platforms in dependency order:
 *   1. YouTube (first — WordPress needs the video URL)
 *   2. Transistor (parallel-safe, uses extracted audio)
 *   3. WordPress (last — needs YouTube URL for embed)
 */
export async function processJob(jobId: string): Promise<ProcessingResult> {
  const job = await db.distributionJob.findUnique({
    where: { id: jobId },
    include: {
      platforms: true,
    },
  });

  if (!job) {
    throw new Error(`Job ${jobId} not found.`);
  }

  // Mark as processing
  await db.distributionJob.update({
    where: { id: jobId },
    data: { status: "processing" },
  });

  // Wrap the actual work in a timeout so hangs don't leave the job stuck
  // in "processing". Railway stays at 30 minutes. The Cloud Run worker
  // raises this to 23 hours; the platform task timeout is the backstop,
  // and the timer is cleared so a finished worker can exit.
  const timeoutMs = jobTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Cloud Run already heartbeats from the video worker. Railway does not,
  // and a long ffmpeg run would otherwise look stale to the watchdog.
  let stopHeartbeat: (() => void) | undefined;
  try {
    if (!isVideoWorker()) stopHeartbeat = startWorkerHeartbeat(jobId);
    return await Promise.race([
      processJobInner(job),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Job timed out after ${formatDuration(timeoutMs)}`)),
          timeoutMs
        );
      }),
    ]);
  } catch (error) {
    const errMsg =
      error instanceof Error ? error.message : "Processing failed unexpectedly";
    console.error(`[processor] Job ${jobId} failed with timeout or error: ${errMsg}`);

    // Mark any in-progress platforms as failed
    for (const platform of job.platforms) {
      if (platform.status !== "completed" && platform.status !== "failed") {
        await db.distributionJobPlatform.update({
          where: { id: platform.id },
          data: { status: "failed", error: errMsg },
        }).catch(() => {}); // best-effort
      }
    }

    await db.distributionJob.update({
      where: { id: jobId },
      data: { status: "failed" },
    }).catch(() => {}); // best-effort

    // Send error notification
    try {
      const user = await db.user.findUnique({
        where: { id: job.userId },
        select: { name: true },
      });

      let showName = `Show #${job.wpShowId}`;
      try {
        const { getShow } = await import("@/lib/wordpress/client");
        const show = await getShow(job.wpShowId);
        showName = show.title.rendered;
      } catch {
        // Fall back to ID
      }

      const baseUrl = process.env.NEXTAUTH_URL ?? "http://localhost:3000";
      await sendDistributionErrorNotification({
        jobTitle: job.title,
        showName,
        producerName: user?.name ?? "Unknown",
        failures: [{ platform: "system", error: errMsg }],
        jobUrl: `${baseUrl}/dashboard/distribute/${job.id}`,
      });
    } catch {
      // Don't let notification failure mask the real error
    }

    return {
      jobId: job.id,
      status: "failed",
      platformResults: job.platforms.map((p) => ({
        platform: p.platform,
        status: "failed" as const,
        error: errMsg,
      })),
    };
  } finally {
    if (timer) clearTimeout(timer);
    stopHeartbeat?.();
  }
}

async function processJobInner(
  job: Awaited<ReturnType<typeof db.distributionJob.findUnique>> & { platforms: DistributionJobPlatform[] }
): Promise<ProcessingResult> {

  console.log(
    `[processor] Processing job ${job.id}: "${job.title}" (${job.platforms.length} platforms)`
  );

  const metadata = job.metadata as Record<string, unknown>;
  const beatUpload = createUploadHeartbeat(job.id);
  const platformResults: ProcessingResult["platformResults"] = [];

  // `existingYoutubeUrl` is the "Recorded live on YouTube" source and skips
  // a new upload. A separate live URL only names the post to replace, unless
  // the job has no producer file and no Vimeo source — then that live video
  // is the one to embed.
  let existingYoutubeUrl = metadata.existingYoutubeUrl as string | undefined;
  const existingVimeoUrl = metadata.existingVimeoUrl as string | undefined;
  if (!existingYoutubeUrl) {
    const reusedLiveUrl = reusedLiveYoutubeUrl(metadata, job.gcsPath);
    if (reusedLiveUrl) {
      existingYoutubeUrl = reusedLiveUrl;
      console.log(
        `[processor] Reusing live YouTube video (no producer upload): ${reusedLiveUrl}`
      );
    }
  }
  // A URL-sourced job (YouTube or Vimeo) yields audio only — no uploadable
  // video — so YouTube distribution is skipped for these (see guard below).
  const sourceUrl = existingVimeoUrl ?? existingYoutubeUrl;
  const isPremium = job.isPremium ?? false;
  const ogEpisode = isOgDistribution(metadata);

  // For URL-sourced episodes: download audio to GCS. This gives us an mp3
  // directly — no need for the extractAudio step.
  let effectiveGcsPath: string | null = job.gcsPath;
  // On retry, gcsPath is already set from the first run. If this is a URL
  // source, that file is already an mp3 — skip extractAudio.
  let youtubeAudioPath: string | null =
    sourceUrl && effectiveGcsPath ? effectiveGcsPath : null;
  if (sourceUrl && !effectiveGcsPath) {
    console.log(`[processor] URL-sourced episode — downloading audio from ${sourceUrl}`);
    const downloadedPath = await downloadVideoToGcs(sourceUrl, job.id);
    await db.distributionJob.update({
      where: { id: job.id },
      data: { gcsPath: downloadedPath },
    });
    effectiveGcsPath = downloadedPath;
    youtubeAudioPath = downloadedPath; // Already audio — skip extractAudio later
    const writtenBucket =
      process.env.GCS_UPLOAD_BUCKET_NAME?.trim() || process.env.GCS_BUCKET_NAME;
    if (writtenBucket) {
      metadata.gcsBucket = writtenBucket;
      await mergeJobMetadata(job.id, { gcsBucket: writtenBucket }).catch((error) => {
        console.error("[processor] Could not record GCS bucket:", error);
      });
    }
    console.log(`[processor] Source audio downloaded to GCS: ${downloadedPath}`);
  }

  // Empty unless a regional bucket or a FUSE mount is configured. The Railway
  // path leaves both unset and keeps the single local download below.
  const located = effectiveGcsPath
    ? await locateProducerVideo(effectiveGcsPath, bucketHint(metadata))
    : { fusePath: null as string | null, bucket: undefined as string | undefined };

  // Look up show hosts for Transistor author field
  const showMeta = await db.showMetadata.findUnique({
    where: { wpShowId: job.wpShowId },
  });
  const showHosts = showMeta?.hosts ?? undefined;

  // Extract audio if needed (for Transistor — skip if already completed).
  // URL sources already point gcsPath at an mp3. The AI analyze step stores
  // the extracted mp3 on metadata.gcsAudioPath; reuse it instead of reading
  // the video again. A retry does the same after we record the path below.
  let gcsAudioPath: string | null = youtubeAudioPath;
  const transistorNeedsWork =
    !ogEpisode &&
    job.platforms.some(
      (p) => p.platform === "transistor" && p.status !== "completed"
    );
  const storedAudioPath =
    typeof metadata.gcsAudioPath === "string" ? metadata.gcsAudioPath : "";
  if (
    transistorNeedsWork &&
    !gcsAudioPath &&
    !sourceUrl &&
    effectiveGcsPath &&
    storedAudioPath
  ) {
    const derivedAudio = derivedGcsAudioPath(effectiveGcsPath);
    if (storedAudioPath !== derivedAudio) {
      console.warn(
        `[processor] Ignoring stored audio ${storedAudioPath}; it does not match ${derivedAudio}`
      );
    } else {
      try {
        const audioExists = await extractedAudioExists(storedAudioPath, metadata);
        if (audioExists) {
          gcsAudioPath = storedAudioPath;
          console.log(
            `[processor] Reusing extracted audio already in GCS: ${storedAudioPath}`
          );
        } else {
          console.log(
            `[processor] Stored audio missing in GCS, extracting again: ${storedAudioPath}`
          );
        }
      } catch (error) {
        console.warn(
          "[processor] Could not confirm stored audio; extracting again:",
          error
        );
      }
    }
  }
  const youtubeNeedsWork =
    !ogEpisode &&
    job.platforms.some(
      (p) => p.platform === "youtube" && p.status !== "completed"
    );
  // Local copy of a producer-uploaded video. Owned here and removed in the
  // finally below (success, platform failure, and unexpected throw).
  let tempVideoPath: string | null = null;
  let tempVideoDir: string | null = null;
  let sharedDownloadError: Error | null = null;

  const releaseTempVideo = async () => {
    const dir = tempVideoDir;
    tempVideoPath = null;
    tempVideoDir = null;
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  const needsExtractedAudio =
    transistorNeedsWork && !!effectiveGcsPath && !gcsAudioPath;
  // Normal uploads only. URL-sourced jobs have no producer video in GCS
  // (a Vimeo source downloads its own file further down).
  const needsUploadedVideo =
    youtubeNeedsWork && !!effectiveGcsPath && !sourceUrl;

  // Reassigned after transcription. Declared out here so phases after the
  // temp-file finally (thumbnail fallback, Transistor, WordPress) can see it.
  let updatedMetadata: Record<string, unknown> = metadata;
  let transcript: string | null = null;
  let ogUpload: { videoId: string; mediaUrl: string } | null = null;
  let ogUploadError: string | null = null;
  let youtubeUrl: string | null = existingYoutubeUrl ?? null;
  let youtubeVideoId: string | null = youtubeUrl
    ? extractYoutubeVideoId(youtubeUrl)
    : null;

  // The job timeout reads these in-memory rows, not a fresh database read.
  // A platform left as "queued" here is marked failed even after its row
  // was saved as completed.
  const sealPlatformCompleted = (platform: { status: string }) => {
    platform.status = "completed";
  };

  // The video file must outlive audio extraction so the YouTube upload can
  // reuse it. Cleanup is the finally at the end of this try.
  try {
  // One GCS read when both audio extraction and the YouTube upload need the
  // producer upload. Railway paid plans cap ephemeral disk at 100 GB, and a
  // single episode can be ~90 GB, so a second local copy would not fit.
  // Peak disk stays one video plus the much smaller mp3 — the same peak as
  // the previous sequential downloads.
  if (needsExtractedAudio && needsUploadedVideo && effectiveGcsPath && located.fusePath) {
    tempVideoPath = located.fusePath;
    console.log(
      `[processor] Using GCS FUSE mount for audio extraction and YouTube (no download): ${located.fusePath}`
    );
  } else if (needsExtractedAudio && needsUploadedVideo && effectiveGcsPath) {
    try {
      tempVideoDir = await mkdtemp(join(tmpdir(), "swm-yt-"));
      tempVideoPath = join(tempVideoDir, "video.mp4");
      console.log(
        `[processor] Downloading video once for audio extraction and YouTube: ${effectiveGcsPath}`
      );
      if (located.bucket) {
        await downloadGcsObjectToFile(effectiveGcsPath, tempVideoPath, {
          bucket: located.bucket,
        });
      } else {
        await downloadGcsObjectToFile(effectiveGcsPath, tempVideoPath);
      }
    } catch (error) {
      console.error("[processor] Video download failed:", error);
      sharedDownloadError =
        error instanceof Error ? error : new Error("Failed to download video");
      await releaseTempVideo();
    }
  }

  if (needsExtractedAudio && effectiveGcsPath) {
    try {
      if (tempVideoPath) {
        gcsAudioPath = await extractAudio(effectiveGcsPath, {
          localVideoPath: tempVideoPath,
          ...(located.bucket ? { bucket: located.bucket } : {}),
        });
      } else if (sharedDownloadError) {
        // The shared GET already failed. Don't read the object again here;
        // YouTube still gets its own attempt below, matching the old
        // independent download.
        throw sharedDownloadError;
      } else if (located.bucket) {
        gcsAudioPath = await extractAudio(effectiveGcsPath, { bucket: located.bucket });
      } else {
        gcsAudioPath = await extractAudio(effectiveGcsPath);
      }
      // Record the mp3 so a retry can upload it without reading the video again.
      // The audio bucket is the regional upload bucket, not the video's bucket.
      const recordedAudioBucket = recordedDerivedBucket();
      await mergeJobMetadata(job.id, {
        gcsAudioPath,
        ...(recordedAudioBucket ? { gcsAudioBucket: recordedAudioBucket } : {}),
      }).catch((error) => {
        console.error("[processor] Could not record extracted audio path:", error);
      });
    } catch (error) {
      console.error("[processor] Audio extraction failed:", error);
      // Mark Transistor as failed but continue with other platforms
      const transistorPlatform = job.platforms.find(
        (p) => p.platform === "transistor"
      );
      if (transistorPlatform) {
        const errMsg =
          error instanceof Error ? error.message : "Audio extraction failed";
        await db.distributionJobPlatform.update({
          where: { id: transistorPlatform.id },
          data: { status: "failed", error: errMsg },
        });
        platformResults.push({
          platform: "transistor",
          status: "failed",
          error: errMsg,
        });
      }
    }
  }

  // --- Transcription + AI Processing ---
  // Skip if the AI analysis endpoint already transcribed (AI path).
  const existingTranscript = (metadata.transcript as string) ?? null;

  if (existingTranscript) {
    console.log("[processor] Transcript already exists (AI path) — skipping re-transcription");
    transcript = (metadata.transcriptDisplay as string) ?? existingTranscript;
  } else if (gcsAudioPath) {
    try {
      console.log("[processor] Starting transcription...");
      // Force the transcription language for shows configured to a specific
      // non-English language (e.g. ¡Al Maximo! in Spanish); otherwise auto-detect.
      const forceLang =
        showMeta?.language && showMeta.language !== "en"
          ? showMeta.language
          : undefined;
      const transcriptionResult = await transcribeAudio(gcsAudioPath, {
        forceLanguage: forceLang,
        wpShowId: job.wpShowId,
        hosts: showHosts,
      });
      const formattedTranscript = formatTranscriptForAI(transcriptionResult.segments);
      const displayTranscript = formatTranscriptForDisplay(transcriptionResult.segments);
      const transcriptVtt = formatTranscriptAsVtt(transcriptionResult.segments);
      transcript = displayTranscript;

      // Store transcript in job metadata
      await mergeJobMetadata(job.id, {
        transcript: transcriptionResult.fullText,
        transcriptDisplay: displayTranscript,
        transcriptTimestamped: formattedTranscript,
        // Timestamped WebVTT for the website's "Mark That" scanner.
        ...(transcriptVtt ? { transcriptVtt } : {}),
        detectedLanguage: transcriptionResult.language,
        audioDuration: transcriptionResult.duration,
      });

      // Generate AI suggestions from transcript
      console.log("[processor] Generating AI suggestions...");
      await generateAiSuggestions(job.id, formattedTranscript, transcriptionResult.language);
      console.log("[processor] AI suggestions complete.");
    } catch (error) {
      console.error("[processor] Transcription/AI processing failed (non-fatal):", error);
      try {
        await generateAiSuggestions(job.id);
      } catch (aiErr) {
        console.error("[processor] AI suggestions also failed:", aiErr);
      }
    }
  }

  // Refresh metadata after potential transcript update
  const updatedJob = await db.distributionJob.findUnique({
    where: { id: job.id },
    select: { metadata: true },
  });
  updatedMetadata = (updatedJob?.metadata as Record<string, unknown>) ?? metadata;

  // Local video for the YouTube upload. A normal upload reuses the file
  // downloaded above when audio extraction also ran; otherwise download now.
  //   1. Normal upload — producer video already in GCS
  //   2. YouTube live recording — skip, already on YouTube
  //   3. Vimeo source — yt-dlp the full video into GCS, then one GCS read
  if (youtubeNeedsWork && existingVimeoUrl) {
    try {
      console.log(`[processor] Downloading full Vimeo video for YouTube upload...`);
      const vimeoVideoGcsPath = await downloadFullVideoToGcs(
        existingVimeoUrl, job.id, job.wpShowId
      );
      tempVideoDir = await mkdtemp(join(tmpdir(), "swm-yt-"));
      tempVideoPath = join(tempVideoDir, "video.mp4");
      await downloadGcsObjectToFile(vimeoVideoGcsPath, tempVideoPath, {
        errorPrefix: "Failed to download Vimeo video from GCS",
      });
      console.log(`[processor] Vimeo video ready for YouTube upload`);
    } catch (error) {
      console.error("[processor] Vimeo video download for YouTube failed:", error);
      await releaseTempVideo();
    }
  } else if (needsUploadedVideo && effectiveGcsPath) {
    if (tempVideoPath) {
      console.log("[processor] Reusing downloaded video for YouTube upload");
    } else if (located.fusePath) {
      tempVideoPath = located.fusePath;
      console.log(
        `[processor] Using GCS FUSE mount for YouTube (no download): ${located.fusePath}`
      );
    } else {
      try {
        tempVideoDir = await mkdtemp(join(tmpdir(), "swm-yt-"));
        tempVideoPath = join(tempVideoDir, "video.mp4");
        console.log(
          `[processor] Downloading video for YouTube: ${effectiveGcsPath}`
        );
        if (located.bucket) {
          await downloadGcsObjectToFile(effectiveGcsPath, tempVideoPath, {
            bucket: located.bucket,
          });
        } else {
          await downloadGcsObjectToFile(effectiveGcsPath, tempVideoPath);
        }
      } catch (error) {
        console.error("[processor] Video download failed:", error);
        await releaseTempVideo();
      }
    }
  }

  // The OG video is already on Vimeo. Ashlea sets its privacy. The portal
  // only checks the pasted URL and creates the members-only post.
  if (ogEpisode) {
    try {
      const raw =
        typeof updatedMetadata.ogVimeoUrl === "string" ? updatedMetadata.ogVimeoUrl : "";
      const parsed = parseOgVimeoUrl(raw);
      if (!parsed) {
        throw new Error(
          "Paste a Vimeo URL for this OG episode (vimeo.com/123456789 or vimeo.com/123456789/hash)."
        );
      }
      ogUpload = { videoId: parsed.videoId, mediaUrl: parsed.mediaUrl };
      updatedMetadata.ogVimeoVideoId = parsed.videoId;
      updatedMetadata.ogVimeoUrl = parsed.mediaUrl;
      await mergeJobMetadata(job.id, {
        ogVimeoVideoId: parsed.videoId,
        ogVimeoUrl: parsed.mediaUrl,
      }).catch((error) => {
        console.error("[processor] Could not record the OG Vimeo URL:", error);
      });
    } catch (error) {
      ogUploadError =
        error instanceof Error ? error.message : "The OG Vimeo URL could not be read.";
      console.error(`[processor] OG Vimeo URL rejected: ${ogUploadError}`);
    }
  }

  // --- Phase 1: YouTube (must complete first for a public WordPress episode) ---
  const youtubePlatform = job.platforms.find((p) => p.platform === "youtube");

  if (ogEpisode && youtubePlatform && youtubePlatform.status !== "completed") {
    const errMsg = "The OG is members-only. It is not uploaded to YouTube.";
    await db.distributionJobPlatform.update({
      where: { id: youtubePlatform.id },
      data: { status: "failed", error: errMsg },
    });
    platformResults.push({ platform: "youtube", status: "failed", error: errMsg });
  } else if (youtubePlatform && youtubePlatform.status === "completed") {
    // Already completed — preserve the result for WordPress
    youtubeUrl = youtubePlatform.externalUrl;
    youtubeVideoId = youtubePlatform.externalId;
    platformResults.push({ platform: "youtube", status: "completed" });
  } else if (youtubePlatform && existingYoutubeUrl) {
    // Live recording — this video is already on YouTube at the provided URL.
    // Mark the platform as completed without re-uploading.
    await db.distributionJobPlatform.update({
      where: { id: youtubePlatform.id },
      data: {
        status: "completed",
        externalId: extractYoutubeVideoId(existingYoutubeUrl) ?? "",
        externalUrl: existingYoutubeUrl,
        completedAt: new Date(),
      },
    });
    sealPlatformCompleted(youtubePlatform);
    platformResults.push({ platform: "youtube", status: "completed" });
  } else if (youtubePlatform) {
    await db.distributionJobPlatform.update({
      where: { id: youtubePlatform.id },
      data: { status: "uploading" },
    });

    try {
      if (!tempVideoPath) {
        throw new Error("Video file not available for YouTube upload.");
      }

      const description = (updatedMetadata.description as string) ?? "";
      const chapters = (updatedMetadata.chapters as string) ?? "";
      const fullDescription = chapters
        ? `${description}\n\n${chapters}`
        : description;
      const tags = (updatedMetadata.tags as string[]) ?? [];
      const isDraft = (updatedMetadata.isDraft as boolean) ?? false;
      const scheduleMode = (updatedMetadata.scheduleMode as string) ?? "now";
      const scheduledAt = scheduleMode === "schedule"
        ? (updatedMetadata.scheduledAt as string) ?? undefined
        : undefined;

      const youtubePrivacy = (
        isPremium
          ? "unlisted"
          : (updatedMetadata.youtubePrivacy as string) ?? (isDraft ? "unlisted" : "public")
      ) as "unlisted" | "public" | "private";

      const result = await uploadToYouTube({
        wpShowId: job.wpShowId,
        title: job.title,
        description: fullDescription,
        tags,
        privacy: youtubePrivacy,
        videoFilePath: tempVideoPath,
        scheduledAt,
        onProgress: (uploaded, total) =>
          beatUpload({ youtubeUploadBytes: uploaded, youtubeUploadTotal: total }),
      });

      youtubeUrl = result.videoUrl;
      youtubeVideoId = result.videoId;

      await db.distributionJobPlatform.update({
        where: { id: youtubePlatform.id },
        data: {
          status: "completed",
          externalId: result.videoId,
          externalUrl: result.videoUrl,
          completedAt: new Date(),
        },
      });
      sealPlatformCompleted(youtubePlatform);

      // Set custom thumbnail if one was uploaded
      const thumbnailGcsPath = updatedMetadata.thumbnailGcsPath as string | undefined;
      if (thumbnailGcsPath && youtubeVideoId) {
        try {
          const ext = thumbnailGcsPath.match(/\.(jpe?g|png|webp)$/i)?.[0] ?? ".jpg";
          const mimeMap: Record<string, string> = {
            ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".png": "image/png", ".webp": "image/webp",
          };
          const thumbContentType = mimeMap[ext.toLowerCase()] ?? "image/jpeg";

          const thumbDir = await mkdtemp(join(tmpdir(), "swm-thumb-"));
          const thumbPath = join(thumbDir, `thumbnail${ext}`);
          const thumbUrl = await generateSignedDownloadUrl(thumbnailGcsPath);
          const thumbResponse = await fetch(thumbUrl);
          if (thumbResponse.ok && thumbResponse.body) {
            const thumbStream = createWriteStream(thumbPath);
            const thumbBody = thumbResponse.body as unknown as NodeWebReadableStream<Uint8Array>;
            await pipeline(Readable.fromWeb(thumbBody), thumbStream);
            await setThumbnail(job.wpShowId, youtubeVideoId, thumbPath, thumbContentType);
            await unlink(thumbPath).catch(() => {});
            console.log(`[processor] YouTube thumbnail set from ${thumbnailGcsPath}`);
          } else {
            console.error(`[processor] Failed to download thumbnail from GCS (${thumbResponse.status})`);
          }
        } catch (error) {
          console.error("[processor] Thumbnail set failed (non-fatal):", error);
        }
      }

      // Add to show playlist if configured
      const playlistUrl = await resolvePlatformId(
        job.wpShowId,
        "youtube_playlist"
      );
      if (playlistUrl && youtubeVideoId) {
        const playlistId = playlistUrl.split("list=").pop() ?? playlistUrl;
        await addToPlaylist(job.wpShowId, playlistId, youtubeVideoId);
      }

      // Also add to the network YouTube playlist if this show is part of
      // the Sunset Lounge network (uses network default YouTube credentials)
      if (youtubeVideoId) {
        try {
          const showOverride = await db.platformCredential.findUnique({
            where: { wpShowId_platform: { wpShowId: job.wpShowId, platform: "youtube" } },
          });

          if (!showOverride) {
            const networkPlaylist = await db.showPlatformLink.findUnique({
              where: { wpShowId_platform: { wpShowId: 0, platform: "youtube_playlist" } },
            });

            if (networkPlaylist?.url) {
              const networkPlaylistId = networkPlaylist.url.split("list=").pop() ?? networkPlaylist.url;
              console.log(
                `[processor] Adding to network YouTube playlist: ${networkPlaylistId}`
              );
              await addToPlaylist(0, networkPlaylistId, youtubeVideoId);
              console.log("[processor] Network YouTube playlist add succeeded");
            }
          }
        } catch (networkErr) {
          // Non-fatal: log but don't fail the job
          console.error("[processor] Network YouTube playlist add failed:", networkErr);
        }
      }

      platformResults.push({ platform: "youtube", status: "completed" });
    } catch (error) {
      const errMsg =
        error instanceof Error ? error.message : "YouTube upload failed";
      console.error(`[processor] YouTube failed: ${errMsg}`);
      await db.distributionJobPlatform.update({
        where: { id: youtubePlatform.id },
        data: { status: "failed", error: errMsg },
      });
      platformResults.push({
        platform: "youtube",
        status: "failed",
        error: errMsg,
      });
    }
  }

  } finally {
    // Drop the local video as soon as YouTube no longer needs it, including
    // when a later statement in this try throws (retry starts clean).
    await releaseTempVideo();
  }

  // Fallback: if no thumbnail was uploaded but we have a YouTube video ID,
  // pull the thumbnail from YouTube and store it in GCS for Transistor/WordPress.
  if (!updatedMetadata.thumbnailGcsPath && youtubeVideoId) {
    try {
      // Try maxresdefault first (1280x720), fall back to hqdefault (480x360)
      let thumbResponse = await fetch(
        `https://i.ytimg.com/vi/${youtubeVideoId}/maxresdefault.jpg`
      );
      if (!thumbResponse.ok) {
        thumbResponse = await fetch(
          `https://i.ytimg.com/vi/${youtubeVideoId}/hqdefault.jpg`
        );
      }

      if (thumbResponse.ok) {
        const buffer = Buffer.from(await thumbResponse.arrayBuffer());
        const gcsPath = await uploadBuffer(
          `yt-thumb-${youtubeVideoId}.jpg`,
          buffer,
          "image/jpeg"
        );

        updatedMetadata.thumbnailGcsPath = gcsPath;

        // Persist to DB so retries and blog posts can also use it
        await mergeJobMetadata(job.id, { thumbnailGcsPath: gcsPath });

        console.log(
          `[processor] YouTube thumbnail fallback saved to GCS: ${gcsPath}`
        );
      }
    } catch (error) {
      console.error(
        "[processor] YouTube thumbnail fallback failed (non-fatal):",
        error
      );
    }
  }

  // Transistor episodes whose RSS <link> should become the WordPress
  // permalink. Show episodes use the show's API key; a network cross-post
  // is a second episode id under the network key (wpShowId 0).
  const transistorWebsiteTargets: {
    episodeId: string;
    credentialWpShowId: number;
  }[] = [];
  const rememberTransistorEpisode = (
    episodeId: string | null | undefined,
    credentialWpShowId: number
  ) => {
    if (!episodeId) return;
    const exists = transistorWebsiteTargets.some(
      (target) =>
        target.episodeId === episodeId &&
        target.credentialWpShowId === credentialWpShowId
    );
    if (!exists) {
      transistorWebsiteTargets.push({ episodeId, credentialWpShowId });
    }
  };
  const audioPathForNetworkCrossPost = (): string | null => {
    if (gcsAudioPath) return gcsAudioPath;
    const stored =
      typeof updatedMetadata.gcsAudioPath === "string" ? updatedMetadata.gcsAudioPath : "";
    if (!stored) return null;
    if (sourceUrl || !effectiveGcsPath) return stored;
    return stored === derivedGcsAudioPath(effectiveGcsPath) ? stored : null;
  };

  const crossPostNetworkTransistor = async (audioPath: string) => {
    if (isPremium || ogEpisode) return;
    if (typeof updatedMetadata.networkTransistorEpisodeId === "string") return;
    try {
      const showOverride = await db.platformCredential.findUnique({
        where: { wpShowId_platform: { wpShowId: job.wpShowId, platform: "transistor" } },
      });
      // A show-specific key means this show is not on the Sunset Lounge
      // network feed.
      if (showOverride) return;

      const networkTransistorShow = await db.showPlatformLink.findUnique({
        where: { wpShowId_platform: { wpShowId: 0, platform: "transistor_show" } },
      });
      if (!networkTransistorShow?.url) return;

      console.log(
        `[processor] Cross-posting to network Transistor feed: ${networkTransistorShow.url}`
      );
      // Sunset Lounge (the network feed) is not Clubhouse or Signal 51,
      // so the season must be cleared on the cross-post regardless of
      // what the source show's metadata had set.
      // The network copy stays audio-only. Video goes to the show episode.
      const networkResult = await uploadToTransistor({
        wpShowId: 0,
        title: job.title,
        description: (updatedMetadata.description as string) ?? "",
        seasonNumber: undefined,
        episodeNumber: (updatedMetadata.episodeNumber as number) ?? undefined,
        gcsAudioPath: audioPath,
        chapters: (updatedMetadata.chapters as string) ?? undefined,
        tags: (updatedMetadata.tags as string[]) ?? undefined,
        thumbnailGcsPath: (updatedMetadata.thumbnailGcsPath as string) ?? undefined,
        author: showHosts,
        transcript: transcript ?? (updatedMetadata.transcript as string) ?? undefined,
        youtubeVideoUrl: youtubeUrl ?? undefined,
        explicit: (updatedMetadata.explicit as boolean) ?? undefined,
        isDraft: (updatedMetadata.isDraft as boolean) ?? false,
        scheduledAt: (updatedMetadata.scheduleMode as string) === "schedule"
          ? (updatedMetadata.scheduledAt as string) ?? undefined
          : undefined,
        onProgress: (uploaded, total) =>
          beatUpload({
            networkTransistorUploadBytes: uploaded,
            networkTransistorUploadTotal: total,
          }),
      });
      rememberTransistorEpisode(networkResult.episodeId, 0);
      updatedMetadata.networkTransistorEpisodeId = networkResult.episodeId;
      await mergeJobMetadata(job.id, {
        networkTransistorEpisodeId: networkResult.episodeId,
      }).catch((error) => {
        console.error(
          "[processor] Could not record network Transistor episode id:",
          error
        );
      });
      console.log("[processor] Network Transistor cross-post succeeded");
    } catch (networkErr) {
      console.error("[processor] Network Transistor cross-post failed:", networkErr);
    }
  };

  // Re-encode and attach run after the network cross-post and the website
  // post. A multi-hour ffmpeg run must not sit in front of either, and a
  // timeout during it must not be the reason the cross-post never happens.
  let pendingTransistorVideo: {
    episodeId: string;
    gcsPath: string | null;
    bucket?: string;
    fusePath: string | null;
    urlOnlySource: boolean;
  } | null = null;

  const applyTransistorWebsiteLinks = async (websiteUrl: string) => {
    for (const target of transistorWebsiteTargets) {
      try {
        await setTransistorEpisodeWebsite({
          wpShowId: target.credentialWpShowId,
          episodeId: target.episodeId,
          websiteUrl,
        });
      } catch (error) {
        // The episode is already on Transistor. A missed website link is
        // recoverable with scripts/backfill-transistor-episode-links.ts.
        console.error(
          "[processor] Could not set Transistor episode website link:",
          error
        );
      }
    }
  };

  // --- Phase 2: Transistor (independent of YouTube) ---
  const transistorPlatform = job.platforms.find(
    (p) => p.platform === "transistor"
  );

  if (ogEpisode && transistorPlatform && transistorPlatform.status !== "completed") {
    const errMsg = "The OG is members-only. It is not added to the podcast feed.";
    await db.distributionJobPlatform.update({
      where: { id: transistorPlatform.id },
      data: { status: "failed", error: errMsg },
    });
    platformResults.push({
      platform: "transistor",
      status: "failed",
      error: errMsg,
    });
  } else if (transistorPlatform && transistorPlatform.status === "completed") {
    platformResults.push({ platform: "transistor", status: "completed" });
    rememberTransistorEpisode(transistorPlatform.externalId, job.wpShowId);
    const networkEpisodeId = updatedMetadata.networkTransistorEpisodeId;
    if (typeof networkEpisodeId === "string") {
      rememberTransistorEpisode(networkEpisodeId, 0);
    } else {
      // A previous run can finish the show episode and die before the
      // Sunset Lounge copy. Do that copy now, before any video re-encode.
      const networkAudio = audioPathForNetworkCrossPost();
      if (networkAudio) {
        await crossPostNetworkTransistor(networkAudio);
      } else if (!isPremium && !ogEpisode) {
        console.error(
          "[processor] Skipping network Transistor cross-post; the audio file is not recorded"
        );
      }
    }
    if (
      shouldRetryTransistorVideo(updatedMetadata) &&
      transistorPlatform.externalId &&
      !isPremium &&
      !ogEpisode
    ) {
      pendingTransistorVideo = {
        episodeId: transistorPlatform.externalId,
        gcsPath: sourceUrl ? null : effectiveGcsPath,
        bucket: located.bucket,
        fusePath: sourceUrl ? null : located.fusePath,
        urlOnlySource: Boolean(sourceUrl),
      };
    }
  } else if (
    transistorPlatform &&
    !platformResults.some(
      (r) => r.platform === "transistor" && r.status === "failed"
    )
  ) {
    await db.distributionJobPlatform.update({
      where: { id: transistorPlatform.id },
      data: { status: "uploading" },
    });

    try {
      if (!gcsAudioPath) {
        throw new Error("Audio file not available for Transistor upload.");
      }

      // Only shows with seasonScheme != "none" can carry a season number
      // through to Transistor. Read from ShowMetadata so the rule lives in
      // one place (DB) and admins can configure new shows without a deploy.
      const transistorShowMeta = await db.showMetadata.findUnique({
        where: { wpShowId: job.wpShowId },
      });
      const showUsesSeasons =
        transistorShowMeta?.seasonScheme === "season" || transistorShowMeta?.seasonScheme === "case";
      const seasonForChild = showUsesSeasons
        ? ((updatedMetadata.seasonNumber as number) ?? undefined)
        : undefined;

      // Premium content must route to the show's private Transistor feed
      if (isPremium && !transistorShowMeta?.transistorPrivateShowId) {
        throw new Error(
          `Show #${job.wpShowId} has no private Transistor show configured — cannot distribute premium content.`
        );
      }

      const videoEnabled = transistorShowMeta?.transistorVideoEnabled === true;
      let videoFileUrl: string | undefined;
      let videoRecord: TransistorVideoRecord | null = null;
      // A re-encode can take hours. It runs after the audio episode is
      // published so a timeout cannot stop the audio from going out.
      let deferredEncode: TransistorVideoRecord | null = null;
      const videoFileInput = {
        gcsPath: sourceUrl ? null : effectiveGcsPath,
        bucket: located.bucket,
        fusePath: sourceUrl ? null : located.fusePath,
        urlOnlySource: Boolean(sourceUrl),
        canEncode: isVideoWorker(),
      };
      if (videoEnabled && isPremium) {
        videoRecord = transistorVideoRecord({
          status: "skipped",
          reason:
            "Premium episodes use the private Transistor show. Transistor video is not available for private or unlisted podcasts, so this episode was sent as audio.",
        });
      } else if (videoEnabled) {
        try {
          const prepared = await prepareTransistorVideoFile({
            ...videoFileInput,
            deferEncode: true,
            onAttempt: async (info) => {
              await rememberTransistorVideo(
                job.id,
                updatedMetadata,
                transistorVideoRecord({
                  status: "pending",
                  reason: info.reason,
                  method: info.method,
                })
              );
            },
          });
          if (prepared.encodeDeferred) {
            deferredEncode = prepared.record;
          } else {
            videoRecord = prepared.record;
            videoFileUrl = prepared.videoFileUrl;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "Video preparation failed";
          console.error(`[processor] Transistor video preparation failed: ${message}`);
          videoRecord = transistorVideoRecord({
            status: "failed",
            reason: `The video file was not sent: ${message}`,
          });
        }
      }

      const result = await uploadToTransistor({
        wpShowId: job.wpShowId,
        title: job.title,
        description: (updatedMetadata.description as string) ?? "",
        seasonNumber: seasonForChild,
        episodeNumber: (updatedMetadata.episodeNumber as number) ?? undefined,
        gcsAudioPath,
        chapters: (updatedMetadata.chapters as string) ?? undefined,
        tags: (updatedMetadata.tags as string[]) ?? undefined,
        thumbnailGcsPath: (updatedMetadata.thumbnailGcsPath as string) ?? undefined,
        author: showHosts,
        transcript: transcript ?? (updatedMetadata.transcript as string) ?? undefined,
        youtubeVideoUrl: youtubeUrl ?? undefined,
        // Video-enabled public shows use the embed field. The flag stays off
        // until an admin turns it on, so every other episode keeps video_url.
        ...(videoEnabled && !isPremium
          ? { placeYoutubeUrlIn: "youtube_url" as const }
          : {}),
        ...(videoFileUrl ? { videoFileUrl } : {}),
        explicit: (updatedMetadata.explicit as boolean) ?? undefined,
        isDraft: (updatedMetadata.isDraft as boolean) ?? false,
        scheduledAt: (updatedMetadata.scheduleMode as string) === "schedule"
          ? (updatedMetadata.scheduledAt as string) ?? undefined
          : undefined,
        transistorShowIdOverride: isPremium ? transistorShowMeta?.transistorPrivateShowId ?? undefined : undefined,
        onProgress: (uploaded, total) =>
          beatUpload({ transistorUploadBytes: uploaded, transistorUploadTotal: total }),
      });

      if (videoRecord) {
        await rememberTransistorVideo(
          job.id,
          updatedMetadata,
          finalizeTransistorVideoRecord(
            videoRecord,
            result.videoAttachment,
            new Date().toISOString()
          )
        );
      }

      if (deferredEncode) {
        // The audio episode exists. Record it as completed before the
        // cross-post and the website post, and before the encode, so a
        // timeout cannot mark this platform failed and cause a second
        // episode on retry.
        sealPlatformCompleted(transistorPlatform);
        transistorPlatform.externalId = result.episodeId;
        transistorPlatform.externalUrl = result.episodeUrl;
        await rememberTransistorVideo(job.id, updatedMetadata, deferredEncode);
        pendingTransistorVideo = {
          episodeId: result.episodeId,
          gcsPath: videoFileInput.gcsPath,
          bucket: videoFileInput.bucket,
          fusePath: videoFileInput.fusePath,
          urlOnlySource: videoFileInput.urlOnlySource,
        };
      }

      await db.distributionJobPlatform.update({
        where: { id: transistorPlatform.id },
        data: {
          status: "completed",
          externalId: result.episodeId,
          externalUrl: result.episodeUrl,
          completedAt: new Date(),
        },
      });
      sealPlatformCompleted(transistorPlatform);

      platformResults.push({ platform: "transistor", status: "completed" });
      rememberTransistorEpisode(result.episodeId, job.wpShowId);

      // Sunset Lounge network copy. Audio only, and before any re-encode.
      if (gcsAudioPath) {
        await crossPostNetworkTransistor(gcsAudioPath);
      }
    } catch (error) {
      const errMsg =
        error instanceof Error ? error.message : "Transistor upload failed";
      console.error(`[processor] Transistor failed: ${errMsg}`);
      await db.distributionJobPlatform.update({
        where: { id: transistorPlatform.id },
        data: { status: "failed", error: errMsg },
      });
      platformResults.push({
        platform: "transistor",
        status: "failed",
        error: errMsg,
      });
    }
  }

  // --- Phase 3: WordPress ---
  // A public episode needs the YouTube embed. An OG episode does not: it is
  // a swm_premium_content post in section "og", played from Vimeo.
  const websitePlatform = job.platforms.find((p) => p.platform === "website");
  if (websitePlatform && websitePlatform.status === "completed") {
    platformResults.push({ platform: "website", status: "completed" });
    if (websitePlatform.externalUrl) {
      await applyTransistorWebsiteLinks(websitePlatform.externalUrl);
    }
  } else if (websitePlatform) {
    await db.distributionJobPlatform.update({
      where: { id: websitePlatform.id },
      data: { status: "uploading" },
    });

    try {
      const description = (updatedMetadata.description as string) ?? "";
      const chapters = (updatedMetadata.chapters as string) ?? "";
      const isDraft = (updatedMetadata.isDraft as boolean) ?? false;
      const audioDuration = updatedMetadata.audioDuration;
      let result: Awaited<ReturnType<typeof publishToWordPress>>;

      if (ogEpisode) {
        if (ogUploadError || !ogUpload) {
          throw new Error(ogUploadError ?? "Vimeo upload did not finish.");
        }
        const ogResult = await publishOgEpisode({
          wpShowId: job.wpShowId,
          title: job.title,
          description,
          chapters: chapters || undefined,
          audioDurationSeconds:
            typeof audioDuration === "number" ? audioDuration : undefined,
          transcript:
            (updatedMetadata.transcriptDisplay as string) ||
            (updatedMetadata.transcript as string) ||
            undefined,
          transcriptVtt: (updatedMetadata.transcriptVtt as string) || undefined,
          vimeoVideoId: ogUpload.videoId,
          mediaUrl: ogUpload.mediaUrl,
          thumbnailGcsPath:
            (updatedMetadata.thumbnailGcsPath as string) ?? undefined,
          portalUserId: job.userId,
          portalJobId: job.id,
          status: isDraft ? "draft" : "publish",
        });
        result = {
          postId: ogResult.postId,
          postUrl: ogResult.postUrl,
          supersedesLivePostId: null,
          supersedeDropped: false,
        };
      } else {
      if (!youtubeUrl) {
        throw new Error(
          "YouTube URL not available. WordPress post requires the YouTube embed."
        );
      }

      const scheduleMode = (updatedMetadata.scheduleMode as string) ?? "now";
      const scheduledAt = (updatedMetadata.scheduledAt as string) ?? undefined;

      const wpStatus: "publish" | "draft" | "future" = isDraft
        ? "draft"
        : scheduleMode === "schedule"
          ? "future"
          : "publish";

      const enteredLiveId =
        typeof updatedMetadata.liveYoutubeVideoId === "string"
          ? updatedMetadata.liveYoutubeVideoId.trim()
          : "";
      // An entered live URL replaces the published-video LiveRecording match.
      // That id is sent as youtube_id and must still equal candidate.youtube_id.
      // Date is the portal row for that live video when one exists, otherwise
      // the Chicago publish day. Older website code ignores youtube_id and
      // filters by date, so the publish day often misses a live from another
      // day. Do not guess the latest stream.
      const liveRecording = enteredLiveId
        ? undefined
        : await lookupLiveRecordingAirDate(youtubeUrl, job.wpShowId);
      const enteredLiveAirDate = enteredLiveId
        ? (await liveRecordingAirDateForVideo(enteredLiveId, job.wpShowId)) ??
          toAirDate()
        : undefined;
      try {
        result = await publishToWordPress({
          wpShowId: job.wpShowId,
          title: job.title,
          description,
          chapters: chapters || undefined,
          audioDurationSeconds:
            typeof audioDuration === "number" ? audioDuration : undefined,
          youtubeUrl,
          thumbnailGcsPath: (updatedMetadata.thumbnailGcsPath as string) ?? undefined,
          transcript: (updatedMetadata.transcriptDisplay as string) || (updatedMetadata.transcript as string) || undefined,
          transcriptVtt: (updatedMetadata.transcriptVtt as string) || undefined,
          status: wpStatus,
          scheduledDate: wpStatus === "future" ? scheduledAt : undefined,
          airDate: enteredLiveId ? enteredLiveAirDate : liveRecording?.airDate,
          liveRecordingYoutubeId: enteredLiveId
            ? enteredLiveId
            : liveRecording?.youtubeVideoId,
          portalUserId: job.userId,
          isPremiumOnly: isPremium,
        });
      } catch (error) {
        // The create may have landed and the response was a bot-check page.
        // A matching post means the website step succeeded; skip the alert.
        const existing = await findEpisodeByTitleOrSlug(job.title, job.wpShowId, {
          jobStartedAt: job.createdAt,
          youtubeVideoId,
          youtubeVideoUrl: youtubeUrl,
        }).catch(
          (searchError) => {
            console.error(
              "[processor] Could not verify whether the WordPress episode exists:",
              searchError
            );
            return null;
          }
        );
        if (!existing) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        console.error(
          `[processor] WordPress publish failed (${reason}); post ${existing.id} matches this episode, marking website succeeded.`
        );
        console.error(
          `[processor] Skipping live-post supersede for post ${existing.id}; the fallback match is an existing episode, not the create response.`
        );
        result = {
          postId: existing.id,
          postUrl: existing.link,
          supersedesLivePostId: null,
          supersedeDropped: false,
        };
      }
      }

      if (result.postUrl) {
        await applyTransistorWebsiteLinks(result.postUrl);
      }

      if (result.supersedeDropped) {
        // The episode exists. WordPress accepted the create and discarded
        // the supersede meta. Record the drop only — do not store a
        // replacement id the UI would render as "Replaces live stream post".
        await mergeJobMetadata(job.id, {
          supersedeDropped: true,
        }).catch((error) => {
          console.error(
            "[processor] Could not record dropped supersede meta:",
            error
          );
        });
      } else if (result.supersedesLivePostId) {
        const note = liveStreamReplacementNote(result.supersedesLivePostId);
        // The WordPress post already exists. A failure to record the link
        // locally must not mark the platform failed — a retry would create
        // a second episode.
        await mergeJobMetadata(job.id, {
          supersedesLivePostId: result.supersedesLivePostId,
        }).catch((error) => {
          console.error(
            "[processor] Could not record superseded live post:",
            error
          );
        });
        await db.activityLog
          .create({
            data: {
              userId: job.userId,
              action: "distribute",
              contentType: "episode",
              wpPostId: result.postId,
              wpShowId: job.wpShowId,
              details: note,
            },
          })
          .catch((error) => {
            console.error(
              "[processor] Could not log live-stream replacement:",
              error
            );
          });
      }

      await db.distributionJobPlatform.update({
        where: { id: websitePlatform.id },
        data: {
          status: "completed",
          externalId: String(result.postId),
          externalUrl: result.postUrl,
          error: null,
          completedAt: new Date(),
        },
      });
      sealPlatformCompleted(websitePlatform);

      platformResults.push({ platform: "website", status: "completed" });
    } catch (error) {
      const errMsg =
        error instanceof Error ? error.message : "WordPress publish failed";
      console.error(`[processor] WordPress failed: ${errMsg}`);
      await db.distributionJobPlatform.update({
        where: { id: websitePlatform.id },
        data: { status: "failed", error: errMsg },
      });
      platformResults.push({
        platform: "website",
        status: "failed",
        error: errMsg,
      });
    }
  }

  // --- Handle any remaining platforms (Spotify, Apple — future) ---
  for (const p of job.platforms) {
    if (!platformResults.some((r) => r.platform === p.platform)) {
      await db.distributionJobPlatform.update({
        where: { id: p.id },
        data: { status: "failed", error: `Platform "${p.platform}" is not yet supported.` },
      });
      platformResults.push({
        platform: p.platform,
        status: "failed",
        error: `Platform "${p.platform}" is not yet supported.`,
      });
    }
  }

  if (pendingTransistorVideo) {
    await retryTransistorVideoAttachment({
      jobId: job.id,
      wpShowId: job.wpShowId,
      episodeId: pendingTransistorVideo.episodeId,
      metadata: updatedMetadata,
      gcsPath: pendingTransistorVideo.gcsPath,
      bucket: pendingTransistorVideo.bucket,
      fusePath: pendingTransistorVideo.fusePath,
      urlOnlySource: pendingTransistorVideo.urlOnlySource,
    });
  }

  // --- Determine final job status ---
  const allFailed = platformResults.every((r) => r.status === "failed");
  const anyFailed = platformResults.some((r) => r.status === "failed");

  const finalStatus = allFailed ? "failed" : "completed";

  await db.distributionJob.update({
    where: { id: job.id },
    data: { status: finalStatus },
  });

  // --- Send error notification if any platform failed ---
  if (anyFailed) {
    const user = await db.user.findUnique({
      where: { id: job.userId },
      select: { name: true },
    });

    // Resolve show name
    let showName = `Show #${job.wpShowId}`;
    try {
      const { getShow } = await import("@/lib/wordpress/client");
      const show = await getShow(job.wpShowId);
      showName = show.title.rendered;
    } catch {
      // Fall back to ID
    }

    const baseUrl = process.env.NEXTAUTH_URL ?? "http://localhost:3000";

    await sendDistributionErrorNotification({
      jobTitle: job.title,
      showName,
      producerName: user?.name ?? "Unknown",
      failures: platformResults
        .filter((r) => r.status === "failed")
        .map((r) => ({ platform: r.platform, error: r.error ?? "Unknown error" })),
      jobUrl: `${baseUrl}/dashboard/distribute/${job.id}`,
    });
  }

  console.log(`[processor] Job ${job.id} ${finalStatus}.`);

  // --- Schedule tiered post-distribution verification (fire-and-forget) ---
  // Each tier checks deeper: tier 1 = "did the resource land at all", tier 4 =
  // "is the public URL actually serving". Timers run via setTimeout, but the
  // schedule is persisted to job metadata so a server restart can resume
  // pending tiers (see resumeVerificationSchedules, called at startup).
  if (finalStatus === "completed" || (!allFailed && anyFailed)) {
    await scheduleVerificationTiers(job.id, job.wpShowId, job.title, !!existingYoutubeUrl, isPremium);
  }

  return { jobId: job.id, status: finalStatus, platformResults };
}

/**
 * Air date for a distribution whose published YouTube video is itself a
 * portal live recording. Returns a match only when this show has a row for
 * that video. Prefers the broadcast's actual start, then the scheduled
 * start. Callers must not invent a show+date guess when this is undefined.
 * Skipped when the producer entered a separate live-stream URL.
 */
async function lookupLiveRecordingAirDate(
  youtubeUrl: string,
  wpShowId: number
): Promise<{ airDate: string; youtubeVideoId: string } | undefined> {
  const videoId = extractYoutubeVideoId(youtubeUrl);
  if (!videoId) return undefined;
  const airDate = await liveRecordingAirDateForVideo(videoId, wpShowId);
  if (!airDate) return undefined;
  return { airDate, youtubeVideoId: videoId };
}

/** Air time of this show's LiveRecording for an exact video id, if one exists. */
async function liveRecordingAirDateForVideo(
  videoId: string,
  wpShowId: number
): Promise<string | undefined> {
  try {
    const recording = await db.liveRecording.findUnique({
      where: { youtubeVideoId: videoId },
      select: {
        wpShowId: true,
        actualStartedAt: true,
        scheduledStartAt: true,
      },
    });
    if (!recording || recording.wpShowId !== wpShowId) return undefined;
    const stamp = recording.actualStartedAt ?? recording.scheduledStartAt;
    return stamp.toISOString();
  } catch (error) {
    console.warn("[processor] Live recording air-date lookup failed:", error);
    return undefined;
  }
}

const VERIFICATION_TIER_DELAYS_MS: Record<1 | 2 | 3 | 4, number> = {
  1: 30_000,        // 30 seconds — does the resource exist at all?
  2: 2 * 60_000,    // 2 minutes — title + thumbnail are correct
  3: 10 * 60_000,   // 10 minutes — uploaded/processed status, audio/post reachable
  4: 30 * 60_000,   // 30 minutes — public URL HEAD check
};

type VerificationSchedule = {
  scheduledAt: string;
  wpShowId: number;
  title: string;
  isLiveRecording: boolean;
  isPremium: boolean;
  done: boolean;
};

async function scheduleVerificationTiers(
  jobId: string,
  wpShowId: number,
  title: string,
  isLiveRecording: boolean,
  isPremium: boolean,
) {
  const schedule: VerificationSchedule = {
    scheduledAt: new Date().toISOString(),
    wpShowId,
    title,
    isLiveRecording,
    isPremium,
    done: false,
  };

  // Persist before scheduling so a restart can resume pending tiers.
  await mergeJobMetadata(jobId, { verificationSchedule: schedule }).catch((err) =>
    console.error(`[verify] could not persist verification schedule for job ${jobId}:`, err)
  );

  for (const tier of [1, 2, 3, 4] as const) {
    scheduleVerificationTier(jobId, schedule, tier, VERIFICATION_TIER_DELAYS_MS[tier]);
  }
}

function scheduleVerificationTier(
  jobId: string,
  schedule: VerificationSchedule,
  tier: 1 | 2 | 3 | 4,
  delayMs: number,
) {
  setTimeout(() => {
    runVerificationTier(tier, jobId, schedule.wpShowId, schedule.title, schedule.isLiveRecording, schedule.isPremium)
      .then((result) => maybeNotifyTierFailure(jobId, schedule.wpShowId, schedule.title, result))
      .then(() => {
        // Final tier done — mark the schedule complete so the startup sweep
        // stops considering this job.
        if (tier === 4) {
          return mergeJobMetadata(jobId, {
            verificationSchedule: { ...schedule, done: true },
          });
        }
      })
      .catch((err) => {
        console.error(`[verify] tier ${tier} failed for job ${jobId}:`, err);
      });
  }, delayMs).unref?.(); // don't keep the process alive past job completion
}

/**
 * Called from instrumentation on server startup. Re-schedules verification
 * tiers that were pending when the previous container died (setTimeout-based
 * timers don't survive restarts). Tiers whose delay already elapsed run
 * shortly after startup; schedules older than 24h are abandoned.
 */
export async function resumeVerificationSchedules(): Promise<void> {
  const jobs = await db.distributionJob.findMany({
    where: { metadata: { path: ["verificationSchedule", "done"], equals: false } },
    select: { id: true, metadata: true },
  });

  for (const job of jobs) {
    const meta = (job.metadata as Record<string, unknown>) ?? {};
    const schedule = meta.verificationSchedule as VerificationSchedule | undefined;
    if (!schedule) continue;

    const elapsed = Date.now() - Date.parse(schedule.scheduledAt);
    if (Number.isNaN(elapsed) || elapsed > 24 * 60 * 60 * 1000) {
      await mergeJobMetadata(job.id, {
        verificationSchedule: { ...schedule, done: true },
      }).catch(() => {});
      continue;
    }

    const ranTiers = new Set(
      ((meta.verifications as Array<{ tier: number }> | undefined) ?? []).map((v) => v.tier)
    );
    const remaining = ([1, 2, 3, 4] as const).filter((t) => !ranTiers.has(t));
    if (remaining.length === 0) {
      await mergeJobMetadata(job.id, {
        verificationSchedule: { ...schedule, done: true },
      }).catch(() => {});
      continue;
    }

    console.log(
      `[verify] Resuming verification for job ${job.id} — tiers ${remaining.join(", ")} pending`
    );
    for (const tier of remaining) {
      // Stagger overdue tiers slightly so they don't all fire at once.
      const delay = Math.max(VERIFICATION_TIER_DELAYS_MS[tier] - elapsed, tier * 10_000);
      scheduleVerificationTier(job.id, schedule, tier, delay);
    }
  }
}

async function maybeNotifyTierFailure(
  jobId: string,
  wpShowId: number,
  jobTitle: string,
  result: TierResult,
) {
  // Only notify on the final tier — earlier tiers catch transient states
  // (e.g. YouTube still processing, Transistor not yet published)
  if (result.tier < 4) return;

  const failed = result.platforms.filter((p) => !p.passed);
  if (failed.length === 0) return;

  const issues = failed.flatMap((p) => p.issues);
  let showName = `Show #${wpShowId}`;
  try {
    const { getShow } = await import("@/lib/wordpress/client");
    const show = await getShow(wpShowId);
    showName = show.title.rendered;
  } catch {}

  const baseUrl = process.env.NEXTAUTH_URL ?? "http://localhost:3000";
  await sendVerificationFailureNotification({
    jobTitle,
    showName,
    issues,
    jobUrl: `${baseUrl}/dashboard/distribute/${jobId}`,
  });
}

async function rememberTransistorVideo(
  jobId: string,
  metadata: Record<string, unknown>,
  record: TransistorVideoRecord
): Promise<void> {
  metadata.transistorVideo = record;
  await mergeJobMetadata(jobId, { transistorVideo: record }).catch((error) => {
    console.error("[processor] Could not record Transistor video status:", error);
  });
}

/**
 * A previous run published the audio episode and recorded a video failure.
 * Patch the same episode. Do not create another one, and do not touch the
 * network cross-post.
 */
async function retryTransistorVideoAttachment(input: {
  jobId: string;
  wpShowId: number;
  episodeId: string;
  metadata: Record<string, unknown>;
  gcsPath: string | null;
  bucket?: string;
  fusePath: string | null;
  urlOnlySource: boolean;
}): Promise<void> {
  const showMeta = await db.showMetadata.findUnique({
    where: { wpShowId: input.wpShowId },
    select: { transistorVideoEnabled: true },
  });
  if (!showMeta?.transistorVideoEnabled) return;

  try {
    const prepared = await prepareTransistorVideoFile({
      gcsPath: input.gcsPath,
      bucket: input.bucket,
      fusePath: input.fusePath,
      urlOnlySource: input.urlOnlySource,
      canEncode: isVideoWorker(),
    });
    if (!prepared.videoFileUrl || prepared.record.status !== "ready") {
      await rememberTransistorVideo(input.jobId, input.metadata, prepared.record);
      return;
    }
    await attachTransistorEpisodeVideo({
      wpShowId: input.wpShowId,
      episodeId: input.episodeId,
      videoFileUrl: prepared.videoFileUrl,
    });
    await rememberTransistorVideo(
      input.jobId,
      input.metadata,
      finalizeTransistorVideoRecord(prepared.record, { ok: true }, new Date().toISOString())
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Transistor video attach failed";
    console.error(
      `[processor] Transistor video retry failed for episode ${input.episodeId}: ${message}`
    );
    await rememberTransistorVideo(
      input.jobId,
      input.metadata,
      transistorVideoRecord({
        status: "failed",
        reason: `The video file was not attached: ${message}`,
      })
    );
  }
}
