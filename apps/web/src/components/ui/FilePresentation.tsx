import { Download } from "lucide-react";
import { Stat } from "../../diff-stats.tsx";
import { projectFileHref, relativeProjectPath } from "../../links.ts";
import type { Change } from "../../types.ts";
import { DesktopLink } from "./DesktopLink.ts";
import { FileContextMenu } from "./FileContextMenu.tsx";

function extension(name: string) {
  return /\.([a-z\d+-]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
}

const iconAssets = import.meta.glob<string>("../../assets/file-icons/*.svg", { eager: true, import: "default", query: "?no-inline" });
const iconGroups = {
  typescript: "ts mts cts", react_ts: "tsx", javascript: "js mjs cjs", react: "jsx",
  html: "html htm", css: "css", sass: "sass scss", less: "less",
  json: "json jsonc json5", yaml: "yaml yml", toml: "toml", xml: "xml xsd xsl plist",
  markdown: "md mdx markdown", document: "txt log rtf ini cfg conf env", pdf: "pdf",
  word: "doc docx odt", table: "csv tsv xls xlsx ods", powerpoint: "ppt pptx odp",
  image: "png jpg jpeg gif webp avif heic heif bmp ico tif tiff", svg: "svg",
  zip: "zip gz tgz rar tar 7z bz2 xz", audio: "mp3 wav m4a aac flac ogg",
  video: "mp4 mov webm mkv avi m4v", python: "py pyi pyw", rust: "rs", go: "go",
  java: "java jar", kotlin: "kt kts", swift: "swift", ruby: "rb erb", php: "php",
  console: "sh bash zsh fish ps1 bat cmd", c: "c h", cpp: "cc cpp cxx hpp hxx", csharp: "cs csx",
  database: "sql db sqlite sqlite3", diff: "diff patch", vue: "vue", svelte: "svelte",
  astro: "astro", lua: "lua", r: "r rmd", dart: "dart", graphql: "graphql gql",
  lock: "lock", figma: "fig",
};
const iconsByExtension = new Map(Object.entries(iconGroups).flatMap(([icon, extensions]) =>
  extensions.split(" ").map((ext) => [ext, icon] as const)));
const iconsByName = new Map([
  ["dockerfile", "docker"], ["containerfile", "docker"], [".gitignore", "git"], [".gitattributes", "git"],
  ["package.json", "npm"], ["package-lock.json", "npm"], ["yarn.lock", "yarn"],
  ["pnpm-lock.yaml", "pnpm"], ["bun.lock", "bun"], ["bun.lockb", "bun"],
]);

function FileGlyph({ name, size = 16 }: { name: string; size?: number }) {
  const icon = iconsByName.get(name.toLowerCase()) ?? iconsByExtension.get(extension(name)) ?? "document";
  return <img src={iconAssets[`../../assets/file-icons/${icon}.svg`]} width={size} height={size}
    className="file-glyph" alt="" draggable={false} />;
}

export type FileLocation = { path: string; line?: string };

export function FileChip({ file, href, threadId, workspacePath, showDirectory, deleted, inProject = true, previewImage, viewDiff, findViewDiff }: {
  file: FileLocation;
  href?: string;
  threadId: string;
  workspacePath?: string;
  showDirectory?: boolean;
  deleted?: boolean;
  inProject?: boolean;
  previewImage?: () => void;
  viewDiff?: () => void;
  findViewDiff?: () => (() => void) | undefined;
}) {
  const { path, line } = file;
  const displayPath = relativeProjectPath(path, workspacePath);
  const name = displayPath.split("/").at(-1) || displayPath;
  const destination = href ?? projectFileHref(path);
  const contents = <><FileGlyph name={name} size={15} /><span className="file-chip-name">{showDirectory ? displayPath : name}</span></>;
  return <FileContextMenu threadId={threadId} workspacePath={workspacePath} deleted={deleted} inProject={inProject}
    file={href ? { href } : { path }} tooltip={displayPath + (line ? ":" + line : "")}
    previewImage={previewImage} viewDiff={viewDiff} findViewDiff={findViewDiff}>
    {deleted
      ? <button type="button" className="file-chip" onClick={viewDiff}>{contents}</button>
      : previewImage
        ? <button type="button" className="file-chip" onClick={previewImage}>{contents}</button>
        : <DesktopLink className="file-chip" href={destination} threadId={threadId}>{contents}</DesktopLink>}
  </FileContextMenu>;
}

export function FileAttachmentCard({ name, href }: { name: string; href?: string }) {
  const contents = <>
    <span className="attachment-glyph"><FileGlyph name={name} /></span>
    <span className="file-label"><strong>{name}</strong><small>{extension(name).toUpperCase() || "File"}</small></span>
    {href && <Download className="attachment-download" size={15} aria-hidden="true" />}
  </>;
  return href
    ? <a className="file-attachment attachment-card" href={href} download={name} title={name} aria-label={"Download " + name}>{contents}</a>
    : <div className="file-attachment attachment-card" title={name}>{contents}</div>;
}

export function ChangedFileRow({ file, threadId, selected, select }: {
  file: Change; threadId: string; selected?: boolean; select: () => void;
}) {
  const separator = file.path.lastIndexOf("/");
  const name = file.path.slice(separator + 1);
  const directory = separator < 0 ? "" : file.path.slice(0, separator);
  return <FileContextMenu threadId={threadId} file={{ path: file.path }} tooltip={file.path}
    deleted={file.status === "D"} viewDiff={selected === undefined ? select : undefined}>
    <button type="button" className={selected ? "file-row picked" : "file-row"}
      aria-pressed={selected} onClick={select}>
      <FileGlyph name={name} />
      <span className="file-label"><strong>{name}</strong>{directory && <small>{directory}</small>}</span>
      {file.status && <span className="file-status" data-status={file.status}
        title={{ A: "Added", M: "Modified", D: "Deleted" }[file.status]}>{file.status}</span>}
      <Stat {...file} />
    </button>
  </FileContextMenu>;
}
