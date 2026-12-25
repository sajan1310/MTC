/**
 * A line that is only half filled in is named, not left out.
 *
 * Every phone form with lines saved the ones that had an item and a quantity
 * and skipped the rest without a word: three tyres picked, one quantity
 * forgotten, "PO created" -- with two of them on it. The desktop's forms ask.
 *
 * Mounted from the real page; only the server's answers are replaced.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// See mobile_record_versions.test.js.
jest.setTimeout(30000);

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const VIEWS = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8');

const LINE = { name: 'Rim', size: '26', unit: 'Pcs', qty: 10, price: 100, gstRatePct: 0, narration: '', reason: 'Bent', rate: 5, poNumber: 'DIRECT' };
const SALE = { productId: 'PRD-1', productName: 'Bicycle', qty: 4, rate: 9 };

// name, the form's module, how it opens on a saved record, how it saves.
const FORMS = [
  ['dispatch', a => a.Dispatch, a => {
    a.Dispatch.dispatches = [{ lineId: 1, dispatchNumber: 'DSP-1', dispatchDate: '20/12/2026', clientName: 'Rita', ...SALE }];
    return a.Dispatch.openEditSheet('DSP-1');
  }, a => a.Dispatch.save(), { productId: 'PRD-2', productName: 'Tricycle' }, 'Tricycle'],
  ['return', a => a.Returns, a => a.Returns.openEditSheet({ returnNumber: 'RET-1', vendor: 'Acme', returnDate: '20/12/2026', items: [LINE] }),
    a => a.Returns.save(), { name: 'Tube' }, 'Tube'],
  ['PO', a => a.PO, a => a.PO.openEditSheet({ poNumber: '1001', vendor: 'Acme', poDate: '20/12/2026', items: [LINE] }),
    a => a.PO.save(), { name: 'Tube' }, 'Tube'],
  ['bill', a => a.Bill, a => a.Bill.openForm({ billNumber: 'V-7', vendor: 'Acme', billDate: '20/12/2026', billDateRaw: '2026-12-20', billType: 'GOODS', items: [LINE] }),
    a => a.Bill.saveBill(), { name: 'Tube' }, 'Tube'],
  ['issue', a => a.Issue, a => a.Issue.openForm({ issueId: 'ISS-1', date: '20/12/2026', issuedTo: 'Fitter', items: [LINE] }),
    a => a.Issue.save(), { name: 'Tube' }, 'Tube'],
  ['wastage', a => a.Wastage, a => a.Wastage.openForm({ wastageId: 'WST-1', date: '20/12/2026', items: [LINE] }),
    a => a.Wastage.save(), { name: 'Tube' }, 'Tube'],
  ['order', a => a.ClientOrders, a => a.ClientOrders.openForm({ orderNumber: 'PI-1', clientName: 'Rita', status: 'Estimate', lines: [SALE] }),
    a => a.ClientOrders.save(), { productId: 'PRD-2', productName: 'Tricycle' }, 'Tricycle']
];

beforeEach(() => {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `<div id="mapp-sheet-backdrop"></div><div id="mapp-toast-stack"></div>${VIEWS}`;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.dateToInputValue = dateToInputValue;'
  ].join('\n'));
  eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
  MApp.Sheet._stack = [];
  MApp.Api.call = jest.fn(async () => ({ success: true, data: [] }));
  MApp.Api.callCached = MApp.Api.call;
  Api.mutateWithId = jest.fn(async () => ({ success: false, message: 'stop here' }));
});

const toasts = () => document.getElementById('mapp-toast-stack').textContent;

describe.each(FORMS)('%s', (_name, moduleOf, open, save, item, label) => {
  beforeEach(async () => {
    await open(MApp);
    moduleOf(MApp).addLine();
  });
  const added = () => moduleOf(MApp).lines[1];

  test('a line with no quantity stops the save, by name', async () => {
    Object.assign(added(), item);
    await save(MApp);
    expect(Api.mutateWithId).not.toHaveBeenCalled();
    expect(toasts()).toContain(`Enter a quantity for "${label}".`);
  });

  test('a line with no item stops the save', async () => {
    added().qty = 5;
    await save(MApp);
    expect(Api.mutateWithId).not.toHaveBeenCalled();
    expect(toasts()).toContain('One line has a quantity but no item.');
  });

  test('a line left blank is skipped', async () => {
    await save(MApp);
    expect(Api.mutateWithId).toHaveBeenCalledTimes(1);
    const [, , form] = Api.mutateWithId.mock.calls[0];
    const lines = form.items || form.lines;
    expect(typeof lines === 'string' ? JSON.parse(lines) : lines).toHaveLength(1);
  });

  test('a form with nothing on it asks for an item', async () => {
    moduleOf(MApp).lines.splice(0, 1);
    await save(MApp);
    expect(Api.mutateWithId).not.toHaveBeenCalled();
    expect(toasts()).toContain('Add at least one item with a quantity greater than zero.');
  });
});
