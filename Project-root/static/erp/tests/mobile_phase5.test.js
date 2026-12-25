/**
 * The last of the Phase 5 read gaps: item-to-process mappings, the full
 * dashboard, process availability, and the contractor rate lookup.
 *
 * Each of these RPCs existed and none was reachable from a phone, so each
 * answered a question that previously required walking to a desk.
 */

'use strict';

const fs = require('fs');
const path = require('path');

function loadAsGlobal(relPath, exportName) {
  const code = fs
    .readFileSync(path.join(__dirname, '..', relPath), 'utf8')
    .replace(new RegExp(`^const ${exportName} = `, 'm'), `global.${exportName} = `);
  // eslint-disable-next-line no-eval
  eval(code);
}

const PROCESSES = [
  { processId: 'P1', processName: 'Painting', sequence: 1, active: true, processType: 'Paint', inRecipe: true, qtyPerUnit: 2, unit: 'Pcs', remarks: '', colorVariants: [] },
  { processId: 'P2', processName: 'Welding', sequence: 2, active: true, processType: 'Weld', inRecipe: false, qtyPerUnit: null, unit: '', remarks: '', colorVariants: [] },
];

function mount(html) {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `<div id="mapp-sheet-backdrop"></div>${html}`;
  loadAsGlobal('api.js', 'Api');
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
  window.confirm = jest.fn(() => true);
}

