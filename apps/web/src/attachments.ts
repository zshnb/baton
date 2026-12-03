import { fileImageType } from "./images.ts";

export const maxAttachments = 4;
export const maxAttachmentBytes = 25 * 1024 * 1024;

export function encodeAttachment(file: File): Promise<{ name: string; mimeType: string; data: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const url = String(reader.result);
      resolve({
        name: file.name.trim().slice(0, 255) || "Attachment",
        mimeType: fileImageType(file) ?? "application/octet-stream",
        data: url.slice(url.indexOf(",") + 1),
      });
    });
    reader.addEventListener("error", () => reject(new Error("Could not read " + (file.name || "the attachment") + ".")));
    reader.addEventListener("abort", () => reject(new Error("Reading the attachment was interrupted.")));
    reader.readAsDataURL(file);
  });
}
