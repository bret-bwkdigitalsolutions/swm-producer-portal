import { describe, expect, it } from "vitest";
import {
  TRANSISTOR_VIDEO_MAX_BYTES,
  buildTransistorEncodeArgs,
  decideTransistorVideo,
  derivedTransistorVideoPath,
  episodeHasAttachedVideo,
  finalizeTransistorVideoRecord,
  shouldRetryTransistorVideo,
  transistorVideoRecord,
  transistorVideoStatusNote,
  videoBitrateKbpsForDuration,
  videoExtension,
} from "@/lib/platforms/transistor-video";

const base = {
  urlOnlySource: false,
  hasVideoFile: true,
  extension: ".mp4",
  bytes: 800_000_000,
  canEncode: false,
  hasFusePath: false,
};

describe("decideTransistorVideo", () => {
  it("passes an mp4 under 5 GB through without encoding", () => {
    const decision = decideTransistorVideo(base);
    expect(decision.kind).toBe("passthrough");
  });

  it("passes a mov under 5 GB through", () => {
    const decision = decideTransistorVideo({ ...base, extension: ".MOV", bytes: 4_900_000_000 });
    expect(decision.kind).toBe("passthrough");
  });

  it("skips a YouTube or Vimeo source", () => {
    const decision = decideTransistorVideo({ ...base, urlOnlySource: true, hasVideoFile: false });
    expect(decision.kind).toBe("skip");
    expect(decision.reason).toMatch(/audio only/i);
  });

  it("skips an oversized file when this process cannot re-encode it", () => {
    const decision = decideTransistorVideo({
      ...base,
      bytes: 90_000_000_000,
      canEncode: false,
      hasFusePath: false,
    });
    expect(decision.kind).toBe("skip");
    expect(decision.reason).toMatch(/5 GB/);
    expect(decision.reason).toMatch(/Audio was still published/);
  });

  it("re-encodes an oversized file on the Cloud Run worker", () => {
    const decision = decideTransistorVideo({
      ...base,
      bytes: 90_000_000_000,
      canEncode: true,
      hasFusePath: true,
    });
    expect(decision.kind).toBe("encode");
  });

  it("does not re-encode an oversized file without the GCS mount", () => {
    const decision = decideTransistorVideo({
      ...base,
      bytes: 90_000_000_000,
      canEncode: true,
      hasFusePath: false,
    });
    expect(decision.kind).toBe("skip");
    expect(decision.reason).toMatch(/not on this worker's GCS mount/);
  });

  it("re-encodes a container Transistor does not accept", () => {
    const decision = decideTransistorVideo({
      ...base,
      extension: ".mkv",
      canEncode: true,
      hasFusePath: true,
    });
    expect(decision.kind).toBe("encode");
  });

  it("fails closed when the size cannot be read", () => {
    const decision = decideTransistorVideo({ ...base, bytes: null });
    expect(decision.kind).toBe("fail");
  });

  it("treats exactly 5 GB as inside the API limit", () => {
    const decision = decideTransistorVideo({ ...base, bytes: TRANSISTOR_VIDEO_MAX_BYTES });
    expect(decision.kind).toBe("passthrough");
  });
});

describe("video bitrate", () => {
  it("caps a one-hour episode at 5 Mbps", () => {
    expect(videoBitrateKbpsForDuration(60 * 60)).toBe(5000);
  });

  it("lowers the bitrate for a long episode so the file stays under 5 GB", () => {
    const kbps = videoBitrateKbpsForDuration(4 * 60 * 60);
    expect(kbps).not.toBeNull();
    const bytes = ((kbps! * 1000 + 160_000) * 4 * 60 * 60) / 8;
    expect(bytes).toBeLessThanOrEqual(TRANSISTOR_VIDEO_MAX_BYTES);
  });

  it("refuses a duration that cannot fit under 5 GB", () => {
    expect(videoBitrateKbpsForDuration(30 * 60 * 60)).toBeNull();
  });
});

describe("encode arguments", () => {
  it("uses the settings Transistor recommends", () => {
    const args = buildTransistorEncodeArgs("/in.mp4", "/out.mp4", 2500);
    expect(args).toEqual(expect.arrayContaining([
      "-c:v", "libx264",
      "-profile:v", "high",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "160k",
      "-movflags", "+faststart",
      "-map", "0:v:0",
      "-map", "0:a:0",
    ]));
    expect(args).toContain("scale=w=1920:h=1080:force_original_aspect_ratio=decrease:force_divisible_by=2");
    expect(args.at(-1)).toBe("/out.mp4");
  });
});

describe("paths", () => {
  it("derives a sibling mp4 and keeps the directory", () => {
    expect(derivedTransistorVideoPath("uploads/2026/03/episode.mkv")).toBe(
      "uploads/2026/03/episode.transistor.mp4"
    );
    expect(videoExtension("uploads/2026/03/episode.MOV")).toBe(".mov");
  });
});

describe("episode video detection", () => {
  it("does not treat a YouTube link as an attached video file", () => {
    expect(
      episodeHasAttachedVideo({
        video_url: "https://www.youtube.com/watch?v=abcdefghijk",
        video_processing: false,
      })
    ).toBe(false);
  });

  it("treats a file URL, HLS, or in-progress processing as attached", () => {
    expect(episodeHasAttachedVideo({ video_url: "https://storage.example/ep.mp4?sig=1" })).toBe(true);
    expect(episodeHasAttachedVideo({ hls_manifest_url: "https://media.transistor.fm/ep.m3u8" })).toBe(true);
    expect(episodeHasAttachedVideo({ video_processing: true })).toBe(true);
  });

  it("allows another attempt after a processing failure", () => {
    expect(
      episodeHasAttachedVideo({
        video_url: "https://storage.example/ep.mp4",
        processing_failure: "Video failed",
        video_processing: false,
      })
    ).toBe(false);
  });
});

describe("job record", () => {
  it("retries a failed or unfinished video and not a skip or a send", () => {
    const failed = {
      transistorVideo: transistorVideoRecord({ status: "failed", reason: "nope", at: "t" }),
    };
    expect(shouldRetryTransistorVideo(failed)).toBe(true);
    expect(shouldRetryTransistorVideo({
      transistorVideo: transistorVideoRecord({ status: "skipped", reason: "url", at: "t" }),
    })).toBe(false);
    expect(shouldRetryTransistorVideo({
      transistorVideo: transistorVideoRecord({ status: "sent", reason: "ok", at: "t" }),
    })).toBe(false);
    expect(shouldRetryTransistorVideo({})).toBe(false);
  });

  it("keeps a skip when audio publish returns no video attachment", () => {
    const skipped = transistorVideoRecord({ status: "skipped", reason: "No file.", at: "t" });
    expect(finalizeTransistorVideoRecord(skipped, undefined, "later").status).toBe("skipped");
  });

  it("marks a prepared file sent only after Transistor accepts it", () => {
    const ready = transistorVideoRecord({ status: "ready", reason: "fits", at: "t", method: "passthrough" });
    expect(finalizeTransistorVideoRecord(ready, { ok: true }, "later").status).toBe("sent");
    expect(finalizeTransistorVideoRecord(ready, { ok: false, error: "422" }, "later")).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("422"),
    });
  });

  it("explains a skip on the job page", () => {
    const note = transistorVideoStatusNote({
      transistorVideo: transistorVideoRecord({
        status: "skipped",
        reason: "No producer video file is available.",
        at: "t",
      }),
    });
    expect(note).toMatch(/Video was not sent/);
    expect(note).toMatch(/No producer video file/);
  });
});
