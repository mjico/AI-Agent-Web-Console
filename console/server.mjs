import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "console", "public");
const statePath = path.join(root, "console", "cli-sessions.json");
const cwdIndexPath = path.join(root, "console", "last-by-cwd.json");
const authPath = path.join(root, "console", "auth.json");
const uiPort = 3080;
const listenHost = process.platform === "win32" ? "127.0.0.1" : "0.0.0.0";
const authRequired = process.platform !== "win32";
const minPasswordLength = 4;
const authSessions = new Map();
const loginFailures = new Map();
const chatIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sessions = new Map();
const running = new Map();
const turnEmit = new Map();
const transcriptCache = new Map();
const HISTORY_LIMIT = 80;
const VISIBLE_TURNS = 30;
const TOOL_TURNS = 3;
const MESSAGE_CHARS = 4000;
const STEP_LIMIT = 40;
const RAW_CHARS = 24000;

function homeDir() {
  if (process.platform === "win32") return process.env.USERPROFILE || process.env.HOME || "";
  return process.env.HOME || process.env.USERPROFILE || "";
}

function agentCmd() {
  const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local");
  return path.join(local, "cursor-agent", "agent.cmd");
}

function linuxAgentBin() {
  const candidates = [
    process.env.CURSOR_AGENT_BIN,
    path.join(homeDir(), ".local", "bin", "agent"),
    path.join(homeDir(), ".local", "bin", "cursor-agent"),
    path.join(homeDir(), ".local", "share", "cursor-agent", "agent"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0] || "agent";
}

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 };
}

const LEGACY_DEFAULT_QWEN_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const DEFAULT_QWEN_BASE_URL = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const DEFAULT_QWEN_MODEL = "qwen3.8-max";
const BUILTIN_QWEN_MODELS = [
  { id: "qwen3.8-max", name: "Qwen3.8 Max" },
  { id: "qwen4-max", name: "Qwen4 Max" },
  { id: "qwen3.8-flash", name: "Qwen3.8 Flash" },
  { id: "qwen3.7-max", name: "Qwen3.7 Max" },
  { id: "qwen3.7-plus", name: "Qwen3.7 Plus" },
  { id: "qwen3.6-plus", name: "Qwen3.6 Plus" },
  { id: "qwen3.6-flash", name: "Qwen3.6 Flash" },
  { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.2", name: "GLM-5.2" },
  { id: "glm-5", name: "GLM-5" },
  { id: "kimi-k2.5", name: "Kimi K2.5" },
  { id: "MiniMax-M2.5", name: "MiniMax M2.5" },
  { id: "auto", name: "Token Plan auto（云端自动路由）" },
];
const AUTO_DISCOVER_QWEN_BASE_URLS = [
  "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  "https://coding.dashscope.aliyuncs.com/v1",
  "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
  "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  "https://coding-intl.dashscope.aliyuncs.com/v1",
  "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
];
const BUILTIN_QWEN_BASE_URL_SET = new Set([
  DEFAULT_QWEN_BASE_URL,
  LEGACY_DEFAULT_QWEN_BASE_URL,
  ...AUTO_DISCOVER_QWEN_BASE_URLS,
]);

function cleanProvider(value) {
  return String(value || "").trim().toLowerCase() === "qwen-code" ? "qwen-code" : "cursor";
}

function cleanBaseUrl(value) {
  let raw = String(value || "").trim();
  if (!raw) return { ok: true, baseUrl: DEFAULT_QWEN_BASE_URL };
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, message: "Base URL 格式不对，例如 https://dashscope.aliyuncs.com/compatible-mode/v1" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "Base URL 只支持 http:// 或 https://" };
  }
  if (!parsed.hostname) return { ok: false, message: "Base URL 缺少主机名" };
  let cleaned = raw.replace(/\/+$/, "");
  if (!parsed.pathname || parsed.pathname === "/") {
    if (/coding(?:-intl)?\.dashscope\.aliyuncs\.com$/i.test(parsed.hostname)) {
      cleaned = `${cleaned}/v1`;
    } else if (/(?:\.maas\.aliyuncs\.com|dashscope(?:-intl|-us)?\.aliyuncs\.com|maas\.(?:qianwenaiapi|qwencloudapi)\.com)$/i.test(parsed.hostname)) {
      cleaned = `${cleaned}/compatible-mode/v1`;
    }
  }
  return { ok: true, baseUrl: cleaned };
}

function normalizeQwenState(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const urlCheck = cleanBaseUrl(obj.baseUrl);
  const apiCheck = cleanApiKey(obj.apiKey);
  const hasKey = apiCheck.ok && Boolean(apiCheck.apiKey);
  let baseUrl = urlCheck.ok ? urlCheck.baseUrl : DEFAULT_QWEN_BASE_URL;
  let defaultModel = cleanModelId(obj.defaultModel) || DEFAULT_QWEN_MODEL;
  if (!hasKey && baseUrl === LEGACY_DEFAULT_QWEN_BASE_URL && defaultModel === "qwen3-coder-plus") {
    baseUrl = DEFAULT_QWEN_BASE_URL;
    defaultModel = DEFAULT_QWEN_MODEL;
  }
  const models = Array.isArray(obj.models)
    ? obj.models.filter((item) => item && typeof item.id === "string" && cleanModelId(item.id)).slice(0, 80)
    : [];
  return {
    apiKey: hasKey ? apiCheck.apiKey : "",
    baseUrl,
    defaultModel,
    models,
  };
}

function loadState() {
  try {
    const data = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      activeChatId: data.activeChatId || null,
      defaultProvider: cleanProvider(data.defaultProvider),
      proxy: typeof data.proxy === "string" ? data.proxy : "",
      apiKey: typeof data.apiKey === "string" ? data.apiKey : "",
      qwen: normalizeQwenState(data.qwen),
      chats: Array.isArray(data.chats) ? data.chats : [],
    };
  } catch {
    return {
      activeChatId: null,
      defaultProvider: "cursor",
      proxy: "",
      apiKey: "",
      qwen: normalizeQwenState(null),
      chats: [],
    };
  }
}

function saveState(state) {
  const prev = loadState();
  const defaultProvider = state.defaultProvider ? cleanProvider(state.defaultProvider) : prev.defaultProvider;
  const proxy = typeof state.proxy === "string" ? state.proxy : prev.proxy;
  const apiKey = typeof state.apiKey === "string" ? state.apiKey : prev.apiKey;
  const qwen = state.qwen ? normalizeQwenState({ ...prev.qwen, ...state.qwen }) : prev.qwen;
  const hasQwenCustom = Boolean(
    qwen.apiKey
    || qwen.baseUrl !== DEFAULT_QWEN_BASE_URL
    || qwen.defaultModel !== DEFAULT_QWEN_MODEL
    || (qwen.models && qwen.models.length),
  );
  const next = {
    activeChatId: state.activeChatId ?? null,
    ...(defaultProvider !== "cursor" ? { defaultProvider } : {}),
    ...(proxy ? { proxy } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(hasQwenCustom ? { qwen } : {}),
    chats: Array.isArray(state.chats) ? state.chats : [],
  };
  fs.writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function configuredQwen() {
  return loadState().qwen;
}

function isNonChatMediaModel(id) {
  return /(?:^wan\d|image|video|audio|tts|asr|realtime|^happyhorse)/i.test(String(id || ""));
}

function listQwenModels() {
  const qwen = configuredQwen();
  const defaultId = qwen.defaultModel || DEFAULT_QWEN_MODEL;
  const seen = new Set();
  const list = [];
  const builtinNames = new Map(BUILTIN_QWEN_MODELS.map((item) => [item.id, item.name]));
  const add = (id, name) => {
    const clean = cleanModelId(id);
    if (!clean || seen.has(clean) || isNonChatMediaModel(clean)) return;
    seen.add(clean);
    list.push({ id: clean, name: builtinNames.get(clean) || name || clean, isDefault: clean === defaultId });
  };
  add(defaultId, builtinNames.get(defaultId) || defaultId);
  const discovered = (qwen.models || []).filter((item) => item && !isNonChatMediaModel(item.id));
  if (discovered.length > 0) {
    for (const item of discovered) add(item.id, item.name || item.id);
    if (/token-plan\./i.test(qwen.baseUrl || "")) {
      add("auto", builtinNames.get("auto"));
      return list;
    }
  }
  for (const item of BUILTIN_QWEN_MODELS) add(item.id, item.name);
  return list;
}

function nodeToolsDir() {
  try {
    const text = fs.readFileSync(path.join(root, ".tools", "node-home.txt"), "utf8").trim();
    if (text && fs.existsSync(text)) return text;
  } catch { /* optional */ }
  return "";
}

function findQwenBin() {
  const custom = String(process.env.QWEN_CODE_BIN || "").trim();
  if (custom && fs.existsSync(custom)) return custom;
  const home = homeDir();
  const toolsDir = nodeToolsDir();
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const direct = [
      toolsDir ? path.join(toolsDir, "qwen.cmd") : "",
      toolsDir ? path.join(toolsDir, "qwen.exe") : "",
      path.join(appData, "npm", "qwen.cmd"),
      path.join(home, ".qwen", "bin", "qwen.exe"),
      path.join(home, ".qwen", "bin", "qwen.cmd"),
      path.join(localAppData, "qwen-code", "bin", "qwen.exe"),
      path.join(path.dirname(process.execPath), "qwen.cmd"),
    ].filter(Boolean);
    for (const item of direct) {
      if (fs.existsSync(item)) return item;
    }
    for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
      const clean = dir.trim();
      if (!clean) continue;
      for (const name of ["qwen.exe", "qwen.cmd"]) {
        const candidate = path.join(clean, name);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return "";
  }
  const direct = [
    toolsDir ? path.join(toolsDir, "bin", "qwen") : "",
    path.join(home, ".qwen", "bin", "qwen"),
    path.join(home, ".local", "bin", "qwen"),
    path.join(path.dirname(process.execPath), "qwen"),
    "/usr/local/bin/qwen",
    "/usr/bin/qwen",
  ].filter(Boolean);
  for (const item of direct) {
    if (fs.existsSync(item)) return item;
  }
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    const clean = dir.trim();
    if (!clean) continue;
    const candidate = path.join(clean, "qwen");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

function cleanApiKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return { ok: true, apiKey: "" };
  if (/[\r\n\0\s]/.test(raw) || raw.length < 8 || raw.length > 512) {
    return { ok: false, message: "API Key 格式无效" };
  }
  return { ok: true, apiKey: raw };
}

function configuredApiKey() {
  const saved = cleanApiKey(loadState().apiKey);
  return saved.ok ? saved.apiKey : "";
}

function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;]*m/g, "");
}

function redactSecret(text, secret) {
  let clean = stripAnsi(text).trim();
  const secrets = [secret, configuredApiKey(), configuredQwen().apiKey].filter(Boolean);
  for (const item of secrets) clean = clean.split(item).join("***");
  return clean;
}

function cleanProxyUrl(value) {
  let raw = String(value || "").trim();
  if (!raw) return { ok: true, proxy: "" };
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = `http://${raw}`;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, message: "代理地址格式不对，例如 http://127.0.0.1:9910" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "代理只支持 http:// 或 https://（不支持 socks）" };
  }
  if (!parsed.hostname) return { ok: false, message: "代理地址缺少主机名" };
  return { ok: true, proxy: raw.replace(/\/+$/, "") };
}

function configuredProxy() {
  const saved = cleanProxyUrl(loadState().proxy);
  return saved.ok ? saved.proxy : "";
}

function applyProxyEnv(env) {
  const proxy = configuredProxy();
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
    env.https_proxy = proxy;
    env.http_proxy = proxy;
    const keep = (env.NO_PROXY || env.no_proxy || "").split(",").map((item) => item.trim()).filter(Boolean);
    for (const host of ["127.0.0.1", "localhost"]) {
      if (!keep.includes(host)) keep.push(host);
    }
    env.NO_PROXY = keep.join(",");
    env.no_proxy = env.NO_PROXY;
  }
  return env;
}

function cliEnv(overrideApiKey) {
  const env = { ...process.env, CURSOR_INVOKED_AS: process.platform === "win32" ? "agent.cmd" : "agent" };
  const apiKey = typeof overrideApiKey === "string" ? overrideApiKey : configuredApiKey();
  if (apiKey) env.CURSOR_API_KEY = apiKey;
  else if (overrideApiKey === "") delete env.CURSOR_API_KEY;
  return applyProxyEnv(env);
}

function stripProxyEnv(env) {
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "GLOBAL_AGENT_HTTP_PROXY",
    "GLOBAL_AGENT_HTTPS_PROXY",
  ]) {
    delete env[key];
  }
  env.NO_PROXY = "*";
  env.no_proxy = "*";
  return env;
}

function qwenEnvKeyForBaseUrl(baseUrl) {
  const base = String(baseUrl || "");
  if (/token-plan\.[^/]+\.maas\.aliyuncs\.com/i.test(base)) return "BAILIAN_TOKEN_PLAN_API_KEY";
  if (/coding(?:-intl)?\.dashscope\.aliyuncs\.com/i.test(base)) return "BAILIAN_CODING_PLAN_API_KEY";
  if (/token-plan\.maas\.(?:qianwenaiapi|qwencloudapi)\.com/i.test(base)) return "QWENCLOUD_TOKEN_PLAN_API_KEY";
  if (/maas\.(?:qianwenaiapi|qwencloudapi)\.com/i.test(base)) return "QWENCLOUD_API_KEY";
  if (/dashscope/i.test(base)) return "DASHSCOPE_API_KEY";
  return "OPENAI_API_KEY";
}

function qwenEnv(modelId) {
  const qwen = configuredQwen();
  const env = {
    ...process.env,
    QWEN_CODE_SUPPRESS_YOLO_WARNING: "1",
    QWEN_DISABLE_AUTO_TITLE: "1",
    NO_COLOR: "1",
  };
  const chosenModel = cleanModelId(modelId) || qwen.defaultModel || DEFAULT_QWEN_MODEL;
  if (qwen.apiKey) {
    const base = qwen.baseUrl || DEFAULT_QWEN_BASE_URL;
    const providerEnvKey = qwenEnvKeyForBaseUrl(base);
    env.OPENAI_API_KEY = qwen.apiKey;
    env.OPENAI_BASE_URL = base;
    env.OPENAI_MODEL = chosenModel;
    env[providerEnvKey] = qwen.apiKey;
  }
  return stripProxyEnv(env);
}

function syncQwenSettingsForTurn(modelId) {
  const qwen = configuredQwen();
  if (!qwen.apiKey) return;
  const base = qwen.baseUrl || DEFAULT_QWEN_BASE_URL;
  const envKey = qwenEnvKeyForBaseUrl(base);
  const chosenModel = cleanModelId(modelId) || qwen.defaultModel || DEFAULT_QWEN_MODEL;
  const targetDir = qwenRuntimeDirs()[0] || path.join(homeDir(), ".qwen");
  if (!targetDir) return;
  const settingsPath = path.join(targetDir, "settings.json");
  let existing = {};
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
    }
  } catch { /* ignore broken settings.json */ }
  const catalog = listQwenModels();
  if (!catalog.some((item) => item.id === chosenModel)) {
    catalog.unshift({ id: chosenModel, name: chosenModel });
  }
  const prevProviders = existing.modelProviders && typeof existing.modelProviders === "object"
    ? existing.modelProviders
    : {};
  const prevOpenai = Array.isArray(prevProviders.openai) ? prevProviders.openai : [];
  const managedIds = new Set(catalog.map((item) => item.id));
  const keptOpenai = prevOpenai.filter((entry) => entry && typeof entry === "object" && !managedIds.has(entry.id));
  const nextOpenai = [
    ...catalog.map((item) => ({
      id: item.id,
      name: item.name || item.id,
      baseUrl: base,
      envKey,
    })),
    ...keptOpenai,
  ];
  const nextSettings = {
    $version: typeof existing.$version === "number" && existing.$version >= 4 ? existing.$version : 4,
    ...existing,
    modelProviders: {
      ...prevProviders,
      openai: nextOpenai,
    },
    security: {
      ...(existing.security && typeof existing.security === "object" ? existing.security : {}),
      auth: {
        ...(existing.security?.auth && typeof existing.security.auth === "object" ? existing.security.auth : {}),
        selectedType: "openai",
      },
    },
    model: {
      ...(existing.model && typeof existing.model === "object" ? existing.model : {}),
      name: chosenModel,
    },
  };
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, { mode: 0o600 });
  } catch { /* best-effort provider capability sync */ }
}

