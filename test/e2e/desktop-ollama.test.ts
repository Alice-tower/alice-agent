import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { API_VERSION, ClientSessionResultSchema, CLIENT_SESSION_HEADER } from "../../src/api/contracts.ts";
import { _electron } from "playwright";

test("Electron talks to an independent backend process and local Ollama", { skip: process.env.ALICE_TEST_OLLAMA !== "1", timeout: 240_000 }, async t => {
  const data = resolve("tmp/e2e-ollama", randomUUID());
  await mkdir(data, { recursive: true });
  const token = randomUUID() + randomUUID();
  const backend = spawn(process.execPath, [resolve("dist/backend/main.js")], {
    env: { ...process.env, ALICE_HOST: "127.0.0.1", ALICE_PORT: "0", ALICE_DATA_DIR: data, ALICE_SECRETS_DIR: resolve(data, "secrets"), ALICE_ACCESS_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (backend.exitCode !== null) return;
    const stopped = new Promise<void>(resolve => backend.once("exit", () => resolve()));
    backend.kill("SIGTERM"); await stopped;
  });
  const baseUrl = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Backend startup timed out")), 15_000);
    backend.once("exit", () => { clearTimeout(timer); reject(new Error("Backend could not start")); });
    backend.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
    });
  });
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const apiUrl = `${baseUrl}/api/v${API_VERSION}`;
  const connected = ClientSessionResultSchema.parse(await (await fetch(`${apiUrl}/client-session`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ attemptId: randomUUID() }),
  })).json());
  assert.equal(connected.status, "connected");
  if (connected.status !== "connected") return;
  const configured = await fetch(`${apiUrl}/providers`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: connected.credential, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Ollama test", protocol: "openai-chat", baseUrl: process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434/v1",
      ...(process.env.OLLAMA_API_KEY ? { apiKey: process.env.OLLAMA_API_KEY } : {}), maxTokensField: "max_tokens" }),
  });
  assert.equal(configured.status, 201);
  const provider = await configured.json();
  const headers = { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: connected.credential, "Content-Type": "application/json" };
  const models = await (await fetch(`${apiUrl}/providers/${provider.id}/models`, { headers })).json();
  const model = process.env.OLLAMA_MODEL ?? models[0]?.id;
  assert.ok(model);
  const policyResponse = await fetch(`${apiUrl}/model-policies`, { method: "POST", headers, body: JSON.stringify({ name: "Ollama policy", providerId: provider.id, model, parameters: {} }) });
  assert.equal(policyResponse.status, 201);
  const policy = await policyResponse.json();
  assert.equal((await fetch(`${apiUrl}/model-usages/chat`, { method: "PUT", headers, body: JSON.stringify({ primaryPolicyId: policy.id }) })).status, 200);
  delete env.ELECTRON_RUN_AS_NODE;
  env.ALICE_E2E_URL = baseUrl;
  env.ALICE_DESKTOP_DATA_DIR = resolve(data, "desktop");
  assert.equal((await fetch(`${apiUrl}/client-session`, { method: "DELETE", headers })).status, 200);
  const app = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env });
  t.after(async () => { await app.close(); });
  const page = await app.firstWindow();
  await page.getByTestId("access-token").fill(token);
  await page.getByTestId("connect").click();
  await page.getByTestId("workspace").waitFor({ state: "visible" });
  await page.getByTestId("message-input").fill("请务必先调用 get_backend_time 工具，再简短报告工具返回的当前本地时间。/no_think");
  await page.getByTestId("send").click();
  const response = page.locator('.message[data-role="assistant"]');
  await response.locator(":scope > :is(.run-usage, .run-notice)").first().waitFor({ timeout: 200_000 });
  assert.equal(await response.locator(".run-notice").count(), 0, await response.innerText());
  assert.match(await page.getByTestId("messages").innerText(), /工具活动/);
  const text = await page.locator('.message[data-role="assistant"] .message-body').last().innerText();
  assert.ok(text.trim());
  await mkdir(resolve("tmp/screenshots"), { recursive: true });
  await page.screenshot({ path: resolve("tmp/screenshots/alice-ollama.png") });
  t.diagnostic("Independent backend + Electron + Pi + Ollama + backend time tool completed.");
});
