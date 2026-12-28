import json, sys, hashlib, base64, mimetypes, urllib.request, urllib.error, zipfile, io
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

BASE = "https://api.cloudflare.com/client/v4"
PROJECT = "cfpulse-deployer"
ZIP = "/home/hatch/workspace/your_files/cfpulse-deployer-pages.zip"

def req(method, path, data=None, ctype=None, auth=True, bearer=None):
    r = urllib.request.Request(BASE + path, data=data, method=method)
    if ctype: r.add_header("Content-Type", ctype)
    if bearer: r.add_header("Authorization", "Bearer " + bearer)
    elif auth: add_surrogate_to_request(r, "custom.cloudflare-deployer", allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            body = resp.read()
            try: return resp.status, json.loads(body)
            except Exception: return resp.status, {"raw_len": len(body)}
    except urllib.error.HTTPError as e:
        body = e.read()
        try: return e.code, json.loads(body)
        except Exception: return e.code, {"raw": body[:500].decode(errors="ignore")}

s, d = req("GET", "/accounts?per_page=50")
acct = d["result"][0]["id"]
s, d = req("GET", f"/accounts/{acct}/pages/projects/{PROJECT}")
print("project", s, d.get("success"), (d.get("result") or {}).get("name"))
if not d.get("success"): print(json.dumps(d)[:800]); sys.exit(1)

files = {}
worker = None
with zipfile.ZipFile(ZIP) as z:
    for name in z.namelist():
        if name.endswith("/"):
            continue
        if name == "_worker.js":
            worker = z.read(name)  # advanced mode: attach to deployment, never as asset
        else:
            files["/" + name] = z.read(name)
assert worker and b"export default" in worker
manifest = {}
payloads = []
for path, data in files.items():
    h = hashlib.md5(data).hexdigest()
    manifest[path] = h
    payloads.append({"key": h, "value": base64.b64encode(data).decode(),
                     "metadata": {"contentType": mimetypes.guess_type(path)[0] or "application/octet-stream"},
                     "base64": True})
print("files", {k: len(v) for k, v in files.items()})

s, d = req("GET", f"/accounts/{acct}/pages/projects/{PROJECT}/upload-token")
print("upload-token", s, d.get("success"))
jwt = (d.get("result") or {}).get("jwt")
if not jwt: print(json.dumps(d)[:800]); sys.exit(1)

hashes = list(manifest.values())
s, d = req("POST", "/pages/assets/check-missing", json.dumps({"hashes": hashes}).encode(), "application/json", bearer=jwt)
missing = (d.get("result") or []) if d.get("success") else hashes
print("check-missing", s, d.get("success"), "missing", len(missing))
if missing:
    up = [p for p in payloads if p["key"] in missing]
    s, d = req("POST", "/pages/assets/upload", json.dumps(up).encode(), "application/json", bearer=jwt)
    print("upload", s, d.get("success"), d.get("errors"))
    if not d.get("success"): sys.exit(1)
s, d = req("POST", "/pages/assets/upsert-hashes", json.dumps({"hashes": hashes}).encode(), "application/json", bearer=jwt)
print("upsert", s, d.get("success"), d.get("errors"))

import uuid
boundary = "----" + uuid.uuid4().hex
def part(name, data, filename=None, ctype=None):
    h = f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\""
    if filename: h += f"; filename=\"{filename}\""
    h += "\r\n"
    if ctype: h += f"Content-Type: {ctype}\r\n"
    return (h + "\r\n").encode() + data + b"\r\n"
body = (part("manifest", json.dumps(manifest).encode())
        + part("_worker.js", worker, "_worker.js", "application/javascript+module")
        + part("branch", b"main") + f"--{boundary}--\r\n".encode())
s, d = req("POST", f"/accounts/{acct}/pages/projects/{PROJECT}/deployments", body, f"multipart/form-data; boundary={boundary}")
res = d.get("result") or {}
print("deployment", s, d.get("success"), res.get("id"), res.get("url"), d.get("errors"))
