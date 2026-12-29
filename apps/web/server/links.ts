import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function externalLink(href: string, { localPreviewFromPort }: { localPreviewFromPort?: number } = {}): string | undefined {
  let url: URL;
  try { url = new URL(href.startsWith("//") ? `https:${href}` : href); }
  catch { return; }
  if (url.protocol === "mailto:" && url.pathname) return url.href;
  if (url.protocol === "codex:" && /^codex:\/\/threads\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(url.href)) {
    return url.href;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  const host = url.hostname.replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host || ["0.0.0.0", "::", "::ffff:0:0"].includes(host)) return;
  const loopback = host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host)
    || host === "::1" || /^::ffff:7f[\da-f]{2}:/.test(host);
  const port = Number(url.port || (url.protocol === "http:" ? 80 : 443));
  if (loopback && (localPreviewFromPort === undefined || port === localPreviewFromPort)) return;
  return url.href;
}

export async function openExternalUrl(url: string): Promise<void> {
  if (process.platform === "darwin") await exec("/usr/bin/open", [url]);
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

function expandHomePath(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

async function resolveTargetPath(path: string, projectPath?: string, allowHomeExpansion = true): Promise<string | undefined> {
  if (!path || path.includes("\0")) return;
  const candidate = allowHomeExpansion ? expandHomePath(path) : path;
  if (isAbsolute(candidate)) return resolve(candidate);
  if (!projectPath) return;
  return resolve(await realpath(projectPath), candidate);
}

export async function resolveLocalFile(filePath: string, projectPath?: string): Promise<string | undefined> {
  try {
    const target = await resolveTargetPath(filePath, projectPath);
    if (!target) return;
    const file = await realpath(target);
    if ((await stat(file)).isFile()) return file;
  } catch { /* The candidate does not resolve to an accessible local file. */ }
}

export async function resolveProjectFile(projectPath: string | undefined, href: string): Promise<string | undefined> {
  try {
    let path: string;
    let allowHomeExpansion = true;
    if (/^file:\/\//i.test(href)) {
      const url = new URL(href);
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") return;
      path = fileURLToPath(url);
      allowHomeExpansion = false;
    } else {
      const stripped = href.split(/[?#]/, 1)[0];
      try { path = decodeURIComponent(stripped); }
      catch { path = stripped; }
    }
    const target = await resolveTargetPath(path, projectPath, allowHomeExpansion);
    if (!target) return;
    const file = await realpath(target).catch(() => realpath(target.replace(/:\d+(?::\d+)?$/, "")));
    if ((await stat(file)).isFile()) return file;
  } catch { /* The link does not resolve to an accessible file. */ }
}

const unsafeDefaultOpenExtensions = new Set([
  ".action", ".afploc", ".app", ".bat", ".cmd", ".com", ".command", ".configurationprofile",
  ".dmg", ".exe", ".fileloc", ".ftploc", ".hta", ".img", ".inetloc", ".iso", ".jar", ".jnlp",
  ".lnk", ".mailloc", ".mobileconfig", ".mpkg", ".msi", ".news", ".osa", ".osas", ".pif",
  ".pkg", ".prefpane", ".provisionprofile", ".ps1", ".qlgenerator", ".saver", ".scpt",
  ".scptd", ".scr", ".sparsebundle", ".sparseimage", ".terminal", ".tool", ".url", ".vbe",
  ".vbs", ".wdgt", ".webloc", ".workflow", ".wsf", ".wsh",
]);

export function openProjectFileArgs(file: string): string[] {
  const extension = extname(file).toLowerCase();
  if (extension.length <= 1 || unsafeDefaultOpenExtensions.has(extension)) {
    return ["-t", file];
  }
  return [file];
}

function hasNoDefaultApplication(error: unknown): boolean {
  const stderr = error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
    ? error.stderr
    : "";
  const message = error instanceof Error ? error.message : String(error);
  return /kLSApplicationNotFoundErr|-10814|No application knows how to open/i.test(`${stderr}\n${message}`);
}

export async function openProjectFile(
  file: string,
  run: (command: string, args: string[]) => Promise<unknown> = (command, args) => exec(command, args),
): Promise<void> {
  const args = openProjectFileArgs(file);
  try {
    await run("/usr/bin/open", args);
  } catch (error) {
    if (args.length === 1 && hasNoDefaultApplication(error)) {
      await run("/usr/bin/open", ["-t", file]);
      return;
    }
    throw error;
  }
}

export async function revealProjectFile(file: string): Promise<void> {
  await exec("/usr/bin/open", ["-R", file]);
}

export async function openProjectFolder(folder: string): Promise<void> {
  await exec("/usr/bin/open", ["-a", "Finder", folder]);
}
