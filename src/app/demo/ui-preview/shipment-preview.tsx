'use client';

import { ShipmentValueView } from '@/features/shipment/components/shipment-value-view';
import styles from '@/features/shipment/components/shipment.module.css';

const markets = ['泰国', '越南', '菲律宾'].map((market, index) => ({
  market, unknownMarket: false, ticketCount: 1, itemCount: 1, totalValueCny: String(1000 * (index + 1)),
  pricedItemCount: 1, excludedItemCount: 0, unboundItemCount: 0, quantityPendingCount: 0,
  reviewPendingCount: 0, priceMissingItemCount: 0,
}));

export function ShipmentPreview() {
  return (
    <div data-ledger="" className={styles.page}>
      <ShipmentValueView query={{ market: 'all' }} error={null} summary={null} suggestions={null}
        onOpenTicket={() => {}} overview={{ markets, totalValueCny: '6000', latestReadAt: null, snapshotId: null,
          ticketCount: 3, marketCount: 3, itemCount: 3, pricedItemCount: 3, excludedItemCount: 0 }}
        details={markets.map(row => ({ ...row, excludedItems: [], products: [{
          ...row, productId: 'WM0094', iceCode: 'WM0094', nameCn: '海茴香焕肤水', specificationText: '200ml',
          unitText: '件', unitCost: { state: 'priced', amountCny: '2', label: '¥2', reason: null },
          remainingQuantity: Number(row.totalValueCny) / 2, valueCny: row.totalValueCny, unpricedItemCount: 0,
        }] }))} />
    </div>
  );
}
