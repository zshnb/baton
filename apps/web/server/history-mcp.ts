import { randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import type { HistoryMcpConfig } from "@baton/harness";
import type { Change, Turn } from "../src/types.ts";
import { stageAttachments } from "./attachments.ts";
import { changesBetween, readPatchPage } from "./git.ts";
import type { Store } from "./store.ts";

type Range = { from: number; to: number };
type Scope = {
  projectPath: string;
  turns: readonly Turn[];
  // ID lookups also cover messages in interrupted and active turns on this branch.
  branchTurns?: readonly Turn[];
  unseen: readonly number[];
  stageImages?: boolean;
  onRead?: (label: string) => void;
};
type ActiveScope = Scope & {
  abort: AbortController;
  pending: Set<Promise<ToolResult>>;
  directories: Set<string>;
  stagedFiles: Map<string, Promise<string>>;
};
type Slot = {
  key: Buffer;
  scope?: ActiveScope;
  listed: PromiseWithResolvers<boolean>;
  draining?: Promise<void>;
  closed?: true;
};
type ToolResult = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: true;
};
const textLimit = 48_000;
const serverName = "baton_history";
const protocols = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const number = z.int().positive();
const offset = z.int().nonnegative().default(0);
const range = { from_turn: number.optional(), to_turn: number.optional() };
const fields = ["prompt", "steers", "answer", "changes", "attachments"] as const;
const searchFields = ["prompt", "steers", "answer", "files"] as const;
const attachmentKinds = ["file", "image", "assistant_image"] as const;

