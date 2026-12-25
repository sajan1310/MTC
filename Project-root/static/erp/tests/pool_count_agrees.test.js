/**
 * A Warehouse Pool count that agrees with the book can be recorded.
 *
 * The cell on the desktop dropped it without a word, so the pool went on
 * starting from an older count. Clicking into the cell and away again is
 * still only a look.
 */

'use strict';

const { mountDesktop, resetDesktop, flush } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const BUCKET = {
  outputItemName: '5% Frame', processId: 'PRC-1', productTag: '', color: 'Red',
  producedQty: 50, consumedQty: 30, availableQty: 20
};
const ANSWER = {
  success: true,
  message: 'Counted 20, the same as the book. The Warehouse Pool starts from this count.',
  data: { oldAvailableQty: 20, newAvailableQty: 20, appliedDelta: 0, producedQty: 20 }
};

let asked;
function openCell(qty = 20) {
  App.State.globalWarehousePool = [{ ...BUCKET, availableQty: qty }];
  document.getElementById('poolCell')?.remove();
  const table = document.createElement('table');
  table.id = 'poolCell';
  const enc = ['5% Frame', 'PRC-1', '', 'Red'].map(encodeURIComponent);
  table.innerHTML = `<tr><td data-pool-field="produced">50</td><td class="qty">${App.Stock._poolStockSpan(qty, ...enc)}</td></tr>`;
  document.body.appendChild(table);
  table.querySelector('.pool-stock-display').click();
  return table.querySelector('.qty input');
}
const press = (input, key) => {
  input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  return flush();
};
const shown = () => document.querySelector('#poolCell .pool-stock-display')?.textContent;

beforeAll(() => mountDesktop());
beforeEach(() => {
  resetDesktop(ANSWER);
  asked = [];
  App.Utils.confirmAction = jest.fn((message, proceed) => { asked.push(message); proceed(); });
});

test('Enter on the same figure asks, records the count and says so', async () => {
  await press(openCell(), 'Enter');

  expect(asked).toEqual(['Record a count of 20 for 5% Frame · Red? It agrees with the pool, which starts from this count.']);
  expect(Api.mutate.mock.calls.map(c => c.slice(0, 6))).toEqual([
    ['adjustWarehousePoolManually', '5% Frame', 'PRC-1', '', 'Red', 20]
  ]);
  expect(App.Utils.showToast).toHaveBeenCalledWith(ANSWER.message);
  expect(shown()).toBe('20');
  expect(document.querySelector('#poolCell [data-pool-field="produced"]').textContent).toBe('20');
});

test('no is no, and leaving the cell is only a look', async () => {
  App.Utils.confirmAction = jest.fn();
  await press(openCell(), 'Enter');
  openCell().dispatchEvent(new Event('blur'));
  await flush();

  expect(App.Utils.confirmAction).toHaveBeenCalledTimes(1);
  expect(Api.mutate).not.toHaveBeenCalled();
  expect(shown()).toBe('20');
});

test('a shortfall is not a count', async () => {
  await press(openCell(-4), 'Enter');

  expect(asked).toEqual([]);
  expect(Api.mutate).not.toHaveBeenCalled();
});

test('another figure is saved as before, without a question', async () => {
  const input = openCell();
  input.value = '18';
  await press(input, 'Enter');

  expect(asked).toEqual([]);
  expect(Api.mutate.mock.calls[0][5]).toBe(18);
});
