/**
 * Saving the desktop Production Sheet keeps each colour's own item
 * (../production.js, serializeProductionSheet).
 *
 * The Per-Color matrix folds one item's colour variants into one row under
 * a label: "Maharaja-SEAT---PINK-WHITE" in the Pink column and
 * "Maharaja-SEAT---SeaGreen-WHITE" in the SeaGreen one print as one row.
 * The save wrote that label for every colour -- an item no Items Master row
 * has -- so once a sheet was saved on the desktop, its inspection checklist
 * and the day's Materials List lost both seats to "Other Items", with no
 * unit (found 2026-12-26). The phone's sheet always saved the real items.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const PARTIAL = path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'production.html');
const COLOR_MASTER = ['Pink', 'Purple', 'Red', 'SeaGreen', 'White', 'Black'].map(name => ({ name }));
const PINK = 'Pink-White / Black';
const SEAGREEN = 'SeaGreen-White / Black';

function mount() {
  document.body.innerHTML = fs.readFileSync(PARTIAL, 'utf8');
  global.escapeHtml = v => String(v).replace(/[&<>"']/g, c => HTML_ESCAPE_MAP[c]);
  global.toNumber = (v, f = 0) => { const n = Number(v); return Number.isFinite(n) ? n : f; };
  global.$ = (s, r = document) => r.querySelector(s);
  global.$$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  global.formatCurrency = v => String(v); global.todayIso = () => ''; global.parseRecordDate = () => 0;
  global.App = {
    State: {
      globalItems: [
        { name: 'Maharaja-SEAT---PINK-WHITE', size: 'GENERAL', baseUnit: 'Pcs' },
        { name: 'Maharaja-SEAT---SeaGreen-WHITE', size: 'GENERAL', baseUnit: 'Pcs' }
      ],
      globalColors: COLOR_MASTER, globalProcesses: [], globalProduction: []
    },
    Utils: {
      sameText: (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase(),
      sameColor(a, b) { return this.sameText(a, b); },
      isCommonColorGroup: g => String(g ?? '').trim().toUpperCase() === 'COMMON',
      showToast() {}
    }
  };
  const code = fs.readFileSync(path.join(__dirname, '..', 'production.js'), 'utf8');
  eval(code);
}

const seat = (colour, qty) => ({
  itemName: `Maharaja-SEAT---${colour === PINK ? 'PINK' : 'SeaGreen'}-WHITE`,
  size: 'GENERAL', colorGroup: colour, qty, sourceType: 'ITEM', unit: 'Pcs'
});

function drawSheet() {
  const P = App.Production;
  const { common, matrixSlots, colors } = P.groupComponentsForSheet([seat(PINK, 10), seat(SEAGREEN, 12)], [PINK, SEAGREEN]);
  P.renderProductionSheetTable(common, matrixSlots, colors);
  return P;
}

beforeEach(mount);

test('each colour saves the item it uses, not the row label', () => {
  const P = drawSheet();
  // One row, under a label that is neither seat.
  const names = $$('#productionSheetMatrixTables .prod-sheet-matrix-tbody tr .prod-sheet-item-name').map(i => i.value);
  expect(names).toHaveLength(1);
  expect(names[0]).not.toMatch(/PINK|SeaGreen/i);

  const { components } = P.serializeProductionSheet();
  expect(components.map(c => [c.itemName, c.color, c.requiredQty])).toEqual([
    ['Maharaja-SEAT---PINK-WHITE', PINK, 10],
    ['Maharaja-SEAT---SeaGreen-WHITE', SEAGREEN, 12]
  ]);
});

test('a name typed over the label is the item for every colour', () => {
  const P = drawSheet();
  const name = $('#productionSheetMatrixTables .prod-sheet-matrix-tbody tr .prod-sheet-item-name');
  name.value = 'Maharaja-SEAT---RED-WHITE';

  const { components } = P.serializeProductionSheet();
  expect(components.map(c => c.itemName)).toEqual(['Maharaja-SEAT---RED-WHITE', 'Maharaja-SEAT---RED-WHITE']);
});
