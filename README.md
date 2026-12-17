# Coco-IM

Rust + Electron 的 C/S 即时通讯项目，采用 PostgreSQL、Redis、RabbitMQ。项目按 M0–M6 里程碑瀑布式开发。当前已完成 M5：后端具备完整即时通讯核心，Electron 客户端可登录、添加好友、建群、实时收发消息并在断线后自动重连补拉。

- 开发计划：[docs/PLAN.md](docs/PLAN.md)
- 当前进度（单一事实来源）：[docs/PROGRESS.md](docs/PROGRESS.md)
- 需求分析：[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)（M1）
- 系统设计：[docs/DESIGN.md](docs/DESIGN.md)（M2）
- 每个里程碑的验证证据见 `docs/reviews/`；完整部署与运行说明在 M6 完成后更新到本文件。

## 仓库结构

```text
deploy/              Docker Compose 基础设施（镜像、卷、健康检查）；真实 .env 不入库
docs/                计划、需求、设计、进度与各里程碑 Review
scripts/             远程编译与同步脚本（Cargo 仅在服务器运行）
server/              Rust 后端（M3 起）
client/              Electron + React/TypeScript 客户端、组件测试与真实 Electron E2E
```

## 后端运行（M4 核心）

- 工具镜像：`docker build -t coco-rust:1.98.1 -f deploy/rust-toolchain.Dockerfile .`（仅服务器需要，Rust 1.98.1 + rustfmt + clippy）。
- 依赖：按 `deploy/.env.example` 准备独立 `.env`，启动 `deploy/docker-compose.yml` 的 PostgreSQL/Redis/RabbitMQ。真实 `.env` 与运行时密码绝不提交。
- 服务器构建：`scripts/remote-cargo.sh check --tests`、`test`、`fmt -- --check`、`clippy --all-targets -- -D warnings`；脚本从 SSH 环境转发代理、从服务器 `.env` 文件注入运行时变量，本机不编译 Rust。
- 运行时变量：`DATABASE_URL`、`REDIS_URL`、`RABBITMQ_URL`、`JWT_SECRET`（至少 32 字节）；`APP_BIND`、`JWT_TTL_SECS`、`CORS_ORIGINS`、`LOG_FORMAT` 可选。`APP_BIND` 默认 `127.0.0.1:8080`；本项目服务器因既有服务占用 8080/18080，实际配置为 `0.0.0.0:28080`。
- 启动服务器编译产物 `coco-im-server` 后：`GET /health/live` 返回存活；`GET /health/ready` 真实探测三项依赖并仅在全部可用时返回 200，同时报告 `async.outbox_pending/outbox_published/processed`。REST 前缀 `/api/v1`，覆盖认证/资料、好友申请/好友、群聊、会话、成员管理、已读、历史/发送、在线状态；WebSocket `/api/v1/ws`，首帧 `auth`。完整契约见 [docs/DESIGN.md](docs/DESIGN.md)。
- 客户端/测试的统一后端默认地址为 `http://127.0.0.1:28080`，可通过配置覆盖。

## Electron 客户端（M5）

```powershell
cd client
npm install
npm run build          # TypeScript strict 检查 + Vite 打包到 dist/
npm start              # 启动 Electron，加载 dist/index.html
```

- 登录页展开“服务器地址”，局域网安装可填 `http://192.168.0.107:28080`（或 `COCO_E2E_SERVER_URL` 对应地址）；地址只保存在本机 `localStorage`，JWT 仅存渲染进程 `sessionStorage`。
- 开发模式：`npm run dev` 后另开终端设置 `VITE_DEV_SERVER_URL=http://127.0.0.1:5173` 再 `npm start`；同一渲染层也可由标准 Chromium 打开 Vite 地址。
- 客户端测试：`npm run typecheck && npm run lint && npm test`。
- 真实桌面 E2E（需要先在服务器运行后端）：`$env:COCO_E2E_SERVER_URL='http://192.168.0.107:28080'; npm run build; npx playwright test`。测试实际启动两个隔离的 Electron 进程注册随机账号，完成好友申请/接受、双向实时消息、模拟断线时另一客户端发送离线消息、恢复网络后自动重连增量补拉及 reload 持久化检查；结果截图可存到 `docs/screenshots/m5-electron-e2e.png`。
- 安全边界：`contextIsolation:true`、`sandbox:true`、`nodeIntegration:false`，preload 仅暴露只读平台/版本；外部新窗口/非本地导航被拒绝；CSP 限制脚本为本地资源、网络仅 http(s)/ws(s)。
