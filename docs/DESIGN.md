# Coco-IM 系统设计文档

- **版本**：v1.0（M2 基线）
- **日期**：2026-12-17
- **输入**：[需求基线](REQUIREMENTS.md) v1.0
- **状态**：M2 评审通过后生效；实现偏离须新增 ADR 并更新本文件。

## 1. 设计目标与边界

本期交付一个**单后端实例、可扩展到多连接**的小团队文字 IM：Rust 服务持有业务权威状态，PostgreSQL 保存账号、关系、会话、消息、已读水位、Outbox 与异步消费投影；Redis 仅承载在线连接租约；RabbitMQ 只承载事务消息的异步投影，不在消息 ACK 的同步路径上。Electron 客户端通过 REST 完成管理操作、通过 WebSocket 接收实时事件，并在断线后从 PostgreSQL 补拉。

设计优先级：**正确性（不丢、不重、不越权）> 可验证性 > 实时体验 > 吞吐**。容量目标以需求 NFR-PERF-02 为准（≥100 并发 WS、群 ≤200、单会话 ≥10,000 条可翻页）；不引入分片、多租户、跨实例消息路由。

## 2. 总体架构

```mermaid
flowchart LR
  subgraph Electron["Electron 客户端（Windows）"]
    UI["React + TypeScript 渲染层"] --> APIC["REST Client / Socket Client"]
    MAIN["Electron Main（最小权限）"] --> UI
  end
  APIC -- "HTTPS/HTTP REST + JWT" --> AX["axum Router /api/v1"]
  APIC -- "WebSocket /api/v1/ws" --> WS["WS Gateway（每连接任务）"]
  AX --> SVC["Domain Services"]
  WS --> SVC
  SVC --> HUB["In-process ConnectionHub"]
  SVC --> PG[(PostgreSQL 主存)]
  SVC --> RD[(Redis 在线租约)]
  SVC --> OUT["Outbox Publisher"]
  OUT -- "publisher confirms" --> MQ[["RabbitMQ durable exchange + queue"]]
  MQ --> CON["Idempotent Consumer"]
  CON --> PG
  HUB --> WS
```

### 2.1 组件职责

| 组件 | 职责 | 明确不做 |
|---|---|---|
| `config` | 从环境/`.env` 读取并校验配置；密钥类型不实现明文 `Debug` | 不提供默认密码或默认 JWT 密钥 |
| `db` | SQLx 连接池、嵌入式迁移 | 不在请求路径拼接 SQL 字符串 |
| `auth` | 用户名规范化、Argon2id 哈希/校验、HS256 JWT 签发与验证、提取器 | 不接受客户端声明的用户 ID 作为身份 |
| `api`（REST） | 输入校验、鉴权、调用领域服务、错误映射、CORS/日志中间件 | 不直接向 WS 连接写帧（统一走服务/Hub） |
| `service`（好友/群/会话/消息/已读/在线） | 事务边界、权限和状态转换、产生领域结果 | 不依赖 HTTP 类型；可被 REST 与 WS 共用 |
| `ws` | 首帧鉴权、连接生命周期、命令分派、事件序列化、每连接出站通道 | 不在 WS 中维护第二套业务规则 |
| `hub` | 单实例内 `user_id → 连接出站通道` 映射；按用户集合扇出 | 不当作可靠消息存储；推送失败由补拉补偿 |
| `outbox` | 轮询未发布事件、带确认发布、失败退避、更新发布状态 | 不与业务事务分开写 outbox |
| `consumer` | 独立任务消费持久队列、按消息 ID 幂等、写投影/处理记录 | 不阻塞发送 ACK；不更新业务消息正文 |
| `health` | live/ready 与异步计数 | 不在响应中输出连接串、密钥或原始错误 |

### 2.2 请求与事件主链路

1. **同步写入**：发送命令 → 校验 JWT 与输入 → 开启事务 → 幂等判定 → 权限校验 → 分配 `seq` → 写 `messages`、更新会话摘要、写 `outbox_events` → 提交。提交成功才算成功。
2. **实时通知**：提交后，服务查询/携带活跃成员集合并经 Hub 推送给在线连接；发送连接收到 `message.ack`，其他在线连接收到 `message.created`。Hub 是内存态、尽力而为，不改变已提交事实。
3. **异步投影**：Outbox Publisher 将 `message.created` 发布到持久交换机/队列，收到 broker confirm 后标记 `published`；消费者重复收到同一事件也只产生一次处理结果。
4. **恢复**：连接断开自动重连，重新鉴权后用 REST 按会话增量拉取 `after_seq`；因此在线推送丢失、乱序或重复均不破坏最终一致性。

## 3. 技术选型与论证

| 领域 | 选型 | 论证与约束 |
|---|---|---|
| 后端语言/运行时 | Rust stable（远程工具链 1.98.1）+ Tokio | 用户硬约束；async I/O 适合大量长连接；内存安全 |
| HTTP/WS | `axum` + `tower-http` + `tokio-tungstenite`（由 axum ws 使用） | 同一端口/路由树承载 REST 与升级；`WebSocketUpgrade` 可直接限制帧/消息大小；生态成熟 |
| 数据库访问 | `sqlx`（Postgres、runtime-tokio、uuid/chrono/json、migrate） | 编译期可检查查询；显式事务与 `FOR UPDATE` 可控；迁移内嵌；不需要重型 ORM |
| 密码 | `argon2`（Argon2id，默认成本 m=19456 KiB、t=2、p=1）+ `password-hash` | 内存困难、带盐；需求输入的 72 字节上限沿用常见 bcrypt 兼容策略，校验在应用层 |
| 令牌 | `jsonwebtoken`，仅 HS256 | 与需求一致；24h 过期；`Validation` 固定算法，禁 `none`/算法混淆 |
| Redis | `redis`（tokio + connection-manager） | 仅做 ZSET 租约和 PING；无须持久业务状态，故障可降级 |
| 消息中间件 | `lapin`（AMQP 0-9-1，开启 publisher confirms / consumer ack） | 与 RabbitMQ 原生协议对应；交换机/队列持久化，支持手动确认与 QoS；比自写协议可靠 |
| 日志 | `tracing` + `tracing-subscriber` | 结构化字段；环境过滤；避免记录敏感数据 |
| 客户端壳 | Electron（`contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`、最小 preload） | 用户硬约束；原生桌面窗口安全默认值；主进程不承载业务 |
| 渲染层 | React + TypeScript（strict）+ Vite | 组件/状态生态成熟、类型约束强、Vite 快速开发与打包；无需引入大型状态框架，Context + 专属 reducer/store 足够 |
| 客户端测试 | Vitest + Testing Library；真实后端集成由 Playwright/Node 脚本驱动 | 组件、reducer、协议逻辑可单测；端到端使用真实 HTTP/WS，不对核心链路做假成功 |

**不选型说明**：不采用 ORM 自动迁移（需要精确控制锁与部分索引）；不采用 Redis Streams/List 替代 RabbitMQ（用户硬约束且 Outbox 已在 PG）；不采用 GraphQL（接口数量有限，REST 更易验收）；不将 WebSocket 当唯一写入口（REST 降级为验收必需）。

## 4. 数据模型

