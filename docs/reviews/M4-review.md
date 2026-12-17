# M4 Review — 后端 IM 核心

- **评审日期**：2026-12-17
- **评审对象**：`server/` 完整 IM 后端（迁移 `0002_im.sql`、REST、WS、Redis 在线、Outbox/RabbitMQ）
- **评审结论**：**通过（PASS）**，允许进入 M5 Electron 客户端。

## 1. 远程门禁与真实测试

全部执行于远程服务器容器 `coco-rust:1.98.1`：

```text
fmt_exit=0
clippy_exit=0   # cargo clippy --all-targets -- -D warnings
test_exit=0
test result: ok. 7 passed; 0 failed  (unit: validation/config/JWT/Argon2/models)
test result: ok. 1 passed; 0 failed  (auth_integration, real PG/Redis/RabbitMQ)
test result: ok. 1 passed; 0 failed  (im_integration, real PG/Redis/RabbitMQ + WebSocket)
```

`tests/im_integration.rs` 是约 1000 行的真实链路集成测试：启动真实 axum 路由与 outbox publisher/consumer worker，以随机用户名注册三用户（不依赖固定种子），通过真实 HTTP 与 `tokio-tungstenite` WebSocket 验证并断言每个响应。

### 1.1 集成覆盖

| 范围 | 已执行断言 |
|---|---|
| 搜索/好友 | 用户名规范化精确搜索与 404；自加 400 `CANNOT_FRIEND_SELF`；发申请 201；同向重复 409 `REQUEST_PENDING`；反向 409 `REVERSE_PENDING`；仅收件人可收件/接受；重复接受 409 `REQUEST_NOT_PENDING`；好友列表与 online=false；幂等重复删除好友 204 |
| 单聊/历史/未读 | 接受后唯一 direct 会话与 `can_send=true`；第三方不可读写；消息原文保留（含首尾空白）；同 `client_msg_id` 重发 200 `duplicate=true` 且同 seq/原文；空内容 400；同会话 seq 1→2；历史两种游标/limit/`has_more`/`next_*`；`last_read_seq` 单调、截断到最大 seq、负值 400；自己消息不计未读；A/B 未读各为 1，已读后 0 |
| 删除好友 | 保留历史可读、`can_send=false`、新发送 403 `NOT_FRIENDS`；重新加好友复用同一 `conversation_id` |
| 群管理 | 空群名/空成员 400；创建 201 群主正确、重复成员去重；非群主加人 403 `NOT_OWNER`；群主加人成功、重复加人 409 `ALREADY_MEMBER`；群消息 seq；移除成员后其读取/发送 404 且会话列表消失；重新加入恢复；转让后 owner 正确且旧群主无管理权限；群主有他人时退出 409 `OWNER_MUST_TRANSFER`；旧成员退出；群主移除最后一个他人后独自退出成功 |
| WebSocket | 三个连接（A 两连接、B 一连接）真实 auth；presence A/B 在线、C 离线；ping/pong 回显 nonce；未知 type 返回 `UNKNOWN_MESSAGE_TYPE` 且连接仍可用；REST 新消息向 A 两连接和 B 推送 `message.created`；WS 发送者收 `message.ack(duplicate=false)`、其他连接（含 A 的第二连接）收 `message.created` 而发送连接不重复收；同 id WS 重发 `duplicate=true` 同 seq、对端无广播；空内容返回带错误的 WS `error`；`conversation.read` 广播给三个连接；关闭 A 第二连接后 A 仍在线（多连接引用）；最后 A 连接关闭并清理 Redis 后 presence 变 false；无效 token 收到 `UNAUTHORIZED` 并以协议 CloseCode 4001 关闭 |
| Outbox/RabbitMQ | 新消息事件在 10s 轮询窗口内变为 `published`；消费者生成恰好 1 条投影；同一信封再次 `project_delivery` 返回 `Duplicate`，`processed_events`/`message_projections` 仍各为 1 |

## 2. 服务器真实运行证据

`cargo build` 后在服务器重启本项目二进制（仅 kill 本项目 PID，不触碰其它容器）：

```text
pid=2345311 alive=yes
GET http://127.0.0.1:28080/health/ready
HTTP 200
{"status":"ready","checks":{"postgres":"up","redis":"up","rabbitmq":"up"},
 "async":{"outbox_pending":0,"outbox_published":53,"processed":53}}
```

