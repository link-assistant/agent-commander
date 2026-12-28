// node examples/connectors/client.mjs print|app-server|app-server-ws
import { connectAgent } from "agent-commander/connectors";

const connector = process.argv[2] ?? "app-server";
const session = await connectAgent({
  tool: "codex",
  connector,
  readOnly: true,
  executable: process.env.CODEX_BIN,
  ...(connector === "app-server-ws" && {
    endpoint: process.env.CODEX_URL,
    tokenEnv: process.env.CODEX_TOKEN ? "CODEX_TOKEN" : undefined,
  }),
  onEvent(event) {
    if (event.type === "result") console.log(event.text);
    if (event.type === "request")
      return session.reply(event.requestId, "reject");
  },
});
try {
  const prompts = ["Remember the word iris."];
  if (session.info.capabilities.includes("successive")) {
    prompts.push("What word did I ask you to remember?");
  }
  for (const text of prompts) {
    console.log(await session.sendMessage(text));
    console.log((await session.waitForCompletion()).status);
  }
} finally {
  await session.close();
}
