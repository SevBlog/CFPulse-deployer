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
    $("status").textContent = "已填入本机保存的 Token，可直接验证";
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
    uuid: $("uuid").value.trim(),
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
    $("status").textContent = "正在验证 Token...";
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
    $("status").textContent = missing.length ? `Token 有效，但缺关键权限: ${missing.join("、")}` : "Token 有效，关键权限齐全";
    log(`已加载 ${accounts.accounts.length} 个账户、${zones.zones.length} 个 Zone`);
    await refreshResources();
    if (!$("projectName").value) await generateName();
  } catch (error) {
    $("status").textContent = "失败";
    log(`错误: ${error.message}`);
  } finally { busy(false); }
}
function renderPermissions(list) {
  permissions = Array.isArray(list) ? list : null;
  const box = $("permList");
  if (!permissions) { box.hidden = true; box.innerHTML = ""; return; }
  const icon = { ok: "✓", missing: "✗", unknown: "?" };
  box.innerHTML = `<div class="perm-head">TOKEN 权限检查</div>` + permissions.map(p => `
    <div class="perm-row perm-${p.status}">
      <span class="perm-icon">${icon[p.status] || "?"}</span>
      <span class="perm-name">${p.name}${p.critical ? "" : '<em class="perm-tag">自定义域名才需要</em>'}</span>
      <span class="perm-detail">${p.status === "missing" ? `建 Token 时勾选：${p.guide}` : (p.detail || "")}</span>
    </div>`).join("");
  box.hidden = false;
  const missing = permissions.filter(p => p.status === "missing").map(p => p.name);
  if (missing.length) log(`权限缺失: ${missing.join("、")}（见 01 卡片清单）`);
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
  $("kv").innerHTML = `<option value="">自动创建 KV</option>` + result.kv.map(x => `<option value="${x.id}">${x.title}</option>`).join("");
  log(`资源: KV ${result.kv.length}，Workers ${result.workers.length}，Pages ${result.pages.length}`);
}
async function generateName() {
  const result = await api("/api/project-name", payload());
  $("projectName").value = result.projectName;
  updateDomain();
  log(`项目名称: ${result.projectName}`);
}
async function deploy() {
  persistToken();
  const missing = criticalMissing();
  if (missing.length) {
    log(`已阻止部署：缺关键权限 ${missing.join("、")}。请按 01 卡片清单重建 Token 后重新验证。`);
    $("status").textContent = `缺关键权限: ${missing.join("、")}`;
    return;
  }
  const zoneMissing = (permissions || []).filter(p => p.status === "missing" && !p.critical).map(p => p.name);
  if (zoneMissing.length && $("zone").value)
    log(`警告：缺 ${zoneMissing.join("、")}，自定义域名绑定可能失败；不绑域名可正常部署 workers.dev/pages.dev。`);
  busy(true);
  $("result").hidden = true;
  try {
    if (!$("projectName").value) await generateName();
    log("正在部署，请勿关闭页面...");
    const result = await api("/api/deploy", payload());
    for (const line of result.logs || []) logs.push(line);
    $("logs").textContent = logs.join("\n");
    const domain = result.customDomain ? `https://${result.customDomain}` : result.url;
    $("result").innerHTML = `<strong>部署完成</strong><br>项目: ${result.projectName}<br>地址: <a href="${domain}" target="_blank" rel="noreferrer">${domain}</a>` +
      (result.uuid ? `<br>UUID: <code>${result.uuid}</code><br>订阅: <code>${domain}/${result.uuid}/sub</code>` : "<br>UUID: 保留原值") +
      `<br>KV: ${result.kv?.title || "保留原绑定"}<br>验证: ${JSON.stringify(result.verification)}`;
    $("result").hidden = false;
  } catch (error) {
    log(`部署失败: ${error.message}`);
  } finally { busy(false); }
}
$("apiToken").addEventListener("input", persistToken);
$("rememberToken").addEventListener("change", () => {
  persistToken();
  $("status").textContent = $("rememberToken").checked ? "已开启记住 Token（仅存本机浏览器）" : "已关闭记住 Token，本机保存已清除";
});
$("clearTokenBtn").addEventListener("click", () => {
  storageRemove(TOKEN_STORAGE_KEY);
  $("apiToken").value = "";
  updateClearTokenBtn();
  $("status").textContent = "已清除本机保存的 Token";
  log("已清除本机保存的 Token");
});
initSavedToken();
$("loadBtn").addEventListener("click", loadAccounts);
$("resourceBtn").addEventListener("click", () => refreshResources().catch(e => log(`错误: ${e.message}`)));
$("generateName").addEventListener("click", () => generateName().catch(e => log(`错误: ${e.message}`)));
$("deployBtn").addEventListener("click", deploy);
$("projectName").addEventListener("input", updateDomain);
$("zone").addEventListener("change", updateDomain);
