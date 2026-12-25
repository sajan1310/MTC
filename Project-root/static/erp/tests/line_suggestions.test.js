/**
 * What the desktop suggests on a line -- its rate, narration, unit and PO --
 * when the line's item or the vendor changes.
 *
 * A suggestion used to stay for whatever came next. A frame filled the rate
 * at 950, the item was changed to a bell with no rate on file, and 200 bells
 * were ordered at 950 each, which then became that vendor's rate for bells.
 * Another vendor picked in the list changed nothing at all: Select2 reports a
 * pick through jQuery only, and the form listened for the browser's event.
 *
 * What was typed, or saved with the line, is the operator's and stays.
 */

'use strict';

const { FORMS, mountDesktop, resetDesktop, flush, submit, sentBy } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const FORM = Object.fromEntries(FORMS.map(f => [f[0], f]));
// The rows of each form, the prefix of its boxes, and its vendor and contact.
const BOXES = {
  PO: ['#itemsBody', '', 'formVendor', 'formContact'],
  bill: ['#billItemsBody', 'b-', 'billVendor', 'billContact'],
  return: ['#returnItemsBody', 'r-', 'returnVendor', 'returnContact'],
  issue: ['#issueItemsBody', 'i-'],
  wastage: ['#wastageItemsBody', 'w-']
};

const item = (name, size, baseUnit, narration, rates = {}) => ({
  name, size, baseUnit, purchaseUnit: baseUnit, narration,
  vendors: Object.entries(rates).map(([vendor, rate]) => ({ vendor, rate, ratePerBaseUnit: rate }))
});

beforeAll(mountDesktop);
beforeEach(() => {
  jest.useFakeTimers();
  resetDesktop({ success: true, message: 'Saved.', data: {} });
  App.State.globalUnits = [
    { unitName: 'Pcs', family: 'Count', factorToBase: 1 }, { unitName: 'Gross', family: 'Count', factorToBase: 144 }
  ];
  App.State.globalItems = [
    item('Frame', '26', 'Pcs', 'Matt black', { Acme: 950, Bela: 900 }),
    item('Rim', '', 'Pcs', 'Alloy', { Acme: 80 }),
    item('Bell', '', 'Pcs', ''),
    item('Spoke', '', 'Gross', '', { Acme: 90 })
  ];
  App.State.globalVendors = [{ name: 'Acme', contact: '111' }, { name: 'Bela', contact: '222' }, { name: 'Chand' }];
  App.PO.populateVendorSelects();
});
afterEach(() => { jest.useRealTimers(); });

const box = (form, what) => document.querySelector(
  `${BOXES[form][0]} tr ${what === 'unit' ? '.item-unit' : `.${BOXES[form][1]}item-${what}`}`);
