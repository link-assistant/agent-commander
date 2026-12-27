// node --experimental-strip-types examples/connectors/client.ts print|app-server|app-server-ws
import {
  connectAgent,
  type ConnectorOptions,
  type Connection,
} from "agent-commander/connectors";

const connector = process.argv[2] ?? "app-server";
const options: ConnectorOptions = {
  tool: "codex",
  connector,
  executable: process.env.CODEX_BIN,
  readOnly: true,
};
if (connector === "app-server-ws") {
  options.endpoint = process.env.CODEX_URL;
  if (process.env.CODEX_TOKEN) options.tokenEnv = "CODEX_TOKEN";
}

const session: Connection = await connectAgent({
  ...options,
  async onEvent(event) {
    if (event.type === "result") console.log(event.text);
    if (event.type === "request" && event.requestId !== undefined) {
      await session.reply(event.requestId, "reject");
    }
  },
});
try {
  for (const prompt of ["Remember iris.", "What was the word?"]) {
    const { status } = await session.sendMessage(prompt);
    const completion = await session.waitForCompletion();
    console.log(status, completion.status, session.sessionId);
    if (!session.info.capabilities.includes("successive")) break;
  }
} finally {
  await session.close();
}
