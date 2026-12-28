// Shared HTTP fixture. Count POSTs so a client cannot hide a resubmission
// behind an apparently successful reconnect.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export async function serve() {
  const prompts = [];
  const server = createServer(async (req, res) => {
    const reply = (data) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== "Bearer integration-test") {
      res.statusCode = 401;
      reply({
        error: "Authentication required",
        header: req.headers.authorization,
      });
      return;
    }
    if (req.url === "/health") {
      reply({ status: "ok" });
      return;
    }
    if (req.url === "/session" || req.url === "/session/shared") {
      reply({ id: "shared" });
      return;
    }
    if (req.url === "/session/shared/message") {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }
      const text = JSON.parse(body).parts[0].text;
      prompts.push(text);
      if (text === "drop") {
        res.destroy();
        return;
      }
      reply({
        info: { id: String(prompts.length) },
        parts: [{ type: "text", text }],
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    prompts,
    close: () => server.close(),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const fixture = await serve();
  console.log(fixture.endpoint);
  process.stdin.resume().once("end", fixture.close);
}
