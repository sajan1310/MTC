/**
 * Production > Materials List on desktop (App.MaterialsList,
 * materials-list.js), asked 2026-12-12.
 *
 * Pick a date and a contractor; the server adds up everything that
 * contractor's lots on that day need (materials_list_service, tested in
 * tests/erp/test_materials_list.py). This screen asks for the list, lays it
 * out -- the day's lots, then one table of Stock items and one of Warehouse
 * Pool items -- and prints it, saves it as a PDF or shares it.
 *
 * Mounted from the real production.html partial, with api.js, core.js,
 * print-templates.js and print.js loaded the way issue_documents.test.js
 * loads them. The page itself is PrintTemplates.materialsList, which the
 * tablet prints too; its one-page fit is tested in
 * print_templates_materials_list.test.js.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const PARTIAL = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'production.html'), 'utf8');

const PAYLOAD = '<img src=x onerror="window.__xss=1">';

function loadDesktop() {
  // eslint-disable-next-line no-eval
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.formatQty = formatQty;',
    'global.formatCurrency = formatCurrency;',
    'global.formatRate = formatRate;',
    'global.todayIso = todayIso;'
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval([
    read('core.js').replace(/^const App = /m, 'global.App = '),
    'global.safeModalShow = safeModalShow;',
    'global.safeModalHide = safeModalHide;'
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval(read('print-templates.js').replace(/^const PrintTemplates = /m, 'global.PrintTemplates = '));
  // eslint-disable-next-line no-eval
  eval(read('print.js'));
  // eslint-disable-next-line no-eval
  eval(read('materials-list.js'));
}

const LIST = {
  date: '2031-03-14',
  dateDisplay: '14/03/2031',
  contractor: 'Ramesh Kumar',
  lots: [
    { rowIdx: 1, lotNumber: 'LOT-PNT-0041', processName: 'Powder Coating', outputItemName: '20 inch Frame', qty: 60, status: 'Pending' },
    { rowIdx: 2, lotNumber: 'LOT-PNT-0042', processName: 'Powder Coating', outputItemName: '16 inch Frame', qty: 40, status: 'In Progress' }
  ],
  stock: [
    { itemName: 'Primer', size: '', color: '', narration: 'Grey', qty: 12.5, unit: 'Ltr', lots: ['LOT-PNT-0041'] },
    { itemName: PAYLOAD, size: '', color: '', narration: '', qty: 3, unit: 'Pcs', lots: ['LOT-PNT-0042'] }
  ],
  pool: [
    { itemName: 'Raw Frame', size: '20 inch', color: '', narration: '', qty: 60, unit: '', lots: ['LOT-PNT-0041'] },
    { itemName: 'Mudguard', size: '', color: '', bucket: 'Red', narration: '', qty: 40, unit: '', lots: ['LOT-PNT-0042'] }
  ],
  other: []
};

let calls;
let toasts;
let requests;

function stub(reply) {
  calls = [];
  Api.callFresh = jest.fn(async (...args) => {
    calls.push(args);
    return typeof reply === 'function' ? reply(...args) : reply;
  });
}

const preview = () => document.getElementById('materialsListPreview');
const button = id => document.getElementById(id);
// A section is a block whose first child is its heading line.
const tableAfter = heading => {
  const section = [...preview().querySelectorAll('div')].find(d => {
    const head = d.firstElementChild;
    return head && head.tagName === 'DIV' && !head.querySelector('table') &&
      head.textContent.trim().startsWith(heading);
  });
  return section ? section.querySelector('table') : null;
};
const headers = table => [...table.querySelectorAll('th')].map(th => th.textContent.trim());
const cells = table => [...table.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => td.textContent.trim()));

async function show(contractor = 'Ramesh Kumar', date = '2031-03-14') {
  await App.MaterialsList.open();
  document.getElementById('materialsListDate').value = date;
  document.getElementById('materialsListContractor').value = contractor;
  await App.MaterialsList.generate();
}

beforeEach(() => {
  jest.resetModules();
  delete window.__xss;
  // The shared print container is print.html's.
  document.body.innerHTML = `${PARTIAL}<div id="print-bulk-container"><div id="print-bulk-body"></div></div>`;
  loadDesktop();
  App.State.globalContractors = [{ contractorName: 'Ramesh Kumar' }, { contractorName: 'anil' }];
  App.State.globalProduction = [{ assignedTo: 'RAMESH KUMAR' }, { assignedTo: 'Suresh (temp)' }];
  toasts = [];
  App.Utils.showToast = (msg, isError) => toasts.push({ msg, isError: !!isError });
  requests = [];
  global.fetch = jest.fn(async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, blob: async () => new Blob(['%PDF-']) };
  });
  App.Print.saveBlob = jest.fn();
});

test('the button is on the Production Log, beside Download Work Order', () => {
  const btn = [...document.querySelectorAll('#productionLogSubTab button')].find(b => b.textContent.includes('Materials List'));
  expect(btn).toBeTruthy();
  expect(btn.getAttribute('onclick')).toBe('App.MaterialsList.open()');
  expect(btn.previousElementSibling.textContent).toContain('Download Work Order');
});

test("it opens on today's date, with every contractor once, and nothing to print yet", async () => {
  stub({ success: true, data: LIST });
  await App.MaterialsList.open();

  expect(document.getElementById('materialsListDate').value).toBe(todayIso());
  const names = [...document.querySelectorAll('#materialsListContractor option')].map(o => o.value).filter(Boolean);
  // Contractors, and a lot's own contractor who is not one; the same name in
  // another case only once.
  expect(names).toEqual(['anil', 'Ramesh Kumar', 'Suresh (temp)']);
  ['materialsListPrintBtn', 'materialsListDownloadBtn', 'materialsListShareBtn'].forEach(id => {
    expect(button(id).disabled).toBe(true);
  });
  expect(calls).toEqual([]);
});

test('Show List asks the server for that day and contractor, and lays out the lots and both kinds of item', async () => {
  stub({ success: true, data: LIST });
  await show();

  expect(calls).toEqual([['getMaterialsList', '2031-03-14', 'Ramesh Kumar']]);
  const text = preview().textContent;
  expect(text).toContain('Materials List');
  expect(text).toContain('14/03/2031');
  expect(text).toContain('Ramesh kumar');
  // One header band, as the Production Sheet's: no address, and no
  // separate Date / Contractor / Lots row under it.
  expect(text).not.toContain('LUDHIANA');
  expect(text).not.toContain('Contractor');
  expect(text).toMatch(/Lots\s*2/);

  const lots = preview().querySelector('table');
  expect(cells(lots).map(r => r[0])).toEqual(['LOT-PNT-0041', 'LOT-PNT-0042']);

  // Columns nobody fills are left out: no Stock line has a size. The last
  // column is the box the checker ticks.
  const stock = tableAfter('Stock Items');
  expect(headers(stock)).toEqual(['#', 'Item', 'Specification', 'Qty', 'Unit', '✓']);
  expect(cells(stock)[0]).toEqual(['1', 'Primer', 'Grey', '12.5', 'Ltr', '']);
  const pool = tableAfter('Warehouse Pool Items');
  expect(headers(pool)).toEqual(['#', 'Item', 'Size', 'Colour', 'Qty', '✓']);
  expect(cells(pool)).toEqual([['1', 'Raw Frame', '20 inch', '', '60', ''], ['2', 'Mudguard', '', 'Red', '40', '']]);
  expect(text).not.toContain('Other Items');

  // Names are text, never markup.
  expect(preview().querySelector('img')).toBeNull();
  expect(window.__xss).toBeUndefined();

  ['materialsListPrintBtn', 'materialsListDownloadBtn', 'materialsListShareBtn'].forEach(id => {
    expect(button(id).disabled).toBe(false);
  });
});

test('rows nobody knows are listed under Other Items, and an empty kind says None', async () => {
  stub({ success: true, data: { ...LIST, pool: [], other: [{ itemName: 'Sticker', size: '', color: '', narration: '', qty: 2, unit: '' }] } });
  await show();

  expect(tableAfter('Warehouse Pool Items')).toBeNull();
  expect(preview().textContent).toMatch(/Warehouse Pool Items\s*\(0\)\s*none/);
  // No line has a unit, so there is no Unit column.
  expect(cells(tableAfter('Other Items'))).toEqual([['1', 'Sticker', '2', '']]);
  expect(preview().textContent).toContain('neither in Items Master nor in the Warehouse Pool');
});

test('a day with no lots says so, and offers nothing to print', async () => {
  stub({ success: true, data: { ...LIST, lots: [], stock: [], pool: [] } });
  await show();

  expect(preview().textContent).toContain('No production lots for Ramesh kumar on 14/03/2031');
  expect(button('materialsListPrintBtn').disabled).toBe(true);
});

test('both a date and a contractor are needed before anything is asked', async () => {
  stub({ success: true, data: LIST });
  await show('');
  expect(calls).toEqual([]);
  expect(toasts).toEqual([{ msg: 'Pick both a Date and a Contractor.', isError: true }]);
});

test('a refusal is said, and leaves nothing to print', async () => {
  stub({ success: false, message: 'Pick the date of the production lots.' });
  await show();
  expect(toasts).toEqual([{ msg: 'Pick the date of the production lots.', isError: true }]);
  expect(button('materialsListDownloadBtn').disabled).toBe(true);
});

test('Download PDF sends the page shown, named for the contractor and the day', async () => {
  stub({ success: true, data: LIST });
  await show();
  await App.MaterialsList.downloadPdf();

  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('/erp/render-pdf');
  expect(requests[0].body.filename).toBe('MAT_RameshKumar_310314.pdf');
  expect(requests[0].body.html).toContain('Warehouse Pool Items');
  // Fitted to one page, so the server may shrink it to stay there.
  expect(requests[0].body.onePage).toBe(true);
  expect(App.Print.saveBlob).toHaveBeenCalledWith(expect.anything(), 'MAT_RameshKumar_310314.pdf');
});

test('Print lays the same page into the print container', async () => {
  stub({ success: true, data: LIST });
  await show();
  const trigger = jest.spyOn(App.Print, 'trigger').mockImplementation(() => {});
  App.MaterialsList.print();

  // cellsOwn: the page keeps the cell sizes it was fitted with.
  expect(trigger).toHaveBeenCalledWith('print-bulk-container', 'MAT_RameshKumar_310314', { cellsOwn: true });
  expect(document.getElementById('print-bulk-body').innerHTML).toContain('Stock Items');
});

test('a wide colour matrix does not shrink the printed page: the list fits itself', async () => {
  // Nine colours: Item + 9 + Total is eleven columns, which put every cell
  // of the page at 10px before (2026-12-14: "the print out is very small").
  const colours = Array.from({ length: 9 }, (_, i) => `Colour ${i + 1}`);
  const stock = colours.map(color => ({
    itemName: 'Grip', row: 'Grip', size: '', color, bucket: '', tag: '', narration: '',
    qty: 4, unit: 'Pcs', lots: ['LOT-PNT-0041']
  }));
  stub({ success: true, data: { ...LIST, stock } });
  await show();
  const html = App.MaterialsList.buildHtml(App.MaterialsList.data);

  expect(html).toContain('data-fits-itself');
  expect(App.Print.fitDensityFor(html)).toBe('');
  const printed = jest.spyOn(window, 'print').mockImplementation(() => {});
  App.MaterialsList.print();
  expect(document.getElementById('print-bulk-container').className).not.toMatch(/print-fit-/);
  printed.mockRestore();
});
