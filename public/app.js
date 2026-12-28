const $ = id => document.getElementById(id);
const logs = [];
let permissions = null;
const TOKEN_STORAGE_KEY = "cfpulse-deployer.apiToken";
const REMEMBER_STORAGE_KEY = "cfpulse-deployer.rememberToken";
function storageGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function storageSet(key, value) { try { localStorage.setItem(key, value); } catch {} }
function storageRemove(key) { try { localStorage.removeItem(key); } catch {} }
function updateClearTokenBtn() {
  $("clearTokenBtn").hidden = !storageGet(TOKEN_STORAGE_KEY);
}
function persistToken() {
  const remember = $("rememberToken").checked;
  storageSet(REMEMBER_STORAGE_KEY, remember ? "1" : "0");
  const token = $("apiToken").value.trim();
  if (remember && token) storageSet(TOKEN_STORAGE_KEY, token);
  else storageRemove(TOKEN_STORAGE_KEY);
  updateClearTokenBtn();
}
function initSavedToken() {
  const remember = storageGet(REMEMBER_STORAGE_KEY) !== "0";
  $("rememberToken").checked = remember;
  const saved = remember ? storageGet(TOKEN_STORAGE_KEY) : null;
  if (saved) {
    $("apiToken").value = saved;
    $("status").textContent = "已填入保存的 Token";
  } else if (!remember) {
    storageRemove(TOKEN_STORAGE_KEY);
  }
  updateClearTokenBtn();
}
function log(message) {
  logs.push(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${message}`);
  $("logs").textContent = logs.join("\n");
}
function payload(extra = {}) {
  return {
    apiToken: $("apiToken").value.trim(),
    accountId: $("account").value,
    deployMode: $("deployMode").value,
    deployType: $("deployType").value,
    projectName: $("projectName").value.trim(),
    uuid: $("accessId").value.trim(),
    adminSecret: $("adminSecret").value,
    kvId: $("kv").value,
    kvTitle: $("kvTitle").value.trim(),
    zone: $("zone").value,
    ...extra
  };
}
async function api(path, data) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) throw Error(result.error || `HTTP ${response.status}`);
  return result;
}
function busy(value) {
  for (const id of ["loadBtn", "resourceBtn", "deployBtn", "generateName"]) $(id).disabled = value;
}
function updateDomain() {
  const name = $("projectName").value.trim();
  const zone = $("zone").value;
  $("generatedDomain").value = name && zone ? `${name}.${zone}` : "";
}
async function loadAccounts() {
  persistToken();
  busy(true);
  try {
    $("status").textContent = "正在验证…";
    const first = await api("/api/verify", payload());
    renderPermissions(first.permissions);
    const [accounts, zones] = await Promise.all([api("/api/accounts", payload()), api("/api/zones", payload())]);
    $("account").innerHTML = accounts.accounts.map(a => `<option value="${a.id}">${a.name} (${a.id})</option>`).join("");
    $("zone").innerHTML = `<option value="">不绑定自定义域名</option>` + zones.zones.map(z => `<option value="${z.name}">${z.name}</option>`).join("");
    if ($("account").value) {
      const checked = await api("/api/verify", payload());
      renderPermissions(checked.permissions);
    }
    const missing = criticalMissing();
    $("status").textContent = missing.length ? `缺关键权限：${missing.join("、")}` : "验证通过，权限齐全";
    log(`已加载 ${accounts.accounts.length} 个账户、${zones.zones.length} 个域名`);
    await refreshResources();
    if (!$("projectName").value) await generateName();
  } catch (error) {
    $("status").textContent = "验证失败，见日志";
    log(`失败：${error.message}`);
  } finally { busy(false); }
}
function renderPermissions(list) {
  permissions = Array.isArray(list) ? list : null;
  const box = $("permList");
  if (!permissions) { box.hidden = true; box.innerHTML = ""; return; }
  const icon = { ok: "✓", missing: "✗", unknown: "?" };
  box.innerHTML = `<div class="perm-head">Token 权限</div>` + permissions.map(p => `
    <div class="perm-row perm-${p.status}">
      <span class="perm-icon">${icon[p.status] || "?"}</span>
      <span class="perm-name">${p.name}${p.critical ? "" : '<em class="perm-tag">自定义域名才需要</em>'}</span>${p.status === "missing" ? `<span class="perm-detail">建 Token 时勾选：${p.guide}</span>` : ""}
    </div>`).join("");
  box.hidden = false;
  const missing = permissions.filter(p => p.status === "missing").map(p => p.name);
  if (missing.length) log(`权限缺失：${missing.join("、")}`);
}
function criticalMissing() {
  if (!permissions) return [];
  const type = $("deployType").value;
  return permissions
    .filter(p => p.status === "missing" && p.critical && (p.key !== "pages" || type === "pages") && (p.key !== "workersScripts" || type === "worker"))
    .map(p => p.name);
}
async function refreshResources() {
  if (!$("account").value) return;
  const result = await api("/api/resources", payload());
  $("kv").innerHTML = `<option value="">自动创建</option>` + result.kv.map(x => `<option value="${x.id}">${x.title}</option>`).join("");
  log(`已有资源：存储 ${result.kv.length}，Workers ${result.workers.length}，Pages ${result.pages.length}`);
}
async function generateName() {
  const result = await api("/api/project-name", payload());
  $("projectName").value = result.projectName;
  updateDomain();
  log(`项目名称：${result.projectName}`);
}
async function deploy() {
  persistToken();
  const missing = criticalMissing();
  if (missing.length) {
    log(`缺关键权限（${missing.join("、")}），已停止部署。请补齐权限后重新验证。`);
    $("status").textContent = `缺关键权限：${missing.join("、")}`;
    return;
  }
  const zoneMissing = (permissions || []).filter(p => p.status === "missing" && !p.critical).map(p => p.name);
  if (zoneMissing.length && $("zone").value)
    log(`缺域名权限（${zoneMissing.join("、")}），绑定可能失败；不绑域名可正常部署。`);
  busy(true);
  domainCheck.seq++; domainCheck.polling = false; domainCheck.result = null;
  $("result").hidden = true;
  try {
    if (!$("projectName").value) await generateName();
    log("正在部署…");
    const result = await api("/api/deploy", payload());
    for (const line of result.logs || []) logs.push(line);
    $("logs").textContent = logs.join("\n");
    const domain = result.customDomain ? `https://${result.customDomain}` : result.url;
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const row = (label, value, copy) => `<span class="result-label">${label}</span><span class="result-value"><span class="val">${value}</span>${copy ? `<button type="button" class="copy-btn" data-copy="${esc(copy)}">复制</button>` : ""}</span>`;
    const badge = (label, state, id) => `<span ${id ? `id="${id}" ` : ""}class="badge ${state === true ? "ok" : state === "pending" ? "warn" : state === false ? "bad" : "na"}">${label} ${state === true ? "✓" : state === "pending" ? "传播中…" : state === false ? "✗" : "—"}</span>`;
    const sub = result.uuid ? `${domain}/${result.uuid}/sub` : "";
    $("result").innerHTML = `<div class="result-title">部署完成</div><div class="result-grid">` +
      row("项目", esc(result.projectName)) +
      row("访问地址", `<a href="${esc(domain)}" target="_blank" rel="noreferrer">${esc(domain)}</a>`, domain) +
      (result.uuid
        ? row("访问标识", esc(result.uuid), result.uuid) + row("服务地址", esc(sub), sub)
        : row("访问标识", "保留原值")) +
      row("存储", esc(result.kv?.title || "保留原绑定")) +
      `<span class="result-label">验证</span><span class="result-value"><span class="badges">${badge("项目", !!result.verification?.project)}${badge("存储", !!result.verification?.kvBinding)}${badge("域名", result.verification?.domain ? true : "pending", "domainBadge")}</span></span>` +
      (result.verification?.domain ? "" : `<span class="result-label">域名状态</span><span class="result-value"><span class="val" id="domainStatusText">${esc(`传播中：${result.verification?.domainReason || "等待生效"}`)}</span><button type="button" class="copy-btn" id="domainRecheckBtn">重新检查</button></span>`) +
      `</div>`;
    $("result").hidden = false;
    if (!result.verification?.domain) pollDomain(result);
  } catch (error) {
    log(`部署失败：${error.message}`);
  } finally { busy(false); }
}

