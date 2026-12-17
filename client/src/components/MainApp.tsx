import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type {
  ConnectionStatus, ConversationDetail, ConversationSummary, FriendRequestView, FriendView,
  MemberView, MessageBatch, MessageDto, UiMessage, UserMe, UserSummary,
} from '../types';
import { ApiClient, ApiError } from '../lib/api';
import { SocketClient, websocketUrl, type ServerEvent } from '../lib/socket';
import { addPendingMessage, mergeServerMessage, setDeliveryState } from '../lib/messages';
import { newClientMessageId } from '../lib/id';
import { colorSeed, formatTime, initials, previewText } from '../lib/format';
import { ChatIcon, ContactsIcon, CloseIcon, GroupsIcon, LogoutIcon, PlusIcon, SearchIcon, SendIcon } from './Icons';

interface Session {
  baseUrl: string;
  token: string;
  expiresAt: string;
  user: UserMe;
}

interface Props {
  session: Session;
  onLogout: () => void;
  onUserUpdated: (user: UserMe) => void;
}

type Tab = 'chats' | 'contacts';
const STATUS_TEXT: Record<ConnectionStatus, string> = {
  offline: '已离线', connecting: '连接中', authenticating: '认证中', online: '实时在线', reconnecting: '重连中',
};

export function Avatar({ id, name, size = 'md' }: { id: string; name: string; size?: 'sm' | 'md' | 'lg' }) {
  return <span className={`avatar avatar-${size} tone-${colorSeed(id)}`} aria-hidden="true">{initials(name)}</span>;
}

function isMessage(value: unknown): value is MessageDto {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return typeof m.id === 'string' && typeof m.conversation_id === 'string' && typeof m.seq === 'number'
    && typeof m.content === 'string' && typeof m.sender_id === 'string' && typeof m.client_msg_id === 'string';
}