### 4.1 ER 概览

```mermaid
erDiagram
  USERS ||--o{ FRIEND_REQUESTS : requests
  USERS ||--o{ FRIENDSHIPS : participates
  USERS ||--o{ CONVERSATION_MEMBERS : joins
  CONVERSATIONS ||--o{ CONVERSATION_MEMBERS : has
  CONVERSATIONS ||--o{ MESSAGES : contains
  USERS ||--o{ MESSAGES : sends
  MESSAGES ||--|| OUTBOX_EVENTS : emits
  OUTBOX_EVENTS ||--o| PROCESSED_EVENTS : consumed_as
  MESSAGES ||--o| MESSAGE_PROJECTIONS : projects_to
```

### 4.2 表结构（迁移目标）

所有主键 `id` 为应用生成 UUID v4（`uuid` 类型）；时间为 `TIMESTAMPTZ`，统一 UTC 存储、RFC3339 输出。以下 DDL 为约束摘要，完整迁移文件是最终可执行事实来源。

**`users`**

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `id` | UUID PK | 用户 ID |
| `username` | VARCHAR(24) NOT NULL UNIQUE，CHECK 为小写且匹配 `^[a-z0-9_]{3,24}$` | 规范化后存储 |
| `display_name` | VARCHAR(40) NOT NULL，CHECK 去首尾空白后 1–40 字符 | 保存去空白后的值 |
| `password_hash` | TEXT NOT NULL | 仅 Argon2 PHC 字符串；永不出 API |
| `created_at` / `updated_at` | TIMESTAMPTZ NOT NULL DEFAULT now() | 更新时间由 PATCH 写入 |

**`friend_requests`**

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `id` | UUID PK | 申请 ID |
| `requester_id` / `addressee_id` | UUID NOT NULL FK→users | `CHECK (requester_id <> addressee_id)` |
| `status` | VARCHAR(16) NOT NULL CHECK ∈ `pending,accepted,rejected` | 新记录 `pending` |
| `created_at` / `responded_at` | TIMESTAMPTZ | 响应后写 `responded_at` |

部分唯一索引：`UNIQUE (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id)) WHERE status='pending'`，数据库层保证任意方向最多一条 pending。另有收件人、发件人查询索引。历史已处理记录保留用于审计与正确展示，不阻止未来重新申请。

**`friendships`**

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `user_low_id` / `user_high_id` | UUID NOT NULL FK→users | `CHECK (user_low_id < user_high_id)`，应用将两 UUID 排序 |
| `created_at` | TIMESTAMPTZ NOT NULL DEFAULT now() | 成为好友时间 |

主键 `(user_low_id, user_high_id)`，无序对全局唯一；删除好友即删除该行。

**`conversations`**

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `id` | UUID PK | 会话 ID |
| `kind` | VARCHAR(16) CHECK ∈ `direct,group` | 类型不可变 |
| `name` | VARCHAR(60) NULL | 仅群聊；去空白后 1–60 字符 |
| `direct_user_a` / `direct_user_b` | UUID NULL FK→users | 仅单聊；`a < b`；`UNIQUE(a,b)` 保证唯一单聊（群聊两列均 NULL） |
| `last_seq` | BIGINT NOT NULL DEFAULT 0 CHECK ≥0 | 当前最大已分配 seq，也是每会话序列器 |
| `last_message_id` | UUID NULL，迁移后加 FK→messages(id) | 最近成功消息 |
| `last_message_at` | TIMESTAMPTZ NULL | 列表排序摘要时间 |
| `created_at` / `updated_at` | TIMESTAMPTZ NOT NULL DEFAULT now() | — |

CHECK 约束绑定 kind 与字段：direct 必须 name IS NULL 且 a/b 非空；group 必须 name 非空且 a/b 为 NULL。删除好友**不删除**会话/消息；是否可继续发送由实时好友关系决定。

**`conversation_members`**

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `conversation_id` / `user_id` | UUID FK，联合 PK | 一个用户在一个会话只有一行 |
| `role` | VARCHAR(16) NOT NULL CHECK ∈ `owner,member` | 单聊双方均 member；群主唯一 |
| `joined_at` | TIMESTAMPTZ NOT NULL DEFAULT now() | 成员列表排序 |
| `joined_seq` | BIGINT NOT NULL DEFAULT 0 CHECK ≥0 | 本次加入时的会话水位，新成员只对之后的他人消息计未读 |
| `last_read_seq` | BIGINT NOT NULL DEFAULT 0 CHECK ≥0 | 已读水位，只能单调增大 |
| `left_at` | TIMESTAMPTZ NULL | NULL=活跃；非 NULL=已退出/被移除（软移除保留历史与水位） |

部分唯一索引：`UNIQUE(conversation_id) WHERE role='owner' AND left_at IS NULL`；活跃成员查询索引 `(user_id) WHERE left_at IS NULL`。读写/列表/成员接口统一要求 `left_at IS NULL`。

**`messages`**

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `id` | UUID PK | 消息 ID |
| `conversation_id` | UUID NOT NULL FK→conversations | 所属会话 |
| `seq` | BIGINT NOT NULL CHECK >0 | 会话内单调递增 |
| `sender_id` | UUID NOT NULL FK→users | 发送者 |
| `client_msg_id` | UUID NOT NULL | 客户端幂等键 |
| `kind` | VARCHAR(16) NOT NULL DEFAULT `text` CHECK = `text` | 本期仅文本 |
| `content` | TEXT NOT NULL CHECK octet_length 1..8192 | 纯文本，不解析 HTML/Markdown |
| `created_at` | TIMESTAMPTZ NOT NULL DEFAULT now() | 服务端提交时间口径 |

约束：`UNIQUE(conversation_id, seq)`；`UNIQUE(sender_id, client_msg_id)`。不设物理删除接口。历史分页利用 `(conversation_id, seq)` 唯一索引。

**`outbox_events`**

| 列 | 类型/约束 | 说明 |
|---|---|---|
| `id` | UUID PK | 事件 ID；`message.created` 直接使用消息 ID，便于按消息幂等 |
| `aggregate_type` / `aggregate_id` | VARCHAR(32) / UUID NOT NULL | `message` / 消息 ID |
| `event_type` | VARCHAR(64) NOT NULL | `message.created` |
| `payload` | JSONB NOT NULL | 事件数据 `{ "message": MessageDto }` |
| `status` | VARCHAR(16) CHECK ∈ `pending,published` DEFAULT `pending` | 发布状态 |
| `attempts` | INT NOT NULL DEFAULT 0 | 尝试次数 |
| `available_at` | TIMESTAMPTZ NOT NULL DEFAULT now() | 下次可尝试时间（退避） |
| `published_at` | TIMESTAMPTZ NULL | confirm 后写入 |
| `last_error` | VARCHAR(500) NULL | 仅脱敏/类别化错误摘要 |
| `created_at` | TIMESTAMPTZ NOT NULL DEFAULT now() | — |

`UNIQUE(aggregate_type, aggregate_id, event_type)`；部分索引 `(available_at, created_at) WHERE status='pending'`。

**`processed_events` / `message_projections`（异步幂等与可查投影）**

