# Coco-IM 开发进度

> **单一事实来源**。最后更新：2026-12-17（M6 完成、最终交付时）。

## 当前状态

| 字段 | 内容 |
|---|---|
| 当前里程碑 | **M6 集成验收与最终交付 — 已完成并通过 Review；M0–M6 全部完成** |
| 已完成 | M0–M5；M6 发布版部署自动化、真实桌面 E2E 扩展、性能/容量/安全实测、README 完整复现指南、最终 Review |
| 进行中 | 无（最终文档提交与推送完成后结束） |
| 阻塞 | 无 |
| 下一步 | 无待开发项；交付最终状态见本文件与 [M6 Review](reviews/M6-review.md) |

## 里程碑总览

| 里程碑 | 状态 | 自动化/验证证据 | Review | 提交 |
|---|---|---|---|---|
| M0 环境就绪 | ✅ 完成 | [M0 Review](reviews/M0-review.md) | 通过 | `5fdf35e` |
| M1 需求分析 | ✅ 完成 | `node scripts/check-requirements.mjs`：50 FR / 40 P0 / 12 NFR / 12 AC / 8 UC，通过 | [M1 Review](reviews/M1-review.md) | `ef9c889` |
| M2 系统设计 | ✅ 完成 | `node scripts/check-design.mjs`：14 章、62 需求覆盖、15 ADR、9 表、13 REST/13 WS 检查通过 | [M2 Review](reviews/M2-review.md) | `689eefa` + `9c9e1c3` |
| M3 后端基础 | ✅ 完成 | 服务器 Rust 1.98.1：fmt/clippy 通过，7 tests；真实二进制 live/ready HTTP 200 | [M3 Review](reviews/M3-review.md) | `17f09c4` |
| M4 后端 IM 核心 | ✅ 完成 | 远程 fmt/clippy 通过；7 单元 + 2 真实依赖集成（共 9 tests）全过；真实运行 ready HTTP 200，`async:{pending:0,published:53,processed:53}`；WS 4001/在线引用/Outbox 幂等均有断言 | [M4 Review](reviews/M4-review.md) | `e6578e3` |
| M5 Electron 客户端 | ✅ 完成 | `tsc --noEmit`、`oxlint --deny-warnings`、`vite build` 通过；Vitest 4 文件 31 tests 全过；真实 Electron 38.8.6 双进程 + 发布版后端 E2E（双向实时、群聊/群设置、断线重连、离线补拉、reload 持久化、退出再登录）1 passed | [M5 Review](reviews/M5-review.md) | `32f1d7f` |
| M6 集成验收 | ✅ 完成 | 后端最终 fmt=0/clippy=0/test 9 passed；客户端 typecheck/lint/build=0、31 tests、最终真实 Electron E2E 1 passed；一键干净部署 exit0/重复部署 exit0；性能/容量全达标；Redis故障503/恢复200；安全扫描通过 | [M6 Review](reviews/M6-review.md) | `82e6f1d` + 最终文档提交 |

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
- 依赖端口避开既有服务：PG 15432、Redis 16380、RabbitMQ 5673/15673；M3 实测 8080 与 18080 均被既有无关 Docker 服务占用，后端实际对外改为 **28080**，依赖不变，未触碰既有服务。
- Rust 编译通过服务器 Docker 内固定工具链完成，源码与 target、Cargo 缓存均位于服务器目录；不依赖本机 Cargo。
- 前端选型已在 M2 决策记录中论证：Electron + React + TypeScript + Vite，并以真实后端驱动可自动化测试。
- 需求基线：账号密码使用 Argon2id；好友接受自动创建唯一单聊；消息落库后 ACK，同事务 outbox 最终发布至 RabbitMQ，消费者幂等；未读按会话内自己以外的新消息计数（M2 最终契约）。非目标：音视频、E2E 加密、附件、推送等。
- 设计基线：axum + SQLx + Tokio；发送先锁 sender 行再锁 conversation 行，`last_seq` 递增并与消息/摘要/outbox 同事务；幂等 `(sender_id,client_msg_id)`；群成员软退出 `left_at`、`joined_seq` 决定新成员未读起点；在线为 Redis ZSET 租约；Outbox 事件 ID=消息 ID，RabbitMQ confirm+手动 ack+消费投影幂等；删除好友保留单聊只读、发送返回 `NOT_FRIENDS`；详细契约以 DESIGN 为准。
- M3 实现事实：`server/` 使用 axum 0.8.9、SQLx 0.8.6、Argon2 0.5.3、jsonwebtoken 9.3.1、redis 0.27.6、lapin 2.5.5；严格 JSON（拒绝未知字段）、统一错误封套、JWT 强制 HS256/exp/sub、请求体上限 32 KiB、CORS 显式白名单；运行时配置无硬编码凭据。新增 CI 工具镜像 `coco-rust:1.98.1` 仅比官方镜像多 rustfmt/clippy；`scripts/remote-cargo.sh` 默认改用此镜像。服务器上已编译并启动 `/root/coco-im-target/debug/coco-im-server`（日志 `/root/coco-im-server.log`，PID `/root/coco-im-server.pid`），`GET /health/live` 与 `/health/ready` 实测 200。
- M4 实现事实：新增 `0002_im.sql`（friend_requests/friendships/conversations/conversation_members/messages/outbox_events/processed_events/message_projections 与部分唯一/检查约束）；REST `/friends`、`/groups`、`/conversations/{id}/messages|read|members|leave|transfer`、`/presence` 与 WS `/api/v1/ws` 已上线。发送先锁发送者行再锁会话行，同事务写消息/outbox/摘要；Redis 在线用 ZSET 75s 租约；Publisher/Consumer 使用 `lapin`、quorum 队列、confirm 与手动 ack。消息 REST 返回 `{message,duplicate}`，历史 `items/has_more/next_before_seq/next_after_seq`。M4 集成测试发现并修复 Redis ZADD 类型解码/租约窗口比较与测试信封格式问题；最终全绿。运行中 PID `2345311` 在 28080 提供新后端，`/health/ready` 含 `async` 计数。
- M5 实现事实：`client/` Electron 38.8.6 + React 19 + TS strict + Vite 7；Electron 主进程仅负责窗口/安全设置，preload 只读暴露平台/版本，无 Node 权限给渲染层；`MainApp` 包含会话/联系人/群设置全流程；`SocketClient` 首帧 auth、25s 心跳、指数退避、立即重试；token 仅 sessionStorage，服务器地址 localStorage 可编辑。源码模块：`types.ts`、`lib/{api,socket,messages,validation,format,id}.ts`、`components/{AuthScreen,MainApp,Icons}.tsx`、`styles.css`；测试 `logic/socket/AuthScreen/MainApp` 共 31；真实 Electron E2E `e2e/electron.spec.ts` 通过；截图 `docs/screenshots/m5-electron-e2e.png`。
- M6 实现/验收事实：新增服务器进程管理 `deploy/remote-run.sh`、Windows 一键发布 `scripts/deploy-remote.ps1`、密钥生成 `deploy/generate-env.sh`、负载探针 `scripts/load-test.mjs`、容量探针 `scripts/capacity-test.mjs`、仓库卫生扫描 `scripts/security-check.mjs`；README 重写为完整复现指南。最终发布版由 `82e6f1d` 的 `git archive HEAD` 经 `deploy-remote.ps1 -Action Deploy -Clean` 在服务器 release 编译（2m36s）并启动；重复 Deploy 增量成功，最终 PID `2568028`，`/health/ready` HTTP 200 ready，`async:{pending:0,published:20501,processed:20501}`，target 875MB、根盘余约5.9GB。最终性能报告：[reports/m6-performance.json](reports/m6-performance.json)（登录P95 19ms、REST P95 1.13ms、WS投递P95 48.07ms、ACK P95 5.93ms、100/100 WS）；容量报告：[reports/m6-capacity.json](reports/m6-capacity.json)（200人群回读200、10000连续seq、双向前后各50页完整、Outbox+10000 published/processed且pending0）；安全报告：[reports/m6-security.json](reports/m6-security.json) passed。真实 Electron 最终 E2E 1 passed(7.0s)覆盖单聊/群聊/群设置/断线自动重连补拉/退出再登录。Redis 停机降级503与恢复200实测通过。
- 仓库认证：SSH 地址对本机 `mxk1028` 无权限，推送使用 `https://github.com/mei-1028/coco-im.git` + gh 的 `mei-1028` 凭据；目标仓库与分支不变。

