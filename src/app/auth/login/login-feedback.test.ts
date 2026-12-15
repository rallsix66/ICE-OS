import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { phoneNumber } from 'better-auth/plugins/phone-number';
import { beforeAll, describe, expect, it } from 'vitest';

import { phonePasswordOptions } from '@/lib/phone-number';

const auth = betterAuth({
  baseURL: 'http://localhost:3000',
  secret: 'iceos-test-only-phone-password-auth-secret',
  database: memoryAdapter({ user: [], account: [], session: [], verification: [] }),
  emailAndPassword: { enabled: true },
  plugins: [phoneNumber(phonePasswordOptions)],
  rateLimit: { enabled: false },
});

const accounts = [
  ['管理员', '13800000001'],
  ['明新', '13800000002'],
  ['大胡', '13800000003'],
  ['财务', '13800000004'],
  ['广州昕兰仓', '13800000005'],
];
const password = 'UnitTest-Phone-Password';

beforeAll(async () => {
  const { adapter } = await auth.$context;
  for (const [name, phone] of accounts) {
    const { user } = await auth.api.signUpEmail({ body: { name, email: phone + '@example.test', password } });
    await adapter.update({
      model: 'user',
      where: [{ field: 'id', value: user.id }],
      update: { phoneNumber: phone },
    });
  }
});

describe('手机号登录', () => {
  it.each(accounts)('%s 使用手机号和既有密码建立会话', async (_name, phone) => {
    const response = await auth.api.signInPhoneNumber({
      body: { phoneNumber: phone, password }, asResponse: true,
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.name).toBe(_name);
  });

  it('拒绝无效手机号和错误密码', async () => {
    for (const [phone, secret] of [['12345678901', password], ['13800000001', 'IncorrectPassword']]) {
      const response = await auth.api.signInPhoneNumber({
        body: { phoneNumber: phone, password: secret }, asResponse: true,
      });
      expect(response.ok).toBe(false);
      expect(response.headers.has('set-cookie')).toBe(false);
    }
  });
});