- `processed_events(event_id UUID PK, message_id UUID NOT NULL UNIQUE, event_type VARCHAR(64), processed_at TIMESTAMPTZ DEFAULT now())`。
- `message_projections(message_id UUID PK FK→messages, conversation_id UUID NOT NULL, seq BIGINT NOT NULL, sender_id UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL, processed_at TIMESTAMPTZ NOT NULL)`，`UNIQUE(conversation_id, seq)`。
- 消费事务：插入 `processed_events`（`ON CONFLICT (message_id) DO NOTHING`）；仅当首次插入时插入/忽略 `message_projections`；提交后 ack。重复事件直接 ack。投影只读，不参与消息查询的权威路径。

### 4.3 关键不变量

1. 消息成功提交当且仅当其对应 outbox 行同事务存在；`last_seq` 不回退，`(conversation_id, seq)` 唯一。
2. `(sender_id, client_msg_id)` 全局唯一；同键重发不新增消息、不推进 `seq`、不新增 outbox、不重复广播。
3. 任意时刻每个活跃群最多一个 `owner`；群成员上限按 `left_at IS NULL` 计数 ≤200；单聊固定两名成员且永不软退出，仅接受好友申请自动创建。
4. `last_read_seq` 单调不减；接口返回值不超过执行更新时会话的 `last_seq`。
5. 未读口径：`COUNT(messages WHERE seq > last_read_seq AND seq > joined_seq AND sender_id <> 当前用户)`。自己发送不计未读；加入前历史、退出后的新消息不计；移除/退群后会话不列出。若自己消息介于水位和最大 seq 之间，不回填为未读。
6. 群聊中已入群成员可读取加入前的持久历史（FR-CONV-03 未禁止）；被移除/退出后立即不可读写，重新加入时仅从当前水位后开始计未读。单聊历史在删除好友后对双方保留只读访问与新消息拒绝写入。

## 5. 接口通用约定

- REST 基路径 `/api/v1`；请求/响应 `Content-Type: application/json; charset=utf-8`；字段使用 `snake_case`。时间为 UTC RFC3339 字符串，ID 为小写 UUID 文本，`seq` 为 JSON 数字（本期远小于 2^53）。
- 除注册、登录、健康检查外全部要求 `Authorization: Bearer <JWT>`。JWT claims：`sub`（UUID 字符串）、`username`、`iat`、`exp`（默认 86400s）；只接受 HS256，校验 `exp`、`sub`。解析 `sub` 为 UUID，查库确认用户存在；身份只取 token。
- 请求体有总大小上限（默认 32 KiB）；未知字段拒绝（`deny_unknown_fields`），防止静默忽略攻击字段。分页 `limit` 默认/上限在接口标明，越界返回 400。
- 统一错误体：

```json
{"error":{"code":"VALIDATION_ERROR","message":"请求参数不合法","fields":{"content":"不能为空"},"request_id":"可选"}}
```

`message` 为可展示的中文摘要；`fields` 可选。未知/内部错误统一 `INTERNAL_ERROR` + 500，不回显 SQL、堆栈或依赖地址。

| HTTP | 典型 code | 场景 |
|---|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `CANNOT_FRIEND_SELF` | 字段格式/长度/游标非法 |
| 401 | `UNAUTHORIZED`, `INVALID_CREDENTIALS` | 缺失/失效 JWT；登录凭据错误（不区分用户不存在或密码错） |
| 403 | `FORBIDDEN`, `NOT_OWNER`, `NOT_FRIENDS` | 已认证但无操作权限；非好友直接发消息 |
| 404 | `NOT_FOUND`, `USER_NOT_FOUND`, `CONVERSATION_NOT_FOUND`, `FRIEND_REQUEST_NOT_FOUND` | 资源不存在或对当前用户不可见，不泄露内容 |
| 409 | `USERNAME_TAKEN`, `ALREADY_FRIENDS`, `REQUEST_PENDING`, `REVERSE_PENDING`, `REQUEST_NOT_PENDING`, `ALREADY_MEMBER`, `GROUP_FULL`, `OWNER_MUST_TRANSFER` | 唯一性/状态冲突，事务无副作用 |
| 413/415 | `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE` | 超限/错误媒体类型 |
| 500 | `INTERNAL_ERROR` | 未预期内部故障（日志带 request_id 便于定位） |
| 503 | `SERVICE_UNAVAILABLE` | 数据库等核心依赖暂时不可用（健康检查独立由 `/health/*` 报告） |

## 6. REST API

以下 `<...>` 为路径参数。成功响应直接返回资源或对象；列表统一 `{ "items": [...] }`（搜索除外）。所有会话子资源在服务层统一校验活跃成员。

### 6.1 认证与资料

| 方法与路径 | 请求 | 成功响应 | 关键规则 |
|---|---|---|---|
| `POST /api/v1/auth/register` | `{username, display_name, password}` | 201 `AuthResult` | 规范化/校验；Argon2 哈希；并发重复用户名由唯一约束映射 409 `USERNAME_TAKEN`；自动签发 token |
| `POST /api/v1/auth/login` | `{username, password}` | 200 `AuthResult` | 失败统一 401 `INVALID_CREDENTIALS`；不存在用户仍执行一次哑 Argon2 校验以减小时序差异；不缓存密码 |
| `GET /api/v1/me` | — | 200 `UserMe` | 字段 `id,username,display_name,created_at` |
| `PATCH /api/v1/me` | `{display_name}` | 200 `UserMe` | trim 后 1–40 字符；不提供改用户名 |

`AuthResult = {token, expires_at, user: UserMe}`。`UserSummary = {id,username,display_name}`；不包含 password_hash、created_at 等无关字段。登录/注册响应带 `Cache-Control: no-store`。

### 6.2 好友与申请

| 方法与路径 | 请求 | 成功响应 | 关键规则 |
|---|---|---|---|
| `GET /api/v1/users/search?username=<完整用户名>` | query 必填 | 200 `{user:UserSummary, relationship}` | 规范化后**精确**匹配；未找到 404 `USER_NOT_FOUND`；`relationship ∈ none,pending_out,pending_in,friends`；搜索自己返回 `none`，客户端据自己的 id 禁用添加 |
| `POST /api/v1/friend-requests` | `{user_id}` | 201 `{request: FriendRequestView}` | 目标存在；自加 400；已是好友 409 `ALREADY_FRIENDS`；已有同向 pending 409 `REQUEST_PENDING`；反向 pending 409 `REVERSE_PENDING`（提示直接接受）；并发由部分唯一索引兜底 |
| `GET /api/v1/friend-requests?direction=incoming\|outgoing` | `direction` 默认 `incoming` | 200 `{items:[FriendRequestView]}` | 仅当前用户相关 pending；`FriendRequestView={id,direction,status,user:UserSummary,created_at}`，`user` 为对方 |
| `POST /api/v1/friend-requests/<id>/accept` | 空体或 `{}` | 200 `{request_id, friend:UserSummary, conversation_id}` | 仅收件人可处理；`SELECT … FOR UPDATE` 检查 pending；已处理 409 `REQUEST_NOT_PENDING`；非收件人 403；同事务写 accepted、friendship、唯一 direct 会话和两名成员 |
| `POST /api/v1/friend-requests/<id>/reject` | 空体或 `{}` | 200 `{request_id,status:"rejected"}` | 仅收件人且 pending；不创建关系/会话 |
| `GET /api/v1/friends` | — | 200 `{items:[FriendView]}` | `FriendView={id,username,display_name,online,since}`；`online` 来自 Redis 租约，不可用时 false |
| `DELETE /api/v1/friends/<user_id>` | — | 204 | 删除无序对；不存在也返回 204（幂等且不探测）；保留 direct 会话，之后双方发送返回 403 `NOT_FRIENDS`，重新成为好友复用原会话 |

