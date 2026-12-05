'use client';

import { useState } from 'react';
import { createClient } from '@/lib/auth-client';
import { Button } from '@/components/ui/button';
import { Package } from 'lucide-react';
import { AppearanceMenu } from '@/ui/ice-v4/appearance-menu';

const LOGIN_TIMEOUT_MS = 15_000;

export function LoginForm({ feishuEnabled, feishuFailed }: { feishuEnabled: boolean; feishuFailed: boolean }) {
  const [error, setError] = useState<string | null>(
    feishuFailed ? '飞书登录未完成，请确认使用公司飞书账号后重试。' : null,
  );
  const [loading, setLoading] = useState(false);

  async function handleFeishuLogin() {
    setError(null);
    setLoading(true);
    try {
      const url = await createClient().auth.signInWithFeishu(AbortSignal.timeout(LOGIN_TIMEOUT_MS));
      window.location.assign(url);
    } catch (loginError) {
      setError(
        loginError instanceof DOMException && loginError.name === 'TimeoutError'
          ? '登录请求超时，请检查网络后重试。'
          : '无法打开飞书登录，请稍后重试。',
      );
      setLoading(false);
    }
  }

  return (
    <div className="relative min-h-screen flex items-center justify-center bg-gray-50 dark:bg-background">
      <div className="absolute right-4 top-4 text-muted-foreground">
        <AppearanceMenu location="header" />
      </div>
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-gray-900 text-white dark:bg-primary dark:text-primary-foreground mb-4">
            <Package className="w-6 h-6" />
          </div>
          <h1 className="text-xl font-semibold text-gray-900 dark:text-foreground">库存看板系统</h1>
          <p className="text-sm text-gray-500 dark:text-muted-foreground mt-1">登录以继续</p>
        </div>

        <div className="bg-white dark:bg-card rounded-lg border border-gray-200 dark:border-border p-6 space-y-4">
          {error && (
            <div role="alert" className="text-sm text-red-600 bg-red-50 border border-red-100 dark:bg-[var(--ice-ui-danger-soft)] dark:border-transparent dark:text-destructive rounded-md px-3 py-2">
              {error}
            </div>
          )}

          {feishuEnabled ? (
            <Button type="button" className="w-full" disabled={loading} onClick={handleFeishuLogin}>
              {loading ? '正在打开飞书…' : '飞书登录'}
            </Button>
          ) : (
            <p className="text-sm text-gray-600 dark:text-muted-foreground">飞书登录尚未配置，请联系管理员。</p>
          )}
        </div>
      </div>
    </div>
  );
}
