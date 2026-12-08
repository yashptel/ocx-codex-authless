import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(projectRoot, "epsilon-claude-desktop.cjs");
const require = createRequire(import.meta.url);
const { buildModels, resolveConfigLibraryDir } = require(scriptPath);

const API_KEY = "ep_test_secret";

async function startGateway({ acceptedHeader = "authorization", modelIds }) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const accepted =
        acceptedHeader === "authorization"
          ? request.headers.authorization === `Bearer ${API_KEY}`
          : request.headers["x-api-key"] === API_KEY;

      if (!accepted) {
        response.writeHead(401).end("{}");
      } else if (request.url.split("?")[0] === "/proxycv/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: modelIds.map((id) => ({ id })) }));
      } else if (request.url.split("?")[0] === "/proxycv/v1/messages") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("event: one\n");
        response.end("event: two\n");
      } else {
        response.writeHead(404).end("{}");
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/proxycv`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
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

  return {
    home,
    configLibraryDir,
    relayDir,
    environment: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      EPSILON_API_KEY: API_KEY,
      EPSILON_CLAUDE_DESKTOP_CONFIG_DIR: configLibraryDir,
      EPSILON_CLAUDE_DESKTOP_HOME: relayDir,
    },
  };
}

function runScript(fixture, args = [], { stdin = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, stdin ? ["-", ...args] : [scriptPath, ...args], {
      cwd: os.tmpdir(),
      env: fixture.environment,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(stdin ?? "");
  });
}

function apply(fixture, gateway, extraArgs = []) {
  return runScript(fixture, ["--base-url", gateway.baseUrl, "--no-service", ...extraArgs]);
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
  return fs
    .readdirSync(fixture.configLibraryDir)
    .filter((name) => name.startsWith(`${prefix}.bak-epsilon-`));
}

test("a Claude-only gateway is used directly without a relay", async () => {
  const gateway = await startGateway({
    modelIds: ["claude-opus-4-5", "claude-opus-4-5[1m]", "claude-sonnet-4-5"],
  });
  const fixture = makeFixture();

  try {
    const result = await apply(fixture, gateway);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(API_KEY));

    const meta = readJson(path.join(fixture.configLibraryDir, "_meta.json"));
    assert.equal(meta.entries.length, 2);
    assert.deepEqual(meta.entries[0], { id: "abc", name: "opencodex" });
    assert.equal(meta.entries[1].name, "epsilon");
    assert.equal(meta.appliedId, meta.entries[1].id);

    const profile = readJson(epsilonProfileFile(fixture));
    assert.equal(profile.inferenceProvider, "gateway");
    assert.equal(profile.inferenceCredentialKind, "static");
    assert.equal(profile.inferenceGatewayBaseUrl, gateway.baseUrl);
    assert.equal(profile.inferenceGatewayApiKey, API_KEY);
    assert.equal(profile.inferenceGatewayAuthScheme, undefined);
    assert.deepEqual(profile.inferenceModels, [
      {
        name: "claude-opus-4-5",
        anthropicFamilyTier: "opus",
        isFamilyDefault: true,
        supports1m: true,
        prefer1m: true,
      },
      { name: "claude-sonnet-4-5", anthropicFamilyTier: "sonnet", isFamilyDefault: true },
    ]);
    assert.equal(fs.existsSync(fixture.relayDir), false);
    assert.equal(backups(fixture, "_meta.json").length, 1);
  } finally {
    await gateway.close();
  }
});

test("non-Claude models get Claude-style aliases behind a local relay", async () => {
  const gateway = await startGateway({
    modelIds: ["gpt-6-astra", "gpt-6-astra[200k]", "claude-opus-4.5", "claude-opus-4.5[1m]"],
  });
  const fixture = makeFixture();
  const port = await freePort();

  try {
    const result = await apply(fixture, gateway, ["--port", String(port)]);
    assert.equal(result.status, 0, result.stderr);

    const relayConfig = readJson(path.join(fixture.relayDir, "relay.json"));
    const profile = readJson(epsilonProfileFile(fixture));
    assert.equal(profile.inferenceGatewayBaseUrl, `http://127.0.0.1:${port}`);
    assert.equal(profile.inferenceGatewayApiKey, relayConfig.localToken);
    assert.notEqual(profile.inferenceGatewayApiKey, API_KEY);
    assert.doesNotMatch(JSON.stringify(profile), new RegExp(API_KEY));

    const [claude, astra, astraVariant] = [
      profile.inferenceModels.find((model) => model.name === "claude-opus-4-5"),
      ...profile.inferenceModels.filter((model) => model.labelOverride?.startsWith("gpt-6-astra")),
    ];
    assert.deepEqual(claude, {
      name: "claude-opus-4-5",
      anthropicFamilyTier: "opus",
      isFamilyDefault: true,
      supports1m: true,
      prefer1m: true,
    });
    assert.match(astra.name, /^claude-opus-4-8-[0-9a-f]{6}$/);
    assert.equal(astra.isFamilyDefault, undefined);
    assert.equal(astra.behavesAs, "claude-opus-4-8");
    assert.equal(astraVariant.name, `${astra.name}[200k]`);
    assert.equal(astraVariant.behavesAs, undefined);

    assert.equal(relayConfig.routes[astra.name], "gpt-6-astra");
    assert.equal(relayConfig.routes[astraVariant.name], "gpt-6-astra[200k]");
    assert.equal(relayConfig.routes["claude-opus-4-5"], "claude-opus-4.5");
  } finally {
    await gateway.close();
  }
});

