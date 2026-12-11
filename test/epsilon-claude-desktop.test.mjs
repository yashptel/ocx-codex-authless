import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(projectRoot, "epsilon-claude-desktop.cjs");
const require = createRequire(import.meta.url);
const { buildModels, resolveConfigLibraryDir } = require(scriptPath);

const API_KEY = "ep_test_secret";
const EPSILON_URL = "https://dashboard.epsiloncode.eu/proxycv";

// Loaded into the installer process: any network attempt is recorded and fails.
const NO_NETWORK = `
const fs = require("node:fs");
const net = require("node:net");
const log = process.env.NETWORK_LOG;
const block = (what) => { fs.appendFileSync(log, what + "\\n"); throw new Error("network blocked: " + what); };
globalThis.fetch = async (url) => block("fetch " + url);
net.Socket.prototype.connect = function () { block("socket connect"); };
`;

async function startRelay({ models, acceptedHeader = "x-api-key", status = 200 }) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    const accepted =
      acceptedHeader === "authorization"
        ? request.headers.authorization === `Bearer ${API_KEY}`
        : request.headers["x-api-key"] === API_KEY;
    if (!accepted) return response.writeHead(401).end("{}");
    if (request.url.split("?")[0] !== "/relay/relay/models") return response.writeHead(404).end("{}");
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ models }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/relay`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "epsilon-claude-desktop-"));
  const configLibraryDir = path.join(home, "configLibrary");
  const relayDir = path.join(home, "relay");
  fs.mkdirSync(configLibraryDir);
  fs.writeFileSync(
    path.join(configLibraryDir, "_meta.json"),
    JSON.stringify({ appliedId: "abc", entries: [{ id: "abc", name: "opencodex" }] }),
  );
  fs.writeFileSync(path.join(configLibraryDir, "abc.json"), "{}");
  const environment = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    EPSILON_API_KEY: API_KEY,
    EPSILON_CLAUDE_DESKTOP_CONFIG_DIR: configLibraryDir,
    EPSILON_CLAUDE_DESKTOP_HOME: relayDir,
  };
  for (const name of ["EPSILON_BASE_URL", "EPSILON_MODELS", "EPSILON_AUTH_SCHEME", "EPSILON_DEFAULT_BASE_URL", "EPSILON_EXTRA_MODELS"]) delete environment[name];
  // Safety net: discovery for a custom gateway can never reach the real upstream.
  environment.EPSILON_UPSTREAM_URL = "http://127.0.0.1:9/never";
  return { home, configLibraryDir, relayDir, environment };
}

// A leftover relay from an earlier version (plist path stays absent, so launchctl is never run).
function addOldRelay(fixture) {
  fs.mkdirSync(fixture.relayDir);
  fs.writeFileSync(path.join(fixture.relayDir, "relay.json"), "{}");
  fs.writeFileSync(path.join(fixture.relayDir, "relay.cjs"), "");
}

function runScript(fixture, args = [], { stdin = null, noNetwork = false } = {}) {
  const env = { ...fixture.environment };
  if (noNetwork) {
    const preload = path.join(fixture.home, "no-network.cjs");
    fs.writeFileSync(preload, NO_NETWORK);
    env.NETWORK_LOG = path.join(fixture.home, "network.log");
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --require ${JSON.stringify(preload)}`.trim();
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, stdin ? ["-", ...args] : [scriptPath, ...args], {
      cwd: os.tmpdir(),
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(stdin ?? "");
  });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function epsilonProfileFile(fixture) {
  const meta = readJson(path.join(fixture.configLibraryDir, "_meta.json"));
  const entry = meta.entries.find((candidate) => candidate.name === "epsilon");
  return path.join(fixture.configLibraryDir, `${entry.id}.json`);
}

function backups(fixture, prefix) {
  return fs.readdirSync(fixture.configLibraryDir).filter((name) => name.startsWith(`${prefix}.bak-epsilon-`));
}