export function MainApp({ session, onLogout, onUserUpdated }: Props) {
  const { user } = session;
  const api = useMemo(() => new ApiClient(session.baseUrl, session.token), [session.baseUrl, session.token]);
  const [tab, setTab] = useState<Tab>('chats');
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [friends, setFriends] = useState<FriendView[]>([]);
  const [incoming, setIncoming] = useState<FriendRequestView[]>([]);
  const [outgoing, setOutgoing] = useState<FriendRequestView[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [messages, setMessages] = useState<Record<string, UiMessage[]>>({});
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState('');
  const [draft, setDraft] = useState('');
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [toast, setToast] = useState<{ id: number; text: string; tone: 'info' | 'error' } | null>(null);
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showGroupSettings, setShowGroupSettings] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchResult, setSearchResult] = useState<{ user: UserSummary; relationship: string } | null>(null);
  const [searchError, setSearchError] = useState('');
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const socketRef = useRef<SocketClient | null>(null);
  const handlerRef = useRef<(event: ServerEvent) => void>(() => undefined);
  const activeIdRef = useRef<string | null>(null);
  const messagesRef = useRef(messages);
  const detailRef = useRef(detail);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevStatusRef = useRef<ConnectionStatus>('connecting');
  const messageListRef = useRef<HTMLDivElement | null>(null);
  activeIdRef.current = activeId;
  messagesRef.current = messages;
  detailRef.current = detail;

  const showToast = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), text, tone });
    toastTimer.current = setTimeout(() => setToast(null), tone === 'error' ? 5200 : 3200);
  }, []);
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  const errorText = (err: unknown) => err instanceof ApiError ? err.message : err instanceof Error ? err.message : '操作失败，请稍后重试';

  const refreshConversations = useCallback(async (silent = true) => {
    try {
      const res = await api.conversations();
      setConversations(res.items);
      return res.items;
    } catch (err) {
      if (!silent) showToast(errorText(err), 'error');
      return null;
    }
  }, [api, showToast]);

  const refreshFriends = useCallback(async (silent = true) => {
    try { const res = await api.friends(); setFriends(res.items); return res.items; }
    catch (err) { if (!silent) showToast(errorText(err), 'error'); return null; }
  }, [api, showToast]);

  const refreshRequests = useCallback(async (silent = true) => {
    try {
      const [inc, out] = await Promise.all([api.friendRequests('incoming'), api.friendRequests('outgoing')]);
      setIncoming(inc.items); setOutgoing(out.items);
    } catch (err) { if (!silent) showToast(errorText(err), 'error'); }
  }, [api, showToast]);

  const markRead = useCallback(async (conversationId: string, readSeq: number) => {
    if (readSeq <= 0) return;
    try {
      const res = await api.markRead(conversationId, readSeq);
      setConversations((list) => list.map((c) => c.id === conversationId ? { ...c, unread_count: res.unread_count } : c));
    } catch { /* transient read receipt failure is healed by the next refresh */ }
  }, [api]);

  const resyncConversation = useCallback(async (conversationId: string, afterSeq: number) => {
    let cursor = afterSeq;
    for (let page = 0; page < 25; page += 1) {
      const batch = await api.messages(conversationId, { after_seq: cursor, limit: 200 });
      if (batch.items.length === 0) break;
      setMessages((prev) => {
        let list = prev[conversationId] ?? [];
        for (const item of batch.items) list = mergeServerMessage(list, item);
        return { ...prev, [conversationId]: list };
      });
      const next = batch.items[batch.items.length - 1].seq;
      if (!batch.has_more || next <= cursor) break;
      cursor = next;
    }
  }, [api]);

  const syncAll = useCallback(async () => {
    await Promise.allSettled([
      refreshConversations(), refreshFriends(), refreshRequests(),
      ...Object.entries(messagesRef.current).map(([id, list]) => {
        const confirmed = list.filter((m) => !m.local && m.seq > 0);
        const max = confirmed.length ? Math.max(...confirmed.map((m) => m.seq)) : 0;
        return resyncConversation(id, max);
      }),
    ]);
  }, [refreshConversations, refreshFriends, refreshRequests, resyncConversation]);

  const fetchDetail = useCallback(async (id: string): Promise<ConversationDetail | null> => {
    const [list, memberResult] = await Promise.all([api.conversations(), api.members(id)]);
    const summary = list.items.find((c) => c.id === id);
    if (!summary) return null;
    setConversations(list.items);
    return {
      id: summary.id, kind: summary.kind, title: summary.title,
      name: summary.group?.name ?? null, owner_id: summary.group?.owner_id ?? null,
      last_seq: summary.last_seq, created_at: summary.created_at, members: memberResult.items,
    };
  }, [api]);

  const openConversation = useCallback(async (id: string) => {
    activeIdRef.current = id;
    setActiveId(id);
    setTab('chats');
    setDraft('');
    setChatError('');
    setChatLoading(true);
    try {
      const [batch, info] = await Promise.all([api.messages(id, { limit: 50 }), fetchDetail(id)]);
      if (activeIdRef.current !== id) return;
      if (!info) { setChatError('会话不存在或你已不在其中'); setDetail(null); return; }
      setDetail(info);
      setHasMore(batch.has_more);
      setMessages((prev) => {
        const pending = (prev[id] ?? []).filter((m) => m.local);
        let list = pending;
        for (const item of batch.items) list = mergeServerMessage(list, item);
        return { ...prev, [id]: list };
      });
      const max = Math.max(info.last_seq, ...batch.items.map((m) => m.seq), 0);
      setConversations((list) => list.map((c) => c.id === id ? { ...c, unread_count: 0 } : c));
      void markRead(id, max);
    } catch (err) {
      if (activeIdRef.current === id) {
        setChatError(errorText(err));
        if (err instanceof ApiError && err.status === 401) onLogout();
      }
    } finally {
      if (activeIdRef.current === id) setChatLoading(false);
    }
  }, [api, fetchDetail, markRead, onLogout]);

  const refreshActiveDetail = useCallback(async (id: string) => {
    try {
      const info = await fetchDetail(id);
      if (activeIdRef.current === id) setDetail(info);
    } catch { /* next sync will retry */ }
  }, [fetchDetail]);

  const onSocketEvent = (event: ServerEvent) => {
    const e = event as unknown as Record<string, unknown> & { type: string };
    switch (e.type) {
      case 'message.created': {
        const raw = e.message;
        if (!isMessage(raw)) return;
        const msg = raw;
        const cid = msg.conversation_id;
        const cached = messagesRef.current[cid];
        if (cached) {
          const confirmed = cached.filter((m) => !m.local && m.seq > 0);
          const max = confirmed.length ? Math.max(...confirmed.map((m) => m.seq)) : 0;
          if (!cached.some((m) => m.id === msg.id) && max > 0 && msg.seq > max + 1) {
            void resyncConversation(cid, max).catch(() => undefined);
          }
          setMessages((prev) => ({ ...prev, [cid]: mergeServerMessage(prev[cid] ?? [], msg) }));
        }
        if (activeIdRef.current === cid) {
          if (msg.sender_id !== user.id && typeof document !== 'undefined' && document.hasFocus()) {
            void markRead(cid, msg.seq);
          }
          void refreshConversations();
        } else if (msg.sender_id !== user.id) {
          setConversations((list) => {
            const exists = list.some((c) => c.id === cid);
            if (!exists) { void refreshConversations(); return list; }
            return list.map((c) => c.id === cid ? {
              ...c, last_message: msg, last_message_at: msg.created_at, last_seq: Math.max(c.last_seq, msg.seq), unread_count: c.unread_count + 1,
            } : c).sort((a, b) => (b.last_message_at ?? '').localeCompare(a.last_message_at ?? ''));
          });
        } else {
          void refreshConversations();
        }
        break;
      }
      case 'message.ack': {
        const raw = e.message;
        if (!isMessage(raw)) return;
        const cid = raw.conversation_id;
        setMessages((prev) => ({ ...prev, [cid]: mergeServerMessage(prev[cid] ?? [], raw) }));
        void refreshConversations();
        break;
      }
      case 'conversation.read':
        void refreshConversations();
        break;
      case 'friend.request': {
        void refreshRequests(); void refreshConversations();
        const request = e.request as { from?: UserSummary } | undefined;
        if (request?.from) showToast(`${request.from.display_name} 想加你为好友`);
        break;
      }
      case 'friend.accepted': {
        const friend = e.friend as UserSummary | undefined;
        if (friend?.id !== user.id) showToast(friend ? `你和 ${friend.display_name} 成为好友了` : '新的好友已建立');
        void refreshConversations(); void refreshFriends(); void refreshRequests();
        break;
      }
      case 'conversation.updated': {
        void refreshConversations();
        if (typeof e.conversation_id === 'string' && activeIdRef.current === e.conversation_id) {
          void refreshActiveDetail(e.conversation_id);
        }
        break;
      }
      case 'conversation.removed': {
        void refreshConversations();
        if (typeof e.conversation_id === 'string' && activeIdRef.current === e.conversation_id) {
          activeIdRef.current = null; setActiveId(null); setDetail(null);
          showToast(e.reason === 'removed' ? '你已被移出该群聊' : '你已退出该群聊');
        }
        break;
      }
      case 'error': {
        const code = typeof e.code === 'string' ? e.code : '';
        if (code === 'UNAUTHORIZED') { showToast('登录已失效，请重新登录', 'error'); onLogout(); return; }
        if (code === 'RESYNC_REQUIRED') { void syncAll(); return; }
        if (typeof e.client_msg_id === 'string') {
          const cid = typeof e.conversation_id === 'string' ? e.conversation_id : activeIdRef.current;
          if (cid) setMessages((prev) => ({ ...prev, [cid]: setDeliveryState(prev[cid] ?? [], e.client_msg_id as string, 'failed') }));
        }
        showToast(typeof e.message === 'string' ? e.message : '实时连接返回错误', 'error');
        break;
      }
      default: break;
    }
  };
  handlerRef.current = onSocketEvent;

  useEffect(() => {
    let cancelled = false;
    void refreshConversations(false).finally(() => { if (!cancelled) setListLoading(false); });
    void refreshFriends(); void refreshRequests();
    api.me().then((fresh) => { if (!cancelled) onUserUpdated(fresh); }).catch((err: unknown) => {
      if (!cancelled && err instanceof ApiError && err.status === 401) onLogout();
    });
    return () => { cancelled = true; };
  }, [api, refreshConversations, refreshFriends, refreshRequests, onLogout, onUserUpdated]);

  useEffect(() => {
    const socket = new SocketClient({
      url: websocketUrl(session.baseUrl), token: session.token,
      onStatus: setConnectionStatus, onEvent: (event) => handlerRef.current(event),
    });
    socketRef.current = socket;
    socket.connect();
    return () => { socket.stop(); socketRef.current = null; };
  }, [session.baseUrl, session.token]);

  useEffect(() => {
    if (connectionStatus === 'online' && prevStatusRef.current !== 'online') void syncAll();
    prevStatusRef.current = connectionStatus;
  }, [connectionStatus, syncAll]);

  useEffect(() => {
    const timer = setInterval(() => {
      void refreshFriends();
      const current = detailRef.current;
      if (current && current.kind === 'group' && current.members.length > 0) {
        api.presence(current.members.map((m) => m.id)).then(({ presence }) => {
          setDetail((d) => d && d.id === current.id ? { ...d, members: d.members.map((m) => ({ ...m, online: presence[m.id] ?? false })) } : d);
        }).catch(() => undefined);
      }
    }, 20000);
    return () => clearInterval(timer);
  }, [api, refreshFriends]);

  useEffect(() => {
    const el = messageListRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeId, messages, chatLoading]);

  async function logout() {
    socketRef.current?.stop();
    onLogout();
  }

  async function sendMessage(conversationId: string, content: string, existingId?: string): Promise<void> {
    const clientMsgId = existingId ?? newClientMessageId();
    if (!existingId) {
      const pending: UiMessage = {
        id: `local-${clientMsgId}`, conversation_id: conversationId, seq: 0, sender_id: user.id,
        sender: { id: user.id, username: user.username, display_name: user.display_name },
        client_msg_id: clientMsgId, kind: 'text', content, created_at: new Date().toISOString(), local: true, delivery: 'sending',
      };
      setMessages((prev) => ({ ...prev, [conversationId]: addPendingMessage(prev[conversationId] ?? [], pending) }));
    } else {
      setMessages((prev) => ({ ...prev, [conversationId]: setDeliveryState(prev[conversationId] ?? [], clientMsgId, 'sending') }));
    }
    const socket = socketRef.current;
    if (socket?.isOnline() && socket.send({ type: 'message.send', conversation_id: conversationId, client_msg_id: clientMsgId, content })) return;
    try {
      const res = await api.sendMessage(conversationId, { client_msg_id: clientMsgId, content });
      setMessages((prev) => ({ ...prev, [conversationId]: mergeServerMessage(prev[conversationId] ?? [], res.message) }));
      void refreshConversations();
    } catch (err) {
      setMessages((prev) => ({ ...prev, [conversationId]: setDeliveryState(prev[conversationId] ?? [], clientMsgId, 'failed') }));
      showToast(errorText(err), 'error');
    }
  }

  function submitDraft(event?: FormEvent) {
    event?.preventDefault();
    const content = draft;
    if (!content.trim() || !activeId || !detail || chatLoading) return;
    if (content.length > 4000) { showToast('单条消息最多 4000 个字符', 'error'); return; }
    setDraft('');
    void sendMessage(activeId, content);
  }

  function onComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault(); submitDraft();
    }
  }

  async function loadOlder() {
    if (!activeId || loadingOlder) return;
    const list = messagesRef.current[activeId] ?? [];
    const confirmed = list.filter((m) => !m.local && m.seq > 0);
    if (!confirmed.length) return;
    const before = Math.min(...confirmed.map((m) => m.seq));
    setLoadingOlder(true);
    try {
      const batch: MessageBatch = await api.messages(activeId, { before_seq: before, limit: 50 });
      if (activeIdRef.current !== activeId) return;
      setMessages((prev) => {
        let merged = prev[activeId] ?? [];
        for (const item of batch.items) merged = mergeServerMessage(merged, item);
        return { ...prev, [activeId]: merged };
      });
      setHasMore(batch.has_more);
    } catch (err) { showToast(errorText(err), 'error'); }
    finally { setLoadingOlder(false); }
  }

  async function retryMessage(message: UiMessage) {
    if (message.delivery !== 'failed') return;
    await sendMessage(message.conversation_id, message.content, message.client_msg_id);
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    const username = searchText.trim().toLowerCase();
    if (!username) { setSearchError('请输入要查找的用户名'); setSearchResult(null); return; }
    setSearchBusy(true); setSearchError(''); setSearchResult(null);
    try { setSearchResult(await api.searchUser(username)); }
    catch (err) { setSearchError(err instanceof ApiError && err.status === 404 ? '没有找到这位用户' : errorText(err)); }
    finally { setSearchBusy(false); }
  }

  async function addFriend(found: UserSummary) {
    setActionBusy(`search-${found.id}`);
    try {
      await api.sendFriendRequest(found.id);
      setSearchResult({ user: found, relationship: 'pending_out' });
      await refreshRequests();
      showToast('好友申请已发送');
    } catch (err) { showToast(errorText(err), 'error'); }
    finally { setActionBusy(null); }
  }

  async function respondRequest(request: FriendRequestView, accept: boolean) {
    setActionBusy(`request-${request.id}`);
    try {
      if (accept) {
        const res = await api.acceptFriendRequest(request.id);
        await Promise.all([refreshRequests(), refreshFriends(), refreshConversations()]);
        if (res.conversation_id) void openConversation(res.conversation_id);
      } else {
        await api.rejectFriendRequest(request.id);
        await refreshRequests();
        showToast('已忽略该申请');
      }
    } catch (err) { showToast(errorText(err), 'error'); }
    finally { setActionBusy(null); }
  }

  async function removeFriend(friend: FriendView) {
    if (typeof window !== 'undefined' && !window.confirm(`删除好友 ${friend.display_name}？聊天记录仍会保留，但不能再发送消息。`)) return;
    setActionBusy(`friend-${friend.id}`);
    try { await api.deleteFriend(friend.id); await Promise.all([refreshFriends(), refreshConversations()]); showToast('已删除好友'); }
    catch (err) { showToast(errorText(err), 'error'); }
    finally { setActionBusy(null); }
  }

  async function messageFriend(friend: FriendView) {
    const list = await refreshConversations();
    const conv = list?.find((c) => c.kind === 'direct' && c.peer?.id === friend.id);
    if (conv) void openConversation(conv.id);
    else showToast('未找到与该好友的会话');
  }

  const activeSummary = conversations.find((c) => c.id === activeId) ?? null;
  const activeMessages = activeId ? messages[activeId] ?? [] : [];
  const canSend = detail?.kind === 'group' ? true : activeSummary?.can_send !== false;
  const titleOf = (c: ConversationSummary) => c.title || c.peer?.display_name || c.group?.name || '未命名会话';
  const directPeer = detail?.kind === 'direct' ? detail.members.find((m) => m.id !== user.id) : null;

  return (
    <div className="app-shell">
      <aside className="rail" aria-label="主导航">
        <div className="rail-brand" title="Coco-IM">C</div>
        <nav className="rail-nav">
          <button type="button" className={`rail-button ${tab === 'chats' ? 'active' : ''}`} aria-label="会话" aria-current={tab === 'chats' ? 'page' : undefined} onClick={() => setTab('chats')}>
            <ChatIcon /><span>会话</span>
            {conversations.reduce((n, c) => n + c.unread_count, 0) > 0 && <i className="nav-dot" aria-label="有未读消息" />}
          </button>
          <button type="button" className={`rail-button ${tab === 'contacts' ? 'active' : ''}`} aria-label="联系人" aria-current={tab === 'contacts' ? 'page' : undefined} onClick={() => setTab('contacts')}>
            <ContactsIcon /><span>联系人</span>
            {incoming.length > 0 && <b className="nav-badge">{incoming.length}</b>}
          </button>
        </nav>
        <div className="rail-bottom">
          <div className="rail-user" title={`${user.display_name} @${user.username}`}><Avatar id={user.id} name={user.display_name} size="md" /></div>
          <button type="button" className="rail-button quiet" aria-label="退出登录" onClick={() => void logout()}><LogoutIcon /><span>退出</span></button>
        </div>
      </aside>

      <aside className="directory-pane" aria-label={tab === 'chats' ? '会话列表' : '联系人'}>
        <header className="directory-header">
          <div>
            <p className="eyebrow small">COCO-IM</p>
            <h1>{tab === 'chats' ? '会话' : '联系人'}</h1>
          </div>
          {tab === 'chats' && <button type="button" className="icon-button accent" aria-label="发起群聊" title="发起群聊" onClick={() => setShowCreateGroup(true)}><PlusIcon /></button>}
        </header>
        {tab === 'chats' ? (
          <div className="conversation-list" data-testid="conversation-list" role="list">
            {listLoading && <div className="pane-empty"><span className="spinner dark" />正在整理会话…</div>}
            {!listLoading && conversations.length === 0 && (
              <div className="pane-empty"><span className="empty-glyph"><ChatIcon /></span><b>这里还很安静</b><p>去「联系人」找到朋友，或者发起一个群聊。</p><button type="button" className="text-button" onClick={() => setTab('contacts')}>添加好友</button></div>
            )}
            {conversations.map((c) => {
              const title = titleOf(c);
              return (
                <button type="button" role="listitem" key={c.id} data-testid={`conversation-${c.id}`} className={`conversation-row ${activeId === c.id ? 'active' : ''}`} onClick={() => void openConversation(c.id)}>
                  <Avatar id={c.kind === 'group' ? c.id : c.peer?.id ?? c.id} name={title} size="lg" />
                  <span className="conversation-body">
                    <span className="conversation-top"><b>{title}</b><time>{formatTime(c.last_message_at ?? c.created_at)}</time></span>
                    <span className="conversation-bottom"><span className="preview">{c.last_message ? previewText(c.last_message.content) : '还没有消息，打个招呼吧'}</span>{c.unread_count > 0 && <span className="unread-badge" aria-label={`${c.unread_count} 条未读`}>{c.unread_count > 99 ? '99+' : c.unread_count}</span>}</span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="contacts-scroll" data-testid="contacts-panel">
            <form className="search-box" onSubmit={search} role="search">
              <SearchIcon width={18} height={18} />
              <input aria-label="搜索用户名" placeholder="按完整用户名查找" value={searchText} onChange={(e) => { setSearchText(e.target.value); setSearchError(''); }} />
              <button type="submit" disabled={searchBusy}>{searchBusy ? '查找中' : '查找'}</button>
            </form>
            {searchError && <p className="inline-note error" role="alert">{searchError}</p>}
            {searchResult && (
              <div className="search-result" data-testid="search-result">
                <Avatar id={searchResult.user.id} name={searchResult.user.display_name} size="md" />
                <div><b>{searchResult.user.display_name}</b><small>@{searchResult.user.username}</small></div>
                {searchResult.relationship === 'none' && <button type="button" className="mini-button accent" disabled={actionBusy !== null} onClick={() => void addFriend(searchResult.user)}>加好友</button>}
                {searchResult.relationship === 'pending_out' && <span className="relation">等待验证</span>}
                {searchResult.relationship === 'pending_in' && <span className="relation">对方已申请</span>}
                {searchResult.relationship === 'friends' && <span className="relation ok">已是好友</span>}
              </div>
            )}
            {incoming.length > 0 && (
              <section className="contact-section" aria-label="新的好友申请">
                <h2>新的申请 <span className="section-count">{incoming.length}</span></h2>
                {incoming.map((r) => (
                  <div className="request-row" key={r.id}>
                    <Avatar id={r.user.id} name={r.user.display_name} size="md" />
                    <div><b>{r.user.display_name}</b><small>@{r.user.username}</small></div>
                    <button type="button" className="mini-button accent" disabled={actionBusy !== null} onClick={() => void respondRequest(r, true)}>接受</button>
                    <button type="button" className="mini-button" disabled={actionBusy !== null} onClick={() => void respondRequest(r, false)}>拒绝</button>
                  </div>
                ))}
              </section>
            )}
            <section className="contact-section" aria-label="好友列表">
              <h2>我的好友 <span className="section-count">{friends.length}</span></h2>
              {friends.length === 0 && <p className="inline-note">还没有好友。在上方搜索对方的完整用户名。</p>}
              {friends.map((f) => (
                <div className="friend-row" key={f.id} data-testid={`friend-${f.id}`}>
                  <Avatar id={f.id} name={f.display_name} size="md" />
                  <div className="friend-name"><b>{f.display_name}</b><small><i className={`presence-dot ${f.online ? 'on' : ''}`} />@{f.username} · {f.online ? '在线' : '离线'}</small></div>
                  <button type="button" className="mini-button accent" onClick={() => void messageFriend(f)}>发消息</button>
                  <button type="button" className="mini-button danger" aria-label={`删除好友 ${f.display_name}`} disabled={actionBusy !== null} onClick={() => void removeFriend(f)}>删除</button>
                </div>
              ))}
            </section>
            {outgoing.length > 0 && (
              <section className="contact-section" aria-label="已发送的申请">
                <h2>发出的申请</h2>
                {outgoing.map((r) => <div className="sent-row" key={r.id}><span>@{r.user.username}</span><small>{r.status === 'pending' ? '等待对方接受' : r.status}</small></div>)}
              </section>
            )}
          </div>
        )}
        <footer className="directory-footer">
          <div className="me-chip"><Avatar id={user.id} name={user.display_name} size="md" /><div><b>{user.display_name}</b><small>@{user.username}</small></div></div>
          <div className={`status-pill ${connectionStatus}`} role="status" data-testid="connection-status" title={`WebSocket: ${STATUS_TEXT[connectionStatus]}`}><i />{STATUS_TEXT[connectionStatus]}</div>
        </footer>
      </aside>

      <main className="chat-pane" aria-label="聊天窗口">
        {!activeId ? (
          <div className="chat-empty">
            <div className="empty-illustration" aria-hidden="true"><span className="bubble b1">在吗？</span><span className="bubble b2">一直都在。</span><span className="bubble b3">● ● ●</span></div>
            <p className="eyebrow">A QUIET PLACE TO TALK</p>
            <h2>选一段对话，继续聊下去。</h2>
            <p>消息会实时抵达；即使暂时离线，重新连接后也会追上每一句。</p>
            {connectionStatus !== 'online' && <div className="reconnect-box"><span>{connectionStatus === 'offline' ? '实时连接已断开' : '正在重新连接实时通道…'}</span><button type="button" className="mini-button" onClick={() => socketRef.current?.retryNow()}>立即重试</button></div>}
          </div>
        ) : (
          <>
            <header className="chat-header">
              <Avatar id={detail?.kind === 'group' ? activeId : directPeer?.id ?? activeSummary?.peer?.id ?? activeId} name={detail?.title ?? activeSummary?.title ?? '会话'} size="md" />
              <div className="chat-title">
                <h2>{detail?.title ?? activeSummary?.title ?? '加载中…'}</h2>
                {detail?.kind === 'group' ? <p><GroupsIcon width={14} height={14} /> 群聊 · {detail.members.length} 位成员</p> : detail ? <p><i className={`presence-dot ${directPeer?.online ? 'on' : ''}`} />{directPeer ? `@${directPeer.username} · ${directPeer.online ? '在线' : '离线'}` : '私聊'}</p> : null}
              </div>
              <div className="chat-header-actions">
                {connectionStatus !== 'online' && <button type="button" className="reconnect-chip" onClick={() => socketRef.current?.retryNow()}><i />{STATUS_TEXT[connectionStatus]} · 点击重试</button>}
                {detail?.kind === 'group' && <button type="button" className="mini-button" onClick={() => setShowGroupSettings(true)}><GroupsIcon width={16} height={16} /> 群聊设置</button>}
              </div>
            </header>
            <div className="message-list" data-testid="message-list" ref={messageListRef} aria-live="polite" aria-label="消息记录">
              {chatLoading && <div className="chat-state"><span className="spinner dark" />正在加载消息…</div>}
              {chatError && !chatLoading && <div className="chat-state error" role="alert">{chatError}<button type="button" className="mini-button" onClick={() => activeId && void openConversation(activeId)}>再试一次</button></div>}
              {!chatLoading && !chatError && detail && activeMessages.length === 0 && <div className="chat-day-empty"><span>这是你们的开始</span><p>发一句问候，让对话发生。</p></div>}
              {!chatLoading && hasMore && activeMessages.some((m) => !m.local) && <div className="load-older"><button type="button" className="text-button" disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? '正在翻开更早的消息…' : '加载更早消息'}</button></div>}
              {activeMessages.map((m) => {
                const mine = m.sender_id === user.id;
                return (
                  <div key={m.id} className={`message-row ${mine ? 'mine' : ''} ${m.local ? 'pending' : ''}`} data-testid={m.local ? 'pending-message' : 'message'} data-seq={m.local ? undefined : m.seq}>
                    {!mine && <Avatar id={m.sender_id} name={m.sender.display_name} size="sm" />}
                    <div className="message-stack">
                      {!mine && detail?.kind === 'group' && <span className="message-sender">{m.sender.display_name}</span>}
                      <div className="message-bubble">{m.content}</div>
                      <span className="message-meta">
                        {m.local ? (
                          m.delivery === 'failed'
                            ? <button type="button" className="retry-button" onClick={() => void retryMessage(m)}>发送失败 · 点击重试</button>
                            : <>发送中…</>
                        ) : <>{m.sender_id === user.id && mine ? '我 · ' : ''}{formatTime(m.created_at)}</>}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
            {detail && !chatLoading && !chatError && (
              !canSend ? (
                <div className="cannot-send" role="note">你们目前不是好友，历史消息仅供查看。重新成为好友后可以继续对话。</div>
              ) : (
                <form className="composer" onSubmit={submitDraft} data-testid="composer">
                  <textarea aria-label="输入消息" placeholder={`给 ${detail.title} 发消息…`} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onComposerKeyDown} rows={2} maxLength={4000} />
                  <div className="composer-side">
                    <small>Enter 发送<br/>Shift+Enter 换行</small>
                    <button type="submit" className="send-button" aria-label="发送消息" disabled={!draft.trim()}><SendIcon /></button>
                  </div>
                </form>
              )
            )}
          </>
        )}
        {toast && <div key={toast.id} className={`toast ${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'}>{toast.text}</div>}
      </main>

      {showCreateGroup && (
        <CreateGroupModal api={api} friends={friends} onClose={() => setShowCreateGroup(false)} onCreated={(conv) => {
          setShowCreateGroup(false); setConversations((list) => list.some((c) => c.id === conv.id) ? list : [{ id: conv.id, kind: 'group', title: conv.title, last_seq: conv.last_seq, last_message: null, last_message_at: null, unread_count: 0, can_send: true, peer: null, group: { id: conv.id, name: conv.name ?? conv.title, owner_id: conv.owner_id ?? user.id, member_count: conv.members.length }, created_at: conv.created_at }, ...list]);
          void openConversation(conv.id);
        }} onError={(text) => showToast(text, 'error')} />
      )}
      {showGroupSettings && detail?.kind === 'group' && (
        <GroupSettingsModal api={api} detail={detail} friends={friends} me={user} onClose={() => setShowGroupSettings(false)} onChanged={async (closed) => {
          await refreshConversations(); await refreshActiveDetail(detail.id);
          if (closed) { setShowGroupSettings(false); activeIdRef.current = null; setActiveId(null); setDetail(null); }
        }} onError={(text) => showToast(text, 'error')} />
      )}
    </div>
  );
}

/* ------------------------------- Group modals ------------------------------ */

interface CreateGroupProps {
  api: ApiClient;
  friends: FriendView[];
  onClose: () => void;
  onCreated: (conv: ConversationDetail) => void;
  onError: (text: string) => void;
}

export function CreateGroupModal({ api, friends, onClose, onCreated, onError }: CreateGroupProps) {
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');
  function toggle(id: string) { setSelected((ids) => ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (Array.from(trimmed).length < 1 || Array.from(trimmed).length > 40) { setLocalError('群名称需为 1–40 个字符'); return; }
    if (selected.length < 1) { setLocalError('请至少选择一位好友'); return; }
    setBusy(true); setLocalError('');
    try { onCreated(await api.createGroup(trimmed, selected)); }
    catch (err) { const text = err instanceof ApiError ? err.message : '创建群聊失败'; setLocalError(text); onError(text); }
    finally { setBusy(false); }
  }
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="create-group-title">
        <header><div><p className="eyebrow small">NEW GROUP</p><h2 id="create-group-title">发起群聊</h2></div><button type="button" className="icon-button" aria-label="关闭" onClick={onClose}><CloseIcon /></button></header>
        <form onSubmit={submit}>
          <label className="field"><span>群名称</span><input aria-label="群名称" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="给这个小圈子取个名字" autoFocus /></label>
          <fieldset className="member-picker"><legend>选择好友 <small>已选 {selected.length} 人</small></legend>
            {friends.length === 0 && <p className="inline-note">还没有好友可以邀请，先去添加好友吧。</p>}
            {friends.map((f) => <label key={f.id} className={`pick-row ${selected.includes(f.id) ? 'picked' : ''}`}><input type="checkbox" checked={selected.includes(f.id)} onChange={() => toggle(f.id)} /><Avatar id={f.id} name={f.display_name} size="sm" /><span>{f.display_name}<small>@{f.username}</small></span></label>)}
          </fieldset>
          {localError && <div className="form-error" role="alert">{localError}</div>}
          <div className="modal-actions"><button type="button" className="mini-button" onClick={onClose}>取消</button><button type="submit" className="primary-button compact" disabled={busy}>{busy ? '创建中…' : '创建并开始聊天'}</button></div>
        </form>
      </section>
    </div>
  );
}

interface GroupSettingsProps {
  api: ApiClient;
  detail: ConversationDetail;
  friends: FriendView[];
  me: UserMe;
  onClose: () => void;
  onChanged: (closed: boolean) => Promise<void>;
  onError: (text: string) => void;
}

export function GroupSettingsModal({ api, detail, friends, me, onClose, onChanged, onError }: GroupSettingsProps) {
  const [addId, setAddId] = useState('');
  const [transferId, setTransferId] = useState('');
  const [busy, setBusy] = useState(false);
  const isOwner = detail.owner_id === me.id;
  const memberIds = new Set(detail.members.map((m) => m.id));
  const candidates = friends.filter((f) => !memberIds.has(f.id));
  const others = detail.members.filter((m: MemberView) => m.id !== me.id);
  async function run(action: () => Promise<void>, closed = false) {
    setBusy(true);
    try { await action(); await onChanged(closed); }
    catch (err) { onError(err instanceof ApiError ? err.message : '群聊操作失败'); }
    finally { setBusy(false); }
  }
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="modal-card wide" role="dialog" aria-modal="true" aria-labelledby="group-settings-title">
        <header><div><p className="eyebrow small">GROUP SETTINGS</p><h2 id="group-settings-title">{detail.title}</h2><p className="modal-sub">邀请、移除与群主转让。操作立即生效。</p></div><button type="button" className="icon-button" aria-label="关闭群聊设置" onClick={onClose}><CloseIcon /></button></header>
        <div className="member-list" data-testid="member-list">
          <h3>成员 <span className="section-count">{detail.members.length}</span></h3>
          {detail.members.map((m) => (
            <div className="member-row" key={m.id}>
              <Avatar id={m.id} name={m.display_name} size="sm" />
              <div><b>{m.display_name} {m.id === me.id && <small className="you-tag">我</small>}</b><small><i className={`presence-dot ${m.online ? 'on' : ''}`} />@{m.username}</small></div>
              {m.role === 'owner' && <span className="owner-tag">群主</span>}
              {isOwner && m.id !== me.id && <button type="button" className="mini-button danger" disabled={busy} aria-label={`移除 ${m.display_name}`} onClick={() => { if (window.confirm(`将 ${m.display_name} 移出群聊？`)) void run(() => api.removeMember(detail.id, m.id)); }}>移除</button>}
            </div>
          ))}
        </div>
        {isOwner && (
          <div className="owner-tools">
            <div className="tool-row"><label className="field inline-field"><span>邀请好友</span><select aria-label="邀请好友" value={addId} onChange={(e) => setAddId(e.target.value)}><option value="">选择好友…</option>{candidates.map((f) => <option key={f.id} value={f.id}>{f.display_name} (@{f.username})</option>)}</select></label><button type="button" className="mini-button accent" disabled={busy || !addId} onClick={() => { const id = addId; setAddId(''); void run(() => api.addMember(detail.id, id).then(() => undefined)); }}>添加到群聊</button></div>
            {others.length > 0 && <div className="tool-row"><label className="field inline-field"><span>转让群主</span><select aria-label="转让群主" value={transferId} onChange={(e) => setTransferId(e.target.value)}><option value="">选择新群主…</option>{others.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>)}</select></label><button type="button" className="mini-button" disabled={busy || !transferId} onClick={() => { if (window.confirm('转让后你将失去群主权限，确定继续？')) { const id = transferId; setTransferId(''); void run(() => api.transferGroup(detail.id, id).then(() => undefined)); } }}>确认转让</button></div>}
          </div>
        )}
        <div className="modal-actions"><span className="modal-hint">{isOwner ? '你是群主' : '只有群主可以邀请、移除成员或转让群主'}</span><button type="button" className="mini-button danger" disabled={busy} onClick={() => { if (window.confirm('退出后你将不再收到群消息，历史记录不可再查看。确定退出？')) void run(() => api.leaveGroup(detail.id), true); }}>退出群聊</button></div>
      </section>
    </div>
  );
}
