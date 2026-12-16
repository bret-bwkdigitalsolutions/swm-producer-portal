"use client";

import { useActionState, useState, useEffect, useCallback } from "react";
import {
  updateAiSuggestion,
  retryPlatform,
  retryTransistorVideo,
  retryWebsiteAsOg,
  deleteJob,
} from "./actions";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  liveStreamReplacementNote,
  readSupersedeDropped,
  readSupersedesLivePostId,
} from "@/lib/live-stream-note";
import { extractYoutubeVideoId, youtubeWatchUrl } from "@/lib/youtube-url";
import {
  shouldRetryTransistorVideo,
  transistorVideoStatusNote,
} from "@/lib/platforms/transistor-video";
import {
  ArrowLeftIcon,
  CheckIcon,
  XIcon,
  RefreshCwIcon,
  ExternalLinkIcon,
  Loader2Icon,
  MonitorPlayIcon,
  RadioIcon,
  HeadphonesIcon,
  CastIcon,
  GlobeIcon,
  SparklesIcon,
  FileTextIcon,
  BookOpenIcon,
  ListIcon,
  Trash2Icon,
} from "lucide-react";

interface Platform {
  id: string;
  platform: string;
  status: string;
  error: string | null;
  externalId: string | null;
  externalUrl: string | null;
  completedAt: string | null;
}

interface AiSuggestion {
  id: string;
  type: string;
  content: string;
  accepted: boolean;
}

interface SerializedJob {
  id: string;
  title: string;
  showName: string;
  status: string;
  isPremium: boolean;
  isOg: boolean;
  canRetryAsOg: boolean;
  errorMessage: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  platforms: Platform[];
  aiSuggestions: AiSuggestion[];
}

const PLATFORM_ICONS: Record<string, React.ReactNode> = {
  youtube: <MonitorPlayIcon className="size-4" />,
  spotify: <RadioIcon className="size-4" />,
  apple: <HeadphonesIcon className="size-4" />,
  transistor: <CastIcon className="size-4" />,
  website: <GlobeIcon className="size-4" />,
};

const PLATFORM_LABELS: Record<string, string> = {
  youtube: "YouTube",
  spotify: "Spotify",
  apple: "Apple Podcasts",
  transistor: "Transistor",
  website: "Website",
};

const STATUS_COLORS: Record<string, string> = {
  queued: "bg-muted text-muted-foreground",
  uploading: "bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300",
  processing: "bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300",
  completed: "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300",
  failed: "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300",
  pending: "bg-muted text-muted-foreground",
  awaiting_review: "bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300",
};

const STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  uploading: "Uploading",
  processing: "Processing",
  completed: "Completed",
  failed: "Failed",
  pending: "Pending",
  awaiting_review: "Awaiting Review",
};

const SUGGESTION_ICONS: Record<string, React.ReactNode> = {
  chapters: <ListIcon className="size-4" />,
  summary: <FileTextIcon className="size-4" />,
  blog: <BookOpenIcon className="size-4" />,
};

const SUGGESTION_LABELS: Record<string, string> = {
  chapters: "Chapter Suggestions",
  summary: "Description",
  blog: "Blog Recommendations",
};

