const spreadsheetToken = 'A7KlsLNTzhMBOKtXlhScmPpCn1e';
const sheetId = 'dISDJF';
const spreadsheetUrl = `https://ygr1tb7cyf.feishu.cn/sheets/${spreadsheetToken}`;

export const FEISHU_PRODUCT_SOURCE = {
  spreadsheetToken,
  sheetId,
  sheetName: '商品库',
  spreadsheetUrl,
  documentKey: `sheets:${spreadsheetToken}`,
  url: `${spreadsheetUrl}?from=from_copylink&sheet=${sheetId}`,
} as const;
