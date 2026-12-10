import {
  getTransistorApiKey,
  resolvePlatformId,
  parseTransistorShowId,
} from "@/lib/analytics/credentials";
import { generateSignedDownloadUrl } from "@/lib/gcs";
import { prepareTransistorImageUrl } from "@/lib/image";
import { uploadFromRemote } from "@/lib/platforms/bounded-upload";
import { episodeHasAttachedVideo } from "@/lib/platforms/transistor-video";

const BASE_URL = "https://api.transistor.fm/v1";

/**
 * Resolve a Transistor show's numeric ID. If the stored link is a dashboard URL
 * (slug-based), query the Transistor API to find the matching numeric ID.
 */
async function resolveTransistorShowId(
  apiKey: string,
  showLinkValue: string
): Promise<string> {
  const parsed = parseTransistorShowId(showLinkValue);

  // Already a numeric ID
  if (/^\d+$/.test(parsed)) return parsed;

  // It's a slug — look up all shows and match by slug
  const res = await fetch(`${BASE_URL}/shows`, {
    headers: { "x-api-key": apiKey },
  });

  if (!res.ok) {
    throw new Error(
      `Failed to fetch Transistor shows (${res.status}): ${await res.text()}`
    );
  }

  const data = await res.json();
  const shows = data.data ?? [];

  // Match by slug (last segment of the dashboard URL)
  const match = shows.find(
    (s: { attributes?: { slug?: string } }) =>
      s.attributes?.slug === parsed
  );

  if (match) {
    return String(match.id);
  }

  // If no slug match, the value might still work as-is
  console.warn(
    `[transistor] Could not resolve slug "${parsed}" to a numeric ID. Using as-is.`
  );
  return parsed;
}

export interface TransistorUploadParams {
  wpShowId: number;
  title: string;
  description: string;
  seasonNumber?: number;
  episodeNumber?: number;
  gcsAudioPath: string;
  chapters?: string;
  tags?: string[];
  thumbnailGcsPath?: string;
  author?: string;
  transcript?: string;
  youtubeVideoUrl?: string;
  /**
   * Where a YouTube watch URL is written.
   * `video_url` matches today's episodes. `youtube_url` is Transistor's
   * embed field, used when this show also sends a real video file so a
   * watch URL is not stored as the video file.
   */
  placeYoutubeUrlIn?: "video_url" | "youtube_url";
  /**
   * Signed URL of an mp4 or mov already within the 5 GB API limit.
   * Patched onto the episode after it exists and before publish. A failure
   * here does not fail audio creation or publish.
   */
  videoFileUrl?: string;
  explicit?: boolean;
  isDraft?: boolean;
  scheduledAt?: string; // ISO 8601 date — if set, episode is scheduled for future publish
  transistorShowIdOverride?: string;
  /** Called as the audio PUT progresses. The processor uses this to heartbeat. */
  onProgress?: (uploadedBytes: number, totalBytes: number) => void | Promise<void>;
}

export interface TransistorUploadResult {
  episodeId: string;
  episodeUrl: string;
  /** Present only when `videoFileUrl` was offered. */
  videoAttachment?: { ok: true } | { ok: false; error: string };
}

/**
 * Create an episode on Transistor and upload the audio file.
 */
