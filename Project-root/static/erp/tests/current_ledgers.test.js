/**
 * A ledger shows what is on file now.
 *
 * The Vendors, Items, Clients and Dispatch pages are drawn from other pages'
 * lists, and those were read once: a bill entered on another computer stayed
 * out of the vendor's ledger, its Pending badge, its print and its PDF until
 * the page was reloaded. The PDF also left out every "Stock Issued" line
 * unless the Issue page had been opened first. Wastage logged against a vendor
 * was in none of them.
 */

'use strict';

const { mountDesktop, resetDesktop, flush } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const RIM = { name: 'Rim', size: '', narration: '', unit: 'Pcs', price: 5 };
const dated = (key, qty) => ({ [key]: '20/12/2026', [`${key}Raw`]: '2026-12-20', items: [{ ...RIM, qty, baseQty: qty }] });
const PO = { poNumber: '1001', vendor: 'Acme', grandTotal: 50, ...dated('poDate', 10) };
const BILL = { billNumber: 'B-1', vendor: 'Acme', totalAmount: 50, ...dated('billDate', 10) };
BILL.items[0].poNumber = '1001';
const ISSUE = { issueId: 'ISS-1', vendor: 'Acme', issuedTo: 'Acme', totalQty: 3, ...dated('date', 3) };
const WASTAGE = { wastageId: 'WST-1', vendor: 'Acme', totalQty: 2, ...dated('date', 2) };
const ORDER = {
  orderNumber: 'PI-1', orderDate: '20/12/2026', clientName: 'Rita', status: 'Order Confirmed',
  lines: [{ productId: 'P1', productName: 'Bicycle', qty: 4, rate: 9 }]
};
const DISPATCH = {
  dispatchNumber: 'DSP-1', dispatchDate: '20/12/2026', clientName: 'Rita', orderNumber: 'PI-1',
  productId: 'P1', productName: 'Bicycle', qty: 1
};

let file;
let refuse;

const refs = body => [...document.querySelectorAll(`#${body} tr`)].map(tr => tr.cells[2]?.textContent.trim());

beforeAll(() => mountDesktop({ scripts: ['print.js'] }));
beforeEach(() => {
  resetDesktop({ success: true, message: 'Saved.', data: {} });
  refuse = [];
  file = {
    getVendorsData: [{ name: 'Acme' }],
    getItemsData: [{ name: 'Rim', size: '', baseUnit: 'Pcs', vendors: [] }],
    getClientsData: [{ name: 'Rita' }],
    getPOData: [PO], getBillData: [], getReturnData: [], getIssueData: [], getWastageData: [],
    getClientOrdersData: [], getDispatchData: [],
    getItemLedgerData: { entries: [{ kind: 'BILL', ref: 'B-0', date: '01/12/2026' }] }
  };
  Api.call = jest.fn(async method => (refuse.includes(method)
    ? { success: false, message: 'Try again.' }
    : { success: true, data: file[method] || [] }));
  App.Print.triggerBulk = jest.fn();
  App.Print.downloadMany = jest.fn(async () => {});
});

