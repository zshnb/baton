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

export function encodeImage(file: File): Promise<{ name: string; mimeType: ImageType; data: string }> {
  const mimeType = fileImageType(file);
  if (!mimeType) return Promise.reject(new Error("Choose PNG, JPEG, or WebP images."));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const url = String(reader.result);
      resolve({ name: file.name.trim().slice(0, 255) || "Image", mimeType, data: url.slice(url.indexOf(",") + 1) });
    });
    reader.addEventListener("error", () => reject(new Error(`Could not read ${file.name || "the image"}.`)));
    reader.addEventListener("abort", () => reject(new Error("Reading the image was interrupted.")));
    reader.readAsDataURL(file);
  });
}
