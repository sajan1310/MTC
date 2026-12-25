/**
 * A number box takes what the server keeps, and what the app fills in.
 *
 * A box with no step takes whole numbers only, and one with step 0.01 two
 * decimals. The desktop's forms refuse to be saved on it: 12.5 Kg could not
 * go on a vendor bill, and with 250 a Gross on file the PO form filled in
 * 1.7361 a piece and then asked for 1.73 or 1.74. A record from the phone,
 * whose boxes take any number, could not be saved on the desktop at all.
 */

'use strict';

const { FORMS, mountDesktop, resetDesktop, flush } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

// Boxes that are whole numbers, or paise, by what they hold.
const EXCEPT = {
  'b-item-gst': 'a GST rate',
  'wp-qty': 'the Warehouse Pool counts pieces',
  processFormSequence: 'the place in a sequence',
  paymentFormAmount: 'money that was paid'
};
const exempt = box => box.id in EXCEPT || [...box.classList].some(c => c in EXCEPT);
const nameOf = box => box.id || box.name || box.className.replace('form-control', '').trim();

/** The boxes under `root` that refuse a part quantity, a small one or a worked-out rate. */
function refusing(root) {
  return [...root.querySelectorAll('input[type="number"]')].filter(box => {
    const was = box.value;
    const refused = !exempt(box) && ['12.5', '0.005', '12.345', '1.7361'].some(value => {
      box.value = value;
      return box.validity.stepMismatch || box.validity.rangeUnderflow;
    });
    box.value = was;
    return refused;
  }).map(nameOf);
}

beforeAll(mountDesktop);
beforeEach(() => {
  resetDesktop({ success: true, message: 'Saved.', data: {} });
});

test('the page as it ships', () => {
  expect(document.querySelectorAll('input[type="number"]').length).toBeGreaterThan(8);
  expect(refusing(document)).toEqual([]);
});

describe.each(FORMS)('the %s form', (_name, list, record, openSaved, openNew, formId) => {
  test('for a new one', async () => {
    await openNew(App);
    await flush();
    expect(refusing(document.getElementById(formId))).toEqual([]);
  });

  test('for a saved one', async () => {
    App.State[list] = [record];
    await openSaved(App);
    await flush();
    expect(refusing(document.getElementById(formId))).toEqual([]);
  });
});

test('the lines and cards that are added by hand', () => {
  const holder = document.createElement('div');
  const row = html => `<table><tbody>${html}</tbody></table>`;
  holder.innerHTML = [
    App.PO.getRowHtml(), App.Bill.getRowHtml(), App.Return.getRowHtml(), App.Wastage.getRowHtml(),
    App.PoolRows.rowHtml({}, true), App.Issue.getRowHtml(), App.Contractor.renderRateRow({}),
    App.Contractor.renderServiceChargeRow({})
  ].map(row).join('');
  App.BOM.addCostRow();
  App.Process.addContractorRateRow({ contractorName: 'Ravi', ratePerUnit: 0.125 });
  expect(document.querySelector('.cost-rate')).not.toBeNull();
  expect(document.querySelector('.proc-rate-amount')).not.toBeNull();
  expect(holder.querySelectorAll('input[type="number"]').length).toBeGreaterThan(8);
  expect([...refusing(holder), ...refusing(document)]).toEqual([]);
});

describe('the low-stock threshold', () => {
  const ITEM = { name: 'Paint', size: '', baseUnit: 'Kg', vendors: [], unpricedVendors: [] };
  const STOCK = { name: 'Paint', size: '', initialStock: 9, currentStock: 9, threshold: 4 };

  test('typed in the Items Stock list is kept as typed', async () => {
    App.State.globalStock = [STOCK];
    App.State.filteredStock = [STOCK];
    App.Stock.renderTable();
    const box = document.querySelector('#stockTableBody .threshold-input');
    expect(refusing(box.closest('td'))).toEqual([]);
    box.value = '2.5';
    await App.Stock.saveThreshold(box);
    expect(Api.mutate).toHaveBeenCalledWith('updateThreshold', 'Paint', '', 2.5);
    expect(App.State.globalStock[0].threshold).toBe(2.5);
  });

  test('typed on the item is kept as typed', async () => {
    App.State.globalItems = [ITEM];
    App.State.globalStock = [STOCK];
    await App.Item.openEditModal('Paint', '');
    document.getElementById('formItemThreshold').value = '2.5';
    document.getElementById('itemForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flush();
    expect(Api.mutate).toHaveBeenCalledWith('updateThreshold', 'Paint', '', 2.5);
  });
});

describe('a rate', () => {
  test('is shown to four decimals, and otherwise in rupees and paise', () => {
    expect([250, 0, 2.5, 1.7361, 8.33333, 0.125, '1.7361', null].map(formatRate))
      .toEqual(['₹250.00', '₹0.00', '₹2.50', '₹1.7361', '₹8.3333', '₹0.125', '₹1.7361', '₹0.00']);
  });

  test('is not shown to a role without prices', () => {
    const meta = document.createElement('meta');
    meta.name = 'current-user-money';
    meta.content = 'no';
    document.head.appendChild(meta);
    expect(formatRate(1.7361)).toBe('—');
    meta.remove();
  });

  // 1,000 at 1.7361 is 1,736.10: a vendor who is shown 1.74 works out 1,740.
  test('makes the amount beside it on a printed PO, bill and return', () => {
    const line = { name: 'Spoke', size: '', unit: 'Pcs', qty: 1000, price: 1.7361, lineTotal: 1736.1, gstRatePct: 0 };
    const deps = { formatCurrency, formatRate };
    const page = document.createElement('div');
    page.innerHTML = '<table><tbody id="print-items-body"></tbody><tbody id="print-bill-items-body"></tbody></table>';
    document.body.prepend(page);
    PrintTemplates.poDocument({ poNumber: '1', items: [line] }, deps, { includeRates: true, includeTotal: true });
    PrintTemplates.billDocument({ billNumber: '1', items: [line] }, deps);
    const documents = [
      page.querySelector('#print-items-body').textContent,
      page.querySelector('#print-bill-items-body').textContent,
      PrintTemplates.returnNote({ returnNumber: '1', items: [line] }, deps)
    ];
    documents.forEach(text => {
      expect(text).toContain('₹1.7361');
      expect(text).toContain('₹1736.10');
    });
    page.remove();
  });
});
