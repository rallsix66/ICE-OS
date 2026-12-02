import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readShipmentSource, shipmentSourceConfig } from './source-core';

const productRunner = fileURLToPath(import.meta.url);
const shipmentRunner = process.execPath;

afterEach(() => vi.unstubAllEnvs());

describe('shipment source CLI configuration', () => {
  it('uses the configured Web product runner when no shipment override is set', () => {
    vi.stubEnv('PRODUCT_SOURCE_LARK_CLI_RUNNER', ` ${productRunner} `);
    vi.stubEnv('SHIPMENT_LARK_CLI_RUNNER', undefined);

    expect(shipmentSourceConfig()).toMatchObject({ configured: true, runnerPath: productRunner });
  });

  it('preserves a dedicated shipment runner as the first choice', () => {
    vi.stubEnv('PRODUCT_SOURCE_LARK_CLI_RUNNER', productRunner);
    vi.stubEnv('SHIPMENT_LARK_CLI_RUNNER', shipmentRunner);

    expect(shipmentSourceConfig()).toMatchObject({ configured: true, runnerPath: shipmentRunner });
  });

  it('reports a missing dedicated runner instead of silently switching tools', async () => {
    vi.stubEnv('PRODUCT_SOURCE_LARK_CLI_RUNNER', productRunner);
    vi.stubEnv('SHIPMENT_LARK_CLI_RUNNER', `${shipmentRunner}.missing`);

    expect(shipmentSourceConfig()).toMatchObject({ configured: false, runnerPath: null });
    await expect(readShipmentSource()).rejects.toMatchObject({
      code: 'SOURCE_CLI_MISSING',
      detail: '配置的飞书读取工具文件不存在',
    });
  });
});
