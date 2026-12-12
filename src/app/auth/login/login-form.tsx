'use client';

import { useState, type FormEvent } from 'react';
import { createClient } from '@/lib/auth-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Package } from 'lucide-react';
import { AppearanceMenu } from '@/ui/ice-v4/appearance-menu';

const LOGIN_TIMEOUT_MS = 15_000;

export function LoginForm() {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const phone = String(form.get('phone') ?? '');
    const password = String(form.get('password') ?? '');
    setError(null);
    setLoading(true);
    try {
      const status = await createClient().auth.signInWithPhone(phone, password, AbortSignal.timeout(LOGIN_TIMEOUT_MS));
      if (status === 200) {
        window.location.replace('/auth/login');
        return;
      }
      setError(status === 400 || status === 401
        ? '手机号或密码不正确。'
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
          <h1 className="text-lg font-semibold">ICEOS 手机号登录</h1>
        </div>
        <form className="grid gap-4" onSubmit={signIn}>
          <label className="grid gap-1.5 text-sm font-medium">
            手机号
            <Input name="phone" type="tel" autoComplete="username" pattern="1[3-9][0-9]{9}" required />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            密码
            <Input name="password" type="password" autoComplete="current-password" required />
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" disabled={loading}>{loading ? '正在登录…' : '登录 ICEOS'}</Button>
        </form>
      </section>
    </main>
  );
}
