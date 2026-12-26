/**
 * The phone's Production screen opens on the list it already has.
 *
 * It waited behind skeletons for every lot with all its materials, 4.5 s on
 * an ordinary day and over 16 one time in ten (2026-12-26), although a copy
 * lay on the phone for when there is no signal. Now that copy is shown at
 * once and the new list takes its place. The list (getProductionList) comes
 * without the materials; the edit sheet and the production sheets ask for
 * whole lots (getProductionLots), and the phone keeps those of open and
 * recent lots, so that they open at once and with no signal.
 */

'use strict';

const fs = require('fs');
const path = require('path');

function loadAsGlobal(relPath, exportName, extra = '') {
  const code = fs
    .readFileSync(path.join(__dirname, '..', relPath), 'utf8')
    .replace(new RegExp(`^const ${exportName} = `, 'm'), `global.${exportName} = `) + extra;
  // eslint-disable-next-line no-eval
  eval(code);
}

const TODAY = new Date().toISOString();
const brief = (rowIdx, more) => ({
  rowIdx, lotNumber: `LOT-${rowIdx}`, processId: 'PRC-1', date: '', dateRaw: TODAY, qty: 10, assignedTo: 'sanjay',
  status: 'Completed', productId: '', colorBreakdown: [], remarks: '', inspectionStage: '', brief: true,
  stamp: `s${rowIdx}`, ...more
});
const whole = lot => ({
  ...lot, brief: false, version: `v-${lot.stamp}`, sheetRemarks: '', customComponents: [],
  componentsConsumed: [{ itemName: `Paint ${lot.rowIdx}`, size: '', qty: 3, colorGroup: 'COMMON' }]
});
const PROCESSES = [{ processId: 'PRC-1', processName: 'Frame Painting', outputItemName: 'Painted Frame', active: true }];

let server;
let store;    // what IndexedDB holds: method -> response
let asked;    // [method, args]
let hold;     // method -> a promise its answer waits for
let down;     // no connection
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise(r => setTimeout(r, 0)); };
const copy = v => JSON.parse(JSON.stringify(v));
const cards = () => [...document.querySelectorAll('#production-list .mb-card-title')].map(e => e.textContent);
const count = () => document.querySelector('.mb-search-count').textContent;
const toast = () => document.getElementById('mapp-toast-stack').textContent;
const whichLots = () => asked.filter(a => a[0] === 'getProductionLots').map(a => a[1]);
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

