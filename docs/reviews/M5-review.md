# M5 Review — Electron 客户端

- **评审日期**：2026-12-17
- **评审对象**：`client/`（Electron 38.8.6 + React 19 + TypeScript strict + Vite 7）
- **评审结论**：**通过（PASS）**，可进入 M6 集成验收。

## 1. 静态门禁与构建（本机 Node 工具链，Rust 仍只在服务器编译）

```text
npm run typecheck   -> tsc --noEmit                         exit 0
npm run lint        -> oxlint src electron --deny-warnings  exit 0
npm run build       -> tsc --noEmit && vite build           exit 0
dist/index.html                 0.69 kB
dist/assets/index-B3veBDhu.css 25.72 kB
dist/assets/index-ijs0f2zp.js 265.23 kB
✓ built in 620ms
```

依赖锁定在 `client/package-lock.json`（安装 242 个包，Electron postinstall 成功）。`.gitignore` 排除 `client/node_modules`、`dist`、`test-results`、`playwright-report` 等。

## 2. 客户端自动化测试

执行：`npm test`（Vitest 3.2.7 + jsdom）

```text
Test Files  4 passed (4)
Tests      31 passed (31)
```

- `src/lib/logic.test.ts`：URL 规范化/危险 scheme 拒绝、用户名/密码/显示名校验、指数退避上限、消息排序/reducer 的待发→ACK 替换、广播与 ACK 去重、失败保持同一 `client_msg_id` 重试后合并、展示工具与 UUID v4。
- `src/lib/socket.test.ts`：使用可注入 fake WebSocket，验证仅在 `auth.ok` 后 online、token 仅首帧发送、25s 应用心跳、心跳 nonce、非法 JSON 忽略、异常断线按 500/1000ms 递增重连、旧 socket 事件不污染新连接、认证后重置退避、立即重试与 stop 清理。
- `src/components/AuthScreen.test.tsx`：真实用户事件验证本地字段校验不发请求、登录规范化服务器 URL 并回传会话、注册显示名与服务器地址编辑、401 服务器错误显示且不跳转。
- `src/components/MainApp.test.tsx`：以真实 `ApiClient` + mock `fetch`/Socket 边界验证初始加载和 `/me`、会话选择历史、REST 降级乐观消息发送中→确认对账、失败气泡同一 id 重试、WebSocket 发送/ACK/重复广播去重、重连状态与立即重试、联系人搜索加好友、接受申请后自动打开会话并在联系人页显示离线状态、创建群并选择好友、群设置 owner 邀请/转让/退出/确认与普通成员隐藏管理控件。

过程记录：最初 `socket.test` 的第二次退避用例未触发第二次失败，测试期望本身有误，修正场景为两次 transport failure 后 31/31 通过；`MainApp.test` 初次因 `vi.mock` 提升后引用未初始化类失败，改用 `vi.hoisted` 内定义 fake，并处理多个同名文本/接受申请自动跳转后的断言范围；最终测试全绿，没有放宽断言或跳过。

## 3. 真实 Electron + 真实服务器 E2E（核心验收）

执行环境：Windows 交互桌面实际启动两个独立 Electron 38.8.6 进程（不同临时 `userData`），`COCO_E2E_SERVER_URL=http://192.168.0.107:28080` 指向正在运行的 Rust 发布版后端（真实 PostgreSQL/Redis/RabbitMQ）。初次 M5 验收的 Playwright 原始输出为：

```text
$ node node_modules/@playwright/test/cli.js test
Running 1 test using 1 worker
ok 1 e2e\electron.spec.ts:68:1 › two real Electron clients register, befriend, chat live,
    and recover a missed message after automatic reconnect (5.5s)
1 passed (5.9s)
```

实际 E2E 步骤与断言：

1. 两个 Electron 窗口分别在真实 UI 注册（随机用户名、CSPRNG 密码由服务器 Argon2 哈希），填写局域网服务器地址，进入主界面；两窗口 `document.title` 含 Coco-IM，WS `connection-status` 均为“实时在线”。
2. Alice 在联系人页按完整用户名搜索 Bob → 结果卡片显示 Bob → 加好友 → 状态“等待验证”；Bob 实时看到新的申请并点击接受 → Bob 自动进入与 Alice 的单聊；Alice 自动刷新联系人出现“发消息” → 打开同一会话。
3. Alice 输入并发送文字，气泡由发送中替换为已确认（`pending-message` 计数 0），Bob 消息窗口实时出现；Bob 回复，Alice 实时出现。实际经过 Electron 渲染层、CORS、JWT、WS auth、Rust 事务、Redis presence、Hub fanout。
4. 安装不改变行为的 init script 捕获 Alice 渲染层真实原生 WebSocket 后 reload：会话由 `/me` 恢复、历史消息仍在、状态重新在线。开启 Electron session 网络离线模拟后直接关闭捕获的真实 socket，观察到连接状态进入“重连中”；Bob 保持在线并发送“你离线时发送的持久化消息”，Alice 窗口当时不存在该消息。
5. 不点击手动重试，恢复网络。SocketClient 定时器自动重连并重新认证；MainApp `auth.ok` 后对本地已加载会话按最后 seq 调用增量接口补拉。Alice 状态自动回到“实时在线”，错过的消息出现且恰好 1 条，无 pending 残留、无重复。
6. 再次 reload 后重新进入会话，三条真实消息仍从服务器历史加载，证明最终一致与持久化，而非仅前端伪造。

