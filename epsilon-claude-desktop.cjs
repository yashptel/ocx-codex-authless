#!/usr/bin/env node

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DEFAULT_BASE_URL = "https://dashboard.epsiloncode.eu/proxycv";
const DEFAULT_RELAY_PORT = 18741;
const PROFILE_NAME = "epsilon";
const BACKUP_MARKER = "bak-epsilon";
const ONE_MILLION_SUFFIX = "[1m]";
const AUTH_SCHEMES = ["bearer", "x-api-key"];
const MODEL_FAMILIES = ["opus", "sonnet", "haiku"];
const ANTHROPIC_MODEL_ID = /(^|\/)claude-/;
const ALIAS_PREFIX = "claude-opus-4-8-";
const ALIAS_BEHAVES_AS = "claude-opus-4-8";
const HAIKU_FALLBACK_NAME = "claude-haiku-4-5";
const SERVICE_LABEL = "com.epsilon.claude-desktop-relay";

const USAGE = `Usage: epsilon-claude-desktop [--base-url <url>] [--port <port>] [--no-service] [--revert]

Point Claude Desktop at the Epsilon gateway by adding an "epsilon" profile to its
third-party inference configuration and applying it.

Claude Desktop only lists models with Claude names. When the gateway offers other
models, the script starts a small relay on 127.0.0.1 that gives them Claude-style
aliases and translates the aliases back to the real model before forwarding.

The API key comes from EPSILON_API_KEY, then ~/.epsilon-cli/credentials.json,
then a hidden prompt on the terminal.

  --base-url <url>  Gateway URL (http or https), e.g. your own relay. Also EPSILON_BASE_URL.
                    Without either, a terminal prompt offers the default or a custom URL.
                    Default: ${DEFAULT_BASE_URL}
  --port <port>     Relay port on 127.0.0.1. Default: ${DEFAULT_RELAY_PORT}
  --no-service      Write the relay files but do not install the macOS launchd agent.
  --revert          Remove the epsilon profile and the relay, and restore the previous profile.`;

function timestamp() {
  return new Date().toISOString().replace(/[.:]/g, "-");
}

function environmentValue(environment, key) {
  const value = environment?.[key];
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeBaseUrl(value) {
  const trimmed = String(value).trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Gateway URL is not a valid URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Gateway URL must start with http:// or https://: ${trimmed}`);
  }
  return trimmed;
}

function parseArgs(argv) {
  const options = {
    baseUrl: null,
    port: DEFAULT_RELAY_PORT,
    noService: false,
    revert: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inlineValue] = argv[index].split(/=(.*)/s, 2);
    if (flag === "-") continue;
    if (flag === "--help" || flag === "-h") return { help: true };
    if (flag === "--revert") {
      options.revert = true;
      continue;
    }
    if (flag === "--no-service") {
      options.noService = true;
      continue;
    }
    if (flag !== "--base-url" && flag !== "--port") {
      throw new Error(`Unknown argument: ${argv[index]}\n\n${USAGE}`);
    }

    const value = inlineValue ?? argv[index + 1];
    if (!value) throw new Error(`${flag} needs a value\n\n${USAGE}`);
    if (inlineValue === undefined) index += 1;

    if (flag === "--base-url") {
      options.baseUrl = normalizeBaseUrl(value);
    } else {
      options.port = Number(value);
      if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
        throw new Error(`--port must be a number from 1 to 65535\n\n${USAGE}`);
      }
    }
  }

  return options;
}

