/**
 * A Labor Job bill's lines survive an edit on the desktop.
 *
 * A row with no process chosen is left out of what the form sends. A saved
 * line whose process had been switched off since opened with nothing chosen,
 * so correcting a remark dropped the line: a bill of 40 and 25 pieces for
 * Rs 1,100 was saved as 40 for Rs 600, and the 25 left the Warehouse Pool.
 * And a line's colour came with the process's colour list, so a bill saved
 * before that had loaded lost the colour.
 *
 * Mounted from the real partials, the way bill_pool_choice.test.js does.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const PARTIAL = f => fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', f), 'utf8');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function loadBill() {
  // eslint-disable-next-line no-eval
  eval([
    read('api.js'),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.todayIso = todayIso;',
    'global.formatItemsPreview = formatItemsPreview;',
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval([
    read('core.js').replace(/^const App = /m, 'global.App = '),
    'global.$ = $;',
    'global.$$ = $$;',
    'global.safeModalShow = safeModalShow;',
    'global.safeModalHide = safeModalHide;',
    'global.setDisabled = setDisabled;',
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval(read('bill.js'));
}

const flush = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

const PROCESSES = [
  { processId: 'P1', processName: 'Painting', outputItemName: 'Painted Frame', active: true },
  { processId: 'P2', processName: 'Chroming', outputItemName: 'Chromed Rim', active: false },
  { processId: 'P3', processName: 'Buffing', outputItemName: 'Buffed Rim', active: false },
];

const line = over => ({
  name: 'Painted Frame', size: '', narration: '', unit: 'Pcs', qty: 40, price: 15, gstRatePct: 0,
  poNumber: 'DIRECT', processName: 'Painting', color: '', ...over,
});

const BILL = items => ({
  billNumber: 'L-1', vendor: 'Guru', contact: '', billDate: '20/12/2026', billDateRaw: '2026-12-20', remarks: 'first',
  issuingParty: '', manufacturingVendor: '', billType: 'LABOR', addToPool: true, items,
});

describe('a Labor Job bill on the desktop', () => {
  beforeEach(() => {
    jest.resetModules();
    document.body.innerHTML = PARTIAL('vendors.html') + PARTIAL('bill_ledger.html');
    loadBill();
    const ready = { ensureLoaded: async () => {} };
    Object.assign(App, { Process: ready, Contractor: ready, Color: ready, PO: ready, Vendor: ready, Item: ready });
    App.State.globalProcesses = PROCESSES;
    App.State.globalColors = [];
    App.Utils.showToast = jest.fn();
    App.Utils.confirmAction = jest.fn((_message, yes) => yes());
    App.Bill.flushPendingAutoMatch = jest.fn(async () => {});
    global.Api = {
      call: jest.fn(async () => ({ success: true, data: [] })),
      mutate: jest.fn(async () => ({ success: false, message: 'stop here' })),
    };
  });

  afterEach(() => { delete global.Api; });

  const open = async bill => {
    App.State.globalBills = [bill];
    App.State.filteredBills = App.State.globalBills;
    await App.Bill.openEditModal(0);
    await flush();
  };
  const sent = () => App.Bill.serializeForm().items.map(i => [i.processName, i.name, i.color, i.qty]);

  test('a line keeps a process switched off since it was saved', async () => {
    await open(BILL([line(), line({ processName: 'Chroming', name: 'Chromed Rim', qty: 25 })]));

    expect(sent()).toEqual([
      ['Painting', 'Painted Frame', '', 40],
      ['Chroming', 'Chromed Rim', '', 25],
    ]);
  });

  test('a switched-off process is offered to no other line', async () => {
    await open(BILL([line(), line({ processName: 'Chroming', name: 'Chromed Rim', qty: 25 })]));

    const offered = [...document.querySelectorAll('.b-process-select')].map(sel => [...sel.options].map(o => o.value));
    expect(offered).toEqual([['', 'P1'], ['', 'P1', 'P2']]);
  });

  test('a saved colour is on the line before the colour list has loaded', async () => {
    Api.call = jest.fn(method => (method === 'getProcessColorGroups'
      ? new Promise(() => {}) // never answers
      : Promise.resolve({ success: true, data: [] })));

    await open(BILL([line({ color: 'Red' })]));

    expect(sent()).toEqual([['Painting', 'Painted Frame', 'Red', 40]]);
  });

  test('a row with no process chosen stops the save instead of leaving the bill', async () => {
    document.dispatchEvent(new Event('DOMContentLoaded'));
    // A process deleted since: nothing in the list to choose for this line.
    await open(BILL([line(), line({ processName: 'Gone', name: 'Gone Rim', qty: 25 })]));

    document.getElementById('billForm').dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();

    expect(App.Utils.showToast).toHaveBeenCalledWith(expect.stringContaining('Choose a Processed Item on every line'), true);
    expect(Api.mutate).not.toHaveBeenCalled();
  });

  test('with every process chosen it goes through', async () => {
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await open(BILL([line(), line({ processName: 'Chroming', name: 'Chromed Rim', qty: 25 })]));

    document.getElementById('billForm').dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();

    expect(Api.mutate).toHaveBeenCalledWith('saveBill', expect.objectContaining({ billType: 'LABOR' }));
    expect(JSON.parse(Api.mutate.mock.calls[0][1].items)).toHaveLength(2);
  });
});
