/**
 * Goods made in-house go back to a vendor from the Warehouse Pool.
 *
 * A painted frame lives in a Warehouse Pool bucket, but the Return form knew
 * only Items Stock: a frame sent back to the painter came off Items Stock,
 * where there never was one, and stayed in the pool. The form has a second
 * table for processed items now, the one Log Wastage has.
 *
 * The real page, opened and submitted; only the server's answers are
 * replaced.
 */

'use strict';

const { mountDesktop, resetDesktop, flush, submit, sentBy } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const SEP = '␟';
const POOL = [
  { outputItemName: 'Painted Frame', processId: 'PRC-1', productTag: '', color: 'Red', availableQty: 7, countsTowardTotal: true },
  { outputItemName: 'Painted Frame', processId: 'PRC-1', productTag: 'PRD-1', color: 'Blue', availableQty: 42, countsTowardTotal: true },
  { outputItemName: 'Painted Frame', processId: 'PRC-1', productTag: '', color: 'Kit Bag', availableQty: 10, countsTowardTotal: false },
  { outputItemName: 'Fitted Rim', processId: 'PRC-1', productTag: '', color: '', availableQty: 30, countsTowardTotal: true }
];
const RIM = {
  sourceType: 'ITEM', name: 'Rim', size: '26', narration: 'ED black', unit: 'Pcs', qty: 2, price: 100, reason: 'Bent',
  color: '', productTag: ''
};
const FRAME = {
  sourceType: 'POOL', name: 'Painted Frame', size: '', narration: '', unit: 'Pcs', qty: 3, price: 40, reason: 'Paint run',
  color: 'Blue', productTag: 'PRD-1'
};
const RETURN = {
  returnNumber: 'RET-1', returnDate: '20/12/2026', returnDateRaw: '2026-12-20', vendor: 'Acme', contact: '',
  billNumber: '', remarks: '', totalQty: 5, totalAmount: 320, version: 'v1', items: [RIM, FRAME]
};

let asked;
let errors;

const itemRow = () => document.querySelector('#returnItemsBody tr:last-child');
const poolRow = () => document.querySelector('#returnPoolItemsBody tr:last-child');
const fill = (row, values) => Object.entries(values).forEach(([cls, value]) => {
  const box = row.querySelector(`.${cls}`);
  box.value = value;
  box.dispatchEvent(new Event('input', { bubbles: true }));
});
const newReturn = async () => {
  await App.Return.openReturnModal();
  await flush();
  document.getElementById('returnVendor').innerHTML = '<option value="Acme" selected>Acme</option>';
};
const sentItems = () => JSON.parse(sentBy('saveReturn').items);

beforeAll(() => mountDesktop());
beforeEach(() => {
  resetDesktop({ success: true, data: { returnNumber: 'RET-2' }, message: 'Return RET-2 logged.' });
  const other = Api.call;
  Api.call = jest.fn(async method => (method === 'getWarehousePoolData'
    ? { success: true, data: POOL } : other(method)));
  asked = [];
  App.Utils.confirmAction = (message, proceed) => { asked.push(message); proceed(); };
  errors = [];
  App.Utils.showToast = (message, isError) => { if (isError) errors.push(message); };
});

