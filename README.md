# Coco-IM

> 一间给熟悉的人留着的数字客厅。Rust 服务端 + Electron 桌面客户端的小团队即时通讯系统。

[![Rust](https://img.shields.io/badge/Rust-1.98.1-173f37)](server/Cargo.toml) [![Electron](https://img.shields.io/badge/Electron-38.8.6-173f37)](client/package.json) [![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17.12-173f37)](deploy/docker-compose.yml) [![Redis](https://img.shields.io/badge/Redis-7.2.8-e97257)](deploy/docker-compose.yml) [![RabbitMQ](https://img.shields.io/badge/RabbitMQ-4.0-e97257)](deploy/docker-compose.yml)

**当前状态：M0–M6 全部完成。** Rust 即时通讯后端运行在 `192.168.0.107:28080`，依赖容器健康，Electron 双客户端对真实后端完成注册、加好友、单聊/群聊实时收发、离线补拉、自动重连、退出再登录的真实桌面验收。

![真实 Electron 双客户端 E2E：断线重连后补拉离线消息](docs/screenshots/m5-electron-e2e.png)

## 交付内容

| 能力 | 说明 |
|---|---|
| 账号与安全 | 注册、登录、/me 资料、HS256 JWT（24h、服务端固定算法）、Argon2id 加盐哈希、统一错误、严格 JSON；JWT 只在渲染进程 `sessionStorage` |
| 好友 | 精确用户名搜索、申请/收件/发件/接受/拒绝、好友列表与在线点、删除；接受事务自动创建唯一单聊；重复申请唯一索引防重 |
| 会话与群聊 | 单聊、群列表/历史、创建群（≤200 人）、群主邀请/移除/转让、退出、重新加入；普通成员管理操作被拒绝；退群后历史不可再读、不可再发 |
| 消息 | 文本消息（≤8192 UTF-8 字节）；WS 与 REST 共用发送服务；每会话 seq 严格递增；`(sender, client_msg_id)` 幂等；原文保留；历史前后双向游标分页；已读水位单调；离线消息持久补拉 |
| 实时 | `/api/v1/ws` 首帧认证，5s 超时/无效 token 返回错误并以 4001 关闭；JSON ping/pong；在线状态为 Redis ZSET 75s 租约（多连接引用计数、断开清理）；Hub 提交后推送 |
| 可靠异步 | 消息、会话摘要更新、Outbox 事件同一 PostgreSQL 事务；独立 Publisher 发布到持久 direct exchange + quorum queue，publisher confirm 后标记；独立 Consumer 手动 ack，按消息 ID 幂等投影；失败退避重试；实时 ACK 不等 broker |
| 客户端 | Electron 38（`contextIsolation`、`sandbox`、禁用 `nodeIntegration`、最小 preload、CSP/导航限制）+ React 19 + TypeScript strict；中文桌面设计、会话/联系人/群管理、乐观发送与失败同 id 重试、WebSocket 指数退避自动重连与增量补拉、未读、在线状态 |
| 运维 | `/health/live`、`/health/ready` 真实探测 PostgreSQL/Redis/broker 并返回 `async` 计数；结构化日志；Docker Compose 健康检查；远程 Cargo 容器与发布版进程管理脚本 |

## 架构

```text
Electron renderer (React/TS) ──REST + JWT──┐       ┌─ PostgreSQL 17 (authority)
        │                                  ├─ axum ─┤   users / friends / conversations / messages
        └─ WebSocket /api/v1/ws ───────────┘        ├─ Redis 7 (presence ZSET leases)
                                                   └─ Outbox publisher ──▶ RabbitMQ 4 quorum queue
                                                                │
                                            PostgreSQL ◀─ idempotent Consumer (projection + processed_events)
```

- 权威消息先落 PostgreSQL 后 ACK；实时推送是 best-effort，断线补拉以每会话最大 seq 调 `after_seq` 分页收敛。
- 下游 broker/consumer 不阻塞在线发送；Outbox 由后台 retry 追平，对重复投递幂等。
- 完整架构图、ER、协议、API 契约与 ADR 见 [系统设计](docs/DESIGN.md)。

## 仓库结构

```text
server/                 Rust 后端：Cargo.toml/Cargo.lock、migrations、src/{auth,config,db,error,hub,messages,models,outbox,presence,routes,state}、tests
client/                 Electron 客户端：electron/{main,preload}.cjs、src/{lib,components,styles.css}、单元/组件测试、e2e/electron.spec.ts
deploy/                 docker-compose.yml、.env.example、generate-env.sh、remote-run.sh、rust-toolchain.Dockerfile
scripts/                remote-cargo.sh、deploy-remote.ps1、sync-to-server.sh、load-test.mjs、capacity-test.mjs、security-check.mjs、docs 检查
docs/                   REQUIREMENTS / DESIGN / PLAN / PROGRESS、reviews/M0..M6、reports 性能/容量/安全证据、screenshots
docs/reviews/latest    M6 final review 是最终验收索引
```

## 从空环境复现部署

本仓库在 Windows 开发、AlmaLinux 10.2 服务器 `192.168.0.107` 部署。Rust **只在服务器** 的 `coco-rust:1.98.1` 容器内编译；本机只需要 SSH、Git、Node.js 24+（客户端构建/测试）。

### 1. 前置条件

- 服务器：Linux x86_64、Docker 29+、Docker Compose v2+、SSH 公钥可 `BatchMode` 登录、curl、python3、unzip。
- 项目约定服务器目录：源码 `/root/coco-im-src`，运行时配置 `/root/coco-im-deploy/.env`，Cargo target `/root/coco-im-target`，Cargo 缓存 `/root/coco-im-cargo-cache`。
- 若服务器需代理访问 Docker Hub / crates.io：先在当前 shell 导出 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY`（值由运维环境提供，**不写入仓库**）；Docker daemon 的代理由系统管理员配置。本项目 `scripts/remote-cargo.sh` 只把当前 SSH 环境中的代理变量传入构建容器，不打印、不落盘。
- 本项目依赖端口避开服务器既有服务：PostgreSQL `127.0.0.1:15432`、Redis `127.0.0.1:16380`、RabbitMQ AMQP `127.0.0.1:5673` / 管理端 `127.0.0.1:15673`；应用端口 `28080`（8080/18080 已被既有无关容器占用，实测后修订，未触碰其它业务）。

### 2. 构建服务器工具镜像

```bash
# 在项目根目录；先确保 shell 中代理环境变量已按实际环境导出
docker build --build-arg HTTP_PROXY="$HTTP_PROXY" --build-arg HTTPS_PROXY="$HTTPS_PROXY" \
  -t coco-rust:1.98.1 -f deploy/rust-toolchain.Dockerfile .
```

镜像只是在官方 `rust:1.98.1-bookworm` 上安装 `rustfmt` 与 `clippy`，不含源代码或凭据。

### 3. 准备运行时密钥与三依赖容器

在项目根目录将 Compose 与密钥生成器送到服务器部署目录（或直接用 scp 复制这两个文件）：

```bash
ssh root@192.168.0.107 'mkdir -p /root/coco-im-deploy && chmod 700 /root/coco-im-deploy'
scp deploy/docker-compose.yml deploy/generate-env.sh root@192.168.0.107:/root/coco-im-deploy/
ssh root@192.168.0.107 'cd /root/coco-im-deploy && bash generate-env.sh /root/coco-im-deploy/.env'
```

`generate-env.sh` 用 CSPRNG 生成 PostgreSQL/Redis/RabbitMQ/JWT 随机密钥，原子写入 `0600` 的 `.env`，只输出路径，不回显密钥；已有文件默认拒绝覆盖。随后启动：

```bash
ssh root@192.168.0.107 'cd /root/coco-im-deploy && docker compose --env-file .env -f docker-compose.yml up -d --wait --wait-timeout 150 && docker compose --env-file .env -f docker-compose.yml ps'
```

预期 `coco-prod-postgres`、`coco-prod-redis`、`coco-prod-rabbitmq` 均 `Up (healthy)`；数据卷为 `coco-im-prod-{pg,redis,rabbitmq}-data`，重部署不删除。Compose 环境变量模板见 [deploy/.env.example](deploy/.env.example)。**真实 `.env` 永远不提交**。

### 4. 构建发布版并启动后端（一键脚本）

Windows（本仓库实际使用的路径）：

```powershell
cd D:\dev\workspace\coco-im
.\scripts\deploy-remote.ps1 -Action Deploy -Clean
```

脚本行为：`git archive HEAD` 打包已提交源码（不会带 `.env`、`node_modules`、构建产物）→ scp 到服务器并解压 `/root/coco-im-src` → 在服务器 `coco-rust:1.98.1` 容器内 `cargo build --release`（`-Clean` 先清空项目专属 `/root/coco-im-target`）→ scp `remote-run.sh` → `restart` 发布进程并等待 `/health/ready`。后续更新可省略 `-Clean`；只重启/查看状态用 `-Action Restart|Start|Stop|Status -SkipBuild`。

Linux/macOS 等价步骤：

```bash
./scripts/sync-to-server.sh   # tar over ssh 同步当前工作树到 /root/coco-im-src
scp deploy/remote-run.sh root@192.168.0.107:/root/coco-im-deploy/
ssh root@192.168.0.107 'chmod +x /root/coco-im-deploy/remote-run.sh /root/coco-im-src/scripts/*.sh \
  && cd /root/coco-im-src && ./scripts/remote-cargo.sh build --release \
  && /root/coco-im-deploy/remote-run.sh restart'
```

`deploy/remote-run.sh` 在服务器执行：校验可执行文件、环境文件、关键变量及权限，带着 `.env` 子进程启动 `nohup`，写 PID 与追加日志，轮询 ready；`stop` 先 SIGTERM 再兜底；`restart/status` 幂等。可用环境变量 `COCO_SERVER_BIN`、`COCO_ENV_FILE`、`COCO_PID_FILE`、`COCO_LOG_FILE`、`COCO_HEALTH_URL` 覆盖默认值。

### 5. 验证运行

```powershell
Invoke-RestMethod http://192.168.0.107:28080/health/live
Invoke-RestMethod http://192.168.0.107:28080/health/ready
```

实测返回（发布版，最终验收时点）：

```json
{"status":"ready","checks":{"postgres":"up","redis":"up","rabbitmq":"up"},
 "async":{"outbox_pending":0,"outbox_published":20501,"processed":20501}}
```

`live` 不访问依赖；`ready` 逐项探测 PostgreSQL `SELECT 1`、Redis `PING`、broker 轻量通道，全部可用 HTTP 200/`ready`，否则 HTTP 503/`degraded`；`async` 是待发布/已发布/已消费投影计数。实测停止项目自有 Redis 时返回 503 `redis:"down"`，恢复容器后重新返回 200/`up`（见 M6 Review）。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATABASE_URL` | 是 | `postgres://user:password@127.0.0.1:15432/coco_im`，只在服务器 `.env` |
| `REDIS_URL` | 是 | `redis://:password@127.0.0.1:16380/0` |
| `RABBITMQ_URL` | 是 | `amqp://user:password@127.0.0.1:5673/%2f`（vhost `/` URL 编码） |
| `JWT_SECRET` | 是 | ≥32 字节随机值；启动校验，缺失/过短失败 |
| `APP_BIND` | 否 | 默认 `127.0.0.1:8080`；本部署 `0.0.0.0:28080` |
| `JWT_TTL_SECS` | 否 | 默认 86400，允许 60–604800 |
| `CORS_ORIGINS` | 否 | 逗号分隔显式来源；默认本地 Vite `5173/4173`、Electron `null`、`file://` |
| `RUST_LOG` | 否 | tracing 过滤；默认 `info,coco_server=debug` |
| `LOG_FORMAT` | 否 | 设为 `json` 输出结构化 JSON 日志 |
| `VITE_API_BASE_URL` | 否（客户端构建） | 渲染层默认后端；未设时默认 `http://127.0.0.1:28080`，登录页也可编辑并记忆 |
| `VITE_DEV_SERVER_URL` | 否（Electron 开发） | 设后 Electron 加载该开发 URL，否则加载打包 `dist/index.html` |

## 接口速览

REST 前缀 `/api/v1`，JSON snake_case；Bearer JWT；严格拒绝未知字段；统一错误 `{"error":{"code","message","fields"?}}`。

| 类别 | 端点 |
|---|---|
| 健康 | `GET /health/live`、`GET /health/ready` |
| 认证/资料 | `POST /auth/register`、`POST /auth/login`、`GET /me`、`PATCH /me` |
| 好友 | `GET /users/search?username=`、`POST/GET /friend-requests`、`POST /friend-requests/{id}/accept|reject`、`GET /friends`、`DELETE /friends/{user_id}` |
| 群/会话 | `POST /groups`、`GET /conversations`、`GET/POST /conversations/{id}/members`、`DELETE /conversations/{id}/members/{user_id}`、`POST /conversations/{id}/leave|transfer|read` |
| 消息 | `GET/POST /conversations/{id}/messages`（`before_seq`/`after_seq` 二选一、`limit≤200`）；REST 发送返回 `201 {message,duplicate:false}` 或重放 `200 {message,duplicate:true}` |
| 在线 | `GET /presence?user_ids=...`（≤200） |
| WebSocket | `GET /api/v1/ws` → 首帧 `{"type":"auth","token":"..."}` → `auth.ok`；客户端 `ping/message.send/conversation.read`；服务端 `pong/message.ack/message.created/conversation.read/conversation.updated/conversation.removed/friend.request/friend.accepted/error` |

完整字段、权限矩阵、WS 排除发送连接与幂等语义见 [docs/DESIGN.md](docs/DESIGN.md)。消息内容仅作为 React 文本节点渲染，不执行 HTML。

## 构建与测试

### 后端（全部在服务器容器内，Windows 本机不运行 Cargo）

```powershell
ssh root@192.168.0.107 '/root/coco-im-src/scripts/remote-cargo.sh fmt -- --check'
ssh root@192.168.0.107 '/root/coco-im-src/scripts/remote-cargo.sh clippy --all-targets -- -D warnings'
ssh root@192.168.0.107 '/root/coco-im-src/scripts/remote-cargo.sh test'
ssh root@192.168.0.107 '/root/coco-im-src/scripts/remote-cargo.sh build --release'
```

- 测试结果：**7 unit + auth_integration(1) + im_integration(1) = 9 passed, 0 failed**。依赖真实 PostgreSQL/Redis/broker；集成测试生成随机账号、真实 HTTP/WS 验证好友/群权限/消息 seq/幂等/历史/已读/在线引用/4001/auth/Outbox published+投影去重。
- `remote-cargo.sh` 挂载源码、`/root/coco-im-target`、`/root/coco-im-cargo-cache`，`--network host` 访问回环依赖并接收 `--env-file`；`clean` 由宿主机清空挂载 target（容器无法 unlink 挂载点）。

### 客户端

```powershell
cd client
npm install
npm run typecheck      # TypeScript strict，0 错误
npm run lint           # oxlint --deny-warnings
npm run build          # tsc --noEmit && vite build → dist/
npm start              # 启动 Electron，加载 dist/index.html（或用 npm run dev 浏览器调试）
npm test               # Vitest + jsdom + Testing Library
```

- **31 个客户端测试全部通过**：`logic.test.ts` 校验/退避/消息 reducer、`socket.test.ts` fake WebSocket 覆盖 auth/heartbeat/指数重连/旧 socket 隔离/stop、`AuthScreen.test.tsx` 登录注册错误与 URL、`MainApp.test.tsx` 会话历史/乐观发送/REST 降级/同 id 重试失败气泡/WS ack 去重/REST+WS 状态/联系人搜索/接受申请/建群/群主邀请转让退出/普通成员权限。
- 登录页点“服务器地址”可填局域网地址；地址保存在 `localStorage`，JWT 仅渲染进程 `sessionStorage`，不写主进程日志。登出会清除会话并保留服务器地址。

### 真实 Electron E2E

前置：发布版后端运行且可从开发机访问；本机已 `npm install`（Electron 38 二进制已安装）。

```powershell
cd client
$env:COCO_E2E_SERVER_URL='http://192.168.0.107:28080'
$env:COCO_E2E_SCREENSHOT=(Join-Path (Resolve-Path ..) 'docs\screenshots\m5-electron-e2e.png')
npm run test:e2e
```

`test:e2e` 先构建，再用 Playwright 实际启动两个隔离 `userData` 的 Electron 进程（非 mock、非纯 HTTP）：真实 UI 注册甲乙两个随机账号（密码运行时 CSPRNG，Argon2 在服务端）→ 甲联系人搜索加乙 → 乙实时收到申请并接受 → 双向 WebSocket 实时单聊 ack/送达 → 甲弹窗创建群选乙，群主打开群设置查看成员 → 群内双向实时消息 → 甲断网且真实 WebSocket 关闭，状态“重连中”，乙保持在线发送离线消息 → 恢复网络，不点击手动重试，SocketClient 自动重连重新认证，MainApp 按 seq 增量补拉，离线消息仅 1 条且无 pending → reload 后历史仍从服务器加载 → 退出登录，在保留服务器地址的登录页重新输入账号密码，成功回到双会话（单聊+群聊）。实测 **1 passed**（发布版后端约 6–7s）。

说明：测试用 Electron session offline 模拟网络故障，但 Chromium 不会主动切断已建立的长连接，因此测试显式关闭捕获的真实渲染层 WebSocket 来模拟传输中断；之后重连、认证、补拉全为生产代码。测试产生的随机账号/群/消息仅用于验收。

### 负载/容量/安全证据脚本

```powershell
$env:COCO_PERF_URL='http://192.168.0.107:28080'
node scripts/load-test.mjs --report docs/reports/m6-performance.json
$env:COCO_CAPACITY_URL='http://192.168.0.107:28080'
node scripts/capacity-test.mjs --report docs/reports/m6-capacity.json
node scripts/security-check.mjs --report docs/reports/m6-security.json
node scripts/check-requirements.mjs
node scripts/check-design.mjs
```

## 实测结果摘要

所有结果来自真实目标环境，原始记录在 `docs/reports/`，未伪造；报告不含日志凭据或测试口令。

| 指标/容量 | 结果 | 目标 |
|---|---|---|
| 登录（Argon2 校验）P95，30 样本 | **约 18–21 ms** | <800 ms |
| 已认证会话列表 REST P95，200 样本 | **约 1–2 ms** | <150 ms |
| WS 发送→对端 `message.created` P95，100 样本 | **约 47–48 ms** | <300 ms |
| WS 发送→发送者 ACK P95 | **约 5–6 ms** | 观测项 |
| 并发已认证 WS 连接 / 稳定持有 1.5s | **100 / 100** | ≥100 |
| 单群成员数 | **200**（真实 200 用户，GET 回读） | 200 |
| 单会话消息持久化/分页 | **10,000 连续 seq**；前后各 50 页、每页≤200、独立非群主成员读取 | ≥10,000 |
| 10,000 事件 Outbox→broker→幂等投影追平 | **10,000 published + 10,000 processed, pending 0** | 最终一致 |
| Redis 故障降级/恢复 | 停止项目自有 Redis 后 ready **503 degraded(redis down)**；恢复容器后 **200 ready** | 不谎报就绪 |
| 客户端单测/组件测试 | **31 passed** | 全通过 |
| Electron 真实桌面 E2E | **1 passed**（约 6–7s） | 全通过 |
| 后端 fmt/clippy/test | **exit 0 / exit 0 / 9 passed** | 全通过 |

性能由开发机 LAN 到服务器 release 进程测得，具体数值随负载波动，以 JSON 报告为准。容量测试的 10,000 消息在一个 200 人群内由 owner 通过 WS 分批发送（每批 200），逐条 ACK seq 连续 1..10000；随后由非群主成员用普通 REST 历史分页从两个方向校验全部消息完整有序，并等待异步投影积压清零。测试只追加随机账号/数据，不删除已有业务数据或容器。

## 数据与迁移

- `server/migrations/0001_users.sql`：用户、格式检查与唯一用户名。
- `server/migrations/0002_im.sql`：好友申请/好友关系/会话/成员/消息/Outbox/processed_events/message_projections、唯一索引与 CHECK。服务启动自动按顺序迁移；SQLx 记录迁移历史。
- 会话序号由 `conversations.last_seq` 行锁更新分配；发送事务锁发送者再锁会话，幂等命中不新增消息/seq/outbox/广播。成员软退出保留审计；已读水位只增；未读排除自己/加入前。
- 备份：请使用 `docker exec coco-prod-postgres pg_dump -U coco coco_im > backup.sql`（输出可能含业务数据，妥善保管）。

## 安全与凭据

- 密码 Argon2id 带每密码随机盐 PHC 存储；API 从不返回哈希；登录失败统一 `INVALID_CREDENTIALS` 并对不存在账号做一次等价 Argon2 工作。JWT 密钥启动时强制≥32字节，仅接受 HS256、必需 `exp/sub`。
- 数据依赖均只绑定服务器回环；应用对外 28080。生产公网部署应在前面加 TLS 反向代理；本期为内网桌面验证。
- 客户端安全壳：`contextIsolation:true`、`sandbox:true`、`nodeIntegration:false`；preload 只暴露只读版本/平台；CSP `script-src 'self'`、连接仅 http(s)/ws(s)；拒绝新窗口与非本地导航；用户输入按纯文本渲染。
- 真实 `.env`、代理口令、服务器登录密码、npm 包权限均未进入仓库或本 README。`scripts/security-check.mjs` 扫描已跟踪文件与可达 Git 历史：无 `.env`/密钥文件被跟踪、无高置信度密钥模式、`.gitignore` 必须规则齐全。核验结果 [docs/reports/m6-security.json](docs/reports/m6-security.json)。
- 仓库推送使用 HTTPS + 已认证 `gh` 账号 `mei-1028`（本机默认 SSH 身份无写权限；最终 remote 为 `https://github.com/mei-1028/coco-im.git`，分支 `main`）。SSH 登录远程服务器使用既有密钥，不保存密码到仓库。

## 里程碑与文档

| 里程碑 | 结果 | Review |
|---|---|---|
| M0 环境就绪 | 远程 Docker 三依赖健康、代理、Rust 容器烟雾、仓库初始化 | [M0](docs/reviews/M0-review.md) |
| M1 需求分析 | 50 FR / 40 P0 / 12 NFR / 12 AC / 8 UC + 逐项追踪 | [M1](docs/reviews/M1-review.md) |
| M2 系统设计 | 架构/ER/协议/API/安全/可靠性 + 15 ADR、62 需求追踪 | [M2](docs/reviews/M2-review.md) |
| M3 后端基础 | axum/SQLx 骨架、迁移、Argon2、JWT、资料、live/ready、fmt/clippy/test | [M3](docs/reviews/M3-review.md) |
| M4 后端 IM | 好友/群/消息/WS/在线/未读/Outbox+broker 幂等投影，真实依赖全链路 | [M4](docs/reviews/M4-review.md) |
| M5 Electron | 安全桌面壳、完整 UI、31 tests、真实双客户端 E2E（已扩展群聊/重新登录） | [M5](docs/reviews/M5-review.md) |
| M6 集成验收 | 发布版部署脚本、性能/容量/安全实测、最终验收矩阵 | [M6](docs/reviews/M6-review.md) |

- 需求基线：[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)
- 设计与决策记录：[docs/DESIGN.md](docs/DESIGN.md)
- 开发计划：[docs/PLAN.md](docs/PLAN.md)
- 单一事实进度来源：[docs/PROGRESS.md](docs/PROGRESS.md)
- 性能/容量/安全原始报告：[docs/reports](docs/reports)

## 范围与已知边界

本期定位单后端实例、文字消息、小团队。**非目标**：音视频、端到端加密、附件/文件上传、阅后即焚、消息撤回/编辑、邮件短信找回、第三方登录、移动端、系统托盘推送、跨节点高可用。当前进程内 Hub 不跨实例；实时推送为 best-effort，客户端重连补拉保证消息收敛。仅构建/启动 Electron 开发运行物（非安装包）。测试数据在随机账号前缀 `perf_/cap_/e2ea/e2eb` 下保留用于审计，不影响新用户注册。服务器根盘空间较紧，重编译时优先用 `deploy-remote.ps1 -Deploy -Clean` 清理项目专属 target，不触碰其它业务数据。
