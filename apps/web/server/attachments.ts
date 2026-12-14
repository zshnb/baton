import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoredAttachment } from "./store.ts";

export function attachmentName(name: string): string {
  const safe = name.toWellFormed().replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").trim();
  return !safe || /^\.+$/.test(safe) ? "Attachment" : safe;
}

export async function stageAttachments(attachments: StoredAttachment[]) {
  const directory = await mkdtemp(join(tmpdir(), "baton-attachments-"));
  const entries: { name: string; path: string }[] = [];
  try {
    for (const { name, data } of attachments) {
      const filename = Buffer.from(attachmentName(name)).subarray(0, 220).toString("utf8");
      const path = join(directory, String(entries.length + 1) + "-" + filename);
      await writeFile(path, data, { flag: "wx", mode: 0o400 });
      entries.push({ name, path });
    }
    return { directory, entries, context: "The user attached these files. Read them from their local paths as needed for this turn.\n" + JSON.stringify(entries) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