function PlatformStatusRow({
  platform,
  note,
  canRetryAsOg,
  isOg = false,
  transistorVideoRetry = null,
}: {
  platform: Platform;
  note?: string | null;
  canRetryAsOg?: boolean;
  isOg?: boolean;
  transistorVideoRetry?: { jobId: string } | null;
}) {
  const [retryState, retryAction, isRetrying] = useActionState(retryPlatform, {});
  const [videoRetryState, videoRetryAction, isVideoRetrying] = useActionState(
    retryTransistorVideo,
    {}
  );
  const [ogState, ogAction, isOgRetrying] = useActionState(retryWebsiteAsOg, {});

  const showOgRetry =
    canRetryAsOg && platform.platform === "website" && platform.status === "failed";
  // YouTube, Transistor, and the coming-soon video platforms cannot be retried
  // for The OG. The processor rejects them, so the button would do nothing.
  const retryApplies = !isOg || platform.platform === "website";

  return (
    <div className="rounded-lg border px-4 py-3">
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <span className="text-muted-foreground">
          {PLATFORM_ICONS[platform.platform]}
        </span>
        <div>
          <p className="text-sm font-medium">
            {PLATFORM_LABELS[platform.platform] ?? platform.platform}
          </p>
          {note && (
            <p className="text-xs text-muted-foreground">{note}</p>
          )}
          {platform.error && (
            <p className="text-xs text-destructive">{platform.error}</p>
          )}
          {ogState.message && (
            <p className={`text-xs ${ogState.success ? "text-green-700" : "text-destructive"}`}>
              {ogState.message}
            </p>
          )}
          {videoRetryState.message && (
            <p className={`text-xs ${videoRetryState.success ? "text-green-700" : "text-destructive"}`}>
              {videoRetryState.message}
            </p>
          )}
          {platform.completedAt && (
            <p className="text-xs text-muted-foreground">
              Completed{" "}
              {new Date(platform.completedAt).toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Badge className={STATUS_COLORS[platform.status] ?? ""}>
          {STATUS_LABELS[platform.status] ?? platform.status}
        </Badge>

        {platform.externalUrl && (
          <a
            href={platform.externalUrl}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground transition-colors hover:text-foreground"
          >
            <ExternalLinkIcon className="size-4" />
          </a>
        )}

        {transistorVideoRetry && (
          <form action={videoRetryAction}>
            <input type="hidden" name="job_id" value={transistorVideoRetry.jobId} />
            <Button type="submit" variant="outline" size="sm" disabled={isVideoRetrying}>
              {isVideoRetrying ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <RefreshCwIcon className="size-3.5" />
              )}
              Retry video
            </Button>
          </form>
        )}

        {platform.status === "failed" && retryApplies && !showOgRetry && (
          <form action={retryAction}>
            <input type="hidden" name="platform_job_id" value={platform.id} />
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={isRetrying}
            >
              {isRetrying ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <RefreshCwIcon className="size-3.5" />
              )}
              Retry
            </Button>
          </form>
        )}
        {platform.status === "failed" && retryApplies && showOgRetry && !isOgRetrying && !isRetrying && (
          <form action={retryAction}>
            <input type="hidden" name="platform_job_id" value={platform.id} />
            <Button type="submit" variant="outline" size="sm">
              <RefreshCwIcon className="size-3.5" />
              Retry
            </Button>
          </form>
        )}
        {platform.status === "failed" && showOgRetry && isRetrying && (
          <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2Icon className="size-3.5 animate-spin" />
            Retrying
          </p>
        )}
      </div>
    </div>
    {showOgRetry && !isRetrying && (
      <form
        action={ogAction}
        className="mt-3 space-y-2 border-t pt-3"
        onSubmit={(event) => {
          if (isOgRetrying) event.preventDefault();
        }}
      >
        {isOgRetrying ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2Icon className="size-3.5 animate-spin" />
            Retrying as The OG...
          </p>
        ) : (
          <>
            <Label htmlFor={`og-vimeo-${platform.id}`} className="text-xs">
              Vimeo URL for The OG
            </Label>
            <Input
              id={`og-vimeo-${platform.id}`}
              name="og_vimeo_url"
              type="url"
              required
              placeholder="https://vimeo.com/123456789/abcdef"
            />
            <input type="hidden" name="platform_job_id" value={platform.id} />
            <p className="text-xs text-muted-foreground">
              Paste the Vimeo link already uploaded. The portal keeps this job&apos;s title and description and does not change the video.
            </p>
            <Button type="submit" size="sm">
              <RefreshCwIcon className="size-3.5" />
              Retry as The OG
            </Button>
          </>
        )}
      </form>
    )}
    </div>
  );
}

