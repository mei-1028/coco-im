import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MainApp, GroupSettingsModal } from './MainApp';
import type {
  ConversationDetail, ConversationSummary, FriendRequestView, FriendView, MemberView, MessageDto, UserMe, UserSummary,
} from '../types';

interface SocketOptions {
  url: string;
  token: string;
  onStatus: (status: 'offline' | 'connecting' | 'authenticating' | 'online' | 'reconnecting') => void;
  onEvent: (event: Record<string, unknown> & { type: string }) => void;
}

const { socketInstances, FakeSocket } = vi.hoisted(() => {
  const instances: FakeSocket[] = [];
  class FakeSocket {
    options: SocketOptions;
    online = false;
    connect = vi.fn();
    stop = vi.fn(() => { this.online = false; });
    retryNow = vi.fn();
    send = vi.fn((_payload: Record<string, unknown>) => this.online);
    constructor(options: SocketOptions) { this.options = options; instances.push(this); }
    isOnline() { return this.online; }
    emit(event: Record<string, unknown> & { type: string }) { this.options.onEvent(event); }
    status(status: SocketOptions['onStatus'] extends (s: infer S) => void ? S : never) { this.options.onStatus(status); }
  }
  return { socketInstances: instances, FakeSocket };
});

vi.mock('../lib/socket', () => ({
  SocketClient: FakeSocket,
  websocketUrl: (base: string) => base.replace(/^http/, 'ws') + '/api/v1/ws',
}));

const baseUrl = 'http://coco.test:28080';
const me: UserMe = { id: 'u1', username: 'alice', display_name: '小艾', created_at: '2026-12-01T00:00:00Z' };
const bob: UserSummary = { id: 'u2', username: 'bob', display_name: '阿博' };
const charlie: UserSummary = { id: 'u3', username: 'charlie', display_name: '查理' };
const dave: UserSummary = { id: 'u4', username: 'dave', display_name: '戴夫' };
const session = { baseUrl, token: 'test-only-token', expiresAt: '2099-01-01T00:00:00Z', user: me };

const now = '2026-12-17T12:00:00Z';
const history: MessageDto = {
  id: 'm1', conversation_id: 'c1', seq: 1, sender_id: 'u1', sender: { id: me.id, username: me.username, display_name: me.display_name },
  client_msg_id: 'seed-1', kind: 'text', content: '晚上好', created_at: now,
};

interface MockState {
  conversations: ConversationSummary[];
  friends: FriendView[];
  incoming: FriendRequestView[];
  outgoing: FriendRequestView[];
  messages: Record<string, MessageDto[]>;
  members: Record<string, MemberView[]>;
  sendMode: 'ok' | 'hold' | 'fail';
  releaseSend: (() => void) | null;
}

let state: MockState;

function directSummary(id: string, peer: UserSummary, last: MessageDto | null, seq: number): ConversationSummary {
  return {
    id, kind: 'direct', title: peer.display_name, last_seq: seq, last_message: last, last_message_at: last?.created_at ?? null,
    unread_count: last ? 1 : 0, can_send: true, peer, group: null, created_at: now,
  };
}

function membersFor(id: string): MemberView[] {
  const list = id === 'c1' ? [me, bob] : id === 'c2' ? [me, charlie] : [me, bob];
  return list.map((u, i) => ({ ...u, role: i === 0 ? 'owner' : 'member', online: i === 1, joined_at: now }));
}

function response(data: unknown, status = 200): Promise<Response> {
  return Promise.resolve(new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }));
}

function makeMessage(cid: string, seq: number, sender: UserSummary, content: string, clientMsgId: string): MessageDto {
  return { id: `m-${cid}-${seq}`, conversation_id: cid, seq, sender_id: sender.id, sender, client_msg_id: clientMsgId, kind: 'text', content, created_at: new Date(Date.UTC(2026, 11, 17, 12, 0, seq)).toISOString() };
}