async function browserDomainReady(host) {
  // Direct check from the user's browser: backend Worker fetch
  // to a same-account proxied hostname can fail (522/1019/DNS
  // not yet synced at the edge) while the domain already works
  // for real visitors. CORS fetch of CFPulse /healthz reads the
  // real status code: only 200 means ready. A 522 propagation
  // error page has no CORS header, so the fetch throws and we
  // keep waiting -- it can never be mistaken for ready. Old
  // instances without /healthz also throw here and fall back
  // to the backend check racing alongside.
  try {
    const r = await fetch(`https://${host}/healthz?verify=${Date.now()}`, {
      mode: "cors", cache: "no-store",
      signal: AbortSignal.timeout(8000)
    });
    return r.status === 200;
  } catch { return false; }
}

// Domain verification state: the result box keeps a
// 「重新检查」button while the domain is not ready. During
// propagation it runs one immediate check; after a timeout it
// reruns a full verification round (Workers quick / Pages
// 3-minute poll) so the user is never stuck not knowing the
// current state. A sequence counter cancels stale poll loops
// when a manual check succeeds or a new round starts.
let domainCheck = { result: null, polling: false, seq: 0 };

function domainHost(result) {
  return result?.customDomain || (() => { try { return new URL(result.url).hostname; } catch { return ""; } })();
}
function setRecheckBtn(text, disabled, hidden) {
  const btn = $("domainRecheckBtn");
  if (!btn) return;
  btn.textContent = text;
  btn.disabled = !!disabled;
  btn.hidden = !!hidden;
}
function markDomainReady(via) {
  domainCheck.polling = false;
  domainCheck.seq++; // cancel any running poll loop
  const badge = $("domainBadge");
  if (badge) { badge.className = "badge ok"; badge.textContent = "域名 ✓"; }
  const text = $("domainStatusText");
  if (text) text.textContent = `已生效（${via}）`;
  setRecheckBtn("重新检查", false, true);
  log(`域名已生效（${via}）`);
}
async function checkDomainOnce(host) {
  // Browser-direct and backend checks race; either succeeding
  // means the domain is live.
  const [browserOk, backend] = await Promise.all([
    browserDomainReady(host),
    api("/api/domain-status", { ...payload(), domain: host }).catch(() => null)
  ]);
  if (browserOk) return { ready: true, via: "浏览器直连已通" };
  if (backend?.ready) return { ready: true, via: "HTTPS 已通" };
  return { ready: false, reason: backend?.reason || "等待生效" };
}

