export function isProjectFileLink(href: string): boolean {
  return /^file:\/\//i.test(href)
    || (href !== "" && !/^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(href))
    || /^[\w.-]+\.[\w.-]+:\d+(?::\d+)?$/.test(href);
}

export function projectFileHref(path: string): string {
  const encoded = path.replace(/^\/+/, "/").split("/").map(encodeURIComponent).join("/");
  return path.startsWith("/") || path.startsWith("~/") ? encoded : "./" + encoded;
}

export function projectFileLocation(href: string) {
  const [target, fragment] = href.split("#", 2);
  const rawPath = target.split("?", 1)[0].replace(/^file:\/\/[^/]*/i, "");
  const suffix = /:(\d+(?::\d+)?)$/.exec(rawPath);
  const hashLines = /^L(\d+(?:-L?\d+)?)$/i.exec(fragment ?? "")?.[1]?.replace(/L/i, "");
  const pathname = suffix ? rawPath.slice(0, suffix.index) : rawPath;
  let path = pathname;
  try { path = decodeURIComponent(pathname); } catch { /* Show the original spelling. */ }
  return { path, line: hashLines ?? suffix?.[1] };
}

export function relativeProjectPath(path: string, workspacePath?: string): string {
  const prefix = workspacePath && workspacePath.replace(/\/$/, "") + "/";
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path.replace(/^(?:\.\/)+/, "");
}

export function isHttpsImageUrl(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
    return url.protocol === "https:" && !url.username && !url.password && !!url.hostname;
  } catch {
    return false;
  }
}

export function isHttpUrl(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !!url.hostname;
  } catch {
    return false;
  }
}

export function isWorkspaceFilePath(path: string, workspacePath?: string): boolean {
  if (!path) return false;
  if (!path.startsWith("/")) {
    const normalized = path.replace(/^(?:\.\/)+/, "");
    return normalized !== ".." && !normalized.startsWith("../");
  }
  if (!workspacePath) return false;
  const prefix = workspacePath.replace(/\/$/, "") + "/";
  return path.startsWith(prefix);
}