export async function uploadToTransistor(
  params: TransistorUploadParams
): Promise<TransistorUploadResult> {
  const {
    wpShowId, title, description, seasonNumber, episodeNumber,
    gcsAudioPath, chapters, tags, thumbnailGcsPath, author,
    transcript, youtubeVideoUrl, explicit: isExplicit, isDraft, scheduledAt,
  } = params;
  const placeYoutubeUrlIn = params.placeYoutubeUrlIn ?? "video_url";
  const onProgress = params.onProgress;

  const apiKey = await getTransistorApiKey(wpShowId);
  if (!apiKey) {
    throw new Error(
      `No Transistor API key found for show ${wpShowId}. Please add it in Admin > Credentials.`
    );
  }

  const showLink = await resolvePlatformId(wpShowId, "transistor_show");
  if (!showLink) {
    throw new Error(
      `No Transistor show linked for WP show ${wpShowId}. Please configure it in Admin > Shows.`
    );
  }
  let transistorShowId = await resolveTransistorShowId(apiKey, showLink);

  if (params.transistorShowIdOverride) {
    transistorShowId = params.transistorShowIdOverride;
  }

  // 1. Get an authorized upload URL from Transistor
  console.log(`[transistor] Requesting upload URL for "${title}"`);

  // Transistor requires a filename to authorize the upload
  const audioFilename = gcsAudioPath.split("/").pop() ?? "episode.mp3";

  const authorizeRes = await fetch(
    `${BASE_URL}/episodes/authorize_upload?filename=${encodeURIComponent(audioFilename)}`,
    {
      method: "GET",
      headers: { "x-api-key": apiKey },
    }
  );

  if (!authorizeRes.ok) {
    const errorText = await authorizeRes.text();
    throw new Error(
      `Transistor authorize_upload failed (${authorizeRes.status}): ${errorText}`
    );
  }

  const authorizeData = await authorizeRes.json();
  console.log("[transistor] authorize_upload response:", JSON.stringify(authorizeData).slice(0, 500));

  const uploadUrl = authorizeData.data?.attributes?.upload_url;
  const audioUrl = authorizeData.data?.attributes?.content_url ?? authorizeData.data?.attributes?.audio_url;

  if (!uploadUrl || !audioUrl) {
    throw new Error(
      `Transistor did not return upload URL. Response keys: ${JSON.stringify(Object.keys(authorizeData.data?.attributes ?? {}))}`
    );
  }

  // 2. Upload audio file to Transistor's S3.
  // fetch(PUT, { body: stream }) retains every sent byte. Pipe the GCS
  // response through node:http instead, and retry the PUT on 5xx / network
  // errors. S3 presigned URLs are not byte-range resumable, so a retry sends
  // the object again rather than resuming mid-file. A missing Content-Length
  // spills to a temp file (still not a single Buffer).
  console.log("[transistor] Uploading audio file...");

  const downloadUrl = await generateSignedDownloadUrl(gcsAudioPath);
  try {
    await uploadFromRemote({
      sourceUrl: downloadUrl,
      destinationUrl: uploadUrl,
      contentType: "audio/mpeg",
      onProgress,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Transistor audio upload failed";
    throw new Error(`Transistor audio upload failed: ${message}`);
  }

  // 3. Create the episode with the uploaded audio URL
  console.log("[transistor] Creating episode...");

  // Transistor has no API field for chapters — including them in the
  // description just clutters the show notes without populating the
  // chapter UI.  Keep the description clean.
  const episodeData: Record<string, unknown> = {
    show_id: transistorShowId,
    title,
    description: description.replace(/\n/g, "<br>"), // Convert newlines to HTML for Transistor
    audio_url: audioUrl,
  };

  // Optional fields
  if (author) episodeData.author = author;
  if (tags?.length) episodeData.keywords = tags.join(",");
  if (seasonNumber) episodeData.season = seasonNumber;
  if (episodeNumber) episodeData.number = episodeNumber;
  if (transcript) episodeData.transcript_text = transcript.replace(/\n/g, "<br>");
  // The video file is patched after create, never on this body. A create
  // that Transistor rejects because of video_url would lose the audio episode.
  if (youtubeVideoUrl) episodeData[placeYoutubeUrlIn] = youtubeVideoUrl;
  if (isExplicit !== undefined) episodeData.explicit = isExplicit;

  // Episode artwork — crop to square (Transistor requires 1:1 aspect ratio,
  // 1400×1400 min) and upload the processed version to GCS with a 4-hour
  // signed URL so Transistor has time to fetch it asynchronously.
  if (thumbnailGcsPath) {
    try {
      const squareUrl = await prepareTransistorImageUrl(thumbnailGcsPath);
      episodeData.image_url = squareUrl;
      console.log("[transistor] Setting square episode artwork from GCS:", thumbnailGcsPath);
    } catch (e) {
      console.warn("[transistor] Could not prepare thumbnail:", e);
    }
  }

  console.log("[transistor] Episode fields:", Object.keys(episodeData).join(", "));

  const episodePayload = { episode: episodeData };

  const createRes = await fetch(`${BASE_URL}/episodes`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(episodePayload),
  });

  if (!createRes.ok) {
    const errorText = await createRes.text();
    throw new Error(
      `Transistor episode creation failed (${createRes.status}): ${errorText}`
    );
  }

  const createData = await createRes.json();
  const episodeId = createData.data?.id;

  if (!episodeId) {
    throw new Error("Transistor did not return an episode ID.");
  }

  // Attach the video file before publish. Transistor sends a video episode
  // to Spotify at publish time when Spotify video is on; a file added later
  // can stay audio-only there until someone clicks Publish Video. A failed
  // attach must not stop the audio publish below, and must not create a
  // second episode.
  let videoAttachment: TransistorUploadResult["videoAttachment"];
  if (params.videoFileUrl) {
    try {
      await attachTransistorEpisodeVideo({
        wpShowId,
        episodeId: String(episodeId),
        videoFileUrl: params.videoFileUrl,
        apiKey,
      });
      videoAttachment = { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Transistor video attach failed";
      console.error(
        `[transistor] Video was not attached to episode ${episodeId}; audio will still publish: ${message}`
      );
      videoAttachment = { ok: false, error: message };
    }
  }

  // 4. Publish or schedule the episode (Transistor creates as draft by default)
  if (isDraft) {
    console.log(`[transistor] Episode ${episodeId} left as draft (isDraft=true)`);
  } else if (scheduledAt) {
    console.log(`[transistor] Scheduling episode ${episodeId} for ${scheduledAt}`);
    const publishRes = await fetch(`${BASE_URL}/episodes/${episodeId}/publish`, {
      method: "PATCH",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        episode: { status: "scheduled", published_at: scheduledAt },
      }),
    });

    if (!publishRes.ok) {
      const body = await publishRes.text().catch(() => "");
      // Surface as a failure — silently leaving the episode as a draft made
      // the portal show "completed" while nothing was scheduled.
      throw new Error(
        `Transistor episode ${episodeId} was created and audio uploaded, but scheduling failed (${publishRes.status}). It remains a draft — publish it in Transistor or retry. ${body.slice(0, 300)}`
      );
    }
  } else {
    console.log(`[transistor] Publishing episode ${episodeId}...`);
    const publishRes = await fetch(`${BASE_URL}/episodes/${episodeId}/publish`, {
      method: "PATCH",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        episode: { status: "published" },
      }),
    });

    if (!publishRes.ok) {
      const body = await publishRes.text().catch(() => "");
      // Surface as a failure — silently leaving the episode as a draft made
      // the portal show "completed" while nothing went live.
      throw new Error(
        `Transistor episode ${episodeId} was created and audio uploaded, but publishing failed (${publishRes.status}). It remains a draft — publish it in Transistor or retry. ${body.slice(0, 300)}`
      );
    }
  }

  const statusLabel = isDraft ? "drafted" : scheduledAt ? "scheduled" : "published";
  const shareUrl =
    createData.data?.attributes?.share_url ??
    `https://share.transistor.fm/s/${episodeId}`;

  console.log(`[transistor] Episode ${statusLabel}: ${shareUrl}`);

  return {
    episodeId: String(episodeId),
    episodeUrl: shareUrl,
    ...(videoAttachment ? { videoAttachment } : {}),
  };
}

