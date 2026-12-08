import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function externalLink(href: string): string | undefined {
  let url: URL;
  try { url = new URL(href.startsWith("//") ? `https:${href}` : href); }
  catch { return; }
  if (url.protocol === "mailto:" && url.pathname) return url.href;
  if (url.protocol === "codex:" && /^codex:\/\/threads\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(url.href)) {
    return url.href;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  const host = url.hostname.replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host)
    || ["0.0.0.0", "::", "::1", "::ffff:0:0"].includes(host) || /^::ffff:7f[\da-f]{2}:/.test(host)) return;
  return url.href;
}

export async function openExternalUrl(href: string): Promise<void> {
  const url = externalLink(href);
  if (url && process.platform === "darwin") await exec("/usr/bin/open", [url]);
}

async function fileInsideProject(root: string, file: string): Promise<string | undefined> {
  const path = relative(root, file);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return;
  if ((await stat(file)).isFile()) return file;
}

export async function resolveWorkspaceFile(root: string, path: string): Promise<string | undefined> {
  try {
    return await fileInsideProject(root, await realpath(resolve(root, path)));
  } catch { /* The candidate may have been removed since the file listing was built. */ }
}

export async function resolveProjectFile(projectPath: string, href: string): Promise<string | undefined> {
  try {
    const path = /^file:\/\//i.test(href)
      ? fileURLToPath(new URL(href))
      : decodeURIComponent(href.split(/[?#]/, 1)[0]);
    const root = await realpath(projectPath);
    const target = resolve(root, path);
    const file = await realpath(target).catch(() => realpath(target.replace(/:\d+(?::\d+)?$/, "")));
    return await fileInsideProject(root, file);
  } catch { /* The link does not resolve to an accessible file. */ }
}

const mediaExtensions = new Set([".avif", ".gif", ".heic", ".jpeg", ".jpg", ".pdf", ".png", ".tiff", ".webp", ".mov", ".mp4", ".mp3", ".wav"]);

export async function openProjectFile(file: string): Promise<void> {
  const args = mediaExtensions.has(extname(file).toLowerCase()) ? [file] : ["-t", file];
  await exec("/usr/bin/open", args);
}

export async function revealProjectFile(file: string): Promise<void> {
  await exec("/usr/bin/open", ["-R", file]);
}

export async function openProjectFolder(folder: string): Promise<void> {
  await exec("/usr/bin/open", ["-a", "Finder", folder]);
}
