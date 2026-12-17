import { describe, expect, it } from 'vitest';
import type { MessageDto, UiMessage } from '../types';
import { normalizeServerUrl, reconnectDelay, validateAuthFields } from './validation';
import { addPendingMessage, mergeServerMessage, setDeliveryState, sortMessages } from './messages';
import { colorSeed, formatTime, initials, previewText } from './format';
import { newClientMessageId } from './id';

const base: MessageDto = {
  id: 'm1', conversation_id: 'c1', seq: 1, sender_id: 'u1', client_msg_id: 'id-1', kind: 'text', content: '你好',
  created_at: '2026-12-17T12:00:00Z', sender: { id: 'u1', username: 'alice', display_name: '小艾' },
};

describe('auth and URL validation', () => {
  it('normalizes http(s), trims whitespace and trailing slash', () => {
    expect(normalizeServerUrl('  http://192.168.0.107:28080///  ')).toBe('http://192.168.0.107:28080');
    expect(normalizeServerUrl('https://chat.example.test/prefix/')).toBe('https://chat.example.test/prefix');
  });
  it.each(['ws://localhost:28080', 'ftp://host', 'not-a-url', 'http://user:pass@host'])('rejects unsafe or malformed URL %s', (value) => {
    expect(() => normalizeServerUrl(value)).toThrow();
  });
  it('accepts valid usernames and rejects short, long or symbol usernames', () => {
    expect(validateAuthFields('login', { username: 'alice_01', password: 'eightchars', displayName: '' })).toBeNull();
    expect(validateAuthFields('login', { username: 'ab', password: 'eightchars', displayName: '' })).toMatch(/3–24/);
    expect(validateAuthFields('login', { username: 'a'.repeat(25), password: 'eightchars', displayName: '' })).toMatch(/3–24/);
    expect(validateAuthFields('login', { username: 'bad-name', password: 'eightchars', displayName: '' })).toMatch(/3–24/);
  });
  it('requires a display name only for registration and checks password bytes', () => {
    expect(validateAuthFields('login', { username: 'alice', password: 'short', displayName: '' })).toMatch(/8–72/);
    expect(validateAuthFields('register', { username: 'alice', password: 'correct horse', displayName: '   ' })).toMatch(/显示名/);
    expect(validateAuthFields('register', { username: 'alice', password: 'correct horse', displayName: '小艾' })).toBeNull();
    expect(validateAuthFields('register', { username: 'alice', password: '密'.repeat(25), displayName: '小艾' })).toMatch(/8–72/);
  });
  it('uses bounded exponential reconnect delays', () => {
    expect([0, 1, 2, 3, 10].map(reconnectDelay)).toEqual([500, 1000, 2000, 4000, 15000]);
  });
});

describe('message reconciliation reducer', () => {
  it('orders canonical messages by seq and pending bubbles after them', () => {
    const pending: UiMessage = { ...base, id: 'local', seq: 0, client_msg_id: 'tmp', local: true, delivery: 'sending' };
    const sorted = sortMessages([pending, { ...base, id: 'm3', seq: 3 }, { ...base, id: 'm2', seq: 2 }]);
    expect(sorted.map((m) => m.id)).toEqual(['m2', 'm3', 'local']);
  });
  it('replaces an optimistic bubble on ack and never creates duplicates', () => {
    const pending: UiMessage = { ...base, id: 'local-id-1', seq: 0, local: true, delivery: 'sending' };
    let list = addPendingMessage([], pending);
    expect(addPendingMessage(list, pending)).toBe(list);
    list = mergeServerMessage(list, base);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'm1', seq: 1, client_msg_id: 'id-1', content: '你好' });
    expect(list[0].local).toBe(false);
  });
  it('deduplicates broadcast and ack by id and keeps seq order when push is out of order', () => {
    const second = { ...base, id: 'm2', seq: 2, client_msg_id: 'id-2', content: '第二条' };
    let list = mergeServerMessage([], second);
    list = mergeServerMessage(list, base);
    list = mergeServerMessage(list, second);
    expect(list.map((m) => m.seq)).toEqual([1, 2]);
  });
  it('keeps failed content with the same client id for retry, then reconciles on success', () => {
    const pending: UiMessage = { ...base, id: 'local-id-1', seq: 0, local: true, delivery: 'sending', content: '稍后再发' };
    let list = addPendingMessage([], pending);
    list = setDeliveryState(list, 'id-1', 'failed');
    expect(list[0]).toMatchObject({ delivery: 'failed', client_msg_id: 'id-1', content: '稍后再发' });
    list = setDeliveryState(list, 'id-1', 'sending');
    expect(list[0].delivery).toBe('sending');
    list = mergeServerMessage(list, { ...base, content: '稍后再发' });
    expect(list).toHaveLength(1);
    expect(list[0].delivery).toBeUndefined();
  });
});

describe('presentation helpers', () => {
  it('formats initials, previews and deterministic colour seeds', () => {
    expect(initials(' coco ')).toBe('CO');
    expect(initials('小可')).toBe('小可');
    expect(initials('')).toBe('?');
    expect(previewText('一\n二   三', 10)).toBe('一 二 三');
    expect(previewText('abcdef', 3)).toBe('abc…');
    expect(colorSeed('u1')).toBe(colorSeed('u1'));
    expect(colorSeed('u1')).toBeLessThan(6);
  });
  it('formats today as time and other dates with month and day', () => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5);
    expect(formatTime(today.toISOString())).toBe('09:05');
    expect(formatTime('invalid')).toBe('');
    expect(formatTime(null)).toBe('');
  });
  it('generates RFC 4122 v4 ids', () => {
    const id = newClientMessageId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newClientMessageId()).not.toBe(id);
  });
});
