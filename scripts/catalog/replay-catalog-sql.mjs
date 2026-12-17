export async function catalogSqlForReplay(client, relative, source) {
  let sql = source.replace(/\r\n/g, '\n');
  if (relative === 'db/catalog/069_phone_auth_and_scm_roles.sql') {
    // 082 supersedes the role constraints while 069 still restores compatibility functions.
    const { rows: [permissionsV3] } = await client.query(
      "SELECT to_regprocedure('catalog.has_permission(text)') IS NOT NULL AS installed",
    );
    if (permissionsV3.installed) {
      sql = sql.replace(/^ALTER TABLE catalog\.access_role (?:DROP CONSTRAINT IF EXISTS|ADD CONSTRAINT) access_role_(?:preset_key_check|domestic_warehouse_menus)\b[^;]*;\n/gm, '');
    }
  }
  if (relative === 'db/catalog/077_domestic_dispatch_waybill_and_options.sql') {
    sql = sql.replace('CREATE TABLE catalog.scm_dispatch_route_option', 'CREATE TABLE IF NOT EXISTS catalog.scm_dispatch_route_option');
    sql = sql.replace(/^CREATE FUNCTION catalog\.(read_dispatch_route_options|set_dispatch_route_option)\(/gm, 'CREATE OR REPLACE FUNCTION catalog.$1(');
  }
  if (relative === 'db/catalog/078_domestic_dispatch_shipment_link.sql') {
    sql = sql.replace('CREATE FUNCTION catalog.read_shipment_dispatch_order(', 'CREATE OR REPLACE FUNCTION catalog.read_shipment_dispatch_order(');
  }
  if (relative === 'db/catalog/079_domestic_shipment_details.sql') {
    sql = sql.replace('CREATE FUNCTION catalog.save_domestic_shipment_details(', 'CREATE OR REPLACE FUNCTION catalog.save_domestic_shipment_details(');
  }
  return sql;
}
