import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

const require = createRequire(import.meta.url);
const electronPath = require('electron') as string;
const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverUrl = (process.env.COCO_E2E_SERVER_URL || 'http://127.0.0.1:28080').replace(/\/+$/, '');
const screenshotPath = process.env.COCO_E2E_SCREENSHOT;

const launched: ElectronApplication[] = [];

test.afterEach(async () => {
  while (launched.length > 0) {
    const app = launched.pop()!;
    await app.close().catch(() => undefined);
  }
});

async function launchDesktop(): Promise<{ app: ElectronApplication; page: Page }> {
  const userDataDir = path.join(os.tmpdir(), `coco-im-e2e-${randomUUID()}`);
  const app = await electron.launch({
    executablePath: electronPath,
    args: [clientRoot, `--user-data-dir=${userDataDir}`, '--disable-gpu'],
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' },
  });
  launched.push(app);
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}

interface TestUser {
  username: string;
  displayName: string;
  password: string;
}

async function register(page: Page, user: TestUser): Promise<void> {
  await page.getByRole('tab', { name: '创建账号' }).click();
  await page.getByLabel('用户名').fill(user.username);
  await page.getByLabel('显示名').fill(user.displayName);
  await page.getByLabel('密码').fill(user.password);
  // The packaged client defaults to localhost; the desktop form is the real
  // user-facing way to point a LAN install at its backend.
  await page.getByRole('button', { name: /服务器地址/ }).click();
  await page.getByLabel('服务器地址').fill(serverUrl);
  await page.getByRole('button', { name: '创建并进入' }).click();
  await expect(page.getByTestId('connection-status')).toHaveText('实时在线');
  await expect(page.getByTestId('conversation-list')).toBeVisible();
}

async function sendChat(page: Page, text: string): Promise<void> {
  const composer = page.getByTestId('composer');
  await composer.getByLabel('输入消息').fill(text);
  await composer.getByRole('button', { name: '发送消息' }).click();
  const list = page.getByTestId('message-list');
  await expect(list.getByText(text, { exact: true })).toBeVisible();
  // The optimistic row must have been acknowledged and replaced by the
  // persisted message. A pending row for this text would still be local.
  await expect(list.getByTestId('pending-message')).toHaveCount(0);
}