/**
 * Point an existing episode at a video file via episode[video_url].
 *
 * Reads the episode first. A YouTube or Vimeo page in video_url does not
 * count: that field is the video file. An episode that already has a file,
 * an HLS manifest, or video_processing in flight is left alone so a retry
 * does not upload the video a second time.
 */
export async function attachTransistorEpisodeVideo(params: {
  wpShowId: number;
  episodeId: string;
  videoFileUrl: string;
  apiKey?: string;
}): Promise<"attached" | "already-present"> {
  const { wpShowId, episodeId, videoFileUrl } = params;
  const apiKey = params.apiKey ?? (await getTransistorApiKey(wpShowId));
  if (!apiKey) {
    throw new Error(
      `No Transistor API key found for show ${wpShowId}. Cannot attach episode video.`
    );
  }

  const existing = await fetch(`${BASE_URL}/episodes/${episodeId}`, {
    headers: { "x-api-key": apiKey },
  });
  if (existing.ok) {
    const body = await existing.json().catch(() => null);
    const attributes = body?.data?.attributes;
    if (episodeHasAttachedVideo(attributes)) {
      console.log(
        `[transistor] Episode ${episodeId} already has a video file; not attaching again.`
      );
      return "already-present";
    }
  } else {
    console.warn(
      `[transistor] Could not read episode ${episodeId} before attaching video (${existing.status}); trying the update.`
    );
  }

  const res = await fetch(`${BASE_URL}/episodes/${episodeId}`, {
    method: "PATCH",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ episode: { video_url: videoFileUrl } }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Transistor video_url update failed (${res.status}) for episode ${episodeId}: ${body.slice(0, 300)}`
    );
  }

  console.log(`[transistor] Episode ${episodeId} video file attached`);
  return "attached";
}

/**
 * Point a Transistor episode's website / RSS `<link>` at the SWM episode
 * permalink. Transistor's `alternate_url` overrides `share_url` in the feed,
 * which is what aggregators cite when the link is left on share.transistor.fm.
 *
 * Call this after WordPress returns `post.link`. The show episode uses that
 * show's API key (network default when the show has no override). A Sunset
 * Lounge network cross-post is a different episode id and must be updated
 * with the network key (`wpShowId` 0).
 */
export async function setTransistorEpisodeWebsite(params: {
  wpShowId: number;
  episodeId: string;
  websiteUrl: string;
}): Promise<void> {
  const { wpShowId, episodeId, websiteUrl } = params;
  if (!websiteUrl) return;

  const apiKey = await getTransistorApiKey(wpShowId);
  if (!apiKey) {
    throw new Error(
      `No Transistor API key found for show ${wpShowId}. Cannot set episode website.`
    );
  }

  const res = await fetch(`${BASE_URL}/episodes/${episodeId}`, {
    method: "PATCH",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ episode: { alternate_url: websiteUrl } }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Transistor alternate_url update failed (${res.status}) for episode ${episodeId}: ${body.slice(0, 300)}`
    );
  }

  console.log(
    `[transistor] Episode ${episodeId} website set to ${websiteUrl}`
  );
}
