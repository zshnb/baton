import { readFile, realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { maxPreviewImageBytes, type DisplayImageType } from "../src/images.ts";
import type { Turn } from "../src/types.ts";
import { attachmentName } from "./attachments.ts";
import { isIgnoredPath, readCheckpointFile } from "./git.ts";
import { resolveWorkspaceFile } from "./links.ts";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const jpegEoi = Buffer.from([0xff, 0xd9]);

function isSvgBuffer(data: Buffer): boolean {
  if (!data.length || data.includes(0)) return false;
  const sample = data.subarray(0, Math.min(data.length, 4096)).toString("utf8");
  let index = sample.startsWith("\uFEFF") ? 1 : 0;
  for (let steps = 0; steps < 32 && index < sample.length; steps++) {
    while (index < sample.length && /\s/.test(sample[index])) index++;
    if (sample.startsWith("<?xml", index)) {
      const end = sample.indexOf("?>", index + 5);
      if (end < 0) return false;
      index = end + 2;
      continue;
    }
    if (sample.startsWith("<!--", index)) {
      const end = sample.indexOf("-->", index + 4);
      if (end < 0) return false;
      index = end + 3;
      continue;
    }
    if (/^<!DOCTYPE\s+svg\b/i.test(sample.slice(index))) {
      const end = sample.indexOf(">", index + 9);
      if (end < 0) return false;
      index = end + 1;
      continue;
    }
    break;
  }
  if (!/^<svg(?=[\s>/])/i.test(sample.slice(index))) return false;
  const tail = data.subarray(Math.max(0, data.length - 4096)).toString("utf8");
  return /<\/svg\s*>/i.test(tail) || /\/>/.test(sample.slice(index));
}

export function sniffDisplayImageType(input: Uint8Array): DisplayImageType | undefined {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (data.length >= 24 && data.subarray(0, 8).equals(pngSignature) && data.toString("latin1", 12, 16) === "IHDR") {
    return "image/png";
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff && data.includes(jpegEoi, 2)) {
    return "image/jpeg";
  }
  if (data.length >= 16 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP"
    && data.readUInt32LE(4) + 8 <= data.length) {
    return "image/webp";
  }
  if (data.length >= 6) {
    const gif = data.toString("latin1", 0, 6);
    if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  }
  if (data.length >= 12 && data.toString("latin1", 4, 8) === "ftyp") {
    const boxSize = Math.min(data.readUInt32BE(0) || data.length, data.length, 64);
    const major = data.toString("latin1", 8, 12);
    if (major === "avif" || major === "avis") return "image/avif";
    if (major === "mif1" || major === "msf1") {
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        const brand = data.toString("latin1", offset, offset + 4);
        if (brand === "avif" || brand === "avis") return "image/avif";
      }
    }
  }
  if (data.length >= 14 && data[0] === 0x42 && data[1] === 0x4d && data.readUInt32LE(2) <= data.length) {
    return "image/bmp";
  }
  if (data.length >= 6 && data[0] === 0x00 && data[1] === 0x00 && data[2] === 0x01 && data[3] === 0x00
    && data.readUInt16LE(4) > 0) {
    return "image/x-icon";
  }
  if (isSvgBuffer(data)) return "image/svg+xml";
  return undefined;
}