### 6.3 群聊、会话与成员

| 方法与路径 | 请求 | 成功响应 | 关键规则 |
|---|---|---|---|
| `POST /api/v1/groups` | `{name, member_ids:[uuid]}` | 201 `ConversationDetail` | name trim 1–60 字符；`member_ids` 去重、可不含创建者（自动加入）；至少 1 名其他已存在用户、总活跃成员 ≤200；同事务写 group、owner/member、`joined_seq=0` |
| `GET /api/v1/conversations` | — | 200 `{items:[ConversationSummary]}` | 当前用户 `left_at IS NULL`；按 `last_message_at DESC NULLS LAST, created_at DESC`；含未读、摘要、对端/群信息与 `can_send` |
| `GET /api/v1/conversations/<id>/members` | — | 200 `{items:[MemberView]}` | 活跃成员可见；MemberView=`{id,username,display_name,role,online,joined_at}`，按 `joined_at ASC, id ASC` |
| `POST /api/v1/conversations/<id>/members` | `{user_id}` | 200 `ConversationDetail` | 仅活跃群主、且为群聊；用户存在；已活跃成员 409 `ALREADY_MEMBER`；满 200 409 `GROUP_FULL`；新成员或重新加入成员 `joined_at=now, joined_seq=当前last_seq, last_read_seq=当前last_seq, role=member,left_at=NULL` |
| `DELETE /api/v1/conversations/<id>/members/<user_id>` | — | 204 | 仅活跃群主移除**其他**活跃非群主成员；不能移除自己（用 leave）；被移除者软退出；目标不存在/非活跃按 404 |
| `POST /api/v1/conversations/<id>/leave` | 空体或 `{}` | 204 | 普通活跃成员可退出；群主仅当无其他活跃成员时可退出，否则 409 `OWNER_MUST_TRANSFER`；置 `left_at=now`，保留行 |
| `POST /api/v1/conversations/<id>/transfer` | `{new_owner_id}` | 200 `ConversationDetail` | 仅活跃群主；目标为其他活跃成员；同事务先降旧主再升新主；更新后旧主仍为普通成员 |
| `POST /api/v1/conversations/<id>/read` | `{read_seq}` | 200 `{conversation_id,read_seq,unread_count}` | 活跃成员；`read_seq` 非负；`new=GREATEST(old,LEAST(req,current last_seq))`；幂等 |
| `GET /api/v1/presence?user_ids=<id,id,...>` | 1–200 个 UUID | 200 `{presence:{"<id>":true}}` | 任意登录用户可查询在线布尔值；清理过期租约；Redis 不可用时按 false 降级并记录告警 |

**DTO**

- `ConversationSummary`：`id, kind, title, last_seq, last_message: MessageDto|null, last_message_at, unread_count, can_send, peer: {id,username,display_name}|null, group: {id,name,owner_id,member_count}|null, created_at`。单聊 `title=peer.display_name`、`group=null`；群聊 `title=name`、`peer=null`，`can_send` 群聊为 true（活跃成员）。单聊 `can_send` 取决于当前是否好友。
- `ConversationDetail`：`{id,kind,title,name,owner_id|null,last_seq,created_at,members:[MemberView]}`；群主从活跃 owner 计算；单聊 owner_id=null。
- `MemberView` 中 `role` 为 `owner|member`，`online` 布尔。

### 6.4 消息与历史

| 方法与路径 | 请求 | 成功响应 | 关键规则 |
|---|---|---|---|
| `POST /api/v1/conversations/<id>/messages` | `{client_msg_id:uuid, content:string}` | 201 新消息 / 200 重复：`{message:MessageDto, duplicate:bool}` | 供自动化/实时降级；WS 同规则；权限、校验、幂等与事务见 §8.1 |
| `GET /api/v1/conversations/<id>/messages` | query 可选 `before_seq` 或 `after_seq` 二选一，`limit=50`（1–200） | 200 `{items:[MessageDto], has_more:bool, next_before_seq:number|null, next_after_seq:number|null}` | 活跃成员；`items` 总按 `seq ASC`。两者都不传：取最新 limit 条（初始历史）；仅 `before_seq=N`：取 `seq<N` 的最近 limit 条（旧历史翻页）；仅 `after_seq=N`：取 `seq>N` 的最早 limit 条（重连补拉）；同时传两游标 400。返回当前用户可见的全部持久历史，不因发送者过滤 |

`MessageDto = {id, conversation_id, seq, sender_id, sender:UserSummary, client_msg_id, kind:"text", content, created_at}`。`before_seq` 响应 `next_before_seq` 为返回最小 seq（空则 `null`），`has_more` 表示更旧仍有；`next_after_seq` 为返回最大 seq（空则原 after_seq），`has_more` 表示更新仍有。首次进入会话不传游标时等价 `before_seq=MAX+1`，返回最新一页。REST 新消息提交后也向 Hub 扇出 `message.created`（含发送者所有在线连接）。

## 7. WebSocket 协议

端点：`GET /api/v1/ws`（HTTP/1.1 Upgrade）。帧上限 32 KiB；仅 UTF-8 JSON 文本帧承载协议。JSON 对象必须有 `type` 字符串；协议字段 `snake_case`。

### 7.1 连接状态机与关闭

1. 升级成功后进入 `awaiting_auth`，**不注册 Hub/在线状态**；启动 5 秒计时，只接受首条文本 `{"type":"auth","token":"<JWT>"}`。
2. 超时、JSON 非法、类型不是 auth、JWT 无效、用户不存在 → 可先发 `error`，随后以 **4001** 关闭；不得下发任何会话消息。
3. 校验通过：创建连接 ID、出站通道，注册 Hub 和 Redis 租约；发送 `auth.ok`（含当前 `user`、`heartbeat_interval_ms:25000`）。进入 `authenticated`。
4. 正常是单连接读写两个异步任务 + 出站 mpsc；任意退出路径清理 Hub，并行/顺序移除 Redis 对应 `conn_id`，关闭底层连接。若 Redis 注册失败，记录告警但仍允许实时通信（在线状态降级）。
5. 客户端建议每 25 秒发协议 `ping`；服务端更新租约并回 `pong`，租约 TTL 75 秒。异常断线的租约由 TTL 自然过期；服务端亦可发送 WS Ping 控制帧探活。

### 7.2 客户端 → 服务端

