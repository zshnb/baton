import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const targets = { arm64: "aarch64-apple-darwin", x64: "x86_64-apple-darwin" };
const target = targets[process.arch];
const [major, minor] = process.versions.node.split(".").map(Number);
if (process.platform !== "darwin" || !target || major !== 24 || minor < 9) {
  throw new Error("Build the macOS app with an official Node.js 24 binary (24.9 or newer) for this Mac.");
}
const libraries = execFileSync("/usr/bin/otool", ["-L", process.execPath], { encoding: "utf8" });
if (libraries.split("\n").slice(1).filter(Boolean).some((line) => !/^\s+(\/usr\/lib\/|\/System\/Library\/)/.test(line))) {
  throw new Error("The build needs a self-contained Node.js 24 binary from nodejs.org.");
}

const binaries = "src-tauri/binaries";
const prepared = "src-tauri/prepared";
const icons = "src-tauri/icons";
await Promise.all([binaries, prepared, icons].map((path) => mkdir(path, { recursive: true })));
const runtime = join(binaries, `node-${target}`);
await copyFile(process.execPath, runtime);
await chmod(runtime, 0o755);
try {
  await copyFile(resolve(dirname(process.execPath), "../LICENSE"), join(prepared, "NODE-LICENSE"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/v${process.versions.node}/LICENSE`);
  if (!response.ok) throw new Error("Could not retrieve the Node.js license.");
  await writeFile(join(prepared, "NODE-LICENSE"), await response.text());
}

const config = JSON.parse(await readFile("src-tauri/tauri.conf.json", "utf8"));
const updater = { ...config.plugins?.updater, ...JSON.parse(process.env.TAURI_CONFIG ?? "{}").plugins?.updater };
execFileSync("npm", ["run", "build"], {
  stdio: "inherit",
  env: { ...process.env, VITE_BATON_UPDATER_ENABLED: String(Boolean(updater?.pubkey && updater.endpoints?.length)) },
});
await build({
  entryPoints: ["apps/web/server/desktop.ts"], outfile: join(prepared, "service.cjs"),
  bundle: true, platform: "node", target: "node24", format: "cjs", legalComments: "eof",
});

const temp = await mkdtemp(join(tmpdir(), "baton-icons-"));
try {
  const iconset = join(temp, "Baton.iconset");
  await mkdir(iconset);
  execFileSync("swift", ["scripts/desktop-icon.swift", iconset, join(icons, "icon.png")], { stdio: "inherit" });
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", join(icons, "icon.icns")], { stdio: "inherit" });
} finally {
  await rm(temp, { recursive: true, force: true });
}