function networkLog(fixture) {
  const file = path.join(fixture.home, "network.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

test("the default path makes no network request and writes the built-in models", async () => {
  const fixture = makeFixture();
  addOldRelay(fixture);

  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(networkLog(fixture), "");
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(API_KEY));

  const meta = readJson(path.join(fixture.configLibraryDir, "_meta.json"));
  assert.deepEqual(meta.entries[0], { id: "abc", name: "opencodex" });
  assert.equal(meta.appliedId, meta.entries[1].id);

  const profile = readJson(epsilonProfileFile(fixture));
  assert.equal(profile.inferenceProvider, "gateway");
  assert.equal(profile.inferenceGatewayBaseUrl, EPSILON_URL);
  assert.equal(profile.inferenceGatewayApiKey, API_KEY);
  assert.equal(profile.inferenceGatewayAuthScheme, "x-api-key");
  assert.deepEqual(profile.inferenceModels, [
    { name: "claude-opus-5-5[200k]", anthropicFamilyTier: "opus", isFamilyDefault: true },
    { name: "claude-sonnet-5-5[200k]", anthropicFamilyTier: "sonnet", isFamilyDefault: true },
    { name: "claude-fable-5-2[200k]" },
  ]);
  assert.equal(fs.existsSync(fixture.relayDir), false);
  assert.equal(backups(fixture, "_meta.json").length, 1);
});

test("the default URL from EPSILON_BASE_URL is also used offline", async () => {
  const fixture = makeFixture();
  fixture.environment.EPSILON_BASE_URL = EPSILON_URL;
  const result = await runScript(fixture, ["--no-discover"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(networkLog(fixture), "");
  assert.match(result.stdout, /built-in list/);
});

test("--models and EPSILON_MODELS override the list; --auth-scheme bearer is recorded", async () => {
  const fixture = makeFixture();
  const result = await runScript(
    fixture,
    ["--base-url", EPSILON_URL, "--no-discover", "--models", "claude-opus-5-5, claude-opus-5-5[1m]", "--auth-scheme", "bearer"],
    { noNetwork: true },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(networkLog(fixture), "");
  const profile = readJson(epsilonProfileFile(fixture));
  assert.equal(profile.inferenceGatewayAuthScheme, undefined);
  assert.deepEqual(profile.inferenceModels, [
    { name: "claude-opus-5-5", anthropicFamilyTier: "opus", isFamilyDefault: true, supports1m: true },
  ]);

  const second = makeFixture();
  second.environment.EPSILON_MODELS = "claude-sonnet-5-5";
  const viaEnv = await runScript(second, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.deepEqual(readJson(epsilonProfileFile(second)).inferenceModels.map((m) => m.name), ["claude-sonnet-5-5"]);
});

test("--models with a non-Claude name changes nothing", async () => {
  const fixture = makeFixture();
  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover", "--models", "gpt-6-astra"], {
    noNetwork: true,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /need a Claude-style alias/);
  assert.equal(networkLog(fixture), "");
  assert.deepEqual(fs.readdirSync(fixture.configLibraryDir).sort(), ["_meta.json", "abc.json"]);
});

test("reads the key from the Epsilon CLI credentials file", async () => {
  const fixture = makeFixture();
  delete fixture.environment.EPSILON_API_KEY;
  fs.mkdirSync(path.join(fixture.home, ".epsilon-cli"));
  fs.writeFileSync(path.join(fixture.home, ".epsilon-cli", "credentials.json"), JSON.stringify({ apiKey: API_KEY }));
  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(epsilonProfileFile(fixture)).inferenceGatewayApiKey, API_KEY);
});

test("reapplying reuses the profile and backs it up", async () => {
  const fixture = makeFixture();
  await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  const profileFile = epsilonProfileFile(fixture);
  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(epsilonProfileFile(fixture), profileFile);
  assert.equal(readJson(path.join(fixture.configLibraryDir, "_meta.json")).entries.length, 2);
  assert.equal(backups(fixture, "_meta.json").length, 1);
  assert.equal(backups(fixture, path.basename(profileFile)).length, 1);
});

test("--revert restores the previous profile and removes the epsilon profile and relay", async () => {
  const fixture = makeFixture();
  const metaBefore = fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8");
  await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  const profileFile = epsilonProfileFile(fixture);
  addOldRelay(fixture);

  const result = await runScript(fixture, ["--revert"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8"), metaBefore);
  assert.equal(fs.existsSync(profileFile), false);
  assert.equal(fs.existsSync(fixture.relayDir), false);

  const second = await runScript(fixture, ["--revert"]);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /No epsilon profile/);
});

test("works when piped to node on stdin and creates a missing config library", async () => {
  const fixture = makeFixture();
  fs.rmSync(fixture.configLibraryDir, { recursive: true });
  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], {
    stdin: fs.readFileSync(scriptPath),
    noNetwork: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(networkLog(fixture), "");
  const meta = readJson(path.join(fixture.configLibraryDir, "_meta.json"));
  assert.deepEqual(meta.entries.map((entry) => entry.name), ["epsilon"]);
});

test("rejects unknown arguments, removed flags, and invalid auth schemes", async () => {
  for (const [args, pattern] of [
    [["--nope"], /Unknown argument: --nope/],
    [["--port", "1234"], /Unknown argument: --port/],
    [["--auth-scheme", "basic"], /--auth-scheme must be one of/],
    [["--models", " , "], /model list is empty/],
  ]) {
    const result = await runScript(makeFixture(), args, { noNetwork: true });
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, pattern);
  }
});

test("resolves the Claude-3p config library for each platform", () => {
  assert.equal(
    resolveConfigLibraryDir({ env: {}, platform: "darwin", home: "/Users/a" }),
    "/Users/a/Library/Application Support/Claude-3p/configLibrary",
  );
  assert.equal(
    resolveConfigLibraryDir({ env: {}, platform: "linux", home: "/home/a" }),
    "/home/a/.config/Claude-3p/configLibrary",
  );
  assert.equal(
    resolveConfigLibraryDir({ env: { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, platform: "win32", home: "C:\\Users\\a" }),
    "C:\\Users\\a\\AppData\\Local\\Claude-3p\\configLibrary",
  );
});

test("buildModels marks one default per family and never defaults an alias", () => {
  const { models } = buildModels(["gpt-6-astra", "claude-opus-4-1", "claude-opus-4-5"]);
  assert.deepEqual(models.map((model) => model.isFamilyDefault ?? false), [false, true, false]);
});

async function startModelsGateway({ modelIds, status = 200, acceptedHeader = "x-api-key" }) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    const accepted = acceptedHeader === "authorization"
      ? request.headers.authorization === `Bearer ${API_KEY}`
      : request.headers["x-api-key"] === API_KEY;
    if (!accepted) return response.writeHead(401).end("{}");
    if (request.url !== "/proxycv/v1/models") return response.writeHead(404).end("{}");
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: modelIds.map((id) => ({ id })) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/proxycv`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function asDefaultGateway(fixture, gateway) {
  fixture.environment.EPSILON_DEFAULT_BASE_URL = gateway.baseUrl;
  return ["--base-url", gateway.baseUrl];
}

test("discovery makes exactly one /v1/models request and prints MODEL_ALIASES", async () => {
  const gateway = await startModelsGateway({
    modelIds: ["gpt-6-astra", "gpt-6-astra[200k]", "claude-opus-5-5", "claude-opus-5-5[1m]"],
  });
  const fixture = makeFixture();
  try {
    const result = await runScript(fixture, asDefaultGateway(fixture, gateway));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(gateway.requests.map((r) => `${r.method} ${r.url}`), ["GET /proxycv/v1/models"]);
    assert.equal(gateway.requests[0].headers["x-api-key"], API_KEY);

    const profile = readJson(epsilonProfileFile(fixture));
    const astra = profile.inferenceModels.find((m) => m.labelOverride === "gpt-6-astra");
    assert.match(astra.name, /^claude-opus-4-8-[0-9a-f]{6}$/);
    assert.equal(astra.behavesAs, "claude-opus-4-8");
    assert.ok(profile.inferenceModels.some((m) => m.name === `${astra.name}[200k]`));
    assert.ok(profile.inferenceModels.some((m) => m.name === "claude-opus-5-5" && m.supports1m));
    assert.equal(profile.inferenceGatewayAuthScheme, "x-api-key");

    const line = result.stdout.split("\n").find((l) => l.startsWith("MODEL_ALIASES="));
    assert.deepEqual(JSON.parse(line.slice("MODEL_ALIASES=".length)), { [astra.name]: "gpt-6-astra" });
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(API_KEY));
  } finally {
    await gateway.close();
  }
});

test("discovery falls back to bearer when x-api-key is rejected", async () => {
  const gateway = await startModelsGateway({ modelIds: ["claude-opus-5-5"], acceptedHeader: "authorization" });
  const fixture = makeFixture();
  try {
    const result = await runScript(fixture, asDefaultGateway(fixture, gateway));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(gateway.requests.length, 2);
    assert.ok(gateway.requests.every((r) => r.url === "/proxycv/v1/models"));
    assert.equal(readJson(epsilonProfileFile(fixture)).inferenceGatewayAuthScheme, undefined);
    assert.doesNotMatch(result.stdout, /MODEL_ALIASES/);
  } finally {
    await gateway.close();
  }
});

test("a failed discovery falls back to the built-in list", async () => {
  const gateway = await startModelsGateway({ modelIds: ["claude-opus-5-5"], status: 500 });
  const fixture = makeFixture();
  try {
    const result = await runScript(fixture, asDefaultGateway(fixture, gateway));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(gateway.requests.length, 1);
    assert.match(result.stdout, /built-in list \(discovery failed: HTTP 500/);
    assert.deepEqual(readJson(epsilonProfileFile(fixture)).inferenceModels.map((m) => m.name), [
      "claude-opus-5-5[200k]", "claude-sonnet-5-5[200k]", "claude-fable-5-2[200k]",
    ]);
  } finally {
    await gateway.close();
  }
});

test("--no-discover makes zero requests to the default gateway", async () => {
  const gateway = await startModelsGateway({ modelIds: ["gpt-6-astra"] });
  const fixture = makeFixture();
  try {
    const result = await runScript(fixture, [...asDefaultGateway(fixture, gateway), "--no-discover"], { noNetwork: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(gateway.requests.length, 0);
    assert.equal(networkLog(fixture), "");
  } finally {
    await gateway.close();
  }
});

test("a custom gateway discovers upstream and points the profile at the relay", async () => {
  const upstream = await startModelsGateway({ modelIds: ["gpt-6-astra", "gpt-6-astra[200k]", "claude-opus-5-5", "claude-opus-5-5[1m]"] });
  const relay = await startRelay({ models: [] });
  const fixture = makeFixture();
  addOldRelay(fixture);
  try {
    const result = await runScript(fixture, ["--base-url", relay.baseUrl, "--upstream-url", upstream.baseUrl]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(upstream.requests.map((r) => r.url), ["/proxycv/v1/models"]);
    assert.deepEqual(relay.requests.map((r) => r.url), ["/relay/relay/models"]);

    const profile = readJson(epsilonProfileFile(fixture));
    assert.equal(profile.inferenceGatewayBaseUrl, relay.baseUrl);
    assert.equal(profile.inferenceGatewayApiKey, API_KEY);
    assert.equal(profile.inferenceGatewayAuthScheme, "x-api-key");
    assert.ok(profile.inferenceModels.some((m) => m.name === "claude-opus-5-5" && m.supports1m));
    const astra = profile.inferenceModels.find((m) => m.labelOverride === "gpt-6-astra");
    assert.equal(astra.behavesAs, "claude-opus-4-8");
    assert.equal(fs.existsSync(fixture.relayDir), false);

    // Empty /relay/models no longer fails; it warns that MODEL_ALIASES is out of date.
    assert.match(result.stdout, new RegExp(`MODEL_ALIASES=\\{"${astra.name}":"gpt-6-astra"\\}`));
    assert.match(result.stdout, /Warning: The relay's MODEL_ALIASES is out of date/);
    assert.match(result.stdout, new RegExp(`${astra.name} is missing`));
  } finally {
    await upstream.close();
    await relay.close();
  }
});

test("no warning when the relay's aliases match; a wrong mapping is reported", async () => {
  const upstream = await startModelsGateway({ modelIds: ["gpt-6-astra", "claude-opus-5-5"] });
  const { routes } = buildModels(["gpt-6-astra"]);
  const alias = Object.keys(routes)[0];
  for (const [label, expectWarning] of [["gpt-6-astra", false], ["gpt-6-luna", true]]) {
    const relay = await startRelay({ models: [{ name: alias, label }] });
    const fixture = makeFixture();
    try {
      const result = await runScript(fixture, ["--base-url", relay.baseUrl, "--upstream-url", upstream.baseUrl]);
      assert.equal(result.status, 0, result.stderr);
      if (expectWarning) assert.match(result.stdout, new RegExp(`${alias} maps to gpt-6-luna, not gpt-6-astra`));
      else assert.doesNotMatch(result.stdout, /Warning/);
    } finally {
      await relay.close();
    }
  }
  await upstream.close();
});

test("an unreachable /relay/models only warns", async () => {
  const upstream = await startModelsGateway({ modelIds: ["gpt-6-astra"] });
  const relay = await startRelay({ models: [], status: 500 });
  const fixture = makeFixture();
  try {
    const result = await runScript(fixture, ["--base-url", relay.baseUrl, "--upstream-url", upstream.baseUrl]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Warning: Could not check the relay's MODEL_ALIASES \(HTTP 500/);
    assert.equal(readJson(epsilonProfileFile(fixture)).inferenceGatewayBaseUrl, relay.baseUrl);
  } finally {
    await upstream.close();
    await relay.close();
  }
});

test("EPSILON_UPSTREAM_URL sets the discovery base", async () => {
  const upstream = await startModelsGateway({ modelIds: ["claude-opus-5-5"] });
  const relay = await startRelay({ models: [] });
  const fixture = makeFixture();
  fixture.environment.EPSILON_UPSTREAM_URL = upstream.baseUrl;
  try {
    const result = await runScript(fixture, ["--base-url", relay.baseUrl]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(upstream.requests.length, 1);
    assert.doesNotMatch(result.stdout, /Warning|MODEL_ALIASES/);
  } finally {
    await upstream.close();
    await relay.close();
  }
});

test("--no-discover with a custom gateway makes no request at all", async () => {
  const upstream = await startModelsGateway({ modelIds: ["gpt-6-astra"] });
  const relay = await startRelay({ models: [] });
  const fixture = makeFixture();
  try {
    const result = await runScript(
      fixture,
      ["--base-url", relay.baseUrl, "--upstream-url", upstream.baseUrl, "--no-discover"],
      { noNetwork: true },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(networkLog(fixture), "");
    assert.equal(upstream.requests.length + relay.requests.length, 0);
    const profile = readJson(epsilonProfileFile(fixture));
    assert.equal(profile.inferenceGatewayBaseUrl, relay.baseUrl);
    assert.equal(profile.inferenceModels.length, 3);
  } finally {
    await upstream.close();
    await relay.close();
  }
});

function aliasesLine(stdout) {
  const line = stdout.split("\n").find((l) => l.startsWith("MODEL_ALIASES="));
  return line ? JSON.parse(line.slice("MODEL_ALIASES=".length)) : null;
}

test("--extra-models merges with discovery, dedupes, defaults haiku and aliases GPT", async () => {
  const gateway = await startModelsGateway({ modelIds: ["claude-opus-5-5", "gpt-6-astra"] });
  const fixture = makeFixture();
  try {
    const result = await runScript(fixture, [
      ...asDefaultGateway(fixture, gateway),
      "--extra-models", " claude-haiku-5.5, gpt-6.2-sol,,gpt-6-astra, claude-opus-5-5,gpt-6.2-sol ",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(gateway.requests.length, 1);
    const models = readJson(epsilonProfileFile(fixture)).inferenceModels;
    assert.equal(models.length, 4);
    assert.equal(models.filter((m) => m.name === "claude-opus-5-5").length, 1);
    assert.deepEqual(models.find((m) => m.name === "claude-haiku-5-5"), {
      name: "claude-haiku-5-5", anthropicFamilyTier: "haiku", isFamilyDefault: true,
    });
    const sol = models.find((m) => m.labelOverride === "gpt-6.2-sol");
    assert.match(sol.name, /^claude-opus-4-8-[0-9a-f]{6}$/);
    assert.equal(sol.behavesAs, "claude-opus-4-8");
    const aliases = aliasesLine(result.stdout);
    assert.equal(aliases[sol.name], "gpt-6.2-sol");
    assert.equal(Object.values(aliases).filter((v) => v === "gpt-6-astra").length, 1);
  } finally {
    await gateway.close();
  }
});

test("--extra-models works with --no-discover and EPSILON_EXTRA_MODELS", async () => {
  const fixture = makeFixture();
  fixture.environment.EPSILON_EXTRA_MODELS = "gpt-6.2-astra, claude-haiku-5.5";
  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(networkLog(fixture), "");
  const names = readJson(epsilonProfileFile(fixture)).inferenceModels.map((m) => m.labelOverride ?? m.name);
  assert.deepEqual(names, [
    "claude-opus-5-5[200k]", "claude-sonnet-5-5[200k]", "claude-fable-5-2[200k]", "gpt-6.2-astra", "claude-haiku-5-5",
  ]);
  assert.deepEqual(Object.values(aliasesLine(result.stdout)), ["gpt-6.2-astra"]);

  const inline = makeFixture();
  const viaFlag = await runScript(inline, ["--base-url", EPSILON_URL, "--no-discover", "--extra-models=claude-haiku-5.5"], { noNetwork: true });
  assert.equal(viaFlag.status, 0, viaFlag.stderr);
  assert.ok(readJson(epsilonProfileFile(inline)).inferenceModels.some((m) => m.name === "claude-haiku-5-5"));
});

test("extra aliases on a custom gateway appear in the relay mismatch warning", async () => {
  const upstream = await startModelsGateway({ modelIds: ["claude-opus-5-5"] });
  const relay = await startRelay({ models: [] });
  const fixture = makeFixture();
  try {
    const result = await runScript(fixture, [
      "--base-url", relay.baseUrl, "--upstream-url", upstream.baseUrl, "--extra-models", "gpt-6.2-sol",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const [alias] = Object.keys(aliasesLine(result.stdout));
    assert.match(result.stdout, new RegExp(`${alias} is missing \\(should map to gpt-6.2-sol\\)`));
    assert.equal(readJson(epsilonProfileFile(fixture)).inferenceGatewayBaseUrl, relay.baseUrl);
  } finally {
    await upstream.close();
    await relay.close();
  }
});

test("sets a 165000 auto-compact window per model, keeps other settings, and --revert removes it", async () => {
  const fixture = makeFixture();
  const settingsFile = path.join(fixture.home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settingsFile));
  fs.writeFileSync(settingsFile, JSON.stringify({
    model: "opus",
    env: { FOO: "1", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" },
    modelSettings: { "claude-opus-5-5": { autoCompactWindow: "auto", effort: "high" } },
  }));

  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /auto-compact window 165000/);
  assert.deepEqual(readJson(settingsFile), {
    model: "opus",
    env: { FOO: "1" },
    modelSettings: {
      "claude-opus-5-5": { autoCompactWindow: 165000, effort: "high" },
      "claude-sonnet-5-5": { autoCompactWindow: 165000 },
      "claude-fable-5-2": { autoCompactWindow: 165000 },
    },
  });
  assert.equal(fs.readdirSync(path.dirname(settingsFile)).filter((n) => n.startsWith("settings.json.bak-epsilon-")).length, 1);

  const reverted = await runScript(fixture, ["--revert"]);
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.deepEqual(readJson(settingsFile), {
    model: "opus",
    env: { FOO: "1" },
    modelSettings: { "claude-opus-5-5": { effort: "high" } },
  });
});

test("a numeric auto-compact window the user chose is left alone", async () => {
  const fixture = makeFixture();
  const settingsFile = path.join(fixture.home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settingsFile));
  const mine = { "claude-opus-5-5": { autoCompactWindow: 120000 }, "claude-sonnet-5-5": { autoCompactWindow: 100000 }, "claude-fable-5-2": { autoCompactWindow: 90000 } };
  fs.writeFileSync(settingsFile, JSON.stringify({ modelSettings: mine }));

  const result = await runScript(fixture, ["--base-url", EPSILON_URL, "--no-discover"], { noNetwork: true });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /auto-compact window/);
  assert.deepEqual(readJson(settingsFile), { modelSettings: mine });

  await runScript(fixture, ["--revert"]);
  assert.deepEqual(readJson(settingsFile), { modelSettings: mine });
});