| type | 字段 | 语义/错误 |
|---|---|---|
| `auth` | `token` | 仅握手阶段；重复认证返回 `ALREADY_AUTHENTICATED` 错误但不泄漏状态 |
| `ping` | `nonce`（字符串，≤128 字符） | 刷新租约；回复 `{"type":"pong","nonce":<原值>}` |
| `message.send` | `conversation_id:uuid, client_msg_id:uuid, content:string` | 同 REST 发送服务；成功由发送连接收 `message.ack`；错误 `error` 带原 `client_msg_id`（可解析时） |
| `conversation.read` | `conversation_id:uuid, read_seq:int≥0` | 同 REST；成功后向相关在线连接（含本连接）广播 `conversation.read` |

未知 `type` → `error` code `UNKNOWN_MESSAGE_TYPE`，不断开；非法 JSON/字段/UUID/长度 → `error` code `INVALID_JSON` 或 `VALIDATION_ERROR`；权限错误 → `error` code `NOT_FRIENDS|NOT_FOUND|NOT_OWNER|CONVERSATION_NOT_FOUND` 等业务码；单个坏命令不得杀死连接或其他连接。每条业务命令按当前连接已认证用户执行。

### 7.3 服务端 → 客户端事件

| type | 载荷（除 type 外） | 接收者/触发 |
|---|---|---|
| `auth.ok` | `user:UserMe, heartbeat_interval_ms` | 认证成功的该连接 |
| `pong` | `nonce` | 请求连接 |
| `message.ack` | `client_msg_id, message:MessageDto, duplicate:bool` | WS 发送连接；`duplicate=true` 表示命中幂等并返回原消息 |
| `message.created` | `message:MessageDto` | 新消息持久化后，活跃成员的所有在线连接，**排除发送该消息的 WS 连接**；REST 发送不排除；重复发送不广播 |
| `conversation.read` | `conversation_id,user_id,read_seq,unread_count` | 活跃成员在线连接（含读用户其他连接），用于已读回执/多端同步；`unread_count` 是 `user_id` 的未读数 |
| `conversation.updated` | `conversation_id,reason` | 群成员变更/群主变更/接受好友产生或复用会话时，相关在线用户刷新列表与详情 |
| `conversation.removed` | `conversation_id,reason` | 被移除/退出者（含其多连接）刷新并移除列表；原因 `removed|left` |
| `friend.request` | `request:{id,from:UserSummary,created_at}` | 新申请提交后尽力推给在线收件人 |
| `friend.accepted` | `friend:UserSummary,conversation_id,request_id` | 接受事务提交后推给双方在线连接 |
| `error` | `code,message,client_msg_id?,request_id?` | 当前连接；沿用 REST 业务错误码，不含内部细节 |

`conversation.updated/removed` 等推送是提交后的 best-effort；丢失时客户端刷新联系人/会话/成员即可补偿。只有消息持久化本身走 Outbox → RabbitMQ。事件可能因多发送者并发而到达顺序不同，客户端以 `seq` 排序、`id`/`seq` 去重，不以到达顺序作为权威。

## 8. 核心流程与一致性

### 8.1 发送消息（REST/WS 共用）

1. 验证字段：UUID 可解析；`content` 原始 UTF-8 字节数 1..8192 且 `trim()` 后非空；保持原文本作为正文（不执行 HTML/模板），空白前后缀不改变内容。非法即拒绝，不开事务、不占 seq。
2. 开启 READ COMMITTED 事务；**先锁发送者用户行**（`SELECT id FROM users WHERE id=$sender FOR UPDATE`）序列化同一发送者的并发幂等请求；查询 `(sender_id, client_msg_id)`。若存在，加载其发送者摘要/原消息，提交只读事务并返回 `duplicate=true`（不检查目标会话是否仍是当前可写，因为这是原成功请求的重放）。
3. 锁目标会话行 `SELECT … FROM conversations WHERE id=$cid FOR UPDATE`（未找到→404 `CONVERSATION_NOT_FOUND`）。检查活跃成员；若是单聊，再确认好友关系仍存在。失败回滚，无消息/seq/outbox 副作用。所有发送统一先用户锁后会话锁，降死锁风险。
4. 以 `UPDATE conversations SET last_seq=last_seq+1, … RETURNING last_seq` 分配序号；同一会话的并发发送由会话行锁串行。`id=Uuid::new_v4()`、`created_at` 使用事务内时间/数据库 `now()` 返回。
5. 插入 `messages`（id、conv、seq、sender、client_msg_id、content、created_at）；插入 `outbox_events`（`id=message.id`，payload 含完整 MessageDto，初始 pending）；更新会话 `last_message_id/last_message_at/updated_at`；查询活跃成员 ID 与发送者摘要。提交事务。任何一步错误整体回滚；提交成功返回“已持久化结果”。
6. 提交后：WS 来源连接发 `message.ack`；其他活跃成员在线连接及发送者其他连接收 `message.created`。REST 返回 201/200，并向全部在线活跃成员（含发送者所有连接）扇出 `message.created`。标记 outbox 可唤醒 Publisher，但即使不唤醒也会被轮询拾取。ACK 不等待 broker。

**幂等并发说明**：发送者行锁覆盖同一 sender 的不同会话并发重放；如果进程在提交后、ACK 前崩溃，客户端用同一 `client_msg_id` 重试会命中原消息并得到 `duplicate=true`。`(sender_id, client_msg_id)` 唯一约束是最终防线。

### 8.2 Outbox Publisher

- 启动时声明：durable direct exchange `coco.events`、durable quorum queue `coco.message.events`、绑定 routing key `message.created`；队列参数与 broker 版本不符时记录明确错误并重试。连接使用 `RABBITMQ_URL`，发布 persistent delivery mode、`content_type=application/json`、`message_id=event_id`。
- 单 Publisher 任务约每 200 ms 或在被唤醒时取一批（≤50）`status='pending' AND available_at<=now()` 按 `created_at,id`；发送 JSON 信封 `{event_id,event_type,occurred_at,payload}`，开启 publisher confirms 并等待每条/每批确认。
- 确认后：`UPDATE … SET status='published', published_at=now(), attempts=attempts+1, last_error=NULL WHERE id=$1 AND status='pending'`。
- 发布失败/超时/NACK：仍为 pending，`attempts+1`，`available_at=now()+min(2^attempts 秒, 60 秒)`（加少量抖动），`last_error` 只写截断后的错误类别。连接断开则后续重试重新建连。
- 崩溃窗口：broker 已收但 DB 未标 published → 重发；消费者幂等。ACK 超时也可能实际已收，同样靠重发安全。确认丢失不会造成消息正文缺失（正文已在 PG）。

### 8.3 独立 Consumer

- 独立 Tokio 任务/AMQP channel，`basic_qos(prefetch=20)`，手动 ack；消费持久队列。数据库投影事务成功后才 ack；可恢复的临时失败 `nack(requeue=true)` 并短暂退避；无效信封/永久约束冲突不无限重排，`nack(requeue=false)` 并写告警日志（可配置 DLX `coco.events.dlx` / `coco.message.events.dlq`）。
- 处理：解析并校验 `event_type=message.created`、MessageDto 关键字段；`INSERT processed_events(event_id,message_id,…) ON CONFLICT (message_id) DO NOTHING RETURNING …`；若首次，`INSERT message_projections … ON CONFLICT DO NOTHING`；同一事务提交。重复事件/两个竞争消费者只有一个能首次插入，随后 ack。
- 消费者离线期间队列积压；Publisher 仍可发布并标 published；恢复后按队列顺序消费追平。`processed_events`/`message_projections` 行数可用于验证幂等（重复投递不增加业务投影行）。

