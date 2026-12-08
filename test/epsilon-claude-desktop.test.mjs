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

async function startGateway({ acceptedHeader = "authorization", modelIds }) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    const accepted =
      acceptedHeader === "authorization"
        ? request.headers.authorization === `Bearer ${API_KEY}`
        : request.headers["x-api-key"] === API_KEY;

    if (request.url !== "/proxycv/v1/models" || !accepted) {
      response.writeHead(401).end("{}");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: modelIds.map((id) => ({ id })) }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/proxycv`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "epsilon-claude-desktop-"));
  const configLibraryDir = path.join(home, "configLibrary");
  fs.mkdirSync(configLibraryDir);
  fs.writeFileSync(
    path.join(configLibraryDir, "_meta.json"),
    JSON.stringify({ appliedId: "abc", entries: [{ id: "abc", name: "opencodex" }] }),
  );
  fs.writeFileSync(path.join(configLibraryDir, "abc.json"), "{}");

  return {
    home,
    configLibraryDir,
    environment: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      EPSILON_API_KEY: API_KEY,
      EPSILON_CLAUDE_DESKTOP_CONFIG_DIR: configLibraryDir,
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

test("applies a gateway profile built from the gateway's model list", async () => {
  const gateway = await startGateway({
    modelIds: ["claude-opus-4.5", "claude-opus-4.5[1m]", "claude-sonnet-4.5", "gpt-x"],
  });
  const fixture = makeFixture();

  try {
    const result = await runScript(fixture, ["--base-url", gateway.baseUrl]);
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
    assert.match(result.stdout, /Skipped .*: gpt-x/);
    assert.equal(backups(fixture, "_meta.json").length, 1);
  } finally {
    await gateway.close();
  }
});

test("falls back to the x-api-key header and records the auth scheme", async () => {
  const gateway = await startGateway({ acceptedHeader: "x-api-key", modelIds: ["claude-opus-4-5"] });
  const fixture = makeFixture();

  try {
    const result = await runScript(fixture, ["--base-url", gateway.baseUrl]);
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
    const result = await runScript(fixture, ["--base-url", gateway.baseUrl]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /rejected the API key/);
    assert.equal(
      fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8"),
      metaBefore,
    );
    assert.deepEqual(fs.readdirSync(fixture.configLibraryDir).sort(), ["_meta.json", "abc.json"]);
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
    const result = await runScript(fixture, ["--base-url", gateway.baseUrl]);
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
    await runScript(fixture, ["--base-url", gateway.baseUrl]);
    const profileFile = epsilonProfileFile(fixture);
    const result = await runScript(fixture, ["--base-url", gateway.baseUrl]);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(epsilonProfileFile(fixture), profileFile);
    assert.equal(readJson(path.join(fixture.configLibraryDir, "_meta.json")).entries.length, 2);
    assert.equal(backups(fixture, "_meta.json").length, 1);
    assert.equal(backups(fixture, path.basename(profileFile)).length, 1);
  } finally {
    await gateway.close();
  }
});

test("--revert restores the previous profile and removes the epsilon one", async () => {
  const gateway = await startGateway({ modelIds: ["claude-opus-4-5"] });
  const fixture = makeFixture();
  const metaBefore = fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8");

  try {
    await runScript(fixture, ["--base-url", gateway.baseUrl]);
    const profileFile = epsilonProfileFile(fixture);
    const result = await runScript(fixture, ["--revert"]);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      fs.readFileSync(path.join(fixture.configLibraryDir, "_meta.json"), "utf8"),
      metaBefore,
    );
    assert.equal(fs.existsSync(profileFile), false);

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

test("rejects unknown arguments", async () => {
  const result = await runScript(makeFixture(), ["--nope"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown argument: --nope/);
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

test("buildModels marks one default per family", () => {
  const models = buildModels(["claude-opus-4-1", "claude-opus-4-5"]);
  assert.deepEqual(
    models.map((model) => model.isFamilyDefault ?? false),
    [true, false],
  );
});
