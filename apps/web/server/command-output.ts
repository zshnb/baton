import type { ServerResponse } from "node:http";
import { maxCommandTail, type CommandOutput, type CommandOutputFrame } from "../src/types.ts";

const maxCommands = 64;
type Tail = CommandOutput & { end: number; listeners: Set<() => void> };

export class CommandOutputHub {
  #tails = new Map<string, Tail>();

  #touch(turnId: string, commandId: string): Tail {
    const key = `${turnId}/${commandId}`;
    const tail = this.#tails.get(key) ?? { text: "", truncated: false, finished: false, end: 0, listeners: new Set<() => void>() };
    this.#tails.delete(key);
    this.#tails.set(key, tail);
    if (this.#tails.size > maxCommands) {
      const oldest = [...this.#tails].find(([, entry]) => entry.finished)?.[0] ?? this.#tails.keys().next().value!;
      const discarded = this.#tails.get(oldest)!;
      this.#tails.delete(oldest);
      this.#finish(discarded);
    }
    return tail;
  }

  track(turnId: string, commandId: string, finished: boolean): void {
    const tail = this.#touch(turnId, commandId);
    if (finished) this.#finish(tail);
  }

  append(turnId: string, commandId: string, text: string, fallback = false): void {
    if (!text) return;
    const tail = this.#touch(turnId, commandId);
    if (fallback && tail.text) return;
    // shortcut: keep a bounded in-memory tail, add a spool if full command logs are needed.
    tail.end += text.length;
    tail.text = (tail.text + text.slice(-maxCommandTail)).slice(-maxCommandTail).replace(/^[\uDC00-\uDFFF]/, "");
    tail.truncated = tail.end > tail.text.length;
    for (const notify of tail.listeners) notify();
  }

  #finish(tail: Tail): void {
    if (tail.finished) return;
    tail.finished = true;
    for (const notify of tail.listeners) notify();
  }

  finishTurn(turnId: string): void {
    for (const [key, tail] of this.#tails) {
      if (key.startsWith(`${turnId}/`)) this.#finish(tail);
    }
  }

  subscribe(turnId: string, commandId: string, res: ServerResponse): boolean {
    const tail = this.#tails.get(`${turnId}/${commandId}`);
    if (!tail) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dirty = true;
    let sent: number | undefined;
    let backpressured = false;
    function flush() {
      timer = undefined;
      if (!dirty || res.destroyed || res.writableEnded || res.writableNeedDrain) return;
      dirty = false;
      const { text, truncated, finished, end } = tail!;
      const start = end - text.length;
      const update: CommandOutputFrame = sent === undefined || sent < start || backpressured
        ? { mode: "replace", text, truncated, finished }
        : { mode: "append", text: text.slice(sent - start), truncated, finished };
      sent = end;
      const frame = JSON.stringify(update) + "\n";
      if (finished) res.end(frame);
      else backpressured = !res.write(frame);
    }
    function schedule() {
      if (dirty && !timer && !res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
        timer = setTimeout(flush, backpressured ? 500 : 100);
      }
    }
    function notify() {
      dirty = true;
      schedule();
    }
    tail.listeners.add(notify);
    res.on("drain", schedule);
    res.once("close", () => {
      clearTimeout(timer);
      tail.listeners.delete(notify);
      res.off("drain", schedule);
    });
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
    });
    flush();
    return true;
  }
}