test('two real Electron clients register, befriend, chat live, and recover a missed message after automatic reconnect', async () => {
  test.setTimeout(180_000);
  expect(serverUrl).toMatch(/^https?:\/\//);
  const suffix = Date.now().toString(36).slice(-7);
  const alice: TestUser = { username: `e2ea${suffix}`, displayName: '甲可可', password: randomBytes(15).toString('base64url') };
  const bob: TestUser = { username: `e2eb${suffix}`, displayName: '乙豆豆', password: randomBytes(15).toString('base64url') };

  const a = await launchDesktop();
  const b = await launchDesktop();
  try {
    // Real Argon2 hashing happens on the Rust server for both accounts.
    await register(a.page, alice);
    await register(b.page, bob);
    expect(await a.page.title()).toContain('Coco-IM');
    expect(await b.page.title()).toContain('Coco-IM');

    // Alice searches by exact username and sends a friend request.
    await a.page.getByRole('button', { name: '联系人', exact: true }).click();
    await a.page.getByLabel('搜索用户名').fill(bob.username);
    await a.page.getByRole('button', { name: '查找', exact: true }).click();
    const result = a.page.getByTestId('search-result');
    await expect(result).toContainText(bob.displayName);
    await result.getByRole('button', { name: '加好友' }).click();
    await expect(result).toContainText('等待验证');

    // Bob receives the request in real time and accepts it.
    await b.page.getByRole('button', { name: '联系人', exact: true }).click();
    const incoming = b.page.getByRole('region', { name: '新的好友申请' });
    await expect(incoming).toContainText(alice.displayName);
    await incoming.getByRole('button', { name: '接受' }).click();
    await expect(b.page.getByRole('heading', { level: 2, name: alice.displayName })).toBeVisible();
    await expect(b.page.getByTestId('connection-status')).toHaveText('实时在线');

    // Alice sees the acceptance and opens the created direct conversation.
    await expect(a.page.getByRole('button', { name: '发消息' })).toBeVisible();
    await a.page.getByRole('button', { name: '发消息' }).click();
    await expect(a.page.getByRole('heading', { level: 2, name: bob.displayName })).toBeVisible();
    await expect(a.page.getByTestId('message-list')).toBeVisible();
    await expect(b.page.getByTestId('message-list')).toBeVisible();

    // Both directions travel over authenticated WebSockets and are acked.
    await sendChat(a.page, '你好 Bob，这是来自 Electron 的实时消息');
    await expect(b.page.getByTestId('message-list').getByText('你好 Bob，这是来自 Electron 的实时消息', { exact: true })).toBeVisible();
    await sendChat(b.page, '收到了 Alice，实时通道很顺畅');
    await expect(a.page.getByTestId('message-list').getByText('收到了 Alice，实时通道很顺畅', { exact: true })).toBeVisible();

    // Create a real group through the dialog, selecting Alice's friend Bob.
    // Both members then exchange messages in the group room in real time.
    const groupName = '可可小队';
    await a.page.getByRole('button', { name: '发起群聊' }).click();
    const groupDialog = a.page.getByRole('dialog', { name: '发起群聊' });
    await groupDialog.getByLabel('群名称').fill(groupName);
    await groupDialog.getByRole('checkbox').first().check();
    await groupDialog.getByRole('button', { name: '创建并开始聊天' }).click();
    await expect(a.page.getByRole('heading', { level: 2, name: groupName })).toBeVisible();
    await expect(a.page.getByText(/群聊 · 2 位成员/)).toBeVisible();
    // Bob learns about the new group over conversation.updated, opens it,
    // and sees Alice's group message arrive on his live socket.
    const groupRowForBob = b.page.getByTestId('conversation-list').getByRole('listitem').filter({ hasText: groupName });
    await expect(groupRowForBob).toBeVisible();
    await groupRowForBob.click();
    await expect(b.page.getByRole('heading', { level: 2, name: groupName })).toBeVisible();
    await sendChat(a.page, '大家好，这是可可小队的第一条群消息');
    await expect(b.page.getByTestId('message-list').getByText('大家好，这是可可小队的第一条群消息', { exact: true })).toBeVisible();
    await sendChat(b.page, '群消息收到了，实时又清楚');
    await expect(a.page.getByTestId('message-list').getByText('群消息收到了，实时又清楚', { exact: true })).toBeVisible();
    // Owner-only group management opens with the real member list.
    await a.page.getByRole('button', { name: '群聊设置' }).click();
    const settings = a.page.getByRole('dialog', { name: groupName });
    await expect(settings.getByTestId('member-list')).toContainText(alice.displayName);
    await expect(settings.getByTestId('member-list')).toContainText(bob.displayName);
    await expect(settings.getByText('群主', { exact: true })).toBeVisible();
    await settings.getByRole('button', { name: '关闭群聊设置' }).click();
    // Bob returns to the direct chat with Alice so his next message after her
    // transport drop is the missed direct message verified below.
    await b.page.getByTestId('conversation-list').getByRole('listitem').filter({ hasText: alice.displayName }).click();
    await expect(b.page.getByRole('heading', { level: 2, name: alice.displayName })).toBeVisible();

    // Install a passive capture of Alice's real renderer WebSocket, then
    // reload to verify restoration via /me and obtain that socket handle.
    // Nothing is mocked: SocketClient and MainApp run their production code.
    await a.page.addInitScript(() => {
      const NativeSocket = window.WebSocket;
      class CapturingWebSocket extends NativeSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          (window as unknown as { __cocoE2ESocket?: WebSocket }).__cocoE2ESocket = this;
        }
      }
      window.WebSocket = CapturingWebSocket;
    });
    await a.page.reload();
    await expect(a.page.getByTestId('connection-status')).toHaveText('实时在线');
    await a.page.getByTestId('conversation-list').getByRole('listitem').filter({ hasText: bob.displayName }).click();
    const listBeforeDrop = a.page.getByTestId('message-list');
    await expect(listBeforeDrop.getByText('收到了 Alice，实时通道很顺畅', { exact: true })).toBeVisible();
    await expect(listBeforeDrop.getByText('你好 Bob，这是来自 Electron 的实时消息', { exact: true })).toBeVisible();
    expect(await a.page.evaluate(() => Boolean((window as unknown as { __cocoE2ESocket?: WebSocket }).__cocoE2ESocket))).toBe(true);

    // Alice's Electron session loses the network and its live socket closes.
    // The socket must enter its own reconnect loop; Bob stays online and sends
    // a message that Alice cannot have received at send time.
    await a.app.evaluate(async ({ session }) => {
      await session.defaultSession.enableNetworkEmulation({ offline: true });
    });
    await a.page.evaluate(() => {
      (window as unknown as { __cocoE2ESocket?: WebSocket }).__cocoE2ESocket?.close(4000, 'e2e transport loss');
    });
    await expect(a.page.getByTestId('connection-status')).toHaveText('重连中', { timeout: 15_000 });
    const missed = '你离线时发送的持久化消息';
    await sendChat(b.page, missed);
    await expect(a.page.getByTestId('message-list').getByText(missed, { exact: true })).toHaveCount(0);

    // Restore the network without clicking retry. SocketClient's timer
    // reconnects and re-authenticates, then MainApp resynchronizes history
    // using each conversation's last server sequence number.
    await a.app.evaluate(async ({ session }) => {
      await session.defaultSession.disableNetworkEmulation();
    });
    await expect(a.page.getByTestId('connection-status')).toHaveText('实时在线', { timeout: 30_000 });
    const listA = a.page.getByTestId('message-list');
    await expect(listA.getByText(missed, { exact: true })).toBeVisible();
    // No duplicate row from the combination of socket resync and after_seq.
    await expect(listA.getByText(missed, { exact: true })).toHaveCount(1);
    await expect(listA.getByTestId('pending-message')).toHaveCount(0);

    // The reconciled message is durable, not just repainted in memory.
    await a.page.reload();
    await expect(a.page.getByTestId('connection-status')).toHaveText('实时在线');
    await a.page.getByTestId('conversation-list').getByRole('listitem').filter({ hasText: bob.displayName }).click();
    await expect(a.page.getByTestId('message-list').getByText(missed, { exact: true })).toBeVisible();
    await expect(a.page.getByTestId('message-list').getByText('你好 Bob，这是来自 Electron 的实时消息', { exact: true })).toBeVisible();

    if (screenshotPath) {
      await mkdir(path.dirname(screenshotPath), { recursive: true });
      // Let the restored view finish its bootstrap and entrance transitions.
      await expect(a.page.getByText('正在整理会话…')).toHaveCount(0);
      await a.page.waitForTimeout(500);
      await a.page.screenshot({ path: screenshotPath });
    }

    // Logout returns to the login form with the server address remembered;
    // signing in again with the real Argon2-verified password restores access
    // to both the direct chat and the group created in this test.
    await a.page.getByRole('button', { name: '退出登录' }).click();
    await expect(a.page.getByRole('tab', { name: '欢迎回来' })).toBeVisible();
    await a.page.getByLabel('用户名').fill(alice.username);
    await a.page.getByLabel('密码').fill(alice.password);
    await a.page.getByRole('button', { name: '进入 Coco-IM' }).click();
    await expect(a.page.getByTestId('connection-status')).toHaveText('实时在线');
    await expect(a.page.getByTestId('conversation-list').getByRole('listitem').filter({ hasText: groupName })).toBeVisible();
    await a.page.getByTestId('conversation-list').getByRole('listitem').filter({ hasText: bob.displayName }).click();
    await expect(a.page.getByTestId('message-list').getByText(missed, { exact: true })).toBeVisible();
  } finally {
    // afterEach also closes on assertion failure; close now to release the
    // offline-emulated session as soon as the test ends.
    for (const app of launched.splice(0)) await app.close().catch(() => undefined);
  }
});
