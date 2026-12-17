# M0 Review — 环境就绪

- **评审日期**：2026-12-17
- **评审结论**：**通过（PASS）**
- **范围**：远程服务器基础依赖、代理、Rust 编译路径、Git 仓库初始化；不包含产品代码。

## 1. 验收清单

| # | 验收项 | 结果 | 证据 |
|---|---|---|---|
| 1 | SSH 可免交互访问服务器 | ✅ | `ssh -o BatchMode=yes root@192.168.0.107` 执行成功；返回 `fnos-alma`、AlmaLinux 10.2、`uid=0(root)`；既有 SSH key 可用，无需写入密码 |
| 2 | Docker daemon 可通过代理拉取镜像 | ✅ | 初始 `docker pull postgres:17-alpine` 返回 `Proxy Authentication Required`；修正 daemon 认证代理后重启 Docker，重试成功：`Status: Downloaded newer image for postgres:17-alpine`，Digest `sha256:af0fdbc877fc571fd90e131fc083cd84b6ab35e2123a34192592c016cffb8428`。另成功拉取 `rabbitmq:4.0-management-alpine`，Digest `sha256:f1991b7d1d191a1f98bcf1574917b7fd43758189383049fef398e79f0592a88c` |
| 3 | 重启 daemon 不影响既有业务 | ✅ | 重启前后运行容器集合均为 26 个，差集为空（`running before=26 after=26`, `missing after restart:` 为空，后续复核仍为 26） |
| 4 | PostgreSQL Docker 依赖运行且健康 | ✅ | `docker compose ... up -d --wait` 显示 `coco-prod-postgres Up (healthy) 127.0.0.1:15432->5432/tcp`；psql 验证 `coco_im / 17.12` |
| 5 | Redis Docker 依赖运行且健康 | ✅ | `coco-prod-redis Up (healthy) 127.0.0.1:16380->6379/tcp`；带 `REDISCLI_AUTH` 的 `redis-cli PING` 返回 `PONG` |
| 6 | RabbitMQ Docker 依赖运行且健康 | ✅ | `coco-prod-rabbitmq Up (healthy) 127.0.0.1:5673->5672/tcp, 127.0.0.1:15673->15672/tcp`；`rabbitmq-diagnostics -q check_running` 返回 fully booted and running；管理 API `/api/overview` 鉴权访问返回 HTTP 200 |
| 7 | Rust 工具链在服务器可用、代理下 cargo fetch/test 通过 | ✅ | 服务器 `/root/coco-im-deploy/remote-cargo.sh` 使用 `rust:1.98.1-bookworm` 容器：`cargo 1.98.1 (797e8a9bc 2026-08-05)`；烟雾项目 `cargo fetch` 输出 `Updating crates.io index`、`Downloading crates ...`、`Downloaded itoa v1.0.19`；`cargo test` 编译并运行成功（0 failed）；`cargo run --quiet` 输出 `cargo-smoke-ok` |
| 8 | 依赖使用独立项目、不可变卷隔离 | ✅ | Compose `name: coco-im-prod`，容器 `coco-prod-*`，独立卷 `coco-im-prod-pg-data` / `coco-im-prod-redis-data` / `coco-im-prod-rabbitmq-data`；未删除/重建任何既有 `coco-im-*` 或业务容器 |
| 9 | 凭据不落仓库 | ✅ | `.gitignore` 覆盖 `.env`、`.env.*`（保留 `.env.example`）、`*.local`、`*.key`；服务器 `.env` 为 0600 且仅在远程；`deploy/.env.example` 仅含占位符；`git grep`/提交前审计验证无服务器密钥 |
| 10 | 仓库初始化、文档与提交 | ✅ | `git init -b main`；已设置 `origin` 为 `git@github.com:mei-1028/coco-im.git`；M0 文件提交并推送 `main`（最终提交短哈希见进度文档/提交历史） |

## 2. 冲突与处理记录

1. **代理配置缺失认证**：用户给出代理 `198.18.0.1:7890`，从服务器侧无法直连；服务器既有环境代理为认证后的本机 `127.0.0.1:7890`（凭据由运行时环境提供，不在仓库）。首次更新 daemon.json 后仍出现 407，随后使用运行时环境中的完整认证 URL 写入 `/etc/docker/daemon.json`（0600，备份原件），重启并验证拉取成功。未输出或提交代理口令。
2. **端口冲突规避**：既有业务占用 6379/5672/15672/8080，本栈将依赖映射到 15432/16380/5673/15673，均只绑定回环；应用监听 18080 待后续部署。
3. **服务器未安装裸机 Cargo**：采用既有 Rust 1.98.1 镜像在服务器内执行 Cargo，并将源码、target、Cargo 缓存持久化到服务器目录，符合「Rust 一律在服务器上编译、本机不装工具链」的硬约束，同时避免额外 ~1 GB 安装消耗与版本漂移。此为实现层面的已记录自主决策，不构成阻塞。
4. **磁盘空间**：根分区约 6.9 GB 可用（91% 已用），后续编译将复用共享 target 并在构建后清理不必要中间产物；不删除他人数据。已在实际烟雾测试中验证缓存可写、构建可完成。

## 3. 偏差/风险

- 服务器磁盘较紧：作为持续风险跟踪；如后续 release 构建空间不足，将优先清理本项目烟雾 target/临时文件并检查增量目录，不会未经确认删除旧业务数据。
- 远程依赖仅绑定回环以保证安全；本地客户端验证通过 SSH 隧道或服务器上运行测试。

**结论：M0 所有验收项通过，可进入 M1。**
