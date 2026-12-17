import { useState, type FormEvent } from 'react';
import type { AuthResult } from '../types';
import { ApiError } from '../lib/api';
import { normalizeServerUrl, validateAuthFields } from '../lib/validation';

interface Props {
  initialServerUrl: string;
  authenticate: (serverUrl: string, mode: 'login' | 'register', input: { username: string; display_name?: string; password: string }) => Promise<AuthResult>;
  onAuthenticated: (serverUrl: string, result: AuthResult) => void;
}

export function AuthScreen({ initialServerUrl, authenticate, onAuthenticated }: Props) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [showServer, setShowServer] = useState(false);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    let normalizedUrl: string;
    try { normalizedUrl = normalizeServerUrl(serverUrl); } catch (err) { setError((err as Error).message); return; }
    const localError = validateAuthFields(mode, { username, password, displayName });
    if (localError) { setError(localError); return; }
    setBusy(true);
    try {
      const input = mode === 'register'
        ? { username: username.trim(), display_name: displayName.trim(), password }
        : { username: username.trim(), password };
      const result = await authenticate(normalizedUrl, mode, input);
      onAuthenticated(normalizedUrl, result);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : '操作失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  }

  function switchMode(next: 'login' | 'register') {
    setMode(next); setError('');
  }

  return (
    <main className="auth-page">
      <div className="auth-orbit auth-orbit-one" aria-hidden="true" />
      <div className="auth-orbit auth-orbit-two" aria-hidden="true" />
      <section className="auth-story" aria-label="Coco-IM 介绍">
        <div className="brand-lockup"><span className="brand-mark">C</span><span>Coco-IM</span></div>
        <p className="eyebrow">DESKTOP MESSENGER · 可可通讯</p>
        <h1>把想说的话，<br/><em>好好带到。</em></h1>
        <p className="auth-lead">一间给熟悉的人留着的数字客厅。消息有回音，离线有人等，重连之后，每句话都还在。</p>
        <div className="story-cards" aria-hidden="true">
          <div className="story-note note-one"><span className="note-dot" /><span><b>消息已送达</b><small>刚刚 · 在线</small></span></div>
          <div className="story-note note-two"><span className="note-avatar">乙</span><span><b>今天的设计稿看了吗？</b><small>离线消息会在重连后补全</small></span></div>
        </div>
        <footer className="auth-footnote">Coco-IM · Rust inside · Electron outside</footer>
      </section>
      <section className="auth-card" aria-label="登录与注册">
        <div className="auth-tabs" role="tablist" aria-label="账号入口">
          <button type="button" role="tab" aria-selected={mode === 'login'} className={mode === 'login' ? 'active' : ''} onClick={() => switchMode('login')}>欢迎回来</button>
          <button type="button" role="tab" aria-selected={mode === 'register'} className={mode === 'register' ? 'active' : ''} onClick={() => switchMode('register')}>创建账号</button>
        </div>
        <div className="auth-heading">
          <h2>{mode === 'login' ? '回到你的会话' : '认识一下，新朋友'}</h2>
          <p>{mode === 'login' ? '输入用户名和密码，继续上次的聊天。' : '取一个好记的名字，开始第一段对话。'}</p>
        </div>
        <form onSubmit={submit} noValidate data-testid="auth-form">
          <label className="field">
            <span>用户名</span>
            <input aria-label="用户名" name="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="3–24 位字母、数字或下划线" />
          </label>
          {mode === 'register' && (
            <label className="field">
              <span>显示名</span>
              <input aria-label="显示名" name="display_name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="朋友会看到这个名字" />
            </label>
          )}
          <label className="field">
            <span>密码</span>
            <input aria-label="密码" name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="至少 8 位，最多 72 字节" />
          </label>
          <button type="button" className="server-toggle" aria-expanded={showServer} onClick={() => setShowServer((v) => !v)}>
            <span className={`tiny-dot ${normalizeUrlSafe(serverUrl) ? '' : 'offline'}`} />
            服务器地址 <span className="chevron">{showServer ? '收起' : '设置'}</span>
          </button>
          {showServer && (
            <label className="field field-server">
              <span>服务端地址</span>
              <input aria-label="服务器地址" name="server_url" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} placeholder="http://127.0.0.1:28080" spellCheck={false} />
              <small>留空的局域网设备可填写部署服务器的地址，例如 http://192.168.0.107:28080</small>
            </label>
          )}
          {error && <div className="form-error" role="alert">{error}</div>}
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? <><span className="spinner" aria-hidden="true" />请稍候…</> : mode === 'login' ? '进入 Coco-IM' : '创建并进入'}
          </button>
        </form>
        <p className="auth-fineprint">密码只以 Argon2 哈希保存在服务端，我们不知道你的明文密码。</p>
      </section>
    </main>
  );
}

function normalizeUrlSafe(input: string): boolean {
  try { normalizeServerUrl(input); return true; } catch { return false; }
}
