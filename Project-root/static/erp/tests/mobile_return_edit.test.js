/**
 * Editing a return on the phone keeps what its form doesn't show.
 *
 * The form has no box for the return number, the contact, the original bill
 * or a line's narration. It sent the contact and the narrations as blank and
 * no number at all, so correcting the remarks gave the return a new number
 * and wiped the rest.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function loadMobile() {
  // eslint-disable-next-line no-eval
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.dateToInputValue = dateToInputValue;'
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
}

const RETURN = {
  returnNumber: 'RTV/26/7', returnDate: '01/12/2026', returnDateRaw: '2026-12-01',
  vendor: 'Ralson', contact: '98765 43210', billNumber: 'INV-998', remarks: 'first',
  items: [
    { name: 'TUBE', size: '26', narration: 'butyl', unit: 'Pcs', qty: 4, price: 90, reason: 'Defective' },
    { name: 'TYRE', size: '26', narration: '', unit: 'Pcs', qty: 2, price: 310, reason: 'Excess' },
  ],
};

describe('MApp.Returns: editing', () => {
  let sent;

  beforeEach(() => {
    jest.resetModules();
    global.fetch = jest.fn();
    document.body.innerHTML = `
      <div id="mapp-sheet-backdrop"></div>
      <div id="mapp-toast-stack"></div>
      <div class="mb-sheet" id="sheet-log-return">
        <h2></h2>
        <div id="log-return-body"></div>
        <button id="log-return-save-btn"></button>
      </div>`;
    loadMobile();
    MApp.Sheet._stack = [];
    MApp.Returns.load = jest.fn(async () => {});
    MApp.Api.call = jest.fn(async method => (method === 'getVendorsData'
      ? { success: true, data: [{ name: 'Ralson', contact: '98765 43210' }, { name: 'Metro', contact: '11111' }, { name: 'Nocontact' }] }
      : { success: true, data: [{ name: 'TUBE', size: '26', baseUnit: 'Pcs' }, { name: 'RIM', size: '24', baseUnit: 'Pcs' }] }));
    sent = null;
    Api.mutateWithId = jest.fn(async (_method, _id, formData) => {
      sent = { ...formData, items: JSON.parse(formData.items) };
      return { success: false, message: 'stop here' };
    });
  });

  test('corrected remarks are all that changes', async () => {
    await MApp.Returns.openEditSheet(RETURN);
    document.getElementById('return-remarks').value = 'corrected';
    await MApp.Returns.save();

    expect(sent).toMatchObject({
      existingReturnNumber: 'RTV/26/7', returnNumber: 'RTV/26/7', contact: '98765 43210', remarks: 'corrected',
    });
    expect(sent.items).toEqual(RETURN.items);
    // Not on the form, so not sent: the server keeps it.
    expect(sent).not.toHaveProperty('billNumber');
  });

  test('the contact is the chosen vendor\'s', async () => {
    await MApp.Returns.openEditSheet(RETURN);
    MApp.Picker.open = jest.fn(async () => ({ value: 'Metro', label: 'Metro' }));
    await MApp.Returns.pickVendor();
    await MApp.Returns.save();
    expect(sent.contact).toBe('11111');

    MApp.Picker.open = jest.fn(async () => ({ value: 'Nocontact', label: 'Nocontact' }));
    await MApp.Returns.pickVendor();
    await MApp.Returns.save();
    expect(sent.contact).toBe('');
  });

  test('a narration does not follow the line to another item', async () => {
    await MApp.Returns.openEditSheet(RETURN);
    MApp.Picker.open = jest.fn(async () => ({ value: 'TUBE||26', label: 'TUBE' }));
    await MApp.Returns.pickLineItem(0);
    await MApp.Returns.save();
    expect(sent.items[0]).toMatchObject({ name: 'TUBE', narration: 'butyl' });

    MApp.Picker.open = jest.fn(async () => ({ value: 'RIM||24', label: 'RIM' }));
    await MApp.Returns.pickLineItem(0);
    await MApp.Returns.save();
    expect(sent.items[0]).toMatchObject({ name: 'RIM', size: '24', narration: '' });
  });

  test('a new return is still given its number by the server', async () => {
    await MApp.Returns.openNewReturnSheet();
    MApp.Returns.selection.vendor = 'Ralson';
    MApp.Returns.lines = [{ ...RETURN.items[1] }];
    await MApp.Returns.save();

    expect(sent).not.toHaveProperty('returnNumber');
    expect(sent).not.toHaveProperty('existingReturnNumber');
  });
});
