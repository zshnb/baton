import type { Activity } from "./types.ts";

const readTool = /(?:^|[._\s-])(?:read(?:[._\s-]+(?:file|text))?|view[._\s-]+file|open[._\s-]+file)(?=$|[._\s-])/i;

export function activityFiles(kind: Activity["kind"], label: string, data: unknown): string[] {
  const files = new Set<string>();

  function add(path: unknown) {
    if (typeof path === "string" && path.trim() && path.length <= 4096 && !path.includes("\0")
      && (!/^[a-z][a-z\d+.-]*:\/\//i.test(path) || /^file:\/\//i.test(path))) {
      files.add(path);
    }
  }

  function collect(value: unknown, depth = 0) {
    if (!value || typeof value !== "object" || depth > 2) return;
    const entry = value as Record<string, unknown>;
    for (const field of ["path", "Path", "file", "file_path", "filePath", "notebook_path"]) add(entry[field]);
    for (const field of ["changes", "locations"]) {
      if (Array.isArray(entry[field])) for (const item of entry[field].slice(0, 8)) collect(item, depth + 1);
    }
    for (const field of ["rawInput", "input", "arguments"]) {
      const input = entry[field];
      if (typeof input === "string" && input.startsWith("{")) {
        try { collect(JSON.parse(input), depth + 1); } catch { /* The tool may use a plain string. */ }
      } else collect(input, depth + 1);
    }
  }

  if (!data || typeof data !== "object") return [];
  const entry = data as Record<string, unknown>;
  if (kind === "file_change" || (kind === "tool" && (entry.kind === "read" || readTool.test(label)))) collect(entry);
  if (kind === "command" && Array.isArray(entry.commandActions)) {
    for (const action of entry.commandActions.slice(0, 8)) {
      if (action?.type === "read" && typeof action.path === "string") {
        const path = action.path;
        add(!path.startsWith("/") && typeof entry.cwd === "string" ? entry.cwd.replace(/\/$/, "") + "/" + path : path);
      }
    }
  }
  return [...files].slice(0, 8);
}

export function stepFilePaths(activity: Activity): string[] {
  if (activity.files) return activity.files;
  if (!activity.detail) return [];
  try { return activityFiles(activity.kind, activity.label, JSON.parse(activity.detail)); }
  catch { return []; }
}
