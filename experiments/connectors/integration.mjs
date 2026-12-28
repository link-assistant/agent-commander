// Explicitly enabled only. Each row runs the selected installed agent, which
// may bill for model usage or change files. Use a disposable working directory.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { parseNotation, stringifyNotation } from "../../js/src/notation.mjs";

const serialize = process.argv.includes("--json") ? JSON.stringify : stringifyNotation;
import {
  connectAgent,
  listConnectors,
  probeConnector,
} from "../../js/src/connectors/index.mjs";

async function terminal(session, test, transcript) {
  const { promptAfter, expect, secondExpect, terminalMode } = test;
  assert(
    promptAfter && expect,
    "Provide a terminal readiness marker and expected text",
  );
  const waitFor = async (marker) => {
    const end = Date.now() + (test.timeoutMs ?? 30000);
    while (!transcript().includes(marker)) {
      if (Date.now() >= end) throw Error("Missing expected terminal output");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await waitFor(promptAfter);
  if (terminalMode !== "hub") {
    for (const [message, marker] of [
      [test.prompt, expect],
      [test.second, secondExpect],
    ]) {
      assert(
        message && marker,
        "Provide two terminal prompts and distinct expected responses",
      );
      assert.equal((await session.sendMessage(message)).status, "unconfirmed");
      await waitFor(marker);
    }
  } else {
    await waitFor(expect);
  }
}

async function turn(session, test, content, first) {
  const receipt = await session.sendMessage(content, {
    attachments: first ? test.attachments : undefined,
  });
  assert(
    ["accepted", "unconfirmed", "queued", "delivered"].includes(receipt.status),
  );
  if (first && test.during) {
    assert(["steer", "queue"].includes(test.during));
    const ack = await session.sendMessage(
      test.followUp ?? "Please be concise.",
      { mode: test.during, turnId: receipt.turnId },
    );
    assert(ack.status);
  }
  if (first && test.interrupt) await session.interrupt();
  const result = await session.waitForCompletion();
  assert(
    !result.error &&
      !result.exitCode &&
      !["failed", "error"].includes(result.status),
    "Agent reported a failed turn",
  );
  if (first && test.interrupt)
    assert(["interrupted", "aborted", "cancelled"].includes(result.status));
}

async function run(test) {
  const { tool, connector } = test;
  assert(!("token" in test), "Use tokenEnv");
  const probe = await probeConnector(test);
  assert(probe.available, probe.message);
  let seen = "";
  let failed;
  const session = await connectAgent({
    ...test,
    onEvent(event) {
      if (event.type === "request")
        return session.reply(event.requestId, "reject");
      if (event.type === "error") failed = true;
      if (event.text) seen = (seen + event.text).slice(-262144);
    },
    onDisconnect(error) {
      failed = error.code;
    },
  });
  let count = 1;
  try {
    if (connector === "pty") {
      await terminal(session, test, () => seen);
      count = test.terminalMode === "hub" ? 0 : 2;
    } else {
      await turn(
        session,
        test,
        test.prompt ??
          (connector === "file"
            ? ""
            : "Remember the word iris. Do not use tools."),
        true,
      );
      const id = session.sessionId;
      if (session.info.capabilities.includes("successive")) {
        await turn(
          session,
          test,
          test.second ??
            "What word did I ask you to remember? Do not use tools.",
          false,
        );
        if (id) assert.equal(session.sessionId, id, "Session changed");
        count++;
      }
      if (test.expect)
        assert(seen.includes(test.expect), "Missing expected response");
    }
    assert(!failed, "Agent emitted an error");
    if (session.info.ownership === "shared") {
      await session.detach();
      const after = await probeConnector(test);
      assert(after.available, "Shared endpoint no longer available");
    }
  } finally {
    await session.close();
  }
  console.log(
    serialize({
      tool,
      connector,
      version: probe.version ?? probe.server,
      count,
      pass: true,
    }),
  );
}

if (process.argv[2] === "--list") {
  for (const { tool, id: connector } of listConnectors())
    console.log(serialize({ tool, connector }));
} else if (process.env.RUN_AGENT_CONNECTORS === "1" && process.argv[2]) {
  const tests = parseNotation(await readFile(process.argv[2], "utf8"));
  for (const test of tests) {
    try {
      await run(test);
    } catch (error) {
      console.error(
        serialize({
          tool: test.tool,
          connector: test.connector,
          pass: false,
          code: error.code,
          message: error.message,
        }),
      );
      process.exitCode = 1;
    }
  }
} else {
  throw Error(
    "List with --list. To use real agents set RUN_AGENT_CONNECTORS=1 and pass a LiNo or JSON array file.",
  );
}
