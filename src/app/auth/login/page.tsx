import { loadP002Config } from '@/lib/independent-platform/p0-02-config';

import { LoginForm } from './login-form';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ feishu?: string | string[] }> }) {
  const { feishu } = await searchParams;
  const feishuEnabled = Boolean(loadP002Config()?.feishu);
  return <LoginForm feishuEnabled={feishuEnabled} feishuFailed={feishuEnabled && feishu === 'failed'} />;
}