describe('MApp.ItemProcesses', () => {
  const ITEM = { name: 'Rim 26', size: '26 inch' };

  beforeEach(() => {
    mount(`
      <div class="mb-sheet" id="sheet-item-processes">
        <h2 id="item-processes-title"></h2>
        <div id="item-processes-body"></div>
        <button id="item-processes-save-btn">Save Changes</button>
      </div>
      <div id="mapp-toast-stack"></div>`);
    MApp.Api.call = jest.fn(async () => ({ success: true, data: PROCESSES }));
  });

  const body = () => document.getElementById('item-processes-body');

  test('asks for the processes that use this exact item and size', async () => {
    await MApp.ItemProcesses.open(ITEM);
    expect(MApp.Api.call).toHaveBeenCalledWith('getProcessesForItem', 'Rim 26', '26 inch');
  });

  test('shows membership, and a quantity only where it applies', async () => {
    await MApp.ItemProcesses.open(ITEM);

    expect(body().textContent).toContain('Painting');
    expect(body().textContent).toContain('In recipe');
    expect(body().textContent).toContain('Not used');
    expect(document.getElementById('item-proc-qty-0')).not.toBeNull();
    expect(document.getElementById('item-proc-qty-1')).toBeNull(); // not in recipe
  });

  test('toggling in gives the new mapping a usable default quantity', async () => {
    // The server rejects a mapping with no quantity; sending one it will
    // refuse would make the toggle look broken.
    await MApp.ItemProcesses.open(ITEM);

    body().querySelector('[data-toggle-recipe="1"]').click();

    expect(MApp.ItemProcesses.rows[1]._inRecipe).toBe(true);
    expect(document.getElementById('item-proc-qty-1').value).toBe('1');
  });

  // What the recipe says about one component: its own unit and a remark, both
  // set on the desktop. This form shows the unit beside the quantity and the
  // remark not at all.
  const IN_DOZENS = [
    { ...PROCESSES[0], processName: 'Lacing', qtyPerUnit: 3, unit: 'Dozen', remarks: 'stainless only' },
    PROCESSES[1],
    { ...PROCESSES[0], processId: 'P3', processName: 'Packing', qtyPerUnit: 5, unit: 'Gross', remarks: 'spares' },
  ];
  const sent = () => (MApp.Util.mutateSimple.mock.calls[0] || [null, []])[1][2];

  beforeEach(() => {
    MApp.Util.mutateSimple = jest.fn(async () => ({ success: true }));
  });

  test('a corrected quantity takes the unit and the remark back with it, and the other processes stay out of it', async () => {
    MApp.Api.call = jest.fn(async () => ({ success: true, data: IN_DOZENS }));
    await MApp.ItemProcesses.open(ITEM);
    document.getElementById('item-proc-qty-0').value = '4';

    await MApp.ItemProcesses.save();

    expect(MApp.Util.mutateSimple.mock.calls[0][0]).toBe('saveItemProcessMappings');
    expect(MApp.Util.mutateSimple.mock.calls[0][1].slice(0, 2)).toEqual(['Rim 26', '26 inch']);
    expect(sent()).toEqual([
      { processId: 'P1', inRecipe: true, qtyPerUnit: 4, unit: 'Dozen', remarks: 'stainless only' },
    ]);
  });

  test('a process switched on is sent alone, without touching the ones already in use', async () => {
    MApp.Api.call = jest.fn(async () => ({ success: true, data: IN_DOZENS }));
    await MApp.ItemProcesses.open(ITEM);
    body().querySelector('[data-toggle-recipe="1"]').click();
    document.getElementById('item-proc-qty-1').value = '2';

    await MApp.ItemProcesses.save();

    expect(sent()).toEqual([{ processId: 'P2', inRecipe: true, qtyPerUnit: 2, unit: '', remarks: '' }]);
  });

  test('a process switched off is sent as removed', async () => {
    MApp.Api.call = jest.fn(async () => ({ success: true, data: IN_DOZENS }));
    await MApp.ItemProcesses.open(ITEM);
    body().querySelector('[data-toggle-recipe="2"]').click();

    await MApp.ItemProcesses.save();

    expect(sent()).toEqual([expect.objectContaining({ processId: 'P3', inRecipe: false })]);
  });

  test('saving without a change sends nothing, also after switching one off and on again', async () => {
    MApp.Api.call = jest.fn(async () => ({ success: true, data: IN_DOZENS }));
    await MApp.ItemProcesses.open(ITEM);
    body().querySelector('[data-toggle-recipe="0"]').click();
    body().querySelector('[data-toggle-recipe="0"]').click();

    await MApp.ItemProcesses.save();

    expect(MApp.Util.mutateSimple).not.toHaveBeenCalled();
    expect(document.getElementById('mapp-toast-stack').textContent).toBe('No changes to save.');
    expect(document.getElementById('sheet-item-processes').classList.contains('mb-open')).toBe(false);
  });

  test('a zero quantity on a member process is refused before sending', async () => {
    MApp.Util.mutateSimple = jest.fn();
    await MApp.ItemProcesses.open(ITEM);
    document.getElementById('item-proc-qty-0').value = '0';

    await MApp.ItemProcesses.save();

    expect(MApp.Util.mutateSimple).not.toHaveBeenCalled();
  });

  test('removing from a process warns that only future lots change', async () => {
    // Past lots keep their own snapshotted components -- the server's own
    // reasoning -- so this is a warning, not a block.
    MApp.Util.mutateSimple = jest.fn(async () => ({ success: true }));
    await MApp.ItemProcesses.open(ITEM);
    body().querySelector('[data-toggle-recipe="0"]').click(); // remove P1

    await MApp.ItemProcesses.save();

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('only future lots change'));
  });

  test('declining that warning sends nothing', async () => {
    window.confirm = jest.fn(() => false);
    MApp.Util.mutateSimple = jest.fn();
    await MApp.ItemProcesses.open(ITEM);
    body().querySelector('[data-toggle-recipe="0"]').click();

    await MApp.ItemProcesses.save();

    expect(MApp.Util.mutateSimple).not.toHaveBeenCalled();
  });
});

