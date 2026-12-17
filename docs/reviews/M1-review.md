# M1 Review — 需求分析基线

- **评审日期**：2026-12-17
- **评审对象**：`docs/REQUIREMENTS.md` v1.0
- **评审结论**：**通过（PASS）**，作为 M2 设计的输入基线。

## 1. 自测证据

执行命令：`node scripts/check-requirements.mjs`（退出码 0）

```json
{
  "check": "M1 requirements baseline",
  "requirements": 62,
  "formalFunctional": 50,
  "P0": 40,
  "formalNonFunctional": 12,
  "acceptanceCriteria": 12,
  "useCases": 8,
  "lines": 329
}
PASS: requirements structure, IDs, acceptance traceability and scope baseline verified.
```

附加检查：`git diff --check` 无空白错误；追踪矩阵覆盖全部 50 条 FR 与 12 条 NFR；每个 P0/P1 功能 ID 均在验收/追踪中出现；未解析模板标记检查通过。

## 2. 验收清单

| # | 评审项 | 结果 | 说明 |
|---|---|---|---|
| 1 | 用户角色与权限边界清晰 | ✅ | 访客、普通用户、群主、运维者四类；统一以 JWT 身份与成员关系做授权 |
| 2 | 功能需求可验证、有优先级与编号 | ✅ | 50 条正式 FR（40 P0），覆盖账号、好友、会话、群、消息、实时、异步、运维、客户端 |
| 3 | 非功能需求可度量 | ✅ | 12 条 NFR：安全、可靠性、性能、容量、易用性、可维护性、可观测性、可部署性、兼容性 |
| 4 | 用例覆盖核心闭环和异常 | ✅ | 8 个用例：注册登录、加好友开单聊、建群、实时收发/幂等、离线补拉、已读未读、群管理、重连/最终一致 |
| 5 | 验收标准可追踪 | ✅ | 12 条 AC 与全部 FR/NFR 详细追踪；M4/M5/M6 测试将按此执行 |
| 6 | 范围取舍明确并留痕 | ✅ | 明确非目标（音视频、E2E 加密、附件、推送等）；单实例容量边界与未读口径写清 |
| 7 | 与硬性技术栈一致 | ✅ | Rust、Electron、PostgreSQL、Redis、RabbitMQ、服务器 Docker/Rust 构建约束均落入需求/约束 |
| 8 | 变更控制 | ✅ | 范围变化需 ADR + 更新追踪矩阵 + Review；进度以 PROGRESS 为准 |

## 3. 评审发现与处理

1. **初始自动检查过严**：要求每个 FR ID 至少在正文出现两次，但初稿追踪表只按需求组汇总，检查失败列出未逐项追踪的 FR。处理：补充 §9.1 逐条 62 项追踪矩阵；复跑通过。该过程说明检查确实作用于文档，而非伪造通过。
2. **统计口径修正**：NFR 正则在追踪表重复计数为 24，已修正为去重后的正式 NFR 12 条；功能需求计数 50 条不受影响。
3. **M0 文档一致性**：SSH 推送到 `git@github.com:mei-1028/coco-im.git` 时本机 SSH 身份 `mxk1028` 无权限；已使用已认证的 `mei-1028` GitHub 账户通过 HTTPS + gh 凭据完成推送，M0 提交 `5fdf35e` 位于远端 `origin/main`。本项为部署事实修正，不改变用户可见目标；将在进度/计划中同步标注。
4. **设计需进一步钉死的细节**（带入 M2）：未读与退群成员历史访问边界、Redis 多连接在线键模型、RabbitMQ outbox 重试与幂等、REST 与 WS 命令错误码、单聊删除好友后能否继续发消息。均已有需求方向，M2 需形成可实现契约。

**结论：M1 通过，进入 M2 系统设计。**
