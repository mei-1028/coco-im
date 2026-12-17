export interface UserMe {
  id: string;
  username: string;
  display_name: string;
  created_at: string;
}

export interface UserSummary {
  id: string;
  username: string;
  display_name: string;
}

export interface AuthResult {
  token: string;
  expires_at: string;
  user: UserMe;
}

export interface MessageDto {
  id: string;
  conversation_id: string;
  seq: number;
  sender_id: string;
  sender: UserSummary;
  client_msg_id: string;
  kind: string;
  content: string;
  created_at: string;
}

export type DeliveryState = 'sending' | 'failed';
export interface UiMessage extends MessageDto {
  local?: boolean;
  delivery?: DeliveryState;
}

export interface FriendView extends UserSummary {
  online: boolean;
  since: string;
}

export interface FriendRequestView {
  id: string;
  direction: 'incoming' | 'outgoing';
  status: string;
  user: UserSummary;
  created_at: string;
}

export interface MemberView extends UserSummary {
  role: 'owner' | 'member';
  online: boolean;
  joined_at: string;
}

export interface ConversationDetail {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  name: string | null;
  owner_id: string | null;
  last_seq: number;
  created_at: string;
  members: MemberView[];
}

export interface ConversationSummary {
  id: string;
  kind: 'direct' | 'group';
  title: string;
  last_seq: number;
  last_message: MessageDto | null;
  last_message_at: string | null;
  unread_count: number;
  can_send: boolean;
  peer: UserSummary | null;
  group: { id: string; name: string; owner_id: string; member_count: number } | null;
  created_at: string;
}

export interface MessageBatch {
  items: MessageDto[];
  has_more: boolean;
  next_before_seq: number | null;
  next_after_seq: number | null;
}

export type ConnectionStatus = 'offline' | 'connecting' | 'authenticating' | 'online' | 'reconnecting';

export interface ReadResult {
  conversation_id: string;
  read_seq: number;
  unread_count: number;
}
