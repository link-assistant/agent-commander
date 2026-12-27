#!/usr/bin/env node
// Credential-free native CLI stand-in, also used by Rust and the CLI bridge.
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync, watchFile } from "node:fs";

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const value = (flag) => (has(flag) ? args[args.indexOf(flag) + 1] : undefined);
const standard = value("--json-standard");
const agy =
  !has("-p") && !standard && process.env.AGY_CLI_DISABLE_AUTO_UPDATE === "true";
if (has("--version")) {
  console.log("fixture 1.6.1");
} else if (has("--help")) {
  console.log(`--print
--input-format text ${process.env.OLD_CLI ? "" : "stream-json"}
--output-format text json stream-json
--include-partial-messages
--compact-json
--prompt
--interactive
--model
--mode
--session
--conversation
--resume
--continue
--no-fork
--fork
--fork-session
--approval-mode
--sandbox
--json-standard opencode claude
--json
--format
--permission-mode ${process.env.OLD_CLI ? "" : '"manual"'}
--session-id
--input-file
--json-file
--json-fd
--remote
--remote-auth-token-env
--cloud
--env
--standalone
--no-server
--server
--bg
--remote-agent`);
} else if (has("--input-file")) {
  const path = value("--input-file");
  const fd = Number(value("--json-fd")) || value("--json-file");
  if (fd === 3 && !process.env.QWEN_CODE_NO_RELAUNCH) {
    throw new Error("The relaunch supervisor does not inherit descriptor 3");
  }
  const send = (frame) => appendFileSync(fd, `${JSON.stringify(frame)}\n`);
  let cursor = 0;
  watchFile(path, { interval: 40 }, () => {
    const data = readFileSync(path, "utf8");
    const frames = data.slice(cursor).trim().split("\n").filter(Boolean);
    cursor = data.length;
    for (const item of frames) {
      const command = JSON.parse(item);
      if (command.type === "submit") {
        send({
          type: "assistant",
          message: { content: command.text },
          session_id: "s1",
        });
        send({ type: "stream_event", event: { type: "message_stop" } });
      }
    }
  });
  send({ type: "system", subtype: "session_start", session_id: "s1" });
} else if (has("--input-format")) {
  const lines = createInterface({ input: process.stdin, terminal: false });
  const out = (frame) =>
    console.log(JSON.stringify({ session_id: "s1", ...frame }));
  for await (const line of lines) {
    const frame = JSON.parse(line);
    const text = frame.message?.content ?? frame.message;
    if (text === "malformed") {
      console.log("{");
      continue;
    }
    if (text === "disconnect") {
      console.error("401 Bearer synthetic-secret");
      process.stdin.destroy();
      process.exitCode = 1;
      break;
    }
    if (text === "ask") {
      out(
        standard
          ? { type: "permission_request", permissionID: "ask-1", tool: "shell" }
          : {
              type: "control_request",
              request_id: "ask-1",
              request: {
                subtype: "can_use_tool",
                tool_name: "shell",
                input: { command: "ls" },
              },
            },
      );
      continue;
    }
    if (text === "hold") {
      out({ type: "tool_use" });
      continue;
    }
    if (has("--include-partial-messages")) {
      const buf = Buffer.from(
        '{"type":"stream_event","event":{"delta":{"text":"📦"}}}\r\n',
      );
      const split = buf.indexOf("📦") + 1;
      process.stdout.write(buf.subarray(0, split));
      await new Promise((resolve) => setTimeout(resolve, 10));
      process.stdout.write(buf.subarray(split));
    }
    const result =
      text ??
      frame.response?.response?.behavior ??
      frame.response ??
      frame.request?.subtype ??
      frame.type;
    out({
      ...(agy ? { event: "result" } : { type: "result" }),
      result,
      frame,
      usage: { input_tokens: 1, output_tokens: 2 },
    });
    if (standard) {
      out({ type: standard === "claude" ? "idle" : "session_idle" });
    }
  }
} else {
  if (process.env.FIXTURE_UNTRUSTED) {
    console.error(
      'Approval mode overridden to "default" because the current folder is not trusted.',
    );
  }
  let stdin = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    stdin += chunk;
  }
  if (has("--bg")) {
    console.log("bg-1");
  } else {
    const result = {
      type: "result",
      session_id: "s1",
      args,
      stdin,
      result: "ok",
    };
    console.log(
      JSON.stringify(result, null, value("--output-format") === "json" ? 2 : 0),
    );
  }
}