function resolveConfigLibraryDir({ env, platform, home }) {
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const override = environmentValue(env, "EPSILON_CLAUDE_DESKTOP_CONFIG_DIR");
  if (override) return override;

  let userData = environmentValue(env, "CLAUDE_USER_DATA_DIR");

  if (!userData && platform === "win32") {
    const localAppData = environmentValue(env, "LOCALAPPDATA");
    if (localAppData) {
      userData = path.win32.join(localAppData, "Claude-3p");
    }
  }

  if (!userData) {
    let electronUserData;

    if (platform === "win32") {
      const appData = environmentValue(env, "APPDATA");
      electronUserData = appData
        ? path.win32.join(appData, "Claude")
        : path.win32.join(home, "AppData", "Roaming", "Claude");
    } else if (platform === "darwin") {
      electronUserData = path.posix.join(
        home,
        "Library",
        "Application Support",
        "Claude",
      );
    } else {
      const xdgConfigHome = environmentValue(env, "XDG_CONFIG_HOME");
      electronUserData = xdgConfigHome
        ? path.posix.join(xdgConfigHome, "Claude")
        : path.posix.join(home, ".config", "Claude");
    }

    userData = electronUserData.endsWith("-3p")
      ? electronUserData
      : `${electronUserData}-3p`;
  }

  return join(userData, "configLibrary");
}

function readStoredKey(home) {
  const credentialsFile = path.join(home, ".epsilon-cli", "credentials.json");

  try {
    const credentials = JSON.parse(fs.readFileSync(credentialsFile, "utf8"));
    return typeof credentials.apiKey === "string" ? credentials.apiKey.trim() : null;
  } catch {
    return null;
  }
}

// stdin is the piped script, so prompts read from the controlling terminal.
function promptLine(question, { hidden = false } = {}) {
  if (process.platform === "win32") return null;

  let terminal;
  try {
    terminal = fs.openSync("/dev/tty", "r+");
  } catch {
    return null;
  }

  const setEcho = (mode) =>
    spawnSync("stty", [mode], { stdio: [terminal, "ignore", "ignore"] });

  try {
    fs.writeSync(terminal, question);
    if (hidden) setEcho("-echo");

    const bytes = [];
    const byte = Buffer.alloc(1);
    while (fs.readSync(terminal, byte, 0, 1, null) === 1 && byte[0] !== 0x0a) {
      bytes.push(byte[0]);
    }
    return Buffer.from(bytes).toString("utf8").trim() || null;
  } finally {
    if (hidden) {
      setEcho("echo");
      fs.writeSync(terminal, "\n");
    }
    fs.closeSync(terminal);
  }
}

function promptForKey() {
  return promptLine("Epsilon API key (ep_...): ", { hidden: true });
}

// Order: --base-url, EPSILON_BASE_URL, terminal prompt, then the default.
function resolveBaseUrl(options, env, prompt = promptLine) {
  if (options.baseUrl) return options.baseUrl;

  const fromEnv = environmentValue(env, "EPSILON_BASE_URL");
  if (fromEnv) return normalizeBaseUrl(fromEnv);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = prompt(
      `Gateway URL (press Enter for the default ${DEFAULT_BASE_URL}): `,
    );
    if (!answer) return DEFAULT_BASE_URL;
    try {
      return normalizeBaseUrl(answer);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
    }
  }
  throw new Error("No valid gateway URL entered.");
}

function findApiKey(env, home) {
  const key =
    environmentValue(env, "EPSILON_API_KEY") ?? readStoredKey(home) ?? promptForKey();

  if (!key) {
    throw new Error(
      "No API key found. Set EPSILON_API_KEY, or run this from a terminal to be prompted.",
    );
  }

  return key;
}

function authHeaders(scheme, key) {
  return scheme === "bearer"
    ? { authorization: `Bearer ${key}` }
    : { "x-api-key": key };
}

