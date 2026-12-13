"""Parse an administrator-uploaded BigSeller workbook with the regular inventory parser."""
import json
import sys
from datetime import datetime, timezone
from xml.etree import ElementTree

from openpyxl.utils.exceptions import InvalidFileException
from zipfile import BadZipFile, ZipFile

from parser import ParseError, parse_export_file
from publisher import build_publish_rows


def parse_upload(file_path, warehouses):
    result = parse_export_file(file_path, warehouse_discovery=warehouses)
    if result['fileValidation']['blocked']:
        return {'error': result['fileValidation']['reason']}

    included = {warehouse['externalId'] for warehouse in warehouses if warehouse['included']}
    grouped = {}
    for row in result['rows']:
        if row['warehouseExternalId'] not in included:
            continue
        if row['parseStatus'] != 'ok':
            return {'error': f"第 {row['excelRow']} 行：{row['reason'] or '库存行格式无效'}"}
        grouped.setdefault(row['warehouseExternalId'], []).append(row)
    if not grouped:
        return {'error': '表格没有已确认且参与同步的仓库。'}

    with ZipFile(file_path) as workbook:
        if 'docProps/core.xml' not in workbook.namelist():
            return {'error': '文件缺少生成时间，请上传 BigSeller 原始导出表。'}
        properties = ElementTree.fromstring(workbook.read('docProps/core.xml'))
    created = properties.findtext('{http://purl.org/dc/terms/}created')
    try:
        observed = datetime.fromisoformat((created or '').replace('Z', '+00:00'))
    except ValueError:
        return {'error': '文件缺少有效的生成时间，请上传 BigSeller 原始导出表。'}
    if observed.tzinfo is None:
        return {'error': '文件生成时间没有时区，请上传 BigSeller 原始导出表。'}
    return {
        'observedAt': observed.astimezone(timezone.utc).isoformat(),
        'payload': {
            'file': {**result['file'], 'parserVersion': result['parserVersion']},
            'fileValidation': result['fileValidation'],
            'rows': result['rows'],
        },
        'warehouses': [
            {'externalId': warehouse_id, 'rows': build_publish_rows(rows)}
            for warehouse_id, rows in grouped.items()
        ],
    }


if __name__ == '__main__':
    try:
        response = parse_upload(sys.argv[1], json.loads(sys.argv[2]))
    except ParseError as error:
        response = {'error': error.detail}
    except (BadZipFile, InvalidFileException, ElementTree.ParseError):
        response = {'error': '无法读取 Excel 文件。请上传 BigSeller 导出的 .xlsx 工作簿。'}
    print(json.dumps(response, ensure_ascii=False))