function installFetch(): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (method === 'GET' && path === '/api/v1/me') return response(me);
    if (method === 'GET' && path === '/api/v1/friends') return response({ items: state.friends });
    if (method === 'GET' && path === '/api/v1/friend-requests') {
      return response({ items: url.searchParams.get('direction') === 'incoming' ? state.incoming : state.outgoing });
    }
    if (method === 'GET' && path === '/api/v1/conversations') return response({ items: state.conversations });
    if (method === 'GET' && path === '/api/v1/presence') return response({ presence: {} });
    if (method === 'GET' && path === '/api/v1/users/search') {
      const found = [bob, charlie, dave].find((u) => u.username === url.searchParams.get('username'));
      return found ? response({ user: found, relationship: 'none' }) : response({ error: { code: 'USER_NOT_FOUND', message: '未找到用户' } }, 404);
    }
    let match = /^\/api\/v1\/conversations\/([^/]+)\/members$/.exec(path);
    if (method === 'GET' && match) return response({ items: state.members[match[1]] ?? [] });
    match = /^\/api\/v1\/conversations\/([^/]+)\/read$/.exec(path);
    if (method === 'POST' && match) return response({ conversation_id: match[1], read_seq: body.read_seq, unread_count: 0 });
    match = /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(path);
    if (method === 'GET' && match) {
      const cid = match[1];
      let items = state.messages[cid] ?? [];
      const after = url.searchParams.get('after_seq');
      const before = url.searchParams.get('before_seq');
      if (after !== null) items = items.filter((m) => m.seq > Number(after));
      if (before !== null) items = items.filter((m) => m.seq < Number(before));
      return response({ items, has_more: false, next_before_seq: null, next_after_seq: null });
    }
    if (method === 'POST' && match) {
      const cid = match[1];
      if (state.sendMode === 'fail') return response({ error: { code: 'UNAVAILABLE', message: '服务器开小差了' } }, 503);
      const seq = (state.messages[cid]?.length ?? 0) + 1;
      const message = makeMessage(cid, seq, { id: me.id, username: me.username, display_name: me.display_name }, String(body.content), String(body.client_msg_id));
      state.messages[cid] = [...(state.messages[cid] ?? []), message];
      const summary = state.conversations.find((c) => c.id === cid);
      if (summary) { summary.last_seq = seq; summary.last_message = message; summary.last_message_at = message.created_at; }
      if (state.sendMode === 'hold') {
        return new Promise<Response>((resolve) => { state.releaseSend = () => resolve(response({ message, duplicate: false })); });
      }
      return response({ message, duplicate: false });
    }
    if (method === 'POST' && path === '/api/v1/friend-requests') {
      const target = [bob, charlie, dave].find((u) => u.id === body.user_id)!;
      state.outgoing = [{ id: 'o1', direction: 'outgoing', status: 'pending', user: target, created_at: now }];
      return response({ request: state.outgoing[0] }, 201);
    }
    match = /^\/api\/v1\/friend-requests\/([^/]+)\/accept$/.exec(path);
    if (method === 'POST' && match) {
      state.incoming = state.incoming.filter((r) => r.id !== match![1]);
      const c2 = directSummary('c2', charlie, null, 0);
      state.friends = [...state.friends, { ...charlie, online: false, since: now }];
      state.conversations = [...state.conversations, c2];
      state.members.c2 = membersFor('c2');
      return response({ request_id: match[1], friend: charlie, conversation_id: 'c2' });
    }
    if (method === 'POST' && path === '/api/v1/groups') {
      const invited = (body.member_ids as string[]).map((id) => [bob, charlie].find((u) => u.id === id)!);
      const detail: ConversationDetail = {
        id: 'g1', kind: 'group', title: String(body.name), name: String(body.name), owner_id: me.id, last_seq: 0, created_at: now,
        members: [me, ...invited].map((u, i) => ({ ...u, role: i === 0 ? 'owner' : 'member', online: false, joined_at: now })),
      };
      state.members.g1 = detail.members;
      state.messages.g1 = [];
      state.conversations = [...state.conversations, { id: 'g1', kind: 'group', title: detail.title, last_seq: 0, last_message: null, last_message_at: null, unread_count: 0, can_send: true, peer: null, group: { id: 'g1', name: detail.title, owner_id: me.id, member_count: detail.members.length }, created_at: now }];
      return response(detail, 201);
    }
    throw new Error(`Unhandled mock route ${method} ${path}`);
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

