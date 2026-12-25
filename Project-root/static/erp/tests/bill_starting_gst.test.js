/**
 * A bill comes to the same total wherever it is entered.
 *
 * A new line started at 0 % GST on the desktop and at 18 % on the phone.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { mountDesktop, resetDesktop, flush, submit, sentBy } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const rows = () => [...document.querySelectorAll('#billItemsBody tr')];
const gst = row => row.querySelector('.b-item-gst');

describe('desktop', () => {
  beforeAll(() => mountDesktop());
  beforeEach(() => resetDesktop({ success: false, message: 'stop here' }));

  test('a new goods line starts at 18 %, a saved one keeps its own', async () => {
    await App.Bill.openReceiveModal();
    App.Bill.addRow();
    expect(rows().map(r => gst(r).value)).toEqual(['18', '18']);

    App.State.globalBills = [{
      billNumber: 'V-7', vendor: 'Acme', billDateRaw: '2026-12-20', billType: 'GOODS',
      items: [{ name: 'Rim', size: '26', unit: 'Pcs', qty: 1, price: 5, gstRatePct: 0, poNumber: 'DIRECT' }]
    }];
    await App.Bill.openEditModal(0);
    App.Bill.addRow();
    expect(rows().map(r => gst(r).value)).toEqual(['0', '18']);
  });

  test('job work starts without GST, whichever way the bill type is turned', async () => {
    await App.Bill.openReceiveModal();
    App.Bill.addRow();
    gst(rows()[1]).value = '5';

    await App.Bill.setBillType('LABOR');
    App.Bill.addRow();
    expect(rows().map(r => gst(r).value)).toEqual(['0', '5', '0']);

    await App.Bill.setBillType('GOODS');
    expect(rows().map(r => gst(r).value)).toEqual(['18', '5', '18']);
  });

  test('an emptied box is no GST', async () => {
    await App.Bill.openReceiveModal();
    const [row] = rows();
    row.querySelector('.b-item-name').value = 'Rim';
    row.querySelector('.b-item-size').value = '26';
    row.querySelector('.b-item-qty').value = '1';
    row.querySelector('.b-item-price').value = '100';
    gst(row).value = '';
    document.getElementById('billVendor').add(new Option('Acme', 'Acme', true, true));
    document.querySelector('#billForm [name="billNumber"]').value = 'V-8';

    await submit('billForm');

    expect(JSON.parse(sentBy('saveBill').items)[0].gst).toBe(0);
  });
});

describe('phone', () => {
  const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  beforeAll(() => {
    document.body.innerHTML = `<div id="mapp-sheet-backdrop"></div><div id="mapp-toast-stack"></div>${
      fs.readFileSync(path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8')}`;
    window.HTMLElement.prototype.scrollIntoView = () => {};
    eval([
      read('api.js').replace(/^const Api = /m, 'global.Api = '),
      'global.escapeHtml = escapeHtml;',
      'global.toNumber = toNumber;',
      'global.dateToInputValue = dateToInputValue;'
    ].join('\n'));
    eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
    MApp.Api.call = jest.fn(async () => ({ success: true, data: [] }));
    MApp.Api.callCached = MApp.Api.call;
  });

  test.each([
    ['as it starts', undefined, 18], ['typed', '5', 5], ['zero', '0', 0], ['emptied', '', 0]
  ])('GST %s', async (_what, typed, sent) => {
    Api.mutateWithId = jest.fn(async () => ({ success: false, message: 'stop here' }));
    await MApp.Bill.openForm({
      billNumber: 'V-7', vendor: 'Acme', billDate: '20/12/2026', billDateRaw: '2026-12-20', billType: 'GOODS', items: []
    });
    MApp.Bill.lines = [{ ...MApp.Bill._blankLine(), name: 'Rim', size: '26', qty: 1, price: 100 }];
    if (typed !== undefined) MApp.Bill.updateLine(0, 'gst', typed);

    await MApp.Bill.saveBill();
    await flush();

    const [, , payload] = Api.mutateWithId.mock.calls.find(([method]) => method === 'saveBill');
    const items = typeof payload.items === 'string' ? JSON.parse(payload.items) : payload.items;
    expect(items[0].gst).toBe(sent);
  });
});
