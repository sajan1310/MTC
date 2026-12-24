/**
 * A desktop form sends back which copy of the record it was filled from.
 *
 * The server refuses a save made from an older copy than the one it holds
 * (tests/erp/test_record_changed.py): one clerk's remark used to put another's
 * corrected quantity back. That only works if the version goes back as it
 * was when the form opened -- not as the list behind it has it by the time
 * Save is pressed -- and if a new record sends none.
 *
 * Every form here is the real one: the real partials, the page's scripts in
 * the page's order, opened and submitted. Only the two server calls are
 * replaced.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// The first test evaluates every desktop script; under the full parallel
// suite that alone can take longer than Jest's 5 s.
jest.setTimeout(30000);

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const PARTIALS = path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials');

const SCRIPTS = [
  'vendors.js', 'items.js', 'po.js', 'bill.js', 'return.js', 'stock.js', 'process.js', 'bom.js', 'contractor.js',
  'production.js', 'lot-reference.js', 'issue.js', 'client.js', 'dispatch.js'
];
const PAGES = [
  'vendors', 'items', 'po_ledger', 'bill_ledger', 'return_ledger', 'stock', 'products_processes', 'contractors',
  'production', 'clients', 'dispatch'
];

// Scripts on a page share one scope, so they are evaluated in one go. Each
// wires its form up on DOMContentLoaded, long gone here: those handlers are
// caught and run -- core.js's own, which starts the whole app, is not.
function loadDesktop() {
  const ready = [];
  const spy = jest.spyOn(document, 'addEventListener').mockImplementation((type, fn, opts) => {
    if (type !== 'DOMContentLoaded') EventTarget.prototype.addEventListener.call(document, type, fn, opts);
    else if (global.modulesLoading) ready.push(fn);
  });
  try {
    global.modulesLoading = false;
    // eslint-disable-next-line no-eval
    eval([
      read('api.js'), read('print-templates.js'), read('core.js'), 'global.modulesLoading = true;',
      ...SCRIPTS.map(read), 'global.App = App; global.Api = Api;'
    ].join('\n'));
  } finally {
    spy.mockRestore();
  }
  ready.forEach(fn => fn());
}

const flush = async () => {
  for (let i = 0; i < 200; i += 1) await Promise.resolve();
};

const BILL = {
  billNumber: 'V-7', vendor: 'Acme', contact: '', billDate: '20/12/2026', billDateRaw: '2026-12-20', remarks: '',
  billType: 'GOODS', addToPool: false,
  items: [{ name: 'Rim', size: '26', unit: 'Pcs', qty: 10, price: 100, gstRatePct: 0, narration: '', poNumber: 'DIRECT' }]
};
const LINE = { name: 'Rim', size: '26', unit: 'Pcs', qty: 10, price: 100, narration: '', reason: 'Bent', rate: 5 };
const ORDER_LINE = { productId: 'PRD-1', productName: 'Bicycle', qty: 4, rate: 9, amount: 36 };

// name, the list its record sits in, the record, how it opens and how a new
// one does, its form, the save, and what reads the list again.
const FORMS = [
  ['bill', 'globalBills', BILL, a => a.Bill.openEditModal(0), a => a.Bill.openReceiveModal(),
    'billForm', 'saveBill', a => [a.Bill, 'loadData']],
  ['PO', 'globalPOs', { poNumber: '1001', vendor: 'Acme', poDate: '20/12/2026', items: [LINE] },
    a => a.PO.openEditModal(0), a => a.PO.openCreateModal(), 'poForm', 'savePO', a => [a.PO, 'loadData']],
  ['return', 'globalReturns', { returnNumber: 'RET-1', vendor: 'Acme', returnDate: '20/12/2026', items: [LINE] },
    a => a.Return.openEditModal(0), a => a.Return.openReturnModal(), 'returnForm', 'saveReturn',
    a => [a.Return, 'loadData']],
  ['wastage', 'globalWastage', { wastageId: 'WST-1', date: '20/12/2026', items: [LINE] },
    a => a.Wastage.openEditModal('WST-1'), a => a.Wastage.openWastageModal(), 'wastageForm', 'saveWastage',
    a => [a.Wastage, 'loadData']],
  ['issue', 'globalIssues', { issueId: 'ISS-1', date: '20/12/2026', issuedTo: 'Fitter', items: [LINE] },
    a => a.Issue.openEditModal('ISS-1'), a => a.Issue.openIssueModal(), 'issueStockForm', 'saveIssueStock',
    a => [a.Issue, 'loadData']],
  ['dispatch', 'globalDispatch', { dispatchNumber: 'DSP-1', dispatchDate: '20/12/2026', clientName: 'Rita', ...ORDER_LINE },
    a => { a.Dispatch.buildDispatchBills(); return a.Dispatch.openEditDispatchModal('DSP-1'); },
    a => a.Dispatch.openCreateDispatchModal(''), 'dispatchForm', 'saveDispatch', a => [a.Dispatch, 'loadDispatchData']],
  ['lot', 'globalProduction', { rowIdx: 7, processId: 'PRC-1', lotNumber: 'FRM-7', assignedTo: 'Ravi', status: 'Pending', qty: 5, componentsConsumed: [] },
    a => a.Production.openEditModal(0), a => a.Production.resetCreateForm(), 'productionForm', 'saveProduction',
    a => [a.Production, 'loadData']],
  ['item', 'globalItems', { name: 'Rim', size: '26', baseUnit: 'Pcs', vendors: [], unpricedVendors: [] },
    a => a.Item.openEditModal('Rim', '26'), a => a.Item.openCreateModal(), 'itemForm', 'saveItem', a => [a.Item, 'loadData']],
  ['client', 'globalClients', { name: 'Rita', contact: '98' },
    a => a.Client.openEditClientModal('Rita'), a => a.Client.openCreateClientModal(), 'clientForm', 'saveClient',
    a => [a.Client, 'loadClientsData']],
  ['order', 'globalOrders', { orderNumber: 'PI-1', orderDate: '20/12/2026', clientName: 'Rita', status: 'Estimate', lines: [ORDER_LINE] },
    a => a.Client.openEditOrderModal(0), a => a.Client.openCreateOrderModal(), 'clientOrderForm', 'saveClientOrder',
    a => [a.Client, 'loadOrdersData']],
  ['vendor', 'globalVendors', { name: 'Acme', contact: '', address: '', gstin: '', remarks: '' },
    a => a.Vendor.openProfileModal('Acme'), a => a.Vendor.openCreateModal(), 'vendorForm', 'saveVendor',
    a => [a.Vendor, 'loadData']],
  ['contractor', 'globalContractors', { contractorName: 'Ravi', contact: '', address: '', gstPan: '', remarks: '' },
    a => a.Contractor.openProfileModal('Ravi'), a => a.Contractor.openCreateModal(), 'contractorForm', 'saveContractor',
    a => [a.Contractor, 'loadData']],
  ['BOM', 'globalBOMs', { productId: 'PRD-1', productName: 'Bicycle', components: [{ itemName: 'Rim', size: '26', qtyPerProduct: 2, rate: 100, vendor: 'Acme' }], additionalCosts: [] },
    a => a.BOM.openEditModal(0), a => a.BOM.openCreateModal(), 'bomForm', 'saveBOM', a => [a.BOM, 'loadData']],
  ['process', 'globalProcesses', { processId: 'PRC-1', processName: 'Fitting', lotPrefix: 'FIT', outputItemName: 'Fitted', sequence: 1, active: true },
    a => a.Process.openEditModal(0), a => a.Process.openCreateModal(), 'processForm', 'saveProcess',
    a => [a.Process, 'loadData']]
];

const REFUSED = {
  success: false, data: { recordChanged: true },
  message: 'It has changed since you opened it. Nothing was saved.'
};

let hide;
let show;
let recipe;
let showToast;

beforeAll(() => {
  document.body.innerHTML = PAGES.map(f => fs.readFileSync(path.join(PARTIALS, `${f}.html`), 'utf8')).join('')
    + '<div id="systemToast"><div id="toastMessage"></div></div>';
  window.HTMLElement.prototype.scrollIntoView = () => {};
  loadDesktop();
  showToast = App.Utils.showToast;
});

beforeEach(() => {
  hide = jest.fn();
  show = jest.fn();
  class Modal {
    constructor(el) { this.el = el; }
    static getOrCreateInstance(el) { return new Modal(el); }
    static getInstance() { return null; }
    show() { show(this.el.id); }
    hide() { hide(this.el.id); }
    dispose() {}
  }
  class Toast {
    static getInstance() { return null; }
    show() {}
    dispose() {}
  }
  global.bootstrap = { Modal, Toast };

  recipe = { success: true, version: 'recipe-1', data: [{ itemName: 'Tube', size: '', qtyPerUnit: 1, unit: 'Pcs', colorGroup: 'COMMON', sourceType: 'ITEM' }] };
  Api.call = jest.fn(async method => {
    if (method === 'getProcessComponentsData') return recipe;
    if (method === 'getNextProductId') return 'PRD-2';
    if (method === 'previewProcessColorAxes') return { success: true, data: { axes: [], primaryRequired: false } };
    return { success: true, data: [] };
  });
  Api.mutate = jest.fn(async () => REFUSED);
  App.Utils.confirmAction = (message, proceed) => proceed();
  App.Utils.showToast = jest.fn();

  FORMS.forEach(([, list]) => { App.State[list] = []; });
  App.State.globalItems = [{ name: 'Rim', size: '26', baseUnit: 'Pcs', vendors: [{ vendor: 'Acme', rate: 100 }] }];
  App.State.globalVendors = [{ name: 'Acme' }];
  App.State.globalClients = [{ name: 'Rita' }];
  App.State.globalBOMs = [{ productId: 'PRD-1', productName: 'Bicycle', components: [], additionalCosts: [] }];
  App.State.globalProcesses = [{ processId: 'PRC-1', processName: 'Fitting', outputItemName: 'Fitted', active: true }];
  App.State.globalReadyToDispatch = [{ productId: 'PRD-1', productName: 'Bicycle', readyQty: 50 }];
});

const submit = async formId => {
  document.getElementById(formId).dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  await flush();
};
const sentBy = method => Api.mutate.mock.calls.find(([m]) => m === method)?.[1];
const field = (formId, name) => document.querySelector(`#${formId} [name="${name}"]`)?.value;

describe.each(FORMS)('%s', (name, list, record, open, create, formId, method, reader) => {
  test('a save carries the version the form was opened on, and a refusal leaves the form open', async () => {
    App.State[list] = [{ ...record, version: 'version-1' }];
    await open(App);
    await flush();
    // The list is read again behind the open form.
    App.State[list] = [{ ...record, version: 'version-2' }];
    const [owner, loader] = reader(App);
    const reload = jest.spyOn(owner, loader).mockImplementation(async () => {});
    try {
      await submit(formId);
      expect(sentBy(method)).toBeDefined();
      expect(sentBy(method).expectedVersion).toBe('version-1');
      expect(App.Utils.showToast.mock.calls.pop().slice(0, 2)).toEqual([REFUSED.message, true]);
      expect(hide).not.toHaveBeenCalled();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      reload.mockRestore();
    }
  });

  test('a new one opened after it has none', async () => {
    App.State[list] = [{ ...record, version: 'version-1' }];
    await open(App);
    await flush();
    expect(field(formId, 'expectedVersion')).toBe('version-1');
    await create(App);
    await flush();
    expect(field(formId, 'expectedVersion')).toBe('');
  });
});

describe('the recipe of a process, which the form reads as it opens', () => {
  const PROCESS = { processId: 'PRC-1', processName: 'Fitting', lotPrefix: 'FIT', outputItemName: 'Fitted', sequence: 1, active: true, version: 'version-1' };
  const names = () => [...document.querySelectorAll('#processComponentsBody tr')].length;

  beforeEach(() => { App.State.globalProcesses = [PROCESS]; });

  test('has a version of its own, sent back too', async () => {
    await App.Process.openEditModal(0);
    await submit('processForm');
    expect(sentBy('saveProcess')).toMatchObject({ expectedVersion: 'version-1', expectedRecipeVersion: 'recipe-1' });

    App.State.globalProcesses = [PROCESS]; // the refusal read the list again
    await App.Process.openDuplicateModal(0);
    await flush();
    expect(field('processForm', 'expectedRecipeVersion')).toBe('');
  });

  test.each([
    ['the connection drops', () => { throw new Error('Failed to fetch'); }],
    ['the server answers with an error', () => ({ success: false, data: null, message: 'Something went wrong on our end.' })]
  ])('is never saved without having been read: %s', async (why, answer) => {
    // The form is shared: it still holds the components of the last process.
    await App.Process.openEditModal(0);
    expect(names()).toBe(1);
    show.mockClear();

    App.State.globalProcesses = [{ ...PROCESS, processId: 'PRC-2', processName: 'Painting' }];
    const answered = Api.call;
    Api.call = jest.fn(async (method, ...args) => (method === 'getProcessComponentsData' ? answer() : answered(method, ...args)));
    await App.Process.openEditModal(0);
    await flush();
    expect(show).not.toHaveBeenCalled();
    expect(hide).toHaveBeenCalledWith('editProcessModal');
    expect(App.Utils.showToast.mock.calls.pop()[0]).toMatch(/^Could not load this process: /);
  });
});

test('an error stays up long enough to be read, and "saved" as briefly as before', () => {
  const delays = [];
  bootstrap.Toast = class {
    constructor(el, options) { delays.push(options.delay); }
    static getInstance() { return null; }
    show() {}
  };
  showToast.call(App.Utils, 'Bill V-7 saved.');
  showToast.call(App.Utils, 'Pick a vendor.', true);
  showToast.call(App.Utils, 'x'.repeat(150), true);
  expect(delays).toEqual([3000, 3000, 10500]);
});
