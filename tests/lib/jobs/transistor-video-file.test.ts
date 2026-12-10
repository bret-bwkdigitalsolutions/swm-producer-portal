import { describe, expect, it, vi } from "vitest";
import { prepareTransistorVideoFile } from "@/lib/jobs/transistor-video-file";
import type { TransistorVideoFileDeps } from "@/lib/jobs/transistor-video-file";
import { TRANSISTOR_VIDEO_MAX_BYTES } from "@/lib/platforms/transistor-video";

function deps(overrides: Partial<TransistorVideoFileDeps> = {}): TransistorVideoFileDeps {
  return {
    objectSize: vi.fn().mockResolvedValue(800_000_000),
    fuseSize: vi.fn().mockResolvedValue(800_000_000),
    signUrl: vi.fn().mockResolvedValue("https://storage.example/signed"),
    probeDuration: vi.fn().mockResolvedValue(3600),
    encode: vi.fn().mockResolvedValue(undefined),
    uploadFile: vi.fn().mockResolvedValue(undefined),
    deleteObject: vi.fn().mockResolvedValue(undefined),
    outputBucket: () => "regional-bucket",
    makeTempOutput: vi.fn().mockResolvedValue({
      file: "/tmp/episode.mp4",
      cleanup: vi.fn().mockResolvedValue(undefined),
    }),
    ...overrides,
  };
}

describe("prepareTransistorVideoFile", () => {
  it("signs an mp4 that is already under 5 GB and does not encode it", async () => {
    const fake = deps();
    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/episode.mp4",
        bucket: "legacy",
        fusePath: null,
        urlOnlySource: false,
        canEncode: false,
      },
      fake
    );

    expect(result.videoFileUrl).toBe("https://storage.example/signed");
    expect(result.record).toMatchObject({ status: "ready", method: "passthrough" });
    expect(fake.signUrl).toHaveBeenCalledWith("uploads/2026/03/episode.mp4", "legacy");
    expect(fake.encode).not.toHaveBeenCalled();
  });

  it("skips a URL-only source without reading GCS", async () => {
    const fake = deps();
    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/audio.mp3",
        fusePath: null,
        urlOnlySource: true,
        canEncode: true,
      },
      fake
    );

    expect(result.videoFileUrl).toBeUndefined();
    expect(result.record.status).toBe("skipped");
    expect(result.record.reason).toMatch(/audio only/i);
    expect(fake.objectSize).not.toHaveBeenCalled();
    expect(fake.encode).not.toHaveBeenCalled();
  });

  it("skips a 90 GB file when re-encoding is not available", async () => {
    const fake = deps({ objectSize: vi.fn().mockResolvedValue(90_000_000_000) });
    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/episode.mp4",
        fusePath: null,
        urlOnlySource: false,
        canEncode: false,
      },
      fake
    );

    expect(result.record.status).toBe("skipped");
    expect(result.record.reason).toMatch(/90 GB/);
    expect(result.record.reason).toMatch(/Audio was still published/);
    expect(fake.encode).not.toHaveBeenCalled();
  });

  it("re-encodes from the mount, uploads the mp4, and signs that object", async () => {
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const fake = deps({
      objectSize: vi.fn().mockResolvedValue(null),
      fuseSize: vi.fn()
        .mockResolvedValueOnce(90_000_000_000)
        .mockResolvedValueOnce(2_000_000_000),
      makeTempOutput: vi.fn().mockResolvedValue({ file: "/tmp/episode.mp4", cleanup }),
    });

    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/episode.mp4",
        bucket: "regional",
        fusePath: "/mnt/regional/uploads/2026/03/episode.mp4",
        urlOnlySource: false,
        canEncode: true,
      },
      fake
    );

    expect(fake.encode).toHaveBeenCalledWith(
      "/mnt/regional/uploads/2026/03/episode.mp4",
      "/tmp/episode.mp4",
      5000
    );
    expect(fake.uploadFile).toHaveBeenCalledWith(
      "/tmp/episode.mp4",
      "uploads/2026/03/episode.transistor.mp4",
      "regional-bucket"
    );
    expect(fake.signUrl).toHaveBeenCalledWith(
      "uploads/2026/03/episode.transistor.mp4",
      "regional-bucket"
    );
    expect(result.record).toMatchObject({ status: "ready", method: "encode", bytes: 2_000_000_000 });
    expect(cleanup).toHaveBeenCalled();
  });

  it("reuses an encode that is already under the limit", async () => {
    const fake = deps({
      fuseSize: vi.fn().mockResolvedValue(90_000_000_000),
      objectSize: vi.fn().mockImplementation(async (path: string) =>
        path.endsWith(".transistor.mp4") ? 1_500_000_000 : 90_000_000_000
      ),
    });

    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/episode.mp4",
        fusePath: "/mnt/episode.mp4",
        urlOnlySource: false,
        canEncode: true,
      },
      fake
    );

    expect(fake.encode).not.toHaveBeenCalled();
    expect(result.record.reason).toMatch(/Reused/);
    expect(result.videoFileUrl).toBe("https://storage.example/signed");
  });

  it("does not upload an encode that is still over 5 GB", async () => {
    const fake = deps({
      objectSize: vi.fn().mockResolvedValue(null),
      fuseSize: vi.fn()
        .mockResolvedValueOnce(90_000_000_000)
        .mockResolvedValueOnce(TRANSISTOR_VIDEO_MAX_BYTES + 1),
    });

    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/episode.mp4",
        fusePath: "/mnt/episode.mp4",
        urlOnlySource: false,
        canEncode: true,
      },
      fake
    );

    expect(result.videoFileUrl).toBeUndefined();
    expect(result.record.status).toBe("skipped");
    expect(fake.uploadFile).not.toHaveBeenCalled();
  });

  it("does not start a re-encode when the caller asks to publish audio first", async () => {
    const fake = deps({
      fuseSize: vi.fn().mockResolvedValue(90_000_000_000),
      objectSize: vi.fn().mockResolvedValue(null),
    });

    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/episode.mp4",
        fusePath: "/mnt/episode.mp4",
        urlOnlySource: false,
        canEncode: true,
        deferEncode: true,
      },
      fake
    );

    expect(result.encodeDeferred).toBe(true);
    expect(result.record.status).toBe("pending");
    expect(result.videoFileUrl).toBeUndefined();
    expect(fake.encode).not.toHaveBeenCalled();
    expect(fake.makeTempOutput).not.toHaveBeenCalled();
  });

  it("returns a failure record when encoding throws", async () => {
    const fake = deps({
      objectSize: vi.fn().mockResolvedValue(null),
      fuseSize: vi.fn().mockResolvedValue(90_000_000_000),
      encode: vi.fn().mockRejectedValue(new Error("disk full")),
    });

    const result = await prepareTransistorVideoFile(
      {
        gcsPath: "uploads/2026/03/episode.mp4",
        fusePath: "/mnt/episode.mp4",
        urlOnlySource: false,
        canEncode: true,
      },
      fake
    );

    expect(result.record.status).toBe("failed");
    expect(result.record.reason).toMatch(/disk full/);
    expect(result.videoFileUrl).toBeUndefined();
  });
});
