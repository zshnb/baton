import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { externalLink, resolveProjectFile } from "../server/links.ts";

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
