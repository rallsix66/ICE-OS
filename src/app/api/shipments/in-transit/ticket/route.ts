import { getMyInventoryAccess } from '@/features/access/server/reads';
import { classifyShipmentReadFailure, isUuid, shortShipmentFailure } from '@/features/shipment/model';
import { getShipmentDetail } from '@/features/shipment/server/reads';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const ticket = new URL(request.url).searchParams.get('ticket')?.trim();
  if (!ticket || !isUuid(ticket)) {
    return Response.json({ error: '货票编号无效' }, { status: 400, headers });
  }

  try {
    const access = await getMyInventoryAccess();
    if (!access?.isAdmin && !access?.canViewShipment) {
      return Response.json({ error: '当前账号无权查看该货票' }, { status: 403, headers });
    }
    const detail = await getShipmentDetail(ticket, {
      member: !access.isAdmin,
      withValue: access.canViewShipmentValue,
    });
    return Response.json({ detail }, { headers });
  } catch (error) {
    const status = classifyShipmentReadFailure(error) === 'forbidden' ? 403 : 503;
    return Response.json({ error: shortShipmentFailure(error) }, { status, headers });
  }
}
