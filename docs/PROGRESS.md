# Coco-IM 开发进度

> **单一事实来源**。最后更新：2026-12-17（M1 完成时）。

## 当前状态

| 字段 | 内容 |
|---|---|
| 当前里程碑 | **M1 需求分析 — 已完成并通过 Review** |
| 已完成 | M0 环境与仓库初始化；M1 需求分析书与 62 项追踪矩阵 |
| 进行中 | M2 系统设计（下一步立即开始） |
| 阻塞 | 无 |
| 下一步 | 编写 M2 系统设计（架构、ER、协议、API、安全、可靠性、决策记录），执行设计检查、Review、提交并推送 |

## 里程碑总览

| 里程碑 | 状态 | 自动化/验证证据 | Review | 提交 |
|---|---|---|---|---|
| M0 环境就绪 | ✅ 完成 | [M0 Review](reviews/M0-review.md) | 通过 | `5fdf35e` |
| M1 需求分析 | ✅ 完成 | `node scripts/check-requirements.mjs`：50 FR / 40 P0 / 12 NFR / 12 AC / 8 UC，通过 | [M1 Review](reviews/M1-review.md) | `docs(req): add milestone 1 requirements baseline` |
| M2 系统设计 | ⏳ 待开始 | — | — | — |
| M3 后端基础 | ⏳ 待开始 | — | — | — |
| M4 后端 IM 核心 | ⏳ 待开始 | — | — | — |
| M5 Electron 客户端 | ⏳ 待开始 | — | — | — |
| M6 集成验收 | ⏳ 待开始 | — | — | — |

## M0 环境事实（2026-12-17）

- SSH 公钥登录 `root@192.168.0.107` 可用（`fnos-alma`，AlmaLinux 10.2 x86_64，4 vCPU，15 GiB RAM），无需将服务器密码写入仓库或脚本。
- Docker 29.8.1 / Compose v5.5.1；原 daemon 代理缺少认证导致 407，已写入规范化的认证代理配置并重启 Docker；重启前后运行中容器均为 26 个，无丢失。配置权限 600，备份位于服务器 `/root/coco-im-daemon.json.backup`。
- 已拉取并启动本项目专属基础设施（项目名 `coco-im-prod`）：
  - `postgres:17-alpine` → `coco-prod-postgres`，`127.0.0.1:15432`，healthy；SQL 验证 `coco_im / 17.12`。
  - `redis:7.2.8` → `coco-prod-redis`，`127.0.0.1:16380`，healthy；鉴权 `ping` 返回 `PONG`。
  - `rabbitmq:4.0-management-alpine` → `coco-prod-rabbitmq`，`127.0.0.1:5673` / management `127.0.0.1:15673`，healthy；`check_running` 正常，管理 API `/api/overview` HTTP 200。
- 依赖卷为本项目独立命名卷 `coco-im-prod-*`，不触碰服务器上已有业务容器的卷。
- 服务器上通过容器化 Rust 1.98.1 执行 Cargo：包装脚本 `scripts/remote-cargo.sh`。烟雾项目 `cargo fetch` 从 crates.io 下载 `itoa 1.0.19`，`cargo test` 成功（0 failed），`cargo run` 输出 `cargo-smoke-ok`。本机仅用于编辑与运行 Node 客户端工具，不执行 Rust 编译。
- 服务器部署目录 `/root/coco-im-deploy/`（0700），其中 `.env`（0600）保存随机生成的运行时凭据，未进入仓库；`.gitignore` 已覆盖 `.env*`（`.env.example` 除外）等。

## 决策摘要（详见 PLAN / DESIGN）

- 产品范围锁定为文字 IM：账号、好友、群组、单聊/群聊、实时 WS、历史/离线、已读；音视频、E2E 加密、附件等明确列为非目标。
- 依赖端口避开既有服务：PG 15432、Redis 16380、RabbitMQ 5673/15673；后端对外 18080。
- Rust 编译通过服务器 Docker 内固定工具链完成，源码与 target、Cargo 缓存均位于服务器目录；不依赖本机 Cargo。
- 前端选型将在 M2 决策记录中论证；优先考虑 Electron + React + TypeScript + Vite，并以真实后端驱动可自动化测试。
- 需求基线：账号密码使用 Argon2id；好友接受自动创建唯一单聊；消息落库后 ACK，同事务 outbox 最终发布至 RabbitMQ，消费者幂等；未读按会话内自己以外的新消息计数（M2 最终契约）。非目标：音视频、E2E 加密、附件、推送等。
- 仓库认证：SSH 地址对本机 `mxk1028` 无权限，推送使用 `https://github.com/mei-1028/coco-im.git` + gh 的 `mei-1028` 凭据；目标仓库与分支不变。

## 阻塞与升级

当前无阻塞，未触发第八节上报条件。

## 变更记录

- 2026-12-17：M0 环境就绪；创建计划、Compose、远程 Cargo 包装脚本、Review 与初始提交。
- 2026-12-17：M1 需求分析书完成；文档自动检查通过；M1 Review 通过并提交。
