export const imageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export type ImageType = typeof imageTypes[number];
export const maxImages = 4;
export const maxImageBytes = 5 * 1024 * 1024;

export function fileImageType(file: File): ImageType | undefined {
  const extension = file.name.split(".").at(-1)?.toLowerCase();
  const type = file.type && file.type !== "application/octet-stream"
    ? file.type : extension === "jpg" ? "image/jpeg" : `image/${extension}`;
  return imageTypes.find((mimeType) => mimeType === type);
}
