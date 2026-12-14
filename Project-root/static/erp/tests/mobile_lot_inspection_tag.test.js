/**
 * The inspection tag under each lot's status on the phone and tablet
 * Production cards (asked 2026-12-12; desktop's Production Log shows the
 * same, production_inspection_tag.test.js).
 *
 * getProductionData sends each lot's inspection_service.stage() as
 * inspectionStage (tests/erp/test_inspection.py). The card shows it under
 * the status chip in the Inspections sheet's colours, none for a lot with no
 * stage, and the Inspections sheet keeps the cards current as lots are
 * ticked, reviewed and cleared.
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

const lot = o => ({
  processId: 'PRC-1', date: '12/12/2026', dateRaw: '2026-12-12', qty: 10,
  assignedTo: 'sanjay', status: 'Pending', colorQty: [], ...o
});

const LOTS = [
  lot({ rowIdx: 1, lotNumber: 'LOT-A', inspectionStage: 'not_started' }),
  lot({ rowIdx: 2, lotNumber: 'LOT-B', status: 'In Progress', inspectionStage: 'partial' }),
  lot({ rowIdx: 3, lotNumber: 'LOT-C', status: 'In Progress', inspectionStage: 'complete' }),
  lot({ rowIdx: 4, lotNumber: 'LOT-D', status: 'In Progress', inspectionStage: 'needs_review' }),
  lot({ rowIdx: 5, lotNumber: 'LOT-E', status: 'Completed', inspectionStage: 'cleared' }),
  lot({ rowIdx: 6, lotNumber: 'LOT-F', status: 'Cancelled', inspectionStage: '' }),
  // An offline copy saved before the field existed.
  lot({ rowIdx: 7, lotNumber: 'LOT-G' })
];

function mount() {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    <div id="production-list"></div>
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
  loadAsGlobal('api.js', 'Api', '\nglobal.PO_STATUS = PO_STATUS;');
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
  MApp.Production.lots = LOTS.map(l => ({ ...l }));
  MApp.Production.entries = MApp.Search.index(MApp.Production.lots, MApp.Production.SEARCH);
  MApp.Production.searchTerm = '';
  MApp.Production.processById = { 'PRC-1': { processName: 'Frame Painting' } };
  MApp.Production.render();
}

const cardFor = lotNumber => [...document.querySelectorAll('#production-list .mb-card')]
  .find(c => c.querySelector('.mb-card-title').textContent === lotNumber);
const tagFor = lotNumber => cardFor(lotNumber).querySelector('[data-inspection-stage]');

beforeEach(mount);

test('each card shows where its inspection stands, under its status', () => {
  expect(['LOT-A', 'LOT-B', 'LOT-C', 'LOT-D', 'LOT-E'].map(n => tagFor(n).textContent)).toEqual([
    'Inspection Pending',
    'Inspection partially complete',
    // Every item ticked but not cleared yet: the inspection is not done.
    'Inspection partially complete',
    'Needs admin review',
    'Inspected'
  ]);
  // Stacked under the status chip, in the status's own column.
  const stack = cardFor('LOT-B').querySelector('.mapp-lot-status');
  expect(stack.firstElementChild.matches('select[data-lot-action="status"]')).toBe(true);
  expect(stack.lastElementChild).toBe(tagFor('LOT-B'));
});

test('the colours are the Inspections sheet\'s', () => {
  expect(tagFor('LOT-A').classList.contains('mb-insp-stage-not-started')).toBe(true);
  expect(tagFor('LOT-B').classList.contains('mb-insp-stage-partial')).toBe(true);
  expect(tagFor('LOT-D').classList.contains('mb-insp-stage-review')).toBe(true);
  expect(tagFor('LOT-E').classList.contains('mb-insp-stage-cleared')).toBe(true);
});

test('a cancelled lot nobody inspected, and a lot with no stage, have no tag', () => {
  expect(tagFor('LOT-F')).toBeNull();
  expect(tagFor('LOT-G')).toBeNull();
});

test('the Inspections sheet loading its lots keeps the cards current', async () => {
  MApp.Api.call = jest.fn(async () => ({
    success: true,
    data: [{ rowIdx: 1, lotNumber: 'LOT-A', status: 'In Progress', inspection: { stage: 'needs_review' } }]
  }));
  await MApp.Inspection.load();

  expect(tagFor('LOT-A').textContent).toBe('Needs admin review');
  expect(MApp.Production.lots.find(l => l.rowIdx === 1).inspectionStage).toBe('needs_review');
});

test('nothing moved, nothing is redrawn', () => {
  const before = cardFor('LOT-A');
  MApp.Production.syncInspectionStages([{ rowIdx: 1, inspection: { stage: 'not_started' } }]);
  expect(cardFor('LOT-A')).toBe(before);
});

describe('the inspection chips over the list (asked 2026-12-14)', () => {
  const VIEWS_HTML = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8'
  );
  const chipRow = () => {
    const at = VIEWS_HTML.indexOf('id="production-insp-filter-bar"');
    const open = VIEWS_HTML.lastIndexOf('<div', at);
    return VIEWS_HTML.slice(open, VIEWS_HTML.indexOf('</div>', at) + '</div>'.length);
  };
  const shown = () => [...document.querySelectorAll('#production-list .mb-card .mb-card-title')]
    .map(t => t.textContent).sort();
  const chip = stage => document.querySelector(`#production-insp-filter-bar [data-prod-insp="${stage}"]`);

  beforeEach(() => {
    document.getElementById('production-list').insertAdjacentHTML('beforebegin', chipRow());
  });

  test('the Production screen offers every tag, and All, each chip calling the filter with its own stage', () => {
    const chips = [...document.querySelectorAll('#production-insp-filter-bar .mb-filter-chip')];
    expect(chips.map(c => c.textContent)).toEqual([
      'All', 'Inspection Pending', 'Inspection partially complete', 'Needs admin review', 'Inspected'
    ]);
    chips.forEach(c => {
      expect(c.getAttribute('onclick')).toBe(`MApp.Production.filterInspection('${c.dataset.prodInsp}')`);
    });
    expect(chip('').classList.contains('active')).toBe(true);
  });

  test('a chip shows only the lots with that tag, partially complete with all checked', () => {
    MApp.Production.filterInspection('partial');
    expect(shown()).toEqual(['LOT-B', 'LOT-C']);
    expect(chip('partial').classList.contains('active')).toBe(true);
    expect(chip('partial').getAttribute('aria-pressed')).toBe('true');
    expect(chip('').classList.contains('active')).toBe(false);

    MApp.Production.filterInspection('not_started');
    expect(shown()).toEqual(['LOT-A']);
    MApp.Production.filterInspection('cleared');
    expect(shown()).toEqual(['LOT-E']);
    MApp.Production.filterInspection('');
    expect(shown()).toHaveLength(LOTS.length);
  });

  test('it narrows a search too, and what prints is what it leaves, saying which tag', () => {
    MApp.Production.onSearch('LOT-D');
    MApp.Production.filterInspection('needs_review');
    expect(shown()).toEqual(['LOT-D']);
    expect(MApp.Production.filtered.map(l => l.lotNumber)).toEqual(['LOT-D']);

    MApp.Print.report = jest.fn();
    MApp.Production.printReport();
    expect(MApp.Print.report.mock.calls[0][0].subtitle).toContain('Needs admin review');
    expect(MApp.Print.report.mock.calls[0][0].rows.map(l => l.lotNumber)).toEqual(['LOT-D']);
  });

  test('a tag no lot has says so, and how to see every lot', () => {
    MApp.Production.lots = MApp.Production.lots.filter(l => l.inspectionStage !== 'cleared');
    MApp.Production.entries = MApp.Search.index(MApp.Production.lots, MApp.Production.SEARCH);
    MApp.Production.filterInspection('cleared');
    const list = document.getElementById('production-list');
    expect(list.textContent).toContain('No lot is at “Inspected”');
    expect(list.textContent).toContain('Tap All');
  });

  // As the search box does: a retried load keeps what is on screen.
  test('a fresh load starts from the chip on screen', async () => {
    MApp.Production.filterInspection('partial');
    MApp.Production._inspFilter = '';
    MApp.Api.callCached = jest.fn(async () => ({ success: false, message: 'offline' }));
    MApp.Api.call = jest.fn(async () => ({ success: false }));
    await MApp.Production.load();
    expect(MApp.Production._inspFilter).toBe('partial');
  });
});
