#!/usr/bin/env node

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DEFAULT_BASE_URL = "https://dashboard.epsiloncode.eu/proxycv";
// Tests point the "default gateway" at a local mock; users never need this.
const DEFAULT_GATEWAY_OVERRIDE = "EPSILON_DEFAULT_BASE_URL";
const EPSILON_HOST = "epsiloncode.eu";
const PROFILE_NAME = "epsilon";
const BACKUP_MARKER = "bak-epsilon";
const ONE_MILLION_SUFFIX = "[1m]";
const AUTH_SCHEMES = ["x-api-key", "bearer"];
const DEFAULT_AUTH_SCHEME = "x-api-key";
const MODEL_FAMILIES = ["opus", "sonnet", "haiku"];
const ANTHROPIC_MODEL_ID = /(^|\/)claude-/;
const ALIAS_PREFIX = "claude-opus-4-8-";
const ALIAS_BEHAVES_AS = "claude-opus-4-8";
const SERVICE_LABEL = "com.epsilon.claude-desktop-relay";
const STATIC_MODELS = [
  "claude-opus-5-5[200k]",
  "claude-sonnet-5-5[200k]",
  "claude-fable-5-2[200k]",
];
const TARGETS = ["desktop", "cli", "both"];
const DEFAULT_TARGET = "desktop";
// Claude Code CLI reads these from the env block of ~/.claude/settings.json.
const CLI_ENV_KEYS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

const USAGE = `Usage: epsilon-claude-desktop [--target <target>] [--base-url <url>] [--models <list>] [--extra-models <list>] [--auth-scheme <scheme>] [--no-discover] [--revert]

Point Claude Desktop at the Epsilon gateway by adding an "epsilon" profile to its
third-party inference configuration and applying it.

On the Epsilon gateway, the script makes one GET /v1/models request to list the
models (nothing else is ever sent upstream), and falls back to a built-in list if
that fails. The API key comes from EPSILON_API_KEY, then
~/.epsilon-cli/credentials.json, then a hidden prompt on the terminal.

With a custom gateway (your own relay), you need only a relay token: RELAY_TOKEN,
or a hidden prompt on the terminal. The only request is GET /relay/models, which
the relay answers itself with the models your token may use; no upstream key is
needed. If it fails, the built-in list is used. A local relay from an earlier
version is removed.

  --target <target>      desktop, cli or both. Also EPSILON_TARGET. Default: ${DEFAULT_TARGET}
                         cli writes the gateway URL and key to the env block of
                         ~/.claude/settings.json, so the Claude Code CLI uses the gateway too.
  --base-url <url>       Gateway URL (http or https), e.g. your own relay. Also EPSILON_BASE_URL.
                         Without either, a terminal prompt offers the default or a custom URL.
                         Default: ${DEFAULT_BASE_URL}
  --models <list>        Comma-separated model names to list instead. Also EPSILON_MODELS.
                         Default: ${STATIC_MODELS.join(",")}
  --auth-scheme <scheme> x-api-key or bearer. Also EPSILON_AUTH_SCHEME. Default: ${DEFAULT_AUTH_SCHEME}
  --extra-models <list>  Comma-separated model IDs added to the discovered (or built-in) list,
                         e.g. models /v1/models omits. Also EPSILON_EXTRA_MODELS. Non-Claude IDs
                         get an alias. A model not on your plan still shows but fails when used.
  --no-discover          Make no request; use --models or the built-in list.
  --revert               Remove the epsilon profile and any local relay, and restore the previous profile.`;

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
  const options = { baseUrl: null, models: null, extraModels: null, authScheme: null, target: null, discover: true, revert: false };
  const valueFlags = ["--base-url", "--models", "--extra-models", "--auth-scheme", "--target"];

  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inlineValue] = argv[index].split(/=(.*)/s, 2);
    if (flag === "-") continue;
    if (flag === "--help" || flag === "-h") return { help: true };
    if (flag === "--revert") {
      options.revert = true;
      continue;
    }
    if (flag === "--no-discover") {
      options.discover = false;
      continue;
    }
    if (!valueFlags.includes(flag)) {
      throw new Error(`Unknown argument: ${argv[index]}\n\n${USAGE}`);
    }

    const value = inlineValue ?? argv[index + 1];
    if (!value) throw new Error(`${flag} needs a value\n\n${USAGE}`);
    if (inlineValue === undefined) index += 1;

    if (flag === "--base-url") {
      options.baseUrl = normalizeBaseUrl(value);
    } else if (flag === "--extra-models") {
      options.extraModels = parseModelList(value);
    } else if (flag === "--models") {
      options.models = parseModelList(value);
    } else if (flag === "--target") {
      if (!TARGETS.includes(value)) {
        throw new Error(`--target must be one of ${TARGETS.join(", ")}\n\n${USAGE}`);
      }
      options.target = value;
    } else {
      if (!AUTH_SCHEMES.includes(value)) {
        throw new Error(`--auth-scheme must be one of ${AUTH_SCHEMES.join(", ")}\n\n${USAGE}`);
      }
      options.authScheme = value;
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

function resolveAuthScheme(options, env) {
  const scheme = options.authScheme ?? environmentValue(env, "EPSILON_AUTH_SCHEME") ?? DEFAULT_AUTH_SCHEME;
  if (!AUTH_SCHEMES.includes(scheme)) {
    throw new Error(`Auth scheme must be one of ${AUTH_SCHEMES.join(", ")}: ${scheme}`);
  }
  return scheme;
}

function parseModelList(value) {
  if (value === null || value === undefined) return null;
  const ids = String(value).split(",").map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0) throw new Error("The model list is empty.");
  return ids;
}

