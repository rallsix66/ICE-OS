import { z } from 'zod';

import type { PhoneNumberOptions } from 'better-auth/plugins/phone-number';

export const mainlandPhone = z.string().regex(/^1[3-9][0-9]{9}$/, '请输入 11 位中国大陆手机号。');

export const phonePasswordOptions = {
  phoneNumberValidator: (phone) => mainlandPhone.safeParse(phone).success,
  schema: { user: { fields: { phoneNumber: 'phone' } } },
  sendOTP: () => { throw new Error('短信验证未启用'); },
} satisfies PhoneNumberOptions;