const line = (form, ...what) => what.map(w => box(form, w).value);
const put = (form, what, value) => {
  const el = box(form, what);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
const typeOut = (form, text) => [...text].forEach((_, i) => put(form, 'name', text.slice(0, i + 1)));
// A pick in the list, by the way Select2 itself takes one.
const pickVendor = (form, vendor) => window.jQuery(`#${BOXES[form][2]}`).data('select2')
  .trigger('select', { data: { id: vendor, text: vendor } });
const contact = form => document.getElementById(BOXES[form][3]).value;

async function openNew(form) {
  await FORM[form][4](App);
  await flush();
}
async function openSaved(form, changes, record = {}) {
  const [, list, saved, open] = FORM[form];
  App.State[list] = [{ ...saved, ...record, items: [{ ...saved.items[0], narration: '', ...changes }] }];
  await open(App);
  await flush();
}
async function sentLine(form) {
  await submit(FORM[form][5]);
  const { items } = sentBy(FORM[form][6]);
  return (typeof items === 'string' ? JSON.parse(items) : items)[0];
}

describe.each(['PO', 'bill'])('%s: the rate and the narration', form => {
  const suggested = () => line(form, 'price', 'narration');

  test('go with the item they were filled in for', async () => {
    await openNew(form);
    pickVendor(form, 'Acme');
    put(form, 'name', 'Frame');
    expect(suggested()).toEqual(['950', 'Matt black']);
    put(form, 'name', 'Rim');
    expect(suggested()).toEqual(['80', 'Alloy']);
    put(form, 'name', 'Bell');
    expect(suggested()).toEqual(['', '']);
    put(form, 'name', 'Frame');
    put(form, 'name', '');
    expect(suggested()).toEqual(['', '']);
  });

  test('follow another vendor picked in the list', async () => {
    App.State.globalPOs = [
      { poNumber: '2', vendor: 'Bela', items: [{ name: 'Frame', size: '26', narration: 'Gloss', price: 900, ratePerBaseUnit: 900 }] }
    ];
    await openNew(form);
    pickVendor(form, 'Acme');
    put(form, 'name', 'Frame');
    expect(line(form, 'price')).toEqual(['950']);
    pickVendor(form, 'Bela');
    expect(suggested()).toEqual(['900', 'Gloss']);
    pickVendor(form, 'Chand');
    expect(line(form, 'price')).toEqual(['']);
  });

  test('stay as the operator typed them', async () => {
    await openNew(form);
    pickVendor(form, 'Acme');
    put(form, 'name', 'Frame');
    put(form, 'price', '940');
    put(form, 'narration', 'Red');
    put(form, 'name', 'Bell');
    pickVendor(form, 'Bela');
    put(form, 'name', 'Frame');
    expect(suggested()).toEqual(['940', 'Red']);
    // Free of charge is a rate too.
    put(form, 'price', '0');
    put(form, 'name', 'Rim');
    expect(suggested()).toEqual(['0', 'Red']);
    // An emptied box is open to suggestions again.
    put(form, 'price', '');
    put(form, 'narration', '');
    pickVendor(form, 'Acme');
    expect(suggested()).toEqual(['80', 'Alloy']);
  });

  test('are not filled in on a saved line, nor when its item is typed over and put back', async () => {
    await openSaved(form, { name: 'Rim', size: '', price: 0 });
    expect(suggested()).toEqual(['0', '']);
    put(form, 'name', 'Spoke');
    typeOut(form, 'Rim');
    expect(suggested()).toEqual(['0', '']);
    put(form, 'price', '75');
    expect(await sentLine(form)).toMatchObject({ name: 'Rim', narration: '', price: 75, unit: 'Pcs' });
  });

  test('a list of vendors that reloads is not a pick', async () => {
    await openSaved(form, { name: 'Rim', size: '', price: 0 }, { contact: 'Ask for Ravi' });
    App.State.globalVendors = [...App.State.globalVendors, { name: 'Dev' }];
    App.PO.populateVendorSelects();
    expect(suggested()).toEqual(['0', '']);
  });
});

describe.each(['PO', 'bill', 'return'])('%s: the contact', form => {
  test('is that of the vendor picked', async () => {
    await openNew(form);
    pickVendor(form, 'Acme');
    expect(contact(form)).toBe('111');
    pickVendor(form, 'Bela');
    expect(contact(form)).toBe('222');
    pickVendor(form, 'Chand');
    expect(contact(form)).toBe('');
  });
});

test('the contact of a Labor Job bill is the contractor\'s', async () => {
  App.State.globalContractors = [{ contractorName: 'Ravi', contact: '333' }];
  await openNew('bill');
  await App.Bill.setBillType('LABOR');
  pickVendor('bill', 'Ravi');
  expect(contact('bill')).toBe('333');
});

describe.each(Object.keys(BOXES))('%s: the unit', form => {
  test('of an item does not stay on a name that is not on file', async () => {
    await openNew(form);
    put(form, 'name', 'Spoke');
    expect(line(form, 'unit')).toEqual(['Gross']);
    typeOut(form, 'Spoke Nipple');
    expect(line(form, 'unit')).toEqual(['Pcs']);
  });

  test('picked for a new item stays with it', async () => {
    await openNew(form);
    typeOut(form, 'Spoke Nipple');
    put(form, 'unit', 'Kg');
    put(form, 'size', '13G');
    expect(line(form, 'unit')).toEqual(['Kg']);
  });

  test('of a saved line is back when its item is', async () => {
    await openSaved(form, { name: 'Rim', size: '', unit: 'Gross' });
    put(form, 'name', 'Bell');
    expect(line(form, 'unit')).toEqual(['Pcs']);
    typeOut(form, 'Rim');
    expect(line(form, 'unit')).toEqual(['Gross']);
  });
});

describe('bill: the PO a line was matched to', () => {
  const ORDER = {
    poNumber: '1001', vendor: 'Acme', poDate: '01/12/2026',
    items: [{ name: 'Rim', size: '', narration: 'Alloy', qty: 100, unit: 'Pcs', price: 70, ratePerBaseUnit: 70 }]
  };
  const po = () => document.querySelector('#billItemsBody tr').dataset.po;
  // The server's answer to a request for matches; then the wait for it.
  let offers;
  const matched = async () => {
    jest.advanceTimersByTime(500);
    await flush();
  };

  beforeEach(() => {
    App.State.globalPOs = [ORDER];
    offers = [ORDER];
    const others = Api.call;
    Api.call = jest.fn(async (method, ...args) => {
      if (method !== 'suggestPoAllocations') return others(method, ...args);
      const [vendor, items] = args;
      return {
        success: true,
        data: items.map(i => ({
          rowIndex: i.rowIndex,
          allocations: offers.filter(o => o.vendor === vendor && o.items.some(x => x.name === i.name))
            .map(o => ({ poNumber: o.poNumber, qty: i.qty })),
          unmatchedQty: 0
        }))
      };
    });
  });

  async function newBill() {
    await openNew('bill');
    pickVendor('bill', 'Acme');
    put('bill', 'name', 'Rim');
    put('bill', 'qty', '40');
    await matched();
    expect(po()).toBe('1001');
  }

  test('is dropped with the item', async () => {
    await newBill();
    put('bill', 'name', 'Bell');
    await matched();
    expect(po()).toBe('DIRECT');
    expect(line('bill', 'price')).toEqual(['']);
  });

  test('is dropped with the vendor, and its rate with it', async () => {
    await newBill();
    put('bill', 'narration', 'Alloy');
    expect(line('bill', 'price')).toEqual(['70']);
    pickVendor('bill', 'Chand');
    expect(line('bill', 'price')).toEqual(['']);
    await matched();
    expect(po()).toBe('DIRECT');
  });

  test('stays when a match for the same line finds nothing', async () => {
    await newBill();
    offers = [];
    put('bill', 'qty', '45');
    await matched();
    expect(po()).toBe('1001');
  });

  test('is kept by a saved line, whose PO may be closed by now', async () => {
    offers = [];
    await openSaved('bill', { name: 'Rim', size: '', poNumber: '1001' });
    put('bill', 'qty', '12');
    await matched();
    expect(po()).toBe('1001');
    // Another item is not on that order; the saved one is.
    put('bill', 'name', 'Bell');
    await matched();
    expect(po()).toBe('DIRECT');
    put('bill', 'name', 'Rim');
    await matched();
    expect(po()).toBe('1001');
  });

  test('chosen by hand stays', async () => {
    await newBill();
    document.querySelector('#billItemsBody tr').dataset.autoMatched = 'manual';
    put('bill', 'name', 'Bell');
    await matched();
    expect(po()).toBe('1001');
  });
});
