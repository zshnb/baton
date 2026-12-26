import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { externalLink, openProjectFile, openProjectFileArgs, resolveProjectFile } from "../server/links.ts";

test("opens website links without routing local Baton URLs to the browser", () => {
  assert.equal(externalLink("https://example.com/docs"), "https://example.com/docs");
  assert.equal(externalLink("//example.com/docs"), "https://example.com/docs");
  assert.equal(externalLink("mailto:hello@example.com"), "mailto:hello@example.com");
  for (const href of [
    "http://127.0.0.1:4173/", "http://[::ffff:127.0.0.1]/", "http://service.localhost/",
    "file:///etc/hosts", "javascript:123", "https://user:password@example.com/",
  ]) {
    assert.equal(externalLink(href), undefined, href);
  }
});

test("resolves Markdown file links inside the project, including line suffixes and encoded spaces", async () => {
  const directory = await mkdtemp(join(tmpdir(), "baton-links-"));
  try {
    const project = join(directory, "project");
    const outside = join(directory, "outside.md");
    const readme = join(project, "Read Me.md");
    await mkdir(project);
    await writeFile(readme, "Project documentation");
    await writeFile(outside, "Another file");
    await symlink(outside, join(project, "symlink.md"));

    const path = await realpath(readme);
    assert.equal(await resolveProjectFile(project, "Read%20Me.md:12:3"), path);
    assert.equal(await resolveProjectFile(project, pathToFileURL(readme).href), path);
    assert.equal(await resolveProjectFile(project, `${pathToFileURL(readme).href}#L12`), path);
    assert.equal(await resolveProjectFile(project, "../outside.md"), undefined);
    assert.equal(await resolveProjectFile(project, pathToFileURL(outside).href), undefined);
    assert.equal(await resolveProjectFile(project, "symlink.md"), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("opens safe file extensions with the system default app and guards extensionless or executable files", () => {
  for (const file of [
    "/project/README.md",
    "/project/NOTES.MD",
    "/project/src/app.ts",
    "/project/index.html",
    "/project/logo.svg",
    "/project/report.docx",
    "/project/sheet.xlsx",
    "/project/manual.pdf",
    "/project/.eslintrc.json",
  ]) {
    assert.deepEqual(openProjectFileArgs(file), [file], file);
  }

  for (const file of [
    "/project/Makefile",
    "/project/.gitignore",
    "/project/trailing.",
    "/project/run.command",
    "/project/RUN.COMMAND",
    "/project/setup.tool",
    "/project/profile.terminal",
    "/project/tool.jar",
    "/project/installer.pkg",
    "/project/archive.dmg",
    "/project/shortcut.webloc",
    "/project/link.url",
    "/project/script.ps1",
    "/project/app.exe",
  ]) {
    assert.deepEqual(openProjectFileArgs(file), ["-t", file], file);
  }
});

test("falls back to the default text editor only when no app is registered for an extension", async () => {
  const calls: { command: string; args: string[] }[] = [];
  await openProjectFile("/project/config.customext", async (command, args) => {
    calls.push({ command, args });
    if (args.length === 1) {
      throw Object.assign(new Error("Command failed"), {
        stderr: 'No application knows how to open URL file:///project/config.customext (Error Domain=NSOSStatusErrorDomain Code=-10814 "kLSApplicationNotFoundErr")',
      });
    }
  });
  assert.deepEqual(calls, [
    { command: "/usr/bin/open", args: ["/project/config.customext"] },
    { command: "/usr/bin/open", args: ["-t", "/project/config.customext"] },
  ]);

  const otherCalls: { command: string; args: string[] }[] = [];
  await assert.rejects(
    openProjectFile("/project/README.md", async (command, args) => {
      otherCalls.push({ command, args });
      throw Object.assign(new Error("Command failed"), { stderr: "LSOpenURLsWithRole() failed with error -10810" });
    }),
  );
  assert.deepEqual(otherCalls, [{ command: "/usr/bin/open", args: ["/project/README.md"] }]);
});