从开发机访问 `http://192.168.0.107:28080/health/ready` 同样返回 200 与上述计数，说明 M4 真实进程及后台 worker 正在运行。数据库迁移 `0002_im.sql` 已由服务/测试真实应用。

## 3. 实现对照验收清单

| 需求/设计 | 实现 | 验证 |
|---|---|---|
| FR-FRIEND-01..06 | REST 搜索/申请/收件发件/接受拒绝/好友列表/删除；事务锁请求、唯一部分索引防重复 pending、唯一 direct 复用；在线布尔来自 Redis；WS `friend.request/accepted`、`conversation.updated` | 集成测试覆盖 01–05；06 事件实现，客户端由刷新补偿 |
| FR-GROUP-01..06 | 群创建、成员列表、加人（含软退出重加）、移除、退出、转让；会话行锁；唯一 owner 索引；事件 `conversation.updated/removed` | 集成测试覆盖 01–05；事件实现 |
| FR-CONV-01..04 | 会话列表动态摘要/排序/未读/对端与群信息/can_send；活跃成员校验；历史游标 | 集成测试覆盖 |
| FR-MSG-01..09 | REST+WS 共用 `messages::send_message`；sender 行锁→会话行锁→seq 分配；原文保留与字节校验；同事务消息/摘要/outbox；幂等返回原消息；推送排除发送 WS 连接；服务端只以提交结果 ACK | 集成测试覆盖 01–07；08/09 客户端 M5 实现与此后端契约配合 |
| FR-RT-01..05 | WS 首帧 auth 5s 超时/4001、ping/pong、写入前鉴权、结构化错误、JSON ping/pong 与 Redis 75s 租约、广播事件 | 集成测试覆盖鉴权/错误/事件/清理/4001 |
| FR-ASYNC-01..03 | durable direct exchange `coco.events`、quorum queue `coco.message.events`、confirm、持久消息属性、quorum 重试退避、消费者手动 ack/prefetch、`processed_events`+`message_projections` 同事务幂等、ready `async` 计数 | 集成测试 + 实际运行计数 53/53、pending 0 |
| FR-OPS-01..03 | 原有 live/ready 扩展真实 async 计数（PG 超时不影响核心 ready）；日志摘要不打印正文/JWT/凭据 | auth 集成断言 async 为整数；live server 证据 |

## 4. 过程中发现并修复的问题（真实执行记录）

1. 初次编译：`Path` 应从 `axum::extract` 导入；`UserSummary` 不能用于 `(UserSummary, DateTime)` tuple `FromRow`。改用 `FriendRow` 映射后通过。
2. 首次集成 presence 失败（false）：Redis `ZADD` 返回整数被错误按 `()` 解码；改为 `i64`/`bool` 后仍因把心跳时间与“当前时间”比较而恒过期；最终按“最近 75s 租约窗口”判断，并直接解码 `(member, score)` 后本地比较，避免 score-bound 编码差异。复测得在线/多连接/断开清理真实通过。
3. Outbox 与 consumer 首次真实运行即成功发布并投影；测试手工重放信封时初稿 payload 外层少包 `message`，修正测试为合法信封后返回 `Duplicate`，幂等断言通过。
4. Clippy `-D warnings` 两次拦截：分页 `if/else` 相同分支已化简；测试 `assert_eq!(bool,true)` 已改 `assert!`。最终两个 lint 门禁均 0。

## 5. 已知边界与 M5/M6 待办

- 后端单实例；连接 Hub 为进程内 broadcast，非跨节点。按设计只承诺重连增量补拉，不承诺推送 exactly-once。
- 未实现账号注销、消息撤回/附件/音视频/E2E 加密（明确非目标）。
- M5 客户端必须按本文实际 JSON 字段对接：`snake_case`、错误封套、`message_batch` 无（历史 `items/has_more/next_before_seq/next_after_seq`）、WS 事件名与字段以设计 §7 为准。
- M6 仍需做最终真实服务 E2E、界面自动化、安全/凭据扫描、性能测量、README 完整部署复现与最终 Review。

**结论：M4 后端核心及真实异步链路、WebSocket、权限与离线/已读行为已验证，通过。**