beforeEach(() => {
  socketInstances.length = 0;
  state = {
    conversations: [directSummary('c1', bob, history, 1)], friends: [{ ...bob, online: true, since: now }], incoming: [], outgoing: [],
    messages: { c1: [history] }, members: { c1: membersFor('c1'), c2: membersFor('c2'), g1: membersFor('g1') }, sendMode: 'ok', releaseSend: null,
  };
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function renderApp() {
  const onLogout = vi.fn();
  const onUserUpdated = vi.fn();
  render(<MainApp session={session} onLogout={onLogout} onUserUpdated={onUserUpdated} />);
  return { onLogout, onUserUpdated };
}

describe('MainApp conversations and messaging', () => {
  it('loads conversations, opens history, and reconciles an optimistic REST fallback message', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetch();
    state.sendMode = 'hold';
    const { onUserUpdated } = renderApp();
    const row = await screen.findByTestId('conversation-c1');
    expect(row).toHaveTextContent('阿博');
    await user.click(row);
    const list = await screen.findByTestId('message-list');
    expect(await within(list).findByText('晚上好')).toBeInTheDocument();
    await user.type(screen.getByLabelText('输入消息'), '今晚一起看电影吗');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    const pending = await screen.findByTestId('pending-message');
    expect(pending).toHaveTextContent('今晚一起看电影吗');
    expect(pending).toHaveTextContent('发送中');
    const post = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/messages') && init?.method === 'POST')!;
    const payload = JSON.parse(String(post[1]?.body)) as { client_msg_id: string; content: string };
    expect(payload.content).toBe('今晚一起看电影吗');
    expect(payload.client_msg_id).toMatch(/^[0-9a-f-]{36}$/);
    state.releaseSend?.();
    await waitFor(() => expect(screen.queryByTestId('pending-message')).not.toBeInTheDocument());
    expect(screen.getAllByTestId('message')).toHaveLength(2);
    expect(within(screen.getByTestId('message-list')).getByText('今晚一起看电影吗')).toBeInTheDocument();
    expect(onUserUpdated).toHaveBeenCalledWith(me);
  });

  it('keeps a failed bubble and retries with the identical client_msg_id', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetch();
    state.sendMode = 'fail';
    renderApp();
    await user.click(await screen.findByTestId('conversation-c1'));
    await within(await screen.findByTestId('message-list')).findByText('晚上好');
    await user.type(screen.getByLabelText('输入消息'), '离线也要送达');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    const retry = await screen.findByRole('button', { name: '发送失败 · 点击重试' });
    const postCalls = () => fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/messages') && init?.method === 'POST');
    const firstId = (JSON.parse(String(postCalls()[0][1]?.body)) as { client_msg_id: string }).client_msg_id;
    state.sendMode = 'ok';
    await user.click(retry);
    await waitFor(() => expect(screen.getAllByTestId('message')).toHaveLength(2));
    expect(screen.queryByTestId('pending-message')).not.toBeInTheDocument();
    expect(postCalls()).toHaveLength(2);
    expect((JSON.parse(String(postCalls()[1][1]?.body)) as { client_msg_id: string }).client_msg_id).toBe(firstId);
  });

  it('uses WebSocket when online and deduplicates ack plus repeated broadcasts', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetch();
    renderApp();
    await user.click(await screen.findByTestId('conversation-c1'));
    await within(await screen.findByTestId('message-list')).findByText('晚上好');
    const socket = socketInstances[0];
    expect(socket.options.url).toBe('ws://coco.test:28080/api/v1/ws');
    expect(socket.options.token).toBe('test-only-token');
    socket.online = true;
    socket.status('online');
    await waitFor(() => expect(screen.getByTestId('connection-status')).toHaveTextContent('实时在线'));
    await user.type(screen.getByLabelText('输入消息'), '实时消息');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(await screen.findByTestId('pending-message')).toHaveTextContent('实时消息');
    const outgoing = socket.send.mock.calls.at(-1)![0];
    expect(outgoing).toMatchObject({ type: 'message.send', conversation_id: 'c1', content: '实时消息' });
    const ack = makeMessage('c1', 2, { id: me.id, username: me.username, display_name: me.display_name }, '实时消息', String(outgoing.client_msg_id));
    socket.emit({ type: 'message.ack', client_msg_id: ack.client_msg_id, message: ack, duplicate: false });
    socket.emit({ type: 'message.created', message: ack });
    socket.emit({ type: 'message.ack', client_msg_id: ack.client_msg_id, message: ack, duplicate: true });
    await waitFor(() => expect(screen.queryByTestId('pending-message')).not.toBeInTheDocument());
    expect(screen.getAllByTestId('message')).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/messages') && init?.method === 'POST')).toBe(false);
  });

  it('shows reconnect status and invokes retryNow', async () => {
    const user = userEvent.setup();
    installFetch();
    renderApp();
    await screen.findByTestId('conversation-c1');
    const socket = socketInstances[0];
    socket.status('reconnecting');
    await waitFor(() => expect(screen.getByTestId('connection-status')).toHaveTextContent('重连中'));
    await user.click(screen.getByRole('button', { name: '立即重试' }));
    expect(socket.retryNow).toHaveBeenCalledTimes(1);
  });
});

