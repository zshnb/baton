import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { artifactPreviewPath } from "../artifact.ts";
import { createApi } from "./api.ts";
import { serveArtifactPreview } from "./artifact-preview.ts";
import { openExternalUrl } from "./links.ts";

const web = process.argv[2];
if (!web || !isAbsolute(web)) throw new Error("The packaged web directory must be an absolute path.");
const home = homedir();
function versionBins(dir: string, ...bin: string[]): string[] {
  if (!isAbsolute(dir)) return [];
  try {
    return readdirSync(dir).filter((name) => /^v\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((version) => join(dir, version, ...bin));
  } catch { return []; }
}
process.env.PATH = [...new Set([
  dirname(process.execPath),
  ...(process.env.PATH ?? "").split(delimiter),
  process.env.PNPM_HOME ?? "", join(home, "Library/pnpm"), join(home, ".local/share/pnpm"),
  join(process.env.VOLTA_HOME || join(home, ".volta"), "bin"),
  ...versionBins(join(process.env.NVM_DIR || join(home, ".nvm"), "versions/node"), "bin"),
  ...versionBins(join(process.env.FNM_DIR || join(home, "Library/Application Support/fnm"), "node-versions"), "installation", "bin"),
  ...versionBins(join(home, ".local/share/fnm/node-versions"), "installation", "bin"),
  join(home, ".bun/bin"), join(home, ".local/bin"), join(home, "bin"), "/opt/homebrew/bin", "/usr/local/bin",
  "/usr/bin", "/bin", "/usr/sbin", "/sbin",
].filter(isAbsolute))].join(delimiter);

const secret = randomBytes(24).toString("hex");
const prefix = `/${secret}/`;
const api = createApi({
  desktop: true,
  openUrl: openExternalUrl,
  onActiveTurnsChanged: (activeTurns) => { process.stdout.write(JSON.stringify({ activeTurns }) + "\n"); },
});
const mime: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", woff2: "font/woff2", png: "image/png", svg: "image/svg+xml", wasm: "application/wasm",
};
const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "worker-src 'self' blob:",
  "connect-src 'self' ipc: http://ipc.localhost",
  "img-src 'self' blob: https:", "font-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join("; ");

const server = createServer((request, response) => {
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  const address = server.address();
  if (!address || typeof address === "string" ||
    request.headers.host !== `127.0.0.1:${address.port}` || !request.url?.startsWith(prefix)) {
    response.writeHead(404).end();
    return;
  }
  request.url = `/${request.url.slice(prefix.length)}`;
  response.setHeader("Content-Security-Policy", `${csp}; frame-src http://127.0.0.1:${address.port}${prefix}${artifactPreviewPath}`);
  serveArtifactPreview(request, response, () => serveWorkspace(request, response));
});

function serveWorkspace(request: IncomingMessage, response: ServerResponse) {
  api.handle(request, response, () => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405).end();
      return;
    }
    const pathname = request.url!.split("?")[0];
    const asset = /^\/assets\/([A-Za-z0-9_.-]+\.(js|css|woff2|png|svg|wasm))$/.exec(pathname);
    const route = pathname === "/" || pathname === "/index.html"
      ? { file: "index.html", type: "html" }
      : asset && { file: `assets/${asset[1]}`, type: asset[2] };
    if (!route) {
      response.writeHead(404).end();
      return;
    }
    void readFile(join(web, route.file)).then(
      (content) => {
        const file = route.type === "html" ? Buffer.from(content.toString("utf8").replace(
          '<meta name="color-scheme" content="light dark" />',
          `<meta name="color-scheme" content="${api.theme() ?? "light dark"}" data-desktop />`,
        )) : content;
        if (asset && /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(asset[1])) {
          response.setHeader("Cache-Control", "private, max-age=31536000, immutable");
        }
        response.writeHead(200, { "Content-Type": mime[route.type], "Content-Length": file.length });
        response.end(request.method === "HEAD" ? undefined : file);
      },
      () => response.writeHead(404).end(),
    );
  });
}

function shutdown() {
  server.close();
  void api.close().finally(() => {
    server.closeAllConnections();
    process.stdin.pause();
  });
}

process.stdin.resume();
process.stdin.once("end", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The desktop service did not bind to localhost.");
  process.stdout.write(JSON.stringify({ port: address.port, secret, theme: api.theme() }) + "\n");
});