test("the relay translates model names, swaps credentials, and streams responses", async () => {
  const gateway = await startGateway({ modelIds: ["gpt-6-astra", "claude-opus-4.5"] });
  const fixture = makeFixture();
  const port = await freePort();
  await apply(fixture, gateway, ["--port", String(port)]);
  const { localToken, routes } = readJson(path.join(fixture.relayDir, "relay.json"));
  const aliasName = Object.keys(routes).find((name) => routes[name] === "gpt-6-astra");

  const relay = spawn(process.execPath, [path.join(fixture.relayDir, "relay.cjs")], {
    stdio: "ignore",
  });
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const ready = await fetch(`http://127.0.0.1:${port}/relay-health`).catch(() => null);
      if (ready?.ok) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const send = (model, token = localToken) =>
      fetch(`http://127.0.0.1:${port}/v1/messages?beta=true`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ model, stream: true }),
      });

    const response = await send(aliasName);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "event: one\nevent: two\n");
    const upstream = gateway.requests.at(-1);
    assert.equal(upstream.url, "/proxycv/v1/messages?beta=true");
    assert.equal(upstream.headers.authorization, `Bearer ${API_KEY}`);
    assert.deepEqual(JSON.parse(upstream.body), { model: "gpt-6-astra", stream: true });

    await (await send("claude-opus-4-5[1m]")).text();
    assert.equal(JSON.parse(gateway.requests.at(-1).body).model, "claude-opus-4.5[1m]");

    await (await send("claude-sonnet-5")).text();
    assert.equal(JSON.parse(gateway.requests.at(-1).body).model, "claude-sonnet-5");

    const requestCount = gateway.requests.length;
    assert.equal((await send(aliasName, "wrong-token")).status, 401);
    assert.equal(gateway.requests.length, requestCount);
  } finally {
    relay.kill();
    await gateway.close();
  }
});

test("falls back to the x-api-key header and records the auth scheme", async () => {
  const gateway = await startGateway({ acceptedHeader: "x-api-key", modelIds: ["claude-opus-4-5"] });
  const fixture = makeFixture();

  try {
    const result = await apply(fixture, gateway);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readJson(epsilonProfileFile(fixture)).inferenceGatewayAuthScheme, "x-api-key");
  } finally {
    await gateway.close();
  }
});

test("changes nothing when the gateway rejects the key", async () => {
  const gateway = await startGateway({ modelIds: ["claude-opus-4-5"] });
  const fixture = makeFixture();
  fixture.environment.EPSILON_API_KEY = "wrong";
  const metaBefore = fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8");

  try {
    const result = await apply(fixture, gateway);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /rejected the API key/);
    assert.equal(
      fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8"),
      metaBefore,
    );
    assert.deepEqual(fs.readdirSync(fixture.configLibraryDir).sort(), ["_meta.json", "abc.json"]);
    assert.equal(fs.existsSync(fixture.relayDir), false);
  } finally {
    await gateway.close();
  }
});

test("a gateway with only non-Claude models works through aliases", async () => {
  const gateway = await startGateway({ modelIds: ["gpt-6-astra"] });
  const fixture = makeFixture();

  try {
    const result = await apply(fixture, gateway);
    assert.equal(result.status, 0, result.stderr);

    const [model] = readJson(epsilonProfileFile(fixture)).inferenceModels;
    assert.match(model.name, /^claude-opus-4-8-[0-9a-f]{6}$/);
    assert.equal(model.labelOverride, "gpt-6-astra");
  } finally {
    await gateway.close();
  }
});

