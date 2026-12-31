const API = "https://api.cloudflare.com/client/v4";
const COMPATIBILITY_DATE = "2026-12-23";
const CFPULSE_SOURCE_URL = "https://raw.githubusercontent.com/SevBlog/CFPulse/main/worker.obfuscated.js";

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (!url.pathname.startsWith("/api/")) return json({ ok: false, error: "Not Found" }, 404);
  try {
    const data = request.method === "POST" ? await readJson(request) : {};
    const token = required(data.apiToken, "Cloudflare API Token");
    if (url.pathname === "/api/verify") {
      const verified = await cf(token, "/user/tokens/verify");
      const permissions = await checkPermissions(token, data.accountId || "", verified?.id || "");
      return json({ ok: true, permissions });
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
    if (url.pathname === "/api/domain-status") {
      await cf(token, "/user/tokens/verify");
      const host = normalizeDomain(data.domain || "");
      if (!host || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw Error("域名格式不正确");
      return json({ ok: true, ...(await checkDomainHttps(host)) });
    }
    if (url.pathname === "/api/deploy") return json({ ok: true, ...(await deploy(data, request, context.env)) });
    return json({ ok: false, error: "Unknown API" }, 404);
  } catch (error) {
    return json({ ok: false, error: error?.message || String(error) }, 500);
  }
}

// ---- Token permission check -------------------------------------------------
// Required groups. scope: account permissions block deployment when missing;
// zone permissions only warn (workers.dev / pages.dev deploy still works).
const PERMISSION_DEFS = [
  { key: "workersScripts", name: "Workers Scripts Edit", scope: "account", critical: true,
    match: /workers scripts/i, guide: "账户 → Workers Scripts → 编辑" },
  { key: "workersKv", name: "Workers KV Storage Edit", scope: "account", critical: true,
    match: /workers kv storage/i, guide: "账户 → Workers KV Storage → 编辑" },
  { key: "pages", name: "Cloudflare Pages Edit", scope: "account", critical: true,
    match: /(cloudflare )?pages/i, guide: "账户 → Cloudflare Pages → 编辑" },
  { key: "accountSettings", name: "Account Settings Read", scope: "account", critical: true,
    match: /account settings/i, guide: "账户 → Account Settings → 读取" },
  { key: "workersRoutes", name: "Workers Routes Edit", scope: "zone", critical: false,
    match: /workers routes/i, guide: "区域 → Workers Routes → 编辑" },
  { key: "zoneDns", name: "Zone DNS Edit", scope: "zone", critical: false,
    match: /^dns\b|zone dns/i, guide: "区域 → DNS → 编辑" },
  { key: "zoneRead", name: "Zone Read", scope: "zone", critical: false,
    match: /^zone read$/i, guide: "区域 → Zone → 读取" }
];

async function checkPermissions(token, accountId, tokenId) {
  const results = PERMISSION_DEFS.map(d => ({ key: d.key, name: d.name, scope: d.scope,
    critical: d.critical, guide: d.guide, status: "unknown", method: "", detail: "" }));
  const set = (key, status, method, detail = "") => {
    const r = results.find(x => x.key === key);
    if (r && r.status === "unknown") Object.assign(r, { status, method, detail });
  };

  // 1) Try reading the token's own policies (exact Edit/Read distinction).
  if (tokenId) {
    const own = await cfRaw(token, `/user/tokens/${encodeURIComponent(tokenId)}`);
    const policies = own.ok ? (own.result?.policies || []) : [];
    if (policies.length) {
      const groups = policies.flatMap(pol => (pol.permission_groups || []).map(g => String(g.name || "")));
      for (const def of PERMISSION_DEFS) {
        const hit = groups.find(g => def.match.test(g));
        if (hit) {
          const edit = /edit|write/i.test(hit);
          const needsEdit = /Edit$/.test(def.name);
          set(def.key, needsEdit && !edit ? "missing" : "ok", "token-policies",
            needsEdit && !edit ? `只有 ${hit}，需要 Edit` : hit);
        } else {
          set(def.key, "missing", "token-policies", "Token 策略中无此权限组");
        }
      }
      return results;
    }
  }

  // 2) Functional read-only probes (Edit itself cannot be probed without
  //    writing; a successful list proves at least Read, 401/403 proves lack).
  const accounts = await cfRaw(token, "/accounts?per_page=100");
  const accountList = accounts.ok && Array.isArray(accounts.result) ? accounts.result : [];
  set("accountSettings", accounts.ok ? "ok" : "missing", "probe",
    accounts.ok ? "可列出账户（只读探针）" : `列账户失败 HTTP ${accounts.status}`);
  const acct = accountId || accountList[0]?.id || "";
  if (acct) {
    const [scripts, kv, pages] = await Promise.all([
      cfRaw(token, `/accounts/${acct}/workers/scripts?per_page=1`),
      cfRaw(token, `/accounts/${acct}/storage/kv/namespaces?per_page=1`),
      cfRaw(token, `/accounts/${acct}/pages/projects?per_page=1`)
    ]);
    const probe = (key, r, label) => set(key, r.ok ? "ok" : "missing", "probe",
      r.ok ? `可列出${label}（只读探针，Edit 未实测）` : `列${label}失败 HTTP ${r.status}`);
    probe("workersScripts", scripts, " Workers 脚本");
    probe("workersKv", kv, " KV 命名空间");
    probe("pages", pages, " Pages 项目");
  }
  const zones = await cfRaw(token, "/zones?per_page=5&status=active");
  const zoneList = zones.ok && Array.isArray(zones.result) ? zones.result : [];
  set("zoneRead", zones.ok ? "ok" : "missing", "probe",
    zones.ok ? "可列出 Zone（只读探针）" : `列 Zone 失败 HTTP ${zones.status}`);
  if (zoneList.length) {
    const zid = zoneList[0].id;
    const [routes, dns] = await Promise.all([
      cfRaw(token, `/zones/${zid}/workers/routes?per_page=1`),
      cfRaw(token, `/zones/${zid}/dns_records?per_page=1`)
    ]);
    set("workersRoutes", routes.ok ? "ok" : "missing", "probe",
      routes.ok ? "可列出 Worker Routes（只读探针，Edit 未实测）" : `列 Routes 失败 HTTP ${routes.status}`);
    set("zoneDns", dns.ok ? "ok" : "missing", "probe",
      dns.ok ? "可列出 DNS 记录（只读探针，Edit 未实测）" : `列 DNS 失败 HTTP ${dns.status}`);
  } else if (zones.ok) {
    for (const key of ["workersRoutes", "zoneDns"])
      set(key, "unknown", "probe", "账户下无 Zone，无法探针；绑定自定义域名时才需要");
  }
  return results;
}

async function cfRaw(token, path) {
  try {
    const response = await fetch(API + path, { headers: { Authorization: `Bearer ${token}` } });
    const data = await response.json().catch(() => null);
    return { ok: response.ok && data?.success !== false, status: response.status, result: data?.result ?? null };
  } catch {
    return { ok: false, status: 0, result: null };
  }
}

async function deploy(data, request, env) {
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
  if (uuid && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) throw Error("UUID 格式不正确");
  if (adminSecret && adminSecret.length < 8) throw Error("管理口令至少 8 位");
  if (adminSecret && uuid && adminSecret === uuid) throw Error("管理口令不能与 UUID 相同");

  const logs = [];
  const log = message => logs.push(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${message}`);
  log(`开始${mode === "create" ? "创建" : "更新"} CFPulse ${type === "pages" ? "Pages" : "Workers"}: ${name}`);
  const code = await loadSource(request, log, env);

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
  const verification = await verifyDeployment(token, accountId, type, name, domain, url, log);
  log("部署完成，请保存 UUID 与管理口令，不要公开。");
  return { projectName: name, deployType: type, uuid: uuid || null, kv, url, customDomain: domainResult?.name || domain || null, verification, logs };
}

async function loadSource(request, log, env) {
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
    log(`已读取最新源码 ${version}`);
    return code;
  } catch (error) {
    log("最新源码读取失败，改用内置源码");
  }

  const assetUrl = new URL("/sources/worker.js", request.url);
  const response = env?.ASSETS ? await env.ASSETS.fetch(new Request(assetUrl)) : await fetch(assetUrl);
  if (!response.ok) throw Error(`读取内置 CFPulse 源码失败: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  const code = new TextDecoder().decode(bytes);
  validateSource(code, bytes.byteLength);
  const version = code.match(/CFPULSE_VERSION\s*=\s*["']([^"']+)["']/)?.[1] || "unknown";
  log(`已读取内置源码 ${version}`);
  return code;
}

function validateSource(code, byteLength) {
  if (byteLength < 10000) throw Error("CFPulse 源码异常过小");
  // 加密/脱敏版不含 CFPULSE_VERSION 字面量；以 export default + 混淆/脱敏特征校验
  const readable = code.includes("CFPULSE_VERSION");
  const obfuscated = /_0x[0-9a-f]{4,}/.test(code.slice(0, 4096)) || (code.includes("atob(") && code.includes("TextDecoder"));
  if (!code.includes("export default") || (!readable && !obfuscated)) {
    throw Error("CFPulse 源码校验失败");
  }
}

async function resolveKv(token, accountId, id, title, log) {
  const list = await cf(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100`);
  if (id) {
    const found = list.find(x => x.id === id);
    if (!found) throw Error("所选存储空间不存在");
    log(`使用已有存储：${found.title}`);
    return { id: found.id, title: found.title, created: false };
  }
  let candidate = cleanKvTitle(title) || "cfpulse-kv";
  const base = candidate;
  let suffix = 1;
  while (list.some(x => x.title === candidate)) candidate = `${base}-${suffix++}`;
  const created = await cf(token, `/accounts/${accountId}/storage/kv/namespaces`, { method: "POST", body: { title: candidate } });
  log(`已创建存储：${created.title}`);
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
  if (uuid) upsert(bindings, { type: "plain_text", name: "UUID", text: uuid }); // visible in dashboard per Lain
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
  log("Worker 已上传，密钥与存储已绑定");
}

async function setWorkerCron(token, accountId, name, log) {
  await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/schedules`, {
    method: "PUT",
    body: [{ cron: "*/20 * * * *" }]
  });
  log("定时任务已设置（每 20 分钟）");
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
    if (uuid) envVars.UUID = { type: "plain_text", value: uuid };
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
  log("Pages 配置已更新（密钥与存储已绑定）");
}

async function deployPages(token, accountId, name, code, log) {
  const hash = await md5Hex(code);
  const form = new FormData();
  form.append("_worker.js", new Blob([code], { type: "application/javascript" }), "_worker.js");
  form.append("manifest", JSON.stringify({})); // _worker.js form-field only (advanced mode), not in asset manifest
  form.append("branch", "main");
  form.append("commit_dirty", "true");
  const result = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/deployments`, { method: "POST", body: form });
  log("Pages 已上传");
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
  log(`域名已绑定：${domain}`);
  return { name: domain, id: result?.id || existing?.id || null };
}

async function bindPagesDomain(token, accountId, name, domain, log) {
  const zone = await findZone(token, domain);
  if (!zone) throw Error(`未找到 Zone: ${domain}`);
  const domains = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/domains`).catch(() => []);
  if (!domains.some(x => x.name === domain)) {
    await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/domains`, { method: "POST", body: { name: domain } });
    log(`域名已提交绑定：${domain}`);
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
  log(`访问地址已启用：${url}`);
  return url;
}

async function checkDomainHttps(host) {
  try {
    const response = await fetch(`https://${host}/`, {
      redirect: "manual",
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        "accept": "text/html,application/xhtml+xml",
        "cache-control": "no-cache"
      },
      cf: { cacheTtl: 0, cacheEverything: false },
      signal: AbortSignal.timeout(5000)
    });
    await response.body?.cancel().catch(() => {});
    // Any HTTP response below 500 proves DNS + certificate +
    // routing are live: the app itself may answer 2xx/3xx or
    // 401/403/404 (login wall, strict mode). Only 5xx (522/523/
    // 525/526 origin unreachable, 1019 compute loop) or a failed
    // connection means the domain is not ready yet. Strict 200
    // with a bot UA misjudged live Workers domains as pending.
    if (response.status < 500) return { ready: true, status: response.status, reason: "" };
    return { ready: false, status: response.status, reason: `HTTPS 返回 ${response.status}` };
  } catch (error) {
    return { ready: false, status: 0, reason: `HTTPS 未通（${error.name === "TimeoutError" ? "超时" : "连接失败"}）` };
  }
}

