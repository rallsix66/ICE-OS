'use client';

import { useState, type FormEvent } from 'react';
import { createClient } from '@/lib/auth-client';
import { safeDashboardRedirect } from '@/lib/dashboard-home';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Package } from 'lucide-react';
import { AppearanceMenu } from '@/ui/ice-v4/appearance-menu';

const LOGIN_TIMEOUT_MS = 15_000;

export function LoginForm({ numberedLogin = false }: { numberedLogin?: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const account = String(form.get('phone') ?? '');
    const phone = numberedLogin && /^[1-5]$/.test(account) ? '1990000000' + account : account;
    const password = String(form.get('password') ?? '');
    setError(null);
    setLoading(true);
    try {
      const status = await createClient().auth.signInWithPhone(phone, password, AbortSignal.timeout(LOGIN_TIMEOUT_MS));
      if (status === 200) {
        const requested = safeDashboardRedirect(new URLSearchParams(window.location.search).get('redirect'));
        window.location.replace(requested ?? '/dashboard');
        return;
      }
      setError(status === 400 || status === 401
        ? (numberedLogin ? '账号或密码不正确。' : '手机号或密码不正确。')
        : status === 429 ? '登录请求过于频繁，请稍后重试。' : '登录失败，请稍后重试。');
    } catch (error) {
      setError(error instanceof DOMException && error.name === 'TimeoutError'
        ? '登录请求超时，请检查网络后重试。'
        : '登录失败，请稍后重试。');
    }
    setLoading(false);
  }

  return (
    <main className="relative grid min-h-screen place-items-center bg-muted px-6">
      <div className="absolute right-4 top-4 text-muted-foreground">
        <AppearanceMenu location="header" />
      </div>
      <section className="w-full max-w-sm rounded-xl border bg-card p-6 text-card-foreground shadow-sm">
        <div className="mb-6 flex items-center gap-3">
          <span className="grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground">
            <Package size={20} aria-hidden="true" />
          </span>
          <h1 className="text-lg font-semibold">ICEOS {numberedLogin ? '本地验收登录' : '手机号登录'}</h1>
        </div>
        <form className="grid gap-4" onSubmit={signIn}>
          {numberedLogin && <p className="text-sm">1 管理员 · 2 运营 · 3 采购 · 4 仓库 · 5 财务</p>}
          <label className="grid gap-1.5 text-sm font-medium">
            <span className="required-label">{numberedLogin ? '验收序号或手机号' : '手机号'}</span>
            <Input name="phone" type="tel" autoComplete="username" pattern={numberedLogin ? '[1-5]|1[3-9][0-9]{9}' : '1[3-9][0-9]{9}'} required />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            <span className="required-label">密码</span>
            <Input name="password" type="password" autoComplete="current-password" required />
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" disabled={loading}>{loading ? '正在登录…' : '登录 ICEOS'}</Button>
        </form>
      </section>
    </main>
  );
}
