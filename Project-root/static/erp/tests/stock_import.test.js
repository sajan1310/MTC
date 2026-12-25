/**
 * Stock -> Import from Excel: every row is stored, or named with the reason
 * it isn't, before anything is stored.
 *
 * A sheet without a Size column used to count for a size called GENERAL, so
 * the item itself kept its old figure and a second one appeared beside it.
 * Rows reading "60 pcs" or "-" were passed over without a word, a cell with
 * only a space set the item's stock to 0, and "Minimum Stock" was read as the
 * quantity when it stood before the "Quantity" column.
 */

'use strict';

const { mountDesktop, resetDesktop, flush } = require('./helpers/desktop_forms');

const XLSX = require('../vendor/xlsx-0.18.5.full.min.js');

let asked;
let agree;

beforeAll(() => {
  mountDesktop();
  global.XLSX = window.XLSX = XLSX;
});

beforeEach(() => {
  resetDesktop({ success: true, message: 'Stock import completed.' });
  asked = [];
  agree = true;
  App.Utils.confirmAction = (message, proceed) => {
    asked.push(message);
    if (agree) proceed();
  };
  App.State.globalStock = [{ name: 'Spoke', size: '' }, { name: 'Rim', size: '26' }, { name: 'Chain', size: 'GENERAL' }];
  App.Stock.loadData = jest.fn(async () => {});
});

const toasts = () => App.Utils.showToast.mock.calls;
const sent = () => Api.mutate.mock.calls.filter(([m]) => m === 'importStockData').map(([, items]) => items);

// The real dialog, reading a real file.
async function upload(content, name = 'stock.csv') {
  const input = document.getElementById('stockFileInput');
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([content], name)] });
  const before = toasts().length + asked.length;
  App.Stock.handleImport({ preventDefault() {} });
  for (let i = 0; i < 200 && toasts().length + asked.length === before; i += 1) {
    await new Promise(r => setTimeout(r, 5));
  }
  await flush();
}

test('a sheet without a Size column is refused, and says what to add', async () => {
  await upload('Item Name,Quantity\nSpoke,80\n');

  expect(sent()).toEqual([]);
  expect(toasts()).toEqual([[expect.stringContaining('Could not find column for "Size"'), true]]);
});

test('rows that cannot be read are listed before anything is stored', async () => {
  agree = false;
  await upload('Item Name,Size,Quantity\nSpoke,,60 pcs\nBell,,-\nRim,24,\nRim,26,95\n,,12\nTube,, \nNut,,-4\n\n');

  expect(sent()).toEqual([]);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain('6 of 7 rows will be left out');
  expect(asked[0]).toContain('Row 2: Spoke: "60 pcs" is not a quantity');
  expect(asked[0]).toContain('Row 3: Bell: "-" is not a quantity');
  expect(asked[0]).toContain('Row 4: Rim [24] has no quantity');
  expect(asked[0]).toContain('Row 6: no item name (quantity 12)');
  expect(asked[0]).toContain('Row 7: Tube has no quantity');
  expect(asked[0]).toContain('Row 8: Nut: "-4" is not a quantity');
  expect(asked[0]).toContain('Import the other 1?');
});

test('the readable rows go in once the operator agrees', async () => {
  await upload('Item Name,Size,Quantity\nSpoke,,60 pcs\nRim,26,95\n');

  expect(sent()).toEqual([[{ name: 'Rim', size: '26', initialStock: 95 }]]);
  expect(toasts().at(-1)).toEqual(['Stock import completed. Rows left out: 1.', false]);
});

test('a sheet that reads in full is stored without a question', async () => {
  await upload('Item Name,Size,Quantity\nSpoke,,0\nRim,26,"1,20,000.5"\n');

  expect(asked).toEqual([]);
  expect(sent()).toEqual([[
    { name: 'Spoke', size: '', initialStock: 0 }, { name: 'Rim', size: '26', initialStock: 120000.5 }
  ]]);
});

test('"Minimum Stock" is never the quantity', async () => {
  await upload('Item Name,Size,Minimum Stock,Quantity\nRim,26,20,95\n');
  await upload('Item Name,Size,Minimum Stock\nRim,26,20\n');

  expect(sent()).toEqual([[{ name: 'Rim', size: '26', initialStock: 95 }]]);
  expect(toasts().at(-1)).toEqual([expect.stringContaining('Could not find column for "Quantity"'), true]);
});

test('two columns that could both be the quantity are refused', async () => {
  await upload('Item Name,Size,Opening Stock,Current Stock\nRim,26,20,95\n');

  expect(sent()).toEqual([]);
  expect(toasts().at(-1)[0]).toContain('"Opening Stock", "Current Stock"');
});

test('GENERAL means no size, unless the item has a size of that name', async () => {
  await upload('Item Name,Size,Quantity\nSpoke,GENERAL,80\nChain,General,7\n');

  expect(sent()).toEqual([[
    { name: 'Spoke', size: '', initialStock: 80 }, { name: 'Chain', size: 'General', initialStock: 7 }
  ]]);
});

test('an item listed twice counts once, and says which row was left out', async () => {
  await upload('Item Name,Size,Quantity\nRim,26,20\nrim,26,95\n');

  expect(asked[0]).toContain('Row 2: rim [26] is in row 3 again, and that figure counts');
  expect(sent()).toEqual([[{ name: 'rim', size: '26', initialStock: 95 }]]);
});

test('an Excel file is read the same way, by its own row numbers', async () => {
  const sheet = XLSX.utils.aoa_to_sheet([['Item Name', 'Size', 'Quantity'], ['Rim', 26, 95], ['Spoke', null, 'none']],
    { origin: 'A3' });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Stock');
  await upload(new window.Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' })), 'stock.xlsx');

  expect(asked[0]).toContain('Row 5: Spoke: "none" is not a quantity');
  expect(sent()).toEqual([[{ name: 'Rim', size: '26', initialStock: 95 }]]);
});

test('what the server refuses stays open to be put right', async () => {
  const { hide } = resetDesktop({ success: false, message: 'Not today.' });
  await upload('Item Name,Size,Quantity\nRim,26,95\n');

  expect(toasts().at(-1)).toEqual(['Not today.', true]);
  expect(hide).not.toHaveBeenCalledWith('importStockModal');
  expect(document.getElementById('stockImportSubmitBtn').disabled).toBe(false);
});