async function fetchModelIds(baseUrl, key) {
  let keyRejected = false;

  for (const scheme of AUTH_SCHEMES) {
    let response;
    try {
      response = await fetch(`${baseUrl}/v1/models`, {
        headers: authHeaders(scheme, key),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(`Could not reach the gateway at ${baseUrl}`);
    }

    if (response.status === 401 || response.status === 403) {
      keyRejected = true;
      continue;
    }
    if (!response.ok) {
      throw new Error(`Gateway returned HTTP ${response.status} for /v1/models`);
    }

    const body = await response.json().catch(() => null);
    const ids = (body?.data ?? []).map((model) => model?.id).filter(Boolean);
    if (ids.length === 0) throw new Error("The gateway returned no models.");

    return { authScheme: scheme, ids };
  }

  throw new Error(keyRejected ? "The gateway rejected the API key." : "Could not read the model list.");
}

// Claude Desktop removes model names that do not reference a Claude model, and it
// sends the listed name to the gateway unchanged. Other models therefore get a
// Claude-style alias, and "routes" maps each listed name back to the gateway's ID.
function buildModels(ids) {
  const oneMillionBases = new Set(
    ids
      .filter((id) => id.endsWith(ONE_MILLION_SUFFIX))
      .map((id) => id.slice(0, -ONE_MILLION_SUFFIX.length)),
  );
  const familiesWithDefault = new Set();
  const routes = {};

  const models = ids
    .filter((id) => !id.endsWith(ONE_MILLION_SUFFIX))
    .map((id) => {
      const isClaude = ANTHROPIC_MODEL_ID.test(id);
      const name = isClaude
        ? id.replace(/(\d)\.(\d)/g, "$1-$2")
        : aliasFor(id);
      const model = { name };

      if (!isClaude) {
        model.labelOverride = id;
        // The 200k variant keeps no behavesAs, because sessions would otherwise
        // assume the 1M context window of the Claude model it behaves as.
        if (!id.endsWith("]")) model.behavesAs = ALIAS_BEHAVES_AS;
      }
      if (name !== id) routes[name] = id;

      const family = MODEL_FAMILIES.find((candidate) => name.includes(candidate));
      if (family) {
        model.anthropicFamilyTier = family;
        if (isClaude && !familiesWithDefault.has(family)) {
          familiesWithDefault.add(family);
          model.isFamilyDefault = true;
        }
      }
      if (oneMillionBases.has(id)) {
        model.supports1m = true;
        model.prefer1m = true;
      }

      return model;
    });

  // Claude Desktop names threads with a Haiku-tier model. Without one the title
  // request fails, so route a Haiku alias to the gateway's default Sonnet. This
  // needs the relay, so it is only added when the relay is already in use.
  if (!familiesWithDefault.has("haiku") && Object.keys(routes).length > 0) {
    const sonnet = models.find((m) => m.anthropicFamilyTier === "sonnet" && m.isFamilyDefault);
    if (sonnet) {
      const target = routes[sonnet.name] ?? ids.find((id) => id.replace(/(\d)\.(\d)/g, "$1-$2") === sonnet.name) ?? sonnet.name;
      models.push({
        name: HAIKU_FALLBACK_NAME,
        labelOverride: `${target} (for titles)`,
        anthropicFamilyTier: "haiku",
        isFamilyDefault: true,
      });
      routes[HAIKU_FALLBACK_NAME] = target;
    }
  }

  return { models, routes };
}

function aliasFor(id) {
  const [, base, variant = ""] = /^(.*?)(\[[^\]]+\])?$/.exec(id);
  const digest = crypto.createHash("sha1").update(base).digest("hex").slice(0, 6);
  return `${ALIAS_PREFIX}${digest}${variant}`;
}

// Runs as the relay process. It is serialized with Function.prototype.toString into
// relay.cjs, so it must not use anything defined outside this function.
function runRelay(config) {
  const http = require("node:http");
  const https = require("node:https");

  const upstream = new URL(config.upstream);
  const upstreamClient = upstream.protocol === "https:" ? https : http;
  const upstreamPath = upstream.pathname.replace(/\/+$/, "");

  function isAuthorized(headers) {
    const bearer = (headers.authorization ?? "").replace(/^Bearer /i, "");
    return bearer === config.localToken || headers["x-api-key"] === config.localToken;
  }

  function resolveModel(model) {
    if (config.routes[model]) return config.routes[model];

    const oneMillion = "[1m]";
    const base = model.endsWith(oneMillion) ? model.slice(0, -oneMillion.length) : null;
    return base !== null && config.routes[base] ? `${config.routes[base]}${oneMillion}` : model;
  }

  function rewriteBody(request, body) {
    if (body.length === 0 || !/json/.test(request.headers["content-type"] ?? "")) return body;

    try {
      const parsed = JSON.parse(body);
      if (typeof parsed.model !== "string") return body;
      parsed.model = resolveModel(parsed.model);
      return Buffer.from(JSON.stringify(parsed));
    } catch {
      return body;
    }
  }

  function forward(request, response, requestBody) {
    const body = rewriteBody(request, requestBody);
    const headers = { ...request.headers, host: upstream.host, "content-length": body.length };
    for (const name of ["authorization", "x-api-key", "transfer-encoding", "connection"]) {
      delete headers[name];
    }
    if (config.authScheme === "bearer") headers.authorization = `Bearer ${config.apiKey}`;
    else headers["x-api-key"] = config.apiKey;

    const proxied = upstreamClient.request(
      {
        hostname: upstream.hostname,
        port: upstream.port || undefined,
        method: request.method,
        path: upstreamPath + request.url,
        headers,
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );
    proxied.on("error", (error) => {
      process.stderr.write(`Upstream error: ${error.message}\n`);
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-type": "application/json" }).end("{}");
    });
    response.on("close", () => proxied.destroy());
    proxied.end(body);
  }

  const server = http.createServer((request, response) => {
    if (request.url === "/relay-health") {
      response.writeHead(200).end("ok");
      return;
    }
    if (!isAuthorized(request.headers)) {
      response.writeHead(401, { "content-type": "application/json" }).end("{}");
      return;
    }

    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => forward(request, response, Buffer.concat(chunks)));
  });
  server.listen(config.port, "127.0.0.1");
}

function relayPaths(env, home) {
  const relayDir = path.resolve(
    environmentValue(env, "EPSILON_CLAUDE_DESKTOP_HOME") ??
      path.join(home, ".epsilon-claude-desktop"),
  );
  return {
    relayDir,
    configFile: path.join(relayDir, "relay.json"),
    scriptFile: path.join(relayDir, "relay.cjs"),
    logFile: path.join(relayDir, "relay.log"),
    plistFile: path.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
  };
}

function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function servicePlist(paths) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(process.execPath)}</string>
    <string>${escapeXml(paths.scriptFile)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${escapeXml(paths.logFile)}</string>
</dict>
</plist>
`;
}

function launchctl(...args) {
  return spawnSync("launchctl", args, { encoding: "utf8" });
}

function stopService(paths) {
  if (!fs.existsSync(paths.plistFile)) return;

  launchctl("bootout", `gui/${process.getuid()}/${SERVICE_LABEL}`);
  fs.rmSync(paths.plistFile);
}

async function waitForRelay(port) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/relay-health`);
      if (response.ok) return;
    } catch {
      // The relay is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The relay did not start on 127.0.0.1:${port}. Check relay.log in the relay folder.`);
}