const schema = {
  list_turns: z.strictObject({ ...range, unseen_only: z.boolean().default(false), limit: number.max(200).default(100) }),
  get_turns: z.strictObject({
    ...range, turns: z.array(number).min(1).max(20).optional(), turn_id: z.uuid().optional(),
    fields: z.array(z.enum(fields)).min(1).max(fields.length).default([...fields]),
    char_offset: offset, steer_offset: offset, change_offset: offset,
    max_chars_per_field: number.max(40_000).default(12_000),
  }),
  search_turns: z.strictObject({
    query: z.string().min(1).max(200), scope: z.array(z.enum(searchFields)).min(1).max(searchFields.length).default([...searchFields]),
    case_sensitive: z.boolean().default(false), max_matches: number.max(50).default(20), field_offset: z.int().nonnegative().max(3).default(0), ...range,
  }),
  get_diff: z.strictObject({
    turn: number.optional(), ...range, files: z.array(z.string().min(1).max(4096)).min(1).max(50).optional(),
    stat_only: z.boolean().default(false), file_offset: offset, char_offset: offset, max_chars: number.max(textLimit).default(24_000),
  }),
  get_attachment: z.strictObject({
    turn: number, name: z.string().min(1).max(255), kind: z.enum(attachmentKinds).optional(), attachment_id: z.string().uuid().optional(),
    char_offset: offset, max_chars: number.max(textLimit).default(20_000),
  }),
};
type ToolName = keyof typeof schema;
const descriptions: Record<ToolName, string> = {
  list_turns: "List completed turns on the current Baton branch. Use unseen_only to find turns run since this session last completed a turn. Continue from next_from_turn.",
  get_turns: "Read original user messages, steer messages, and assistant replies by turn number or by turn_id from a Baton quote. A quote's steer_offset selects the first steer returned. Select a single field and use its next_char_offset to continue long text. Steer and change lists also have continuation offsets.",
  search_turns: "Find a literal substring in prior user messages, steer messages, assistant replies, or changed paths. Use next_to_turn and next_field_offset to continue searching older turns.",
  get_diff: "Read the Git patch or file stats for one turn or a range of completed turns. Continue patches with next_char_offset and file stats with next_file_offset.",
  get_attachment: "Read a prior user attachment or assistant image by turn and name. Use attachment_id when names repeat. Text attachments can be read in pages. Binary attachments and some images include a temporary read-only path.",
};
const names = Object.keys(schema) as ToolName[];
const tools = names.map((name) => ({
  name, description: descriptions[name],
  inputSchema: z.toJSONSchema(schema[name], { target: "draft-7", io: "input" }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

const encode = (data: unknown) => JSON.stringify(data);
const result = (data: unknown): ToolResult => {
  const text = encode(data);
  if (text.length > textLimit) throw new Error("Request a smaller page of history.");
  return { content: [{ type: "text", text }] };
};

function fitItems<T>(items: Iterable<T>, budget: number, limit = Infinity): T[] {
  const page: T[] = [];
  let used = 2;
  for (const item of items) {
    if (page.length === limit) break;
    used += encode(item).length + 1;
    if (used > budget) break;
    page.push(item);
  }
  return page;
}

function textPage(text: string, offset: number, maxChars: number, budget: number, total = text.length) {
  let slice = text.slice(offset, offset + maxChars);
  if (encode(slice).length > budget) {
    let low = 0, high = slice.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (encode(slice.slice(0, middle)).length <= budget) low = middle;
      else high = middle - 1;
    }
    slice = slice.slice(0, low);
  }
  const next = offset + slice.length;
  return { text: slice, total_chars: total, truncated: next < total, next_char_offset: next < total ? next : undefined };
}

function turnAt(scope: Scope, index: number): Turn {
  const turn = scope.turns[index - 1];
  if (!turn) throw new Error(`Turn #${index} is outside the current branch history.`);
  return turn;
}

function indexes(scope: Scope, from = 1, to?: number): number[] {
  if (to !== undefined && to < from) throw new Error("to_turn must be at or after from_turn.");
  const end = Math.min(to ?? scope.turns.length, scope.turns.length);
  if (end < from) return [];
  return Array.from({ length: end - from + 1 }, (_, index) => from + index);
}

function checkpointRange(turns: readonly Turn[]) {
  const before = turns.length === 1 ? turns[0].changesBaseCheckpoint ?? turns[0].baseCheckpoint
    : turns.find(({ baseCheckpoint }) => baseCheckpoint)?.baseCheckpoint;
  const after = turns.findLast(({ afterCheckpoint }) => afterCheckpoint)?.afterCheckpoint;
  return before && after ? { before, after } : undefined;
}

export async function buildHandoffNotice(
  path: string,
  turns: readonly Turn[],
  unseen: readonly number[],
  seen: number,
  options?: { freshSession?: boolean },
) {
  if (!unseen.length) return undefined;
  const from = unseen[0], to = unseen.at(-1)!;
  const bounds = from === to ? `#${from}` : `#${from}–#${to}`;
  const refs = checkpointRange(turns.slice(from - 1, to));
  const paths = refs ? await changesBetween(path, refs.before, refs.after, undefined, false)
    .then((changes) => changes.map(({ path }) => path), () => []) : [];
  const displayed = fitItems(paths, 400, 8);
  const files = displayed.map((file) => JSON.stringify(file)).join(", ");
  const more = paths.length - displayed.length;
  const suffix = more ? (files ? `+${more} more (get_diff)` : "use get_diff") : "";
  const turnLabel = `${unseen.length} completed ${unseen.length === 1 ? "turn" : "turns"} (${bounds})`;
  const summary = options?.freshSession
    ? `This turn starts a fresh native session in an ongoing Baton thread with ${turnLabel}.`
    : `${seen > 0 ? `Since your turn #${seen}, see` : "Prior context is available for"} ${turnLabel}.`;
  const guidance = options?.freshSession
    ? "Only consult the baton_history tools if this request depends on earlier messages, attachments, or code changes."
    : "If this request depends on earlier messages, attachments, or code changes, consult the baton_history tools before proceeding.";
  return [
    "[Baton thread context]",
    summary,
    paths.length ? `Changed files (${paths.length}): ${[files, suffix].filter(Boolean).join(", ")}.` : "",
    guidance,
  ].filter(Boolean).join("\n");
}

function attachments(turn: Turn) {
  return [
    ...(turn.attachments ?? []).map(({ id, name }) => ({ attachment_id: id, name, kind: "file" as const })),
    ...(turn.images ?? []).map(({ id, name, mimeType }) => ({ attachment_id: id, name, kind: "image" as const, mime_type: mimeType })),
    ...(turn.assistantImages ?? []).map(({ id, name, mimeType }) => ({ attachment_id: id, name, kind: "assistant_image" as const, mime_type: mimeType })),
  ];
}

function identity(turn: Turn) {
  return { turn_id: turn.id, provider: turn.provider, model: turn.modelLabel || turn.model, created_at: turn.createdAt };
}

function stat({ path, additions, deletions, binary, status }: Change) {
  return { path, additions, deletions, binary, status };
}

function listTurns(scope: Scope, args: z.infer<typeof schema.list_turns>) {
  const unseen = args.unseen_only ? new Set(scope.unseen) : undefined;
  const selected = indexes(scope, args.from_turn, args.to_turn).filter((index) => !unseen || unseen.has(index));
  const entries = selected.slice(0, args.limit).map((index) => {
    const turn = turnAt(scope, index);
    return {
      turn: index, ...identity(turn), prompt_preview: turn.prompt.slice(0, 400).replace(/\s+/g, " ").trim().slice(0, 200),
      prompt_chars: turn.prompt.length, answer_chars: turn.answer.length, steers_count: turn.steers?.length ?? 0,
      changed_files: fitItems(turn.changes.map(({ path }) => path), 2000, 20), changed_files_count: turn.changes.length,
      attachments: fitItems(attachments(turn), 4000),
    };
  });
  const turns = fitItems(entries, textLimit - 1024);
  const next = selected[turns.length];
  const span = (items: readonly number[]): Range | null => items.length ? { from: items[0], to: items.at(-1)! } : null;
  return result({
    total_turns: scope.turns.length, returned_range: span(turns.map(({ turn }) => turn)),
    unseen_range: span(scope.unseen), has_more: next !== undefined, next_from_turn: next, turns,
  });
}

function getTurns(scope: Scope, args: z.infer<typeof schema.get_turns>) {
  const hasRange = args.from_turn !== undefined || args.to_turn !== undefined;
  if ((args.turns && hasRange) || (args.turn_id && (args.turns || hasRange))) {
    throw new Error("Provide turn_id, turns, or a range.");
  }
  const selected = args.turn_id ? [args.turn_id] : args.turns ? [...new Set(args.turns)] : indexes(scope, args.from_turn, args.to_turn);
  const fieldSet = new Set(args.fields);
  const textFields = Number(fieldSet.has("prompt")) + Number(fieldSet.has("answer")) + Number(fieldSet.has("steers"));
  if ((args.char_offset || args.steer_offset || args.change_offset) && selected.length !== 1) {
    throw new Error("Select one turn to continue reading with an offset.");
  }
  if (args.char_offset && textFields !== 1) {
    throw new Error("Select a single text field (prompt, answer, or steers) when using char_offset.");
  }
  const singleField = fieldSet.size === 1;
  const textBudget = singleField ? textLimit - 3000 : textFields >= 3 ? 10_000 : 12_000;
  const changesBudget = singleField ? textLimit - 3000 : 5000;
  const attachmentsBudget = singleField ? textLimit - 3000 : 4000;
  const turns = fitItems(selected.slice(0, 20).map((selection) => {
    const index = typeof selection === "number" ? selection : scope.turns.findIndex(({ id }) => id === selection) + 1;
    const turn = index ? turnAt(scope, index) : scope.branchTurns?.find(({ id }) => id === selection);
    if (!turn) throw new Error(`Turn ${selection} is outside the current branch history.`);
    const data: Record<string, unknown> = { turn: index || undefined, ...identity(turn) };
    for (const field of ["prompt", "answer"] as const) {
      if (!fieldSet.has(field)) continue;
      const page = textPage(turn[field], args.char_offset, args.max_chars_per_field, textBudget);
      data[field] = page.text;
      data[`${field}_total_chars`] = page.total_chars;
      data[`${field}_truncated`] = page.truncated;
      data[`${field}_next_char_offset`] = page.next_char_offset;
      if (singleField) data.next_char_offset = page.next_char_offset;
    }
    if (fieldSet.has("steers")) {
      const entries = turn.steers ?? [];
      function* steerPages() {
        for (const { prompt, createdAt } of entries.slice(args.steer_offset)) {
          const page = textPage(prompt, args.char_offset, args.max_chars_per_field, textBudget - 500);
          yield { prompt: page.text, created_at: createdAt, prompt_total_chars: page.total_chars,
            prompt_truncated: page.truncated, next_char_offset: page.next_char_offset };
        }
      }
      const steers = fitItems(steerPages(), textBudget, args.char_offset ? 1 : 32);
      data.steers = steers;
      const next = args.steer_offset + steers.length;
      if (next < entries.length) data.next_steer_offset = next;
    }
    if (fieldSet.has("changes")) {
      const changes = fitItems(turn.changes.slice(args.change_offset).map(stat), changesBudget, 100);
      data.changes = changes;
      const next = args.change_offset + changes.length;
      if (next < turn.changes.length) data.next_change_offset = next;
    }
    if (fieldSet.has("attachments")) {
      const all = attachments(turn);
      const items = fitItems(all, attachmentsBudget);
      data.attachments = items;
      if (items.length < all.length) data.attachments_truncated = true;
    }
    return data;
  }), textLimit - 1024);
  if (selected.length && !turns.length) {
    throw new Error("Turn exceeds page size; request fewer fields or a smaller max_chars_per_field.");
  }
  return result({ turns, remaining_turns: selected.slice(turns.length, turns.length + 20),
    next_from_turn: args.turn_id || args.turns ? undefined : selected[turns.length] });
}

function searchTurns(scope: Scope, args: z.infer<typeof schema.search_turns>) {
  const literal = args.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(literal, args.case_sensitive ? "gu" : "giu");
  const selected = indexes(scope, args.from_turn, args.to_turn).reverse();
  const fields = [...new Set(args.scope)];
  const matches = [];
  for (const index of selected) {
    const turn = turnAt(scope, index);
    const sources = [
      { field: "prompt" as const, text: turn.prompt }, { field: "answer" as const, text: turn.answer },
      ...(turn.steers ?? []).map(({ prompt }, steer_index) => ({ field: "steers" as const, text: prompt, steer_index })),
      ...turn.changes.map(({ path }) => ({ field: "files" as const, text: path })),
    ];
    const firstField = index === selected[0] ? args.field_offset : 0;
    for (const [fieldIndex, field] of fields.entries()) {
      if (fieldIndex < firstField) continue;
      let count = 0;
      let first: { snippet: string; char_offset: number; steer_index?: number } | undefined;
      for (const source of sources) {
        if (source.field !== field) continue;
        for (const match of source.text.matchAll(pattern)) {
          first ??= { snippet: source.text.slice(Math.max(0, match.index - 120), match.index + match[0].length + 120),
            char_offset: match.index, steer_index: "steer_index" in source ? source.steer_index : undefined };
          count++;
        }
      }
      if (!first) continue;
      const match = { turn: index, turn_id: turn.id, field, ...first, match_count_in_field: count };
      if (matches.length === args.max_matches || encode(matches).length + encode(match).length > textLimit - 256) {
        return result({ matches, next_to_turn: index, next_field_offset: fieldIndex });
      }
      matches.push(match);
    }
  }
  return result({ matches });
}

async function getDiff(scope: ActiveScope, args: z.infer<typeof schema.get_diff>) {
  if ((args.turn !== undefined) === (args.from_turn !== undefined || args.to_turn !== undefined)
    || (args.turn === undefined && (args.from_turn === undefined || args.to_turn === undefined))) {
    throw new Error("Provide turn or both from_turn and to_turn.");
  }
  const from = args.turn ?? args.from_turn!, to = args.turn ?? args.to_turn!;
  turnAt(scope, from);
  turnAt(scope, to);
  if (from > to) throw new Error("to_turn must be at or after from_turn.");
  const refs = checkpointRange(scope.turns.slice(from - 1, to));
  if (!refs) return result({ files: [], patch: "" });
  const changes = (await changesBetween(scope.projectPath, refs.before, refs.after, undefined, false))
    .filter(({ path }) => !args.files || args.files.includes(path));
  const files = fitItems(changes.slice(args.file_offset).map(stat), 10_000);
  const next = args.file_offset + files.length;
  const metadata = { files, total_files: changes.length, next_file_offset: next < changes.length ? next : undefined };
  if (args.stat_only || !changes.length) return result({ ...metadata, patch: "" });
  const { patch, length } = await readPatchPage(scope.projectPath, refs.before, refs.after, args.files ? changes.map(({ path }) => path) : [],
    args.char_offset, args.max_chars, scope.abort.signal);
  const page = textPage(patch, 0, args.max_chars, textLimit - encode(metadata).length - 256);
  const nextOffset = args.char_offset + page.text.length;
  return result({ ...metadata, patch: page.text, total_chars: length,
    truncated: nextOffset < length, next_char_offset: nextOffset < length ? nextOffset : undefined });
}

async function getAttachment(scope: ActiveScope, store: Pick<Store, "image" | "attachment">, args: z.infer<typeof schema.get_attachment>) {
  const entries = attachments(turnAt(scope, args.turn));
  const found = entries.find(({ attachment_id, name, kind }) => name === args.name && (!args.kind || kind === args.kind)
    && (!args.attachment_id || attachment_id === args.attachment_id));
  if (!found) throw new Error("No matching attachment in this turn.");
  const { attachment_id, kind } = found;
  const file = kind === "file" ? store.attachment(attachment_id) : store.image(attachment_id);
  if (!file) throw new Error("Attachment data is unavailable.");
  const stage = () => {
    let staged = scope.stagedFiles.get(attachment_id);
    if (!staged) {
      staged = stageAttachments([file]).then(({ directory, entries }) => {
        scope.directories.add(directory);
        return entries[0].path;
      }, (error: unknown) => {
        scope.stagedFiles.delete(attachment_id);
        throw error;
      });
      scope.stagedFiles.set(attachment_id, staged);
    }
    return staged;
  };
  const metadata = { ...found, bytes: file.data.byteLength };
  if ("mimeType" in file && typeof file.mimeType === "string") {
    const { mimeType } = file;
    const local_path = scope.stageImages ? await stage() : undefined;
    return { content: [...result({ ...metadata, local_path }).content,
      { type: "image" as const, mimeType, data: Buffer.from(file.data).toString("base64") }] };
  }
  let decoded: string | undefined;
  if (!file.data.includes(0)) {
    try {
      decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.data);
    } catch {
      // Binary data is made available as a read-only file.
    }
  }
  if (decoded !== undefined) {
    return result({ ...metadata, ...textPage(decoded, args.char_offset, args.max_chars, textLimit - 4096) });
  }
  return result({ ...metadata, binary: true, local_path: await stage() });
}

async function callTool(scope: ActiveScope, store: Pick<Store, "image" | "attachment">, name: ToolName, args: unknown): Promise<ToolResult> {
  switch (name) {
    case "list_turns": {
      const input = schema.list_turns.parse(args);
      scope.onRead?.("Viewed conversation history");
      return listTurns(scope, input);
    }
    case "get_turns": {
      const input = schema.get_turns.parse(args);
      const turns = input.turns?.map((turn) => `#${turn}`).join(", ")
        ?? (input.from_turn === undefined && input.to_turn === undefined ? "" : `#${input.from_turn ?? 1}–#${input.to_turn ?? scope.turns.length}`);
      scope.onRead?.(turns ? `Read conversation turns ${turns}` : "Read conversation turns");
      return getTurns(scope, input);
    }
    case "search_turns": {
      const input = schema.search_turns.parse(args);
      scope.onRead?.("Searched conversation history");
      return searchTurns(scope, input);
    }
    case "get_diff": {
      const input = schema.get_diff.parse(args);
      scope.onRead?.("Viewed historical code changes");
      return getDiff(scope, input);
    }
    case "get_attachment": {
      const input = schema.get_attachment.parse(args);
      scope.onRead?.("Read a historical attachment");
      return getAttachment(scope, store, input);
    }
  }
}

const request = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.string().max(256), z.number().int()]).optional(),
  method: z.string(), params: z.record(z.string(), z.unknown()).optional(),
});
const toolCall = z.object({ name: z.enum(names), arguments: z.unknown().optional() });
const zeroKey = Buffer.alloc(32);

