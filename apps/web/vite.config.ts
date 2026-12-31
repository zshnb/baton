import { defineConfig, type Plugin } from "vite";
import { createApi } from "./server/api.ts";
import { serveArtifactPreview } from "./server/artifact-preview.ts";
import { openExternalUrl } from "./server/links.ts";

function baton(): Plugin {
  let service: ReturnType<typeof createApi> | undefined;
  return {
    name: "baton-local-api",
    configureServer(server) {
      service = createApi({ openUrl: openExternalUrl });
      server.middlewares.use(serveArtifactPreview);
      server.middlewares.use(service.handle);
    },
    configurePreviewServer(server) {
      service = createApi({ openUrl: openExternalUrl });
      server.middlewares.use(serveArtifactPreview);
      server.middlewares.use(service.handle);
      server.httpServer.once("close", () => { void service?.close(); });
    },
    async closeBundle() {
      await service?.close();
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [baton()],
  server: { host: "127.0.0.1", port: 4173, strictPort: true, cors: false },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true, cors: false },
  worker: {
    format: "es",
    plugins: () => [{
      name: "baton-worker-languages",
      enforce: "pre",
      // Diffs resolves grammars in the webview and sends them to the worker with render jobs.
      resolveId(id) { return id === "shiki/langs" ? "\0baton-worker-languages" : undefined; },
      load(id) { return id === "\0baton-worker-languages" ? "export const bundledLanguages = {};" : undefined; },
    }],
  },
  esbuild: { jsx: "automatic" },
});
