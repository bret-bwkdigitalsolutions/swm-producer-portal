import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/analytics/credentials", () => ({
  getTransistorApiKey: vi.fn().mockResolvedValue("test-key"),
  resolvePlatformId: vi.fn().mockResolvedValue("12345"),
  parseTransistorShowId: (value: string) => value,
}));

vi.mock("@/lib/gcs", () => ({
  generateSignedDownloadUrl: vi.fn().mockResolvedValue("https://storage.example/audio"),
}));

vi.mock("@/lib/image", () => ({
  prepareTransistorImageUrl: vi.fn(),
}));

vi.mock("@/lib/platforms/bounded-upload", () => ({
  uploadFromRemote: vi.fn().mockResolvedValue(undefined),
}));

import { uploadToTransistor } from "@/lib/platforms/transistor";

interface SeenRequest {
  url: string;
  method: string;
  body?: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const seen: SeenRequest[] = [];

function installFetch(options?: {
  videoPatchStatus?: number;
  existingVideo?: Record<string, unknown>;
}) {
  seen.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const href = String(url);
      seen.push({
        url: href,
        method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (href.includes("authorize_upload")) {
        return jsonResponse({
          data: {
            attributes: {
              upload_url: "https://upload.example/put",
              audio_url: "https://uploads.transistor.fm/audio.mp3",
            },
          },
        });
      }

      if (href.endsWith("/episodes") && method === "POST") {
        return jsonResponse({
          data: { id: "99", attributes: { share_url: "https://share.transistor.fm/s/99" } },
        });
      }

      if (href.endsWith("/episodes/99") && method === "GET") {
        return jsonResponse({
          data: {
            attributes: options?.existingVideo ?? {
              video_url: null,
              video_processing: false,
              hls_manifest_url: null,
            },
          },
        });
      }

      if (href.endsWith("/episodes/99") && method === "PATCH") {
        if (options?.videoPatchStatus && options.videoPatchStatus >= 400) {
          return new Response("video plan required", { status: options.videoPatchStatus });
        }
        return jsonResponse({ data: { id: "99" } });
      }

      if (href.endsWith("/publish") && method === "PATCH") {
        return jsonResponse({ data: { id: "99" } });
      }

      return new Response(`unexpected ${method} ${href}`, { status: 500 });
    })
  );
}

const audioParams = {
  wpShowId: 21,
  title: "Episode",
  description: "Notes",
  gcsAudioPath: "uploads/2026/03/episode.mp3",
  youtubeVideoUrl: "https://www.youtube.com/watch?v=abcdefghijk",
};

describe("uploadToTransistor video fields", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installFetch();
  });

  it("keeps a YouTube link in video_url when no video file is offered", async () => {
    const result = await uploadToTransistor(audioParams);

    expect(result).toEqual({
      episodeId: "99",
      episodeUrl: "https://share.transistor.fm/s/99",
    });
    const create = seen.find((call) => call.method === "POST");
    const body = JSON.parse(create?.body ?? "{}").episode;
    expect(body.audio_url).toBe("https://uploads.transistor.fm/audio.mp3");
    expect(body.video_url).toBe("https://www.youtube.com/watch?v=abcdefghijk");
    expect(body.youtube_url).toBeUndefined();
    expect(seen.some((call) => call.method === "PATCH" && !call.url.endsWith("/publish"))).toBe(
      false
    );
  });

  it("puts the YouTube link in youtube_url and the file in video_url before publish", async () => {
    const result = await uploadToTransistor({
      ...audioParams,
      placeYoutubeUrlIn: "youtube_url",
      videoFileUrl: "https://storage.example/episode.mp4?sig=1",
    });

    expect(result.videoAttachment).toEqual({ ok: true });
    const create = JSON.parse(
      seen.find((call) => call.method === "POST")?.body ?? "{}"
    ).episode;
    expect(create.audio_url).toBe("https://uploads.transistor.fm/audio.mp3");
    expect(create.youtube_url).toBe("https://www.youtube.com/watch?v=abcdefghijk");
    expect(create.video_url).toBeUndefined();

    const videoPatch = seen.find(
      (call) => call.method === "PATCH" && call.url.endsWith("/episodes/99")
    );
    expect(JSON.parse(videoPatch?.body ?? "{}")).toEqual({
      episode: { video_url: "https://storage.example/episode.mp4?sig=1" },
    });

    const publishAt = seen.findIndex((call) => call.url.endsWith("/publish"));
    const videoAt = seen.findIndex(
      (call) => call.method === "PATCH" && call.url.endsWith("/episodes/99")
    );
    expect(videoAt).toBeGreaterThan(-1);
    expect(publishAt).toBeGreaterThan(videoAt);
  });

  it("still publishes audio when the video update is rejected", async () => {
    installFetch({ videoPatchStatus: 422 });

    const result = await uploadToTransistor({
      ...audioParams,
      placeYoutubeUrlIn: "youtube_url",
      videoFileUrl: "https://storage.example/episode.mp4?sig=1",
    });

    expect(result.episodeId).toBe("99");
    expect(result.videoAttachment?.ok).toBe(false);
    if (result.videoAttachment && !result.videoAttachment.ok) {
      expect(result.videoAttachment.error).toMatch(/422/);
    }
    expect(seen.some((call) => call.url.endsWith("/publish"))).toBe(true);
  });

  it("does not patch video_url again when the episode already has a video file", async () => {
    installFetch({
      existingVideo: {
        video_url: "https://uploads.transistor.fm/already.mp4",
        video_processing: false,
        hls_manifest_url: null,
      },
    });

    const result = await uploadToTransistor({
      ...audioParams,
      videoFileUrl: "https://storage.example/episode.mp4?sig=1",
    });

    expect(result.videoAttachment).toEqual({ ok: true });
    expect(
      seen.some((call) => call.method === "PATCH" && call.url.endsWith("/episodes/99"))
    ).toBe(false);
    expect(seen.some((call) => call.url.endsWith("/publish"))).toBe(true);
  });
});
