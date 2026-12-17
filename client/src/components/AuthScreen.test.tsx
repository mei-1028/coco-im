import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuthScreen } from './AuthScreen';
import { ApiError } from '../lib/api';
import type { AuthResult } from '../types';

const result: AuthResult = {
  token: 'jwt-token', expires_at: new Date(Date.now() + 60000).toISOString(),
  user: { id: 'u1', username: 'alice', display_name: '小艾', created_at: new Date().toISOString() },
};

describe('AuthScreen', () => {
  it('validates fields locally and does not call the network for invalid input', async () => {
    const user = userEvent.setup();
    const authenticate = vi.fn();
    render(<AuthScreen initialServerUrl="http://127.0.0.1:28080" authenticate={authenticate} onAuthenticated={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '进入 Coco-IM' }));
    expect(screen.getByRole('alert')).toHaveTextContent('用户名需为 3–24 位');
    await user.type(screen.getByLabelText('用户名'), 'alice');
    await user.type(screen.getByLabelText('密码'), 'short');
    await user.click(screen.getByRole('button', { name: '进入 Coco-IM' }));
    expect(screen.getByRole('alert')).toHaveTextContent('8–72');
    expect(authenticate).not.toHaveBeenCalled();
  });
  it('logs in with normalized server URL and forwards the authenticated session', async () => {
    const user = userEvent.setup();
    const authenticate = vi.fn().mockResolvedValue(result);
    const onAuthenticated = vi.fn();
    render(<AuthScreen initialServerUrl="http://127.0.0.1:28080/" authenticate={authenticate} onAuthenticated={onAuthenticated} />);
    await user.type(screen.getByLabelText('用户名'), 'alice');
    await user.type(screen.getByLabelText('密码'), 'correct-horse-1');
    await user.click(screen.getByRole('button', { name: '进入 Coco-IM' }));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith('http://127.0.0.1:28080', result));
    expect(authenticate).toHaveBeenCalledWith('http://127.0.0.1:28080', 'login', { username: 'alice', password: 'correct-horse-1' });
  });
  it('registers with a display name and can edit the server address', async () => {
    const user = userEvent.setup();
    const authenticate = vi.fn().mockResolvedValue(result);
    render(<AuthScreen initialServerUrl="http://127.0.0.1:28080" authenticate={authenticate} onAuthenticated={vi.fn()} />);
    await user.click(screen.getByRole('tab', { name: '创建账号' }));
    await user.type(screen.getByLabelText('用户名'), 'alice');
    await user.type(screen.getByLabelText('显示名'), ' 小艾 ');
    await user.type(screen.getByLabelText('密码'), 'correct-horse-1');
    await user.click(screen.getByRole('button', { name: /服务器地址/ }));
    const server = screen.getByLabelText('服务器地址');
    await user.clear(server);
    await user.type(server, 'http://192.168.0.107:28080/');
    await user.click(screen.getByRole('button', { name: '创建并进入' }));
    await waitFor(() => expect(authenticate).toHaveBeenCalledWith('http://192.168.0.107:28080', 'register', { username: 'alice', display_name: '小艾', password: 'correct-horse-1' }));
  });
  it('shows the server error without navigating away', async () => {
    const user = userEvent.setup();
    const authenticate = vi.fn().mockRejectedValue(new ApiError(401, 'INVALID_CREDENTIALS', '用户名或密码错误'));
    const onAuthenticated = vi.fn();
    render(<AuthScreen initialServerUrl="http://127.0.0.1:28080" authenticate={authenticate} onAuthenticated={onAuthenticated} />);
    await user.type(screen.getByLabelText('用户名'), 'alice');
    await user.type(screen.getByLabelText('密码'), 'wrong-password');
    await user.click(screen.getByRole('button', { name: '进入 Coco-IM' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('用户名或密码错误');
    expect(onAuthenticated).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '进入 Coco-IM' })).toBeEnabled();
  });
});
