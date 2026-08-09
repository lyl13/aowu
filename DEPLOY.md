# 中药电子开方系统 · 云服务器部署手册

> 部署形态（已定）：**方案 B（nginx 反代）**。
> 前端静态文件由 nginx 托管，nginx 把 `/api` 反向代理给后端，并在 nginx 层挂 **HTTPS 证书**。
> 后端监听 `127.0.0.1` 即可（只对 nginx 开放），不直接对外暴露。
> **域名已定：`qindiyuan.com`**（已填入下文 nginx/CORS/证书等配置）。备案主体公司待定。

---

## 一、总体架构

```
用户浏览器
   │  https://qindiyuan.com/
   ▼
服务器 nginx (80 → 443, 挂 HTTPS 证书)
   ├── /           → 前端静态文件（download-package）
   └── /api/...    → 反代到后端 127.0.0.1:3000
                       └── 后端接 PostgreSQL
```

要点：
- **同源**：前端通过 `https://qindiyuan.com/api/...` 直接访问，与页面同域，**浏览器无跨域问题**（CORS 主要留给以后 API 直连场景）。
- 后端**不对外**（防火墙只开放 80/443），数据库 5432 **绝不对公网开放**。

---

## 二、服务器环境准备

以 Ubuntu 22.04/24.04 LTS 为例。

```bash
# 系统更新
sudo apt update && sudo apt upgrade -y

# 1. Node.js 22+（用官方源）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # 应 >= 22

# 2. PostgreSQL 17
sudo apt install -y postgresql postgresql-contrib
systemctl enable --now postgresql

# 3. nginx
sudo apt install -y nginx
systemctl enable --now nginx

# 4. pm2（后端进程守护，自动拉起）
sudo npm install -g pm2
```

---

## 三、数据库创建

```bash
sudo -u postgres psql
```
在 psql 里执行（**密码要换成强密码，勿用 change-me**）：
```sql
CREATE USER herbal WITH PASSWORD '数据库强密码';
CREATE DATABASE herbal_clinic OWNER herbal;
\q
```

> RLS（多租户行级隔离）已启用：应用连接账号 `herbal` 仍能正常读写（RLS 由 `app.org_id` 上下文控制，见 `docs/TRANSACTION_L1.md` 与 `HANDOFF.md`）。务必为 `herbal` 以上密码创建对应的 `DATABASE_URL`。

---

## 四、前端文件（nginx 托管）

1. 把 `download-package/`（`index.html` + `assets/`）上传/同步到服务器，例如 `/var/www/herbal`。
2. ✅ **前端已对接后端 API**：`download-package/index.html`（单文件内联逻辑）已对接真实后端 `/api/*`（登录/患者/处方/理疗/成员管理/企业后台等），仅少量 localStorage 作缓存/离线兜底。API 地址默认同源走 nginx 反代，无需额外配置。

---

## 五、后端部署

```bash
# 进入后端目录（或服务器上的项目副本 backend/）
cd backend
npm ci                    # 按锁文件安装依赖
npm run build             # 编译到 dist/ + 复制 migrations
```

### 配置环境变量（/路径/backend/.env）
> `.env` 不会被提交（已被 .gitignore 排除），在服务器上手动创建。模板如下：

```bash
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
DATABASE_URL=postgres://herbal:数据库强密码@127.0.0.1:5432/herbal_clinic
# JWT_SECRET 必须是 ≥32 字符的强随机串，生成：openssl rand -base64 48
JWT_SECRET=请替换为强随机密文
ACCESS_TOKEN_MINUTES=30
# CORS：nginx 反代后同源，可保留 API 直连白名单。逗号分隔多域。
CORS_ORIGIN=https://qindiyuan.com
# nginx 仅从本机反代时，信任其 X-Forwarded-* 以记录真实客户端 IP 并正确限流
TRUST_PROXY=true
# 单进程托管静态文件：方案 B 用 nginx，这里保持 false
SERVE_STATIC=false
```

> 后端监听 `127.0.0.1`，仅 nginx 能访问，接口不对外裸奔。

### 初始化数据库 + 启动进程
```bash
npm run db:migrate
# 生产环境禁止执行 npm run db:seed（会灌入演示机构与演示账号）。
# 正式企业管理员、诊所管理员、药品目录与价格须在 HTTPS 验收后，
# 按 docs/生产初始化审批包.md 审批并通过受控流程创建/导入。
pm2 start dist/src/server.js --name herbal-backend
pm2 save
pm2 startup         # 开机自启，按提示执行输出的命令
```

---

## 六、nginx 反代 + HTTPS

### 1) 域名解析
把域名 A 记录指向服务器公网 IP。

### 2) 申请 HTTPS 证书（Let's Encrypt）
```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d qindiyuan.com     # 会自动改写 nginx 配置并挂证书/续期
```

### 3) nginx 配置（`/etc/nginx/sites-available/herbal.conf`）
```nginx
server {
    listen 80;
    server_name qindiyuan.com;
    # 把 HTTP 全部跳转 HTTPS（certbot 通常已处理）
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name qindiyuan.com;

    ssl_certificate     /etc/letsencrypt/live/qindiyuan.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/qindiyuan.com/privkey.pem;

    client_max_body_size 20m;   # 以便日后上传处方图（当前未接对象存储）

    # 前端静态文件
    root /var/www/herbal;
    index index.html;

    # 后端 API 反代
    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # 上传文件必须交给后端鉴权读取；不要将 backend/uploads 作为 nginx 公共目录暴露。
    location /uploads/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # 前端 SPA 路由回退（如需要）
    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

> 后端已 `trustProxy: true`，能正确读取 `X-Forwarded-*`。启用：
```bash
sudo ln -s /etc/nginx/sites-available/herbal.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