async function pollDomain(result) {
  const host = domainHost(result);
  if (!host) return;
  domainCheck.result = result;
  const seq = ++domainCheck.seq;
  domainCheck.polling = true;
  const isPages = result.deployType === "pages";
  // Workers custom domains resolve almost immediately: quick
  // health check only (a few retries over ~15s), no long poll
  // that misreports a live domain as not ready. Pages domains
  // propagate for 2-3 minutes and 522 until ready, so poll
  // strictly until /healthz really returns 200.
  const deadline = Date.now() + (isPages ? 180000 : 15000);
  if (isPages) log("Pages 自定义域名生效预计 2-3 分钟，正在等待验证…");
  const badge = $("domainBadge");
  if (badge) { badge.className = "badge warn"; badge.textContent = "域名 传播中…"; }
  setRecheckBtn("重新检查", false, false);
  while (Date.now() < deadline) {
    const check = await checkDomainOnce(host);
    if (seq !== domainCheck.seq) return; // superseded / already ready
    if (check.ready) { markDomainReady(check.via); return; }
    const text = $("domainStatusText");
    if (text) text.textContent = `传播中：${check.reason}${isPages ? "，预计 2-3 分钟" : ""}`;
    await new Promise(r => setTimeout(r, isPages ? 10000 : 3000));
    if (seq !== domainCheck.seq) return;
  }
  if (seq !== domainCheck.seq) return;
  domainCheck.polling = false;
  if (badge) { badge.className = "badge bad"; badge.textContent = "域名 未就绪"; }
  const text = $("domainStatusText");
  if (text) text.textContent = "未就绪：等待超时，可点重新检查，或检查域名绑定与 DNS";
  setRecheckBtn("重新检查", false, false);
  log("域名等待超时，未就绪（可重新检查）");
}

async function recheckDomain() {
  const result = domainCheck.result;
  const host = domainHost(result);
  if (!result || !host) return;
  if (domainCheck.polling) {
    // Propagation in progress: one immediate manual check
    // without disturbing the running poll round.
    setRecheckBtn("检查中…", true, false);
    log("手动检查域名状态…");
    const check = await checkDomainOnce(host);
    if (check.ready) { markDomainReady(check.via); return; }
    const text = $("domainStatusText");
    if (text) text.textContent = `传播中：${check.reason}${result.deployType === "pages" ? "，预计 2-3 分钟" : ""}`;
    setRecheckBtn("重新检查", false, false);
    log(`域名仍在传播中：${check.reason}`);
    return;
  }
  // Timed out (or idle): rerun a full verification round.
  log("重新检查域名状态…");
  const text = $("domainStatusText");
  if (text) text.textContent = "传播中：正在重新检查…";
  pollDomain(result);
}
$("apiToken").addEventListener("input", persistToken);
$("rememberToken").addEventListener("change", () => {
  persistToken();
  $("status").textContent = $("rememberToken").checked ? "已开启记住 Token" : "已关闭，保存已清除";
});
$("clearTokenBtn").addEventListener("click", () => {
  storageRemove(TOKEN_STORAGE_KEY);
  $("apiToken").value = "";
  updateClearTokenBtn();
  $("status").textContent = "已清除保存的 Token";
  log("已清除保存的 Token");
});
initSavedToken();
$("result").addEventListener("click", async e => {
  if (e.target.closest("#domainRecheckBtn")) { recheckDomain(); return; }
  const btn = e.target.closest(".copy-btn");
  if (!btn) return;
  try { await navigator.clipboard.writeText(btn.dataset.copy); }
  catch {
    const ta = document.createElement("textarea");
    ta.value = btn.dataset.copy; document.body.appendChild(ta);
    ta.select(); document.execCommand("copy"); ta.remove();
  }
  btn.textContent = "已复制";
  setTimeout(() => { btn.textContent = "复制"; }, 1200);
});
$("loadBtn").addEventListener("click", loadAccounts);
$("resourceBtn").addEventListener("click", () => refreshResources().catch(e => log(`失败：${e.message}`)));
$("generateName").addEventListener("click", () => generateName().catch(e => log(`失败：${e.message}`)));
$("deployBtn").addEventListener("click", deploy);
$("projectName").addEventListener("input", updateDomain);
$("zone").addEventListener("change", updateDomain);