// The app as it starts: `kept` is what an earlier visit left on the phone.
function start(kept = {}) {
  jest.resetModules();
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    <div class="mb-search"><input id="production-search"></div><div class="mb-search-count" hidden></div>
    <div id="production-list"></div>
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>
    <div class="mb-sheet" id="sheet-log-lot"><div class="mb-sheet-header"><h2></h2></div>
      <div class="mb-sheet-body" id="log-lot-body"></div><button type="button" id="log-lot-save-btn"></button></div>
    <div class="mb-sheet" id="sheet-production-sheet"><span id="production-sheet-title"></span><span id="production-sheet-sub"></span>
      <div id="production-sheet-body"></div><textarea id="production-sheet-remarks"></textarea>
      <button type="button" id="production-sheet-save-btn"></button></div>`;
  store = { ...kept };
  global.OfflineCache = {
    put: jest.fn(async (method, response) => { store[method] = copy(response); }),
    get: jest.fn(async method => (store[method] ? { response: copy(store[method]), cachedAt: Date.now() - 60000 } : null)),
    remove: jest.fn(async method => { delete store[method]; }),
    outbox: { countPendingForMethod: async () => 0 }
  };
  // Straight away rather than when the page is idle.
  global.requestIdleCallback = fn => { Promise.resolve().then(fn); };
  loadAsGlobal('api.js', 'Api', ';global.dateToInputValue = dateToInputValue;');
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
  asked = [];
  hold = {};
  down = false;
  Api.call = async (method, ...args) => {
    asked.push([method, ...args]);
    const now = copy(server);
    if (hold[method]) await hold[method];
    if (down) { const err = new Error('Network request failed.'); err.isNetworkError = true; throw err; }
    const data = {
      getProductionList: now, getProcessData: PROCESSES,
      getProductionLots: args[0] ? now.filter(l => args[0].includes(l.rowIdx)).map(whole) : []
    }[method] || [];
    return { success: true, data };
  };
  MApp.Api.call = Api.call;
}
const listOf = lots => ({ success: true, data: lots });

beforeEach(() => { server = [3, 2, 1].map(n => brief(n)); });

describe('the list', () => {
  test('nothing kept yet: skeletons, then the list, which is kept', async () => {
    start();
    const loading = MApp.Production.load();
    await settle();
    expect(cards()).toEqual(['LOT-3', 'LOT-2', 'LOT-1']);
    await loading;
    await settle();
    expect(store.getProductionList.data).toHaveLength(3);
    expect(store.getProcessData.data).toEqual(PROCESSES);
    expect(asked.map(a => a[0])).not.toContain('getProductionData');
  });

  test('the kept list at once, named and marked, then the new one', async () => {
    start({ getProductionList: listOf([brief(2), brief(1)]), getProcessData: listOf(PROCESSES) });
    const wait = deferred();
    hold.getProductionList = wait.promise;
    const loading = MApp.Production.load();
    await settle();
    expect(cards()).toEqual(['LOT-2', 'LOT-1']);
    expect(document.querySelector('#production-list .mb-card-sub').textContent).toBe('Frame Painting');
    expect(count()).toBe('Updating…');
    expect(document.querySelector('.mb-offline-banner')).toBeNull();

    wait.resolve();
    await loading;
    expect(cards()).toEqual(['LOT-3', 'LOT-2', 'LOT-1']);
    expect(document.querySelector('.mb-search-count').hidden).toBe(true);
  });

  test('coming back to the screen, the list in memory is there with no wait at all', async () => {
    start();
    await MApp.Production.load();
    const wait = deferred();
    hold.getProductionList = wait.promise;
    const loading = MApp.Production.load();
    expect(cards()).toEqual(['LOT-3', 'LOT-2', 'LOT-1']);
    wait.resolve();
    await loading;
  });

  test('what was typed meanwhile still filters the new list', async () => {
    start({ getProductionList: listOf([brief(1)]) });
    const wait = deferred();
    hold.getProductionList = wait.promise;
    const loading = MApp.Production.load();
    await settle();
    document.getElementById('production-search').value = 'LOT-3';
    MApp.Production.onSearch('LOT-3');
    wait.resolve();
    await loading;
    expect(cards()).toEqual(['LOT-3']);
  });

  test('no connection: the kept list, said to be old', async () => {
    start({ getProductionList: listOf([brief(1)]) });
    down = true;
    await MApp.Production.load();
    expect(cards()).toEqual(['LOT-1']);
    expect(document.querySelector('.mb-offline-banner').textContent).toContain("you're offline");
    expect(count()).toBe('');
  });

  test('the server fails: the kept list stays, and the operator is told', async () => {
    start({ getProductionList: listOf([brief(1)]) });
    const wait = deferred();
    const call = Api.call;
    Api.call = async (method, ...a) => {
      if (method !== 'getProductionList') return call(method, ...a);
      await wait.promise;
      throw Object.assign(new Error('HTTP 500'), { isHttpError: true });
    };
    delete store.getProductionList; // so that only the list on screen is left
    MApp.Production.lots = [brief(1)];
    const loading = MApp.Production.load();
    wait.resolve();
    await loading;
    expect(cards()).toEqual(['LOT-1']);
    expect(toast()).toContain("Couldn't refresh the list");
    expect(count()).toBe('');
  });

  test('a selection being made is not ended by the new list; it lands after', async () => {
    jest.useFakeTimers();
    try {
      start({ getProductionList: listOf([brief(1)]) });
      MApp.Production.lots = [brief(1)];
      const active = jest.spyOn(MApp.Select, 'isActive').mockReturnValue(true);
      const loading = MApp.Production.load();
      await jest.advanceTimersByTimeAsync(3000);
      expect(cards()).toEqual(['LOT-1']);
      active.mockReturnValue(false);
      await jest.advanceTimersByTimeAsync(500);
      await loading;
      expect(cards()).toEqual(['LOT-3', 'LOT-2', 'LOT-1']);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('whole lots kept on the phone', () => {
  const kept = () => Object.keys(store.getProductionLots.lots).map(Number).sort();

  test('open lots and recent ones, and not old closed ones', async () => {
    server = [brief(4), brief(3, { dateRaw: '2025-01-05' }), brief(2, { dateRaw: '2025-01-04', status: 'Pending' })];
    start({ getProductionData: listOf([]) });
    await MApp.Production.load();
    await settle();
    expect(whichLots()).toEqual([[4, 2]]);
    expect(kept()).toEqual([2, 4]);
    // The old copy, every lot in full, makes room.
    expect(store.getProductionData).toBeUndefined();
  });

  test('after that, only the ones that changed are asked for', async () => {
    start();
    await MApp.Production.load();
    await settle();
    asked = [];
    server[1] = brief(2, { stamp: 'changed' });
    await MApp.Production.load();
    await settle();
    expect(whichLots()).toEqual([[2]]);
    expect(store.getProductionLots.lots[2]).toMatchObject({ stamp: 'changed', version: 'v-changed' });

    asked = [];
    await MApp.Production.load();
    await settle();
    expect(whichLots()).toEqual([]);
  });

  test('one changed between the list and the answer is not kept under the old mark', async () => {
    start();
    const wait = deferred();
    hold.getProductionLots = wait.promise;
    server = [brief(1)];
    await MApp.Production.load();
    const call = Api.call;
    MApp.Api.call = async (m, ...a) => {
      const res = await call(m, ...a);
      if (m === 'getProductionLots') res.data.forEach(r => { r.stamp = 'later'; });
      return res;
    };
    MApp.Production._keeping = false;
    hold = {};
    await MApp.Production._keepWholeLots();
    expect(store.getProductionLots.lots).toEqual({});
    wait.resolve();
  });

  test('a kept lot opens without asking, and keeps what the list says of it', async () => {
    start();
    await MApp.Production.load();
    await settle();
    asked = [];
    const lot = MApp.Production.lots[0];
    lot.inspectionStage = 'cleared'; // the inspection moves without a write to the lot
    await MApp.Production.fillIn([lot]);
    expect(whichLots()).toEqual([]);
    expect(lot).toMatchObject({ brief: false, version: 'v-s3', inspectionStage: 'cleared' });
    expect(lot.componentsConsumed[0].itemName).toBe('Paint 3');
  });

  test('a kept lot the list has a newer mark for is asked for, all of it', async () => {
    start({ getProductionLots: { lots: { 1: { stamp: 'older', componentsConsumed: [], version: 'v-old' } } } });
    const lot = brief(1);
    server = [brief(1, { qty: 25, stamp: 'newest' })];
    await MApp.Production.fillIn([lot]);
    expect(lot).toMatchObject({ qty: 25, version: 'v-newest', stamp: 'newest', brief: false });
  });
});

describe('opening a lot', () => {
  test('its sheet: nothing to save until the lot has come', async () => {
    start();
    const wait = deferred();
    hold.getProductionLots = wait.promise;
    const save = jest.fn();
    MApp.Api.save = save;
    const opening = MApp.ProductionSheet.open(brief(1));
    await settle();
    expect(MApp.Sheet.isOpen('sheet-production-sheet')).toBe(true);
    expect(document.getElementById('production-sheet-title').textContent).toContain('LOT-1');
    await MApp.ProductionSheet.save();
    MApp.ProductionSheet.reset();
    await MApp.ProductionSheet.addRow();
    await MApp.ProductionSheet.printSheet();
    expect(save).not.toHaveBeenCalled();

    wait.resolve();
    await opening;
    expect(MApp.ProductionSheet.rows.map(r => [r.itemName, r.requiredQty])).toEqual([['Paint 1', 3]]);
  });

  test('its sheet, closed before the lot came, does not open again', async () => {
    start();
    const wait = deferred();
    hold.getProductionLots = wait.promise;
    const opening = MApp.ProductionSheet.open(brief(1));
    await settle();
    MApp.ProductionSheet.close();
    wait.resolve();
    await opening;
    expect(MApp.Sheet.isOpen('sheet-production-sheet')).toBe(false);
    expect(MApp.ProductionSheet.lot).toBeNull();
  });

  test('no connection and not kept: says so, and no empty sheet is left open', async () => {
    start();
    down = true;
    await MApp.ProductionSheet.open(brief(1));
    expect(MApp.Sheet.isOpen('sheet-production-sheet')).toBe(false);
    expect(toast()).toContain('keeps the materials of open and recent lots only');
  });

  test('the edit form is filled from the lot as it is now, with its version', async () => {
    start();
    server = [brief(1, { status: 'Completed', stamp: 'now' })];
    const lot = brief(1, { status: 'Pending' });
    MApp.Production.onProcessSelected = jest.fn(async () => {});
    await MApp.Production.openEditSheet(lot);
    expect(MApp.Production.selectedStatus).toBe('Completed');
    expect(MApp.Production.editingLot).toMatchObject({ version: 'v-now', brief: false });
    expect(MApp.Production.onProcessSelected.mock.calls[0][1].lot.componentsConsumed).toHaveLength(1);
  });

  test('several sheets: their lots in one go', async () => {
    start();
    MApp.Print.bulk = jest.fn();
    const lots = [brief(3), brief(1)];
    await MApp.ProductionSheet.printSheets(lots);
    expect(whichLots()).toEqual([[3, 1]]);
    expect(MApp.Print.bulk.mock.calls[0][0].every(l => l.componentsConsumed.length === 1)).toBe(true);
  });
});
