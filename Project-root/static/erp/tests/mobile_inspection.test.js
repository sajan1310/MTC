/**
 * Inspection in the phone app (MApp.Inspection).
 *
 * The server decides every rule (inspection_service.py, tested in
 * tests/erp/test_inspection.py). What this file holds is the screen's side
 * of the contract: opening a lot sends nothing, each tick sends one
 * decision and then shows the row the server returns, "Needs admin review"
 * saves with its remarks, an inspector's clear button stays locked until
 * every item is ticked while an admin's does not, the dialog before
 * clearing lists exactly what would be accepted, only an admin is offered
 * "Acknowledge & Proceed", and a cleared lot thanks the inspector by name
 * for the process. On a tablet the inspection sheets fill the screen.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const VIEWS_HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8'
);
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'mobile_styles.css'), 'utf8');

function loadAsGlobal(relPath, exportName) {
  const code = fs
    .readFileSync(path.join(__dirname, '..', relPath), 'utf8')
    .replace(new RegExp(`^const ${exportName} = `, 'm'), `global.${exportName} = `);
  // eslint-disable-next-line no-eval
  eval(code);
}

/** The real sheet markup, so a test cannot pass against a fixture the
 *  template does not contain. */
function sheet(id) {
  const at = VIEWS_HTML.indexOf(`id="${id}"`);
  const open = VIEWS_HTML.lastIndexOf('<div', at);
  return VIEWS_HTML.slice(open, VIEWS_HTML.indexOf('<!--', at));
}

