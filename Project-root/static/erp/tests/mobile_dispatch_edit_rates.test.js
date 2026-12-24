/**
 * Editing a dispatch on the phone leaves its rates alone.
 *
 * The phone's dispatch form has no rate box. It dropped each line's rate as
 * it opened and sent none back, which was saved as 0: with only the GR
 * number changed, 12 x 4,321.75 became 12 x 0. It also sent the lines in the
 * order the list has them, newest first, so every edit turned the bill round.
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

const row = over => ({
  lineId: 1, dispatchNumber: 'DSP-9', dispatchDate: '20/12/2026', dateRaw: '2026-12-20', clientName: 'Acme',
  orderNumber: '', productId: 'P1', productName: 'City 26', qty: 12, rate: 4321.75, amount: 51861,
  transport: '', remarks: '', invoiceNumber: '', privateMark: '', grNumber: '', logisticsContractor: '', ...over,
});

describe('MApp.Dispatch: editing', () => {
  let sent;

  beforeEach(() => {
    jest.resetModules();
    global.fetch = jest.fn();
    document.body.innerHTML = `
      <div id="mapp-sheet-backdrop"></div>
      <div id="mapp-toast-stack"></div>
      <div class="mb-sheet" id="sheet-new-dispatch">
        <h2></h2>
        <div id="new-dispatch-body"></div>
        <button id="new-dispatch-save-btn"></button>
      </div>`;
    loadMobile();
    MApp.Sheet._stack = [];
    MApp.Dispatch.clients = [{ name: 'Acme' }];
    MApp.Dispatch.load = jest.fn(async () => {});
    MApp.Api.call = jest.fn(async method => (method === 'getReadyToDispatchData'
      ? { success: true, data: [{ productId: 'P1', productName: 'City 26', readyQty: 5 }, { productId: 'P2', productName: 'Swan 24', readyQty: 7 }] }
      : { success: true, data: [] }));
    sent = null;
    Api.mutateWithId = jest.fn(async (_method, _id, formData) => {
      sent = { ...formData, lines: JSON.parse(formData.lines) };
      return { success: false, message: 'stop here' };
    });
    // Newest line first, as getDispatchData returns them.
    MApp.Dispatch.dispatches = [
      row({ lineId: 32, productId: 'P2', productName: 'Swan 24', qty: 5, rate: 3900 }),
      row({ lineId: 31 }),
    ];
  });

  test('a changed GR number is all that changes', async () => {
    await MApp.Dispatch.openEditSheet('DSP-9');
    document.getElementById('dispatch-gr-number').value = 'GR-55';
    await MApp.Dispatch.save();

    expect(sent.grNumber).toBe('GR-55');
    expect(sent.lines).toEqual([
      { productId: 'P1', productName: 'City 26', qty: 12, rate: 4321.75 },
      { productId: 'P2', productName: 'Swan 24', qty: 5, rate: 3900 },
    ]);
  });

  test('a rate does not follow the line to another product', async () => {
    await MApp.Dispatch.openEditSheet('DSP-9');
    MApp.Picker.open = jest.fn(async () => ({ value: 'P2', label: 'Swan 24' }));
    await MApp.Dispatch.pickLineProduct(0);
    await MApp.Dispatch.save();

    expect(sent.lines[0]).toEqual({ productId: 'P2', productName: 'Swan 24', qty: 12 });
  });

  test('picking the same product again keeps its rate', async () => {
    await MApp.Dispatch.openEditSheet('DSP-9');
    MApp.Picker.open = jest.fn(async () => ({ value: 'P1', label: 'City 26' }));
    await MApp.Dispatch.pickLineProduct(0);
    await MApp.Dispatch.save();

    expect(sent.lines[0].rate).toBe(4321.75);
  });
});