async function installRelay({ paths, baseUrl, key, authScheme, routes, port, useService, platform }) {
  const localToken = crypto.randomBytes(24).toString("hex");
  const config = { port, upstream: baseUrl, authScheme, apiKey: key, localToken, routes };

  fs.mkdirSync(paths.relayDir, { recursive: true, mode: 0o700 });
  replaceFile(paths.configFile, JSON.stringify(config, null, 2), platform);
  replaceFile(
    paths.scriptFile,
    `const config = require("./relay.json");\n(${runRelay.toString()})(config);\n`,
    platform,
  );

  if (useService) {
    stopService(paths);
    fs.mkdirSync(path.dirname(paths.plistFile), { recursive: true });
    fs.writeFileSync(paths.plistFile, servicePlist(paths));
    const started = launchctl("bootstrap", `gui/${process.getuid()}`, paths.plistFile);
    if (started.status !== 0) {
      throw new Error(`launchctl could not start the relay: ${started.stderr.trim()}`);
    }
    await waitForRelay(port);
  }

  return { localToken, relayUrl: `http://127.0.0.1:${port}` };
}

function removeRelay(paths, platform) {
  if (platform === "darwin") stopService(paths);
  fs.rmSync(paths.relayDir, { recursive: true, force: true });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`Could not read or parse ${file}`);
  }
}

