# M6 Review — 集成验收与最终交付

- **评审日期**：2026-12-17
- **评审范围**：完整 C/S 系统、发布版部署、真实桌面端到端、性能/容量/安全证据、文档与 Git 交付
- **评审结论**：**通过（PASS）— M0–M6 全部完成，满足已批准需求与验收标准（Definition of Done）**

## 1. 最终交付与目标环境

- 仓库：`https://github.com/mei-1028/coco-im.git`，`main` 分支已推送全部里程碑；运行中服务由提交 `82e6f1d` 的 `git archive HEAD` 在服务器重新编译发布。
- 服务器：`fnos-alma`（AlmaLinux 10.2 x86_64，4 vCPU/15 GiB）；应用发布版 `/root/coco-im-target/release/coco-im-server`，启动脚本 `/root/coco-im-deploy/remote-run.sh`，PID 文件 `/root/coco-im-server.pid`，日志 `/root/coco-im-server.log`。
- 依赖：项目独立 Docker Compose 栈 `coco-im-prod`（PostgreSQL 17.12、Redis 7.2.8、RabbitMQ 4.0 management），全部 healthy，仅绑定服务器回环；真实凭据只在服务器 `0600` `.env`，仓库仅登记变量名与生成脚本。
- 当前进程：最终重复部署后 PID `2568028`，`127.0.0.1:28080/health/ready` 返回 HTTP 200 `ready`，依赖均 up，`async:{outbox_pending:0,outbox_published:20501,processed:20501}`；服务器剩余根盘约 5.9 GB，项目 release target 875 MB。
- 公共入口：`http://192.168.0.107:28080`（内网 HTTP，生产公网应加 TLS 反代）。Electron 客户端默认 `http://127.0.0.1:28080`，登录页可填写局域网地址并记忆。

## 2. 最终门禁（真实重新执行）

### 2.1 后端 — 服务器 `coco-rust:1.98.1` 容器

```text
$ /root/coco-im-src/scripts/remote-cargo.sh fmt -- --check
FMT_EXIT=0

$ /root/coco-im-src/scripts/remote-cargo.sh clippy --all-targets -- -D warnings
Finished `dev` profile ... in 56.21s
CLIPPY_EXIT=0

$ /root/coco-im-src/scripts/remote-cargo.sh test
test_exit=0
test result: ok. 7 passed; 0 failed       # unit: validation/JWT/Argon2/config redaction
test result: ok. 1 passed; 0 failed       # auth_integration: real HTTP + PG/Redis/broker
test result: ok. 1 passed; 0 failed       # im_integration: full IM REST/WS/Outbox/consumer
合计 9 passed / 0 failed
```

集成测试在真实 PostgreSQL/Redis/RabbitMQ 上启动真实路由与后台 worker，覆盖：注册重复/密码哈希/JWT/资料/健康 live+ready+async；好友搜索/申请/接受/拒绝/重复/删除幂等；唯一单聊与权限；REST 消息原文/幂等重放/seq；历史 before/after 游标；未读与已读水位单调截断；删好友后只读与 `NOT_FRIENDS`、重加复用会话；建群/邀请/移除/退群后不可读写/重加/转让/owner 退出约束；3 条真实 WS 的 auth/在线租约/多连接引用/4001 关闭/ping-pong/未知类型/ack/广播/重复不重广播/已读广播；Outbox published+消费者投影恰好 1+手工重投 Duplicate 幂等。测试清理或使用随机前缀隔离，不依赖固定种子，不伪造输出。

### 2.2 客户端 — Node 24 / Windows

```text
npm run typecheck   exit 0
npm run lint        exit 0
npm run build       exit 0   (Vite production bundle in ~0.6s)
npm test            exit 0   Test Files 4 passed (4) / Tests 31 passed (31)
npm run test:e2e    exit 0   1 passed (约 6–7s，真实 Electron 38.8.6 双进程 + 发布版后端)
```