describe('MApp.Dashboard', () => {
  const DATA = {
    kpis: {
      openPoCount: 4, openPoValue: 12000, billsThisMonthCount: 9, billsThisMonthValue: 45000,
      lowStockCount: 2, lowStockTotalDeficit: 30, inProgressProductionCount: 3,
      queuedProductionCount: 5, readyToDispatchUnits: 120, readyToDispatchProductCount: 2,
      contractorPayablesDue: 3000, contractorPayablesCount: 1, oldestPendingProductionDays: 12,
    },
    lowStockItems: [{ name: 'Rim 26', size: '26 inch', currentStock: 5, threshold: 20, deficit: 15 }],
    lowStockTotalCount: 2,
    readyToDispatchItems: [{ productId: 'X', productName: 'Kalpi 26', readyQty: 120 }],
    contractorPayables: [{ contractorName: 'rakesh', balanceDue: 3000 }],
  };

  // The dashboard is Home now, not a sheet behind a button: it renders
  // into Home's own container and Home does the fetching, so these drive
  // render() directly rather than an open() that no longer exists.
  beforeEach(() => {
    mount('<div id="home-dashboard"></div>');
    MApp.Api.call = jest.fn(async () => ({ success: true, data: DATA }));
  });

  const body = () => document.getElementById('home-dashboard').textContent;

  test('shows the KPIs the reduced mobile endpoint never returned', () => {
    MApp.Dashboard.render(DATA);

    expect(body()).toContain('Open POs');
    expect(body()).toContain('₹12000.00');
    expect(body()).toContain('Contractor payables');
    expect(body()).toContain('₹3000.00');
  });

  test('flags a long-waiting pending lot', () => {
    MApp.Dashboard.render(DATA);
    expect(body()).toContain('12 day(s)');
  });

  test('says how many low-stock rows were held back', () => {
    MApp.Dashboard.render(DATA);
    expect(body()).toContain('+1 more');
  });

  test('empty sections read as empty rather than broken', () => {
    MApp.Dashboard.render({ kpis: {} });

    expect(body()).toContain('Nothing below its threshold.');
    expect(body()).toContain('Nothing ready.');
    expect(body()).toContain('Nothing outstanding.');
  });

  test('offline, it says so in place of the dashboard and offers a retry', async () => {
    // It is the bulk of Home now, so leaving its skeletons pulsing would
    // read as "still loading" forever.
    document.body.innerHTML += '<div id="home-stats"></div><div id="home-activity"></div>';
    MApp.Api.call = jest.fn(async () => { throw new Error('offline'); });

    await MApp.Home._loadFullData();

    expect(document.querySelector('#home-dashboard .mb-state-retry')).not.toBeNull();
  });
});

describe('MApp.Process availability', () => {
  beforeEach(() => {
    mount('<div class="mb-card-sub" id="process-wip-0" hidden></div>');
  });

  const el = () => document.getElementById('process-wip-0');

  test('reports what the pool holds for each input', async () => {
    MApp.Api.call = jest.fn(async () => ({
      success: true,
      data: [{ outputItemName: 'Frame 26', availableQty: 40 }],
    }));

    await MApp.Process.showWip({ processId: 'P1' }, 0);

    expect(MApp.Api.call).toHaveBeenCalledWith('getProcessWipData', 'P1');
    expect(el().textContent).toContain('Frame 26');
    expect(el().textContent).toContain('40 available');
  });

  test('a missing pool bucket is not reported as zero', async () => {
    // "no bucket" and "zero available" are different answers, and only
    // one of them means the input has run out.
    MApp.Api.call = jest.fn(async () => ({
      success: true,
      data: [{ outputItemName: 'Frame 26', availableQty: null }],
    }));

    await MApp.Process.showWip({ processId: 'P1' }, 0);

    expect(el().textContent).toContain('no pool bucket');
    expect(el().textContent).not.toContain('0 available');
  });

  test('toggles closed on a second tap', async () => {
    MApp.Api.call = jest.fn(async () => ({ success: true, data: [] }));
    await MApp.Process.showWip({ processId: 'P1' }, 0);
    expect(el().hidden).toBe(false);

    await MApp.Process.showWip({ processId: 'P1' }, 0);
    expect(el().hidden).toBe(true);
  });
});