function mergeIds(...lists) {
  return [...new Set(lists.flat())];
}

function isEpsilonGateway(baseUrl, env) {
  const override = environmentValue(env, DEFAULT_GATEWAY_OVERRIDE);
  if (override && normalizeBaseUrl(override) === baseUrl) return true;
  const host = new URL(baseUrl).hostname.toLowerCase();
  return host === EPSILON_HOST || host.endsWith(`.${EPSILON_HOST}`);
}

// One GET /v1/models, run once when the user runs the installer. Nothing else is
// sent to the gateway. x-api-key first, bearer if the key is rejected that way.
async function discoverModelIds(baseUrl, key, preferredScheme) {
  const schemes = [preferredScheme, ...AUTH_SCHEMES.filter((s) => s !== preferredScheme)];
  for (const scheme of schemes) {
    let response;
    try {
      response = await fetch(`${baseUrl}/v1/models`, {
        headers: authHeaders(scheme, key),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      return { error: `could not reach ${baseUrl}` };
    }
    if (response.status === 401 || response.status === 403) continue;
    if (!response.ok) return { error: `HTTP ${response.status} for /v1/models` };
    const body = await response.json().catch(() => null);
    const ids = (body?.data ?? []).map((model) => model?.id).filter(Boolean);
    if (ids.length === 0) return { error: "no models listed" };
    return { ids, authScheme: scheme };
  }
  return { error: "the API key was rejected" };
}

// Without a local relay, every listed name reaches the gateway unchanged, so only
// Claude-style names that need no translation are accepted.
function modelsFromIds(ids) {
  const { models, routes } = buildModels(ids);
  const needsAlias = Object.values(routes);
  if (needsAlias.length > 0) {
    throw new Error(
      `These models need a Claude-style alias, which your own relay provides: ${needsAlias.join(", ")}`,
    );
  }
  return models;
}

function findRelayToken(env, prompt = promptLine) {
  const token = environmentValue(env, "RELAY_TOKEN") ?? (process.stdin.isTTY ? prompt("Relay token (rt_...): ", { hidden: true }) : null);
  if (!token) throw new Error("No relay token found. Set RELAY_TOKEN, or run this from a terminal to be prompted.");
  return token;
}

// The relay answers /relay/models itself, filtered by the token's scope.
// Returns { entries } or { error }. Never throws.
async function readRelayModels(baseUrl, token, authScheme) {
  let response;
  try {
    response = await fetch(`${baseUrl}/relay/models`, {
      headers: authHeaders(authScheme, token),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { error: `could not reach ${baseUrl}/relay/models` };
  }
  if (!response.ok) return { error: `HTTP ${response.status} for /relay/models` };
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body?.models)) return { error: "unexpected /relay/models response" };
  const entries = body.models.filter(
    (e) => typeof e?.name === "string" && e.name.trim() &&
      (e.label === undefined || typeof e.label === "string"),
  );
  if (entries.length === 0) return { error: "the relay listed no models" };
  return { entries };
}

// A model both upstreams offer keeps both rows, so either route can be picked.
function profileModelsFromRelay(entries) {
  // A family's default comes from the main upstream when it lists that family.
  const mainFamilies = new Set(
    entries
      .filter((entry) => entry.upstream !== "ocx" && !entry.name.startsWith(ALIAS_PREFIX))
      .map((entry) => MODEL_FAMILIES.find((f) => entry.name.includes(f)))
      .filter(Boolean),
  );
  const familiesWithDefault = new Set();
  return entries.flatMap((entry) => {
    const bare = entry.name.replace(/^ocx\//, "");
    const isAlias = bare.startsWith(ALIAS_PREFIX);
    const prefixed = bare !== entry.name;
    const family = MODEL_FAMILIES.find((f) => bare.includes(f));
    const displayName = entry.label || bare;
    const label = entry.upstream === "ocx" ? `${displayName} (ocx)` : isAlias || prefixed ? displayName : null;
    const model = { name: entry.name };
    if (label) model.labelOverride = label;
    // Keep the route in name, but let Desktop look up capabilities by native ID.
    const nativeId = bare.replace(/^anthropic\//, "");
    if (isAlias) model.behavesAs = ALIAS_BEHAVES_AS;
    else if (entry.upstream === "ocx" && nativeId !== entry.name && nativeId.startsWith("claude-")) {
      model.behavesAs = nativeId.replace(/\[(?:200k|1m)\]$/, "");
    }
    if (family) model.anthropicFamilyTier = family;
    const fromMain = entry.upstream !== "ocx" || !mainFamilies.has(family);
    if (family && !isAlias && !prefixed && fromMain && !familiesWithDefault.has(family)) {
      familiesWithDefault.add(family);
      model.isFamilyDefault = true;
    }
    if (entry.supports1m) model.supports1m = true;
    if (!entry.supports200k) return [model];
    const variant = { name: `${entry.name}[200k]` };
    if (label) variant.labelOverride = `${label} [200k]`;
    // Safe on a 200k window: applyAutocompact compacts at 160k for the shared base name.
    if (model.behavesAs) variant.behavesAs = model.behavesAs;
    if (family) variant.anthropicFamilyTier = family;
    return [model, variant];
  });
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
        // Safe on a 200k variant too: applyAutocompact compacts at 160k for the base name.
        model.behavesAs = ALIAS_BEHAVES_AS;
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
      // 1M stays selectable but is not the default: long contexts get billed as Ultra.
      if (oneMillionBases.has(id)) model.supports1m = true;

      return model;
    });

  return { models, routes };
}

function aliasFor(id) {
  const [, base, variant = ""] = /^(.*?)(\[[^\]]+\])?$/.exec(id);
  const digest = crypto.createHash("sha1").update(base).digest("hex").slice(0, 6);
  return `${ALIAS_PREFIX}${digest}${variant}`;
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

function launchctl(...args) {
  return spawnSync("launchctl", args, { encoding: "utf8" });
}

function stopService(paths) {
  if (!fs.existsSync(paths.plistFile)) return;

  launchctl("bootout", `gui/${process.getuid()}/${SERVICE_LABEL}`);
  fs.rmSync(paths.plistFile);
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

// Behind a gateway, Claude Code gives these models a 1M window and its "auto" setting
// compacts near 400K, deep in the range Epsilon bills as Ultra. /autocompact saves a
// fixed window per model in modelSettings; the installer writes the same value.
// A number the user already chose for a model is left alone.
const AUTOCOMPACT_WINDOW = 160000;
// Written by an earlier installer version; removed on apply and revert.
const LEGACY_PCT_KEY = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";
const LEGACY_PCT_VALUE = "70";

function claudeCodeSettingsFile(home) {
  return path.join(home, ".claude", "settings.json");
}

function dropLegacyPct(settings) {
  if (settings.env?.[LEGACY_PCT_KEY] !== LEGACY_PCT_VALUE) return false;
  delete settings.env[LEGACY_PCT_KEY];
  if (Object.keys(settings.env).length === 0) delete settings.env;
  return true;
}

function applyAutocompact(home, platform, models) {
  const file = claudeCodeSettingsFile(home);
  const settings = readJson(file) ?? {};
  const names = [...new Set(models.map((model) => model.name.replace(/\[[^\]]+\]$/, "")))];
  const modelSettings = { ...settings.modelSettings };
  const updated = names.filter((name) => typeof modelSettings[name]?.autoCompactWindow !== "number");
  for (const name of updated) {
    modelSettings[name] = { ...modelSettings[name], autoCompactWindow: AUTOCOMPACT_WINDOW };
  }
  const droppedLegacy = dropLegacyPct(settings);
  if (updated.length === 0 && !droppedLegacy) return { updated, file };

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const backup = fs.existsSync(file) ? backUp(file, platform) : null;
  settings.modelSettings = modelSettings;
  replaceFile(file, JSON.stringify(settings, null, 2), platform);
  return { updated, file, backup };
}

function revertAutocompact(home, platform) {
  const file = claudeCodeSettingsFile(home);
  const settings = readJson(file);
  if (!settings) return;
  let changed = dropLegacyPct(settings);
  for (const [name, entry] of Object.entries(settings.modelSettings ?? {})) {
    if (entry?.autoCompactWindow !== AUTOCOMPACT_WINDOW) continue;
    const { autoCompactWindow, ...rest } = entry;
    if (Object.keys(rest).length === 0) delete settings.modelSettings[name];
    else settings.modelSettings[name] = rest;
    changed = true;
  }
  if (settings.modelSettings && Object.keys(settings.modelSettings).length === 0) delete settings.modelSettings;
  if (changed) replaceFile(file, JSON.stringify(settings, null, 2), platform);
}

function resolveTarget(options, env) {
  const target = options.target ?? environmentValue(env, "EPSILON_TARGET") ?? DEFAULT_TARGET;
  if (!TARGETS.includes(target)) {
    throw new Error(`Target must be one of ${TARGETS.join(", ")}: ${target}`);
  }
  return target;
}

// Marks the env block as written by this installer, so --revert removes only its own values.
const CLI_MARKER_KEY = "EPSILON_CLI_GATEWAY";

// x-api-key goes in ANTHROPIC_API_KEY, bearer in ANTHROPIC_AUTH_TOKEN.
// Rows for the CLI's /model picker, added after its built-in lineup.
// The CLI names a "claude-fable-5-2[200k]" row just "Fable 5.2", like the built-in
// row for the same model, so the window variant gets a label that says which it is.
function windowVariantLabel(name) {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(\[[^\]]+\])$/.exec(name);
  if (!match) return null;
  const [, family, major, minor, variant] = match;
  const version = minor === undefined ? major : `${major}.${minor}`;
  return `${family[0].toUpperCase()}${family.slice(1)} ${version} ${variant}`;
}

function cliPickerOptions(models) {
  return models.map((model) => {
    const row = { model: model.name };
    const label = model.labelOverride ?? windowVariantLabel(model.name);
    if (label) row.label = label;
    if (model.behavesAs) row.behavesAs = model.behavesAs;
    return row;
  });
}

// On first start the CLI asks whether to use a key it finds in ANTHROPIC_API_KEY, with
// "No" preselected, and "No" leads to the login screen. It remembers the answer by the
// key's last 20 characters in ~/.claude.json; the installer records the approval itself.
const APPROVED_KEY_SUFFIX_LENGTH = 20;

function claudeCodeStateFile(home) {
  return path.join(home, ".claude.json");
}

function setCliKeyApproval(home, platform, key, approved) {
  const file = claudeCodeStateFile(home);
  const state = readJson(file) ?? {};
  const suffix = key.slice(-APPROVED_KEY_SUFFIX_LENGTH);
  const responses = state.customApiKeyResponses ?? {};
  const without = (list) => (Array.isArray(list) ? list : []).filter((entry) => entry !== suffix);
  const next = {
    ...responses,
    approved: approved ? [...without(responses.approved), suffix] : without(responses.approved),
    rejected: without(responses.rejected),
  };
  if (JSON.stringify(next) === JSON.stringify(responses)) return false;
  replaceFile(file, JSON.stringify({ ...state, customApiKeyResponses: next }, null, 2), platform);
  return true;
}

function applyCliEnv(home, platform, { baseUrl, key, authScheme, models }) {
  // Only ANTHROPIC_API_KEY triggers the question; a bearer token does not.
  if (authScheme !== "bearer") setCliKeyApproval(home, platform, key, true);
  const file = claudeCodeSettingsFile(home);
  const settings = readJson(file) ?? {};
  settings.modelPicker = { ...settings.modelPicker, options: cliPickerOptions(models) };
  const env = { ...settings.env };
  for (const name of CLI_ENV_KEYS) delete env[name];
  env.ANTHROPIC_BASE_URL = baseUrl;
  env[authScheme === "bearer" ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY"] = key;
  env[CLI_MARKER_KEY] = baseUrl;

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let backup = null;
  if (fs.existsSync(file)) {
    try {
      backup = backUp(file, platform);
    } catch (error) {
      // A backup from this same run (auto-compact) already holds the original.
      if (error?.code !== "EEXIST") throw error;
    }
  }
  replaceFile(file, JSON.stringify({ ...settings, env }, null, 2), platform);
  return { file, backup };
}

function revertCliEnv(home, platform) {
  const file = claudeCodeSettingsFile(home);
  const settings = readJson(file);
  const marker = settings?.env?.[CLI_MARKER_KEY];
  if (!marker) return false;

  // Values the user changed afterwards are theirs and stay.
  if (settings.env.ANTHROPIC_BASE_URL === marker) {
    const storedKey = settings.env.ANTHROPIC_API_KEY;
    if (typeof storedKey === "string" && fs.existsSync(claudeCodeStateFile(home))) {
      setCliKeyApproval(home, platform, storedKey, false);
    }
    for (const name of CLI_ENV_KEYS) delete settings.env[name];
  }
  delete settings.env[CLI_MARKER_KEY];
  if (Object.keys(settings.env).length === 0) delete settings.env;
  if (settings.modelPicker) {
    delete settings.modelPicker.options;
    if (Object.keys(settings.modelPicker).length === 0) delete settings.modelPicker;
  }
  replaceFile(file, JSON.stringify(settings, null, 2), platform);
  return true;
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

// Writes the Desktop profile, the Claude Code CLI env block, or both.
function applyTargets({ target, configLibraryDir, home, baseUrl, key, authScheme, models, platform }) {
  const desktop = target === "cli"
    ? { profileFile: null, backups: [] }
    : applyProfile({ configLibraryDir, baseUrl, key, authScheme, models, platform });
  const autocompact = applyAutocompact(home, platform, models);
  const cli = target === "desktop" ? null : applyCliEnv(home, platform, { baseUrl, key, authScheme, models });
  return { ...desktop, autocompact, cli, target };
}

async function run(
  environment = process.env,
  argv = [],
  { platform = process.platform, home = os.homedir() } = {},
) {
  const options = parseArgs(argv);
  if (options.help) return { help: true };
  const target = resolveTarget(options, environment);

  const configLibraryDir = resolveConfigLibraryDir({ env: environment, platform, home });
  const relayFiles = relayPaths(environment, home);

  if (options.revert) {
    const cliReverted = revertCliEnv(home, platform);
    let reverted = {};
    try {
      reverted = revertProfile({ configLibraryDir, platform });
    } catch (error) {
      // A CLI-only install has no Desktop profile to remove.
      if (!cliReverted) throw error;
    }
    if (cliReverted) reverted.cliFile = claudeCodeSettingsFile(home);
    removeRelay(relayFiles, platform);
    revertAutocompact(home, platform);
    return { mode: "revert", configLibraryDir, ...reverted };
  }

  const modelList = options.models ?? parseModelList(environmentValue(environment, "EPSILON_MODELS"));
  const extraIds = options.extraModels ?? parseModelList(environmentValue(environment, "EPSILON_EXTRA_MODELS")) ?? [];
  options.baseUrl = resolveBaseUrl(options, environment);
  const authScheme = resolveAuthScheme(options, environment);
  const epsilon = isEpsilonGateway(options.baseUrl, environment);

  // A custom gateway is the user's relay: the only request is GET /relay/models.
  if (!epsilon) {
    const relayToken = findRelayToken(environment);
    let models;
    let modelSource;
    const warnings = [];
    if (options.discover && !modelList) {
      const relay = await readRelayModels(options.baseUrl, relayToken, authScheme);
      if (relay.entries) {
        models = profileModelsFromRelay(relay.entries);
        modelSource = `${options.baseUrl}/relay/models`;
      } else {
        warnings.push(`Could not read the relay's models (${relay.error}); using the built-in list.`);
      }
    }
    if (!models) {
      models = buildModels(mergeIds(modelList ?? STATIC_MODELS, extraIds)).models;
      modelSource = modelList ? "--models" : "built-in list";
    }
    removeRelay(relayFiles, platform);
    const applied = applyTargets({
      target,
      configLibraryDir,
      home,
      baseUrl: options.baseUrl,
      key: relayToken,
      authScheme,
      models,
      platform,
    });
    return {
      mode: "apply",
      configLibraryDir,
      gatewayUrl: options.baseUrl,
      authScheme,
      modelCount: models.length,
      modelSource,
      warnings,
      ...applied,
    };
  }

  // The Epsilon gateway: one GET /v1/models with the user's API key.
  const key = findApiKey(environment, home);
  let profileScheme = authScheme;
  let models;
  let modelSource;
  let discoveryError = null;
  let fromDiscovery = false;

  if (options.discover && !modelList) {
    const discovered = await discoverModelIds(options.baseUrl, key, authScheme);
    if (discovered.ids) {
      models = buildModels(mergeIds(discovered.ids, extraIds)).models;
      fromDiscovery = true;
      profileScheme = discovered.authScheme;
      modelSource = `${options.baseUrl}/v1/models`;
    } else {
      discoveryError = discovered.error;
    }
  }
  if (!models) {
    const baseIds = modelList ?? STATIC_MODELS;
    models = extraIds.length > 0 || fromDiscovery ? buildModels(mergeIds(baseIds, extraIds)).models : modelsFromIds(baseIds);
    modelSource = modelList
      ? "--models"
      : discoveryError ? `built-in list (discovery failed: ${discoveryError})` : "built-in list";
  }
  if (extraIds.length > 0) modelSource += ` + ${extraIds.length} extra`;

  // Aliasing now happens in the user's relay, so a local relay is no longer used.
  removeRelay(relayFiles, platform);
  const applied = applyTargets({
    target,
    configLibraryDir,
    home,
    baseUrl: options.baseUrl,
    key,
    authScheme: profileScheme,
    models,
    platform,
  });

  return {
    mode: "apply",
    configLibraryDir,
    gatewayUrl: options.baseUrl,
    authScheme: profileScheme,
    modelCount: models.length,
    modelSource,
    warnings: [],
    ...applied,
  };
}

function printSummary(result) {
  if (result.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const lines = [""];

  const usesDesktop = result.mode === "revert" ? Boolean(result.profileFile) : result.target !== "cli";
  const usesCli = result.mode === "revert" ? Boolean(result.cliFile) : result.target !== "desktop";
  const apps = [usesDesktop && "Claude Desktop", usesCli && "Claude Code CLI"].filter(Boolean).join(" and ");

  if (result.mode === "revert") {
    lines.push(`${apps} no longer ${usesDesktop && usesCli ? "use" : "uses"} the Epsilon gateway.`, "");
    if (result.profileFile) lines.push(`Removed profile: ${result.profileFile}`);
    if (result.restoredFrom) lines.push(`Restored from: ${result.restoredFrom}`);
    if (result.cliFile) lines.push(`Removed gateway settings from: ${result.cliFile}`);
  } else {
    lines.push(`${apps} now ${usesDesktop && usesCli ? "use" : "uses"} the Epsilon gateway.`, "");
    if (result.profileFile) lines.push(`Profile: ${result.profileFile}`);
    if (result.cli) lines.push(`Claude Code CLI: gateway URL, key and ${result.modelCount} /model rows written to ${result.cli.file}`);
    if (result.cli?.backup) lines.push(`Backup: ${result.cli.backup}`);
    lines.push(`Gateway: ${result.gatewayUrl} (${result.authScheme})`);
    lines.push(`Models: ${result.modelCount} (from ${result.modelSource})`);
    for (const backup of result.backups) lines.push(`Backup: ${backup}`);
    if (result.autocompact.updated.length > 0) {
      lines.push(`Claude Code: auto-compact window ${AUTOCOMPACT_WINDOW} for ${result.autocompact.updated.join(", ")} in ${result.autocompact.file}`);
    }
    if (result.autocompact.backup) lines.push(`Backup: ${result.autocompact.backup}`);
    if (result.warnings.length > 0) lines.push("", ...result.warnings.map((w) => `Warning: ${w}`));
  }

  const nextSteps = [
    usesDesktop && "Fully quit Claude Desktop and reopen it.",
    usesCli && "Start a new Claude Code CLI session.",
  ].filter(Boolean);
  lines.push("", ...nextSteps, "");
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
