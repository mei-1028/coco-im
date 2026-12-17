# Coco-IM

Rust + Electron 的 C/S 即时通讯项目，采用 PostgreSQL、Redis、RabbitMQ。项目按 M0–M6 里程碑瀑布式开发。

- 开发计划：[docs/PLAN.md](docs/PLAN.md)
- 当前进度（单一事实来源）：[docs/PROGRESS.md](docs/PROGRESS.md)
- 需求分析：[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)（M1）
- 系统设计：[docs/DESIGN.md](docs/DESIGN.md)（M2）
- 完整部署与运行说明将在 M6 完成后更新到本文件；当前仅完成 M0 环境就绪。

## 仓库结构

```text
deploy/              Docker Compose 基础设施（镜像、卷、健康检查）；真实 .env 不入库
docs/                计划、需求、设计、进度与各里程碑 Review
scripts/             远程编译与同步脚本（Cargo 仅在服务器运行）
server/              Rust 后端（M3 起）
client/              Electron + React 客户端（M5 起）
```