describe('a return from the Warehouse Pool', () => {
  beforeEach(newReturn);

  test('starts with none, offers what the pool holds, and lets the last row go', async () => {
    const hint = document.getElementById('returnPoolEmptyHint');
    expect(document.querySelectorAll('#returnPoolItemsBody tr')).toHaveLength(0);
    expect(hint.style.display).toBe('');

    App.Return.addPoolRow();
    expect(hint.style.display).toBe('none');
    poolRow().querySelector('.wp-item-name').click();
    const offered = [...document.querySelectorAll('#kwSuggestMenu .kw-suggest-option')];
    expect(offered.map(o => o.textContent.replace(/\s+/g, ' ').trim())).toEqual([
      'Fitted Rim Fitting · 30 available', 'Painted Frame Fitting · 49 available'
    ]);

    fill(poolRow(), { 'wp-item-name': 'Painted Frame' });
    expect([...poolRow().querySelectorAll('.wp-bucket option')].map(o => o.textContent))
      .toEqual(['Choose a colour…', 'Blue · Product PRD-1 — 42 available', 'Red — 7 available']);

    poolRow().querySelector('.wp-remove').click();
    expect(poolRow()).toBeNull();
    expect(hint.style.display).toBe('');
  });

  test('can be nothing else: the blank Items Stock row does not stop it', async () => {
    App.Return.addPoolRow();
    fill(poolRow(), { 'wp-item-name': 'Painted Frame', 'wp-qty': '3', 'wp-price': '40', 'wp-reason': 'Paint run' });
    poolRow().querySelector('.wp-bucket').value = `PRD-1${SEP}Blue`;

    expect(document.getElementById('returnForm').checkValidity()).toBe(true);
    await submit('returnForm');

    expect(errors).toEqual([]);
    expect(sentItems()).toEqual([{
      sourceType: 'POOL', name: 'Painted Frame', productTag: 'PRD-1', color: 'Blue', qty: 3, unit: 'Pcs', price: 40,
      reason: 'Paint run'
    }]);
    expect(asked[0]).toContain('It will be taken off the Warehouse Pool.');
  });

  test('can hold raw material too, and the question names both places', async () => {
    fill(itemRow(), { 'r-item-name': 'Rim', 'r-item-size': '26', 'r-item-qty': '2', 'r-item-price': '100' });
    App.Return.addPoolRow();
    fill(poolRow(), { 'wp-item-name': 'Fitted Rim', 'wp-qty': '1' });
    await submit('returnForm');

    expect(sentItems().map(i => [i.sourceType, i.name, i.color])).toEqual([
      ['ITEM', 'Rim', undefined], ['POOL', 'Fitted Rim', '']
    ]);
    expect(asked[0]).toContain('It will be taken off Items Stock and the Warehouse Pool.');
  });

  test('raw material alone still comes off Items Stock', async () => {
    fill(itemRow(), { 'r-item-name': 'Rim', 'r-item-size': '26', 'r-item-qty': '2' });
    await submit('returnForm');
    expect(sentItems().map(i => i.sourceType)).toEqual(['ITEM']);
    expect(asked[0]).toContain('It will be taken off Items Stock.');
  });

  test.each([
    ['with no colour chosen', () => {
      App.Return.addPoolRow();
      fill(poolRow(), { 'wp-item-name': 'Painted Frame', 'wp-qty': '3' });
    }, 'Choose which colour of "Painted Frame" was returned.'],
    ['with an item the pool does not hold', () => {
      App.Return.addPoolRow();
      fill(poolRow(), { 'wp-item-name': 'Mystery Frame', 'wp-qty': '3' });
    }, '"Mystery Frame" is not in the Warehouse Pool. Pick it from the list.'],
    ['with no quantity', () => {
      App.Return.addPoolRow();
      fill(poolRow(), { 'wp-item-name': 'Painted Frame' });
      poolRow().querySelector('.wp-bucket').value = `${SEP}Red`;
    }, 'Enter a quantity for "Painted Frame (Red)".'],
    ['with a quantity and no item', () => {
      App.Return.addPoolRow();
      fill(poolRow(), { 'wp-qty': '3' });
    }, 'One row has no item. Choose its item, or remove the row.'],
    ['of raw material with no quantity', () => fill(itemRow(), { 'r-item-name': 'Rim' }), 'Enter a quantity for "Rim".'],
    ['of raw material with no item', () => fill(itemRow(), { 'r-item-qty': '2' }),
      'One row has no item. Choose its item, or remove the row.'],
    ['of nothing', () => {}, 'Please add at least one item to the return.']
  ])('a row %s is not saved, and says why', async (_what, make, message) => {
    make();
    await submit('returnForm');
    expect(errors).toEqual([message]);
    expect(sentBy('saveReturn')).toBeUndefined();
  });

  test('is gone from the form once it is saved, ready for the next return', async () => {
    App.Return.addPoolRow();
    fill(poolRow(), { 'wp-item-name': 'Fitted Rim', 'wp-qty': '1' });
    await submit('returnForm');
    expect(sentBy('saveReturn')).toBeDefined();
    expect(poolRow()).toBeNull();
    expect(document.getElementById('returnPoolEmptyHint').style.display).toBe('');
  });
});

