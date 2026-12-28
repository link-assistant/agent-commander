// Offline examples check. Build the Rust example once with cargo build
// --manifest-path rust/Cargo.toml --example connectors before running this file.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { makePeer } from "./rpc-peer.mjs";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const { WebSocketServer } = createRequire(resolve(cwd, "js/package.json"))(
  "ws",
);
const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await once(server, "listening");
let prompts = 0;
server.on("connection", (socket, req) => {
  assert.equal(req.headers.authorization, "Bearer mock-credential");
  const peer = makePeer((frame) => socket.send(JSON.stringify(frame)));
  socket.on("message", (message) => {
    const frame = JSON.parse(message.toString());
    if (frame.method === "turn/start") prompts++;
    peer(frame);
  });
});

try {
  for (const connector of ["print", "app-server", "app-server-ws"]) {
    const bin = connector === "print" ? "native" : "rpc-peer";
    const env = {
      PATH: process.env.PATH,
      CODEX_BIN: resolve(cwd, "experiments/connectors/" + bin + ".mjs"),
      CODEX_TOKEN: "mock-credential",
      CODEX_URL: "ws://127.0.0.1:" + server.address().port,
    };
    for (const [program, ...args] of [
      [process.execPath, "examples/connectors/client.mjs"],
      [
        process.execPath,
        "--experimental-strip-types",
        "examples/connectors/client.ts",
      ],
      [resolve(cwd, "rust/target/debug/examples/connectors")],
    ]) {
      const { stdout } = await promisify(execFile)(
        program,
        [...args, connector],
        { cwd, env },
      );
      if (connector === "print") assert.match(stdout, /unconfirmed/);
      else assert.equal(stdout.match(/accepted/g)?.length, 2);
      console.log(args.at(-1) || "Rust", connector, "passed");
    }
  }
  assert.equal(prompts, 6);
} finally {
  for (const socket of server.clients) socket.terminate();
  server.close();
}