function mount() {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    ${sheet('sheet-inspections')}
    ${sheet('sheet-inspection')}
    ${sheet('sheet-inspection-reconcile')}
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
  loadAsGlobal('api.js', 'Api');
  // api.js's PO_STATUS is a page-wide constant in the browser; statusChipClass
  // reads it for a status it does not know.
  global.PO_STATUS = Object.freeze({ ISSUED: 'PO Issued', PARTIAL: 'Partially Received', COMPLETED: 'Completed', CANCELLED: 'Cancelled' });
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const INSPECTOR = { id: 3, name: 'Alex Doe', role: 'quality_lead', roleLabel: 'Quality Lead' };
const LOT = {
  rowIdx: 7, lotNumber: 'LOT-PNT005-0011', date: '24/10/2026', dateRaw: '2026-10-24',
  processName: 'Powder Coating', outputItemName: '26in Rim Painted', productName: '',
  qty: 60, status: 'Pending', colors: ['Black'], updatedAt: ''
};

function item(key, itemName, qty, extra = {}) {
  return {
    key, itemName, size: '26in', color: '', narration: '', qty, unit: 'Pcs',
    fingerprint: `${qty}|`, state: 'pending', result: null, previous: null, ...extra
  };
}

function checklist(overrides = {}) {
  return {
    success: true,
    data: {
      lot: { ...LOT },
      inspection: { status: 'in_progress', remarks: '', stage: 'partial' },
      items: [
        item('spoke', 'Spoke 12G', 45, { state: 'revised', previous: { qty: 50, narration: '' } }),
        item('tape', 'Rim Tape', 60, { state: 'checked', result: 'pass' }),
        item('cap', 'Valve Cap', 60, { state: 'new' })
      ],
      removed: [],
      summary: { total: 3, checked: 1, passed: 1, failed: 0, revised: 1, added: 1, removed: 0, complete: false },
      inspector: { ...INSPECTOR },
      canAcknowledge: false,
      canReturn: false,
      ...overrides
    }
  };
}

const body = () => document.getElementById('inspection-body');
const footer = () => document.getElementById('inspection-footer');
const clearBtn = () => document.getElementById('inspection-clear-btn');
const rowBox = key => [...body().querySelectorAll('[data-insp-row]')]
  .find(r => r.dataset.inspRow === key).querySelector('.mb-insp-check');

async function openChecklist(response = checklist()) {
  MApp.Api.call = jest.fn(async () => response);
  MApp.Api.mutate = jest.fn();
  await MApp.Inspection.openChecklist(7);
}

describe('the checklist', () => {
  beforeEach(mount);

  test('opening a lot draws it and sends nothing', async () => {
    await openChecklist();
    expect(MApp.Api.call).toHaveBeenCalledWith('getInspection', 7);
    expect(MApp.Api.mutate).not.toHaveBeenCalled();
    expect(body().textContent).toContain('Powder Coating');
    expect(body().textContent).toContain('1/3');
    expect(document.getElementById('inspection-progress').textContent).toContain('Partially checked');
  });

  test('every item is a box to tick; changed and added ones come back unticked, badged, with what they were', async () => {
    await openChecklist();
    const rows = [...body().querySelectorAll('[data-insp-row]')];
    const spoke = rows.find(r => r.dataset.inspRow === 'spoke');
    const cap = rows.find(r => r.dataset.inspRow === 'cap');

    expect(body().querySelector('[data-insp-result]')).toBeNull(); // no Pass / Fail
    expect(spoke.textContent).toContain('Revised');
    expect(spoke.textContent).toContain('was 50');
    expect(rowBox('spoke').checked).toBe(false);
    expect(cap.textContent).toContain('New');
    expect(rowBox('tape').checked).toBe(true);
  });

  test("an inspector's sign-off names them and stays locked until every item is ticked", async () => {
    await openChecklist();
    expect(footer().textContent.replace(/\s+/g, ' ')).toContain('Inspector: Alex Doe | Role: Quality Lead');
    expect(clearBtn().disabled).toBe(true);
    expect(footer().textContent).toContain('2 items still to tick.');

    const done = checklist();
    done.data.items = done.data.items.map(i => ({ ...i, state: 'checked', result: 'pass', previous: null }));
    done.data.summary = { total: 3, checked: 3, passed: 3, failed: 0, revised: 0, added: 0, removed: 0, complete: true };
    await openChecklist(done);
    expect(clearBtn().disabled).toBe(false);
  });

  test('a lot that needs review waits for an admin, and says so', async () => {
    const review = checklist();
    review.data.inspection = { status: 'flagged', stage: 'needs_review', remarks: 'Spokes are 13G', flaggedByName: 'Alex Doe' };
    review.data.summary.complete = true;
    await openChecklist(review);
    expect(clearBtn().disabled).toBe(true);
    expect(footer().textContent).toContain('Waiting for an admin to review this lot.');
    expect(document.getElementById('inspection-needs-review').checked).toBe(true);
  });

  test('a tick sends one decision and shows the row the server returns', async () => {
    await openChecklist();
    MApp.Api.mutate = jest.fn(async () => ({
      success: true,
      message: 'Lot #LOT-PNT005-0011 is now In Progress.',
      data: {
        key: 'cap', result: 'pass', lotStatus: 'In Progress', stage: 'partial',
        item: item('cap', 'Valve Cap', 60, { state: 'checked', result: 'pass' }),
        summary: { total: 3, checked: 2, passed: 2, failed: 0, revised: 1, added: 0, removed: 0, complete: false }
      }
    }));

    rowBox('cap').click();
    await flush();
    await flush();

    expect(MApp.Api.mutate).toHaveBeenCalledWith('setInspectionCheck', 7, 'cap', 'checked', '60|');
    expect(document.getElementById('inspection-lot-status').textContent).toBe('In Progress');
    expect(body().textContent).toContain('2/3');
    expect(rowBox('cap').checked).toBe(true);
    expect(rowBox('cap').disabled).toBe(false);
  });

  test('ticking a ticked item unticks it', async () => {
    await openChecklist();
    MApp.Api.mutate = jest.fn(async () => ({
      success: true, message: '',
      data: { key: 'tape', result: null, lotStatus: 'Pending', stage: 'not_started', item: item('tape', 'Rim Tape', 60),
        summary: { total: 3, checked: 0, passed: 0, failed: 0, revised: 1, added: 1, removed: 0, complete: false } }
    }));
    await MApp.Inspection.toggle('tape');
    expect(MApp.Api.mutate).toHaveBeenCalledWith('setInspectionCheck', 7, 'tape', '', '60|');
    expect(rowBox('tape').checked).toBe(false);
  });

  test('asking for a review needs remarks first, and the box does not stay ticked without them', async () => {
    await openChecklist();
    const box = document.getElementById('inspection-needs-review');
    box.click();
    await flush();
    expect(MApp.Api.mutate).not.toHaveBeenCalled();
    expect(box.checked).toBe(false);
  });

  test('ticking Needs admin review saves it with the remarks, and the lot then waits for an admin', async () => {
    await openChecklist();
    MApp.Api.mutate = jest.fn(async () => ({
      success: true, message: 'Saved. Lot #LOT-PNT005-0011 is waiting for an admin\'s review.',
      data: { status: 'flagged', remarks: 'Spokes are 13G', stage: 'needs_review', flaggedByName: 'Alex Doe',
        summary: checklist().data.summary }
    }));
    document.getElementById('inspection-remarks').value = 'Spokes are 13G';
    document.getElementById('inspection-needs-review').click();
    await flush();
    await flush();

    expect(MApp.Api.mutate).toHaveBeenCalledWith('setInspectionReview', 7, true, 'Spokes are 13G');
    expect(body().textContent).toContain('Needs admin review by Alex Doe');
    expect(document.getElementById('inspection-needs-review').checked).toBe(true);
    expect(footer().textContent).toContain('Waiting for an admin to review this lot.');
  });

  test('an admin may clear a partly ticked lot: the button is open, and says what is left', async () => {
    await openChecklist(checklist({ canAcknowledge: true, canReturn: true }));
    expect(clearBtn().disabled).toBe(false);
    expect(footer().textContent).toContain('2 items not ticked. You can still clear the lot; you will see them first.');
  });

  test('the page order is the phone\'s screen order: details, checklist, review', async () => {
    // A screen reader reads the page, not the layout: details drawn first
    // but placed last in the page were heard after every checklist row.
    await openChecklist();
    const parts = [...body().querySelector('.mb-insp-layout').children].map(el => el.className);
    expect(parts).toEqual(['mb-insp-head', 'mb-insp-main', 'mb-insp-review-panel']);
    expect(body().querySelector('aside')).toBeNull();
  });

  test('"Needs admin review" is a panel of its own, apart from the material list', async () => {
    await openChecklist();
    const box = document.getElementById('inspection-needs-review');
    expect(box.closest('.mb-insp-list')).toBeNull();
    const panel = box.closest('.mb-insp-review-panel');
    expect(panel).not.toBeNull();
    expect(panel.querySelector('h3').textContent).toBe('Admin review');
    expect(panel.contains(document.getElementById('inspection-remarks'))).toBe(true);
  });

  test('every item carries its size, colour and specification as cells, under named columns', async () => {
    const data = checklist();
    data.data.items[1] = item('tape', 'Rim Tape', 60, { state: 'checked', result: 'pass', color: 'Red', narration: 'Cloth' });
    await openChecklist(data);
    const head = [...body().querySelectorAll('.mb-insp-thead span')].map(s => s.textContent);
    expect(head).toEqual(['', 'Item', 'Size', 'Colour', 'Specification', 'Qty', 'Remark']);
    const tape = [...body().querySelectorAll('[data-insp-row]')].find(r => r.dataset.inspRow === 'tape');
    expect([...tape.querySelectorAll('.mb-insp-cell')].map(c => c.textContent)).toEqual(['26in', 'Red', 'Cloth']);
    expect(tape.querySelector('.mb-insp-meta').textContent).toBe('26in · Red · Cloth'); // the phone's one line
  });
});

describe('submitting', () => {
  beforeEach(mount);

  const changed = canAcknowledge => ({
    success: true,
    message: 'The live Production Sheet differs from what was checked.',
    data: {
      cleared: false, token: 't1', changedAgain: false, canAcknowledge,
      discrepancies: [{
        kind: 'changed', key: 'spoke', itemName: 'Spoke 12G', size: '26in', color: '', unit: 'Pcs',
        changes: [{ field: 'qty', label: 'Quantity', from: 50, to: 45 }]
      }]
    }
  });

  test('a changed sheet opens the dialog with the exact differences', async () => {
    await openChecklist();
    MApp.Api.mutate = jest.fn(async () => changed(false));
    await MApp.Inspection.submit();

    const dialog = document.getElementById('inspection-reconcile-body').textContent;
    expect(dialog).toContain('Spoke 12G · 26in: quantity changed from 50 to 45');
    expect(dialog).toContain('Targeted changes have been detected in the live Production Sheet. Do you confirm these changes apply to this inspected lot?');
    expect(document.getElementById('inspection-reconcile-title').textContent).toBe('Production Sheet changed');
    const actions = document.getElementById('inspection-reconcile-footer').textContent;
    expect(actions).toContain('Re-inspect Modified Items');
    expect(actions).not.toContain('Acknowledge');
  });

  test('an admin clearing a partly ticked lot first sees exactly what is not ticked', async () => {
    await openChecklist(checklist({ canAcknowledge: true }));
    MApp.Api.mutate = jest.fn()
      .mockResolvedValueOnce({
        success: true, message: '2 item(s) not ticked.',
        data: {
          cleared: false, token: 't2', changedAgain: false, canAcknowledge: true,
          discrepancies: [
            { kind: 'unchecked', key: 'spoke', itemName: 'Spoke 12G', size: '26in', color: '', unit: 'Pcs', qty: 45 },
            { kind: 'unchecked', key: 'cap', itemName: 'Valve Cap', size: '26in', color: '', unit: 'Pcs', qty: 60 }
          ]
        }
      })
      .mockResolvedValueOnce({
        success: true, message: '',
        data: { cleared: true, lotNumber: LOT.lotNumber, processName: 'Powder Coating', inspector: INSPECTOR,
          acknowledged: [{ kind: 'unchecked' }, { kind: 'unchecked' }] }
      });

    await MApp.Inspection.submit();
    const dialog = document.getElementById('inspection-reconcile-body').textContent;
    expect(document.getElementById('inspection-reconcile-title').textContent).toBe('Items not ticked');
    expect(dialog).toContain('2 items are not ticked. Clear the lot without them?');
    expect(dialog).toContain('Spoke 12G · 26in: 45 Pcs');
    const actions = document.getElementById('inspection-reconcile-footer').textContent;
    expect(actions).toContain('Back to the checklist');
    expect(actions).toContain('Acknowledge & Proceed');

    await MApp.Inspection.acknowledge();
    expect(MApp.Api.mutate).toHaveBeenLastCalledWith('clearInspection', 7, 't2');
    expect(body().textContent).toContain('2 items cleared by an admin without a tick');
  });

  test('an admin may acknowledge, sending back the token of the list they saw', async () => {
    await openChecklist(checklist({ canAcknowledge: true }));
    MApp.Api.mutate = jest.fn()
      .mockResolvedValueOnce(changed(true))
      .mockResolvedValueOnce({
        success: true, message: '',
        data: { cleared: true, lotNumber: LOT.lotNumber, processName: 'Powder Coating', inspector: INSPECTOR, acknowledged: [{}] }
      });

    await MApp.Inspection.submit();
    expect(document.getElementById('inspection-reconcile-footer').textContent).toContain('Acknowledge & Proceed');
    await MApp.Inspection.acknowledge();
    await flush();

    expect(MApp.Api.mutate).toHaveBeenLastCalledWith('clearInspection', 7, 't1');
    expect(body().textContent).toContain('changes accepted by an admin');
  });

  test('re-inspecting reloads the checklist as the sheet now stands', async () => {
    await openChecklist();
    MApp.Api.mutate = jest.fn(async () => changed(false));
    await MApp.Inspection.submit();
    MApp.Api.call.mockClear();
    await MApp.Inspection.reinspect();
    expect(MApp.Api.call).toHaveBeenCalledWith('getInspection', 7);
  });

  test('a cleared lot thanks the inspector by name, for the process', async () => {
    await openChecklist();
    MApp.Api.mutate = jest.fn(async () => ({
      success: true, message: '',
      data: { cleared: true, lotNumber: LOT.lotNumber, processName: 'Powder Coating', inspector: INSPECTOR, acknowledged: [] }
    }));
    await MApp.Inspection.submit();

    expect(body().textContent).toContain('Thank you, Alex Doe. Your lot has been cleared for Powder Coating.');
    expect(footer().textContent).toContain('Back to the lot list');
  });
});

describe('the lot list', () => {
  beforeEach(mount);

  const lot = (rowIdx, lotNumber, status, stage, summary = { total: 3, checked: 0 }) => ({
    ...LOT, rowIdx, lotNumber, status, itemCount: 3, lastUpdated: '',
    inspection: { stage, summary }
  });

  test("the work list keeps the server's order; each stage has its own chip", async () => {
    MApp.Api.call = jest.fn(async () => ({
      success: true,
      data: [
        lot(1, 'LOT-A', 'Pending', 'not_started'),
        lot(2, 'LOT-B', 'In Progress', 'needs_review', { total: 3, checked: 1 }),
        lot(3, 'LOT-C', 'In Progress', 'cleared', { total: 3, checked: 3 }),
        lot(4, 'LOT-D', 'In Progress', 'partial', { total: 3, checked: 2 }),
        lot(5, 'LOT-E', 'In Progress', 'complete', { total: 3, checked: 3 })
      ]
    }));
    await MApp.Inspection.open();

    const titles = () => [...document.querySelectorAll('#inspections-list .mb-card-title')].map(t => t.textContent);
    expect(titles()).toEqual(['LOT-A', 'LOT-B', 'LOT-D', 'LOT-E']);
    const list = document.getElementById('inspections-list').textContent;
    expect(list).toContain('Needs review 1/3');
    expect(list).toContain('Partially checked 2/3');
    expect(list).toContain('All checked');

    MApp.Inspection.filterBy('partial');
    expect(titles()).toEqual(['LOT-D']);
    MApp.Inspection.filterBy('cleared');
    expect(titles()).toEqual(['LOT-C']);
    expect(document.querySelectorAll('#inspections-filter-bar [data-insp-filter]')).toHaveLength(7);
  });

  // Asked 2026-12-12: one chip with every inspection together. The screen
  // still opens on "To inspect", the work list.
  test('"All" shows every lot together, inspected or not, in the server\'s order', async () => {
    MApp.Api.call = jest.fn(async () => ({
      success: true,
      data: [
        lot(1, 'LOT-A', 'Pending', 'not_started'),
        lot(2, 'LOT-B', 'Completed', 'cleared', { total: 3, checked: 3 }),
        lot(3, 'LOT-C', 'In Progress', 'partial', { total: 3, checked: 1 }),
        lot(4, 'LOT-D', 'Completed', 'not_started')
      ]
    }));
    await MApp.Inspection.open();
    const titles = () => [...document.querySelectorAll('#inspections-list .mb-card-title')].map(t => t.textContent);
    const active = () => [...document.querySelectorAll('#inspections-filter-bar .mb-filter-chip.active')].map(c => c.textContent);
    expect(active()).toEqual(['To inspect']);
    expect(titles()).toEqual(['LOT-A', 'LOT-C']);

    document.querySelector('#inspections-filter-bar [data-insp-filter="all"]').click();
    expect(active()).toEqual(['All']);
    expect(titles()).toEqual(['LOT-A', 'LOT-B', 'LOT-C', 'LOT-D']);

    // A search narrows "All" like any other chip.
    MApp.Inspection.onSearch('LOT-B');
    expect(titles()).toEqual(['LOT-B']);
  });

  test('"All" pages its lots fifty at a time, like every phone list', async () => {
    const many = Array.from({ length: 60 }, (_, i) => lot(i + 1, `LOT-${String(i + 1).padStart(2, '0')}`, 'Completed', 'cleared',
      { total: 3, checked: 3 }));
    MApp.Api.call = jest.fn(async () => ({ success: true, data: many }));
    await MApp.Inspection.open();
    MApp.Inspection.filterBy('all');
    expect(document.querySelectorAll('#inspections-list .mb-card-title')).toHaveLength(50);
    // (Not clicked here: every earlier test's copy of mobile.js still
    // listens for that click on the same document.)
    expect(document.querySelector('#inspections-list .mb-load-more').textContent).toMatch(/Show 10 more\s*\(10 not shown\)/);
  });

  // Reported 2026-11-03: lots seemed to disappear and reappear between
  // loads. Sorted by stage, the lot just ticked jumped to the top while the
  // list came back at the same scroll position.
  test('a lot keeps its place when it is ticked and the list reloads', async () => {
    const lots = [lot(1, 'LOT-A', 'Pending', 'not_started'), lot(2, 'LOT-B', 'Pending', 'not_started'),
      lot(3, 'LOT-C', 'Pending', 'not_started')];
    MApp.Api.call = jest.fn(async () => ({ success: true, data: lots }));
    await MApp.Inspection.open();
    const titles = () => [...document.querySelectorAll('#inspections-list .mb-card-title')].map(t => t.textContent);
    expect(titles()).toEqual(['LOT-A', 'LOT-B', 'LOT-C']);

    lots[2] = lot(3, 'LOT-C', 'In Progress', 'partial', { total: 3, checked: 1 });
    await MApp.Inspection.load({ keep: true });
    expect(titles()).toEqual(['LOT-A', 'LOT-B', 'LOT-C']);
  });

  // It used to drop out of "To inspect" half-checked the moment Production
  // marked the lot Completed, and showed again only under its stage chip.
  test("a started inspection stays on the work list until it is cleared, whatever the lot's status", async () => {
    const started = (rowIdx, lotNumber, status, stage, inspStatus) => ({
      ...lot(rowIdx, lotNumber, status, stage), inspection: { stage, status: inspStatus, summary: { total: 3, checked: 1 } }
    });
    MApp.Api.call = jest.fn(async () => ({
      success: true,
      data: [
        started(1, 'LOT-A', 'Completed', 'partial', 'in_progress'),
        started(2, 'LOT-B', 'Completed', 'needs_review', 'flagged'),
        lot(3, 'LOT-C', 'Completed', 'not_started'),
        started(4, 'LOT-D', 'Cancelled', 'partial', 'in_progress'),
        started(5, 'LOT-E', 'Completed', 'cleared', 'cleared'),
        lot(6, 'LOT-F', 'pending', 'not_started')
      ]
    }));
    await MApp.Inspection.open();
    const titles = () => [...document.querySelectorAll('#inspections-list .mb-card-title')].map(t => t.textContent);
    // Started and open: A, B. Never started and Completed: not work (C).
    // Cancelled: the server refuses it (D). Cleared: done (E). Status
    // matched whatever its case (F).
    expect(titles()).toEqual(['LOT-A', 'LOT-B', 'LOT-F']);
  });

  test('on a wide screen the list is a table, one row per lot, and a row opens its checklist', async () => {
    window.matchMedia = jest.fn(() => ({ matches: true, addEventListener: jest.fn() }));
    try {
      MApp.Api.call = jest.fn(async name => (name === 'getInspectionLots'
        ? { success: true, data: [lot(2, 'LOT-B', 'In Progress', 'partial', { total: 3, checked: 2 }), lot(1, 'LOT-A', 'Pending', 'not_started')] }
        : checklist()));
      await MApp.Inspection.open();

      const list = document.getElementById('inspections-list');
      expect(list.classList.contains('mb-insp-tabular')).toBe(true);
      // The ticked count lives in the Inspection badge, not a column of its
      // own (it was shown twice, and that column helped push the table past
      // a portrait tablet's width).
      expect([...list.querySelectorAll('.mb-insp-lhead span')].map(s => s.textContent))
        .toEqual(['Lot', 'Process · Item', 'Lot status', 'Inspection', 'Updated']);
      const rows = [...list.querySelectorAll('.mb-insp-lrow')];
      // The server's order, as it sent them.
      expect(rows.map(r => r.querySelector('.mb-card-title').textContent)).toEqual(['LOT-B', 'LOT-A']);
      expect(rows[0].textContent.match(/2\/3/g)).toHaveLength(1);
      expect(list.querySelector('.mb-insp-card')).toBeNull();

      rows[0].click();
      await flush();
      expect(MApp.Api.call).toHaveBeenLastCalledWith('getInspection', 2);
    } finally {
      delete window.matchMedia;
    }
  });

  test('turning the tablet redraws a loaded list, but never paints over a load error', async () => {
    let onWidth = null;
    window.matchMedia = jest.fn(() => ({ matches: false, addEventListener: (type, fn) => { onWidth = fn; } }));
    try {
      MApp.Api.call = jest.fn(async () => ({ success: false, message: 'Server unreachable' }));
      await MApp.Inspection.open();
      expect(onWidth).not.toBeNull();
      onWidth();
      const list = document.getElementById('inspections-list');
      expect(list.querySelector('.mb-state-error')).not.toBeNull();
      expect(list.textContent).toContain('Retry');

      MApp.Api.call = jest.fn(async () => ({ success: true, data: [lot(1, 'LOT-A', 'Pending', 'not_started')] }));
      await MApp.Inspection.load();
      list.innerHTML = '';
      onWidth();
      expect(list.querySelectorAll('.mb-card-title')).toHaveLength(1);
    } finally {
      delete window.matchMedia;
    }
  });
});

describe('on a tablet', () => {
  // The owner, 2026-10-26: "tablet UI doesn't cover the entire screen, it
  // appears like mobile UI". 600px on both sides keeps a sideways phone
  // (wide but short) in its frame.
  test('the whole app fills a tablet, not only inspection, and card lists take columns', () => {
    const at = STYLES.indexOf('@media (min-width: 600px) and (min-height: 600px) {');
    expect(at).toBeGreaterThan(STYLES.indexOf('--mb-sheet-x: -50%;')); // after the frame it undoes
    const block = STYLES.slice(at, STYLES.indexOf('\n}', at));
    expect(block).toMatch(/#mapp-root \{\s*max-width: none;/);
    expect(block).toMatch(/\.mb-sheet \{\s*right: 0;\s*left: 0;\s*width: auto;\s*--mb-sheet-x: 0px;/);
    expect(block).toMatch(/\.mb-list \{\s*display: grid;/);
    // An empty state is drawn in a plain <div>: anything that is not a
    // record spans the row, or "No matching lots" sits in one narrow column.
    expect(block).toMatch(/\.mb-list > :not\(\.mb-card\) \{ grid-column: 1 \/ -1; \}/);
  });

  test('the lot table fits a portrait tablet: its rows need no more than 46rem less the padding', () => {
    // 800px wide in portrait cut 'Ticked' and 'Updated' off (2026-10-26).
    // Rows hold one minimum width, under the 46rem (736px) at which the
    // table starts less the sheet's 2 x 20px padding; past it they scroll.
    const rule = STYLES.match(/\.mb-insp-lhead,\s*\.mb-insp-lrow \{([^}]*)\}/)[1];
    const minWidth = Number(rule.match(/min-width: ([\d.]+)rem;/)[1]);
    expect(minWidth * 16).toBeLessThanOrEqual(736 - 40);
    const tracks = rule.match(/grid-template-columns: ([^;]+);/)[1].match(/[\d.]+rem/g).map(parseFloat);
    expect(tracks.reduce((a, b) => a + b, 0)).toBeLessThan(minWidth);
    expect(STYLES).toMatch(/#inspections-list\.mb-insp-tabular \{[^}]*overflow-x: auto;/);
  });

  test('from 46rem the checklist is a table: each row a grid of the named columns', () => {
    expect(STYLES).toMatch(/\.mb-insp-thead,\s*\.mb-insp-list \.mb-insp-row \{\s*display: grid;\s*grid-template-columns: var\(--mb-insp-cols\);/);
    expect(STYLES).toMatch(/\.mb-insp-row \.mb-insp-item \{ display: contents; \}/);
    expect(STYLES).toMatch(/\.mb-insp-row \.mb-insp-cell \{ display: block;/);
  });

  test('the three inspection sheets fill the screen instead of the 480px phone frame', () => {
    for (const id of ['sheet-inspections', 'sheet-inspection', 'sheet-inspection-reconcile']) {
      expect(sheet(id)).toMatch(/class="mb-sheet mb-sheet-full"/);
    }
    // Inside the 640px block, after the rule that frames every sheet at 480px.
    const frame = STYLES.indexOf('--mb-sheet-x: -50%;');
    const full = STYLES.search(/@media \(min-width: 640px\) \{\s*\.mb-sheet\.mb-sheet-full \{[^}]*left: 0;[^}]*width: auto;[^}]*--mb-sheet-x: 0px;/);
    expect(frame).toBeGreaterThan(-1);
    expect(full).toBeGreaterThan(frame);
  });
});
