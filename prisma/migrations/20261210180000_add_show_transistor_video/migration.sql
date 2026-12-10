-- Per-show switch for sending a producer video file to Transistor.
-- Default off so existing shows keep today's audio-only distribution.
ALTER TABLE "show_metadata" ADD COLUMN "transistorVideoEnabled" BOOLEAN NOT NULL DEFAULT false;