async function verifyDeployment(token, accountId, type, name, domain, url, log) {
  const result = { project: false, kvBinding: false, domain: false, domainStatus: "pending", domainReason: "" };
  let bindingStatus = "";
  try {
    const namespaces = await cf(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100`).catch(() => []);
    const nsIds = new Set((Array.isArray(namespaces) ? namespaces : []).map(x => x.id));
    if (type === "worker") {
      const settings = await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/settings`);
      result.project = !!settings;
      const binding = (settings.bindings || []).find(x => x.name === "KV" && x.type === "kv_namespace");
      result.kvBinding = !!binding && nsIds.has(binding.namespace_id);
      if (domain) {
        const domains = await cf(token, `/accounts/${accountId}/workers/domains?hostname=${encodeURIComponent(domain)}`).catch(() => []);
        const found = Array.isArray(domains) ? domains.find(x => x.hostname === domain && x.service === name) : null;
        bindingStatus = found ? (found.enabled === false ? "域名绑定已禁用" : "域名绑定已提交") : "未查到域名绑定";
      }
    } else {
      const project = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}`);
      result.project = !!project;
      const kvId = project.deployment_configs?.production?.kv_namespaces?.KV?.namespace_id;
      result.kvBinding = !!kvId && nsIds.has(kvId);
      if (domain) {
        const domains = await cf(token, `/accounts/${accountId}/pages/projects/${encodeURIComponent(name)}/domains`).catch(() => []);
        const found = (Array.isArray(domains) ? domains : []).find(x => x.name === domain);
        if (!found) bindingStatus = "未查到域名绑定";
        else if (found.status && found.status !== "active") bindingStatus = `域名状态 ${found.status}（证书/DNS 传播中）`;
        else bindingStatus = "域名绑定已生效";
      }
    }
  } catch (error) {
    result.domainReason = `项目查询失败：${error.message}`;
  }

  // Real reachability check: badge only turns check when the
  // hostname actually answers HTTPS (non-5xx). Workers is near-instant
  // (a few quick retries); Pages custom domains take 2-3 minutes
  // to propagate, so return pending and let the frontend poll
  // /api/domain-status without blocking the result box.
  const host = domain || new URL(url).hostname;
  const attempts = type === "worker" ? 3 : 1;
  let lastReason = bindingStatus || "等待域名生效";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const check = await checkDomainHttps(host);
    if (check.ready) {
      result.domain = true;
      result.domainStatus = "ready";
      result.domainReason = "";
      break;
    }
    lastReason = `${check.reason}${bindingStatus ? `；${bindingStatus}` : ""}`;
    if (attempt < attempts) await new Promise(r => setTimeout(r, 2000));
  }
  if (!result.domain) result.domainReason = lastReason;
  log(`验证：项目 ${result.project ? "✓" : "✗"}，存储 ${result.kvBinding ? "✓" : "✗"}，域名 ${result.domain ? "✓（HTTPS 已通）" : `未就绪（${result.domainReason}）`}`);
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

// Pages advanced mode (_worker.js in drag-upload zip): route /api/* to the
// handler above, everything else to static assets. Without this default
// export + ASSETS fallback, all requests enter the Worker and Cloudflare
// returns Error 1019 (compute loop). In functions/ mode this is unused.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return onRequest({ request, env, ctx });
    if (env?.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not Found", { status: 404 });
  }
};
