/**
 * Two colour pairs that each share one sticker set must not have their rows
 * paired by position (production.js and mobile.js, _pairTwoColorSharedRowGroups).
 *
 * A Scooby packing lot uses one RED-BLUE sticker set for its Blue and Red
 * frames and one PINK-PURPLE set for Pink and Purple: Backrest, Chain Cover
 * and Rim Paper in each. Each pair's lines are stored in the order its
 * recipe rows list them, and the two pairs do not list them alike:
 * LOT-PKG009-0013 has RED-BLUE as Backrest, Chain Cover, Rim Paper and
 * PINK-PURPLE as Chain Cover, Backrest, Rim Paper. Pairing the two groups'
 * rows by position put each Backrest beside the other pair's Chain Cover.
 *
 * That is wrong to look at, and worse to save: a row has one Size box, and
 * saving writes it onto every cell (serializeColorMatrix). The Backrest is
 * GENERAL and the Chain Cover 20 inch, so one of them was saved in the
 * other's size -- LOT-PKG004-0008 (Rider) was, and was corrected by hand
 * after the 2026-11-24 stock check. Since then the server refuses the size
 * Items Master does not have, so a lot in this shape cannot be saved from
 * the Edit Lot form at all.
 *
 * The fixtures are the real per-colour lines of both lots, in stored order.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const PARTIAL = path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'production.html');
const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

// Color Master entries these lots' names are built from, as they are named
// there.
const COLOR_MASTER = ['Black', 'Blue', 'GREY', 'Pink', 'Purple', 'Red', 'SeaGreen', 'White',
  'Blue-White', 'Pink-White', 'Purple-White', 'Red-White', 'SeaGreen-White',
  'Red-Blue', 'Pink-Purple', 'Pink-SeaGreen', 'Blue-Red', 'SeaGreen-Pink'].map(name => ({ name }));

const e = (colorKey, itemName, size, qty) => ({ colorKey, itemName, size, narration: '', unit: '', qty });

const PKG009_0013 = [
  e('Blue-White', 'Maharaja-SEAT---BLUE-WHITE', 'GENERAL', 4),
  e('Pink-White', 'Maharaja-SEAT---PINK-WHITE', 'GENERAL', 5),
  e('Purple-White', 'Maharaja-SEAT---PURPLE-WHITE', 'GENERAL', 3),
  e('Red-White', 'Maharaja-SEAT---RED-WHITE', 'GENERAL', 5),
  e('Blue-White', 'Maharaja-Double-Gaddi---BLUE-WHITE', 'GENERAL', 4),
  e('Pink-White', 'Maharaja-Double-Gaddi---PINK-WHITE', 'GENERAL', 5),
  e('Purple-White', 'Maharaja-Double-Gaddi---PURPLE-WHITE', 'GENERAL', 3),
  e('Red-White', 'Maharaja-Double-Gaddi---RED-WHITE', 'GENERAL', 5),
  e('Blue-White', 'Maharaja-Handle Foam---BLUE-WHITE', 'GENERAL', 4),
  e('Pink-White', 'Maharaja-Handle Foam---PINK-WHITE', 'GENERAL', 5),
  e('Purple-White', 'Maharaja-Handle Foam---PURPLE-WHITE', 'GENERAL', 3),
  e('Red-White', 'Maharaja-Handle Foam---RED-WHITE', 'GENERAL', 5),
  e('Blue-White', 'TEDDY Side Flap---BLUE', 'GENERAL', 4),
  e('Pink-White', 'TEDDY Side Flap---PINK', 'GENERAL', 5),
  e('Purple-White', 'TEDDY Side Flap---PURPLE', 'GENERAL', 3),
  e('Red-White', 'TEDDY Side Flap---RED', 'GENERAL', 5),
  e('SeaGreen-White', 'TEDDY Side Flap---SeaGreen', 'GENERAL', 3),
  e('Blue-White', 'TEDDY BASKET---BLUE', 'GENERAL', 4),
  e('Pink-White', 'TEDDY BASKET---PINK', 'GENERAL', 5),
  e('Purple-White', 'TEDDY BASKET---PURPLE', 'GENERAL', 3),
  e('Red-White', 'TEDDY BASKET---RED', 'GENERAL', 5),
  e('SeaGreen-White', 'TEDDY BASKET---SeaGreen', 'GENERAL', 3),
  e('Blue-White', 'HANDLE-GRIP-SMALL---DG-40-BLUE-STAR', 'GENERAL', 4),
  e('Pink-White', 'HANDLE-GRIP-SMALL---DG-40-PINK-STAR', 'GENERAL', 5),
  e('Purple-White', 'HANDLE-GRIP-SMALL---DG-40-PURPLE-STAR', 'GENERAL', 3),
  e('Red-White', 'HANDLE-GRIP-SMALL---DG-40-RED-STAR', 'GENERAL', 5),
  e('Blue-White', 'SCOOBY-STICKER-Backrest ---RED-BLUE', 'GENERAL', 4),
  e('Red-White', 'SCOOBY-STICKER-Backrest ---RED-BLUE', 'GENERAL', 5),
  e('Blue-White', 'SCOOBY-STICKER-Chain Cover---RED-BLUE', '20 inch', 4),
  e('Red-White', 'SCOOBY-STICKER-Chain Cover---RED-BLUE', '20 inch', 5),
  e('Blue-White', 'SCOOBY-STICKER-RIM-PAPER---RED-BLUE', '20 inch', 8),
  e('Red-White', 'SCOOBY-STICKER-RIM-PAPER---RED-BLUE', '20 inch', 10),
  e('SeaGreen-White', 'Maharaja-Double-Gaddi---SeaGreen-WHITE', 'GENERAL', 3),
  e('SeaGreen-White', 'Maharaja-Handle Foam---SeaGreen-WHITE', 'GENERAL', 3),
  e('SeaGreen-White', 'Maharaja-SEAT---SeaGreen-WHITE', 'GENERAL', 3),
  e('SeaGreen-White', 'HANDLE-GRIP-SMALL---DG-40-SeaGreen-STAR', 'GENERAL', 3),
  e('SeaGreen-White', 'SCOOBY-STICKER Chain Cover---SeaGreen', '20 inch', 3),
  e('SeaGreen-White', 'SCOOBY-STICKER-Backrest -D-28---SeaGreen', 'GENERAL', 3),
  e('SeaGreen-White', 'SCOOBY-RIM-PAPER---SeaGreen', '14 inch', 6),
  e('Pink-White', 'SCOOBY-STICKER-Chain Cover---PINK-PURPLE', '20 inch', 5),
  e('Purple-White', 'SCOOBY-STICKER-Chain Cover---PINK-PURPLE', '20 inch', 3),
  e('Pink-White', 'SCOOBY-STICKER-Backrest ---PINK-PURPLE', 'GENERAL', 5),
  e('Purple-White', 'SCOOBY-STICKER-Backrest ---PINK-PURPLE', 'GENERAL', 3),
  e('Pink-White', 'SCOOBY-STICKER-RIM-PAPER---PINK-PURPLE', '20 inch', 10),
  e('Purple-White', 'SCOOBY-STICKER-RIM-PAPER---PINK-PURPLE', '20 inch', 6)
];

// Stored after a save from the mixed rows: row-major, so each Red-BLUE line
// sits beside the Pink-SeaGreen line it was wrongly paired with.
const PKG004_0008 = [
  e('Blue-White / Black', 'Maharaja-SEAT---BLUE-WHITE', 'GENERAL', 15),
  e('Pink-White / Black', 'Maharaja-SEAT---PINK-WHITE', 'GENERAL', 15),
  e('Red-White / Black', 'Maharaja-SEAT---RED-WHITE', 'GENERAL', 15),
  e('SeaGreen-White / Black', 'Maharaja-SEAT---SeaGreen-WHITE', 'GENERAL', 15),
  e('Blue-White / Black', 'TEDDY BASKET---BLUE', 'GENERAL', 15),
  e('Pink-White / Black', 'TEDDY BASKET---PINK', 'GENERAL', 15),
  e('Red-White / Black', 'TEDDY BASKET---RED', 'GENERAL', 15),
  e('SeaGreen-White / Black', 'TEDDY BASKET---SeaGreen', 'GENERAL', 15),
  e('Blue-White / Black', 'RIDER-STICKER-Chain Cover---Red-BLUE', '14 inch', 15),
  e('Pink-White / Black', 'RIDER-STICKER-Chain Cover---Pink-SeaGreen', '14 inch', 15),
  e('Red-White / Black', 'RIDER-STICKER-Chain Cover---Red-BLUE', '14 inch', 15),
  e('SeaGreen-White / Black', 'RIDER-STICKER-Chain Cover---Pink-SeaGreen', '14 inch', 15),
  e('Blue-White / Black', 'CURVY-RIM-PAPER---Red-BLUE', '14 inch', 30),
  e('Pink-White / Black', 'RIDER-STICKER-Backrest---Pink-SeaGreen', 'GENERAL', 15),
  e('Red-White / Black', 'CURVY-RIM-PAPER---Red-BLUE', '14 inch', 30),
  e('SeaGreen-White / Black', 'RIDER-STICKER-Backrest---Pink-SeaGreen', 'GENERAL', 15),
  e('Blue-White / Black', 'RIDER-STICKER-Backrest---Red-BLUE', 'GENERAL', 15),
  e('Pink-White / Black', 'RIDER-RIM-PAPER---Pink-SeaGreen', '14 inch', 30),
  e('Red-White / Black', 'RIDER-STICKER-Backrest---Red-BLUE', 'GENERAL', 15),
  e('SeaGreen-White / Black', 'RIDER-RIM-PAPER---Pink-SeaGreen', '14 inch', 30)
];

function loadDesktop() {
  document.body.innerHTML = fs.readFileSync(PARTIAL, 'utf8');
  global.escapeHtml = v => String(v).replace(/[&<>"']/g, c => HTML_ESCAPE_MAP[c]);
  global.toNumber = (v, f = 0) => { const n = Number(v); return Number.isFinite(n) ? n : f; };
  global.$ = (s, r = document) => r.querySelector(s);
  global.$$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  global.formatCurrency = v => String(v); global.todayIso = () => ''; global.parseRecordDate = () => 0;
  global.App = {
    State: { globalItems: [], globalColors: COLOR_MASTER, globalProcesses: [], globalProduction: [] },
    Utils: {
      sameText: (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase(),
      sameColor(a, b) { return this.sameText(a, b); },
      isCommonColorGroup: g => String(g ?? '').trim().toUpperCase() === 'COMMON',
      showToast() {}
    }
  };
  eval(read('production.js'));
  return global.App.Production;
}

function loadPhone() {
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.toNumber = toNumber;',
    'global.formatCurrency = formatCurrency;',
    'global.formatQty = formatQty;',
    'global.parseRecordDate = parseRecordDate;',
    'global.dateToInputValue = dateToInputValue;',
    'global.inDateRange = inDateRange;',
    'global.todayIso = todayIso;'
  ].join('\n'));
  eval(read('print-templates.js').replace(/^const PrintTemplates = /m, 'global.PrintTemplates = '));
  eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
  return global.MApp.SheetGrouping.using({ items: [], colors: COLOR_MASTER });
}

const SHELLS = [['desktop', loadDesktop], ['phone', loadPhone]];

// The part a cell's item is, with its colour words gone: what every cell of
// one row has to agree on.
const part = (grouping, name) =>
  grouping._stripAllColorTokens(name).replace(/[\s\-_]+/g, ' ').trim().toLowerCase();

// The row holding `itemName` under `colorKey`.
const rowWith = (rows, colorKey, itemName) =>
  rows.find(r => r.cells.some(c => c.colorKey === colorKey && c.itemName === itemName));

const itemsOf = row => Object.fromEntries(row.cells.map(c => [c.colorKey, c.itemName]));

describe.each(SHELLS)('%s: each row of a reopened lot is one part in one size', (_shell, load) => {
  test.each([['LOT-PKG009-0013', PKG009_0013], ['LOT-PKG004-0008', PKG004_0008]])('%s', (_lot, entries) => {
    const grouping = load();
    const rows = grouping._reconstructPerColorRows(entries);

    rows.forEach(row => {
      expect(new Set(row.cells.map(c => part(grouping, c.itemName))).size).toBe(1);
      expect(new Set(row.cells.map(c => c.size)).size).toBe(1);
    });
    // Nothing dropped, nothing counted twice.
    expect(rows.flatMap(r => r.cells)).toHaveLength(entries.length);
  });

  test('LOT-PKG009-0013: each sticker sits with the same sticker of the other pair', () => {
    const rows = load()._reconstructPerColorRows(PKG009_0013);

    expect(itemsOf(rowWith(rows, 'Blue-White', 'SCOOBY-STICKER-Backrest ---RED-BLUE'))).toEqual({
      'Blue-White': 'SCOOBY-STICKER-Backrest ---RED-BLUE',
      'Red-White': 'SCOOBY-STICKER-Backrest ---RED-BLUE',
      'Pink-White': 'SCOOBY-STICKER-Backrest ---PINK-PURPLE',
      'Purple-White': 'SCOOBY-STICKER-Backrest ---PINK-PURPLE'
    });
    expect(itemsOf(rowWith(rows, 'Blue-White', 'SCOOBY-STICKER-Chain Cover---RED-BLUE'))).toEqual({
      'Blue-White': 'SCOOBY-STICKER-Chain Cover---RED-BLUE',
      'Red-White': 'SCOOBY-STICKER-Chain Cover---RED-BLUE',
      'Pink-White': 'SCOOBY-STICKER-Chain Cover---PINK-PURPLE',
      'Purple-White': 'SCOOBY-STICKER-Chain Cover---PINK-PURPLE',
      'SeaGreen-White': 'SCOOBY-STICKER Chain Cover---SeaGreen'
    });
    expect(itemsOf(rowWith(rows, 'Blue-White', 'SCOOBY-STICKER-RIM-PAPER---RED-BLUE'))).toEqual({
      'Blue-White': 'SCOOBY-STICKER-RIM-PAPER---RED-BLUE',
      'Red-White': 'SCOOBY-STICKER-RIM-PAPER---RED-BLUE',
      'Pink-White': 'SCOOBY-STICKER-RIM-PAPER---PINK-PURPLE',
      'Purple-White': 'SCOOBY-STICKER-RIM-PAPER---PINK-PURPLE'
    });
  });

  test('two pairs listing their stickers alike still share one row per sticker', () => {
    const rows = load()._reconstructPerColorRows([
      e('Blue-White / Black', 'CURVY-STICKER-Side Flap---Red-BLUE', 'GENERAL', 5),
      e('Red-White / Black', 'CURVY-STICKER-Side Flap---Red-BLUE', 'GENERAL', 5),
      e('Blue-White / Black', 'CURVY-STICKER-Chain Cover---Red-BLUE', '20 inch', 5),
      e('Red-White / Black', 'CURVY-STICKER-Chain Cover---Red-BLUE', '20 inch', 5),
      e('Pink-White / Black', 'CURVY-STICKER-Side Flap---PINK-SeaGreen', 'GENERAL', 5),
      e('SeaGreen-White / Black', 'CURVY-STICKER-Side Flap---PINK-SeaGreen', 'GENERAL', 5),
      e('Pink-White / Black', 'CURVY-STICKER-Chain Cover---PINK-SeaGreen', '20 inch', 5),
      e('SeaGreen-White / Black', 'CURVY-STICKER-Chain Cover---PINK-SeaGreen', '20 inch', 5)
    ]);

    expect(rows).toHaveLength(2);
    rows.forEach(row => expect(row.cells).toHaveLength(4));
  });
});
