# M2 Review — 系统设计基线

- **评审日期**：2026-12-17
- **评审对象**：`docs/DESIGN.md` v1.0；需求输入 `docs/REQUIREMENTS.md` v1.0
- **评审结论**：**通过（PASS）**，允许进入 M3 后端基础实现。

## 1. 自测证据

执行命令：`node scripts/check-design.mjs && node scripts/check-requirements.mjs`（退出码 0）

```json
{
  "check": "M2 system design baseline",
  "sections": 14,
  "requirementsCovered": 62,
  "adrs": 15,
  "designedTables": 9,
  "restRoutesChecked": 13,
  "wsMessagesChecked": 13,
  "mermaidDiagrams": 2,
  "lines": 484
}
PASS: design sections, diagrams, requirements traceability, API/WS contract, data tables and ADRs verified.
```

M1 基线复核仍为 50 条 FR、40 条 P0、12 条 NFR、12 条 AC、8 个用例，检查通过。`git diff --check` 通过。

## 2. 验收清单

| # | 评审项 | 结果 | 证据/说明 |
|---|---|---|---|
| 1 | 架构图与组件边界 | ✅ | §2 Mermaid 组件图 + 职责表；REST/WS 共用领域服务，Hub 仅内存实时推送，PG 权威，Redis 在线，RabbitMQ 异步投影 |
| 2 | 技术选型论证 | ✅ | §3 表覆盖 axum/SQLx/Argon2/jsonwebtoken/redis/lapin/React/Vite 等并说明不选型理由 |
| 3 | 数据库 ER 与约束 | ✅ | §4 Mermaid ER + 9 张表完整列/约束/索引/不变量；部分唯一索引防重复 pending/单聊/owner；软退出支持退群隔离与历史保留 |
| 4 | 消息协议与状态机 | ✅ | §7 WS 握手/4001/清理、客户端 4 类消息、服务端 13 类事件、幂等/ACK/排除发送连接/乱序按 seq 处理 |
| 5 | REST API 契约 | ✅ | §6 认证/好友/群/会话/消息/在线/已读全量方法、请求、响应、错误码与分页游标，统一错误体 |
| 6 | 鉴权与安全 | ✅ | §9 覆盖 Argon2、JWT 算法固定、每资源活跃成员校验、严格输入、CORS 白名单、依赖回环、Electron 安全配置、日志脱敏 |
| 7 | 可靠性与一致性 | ✅ | §8 事务内锁顺序、seq 分配、发送者+会话锁、幂等重发、同事务 outbox、publisher confirms/退避、消费者按消息 ID 幂等、失败降级与重启恢复 |
| 8 | 可观测与部署 | ✅ | §10 live/ready 逐项检查、async 计数、结构化日志脱敏、远程 Cargo 容器与 Compose 独立卷 |
| 9 | Electron 客户端设计 | ✅ | §11 安全壳/preload 边界、三栏交互、token、乐观发送同 id 重试、重连退避+增量补拉、可访问性/定位与测试策略 |
| 10 | 决策记录与需求追踪 | ✅ | §14 ADR-001..015；§13 矩阵覆盖全部 62 条正式需求；自动检查逐 ID 验证 |
| 11 | 文档一致性 | ✅ | 需求与设计均无未解析模板；M1 基线复核通过；接口/字段与追踪命名一致 |

## 3. 评审发现与修订

1. **自动检查首次失败**：`check-design.mjs` 报 `requirements missing from design: NFR-SEC-03`。核对发现 §13 表漏列该条（正文 §9/§11 已有 XSS/纯文本渲染对应控制）。已在追踪表补充 `NFR-SEC-03 → §4.2, §9, §11.1` 并复跑全绿；保留了检查失败→修复→通过的记录。
2. **历史分页契约歧义**：初稿 §6.4 对“既不传 before_seq 也不传 after_seq”的描述与“省略时 after_seq=0”冲突。修订为明确三种模式：无游标=最新一页；before_seq=更旧；after_seq=更新；同时传 400；`items` 始终按 seq 升序；默认 limit 50，上限 200。后续后端测试按此契约。
3. **未读口径细化**：需求术语对未读的简述可能被理解为 `last_seq - read_seq`，设计 §4.3/§8.4 明确为排除自己、排除加入前、计数活跃成员新消息；满足 FR-CONV-04。M4 集成测试将逐项验证。
4. **SSRF/输入类额外字段**：设计明确 `deny_unknown_fields` 且不提供附件 URL 抓取；无外呼用户可控 URL。
5. **保留风险**：根盘空间有限、无多实例 HA、无 TLS 终止（本期依赖内网/回环）；Electron 自动化环境取决于本机桌面可用性。均符合已批准范围，不作为 M2 阻断。

## 4. 进入 M3 的前置条件

- M0 三依赖运行已验证；M3 只需新增 Rust 工程与 users 迁移、配置/日志、认证/资料/健康接口及测试。
- 编译仍必须通过服务器 `scripts/remote-cargo.sh`；不得在本机执行 Cargo 构建。测试连接使用服务器项目环境（DB 可独立测试库/隔离数据），不提交任何凭据。
- M3 将以自动化测试 + 真实依赖健康响应为证，不预先宣称 M4/M5 功能完成。

**结论：M2 系统设计通过评审。**
