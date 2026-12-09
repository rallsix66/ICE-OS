import { z } from 'zod';

export const inventoryQueryPage = z.int().positive().max(2_147_483_647);
export const inventoryQueryIceCode = z.string().trim().min(1).max(50).optional();