function AiSuggestionCard({ suggestion }: { suggestion: AiSuggestion }) {
  const [state, formAction, isPending] = useActionState(updateAiSuggestion, {});

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">
            {SUGGESTION_ICONS[suggestion.type]}
          </span>
          <CardTitle className="text-base">
            {SUGGESTION_LABELS[suggestion.type] ?? suggestion.type}
          </CardTitle>
          {suggestion.accepted && (
            <Badge className="bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300">
              Accepted
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <form action={formAction}>
          <input type="hidden" name="suggestion_id" value={suggestion.id} />
          <Textarea
            name="edited_content"
            defaultValue={suggestion.content}
            rows={6}
            className="font-mono text-sm"
          />

          {state.message && (
            <p
              className={`mt-2 text-sm ${state.success ? "text-green-700 dark:text-green-400" : "text-destructive"}`}
            >
              {state.message}
            </p>
          )}

          <div className="mt-3 flex gap-2">
            <Button
              type="submit"
              name="action"
              value="accept"
              size="sm"
              disabled={isPending}
            >
              {isPending ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <CheckIcon className="size-3.5" />
              )}
              Accept
            </Button>
            <Button
              type="submit"
              name="action"
              value="reject"
              variant="outline"
              size="sm"
              disabled={isPending}
            >
              <XIcon className="size-3.5" />
              Reject
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

const TERMINAL_STATUSES = ["completed", "failed"];
const POLL_INTERVAL_MS = 5_000;

export function JobDetailView({ job }: { job: SerializedJob }) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [liveStatus, setLiveStatus] = useState(job.status);
  const [livePlatforms, setLivePlatforms] = useState(job.platforms);
  const [liveVerifications, setLiveVerifications] = useState<TierResult[] | null>(
    (job.metadata.verifications as TierResult[] | undefined) ?? null
  );
  const [supersedesLivePostId, setSupersedesLivePostId] = useState<number | null>(
    readSupersedesLivePostId(job.metadata.supersedesLivePostId)
  );
  const [supersedeDropped, setSupersedeDropped] = useState(
    readSupersedeDropped(job.metadata.supersedeDropped)
  );

  const isTerminal = TERMINAL_STATUSES.includes(liveStatus);
  // Verification fires up to 30 min after distribution completes, so keep
  // polling until tier 4 has run (or 35 min from job creation as a backstop).
  const verificationsComplete =
    Array.isArray(liveVerifications) &&
    [1, 2, 3, 4].every((t) => liveVerifications.some((v) => v.tier === t));

  const pollStatus = useCallback(async () => {
    try {
      const res = await fetch(`/api/distribute/${job.id}/status`);
      if (!res.ok) return;
      const data = await res.json();
      setLiveStatus(data.status);
      setLivePlatforms(data.platforms);
      if (data.verifications !== undefined) setLiveVerifications(data.verifications);
      if ("supersedesLivePostId" in data) {
        setSupersedesLivePostId(
          readSupersedesLivePostId(data.supersedesLivePostId)
        );
      }
      if ("supersedeDropped" in data) {
        setSupersedeDropped(readSupersedeDropped(data.supersedeDropped));
      }
    } catch {
      // Silently ignore — next poll will retry
    }
  }, [job.id]);

  useEffect(() => {
    if (isTerminal && verificationsComplete) return;
    const interval = setInterval(pollStatus, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [isTerminal, verificationsComplete, pollStatus]);

  const metadata = job.metadata;
  const description = (metadata.description as string) ?? "";
  const tags = (metadata.tags as string[]) ?? [];
  const videoFileName = (metadata.videoFileName as string) ?? "";
  const scheduleMode = (metadata.scheduleMode as string) ?? "now";
  const scheduledAt = (metadata.scheduledAt as string) ?? null;
  const enteredLiveVideoId =
    typeof metadata.liveYoutubeVideoId === "string"
      ? metadata.liveYoutubeVideoId.trim()
      : "";
  const enteredLiveStreamUrl =
    typeof metadata.liveStreamUrl === "string" ? metadata.liveStreamUrl.trim() : "";
  const liveStreamHref =
    youtubeWatchUrl(enteredLiveVideoId) ??
    youtubeWatchUrl(extractYoutubeVideoId(enteredLiveStreamUrl) ?? "");

  const createdDate = new Date(job.createdAt).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  async function handleDelete() {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    await deleteJob(job.id);
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <Link
            href="/dashboard/distribute"
            className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeftIcon className="size-3.5" />
            Back to distributions
          </Link>
          <h2 className="text-2xl font-bold">{job.title}</h2>
          <p className="text-sm text-muted-foreground">
            {job.showName} &middot; {createdDate}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge className={STATUS_COLORS[liveStatus] ?? ""}>
            {STATUS_LABELS[liveStatus] ?? liveStatus}
          </Badge>
          <Button
            variant="outline"
            size="sm"
            disabled={deleting}
            onClick={handleDelete}
            className={confirmDelete ? "border-destructive text-destructive hover:bg-destructive hover:text-destructive-foreground" : ""}
          >
            {deleting ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <Trash2Icon className="size-3.5" />
            )}
            {confirmDelete ? "Confirm delete" : "Delete"}
          </Button>
        </div>
      </div>

      {/* Failure detail — surfaces the persisted analyze/processor error so
          post-mortems don't depend on Railway log retention. */}
      {liveStatus === "failed" && job.errorMessage && (
        <Card className="border-destructive/50 bg-destructive/5">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm text-destructive">
              Failure detail
            </CardTitle>
          </CardHeader>
          <CardContent>
            <pre className="whitespace-pre-wrap break-words text-xs text-destructive/90">
              {job.errorMessage}
            </pre>
          </CardContent>
        </Card>
      )}

      {job.isOg && (
        <div className="rounded-md border border-primary/20 bg-primary/5 p-3 text-sm">
          <strong>The OG.</strong> This episode is members-only. It uses a Vimeo URL you already uploaded and appears on the members page. It is not posted to YouTube or the public podcast.
        </div>
      )}

      {/* Premium YouTube Studio reminder */}
      {job.isPremium && livePlatforms.some(p => p.platform === "youtube" && p.status === "completed") && (
        <div className="rounded-md bg-amber-50 border border-amber-200 p-3 text-sm text-amber-800">
          <strong>Premium content:</strong> This video was uploaded as unlisted.
          To restrict to channel members, set it to &quot;Members only&quot; in YouTube Studio.
        </div>
      )}

      {/* Metadata card */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Episode Details</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {description && (
            <div>
              <p className="font-medium text-muted-foreground">Description</p>
              <p className="mt-1 whitespace-pre-wrap">{description}</p>
            </div>
          )}
          {tags.length > 0 && (
            <div>
              <p className="font-medium text-muted-foreground">Tags</p>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {tags.map((tag) => (
                  <Badge key={tag} variant="secondary">
                    {tag}
                  </Badge>
                ))}
              </div>
            </div>
          )}
          {videoFileName && (
            <div>
              <p className="font-medium text-muted-foreground">Video File</p>
              <p className="mt-1">{videoFileName}</p>
            </div>
          )}
          {scheduleMode === "schedule" && scheduledAt && (
            <div>
              <p className="font-medium text-muted-foreground">Scheduled For</p>
              <p className="mt-1">
                {new Date(scheduledAt).toLocaleDateString("en-US", {
                  month: "long",
                  day: "numeric",
                  year: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </p>
            </div>
          )}
          {liveStreamHref && (
            <div>
              <p className="font-medium text-muted-foreground">Live stream URL</p>
              <p className="mt-1">
                <a
                  href={liveStreamHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="break-all text-primary underline-offset-2 hover:underline"
                >
                  {liveStreamHref}
                </a>
              </p>
            </div>
          )}
          {/* The replacement sentence is stored only after a 201 that echoed
              `_swm_supersedes`. A dropped key sets supersedeDropped and
              leaves the post id unset. */}
          {supersedeDropped ? (
            <div>
              <p className="font-medium text-muted-foreground">Live stream</p>
              <p className="mt-1">
                WordPress did not keep the live-stream replacement.
              </p>
            </div>
          ) : supersedesLivePostId != null ? (
            <div>
              <p className="font-medium text-muted-foreground">Live stream</p>
              <p className="mt-1">
                {liveStreamReplacementNote(supersedesLivePostId)}
              </p>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Platform statuses */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Platform Status</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {livePlatforms.map((platform) => (
            <PlatformStatusRow
              key={platform.id}
              platform={platform}
              canRetryAsOg={job.canRetryAsOg}
              isOg={job.isOg}
              transistorVideoRetry={
                platform.platform === "transistor" &&
                job.status !== "processing" &&
                shouldRetryTransistorVideo(job.metadata)
                  ? { jobId: job.id }
                  : null
              }
              note={
                platform.platform === "transistor"
                  ? transistorVideoStatusNote(job.metadata)
                  : platform.platform === "website" && supersedeDropped
                  ? "WordPress did not keep the live-stream replacement."
                  : platform.platform === "website" &&
                      supersedesLivePostId != null
                    ? liveStreamReplacementNote(supersedesLivePostId)
                    : null
              }
            />
          ))}
        </CardContent>
      </Card>

      {/* Post-distribution verification — tiered checks at 30s/2m/10m/30m */}
      <VerificationPanel verifications={liveVerifications} platforms={livePlatforms} />

      {/* AI suggestions (description, chapters, blog) are reviewed during
          distribution and managed in Admin > Blog Ideas — no need to show
          them again on this status page. */}
    </div>
  );
}

const TIER_LABELS: Record<number, { label: string; whenLabel: string }> = {
  1: { label: "Smoke",      whenLabel: "30 sec" },
  2: { label: "Metadata",   whenLabel: "2 min" },
  3: { label: "Processing", whenLabel: "10 min" },
  4: { label: "Public URL", whenLabel: "30 min" },
};

interface PlatformTierResult {
  platform: string;
  passed: boolean;
  issues: Array<{ platform: string; field: string; expected: string; actual: string }>;
}
interface TierResult {
  tier: 1 | 2 | 3 | 4;
  ranAt: string;
  platforms: PlatformTierResult[];
}

function VerificationPanel({
  verifications,
  platforms,
}: {
  verifications: TierResult[] | null;
  platforms: Array<{ platform: string; status: string }>;
}) {
  const tierResults = verifications ?? [];
  const completedPlatforms = platforms.filter((p) => p.status === "completed");

  if (completedPlatforms.length === 0) return null;

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Verification</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-muted-foreground">
                <th className="pb-2 text-left font-medium">Platform</th>
                {[1, 2, 3, 4].map((t) => (
                  <th key={t} className="pb-2 text-center font-medium">
                    {TIER_LABELS[t].label}
                    <div className="text-[10px] font-normal opacity-70">
                      ({TIER_LABELS[t].whenLabel})
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {completedPlatforms.map((p) => (
                <tr key={p.platform} className="border-t">
                  <td className="py-2 font-medium capitalize">{p.platform}</td>
                  {[1, 2, 3, 4].map((tier) => {
                    const tierEntry = tierResults.find((v) => v.tier === tier);
                    const platRes = tierEntry?.platforms.find(
                      (pl) => pl.platform === p.platform
                    );
                    let cell: React.ReactNode;
                    if (!tierEntry) {
                      cell = <span className="text-muted-foreground">—</span>;
                    } else if (!platRes) {
                      cell = <span className="text-muted-foreground">—</span>;
                    } else if (platRes.passed) {
                      cell = <span className="text-green-600">✓</span>;
                    } else {
                      cell = (
                        <span
                          className="text-red-600"
                          title={platRes.issues
                            .map((i) => `${i.field}: expected "${i.expected}", got "${i.actual}"`)
                            .join("\n")}
                        >
                          ✗
                        </span>
                      );
                    }
                    return (
                      <td key={tier} className="py-2 text-center">
                        {cell}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-[11px] text-muted-foreground">
          ✓ passed · ✗ failed (hover for details) · — not yet run
        </p>
      </CardContent>
    </Card>
  );
}
