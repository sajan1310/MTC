/**
 * Editing a Labor Job bill on the phone leaves it a Labor Job bill.
 *
 * The phone's bill form knew only Goods bills. It opened a Labor Job bill
 * as one and sent it back as one: with nothing but the Remarks changed, 40
 * frames left the Warehouse Pool for Items Stock, and every line lost its
 * process. What the form cannot change it now shows, and sends back with
 * the line it belongs to; what it does not show it leaves out, and the
 * server keeps (tests/erp/test_bill_pool_entries.py).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function loadMobile() {
  // eslint-disable-next-line no-eval
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.dateToInputValue = dateToInputValue;'
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
}

const LABOR_BILL = {
  billNumber: 'HC-88', vendor: 'Heato Cycles', contact: '98140', remarks: 'first',
  billDate: '20/12/2026', billDateRaw: '2026-12-20', billType: 'LABOR', addToPool: true,
  issuingParty: 'Ravi', manufacturingVendor: 'Heato Works', poNumbers: ['DIRECT'],
  items: [
    {
      name: 'Painted Frame', size: '', unit: 'Pcs', qty: 40, price: 915, gstRatePct: 5, narration: '',
      poNumber: 'DIRECT', processName: 'Frame Painting', color: 'Red', billType: 'LABOR',
    },
    {
      name: 'Painted Frame', size: '', unit: 'Dozen', qty: 2, price: 10980, gstRatePct: 5, narration: 'matt',
      poNumber: 'DIRECT', processName: 'Frame Painting', color: 'Black', billType: 'LABOR',
    },
  ],
};

const GOODS_BILL = {
  billNumber: 'V-7', vendor: 'Acme', contact: '', remarks: '', billDate: '20/12/2026', billDateRaw: '2026-12-20',
  billType: 'GOODS', addToPool: false, poNumbers: ['DIRECT'],
  items: [{ name: 'Rim', size: '26', unit: 'Pcs', qty: 10, price: 100, gstRatePct: 18, narration: '', poNumber: 'DIRECT' }],
};

describe('MApp.Bill: a Labor Job bill', () => {
  let saved;
  let calls;

  beforeEach(() => {
    jest.resetModules();
    global.fetch = jest.fn();
    document.body.innerHTML = `
      <div id="mapp-sheet-backdrop"></div>
      <div id="mapp-toast-stack"></div>
      <div class="mb-sheet" id="sheet-bill-form">
        <h2 id="bill-form-title"></h2>
        <div id="bill-form-body"></div>
        <button id="bill-form-save-btn"></button>
      </div>`;
    loadMobile();

    MApp.Sheet._stack = [];
    MApp.PurchaseHints.invalidate();
    calls = [];
    MApp.Api.call = jest.fn(async (method, ...args) => {
      calls.push({ method, args });
      if (method === 'getContractorsData') {
        return { success: true, data: [{ contractorName: 'Heato Cycles', contact: '98140' }, { contractorName: 'Sharma Works' }] };
      }
      return { success: true, data: [] };
    });
    saved = null;
    MApp.Util.mutateSimple = jest.fn(async (method, args) => {
      saved = { method, formData: args[0], items: JSON.parse(args[0].items) };
      return { success: false };
    });
  });

  const body = () => document.getElementById('bill-form-body');

  test('a changed remark is all that changes', async () => {
    await MApp.Bill.openForm(LABOR_BILL);
    document.getElementById('bill-form-remarks').value = 'corrected';

    await MApp.Bill.saveBill();

    expect(saved.method).toBe('saveBill');
    expect(saved.formData).toMatchObject({
      billType: 'LABOR', remarks: 'corrected', vendor: 'Heato Cycles', contact: '98140',
      existingBillNumber: 'HC-88', existingVendor: 'Heato Cycles',
    });
    expect(saved.items).toEqual([
      expect.objectContaining({ name: 'Painted Frame', processName: 'Frame Painting', color: 'Red', qty: 40, price: 915, gst: 5, unit: 'Pcs' }),
      expect.objectContaining({ name: 'Painted Frame', processName: 'Frame Painting', color: 'Black', qty: 2, price: 10980, gst: 5, unit: 'Dozen', narration: 'matt' }),
    ]);
  });

  test('what the form does not show is left out, for the server to keep', async () => {
    await MApp.Bill.openForm(LABOR_BILL);
    await MApp.Bill.saveBill();

    ['addToPool', 'issuingParty', 'manufacturingVendor'].forEach(key => {
      expect(saved.formData).not.toHaveProperty(key);
    });
  });

  test('its processes and colours are shown, and cannot be changed or added to', async () => {
    await MApp.Bill.openForm(LABOR_BILL);

    expect(body().textContent).toContain('Labor Job bill');
    expect(body().textContent).toContain('in the Warehouse Pool');
    expect(body().textContent).toContain('Frame Painting · Red');
    expect(body().textContent).toContain('Frame Painting · Black');
    expect(body().innerHTML).not.toContain('MApp.Bill.pickLineItem');
    expect(body().innerHTML).not.toContain('MApp.Bill.addLine');
    expect(body().innerHTML).not.toContain('Direct — not against a PO');
  });

  test('a Ledger only bill says its goods are not in the pool', async () => {
    await MApp.Bill.openForm({ ...LABOR_BILL, addToPool: false });

    expect(body().textContent).toContain('Ledger only');
  });

  test('its contractor is chosen from the contractors', async () => {
    await MApp.Bill.openForm(LABOR_BILL);
    MApp.Picker.open = jest.fn(async () => null);

    await MApp.Bill.pickVendor();

    expect(MApp.Picker.open.mock.calls[0][0]).toMatchObject({ title: 'Choose a contractor' });
    expect(MApp.Picker.open.mock.calls[0][0].items.map(i => i.value)).toEqual(['Heato Cycles', 'Sharma Works']);
  });

  test('a changed quantity asks for no PO match', async () => {
    await MApp.Bill.openForm(LABOR_BILL);
    MApp.Bill.updateLine(0, 'qty', '38');
    await MApp.Bill.saveBill();

    expect(calls.map(c => c.method)).not.toContain('suggestPoAllocations');
    expect(saved.items[0]).toMatchObject({ qty: 38, po: 'DIRECT', processName: 'Frame Painting', color: 'Red' });
  });

  test('a Goods bill opened next is a Goods bill', async () => {
    await MApp.Bill.openForm(LABOR_BILL);
    await MApp.Bill.openForm(GOODS_BILL);
    await MApp.Bill.saveBill();

    expect(body().innerHTML).toContain('MApp.Bill.addLine');
    expect(body().textContent).not.toContain('Labor Job bill');
    expect(calls.map(c => c.method)).toContain('getVendorsData');
    expect(saved.formData.billType).toBe('GOODS');
    expect(saved.items[0]).not.toHaveProperty('processName');
  });

  test('a new bill is a Goods bill', async () => {
    await MApp.Bill.openForm(LABOR_BILL);
    await MApp.Bill.openForm();
    MApp.Bill.selection.vendor = 'Acme';
    document.getElementById('bill-form-number').value = 'V-8';
    MApp.Bill.lines = [{ ...MApp.Bill._blankLine(), name: 'Rim', size: '26', qty: 5, price: 100 }];
    await MApp.Bill.saveBill();

    expect(saved.formData.billType).toBe('GOODS');
    expect(saved.formData).not.toHaveProperty('existingBillNumber');
  });
});
