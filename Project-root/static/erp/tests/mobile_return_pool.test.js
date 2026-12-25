/**
 * Goods made in-house go back to a vendor from the Warehouse Pool, on the
 * phone.
 *
 * The phone half of return_pool.test.js: the Log Return form has the
 * "+ Add from Warehouse Pool" lines of the Log Wastage form.
 *
 * Mounted from the real page; only the server's answers are replaced.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// See mobile_record_versions.test.js.
jest.setTimeout(30000);

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const VIEWS = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8');

const POOL = [
  { outputItemName: 'Painted Frame', processId: 'P1', productTag: '', color: 'Red', availableQty: 7, countsTowardTotal: true },
  { outputItemName: 'Painted Frame', processId: 'P1', productTag: 'PRD-1', color: 'Blue', availableQty: 42, countsTowardTotal: true },
  { outputItemName: 'Painted Frame', processId: 'P1', productTag: '', color: 'Kit Bag', availableQty: 10, countsTowardTotal: false },
  { outputItemName: 'Fitted Rim', processId: 'P2', productTag: '', color: '', availableQty: 30, countsTowardTotal: true }
];
const RIM = { sourceType: 'ITEM', name: 'Rim', size: '26', narration: 'ED black', unit: 'Pcs', qty: 2, price: 100, reason: 'Bent' };
const FRAME = {
  sourceType: 'POOL', name: 'Painted Frame', color: 'Blue', productTag: 'PRD-1', unit: 'Pcs', qty: 3, price: 40,
  reason: 'Paint run'
};

let poolAnswer;
let sent;

beforeEach(() => {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `<div id="mapp-sheet-backdrop"></div><div id="mapp-toast-stack"></div>${VIEWS}`;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.dateToInputValue = dateToInputValue;'
  ].join('\n'));
  eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
  MApp.Sheet._stack = [];
  MApp.Returns.load = jest.fn(async () => {});

  poolAnswer = async () => ({ success: true, data: POOL });
  MApp.Api.call = jest.fn(async method => {
    if (method === 'getWarehousePoolData') return poolAnswer();
    if (method === 'getItemsData') return { success: true, data: [{ name: 'Rim', size: '26', baseUnit: 'Pcs' }] };
    return { success: true, data: [] };
  });
  MApp.Api.callCached = jest.fn(async () => ({
    success: true, data: [{ processId: 'P1', processName: 'Painting' }, { processId: 'P2', processName: 'Rim Fitting' }]
  }));
  sent = null;
  Api.mutateWithId = jest.fn(async (_method, _id, formData) => {
    sent = JSON.parse(formData.items);
    return { success: true, data: { returnNumber: 'RET-2' }, message: 'Return RET-2 logged.' };
  });
});

const toasts = () => document.getElementById('mapp-toast-stack').textContent;
const form = () => document.getElementById('return-lines');
const button = text => [...document.querySelectorAll('#log-return-body button')].find(b => b.textContent.trim().startsWith(text));
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
// Presses a field of the form and then a line of the list it opens.
const choose = async (field, option) => {
  button(field).click();
  await settle();
  const options = [...document.querySelectorAll('#mapp-picker-list .mb-picker-option')];
  options.find(o => o.textContent.trim().startsWith(option)).click();
  await settle();
  return options.map(o => o.textContent.replace(/\s+/g, ' ').trim());
};
const newReturn = async () => {
  await MApp.Returns.openNewReturnSheet();
  MApp.Returns.selection.vendor = 'Acme';
};

test('takes a painted frame, in the colour it was made in, from the Warehouse Pool', async () => {
  await newReturn();
  button('+ Add from Warehouse Pool').click();
  expect(form().textContent).toContain('From Warehouse Pool');

  const items = await choose('Choose a processed item', 'Painted Frame');
  expect(items).toHaveLength(2);
  expect(items[1]).toMatch(/Painted Frame.*Painting.*49 available/);

  const colours = await choose('Choose a colour', 'Blue');
  expect(colours).toHaveLength(2);
  expect(form().textContent).toContain('Blue · Product PRD-1');

  MApp.Returns.updateLine(1, 'qty', '3');
  MApp.Returns.updateLine(1, 'price', '40');
  MApp.Returns.updateLine(1, 'reason', 'Paint run');
  await MApp.Returns.save();
  expect(sent).toEqual([FRAME]);
});

test('an item made in one colour takes it, and raw material goes beside it', async () => {
  await newReturn();
  MApp.Returns.lines = [{ ...RIM }];
  MApp.Returns.addLine('POOL');
  await choose('Choose a processed item', 'Fitted Rim');
  MApp.Returns.updateLine(1, 'qty', '1');
  MApp.Returns.updateLine(1, 'reason', 'Out of true');
  await MApp.Returns.save();
  expect(sent).toEqual([RIM, {
    sourceType: 'POOL', name: 'Fitted Rim', color: '', productTag: '', unit: 'Pcs', qty: 1, price: 0, reason: 'Out of true'
  }]);
});

test('is not saved until its colour is chosen', async () => {
  await newReturn();
  MApp.Returns.addLine('POOL');
  await choose('Choose a processed item', 'Painted Frame');
  MApp.Returns.updateLine(1, 'qty', '3');
  MApp.Returns.updateLine(1, 'reason', 'Paint run');
  await MApp.Returns.save();
  expect(sent).toBeNull();
  expect(toasts()).toContain('Choose which colour of "Painted Frame" was returned.');
});

test('a return that holds both opens and saves back as it was', async () => {
  await MApp.Returns.openEditSheet({
    returnNumber: 'RET-1', vendor: 'Acme', returnDate: '20/12/2026', returnDateRaw: '2026-12-20', version: 'v1',
    items: [{ ...RIM, color: '', productTag: '' }, { ...FRAME, size: '', narration: 'kept by the server' }]
  });
  expect(form().textContent).toContain('Rim (26)');
  expect(form().textContent).toContain('Blue · Product PRD-1');
  await MApp.Returns.save();
  // The narration of a pool line has no box, so it isn't sent: the server
  // keeps what a save doesn't mention.
  expect(sent).toEqual([RIM, FRAME]);
});

test('raw material can still be returned when the pool does not load', async () => {
  poolAnswer = async () => { throw new Error('offline'); };
  await newReturn();
  MApp.Returns.lines = [{ ...RIM }];
  MApp.Returns.addLine('POOL');
  button('Choose a processed item').click();
  await settle();
  expect(toasts()).toContain('The Warehouse Pool could not be loaded.');

  MApp.Returns.removeLine(1);
  await MApp.Returns.save();
  expect(sent).toEqual([RIM]);
});