function httpJsonRequest(targetUrl, { method = "GET", headers = {}, body = "", proxyUrl = "", timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const payload = body ? Buffer.from(body, "utf8") : null;
    const reqHeaders = {
      accept: "application/json",
      ...headers,
      ...(payload ? { "content-length": String(payload.length) } : {}),
    };
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    const sendOver = (transport, options) => {
      const req = transport.request(options, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { /* plain text response */ }
          done(null, { status: res.statusCode || 0, text, json });
        });
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("请求超时，请检查网络、Base URL 或代理设置"));
      });
      req.on("error", done);
      if (payload) req.write(payload);
      req.end();
    };
    const bypassProxy = target.hostname === "127.0.0.1" || target.hostname === "localhost" || target.hostname === "::1";
    if (proxyUrl && !bypassProxy) {
      const proxy = new URL(proxyUrl);
      const proxyTransport = proxy.protocol === "https:" ? https : http;
      const proxyAuth = proxy.username
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || "")}`).toString("base64")}`
        : "";
      if (target.protocol === "http:") {
        sendOver(proxyTransport, {
          host: proxy.hostname,
          port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
          method,
          path: target.toString(),
          headers: {
            ...reqHeaders,
            host: target.host,
            ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
          },
        });
        return;
      }
      const targetPort = Number(target.port) || 443;
      const connectReq = proxyTransport.request({
        host: proxy.hostname,
        port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: "CONNECT",
        path: `${target.hostname}:${targetPort}`,
        headers: {
          host: `${target.hostname}:${targetPort}`,
          ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
        },
      });
      connectReq.setTimeout(timeoutMs, () => {
        connectReq.destroy(new Error("连接代理超时"));
      });
      connectReq.on("error", done);
      connectReq.on("connect", (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          done(new Error(`代理连接失败（HTTP ${res.statusCode}）`));
          return;
        }
        const tlsSocket = tls.connect({ socket, servername: target.hostname });
        tlsSocket.on("error", done);
        sendOver(https, {
          host: target.hostname,
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          headers: reqHeaders,
          createConnection: () => tlsSocket,
        });
      });
      connectReq.end();
      return;
    }
    sendOver(target.protocol === "https:" ? https : http, {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method,
      path: `${target.pathname}${target.search}`,
      headers: reqHeaders,
      agent: false,
    });
  });
}

async function verifyQwenApiKey({ apiKey, baseUrl, defaultModel, explicitBaseUrl = false }) {
  // Qwen / 阿里云百炼直连，不走代理
  const proxyUrl = "";
  const authHeaders = {
    authorization: `Bearer ${apiKey}`,
    "user-agent": "QwenCode/0.29.1",
  };
  const orderedAuto = apiKey.startsWith("sk-sp-")
    ? [
      "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      "https://coding.dashscope.aliyuncs.com/v1",
      "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
      "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
      "https://coding-intl.dashscope.aliyuncs.com/v1",
      "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
    ]
    : [
      "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "https://maas.qianwenaiapi.com/compatible-mode/v1",
      "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    ];
  const candidates = !explicitBaseUrl
    ? [...new Set([...(baseUrl ? [baseUrl] : []), ...orderedAuto])]
    : [baseUrl];
  const errors = [];
  for (const candidateBase of candidates) {
    const isTokenPlan = /token-plan\./i.test(candidateBase);
    let models = [];
    try {
      const first = await httpJsonRequest(`${candidateBase}/models`, {
        method: "GET",
        headers: authHeaders,
        proxyUrl,
        timeoutMs: 10000,
      });
      if (first.status === 401 || first.status === 403) {
        errors.push(`${candidateBase}: ${first.json?.error?.message || first.json?.message || first.text || `HTTP ${first.status}`}`);
        continue;
      }
      if (first.status === 200 && first.json && Array.isArray(first.json.data)) {
        models = first.json.data
          .map((item) => {
            const id = cleanModelId(item?.id);
            return id ? { id, name: item?.name || id } : null;
          })
          .filter(Boolean)
          .slice(0, 80);
      }
    } catch (error) {
      errors.push(`${candidateBase}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const desired = cleanModelId(defaultModel) || DEFAULT_QWEN_MODEL;
    const modelIds = new Set(models.map((item) => item.id));
    let probeModel = desired;
    if (!isTokenPlan && probeModel === "auto") {
      probeModel = "qwen3-coder-plus";
    }
    if (modelIds.size > 0 && !modelIds.has(probeModel) && !(isTokenPlan && probeModel === "auto")) {
      const preferred = ["auto", "qwen4-max", "qwen3.8-max", "qwen3.7-plus", "qwen3-coder-plus", "qwen3.6-plus", "qwen3.5-plus"]
        .find((id) => modelIds.has(id));
      probeModel = preferred || models[0].id;
    }
    try {
      const second = await httpJsonRequest(`${candidateBase}/chat/completions`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          model: probeModel,
          messages: [{ role: "user", content: "你好" }],
          max_tokens: 1,
        }),
        proxyUrl,
        timeoutMs: 15000,
      });
      if (second.status >= 200 && second.status < 300) {
        return { baseUrl: candidateBase, defaultModel: probeModel, models };
      }
      errors.push(`${candidateBase}: ${second.json?.error?.message || second.json?.message || second.text || `HTTP ${second.status}`}`);
    } catch (error) {
      errors.push(`${candidateBase}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const combined = errors.join(" | ");
  if (/invalid access token or token expired/i.test(combined) && /Invalid API-key provided/i.test(combined)) {
    throw new Error("直连校验未通过：百炼 Token Plan 返回 Invalid API-key，旧版 Coding Plan 返回 token expired。请确认在百炼「Token Plan（个人版/团队版）」页面生成并复制新的 API Key（旧版 Coding Plan 的过期/重置 Key 不能用于 Token Plan）");
  }
  if (/invalid access token or token expired/i.test(combined)) {
    throw new Error("直连校验未通过（invalid access token or token expired）：该 Key 已过期或已在控制台重置，请重新复制/生成新的 API Key");
  }
  const detail = errors[0] || "接口验证失败";
  throw new Error(redactSecret(detail, apiKey) || "接口验证失败");
}

function normalizeTurnModels(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === "object" && typeof item.model === "string" && item.model.trim())
    .map((item) => ({
      prompt: typeof item.prompt === "string" ? item.prompt.slice(0, 240) : "",
      model: item.model.trim().slice(0, 120),
    }))
    .slice(-120);
}

function sessionOf(chatId) {
  let session = sessions.get(chatId);
  if (!session) {
    const saved = loadState().chats.find((item) => item.chatId === chatId);
    session = {
      chatId,
      provider: cleanProvider(saved?.provider),
      nativeSessionId: typeof saved?.nativeSessionId === "string" ? saved.nativeSessionId : "",
      cwd: saved?.cwd || "",
      name: saved?.name || "",
      model: saved?.model || "",
      modelId: saved?.modelId || "",
      mode: cleanMode(saved?.mode),
      turnModels: normalizeTurnModels(saved?.turnModels),
      pendingPrompt: saved?.pendingPrompt || "",
      promptFailed: Boolean(saved?.promptFailed),
      promptUsers: Number(saved?.promptUsers) || 0,
      status: "idle",
      tool: "",
      note: "",
      usage: saved?.usage || emptyUsage(),
      live: [],
      steps: [],
      steers: [],
    };
    sessions.set(chatId, session);
  }
  return session;
}

function discardBody(req) {
  req.on("error", () => {});
  req.resume();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("发送的数据不完整，请再试一次。"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res, name) {
  const html = fs.readFileSync(path.join(publicDir, name));
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}

function loadAuth() {
  try {
    const data = JSON.parse(fs.readFileSync(authPath, "utf8"));
    if (!data || typeof data.salt !== "string" || typeof data.hash !== "string") return null;
    return data;
  } catch {
    return null;
  }
}

function saveAuth(password) {
  const salt = crypto.randomBytes(16).toString("base64");
  const hash = crypto.scryptSync(password, Buffer.from(salt, "base64"), 32).toString("base64");
  fs.writeFileSync(authPath, `${JSON.stringify({ salt, hash })}\n`, { mode: 0o600 });
  try { fs.chmodSync(authPath, 0o600); } catch {}
}

function passwordMatches(password) {
  const auth = loadAuth();
  if (!auth || typeof password !== "string") return false;
  const actual = crypto.scryptSync(password, Buffer.from(auth.salt, "base64"), 32);
  const expected = Buffer.from(auth.hash, "base64");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function clientIp(req) {
  const raw = req.socket.remoteAddress || "";
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

function isLoopback(req) {
  const ip = clientIp(req);
  return ip === "127.0.0.1" || ip === "::1";
}

function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const text = part.trim();
    const eq = text.indexOf("=");
    if (eq === -1) continue;
    if (text.slice(0, eq) === name) return decodeURIComponent(text.slice(eq + 1));
  }
  return "";
}

function hasSession(req) {
  const token = readCookie(req, "webai_session");
  if (!token) return false;
  const expires = authSessions.get(token);
  if (!expires || expires < Date.now()) {
    authSessions.delete(token);
    return false;
  }
  return true;
}

function setSession(res) {
  const token = crypto.randomBytes(24).toString("base64url");
  authSessions.set(token, Date.now() + 12 * 60 * 60 * 1000);
  res.setHeader("Set-Cookie", "webai_session=" + token + "; HttpOnly; SameSite=Lax; Path=/");
}

function loginBlocked(ip) {
  const row = loginFailures.get(ip);
  return Boolean(row && row.count >= 8 && row.resetAt > Date.now());
}

function noteLoginFailure(ip) {
  const now = Date.now();
  const row = loginFailures.get(ip);
  if (!row || row.resetAt < now) {
    loginFailures.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return;
  }
  row.count += 1;
}

function noteLoginSuccess(ip) {
  loginFailures.delete(ip);
}

function askHidden(label) {
  return new Promise((resolve) => {
    process.stdout.write(label);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    let value = "";
    const onData = (key) => {
      if (key === "\u0003") process.exit(1);
      if (key === "\r" || key === "\n") {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.off("data", onData);
        process.stdout.write("\n");
        resolve(value);
        return;
      }
      if (key === "\u007f" || key === "\b") {
        if (value.length) {
          value = value.slice(0, -1);
          process.stdout.write("\b \b");
        }
        return;
      }
      if (key < " ") return;
      value += key;
      process.stdout.write("*");
    };
    process.stdin.on("data", onData);
  });
}

async function promptInitialPassword() {
  if (!authRequired || loadAuth()) return;
  if (!process.stdin.isTTY) {
    process.stdout.write("尚未设置密码。请在浏览器打开控制台，按页面提示设置。\n");
    return;
  }
  process.stdout.write("首次启动 WebAI，请设置访问密码。\n");
  for (;;) {
    const password = await askHidden("设置密码（至少 4 位）：");
    if (password.length < minPasswordLength) {
      process.stdout.write("密码至少 4 位。\n");
      continue;
    }
    const again = await askHidden("再输入一次：");
    if (password !== again) {
      process.stdout.write("两次输入不一致。\n");
      continue;
    }
    saveAuth(password);
    process.stdout.write("密码已保存。打开网页时需要输入这个密码。\n");
    return;
  }
}

function rememberChat(chatId, cwd, options = {}) {
  const touch = options.touch !== false;
  const session = sessionOf(chatId);
  session.cwd = cwd || session.cwd;
  const provider = cleanProvider(session.provider);
  session.provider = provider;
  const state = loadState();
  const prevIndex = state.chats.findIndex((item) => item.chatId === chatId);
  const prevItem = prevIndex >= 0 ? state.chats[prevIndex] : null;
  const now = new Date().toISOString();
  const record = {
    chatId,
    ...(provider !== "cursor" ? { provider } : {}),
    ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
    cwd: session.cwd,
    name: session.name || "",
    model: session.model,
    modelId: session.modelId || "",
    mode: session.mode || "",
    ...(Array.isArray(session.turnModels) && session.turnModels.length ? { turnModels: normalizeTurnModels(session.turnModels) } : {}),
    pendingPrompt: session.pendingPrompt || "",
    promptFailed: Boolean(session.promptFailed),
    promptUsers: Number(session.promptUsers) || 0,
    usage: session.usage,
    updatedAt: !touch && prevItem?.updatedAt ? prevItem.updatedAt : now,
  };
  let chats;
  if (!touch && prevIndex >= 0) {
    chats = [...state.chats];
    chats[prevIndex] = record;
  } else {
    chats = state.chats.filter((item) => item.chatId !== chatId);
    chats.unshift(record);
  }
  const nextActiveChatId = touch ? chatId : (state.activeChatId || chatId);
  saveState({ activeChatId: nextActiveChatId, chats: chats.slice(0, 40) });
  if (touch && session.cwd && provider === "cursor") rememberCwd(chatId, session.cwd);
  return session;
}

function forgetChat(chatId) {
  if (running.has(chatId)) {
    return { ok: false, message: "这条会话还在处理，先终止再移除。" };
  }
  const state = loadState();
  const chats = (state.chats || []).filter((item) => item.chatId !== chatId);
  let activeChatId = state.activeChatId;
  if (activeChatId === chatId) activeChatId = chats[0]?.chatId || null;
  saveState({ activeChatId, chats });
  sessions.delete(chatId);
  return { ok: true, activeChatId, chats };
}

function sameCwd(left, right) {
  try {
    const a = path.resolve(left);
    const b = path.resolve(right);
    if (process.platform === "win32") return a.toLowerCase() === b.toLowerCase();
    return a === b;
  } catch {
    return false;
  }
}

function findChatsForCwd(cwd, provider = "cursor") {
  const targetProvider = cleanProvider(provider);
  const resolved = path.resolve(cwd);
  const seen = new Set();
  const chats = [];
  for (const item of loadState().chats || []) {
    if (!item?.chatId || !item?.cwd || !chatIdPattern.test(item.chatId)) continue;
    if (cleanProvider(item.provider) !== targetProvider) continue;
    if (!sameCwd(item.cwd, resolved)) continue;
    if (seen.has(item.chatId)) continue;
    seen.add(item.chatId);
    chats.push({
      chatId: item.chatId,
      provider: targetProvider,
      cwd: path.resolve(item.cwd),
      name: item.name || "",
      model: item.model || "",
      usage: item.usage || emptyUsage(),
      updatedAt: item.updatedAt || "",
    });
  }
  if (targetProvider === "cursor") {
    try {
      const data = JSON.parse(fs.readFileSync(cwdIndexPath, "utf8"));
      const rows = Array.isArray(data) ? data : data ? [data] : [];
      for (const row of rows) {
        if (!row?.chatId || !row?.cwd || !chatIdPattern.test(row.chatId)) continue;
        if (!sameCwd(row.cwd, resolved) || seen.has(row.chatId)) continue;
        seen.add(row.chatId);
        chats.push({
          chatId: row.chatId,
          provider: "cursor",
          cwd: path.resolve(row.cwd),
          name: "",
          model: "",
          usage: emptyUsage(),
          updatedAt: "",
        });
      }
    } catch {
      // ignore missing index
    }
  }
  chats.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return chats;
}

function rememberCwd(chatId, cwd) {
  const resolved = path.resolve(cwd);
  let rows = [];
  try {
    const data = JSON.parse(fs.readFileSync(cwdIndexPath, "utf8"));
    rows = Array.isArray(data) ? data : data ? [data] : [];
  } catch {
    rows = [];
  }
  const next = [
    { cwd: resolved, chatId },
    ...rows.filter((row) => {
      if (!row || !row.chatId || !row.cwd) return false;
      try {
        return !sameCwd(row.cwd, resolved);
      } catch {
        return false;
      }
    }),
  ].slice(0, 80);
  fs.writeFileSync(cwdIndexPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

let modelCache = { at: 0, models: null };
let modelListTask = null;

function parseModelList(text) {
  const plain = String(text || "").replace(/\u001b\[[0-9;]*m/g, "");
  const models = [];
  for (const raw of plain.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === "Available models" || line.startsWith("Tip:")) continue;
    const match = line.match(/^(\S+)\s+-\s+(.*?)(?:\s+\(([^)]*)\))?\s*$/);
    if (!match) continue;
    const tags = match[3] || "";
    models.push({
      id: match[1],
      name: match[2].trim(),
      isDefault: /\bdefault\b/.test(tags),
    });
  }
  return models;
}

function fetchModelList(overrideApiKey) {
  return new Promise((resolve, reject) => {
    const options = {
      cwd: root,
      env: cliEnv(overrideApiKey),
      windowsHide: true,
    };
    const child = process.platform === "win32"
      ? spawn(
        path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", cliScript(), "models"],
        options,
      )
      : spawn(linuxAgentBin(), ["models"], options);
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 60000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const msg = timedOut
          ? "验证超时，请检查网络或代理设置"
          : redactSecret(err || out, overrideApiKey || configuredApiKey()) || `模型列表退出码 ${code ?? "?"}`;
        reject(new Error(msg));
        return;
      }
      const models = parseModelList(`${out}\n${err}`);
      if (!models.length) {
        reject(new Error(redactSecret(err || out, overrideApiKey || configuredApiKey()) || `模型列表退出码 ${code ?? "?"}`));
        return;
      }
      resolve(models);
    });
  });
}

function listModels() {
  if (modelCache.models && Date.now() - modelCache.at < 5 * 60 * 1000) return Promise.resolve(modelCache.models);
  if (modelListTask) return modelListTask;
  modelListTask = fetchModelList().then((models) => {
    modelCache = { at: Date.now(), models };
    return models;
  }).finally(() => {
    modelListTask = null;
  });
  return modelListTask;
}

function createChatId(provider = "cursor") {
  if (cleanProvider(provider) === "qwen-code") {
    return Promise.resolve(crypto.randomUUID());
  }
  return new Promise((resolve, reject) => {
    const options = {
      cwd: root,
      env: cliEnv(),
      windowsHide: true,
    };
    const child = process.platform === "win32"
      ? spawn(
        path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", cliScript(), "create-chat"],
        options,
      )
      : spawn(linuxAgentBin(), ["create-chat"], options);
    let out = "";
    let err = "";
    let settled = false;
    const idPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const settle = (error, chatId) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(chatId);
    };
    // The CLI prints the id right away but may keep running afterwards.
    const takeId = () => {
      const match = `${out}\n${err}`.match(idPattern);
      if (!match) return;
      settle(null, match[0]);
      if (child.exitCode === null) child.kill();
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(new Error(redactSecret(`${out}\n${err}`) || "create-chat 超时，请检查网络或代理设置"));
    }, 60000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      takeId();
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString("utf8");
      takeId();
    });
    child.on("error", (error) => settle(error));
    child.on("exit", (code) => {
      takeId();
      settle(new Error(`${out}\n${err}`.trim() || `create-chat 退出码 ${code ?? "?"}`));
    });
  });
}

