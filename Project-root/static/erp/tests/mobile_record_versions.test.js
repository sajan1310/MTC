/**
 * A phone form sends back which copy of the record it was filled from.
 *
 * The phone half of record_versions.test.js, and the part that matters most
 * there: a PO corrected on the phone with no signal was sent hours later and
 * put back a quantity the office had corrected in between. The server now
 * refuses that (tests/erp/test_record_changed.py), as long as the version
 * that goes with it is the one the form was opened on.
 *
 * Mounted from the real page; only the server's answers are replaced.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Every test evaluates mobile.js afresh; under the full parallel suite that
// alone can take longer than Jest's 5 s.
jest.setTimeout(30000);

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const VIEWS = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8');

function loadMobile() {
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.dateToInputValue = dateToInputValue;'
  ].join('\n'));
  eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
}

const LINE = { name: 'Rim', size: '26', unit: 'Pcs', qty: 10, price: 100, gstRatePct: 0, narration: '', reason: 'Bent', rate: 5, poNumber: 'DIRECT' };
const COMPONENT = { itemName: 'Tube', size: '', qtyPerUnit: 1, unit: 'Pcs', colorGroup: 'COMMON', sourceType: 'ITEM', narration: '' };
const PROCESS = { processId: 'PRC-1', processName: 'Fitting', lotPrefix: 'FIT', outputItemName: 'Fitted', sequence: 1, active: true };

const entity = type => (a, r) => { a.Directory.type = type; return a.Directory.openForm(r); };

// name, the record, how it opens, how it saves, the save, the sheet its form
// is on, and what reads the list again.
const FORMS = [
  ['lot', {
    rowIdx: 7, processId: 'PRC-1', lotNumber: 'FIT-7', assignedTo: 'Ravi', status: 'Pending', qty: 5, date: '20/12/2026',
    componentsConsumed: [{ itemName: 'Tube', size: '', qty: 5, unit: 'Pcs', sourceType: 'ITEM', colorGroup: 'COMMON' }]
  }, (a, r) => a.Production.openEditSheet(r), a => a.Production.saveLot(), 'saveProduction', 'sheet-log-lot',
  a => [a.Production, 'load']],
  ['dispatch', { lineId: 1, dispatchNumber: 'DSP-1', dispatchDate: '20/12/2026', clientName: 'Rita', productId: 'PRD-1', productName: 'Bicycle', qty: 4, rate: 9 },
    (a, r) => { a.Dispatch.dispatches = [r]; return a.Dispatch.openEditSheet('DSP-1'); }, a => a.Dispatch.save(),
    'saveDispatch', 'sheet-new-dispatch', a => [a.Dispatch, 'load']],
  ['return', { returnNumber: 'RET-1', vendor: 'Acme', returnDate: '20/12/2026', items: [LINE] },
    (a, r) => a.Returns.openEditSheet(r), a => a.Returns.save(), 'saveReturn', 'sheet-log-return', a => [a.Returns, 'load']],
  ['PO', { poNumber: '1001', vendor: 'Acme', poDate: '20/12/2026', items: [LINE] },
    (a, r) => a.PO.openEditSheet(r), a => a.PO.save(), 'savePO', 'sheet-new-po', a => [a.PO, '_refreshLedger']],
  ['bill', { billNumber: 'V-7', vendor: 'Acme', billDate: '20/12/2026', billDateRaw: '2026-12-20', billType: 'GOODS', items: [LINE] },
    (a, r) => a.Bill.openForm(r), a => a.Bill.saveBill(), 'saveBill', 'sheet-bill-form', a => [a.Bill, 'openLedgerSheet']],
  ['issue', { issueId: 'ISS-1', date: '20/12/2026', issuedTo: 'Fitter', items: [LINE] },
    (a, r) => a.Issue.openForm(r), a => a.Issue.save(), 'saveIssueStock', 'sheet-issue-form', a => [a.Issue, 'open']],
  ['wastage', { wastageId: 'WST-1', date: '20/12/2026', items: [LINE] },
    (a, r) => a.Wastage.openForm(r), a => a.Wastage.save(), 'saveWastage', 'sheet-wastage-form', a => [a.Wastage, 'open']],
  ['item', { name: 'Rim', size: '26', baseUnit: 'Pcs', vendors: [], unpricedVendors: [] },
    (a, r) => a.Items.openForm(r), a => a.Items.saveItem(), 'saveItem', 'sheet-item-form', a => [a.Items, 'openLookupSheet']],
  ['vendor', { name: 'Acme' }, entity('vendor'), a => a.Directory.saveEntity(), 'saveVendor', 'sheet-entity-form', a => [a.Directory, 'open']],
  ['client', { name: 'Rita' }, entity('client'), a => a.Directory.saveEntity(), 'saveClient', 'sheet-entity-form', a => [a.Directory, 'open']],
  ['contractor', { contractorName: 'Ravi' },
    (a, r) => entity('contractor')(a, a.Directory._normalize('contractor', [r])[0]), a => a.Directory.saveEntity(),
    'saveContractor', 'sheet-entity-form', a => [a.Directory, 'open']],
  ['process', PROCESS,
    (a, r) => a.Process.openForm(r), a => a.Process.save(), 'saveProcess', 'sheet-process-form', a => [a.Process, 'open']],
  ['recipe', { productId: 'PRD-1', productName: 'Bicycle', components: [{ itemName: 'Rim', size: '26', qtyPerProduct: 2, rate: 100 }], additionalCosts: [] },
    (a, r) => a.BOM.openForm(r), a => a.BOM.save(), 'saveBOM', 'sheet-bom-form', a => [a.BOM, '_loadList']],
  ['order', { orderNumber: 'PI-1', clientName: 'Rita', status: 'Estimate', lines: [{ productId: 'PRD-1', productName: 'Bicycle', qty: 4 }] },
    (a, r) => a.ClientOrders.openForm(r), a => a.ClientOrders.save(), 'saveClientOrder', 'sheet-client-order-form', a => [a.ClientOrders, 'open']]
];

const REFUSED = {
  success: false, data: { recordChanged: true },
  message: 'It has changed since you opened it. Nothing was saved.'
};

let recipe;
let sent;

beforeEach(() => {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `<div id="mapp-sheet-backdrop"></div><div id="mapp-toast-stack"></div>${VIEWS}`;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  loadMobile();
  MApp.Sheet._stack = [];

  recipe = { success: true, version: 'recipe-1', data: [COMPONENT] };
  const answers = {
    getProcessData: () => ({ success: true, data: [PROCESS] }),
    getProcessComponentsData: () => recipe,
    getItemsData: () => ({ success: true, data: [{ name: 'Rim', size: '26', baseUnit: 'Pcs' }, { name: 'Tube', size: '', baseUnit: 'Pcs' }] }),
    getContractorsData: () => ({ success: true, data: [{ contractorName: 'Ravi' }] })
  };
  MApp.Api.call = jest.fn(async method => (answers[method] ? answers[method]() : { success: true, data: [] }));
  MApp.Api.callCached = MApp.Api.call;

  sent = [];
  Api.mutateWithId = jest.fn(async (method, id, formData) => {
    // What goes over the wire: a field with nothing in it is not sent at all.
    sent.push([method, JSON.parse(JSON.stringify(formData))]);
    return REFUSED;
  });
});

const toasts = () => [...document.querySelectorAll('#mapp-toast-stack .mb-toast')];

describe.each(FORMS)('%s', (name, record, open, save, method, sheet, reader) => {
  const saveFrom = async rec => {
    await open(MApp, rec);
    const [owner, loader] = reader(MApp);
    const reread = jest.spyOn(owner, loader).mockImplementation(async () => {});
    await save(MApp);
    return reread;
  };

  // The answer may have got lost on its way back: under the same id the
  // server does it once (api.js).
  test('pressed again after a gateway error, it goes out under the same mutation id', async () => {
    const ids = [];
    Api.mutateWithId = jest.fn(async (m, id) => {
      ids.push(id);
      throw Object.assign(new Error('No answer came back from the server.'), { isHttpError: true, status: 504 });
    });
    await saveFrom({ ...record, version: 'version-1' });
    await save(MApp);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  test('a save carries the version the form was opened on, and a refusal leaves the form open', async () => {
    const reread = await saveFrom({ ...record, version: 'version-1' });
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe(method);
    expect(sent[0][1].expectedVersion).toBe('version-1');

    expect(MApp.Sheet.isOpen(sheet)).toBe(true);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].classList.contains('mb-toast-sticky')).toBe(true);
    expect(toasts()[0].querySelector('.mb-toast-text').textContent).toBe(REFUSED.message);

    // Pressed again it says so again, once.
    await save(MApp);
    expect(toasts()).toHaveLength(1);
  });

  // "Bill updated." was all the phone said of a bill for 500 against 50
  // ordered, and the server's "450 over" went unseen.
  test('what the server says of a save is shown, and a warning stays', async () => {
    const message = 'Saved. Warning: that is 450 over what was ordered.';
    Api.mutateWithId = jest.fn(async () => ({ success: true, data: {}, message }));
    await saveFrom({ ...record, version: 'version-1' });
    expect(MApp.Sheet.isOpen(sheet)).toBe(false);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].querySelector('.mb-toast-text')?.textContent).toBe(message);
    expect(toasts()[0].classList.contains('mb-toast-sticky')).toBe(true);
  });

  test('a record kept on the phone since before this has none to send', async () => {
    await saveFrom(record);
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).not.toHaveProperty('expectedVersion', expect.anything());
  });
});

test.each([
  ['a lot', 0, 'saveProduction'], ['a dispatch', 1, 'saveDispatch'], ['a return', 2, 'saveReturn'], ['a PO', 3, 'savePO']
])('%s edited with no signal waits with the version it was opened on', async (what, at, method) => {
  const [, record, open, save, , , reader] = FORMS[at];
  global.OfflineCache = { outbox: { enqueue: jest.fn(async () => {}), countPendingAndFailed: async () => 1 } };
  Api.mutateWithId = jest.fn(async () => { throw Object.assign(new Error('Failed to fetch'), { isNetworkError: true }); });
  await open(MApp, { ...record, version: 'version-1' });
  const [owner, loader] = reader(MApp);
  jest.spyOn(owner, loader).mockImplementation(async () => {});
  await save(MApp);
  const [[, queued, [formData]]] = OfflineCache.outbox.enqueue.mock.calls;
  expect(queued).toBe(method);
  expect(formData.expectedVersion).toBe('version-1');
  delete global.OfflineCache;
});

// It counts from then, not from when the phone is back online: the shelf may
// have been counted in between (tests/erp/test_offline_entries.py).
test.each(FORMS.slice(0, 3))('a %s saved with no signal waits with the moment Save was pressed', async (name, record, open, save, method, sheet, reader) => {
  global.OfflineCache = { outbox: { enqueue: jest.fn(async () => {}), countPendingAndFailed: async () => 1 } };
  let tried;
  Api.mutateWithId = jest.fn(async (m, id, formData) => {
    tried = { formData, at: Date.now() };
    await new Promise(resolve => { setTimeout(resolve, 20); }); // and then the connection gives up
    throw Object.assign(new Error('Failed to fetch'), { isNetworkError: true });
  });
  await open(MApp, record);
  const [owner, loader] = reader(MApp);
  jest.spyOn(owner, loader).mockImplementation(async () => {});
  await save(MApp);
  const [[, queued, [kept]]] = OfflineCache.outbox.enqueue.mock.calls;
  expect(queued).toBe(method);
  expect(tried.formData).not.toHaveProperty('enteredAt');
  expect(kept).toEqual({ ...tried.formData, enteredAt: expect.stringMatching(/^\d{4}-.*Z$/) });
  expect(Date.parse(kept.enteredAt)).toBeLessThanOrEqual(tried.at);
  delete global.OfflineCache;
});

describe('the recipe of a process, which the form reads as it opens', () => {
  test('has a version of its own, sent back too', async () => {
    await MApp.Process.openForm({ ...PROCESS, version: 'version-1' });
    await MApp.Process.save();
    expect(sent[0][1]).toMatchObject({ expectedVersion: 'version-1', expectedRecipeVersion: 'recipe-1' });
  });

  test.each(['getProcessComponentsData', 'getProcessColorLinksData'])(
    'is never saved without having been read: %s answers with an error', async failing => {
      const answered = MApp.Api.call;
      MApp.Api.call = jest.fn(async method => (method === failing
        ? { success: false, data: null, message: 'Something went wrong on our end.' } : answered(method)));
      await MApp.Process.openForm({ ...PROCESS, version: 'version-1' });
      expect(MApp.Sheet.isOpen('sheet-process-form')).toBe(false);
      expect(toasts()[0].textContent).toBe('Could not load this process: Something went wrong on our end.');
    });
});

test('any other refusal is told as before, and reads nothing again', async () => {
  Api.mutateWithId = jest.fn(async () => ({ success: false, data: null, message: 'Item "Rim" not found.' }));
  const reread = jest.spyOn(MApp.PO, '_refreshLedger').mockImplementation(() => {});
  await MApp.PO.openEditSheet({ poNumber: '1001', vendor: 'Acme', items: [LINE], version: 'version-1' });
  await MApp.PO.save();
  expect(reread).not.toHaveBeenCalled();
  expect(toasts()[0].classList.contains('mb-toast-sticky')).toBe(false);
  expect(toasts()[0].textContent).toBe('Item "Rim" not found.');
});

test('a longer message stays longer, and a warning until it is closed', () => {
  jest.useFakeTimers();
  try {
    const shown = () => toasts().map(el => (el.querySelector('.mb-toast-text') || el).textContent.slice(0, 5));
    MApp.Toast.success('Saved.');
    MApp.Toast.success(`Note, ${'x'.repeat(94)}`);
    MApp.Toast.success('Bill one. Warning: over.');
    MApp.Toast.success('Bill two. Warning: over.'); // takes the first one's place
    expect(shown()).toEqual(['Saved', 'Note,', 'Bill ']);
    jest.advanceTimersByTime(2600);
    expect(shown()).toEqual(['Note,', 'Bill ']);
    jest.advanceTimersByTime(4400); // 100 letters: 7 s
    expect(shown()).toEqual(['Bill ']);
    jest.advanceTimersByTime(600000);
    expect(toasts()[0].querySelector('.mb-toast-text').textContent).toBe('Bill two. Warning: over.');
    toasts()[0].querySelector('.mb-toast-close').click();
    expect(toasts()).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});
