import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

test("production entry point starts HTTP listener when imported by a wrapper", { timeout: 10000 }, async t => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", 'await import("./server.js")'], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  let output = "";
  const port = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => reject(new Error("Server exited: " + code)));
    const timer = setTimeout(() => reject(new Error("Server did not open a listener")), 5000);
    child.once("exit", () => clearTimeout(timer));
    child.stdout.on("data", chunk => {
      output += chunk;
      const match = output.match(/Server running at http:\/\/localhost:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  assert.ok(port > 0);
  const response = await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  await response.text();
});