let folderPicker = null;

function resolveBrowsableDir(startDir) {
  const candidates = [
    typeof startDir === "string" && startDir.trim() ? path.resolve(startDir.trim()) : "",
    homeDir() || "",
    root,
    path.parse(process.cwd()).root || "/",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* try next */
    }
  }
  return path.resolve(".");
}

function listDirectory(startDir) {
  const cwd = resolveBrowsableDir(startDir);
  let names = [];
  try {
    names = fs.readdirSync(cwd);
  } catch (error) {
    const err = new Error(error instanceof Error ? error.message : "无法读取这个目录。");
    err.code = "READ_DIR";
    err.cwd = cwd;
    throw err;
  }
  const parent = path.dirname(cwd);
  const entries = [];
  for (const name of names) {
    if (!name || name === "." || name === "..") continue;
    const full = path.join(cwd, name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    entries.push({ name, path: full });
    if (entries.length >= 500) break;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name, "zh-CN", { sensitivity: "base" }));
  return {
    cwd,
    parent: parent !== cwd ? parent : "",
    home: homeDir() || "",
    root: path.parse(cwd).root || "/",
    entries,
  };
}

function pickFolder(startDir) {
  const initial = resolveBrowsableDir(startDir);
  // Linux/macOS console is often opened from another machine. Native dialogs
  // (zenity/kdialog) open on the server display and hang the browser request.
  // Always use the in-page directory browser there.
  if (process.platform !== "win32") {
    return Promise.resolve({ mode: "web", cwd: initial });
  }
  if (folderPicker && !folderPicker.killed) {
    try { folderPicker.kill(); } catch { /* the previous dialog is already gone */ }
  }
  const stamp = `${process.pid}-${Date.now()}`;
  const outFile = path.join(os.tmpdir(), `webai-pick-${stamp}.txt`);
  const scriptFile = path.join(os.tmpdir(), `webai-pick-${stamp}.ps1`);
  const script = `
$ErrorActionPreference = "Stop"
$outFile = $args[0]
$initial = $args[1]
try {
  Add-Type -AssemblyName System.Windows.Forms
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $owner.StartPosition = "CenterScreen"
  $owner.ShowInTaskbar = $false
  $owner.Width = 1
  $owner.Height = 1
  $owner.Show()
  $owner.Activate()
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = "选择 Agent 工作目录"
  $dialog.ShowNewFolderButton = $true
  if ($initial -and (Test-Path -LiteralPath $initial)) { $dialog.SelectedPath = $initial }
  $result = $dialog.ShowDialog($owner)
  $owner.Close()
  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    [System.IO.File]::WriteAllText($outFile, $dialog.SelectedPath)
  } else {
    [System.IO.File]::WriteAllText($outFile, "")
  }
} catch {
  [System.IO.File]::WriteAllText($outFile, ("ERROR:" + $_.Exception.Message))
  exit 1
}
`;
  fs.writeFileSync(scriptFile, `\uFEFF${script}`, "utf8");
  return new Promise((resolve, reject) => {
    const child = spawn(
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-WindowStyle", "Hidden", "-File", scriptFile, outFile, initial],
      { windowsHide: false, stdio: "ignore" },
    );
    folderPicker = child;
    const finish = (error, picked) => {
      if (folderPicker === child) folderPicker = null;
      try { fs.unlinkSync(outFile); } catch { /* already removed */ }
      try { fs.unlinkSync(scriptFile); } catch { /* already removed */ }
      if (error) reject(error);
      else resolve(picked);
    };
    child.on("error", (error) => finish(error));
    child.on("exit", () => {
      let text = "";
      try { text = fs.readFileSync(outFile, "utf8").replace(/^\uFEFF/, "").trim(); } catch { /* cancelled before a path was written */ }
      if (text.startsWith("ERROR:")) finish(new Error(text.slice(6).trim() || "无法打开文件夹选择。"));
      else finish(null, text);
    });
  });
}

function qwenRuntimeDirs() {
  const dirs = [
    process.env.QWEN_RUNTIME_DIR,
    process.env.QWEN_HOME,
    path.join(homeDir(), ".qwen"),
  ].filter((item) => typeof item === "string" && item.trim());
  return [...new Set(dirs.map((item) => path.resolve(item.trim())))];
}

function findQwenTranscript(chatId) {
  const saved = loadState().chats.find((item) => item.chatId === chatId);
  const mem = sessions.get(chatId);
  const targetIds = [...new Set([mem?.nativeSessionId, saved?.nativeSessionId, chatId].filter(Boolean))];
  for (const base of qwenRuntimeDirs()) {
    for (const bucket of ["projects", "tmp"]) {
      const parent = path.join(base, bucket);
      if (!fs.existsSync(parent)) continue;
      let dirs = [];
      try { dirs = fs.readdirSync(parent); } catch { continue; }
      for (const dir of dirs) {
        for (const id of targetIds) {
          const direct = path.join(parent, dir, "chats", `${id}.jsonl`);
          if (fs.existsSync(direct)) return direct;
          const archived = path.join(parent, dir, "chats", "archive", `${id}.jsonl`);
          if (fs.existsSync(archived)) return archived;
        }
      }
    }
  }
  return null;
}

function chatProviderOf(chatId) {
  const mem = sessions.get(chatId);
  if (mem?.provider) return cleanProvider(mem.provider);
  const saved = loadState().chats.find((item) => item.chatId === chatId);
  return cleanProvider(saved?.provider);
}

