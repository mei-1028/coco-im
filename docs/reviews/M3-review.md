# M3 Review — 后端基础

- **评审日期**：2026-12-17
- **评审对象**：`server/`（Rust 1.98.1，axum + SQLx + Argon2 + Redis + lapin）
- **基线**：`docs/REQUIREMENTS.md` v1.0（端口实测修订见下）、`docs/DESIGN.md` v1.0
- **结论**：**通过（PASS）**，允许进入 M4 后端 IM 核心。

## 1. 真实执行证据（全部在远程服务器）

所有 Cargo 命令由 SSH 在服务器 Docker 容器 `coco-rust:1.98.1` 中执行，本机没有运行 Rust 编译器。源码目录 `/root/coco-im-src`，target `/root/coco-im-target`，Cargo 缓存 `/root/coco-im-cargo-cache`，运行时凭据只从服务器 `/root/coco-im-deploy/.env`（0600）注入。

```text
$ /root/coco-im-src/scripts/remote-cargo.sh check --tests
Checking coco-server v0.1.0 (/src/server)
Finished `dev` profile ... in 2m 04s

$ /root/coco-im-src/scripts/remote-cargo.sh fmt -- --check
(exit 0, no output after rustfmt applied and retrieved)

$ /root/coco-im-src/scripts/remote-cargo.sh clippy --all-targets -- -D warnings
Checking coco-server v0.1.0 (/src/server)
Finished `dev` profile ... in 0.34s

$ /root/coco-im-src/scripts/remote-cargo.sh test
running 6 tests
test auth::tests::display_name_trim_and_char_count ... ok
test auth::tests::password_byte_length_bounds ... ok
test auth::tests::jwt_roundtrip_and_expiry ... ok
test config::tests::debug_never_prints_secrets ... ok
test auth::tests::username_normalization_and_rules ... ok
test auth::tests::argon2_hash_and_verify ... ok
test result: ok. 6 passed; 0 failed; 0 ignored

running 1 test
test health_and_auth_flow_against_real_dependencies ... ok
test result: ok. 1 passed; 0 failed; 0 ignored
```

共计 **7 passed / 0 failed**。集成测试 `server/tests/auth_integration.rs` 启动真实 axum 监听回环随机端口，连接真实 PostgreSQL、Redis、RabbitMQ，真实执行 SQLx migration，并以 HTTP 请求完成整条链路；测试结束只清理自己生成的 `users` 行。

首次 `fmt --check` 发现 8 个文件排版差异，远程 `cargo fmt` 后回传；首次 `clippy -D warnings` 发现测试中 `assert_eq!(bool, true)` 一处并改为 `assert!`；修复后全部门禁重新运行通过。没有放宽 lint 规则。

## 2. 服务真实启动

在服务器构建 `cargo build`（Finished dev profile in 16.41s），生成 `/root/coco-im-target/debug/coco-im-server`；加载服务器 `.env` 后在宿主启动，日志：

```text
INFO relation "_sqlx_migrations" already exists, skipping
INFO coco-im-server listening bind=0.0.0.0:28080

GET http://127.0.0.1:28080/health/live
HTTP/1.1 200 OK
{"status":"ok"}

GET http://127.0.0.1:28080/health/ready
HTTP/1.1 200 OK
{"status":"ready","checks":{"postgres":"up","redis":"up","rabbitmq":"up"}}
```

服务进程随后持续运行；日志 `/root/coco-im-server.log`，PID 文件 `/root/coco-im-server.pid`。未停止或修改服务器上既有无关容器。

## 3. 验收清单

