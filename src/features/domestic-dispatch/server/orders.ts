import { z } from 'zod';

export const attachmentKind = z.enum(['head_mark','overseas_mark','product_label','extra_mark','delivery_slip','outbound_doc']);
export type AttachmentKind = z.infer<typeof attachmentKind>;

const text = z.string().trim().max(1000);
const required = text.min(1);
const quantity = z.number().int().min(0).max(2147483647);
const line = z.object({
  id: z.uuid(), line_no: quantity, product_item_id: z.uuid(),
  boxes: quantity.min(1), pack: quantity.min(1), label: text, note: text, actual_override: quantity.nullable().optional(),
}).refine((item) => item.boxes * item.pack <= 2147483647);

const hold = {
  hold_status: z.enum(['normal', 'abnormal']),
  hold_reason: text.nullable(),
};
const ticketFields = { contract_no: text.optional(), logistics_no: text.optional() };
const ticket = {
  route_id: z.uuid().nullable(), plan_date: z.iso.date(),
  urgency: z.enum(['正常', '加急', '可延后']), cargo: required, address: text,
  overseas_warehouse: required.nullable().optional(),
  head_mark_text: text.nullable(), overseas_mark_text: text.nullable(),
  product_label_note: text.nullable(), extra_mark_note: text.nullable(),
  items: z.array(line).min(1),
};

const dispatch = {
  plate_no: text, pallets: quantity.nullable(), purchase_inbound_no: text,
  logistics_no: text,
  items: z.array(z.object({ id: z.uuid(), actual_override: quantity.nullable() })),
};

export const outboundImageExtensions = /\.(jpe?g|png|webp|gif)$/i;
export const outboundFilter = z.enum(['all', 'pending', 'done']);
export type OutboundFilter = z.infer<typeof outboundFilter>;
const registration = { outbound_reg_status: z.enum(['pending', 'done']), outbound_reg_no: text };

const order = { id: z.uuid() };
export const dispatchInput = z.union([
  z.object({ intent: z.literal('create'), ...ticket, ...ticketFields, ...z.object(hold).partial().shape, route_id: z.uuid(), warehouse_code: z.string().trim().min(1).max(40).default('xinlan') }),
  z.object({ intent: z.enum(['save','send']), ...order, ...ticket, ...ticketFields, ...z.object(hold).partial().shape,
    plate_no: text.optional(), pallets: quantity.nullable().optional(), purchase_inbound_no: text.optional() }),
  z.strictObject({ intent: z.literal('save'), ...order, ...dispatch }),
  z.object({ intent: z.literal('outbound_register'), ...order, ...registration }),
  z.object({ intent: z.literal('admin_edit_archived'), ...order, ...dispatch, ...ticket, ...hold,
    contract_no: text, actual_ship_date: z.iso.date().nullable(), ...registration }),
  z.object({ intent: z.literal('toggle_hold'), ...order, ...hold }),
  z.object({ intent: z.enum(['return','ack']), ...order }),
  z.object({ intent: z.literal('restore'), ...order, version: quantity.min(1) }),
  z.object({ intent: z.literal('warehouse'), ...order, ...dispatch }),
  z.object({ intent: z.literal('archive'), ...order, ...dispatch }),
]);

export const routeInput = z.object({
  id: z.uuid().optional(), country: required, carrier: required, clearance: z.enum(['双清','正报']),
  channel: required, site: required, address: required, overseas_warehouse: text.nullable(),
  inbound_system: text.nullable(), enabled: z.boolean(), mark_rule_json: z.object({ text }),
});

export type Route = z.infer<typeof routeInput> & { id: string };
export const routeOptionInput = z.object({
  field: z.enum(['country', 'carrier', 'channel']), value: required, enabled: z.boolean(),
});
export type RouteOptionSetting = z.infer<typeof routeOptionInput>;
export type Product = {
  product_item_id: string; ice_code: string | null; name: string;
  carton_weight: number | null; carton_volume: number | null;
  specification: string | null; barcode: string | null; pack: number | null;
};
export type OrderLine = Omit<z.infer<typeof line>, 'pack' | 'boxes'> & Pick<Product, 'name' | 'ice_code' | 'carton_weight' | 'carton_volume'> & {
  pack: number | null; boxes: number | null; actual_override: number | null;
};
type DifferenceValue = string | number | null | { id: string; name: string }[];
export type Difference = { target: string; field: string; old: DifferenceValue; new: DifferenceValue };
export type Revision = { version: number; summary: string; actor: string; created_at: string; diffs_json: Difference[] };
export type Attachment = { id: string; kind: AttachmentKind; file_name: string; size_bytes: number };
export type DispatchOrder = Omit<z.infer<z.ZodObject<typeof ticket>>, 'items' | 'route_id'>
  & Omit<z.infer<z.ZodObject<typeof dispatch>>, 'items'> & {
  outbound_reg_status?: 'pending' | 'done'; outbound_reg_no?: string | null;
  contract_no?: string | null; hold_status?: 'normal' | 'abnormal'; hold_reason?: string | null;
  id: string; ticket_no: string; actual_ship_date: string | null; stage: 'pending' | 'warehouse' | 'archived';
  warehouse_code: string; country: string; carrier: string; clearance: string; channel: string; site: string;
  overseas_warehouse: string | null; inbound_system: string | null;
  current_version: number; warehouse_ack_version: number | null; synced_shipment_id: string | null;
  items: OrderLine[]; revisions: Revision[]; attachments: Attachment[];
};
export type DispatchCapabilities = { canManage: boolean; canWarehouseWork: boolean; canConfirmOutbound: boolean; canOutboundRegister?: boolean; isAdmin?: boolean };
export type DomesticDispatchWarehouse = { code: string; name: string; isActive: boolean };
export type DispatchData = { capabilities: DispatchCapabilities; domesticWarehouses: DomesticDispatchWarehouse[]; warehouse: string | null; isAdmin: boolean; overseasWarehouses: { country: string; name: string }[]; routes: Route[]; orders: DispatchOrder[]; routeOptions?: RouteOptionSetting[]; overseasWarehouseMarks?: OverseasMark[] };

export const overseasMarkInput = z.object({ country: required, overseas_warehouse: required, mark_text: text });
export type OverseasMark = z.infer<typeof overseasMarkInput>;
