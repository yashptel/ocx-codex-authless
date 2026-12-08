#!/usr/bin/env node

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DEFAULT_BASE_URL = "https://dashboard.epsiloncode.eu/proxycv";
const PROFILE_NAME = "epsilon";
const BACKUP_MARKER = "bak-epsilon";
const ONE_MILLION_SUFFIX = "[1m]";
const AUTH_SCHEMES = ["bearer", "x-api-key"];
const MODEL_FAMILIES = ["opus", "sonnet", "haiku"];
const ANTHROPIC_MODEL_ID = /(^|\/)claude-/;

const USAGE = `Usage: epsilon-claude-desktop [--base-url <url>] [--revert]

Point Claude Desktop at the Epsilon gateway by adding an "epsilon" profile to its
third-party inference configuration and applying it.

The API key comes from EPSILON_API_KEY, then ~/.epsilon-cli/credentials.json,
then a hidden prompt on the terminal.

  --base-url <url>  Gateway URL. Default: ${DEFAULT_BASE_URL}
  --revert          Remove the epsilon profile and restore the previous profile.`;

function timestamp() {
  return new Date().toISOString().replace(/[.:]/g, "-");
}

function environmentValue(environment, key) {
  const value = environment?.[key];
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  return trimmed || null;
}

function parseArgs(argv) {
  const options = { baseUrl: DEFAULT_BASE_URL, revert: false };

  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inlineValue] = argv[index].split(/=(.*)/s, 2);
    if (flag === "-") continue;
    if (flag === "--help" || flag === "-h") return { help: true };
    if (flag === "--revert") {
      options.revert = true;
      continue;
    }
    if (flag !== "--base-url") {
      throw new Error(`Unknown argument: ${argv[index]}\n\n${USAGE}`);
    }

    const value = inlineValue ?? argv[index + 1];
    if (!value) throw new Error(`--base-url needs a value\n\n${USAGE}`);
    if (inlineValue === undefined) index += 1;
    options.baseUrl = value.trim().replace(/\/+$/, "");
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

function promptForKey() {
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
    fs.writeSync(terminal, "Epsilon API key (ep_...): ");
    setEcho("-echo");

    const byte = Buffer.alloc(1);
    let typed = "";
    while (fs.readSync(terminal, byte, 0, 1, null) === 1 && byte[0] !== 0x0a) {
      typed += byte.toString("utf8");
    }
    return typed.trim() || null;
  } finally {
    setEcho("echo");
    fs.writeSync(terminal, "\n");
    fs.closeSync(terminal);
  }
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

function buildModels(ids) {
  const oneMillionBases = new Set(
    ids
      .filter((id) => id.endsWith(ONE_MILLION_SUFFIX))
      .map((id) => id.slice(0, -ONE_MILLION_SUFFIX.length)),
  );
  const familiesWithDefault = new Set();

  return ids
    .filter((id) => !id.endsWith(ONE_MILLION_SUFFIX))
    .map((id) => {
      const name = id.startsWith("claude-") ? id.replace(/(\d)\.(\d)/g, "$1-$2") : id;
      const model = { name };

      const family = MODEL_FAMILIES.find((candidate) => name.includes(candidate));
      if (family) {
        model.anthropicFamilyTier = family;
        if (!familiesWithDefault.has(family)) {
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

  if (options.revert) {
    return { mode: "revert", configLibraryDir, ...revertProfile({ configLibraryDir, platform }) };
  }

  const key = findApiKey(environment, home);
  const { authScheme, ids } = await fetchModelIds(options.baseUrl, key);
  const supportedIds = ids.filter((id) => ANTHROPIC_MODEL_ID.test(id));
  const skippedIds = ids.filter((id) => !ANTHROPIC_MODEL_ID.test(id));
  if (supportedIds.length === 0) {
    throw new Error("The gateway lists no Claude models, which Claude Desktop requires.");
  }
  const models = buildModels(supportedIds);
  const applied = applyProfile({
    configLibraryDir,
    baseUrl: options.baseUrl,
    key,
    authScheme,
    models,
    platform,
  });

  return {
    mode: "apply",
    configLibraryDir,
    baseUrl: options.baseUrl,
    authScheme,
    modelCount: models.length,
    skippedIds,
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
    lines.push(`Gateway: ${result.baseUrl} (${result.authScheme})`);
    lines.push(`Models: ${result.modelCount}`);
    if (result.skippedIds.length > 0) {
      lines.push(
        `Skipped (Claude Desktop only lists Claude model names): ${result.skippedIds.join(", ")}`,
      );
    }
    for (const backup of result.backups) lines.push(`Backup: ${backup}`);
  }

  lines.push("", "Fully quit Claude Desktop and reopen it.", "");
  process.stdout.write(`${lines.join("\n")}\n`);
}

module.exports = { buildModels, resolveConfigLibraryDir, run };

if (require.main === module || !process.argv[1] || process.argv[1] === "-") {
  run(process.env, process.argv.slice(2))
    .then(printSummary)
    .catch((error) => {
      const message = error instanceof Error ? error.message : "Unexpected error";
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 1;
    });
}
