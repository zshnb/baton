import type { StreamMessage } from "./types.ts";
import { projectFileLocation, relativeProjectPath } from "./links.ts";

export type TurnProgress = { lastActivity: number; lastResult: number };

export function trackProgress(previous: TurnProgress, event: StreamMessage, now: number, workspace?: string): TurnProgress {
  let result = false;
  switch (event.type) {
    case "activity":
    case "command": {
      const step = event.activity;
      result = step?.kind === "file_change" && !!step.files?.some((file) => {
        const path = relativeProjectPath(projectFileLocation(file).path, workspace);
        return !path.startsWith("/") && !path.split("/").includes("..");
      });
      break;
    }
    case "text":
      result = !!event.text.trim();
      break;
    case "assistant_image":
    case "resolved":
    case "steer":
      result = true;
      break;
    case "interaction":
    case "reasoning":
      break;
    default:
      return previous;
  }
  // Keep streamed tokens from triggering a separate UI update per token.
  if (now - previous.lastActivity < 1000 && (!result || now - previous.lastResult < 1000)) return previous;
  return { lastActivity: now, lastResult: result ? now : previous.lastResult };
}

export function progressWarning(progress: TurnProgress, now: number, waiting: boolean) {
  if (waiting) return;
  if (now - progress.lastActivity >= 180_000) return "No activity for 3 minutes. Check the latest step.";
  if (now - progress.lastResult >= 600_000) return "No reply or project edit reported for 10 minutes. Check the latest steps.";
}
