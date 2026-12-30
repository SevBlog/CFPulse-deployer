# CFPulse Deployer

CFPulse 自动部署工具。Web 一键部署流程：

- Cloudflare Workers / Pages 两种部署类型
- 新建 / 更新已有项目
- 自动生成随机项目名和 UUID
- 自动创建或复用 KV，绑定名固定为 `KV`
- `UUID`、`ADMIN_SECRET` 使用 Secret 写入
- Workers 自动启用 `workers.dev` 并设置每 20 分钟 Cron
- Pages 使用 Direct Upload 部署 `dist/_worker.js` 等价文件
- 自动绑定随机子域：Workers Custom Domain 直接绑定 Worker，Pages Custom Domain + CNAME
- 部署后验证项目、KV 绑定和域名绑定
- 部署时优先从 CFPulse GitHub `main` 分支读取最新 `worker.js`，CFPulse 更新后无需重新部署 Deployer；GitHub 读取失败时自动使用内置源码兜底

## 部署 Deployer 本身

Deployer 是一个 Cloudflare Pages 项目，API 在 `functions/api/[[path]].js`，静态页面在 `public/`。

### 1. 准备

安装 Node.js LTS，解压本项目，在目录中打开 PowerShell 或终端。

### 2. 登录 Cloudflare

```powershell
npx wrangler login
npx wrangler whoami
```

### 3. 创建 Pages 项目

```powershell
npx wrangler pages project create cfpulse-deployer --production-branch main
```

### 4. 部署

```powershell
npx wrangler pages deploy public --project-name cfpulse-deployer --branch main --commit-dirty=true
```

打开输出的 `https://cfpulse-deployer.pages.dev/`。

### 5. 绑定 Deployer 自定义域名（可选）

Cloudflare 控制台 → **Workers & Pages** → `cfpulse-deployer` → **Custom domains** → **Set up a custom domain**，填写自己的子域。

## 使用 Deployer 部署 CFPulse

### 1. 创建 Cloudflare API Token

Cloudflare 控制台 → 右上角头像 → **My Profile** → **API Tokens** → **Create Token** → **Create Custom Token**。

权限按下面添加：

| 类型 | 权限 |
| --- | --- |
| Account | Workers Scripts Edit |
| Account | Workers KV Storage Edit |
| Account | Cloudflare Pages Edit |
| Account | Account Settings Read |
| Zone | Workers Routes Edit |
| Zone | DNS Edit |
| Zone | Zone Read |

Account Resources 选择目标账号；Zone Resources 选择要绑定域名的 Zone。只部署 `workers.dev` / `pages.dev`、不绑自定义域名时，可不给 Zone 权限。

Token 只在页面本次请求中使用，Deployer 不保存 Token。不要把 Token 发到聊天、截图或公开仓库。

### 2. 加载账户

打开 Deployer，粘贴 API Token，点击 **验证并加载账户**。页面会加载 Account、Zone、KV、Workers 和 Pages 资源，并自动生成项目名。

### 3. 选择部署参数

- **部署模式**：第一次选“新建”；已有 CFPulse 项目升级代码选“更新已有项目”。
- **部署类型**：
  - `Workers`：带 Cron 预热，推荐正式使用。
  - `Pages`：无 Cron，默认请求内同步处理。
- **项目名称**：自动生成，也可改成小写字母、数字和连字符。
- **UUID**：新建留空自动生成；更新留空保留原 UUID。
- **ADMIN_SECRET**：至少 8 位，不能与 UUID 相同；更新留空保留原值。
- **KV**：选“自动创建 KV”，或复用已有 KV。更新模式不选 KV 时保留原绑定。
- **自定义域名 Zone**：选择 Zone 后自动生成 `项目名称.Zone`；不选则只用 `workers.dev` 或 `pages.dev`。

### 4. 开始部署

点击 **开始部署**，等待日志完成。成功后页面显示项目名、访问地址、访问标识、服务地址、KV 和验证结果。

立即保存 UUID 和管理口令。管理入口：

```text
https://你的域名/<UUID>
```

服务地址：

```text
https://你的域名/<UUID>/sub
```

### 5. 验证

1. 打开根路径，预期返回登录页。
2. 用访问标识或管理口令进入管理页。
3. 复制服务地址，在手机和电脑上更新一次。
4. 连接后测试网页和视频。

## CFPulse 源码同步

Deployer 每次部署时都会优先从 CFPulse GitHub `main` 分支读取最新 `worker.js`：

```text
https://raw.githubusercontent.com/lucas8864/CFPulse/main/worker.js
```

因此 CFPulse 主项目更新并推送到 GitHub 后，Deployer 下次部署会自动使用新代码，不需要再手动同步或重新部署 Deployer。部署日志会显示实际读取到的 CFPulse 版本和源码大小。

仓库同时提供 GitHub Actions 工作流 `.github/workflows/sync-cfpulse-source.yml`：每小时检查一次 CFPulse `main` 分支，也可手动运行；发现 `worker.js` 变化时，自动更新 `public/sources/worker.js` 并提交。这样内置兜底源码也会保持同步。

`public/sources/worker.js` 只作为兜底：GitHub 暂时无法访问、源码校验失败时，Deployer 会改用内置源码继续部署，并在日志中明确提示。

更新已有 CFPulse 项目时，在 Deployer 页面选择“更新已有项目”，填写原项目名，UUID 和 ADMIN_SECRET 留空，点击部署。KV 配置保留。

## 本地开发

```powershell
npm install
npm run check
npm run dev
```

`npm run dev` 使用 Wrangler Pages 本地环境运行静态页面和 Functions。

## ☕ 请喝咖啡

CFPulse 与部署工具免费开源、持续迭代。如果帮到了你，欢迎请作者喝杯咖啡：[☕ Buy Me a Coffee](https://coffee-tip.pages.dev)（Ko-fi / PayPal / USDT 均可，打赏可登记上榜）。

## 安全说明

- API Token、UUID、ADMIN_SECRET 不写入仓库。
- Deployer 后端不保存 Token，只转发到 Cloudflare API。
- Workers 自定义域名使用 Custom Domain 绑定，不创建 Worker Route；旧版 Route + AAAA `100::` 会在更新同一项目时自动迁移。已有真实 A、AAAA 或冲突 CNAME 时停止并报错，不覆盖现有业务。
- 部署结果页会显示 访问标识和完整服务地址，不要截图公开。
- 公开部署 Deployer 时，建议给 Deployer 域名加 Cloudflare Access，只允许自己访问。

## 项目结构

```text
cfpulse-deployer/
├── functions/api/[[path]].js   # Cloudflare API 部署后端
├── public/
│   ├── index.html              # Web UI
│   ├── app.js
│   ├── styles.css
│   └── sources/worker.js       # 内置兜底源码
├── scripts/sync-source.mjs     # 同步 CFPulse 源码
├── package.json
├── wrangler.toml
└── README.md
```
