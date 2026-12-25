/**
 * A PI / Estimate saved by someone who has Clients but not Dispatch.
 *
 * The save reads Ready to Dispatch again. A role without the Dispatch page was
 * refused it, and saw "Not authorized to call getReadyToDispatchData." in red
 * over an order that had been saved.
 */

'use strict';

const { mountDesktop, resetDesktop, flush, submit } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const ORDER = {
  orderNumber: 'PI-1', orderDate: '20/12/2026', clientName: 'Rita', status: 'Estimate',
  lines: [{ productId: 'PRD-1', productName: 'Bicycle', qty: 4 }]
};

beforeAll(() => {
  global.CSS = { escape: String }; // jsdom has none
  mountDesktop();
});
beforeEach(() => {
  resetDesktop({ success: true, message: 'Updated.', data: { orderNumber: 'PI-1', order: { ...ORDER } } });
  App.State.globalOrders = [{ ...ORDER }];
});
afterEach(() => {
  document.head.querySelector('meta[name="current-user-access"]')?.remove();
  document.getElementById('btn-dispatchTab')?.remove();
});

const read = () => Api.call.mock.calls.map(([method]) => method);

test.each([
  ['a role with Clients alone', { limited: true, dispatch: false }, false],
  ['a role with Dispatch too', { limited: true, dispatch: true }, true],
  ['a built-in role', { limited: false, dispatch: true }, true]
])('%s', async (_who, { limited, dispatch }, asks) => {
  document.head.insertAdjacentHTML('beforeend',
    `<meta name="current-user-access" content="${limited ? 'limited' : 'full'}">`);
  if (dispatch) document.body.insertAdjacentHTML('beforeend', '<button id="btn-dispatchTab"></button>');

  App.Client.openEditOrderModal(0);
  await flush();
  Api.call.mockClear();
  await submit('clientOrderForm');

  expect(Api.mutate.mock.calls.map(([method]) => method)).toEqual(['saveClientOrder']);
  expect(read().includes('getReadyToDispatchData')).toBe(asks);
  expect(App.Utils.showToast.mock.calls.map(([message, isError]) => [message, isError])).toEqual([['Updated.', false]]);
});