describe('MainApp contacts and group workflows', () => {
  it('searches and adds a contact, accepts a request, and creates a group from friends', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetch();
    state.incoming = [{ id: 'r1', direction: 'incoming', status: 'pending', user: charlie, created_at: now }];
    renderApp();
    await screen.findByTestId('conversation-c1');
    await user.click(screen.getByRole('button', { name: '联系人' }));
    expect(screen.getByTestId('contacts-panel')).toBeInTheDocument();
    await user.type(screen.getByLabelText('搜索用户名'), 'dave');
    await user.click(screen.getByRole('button', { name: '查找' }));
    const result = await screen.findByTestId('search-result');
    expect(result).toHaveTextContent('戴夫');
    await user.click(within(result).getByRole('button', { name: '加好友' }));
    await waitFor(() => expect(within(screen.getByTestId('search-result')).getByText('等待验证')).toBeInTheDocument());
    const addCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/friend-requests') && init?.method === 'POST')!;
    expect(JSON.parse(String(addCall[1]?.body))).toEqual({ user_id: dave.id });
    const requestSection = screen.getByRole('region', { name: '新的好友申请' });
    await user.click(within(requestSection).getByRole('button', { name: '接受' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: '查理' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: '联系人' }));
    expect(await screen.findByTestId('friend-u3')).toHaveTextContent(/@charlie · 离线/);
    await user.click(screen.getByRole('button', { name: '会话' }));
    await user.click(screen.getByRole('button', { name: '发起群聊' }));
    const dialog = screen.getByRole('dialog', { name: '发起群聊' });
    await user.type(within(dialog).getByLabelText('群名称'), '周末小队');
    await user.click(within(dialog).getByRole('checkbox', { name: /@bob/ }));
    await user.click(within(dialog).getByRole('button', { name: '创建并开始聊天' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: '周末小队' })).toBeInTheDocument());
    const createCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/groups') && init?.method === 'POST')!;
    expect(JSON.parse(String(createCall[1]?.body))).toEqual({ name: '周末小队', member_ids: [bob.id] });
    expect(screen.getByText(/群聊 · 2 位成员/)).toBeInTheDocument();
  });
});

describe('GroupSettingsModal owner operations', () => {
  const detail: ConversationDetail = {
    id: 'g1', kind: 'group', title: '周末小队', name: '周末小队', owner_id: me.id, last_seq: 0, created_at: now,
    members: [{ ...me, role: 'owner', online: true, joined_at: now }, { ...bob, role: 'member', online: true, joined_at: now }],
  };
  const friends: FriendView[] = [{ ...bob, online: true, since: now }, { ...charlie, online: false, since: now }];
  const fakeApi = () => ({
    addMember: vi.fn().mockResolvedValue(detail), removeMember: vi.fn().mockResolvedValue(undefined),
    transferGroup: vi.fn().mockResolvedValue(detail), leaveGroup: vi.fn().mockResolvedValue(undefined),
  });

  it('invites an eligible friend through the owner-only control', async () => {
    const user = userEvent.setup();
    const api = fakeApi();
    const onChanged = vi.fn().mockResolvedValue(undefined);
    render(<GroupSettingsModal api={api as never} detail={detail} friends={friends} me={me} onClose={vi.fn()} onChanged={onChanged} onError={vi.fn()} />);
    expect(screen.getByTestId('member-list')).toHaveTextContent('阿博');
    expect(screen.getByRole('button', { name: '移除 阿博' })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('邀请好友'), charlie.id);
    await user.click(screen.getByRole('button', { name: '添加到群聊' }));
    await waitFor(() => expect(api.addMember).toHaveBeenCalledWith('g1', charlie.id));
    expect(onChanged).toHaveBeenCalledWith(false);
  });

  it('transfers ownership, leaves a group with confirmation, and hides owner tools for members', async () => {
    const user = userEvent.setup();
    const api = fakeApi();
    const onChanged = vi.fn().mockResolvedValue(undefined);
    const view = render(<GroupSettingsModal api={api as never} detail={detail} friends={friends} me={me} onClose={vi.fn()} onChanged={onChanged} onError={vi.fn()} />);
    await user.selectOptions(screen.getByLabelText('转让群主'), bob.id);
    await user.click(screen.getByRole('button', { name: '确认转让' }));
    await waitFor(() => expect(api.transferGroup).toHaveBeenCalledWith('g1', bob.id));
    fireEvent.click(screen.getByRole('button', { name: '退出群聊' }));
    await waitFor(() => expect(api.leaveGroup).toHaveBeenCalledWith('g1'));
    expect(onChanged).toHaveBeenLastCalledWith(true);
    expect(window.confirm).toHaveBeenCalled();
    view.rerender(<GroupSettingsModal api={api as never} detail={{ ...detail, owner_id: bob.id, members: [{ ...me, role: 'member', online: true, joined_at: now }, { ...bob, role: 'owner', online: true, joined_at: now }] }} friends={friends} me={me} onClose={vi.fn()} onChanged={onChanged} onError={vi.fn()} />);
    expect(screen.getByText('只有群主可以邀请、移除成员或转让群主')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '移除 阿博' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('邀请好友')).not.toBeInTheDocument();
  });
});
