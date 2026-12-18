import { LoginForm } from './login-form';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export default function LoginPage() {
  const numberedLogin = process.env.NODE_ENV === 'development'
    && process.env.ICE_ACCEPTANCE_RUN === process.env.P0_02_RUN_ID
    && !!process.env.ICE_ACCEPTANCE_RUN
    && process.env.P0_02_EXPECTED_HOST === '127.0.0.1';
  return <LoginForm numberedLogin={numberedLogin} />;
}
