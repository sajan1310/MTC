/**
 * The Production Log reads a light list and opens on the one it has.
 *
 * Every opening of the tab waited for every lot with all its materials,
 * 12.8 MB by 2026-12-26, behind an empty table: 4.5 s on an ordinary day.
 * getProductionList leaves the materials out and marks each lot `brief`;
 * the lot form, the sheet and the bulk documents ask for whole lots first
 * (getProductionLots). Opening the tab again shows the list read last time
 * and swaps the new one in when it lands.
 *
 * Run against the real production.js, core.js, api.js and production.html;
 * the server is stubbed at Api.call / Api.mutate.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const PARTIAL = f => fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', f), 'utf8');

const brief = (rowIdx, more) => ({
  rowIdx, lotNumber: `LOT-${rowIdx}`, date: '20/12/2026', dateRaw: '2026-12-20', processId: 'PRC-1',
  productId: '', productName: '', outputItemName: 'Painted Frame', assignedBy: '', assignedTo: 'amarjeet',
  remarks: '', status: 'Completed', qty: 10, color: '', colorBreakdown: [], contractorPayable: 0,
  extraChargeType: '', receivedQty: 0, balanceQty: 0, receiptCount: 0, lotRefs: [],
  inspectionStage: '', brief: true, stamp: `s${rowIdx}`, ...more
});
const whole = lot => ({
  ...lot, brief: false, version: `v${lot.rowIdx}`, sheetRemarks: `remarks ${lot.rowIdx}`, customComponents: [],
  componentsConsumed: [{ itemName: `Paint ${lot.rowIdx}`, size: '', qty: 3, sourceType: 'ITEM', colorGroup: 'COMMON' }]
});

let server;   // the lots the server has now
let calls;    // [method, args]
let hold;     // method -> a promise its answer waits for
let toasts;
const ok = data => ({ success: true, data: JSON.parse(JSON.stringify(data)) });
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise(r => setTimeout(r, 0)); };
const numbers = () => [...document.querySelectorAll('#productionTableBody tr[data-row-key]')].map(tr => tr.dataset.rowKey);
const updating = () => !document.getElementById('productionUpdating').hidden;
const asked = method => calls.filter(c => c[0] === method);
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

beforeAll(() => {
  document.body.innerHTML = PARTIAL('production.html') + PARTIAL('print.html');
  // Everything the two files share with the page's other scripts.
  const load = (file, name) => {
    const code = read(file);
    const shared = [...code.matchAll(/^(?:function|const) ([\w$]+)(?: = |\()/gm)].filter(m => m[1] !== name).map(m => `global.${m[1]} = ${m[1]};`);
    eval([code.replace(new RegExp(`^const ${name} = `, 'm'), `global.${name} = `), ...shared].join('\n'));
  };
  load('api.js', 'Api');
  load('core.js', 'App');
  eval(read('production.js'));
});

beforeEach(() => {
  server = [3, 2, 1].map(n => brief(n));
  calls = [];
  hold = {};
  toasts = [];
  Object.assign(App.State, {
    globalProcesses: [{ processId: 'PRC-1', processName: 'Frame Painting' }], globalColors: [], globalItems: [],
    globalProduction: [], filteredProduction: [], selectedProduction: [],
    productionSearchTerm: '', productionCurrentPage: 1, productionRowsPerPage: 2, productionSortBy: 'dateDesc',
    currentProductionSheet: null
  });
  ['Process', 'Color', 'Item'].forEach(m => { App[m] = { ...(App[m] || {}), ensureLoaded: async () => {} }; });
  App.BOM = { ensureProductListLoaded: async () => {} };
  Api.call = jest.fn(async (method, ...args) => {
    calls.push([method, ...args]);
    const now = JSON.parse(JSON.stringify(server));
    if (hold[method]) await hold[method];
    if (method === 'getProductionList') return ok(now);
    if (method === 'getProductionLots') return ok(now.filter(l => args[0].includes(l.rowIdx)).map(whole));
    return ok([]);
  });
  Api.mutate = jest.fn(async () => ({ success: true, message: 'Saved.', data: {} }));
  App.Utils.showToast = (msg, isError) => toasts.push({ msg, isError: !!isError });
  global.bootstrap = { Modal: { getOrCreateInstance: el => ({ show() { el.classList.add('show'); }, hide() { el.classList.remove('show'); } }) } };
  document.querySelectorAll('.modal.show').forEach(el => el.classList.remove('show'));
  document.getElementById('productionUpdating').hidden = true;
});

describe('opening the tab', () => {
  test('the first time, the table says it is loading', async () => {
    const wait = deferred();
    hold.getProductionList = wait.promise;
    const loading = App.Production.loadData({ quiet: true });
    expect(document.getElementById('productionTableBody').textContent).toContain('Loading Production Logs');
    wait.resolve();
    await loading;
    expect(numbers()).toEqual(['3', '2']);
    expect(asked('getProductionData')).toEqual([]);
  });

  // The table waited for the items, and those for the stock and every PO,
  // vendor, bill and return: 6 s for a list that was ready in one (2027-01-01).
  test('the list is shown while the items are still on their way', async () => {
    const items = deferred();
    App.Item.ensureLoaded = jest.fn(() => items.promise);
    await App.Production.loadData();
    expect(numbers()).toEqual(['3', '2']);
    expect(updating()).toBe(false);
    // Asked for behind it, so the first lot opened need not wait.
    expect(App.Item.ensureLoaded).toHaveBeenCalled();
    items.resolve();
  });

  test('the items are not asked for until the list is in', async () => {
    const wait = deferred();
    hold.getProductionList = wait.promise;
    App.Item.ensureLoaded = jest.fn(async () => {});
    const loading = App.Production.loadData();
    await settle();
    expect(App.Item.ensureLoaded).not.toHaveBeenCalled();
    wait.resolve();
    await loading;
    expect(App.Item.ensureLoaded).toHaveBeenCalledTimes(1);
  });

  test('the list waits for the process names it shows', async () => {
    const processes = deferred();
    App.Process.ensureLoaded = () => processes.promise;
    const loading = App.Production.loadData();
    await settle();
    expect(numbers()).toEqual([]);
    processes.resolve();
    await loading;
    expect(numbers()).toEqual(['3', '2']);
  });

  test('again: the last list at once, then the new one in its place', async () => {
    await App.Production.loadData();
    server.unshift(brief(4));
    const wait = deferred();
    hold.getProductionList = wait.promise;

    const loading = App.Production.loadData({ quiet: true });
    expect(numbers()).toEqual(['3', '2']);
    expect(updating()).toBe(true);

    wait.resolve();
    await loading;
    expect(numbers()).toEqual(['4', '3']);
    expect(updating()).toBe(false);
  });

  test('the page, the search and the ticks set while it was coming are kept', async () => {
    server = [6, 5, 4, 3, 2, 1].map(n => brief(n, { assignedTo: n % 2 ? 'amarjeet' : 'sanjay' }));
    await App.Production.loadData();
    const wait = deferred();
    hold.getProductionList = wait.promise;
    server = server.filter(l => l.rowIdx !== 5).concat(brief(0, { assignedTo: 'amarjeet' }));
    const loading = App.Production.loadData({ quiet: true });

    App.Production.filterData('amarjeet');
    App.Production.changePage(2);
    expect(numbers()).toEqual(['1']);
    App.State.selectedProduction = ['1', '5'];

    wait.resolve();
    await loading;
    // As it was, less lot 5: that one is gone, and its tick with it.
    expect(App.State.selectedProduction).toEqual(['1']);
    expect(numbers()).toEqual(['0']);
  });

  test('nothing new: the rows are left standing', async () => {
    await App.Production.loadData();
    const row = () => document.querySelector('#productionTableBody tr[data-row-key="3"]');
    const loading = App.Production.loadData({ quiet: true });
    const shown = row();
    await loading;
    expect(row()).toBe(shown);
  });

  test('a list asked for before a save and answered after it is asked for again', async () => {
    await App.Production.loadData();
    calls = [];
    const wait = deferred();
    hold.getProductionList = wait.promise;
    const loading = App.Production.loadData({ quiet: true });
    server = server.map(l => ({ ...l, status: 'Cancelled' }));
    document.dispatchEvent(new CustomEvent('app:mutation', { detail: { method: 'updateProductionStatus' } }));
    wait.resolve();
    await loading;
    expect(asked('getProductionList')).toHaveLength(2);
    expect(App.State.globalProduction.map(p => p.status)).toEqual(['Cancelled', 'Cancelled', 'Cancelled']);
  });

  test('of two loads the later one is shown, whichever answers first, and both wait for it', async () => {
    await App.Production.loadData();
    const slow = deferred();
    hold.getProductionList = slow.promise;
    const first = App.Production.loadData({ quiet: true });
    server = [brief(9)];
    hold.getProductionList = null;
    const second = App.Production.loadData();
    await second;
    expect(numbers()).toEqual(['9']);
    slow.resolve();
    await first;
    expect(numbers()).toEqual(['9']);
  });

  test('no answer: the list stays and is said to be old', async () => {
    await App.Production.loadData();
    Api.call = jest.fn(async () => { throw new Error('Network request failed.'); });
    await App.Production.loadData({ quiet: true });
    expect(numbers()).toEqual(['3', '2']);
    expect(updating()).toBe(false);
    expect(toasts.pop()).toEqual({ msg: expect.stringContaining('may be out of date'), isError: true });
  });
});

describe('a lot is whole before anything is made from it', () => {
  const state = () => App.State.currentProductionSheet;

  test('the sheet asks for its lot', async () => {
    await App.Production.loadData();
    await App.Production.viewProductionSheet(1);
    expect(asked('getProductionLots')).toEqual([['getProductionLots', [2]]]);
    expect(state().defaultComponents.map(c => c.itemName)).toEqual(['Paint 2']);
    expect(document.getElementById('productionSheetRemarks').value).toBe('remarks 2');

    // Whole now: asked for once for as long as this list stands.
    await App.Production.viewProductionSheet(1);
    expect(asked('getProductionLots')).toHaveLength(1);
  });

  test('its row shows the lot as it is now', async () => {
    await App.Production.loadData();
    server[1].qty = 25;
    await App.Production.viewProductionSheet(1);
    expect(document.querySelector('tr[data-row-key="2"]').textContent).toContain('25 Units');
  });

  // Without the items a sheet shows stored narrations and "Pcs" for every
  // unit, and looks finished.
  test('a sheet asked for before the items are in waits for them', async () => {
    const items = deferred();
    App.Item.ensureLoaded = () => items.promise.then(() => {
      App.State.globalItems = [{ name: 'Paint 2', size: '', narration: 'Gloss', baseUnit: 'Kg' }];
    });
    await App.Production.loadData();
    const open = App.Production.viewProductionSheet(1);
    await settle();
    expect(document.getElementById('productionSheetModal').classList.contains('show')).toBe(false);
    items.resolve();
    await open;
    expect(document.getElementById('productionSheetModal').classList.contains('show')).toBe(true);
    expect(App.Production._resolveDisplayUnit('Paint 2', '')).toBe('Kg');
  });

  test('so does the sheet of a lot that is whole already', async () => {
    await App.Production.loadData();
    Object.assign(App.State.globalProduction[1], whole(server[1]));
    const items = deferred();
    App.Item.ensureLoaded = () => items.promise;
    const open = App.Production.viewProductionSheet(1);
    await settle();
    expect(document.getElementById('productionSheetModal').classList.contains('show')).toBe(false);
    items.resolve();
    await open;
    expect(document.getElementById('productionSheetModal').classList.contains('show')).toBe(true);
  });

  test('no answer: no sheet opens', async () => {
    await App.Production.loadData();
    const list = Api.call;
    Api.call = jest.fn(async (method, ...a) => {
      if (method === 'getProductionLots') throw new Error('Network request failed.');
      return list(method, ...a);
    });
    await App.Production.viewProductionSheet(1);
    expect(document.getElementById('productionSheetModal').classList.contains('show')).toBe(false);
    expect(state()).toBeNull();
    expect(toasts.pop().msg).toContain('Could not load this lot');
  });

  test('a lot deleted since: said, and the list read again', async () => {
    await App.Production.loadData();
    server = server.filter(l => l.rowIdx !== 2);
    await App.Production.viewProductionSheet(1);
    await settle();
    expect(toasts.map(t => t.msg).join()).toContain('Lot LOT-2 is not there any more');
    expect(numbers()).toEqual(['3', '1']);
  });

  test('of two sheets asked for, the last one opens', async () => {
    await App.Production.loadData();
    const wait = deferred();
    hold.getProductionLots = wait.promise;
    const first = App.Production.viewProductionSheet(0);
    const second = App.Production.viewProductionSheet(1);
    wait.resolve();
    await Promise.all([first, second]);
    expect(state().lotNumber).toBe('LOT-2');
  });

  test('a sheet is saved on its own lot after the list has moved under it', async () => {
    await App.Production.loadData();
    await App.Production.viewProductionSheet(1);
    server.unshift(brief(4));
    await App.Production.loadData({ quiet: true });
    expect(App.State.globalProduction[1].rowIdx).toBe(3);

    await App.Production.saveProductionSheet();
    const [method, rowIdx] = Api.mutate.mock.calls[0];
    expect([method, rowIdx]).toEqual(['saveProductionSheet', 2]);
  });

  test('the edit form is filled from the whole lot, with the version to save it by', async () => {
    await App.Production.loadData();
    Object.assign(App.Production, { _ensureFormLookups: async () => {}, initContractorSelect2() {} });
    const rows = jest.spyOn(App.Production, 'addComponentRow').mockImplementation(() => {});
    server[1].remarks = 'changed since the list was read';
    await App.Production.openEditModal(1);
    expect(document.querySelector('#productionForm input[name="expectedVersion"]').value).toBe('v2');
    expect(document.getElementById('productionRemarks').value).toBe('changed since the list was read');
    expect(rows.mock.calls.map(c => c[0].itemName)).toEqual(['Paint 2']);

    // Stock already drawn by this Completed lot: still known after the list
    // behind the form has been read again without its materials.
    App.Production._stockSourceOf = c => ({ key: c.itemName });
    App.Production._qtyInStockUnit = c => c.qty;
    await App.Production.loadData({ quiet: true });
    expect(App.State.globalProduction[1].brief).toBe(true);
    expect([...App.Production._editedLotDraw().drawn]).toEqual([['Paint 2', 3]]);
    rows.mockRestore();
  });

  test('printing a selection asks for its lots in one go', async () => {
    await App.Production.loadData();
    App.State.selectedProduction = ['3', '1'];
    const printed = [];
    App.Print = {
      triggerBulk: (lots, page) => { lots.forEach(p => { page(p); printed.push([p.lotNumber, p.componentsConsumed.length]); }); },
      liftPage: () => '', docName: () => 'PRD'
    };
    const build = jest.spyOn(App.Production, '_buildProductionSheetForExport').mockImplementation(() => {});
    await App.Production.bulkPrint();
    expect(asked('getProductionLots')).toEqual([['getProductionLots', [3, 1]]]);
    expect(printed).toEqual([['LOT-3', 1], ['LOT-1', 1]]);
    build.mockRestore();
    delete App.Print;
  });
});

test('a status saved while the list was coming in shows on the row now there', async () => {
  await App.Production.loadData();
  const select = document.querySelector('tr[data-row-key="3"] select');
  const saved = deferred();
  Api.mutate = jest.fn(async () => { await saved.promise; return { success: true, message: 'ok' }; });
  select.value = 'Cancelled';
  const saving = App.Production.updateStatus(select);
  server.unshift(brief(4));
  await App.Production.loadData({ quiet: true });
  saved.resolve();
  await saving;
  expect(document.querySelector('tr[data-row-key="3"] select').value).toBe('Cancelled');
  expect(App.State.globalProduction.find(p => p.rowIdx === 3).status).toBe('Cancelled');
});
