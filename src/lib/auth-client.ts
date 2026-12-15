'use client';

// Better Auth 浏览器端认证客户端 —— 仅使用本地 PostgreSQL 上的 Better Auth。
// 旧 Supabase 登录回退已移除；认证统一走 /api/auth/*。

type AuthError = { message: string };

export function createClient() {
  return {
    auth: {
      async signInWithPhone(phoneNumber: string, password: string, signal: AbortSignal) {
        const response = await fetch('/api/auth/sign-in/phone-number', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          signal,
          body: JSON.stringify({ phoneNumber, password }),
        });
        return response.status;
      },
      async signOut() {
        // Better Auth 的 sign-out 需要 JSON 请求体，空 POST 会返回 415。
        const response = await fetch('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          cache: 'no-store',
          body: '{}',
        });
        if (!response.ok) return { error: { message: '退出登录失败' } as AuthError };
        return { error: null };
      },
    },
  };
}
