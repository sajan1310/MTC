/**
 * The PI / Estimate a dispatch goes out on, in both shells.
 *
 * The phone's was typed by hand. A wrong number was saved, and so was
 * another client's order: 2 sent to a stranger on it, and the owner's own 5
 * were refused as more than the order had left. Both shells now offer the
 * orders themselves, with what is still to send on each.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const line = (productId, productName, qty) => ({ productId, productName, qty });
const ORDERS = [
  { orderNumber: 'ORD-1', clientName: 'Rita', status: 'Order Confirmed', lines: [line('P1', 'City 26', 10), line('P2', 'Swan 24', 4)] },
  { orderNumber: 'ORD-2', clientName: 'rita ', status: 'Order Confirmed', lines: [line('P1', 'City 26', 5)] },
  { orderNumber: 'ORD-3', clientName: 'Sunil', status: 'Order Confirmed', lines: [line('P1', 'City 26', 3), line('P1', 'City 26', 6)] },
  { orderNumber: 'ORD-4', clientName: 'Rita', status: 'Estimate', lines: [line('P1', 'City 26', 7)] },
  { orderNumber: 'ORD-5', clientName: 'Rita', status: 'Cancelled', lines: [line('P1', 'City 26', 8)] }
];
const sent = (dispatchNumber, orderNumber, productId, qty, over) => ({
  lineId: 1, dispatchNumber, orderNumber, productId, productName: 'City 26', qty, rate: 9,
  dispatchDate: '20/12/2026', dateRaw: '2026-12-20', clientName: 'Rita', ...over
});
// ORD-1 has 4 of City 26 left, ORD-2 nothing, ORD-3 all but its first 4.
const DISPATCHES = [
  sent('DSP-1', 'ORD-1', 'P1', 6), sent('DSP-2', 'ORD-2', 'P1', 5), sent('DSP-3', 'ord-3', 'p1', 4, { clientName: 'Sunil' })
];

function load(...files) {
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.dateToInputValue = dateToInputValue;',
    read('print-templates.js').replace(/^const PrintTemplates = /m, 'global.PrintTemplates = '),
    ...files
  ].join('\n'));
}

describe('the phone', () => {
  let form;
  let offered;

  beforeEach(() => {
    jest.resetModules();
    global.fetch = jest.fn();
    document.body.innerHTML = `
      <div id="mapp-sheet-backdrop"></div><div id="mapp-toast-stack"></div>
      <div class="mb-sheet" id="sheet-new-dispatch"><h2></h2><div id="new-dispatch-body"></div><button id="new-dispatch-save-btn"></button></div>`;
    load(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
    MApp.Sheet._stack = [];
    MApp.Dispatch.clients = [{ name: 'Rita' }, { name: 'Sunil' }];
    MApp.Dispatch.dispatches = DISPATCHES;
    MApp.Dispatch.load = jest.fn(async () => {});
    MApp.Api.call = jest.fn(async method => ({ success: true, data: method === 'getClientOrdersData' ? ORDERS : [] }));
    form = null;
    Api.mutateWithId = jest.fn(async (_method, _id, formData) => { form = formData; return { success: false, message: 'stop here' }; });
  });

  const pick = async (what, value) => {
    MApp.Picker.open = jest.fn(async options => {
      offered = options;
      return options.items.find(i => i.value === value) || null;
    });
    await MApp.Dispatch[what]();
  };
  const field = id => document.getElementById(id).textContent;
  const save = async () => {
    MApp.Dispatch.lines = [{ productId: 'P1', productName: 'City 26', qty: 2 }];
    await MApp.Dispatch.save();
    return form;
  };

  test('offers the orders that still have something to send, and what', async () => {
    await MApp.Dispatch.openNewDispatchSheet();
    await pick('pickOrder', null);
    expect(offered.items.map(i => [i.value, i.sublabel])).toEqual([
      ['', undefined],
      ['ORD-1', 'Rita · City 26: 4 pending · Swan 24: 4 pending'],
      ['ORD-3', 'Sunil · City 26: 5 pending']
    ]);
    expect(field('dispatch-order-field')).toBe('Direct supply (no order)');
  });

  test('only the chosen client\'s, and says so when there is none', async () => {
    await MApp.Dispatch.openNewDispatchSheet();
    await pick('pickClient', 'Rita');
    await pick('pickOrder', null);
    expect(offered.items.map(i => i.value)).toEqual(['', 'ORD-1']);
    expect(offered.hint).toBe('');

    MApp.Dispatch.orders = MApp.Dispatch.orders.filter(o => o.clientName !== 'Rita');
    await pick('pickOrder', null);
    expect(offered.items.map(i => i.value)).toEqual(['']);
    expect(offered.hint).toBe('Rita has no confirmed PI / Estimate with anything left to send.');
  });

  test('choosing one fills in its client, and both are sent', async () => {
    await MApp.Dispatch.openNewDispatchSheet();
    await pick('pickOrder', 'ORD-3');
    expect([field('dispatch-client-field'), field('dispatch-order-field')]).toEqual(['Sunil', 'ORD-3']);
    expect(await save()).toMatchObject({ clientName: 'Sunil', orderNumber: 'ORD-3' });
  });

  test('another client takes the order away with it, the same one does not', async () => {
    await MApp.Dispatch.openNewDispatchSheet();
    await pick('pickOrder', 'ORD-1');
    await pick('pickClient', 'Rita');
    expect(field('dispatch-order-field')).toBe('ORD-1');
    await pick('pickClient', 'Sunil');
    expect(field('dispatch-order-field')).toBe('Direct supply (no order)');
    expect(await save()).toMatchObject({ clientName: 'Sunil', orderNumber: '' });
  });

  test('an edit keeps the order it has, and counts its own goods as still to send', async () => {
    await MApp.Dispatch.openEditSheet('DSP-2');
    expect(field('dispatch-order-field')).toBe('ORD-2');
    await pick('pickOrder', null);
    expect(offered.items.map(i => i.value)).toEqual(['', 'ORD-1', 'ORD-2']);
    expect(offered.selectedValue).toBe('ORD-2');
    expect(await save()).toMatchObject({ clientName: 'Rita', orderNumber: 'ORD-2', existingDispatchNumber: 'DSP-2' });
  });

  test('a number typed before there was a list stays until another is chosen', async () => {
    MApp.Dispatch.dispatches = [sent('DSP-9', 'ORD-NOPE', 'P1', 2)];
    await MApp.Dispatch.openEditSheet('DSP-9');
    await pick('pickOrder', null);
    expect(offered.items.map(i => i.value)).toEqual(['', 'ORD-1', 'ORD-2', 'ORD-NOPE']);
    expect(await save()).toMatchObject({ orderNumber: 'ORD-NOPE' });
    await pick('pickOrder', '');
    expect(await save()).toMatchObject({ clientName: 'Rita', orderNumber: '' });
  });

  test('a form filled in again after a save starts without the last order', async () => {
    await MApp.Dispatch.openNewDispatchSheet();
    await pick('pickOrder', 'ORD-1');
    Api.mutateWithId = jest.fn(async () => ({ success: true, data: {}, message: 'Saved.' }));
    await save();
    expect(MApp.Dispatch.selection).toEqual({ clientName: '', orderNumber: '', logisticsContractor: '' });
    expect(field('dispatch-order-field')).toBe('Direct supply (no order)');
  });
});

describe('the desktop', () => {
  const options = () => [...document.getElementById('dispatchOrderSelect').options].slice(1)
    .map(o => o.textContent.replace(/\s+/g, ' ').trim());

  beforeEach(() => {
    document.body.innerHTML = '<input id="dispatchNumberHidden"><select id="dispatchOrderSelect"></select>';
    global.App = {
      State: { globalOrders: ORDERS, globalDispatch: DISPATCHES },
      Utils: { formatNameCase: v => v.trim(), matchesKeywords: () => true },
      Production: { formatQty: v => String(v) }
    };
    load(read('dispatch.js').split(/^document\.addEventListener|^\$\(/m)[0]);
  });

  test('lists each product still to send, two lines of one filled in turn', () => {
    App.Dispatch.populateDispatchOrderSelect('');
    expect(options()).toEqual([
      'ORD-1 - Rita - City 26 (Pending: 4)', 'ORD-1 - Rita - Swan 24 (Pending: 4)', 'ORD-3 - Sunil - City 26 (Pending: 5)'
    ]);
  });

  test('an edit counts its own goods as still to send', () => {
    document.getElementById('dispatchNumberHidden').value = 'DSP-2';
    App.Dispatch.populateDispatchOrderSelect('ORD-2|P1');
    expect(options()).toContain('ORD-2 - rita - City 26 (Pending: 5)');
    expect(document.getElementById('dispatchOrderSelect').value).toBe('ORD-2|P1');
  });
});

describe('how far an order has got', () => {
  beforeEach(() => load());
  const status = (dispatches, over) => PrintTemplates.orderStatus({ ...ORDERS[0], ...over }, dispatches).label;

  test('goes by each product on it, not by the total', () => {
    expect(status([])).toBe('Order Confirmed');
    expect(status([], { lines: [{ ...line('P1', 'City 26', 10), productionPushed: true }] })).toBe('In Production');
    expect(status([sent('D', 'ORD-1', 'P1', 14)])).toBe('Partially Dispatched');
    // 10 of the first, and 4 of something the order doesn't have.
    expect(status([sent('D', 'ORD-1', 'P1', 10), sent('D', 'ORD-1', 'P9', 4)])).toBe('Partially Dispatched');
    expect(status([sent('D', 'ORD-1', 'P9', 14)])).toBe('Order Confirmed');
    expect(status([sent('D', 'ORD-1', 'P1', 10), sent('D', 'ord-1', 'p2', 4)])).toBe('Dispatched');
    expect(status([sent('D', 'ORD-1', 'P1', 10)], { status: 'Cancelled' })).toBe('Cancelled');
  });

  test('two lines of one product are one total', () => {
    const pending = PrintTemplates.pendingOrderLines(null, { orders: [ORDERS[2]], dispatches: [sent('D', 'ORD-3', 'P1', 7)] }, {});
    expect(pending.map(p => [p.orderedQty, p.dispatchedQty, p.pendingQty, p.label])).toEqual([[6, 4, 2, 'Partially Dispatched']]);
  });
});
