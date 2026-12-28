#!/usr/bin/env node
// A terminal-only peer. Require the readiness marker before each submission.
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("pi 1.12.0");
} else if (process.argv.includes("--help")) {
  console.log("--model --session");
} else {
  if (!process.stdin.isTTY) throw new Error("Expected a terminal");
  console.log("Enter a message");
  const lines = createInterface({ input: process.stdin, terminal: false });
  for await (const line of lines) {
    console.log("Received", line);
    if (line === "second") {
      lines.close();
      process.stdin.pause();
      break;
    }
  }
}