最终 E2E 对由提交 `82e6f1d` 重新编译并启动的发布版后端再次运行通过。覆盖注册→填写服务器地址→加好友→申请实时显示→接受→自动进入单聊→双向实时消息→弹窗建群选好友→群聊设置成员回读→群实时消息→真实 WebSocket 断开重连/离线消息补拉/无重复→reload 历史仍在→退出登录→保留服务器地址重新登录→单聊与群聊恢复。截图为最终真实窗口 `docs/screenshots/m5-electron-e2e.png`。

前述各 Review 中记录的失败与修复（fmt/clippy 首轮、Redis 租约比较、测试信封、客户端 fake socket 升序断言、mock hoist、E2E 网络模拟不关闭长连接等）均保留在对应 Review；最终门禁全部重新执行通过。

## 3. 部署自动化实测

1. 服务器工具镜像 `coco-rust:1.98.1` 可由 `deploy/rust-toolchain.Dockerfile` 复现。
2. `deploy/generate-env.sh` 的变量名/权限逻辑经临时路径语法核验，不打印密钥；`deploy/docker-compose.yml` 配置校验通过并实际启动三个 healthy 依赖。
3. 修复了容器内 `cargo clean` 无法删除 bind mount 根 `/target` 的问题：`scripts/remote-cargo.sh clean` 现在仅清空项目专属宿主机 target 内容，实测释放 875 MB→0 且正在运行的旧进程保持服务不受影响。
4. `scripts/deploy-remote.ps1` 初次全量运行暴露 Windows PowerShell 将 Cargo stderr 进度视为终止性 `NativeCommandError`；改为保留原生命令输出、显式检查退出码后复跑成功。
5. **一键干净部署实测**：`.\scripts\deploy-remote.ps1 -Action Deploy -Clean` → `git archive HEAD` → 上传解包 → 清项目 target → 服务器容器内 release 编译 `Finished release profile in 2m 36s` → 安装 runner → 重启，`DEPLOY_EXIT=0`，`running pid=2567057 binary=/root/coco-im-target/release/coco-im-server`，ready HTTP 200。
6. **重复部署实测**：再次 `-Action Deploy`（不 clean）增量构建 `Finished in 0.16s`，优雅停止旧 PID 并启动新 PID `2568028`，`REDEPLOY_EXIT=0`；`-Action Status -SkipBuild` 返回 `STATUS_EXIT=0` 并打印 ready。Cargo 进度在 Windows PowerShell 以 stderr 颜色显示属正常，脚本最终退出码与就绪状态为准。
7. 进程管理也验证了“二进制缺失时 `restart` 明确拒绝启动并报可操作错误”，未假装健康；随后通过完整 Deploy 恢复。

README 已重写为从空环境复现的完整说明（工具镜像、密钥、Compose、Windows/Linux 构建启动、环境变量、客户端、测试、性能/容量/安全脚本、范围）。

## 4. 性能与容量实测（发布版真实环境）

原始 JSON：[m6-performance.json](../reports/m6-performance.json)、[m6-capacity.json](../reports/m6-capacity.json)。脚本可用 `scripts/load-test.mjs`、`scripts/capacity-test.mjs` 复跑。

| 验证 | 实测 | 目标/结论 |
|---|---|---|
| 登录 Argon2 校验，30 次 | P50 17.19ms、**P95 19.00ms**、max 20.22ms | <800ms ✅ |
| 鉴权会话列表 REST，200 次 | P50 0.95ms、**P95 1.13ms**、max 1.76ms | <150ms ✅ |
| WS 发送→对端收到，100 次 | P50 46.64ms、**P95 48.07ms**、max 52.15ms | <300ms ✅ |
| WS 发送→发送者 ACK，100 次 | P50 3.95ms、**P95 5.93ms** | 观测项；落库先于 ACK |
| 并发 WS | **100 个认证成功，负载后 100 个仍 OPEN**（12 个真实账号，A/B 各 1 连接，其余 98 个观察连接） | ≥100 ✅ |
| 群规模 | 注册 200 个真实用户、创建含 199 名受邀者+owner 的群（47.89ms）；GET `/members` 回读 **200**、owner 正确 | 200 ✅ |
| 单会话历史容量 | 同群 **10,000 条**消息通过 WS 逐批发送，ACK seq 连续 1..10000；平均 3.87ms/条（合并 38.70s） | ≥10,000 ✅ |
| 分页 | 非群主成员经 REST 读取；backward 50 页 + forward 50 页，各得到唯一、有序、完整的 1..10000；每页最大 200，未超上限；总耗时 392.49ms | 有界分页 ✅ |
| 异步追平 | 通过 `/health/ready` 等待 Outbox；`pending_after=0`，`published_delta=10000`、`processed_delta=10000`，约 22.16s 追平 | 最终一致、幂等 ✅ |