test("reads the key from the Epsilon CLI credentials file", async () => {
  const gateway = await startGateway({ modelIds: ["claude-opus-4-5"] });
  const fixture = makeFixture();
  delete fixture.environment.EPSILON_API_KEY;
  fs.mkdirSync(path.join(fixture.home, ".epsilon-cli"));
  fs.writeFileSync(
    path.join(fixture.home, ".epsilon-cli", "credentials.json"),
    JSON.stringify({ apiKey: API_KEY }),
  );

  try {
    const result = await apply(fixture, gateway);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readJson(epsilonProfileFile(fixture)).inferenceGatewayApiKey, API_KEY);
  } finally {
    await gateway.close();
  }
});

test("reapplying reuses the profile and backs it up", async () => {
  const gateway = await startGateway({ modelIds: ["claude-opus-4-5"] });
  const fixture = makeFixture();

  try {
    await apply(fixture, gateway);
    const profileFile = epsilonProfileFile(fixture);
    const result = await apply(fixture, gateway);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(epsilonProfileFile(fixture), profileFile);
    assert.equal(readJson(path.join(fixture.configLibraryDir, "_meta.json")).entries.length, 2);
    assert.equal(backups(fixture, "_meta.json").length, 1);
    assert.equal(backups(fixture, path.basename(profileFile)).length, 1);
  } finally {
    await gateway.close();
  }
});

test("--revert restores the previous profile and removes the epsilon profile and relay", async () => {
  const gateway = await startGateway({ modelIds: ["gpt-6-astra", "claude-opus-4-5"] });
  const fixture = makeFixture();
  const metaBefore = fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8");

  try {
    await apply(fixture, gateway);
    const profileFile = epsilonProfileFile(fixture);
    assert.equal(fs.existsSync(fixture.relayDir), true);

    const result = await runScript(fixture, ["--revert"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8"),
      metaBefore,
    );
    assert.equal(fs.existsSync(profileFile), false);
    assert.equal(fs.existsSync(fixture.relayDir), false);

    const second = await runScript(fixture, ["--revert"]);
    assert.equal(second.status, 1);
    assert.match(second.stderr, /No epsilon profile/);
  } finally {
    await gateway.close();
  }
});

test("works when piped to node on stdin and creates a missing config library", async () => {
  const gateway = await startGateway({ modelIds: ["claude-opus-4-5"] });
  const fixture = makeFixture();
  fs.rmSync(fixture.configLibraryDir, { recursive: true });

  try {
    const result = await runScript(fixture, ["--base-url", gateway.baseUrl], {
      stdin: fs.readFileSync(scriptPath),
    });
    assert.equal(result.status, 0, result.stderr);

    const meta = readJson(path.join(fixture.configLibraryDir, "_meta.json"));
    assert.deepEqual(meta.entries.map((entry) => entry.name), ["epsilon"]);
    assert.equal(meta.appliedId, meta.entries[0].id);
  } finally {
    await gateway.close();
  }
});

test("rejects unknown arguments and invalid ports", async () => {
  const unknown = await runScript(makeFixture(), ["--nope"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown argument: --nope/);

  const badPort = await runScript(makeFixture(), ["--port", "99999"]);
  assert.equal(badPort.status, 1);
  assert.match(badPort.stderr, /--port must be a number/);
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
    resolveConfigLibraryDir({
      env: { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" },
      platform: "win32",
      home: "C:\\Users\\a",
    }),
    "C:\\Users\\a\\AppData\\Local\\Claude-3p\\configLibrary",
  );
});

test("buildModels marks one default per family and never defaults an alias", () => {
  const { models } = buildModels(["gpt-6-astra", "claude-opus-4-1", "claude-opus-4-5"]);
  assert.deepEqual(
    models.map((model) => model.isFamilyDefault ?? false),
    [false, true, false],
  );
});

test("routes a Haiku alias to the default Sonnet for thread titles when the relay is in use", async () => {
  const { default: nodeAssert } = await import("node:assert/strict");
  const { createRequire } = await import("node:module");
  const { buildModels: build } = createRequire(import.meta.url)("../epsilon-claude-desktop.cjs");

  const withRelay = build(["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-astra"]);
  nodeAssert.equal(withRelay.routes["claude-haiku-4-5"], "claude-sonnet-5-5");
  const haiku = withRelay.models.find((m) => m.name === "claude-haiku-4-5");
  nodeAssert.equal(haiku.anthropicFamilyTier, "haiku");
  nodeAssert.equal(haiku.isFamilyDefault, true);

  nodeAssert.deepEqual(build(["claude-sonnet-5-5"]).routes, {});
  nodeAssert.equal(build(["claude-sonnet-5-5", "claude-haiku-4-5", "gpt-6-astra"]).routes["claude-haiku-4-5"], undefined);
});
