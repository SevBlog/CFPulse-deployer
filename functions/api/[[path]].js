const API = "https://api.cloudflare.com/client/v4";
const COMPATIBILITY_DATE = "2026-12-23";
const CFPULSE_SOURCE_URL = "https://raw.githubusercontent.com/lucas8864/CFPulse/main/worker.js";

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (!url.pathname.startsWith("/api/")) return json({ ok: false, error: "Not Found" }, 404);
  try {
    const data = request.method === "POST" ? await readJson(request) : {};
    const token = required(data.apiToken, "Cloudflare API Token");
    if (url.pathname === "/api/verify") {
      await cf(token, "/user/tokens/verify");
      return json({ ok: true });
    }
    if (url.pathname === "/api/accounts") {
      const accounts = await cf(token, "/accounts?per_page=100");
      return json({ ok: true, accounts: accounts.map(a => ({ id: a.id, name: a.name })) });
    }
    if (url.pathname === "/api/zones") {
      const zones = await cf(token, "/zones?per_page=100&status=active");
      return json({ ok: true, zones: zones.map(z => ({ id: z.id, name: z.name, status: z.status })) });
    }
    if (url.pathname === "/api/resources") {
      const accountId = required(data.accountId, "Account ID");
      const [kv, workers, pages] = await Promise.all([
        cf(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100`).catch(() => []),
        cf(token, `/accounts/${accountId}/workers/scripts?per_page=100`).catch(() => []),
        cf(token, `/accounts/${accountId}/pages/projects?per_page=100`).catch(() => [])
      ]);
      return json({
        ok: true,
        kv: kv.map(x => ({ id: x.id, title: x.title })),
        workers: workers.map(x => ({ name: x.id || x.name })),
        pages: pages.map(x => ({ name: x.name }))
      });
    }
    if (url.pathname === "/api/project-name") {
      const accountId = required(data.accountId, "Account ID");
      return json({ ok: true, projectName: await uniqueProjectName(token, accountId) });
    }
    if (url.pathname === "/api/deploy") return json({ ok: true, ...(await deploy(data, request)) });
    return json({ ok: false, error: "Unknown API" }, 404);
  } catch (error) {
    return json({ ok: false, error: error?.message || String(error) }, 500);
  }
}

async function deploy(data, request) {
  const token = required(data.apiToken, "Cloudflare API Token");
  const accountId = required(data.accountId, "Account ID");
  const type = data.deployType === "pages" ? "pages" : "worker";
  const mode = data.deployMode === "update" ? "update" : "create";
  const name = cleanName(required(data.projectName, "Project name"));
  const zoneName = normalizeDomain(data.zone || "");
  const domain = zoneName ? `${name}.${zoneName}` : "";
  const requestedUuid = String(data.uuid || "").trim().toLowerCase();
  const uuid = requestedUuid || (mode === "create" ? crypto.randomUUID() : "");
  const adminSecret = String(data.adminSecret || "").trim();
  if (uuid && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) throw Error("UUID 格式无效");
  if (adminSecret && adminSecret.length < 8) throw Error("ADMIN_SECRET 至少 8 位");
  if (adminSecret && uuid && adminSecret === uuid) throw Error("ADMIN_SECRET 不能与 UUID 相同");

  const logs = [];
  const log = message => logs.push(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${message}`);
  log(`开始${mode === "create" ? "创建" : "更新"} CFPulse ${type === "pages" ? "Pages" : "Workers"}: ${name}`);
  const code = await loadSource(request, log);

  let kv = null;
  if (mode === "create" || data.kvId) kv = await resolveKv(token, accountId, data.kvId, data.kvTitle || `${name}-kv`, log);

  if (type === "worker") {
    if (mode === "update") await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}`);
    await deployWorker(token, accountId, name, code, uuid, adminSecret, kv?.id, mode, log);
    await setWorkerCron(token, accountId, name, log);
  } else {
    await ensurePagesProject(token, accountId, name, log);
    if (uuid || adminSecret || kv?.id) await configurePages(token, accountId, name, uuid, adminSecret, kv?.id, log);
    await deployPages(token, accountId, name, code, log);
  }

  let domainResult = null;
  if (domain) {
    domainResult = type === "worker"
      ? await bindWorkerDomain(token, accountId, name, domain, log)
      : await bindPagesDomain(token, accountId, name, domain, log);
  }

  const url = type === "pages" ? `https://${name}.pages.dev` : await enableWorkersDev(token, accountId, name, log);
  const verification = await verifyDeployment(token, accountId, type, name, domain, log);
  log("部署完成。UUID 与管理口令请立即保存，不要公开。");
  return { projectName: name, deployType: type, uuid: uuid || null, kv, url, customDomain: domainResult?.name || domain || null, verification, logs };
}

async function loadSource(request, log) {
  try {
    const response = await fetch(`${CFPULSE_SOURCE_URL}?t=${Date.now()}`, {
      headers: { "cache-control": "no-cache" },
      cf: { cacheTtl: 0, cacheEverything: false }
    });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const code = new TextDecoder().decode(bytes);
    validateSource(code, bytes.byteLength);
    const version = code.match(/CFPULSE_VERSION\s*=\s*["']([^"']+)["']/)?.[1] || "unknown";
    log(`已从 CFPulse GitHub main 读取最新源码: ${version}, ${bytes.byteLength} bytes`);
    return code;
  } catch (error) {
    log(`读取 CFPulse GitHub 最新源码失败，改用内置源码: ${error?.message || error}`);
  }

  const response = await fetch(new URL("/sources/worker.js", request.url));
  if (!response.ok) throw Error(`读取内置 CFPulse 源码失败: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  const code = new TextDecoder().decode(bytes);
  validateSource(code, bytes.byteLength);
  const version = code.match(/CFPULSE_VERSION\s*=\s*["']([^"']+)["']/)?.[1] || "unknown";
  log(`已读取内置 CFPulse 源码: ${version}, ${bytes.byteLength} bytes`);
  return code;
}

function validateSource(code, byteLength) {
  if (byteLength < 10000) throw Error("CFPulse 源码异常过小");
  if (!code.includes("CFPULSE_VERSION") || !code.includes("export default")) {
    throw Error("CFPulse 源码校验失败");
  }
}

async function resolveKv(token, accountId, id, title, log) {
  const list = await cf(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100`);
  if (id) {
    const found = list.find(x => x.id === id);
    if (!found) throw Error("选择的 KV 不存在");
    log(`复用 KV: ${found.title}`);
    return { id: found.id, title: found.title, created: false };
  }
  let candidate = cleanKvTitle(title) || "cfpulse-kv";
  const base = candidate;
  let suffix = 1;
  while (list.some(x => x.title === candidate)) candidate = `${base}-${suffix++}`;
  const created = await cf(token, `/accounts/${accountId}/storage/kv/namespaces`, { method: "POST", body: { title: candidate } });
  log(`创建 KV: ${created.title} (${created.id})`);
  return { id: created.id, title: created.title, created: true };
}

async function deployWorker(token, accountId, name, code, uuid, adminSecret, kvId, mode, log) {
  let bindings = [];
  let compatibilityDate = COMPATIBILITY_DATE;
  if (mode === "update") {
    const settings = await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/settings`);
    bindings = Array.isArray(settings.bindings) ? [...settings.bindings] : [];
    compatibilityDate = settings.compatibility_date || compatibilityDate;
  }
  if (uuid) upsert(bindings, { type: "secret_text", name: "UUID", text: uuid });
  if (adminSecret) upsert(bindings, { type: "secret_text", name: "ADMIN_SECRET", text: adminSecret });
  if (kvId) upsert(bindings, { type: "kv_namespace", name: "KV", namespace_id: kvId });
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({
    main_module: "worker.js",
    compatibility_date: compatibilityDate,
    compatibility_flags: ["nodejs_compat"],
    bindings
  })], { type: "application/json" }), "metadata.json");
  form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
  await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}`, { method: "PUT", body: form });
  log("Worker 上传完成，UUID/ADMIN_SECRET 为 Secret，KV 绑定名为 KV");
}

async function setWorkerCron(token, accountId, name, log) {
  await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/schedules`, {
    method: "PUT",
    body: [{ cron: "*/20 * * * *" }]
  });
  log("Cron 已设置: */20 * * * *");
}

async function ensurePagesProject(token, accountId, name, log) {
  try {
    await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}`);
    log(`Pages 项目已存在: ${name}`);
  } catch {
    await cf(token, `/accounts/${accountId}/pages/projects`, { method: "POST", body: { name, production_branch: "main" } });
    log(`Pages 项目已创建: ${name}`);
  }
}

async function configurePages(token, accountId, name, uuid, adminSecret, kvId, log) {
  const project = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}`);
  const current = project.deployment_configs || {};
  const build = environment => {
    const old = current[environment] || {};
    const envVars = { ...(old.env_vars || {}) };
    const kvNamespaces = { ...(old.kv_namespaces || {}) };
    if (uuid) envVars.UUID = { type: "secret_text", value: uuid };
    if (adminSecret) envVars.ADMIN_SECRET = { type: "secret_text", value: adminSecret };
    if (kvId) kvNamespaces.KV = { namespace_id: kvId };
    return {
      ...old,
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: ["nodejs_compat"],
      env_vars: envVars,
      kv_namespaces: kvNamespaces
    };
  };
  await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}`, {
    method: "PATCH",
    body: { deployment_configs: { production: build("production"), preview: build("preview") } }
  });
  log("Pages Production/Preview 已配置 Secret 与 KV 绑定");
}