function replaceFile(file, contents, platform) {
  const tempFile = `${file}.tmp-${process.pid}`;

  try {
    fs.writeFileSync(tempFile, contents, { mode: 0o600 });
    if (platform !== "win32") fs.chmodSync(tempFile, 0o600);
    fs.renameSync(tempFile, file);
  } catch {
    fs.rmSync(tempFile, { force: true });
    throw new Error(`Could not write ${file}`);
  }
}

function backUp(file, platform) {
  const backupFile = `${file}.${BACKUP_MARKER}-${timestamp()}`;
  fs.copyFileSync(file, backupFile, fs.constants.COPYFILE_EXCL);
  if (platform !== "win32") fs.chmodSync(backupFile, 0o600);
  return backupFile;
}

function latestBackup(configLibraryDir, fileName) {
  const prefix = `${fileName}.${BACKUP_MARKER}-`;
  const backupName = fs
    .readdirSync(configLibraryDir)
    .filter((name) => name.startsWith(prefix))
    .sort()
    .at(-1);

  return backupName ? path.join(configLibraryDir, backupName) : null;
}

function applyProfile({ configLibraryDir, baseUrl, key, authScheme, models, platform }) {
  const metaFile = path.join(configLibraryDir, "_meta.json");
  const meta = readJson(metaFile) ?? { entries: [] };
  const entries = Array.isArray(meta.entries) ? meta.entries : [];
  const existing = entries.find((entry) => entry.name === PROFILE_NAME);
  const profileId = existing?.id ?? crypto.randomUUID();
  const profileFile = path.join(configLibraryDir, `${profileId}.json`);

  const profile = {
    inferenceProvider: "gateway",
    inferenceCredentialKind: "static",
    inferenceGatewayBaseUrl: baseUrl,
    inferenceGatewayApiKey: key,
    ...(authScheme === "bearer" ? {} : { inferenceGatewayAuthScheme: authScheme }),
    modelDiscoveryEnabled: false,
    inferenceModels: models,
  };

  fs.mkdirSync(configLibraryDir, { recursive: true, mode: 0o700 });
  const backups = [];
  if (fs.existsSync(profileFile)) backups.push(backUp(profileFile, platform));
  replaceFile(profileFile, JSON.stringify(profile, null, 2), platform);

  if (meta.appliedId !== profileId) {
    if (fs.existsSync(metaFile)) backups.push(backUp(metaFile, platform));
    const updatedEntries = existing ? entries : [...entries, { id: profileId, name: PROFILE_NAME }];
    replaceFile(
      metaFile,
      JSON.stringify({ ...meta, entries: updatedEntries, appliedId: profileId }, null, 2),
      platform,
    );
  }

  return { profileFile, backups };
}

