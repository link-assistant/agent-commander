// A standalone adapter. Never pass credentials or production prompts to this demo.
export default {
  id: "echo",
  tools: ["demo"],
  protocol: "echo-v1",
  transport: "memory",
  input: "text",
  output: "text",
  ownership: "owned",
  capabilities: ["prompt", "successive"],
  probe(options) {
    if (
      options.readOnly ||
      options.approveEach ||
      options.planOnly ||
      options.sandboxMode
    ) {
      return {
        available: false,
        message: "The demo does not support permission policies",
      };
    }
    return { available: true, version: "1" };
  },
  open(_, emit) {
    return {
      send(text) {
        if (typeof text !== "string") throw new TypeError("Expected text");
        emit({ type: "result", text });
        emit({ type: "complete", status: "completed" });
        return { status: "delivered" };
      },
      close() {},
    };
  },
};