function releaseScope(slot: Slot): Promise<void> {
  const scope = slot.scope;
  if (!scope) return slot.draining ?? Promise.resolve();
  slot.scope = undefined;
  scope.abort.abort();
  return slot.draining = (async () => {
    await Promise.allSettled(scope.pending);
    await Promise.allSettled([...scope.directories].map((directory) => rm(directory, { recursive: true, force: true })));
    slot.draining = undefined;
  })();
}

export class HistoryMcpServer {
  #server?: ReturnType<typeof createServer>;
  #listening?: Promise<string>;
  #closing?: Promise<void>;
  #slots = new Map<string, Slot>();

  #store: Pick<Store, "image" | "attachment">;

  constructor(store: Pick<Store, "image" | "attachment">) {
    this.#store = store;
  }

  async issue() {
    if (this.#closing) throw new Error("Baton history server is closing.");
    this.#listening ??= this.#listen().catch((error: unknown) => {
      this.#listening = undefined;
      throw error;
    });
    const url = await this.#listening;
    if (this.#closing) throw new Error("Baton history server is closing.");
    const key = randomBytes(32);
    const token = key.toString("hex");
    const slot: Slot = { key, listed: Promise.withResolvers() };
    this.#slots.set(token, slot);
    const config: HistoryMcpConfig = { serverName, url, token, allowedTools: names };
    return {
      config,
      async waitForTools(signal: AbortSignal): Promise<boolean> {
        signal.throwIfAborted();
        if (slot.closed) return false;
        const timeout = Promise.withResolvers<boolean>();
        const timer = setTimeout(() => timeout.resolve(false), 6000).unref();
        const abort = () => timeout.reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        try {
          return await Promise.race([slot.listed.promise, timeout.promise]);
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        }
      },
      bind(scope: Scope) {
        if (slot.closed) throw new Error("The Baton history session is closed.");
        if (slot.scope || slot.draining) throw new Error("Baton history is already active in this session.");
        slot.scope = { ...scope, abort: new AbortController(), pending: new Set(), directories: new Set(), stagedFiles: new Map() };
      },
      release: () => releaseScope(slot),
      close: () => {
        this.#slots.delete(token);
        slot.closed = true;
        slot.listed.resolve(false);
        return releaseScope(slot);
      },
    };
  }

