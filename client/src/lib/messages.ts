import type { MessageDto, UiMessage } from '../types';

function statusRank(message: UiMessage): number {
  if (message.local) return 1;
  return 0;
}

export function sortMessages(list: UiMessage[]): UiMessage[] {
  return [...list].sort((a, b) => {
    const rank = statusRank(a) - statusRank(b);
    if (rank !== 0) return rank;
    if (!a.local && !b.local && a.seq !== b.seq) return a.seq - b.seq;
    return a.created_at.localeCompare(b.created_at);
  });
}

/** Insert a canonical server message; replaces any optimistic bubble with the same client id. */
export function mergeServerMessage(list: UiMessage[], message: MessageDto): UiMessage[] {
  const withoutLocal = list.filter((item) => !(item.local && item.client_msg_id === message.client_msg_id));
  if (withoutLocal.some((item) => item.id === message.id)) return sortMessages(withoutLocal);
  return sortMessages([...withoutLocal, { ...message, local: false, delivery: undefined }]);
}

export function addPendingMessage(list: UiMessage[], pending: UiMessage): UiMessage[] {
  if (list.some((item) => item.client_msg_id === pending.client_msg_id)) return list;
  return sortMessages([...list, pending]);
}

export function setDeliveryState(list: UiMessage[], clientMsgId: string, delivery: 'sending' | 'failed'): UiMessage[] {
  return list.map((item) => item.local && item.client_msg_id === clientMsgId ? { ...item, delivery } : item);
}