async function deployPages(token, accountId, name, code, log) {
  const hash = await md5Hex(code);
  const form = new FormData();
  form.append("_worker.js", new Blob([code], { type: "application/javascript" }), "_worker.js");
  form.append("manifest", JSON.stringify({ "/_worker.js": hash }));
  form.append("branch", "main");
  form.append("commit_dirty", "true");
  const result = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/deployments`, { method: "POST", body: form });
  log(`Pages Direct Upload 完成: ${result?.id || "OK"}`);
}

async function bindWorkerDomain(token, accountId, name, domain, log) {
  const zone = await findZone(token, domain);
  if (!zone) throw Error(`未找到 Zone: ${domain}`);

  const existingDomains = await cf(token, `/accounts/${accountId}/workers/domains?hostname=${encodeURIComponent(domain)}`).catch(() => []);
  const existing = Array.isArray(existingDomains) ? existingDomains.find(x => x.hostname === domain) : null;
  if (existing && existing.service !== name) throw Error(`${domain} 已绑定 Worker ${existing.service}，未覆盖`);

  // Migrate deployments created by the old Route + AAAA 100:: method.
  const routes = await cf(token, `/zones/${zone.id}/workers/routes?per_page=100`).catch(() => []);
  const oldRoute = routes.find(r => String(r.pattern || "").toLowerCase() === `${domain}/*`.toLowerCase());
  if (oldRoute) {
    if (oldRoute.script !== name) throw Error(`${domain} 已有 Worker Route 指向 ${oldRoute.script}，未覆盖`);
    await cf(token, `/zones/${zone.id}/workers/routes/${oldRoute.id}`, { method: "DELETE" });
    log(`已删除旧 Worker Route: ${domain}/* -> ${name}`);
  }
  const records = await dnsRecords(token, zone.id, domain);
  for (const record of records) {
    if (record.type === "AAAA" && record.content === "100::") {
      await cf(token, `/zones/${zone.id}/dns_records/${record.id}`, { method: "DELETE" });
      log(`已删除旧占位 DNS: AAAA ${domain} -> 100::`);
    } else if (["A", "AAAA", "CNAME"].includes(record.type) && !existing) {
      throw Error(`${domain} 已有 ${record.type} 记录，未覆盖`);
    }
  }

  const result = await cf(token, `/accounts/${accountId}/workers/domains`, {
    method: "PUT",
    body: { zone_id: zone.id, hostname: domain, service: name, environment: "production" }
  });
  log(`Worker 自定义域名已绑定: ${domain} -> Worker ${name}`);
  return { name: domain, id: result?.id || existing?.id || null };
}

async function bindPagesDomain(token, accountId, name, domain, log) {
  const zone = await findZone(token, domain);
  if (!zone) throw Error(`未找到 Zone: ${domain}`);
  const domains = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/domains`).catch(() => []);
  if (!domains.some(x => x.name === domain)) {
    await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/domains`, { method: "POST", body: { name: domain } });
    log(`Pages 自定义域名已提交: ${domain}`);
  }
  await ensurePagesDns(token, zone, domain, `${name}.pages.dev`, log);
  return { name: domain };
}

async function ensurePagesDns(token, zone, domain, target, log) {
  const records = await dnsRecords(token, zone.id, domain);
  const cname = records.find(r => r.type === "CNAME");
  if (cname) {
    log(`Pages DNS 已存在: CNAME ${domain} -> ${cname.content}`);
    return;
  }
  const conflict = records.find(r => ["A", "AAAA"].includes(r.type));
  if (conflict) throw Error(`${domain} 已有 ${conflict.type} 记录，未覆盖`);
  await cf(token, `/zones/${zone.id}/dns_records`, { method: "POST", body: { type: "CNAME", name: domain, content: target, ttl: 1, proxied: true } });
  log(`Pages DNS 已创建: CNAME ${domain} -> ${target}`);
}

async function enableWorkersDev(token, accountId, name, log) {
  const path = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/subdomain`;
  const state = await cf(token, path).catch(() => null);
  if (!state?.enabled) await cf(token, path, { method: "POST", body: { enabled: true } });
  const account = await cf(token, `/accounts/${accountId}/workers/subdomain`);
  if (!account?.subdomain) throw Error("无法读取 workers.dev 子域");
  const url = `https://${name}.${account.subdomain}.workers.dev`;
  log(`Workers.dev 已启用: ${url}`);
  return url;
}

async function verifyDeployment(token, accountId, type, name, domain, log) {
  const result = { project: false, kvBinding: false, domain: domain ? false : null };
  if (type === "worker") {
    const settings = await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/settings`);
    result.project = !!settings;
    result.kvBinding = (settings.bindings || []).some(x => x.name === "KV" && x.type === "kv_namespace");
  } else {
    const project = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}`);
    result.project = !!project;
    result.kvBinding = !!project.deployment_configs?.production?.kv_namespaces?.KV;
    if (domain) {
      const domains = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/domains`).catch(() => []);
      result.domain = domains.some(x => x.name === domain);
    }
  }
  if (type === "worker" && domain) {
    const domains = await cf(token, `/accounts/${accountId}/workers/domains?hostname=${encodeURIComponent(domain)}`).catch(() => []);
    result.domain = Array.isArray(domains) && domains.some(x => x.hostname === domain && x.service === name);
  }
  log(`验证结果: ${JSON.stringify(result)}`);
  return result;
}

async function uniqueProjectName(token, accountId) {
  for (let i = 0; i < 20; i++) {
    const name = `cfpulse${randomAlphaNum(8)}`;
    const [worker, pages] = await Promise.all([
      cf(token, `/accounts/${accountId}/workers/scripts/${name}`).then(() => true).catch(() => false),
      cf(token, `/accounts/${accountId}/pages/projects/${name}`).then(() => true).catch(() => false)
    ]);
    if (!worker && !pages) return name;
  }
  throw Error("无法生成唯一项目名");
}

async function findZone(token, domain) {
  const zones = await cf(token, "/zones?per_page=100&status=active");
  return zones.filter(z => domain === z.name || domain.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0] || null;
}
async function dnsRecords(token, zoneId, domain) {
  const records = await cf(token, `/zones/${zoneId}/dns_records?name=${encodeURIComponent(domain)}&per_page=100`);
  return Array.isArray(records) ? records : [];
}
function upsert(bindings, item) {
  const index = bindings.findIndex(x => x.name === item.name);
  if (index >= 0) bindings[index] = item; else bindings.push(item);
}
async function md5Hex(value) {
  const digest = await crypto.subtle.digest("MD5", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function cf(token, path, options = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let body = options.body;
  if (body && !(body instanceof FormData) && typeof body !== "string") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const response = await fetch(API + path, { method: options.method || "GET", headers, body });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!response.ok || data?.success === false) {
    const message = typeof data === "string" ? data : (data.errors || []).map(x => `${x.code || ""} ${x.message}`).join("; ") || `HTTP ${response.status}`;
    throw Error(message.trim());
  }
  return data?.result ?? data;
}
function required(value, name) { if (!String(value || "").trim()) throw Error(`Missing ${name}`); return String(value).trim(); }
function cleanName(value) { return String(value).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 63); }
function cleanKvTitle(value) { return cleanName(value); }
function normalizeDomain(value) { return String(value || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase(); }
function randomAlphaNum(length) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return [...bytes].map(x => chars[x % chars.length]).join("");
}
async function readJson(request) { const text = await request.text(); return text ? JSON.parse(text) : {}; }
function cors() { return { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST,OPTIONS" }; }
function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors() } }); }
