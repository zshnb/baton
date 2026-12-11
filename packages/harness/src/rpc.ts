import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";

const wireId = z.union([z.string(), z.number().int()]);
const record = z.record(z.string(), z.unknown());
const call = z.object({ id: wireId.optional(), method: z.string(), params: record.nullish() });
const reply = z.union([
  z.object({ id: wireId, error: z.object({ code: z.number(), message: z.string() }) }),
  z.object({ id: wireId, result: z.unknown().refine((value) => value !== undefined) }),
]);
const maxFrameBytes = 32 * 1024 * 1024;

export type Params = z.infer<typeof record>;
export type Command = readonly [executable: string, ...args: string[]];
type WireCodec = { encode(frame: Params): object; decode(frame: unknown): unknown };

export class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class JsonlRpc {
  #child: ChildProcessWithoutNullStreams;
  #version: { jsonrpc?: "2.0" };
  #codec?: WireCodec;
  #exited = Promise.withResolvers<void>();
  #pending = new Map<number, {
    method: string;
    timer?: ReturnType<typeof setTimeout>;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  #nextId = 1;
  #error?: Error;
  onEnd: (error: Error) => void = () => {};
  onNotification: (method: string, params: Params) => void = () => {};
  onRequest: (method: string, params: Params) => unknown = (method) => {
    throw new RpcError(-32601, `Unsupported server request: ${method}`);
  };

  constructor(command: Command, cwd: string, includeVersion: boolean, options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }, codec?: WireCodec) {
    const [executable, ...args] = command;
    this.#version = includeVersion ? { jsonrpc: "2.0" } : {};
    this.#codec = codec;
    this.#child = spawn(executable, args, { cwd, stdio: "pipe", ...options });
    this.#child.stderr.resume();
    this.#child.on("error", (error) => this.#fail(error));
    this.#child.stdin.on("error", (error) => this.#fail(error));
    this.#child.on("close", (code, signal) => {
      this.#exited.resolve();
      this.#fail(new Error(`${executable} exited (${signal ?? code})`));
    });

    const decoder = new StringDecoder("utf8");
    let line = "";
    let bytes = 0;
    this.#child.stdout.on("data", (chunk: Buffer) => {
      if (this.#error) return;
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        const end = newline === -1 ? chunk.length : newline;
        bytes += end - offset;
        if (bytes > maxFrameBytes) {
          this.#fail(new Error(`${executable} exceeded the JSON-RPC frame limit`));
          return;
        }
        line += decoder.write(chunk.subarray(offset, end));
        if (newline === -1) return;
        try {
          line += decoder.end();
          if (line.trim()) {
            const frame: unknown = JSON.parse(line);
            this.#receive(this.#codec ? this.#codec.decode(frame) : frame);
          }
        } catch (error) {
          this.#fail(new Error(`Invalid ${executable} JSON-RPC frame`, { cause: error }));
          return;
        }
        line = "";
        bytes = 0;
        offset = end + 1;
      }
    });
  }

  get error() {
    return this.#error;
  }

  request(method: string, params: Params, timeoutMs = 30_000, { fatalTimeout = true } = {}): Promise<unknown> {
    if (this.#error) return Promise.reject(this.#error);
    const id = this.#nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = timeoutMs > 0 ? setTimeout(() => {
      const error = new Error(`JSON-RPC request timed out: ${method}`);
      if (fatalTimeout) this.#fail(error);
      else {
        this.#pending.delete(id);
        reject(error);
      }
    }, timeoutMs) : undefined;
    this.#pending.set(id, { method, resolve, reject, timer });
    this.#send({ id, method, params });
    return promise;
  }

  notify(method: string, params?: Params): void {
    if (this.#error) throw this.#error;
    this.#send({ method, params });
  }

  async close(): Promise<void> {
    this.#fail(new Error("JSON-RPC connection closed"));
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), 1_000);
    try {
      await this.#exited.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  #send(frame: Params): void {
    if (!this.#error) this.#child.stdin.write(JSON.stringify(this.#codec ? this.#codec.encode(frame) : { ...this.#version, ...frame }) + "\n");
  }

  #fail(error: Error): void {
    if (this.#error) return;
    this.#error = error;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    this.#child.kill();
    this.onEnd(error);
  }

  #receive(frame: unknown): void {
    const message = call.safeParse(frame);
    if (message.success) {
      const { id, method, params } = message.data;
      if (id === undefined) {
        this.onNotification(method, params ?? {});
      } else {
        void Promise.resolve().then(() => this.onRequest(method, params ?? {})).then(
          (result) => this.#send({ id, result: result ?? null }),
          (error: unknown) => this.#send({
            id,
            error: error instanceof RpcError
              ? { code: error.code, message: error.message }
              : { code: -32602, message: "Invalid server request" },
          }),
        );
      }
      return;
    }

    const response = reply.parse(frame);
    // Client IDs are numeric. A server request can use the same ID in the other direction.
    if (typeof response.id !== "number") return;
    const pending = this.#pending.get(response.id);
    if (!pending) return;
    this.#pending.delete(response.id);
    clearTimeout(pending.timer);
    if ("error" in response) {
      pending.reject(new RpcError(response.error.code, `${pending.method}: ${response.error.message}`));
    } else {
      pending.resolve(response.result);
    }
  }
}