function findTranscript(chatId) {
  if (chatProviderOf(chatId) === "qwen-code") {
    return findQwenTranscript(chatId);
  }
  const projects = path.join(homeDir(), ".cursor", "projects");
  if (!fs.existsSync(projects)) return null;
  for (const name of fs.readdirSync(projects)) {
    const file = path.join(projects, name, "agent-transcripts", chatId, `${chatId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function cleanName(value) {
  return String(value || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

function titleFromText(text) {
  const clean = cleanName(String(text || "").replace(/<timestamp>[\s\S]*?<\/timestamp>/g, "").replace(/<\/?user_query>/g, ""));
  if (!clean) return "";
  return clean.length > 36 ? `${clean.slice(0, 36)}…` : clean;
}

const previewCache = new Map();

function textFromTranscriptRow(row) {
  const content = row?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n");
  }
  const parts = row?.message?.parts;
  if (Array.isArray(parts)) {
    return parts.filter((part) => part && typeof part.text === "string" && !part.thought).map((part) => part.text).join("\n");
  }
  return "";
}

function chatPreview(chatId) {
  const file = findTranscript(chatId);
  if (!file) return "";
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return "";
  }
  const cached = previewCache.get(chatId);
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.text;
  let text = "";
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(stat.size, 65536));
    fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (!line.trim() || !line.endsWith("}")) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row.isSidechain) continue;
      if (row.role !== "user" && row.type !== "user") continue;
      text = titleFromText(textFromTranscriptRow(row));
      if (text) break;
    }
  } catch {
    text = "";
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
  previewCache.set(chatId, { mtime: stat.mtimeMs, size: stat.size, text });
  return text;
}

function publicChat(item) {
  const name = item.name || "";
  return {
    chatId: item.chatId,
    provider: cleanProvider(item.provider),
    cwd: item.cwd || "",
    name,
    preview: name ? "" : chatPreview(item.chatId),
    model: item.model || "",
    modelId: item.modelId || "",
    mode: cleanMode(item.mode),
    usage: item.usage || emptyUsage(),
    updatedAt: item.updatedAt || "",
  };
}

function unwrapToolResult(result) {
  if (!result || typeof result !== "object") return null;
  return result.success || result.failure || result.error || result;
}

function toolScroll(input, result) {
  const data = input || {};
  const args = data.arguments && typeof data.arguments === "object" ? data.arguments : {};
  const parts = [
    data.description,
    args.description,
    data.command,
    args.command,
    data.working_directory || data.workingDirectory || data.dir_path || data.directory || args.working_directory || args.workingDirectory,
    data.prompt || data.task,
    args.prompt || args.task,
    data.path || data.file_path || data.absolute_path || data.target_directory,
    args.path || args.file_path || args.absolute_path,
  ].filter((item) => typeof item === "string" && item.trim());
  const written = typeof data.contents === "string" ? data.contents : (typeof data.content === "string" ? data.content : undefined);
  if (typeof data.old_string === "string" || typeof data.new_string === "string" || typeof written === "string") {
    parts.push(["--- 原来的内容", data.old_string || "", "+++ 写成", data.new_string || written || ""].join("\n"));
  }
  const out = unwrapToolResult(result);
  if (out && typeof out === "object") {
    if (out.exitCode != null) parts.push(`exit ${out.exitCode}`);
    if (typeof out.stdout === "string" && out.stdout.trim()) parts.push(["--- stdout", out.stdout].join("\n"));
    if (typeof out.stderr === "string" && out.stderr.trim()) parts.push(["--- stderr", out.stderr].join("\n"));
    if (!String(out.stdout || "").trim() && !String(out.stderr || "").trim()) {
      const merged = out.interleavedOutput || out.output || out.content || "";
      if (typeof merged === "string" && merged.trim()) parts.push(["--- output", merged].join("\n"));
    }
  } else if (typeof result === "string" && result.trim()) {
    parts.push(["--- output", result].join("\n"));
  }
  let text = parts.join("\n\n").trim();
  if (text.length > 16000) text = `${text.slice(0, 16000)}\n…（已截断，子代理滚屏会在点开后继续加载）`;
  return text;
}

function promptHead(input) {
  const data = input || {};
  const args = data.arguments && typeof data.arguments === "object" ? data.arguments : {};
  const prompt = data.prompt || data.task || args.prompt || args.task || "";
  return normalizeText(prompt).slice(0, 160);
}

function isSubagentCall(name, input) {
  const data = input || {};
  const args = data.arguments && typeof data.arguments === "object" ? data.arguments : {};
  return /task|subagent|agent/i.test(name) || data.subagent_type || args.subagent_type || data.toolName === "Task" || args.toolName === "Task";
}

function subagentLog(file) {
  const lines = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.role === "user" || row.role === "assistant") {
      const content = row.message?.content;
      const text = visibleText(textFromContent(content), row.role);
      if (text) lines.push(`${row.role === "user" ? "你" : "Cursor"}\n${text}`);
      for (const item of Array.isArray(content) ? content : []) {
        if (!item || (item.type !== "tool_use" && item.type !== "tool_call")) continue;
        const name = item.name || item.toolName || "工具";
        const summary = summarizeTool(name, item.input || item.args || {});
        const body = toolScroll(item.input || item.args || {});
        lines.push([summary.label || name, summary.title || ""].filter(Boolean).join("  ") + (body ? `\n${body}` : ""));
      }
    }
  }
  let text = lines.join("\n\n").trim();
  if (text.length > 180000) text = `${text.slice(0, 180000)}\n…（滚屏已截断）`;
  return text;
}

function findSubagentScroll(chatId, head) {
  const needle = normalizeText(head).slice(0, 160);
  if (needle.length < 24) return "";
  const transcript = findTranscript(chatId);
  if (!transcript) return "";
  const dir = path.join(path.dirname(transcript), "subagents");
  if (!fs.existsSync(dir)) return "";
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    let first = "";
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(12000);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      first = buffer.subarray(0, read).toString("utf8").split(/\n/, 1)[0];
    } finally {
      fs.closeSync(fd);
    }
    let row;
    try {
      row = JSON.parse(first);
    } catch {
      continue;
    }
    const query = normalizeText(visibleText(textFromContent(row.message?.content), "user"));
    if (!query) continue;
    if (query.startsWith(needle) || needle.startsWith(query.slice(0, needle.length))) return subagentLog(file);
  }
  return "";
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item) => item && (item.type === "text" || item.text))
    .map((item) => item.text || "")
    .join("");
}

function toolsFromContent(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((item) => item && (item.type === "tool_use" || item.type === "tool_call"))
    .map((item) => item.name || item.toolName || "工具");
}

function failNote(reason) {
  const text = String(reason || "").trim();
  if (!text || text === "本轮失败") return "本轮失败";
  return `本轮失败：${text}`;
}

function failureText(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!value || typeof value !== "object") return "";
  return failureText(value.message || value.error || value.result || value.text || value.reason || "");
}

function clip(text, max) {
  const value = String(text || "");
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n…`;
}

function slimInput(input) {
  const copy = { ...(input || {}) };
  if (copy.workingDirectory && !copy.working_directory) copy.working_directory = copy.workingDirectory;
  delete copy.workingDirectory;
  delete copy.parsingResult;
  delete copy.toolCallId;
  delete copy.conversationId;
  delete copy.requestId;
  delete copy.adminCommandDenylist;
  delete copy.fileOutputThresholdBytes;
  delete copy.timeoutBehavior;
  delete copy.hardTimeout;
  delete copy.closeStdin;
  delete copy.smartModeClassifierAllowed;
  delete copy.skipApproval;
  delete copy.hasInputRedirect;
  delete copy.hasOutputRedirect;
  delete copy.simpleCommands;
  if (typeof copy.contents === "string") copy.contents = clip(copy.contents, 8000);
  if (typeof copy.content === "string") copy.content = clip(copy.content, 8000);
  if (typeof copy.new_string === "string") copy.new_string = clip(copy.new_string, 8000);
  if (typeof copy.old_string === "string") copy.old_string = clip(copy.old_string, 8000);
  if (typeof copy.command === "string") copy.command = clip(copy.command, 4000);
  return copy;
}

function slimResult(result) {
  if (!result || typeof result !== "object") return result || null;
  const body = unwrapToolResult(result);
  if (!body || typeof body !== "object") return result;
  const copy = { ...body };
  for (const key of ["stdout", "stderr", "interleavedOutput", "output", "content", "message"]) {
    if (typeof copy[key] === "string") copy[key] = clip(copy[key], 12000);
  }
  if (result.success) return { success: copy, isBackground: result.isBackground };
  if (result.failure) return { failure: copy, isBackground: result.isBackground };
  if (result.error) return { error: copy, isBackground: result.isBackground };
  return copy;
}

function summarizeTool(name, input) {
  const data = input || {};
  const lower = String(name || "").toLowerCase();
  const file = data.path || data.file_path || data.absolute_path || data.target_directory || data.dir_path || "";
  if (
    name === "StrReplace" || name === "Write" || name === "Edit" || name === "Delete"
    || lower === "edit" || lower === "replace" || lower === "write_file" || lower === "notebook_edit"
  ) {
    const written = typeof data.contents === "string" ? data.contents : (typeof data.content === "string" ? data.content : "");
    const added = String(data.new_string || written || "").split("\n").filter((line) => line.length);
    const removed = String(data.old_string || "").split("\n").filter((line) => line.length);
    const isWrite = name === "Write" || lower === "write_file";
    const preview = (name === "Delete" ? removed : added).slice(0, 16).map((line) => `${name === "Delete" ? "- " : "+ "}${line}`).join("\n");
    return {
      kind: "edit",
      label: "修改",
      title: file || name,
      stat: isWrite ? `写入 ${added.length} 行` : `+${added.length} / -${removed.length}`,
      detail: clip(preview, 1600),
    };
  }
  if (name === "Read" || lower === "read_file" || lower === "read_many_files") {
    const multi = Array.isArray(data.paths) ? data.paths.join(", ") : "";
    return { kind: "read", label: "读取", title: file || multi || name, stat: "", detail: "" };
  }
  if (
    name === "Grep" || name === "Glob"
    || lower === "grep_search" || lower === "search_file_content" || lower === "glob" || lower === "list_directory" || lower === "ls"
  ) {
    return { kind: "search", label: "搜索", title: data.pattern || data.query || data.glob_pattern || file || name, stat: file, detail: "" };
  }
  if (name === "Shell" || lower === "run_shell_command" || lower === "shell" || lower === "bash") {
    const command = String(data.command || "");
    const cwd = data.working_directory || data.workingDirectory || data.dir_path || data.directory || "";
    return {
      kind: "shell",
      label: "命令",
      title: data.description || command.split("\n")[0].slice(0, 180) || "命令",
      stat: cwd ? String(cwd) : "",
      detail: clip(command, 4000),
    };
  }
  if (isSubagentCall(name, data)) {
    const args = data.arguments && typeof data.arguments === "object" ? data.arguments : data;
    return {
      kind: "subagent",
      label: "子代理",
      title: args.description || data.description || args.subagent_type || data.subagent_type || name,
      stat: args.subagent_type || data.subagent_type || "",
      detail: clip(args.prompt || args.task || data.prompt || data.task || "", 1200),
      promptHead: promptHead(data),
    };
  }
  if (name === "CallDynamicTool" || name === "GetDynamicTools") {
    const title = [data.namespace, data.toolName].filter(Boolean).join(" / ") || name;
    const skill = /skill/i.test(title) || name === "GetDynamicTools";
    return { kind: skill ? "skill" : "call", label: skill ? "技能" : "调用", title, stat: "", detail: clip(JSON.stringify(data.arguments || data, null, 2), 1200) };
  }
  return { kind: "tool", label: name, title: file || name, stat: "", detail: "" };
}

function visibleText(raw, role) {
  const source = String(raw || "");
  const query = source.match(/<user_query>([\s\S]*?)<\/user_query>/);
  let text = query ? query[1] : source.replace(/<timestamp>[\s\S]*?<\/timestamp>\s*/g, "");
  text = text.replace(/<\/?user_query>/g, "").trim();
  if (role === "user") {
    text = text.replace(/<([a-zA-Z0-9_:-]+)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g, "").trim();
  }
  if (text.length > MESSAGE_CHARS) return `${text.slice(0, MESSAGE_CHARS)}\n…（已截断）`;
  return text;
}

function parseTranscript(chatId) {
  const file = findTranscript(chatId);
  if (!file) return { found: false, messages: [], tools: [], status: "", omitted: 0 };
  const stat = fs.statSync(file);
  const saved = loadState().chats.find((item) => item.chatId === chatId);
  const mem = sessions.get(chatId);
  const provider = chatProviderOf(chatId);
  const cwd = mem?.cwd || saved?.cwd || "";
  const storeInfo = provider === "cursor" ? readCursorStoreModels(chatId, cwd) : null;
  const turnModelsList = normalizeTurnModels(mem?.turnModels?.length ? mem.turnModels : saved?.turnModels);
  const fallbackRawModel = String(mem?.model || saved?.model || "").trim();
  const fallbackAutoPrefix = provider === "cursor" && (
    /^auto$/i.test(mem?.modelId || saved?.modelId || "") || /^auto\b/i.test(fallbackRawModel)
  )
    ? (/^auto\b/i.test(fallbackRawModel) ? fallbackRawModel.split("→")[0].trim() : "Auto")
    : "";
  const cacheStamp = `${stat.mtimeMs}:${stat.size}|${storeInfo?.stamp || ""}|${turnModelsList.length}:${turnModelsList[turnModelsList.length - 1]?.model || ""}|${fallbackRawModel}`;
  const cached = transcriptCache.get(chatId);
  if (cached && cached.stamp === cacheStamp) return cached.value;

  const savedByPrompt = new Map();
  for (const item of turnModelsList) {
    const k = item.prompt || "";
    if (!savedByPrompt.has(k)) savedByPrompt.set(k, []);
    savedByPrompt.get(k).push(item.model);
  }
  const storeByPrompt = new Map();
  if (storeInfo?.byPrompt) {
    for (const [k, arr] of storeInfo.byPrompt.entries()) storeByPrompt.set(k, [...arr]);
  }
  const storeOrdered = storeInfo?.orderedModels ? [...storeInfo.orderedModels] : [];

  const messages = [];
  const tools = [];
  const steps = [];
  const entries = [];
  let status = "";
  let total = 0;
  let turnTools = 0;
  let skippedTools = 0;
  let userTurnIndex = -1;
  let currentSavedTurnModel = "";
  let currentStoreModel = "";
  const flushSkipped = () => {
    if (!skippedTools) return;
    entries.push({ type: "note", text: `本轮还有 ${skippedTools} 个步骤没有展开` });
    skippedTools = 0;
  };
  const userIndexesOf = () => {
    const indexes = [];
    entries.forEach((item, index) => {
      if (item.type === "user") indexes.push(index);
    });
    return indexes;
  };
  const pushEntry = (entry) => {
    entries.push(entry);
    let userIndexes = userIndexesOf();
    if (userIndexes.length > TOOL_TURNS) {
      const toolCut = userIndexes[userIndexes.length - TOOL_TURNS];
      for (let index = toolCut - 1; index >= 0; index -= 1) {
        if (entries[index].type === "tool") entries.splice(index, 1);
      }
    }
  };
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.isSidechain) continue;
    const role = row.role === "user" || row.role === "assistant"
      ? row.role
      : (row.type === "user" || row.type === "assistant" ? row.type : "");
    if (role === "user" || role === "assistant") {
      const content = row.message?.content;
      const parts = Array.isArray(row.message?.parts) ? row.message.parts : null;
      const rawText = parts
        ? parts.filter((part) => part && typeof part.text === "string" && !part.thought).map((part) => part.text).join("")
        : textFromContent(content);
      const text = visibleText(rawText, role);
      if (role === "user" && text) {
        userTurnIndex += 1;
        const pKey = promptLookupKey(text);
        const sQueue = savedByPrompt.get(pKey);
        currentSavedTurnModel = sQueue && sQueue.length ? sQueue.shift() : "";
        const cQueue = storeByPrompt.get(pKey);
        currentStoreModel = (cQueue && cQueue.length ? cQueue.shift() : "")
          || storeOrdered[userTurnIndex]
          || "";
      }
      if (text) {
        total += 1;
        if (role === "user") {
          flushSkipped();
          turnTools = 0;
          messages.push({ role: "user", text });
          if (messages.length > HISTORY_LIMIT) messages.shift();
          pushEntry({ type: "user", text });
        } else {
          const rowModel = String(row.model || row.message?.model || "").trim();
          const rawCandidate = rowModel || currentSavedTurnModel || (currentStoreModel && fallbackAutoPrefix ? fallbackAutoPrefix : "");
          const resolvedModel = formatResolvedModel(provider, rawCandidate, currentStoreModel);
          messages.push({ role: "assistant", text, ...(resolvedModel ? { model: resolvedModel } : {}) });
          if (messages.length > HISTORY_LIMIT) messages.shift();
          pushEntry({ type: "assistant", text, ...(resolvedModel ? { model: resolvedModel } : {}) });
        }
      }
      const rawToolItems = [
        ...(Array.isArray(content) ? content.filter((item) => item && (item.type === "tool_use" || item.type === "tool_call")) : []),
        ...(parts ? parts.filter((part) => part && part.functionCall).map((part) => ({
          type: "tool_use",
          id: part.functionCall.id || "",
          name: part.functionCall.name,
          input: part.functionCall.args || {},
        })) : []),
      ];
      for (const item of rawToolItems) {
        const name = item.name || item.toolName || "工具";
        const toolInput = item.input || item.args || {};
        const summary = summarizeTool(name, toolInput);
        tools.push(name);
        if (tools.length > 8) tools.shift();
        const step = {
          id: item.id || `file-${total}-${entries.length}-${name}`,
          type: "tool",
          ...summary,
          name,
          status: "done",
          durationMs: null,
          source: "transcript",
          scroll: toolScroll(toolInput),
          raw: capRaw({ name, input: slimInput(toolInput) }),
        };
        pushStep(steps, step);
        if (turnTools >= 30) skippedTools += 1;
        else {
          turnTools += 1;
          pushEntry(step);
        }
      }
    } else if (row.type === "tool_result" && row.toolCallResult) {
      const callId = row.toolCallResult.callId || "";
      const target = callId ? [...steps].reverse().find((item) => item.id === callId) : steps[steps.length - 1];
      if (target) {
        if (row.toolCallResult.error) target.status = "error";
        const outText = typeof row.toolCallResult.resultDisplay === "string"
          ? row.toolCallResult.resultDisplay
          : (row.toolCallResult.resultDisplay?.fileDiff || "");
        if (outText) {
          target.scroll = toolScroll(null, { output: outText });
        }
      }
    } else if (row.type === "turn_ended") {
      status = row.status || "";
      pushStep(steps, {
        id: `turn-${total}`,
        kind: "turn",
        name: "回合结束",
        status: row.status === "error" ? "error" : "done",
        durationMs: null,
        source: "transcript",
        raw: capRaw(row),
      });
    }
  }
  flushSkipped();
  const tailFallback = formatResolvedModel(provider, fallbackRawModel, storeInfo?.latestModel || "");
  if (tailFallback) {
    const lastUserEntryIdx = entries.findLastIndex((item) => item.type === "user");
    for (let i = Math.max(0, lastUserEntryIdx); i < entries.length; i += 1) {
      if (entries[i].type === "assistant" && !entries[i].model) entries[i].model = tailFallback;
    }
    const lastUserMsgIdx = messages.findLastIndex((item) => item.role === "user");
    for (let i = Math.max(0, lastUserMsgIdx); i < messages.length; i += 1) {
      if (messages[i].role === "assistant" && !messages[i].model) messages[i].model = tailFallback;
    }
  }
  const value = { found: true, messages, tools, status, steps, entries, omitted: Math.max(0, total - messages.length) };
  transcriptCache.set(chatId, { stamp: cacheStamp, value });
  return value;
}

function addUsage(total, usage) {
  if (!usage) return;
  total.inputTokens += Number(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokenCount ?? usage.prompt_tokens) || 0;
  total.outputTokens += Number(usage.outputTokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? usage.completion_tokens) || 0;
  total.cacheReadTokens += Number(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cachedContentTokenCount) || 0;
  total.cacheWriteTokens += Number(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens) || 0;
  total.turns += 1;
}

function sameText(leftText, rightText) {
  const left = normalizeText(leftText);
  const right = normalizeText(rightText);
  return Boolean(left) && left === right;
}

function sameUserPrompt(shown, prompt) {
  if (sameText(shown, prompt)) return true;
  const left = normalizeText(shown).replace(/\n…（已截断）$/, "");
  const right = normalizeText(prompt);
  return Boolean(left) && Boolean(right) && (right === left || right.startsWith(left) || left.startsWith(right));
}

function absorbLive(entries, live) {
  let lastMatchedUser = -1;
  for (let index = 0; index < live.length; index += 1) {
    const text = normalizeText(live[index].text);
    if (live[index].role !== "user" || !text) continue;
    if (entries.some((entry) => entry.type === "user" && sameText(entry.text, text))) lastMatchedUser = index;
  }
  for (let index = lastMatchedUser + 1; index < live.length; index += 1) {
    const item = live[index];
    const text = normalizeText(item.text);
    if (!text) continue;
    const type = item.role === "error" ? "error" : item.role;
    if (type === "user") {
      entries.push({ type: "user", text });
      continue;
    }
    const lastUserIndex = entries.findLastIndex((entry) => entry.type === "user");
    const same = entries.findIndex((entry, entryIndex) => (
      entryIndex >= lastUserIndex && entry.type === type && entry.text && sameReply(entry.text, text)
    ));
    if (same >= 0) {
      if (text.length > entries[same].text.length) entries[same].text = text;
      if (item.model && (!entries[same].model || item.model.includes("→"))) entries[same].model = item.model;
      continue;
    }
    entries.push({ type, text, ...(item.model ? { model: item.model } : {}) });
  }
}

function orderTurnEntries(entries) {
  const result = [];
  let bucket = [];
  const flush = () => {
    if (!bucket.length) return;
    const users = [];
    const work = [];
    const answers = [];
    for (const entry of bucket) {
      if (entry.type === "user") users.push(entry);
      else if (entry.type === "assistant" || entry.type === "error") answers.push(entry);
      else work.push(entry);
    }
    result.push(...users, ...work, ...answers);
    bucket = [];
  };
  for (const entry of entries || []) {
    if (entry.type === "user") flush();
    bucket.push(entry);
  }
  flush();
  return result;
}

function windowEntries(entries, turns) {
  const limit = Number.isFinite(turns) && turns > 0 ? Math.min(Math.floor(turns), 10000) : VISIBLE_TURNS;
  const userIndexes = [];
  entries.forEach((item, index) => {
    if (item.type === "user") userIndexes.push(index);
  });
  if (userIndexes.length <= limit) return { entries, omitted: 0 };
  return {
    entries: entries.slice(userIndexes[userIndexes.length - limit]),
    omitted: userIndexes.length - limit,
  };
}

