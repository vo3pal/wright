/**
 * Exercises the desktop-only credential boundary end to end: a Tauri-shaped
 * bootstrap frame enters the host on stdin, config builds the selected
 * adapter, and that adapter must put the credential on its first HTTP request.
 * No real provider or real API key is used.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTcpServer } from "node:net";
import type { ProviderId } from "./types.js";

interface BootstrapCase {
  kind: ProviderId;
  name: string;
  model: string;
  authHeader: string;
  expectedAuth: string;
  response: Record<string, unknown>;
}

const API_KEY = "bootstrap-test-api-key";
const CASES: BootstrapCase[] = [
  { kind: "gemini", name: "Google Gemini", model: "gemini-test", authHeader: "x-goog-api-key", expectedAuth: API_KEY, response: { models: [] } },
  { kind: "anthropic", name: "Anthropic", model: "claude-test", authHeader: "x-api-key", expectedAuth: API_KEY, response: { data: [] } },
  { kind: "openrouter", name: "OpenRouter", model: "openai/test", authHeader: "authorization", expectedAuth: `Bearer ${API_KEY}`, response: { data: [] } },
  { kind: "openai", name: "OpenAI", model: "gpt-test", authHeader: "authorization", expectedAuth: `Bearer ${API_KEY}`, response: { data: [] } },
  { kind: "zai", name: "Z.AI", model: "glm-test", authHeader: "authorization", expectedAuth: `Bearer ${API_KEY}`, response: { data: [] } },
  { kind: "kimi", name: "Kimi", model: "kimi-test", authHeader: "authorization", expectedAuth: `Bearer ${API_KEY}`, response: { data: [] } },
  { kind: "deepseek", name: "DeepSeek", model: "deepseek-test", authHeader: "authorization", expectedAuth: `Bearer ${API_KEY}`, response: { data: [] } },
];

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a local provider port.");
  return address.port;
}

async function freeTcpPort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a local bridge port.");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function runCase(entry: BootstrapCase): Promise<void> {
  let seenAuth: string | undefined;
  let seenContentType: string | undefined;
  const providerServer = createServer((request, response) => {
    const auth = request.headers[entry.authHeader];
    seenAuth = Array.isArray(auth) ? auth.join(", ") : auth;
    seenContentType = request.headers["content-type"];
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(entry.response));
  });
  const providerPort = await listen(providerServer);
  const bridgePort = await freeTcpPort();
  const dataDir = mkdtempSync(join(tmpdir(), `wright-${entry.kind}-bootstrap-`));
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WRIGHT_DESKTOP: "1",
      WRIGHT_DATA_DIR: dataDir,
      WRIGHT_BRIDGE_PORT: String(bridgePort),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const output = createInterface({ input: child.stdout, terminal: false });
  let shutdownSent = false;
  let settled = false;

  const completion = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${entry.name} bootstrap timed out.${stderr ? `\n${stderr}` : ""}`));
    }, 15_000);
    output.on("line", (line) => {
      const event = JSON.parse(line) as { type?: string };
      if (event.type === "models" && !shutdownSent) {
        shutdownSent = true;
        child.stdin.write(`${JSON.stringify({ id: "shutdown", type: "shutdown" })}\n`);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) resolve();
      else reject(new Error(`${entry.name} host exited with ${code}.${stderr ? `\n${stderr}` : ""}`));
    });
  });

  child.stdin.write(`${JSON.stringify({
    type: "provider_bootstrap",
    provider: {
      id: entry.kind,
      name: entry.name,
      kind: entry.kind,
      baseUrl: `http://127.0.0.1:${providerPort}`,
      model: entry.model,
    },
    apiKey: API_KEY,
  })}\n`);

  try {
    await completion;
    if (seenAuth !== entry.expectedAuth) {
      throw new Error(`${entry.name} did not attach ${entry.authHeader} after desktop bootstrap.`);
    }
    if (seenContentType !== "application/json") {
      throw new Error(`${entry.name} did not protect its JSON content type.`);
    }
    console.log(`  ok   - ${entry.name} desktop bootstrap attaches native authentication`);
  } finally {
    output.close();
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  for (const entry of CASES) await runCase(entry);
  console.log(`\nProvider bootstrap smoke: ${CASES.length} passed, 0 failed`);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