export function encodeContentDispositionFilename(name: string): string {
  return encodeURIComponent(attachmentName(name)).replace(/[!'()*]/g,
    (character) => "%" + character.charCodeAt(0).toString(16));
}

export function sendImageResponse(
  res: ServerResponse,
  data: Uint8Array,
  mimeType: DisplayImageType,
  options: { immutable?: boolean; downloadName?: string } = {},
): void {
  const headers: Record<string, string | number> = {
    "Content-Type": mimeType,
    "Content-Length": data.byteLength,
    "Cache-Control": options.immutable && !options.downloadName ? "private, max-age=31536000, immutable" : "no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  if (mimeType === "image/svg+xml") {
    headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
  }
  if (options.downloadName) {
    headers["Content-Disposition"] = "attachment; filename*=UTF-8''" + encodeContentDispositionFilename(options.downloadName);
  }
  res.writeHead(200, headers);
  res.end(data);
}

type ParsedLocalImage = {
  stripped: string;
  rawPath: string;
  explicitAbsolute: boolean;
};

export function parseLocalImageSrc(src: string): ParsedLocalImage | undefined {
  const trimmed = src.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.includes("\0")) return undefined;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") return undefined;
      const rawPath = fileURLToPath(url);
      if (!rawPath || rawPath.includes("\0")) return undefined;
      return { stripped: trimmed.split(/[?#]/, 1)[0], rawPath, explicitAbsolute: true };
    } catch {
      return undefined;
    }
  }
  if (trimmed.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(trimmed)) return undefined;
  const stripped = trimmed.split(/[?#]/, 1)[0];
  let rawPath = stripped;
  try {
    rawPath = decodeURIComponent(stripped);
  } catch { /* Preserve original spelling for literal percent filenames. */ }
  if (!rawPath || rawPath.includes("\0")) return undefined;
  return { stripped, rawPath, explicitAbsolute: isAbsolute(rawPath) };
}

function insideRelative(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

const beforeBoundary = /[\s(["'`<@=:,;|（【「《：，；]/;
const afterBoundary = /[\s)\]"'`>,;?#:|）】」》，。；]/;

function containsPathToken(haystack: string, needle: string): boolean {
  if (!needle || !haystack) return false;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return false;
    const beforeOk = index === 0
      || beforeBoundary.test(haystack[index - 1])
      || haystack.slice(Math.max(0, index - 7), index).toLowerCase() === "file://"
      || haystack.slice(Math.max(0, index - 16), index).toLowerCase() === "file://localhost";
    const end = index + needle.length;
    const afterOk = end === haystack.length || afterBoundary.test(haystack[end]);
    if (beforeOk && afterOk) return true;
    from = index + 1;
  }
  return false;
}

export function isExternalPathReferenced(
  candidates: readonly string[],
  turns: readonly Pick<Turn, "prompt" | "answer" | "reasoning" | "steers" | "activities">[],
): boolean {
  const needles = [...new Set(candidates.flatMap((value) => {
    if (!value) return [];
    const jsonEscaped = JSON.stringify(value).slice(1, -1);
    return jsonEscaped === value ? [value] : [value, jsonEscaped];
  }))];
  for (const turn of turns) {
    const texts: string[] = [turn.prompt, turn.answer];
    if (turn.reasoning) texts.push(turn.reasoning);
    if (turn.steers) for (const steer of turn.steers) texts.push(steer.prompt);
    for (const activity of turn.activities) {
      texts.push(activity.label);
      if (activity.detail) texts.push(activity.detail);
      if (activity.files) texts.push(...activity.files);
    }
    for (const text of texts) {
      if (needles.some((needle) => containsPathToken(text, needle))) return true;
    }
  }
  return false;
}

export type LocalImageLoadResult =
  | { status: "ok"; data: Buffer; mimeType: DisplayImageType; immutable: boolean }
  | { status: "not_found" | "too_large" | "unsupported" };

async function readRegularImage(filePath: string, maxBytes: number): Promise<LocalImageLoadResult> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return { status: "not_found" };
  }
  if (!info.isFile()) return { status: "not_found" };
  if (info.size > maxBytes) return { status: "too_large" };
  let data: Buffer;
  try {
    data = await readFile(filePath);
  } catch {
    return { status: "not_found" };
  }
  if (data.length > maxBytes) return { status: "too_large" };
  const mimeType = sniffDisplayImageType(data);
  if (!mimeType) return { status: "unsupported" };
  return { status: "ok", data, mimeType, immutable: false };
}

export async function loadThreadImage(options: {
  projectPath: string;
  src: string;
  turn?: Turn;
  turnOnActiveBranch?: boolean;
  referenceTurns: readonly Pick<Turn, "prompt" | "answer" | "reasoning" | "steers" | "activities">[];
  maxBytes?: number;
}): Promise<LocalImageLoadResult> {
  const maxBytes = options.maxBytes ?? maxPreviewImageBytes;
  const parsed = parseLocalImageSrc(options.src);
  if (!parsed) return { status: "not_found" };

  let root: string;
  try {
    root = await realpath(options.projectPath);
  } catch {
    return { status: "not_found" };
  }

  let relPosix: string | undefined;
  if (!parsed.explicitAbsolute) {
    relPosix = insideRelative(root, resolve(root, parsed.rawPath));
    if (!relPosix) return { status: "not_found" };
  } else {
    const resolvedTarget = resolve(parsed.rawPath);
    relPosix = insideRelative(root, resolvedTarget) ?? insideRelative(resolve(options.projectPath), resolvedTarget);
  }

  if (relPosix) {
    if (options.turn?.afterCheckpoint) {
      const fromCheckpoint = await readCheckpointFile(options.projectPath, options.turn.afterCheckpoint, relPosix, maxBytes);
      if (fromCheckpoint.status === "ok") {
        const mimeType = sniffDisplayImageType(fromCheckpoint.data);
        if (!mimeType) return { status: "unsupported" };
        return { status: "ok", data: fromCheckpoint.data, mimeType, immutable: true };
      }
      if (fromCheckpoint.status === "too_large") return { status: "too_large" };
      if (fromCheckpoint.status === "symlink") return { status: "not_found" };
      if (options.turnOnActiveBranch === false && !(await isIgnoredPath(options.projectPath, relPosix))) {
        return { status: "not_found" };
      }
    }
    const workspaceFile = await resolveWorkspaceFile(root, relPosix);
    if (!workspaceFile) return { status: "not_found" };
    return readRegularImage(workspaceFile, maxBytes);
  }

  // Explicit absolute path outside the project: allow only when referenced in this turn/thread.
  let resolvedExternal: string;
  try {
    resolvedExternal = await realpath(parsed.rawPath);
  } catch {
    return { status: "not_found" };
  }
  const candidates = [
    parsed.stripped,
    parsed.rawPath,
    encodeURI(parsed.rawPath),
    resolvedExternal,
    encodeURI(resolvedExternal),
    pathToFileURL(parsed.rawPath).href,
    pathToFileURL(resolvedExternal).href,
  ];
  if (!isExternalPathReferenced(candidates, options.referenceTurns)) {
    return { status: "not_found" };
  }
  return readRegularImage(resolvedExternal, maxBytes);
}