## 阻塞与升级

当前无阻塞，未触发第八节上报条件。

## 变更记录

- 2026-12-17：M0 环境就绪；创建计划、Compose、远程 Cargo 包装脚本、Review 与初始提交。
- 2026-12-17：M1 需求分析书完成；文档自动检查通过；M1 Review 通过并提交。
- 2026-12-17：M2 系统设计完成；修复自动检查发现的 NFR-SEC-03 追踪遗漏与分页契约歧义；设计检查通过，M2 Review 通过并提交。
- 2026-12-17：M3 后端基础完成。远程 Cargo check/test、fmt、clippy 门禁通过；7 个测试全过；真实二进制在服务器 28080 启动，三依赖就绪与认证流程验证；更新端口/工具镜像事实并完成 M3 Review、提交推送。
- 2026-12-17：M4 后端 IM 核心完成；真实 PG/Redis/RabbitMQ 集成测试覆盖好友、群权限、消息幂等/seq/历史/未读、WS、在线多连接、Outbox 幂等投影；远程 fmt/clippy/test 全通过，服务器实际进程 worker 计数正常；M4 Review 通过并提交推送。
- 2026-12-17：M5 Electron 客户端完成；typecheck/lint/build 与 31 个客户端测试通过；真实 Electron 双客户端对真实服务器 E2E 验证注册、好友、双向实时消息、连接中断自动重连与离线消息补拉；真实窗口截图存档；M5 Review 通过并提交。
- 2026-12-17：M6 集成验收完成。发布版一键干净部署/重复部署验证成功；性能与容量目标在真实服务器发布进程全部达标；仓库安全/凭据/历史扫描通过；真实 Electron E2E 扩展群聊与登出再登录并通过；README 完整重写；M6 Review 通过。全部里程碑交付完成，无阻塞、无待开发项。