function revertProfile({ configLibraryDir, platform }) {
  const metaFile = path.join(configLibraryDir, "_meta.json");
  const meta = readJson(metaFile);
  const existing = meta?.entries?.find((entry) => entry.name === PROFILE_NAME);
  if (!existing) throw new Error(`No ${PROFILE_NAME} profile found in ${metaFile}`);

  const profileFile = path.join(configLibraryDir, `${existing.id}.json`);
  const restoredFrom = latestBackup(configLibraryDir, "_meta.json");

  if (restoredFrom) {
    replaceFile(metaFile, fs.readFileSync(restoredFrom), platform);
  } else {
    const remaining = meta.entries.filter((entry) => entry.id !== existing.id);
    const reverted = { ...meta, entries: remaining, appliedId: remaining[0]?.id };
    replaceFile(metaFile, JSON.stringify(reverted, null, 2), platform);
  }
  fs.rmSync(profileFile, { force: true });

  return { profileFile, restoredFrom };
}

async function run(
  environment = process.env,
  argv = [],
  { platform = process.platform, home = os.homedir() } = {},
) {
  const options = parseArgs(argv);
  if (options.help) return { help: true };

  const configLibraryDir = resolveConfigLibraryDir({ env: environment, platform, home });
  const relayFiles = relayPaths(environment, home);

  if (options.revert) {
    const reverted = revertProfile({ configLibraryDir, platform });
    removeRelay(relayFiles, platform);
    return { mode: "revert", configLibraryDir, ...reverted };
  }

  options.baseUrl = resolveBaseUrl(options, environment);
  const key = findApiKey(environment, home);
  const { authScheme, ids } = await fetchModelIds(options.baseUrl, key);
  const { models, routes } = buildModels(ids);
  const useRelay = Object.keys(routes).length > 0;
  const useService = platform === "darwin" && !options.noService;
  let profileAccess = { baseUrl: options.baseUrl, key, authScheme };
  if (useRelay) {
    const relay = await installRelay({
      paths: relayFiles,
      baseUrl: options.baseUrl,
      key,
      authScheme,
      routes,
      port: options.port,
      useService,
      platform,
    });
    profileAccess = { baseUrl: relay.relayUrl, key: relay.localToken, authScheme: "bearer" };
  } else {
    removeRelay(relayFiles, platform);
  }

  const applied = applyProfile({ configLibraryDir, models, platform, ...profileAccess });

  return {
    mode: "apply",
    configLibraryDir,
    gatewayUrl: profileAccess.baseUrl,
    authScheme: profileAccess.authScheme,
    modelCount: models.length,
    relay: useRelay ? { ...relayFiles, useService, routeCount: Object.keys(routes).length } : null,
    ...applied,
  };
}

function printSummary(result) {
  if (result.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const lines = [""];

  if (result.mode === "revert") {
    lines.push("Claude Desktop no longer uses the Epsilon gateway.", "");
    lines.push(`Removed profile: ${result.profileFile}`);
    if (result.restoredFrom) lines.push(`Restored from: ${result.restoredFrom}`);
  } else {
    lines.push("Claude Desktop now uses the Epsilon gateway.", "");
    lines.push(`Profile: ${result.profileFile}`);
    lines.push(`Gateway: ${result.gatewayUrl} (${result.authScheme})`);
    lines.push(`Models: ${result.modelCount}`);
    if (result.relay) {
      lines.push(`Relay: ${result.relay.routeCount} model names translated, files in ${result.relay.relayDir}`);
      lines.push(
        result.relay.useService
          ? `The relay runs as the launchd agent ${SERVICE_LABEL}.`
          : `Start the relay before using Claude Desktop: node ${result.relay.scriptFile}`,
      );
    }
    for (const backup of result.backups) lines.push(`Backup: ${backup}`);
  }

  lines.push("", "Fully quit Claude Desktop and reopen it.", "");
  process.stdout.write(`${lines.join("\n")}\n`);
}

module.exports = { buildModels, normalizeBaseUrl, resolveBaseUrl, resolveConfigLibraryDir, run };

if (require.main === module || !process.argv[1] || process.argv[1] === "-") {
  run(process.env, process.argv.slice(2))
    .then(printSummary)
    .catch((error) => {
      const message = error instanceof Error ? error.message : "Unexpected error";
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 1;
    });
}
