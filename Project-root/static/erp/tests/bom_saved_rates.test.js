/**
 * Products -> Edit: a saved recipe opens as it was saved.
 *
 * Each line keeps the vendor, the rate and the narration it was saved with.
 * The form used to take the vendor's rate of today, so correcting a remark
 * re-costed the product: 121.50 went back as 120.83. Today's rate is still
 * offered, beside the saved one.
 */

'use strict';

const { mountDesktop, resetDesktop, flush, submit, sentBy } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const vendor = (name, rate, perBase = rate) => ({ vendor: name, rate, ratePerBaseUnit: perBase });
const line = (itemName, rate, vendorName, more) =>
  ({ itemName, size: '', narration: '', color: '', qtyPerProduct: 1, processId: '', rate, vendor: vendorName, ...more });

beforeAll(() => mountDesktop());

beforeEach(() => {
  resetDesktop({ success: true, message: 'Saved.', data: {} });
  App.State.globalItems = [
    { name: 'Frame', size: '', narration: '', baseUnit: 'Pcs', vendors: [vendor('Acme', 120.83), vendor('Bolt', 90)] },
    { name: 'Spoke', size: '', narration: 'Plain', baseUnit: 'Pcs', vendors: [vendor('Acme', 100, 100 / 144)] },
    { name: 'Bell', size: '', narration: '', baseUnit: 'Pcs', vendors: [] }
  ];
});

const recipe = (...components) => {
  App.State.globalBOMs = [{ productId: 'PRD-1', productName: 'Bicycle', remarks: '', components, additionalCosts: [] }];
};
const rows = () => [...document.querySelectorAll('#bomGroupsContainer .bom-group-items-body tr')];
const choices = row => [...row.querySelectorAll('.rate-radio')].map(r => r.closest('.form-check').querySelector('label').textContent.replace(/\s+/g, ' ').trim());
const chosen = row => row.querySelector('.rate-radio:checked');

async function saved() {
  await submit('bomForm');
  return JSON.parse(sentBy('saveBOM').components);
}
async function edited(...components) {
  recipe(...components);
  App.BOM.openEditModal(0);
  await flush();
  return saved();
}

test('a recipe saved again keeps the rate it was saved with', async () => {
  const [sent] = await edited(line('Frame', 121.5, 'Acme'));
  expect(sent).toMatchObject({ vendor: 'Acme', rate: 121.5 });
});

test('its cost on the form is the saved one', async () => {
  recipe(line('Frame', 121.5, 'Acme', { qtyPerProduct: 2 }));
  App.BOM.openEditModal(0);
  expect(document.getElementById('bomEstimatedCost').innerText).toBe('₹243.00');
});

test('today\'s rate is offered beside the saved one, and taken when it is picked', async () => {
  recipe(line('Frame', 121.5, 'Acme'));
  App.BOM.openEditModal(0);
  const [row] = rows();
  expect(choices(row)).toEqual([
    'Acme: ₹121.50/Pcs Saved in this recipe', 'Acme: ₹120.83 today', 'Bolt: ₹90.00', 'Custom Vendor & Rate'
  ]);
  row.querySelectorAll('.rate-radio')[1].click();
  expect(document.getElementById('bomEstimatedCost').innerText).toBe('₹120.83');
  expect((await saved())[0]).toMatchObject({ vendor: 'Acme', rate: 120.83 });
});

test('a rate that hasn\'t changed is not offered twice', async () => {
  recipe(line('Frame', 120.83, 'ACME'), line('Spoke', 0.6944, 'Acme'));
  App.BOM.openEditModal(0);
  const [frame, spoke] = rows();
  expect(choices(frame)).toEqual(['Acme: ₹120.83', 'Bolt: ₹90.00', 'Custom Vendor & Rate']);
  expect(choices(spoke)).toHaveLength(2);
  // 0.6944 on file and 0.694444... today read the same: the one on file stays.
  expect((await saved()).map(c => c.rate)).toEqual([120.83, 0.6944]);
});

test('a line saved without a vendor is not given the first one on the list', async () => {
  const sent = await edited(line('Frame', 0, ''), line('Frame', 5, ''), line('Bell', 7, ''));
  expect(sent.map(c => [c.vendor, c.rate])).toEqual([['', 0], ['', 5], ['', 7]]);
});

test('a vendor who is no longer on the item\'s list stays in the Custom fields', async () => {
  recipe(line('Frame', 80, 'Gone Ltd'));
  App.BOM.openEditModal(0);
  expect(chosen(rows()[0]).value).toBe('CUSTOM');
  expect((await saved())[0]).toMatchObject({ vendor: 'Gone Ltd', rate: 80 });
});

test('a line keeps its own narration, not the item\'s', async () => {
  const sent = await edited(
    line('Frame', 90, 'Bolt', { narration: 'Left side' }), line('Spoke', 1, 'Acme', { narration: '' }));
  expect(sent.map(c => c.narration)).toEqual(['Left side', '']);
});

test('another item in the line starts from that item\'s own rates', async () => {
  recipe(line('Frame', 121.5, 'Acme'));
  App.BOM.openEditModal(0);
  const [row] = rows();
  row.querySelector('.comp-item-select').insertAdjacentHTML('beforeend', '<option value="1">Spoke</option>');
  row.querySelector('.comp-item-select').value = '1';
  App.BOM.handleItemChange(row.id, '1');
  expect(choices(row)).toEqual(['Acme: ₹100.00 (₹0.6944/Pcs)', 'Custom Vendor & Rate']);
  expect(chosen(row).value).toBe(`Acme|${100 / 144}`);
  expect(row.querySelector('.comp-narration').value).toBe('Plain');
});

test('a copy is a new recipe: it is costed at the rates of today', async () => {
  recipe(line('Frame', 121.5, 'Acme', { narration: 'Left side' }));
  await App.BOM.openDuplicateModal(0);
  await flush();
  expect((await saved())[0]).toMatchObject({ vendor: 'Acme', rate: 120.83, narration: 'Left side' });
});