### 8.4 未读与已读

- 用户进入/停留当前会话并窗口活跃时，客户端将该会话当前最大可见 `seq` 经 WS `conversation.read` 上报；离线补拉完成或发送自身消息后也可上报。服务端截断并 GREATEST 更新，返回实际水位与重新计算的未读数。
- 提交后向该会话活跃成员在线连接广播 `conversation.read`。新消息到达时，客户端若正在查看该会话则立即上报新 seq；否则由 `message.created` 增加该会话未读。服务端列表/读接口的未读为权威，客户端可先本地优化再校准。
- 退群/被移除的用户不计入后续广播；其最后已读水位保留。新成员 `joined_seq` 阻止历史消息在成员列表里被算作未读，但历史仍可读。

### 8.5 好友申请与群管理事务

- **接受申请**：`BEGIN` → 锁 request 行 → 校验收件人与 pending → 更新 accepted/responded_at → 插入排序后的 friendship（ON CONFLICT DO NOTHING 防御）→ 按 `direct_user_a/b` `INSERT … ON CONFLICT DO NOTHING` 获取/创建 direct 会话 → `INSERT conversation_members … ON CONFLICT DO NOTHING` 两名固定成员 → 提交 → 向双方推 `friend.accepted` 与 `conversation.updated`（若为新会话）。任何失败不留下半成品关系。
- **建群**：`BEGIN` → 检查去重后的其他成员存在且 1..199 → 创建 group（last_seq=0）→ 插入 owner（创建者）与 members；所有活跃成员 `joined_seq=0`；提交 → 给初始成员的在线连接推 `conversation.updated`。
- **加人/移人/退出/转让**：均先 `SELECT … FROM conversations WHERE id=$1 FOR UPDATE` 锁会话，再锁/检查操作者与目标的活跃成员行，按 §6.3 状态规则更新，计数与唯一 owner 索引守卫上限/不变量。提交后对受影响用户推事件；被移除者收 `conversation.removed`，其余活跃成员收 `conversation.updated`。

## 9. 安全设计

| 威胁/要求 | 设计控制 |
|---|---|
| 口令泄漏 | Argon2id + 每密码随机盐；DTO 白名单；错误不区分账号；日志不含请求体/密码/哈希；客户端不保存明文密码 |
| JWT 风险 | 密钥必须来自环境且 ≥32 字节（启动校验）；仅 HS256；验证 exp/signature；不放 URL；渲染层仅内存/sessionStorage；401 清会话；24h 短期无刷新令牌 |
| 越权/IDOR | 身份只取 JWT；每个会话子操作统一 `active_member` 校验；单聊发送额外校验当前好友；WS 每命令同服务校验；不可见资源用 404/403 且无内容 |
| 注入 | SQLx 绑定参数；不拼 SQL；正文仅纯文本，React 文本节点渲染；禁止 `dangerouslySetInnerHTML`；Electron 禁止远程内容/Node 集成 |
| 输入滥用 | serde 严格类型、`deny_unknown_fields`、UUID/枚举/长度/范围、请求体/WS 帧上限；分页上限；不信任客户端用户 ID 与 seq |
| 传输/网络暴露 | 依赖端口仅绑定服务器 `127.0.0.1`；应用对外 28080（M3 实测 18080 已被既有无关 Docker 服务占用，见 M3 Review）；CORS 显式白名单开发源（`localhost/127.0.0.1:5173,4173`）与 Electron `null` 源，不使用带凭据的 `*`；生产公网部署应前置 TLS 反向代理 |
| 凭据/配置 | 真实值只在服务器 `/root/coco-im-deploy/.env`（0600）或运行环境；仓库只有 `.env.example` 占位；`.gitignore` 排除 `.env*`（保留 example）；不将密钥写入二进制或设计文档 |
| 日志/错误 | tracing 字段白名单；仅记录 method/path/status/latency/user_id/消息 ID/错误类别；URL 只输出 scheme+host 或依赖名；内部错误返回 request_id，不返回原始 DB/broker 文本；outbox `last_error` 截断脱敏 |
| Electron 桌面 | `contextIsolation=true`、`sandbox=true`、`nodeIntegration=false`；preload 只暴露只读版本信息；拒绝 `window.open`/外部导航，CSP 限制脚本/连接源；渲染层无 Node 能力 |

## 10. 可靠性、可观测性与部署

- **健康检查**：`GET /health/live` 不访问依赖，返回 200 `{"status":"ok"}`。`GET /health/ready` 对 PostgreSQL（`SELECT 1`）、Redis（PING）、RabbitMQ（带超时的连接/轻量通道探测）逐项限时（约 1–2s）；全部 up→200 `{"status":"ready","checks":{…}}`，否则 503 `{"status":"degraded","checks":{…}}`。可为观测附带 `async:{outbox_pending,outbox_published,processed}`（PG 可用时，查询超时不影响核心判定）；不包含 URL/密码/异常原文。
- **降级**：Redis 不可用 → ready 503，在线状态显示离线/未知，不阻止 PG 历史与消息落库；RabbitMQ 不可用 → ready 503，发送仍落库+ACK，outbox pending 累积，恢复后追平。PostgreSQL 不可用 → ready 503，核心写入/历史不可用返回 503/500，不能谎称成功。
- **重启恢复**：PG 卷持久化消息/水位/outbox；Redis 键可丢（在线状态自动重建/过期）；MQ 持久队列加卷；Publisher/Consumer 重启继续 pending/未 ack；WebSocket 全部重连 + 增量补拉。
- **容量与单实例约束**：Hub 仅本进程；需求为单后端实例。DB 连接池上限约 10–16；WS 每连接仅一个读任务+一个写任务+一个出站通道；100 并发连接可承受。未来多实例需共享网关/跨节点路由（本期非目标）。
- **结构化日志**：启动（bind、依赖就绪状态、版本）、HTTP 请求摘要、WS connect/auth ok/fail/close/reason、消息提交（message_id,conversation_id,seq；不记录 content）、outbox 发布失败类别/重试、consumer 处理与去重、优雅关停。`RUST_LOG` 控制过滤；默认不开启 sqlx 语句/参数 trace。
- **部署**：服务器 `deploy/docker-compose.yml`（项目名 `coco-im-prod`）运行独立 PG/Redis/RabbitMQ 容器与卷，宿主端口仅 loopback。后端在远程 `coco-rust:1.98.1`（官方 `rust:1.98.1-bookworm` 加 rustfmt/clippy 组件）容器内编译到 `/root/coco-im-target`；运行产物可按 M6 脚本在服务器启动并接入同网络/环境文件，APP 监听 `0.0.0.0:28080`（或经宿主机端口映射）。代理仅用于安装/拉镜像/取依赖，不写入仓库；部署重复执行幂等，数据卷不随重部署删除。最终可复现步骤写入 README。

## 11. Electron 客户端设计

### 11.1 结构与安全边界

