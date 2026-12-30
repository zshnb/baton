import { fileImageType } from "./images.ts";

export const maxAttachmentBytes = 1024 ** 3;
export const attachmentLimit = "Attachments must be 1 GB or less in total.";
export const turnContentType = "application/vnd.baton.turn";

export function exceedsAttachmentSize(files: readonly Pick<File, "size">[]) {
  return files.reduce((total, file) => total + file.size, 0) > maxAttachmentBytes;
}

// A length-prefixed JSON header followed by raw files avoids Base64 string limits.
export function turnUpload(payload: object, files: File[]): RequestInit {
  const attachments = files.map((file) => ({
    name: file.name.trim().slice(0, 255) || "Attachment",
    mimeType: fileImageType(file) ?? "application/octet-stream",
    size: file.size,
  }));
  const header = new TextEncoder().encode(JSON.stringify({ ...payload, attachments }));
  return {
    method: "POST",
    headers: { "X-Baton": "1", "Content-Type": turnContentType, "X-Baton-Header-Bytes": String(header.length) },
    body: new Blob([header, ...files]),
  };
}
