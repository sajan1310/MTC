/**
 * Every desktop form, for the tests that hold them all to one rule.
 *
 * They are the real ones: the real partials, jQuery and Select2 as the app
 * ships them, and the page's scripts in the page's order, opened and
 * submitted. Only the calls to the server are replaced.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
const PARTIALS = path.join(__dirname, '..', '..', '..', '..', 'templates', 'erp', 'partials');

const SCRIPTS = [
  'vendors.js', 'items.js', 'po.js', 'bill.js', 'return.js', 'stock.js', 'process.js', 'bom.js', 'contractor.js',
  'production.js', 'lot-reference.js', 'issue.js', 'client.js', 'dispatch.js',
  'dispatch-plan.js'
];
const PAGES = [
  'vendors', 'items', 'po_ledger', 'bill_ledger', 'return_ledger', 'stock', 'products_processes', 'contractors',
  'production', 'clients', 'dispatch'
];

// A script element, as on the page: the scripts share one scope there, and
// jsdom runs them at once.
function run(file) {
  const script = document.createElement('script');
  script.textContent = read(file);
  document.head.appendChild(script).remove();
}

// Each module wires its form up on DOMContentLoaded, long gone here: those
// handlers are caught and run -- core.js's own, which starts the whole app,
// is not.
function loadDesktop(moreScripts) {
  const ready = [];
  let modules = false;
  const spy = jest.spyOn(document, 'addEventListener').mockImplementation((type, fn, opts) => {
    if (type !== 'DOMContentLoaded') EventTarget.prototype.addEventListener.call(document, type, fn, opts);
    else if (modules) ready.push(fn);
  });
  try {
    ['api.js', 'print-templates.js', 'core.js'].forEach(run);
    modules = true;
    [...SCRIPTS, ...moreScripts].forEach(run);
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

// The page, once per test file; with pages and scripts that have no form of
// the kind above, if a test needs them.
function mountDesktop({ pages = [], scripts = [] } = {}) {
  document.body.innerHTML = [...PAGES, ...pages].map(f => fs.readFileSync(path.join(PARTIALS, `${f}.html`), 'utf8')).join('')
    + '<div id="systemToast"><div id="toastMessage"></div></div>';
  window.HTMLElement.prototype.scrollIntoView = () => {};
  run('vendor/jquery-3.6.0.min.js');
  run('vendor/select2-4.1.0.min.js');
  loadDesktop(scripts);
}

// Before each test: empty lists but for one of each thing a form picks from,
// a server that answers every read with nothing and every save with `answer`,
// and dialogs that only count being shown and hidden.
function resetDesktop(answer) {
  const show = jest.fn();
  const hide = jest.fn();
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

  const recipe = { success: true, version: 'recipe-1', data: [{ itemName: 'Tube', size: '', qtyPerUnit: 1, unit: 'Pcs', colorGroup: 'COMMON', sourceType: 'ITEM' }] };
  Api.call = jest.fn(async method => {
    if (method === 'getProcessComponentsData') return recipe;
    if (method === 'getNextProductId') return 'PRD-2';
    if (method === 'previewProcessColorAxes') return { success: true, data: { axes: [], primaryRequired: false } };
    return { success: true, data: [] };
  });
  Api.mutate = jest.fn(async () => answer);
  App.Utils.confirmAction = (message, proceed) => proceed();
  App.Utils.showToast = jest.fn();

  FORMS.forEach(([, list]) => { App.State[list] = []; });
  [App.PO, App.Bill, App.Return, App.Vendor].forEach(module => { module._loaded = false; });
  App.State.globalItems = [{ name: 'Rim', size: '26', baseUnit: 'Pcs', vendors: [{ vendor: 'Acme', rate: 100 }] }];
  App.State.globalVendors = [{ name: 'Acme' }];
  App.State.globalClients = [{ name: 'Rita' }];
  App.State.globalBOMs = [{ productId: 'PRD-1', productName: 'Bicycle', components: [], additionalCosts: [] }];
  App.State.globalProcesses = [{ processId: 'PRC-1', processName: 'Fitting', outputItemName: 'Fitted', active: true }];
  App.State.globalReadyToDispatch = [{ productId: 'PRD-1', productName: 'Bicycle', readyQty: 50 }];
  return { show, hide };
}

const submit = async formId => {
  document.getElementById(formId).dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  await flush();
};
const sentBy = method => Api.mutate.mock.calls.find(([m]) => m === method)?.[1];
const field = (formId, name) => document.querySelector(`#${formId} [name="${name}"]`)?.value;

module.exports = { FORMS, mountDesktop, resetDesktop, flush, submit, sentBy, field };
