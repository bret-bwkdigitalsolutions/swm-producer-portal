"use client";

import { useActionState } from "react";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { updateShowTransistorVideo } from "./actions";
import { Loader2Icon } from "lucide-react";

interface ShowTransistorVideoEditorProps {
  wpShowId: number;
  transistorVideoEnabled: boolean;
}

export function ShowTransistorVideoEditor({
  wpShowId,
  transistorVideoEnabled,
}: ShowTransistorVideoEditorProps) {
  const [state, formAction, isPending] = useActionState(updateShowTransistorVideo, {});

  return (
    <div className="space-y-2">
      <Label className="text-sm font-medium">Transistor video</Label>
      <p className="text-xs text-muted-foreground">
        Off until you turn it on. When on, a public episode uploaded as a video
        file is sent to this show&apos;s Transistor podcast as audio and as video.
        Premium, private, and OG episodes stay audio-only. A YouTube or Vimeo
        link stays audio-only. The Sunset Lounge network cross-post stays
        audio-only. This does not change the show inside Transistor.
      </p>
      <form action={formAction} className="space-y-3">
        <input type="hidden" name="wpShowId" value={wpShowId} />
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            id={`transistor-video-${wpShowId}`}
            name="transistorVideoEnabled"
            value="true"
            defaultChecked={transistorVideoEnabled}
            className="size-4"
          />
          <Label
            htmlFor={`transistor-video-${wpShowId}`}
            className="text-sm font-normal cursor-pointer"
          >
            Send video files to Transistor
          </Label>
        </div>
        <div className="flex items-center gap-2">
          <Button type="submit" variant="outline" size="sm" disabled={isPending}>
            {isPending ? <Loader2Icon className="size-4 animate-spin" /> : "Save"}
          </Button>
          {state.success && <span className="text-xs text-green-600">Saved</span>}
          {state.message && !state.success && (
            <span className="text-xs text-red-600">{state.message}</span>
          )}
        </div>
      </form>
    </div>
  );
}
