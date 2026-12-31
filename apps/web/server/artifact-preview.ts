import type { IncomingMessage, ServerResponse } from "node:http";
import { artifactPreviewPath } from "../artifact.ts";

// The blob document inherits this policy. Only the trusted runner needs to embed a frame.
const offlinePolicy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src data: blob:", "font-src data:", "media-src data: blob:",
  "base-uri 'none'", "form-action 'none'",
];
const runnerPolicy = [...offlinePolicy, "frame-src blob:", "frame-ancestors 'self'"].join("; ");
const previewHead = `<!doctype html><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="x-dns-prefetch-control" content="off">
<meta http-equiv="Content-Security-Policy" content="${[...offlinePolicy, "frame-src 'none'"].join("; ")}">
<script>
  // WebRTC uses its own network stack, outside of connect-src.
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false });
  }
</script>`;

const runner = `<!doctype html>
<meta charset="utf-8">
<title>HTML prototype</title>
<style>html, body { margin: 0; height: 100%; } iframe { display: block; width: 100%; height: 100%; border: 0; }</style>
<iframe title="Interactive HTML" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
<script>
  function run(event) {
    if (parent === window || event.source !== parent || event.origin !== location.origin ||
        event.data?.type !== 'baton:run-artifact' || typeof event.data.source !== 'string') return;
    removeEventListener('message', run);
    const url = URL.createObjectURL(new Blob([${JSON.stringify(previewHead).replaceAll("<", "\\u003c")}, event.data.source], { type: 'text/html' }));
    document.querySelector('iframe').src = url;
    // A blob created by this document is released when the runner is unloaded.
  }
  addEventListener('message', run);
</script>`;

export function serveArtifactPreview(request: IncomingMessage, response: ServerResponse, next: () => void) {
  if (request.url?.split("?", 1)[0] !== `/${artifactPreviewPath}`) return next();
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": runnerPolicy,
    "Referrer-Policy": "no-referrer",
    "X-DNS-Prefetch-Control": "off",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  }).end(request.method === "HEAD" ? undefined : runner);
}