---

## 七、数据库备份（上线硬性要求）

### 每日自动备份到服务器本地 + 异地（可选）
创建 `/usr/local/bin/backup-herbal.sh`：
```bash
#!/usr/bin/env bash
set -euo pipefail
STAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_DIR=/var/backups/herbal
mkdir -p "$BACKUP_DIR"
# 需为本机备份创建专用角色，或用系统 postgres 免密：
sudo -u postgres pg_dump herbal_clinic | gzip > "$BACKUP_DIR/herbal_$STAMP.sql.gz"
# 保留最近 14 份
ls -1t "$BACKUP_DIR"/*.sql.gz 2>/dev/null | tail -n +15 | xargs -r rm -f
```
```bash
chmod +x /usr/local/bin/backup-herbal.sh
sudo crontab -e
# 每天 03:00 执行：
0 3 * * * /usr/local/bin/backup-herbal.sh
```

> ⚠️ **必须做一次恢复演练**：拿一份备份在隔离测试库还原确认可用，别等出事故才发现备份没配好。当前服务器已采用 PostgreSQL custom dump (`pg_dump -Fc`) 时，请使用 `docs/数据库备份恢复演练.md` 的 `pg_restore` 流程，不要把 custom dump 当作 SQL 文本直接执行。

---

## 八、防火墙与安全

```bash
# 仅开放 http/https；后端 3000、数据库 5432 不对公网
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw default deny incoming
sudo ufw enable
```

其它建议：
- 数据库连接仅允许本机（现在 `DATABASE_URL` 用 `127.0.0.1` 已满足，勿绑 `0.0.0.0`）。
- `JWT_SECRET` 用强随机密文，绝对不进代码库。
- 生产环境 `NODE_ENV=production`（后端 logger 用 JSON，便于 nginx/pm2 日志采集）。

---

## 九、生产数据初始化与演示数据处理

`db:seed` 仅限本地演示/测试环境，会灌入演示机构；生产环境禁止执行。若历史环境曾执行过，正式上线前必须清掉：
- 机构：`demo`、`001`；企业账号 `enterprise`
- 账号：`clinic`、`enterprise`、`123` 等
- 对应 `audit_logs`
- **保留**：`drugs` 药品基础目录（可复用）
- 密码示例 `ChangeMe123!` 一律不可保留

> ⚠️ 迁移 `027` 之后，企业账号（`organization_id IS NULL`）受保护：**至多一个、且不可删除/停用**（防止误删线上唯一超管）。
> 因此清理**演示 `enterprise` 账号**时，需先临时放行（在 psql 会话里）：
> ```bash
> sudo -u postgres psql -d herbal_clinic -c "SET app.bypass_enterprise_guard='true'; BEGIN; ...删除 enterprise 相关行...; COMMIT;"
> ```
> 正式生产环境的企业账号应自建，不再经 `db:seed` 演示账号。

按外键顺序删：`audit_logs` → `users` → `organizations`（可复用 `docs/_archive/handoff/GIT_交接文档_2026-08-05.md` 的事务脚本）。

正式生产库为空时，不需要也不得先 seed 再清理；完成 HTTPS 验收后，使用 `docs/生产初始化审批包.md` 完成企业账号、首诊所、正式药品目录与价格的审批、线下凭据交付和受控初始化。

---

## 十、健康检查与验证上线

- 后端健康：`curl https://qindiyuan.com/api/health` 或服务器本机 `curl http://127.0.0.1:3000/health`
- 前端：浏览器打开 `https://qindiyuan.com/` 应看到登录页。
- 全流程冒烟：登录 → 建患者 → 完成接诊 → 查看处方/统计。
- 观察 `pm2 logs herbal-backend` 无异常，`.env` 无误配。

---

## 附：部署 Checklist

- [ ] 域名已解析到服务器公网 IP
- [ ] Node 22 / PostgreSQL / nginx / pm2 已装
- [ ] 数据库已建且用强密码
- [ ] 前端 `download-package` 已上传（`index.html` 已对接后端 `/api/*`）
- [ ] 后端 `.env` 已配（HOST=127.0.0.1、新 JWT_SECRET、生产 DATABASE_URL）
- [ ] `npm ci && npm run build && db:migrate`（生产环境不执行 `db:seed`）
- [ ] HTTPS 证书已申请（certbot）
- [ ] nginx 反代配置验证 `nginx -t`
- [ ] 已配置 `TRUST_PROXY=true`，并从浏览器验证审计日志/限流使用真实客户端 IP
- [ ] `/uploads/` 已反代到后端；本机构可访问上传文件、其他机构访问返回 403
- [ ] 防火墙只开 80/443
- [ ] 数据库自动备份 + 恢复演练
- [ ] 未执行 `db:seed`；如历史执行过，演示数据已清理
- [ ] 已按 `docs/生产初始化审批包.md` 审批并完成正式初始化
- [ ] 全流程冒烟通过