function snapshot(chatId, turns) {
  const session = sessionOf(chatId);
  const transcript = parseTranscript(chatId);
  const provider = cleanProvider(session.provider);
  if (provider === "cursor" && (!session.model || (/^auto\b/i.test(session.model) && !session.model.includes("→")))) {
    const storeInfo = readCursorStoreModels(chatId, session.cwd);
    if (storeInfo.latestModel) {
      session.model = formatResolvedModel(provider, session.model || (session.modelId === "auto" ? "Auto" : ""), storeInfo.latestModel);
    }
  }
  const messages = [];
  const pushMessage = (role, text, model) => {
    const clean = normalizeText(text);
    if (!role || !clean) return;
    const similar = role === "user" ? sameText : sameReply;
    const related = [];
    messages.forEach((message, index) => {
      if (message.role === role && similar(message.text, clean)) related.push(index);
    });
    if (related.length === 0) {
      messages.push({ role, text: clean, ...(model ? { model } : {}) });
      return;
    }
    const keep = related[0];
    const longest = related.reduce((best, index) => (messages[index].text.length > messages[best].text.length ? index : best), keep);
    messages[keep].text = clean.length >= messages[longest].text.length ? clean : messages[longest].text;
    if (model) messages[keep].model = model;
    for (let i = related.length - 1; i >= 1; i -= 1) messages.splice(related[i], 1);
  };
  for (const message of transcript.messages) pushMessage(message.role, message.text, message.model);
  const messageEntries = messages.map((message) => ({
    type: message.role,
    text: message.text,
    ...(message.model ? { model: message.model } : {}),
  }));
  absorbLive(messageEntries, session.live);
  messages.splice(0, messages.length, ...messageEntries
    .filter((entry) => entry.type === "user" || entry.type === "assistant" || entry.type === "error")
    .map((entry) => ({
      role: entry.type,
      text: entry.text,
      ...(entry.model ? { model: entry.model } : {}),
    })));
  const entries = (transcript.entries || []).map((entry) => ({ ...entry }));
  absorbLive(entries, session.live);
  const transcriptUsers = (transcript.entries || []).filter((entry) => entry.type === "user");
  const promptLanded = session.pendingPrompt
    && transcriptUsers.length > (Number(session.promptUsers) || 0)
    && sameUserPrompt(transcriptUsers[transcriptUsers.length - 1].text, session.pendingPrompt);
  if (promptLanded) {
    session.pendingPrompt = "";
    session.promptFailed = false;
    rememberChat(chatId, session.cwd);
  } else if (session.pendingPrompt) {
    const shownUsers = entries.filter((entry) => entry.type === "user");
    const shown = shownUsers.length > (Number(session.promptUsers) || 0)
      && sameUserPrompt(shownUsers[shownUsers.length - 1].text, session.pendingPrompt);
    if (!shown) entries.push({ type: "user", text: session.pendingPrompt });
  }
  absorbLiveSteps(entries, session.steps, session.turnStartedAt);
  const windowed = windowEntries(entries, turns);
  const ordered = orderTurnEntries(windowed.entries);
  const busy = running.has(chatId);
  let status = session.status;
  if (status === "idle" && transcript.status === "error") status = "failed";
  if (!busy && ordered.some((entry) => entry.type === "user" || entry.type === "assistant" || entry.type === "tool")) {
    const stopped = Boolean(session.cancelled);
    const lastAssistant = [...ordered].reverse().find((entry) => entry.type === "assistant");
    const endModel = lastAssistant?.model || session.model || "";
    ordered.push({
      type: "note",
      kind: stopped || status === "failed" ? "turn-fail" : "turn-end",
      text: stopped
        ? "已终止"
        : status === "failed"
          ? failNote(session.failReason || session.note)
          : (endModel ? `本轮已结束 · ${endModel}` : "本轮已结束"),
    });
  }
  const omitted = windowed.omitted;
  if (messages.length > HISTORY_LIMIT) messages.splice(0, messages.length - HISTORY_LIMIT);
  const tools = [...transcript.tools];
  if (session.tool && !tools.includes(session.tool)) tools.push(session.tool);
  const missingNote = provider === "qwen-code"
    ? (session.note || "等待发送首条消息（Qwen Code）")
    : "终端进度尚未同步";
  return {
    chatId,
    provider,
    cwd: session.cwd,
    name: session.name || "",
    preview: session.name ? "" : chatPreview(chatId),
    model: session.model,
    modelId: session.modelId || "",
    mode: session.mode || "",
    pendingPrompt: session.promptFailed ? session.pendingPrompt || "" : "",
    status,
    tool: session.tool,
    note: transcript.found ? session.note : missingNote,
    usage: session.usage,
    messages,
    entries: ordered,
    omitted,
    tools,
    steps: mergeSteps(transcript.steps || [], session.steps || []),
    terminalSync: transcript.found || provider === "qwen-code" ? "ok" : "missing",
    running: busy,
    pendingChoice: session.pendingChoice || null,
  };
}

function questionList(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value.questions || value.Questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions = [];
  for (const question of raw) {
    if (!question || typeof question !== "object") continue;
    const rawOptions = question.options || question.Options || [];
    if (!Array.isArray(rawOptions)) continue;
    const options = [];
    for (const option of rawOptions) {
      if (!option || typeof option !== "object") continue;
      const baseLabel = String(option.label || option.Label || "").trim();
      const desc = String(option.description || "").trim();
      const label = desc && baseLabel && !baseLabel.includes(desc) ? `${baseLabel} — ${desc}` : baseLabel;
      const id = String(option.id || option.Id || baseLabel).trim();
      if (!label || !id || id === "__other__") continue;
      options.push({ id, label });
    }
    if (!options.length) continue;
    const prompt = String(question.prompt || question.promptMarkdown || question.Prompt || question.question || "").trim();
    if (!prompt) continue;
    questions.push({
      id: String(question.id || question.Id || question.header || questions.length + 1),
      prompt,
      allowMultiple: Boolean(question.allowMultiple || question.allow_multiple || question.multiSelect),
      options,
    });
  }
  if (!questions.length) return null;
  const title = String(value.title || value.Title || raw[0]?.header || "需要你选择").trim() || "需要你选择";
  return { title, questions };
}

function findChoice(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 7) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findChoice(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const direct = questionList(value);
  if (direct) return direct;
  for (const child of Object.values(value)) {
    if (!child || typeof child !== "object") continue;
    const found = findChoice(child, depth + 1);
    if (found) return found;
  }
  return null;
}

function publishChoice(session, event, emit) {
  const choice = findChoice(event);
  if (!choice) return;
  const signature = choice.questions.map((question) => `${question.prompt}\n${question.options.map((option) => option.label).join("|")}`).join("\n");
  if (session.pendingChoice && session.pendingChoice.signature === signature) return;
  if (session.answeredChoices instanceof Set && session.answeredChoices.has(signature)) return;
  session.pendingChoice = { id: signature, signature, ...choice };
  emit({ type: "choice", choice: session.pendingChoice });
}

function activeSteerOf(session) {
  return typeof session?.activeSteer === "string" ? session.activeSteer : "";
}

function consumePendingChoice(session, explicitId) {
  if (!(session.answeredChoices instanceof Set)) session.answeredChoices = new Set();
  const id = explicitId || session.pendingChoice?.signature || "";
  if (id) session.answeredChoices.add(id);
  session.pendingChoice = null;
}

function cliScript() {
  return path.join(path.dirname(agentCmd()), "cursor-agent.ps1");
}

let sqliteMod = null;
try {
  sqliteMod = await import("node:sqlite");
} catch {
  sqliteMod = null;
}

async function loadDatabaseSync() {
  return sqliteMod?.DatabaseSync || null;
}

function getDatabaseSync() {
  return sqliteMod?.DatabaseSync || null;
}

const cursorStoreModelCache = new Map();

