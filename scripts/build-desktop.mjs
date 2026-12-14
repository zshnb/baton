import { execFileSync, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const env = { ...process.env };

if (process.platform === "darwin" && !env.CI && !args.includes("--ci") && !env.APPLE_SIGNING_IDENTITY) {
  const output = execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  });
  const identities = [...output.matchAll(/^\s*\d+\) ([A-Fa-f0-9]{40}) "Apple Development: [^"]+"/gm)];
  if (identities.length === 1) {
    env.APPLE_SIGNING_IDENTITY = identities[0][1];
    console.log("Signing Baton with the local Apple Development certificate.");
  } else if (identities.length > 1) {
    throw new Error("Multiple Apple Development certificates found. Set APPLE_SIGNING_IDENTITY to the desired certificate SHA-1 hash.");
  } else {
    console.warn("No Apple Development certificate found. Ad-hoc builds may require granting macOS permissions again.");
  }
}

const result = spawnSync("tauri", ["build", "--bundles", "app", ...args], { env, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
