const $ = id => document.getElementById(id);
const logs = [];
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
  busy(true);
  try {
    $("status").textContent = "正在验证 Token...";
    await api("/api/verify", payload());
    const [accounts, zones] = await Promise.all([api("/api/accounts", payload()), api("/api/zones", payload())]);
    $("account").innerHTML = accounts.accounts.map(a => `<option value="${a.id}">${a.name} (${a.id})</option>`).join("");
    $("zone").innerHTML = `<option value="">不绑定自定义域名</option>` + zones.zones.map(z => `<option value="${z.name}">${z.name}</option>`).join("");
    $("status").textContent = "Token 有效";
    log(`已加载 ${accounts.accounts.length} 个账户、${zones.zones.length} 个 Zone`);
    await refreshResources();
    if (!$("projectName").value) await generateName();
  } catch (error) {
    $("status").textContent = "失败";
    log(`错误: ${error.message}`);
  } finally { busy(false); }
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
$("loadBtn").addEventListener("click", loadAccounts);
$("resourceBtn").addEventListener("click", () => refreshResources().catch(e => log(`错误: ${e.message}`)));
$("generateName").addEventListener("click", () => generateName().catch(e => log(`错误: ${e.message}`)));
$("deployBtn").addEventListener("click", deploy);
$("projectName").addEventListener("input", updateDomain);
$("zone").addEventListener("change", updateDomain);