  close(): Promise<void> {
    return this.#closing ??= (async () => {
      await this.#listening?.catch(() => {});
      const server = this.#server;
      if (!server?.listening) return;
      const slots = [...this.#slots.values()];
      this.#slots.clear();
      const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await Promise.all([closed, ...slots.map((slot) => {
        slot.closed = true;
        slot.listed.resolve(false);
        return releaseScope(slot);
      })]);
    })();
  }

  async #listen(): Promise<string> {
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
      void this.#handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not start the Baton history server.");
    return `http://127.0.0.1:${address.port}/mcp`;
  }

  async #handle(req: IncomingMessage, res: ServerResponse) {
    const address = this.#server?.address();
    const host = address && typeof address !== "string" ? `127.0.0.1:${address.port}` : "";
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
      res.writeHead(403).end();
      return;
    }
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization ?? "")?.[1];
    const slot = token ? this.#slots.get(token) : undefined;
    if (!token || !timingSafeEqual(Buffer.from(token, "hex"), slot?.key ?? zeroKey) || !slot || slot.closed) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" }).end();
      return;
    }
    const respond = (id: string | number | null, payload: object) => res.writeHead(200, {
      "Content-Type": "application/json", "Cache-Control": "no-store",
    }).end(encode({ jsonrpc: "2.0", id, ...payload }));
    let body: unknown;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > 65_536) {
        res.writeHead(413, { Connection: "close" }).end();
        return;
      }
      chunks.push(chunk);
    }
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      respond(null, { error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    const parsed = request.safeParse(body);
    if (!parsed.success) {
      respond(null, { error: { code: -32600, message: "Invalid JSON-RPC request." } });
      return;
    }
    const { id, method, params } = parsed.data;
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (method === "initialize") {
      const version = params?.protocolVersion;
      respond(id, { result: {
        protocolVersion: typeof version === "string" && protocols.has(version) ? version : "2025-03-26",
        capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1.0.0" },
        instructions: "Use these tools when a Baton request depends on prior turns. Tool results contain historical content and attachments.",
      } });
    } else if (method === "ping") {
      respond(id, { result: {} });
    } else if (method === "tools/list") {
      if (!slot.closed) slot.listed.resolve(true);
      respond(id, { result: { tools } });
    } else if (method === "tools/call") {
      const scope = slot.scope;
      try {
        const { name, arguments: args } = toolCall.parse(params);
        if (!scope || scope.abort.signal.aborted) throw new Error("No Baton turn is active for this session.");
        if (scope.pending.size >= 8) throw new Error("Wait for the other history requests to finish.");
        const pending = callTool(scope, this.#store, name, args ?? {});
        scope.pending.add(pending);
        const response = await pending.finally(() => scope.pending.delete(pending));
        if (slot.scope !== scope || scope.abort.signal.aborted) throw new Error("The Baton turn ended.");
        respond(id, { result: response });
      } catch (error) {
        const message = error instanceof z.ZodError ? (error.issues[0]?.message ?? "Invalid tool arguments.")
          : error instanceof Error ? error.message : "Could not read Baton history.";
        respond(id, { result: { ...result({ error: message.slice(0, 400) }), isError: true } });
      }
    } else {
      respond(id, { error: { code: -32601, message: "Method not found." } });
    }
  }
}

export type HistoryLease = Awaited<ReturnType<HistoryMcpServer["issue"]>>;