- `client/electron/main.cjs`：创建单窗口（约 1280×820，最小 1024×700，背景暖白/深墨绿主题色），生产加载打包后的 `dist/index.html`（Vite `base:'./'`），开发可加载 `VITE_DEV_SERVER_URL`。强制安全 webPreferences；阻止外部导航/新窗口；应用退出清理窗口。主进程只负责窗口生命周期与加载，不接触 token、消息或业务 API。
- `client/electron/preload.cjs`：`contextBridge` 仅暴露只读 `platform`/`appVersion` 等非敏感信息，不暴露 Node/fs/ipc 任意通道。
- `client/src` React + TS：`api/`（typed fetch）、`realtime/`（SocketClient）、`state/`（auth、directory、conversations、messages、toasts reducer/store）、`components/`、`pages/`、`styles/`。严格模式；不引入不必要的全局状态库。用户输入全部以文本节点/受控表单渲染。

### 11.2 状态与关键行为

- **配置**：`VITE_API_BASE_URL` 构建时覆盖，默认 `http://127.0.0.1:28080`；可在登录页展开“服务器设置”并持久化非敏感 URL 到 `localStorage`，校验 http(s) 后使用。渲染层纯浏览器运行时可工作（开发/自动化），仅桌面壳用 Electron。
- **认证**：token 仅存内存 + `sessionStorage`；启动恢复后调用 `/me` 验证，401 清理并回登录；登出清 token、socket、状态。表单显示字段错误/统一登录错误；提交期间防重复。
- **布局**：中文桌面三栏——左侧品牌/导航（会话、联系人、群组/申请徽标、本人资料、连接状态）；中间对应列表/搜索/申请/创建群表单；右侧聊天区或空状态。1024–1440px 自适应，键盘可达（语义 button/label、焦点可见、Enter 发送、Shift+Enter 换行、空输入忽略）。视觉采用暖白底、墨绿主色、珊瑚强调与细腻层次/留白，避免堆砌通用组件库模板。
- **目录**：联系人页精确搜索并显示关系状态/发送申请；待处理申请接受/拒绝；好友列表含在线点与删除；会话列表 unread badge、最后消息、时间、空/加载/错误态；群组可从好友多选创建、查看成员/群主、按角色提供加人/移除/退出/转让操作，错误以中文提示。
- **发送/对账**：提交时本地生成 UUID v4 `client_msg_id`，立即插入 pending 气泡（带发送中状态）；若 socket online 发 `message.send`，否则先走 REST，网络失败保持 failed 并允许重试**同一** id。收到 ack 按 `client_msg_id` 替换真实消息；收到 `message.created` 按 `id`/`seq` 去重插入；ack 与推送竞争不得出现双气泡。失败重试成功前不伪造 delivered。
- **实时/补拉**：SocketClient 状态 `offline|connecting|authenticating|online|reconnecting`；`open` 后发送 auth；`auth.ok` 才 online；每次异常/关闭（非主动登出）指数退避 `min(500ms×2^n, 15000ms)`（加小抖动），发送 ping 每 25 秒。重连成功先刷新会话/好友/群，再对每个有缓存的会话以本地最大连续已确认 `seq` 调用 REST `after_seq` 分页直到 `has_more=false`，按 id/seq 去重排序；若实时事件 seq 造成空洞也触发该会话补拉。手动“立即重试”重置退避。登出/卸载停计时器、关 socket、清状态防旧连接回写。
- **已读/在线**：打开会话、收到当前会话消息且窗口聚焦时上报当前最大 seq；本地即时清零 unread，收到 `conversation.read`/列表刷新时校准。后台会话实时消息更新预览、时间、排序、未读 +1（自己的其他连接消息不加）。在线点来自好友/成员 API 的 `online` 与周期 `presence` 刷新（约 20s）；断连显示“重连中/离线”，重试按钮可观察。
- **可访问性/测试定位**：role/name 明确（`button`、`dialog`、`alert`、`status`、label 关联），关键区域 `data-testid`（login、conversation-list、message-list、composer 等）作为自动化稳定契约；颜色不是唯一信息载体。

### 11.3 客户端测试策略

- Vitest 纯逻辑：校验函数、时间格式化、reducer（pending→ack、重复 created、失败重试同 id、未读规则）、SocketClient 退避/重连/停止（fake timers/fake socket）。
- Testing Library：登录/注册错误、会话选择、乐观消息与失败重试、联系人申请/群操作（mock API/socket 边界），语义角色定位。
- 真实链路：Node 脚本 + 原生 WebSocket/fetch 对远程/本地真实后端执行 P0 流程与断线补拉；Electron/Playwright 启动真实客户端对真实后端验证登录、收发、重连。测试数据用随机后缀，不依赖固定种子；结果记录到 Review，失败不隐瞒。

## 12. 实施与验证映射

| 里程碑 | 设计落地 | 自测/验收重点 |
|---|---|---|
| M3 后端基础 | Cargo 工程、`config/db/auth/api/health`、users 迁移、REST 注册/登录/me、结构化日志、远程构建测试 | 单元校验/密码哈希/JWT；真实 PG 集成；健康 live/ready 依赖检查；无默认密钥、脱敏；clippy/fmt |
| M4 后端 IM | 其余表/服务/路由、WS Hub/在线租约、Outbox Publisher、独立 Consumer、presence、read/unread | 真实 PG/Redis/RabbitMQ：好友→单聊、群权限、并发 seq、幂等重发、离线补拉、水印、WS 错误/关闭、outbox 确认与重复消费、重启恢复降级 |
| M5 Electron | Electron 壳与 React 渲染层、全部页面/交互、Socket 重连、测试 | TS/lint/build、Vitest/Testing Library、真实后端客户端流程、桌面窗口安全设置与可访问性 |
| M6 集成验收 | 部署运行脚本、最终 README、Node/Electron E2E、性能测量、最终 Review | AC-01..12 逐条证据、100 并发/延迟报告、干净克隆复现、无凭据扫描、最终 push |

## 13. 需求追踪（设计覆盖）

