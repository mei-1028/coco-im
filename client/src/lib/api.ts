import type {
  AuthResult, ConversationDetail, ConversationSummary, FriendRequestView, FriendView, MessageBatch, MessageDto, ReadResult, UserMe, UserSummary,
} from '../types';

export class ApiError extends Error {
  status: number;
  code: string;
  fields?: Record<string, string>;
  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

type Json = Record<string, unknown>;

export class ApiClient {
  readonly baseUrl: string;
  readonly token: string | null;
  constructor(baseUrl: string, token: string | null = null) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  private async request<T>(method: string, path: string, body?: Json): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, 'NETWORK_ERROR', '无法连接服务器，请检查网络或服务器地址');
    }
    const text = await response.text();
    let parsed: unknown = null;
    if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
    if (!response.ok) {
      const envelope = (parsed as { error?: { code?: string; message?: string; fields?: Record<string, string> } } | null)?.error;
      throw new ApiError(response.status, envelope?.code ?? 'HTTP_ERROR', envelope?.message ?? `请求失败（${response.status}）`, envelope?.fields);
    }
    return parsed as T;
  }

  register(input: { username: string; display_name: string; password: string }): Promise<AuthResult> {
    return this.request('POST', '/api/v1/auth/register', input);
  }
  login(input: { username: string; password: string }): Promise<AuthResult> {
    return this.request('POST', '/api/v1/auth/login', input);
  }
  me(): Promise<UserMe> { return this.request('GET', '/api/v1/me'); }

  searchUser(username: string): Promise<{ user: UserSummary; relationship: 'none' | 'pending_out' | 'pending_in' | 'friends' }> {
    return this.request('GET', `/api/v1/users/search?username=${encodeURIComponent(username)}`);
  }
  sendFriendRequest(user_id: string): Promise<{ request: FriendRequestView }> {
    return this.request('POST', '/api/v1/friend-requests', { user_id });
  }
  friendRequests(direction: 'incoming' | 'outgoing'): Promise<{ items: FriendRequestView[] }> {
    return this.request('GET', `/api/v1/friend-requests?direction=${direction}`);
  }
  acceptFriendRequest(id: string): Promise<{ request_id: string; friend: UserSummary; conversation_id: string }> {
    return this.request('POST', `/api/v1/friend-requests/${id}/accept`, {});
  }
  rejectFriendRequest(id: string): Promise<{ request_id: string; status: string }> {
    return this.request('POST', `/api/v1/friend-requests/${id}/reject`, {});
  }
  friends(): Promise<{ items: FriendView[] }> { return this.request('GET', '/api/v1/friends'); }
  deleteFriend(id: string): Promise<void> { return this.request('DELETE', `/api/v1/friends/${id}`); }

  createGroup(name: string, member_ids: string[]): Promise<ConversationDetail> {
    return this.request('POST', '/api/v1/groups', { name, member_ids });
  }
  conversations(): Promise<{ items: ConversationSummary[] }> { return this.request('GET', '/api/v1/conversations'); }
  members(conversationId: string): Promise<{ items: ConversationDetail['members'] }> {
    return this.request('GET', `/api/v1/conversations/${conversationId}/members`);
  }
  addMember(conversationId: string, user_id: string): Promise<ConversationDetail> {
    return this.request('POST', `/api/v1/conversations/${conversationId}/members`, { user_id });
  }
  removeMember(conversationId: string, userId: string): Promise<void> {
    return this.request('DELETE', `/api/v1/conversations/${conversationId}/members/${userId}`);
  }
  leaveGroup(conversationId: string): Promise<void> { return this.request('POST', `/api/v1/conversations/${conversationId}/leave`, {}); }
  transferGroup(conversationId: string, new_owner_id: string): Promise<ConversationDetail> {
    return this.request('POST', `/api/v1/conversations/${conversationId}/transfer`, { new_owner_id });
  }
  markRead(conversationId: string, read_seq: number): Promise<ReadResult> {
    return this.request('POST', `/api/v1/conversations/${conversationId}/read`, { read_seq });
  }
  messages(conversationId: string, params: { before_seq?: number; after_seq?: number; limit?: number } = {}): Promise<MessageBatch> {
    const query = new URLSearchParams();
    if (params.before_seq !== undefined) query.set('before_seq', String(params.before_seq));
    if (params.after_seq !== undefined) query.set('after_seq', String(params.after_seq));
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.request('GET', `/api/v1/conversations/${conversationId}/messages${suffix}`);
  }
  sendMessage(conversationId: string, input: { client_msg_id: string; content: string }): Promise<{ message: MessageDto; duplicate: boolean }> {
    return this.request('POST', `/api/v1/conversations/${conversationId}/messages`, input);
  }
  presence(userIds: string[]): Promise<{ presence: Record<string, boolean> }> {
    return this.request('GET', `/api/v1/presence?user_ids=${encodeURIComponent(userIds.join(','))}`);
  }
}
