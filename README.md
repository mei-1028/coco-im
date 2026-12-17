# Coco-IM

Rust + Electron 的 C/S 即时通讯项目，采用 PostgreSQL、Redis、RabbitMQ。项目按 M0–M6 里程碑瀑布式开发，当前已完成 M3 后端基础（健康检查、注册、登录、JWT、资料）。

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
client/              Electron + React 客户端（M5 起）
```

## 后端运行（当前 M3）

- 工具镜像：`docker build -t coco-rust:1.98.1 -f deploy/rust-toolchain.Dockerfile .`（仅服务器需要，Rust 1.98.1 + rustfmt + clippy）。
- 依赖：按 `deploy/.env.example` 准备独立 `.env`，启动 `deploy/docker-compose.yml` 的 PostgreSQL/Redis/RabbitMQ。真实 `.env` 与运行时密码绝不提交。
- 服务器构建：`scripts/remote-cargo.sh check --tests`、`test`、`fmt -- --check`、`clippy --all-targets -- -D warnings`；脚本从 SSH 环境转发代理、从服务器 `.env` 文件注入运行时变量，本机不编译 Rust。
- 运行时变量：`DATABASE_URL`、`REDIS_URL`、`RABBITMQ_URL`、`JWT_SECRET`（至少 32 字节）；`APP_BIND`、`JWT_TTL_SECS`、`CORS_ORIGINS`、`LOG_FORMAT` 可选。`APP_BIND` 默认 `127.0.0.1:8080`；本项目服务器因既有服务占用 8080/18080，实际配置为 `0.0.0.0:28080`。
- 启动服务器编译产物 `coco-im-server` 后：`GET /health/live` 返回存活；`GET /health/ready` 真实探测三项依赖并仅在全部可用时返回 200。REST 前缀 `/api/v1`，认证端点 `/auth/register`、`/auth/login`、`/me`（详见设计文档）。
- 客户端/测试的统一后端默认地址为 `http://127.0.0.1:28080`，可通过配置覆盖。