| 需求 | 设计章节 | 需求 | 设计章节 |
|---|---|---|---|
| FR-AUTH-01 | §5, §6.1, §9 | FR-MSG-01 | §6.4, §8.1, §9 |
| FR-AUTH-02 | §3, §6.1, §9 | FR-MSG-02 | §4.2, §8.1 |
| FR-AUTH-03 | §5, §6.1, §9 | FR-MSG-03 | §4.3, §8.1 |
| FR-AUTH-04 | §5, §9 | FR-MSG-04 | §6.4, §7.3, §8.1 |
| FR-AUTH-05 | §6.1 | FR-MSG-05 | §6.4, §8.1, §9 |
| FR-AUTH-06 | §9, §11.2 | FR-MSG-06 | §2.2, §10, §11.2 |
| FR-FRIEND-01 | §6.2 | FR-MSG-07 | §6.3, §6.4, §7.2, §8.4 |
| FR-FRIEND-02 | §4.2, §6.2, §8.5 | FR-MSG-08 | §7, §11.2 |
| FR-FRIEND-03 | §6.2, §8.5 | FR-MSG-09 | §6.4, §7.3, §11.2 |
| FR-FRIEND-04 | §4.3, §6.2, §8.5 | FR-RT-01 | §7.1 |
| FR-FRIEND-05 | §4.3, §6.2 | FR-RT-02 | §7.1, §7.2, §7.3 |
| FR-FRIEND-06 | §2.2, §6.2, §7.3, §8.5 | FR-RT-03 | §7.1, §6.3, §7.3 |
| FR-CONV-01 | §4.2, §6.3 | FR-RT-04 | §5, §7.2, §9 |
| FR-CONV-02 | §4.2, §8.5 | FR-RT-05 | §7.2, §7.3 |
| FR-CONV-03 | §4.3, §6.4, §8.4 | FR-ASYNC-01 | §4.2, §8.1, §8.2 |
| FR-CONV-04 | §4.3, §6.3, §8.4 | FR-ASYNC-02 | §4.2, §8.3 |
| FR-GROUP-01 | §4.2, §6.3, §8.5 | FR-ASYNC-03 | §8.2, §8.3, §10 |
| FR-GROUP-02 | §6.3, §8.5 | FR-OPS-01 | §10 |
| FR-GROUP-03 | §6.3 | FR-OPS-02 | §2.1, §3, §10 |
| FR-GROUP-04 | §4.3, §6.3, §8.5 | FR-OPS-03 | §9, §10 |
| FR-GROUP-05 | §4.2, §6.3, §8.5 | FR-UI-01 | §3, §11.1, §11.2 |
| FR-GROUP-06 | §7.3, §8.5 | FR-UI-02 | §11.2 |
| NFR-SEC-01 | §3, §5, §9 | FR-UI-03 | §11.2 |
| NFR-SEC-02 | §9, §10 | FR-UI-04 | §11.2 |
| NFR-SEC-03 | §4.2, §9, §11.1 | | |
| NFR-REL-01 | §4.2, §8.1–8.3, §10 | FR-UI-05 | §11.2 |
| NFR-REL-02 | §8.3, §10 | FR-UI-06 | §11.2 |
| NFR-PERF-01 | §12（M6 实测） | FR-UI-07 | §8.4, §11.2 |
| NFR-PERF-02 | §1, §10 | FR-UI-08 | §11.2 |
| NFR-USE-01 | §11.2 | NFR-MAINT-01 | §2.1, §3, §12 |
| NFR-OBS-01 | §10 | NFR-PORT-01 | §10 |
| NFR-COMPAT-01 | §3, §11.1, §12 | | |

## 14. 决策记录（ADR）

| ID | 决策 | 理由与后果 |
|---|---|---|
| ADR-001 | 后端采用 axum + SQLx + Tokio；REST 与 WS 共用领域服务 | 同进程同端口、行为一致、减少分叉；SQLx 显式事务适合锁与 outbox；不使用 ORM 黑盒 |
| ADR-002 | 消息序号使用 `conversations.last_seq` 作为行锁序列器 | `UPDATE … RETURNING` 原子且易验证，简单可靠；单会话写入串行是可接受代价；ROLLBACK 可复用未提交序号，无持久空洞 |
| ADR-003 | 幂等键为 `(sender_id, client_msg_id)` 全局唯一，发送先锁 sender 行 | 覆盖跨会话并发重放且不依赖时间窗口；同一用户发送串行，换取清晰正确性；重复返回原消息不重新鉴权目标会话 |
| ADR-004 | 消息正文仅存纯文本、保留原始首尾空白但以 trim 后非空校验 | 满足字节上限与语义校验，不擅自改变用户格式；渲染层文本化防 XSS |
| ADR-005 | 未读按动态计数而非维护计数列；`joined_seq` + `last_read_seq` + 排除自己 | 避免反范式计数漂移；10,000 级会话索引计数可接受；新成员历史不计未读、自己消息不计未读规则明确 |
| ADR-006 | 群成员采用软退出 `left_at`，保留水位/角色历史，重新加入重置水位 | 满足退出后不可访问与新消息不推送，同时保留历史/审计；所有查询必须带 active 过滤，重加入复用行 |
| ADR-007 | 删除好友不删除单聊/历史；禁止新的单聊发送，重加好友复用 | 数据保全且规则简单；`can_send` 告知客户端；群聊不受影响 |
| ADR-008 | 在线状态用 Redis ZSET 租约（score=过期时间戳，member=连接 ID），TTL 兜底 | 多连接天然引用计数；异常断线可自动过期；无 Redis 时消息仍可用，只是状态降级 |
| ADR-009 | 实时 Hub 为进程内 best-effort；持久与追平依靠 PG + seq + 增量拉取 | 单实例范围内简单；不宣称实时推送 exactly-once；重连补拉是验收补偿路径 |
| ADR-010 | Outbox 与消息同事务；事件 ID=消息 ID；MQ 持久交换机/队列 + confirms + 手动 ack；消费幂等表 | 满足不丢/可重试/重复安全；允许崩溃窗口重发；消费者不改业务消息，仅写可查投影 |
| ADR-011 | 已认证 WS 才注册 Hub/Redis；4001 关闭；应用层 JSON ping/pong + TTL | 未认证不接触业务资源；浏览器/Electron 均易实现；服务端控制帧作为可选补充 |
| ADR-012 | 接口全部 snake_case，REST 错误统一 `{error:{code,message,...}}`，WS 事件扁平 `type` + 字段 | 客户端与服务端类型映射直接；错误码可自动断言；不暴露内部错误 |
| ADR-013 | 客户端 Electron 安全默认值 + React/TS/Vite；token 仅内存/sessionStorage；无大型状态库 | 用户约束、攻击面小、可测试；Context/reducer 足够覆盖当前状态规模 |
| ADR-014 | 推送部分乱序是允许的；客户端按 seq 排序、id 去重，并在空洞时补拉 | 避免为跨发送者全局排序增加集中调度瓶颈；用户可见消息仍按 seq 一致 |
| ADR-015 | 依赖保留现有服务器/卷，Rust 构建在一次性工具链容器；应用运行方式在 M6 固化 | 遵守用户环境与磁盘限制，不碰其他项目；部署脚本须用真实运行验证后再写入 README |

## 15. 风险、假设与后续确认

- 远程服务器根分区紧张，Rust 依赖编译峰值与 Electron 产物可能占用磁盘；M3 起监控 `df`，只清理本项目构建缓存/临时目录，不触碰他人镜像/卷。若空间不足且无法自行释放，按目标阻塞条件处理。
- crate 精确版本以 Cargo.lock/package-lock 锁定；若最新生态 API 与设计意向有差异（如 `lapin`/`redis` 特性名），以能通过真实编译/测试的最小调整为准并记录实现说明，不改变协议/不变量。
- 单机单实例不承诺跨节点在线路由；100 并发连接/延迟目标需 M6 在目标环境真实测量，目标值不替代结果。
- Electron 自动启动在无桌面会话的服务器上不可行时，E2E 用本机真实 Electron/浏览器 + 隧道到远程真实后端；所有结果如实标注环境，不能以 mock 代替最终后端验收。
- 本期不做密码找回、刷新令牌、账号注销、消息删除/撤回、附件上传、音视频、E2E 加密、推送通知或跨实例 HA；它们属于产品范围扩展，非实现缺陷。

**设计基线结论**：技术路线、数据不变量、对外契约、安全边界与测试路径已确定，可进入 M3；任何实现期偏差写入进度并在对应 Review 记录。