性能测试使用独立的 12 个 `perf_<runid>_*` 用户；容量测试使用 200 个 `cap_<runid>_*` 用户及同名群；不删除既有数据、不影响真实业务。负载数值为同一 LAN 环境客户端到 release 进程的实测，非理论估算。

## 5. 安全、健壮性与仓库卫生

- **故障降级实测**：停止项目自有 `coco-prod-redis` 后 `/health/ready` 返回 HTTP 503 `{"status":"degraded","checks":{"postgres":"up","redis":"down","rabbitmq":"up"},...}`；`docker start` 恢复 healthy 后轮询重新返回 HTTP 200 `ready` 且 `redis:"up"`。没有谎报就绪，没有破坏他人容器。
- **凭据扫描**：`node scripts/security-check.mjs --report docs/reports/m6-security.json`；扫描完整已跟踪快照与可达 Git 历史，未见禁止的 `.env`/私钥/证书/密钥文件名，未见高置信度 secret 模式（GitHub/AWS/Slack token、PEM 私钥、带真实密码的服务器数据库 URL、代理凭据），仅 `deploy/.env.example`（明显无效示例）被跟踪，`.gitignore` 必需规则齐全。结果 `passed:true`，详见 [m6-security.json](../reports/m6-security.json)。
- **前端安全**：仅文本渲染、CSP、Electron isolation/sandbox/noNode/preload 只读；JWT 不写日志，不存主进程；token 仅内存/sessionStorage。服务器 `.env` 0600 未入库；代理/服务器登录秘密未出现在仓库、报告、截图、日志或前端包。
- **测试数据卫生**：性能/容量/E2E 随机账号前缀 `perf_/cap_/e2ea/e2eb_`，口令运行时随机且不落盘；测试数据保留用于审计，不污染任何预存用户。
- **备份建议**：README 提供 `pg_dump`；数据卷不由 Compose down/redeploy 删除。

## 6. 验收标准逐项结论

