import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const loginForm = fs.readFileSync(path.resolve(process.cwd(), 'src/app/auth/login/login-form.tsx'), 'utf-8');
const authClient = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/auth-client.ts'), 'utf-8');

describe('登录页', () => {
  it('只提供飞书登录，未配置时提示联系管理员', () => {
    expect(loginForm).toContain('飞书登录');
    expect(loginForm).toContain('飞书登录尚未配置，请联系管理员。');
    expect(loginForm).not.toMatch(/<Input|type="password"|signInWithPassword/);
  });

  it('为飞书登录请求设置可取消的 15 秒超时', () => {
    expect(loginForm).toContain('const LOGIN_TIMEOUT_MS = 15_000');
    expect(loginForm).toContain('signInWithFeishu(AbortSignal.timeout(LOGIN_TIMEOUT_MS))');
    expect(authClient).toMatch(/signInWithFeishu\(signal: AbortSignal\)[\s\S]*?signal,/);
  });

  it('请求失败时提示原因并恢复按钮', () => {
    const catchBlock = loginForm.match(/catch \(loginError\) \{[\s\S]*?\n    \}/)?.[0];
    expect(catchBlock).toContain('登录请求超时，请检查网络后重试。');
    expect(catchBlock).toContain('无法打开飞书登录，请稍后重试。');
    expect(catchBlock).toContain('setLoading(false)');
    expect(catchBlock).not.toContain('loginError.message');
  });
});