function storeDbStamp(dbPath) {
  if (!dbPath) return "";
  let main = "";
  let wal = "";
  try {
    const s = fs.statSync(dbPath);
    main = `${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
  try {
    const w = fs.statSync(`${dbPath}-wal`);
    wal = `${w.mtimeMs}:${w.size}`;
  } catch { /* wal optional */ }
  return `${main}|${wal}`;
}

function promptLookupKey(text) {
  return normalizeText(String(text || "").replace(/\n…（已截断）$/, "")).slice(0, 200);
}

function extractPoweredByModel(txt) {
  const match = String(txt || "").match(/You are an AI coding assistant,\s*powered by ([^\r\n"]+?)\.(?:\s|\\n|")/i);
  const name = match ? match[1].trim() : "";
  return name && !/^auto(?:\s+balance)?$/i.test(name) ? name : "";
}

const PROTO_GOAL_MARKER = Buffer.from("J\nCreateGoal", "utf8");

function extractProtobufRoutedModel(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < PROTO_GOAL_MARKER.length + 3) return "";
  const idx = buf.indexOf(PROTO_GOAL_MARKER);
  if (idx < 3) return "";
  const minPos = Math.max(0, idx - 82);
  for (let pos = idx - 3; pos >= minPos; pos -= 1) {
    if (buf[pos] !== 0x3a) continue;
    const len = buf[pos + 1];
    if (len < 2 || len > 78 || pos + 2 + len !== idx) continue;
    let printable = true;
    for (let k = pos + 2; k < idx; k += 1) {
      if (buf[k] < 0x20 || buf[k] > 0x7e) {
        printable = false;
        break;
      }
    }
    if (!printable) continue;
    const name = buf.subarray(pos + 2, idx).toString("utf8").trim();
    if (name && !/^auto(?:\s+balance)?$/i.test(name)) return name;
  }
  return "";
}

function stripAutoRoutedBanner(raw) {
  const source = String(raw || "");
  const match = source.match(/^\s*>\s*Auto routed to\s+([^\r\n]+?)(?:(?:\r?\n)+([\s\S]*)|$)/i);
  if (!match) return { routedModel: "", text: source };
  return {
    routedModel: match[1].trim(),
    text: typeof match[2] === "string" ? match[2] : "",
  };
}

function readCursorStoreModels(chatId, cwd) {
  const dbPath = findChatStoreDb(chatId, cwd);
  const stamp = storeDbStamp(dbPath);
  if (!dbPath || !stamp) {
    return { stamp: "", byPrompt: new Map(), orderedModels: [], latestModel: "", activeModel: "", rootBlobId: "" };
  }
  const cached = cursorStoreModelCache.get(chatId);
  if (cached && cached.stamp === stamp) return cached;
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) {
    return { stamp: "", byPrompt: new Map(), orderedModels: [], latestModel: "", activeModel: "", rootBlobId: "" };
  }
  const byPrompt = new Map();
  const turnEntries = [];
  let latestModel = "";
  let activeModel = "";
  let rootBlobId = "";
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 1500;");
    try {
      const metaRow = db.prepare("SELECT value FROM meta WHERE key = '0'").get();
      if (typeof metaRow?.value === "string" && metaRow.value) {
        const meta = JSON.parse(Buffer.from(metaRow.value, "hex").toString("utf8"));
        if (typeof meta?.latestRootBlobId === "string" && meta.latestRootBlobId) {
          rootBlobId = meta.latestRootBlobId;
          const rootRow = db.prepare("SELECT data FROM blobs WHERE id = ?").get(rootBlobId);
          if (rootRow?.data) {
            const rootBuf = Buffer.from(rootRow.data);
            const protoModel = extractProtobufRoutedModel(rootBuf);
            if (protoModel) {
              activeModel = protoModel;
            } else if (rootBuf.length >= 34 && rootBuf[0] === 0x0a && rootBuf[1] === 0x20) {
              const sysId = rootBuf.subarray(2, 34).toString("hex");
              const sysRow = db.prepare("SELECT substr(CAST(data AS TEXT), 1, 220) AS s FROM blobs WHERE id = ?").get(sysId);
              activeModel = extractPoweredByModel(sysRow?.s);
            }
          }
        }
      }
    } catch { /* optional meta lookup */ }
    const rows = db.prepare(`
      SELECT rowid, data
      FROM blobs
      WHERE substr(data, 1, 56) = CAST('{"role":"system","content":"You are an AI coding assista' AS BLOB)
         OR substr(data, 1, 47) = CAST('{"role":"user","content":[{"type":"text","text"' AS BLOB)
         OR (length(data) < 2048 AND instr(data, CAST('J' || char(10) || 'CreateGoal' AS BLOB)) > 0)
      ORDER BY rowid ASC
    `).all();
    let current = "";
    for (const row of rows) {
      if (!row?.data) continue;
      const buf = Buffer.from(row.data);
      if (buf[0] === 0x7b) {
        const txt = buf.toString("utf8");
        if (txt.startsWith('{"role":"system"')) {
          const name = extractPoweredByModel(txt.slice(0, 220));
          current = name || "";
          if (name) latestModel = name;
        } else if (txt.startsWith('{"role":"user"')) {
          let key = "";
          try {
            const parsed = JSON.parse(txt);
            const userVisible = visibleText(textFromContent(parsed?.content), "user");
            key = promptLookupKey(userVisible);
          } catch { /* skip malformed blob */ }
          turnEntries.push({ key, model: current });
        }
      } else {
        const routed = extractProtobufRoutedModel(buf);
        if (routed) {
          latestModel = routed;
          if (turnEntries.length > 0 && !turnEntries[turnEntries.length - 1].model) {
            turnEntries[turnEntries.length - 1].model = routed;
          }
        }
      }
    }
    for (const item of turnEntries) {
      if (item.key && item.model) {
        if (!byPrompt.has(item.key)) byPrompt.set(item.key, []);
        byPrompt.get(item.key).push(item.model);
      }
    }
    if (activeModel) latestModel = activeModel;
  } catch {
    /* ignore locked or unreadable store.db */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  const orderedModels = turnEntries.map((item) => item.model || "");
  const entry = { stamp, byPrompt, orderedModels, latestModel, activeModel, rootBlobId };
  cursorStoreModelCache.set(chatId, entry);
  return entry;
}

function formatResolvedModel(provider, rawModel, concreteModel) {
  const p = cleanProvider(provider);
  const raw = String(rawModel || "").trim();
  const concrete = String(concreteModel || "").trim();
  if (p === "qwen-code") {
    if (/^auto$/i.test(raw)) {
      if (concrete && !/^auto\b/i.test(concrete)) return `auto → ${concrete}`;
      return "auto（百炼云端路由）";
    }
    return raw || concrete;
  }
  if (/^auto\b/i.test(raw)) {
    if (concrete && !/^auto\b/i.test(concrete)) {
      return raw.includes("→") ? raw : `${raw} → ${concrete}`;
    }
    return raw;
  }
  if (raw) return raw;
  return concrete;
}

function recordTurnModel(session, promptText, modelName) {
  const cleanModel = String(modelName || "").trim();
  if (!session || !cleanModel) return;
  if (!Array.isArray(session.turnModels)) session.turnModels = [];
  const key = promptLookupKey(promptText);
  const last = session.turnModels[session.turnModels.length - 1];
  if (last && last.prompt === key && session.turnStartedAt) {
    last.model = cleanModel;
  } else {
    session.turnModels.push({ prompt: key, model: cleanModel });
    if (session.turnModels.length > 120) session.turnModels.splice(0, session.turnModels.length - 120);
  }
}

function cursorChatsRoot() {
  const cfg = process.env.CURSOR_CONFIG_DIR;
  if (cfg && cfg.trim()) return path.join(cfg.trim(), "chats");
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.trim()) return path.join(xdg.trim(), "cursor", "chats");
  return path.join(homeDir(), ".cursor", "chats");
}

function findChatStoreDb(chatId, cwd) {
  if (!chatIdPattern.test(chatId || "")) return "";
  const base = cursorChatsRoot();
  if (cwd) {
    const hash = crypto.createHash("md5").update(path.resolve(cwd)).digest("hex");
    const direct = path.join(base, hash, chatId, "store.db");
    if (fs.existsSync(direct)) return direct;
  }
  try {
    for (const dir of fs.readdirSync(base)) {
      const candidate = path.join(base, dir, chatId, "store.db");
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    /* ignore missing chats dir */
  }
  return "";
}

async function syncChatStoreMode(chatId, cwd, mode, force) {
  if (!chatId || (!force && running.has(chatId))) return;
  const picked = cleanMode(mode);
  if (!picked) return;
  const storeMode = picked === "ask" ? "search" : picked === "plan" ? "plan" : "default";
  const dbPath = findChatStoreDb(chatId, cwd);
  if (!dbPath) return;
  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) return;
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 3000;");
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get("0");
    if (!row || typeof row.value !== "string" || !row.value) return;
    const meta = JSON.parse(Buffer.from(row.value, "hex").toString("utf8"));
    if (!meta || typeof meta !== "object" || meta.mode === storeMode) return;
    meta.mode = storeMode;
    const nextHex = Buffer.from(JSON.stringify(meta), "utf8").toString("hex");
    db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(nextHex, "0");
  } catch {
    /* best effort sync with Cursor CLI sqlite metadata */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function cleanMode(value) {
  const mode = String(value || "").trim().toLowerCase();
  return mode === "agent" || mode === "plan" || mode === "ask" ? mode : "";
}

function cleanModelId(value) {
  const id = String(value || "").trim();
  if (!id || id.length > 120 || !/^[A-Za-z0-9._:[\]=,+-]+$/.test(id)) return "";
  return id;
}

function cliArgs(chatId, prompt, modelId, mode) {
  const picked = cleanMode(mode);
  const flagged = picked === "plan" || picked === "ask" ? picked : "";
  return [
    "-p",
    "--resume",
    chatId,
    "--force",
    "--trust",
    "--output-format",
    "stream-json",
    "--stream-partial-output",
    ...(modelId ? ["--model", modelId] : []),
    ...(flagged ? ["--mode", flagged] : []),
    ...(prompt.startsWith("-") ? ["--"] : []),
    prompt,
  ];
}

function qwenCliArgs(session, modelId, mode) {
  const qwen = configuredQwen();
  const picked = cleanMode(mode);
  const approval = picked === "plan" || picked === "ask" ? "plan" : "yolo";
  const chosenModel = cleanModelId(modelId) || (qwen.apiKey ? (qwen.defaultModel || DEFAULT_QWEN_MODEL) : "");
  const args = [
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--approval-mode",
    approval,
  ];
  if (qwen.apiKey) args.push("--auth-type", "openai");
  if (chosenModel) args.push("--model", chosenModel);
  if (session.nativeSessionId) args.push("--resume", session.nativeSessionId);
  if (picked === "ask") {
    args.push("--append-system-prompt", "当前为 Ask 只读问答模式：请只回答问题、阅读或分析代码，不要修改文件或执行有副作用的命令。");
  }
  return args;
}

function resolveCmdJsEntry(cmdFile) {
  try {
    const content = fs.readFileSync(cmdFile, "utf8");
    const match = content.match(/%~dp0\\([^\r\n"]+?\.m?js)"/i) || content.match(/%dp0%\\([^\r\n"]+?\.m?js)"/i);
    if (match && match[1]) {
      const target = path.resolve(path.dirname(cmdFile), match[1]);
      if (fs.existsSync(target)) return target;
    }
  } catch { /* fallback to cmd.exe */ }
  return "";
}

function runQwenCli(session, cwd, prompt, modelId, mode) {
  const bin = findQwenBin();
  if (!bin) {
    throw new Error("未检测到 qwen 命令，请先执行 npm install -g @qwen-code/qwen-code 安装 Qwen Code CLI（或设置 QWEN_CODE_BIN）。");
  }
  syncQwenSettingsForTurn(modelId);
  const args = qwenCliArgs(session, modelId, mode);
  const options = {
    cwd: cwd || root,
    env: qwenEnv(modelId),
    stdio: ["pipe", "pipe", "pipe"],
  };
  let child;
  if (/\.(m?js)$/i.test(bin)) {
    if (process.platform === "win32") options.windowsHide = true;
    child = spawn(process.execPath, [bin, ...args], options);
  } else if (process.platform === "win32") {
    options.windowsHide = true;
    if (/\.(cmd|bat)$/i.test(bin)) {
      const jsEntry = resolveCmdJsEntry(bin);
      if (jsEntry) {
        child = spawn(process.execPath, [jsEntry, ...args], options);
      } else {
        child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", bin, ...args], options);
      }
    } else {
      child = spawn(bin, args, options);
    }
  } else {
    child = spawn(bin, args, options);
  }
  if (child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(String(prompt || ""), "utf8");
  }
  return child;
}

function runCli(chatId, cwd, prompt, modelId, mode) {
  const session = sessionOf(chatId);
  if (cleanProvider(session.provider) === "qwen-code") {
    return runQwenCli(session, cwd, prompt, modelId, mode);
  }
  const args = cliArgs(chatId, prompt, modelId, mode);
  const options = {
    cwd: cwd || root,
    env: cliEnv(),
  };
  if (process.platform === "win32") {
    options.windowsHide = true;
    return spawn(
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", cliScript(), ...args],
      options,
    );
  }
  return spawn(linuxAgentBin(), args, options);
}

function capRaw(value) {
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text.length > RAW_CHARS) return `${text.slice(0, RAW_CHARS)}\n…（已截断）`;
  return text;
}

function pushStep(list, step) {
  list.push(step);
  if (list.length > STEP_LIMIT) list.shift();
}

function stepCallId(event, name) {
  const raw = event.call_id || event.tool_call_id || event.id || "";
  const clean = String(raw).replace(/[\r\n\t]+/g, " ").trim();
  return clean || String(name || "工具");
}

function sameToolStub(entry, step) {
  if (!entry || !step) return false;
  if (entry.kind && step.kind && entry.kind !== step.kind) return false;
  const left = entry.detail || entry.title || "";
  const right = step.detail || step.title || "";
  return Boolean(left) && left === right;
}

function absorbLiveSteps(entries, steps, turnStartedAt) {
  for (const step of steps || []) {
    if (step.kind === "thinking" || step.kind === "result") continue;
    if (!step.title && !step.label) continue;
    if (entries.some((entry) => entry.id === step.id)) continue;
    const stubAt = entries.findIndex((entry) => entry.type === "tool" && entry.source === "transcript" && entry.durationMs == null && sameToolStub(entry, step));
    const current = !turnStartedAt || (step.startedAt || 0) >= turnStartedAt;
    if (stubAt >= 0) {
      entries[stubAt] = { ...step, type: "tool" };
      continue;
    }
    if (current || step.status === "done" || step.status === "error") entries.push({ ...step, type: "tool" });
  }
}

function mergeSteps(fromFile, live) {
  const merged = [...(fromFile || [])];
  for (const step of live || []) {
    const same = merged.findIndex((item) => item.id === step.id);
    if (same >= 0) {
      merged[same] = step;
      continue;
    }
    const stub = merged.findIndex((item) => item.source === "transcript" && item.durationMs == null && sameToolStub(item, step));
    if (stub >= 0) merged[stub] = step;
    else merged.push(step);
  }
  return merged.slice(-STEP_LIMIT);
}

function liveToolNode(event) {
  const call = event.tool_call || event.toolCall || {};
  const key = Object.keys(call).find((name) => call[name] && typeof call[name] === "object");
  return key ? call[key] : {};
}

function liveToolInput(event) {
  const node = liveToolNode(event);
  const args = { ...(node.args || node.input || event.input || event.args || {}) };
  if (node.description && !args.description) args.description = node.description;
  if (args.workingDirectory && !args.working_directory) args.working_directory = args.workingDirectory;
  return args;
}

function liveToolResult(event) {
  const node = liveToolNode(event);
  return node.result || event.result || null;
}

function toolLabel(event) {
  const direct = event.name || event.tool_name || event.toolName;
  if (direct) return String(direct);
  const call = event.tool_call || event.toolCall;
  if (call && typeof call === "object") {
    const key = Object.keys(call).find((name) => call[name] && typeof call[name] === "object");
    if (key) return key.replace(/ToolCall$/, "");
  }
  return "工具";
}

function normalizeText(text) {
  return String(text || "").replace(/\r\n/g, "\n").trim();
}

function sameReply(leftText, rightText) {
  const left = normalizeText(leftText);
  const right = normalizeText(rightText);
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left) || left.endsWith(`\n${right}`) || right.endsWith(`\n${left}`);
}

function appendAssistant(session, piece, fresh, isDelta = false) {
  const chunk = String(piece || "");
  const model = session.turnResolvedModel || session.model || "";
  if (isDelta) {
    if (!chunk) {
      const last = session.live[session.live.length - 1];
      return last?.role === "assistant" ? last.text : "";
    }
    const last = session.live[session.live.length - 1];
    if (!fresh && last?.role === "assistant") {
      last.text += chunk;
      if (model) last.model = model;
      return last.text;
    }
    if (!chunk.trim()) return "";
    session.live.push({ role: "assistant", text: chunk, ...(model ? { model } : {}) });
    return chunk;
  }
  if (!chunk.trim()) {
    const last = session.live[session.live.length - 1];
    return last?.role === "assistant" ? last.text : "";
  }
  const last = session.live[session.live.length - 1];
  if (!fresh && last?.role === "assistant") {
    if (chunk.startsWith(last.text) || normalizeText(chunk) === normalizeText(last.text)) last.text = chunk.trim();
    else if (!last.text.startsWith(chunk)) last.text += chunk;
    if (model) last.model = model;
    return last.text;
  }
  session.live.push({ role: "assistant", text: chunk.trim(), ...(model ? { model } : {}) });
  return chunk.trim();
}

function scrubJsonNoise(message) {
  const text = String(message || "").trim();
  if (!text) return "";
  if (/Unterminated string in JSON|Unexpected end of JSON|Unexpected token|Bad control character in string literal/.test(text) && text.length < 240) {
    return "";
  }
  return text;
}

function normalizeJsonNewlines(raw) {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escape) {
        escape = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        out += ch;
        continue;
      }
      if (ch === "\"") {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\r") {
        if (raw[i + 1] === "\n") i += 1;
        out += "\\n";
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === "\"") inString = true;
    out += ch;
  }
  return out;
}

function pullJsonValues(buffer) {
  const values = [];
  let valueStart = -1;
  let inString = false;
  let escape = false;
  let depth = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const ch = buffer[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (valueStart < 0) {
      if (ch === "{" || ch === "[") {
        valueStart = i;
        depth = 1;
      }
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        try {
          values.push(JSON.parse(normalizeJsonNewlines(buffer.slice(valueStart, i + 1))));
        } catch {
          // Skip one broken value and keep reading the rest of the stream.
        }
        valueStart = -1;
      }
    }
  }
  return { values, rest: valueStart < 0 ? "" : buffer.slice(valueStart) };
}

function closeOpenThinking(session, emit, endMs) {
  const open = [...session.steps].reverse().find((step) => step.id === "thinking-open");
  if (!open) return;
  const end = endMs || Date.now();
  open.durationMs = Math.max(0, end - open.startedAt);
  open.status = "done";
  open.id = `thinking-${end}`;
  open.raw = capRaw({ type: "thinking", subtype: "completed", durationMs: open.durationMs });
  emit({ type: "step", step: open });
}

function openThinkingStep(session, emit, startMs, text) {
  let open = [...session.steps].reverse().find((step) => step.id === "thinking-open");
  if (!open) {
    open = {
      id: "thinking-open",
      kind: "thinking",
      label: "思考",
      name: "思考",
      title: "思考",
      status: "running",
      startedAt: startMs || Date.now(),
      durationMs: null,
      source: "live",
      scroll: "",
      raw: "",
    };
    pushStep(session.steps, open);
    emit({ type: "step", step: open });
  }
  if (text) open.scroll = clip(`${open.scroll || ""}${text}`, 12000);
  emit({ type: "thinking", text: text || "" });
}

function refreshLiveTurnModel(session, candidateModel, emit, allowFallbackStore = false) {
  const provider = cleanProvider(session.provider);
  const candidate = String(candidateModel || "").trim();
  if (candidate) {
    if (!session.turnRawModel || /^auto\b/i.test(session.turnRawModel)) {
      if (!/^auto\b/i.test(candidate)) session.turnConcreteModel = candidate;
      else session.turnRawModel = candidate;
    }
    if (!session.turnRawModel) session.turnRawModel = candidate;
  }
  if (provider === "cursor" && (!session.turnRawModel || /^auto\b/i.test(session.turnRawModel)) && !session.turnConcreteModel) {
    const storeInfo = readCursorStoreModels(session.chatId, session.cwd);
    const rootAdvanced = Boolean(storeInfo.rootBlobId && storeInfo.rootBlobId !== session.prevRootBlobId);
    if (rootAdvanced || allowFallbackStore) {
      const found = storeInfo.activeModel || storeInfo.latestModel;
      if (found) session.turnConcreteModel = found;
    }
  }
  const rawBase = session.turnRawModel || (provider === "qwen-code"
    ? (session.modelId || configuredQwen().defaultModel || DEFAULT_QWEN_MODEL)
    : (session.modelId || ""));
  const resolved = formatResolvedModel(provider, rawBase, session.turnConcreteModel);
  if (!resolved) return session.turnResolvedModel || session.model || "";
  const changed = resolved !== session.turnResolvedModel || resolved !== session.model;
  session.turnResolvedModel = resolved;
  session.model = resolved;
  for (let i = session.live.length - 1; i >= 0; i -= 1) {
    if (session.live[i].role === "user") break;
    if (session.live[i].role === "assistant") session.live[i].model = resolved;
  }
  if (session.currentTurnPrompt) recordTurnModel(session, session.currentTurnPrompt, resolved);
  if (changed && emit) emit({ type: "model", model: resolved });
  return resolved;
}

function handleStreamLine(session, line, emit) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (cleanProvider(session.provider) === "qwen-code" && typeof event.session_id === "string" && event.session_id.trim()) {
    const sid = event.session_id.trim();
    if (session.nativeSessionId !== sid) {
      session.nativeSessionId = sid;
      rememberChat(session.chatId, session.cwd);
    }
  }
  if (event.type === "system" && (event.subtype === "init" || event.subtype === "session_start")) {
    refreshLiveTurnModel(session, event.model, emit, false);
    return;
  }
  if (event.type === "stream_event") {
    const inner = event.event || {};
    if (inner.type === "message_start" && inner.message?.model) {
      refreshLiveTurnModel(session, inner.message.model, emit, false);
      return;
    }
    if (inner.type === "content_block_delta" && inner.delta) {
      if (inner.delta.type === "thinking_delta") {
        if (!session.turnConcreteModel) refreshLiveTurnModel(session, "", emit, false);
        openThinkingStep(session, emit, Date.now(), inner.delta.thinking || "");
        return;
      }
      if (inner.delta.type === "text_delta" && inner.delta.text) {
        closeOpenThinking(session, emit);
        const activeModel = refreshLiveTurnModel(session, "", emit, false);
        const last = session.live[session.live.length - 1];
        const fresh = session.assistantBreak || last?.role !== "assistant";
        const text = appendAssistant(session, inner.delta.text, fresh, true);
        if (text) {
          session.assistantBreak = false;
          session.streamedAssistant = true;
          emit({ type: "assistant", text, fresh, ...(activeModel ? { model: activeModel } : {}) });
        }
        return;
      }
    }
    if (inner.type === "message_stop") {
      closeOpenThinking(session, emit);
    }
    return;
  }
  if (event.type === "thinking") {
    if (!session.turnConcreteModel) refreshLiveTurnModel(session, "", emit, false);
    if (event.subtype === "completed") {
      closeOpenThinking(session, emit, event.timestamp_ms || Date.now());
    } else {
      openThinkingStep(session, emit, event.timestamp_ms || Date.now(), event.text || "");
    }
    return;
  }
  if (event.type === "interaction_query") {
    if (event.subtype === "request") publishChoice(session, event, emit);
    return;
  }
  if (event.type === "assistant") {
    const rawPiece = textFromContent(event.message?.content) || event.text || "";
    const stripped = cleanProvider(session.provider) === "cursor"
      ? stripAutoRoutedBanner(rawPiece)
      : { routedModel: "", text: rawPiece };
    const activeModel = refreshLiveTurnModel(
      session,
      stripped.routedModel || event.message?.model || event.model || "",
      emit,
      false,
    );
    const contentList = Array.isArray(event.message?.content) ? event.message.content : [];
    for (const part of contentList) {
      if (part && part.type === "thinking" && part.thinking) {
        openThinkingStep(session, emit, Date.now(), part.thinking);
        closeOpenThinking(session, emit);
      }
    }
    const piece = stripped.text;
    if (piece) {
      closeOpenThinking(session, emit);
      const last = session.live[session.live.length - 1];
      const fresh = !session.streamedAssistant && (session.assistantBreak || last?.role !== "assistant");
      const text = appendAssistant(session, piece, fresh, false);
      if (text) {
        session.assistantBreak = false;
        session.streamedAssistant = false;
        emit({ type: "assistant", text, fresh, ...(activeModel ? { model: activeModel } : {}) });
      }
    }
    for (const part of contentList) {
      if (!part || (part.type !== "tool_use" && part.type !== "tool_call")) continue;
      const name = String(part.name || part.toolName || "工具");
      const callId = stepCallId(part, name);
      if (cleanProvider(session.provider) === "qwen-code") {
        session.assistantBreak = true;
        session.streamedAssistant = false;
        if (!session.steps.some((item) => item.id === callId)) {
          const input = part.input || part.args || {};
          const summary = summarizeTool(name, input);
          const step = {
            id: callId,
            type: "tool",
            ...summary,
            name,
            status: "running",
            startedAt: Date.now(),
            durationMs: null,
            source: "live",
            scroll: toolScroll(input),
            raw: capRaw({ name, input: slimInput(input) }),
          };
          pushStep(session.steps, step);
          emit({ type: "step", step });
          publishChoice(session, part, emit);
        }
      }
      session.tool = name;
      emit({ type: "tool", name });
    }
    return;
  }
  if (event.type === "user" && Array.isArray(event.message?.content)) {
    for (const part of event.message.content) {
      if (!part || part.type !== "tool_result") continue;
      const callId = String(part.tool_use_id || part.id || "").trim();
      const runningSteps = session.steps.filter((item) => item.status === "running");
      const step = (callId ? session.steps.find((item) => item.id === callId) : null)
        || (runningSteps.length === 1 ? runningSteps[0] : null);
      const rawOut = typeof part.content === "string"
        ? part.content
        : Array.isArray(part.content)
          ? part.content.map((c) => (typeof c === "string" ? c : c?.text || "")).join("\n")
          : "";
      const resultObj = part.is_error ? { error: { output: rawOut } } : { output: rawOut };
      if (step) {
        const prevInput = (() => {
          try { return JSON.parse(step.raw)?.input || {}; } catch { return {}; }
        })();
        const end = Date.now();
        step.durationMs = Math.max(0, end - (step.startedAt || end));
        step.status = part.is_error ? "error" : "done";
        step.scroll = toolScroll(prevInput, resultObj);
        step.raw = capRaw({ name: step.name, input: slimInput(prevInput), result: slimResult(resultObj) });
        emit({ type: "step", step });
      }
      session.tool = "";
      emit({ type: "tool", name: step?.name || "工具", done: true });
    }
    return;
  }
  if (event.type === "tool_call" || event.type === "tool_use") {
    if (event.subtype !== "completed") session.assistantBreak = true;
    const name = toolLabel(event);
    const input = liveToolInput(event);
    const result = event.subtype === "completed" ? liveToolResult(event) : null;
    const summary = summarizeTool(name, input);
    const id = stepCallId(event, name);
    if (event.subtype === "completed") {
      const runningNamed = session.steps.filter((item) => item.status === "running" && item.name === name);
      const step = session.steps.find((item) => item.id === id)
        || (runningNamed.length === 1 ? runningNamed[0] : null);
      const end = event.timestamp_ms || Date.now();
      if (step) {
        Object.assign(step, summary, { name, type: "tool" });
        step.durationMs = Math.max(0, end - (step.startedAt || end));
        const out = unwrapToolResult(result);
        if (out && typeof out === "object" && out.exitCode != null) {
          step.stat = [step.stat, `exit ${out.exitCode}`].filter(Boolean).join(" · ");
          if (Number(out.exitCode) !== 0) step.status = "error";
          else step.status = "done";
        } else {
          step.status = "done";
        }
        step.scroll = toolScroll(input, result);
        step.raw = capRaw({ name, input: slimInput(input), result: slimResult(result) });
        emit({ type: "step", step });
      }
      session.tool = "";
    } else {
      const step = {
        id,
        type: "tool",
        ...summary,
        name,
        status: "running",
        startedAt: event.timestamp_ms || Date.now(),
        durationMs: null,
        source: "live",
        scroll: toolScroll(input),
        raw: capRaw({ name, input: slimInput(input) }),
      };
      pushStep(session.steps, step);
      session.tool = name;
      emit({ type: "step", step });
      publishChoice(session, event, emit);
    }
    emit({ type: "tool", name: session.tool || name, done: event.subtype === "completed" });
    return;
  }
  if (event.type === "result") {
    closeOpenThinking(session, emit);
    const finalModel = refreshLiveTurnModel(session, event.model || "", emit, true);
    addUsage(session.usage, event.usage);
    const resultStr = typeof event.result === "string" ? event.result.trim() : "";
    const apiErrorInResult = /^\[API Error:/i.test(resultStr);
    const failed = event.is_error === true || event.subtype === "error" || apiErrorInResult;
    if (!failed && resultStr) {
      const last = session.live[session.live.length - 1];
      if (!last || last.role !== "assistant") {
        const text = appendAssistant(session, resultStr, true, false);
        if (text) emit({ type: "assistant", text, fresh: true, ...(finalModel ? { model: finalModel } : {}) });
      }
    }
    session.status = failed ? "failed" : "idle";
    session.tool = "";
    session.streamedAssistant = false;
    const rawFailure = failureText(event.result) || failureText(event.error) || failureText(event.message);
    const message = failed ? clip(redactSecret(scrubJsonNoise(rawFailure)) || "没有返回具体原因", 1500) : "";
    if (failed) {
      session.failReason = message;
      session.note = message.split("\n")[0].slice(0, 180);
      session.promptFailed = true;
    } else {
      session.failReason = "";
      session.note = "";
      session.promptFailed = false;
    }
    rememberChat(session.chatId, session.cwd);
    const resultStep = {
      id: `result-${Date.now()}`,
      kind: "result",
      label: "本轮",
      title: failed ? "失败" : (finalModel ? `结束 · ${finalModel}` : "结束"),
      name: failed ? "本轮失败" : (finalModel ? `本轮结束 · ${finalModel}` : "本轮结束"),
      status: failed ? "error" : "done",
      durationMs: Number(event.duration_ms) || null,
      source: "live",
      raw: capRaw({
        subtype: event.subtype,
        model: finalModel || undefined,
        duration_ms: event.duration_ms,
        duration_api_ms: event.duration_api_ms,
        is_error: event.is_error,
        result: message || undefined,
        usage: event.usage || null,
      }),
    };
    pushStep(session.steps, resultStep);
    emit({ type: "step", step: resultStep });
    emit({ type: "usage", usage: session.usage, turn: event.usage || null });
    session.turnResult = { ok: !failed, message };
  }
}

function startTurn(chatId, cwd, text, res, modelId, mode) {
  const session = sessionOf(chatId);
  session.cwd = cwd || session.cwd;
  if (typeof modelId === "string") session.modelId = cleanModelId(modelId);
  if (typeof mode === "string") session.mode = cleanMode(mode);
  session.pendingPrompt = text;
  session.promptFailed = false;
  session.promptUsers = (parseTranscript(chatId).entries || []).filter((entry) => entry.type === "user").length;
  session.status = "running";
  session.turnStartedAt = Date.now();
  session.cancelled = false;
  session.assistantBreak = false;
  session.note = "";
  session.failReason = "";
  consumePendingChoice(session);
  if (text.startsWith("我的选择：")) {
    /* keep answeredChoices so a resumed follow-up will not re-surface the same question */
  } else {
    session.answeredChoices = new Set();
  }
  session.steers = [];
  session.turnResult = null;
  if (!session.name && !chatPreview(chatId)) session.name = titleFromText(text);
  session.live.push({ role: "user", text });
  rememberChat(chatId, session.cwd);
  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
  });
  let acceptFollowups = true;
  const emit = (event) => {
    try {
      const line = JSON.stringify(event).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
      res.write(`${line}\n`);
    } catch {
      acceptFollowups = false;
    }
  };
  turnEmit.set(chatId, emit);
  session.acceptFollowups = () => acceptFollowups && !finished;
  emit({ type: "status", status: "running" });
  emit({ type: "user", text });
  let finished = false;
  running.set(chatId, { cancelled: false, pid: null });
  session.activeSteer = "";
  const finish = (ok, message) => {
    if (finished) return;
    if (session.activeSteer) {
      emit({ type: "steer-done", text: session.activeSteer });
      session.activeSteer = "";
    }
    if (!session.cancelled && acceptFollowups) {
      const next = Array.isArray(session.steers) ? session.steers.shift() : "";
      if (next) {
        session.activeSteer = next;
        consumePendingChoice(session);
        session.status = "running";
        session.tool = "";
        session.assistantBreak = true;
        session.turnResult = null;
        running.set(chatId, { cancelled: false, pid: null });
        launch(next).catch((error) => finish(false, error instanceof Error ? error.message : String(error)));
        return;
      }
    }
    finished = true;
    acceptFollowups = false;
    session.acceptFollowups = () => false;
    running.delete(chatId);
    turnEmit.delete(chatId);
    session.steers = [];
    session.activeSteer = "";
    if (session.status === "running") session.status = ok ? "idle" : "failed";
    session.tool = "";
    if (session.cancelled) session.status = "idle";
    if (!session.cancelled && ok) {
      session.failReason = "";
      session.note = "";
      if (session.promptFailed) {
        session.promptFailed = false;
        rememberChat(chatId, session.cwd);
      }
    } else if (!session.cancelled && !ok) {
      const rawReason = scrubJsonNoise(failureText(message) || session.failReason || (session.turnResult && session.turnResult.message));
      const reason = clip(redactSecret(rawReason) || "没有返回具体原因", 1500);
      session.failReason = reason;
      session.note = reason.split("\n")[0].slice(0, 180);
      if (!session.turnResult) session.turnResult = { ok: false, message: reason };
      else if (!session.turnResult.ok) session.turnResult.message = reason;
      session.promptFailed = true;
      rememberChat(chatId, session.cwd);
    }
    emit({ type: "status", status: session.status });
    if (session.cancelled) emit({ type: "done", ok: false, cancelled: true, message: "已终止" });
    else emit({
      type: "done",
      ok: session.turnResult ? session.turnResult.ok !== false && ok : ok,
      message: session.turnResult && session.turnResult.ok === false ? (session.turnResult.message || session.failReason || "") : (!ok ? session.failReason || "" : ""),
    });
    res.end();
  };
  let retriedMissingResume = false;
  const launch = async (prompt) => {
    session.currentTurnPrompt = prompt;
    session.turnRawModel = "";
    session.turnConcreteModel = "";
    session.turnResolvedModel = "";
    if (cleanProvider(session.provider) === "cursor") {
      await syncChatStoreMode(chatId, session.cwd, session.mode, true);
      session.prevRootBlobId = readCursorStoreModels(chatId, session.cwd).rootBlobId || "";
    } else {
      session.prevRootBlobId = "";
    }
    if (finished) return;
    if (session.cancelled) {
      finish(false, "已终止");
      return;
    }
    const hadResumeId = Boolean(session.nativeSessionId);
    const child = runCli(chatId, session.cwd, prompt, session.modelId, session.mode);
    running.set(chatId, child);
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let errorText = "";
    const takeStdout = (chunk, end) => {
      buffer += end ? decoder.end(chunk) : decoder.write(chunk);
      const pulled = pullJsonValues(buffer);
      buffer = pulled.rest;
      for (const event of pulled.values) handleStreamLine(session, JSON.stringify(event), emit);
    };
    child.stdout.on("data", (chunk) => {
      takeStdout(chunk, false);
    });
    child.stderr.on("data", (chunk) => {
      errorText += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      if (running.get(chatId) !== child) return;
      try {
        takeStdout(undefined, true);
      } catch {
        /* 收尾输出失败也要继续把插入的消息发出去 */
      }
      if (child.cancelled || session.cancelled) {
        session.status = "idle";
        session.note = "已终止";
        session.steers = [];
        finish(false, "已终止");
        return;
      }
      const combinedErr = `${errorText}\n${session.turnResult?.message || ""}`;
      if (
        cleanProvider(session.provider) === "qwen-code"
        && hadResumeId
        && !retriedMissingResume
        && /No saved session found/i.test(combinedErr)
      ) {
        retriedMissingResume = true;
        session.nativeSessionId = "";
        session.status = "running";
        session.turnResult = null;
        session.failReason = "";
        session.note = "";
        rememberChat(chatId, session.cwd);
        launch(prompt).catch((error) => finish(false, error instanceof Error ? error.message : String(error)));
        return;
      }
      if (session.turnResult && session.turnResult.ok === false && (!session.turnResult.message || session.turnResult.message === "没有返回具体原因")) {
        const extra = redactSecret(scrubJsonNoise(errorText.trim()));
        if (extra) session.turnResult.message = clip(extra, 1500);
      }
      if (code && session.status !== "failed" && session.status !== "idle" && !(session.steers && session.steers.length)) {
        finish(false, redactSecret(scrubJsonNoise(errorText.trim())) || `CLI 退出码 ${code}`);
        return;
      }
      finish(session.status !== "failed", session.turnResult && session.turnResult.ok === false ? session.turnResult.message || "" : "");
    });
    child.on("error", (error) => {
      if (running.get(chatId) !== child && running.get(chatId)) return;
      finish(false, redactSecret(error.message));
    });
  };
  launch(text).catch((error) => finish(false, error instanceof Error ? error.message : String(error)));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://127.0.0.1:${uiPort}`);
    if (authRequired && req.method === "GET" && url.pathname === "/api/auth/status") {
      sendJson(res, 200, { configured: Boolean(loadAuth()) });
      return;
    }
    if (authRequired && req.method === "POST" && url.pathname === "/api/auth/setup") {
      if (loadAuth()) {
        discardBody(req);
        sendJson(res, 409, { ok: false, message: "密码已经设置。" });
        return;
      }
      const body = await readBody(req);
      const password = typeof body.password === "string" ? body.password : "";
      const confirm = typeof body.confirm === "string" ? body.confirm : "";
      if (password.length < minPasswordLength) {
        sendJson(res, 400, { ok: false, message: "密码至少 4 位。" });
        return;
      }
      if (password !== confirm) {
        sendJson(res, 400, { ok: false, message: "两次输入不一致。" });
        return;
      }
      saveAuth(password);
      noteLoginSuccess(clientIp(req));
      setSession(res);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (authRequired && req.method === "POST" && url.pathname === "/api/auth/login") {
      const ip = clientIp(req);
      if (loginBlocked(ip)) {
        discardBody(req);
        sendJson(res, 429, { ok: false, message: "尝试次数过多，请稍后再试。" });
        return;
      }
      if (!loadAuth()) {
        discardBody(req);
        sendJson(res, 409, { ok: false, message: "请先设置密码。" });
        return;
      }
      const body = await readBody(req);
      const password = typeof body.password === "string" ? body.password : "";
      if (!passwordMatches(password)) {
        noteLoginFailure(ip);
        sendJson(res, 401, { ok: false, message: "密码不正确。" });
        return;
      }
      noteLoginSuccess(ip);
      setSession(res);
      sendJson(res, 200, { ok: true });
      return;
    }
    const loopbackOpen = isLoopback(req) && (
      (req.method === "GET" && url.pathname === "/api/state") ||
      (req.method === "POST" && url.pathname === "/api/attach")
    );
    if (authRequired && !loopbackOpen && !hasSession(req)) {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/login.html")) {
        sendHtml(res, "login.html");
        return;
      }
      discardBody(req);
      sendJson(res, 401, { ok: false, message: "需要登录。" });
      return;
    }
    const publicFile = {
      "/render-md.js": "text/javascript; charset=utf-8",
      "/mermaid.min.js": "text/javascript; charset=utf-8",
    }[url.pathname];
    if (req.method === "GET" && publicFile) {
      const file = path.join(publicDir, path.basename(url.pathname));
      res.writeHead(200, { "content-type": publicFile, "cache-control": "no-cache" });
      res.end(fs.readFileSync(file));
      return;
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      sendHtml(res, "index.html");
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/models") {
      const provider = cleanProvider(url.searchParams.get("provider"));
      if (provider === "qwen-code") {
        sendJson(res, 200, { ok: true, provider, models: listQwenModels() });
        return;
      }
      try {
        const models = await listModels();
        sendJson(res, 200, { ok: true, provider: "cursor", models });
      } catch (error) {
        sendJson(res, 500, { ok: false, provider: "cursor", message: error instanceof Error ? error.message : String(error), models: [] });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/model") {
      const body = await readBody(req);
      if (typeof body.defaultProvider === "string") {
        const state = loadState();
        saveState({ activeChatId: state.activeChatId, defaultProvider: cleanProvider(body.defaultProvider), chats: state.chats });
        if (!body.chatId) {
          sendJson(res, 200, { ok: true, defaultProvider: cleanProvider(body.defaultProvider) });
          return;
        }
      }
      if (!chatIdPattern.test(body.chatId || "")) {
        sendJson(res, 400, { ok: false, message: "需要 chatId。" });
        return;
      }
      const known = loadState().chats.find((item) => item.chatId === body.chatId);
      if (!known) {
        sendJson(res, 404, { ok: false, message: "没有这条会话。" });
        return;
      }
      const session = sessionOf(body.chatId);
      session.cwd = session.cwd || known.cwd || "";
      if (typeof body.provider === "string" && !running.has(body.chatId)) {
        const nextProvider = cleanProvider(body.provider);
        const state = loadState();
        saveState({ activeChatId: state.activeChatId, defaultProvider: nextProvider, chats: state.chats });
        const hasTurns = (session.usage?.turns || 0) > 0
          || session.live.length > 0
          || Boolean(findTranscript(body.chatId));
        if (!hasTurns && session.provider !== nextProvider) {
          session.provider = nextProvider;
          session.model = "";
          session.modelId = "";
        }
      }
      if (typeof body.modelId === "string") session.modelId = cleanModelId(body.modelId);
      if (typeof body.mode === "string") {
        session.mode = cleanMode(body.mode);
        if (cleanProvider(session.provider) === "cursor") {
          await syncChatStoreMode(body.chatId, session.cwd, session.mode);
        }
      }
      rememberChat(body.chatId, session.cwd, { touch: false });
      sendJson(res, 200, {
        ok: true,
        chatId: body.chatId,
        provider: cleanProvider(session.provider),
        modelId: session.modelId,
        mode: session.mode || "",
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/proxy") {
      const body = await readBody(req);
      const checked = cleanProxyUrl(body.proxy);
      if (!checked.ok) {
        sendJson(res, 400, { ok: false, message: checked.message });
        return;
      }
      const state = loadState();
      saveState({ activeChatId: state.activeChatId, proxy: checked.proxy, chats: state.chats });
      modelCache = { at: 0, models: null };
      sendJson(res, 200, { ok: true, proxy: checked.proxy });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/api-key") {
      const body = await readBody(req);
      const provider = cleanProvider(body.provider);
      if (provider === "qwen-code") {
        const prev = configuredQwen();
        const urlChecked = body.baseUrl !== undefined ? cleanBaseUrl(body.baseUrl) : { ok: true, baseUrl: prev.baseUrl };
        if (!urlChecked.ok) {
          sendJson(res, 400, { ok: false, message: urlChecked.message });
          return;
        }
        const defaultModel = body.defaultModel !== undefined
          ? (cleanModelId(body.defaultModel) || DEFAULT_QWEN_MODEL)
          : prev.defaultModel;
        if (body.clear === true) {
          const state = loadState();
          saveState({
            activeChatId: state.activeChatId,
            qwen: { apiKey: "", baseUrl: urlChecked.baseUrl, defaultModel, models: [] },
            chats: state.chats,
          });
          sendJson(res, 200, {
            ok: true,
            provider: "qwen-code",
            hasApiKey: false,
            baseUrl: urlChecked.baseUrl,
            defaultModel,
            models: listQwenModels(),
          });
          return;
        }
        const raw = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        if (!raw) {
          const state = loadState();
          saveState({
            activeChatId: state.activeChatId,
            qwen: { apiKey: prev.apiKey, baseUrl: urlChecked.baseUrl, defaultModel, models: prev.models },
            chats: state.chats,
          });
          sendJson(res, 200, {
            ok: true,
            provider: "qwen-code",
            savedConfigOnly: true,
            hasApiKey: Boolean(prev.apiKey),
            baseUrl: urlChecked.baseUrl,
            defaultModel,
            models: listQwenModels(),
          });
          return;
        }
        const checked = cleanApiKey(raw);
        if (!checked.ok) {
          sendJson(res, 400, { ok: false, message: checked.message });
          return;
        }
        try {
          const explicitBaseUrl = typeof body.baseUrl === "string"
            && Boolean(body.baseUrl.trim())
            && !BUILTIN_QWEN_BASE_URL_SET.has(urlChecked.baseUrl);
          const verified = await verifyQwenApiKey({
            apiKey: checked.apiKey,
            baseUrl: urlChecked.baseUrl,
            defaultModel,
            explicitBaseUrl,
          });
          const resolvedBaseUrl = verified.baseUrl || urlChecked.baseUrl;
          const resolvedDefaultModel = verified.defaultModel || defaultModel;
          const state = loadState();
          saveState({
            activeChatId: state.activeChatId,
            qwen: {
              apiKey: checked.apiKey,
              baseUrl: resolvedBaseUrl,
              defaultModel: resolvedDefaultModel,
              models: verified.models && verified.models.length ? verified.models : prev.models,
            },
            chats: state.chats,
          });
          sendJson(res, 200, {
            ok: true,
            provider: "qwen-code",
            hasApiKey: true,
            baseUrl: resolvedBaseUrl,
            defaultModel: resolvedDefaultModel,
            models: listQwenModels(),
          });
        } catch (error) {
          const detail = redactSecret(error instanceof Error ? error.message : String(error), checked.apiKey)
            .split(/\r?\n/)[0]
            .slice(0, 200);
          sendJson(res, 400, { ok: false, message: `验证未通过，未替换原配置：${detail || "API Key 无效"}` });
        }
        return;
      }
      if (body.clear === true) {
        const state = loadState();
        saveState({ activeChatId: state.activeChatId, apiKey: "", chats: state.chats });
        modelCache = { at: 0, models: null };
        sendJson(res, 200, { ok: true, provider: "cursor", hasApiKey: false });
        return;
      }
      const raw = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (!raw) {
        sendJson(res, 400, { ok: false, message: "请输入新的 API Key" });
        return;
      }
      const checked = cleanApiKey(raw);
      if (!checked.ok) {
        sendJson(res, 400, { ok: false, message: checked.message });
        return;
      }
      try {
        const models = await fetchModelList(checked.apiKey);
        const state = loadState();
        saveState({ activeChatId: state.activeChatId, apiKey: checked.apiKey, chats: state.chats });
        modelCache = { at: Date.now(), models };
        sendJson(res, 200, { ok: true, provider: "cursor", hasApiKey: true, models });
      } catch (error) {
        const detail = redactSecret(error instanceof Error ? error.message : String(error), checked.apiKey)
          .split(/\r?\n/)[0]
          .slice(0, 200);
        sendJson(res, 400, { ok: false, message: `验证未通过，未替换原配置：${detail || "API Key 无效"}` });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      const state = loadState();
      const qwen = configuredQwen();
      sendJson(res, 200, {
        activeChatId: state.activeChatId,
        defaultProvider: cleanProvider(state.defaultProvider),
        proxy: configuredProxy(),
        hasApiKey: Boolean(configuredApiKey()),
        qwen: {
          installed: Boolean(findQwenBin()),
          hasApiKey: Boolean(qwen.apiKey),
          baseUrl: qwen.baseUrl,
          defaultModel: qwen.defaultModel,
        },
        chats: state.chats.filter((item) => item && item.chatId).map(publicChat),
        runningChatIds: [...running.keys()],
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/attach") {
      const body = await readBody(req);
      if (!chatIdPattern.test(body.chatId || "") || typeof body.cwd !== "string" || !body.cwd.trim()) {
        sendJson(res, 400, { ok: false, message: "需要 chatId 和 cwd。" });
        return;
      }
      const cwd = path.resolve(body.cwd);
      rememberChat(body.chatId, cwd);
      sendJson(res, 200, { ok: true, chatId: body.chatId, cwd });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/rename") {
      const body = await readBody(req);
      if (!chatIdPattern.test(body.chatId || "")) {
        sendJson(res, 400, { ok: false, message: "需要 chatId。" });
        return;
      }
      const known = loadState().chats.find((item) => item.chatId === body.chatId);
      if (!known) {
        sendJson(res, 404, { ok: false, message: "没有这条会话。" });
        return;
      }
      const session = sessionOf(body.chatId);
      session.cwd = session.cwd || known.cwd || "";
      session.name = cleanName(body.name);
      rememberChat(body.chatId, session.cwd, { touch: false });
      sendJson(res, 200, { ok: true, chatId: body.chatId, name: session.name, preview: session.name ? "" : chatPreview(body.chatId) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/detach") {
      const body = await readBody(req);
      if (!chatIdPattern.test(body.chatId || "")) {
        sendJson(res, 400, { ok: false, message: "需要 chatId。" });
        return;
      }
      const result = forgetChat(body.chatId);
      if (!result.ok) {
        sendJson(res, 409, result);
        return;
      }
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/list-dir") {
      const body = await readBody(req);
      const start = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : "";
      try {
        sendJson(res, 200, { ok: true, ...listDirectory(start) });
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          cwd: error && error.cwd ? error.cwd : resolveBrowsableDir(start),
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/pick-folder") {
      const body = await readBody(req);
      const start = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : "";
      try {
        const picked = await pickFolder(start);
        if (picked && typeof picked === "object" && picked.mode === "web") {
          sendJson(res, 200, { ok: true, mode: "web", cwd: picked.cwd });
          return;
        }
        if (!picked) {
          sendJson(res, 200, { ok: false, cancelled: true, message: "没有选择文件夹。" });
          return;
        }
        sendJson(res, 200, { ok: true, cwd: path.resolve(String(picked)) });
      } catch (error) {
        sendJson(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/create") {
      const body = await readBody(req);
      const raw = typeof body.cwd === "string" ? body.cwd.trim() : "";
      if (!raw) {
        sendJson(res, 400, { ok: false, message: "需要工作目录。" });
        return;
      }
      const cwd = path.resolve(raw);
      let stat;
      try {
        stat = fs.statSync(cwd);
      } catch {
        sendJson(res, 400, { ok: false, message: "找不到这个文件夹。" });
        return;
      }
      if (!stat.isDirectory()) {
        sendJson(res, 400, { ok: false, message: "路径不是文件夹。" });
        return;
      }
      const provider = cleanProvider(body.provider || loadState().defaultProvider);
      const prevState = loadState();
      if (prevState.defaultProvider !== provider) {
        saveState({ activeChatId: prevState.activeChatId, defaultProvider: provider, chats: prevState.chats });
      }
      const forceNew = Boolean(body.forceNew);
      const existing = findChatsForCwd(cwd, provider);
      if (!forceNew && existing.length) {
        sendJson(res, 200, {
          ok: false,
          existing: true,
          provider,
          cwd,
          chatId: existing[0].chatId,
          chats: existing.slice(0, 8),
          message: "这个目录已有会话。",
        });
        return;
      }
      try {
        const chatId = await createChatId(provider);
        const session = sessionOf(chatId);
        session.provider = provider;
        rememberChat(chatId, cwd);
        sendJson(res, 200, { ok: true, chatId, provider, cwd, created: true });
      } catch (error) {
        sendJson(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    const sessionMatch = url.pathname.match(/^\/api\/session\/([^/]+)$/);
    if (req.method === "GET" && sessionMatch) {
      const chatId = decodeURIComponent(sessionMatch[1]);
      if (!chatIdPattern.test(chatId)) {
        sendJson(res, 400, { ok: false, message: "chat id 无效。" });
        return;
      }
      const requested = Number(url.searchParams.get("turns"));
      sendJson(res, 200, snapshot(chatId, requested));
      return;
    }
    const scrollMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/scroll$/);
    if (req.method === "GET" && scrollMatch) {
      const chatId = decodeURIComponent(scrollMatch[1]);
      const head = url.searchParams.get("head") || "";
      if (!chatIdPattern.test(chatId)) {
        sendJson(res, 400, { ok: false, message: "chat id 无效。" });
        return;
      }
      const text = findSubagentScroll(chatId, head);
      sendJson(res, 200, { ok: true, found: Boolean(text), text });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cancel") {
      const body = await readBody(req);
      if (!chatIdPattern.test(body.chatId || "")) {
        sendJson(res, 400, { ok: false, message: "需要 chatId。" });
        return;
      }
      const child = running.get(body.chatId);
      if (!child) {
        sendJson(res, 200, { ok: true, stopped: false });
        return;
      }
      child.cancelled = true;
      const session = sessionOf(body.chatId);
      session.cancelled = true;
      session.note = "已终止";
      if (child.pid) {
        if (process.platform === "win32") {
          spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
        } else if (typeof child.kill === "function") {
          child.kill("SIGTERM");
        }
      }
      sendJson(res, 200, { ok: true, stopped: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/steer") {
      const body = await readBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!chatIdPattern.test(body.chatId || "") || !text) {
        sendJson(res, 400, { ok: false, message: "需要 chatId 和 text。" });
        return;
      }
      const emit = turnEmit.get(body.chatId);
      const session = sessionOf(body.chatId);
      if (!emit || !running.has(body.chatId) || (session.acceptFollowups && !session.acceptFollowups())) {
        sendJson(res, 409, { ok: false, message: "当前没有可插入的处理" });
        return;
      }
      if (!Array.isArray(session.steers)) session.steers = [];
      consumePendingChoice(session, typeof body.choiceId === "string" ? body.choiceId : "");
      if (session.steers.includes(text) || activeSteerOf(session) === text) {
        sendJson(res, 200, { ok: true, deduplicated: true });
        return;
      }
      session.steers.push(text);
      session.live.push({ role: "user", text });
      emit({ type: "steer", text });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/choice/dismiss") {
      const body = await readBody(req);
      if (!chatIdPattern.test(body.chatId || "")) {
        sendJson(res, 400, { ok: false, message: "需要 chatId。" });
        return;
      }
      const session = sessionOf(body.chatId);
      consumePendingChoice(session, typeof body.choiceId === "string" ? body.choiceId : "");
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/message") {
      const body = await readBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!chatIdPattern.test(body.chatId || "") || !text) {
        sendJson(res, 400, { ok: false, message: "需要 chatId 和 text。" });
        return;
      }
      if (running.has(body.chatId)) {
        sendJson(res, 409, { ok: false, message: "正在处理" });
        return;
      }
      const known = loadState().chats.find((item) => item.chatId === body.chatId);
      const cwd = typeof body.cwd === "string" && body.cwd.trim() ? path.resolve(body.cwd) : known?.cwd || root;
      const modelId = typeof body.modelId === "string" ? body.modelId : known?.modelId || "";
      const mode = typeof body.mode === "string" ? body.mode : known?.mode || "";
      startTurn(body.chatId, cwd, text, res, modelId, mode);
      return;
    }
    sendJson(res, 404, { ok: false, message: "没有这个页面。" });
  } catch (error) {
    if (!res.headersSent) sendJson(res, 400, { ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});

function listenUrls() {
  const urls = [`http://127.0.0.1:${uiPort}/`];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      const family = entry.family === 4 ? "IPv4" : entry.family;
      if (family === "IPv4" && !entry.internal) urls.push(`http://${entry.address}:${uiPort}/`);
    }
  }
  return urls;
}

await promptInitialPassword();
server.listen(uiPort, listenHost, () => {
  if (listenHost === "127.0.0.1") {
    process.stdout.write(`WebAI console  http://127.0.0.1:${uiPort}/\n`);
    return;
  }
  for (const url of listenUrls()) process.stdout.write(`WebAI console  ${url}\n`);
});