| AC | 判定 | 最终证据 |
|---|---|---|
| AC-01 注册/登录/JWT/密码哈希 | ✅ | `auth_integration` 真实依赖（注册规范化、重复409、未知字段、错误密码/不存在用户统一401、无token/非法token401、/me/PATCH、Argon2 PHC 存储）；M6 客户端真实注册/退出再登录；性能登录P95 19ms |
| AC-02 好友全流程 | ✅ | `im_integration` 搜索/申请/重复/反向/接受/拒绝权限/好友列表/删除/幂等/重加；真实 Electron 双客户端搜索加好友与实时接受 |
| AC-03 群创建/权限/成员管理/退出隔离 | ✅ | `im_integration` 创建校验/去重/成员200上限代码/非owner403/加人409/移除退群不可读写/重加/转让/owner退出约束；M6 真实200人群 GET 回读；Electron 真建群/群设置成员/群消息；组件测试 owner 邀请/转让/退出/普通成员隐藏控件 |
| AC-04 ACK/持久化/seq/实时/幂等 | ✅ | `im_integration` REST+WS 原消息/重放 duplicate/seq连续/对端 created/发送者不重复/广播去重；容量10000消息连续ACK；E2E确认无pending无重复 |
| AC-05 非成员访问/空消息拒绝不落库 | ✅ | 后端集成非成员 REST 404、空/空白消息400 fields；WS错误事件+连接可继续；M6 客户端单元/组件验证；成员与私聊发送通知鉴权 |
| AC-06 离线持久化/重连补拉/幂等 | ✅ | 后端离线历史/after_seq 游标；Electron 真实断网关闭WS→他端发送→自动重连增量补拉仅1条、reload仍持久；容量10k双向分页完整 |
| AC-07 已读单调/截断/未读 | ✅ | 后端集成 read_seq GREATEST/LEAST、999截断到最大seq、0不回退、负值400、未读排除自己并归零；客户端 reducer/组件显示未读；E2E真实读已读广播虽主要组件覆盖UI徽标，不夸大 |
| AC-08 Redis 在线引用/断开清理 | ✅ | 后端集成真实WS多连接：关闭A一条仍online、关闭最后一条清理变false、无效token 4001；E2E在线状态/重连；M6 Redis停机降级/恢复实测 |
| AC-09 Outbox published/幂等消费/投影指标 | ✅ | 后端集成轮询 published + projection=1 + 重投 Duplicate仍(1,1)；M6容量10000事件 pending0/published+10000/processed+10000；ready async计数实际运行 |
| AC-10 健康真实探测与降级 | ✅ | live/ready auth集成+发布版实际HTTP200；Redis停止实测HTTP503 degraded、恢复200；健康探测各项/超时/async实现审查 |
| AC-11 Electron 构建/登录/会话/联系人/建群/实时/重连 | ✅ | TypeScript strict/oxlint/Vite构建；31客户端 tests；真实 Electron 双进程对发布版 E2E最终7.0s/1passed（含注册、联系人、单聊、建群、群消息、断线重连补拉、reload、退出重新登录） |
| AC-12 部署可重复/README/无凭据/记录/提交推送 | ✅ | 一键 Deploy -Clean 与重复 Deploy exit0、运行发布版ready；README完整重写；security report passed；M0–M6 Review/PROGRESS 更新；每里程碑独立提交并推送 main；最终 git 状态清洁与远端同步（见最终交付记录） |

### NFR 结论

- **安全（SEC-01..03）**：上述认证/授权/输入/渲染/日志/CORS/依赖回环/客户端隔离证据与扫描通过。
- **可靠（REL-01..02）**：事务/锁/幂等/Outbox/consumer/降级恢复实测通过；实时 Hub 为单实例 best-effort，由重连续传保证收敛（已记录设计边界，不宣称推送 exactly-once）。
- **性能/容量（PERF-01..02）**：真实数据全部达标，见 §4。
- **易用/维护/可观测/可部署/兼容（USE/MAINT/OBS/PORT/COMPAT）**：界面中文、状态与错误明确、键盘操作；fmt/clippy/TS strict/oxlint/test；结构化日志/health async 计数；README/脚本/锁文件；Windows Electron + AlmaLinux 发布实测。未做 electron-builder 安装包、未做多实例 HA、音视频/E2E 加密/附件等非目标在需求与 README 明示。

## 7. 遗留风险与范围边界（不阻断验收）

1. 单实例进程内 Hub；未来多实例需外部路由/网关，本期需求仅单实例容量已实测。
2. 实时连接安全为内网 HTTP/WS；公网需 TLS 反向代理、限流/审计加强（本期范围外）。
3. 服务器根盘较紧（剩余约 5.9GB）；脚本会清理项目专属 target 再编译，不删他人数据；后续 Electron 安装包/大体积依赖需先规划磁盘。
4. Electron 仅以开发/生产运行物 + Playwright 真实启动验收，不生成签名的 Windows 安装包（需求未要求）。
5. 测试账号/消息保留在验收数据库用于审计；部署生产时用 `generate-env.sh` 新密钥、空卷即可从零启动。

**最终结论：M6 集成验收通过；全部交付物存在、经过真实执行验证、已记录评审并推送。**