describe('a return that holds pool goods', () => {
  beforeEach(() => {
    App.State.globalReturns = [RETURN];
    App.State.filteredReturns = [RETURN];
  });

  test('opens with each line in its own table, and saves back as it was', async () => {
    await App.Return.openEditModal(0);
    await flush();
    expect([...document.querySelectorAll('#returnItemsBody .r-item-name')].map(i => i.value)).toEqual(['Rim']);
    expect([...document.querySelectorAll('#returnPoolItemsBody .wp-item-name')].map(i => i.value)).toEqual(['Painted Frame']);

    await submit('returnForm');
    const [rim, frame] = sentItems();
    const { color, productTag, ...raw } = RIM;
    expect(rim).toEqual(raw);
    const { size, narration, ...made } = FRAME;
    // No narration box in that table, so none is sent: the server keeps it.
    expect(frame).toEqual(made);
  });

  test('of nothing but pool goods opens with a blank Items Stock row, ignored on save', async () => {
    App.State.globalReturns = [{ ...RETURN, items: [FRAME] }];
    await App.Return.openEditModal(0);
    await flush();
    expect(document.querySelectorAll('#returnItemsBody tr')).toHaveLength(1);
    await submit('returnForm');
    expect(sentItems().map(i => i.sourceType)).toEqual(['POOL']);
  });

  test('keeps a colour the pool has lost since', async () => {
    App.State.globalReturns = [{ ...RETURN, items: [{ ...FRAME, color: 'Green', productTag: '' }] }];
    await App.Return.openEditModal(0);
    await flush();
    expect(poolRow().querySelector('.wp-bucket').selectedOptions[0].textContent).toBe('Green — no longer in the pool');
    await submit('returnForm');
    expect(sentItems()[0].color).toBe('Green');
  });

  test('a new return after it starts empty again', async () => {
    await App.Return.openEditModal(0);
    await flush();
    await newReturn();
    expect(poolRow()).toBeNull();
  });

  test('shows its colour in the list, and where the goods came from', () => {
    App.Return.renderTable();
    const row = document.querySelector('#returnTableBody tr');
    expect(row.textContent).toContain('Painted Frame (3 Pcs) Blue Pool');
    expect(row.textContent).toContain('Rim [26] (2 Pcs)');
  });

  test('is found by the colour, and by "pool"', () => {
    const other = { ...RETURN, returnNumber: 'RET-9', items: [RIM] };
    App.State.globalReturns = [RETURN, other];
    const found = term => { App.Return.filterData(term); return App.State.filteredReturns.map(r => r.returnNumber); };
    expect(found('blue')).toEqual(['RET-1']);
    expect(found('pool')).toEqual(['RET-1']);
    expect(found('rim')).toEqual(['RET-1', 'RET-9']);
  });
});

describe('the Goods Return Note', () => {
  const deps = { esc: s => String(s), nameCase: s => s };

  test('names the colour and product of goods made in-house', () => {
    expect(PrintTemplates.returnNote(RETURN, deps)).toContain('>Painted Frame (Blue · PRD-1)</td>');
  });

  test('prints raw material as before', () => {
    expect(PrintTemplates.returnNote(RETURN, deps)).toContain('>Rim</td>');
  });
});
