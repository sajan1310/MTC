/**
 * The size of a line, when its item changes.
 *
 * An item is its name and its size together, so a size left over from another
 * item books the goods to the wrong one. The form filled in the size of an
 * item that comes in only one, and kept it for whatever was chosen next: 30
 * "Rim Black" went into a new item, "Rim Black 24". It filled it on a saved
 * record too: a remark added to a bill moved 30 pieces from the bell without
 * a size to the small one.
 */

'use strict';

const { FORMS, mountDesktop, resetDesktop, flush, submit, sentBy } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const ITEMS = [
  ['Rim', '24'], ['Rim Black', ''], ['Tube', '26'], ['Tube', '28'], ['Bell', ''], ['Bell', 'Small'],
  ['Pump', 'L'], ['pump ', 'l']
];

// The rows of each form, and their name and size boxes.
const ROWS = {
  PO: ['#itemsBody', '.item-name', '.item-size'],
  bill: ['#billItemsBody', '.b-item-name', '.b-item-size'],
  return: ['#returnItemsBody', '.r-item-name', '.r-item-size'],
  issue: ['#issueItemsBody', '.i-item-name', '.i-item-size'],
  wastage: ['#wastageItemsBody', '.w-item-name', '.w-item-size']
};
const FORM = Object.fromEntries(FORMS.map(f => [f[0], f]));

beforeAll(mountDesktop);
beforeEach(() => {
  resetDesktop({ success: true, message: 'Saved.', data: {} });
  App.State.globalItems = ITEMS.map(([name, size]) => ({ name, size, baseUnit: 'Pcs', vendors: [] }));
});

const boxes = form => {
  const [body, name, size] = ROWS[form];
  const row = document.querySelector(`${body} tr`);
  return { name: row.querySelector(name), size: row.querySelector(size) };
};
const put = (el, value) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
const typeOut = (el, text) => [...text].forEach((_, i) => put(el, text.slice(0, i + 1)));

// The form of a saved record with one line.
async function openSaved(form, line) {
  const [, list, record, open] = FORM[form];
  App.State[list] = [{ ...record, items: [{ ...record.items[0], ...line }] }];
  await open(App);
  await flush();
}
async function openNew(form) {
  await FORM[form][4](App);
  await flush();
}
async function saved(form) {
  await submit(FORM[form][5]);
  const { items } = sentBy(FORM[form][6]);
  return (typeof items === 'string' ? JSON.parse(items) : items)[0];
}

describe.each(Object.keys(ROWS))('%s', form => {
  test('a filled-in size goes with the item it was filled in for', async () => {
    await openNew(form);
    const { name, size } = boxes(form);
    const sizeFor = item => { put(name, item); return size.value; };

    expect(sizeFor('Rim')).toBe('24');
    expect(sizeFor('Rim Black')).toBe('');
    expect(sizeFor('Rim')).toBe('24');
    expect(sizeFor('Tube')).toBe('');
    expect(sizeFor('Pump')).toBe('L');
    expect(sizeFor('A new item')).toBe('');
    expect(sizeFor('Rim')).toBe('24');
    expect(sizeFor('')).toBe('');
  });

  test('a name typed out past a shorter one does not keep its size', async () => {
    await openNew(form);
    const { name, size } = boxes(form);
    typeOut(name, 'Rim Black');
    expect(size.value).toBe('');
  });

  test('an item kept both with and without a size is left to the operator', async () => {
    await openNew(form);
    const { name, size } = boxes(form);
    put(name, 'Bell');
    expect(size.value).toBe('');
    put(size, 'Small');
    put(name, 'Bell');
    expect(size.value).toBe('Small');
  });

  test('a typed size stays with its item, and with another that comes in it', async () => {
    await openNew(form);
    const { name, size } = boxes(form);
    put(name, 'Rim');
    put(size, '26');
    put(name, 'rim ');
    expect(size.value).toBe('26');
    put(name, 'Tube');
    expect(size.value).toBe('26');
    put(name, 'A new item');
    expect(size.value).toBe('26');
    put(name, 'Rim Black');
    expect(size.value).toBe('');
    // Back at the item it was typed for.
    put(name, 'Rim');
    expect(size.value).toBe('26');
  });

  test('a size typed before the item stays', async () => {
    await openNew(form);
    const { name, size } = boxes(form);
    put(size, '29');
    typeOut(name, 'Rim Black');
    expect(size.value).toBe('29');
  });

  test('a size cleared by hand is not filled in again', async () => {
    await openNew(form);
    const { name, size } = boxes(form);
    put(name, 'Rim');
    put(size, '');
    put(name, 'Rim ');
    expect(size.value).toBe('');
    put(name, 'Pump');
    expect(size.value).toBe('L');
  });

  test('a saved line without a size is saved without one', async () => {
    App.State.globalItems = App.State.globalItems.filter(i => i.name !== 'Bell' || i.size);
    await openSaved(form, { name: 'Bell', size: '' });
    expect(boxes(form).size.value).toBe('');
    put(boxes(form).name, 'Bell ');
    expect(await saved(form)).toMatchObject({ name: 'Bell', size: '' });
  });

  test('another item on a saved line does not take the saved size with it', async () => {
    await openSaved(form, { name: 'Rim', size: '24' });
    const { name, size } = boxes(form);
    typeOut(name, 'Rim Black');
    expect(size.value).toBe('');
    typeOut(name, 'Pump');
    expect(size.value).toBe('L');
    typeOut(name, 'Rim');
    expect(size.value).toBe('24');
    typeOut(name, 'Rim Black');
    expect(await saved(form)).toMatchObject({ name: 'Rim Black', size: '' });
  });
});

describe.each(['return', 'wastage'])('%s: an item picked from the list', form => {
  const pick = (box, text, size) => {
    box.focus();
    put(box, text);
    const wanted = [...document.querySelectorAll('#kwSuggestMenu .kw-suggest-option')]
      .find(o => (o.querySelector('.kw-suggest-size')?.textContent || '') === (size ? `Size ${size}` : ''));
    wanted.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  };

  test('is the version picked, with or without a size', async () => {
    await openNew(form);
    const { name, size } = boxes(form);
    pick(name, 'bell', '');
    expect([name.value, size.value]).toEqual(['Bell', '']);
    pick(name, 'bell', 'Small');
    expect([name.value, size.value]).toEqual(['Bell', 'Small']);
    pick(name, 'tube', '28');
    expect([name.value, size.value]).toEqual(['Tube', '28']);
    pick(name, 'rim', '');
    expect([name.value, size.value]).toEqual(['Rim Black', '']);
  });
});

test('the unit, the rate and the narration are those of the item with its new size', async () => {
  App.State.globalItems = [
    { name: 'Rim', size: '24', baseUnit: 'Gross', purchaseUnit: 'Gross', narration: 'Alloy', vendors: [{ vendor: 'Acme', rate: 950 }] },
    { name: 'Rim Black', size: '', baseUnit: 'Pcs', purchaseUnit: 'Pcs', narration: 'Painted', vendors: [{ vendor: 'Acme', rate: 80 }] }
  ];
  await openNew('PO');
  const vendor = document.getElementById('formVendor');
  vendor.add(new Option('Acme', 'Acme'));
  vendor.value = 'Acme';
  const { name, size } = boxes('PO');
  const row = name.closest('tr');
  const line = () => ['.item-unit', '.item-price'].map(s => row.querySelector(s).value);
  put(name, 'Rim');
  expect([size.value, ...line()]).toEqual(['24', 'Gross', '950']);
  put(name, 'Rim Black');
  expect([size.value, ...line()]).toEqual(['', 'Pcs', '80']);
});
