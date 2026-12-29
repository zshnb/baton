export const imageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export type ImageType = typeof imageTypes[number];
export const maxImages = 4;
export const maxImageBytes = 5 * 1024 * 1024;

export const displayImageTypes = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/svg+xml",
] as const;
export type DisplayImageType = typeof displayImageTypes[number];
export const maxPreviewImageBytes = 15 * 1024 * 1024;

const displayImageExtensions: Record<string, DisplayImageType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

const transparentImageTypes = new Set<DisplayImageType>([
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/x-icon",
  "image/svg+xml",
]);

function normalizeMimeType(type: string): string {
  const lowered = type.trim().toLowerCase().split(";", 1)[0].trim();
  if (lowered === "image/jpg") return "image/jpeg";
  if (lowered === "image/vnd.microsoft.icon") return "image/x-icon";
  return lowered;
}

export function imageMimeTypeForName(name: string): DisplayImageType | undefined {
  const clean = name.split(/[?#]/, 1)[0].replace(/:\d+(?::\d+)?$/, "");
  const base = clean.split(/[\\/]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return displayImageExtensions[base.slice(dot + 1).toLowerCase()];
}

export function isDisplayImagePath(path: string): boolean {
  return imageMimeTypeForName(path) !== undefined;
}

export function fileImageType(file: File): ImageType | undefined {
  const extension = file.name.split(".").at(-1)?.toLowerCase();
  const type = file.type && file.type !== "application/octet-stream"
    ? file.type : extension === "jpg" ? "image/jpeg" : `image/${extension}`;
  return imageTypes.find((mimeType) => mimeType === type);
}

export function fileDisplayImageType(file: File): DisplayImageType | undefined {
  if (file.type && file.type !== "application/octet-stream") {
    const normalized = normalizeMimeType(file.type);
    const matched = displayImageTypes.find((mimeType) => mimeType === normalized);
    if (matched) return matched;
  }
  return imageMimeTypeForName(file.name);
}

export function isTransparentImage(nameOrMime?: string): boolean {
  if (!nameOrMime) return true;
  const normalized = normalizeMimeType(nameOrMime);
  if (displayImageTypes.includes(normalized as DisplayImageType)) {
    return transparentImageTypes.has(normalized as DisplayImageType);
  }
  const fromName = imageMimeTypeForName(nameOrMime);
  return fromName ? transparentImageTypes.has(fromName) : true;
}

export function viewerPanBounds(
  natural: { width: number; height: number },
  stage: { width: number; height: number },
  scale: number,
  padding = 32,
): { x: number; y: number } {
  const renderedWidth = Math.max(1, Math.round(natural.width * scale));
  const renderedHeight = Math.max(1, Math.round(natural.height * scale));
  return {
    x: Math.max(0, (renderedWidth - Math.max(0, stage.width - padding)) / 2),
    y: Math.max(0, (renderedHeight - Math.max(0, stage.height - padding)) / 2),
  };
}

export function clampViewerPan(
  pan: { x: number; y: number },
  bounds: { x: number; y: number },
): { x: number; y: number } {
  return {
    x: Math.min(bounds.x, Math.max(-bounds.x, pan.x)),
    y: Math.min(bounds.y, Math.max(-bounds.y, pan.y)),
  };
}
