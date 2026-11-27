import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonlRpc, RpcError } from "../src/rpc.ts";

test("handles split UTF-8, concurrent requests and protocol errors", async () => {
  const rpc = new JsonlRpc([process.execPath, "-e", `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "fail") {
        process.stdout.write(JSON.stringify({ id, error: { code: -32010, message: "fixture error" } }) + "\\n");
      } else {
        const frame = Buffer.from(JSON.stringify({ id, result: "接力" }) + "\\n");
        const split = frame.indexOf(Buffer.from("接")) + 1;
        process.stdout.write(frame.subarray(0, split));
        setTimeout(() => process.stdout.write(frame.subarray(split)), 30);
      }
    });
  `], process.cwd(), false);
  try {
    const failed = assert.rejects(rpc.request("fail", {}), (error) =>
      error instanceof RpcError && error.code === -32010 && error.message === "fail: fixture error");
    assert.equal(await rpc.request("text", {}), "接力");
    await failed;
  } finally {
    await rpc.close();
  }
});

test("rejects outstanding requests when a child emits an invalid frame or exits", async () => {
  for (const script of ["process.stdout.write('not JSON\\n')", "process.exit(12)"]) {
    const rpc = new JsonlRpc([process.execPath, "-e", script], process.cwd(), true);
    try {
      await assert.rejects(rpc.request("initialize", {}), /Invalid .*JSON-RPC frame|exited \(12\)/);
      await assert.rejects(rpc.request("initialize", {}));
    } finally {
      await rpc.close();
    }
  }
});
