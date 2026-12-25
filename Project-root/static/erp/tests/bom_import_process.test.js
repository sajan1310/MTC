/**
 * Products -> "Import from Process...": a process's recipe, copied onto a
 * product.
 *
 * A process may list a component as "3 Dozen". A product has no unit beside
 * its quantity: it counts, and is costed, in the item's Base Unit. The copy
 * used to take the 3 alone, so 36 spokes became 3 and the product looked far
 * cheaper than it is.
 */

'use strict';

const { mountDesktop, resetDesktop, flush } = require('./helpers/desktop_forms');

const UNITS = [
  { unitName: 'Pcs', family: 'Count', factorToBase: 1 },
  { unitName: 'Dozen', family: 'Count', factorToBase: 12 },
  { unitName: 'Kg', family: 'Weight', factorToBase: 1000 },
  { unitName: 'Gram', family: 'Weight', factorToBase: 1 }
];
const component = (itemName, qtyPerUnit, unit, sourceType = 'ITEM') =>
  ({ itemName, size: '', narration: '', qtyPerUnit, unit, sourceType, colorGroup: 'COMMON' });

let recipe;
let rates;

beforeAll(() => mountDesktop());

beforeEach(async () => {
  resetDesktop({ success: true });
  const read = Api.call;
  rates = { success: true, data: [] };
  Api.call = jest.fn(async (method, ...args) => {
    if (method === 'getProcessComponentsData') return recipe;
    if (method === 'getContractorRatesData') return rates;
    if (method === 'getUnitsData') return { success: true, data: UNITS };
    return read(method, ...args);
  });
  App.State.globalUnits = UNITS;
  App.State.globalItems = [
    { name: 'Spoke', size: '', baseUnit: 'Pcs', vendors: [{ vendor: 'Acme', rate: 2 }] },
    { name: 'Rim', size: '', baseUnit: 'Pcs', vendors: [{ vendor: 'Acme', rate: 2 }] },
    { name: 'Paint', size: '', baseUnit: 'Kg', vendors: [{ vendor: 'Acme', rate: 300 }] },
    { name: 'Nut', size: '', baseUnit: 'Pcs', weightPerBaseUnit: 5, vendors: [] },
    { name: 'Wire', size: '', baseUnit: 'Pcs', vendors: [] }
  ];
  App.BOM.openCreateModal();
  await flush();
});

async function importFitting() {
  const select = document.getElementById('bomImportProcessSelect');
  select.innerHTML = '<option value="PRC-1">Fitting</option>';
  select.value = 'PRC-1';
  await App.BOM.importProcess();
  await flush();
}
const copied = () => Object.fromEntries(
  [...document.querySelectorAll('#bomGroupsContainer .bom-group-items-body tr')]
    .map(tr => [tr.querySelector('.comp-item-select').selectedOptions[0]?.dataset.name, tr.querySelector('.comp-qty').value])
    .filter(([name]) => name));

test('quantities arrive in the Base Unit the product is costed in', async () => {
  recipe = { success: true, data: [
    component('Rim', 1, ''), component('Spoke', 3, 'Dozen'), component('Paint', 250, 'Gram'), component('Nut', 20, 'Gram')
  ] };
  await importFitting();

  expect(copied()).toEqual({ Rim: '1', Spoke: '36', Paint: '0.25', Nut: '4' });
  // 1 x 2 + 36 x 2 + 0.25 x 300
  expect(document.getElementById('bomEstimatedCost').innerText).toBe('₹149.00');
});

test('a quantity that cannot be converted is left for the operator, not guessed', async () => {
  recipe = { success: true, data: [component('Rim', 1, ''), component('Wire', 2, 'Kg')] };
  await importFitting();

  expect(copied()).toEqual({ Rim: '1', Wire: '' });
  expect(App.Utils.showToast.mock.calls.at(-1)).toEqual([expect.stringContaining('Wire (2 Kg)'), true]);
});

test.each([['recipe'], ['rates']])('nothing is imported when the %s cannot be read', async which => {
  recipe = { success: true, data: [component('Rim', 1, '')] };
  if (which === 'recipe') recipe = { success: false, message: 'Try again.' };
  else rates = { success: false, message: 'Try again.' };
  await importFitting();

  expect(copied()).toEqual({});
  expect(App.Utils.showToast.mock.calls).toEqual([['Try again.', true]]);
});