describe('the Vendors page', () => {
  const badge = () => document.querySelector('#vendorTableBody .badge.bg-warning, #vendorTableBody .badge.bg-success').textContent;

  test('counts what is pending again on each visit', async () => {
    await App.Navigation._loadTab('vendorMaster');
    expect(badge()).toBe('1 Item Pending');

    file.getBillData = [BILL]; // on another computer
    await App.Navigation._loadTab('vendorMaster');
    expect(badge()).toBe('All Clear');
  });

  test('opens a ledger with everything entered up to now, and prints it only then', async () => {
    await App.Navigation._loadTab('vendorMaster');
    Object.assign(file, { getBillData: [BILL], getIssueData: [ISSUE], getWastageData: [WASTAGE] });
    const print = document.getElementById('btn-print-vendor-ledger');

    const opened = App.Vendor.openProfileModal('Acme');
    expect(print.disabled).toBe(true);
    await opened;

    expect(refs('vendorLedgerBody').sort()).toEqual(['B-1', 'ISS-1', 'PO-1001', 'WST-1']);
    // Nothing was paid or refunded for it, so no amount is shown.
    const [wastage] = document.getElementById('vendorLedgerBody').rows;
    expect([...wastage.cells].map(td => td.textContent)).toEqual(
      ['20/12/2026', 'Wastage', 'WST-1', 'Rim (2 Pcs)', '-', '-', '2', '5', '-']);
    expect(print.disabled).toBe(false);
  });

  test('a slow answer for one vendor never lands in the window of the next', async () => {
    file.getVendorsData = [{ name: 'Acme' }, { name: 'Bolt' }];
    await App.Navigation._loadTab('vendorMaster');
    const first = App.Vendor.openProfileModal('Acme');
    const second = App.Vendor.openProfileModal('Bolt');
    await Promise.all([first, second]);
    expect(document.getElementById('vendorLedgerBody').textContent).toContain('No transaction history found.');
  });

  test.each([
    ['Print Selected', () => App.Vendor.bulkPrint(), () => {
      const [vendors, build] = App.Print.triggerBulk.mock.calls[0];
      return build(vendors[0]);
    }],
    ['Download PDFs', () => App.Vendor.bulkDownloadPDF(), () => App.Print.downloadMany.mock.calls[0][0][0].html]
  ])('%s has the stock issued, the wastage, and the latest bill', async (_button, press, sheet) => {
    await App.Navigation._loadTab('vendorMaster');
    Object.assign(file, { getBillData: [BILL], getIssueData: [ISSUE], getWastageData: [WASTAGE] });
    App.State.selectedVendors = ['Acme'];
    await press();
    expect(sheet()).toContain('ISS-1');
    expect(sheet()).toContain('WST-1');
    expect(sheet()).toContain('B-1');
  });
});

describe('the Items page', () => {
  test('counts what is on order again on each visit', async () => {
    const pending = () => App.Utils.getPendingByItem().get('rim|')?.qty || 0;
    await App.Navigation._loadTab('itemMaster');
    expect(pending()).toBe(10);
    file.getBillData = [BILL];
    await App.Navigation._loadTab('itemMaster');
    expect(pending()).toBe(0);
  });

  test('prints the ledgers of today, not the ones printed before', async () => {
    await App.Navigation._loadTab('itemMaster');
    App.State.selectedItems = [App.Item.itemKey(App.State.globalItems[0])];
    const print = async () => {
      await App.Item.bulkPrint();
      const [names, build] = App.Print.triggerBulk.mock.calls.pop();
      return build(names[0]);
    };
    expect(await print()).not.toContain('B-1');
    file.getItemLedgerData = { entries: [{ kind: 'BILL', ref: 'B-1', date: '20/12/2026' }] };
    expect(await print()).toContain('B-1');
  });

  test('says so when a history cannot be read', async () => {
    const told = jest.spyOn(App.Utils, 'showToast').mockImplementation(() => {});
    refuse = ['getItemLedgerData'];
    await App.Item.openLedgerModal('Rim', '');
    expect(told).toHaveBeenCalledWith("The history of Rim couldn't be loaded. Try again.", true);
    told.mockRestore();
  });
});

describe('clients and dispatches', () => {
  test('a client\'s ledger has the orders and dispatches entered up to now', async () => {
    file.getDispatchData = [{ ...DISPATCH, dispatchNumber: 'DSP-0' }];
    await App.Navigation._loadTab('clientsTab');
    Object.assign(file, { getClientOrdersData: [ORDER], getDispatchData: [DISPATCH] });
    const print = document.getElementById('btn-print-client-ledger');

    const opened = App.Client.openLedgerModal('Rita');
    expect(print.disabled).toBe(true);
    await opened;

    expect(document.getElementById('clientLedgerOrdersBody').textContent).toContain('PI-1');
    expect(document.getElementById('clientLedgerDispatchBody').textContent).toContain('DSP-1');
    expect(document.getElementById('clientLedgerDispatchBody').textContent).not.toContain('DSP-0');
    expect(print.disabled).toBe(false);
  });

  test('a visit to Dispatch reads the orders again', async () => {
    file.getClientOrdersData = [{ ...ORDER, orderNumber: 'PI-0' }];
    await App.Dispatch.enterTab();
    file.getClientOrdersData = [ORDER];
    await App.Dispatch.enterTab();
    await flush();
    expect(App.State.globalOrders.map(o => o.orderNumber)).toEqual(['PI-1']);
  });
});