describe('Log Lot contractor rate', () => {
  beforeEach(() => {
    mount('<div class="mb-field-hint" id="lot-rate-hint" hidden></div>');
    // The rate card is keyed on the lot's own process type and size, so
    // both come off the chosen process. They used to be read off the
    // cascade fields (selection.size/type), which is the operator's
    // process FILTER and only ever happened to agree with the process.
    MApp.Production.selection = {
      process: { processId: 'PRC-PNT', processName: 'Paint 26', processType: 'Paint', outputItemName: 'Painted Frame 26 inch' }
    };
    MApp.Production.selectedAssignedTo = 'Rakesh';
  });

  const hint = () => document.getElementById('lot-rate-hint');

  test('shows the rate on file for this contractor, type and size', async () => {
    MApp.Api.call = jest.fn(async () => ({ success: true, data: { ratePerUnit: 40 } }));

    await MApp.Production._showContractorRate();

    expect(MApp.Api.call).toHaveBeenCalledWith('getContractorRateForProcessType', 'Rakesh', 'Paint', '26 inch');
    expect(hint().textContent).toContain('₹40.00');
    expect(hint().hidden).toBe(false);
  });

  test('says plainly when there is no rate, because the payable will be zero', async () => {
    MApp.Api.call = jest.fn(async () => ({ success: true, data: null }));

    await MApp.Production._showContractorRate();

    expect(hint().textContent).toContain('No rate on file');
    expect(hint().textContent).toContain('payable will be zero');
  });

  test('stays quiet until both contractor and process type are known', async () => {
    MApp.Api.call = jest.fn();
    MApp.Production.selectedAssignedTo = '';

    await MApp.Production._showContractorRate();

    expect(MApp.Api.call).not.toHaveBeenCalled();
    expect(hint().hidden).toBe(true);
  });

  test('a superseded lookup does not overwrite a newer one', async () => {
    // Picking a second contractor while the first request is in flight
    // must not paint the first contractor's rate against the second.
    let releaseFirst;
    MApp.Api.call = jest.fn(() => new Promise(res => {
      releaseFirst = () => res({ success: true, data: { ratePerUnit: 999 } });
    }));
    const stale = MApp.Production._showContractorRate();

    MApp.Api.call = jest.fn(async () => ({ success: true, data: { ratePerUnit: 40 } }));
    await MApp.Production._showContractorRate();
    releaseFirst();
    await stale;

    expect(hint().textContent).toContain('₹40.00');
    expect(hint().textContent).not.toContain('999');
  });

  // An edit keeps the lot's saved rate unless its contractor changes
  // (save_production), so the hint must not promise today's card.
  describe('on an edit', () => {
    const saved = { assignedTo: 'rakesh', contractorRate: 30, extraChargeType: '', extraChargeAmount: 0 };

    afterEach(() => { MApp.Production.editingLot = null; });

    test('shows the rate saved on the lot, and that the card differs', async () => {
      MApp.Production.editingLot = saved;
      MApp.Api.call = jest.fn(async () => ({ success: true, data: { ratePerUnit: 40 } }));

      await MApp.Production._showContractorRate();

      expect(hint().textContent).toContain('Saved rate: ₹30.00');
      expect(hint().textContent).toContain('The rate card says ₹40.00');
    });

    test('says nothing more when the card agrees', async () => {
      MApp.Production.editingLot = saved;
      MApp.Api.call = jest.fn(async () => ({ success: true, data: { ratePerUnit: 30 } }));

      await MApp.Production._showContractorRate();

      expect(hint().textContent).toContain('Saved rate: ₹30.00');
      expect(hint().textContent).not.toContain('The rate card says');
    });

    test('a different contractor is priced from their card', async () => {
      MApp.Production.editingLot = saved;
      MApp.Production.selectedAssignedTo = 'Sanjay';
      MApp.Api.call = jest.fn(async () => ({ success: true, data: { ratePerUnit: 40 } }));

      await MApp.Production._showContractorRate();

      expect(hint().textContent).toContain('Rate on file: ₹40.00');
    });

    test('a saved lot holding no rate is priced from the card, like the save', async () => {
      MApp.Production.editingLot = { ...saved, contractorRate: 0 };
      MApp.Api.call = jest.fn(async () => ({ success: true, data: { ratePerUnit: 40 } }));

      await MApp.Production._showContractorRate();

      expect(hint().textContent).toContain('Rate on file: ₹40.00');
    });
  });
});