| # | 验收项 | 结果 | 证据/实现 |
|---|---|---|---|
| 1 | 工程骨架、依赖锁定、可远程编译 | ✅ | `server/Cargo.toml`、`server/Cargo.lock`；Rust 1.98.1 check/build/test 全部在服务器容器。 |
| 2 | 配置与日志 | ✅ | 环境变量加载、`Debug` 对 URL/JWT 全脱敏并有单测；无硬编码运行时凭据；`LOG_FORMAT=json` 支持结构化日志；错误不回传内部细节。 |
| 3 | 数据库迁移 | ✅ | `server/migrations/0001_users.sql` 建 `users`，CHECK 约束确保用户名小写格式、显示名已裁剪；真实 PG migration 成功。 |
| 4 | 注册 | ✅ | `POST /api/v1/auth/register`，trim/小写规范化、长度验证、Argon2 PHC 入库、201 + token + 安全用户对象；重复用户名 409 `USERNAME_TAKEN`。 |
| 5 | 登录与 JWT | ✅ | `POST /api/v1/auth/login`，正确/错误密码/不存在账号分支；错误统一 401 `INVALID_CREDENTIALS`；JWT HS256、exp/sub 必需、错误/过期/缺失 token 拒绝；响应 `Cache-Control: no-store`。 |
| 6 | 当前用户资料 | ✅ | `GET /api/v1/me` 与 `PATCH /api/v1/me` 需 Bearer；只返回白名单字段；显示名 trim/长度检查；无 `password_hash` 泄漏。 |
| 7 | 请求/错误契约 | ✅ | 严格 JSON 拒绝未知字段；统一 `{"error":{"code","message","fields"?}}`；32 KiB 请求体上限；CORS 显式白名单。 |
| 8 | 健康检查 | ✅ | `/health/live` 存活；`/health/ready` 并发真实探测 PG `SELECT 1`、Redis `PING`、RabbitMQ 建 channel，带超时；三者 up 时 200，否则 503。 |
| 9 | 自动化测试 | ✅ | 6 单元 + 1 真实依赖集成 = 7 通过；集成覆盖 health、注册、重复、验证、未知字段、登录三分支、鉴权、资料更新、Argon2 存储断言。 |
| 10 | 格式与 lint | ✅ | 远程 `cargo fmt -- --check`、`cargo clippy --all-targets -- -D warnings` 均退出 0。 |
| 11 | 文档与构建环境一致 | ✅ | 新增 `deploy/rust-toolchain.Dockerfile` 记录 `coco-rust:1.98.1`（官方 `rust:1.98.1-bookworm` 加 rustfmt/clippy）；远程 cargo 脚本默认该镜像；说明为何没有用裸机工具链。 |

## 4. 偏差、决策与遗留

1. **端口 8080/18080 冲突**：启动首次失败 `Address already in use`，`ss -ltnp` 证实两端口均为既有 `docker-proxy` 占用。依照不触碰既有业务原则，只把本项目 `.env` 的 `APP_BIND` 设为 `0.0.0.0:28080`；实测 28080 可绑定且健康。同步修订 `REQUIREMENTS.md`（FR-UI-01 / NFR-SEC-02 / 用例前提）、`DESIGN.md` 与 `PLAN.md` 的默认后端端口为 28080。此为运行环境约束触发的非产品范围变更，不改变任何 IM 功能或安全目标。
2. **rustfmt/clippy 不在官方镜像**：为落实计划中 lint/格式门禁，制作 `coco-rust:1.98.1`。`scripts/remote-cargo.sh` 默认改用该 tag，Dockerfile 可复现。镜像没有写入任何凭据。
3. **同步脚本说明**：本机无 `bash`，M3 使用 Windows `tar.exe` 生成 zip、`scp` 上传并在服务器解压到 `/root/coco-im-src`；`scripts/sync-to-server.sh` 供有 bash 的开发环境使用。此同步方式不改变“所有编译在服务器”的约束。
4. **M4 起点**：完整 schema、好友/群/会话/消息/实时/异步尚待 M4；M3 仅 `users` 与基础鉴权。登录不存在账号时执行一次 Argon2 作为时序缓解，生产级限流/审计留待后续按需求/设计补齐。

**结论：M3 验收项全部满足，通过。**
