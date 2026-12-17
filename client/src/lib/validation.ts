export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  let url: URL;
  try { url = new URL(trimmed); } catch { throw new Error('服务器地址格式不正确'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('服务器地址需以 http:// 或 https:// 开头');
  if (url.username || url.password) throw new Error('服务器地址不能包含用户名或密码');
  return url.toString().replace(/\/+$/, '');
}

export function validateAuthFields(mode: 'login' | 'register', values: { username: string; password: string; displayName: string }): string | null {
  const username = values.username.trim().toLowerCase();
  if (!/^[a-z0-9_]{3,24}$/.test(username)) return '用户名需为 3–24 位字母、数字或下划线';
  if (values.password.length < 8 || new TextEncoder().encode(values.password).length > 72) return '密码长度需为 8–72 字节';
  if (mode === 'register') {
    const length = Array.from(values.displayName.trim()).length;
    if (length < 1 || length > 40) return '显示名需为 1–40 个字符';
  }
  return null;
}

export function reconnectDelay(attempt: number): number {
  return Math.min(500 * 2 ** Math.min(attempt, 6), 15000);
}
