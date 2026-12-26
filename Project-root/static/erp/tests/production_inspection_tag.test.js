/**
 * The inspection tag under each lot's status on the desktop Production Log
 * (asked 2026-12-12: "every lot should show inspection status as tag below
 * Lot Status (Inspection Pending, Inspection partially complete or
 * Inspected or needs admin review)").
 *
 * getProductionList sends each lot's inspection_service.stage() as
 * inspectionStage (tested in tests/erp/test_inspection.py). This file holds
 * the screen's side: the words and colours under the status select, none
 * for a lot with no stage, and Production > Inspections keeping the tags
 * current without reloading the log.
 *
 * Run against the real production.js, core.js, api.js and production.html.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const PARTIAL = f => fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', f), 'utf8');

const lot = o => ({
  date: '12/12/2026', dateRaw: '2026-12-12', processId: 'PRC-1', productId: '', productName: '',
  outputItemName: 'Painted Frame 20 inch', assignedBy: '', assignedTo: 'amarjeet', remarks: '',
  colorBreakdown: [], color: '', contractorPayable: 0, extraChargeType: '', qty: 50,
  receivedQty: 0, balanceQty: 50, receiptCount: 0, status: 'Pending', ...o
});

const LOTS = [
  lot({ rowIdx: 1, lotNumber: 'LOT-A', inspectionStage: 'not_started' }),
  lot({ rowIdx: 2, lotNumber: 'LOT-B', status: 'In Progress', inspectionStage: 'partial' }),
  lot({ rowIdx: 3, lotNumber: 'LOT-C', status: 'In Progress', inspectionStage: 'complete' }),
  lot({ rowIdx: 4, lotNumber: 'LOT-D', status: 'In Progress', inspectionStage: 'needs_review' }),
  lot({ rowIdx: 5, lotNumber: 'LOT-E', status: 'Completed', inspectionStage: 'cleared' }),
  lot({ rowIdx: 6, lotNumber: 'LOT-F', status: 'Cancelled', inspectionStage: '' }),
  // A list from before the field existed.
  lot({ rowIdx: 7, lotNumber: 'LOT-G' })
];

beforeAll(() => {
  document.body.innerHTML = PARTIAL('production.html');
  // eslint-disable-next-line no-eval
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.formatCurrency = formatCurrency;',
    'global.PO_STATUS = PO_STATUS;',
    // The Status filter runs the date window too (filterData).
    'global.inDateRange = inDateRange;',
    'global.parseRecordDate = parseRecordDate;'
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval(read('core.js').replace(/^const App = /m, 'global.App = '));
  // eslint-disable-next-line no-eval
  eval(read('production.js'));
});

beforeEach(() => {
  App.State.globalProcesses = [{ processId: 'PRC-1', processName: 'Frame Painting' }];
  App.State.globalProduction = LOTS.map(l => JSON.parse(JSON.stringify(l)));
  App.State.filteredProduction = [...App.State.globalProduction];
  App.State.selectedProduction = [];
  App.State.productionCurrentPage = 1;
  App.State.productionRowsPerPage = 50;
  App.Production.renderTable();
});

const row = key => document.querySelector(`#productionTableBody tr[data-row-key="${key}"]`);
// The status cell: the one holding the status select.
const statusCell = key => row(key).querySelector('select[data-row-idx]').closest('td');
const tag = key => statusCell(key).querySelector('[data-inspection-stage]');

test('each lot shows where its inspection stands, under its status', () => {
  const words = [1, 2, 3, 4, 5].map(k => tag(k).textContent);
  expect(words).toEqual([
    'Inspection Pending',
    'Inspection partially complete',
    // Every item ticked but not cleared yet: the inspection is not done.
    'Inspection partially complete',
    'Needs admin review',
    'Inspected'
  ]);
  // Below the status, not beside it.
  const cell = statusCell(2);
  expect(cell.firstElementChild.tagName).toBe('SELECT');
  expect(cell.lastElementChild.contains(tag(2))).toBe(true);
});

test('the colours are the Inspections list\'s', () => {
  expect(tag(1).className).toContain('bg-secondary-subtle');
  expect(tag(2).className).toContain('bg-primary-subtle');
  expect(tag(4).className).toContain('bg-warning');
  expect(tag(5).className).toContain('bg-success');
});

test('a cancelled lot nobody inspected, and a lot with no stage, have no tag', () => {
  expect(tag(6)).toBeNull();
  expect(tag(7)).toBeNull();
});

test('Inspections hands its stages over, and only the rows that moved are redrawn', () => {
  const untouched = row(1);
  App.Production.syncInspectionStages([
    { rowIdx: 1, inspection: { stage: 'not_started' } },
    { rowIdx: 2, inspection: { stage: 'needs_review' } },
    { rowIdx: 99, inspection: { stage: 'cleared' } }
  ]);

  expect(tag(2).textContent).toBe('Needs admin review');
  expect(App.State.globalProduction.find(p => p.rowIdx === 2).inspectionStage).toBe('needs_review');
  expect(row(1)).toBe(untouched);
});

test('Inspections loading its list keeps the Production Log current', async () => {
  // eslint-disable-next-line no-eval
  eval(read('inspection.js'));
  Api.callFresh = jest.fn(async () => ({
    success: true,
    data: [{ rowIdx: 5, lotNumber: 'LOT-E', status: 'Completed', inspection: { stage: 'cleared' } },
      { rowIdx: 1, lotNumber: 'LOT-A', status: 'Pending', inspection: { stage: 'partial' } }]
  }));
  await App.Inspection.load();

  expect(tag(1).textContent).toBe('Inspection partially complete');
});

describe('the Status filter, by inspection too (asked 2026-12-14)', () => {
  const statusBtn = () => document.querySelector('#productionLogSubTab .th-filter-btn[data-filter-key="status"]');
  const openPanel = () => {
    App.Production.toggleColumnFilter({ stopPropagation() {}, currentTarget: statusBtn() }, 'status');
    return document.getElementById('productionColFilterPanel');
  };
  const option = (panel, label) => [...panel.querySelectorAll('.po-ms-option')]
    .find(li => li.textContent.trim() === label);
  const shown = () => App.State.filteredProduction.map(p => p.lotNumber).sort();

  afterEach(() => App.Production.clearColumnFilters());

  test('the header button opens it', () => {
    expect(statusBtn().getAttribute('onclick')).toContain("toggleColumnFilter(event, 'status')");
  });

  test('its panel lists the lot statuses and the inspection tags, each under a heading of its own', () => {
    const panel = openPanel();
    expect([...panel.querySelectorAll('.po-ms-group')].map(h => h.textContent)).toEqual(['Lot status', 'Inspection']);
    expect([...panel.querySelectorAll('.po-ms-options > li')].map(li => li.textContent.trim())).toEqual([
      'Lot status', 'Pending', 'In Progress', 'Completed', 'Cancelled',
      'Inspection', 'Inspection Pending', 'Inspection partially complete', 'Needs admin review', 'Inspected'
    ]);
    // A heading is not a choice.
    panel.querySelector('.po-ms-group').click();
    expect(App.State.productionColumnFilters.status).toEqual([]);
  });

  test('a tag picked shows the lots with it, partially complete with all checked', () => {
    let panel = openPanel();
    option(panel, 'Inspection partially complete').click();
    expect(shown()).toEqual(['LOT-B', 'LOT-C']);
    expect(statusBtn().classList.contains('active')).toBe(true);

    panel = document.getElementById('productionColFilterPanel');
    option(panel, 'Inspected').click();
    expect(shown()).toEqual(['LOT-B', 'LOT-C', 'LOT-E']);
  });

  test('a lot status and a tag together: lots with both', () => {
    const panel = openPanel();
    option(panel, 'Completed').click();
    expect(shown()).toEqual(['LOT-E']);
    option(document.getElementById('productionColFilterPanel'), 'Inspection Pending').click();
    expect(shown()).toEqual([]);
    option(document.getElementById('productionColFilterPanel'), 'Pending').click();
    expect(shown()).toEqual(['LOT-A']);
  });

  test('Select All still shows every lot, the ones with no tag too', () => {
    const panel = openPanel();
    panel.querySelector('[data-action="select-all"]').click();
    expect(shown()).toEqual(LOTS.map(l => l.lotNumber).sort());
  });
});