**M6 验收时扩展（同一真实 Electron E2E，最终发布版重跑 1 passed，约 6 秒）：** Alice 点击新建群，真实弹窗中选中好友 Bob，群会话实时出现在双方列表；Alice 在群设置查看成员（含群主标识），群聊发送消息 Bob 实时收到；Bob 返回单聊后，Alice 再按上述流程断开真实 WebSocket、Bob 发送三条纯文本中的离线消息、Alice 自动重连按 seq 补拉。随后 Alice 退出登录，登录页仍保留服务器地址；真实输入同一账号与运行时随机密码，重新经过 Argon2/JWT 登录，单聊和群聊两个会话及单聊历史均从服务器恢复。新群创建/成员设置多步操作也由组件测试覆盖。

说明：最初测试用 `session.enableNetworkEmulation({offline:true})` 后发现 Chromium 不会主动切断已建立的长连接，因此测试在离线模拟生效后显式对捕获的真实 WebSocket 调用标准 `close()` 来模拟传输中断；之后的重连定时器、WebSocket auth、状态机和补拉全部由生产代码驱动，没有 mock SocketClient 或后端。

![真实 Electron 双客户端 E2E 截图（Alice 重连补拉后）](../screenshots/m5-electron-e2e.png)

截图由 E2E 在真实 Electron 窗口捕获（`docs/screenshots/m5-electron-e2e.png`），展示重连后会话列表、三条持久化消息、实时在线状态和中文输入区。

## 4. 验收对照

| 需求/验收 | 结果 | 证据 |
|---|---|---|
| FR-UI-01 Electron 壳 + 可配置服务端 URL + 浏览器兼容 | ✅ | `electron/main.cjs` 加载打包 `dist/index.html`，安全 webPreferences/CSP/导航限制；登录页可编辑服务器地址并持久化；纯浏览器可运行同一渲染层（Vite 构建与 jsdom 组件测试） |
| FR-UI-02 注册/登录/错误/登出 | ✅ | AuthScreen + App 会话恢复/401 清理；4 个组件测试 + 真实 Electron 注册；token 存 `sessionStorage`、不写入主进程日志 |
| FR-UI-03 会话列表/聊天/历史/空错误态 | ✅ | MainApp conversation list/message list；真实 E2E reload 后加载三条历史；组件测试历史、未读与加载态 |
| FR-UI-04 联系人/搜索/申请/接受拒绝/群创建与成员设置 | ✅ | 联系人面板、搜索/申请/好友列表；CreateGroupModal、GroupSettingsModal；组件测试覆盖搜索加好友、接受、建群、邀请、转让、退出、owner 权限；真实 Electron 覆盖加好友、接受、建群选成员、群消息、owner 查看群成员 |
| FR-UI-05 乐观发送/Enter/失败同 id 重试/不重复 | ✅ | reducer 纯函数 + MainApp 组件测试（真实 API 层 REST 降级与 WS 路径）；真实 Electron 双向收发 |
| FR-UI-06 WS 自动重连/退避/增量补拉/状态可见/手动重试 | ✅ | SocketClient 单测 + 真实 Electron 离线消息自动重连补拉 + 状态/立即重试组件测试 |
| FR-UI-07 实时更新会话预览/未读/在线点 | ✅ | `message.created` 更新摘要/unread_count 并排序；presence 周期/成员刷新；friends online；组件/E2E 验证在线/离线显示 |
| FR-UI-08 中文桌面设计/可访问/可定位 | ✅ | 手写暖白+松绿+珊瑚主题、三栏桌面布局、语义角色/label/焦点样式、`data-testid` 稳定契约、reduced-motion 支持；截图视觉检查 |
| NFR-MAINT/COMPAT | ✅ | TypeScript strict、oxlint `--deny-warnings`、Vite 构建、31 tests、真实 Electron 38.8.6 验证 |

## 5. 边界与 M6 延伸验收结果

- M6 已补充真实双客户端的群聊创建/成员选择/群实时收发、退出再登录保留服务器地址与双会话恢复（见本节扩展）；未读/失败重试仍由组件测试覆盖，不冒充 E2E 已覆盖每个边界。
- Electron 打包成安装包（electron-builder）未列为需求硬验收，当前交付为可启动的开发/生产构建与 `npm start`；README 已固化运行、构建、E2E 复现步骤。
- 客户端测试过程中注册的随机 E2E 账号保留在测试数据库用于审计，不含可登录的已知口令（密码随机且未落盘）；不污染任何真实用户。

**结论：M5 客户端及真实桌面自动化验收通过。**
