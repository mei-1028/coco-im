# Coco-IM 开发进度

> **单一事实来源**。最后更新：2026-12-17（M2 完成时）。

## 当前状态

| 字段 | 内容 |
|---|---|
| 当前里程碑 | **M2 系统设计 — 已完成并通过 Review** |
| 已完成 | M0 环境；M1 需求基线；M2 架构/数据/API/WS/安全/可靠性/ADR 设计 |
| 进行中 | M3 后端基础（下一步立即开始） |
| 阻塞 | 无 |
| 下一步 | M3：Rust 工程骨架、配置/日志、users 迁移、注册/登录/JWT/资料/健康检查，在服务器真实编译测试、Review、提交推送 |

## 里程碑总览

| 里程碑 | 状态 | 自动化/验证证据 | Review | 提交 |
|---|---|---|---|---|
| M0 环境就绪 | ✅ 完成 | [M0 Review](reviews/M0-review.md) | 通过 | `5fdf35e` |
| M1 需求分析 | ✅ 完成 | `node scripts/check-requirements.mjs`：50 FR / 40 P0 / 12 NFR / 12 AC / 8 UC，通过 | [M1 Review](reviews/M1-review.md) | `ef9c889` |
| M2 系统设计 | ✅ 完成 | `node scripts/check-design.mjs`：14 章、62 需求覆盖、15 ADR、9 表、13 REST/13 WS 检查通过 | [M2 Review](reviews/M2-review.md) | `docs(design): add milestone 2 system design baseline` |
| M3 后端基础 | 🔄 进行中 | 待实现并服务器真实编译测试 | — | — |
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
- 设计基线：axum + SQLx + Tokio；发送先锁 sender 行再锁 conversation 行，`last_seq` 递增并与消息/摘要/outbox 同事务；幂等 `(sender_id,client_msg_id)`；群成员软退出 `left_at`、`joined_seq` 决定新成员未读起点；在线为 Redis ZSET 租约；Outbox 事件 ID=消息 ID，RabbitMQ confirm+手动 ack+消费投影幂等；删除好友保留单聊只读、发送返回 `NOT_FRIENDS`；详细契约以 DESIGN 为准。
- 仓库认证：SSH 地址对本机 `mxk1028` 无权限，推送使用 `https://github.com/mei-1028/coco-im.git` + gh 的 `mei-1028` 凭据；目标仓库与分支不变。

## 阻塞与升级

当前无阻塞，未触发第八节上报条件。

## 变更记录

- 2026-12-17：M0 环境就绪；创建计划、Compose、远程 Cargo 包装脚本、Review 与初始提交。
- 2026-12-17：M1 需求分析书完成；文档自动检查通过；M1 Review 通过并提交。
- 2026-12-17：M2 系统设计完成；修复自动检查发现的 NFR-SEC-03 追踪遗漏与分页契约歧义；设计检查通过，M2 Review 通过并提交。
