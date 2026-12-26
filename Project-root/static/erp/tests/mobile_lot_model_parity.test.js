/**
 * A lot logged on the phone records what the same lot logged at a desk
 * records.
 *
 * Desktop's Production Lot form decides, from the process's colour groups,
 * axes, recipe and Warehouse Pool, which colours count toward the lot,
 * which follow it, and exactly which components it consumes. The phone
 * used to decide all of that with a much smaller model of its own, so the
 * same lot saved different consumption depending on which screen logged
 * it -- a pool item drained from arbitrary buckets, a packing sub-group
 * added into the lot total, a common part consumed twice beside its
 * per-colour sibling.
 *
 * So this runs desktop's own production.js -- read-only; desktop is the
 * reference -- and drives its form the way an operator does (pick the
 * process, tick colours, type quantities), drives MApp.LotModel through
 * the same steps, and requires the two to send saveProduction the same
 * colour breakdown and the same components.
 *
 * Units included: desktop's per-colour and pool lines used to leave without
 * the recipe row's unit (read by the server as "already in the base unit",
 * so a Dozen part was debited twelve times short) while the phone kept it.
 * Desktop carries it now, and every line's unit is compared.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const PRODUCTION_PARTIAL = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'production.html'), 'utf8');

Object.defineProperty(HTMLElement.prototype, 'innerText', {
  configurable: true,
  get() { return this.textContent; },
  set(v) { this.textContent = v; }
});

const COLORS = ['Red', 'Blue', 'Black', 'White', 'Green', 'Pink', 'Sea Green', 'BCP'].map(name => ({ name }));

const ITEMS = [
  { name: 'Primer', size: '5 L', narration: 'Grey base', baseUnit: 'Ltr' },
  { name: 'Chain Cover', size: 'GENERAL', narration: 'Plastic', baseUnit: 'Pcs' },
  { name: 'Chain Cover Red', size: 'GENERAL', narration: '', baseUnit: 'Pcs' },
  { name: 'Frame---Red', size: '20 inch', narration: 'MS tube', baseUnit: 'Pcs' },
  { name: 'Frame---Blue', size: '20 inch', narration: 'MS tube', baseUnit: 'Pcs' },
  { name: 'Paint(Gloss) Red', size: 'GENERAL', narration: '', baseUnit: 'Kg' },
  { name: 'Paint(Gloss) Blue', size: 'GENERAL', narration: '', baseUnit: 'Kg' },
  { name: 'Sticker Set Red-Blue', size: 'GENERAL', narration: '', baseUnit: 'Pcs' },
  { name: 'Poly Bag', size: 'GENERAL', narration: '', baseUnit: 'Pcs' },
  { name: 'Small Poly', size: 'GENERAL', narration: '', baseUnit: 'Pcs' },
  { name: 'Carton', size: 'GENERAL', narration: '5 ply', baseUnit: 'Pcs' },
  { name: 'Mudguard Red', size: '20 inch', narration: '', baseUnit: 'Pcs' },
  { name: 'Mudguard Blue', size: '20 inch', narration: '', baseUnit: 'Pcs' },
  { name: 'Mudguard Black', size: '20 inch', narration: '', baseUnit: 'Pcs' },
  { name: 'Bell', size: 'GENERAL', narration: 'Chrome', baseUnit: 'Pcs' },
  { name: 'Rim BCP', size: '26 inch', narration: '', baseUnit: 'Pcs' },
  { name: 'Rim Black', size: '26 inch', narration: '', baseUnit: 'Pcs' },
  { name: 'Spoke Set', size: '26 inch', narration: '', baseUnit: 'Set' },
  { name: 'Paint Red', size: 'GENERAL', narration: '', baseUnit: 'Kg' },
  { name: 'Paint Blue', size: 'GENERAL', narration: '', baseUnit: 'Kg' },
  { name: 'Thinner', size: 'GENERAL', narration: '', baseUnit: 'Ltr' },
  { name: 'MS Tube', size: '1 inch', narration: '', baseUnit: 'Mtr' },
  { name: 'Weld Rod', size: 'GENERAL', narration: '', baseUnit: 'Kg' },
  { name: 'Maharaja-SEAT---BLUE-WHITE', size: '14 inch', narration: '', baseUnit: 'Pcs' },
  { name: 'Maharaja-SEAT---PINK-WHITE', size: '14 inch', narration: '', baseUnit: 'Pcs' },
  { name: 'Grip Small BLUE-WHITE', size: 'GENERAL', narration: '', baseUnit: 'Pcs' },
  { name: 'Crysta Sticker BLUE-WHITE', size: 'GENERAL', narration: '', baseUnit: 'Pcs' },
  { name: 'Crysta Sticker 2026 BLUE-WHITE', size: 'GENERAL', narration: '', baseUnit: 'Pcs' }
];

const comp = (itemName, colorGroup, qtyPerUnit, extra = {}) => ({
  itemName, colorGroup, qtyPerUnit, size: 'GENERAL', narration: '', sourceType: 'ITEM', unit: '', colorAxis: '', ...extra
});
const pool = (outputItemName, color, availableQty = 50, extra = {}) => ({ outputItemName, color, availableQty, productTag: '', ...extra });

// Each process is one shape the grouping has to get right.
const PROCESSES = {
  // Flat colours: no axis, no pool cluster. Every checked colour counts.
  'PRC-PNT': {
    process: { processId: 'PRC-PNT', processName: 'Frame Painting', processType: 'Painting', outputItemName: 'Painted Frame 20 inch', sequence: 2, active: true, isFinalStage: false },
    colors: ['Red', 'Blue'],
    axes: { axes: [], primaryAxisKey: '', primaryIsDefault: false },
    recipe: [
      // Spelled differently from Items Master -- desktop names it as the master does.
      comp('primer', 'COMMON', 0.125, { size: '5 L', unit: 'Ltr' }),
      comp('Chain Cover', 'COMMON', 1),
      comp('Chain Cover Red', 'Red', 1),
      comp('Frame---Red', 'Red', 1, { size: '20 inch' }),
      comp('Frame---Blue', 'Blue', 1, { size: '20 inch' }),
      comp('Paint(Gloss) Red', 'Red', 0.1, { unit: 'Kg' }),
      comp('Paint(Gloss) Blue', 'Blue', 0.075, { unit: 'Kg' }),
      comp('Sticker Set Red-Blue', 'Red', 1),
      comp('Sticker Set Red-Blue', 'Blue', 1),
      comp('Poly Bag', 'COMMON', 1),
      // A pool item that only ever exists in one colour: a fixed input.
      comp('Painted Mudguard', 'COMMON', 2, { sourceType: 'POOL', size: '20 inch', narration: 'Rib pair' })
    ],
    pool: [pool('Painted Mudguard', 'Black', 80)]
  },

  // A multi-colour pool item drives the checklist; packing sub-groups ride
  // along without adding to the total.
  'PRC-PKG': {
    process: { processId: 'PRC-PKG', processName: 'Packing 20', processType: 'Packing', outputItemName: 'Packed Cycle 20 inch', sequence: 5, active: true, isFinalStage: false },
    colors: ['Red-White', 'Blue-White', 'KIT BAG 20"', 'SMALL KIT 20"'],
    axes: { axes: [{ key: 'pool:painted frame 20', label: 'Painted Frame 20', colors: ['Blue-White', 'Red-White'], source: 'pool' }], primaryAxisKey: 'pool:painted frame 20', primaryIsDefault: false },
    recipe: [
      comp('Painted Frame 20', 'COMMON', 1, { sourceType: 'POOL', size: '20 inch' }),
      comp('Carton', 'COMMON', 1),
      comp('Poly Bag', 'KIT BAG 20"', 1),
      comp('Small Poly', 'SMALL KIT 20"', 2),
      comp('Fitted Rim', 'COMMON', 2, { sourceType: 'POOL', size: '20 inch' })
    ],
    pool: [pool('Painted Frame 20', 'Red-White', 30), pool('Painted Frame 20', 'Blue-White', 4), pool('Fitted Rim', 'Black', 100),
      pool('Painted Frame 20', 'Red-White', 9, { productTag: 'PRD-1' })]
  },

  // Two axes with a stored Primary; mudguard colours follow the frame.
  'PRC-ASM': {
    process: { processId: 'PRC-ASM', processName: 'Assembly 20', processType: 'Assembly', outputItemName: 'Assembled Cycle 20 inch', sequence: 4, active: true, isFinalStage: false },
    colors: ['Red-White', 'Blue-White', 'Red', 'Blue', 'Black'],
    axes: {
      axes: [
        { key: 'pool:painted frame', label: 'Painted Frame', colors: ['Red-White', 'Blue-White'], source: 'pool' },
        { key: 'tag:mudguard color', label: 'Mudguard Color', colors: ['Red', 'Blue', 'Black'], source: 'tag' }
      ],
      primaryAxisKey: 'pool:painted frame', primaryIsDefault: false
    },
    recipe: [
      comp('Painted Frame', 'COMMON', 1, { sourceType: 'POOL', size: '20 inch' }),
      comp('Mudguard Red', 'Red', 2, { size: '20 inch', colorAxis: 'Mudguard Color' }),
      comp('Mudguard Blue', 'Blue', 2, { size: '20 inch', colorAxis: 'Mudguard Color' }),
      comp('Mudguard Black', 'Black', 2, { size: '20 inch', colorAxis: 'Mudguard Color' }),
      comp('Bell', 'COMMON', 1)
    ],
    pool: [pool('Painted Frame', 'Red-White', 20), pool('Painted Frame', 'Blue-White', 20)]
  },

  // Two axes and nobody has picked a Primary yet; the rims split unevenly.
  'PRC-RIM': {
    process: { processId: 'PRC-RIM', processName: 'Rim Fitting 26', processType: 'Fitting', outputItemName: 'Fitted Frame 26 inch', sequence: 3, active: true, isFinalStage: false },
    colors: ['Blue-White', 'Pink-White', 'BCP', 'Black'],
    axes: {
      axes: [
        { key: 'pool:painted frame 26', label: 'Painted Frame 26', colors: ['Blue-White', 'Pink-White'], source: 'pool' },
        { key: 'tag:rim color', label: 'Rim Color', colors: ['BCP', 'Black'], source: 'tag' }
      ],
      primaryAxisKey: 'pool:painted frame 26', primaryIsDefault: true
    },
    recipe: [
      comp('Painted Frame 26', 'COMMON', 1, { sourceType: 'POOL', size: '26 inch' }),
      comp('Rim BCP', 'BCP', 2, { size: '26 inch', colorAxis: 'Rim Color' }),
      comp('Rim Black', 'Black', 2, { size: '26 inch', colorAxis: 'Rim Color' }),
      comp('Spoke Set', 'COMMON', 1, { size: '26 inch', unit: 'Set' })
    ],
    pool: [pool('Painted Frame 26', 'Blue-White', 30), pool('Painted Frame 26', 'Pink-White', 12)]
  },

  // One axis (the rib it consumes) plus the colours it paints -- neither
  // can be assumed primary, so the operator picks.
  'PRC-PF': {
    process: { processId: 'PRC-PF', processName: 'Frame Paint', processType: 'Painting', outputItemName: 'Painted Frame Kalpi 20 inch', sequence: 1, active: true, isFinalStage: false },
    colors: ['Black', 'Red', 'Blue', 'KIT BAG 20"'],
    axes: { axes: [{ key: 'pool:mudguard rib', label: 'Mudguard Rib', colors: ['Black'], source: 'pool' }], primaryAxisKey: 'pool:mudguard rib', primaryIsDefault: false },
    recipe: [
      comp('Mudguard Rib', 'COMMON', 1, { sourceType: 'POOL', size: '20 inch' }),
      comp('Paint Red', 'Red', 0.1, { unit: 'Kg' }),
      comp('Paint Blue', 'Blue', 0.1, { unit: 'Kg' }),
      comp('Thinner', 'COMMON', 0.05, { unit: 'Ltr' }),
      comp('Poly Bag', 'KIT BAG 20"', 1)
    ],
    pool: [pool('Mudguard Rib', 'Black', 25)]
  },

  // The frame colour is a composite that already names the rim, so what
  // the recipe tags to the rim is recorded under the frame, once.
  'PRC-CMP': {
    process: { processId: 'PRC-CMP', processName: 'Rim Fitting BCP', processType: 'Fitting', outputItemName: 'Fitted Frame 26 inch', sequence: 3, active: true, isFinalStage: false },
    colors: ['Blue-White / BCP', 'Pink-White / BCP', 'BCP', 'Black'],
    axes: {
      axes: [
        { key: 'pool:painted frame 26', label: 'Painted Frame 26', colors: ['Blue-White / BCP', 'Pink-White / BCP'], source: 'pool' },
        { key: 'tag:rim color', label: 'Rim Color', colors: ['BCP', 'Black'], source: 'tag' }
      ],
      primaryAxisKey: 'pool:painted frame 26', primaryIsDefault: false
    },
    recipe: [
      comp('Painted Frame 26', 'COMMON', 1, { sourceType: 'POOL', size: '26 inch' }),
      comp('Rim BCP', 'BCP', 2, { size: '26 inch', colorAxis: 'Rim Color' }),
      comp('Rim Black', 'Black', 2, { size: '26 inch', colorAxis: 'Rim Color' })
    ],
    pool: [pool('Painted Frame 26', 'Blue-White / BCP', 30), pool('Painted Frame 26', 'Pink-White / BCP', 12)]
  },

  // One frame axis and a packing sub-group, with a common part that has a
  // per-colour sibling.
  'PRC-KIT': {
    process: { processId: 'PRC-KIT', processName: 'Packing Kit 20', processType: 'Packing', outputItemName: 'Packed Kit 20 inch', sequence: 6, active: true, isFinalStage: false },
    colors: ['Red', 'Blue', 'KIT BAG 20"'],
    axes: { axes: [{ key: 'tag:frame color', label: 'Frame Color', colors: ['Red', 'Blue'], source: 'tag' }], primaryAxisKey: 'tag:frame color', primaryIsDefault: false },
    recipe: [
      comp('Chain Cover', 'COMMON', 1),
      comp('Chain Cover Red', 'Red', 1),
      comp('Poly Bag', 'KIT BAG 20"', 1)
    ],
    pool: []
  },

  // No colours at all: one quantity.
  'PRC-CUT': {
    process: { processId: 'PRC-CUT', processName: 'Tube Cutting', processType: 'Cutting', outputItemName: 'Cut Tube Set 20 inch', sequence: 1, active: true, isFinalStage: false },
    colors: [],
    axes: { axes: [], primaryAxisKey: '', primaryIsDefault: false },
    recipe: [
      comp('MS Tube', 'COMMON', 1.5, { size: '1 inch', unit: 'Mtr' }),
      comp('Weld Rod', 'COMMON', 0.2, { unit: 'Kg' }),
      comp('Paint Red', 'Red', 0.1)
    ],
    pool: []
  },

  // A rim colour more than one frame colour names: White goes on the
  // Blue-White frames AND the Red-White ones.
  'PRC-WHT': {
    process: { processId: 'PRC-WHT', processName: 'Rim Fitting 20', processType: 'Fitting', outputItemName: 'Fitted Frame 20 inch', sequence: 3, active: true, isFinalStage: false },
    colors: ['Blue-White', 'Red-White', 'Red-Black', 'White', 'Black'],
    axes: {
      axes: [
        { key: 'pool:painted frame 20w', label: 'Painted Frame 20W', colors: ['Blue-White', 'Red-Black', 'Red-White'], source: 'pool' },
        { key: 'tag:rim color', label: 'Rim Color', colors: ['Black', 'White'], source: 'tag' }
      ],
      primaryAxisKey: 'pool:painted frame 20w', primaryIsDefault: false
    },
    recipe: [
      comp('Painted Frame 20W', 'COMMON', 1, { sourceType: 'POOL', size: '20 inch' }),
      comp('Rim White', 'White', 2, { size: '20 inch', colorAxis: 'Rim Color' }),
      comp('Rim Black', 'Black', 2, { size: '20 inch', colorAxis: 'Rim Color' })
    ],
    pool: [
      pool('Painted Frame 20W', 'Blue-White', 30),
      pool('Painted Frame 20W', 'Red-White', 30),
      pool('Painted Frame 20W', 'Red-Black', 30)
    ]
  },

  // A rim this process's own lots show does not follow the frame colour
  // (getProcessColorAxes' independentAxisKeys), beside mudguards that do.
  // "Black" names the "Red-Black" frame all the same.
  'PRC-SRIM': {
    process: { processId: 'PRC-SRIM', processName: 'Fitting Frame 14 S/Rim', processType: 'Fitting', outputItemName: 'Fitted Frame 14 inch', sequence: 3, active: true, isFinalStage: false },
    colors: ['Blue-White', 'Red-Black', 'BCP', 'Black', 'Blue', 'Red'],
    axes: {
      axes: [
        { key: 'pool:painted frame 14', label: 'Painted Frame 14', colors: ['Blue-White', 'Red-Black'], source: 'pool' },
        { key: 'pool:fitted rim 14', label: 'Fitted Rim 14', colors: ['BCP', 'Black'], source: 'pool' },
        { key: 'pool:mudguard 14', label: 'Mudguard 14', colors: ['Blue', 'Red'], source: 'pool' }
      ],
      primaryAxisKey: 'pool:painted frame 14', primaryIsDefault: false,
      independentAxisKeys: ['pool:fitted rim 14']
    },
    recipe: [
      comp('Painted Frame 14', 'COMMON', 1, { sourceType: 'POOL', size: '14 inch' }),
      comp('Fitted Rim 14', 'COMMON', 2, { sourceType: 'POOL', size: '14 inch' }),
      comp('Mudguard 14', 'COMMON', 2, { sourceType: 'POOL', size: '14 inch' })
    ],
    pool: [
      pool('Painted Frame 14', 'Blue-White', 30), pool('Painted Frame 14', 'Red-Black', 30),
      pool('Fitted Rim 14', 'BCP', 100), pool('Fitted Rim 14', 'Black', 100),
      pool('Mudguard 14', 'Blue', 50), pool('Mudguard 14', 'Red', 50)
    ]
  }
};

// Packing 14 inch Crysta Megwheel (PRC-1218), whose mudguards are painted to
// match. No Blue-White frame was ever recorded as fitted, so the pool has no
// row for one; the section offers it because the recipe and the lots name it.
// Orange-White is on no list but the process's own.
PROCESSES['PRC-CRY'] = {
  process: { processId: 'PRC-CRY', processName: 'Packing Crysta 14', processType: 'Packing', outputItemName: '14 inch Crysta Megwheel', sequence: 5, active: true, isFinalStage: false },
  colors: ['Blue', 'Blue-White', 'Orange-White', 'Pink', 'Pink-White', 'Purple', 'Purple-White'],
  axes: {
    axes: [
      { key: 'pool:mudguard rib 14', label: 'Mudguard Rib 14', colors: ['Blue', 'Pink', 'Purple'], source: 'pool' },
      { key: 'pool:fitted frame 14 crysta', label: 'Fitted Frame 14 Crysta', colors: ['Blue-White', 'Pink-White', 'Purple-White'], source: 'pool' }
    ],
    primaryAxisKey: 'pool:fitted frame 14 crysta', primaryIsDefault: false
  },
  recipe: [
    comp('Mudguard Rib 14', 'COMMON', 1, { sourceType: 'POOL' }),
    comp('Fitted Frame 14 Crysta', 'COMMON', 1, { sourceType: 'POOL' }),
    comp('Carton', 'COMMON', 1)
  ],
  pool: [
    pool('Mudguard Rib 14', 'Blue', 90), pool('Mudguard Rib 14', 'Pink', 90), pool('Mudguard Rib 14', 'Purple', 90),
    pool('Fitted Frame 14 Crysta', 'Pink-White', 20), pool('Fitted Frame 14 Crysta', 'Purple-White', 20)
  ]
};

// The same cycle with parts of its own for each frame colour. One seat serves
// two of them, and the recipe's Blue-White sticker is newer than the lots.
PROCESSES['PRC-CRYP'] = {
  ...PROCESSES['PRC-CRY'],
  process: { ...PROCESSES['PRC-CRY'].process, processId: 'PRC-CRYP' },
  recipe: [
    ...PROCESSES['PRC-CRY'].recipe,
    comp('Maharaja-SEAT---BLUE-WHITE', 'Blue-White', 1, { size: '14 inch' }),
    comp('Maharaja-SEAT---BLUE-WHITE', 'Blue-Sky Blue', 1, { size: '14 inch' }),
    comp('Grip Small BLUE-WHITE', 'Blue-White', 2),
    comp('Maharaja-SEAT---PINK-WHITE', 'Pink-White', 1, { size: '14 inch' }),
    comp('Crysta Sticker 2026 BLUE-WHITE', 'Blue-White', 1)
  ],
  pool: []
};

// Packing 24 inch Ferari (PRC-1202): the kit bag and small kit rows carry the
// frame's own label, so they are an axis too, which the server marks.
PROCESSES['PRC-FER'] = {
  process: { processId: 'PRC-FER', processName: 'Packing Ferari 24', processType: 'Packing', outputItemName: '24 inch Ferari IBC', sequence: 5, active: true, isFinalStage: false },
  colors: ['Black-SeaGreen', 'Red-GREY', 'Kit Bag 24"', 'Small Kit 24"'],
  axes: {
    axes: [
      { key: 'pool:painted frame ferari 24', label: 'Painted Frame Ferari 24', colors: ['Black-SeaGreen', 'Red-GREY'], source: 'pool' },
      { key: 'tag:painted frame ferari 24', label: 'Painted Frame Ferari 24', colors: ['Kit Bag 24"', 'Small Kit 24"'], source: 'tag', kitsOnly: true }
    ],
    primaryAxisKey: 'pool:painted frame ferari 24', primaryIsDefault: false
  },
  recipe: [
    comp('Painted Frame Ferari 24', 'COMMON', 1, { sourceType: 'POOL' }),
    comp('Poly Bag', 'Kit Bag 24"', 1, { colorAxis: 'Painted Frame Ferari 24' }),
    comp('Small Poly', 'Small Kit 24"', 1, { colorAxis: 'Painted Frame Ferari 24' })
  ],
  pool: [pool('Painted Frame Ferari 24', 'Black-SeaGreen', 30), pool('Painted Frame Ferari 24', 'Red-GREY', 30)]
};

// PRC-SRIM before any lot had shown the rim apart from the frame colour.
PROCESSES['PRC-SRIM-NEW'] = {
  ...PROCESSES['PRC-SRIM'],
  process: { ...PROCESSES['PRC-SRIM'].process, processId: 'PRC-SRIM-NEW' },
  axes: { ...PROCESSES['PRC-SRIM'].axes, independentAxisKeys: [] },
  pool: []
};

// Fitting Frame 12 inch Holiday S/Rim (PRC-1289): its frames are painted for
// the first time and their lot is Pending. The pool has no row for any of
// them; the server offers their colours from that lot.
PROCESSES['PRC-HOL'] = {
  process: { processId: 'PRC-HOL', processName: 'Fitting Frame 12 Holiday', processType: 'Fitting', outputItemName: 'Fitted Frame 12 inch Holiday', sequence: 3, active: true, isFinalStage: false },
  colors: ['Blue-Golden', 'Red-Grey'],
  axes: { axes: [{ key: 'pool:painted frame holiday 12', label: 'Painted Frame Holiday 12', colors: ['Blue-Golden', 'Red-Grey'], source: 'pool' }], primaryAxisKey: 'pool:painted frame holiday 12', primaryIsDefault: true },
  recipe: [
    comp('Painted Frame Holiday 12', 'COMMON', 1, { sourceType: 'POOL' }),
    comp('Rim Zinc 12', 'COMMON', 2, { sourceType: 'POOL' }),
    comp('Poly Bag', 'COMMON', 1)
  ],
  pool: [pool('Rim Zinc 12', 'Black', 40)],
  coming: ['Blue-Golden', 'Red-Grey'].map(color => ({
    outputItemName: 'Painted Frame Holiday 12', processId: 'PRC-PNH', color, qty: 30,
    lots: [{ lotNumber: 'LOT-PNH-0001', status: 'Pending', assignedTo: 'Rakesh', qty: 30 }]
  }))
};

const ALL_POOL = Object.values(PROCESSES).flatMap(p => p.pool);
const ALL_COMING = Object.values(PROCESSES).flatMap(p => p.coming || []);

function loadShared() {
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
}

function apiFor(def) {
  return jest.fn(async (method) => {
    const data = {
      getProcessColorGroups: def.colors,
      getProcessColorAxes: def.axes,
      getProcessComponentsData: def.recipe,
      getWarehousePoolData: ALL_POOL,
      getUnfinishedPoolColors: ALL_COMING,
      getProcessWipData: [],
      getStockData: [],
      getContractorServiceChargesForContractor: []
    }[method];
    return { success: true, data: data === undefined ? [] : data };
  });
}

// ── desktop, driven like an operator ─────────────────────────────────
function loadDesktop() {
  global.$ = (sel, root = document) => root.querySelector(sel);
  global.$$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const sameText = (a, b) =>
    String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();
  global.App = {
    State: {
      globalModels: [], globalProcesses: Object.values(PROCESSES).map(p => p.process),
      globalColors: COLORS, globalItems: ITEMS, globalStock: [], globalProduction: []
    },
    Utils: {
      sameText,
      sameColor: sameText,
      isCommonColorGroup: g => String(g == null ? '' : g).trim().toUpperCase() === 'COMMON',
      formatNameCase: t => String(t == null ? '' : t),
      getSizeFromOutputItemName: () => 'General',
      getModelFromOutputItemName: () => 'General',
      showToast: jest.fn(),
      keepVersion: jest.fn(),
      notPortedYet: jest.fn()
    },
    Color: { ensureLoaded: async () => {} }
  };
  eval(read('production.js'));
}

async function desktopOpen(processId, lot) {
  const def = PROCESSES[processId];
  document.body.innerHTML = PRODUCTION_PARTIAL;
  loadDesktop();
  Api.call = apiFor(def);
  const sel = document.getElementById('productionProcessId');
  sel.innerHTML = `<option value="${processId}">${def.process.processName}</option>`;
  sel.value = processId;
  if (lot) {
    App.State.globalProduction = [lot];
    App.Process = { ensureLoaded: async () => {} };
    App.Contractor = { ensureLoaded: async () => {} };
    App.ProcessType = { ensureLoaded: async () => {} };
    App.Model = { ensureLoaded: async () => {} };
    App.Nav = { register: jest.fn(), clear: jest.fn() };
    App.Utils.setFormButtonsForMode = jest.fn();
    App.Production.populateSizeSelect = () => {};
    App.Production.populateModelSelect = () => {};
    App.Production.populateProcessTypeSelect = () => {};
    App.Production.populateProcessSelect = () => {};
    App.Production.initContractorSelect2 = () => {};
    await App.Production.openEditModal(0);
    sel.innerHTML = `<option value="${processId}">${def.process.processName}</option>`;
    sel.value = processId;
  } else {
    await App.Production.handleProcessChange(processId);
  }
  const P = App.Production;
  const row = (color, group) => $$('#productionColorChecklist .production-color-row')
    .find(r => r.dataset.color === color && (group === undefined || r.dataset.group === group));
  return {
    async check(color, group) {
      const r = row(color, group);
      const chk = r.querySelector('.production-color-check');
      chk.checked = !chk.checked;
      await P.handleColorCheckToggle(chk);
    },
    type(color, qty, group) {
      const r = row(color, group);
      r.querySelector('.production-color-qty').value = String(qty);
      P.onColorQtyChanged(r);
    },
    async primary(key) {
      const radio = $$('#productionColorChecklist input[name="productionPrimaryAxisPick"]').find(x => x.value === key);
      radio.checked = true;
      await P.setPrimaryColorAxisChoice(radio);
    },
    async all(groupKey, on = true) {
      const master = $$('#productionColorChecklist [data-group-master]').find(x => x.dataset.groupMaster === groupKey);
      master.checked = on;
      await P.toggleColorGroup(master, groupKey);
    },
    allocate(primaryColor, columnColor, qty) {
      const input = $$('.production-allocation-cell').find(x => x.dataset.cellKey === `${primaryColor}||${columnColor}`);
      input.value = String(qty);
      P.onAllocationCellInput(input);
    },
    qty(value) {
      const q = document.getElementById('productionQty');
      q.value = String(value);
      P.refreshSuggestedComponentQty();
    },
    async manualColors() { await P.enableManualColors(); },
    groups() {
      return $$('#productionColorChecklist .production-color-row').map(r => ({
        color: r.dataset.color, group: r.dataset.group || '', primary: r.dataset.primary
      }));
    },
    result() {
      const isMulti = document.getElementById('productionColorWrapper').style.display !== 'none';
      return {
        colorBreakdown: isMulti ? P.getCheckedColorQtys() : null,
        componentsConsumed: isMulti
          ? [...P.serializeComponentsConsumed(), ...P.serializeColorMatrix(), ...P.serializePoolColorGroups()]
          : P.serializeComponentsConsumed()
      };
    }
  };
}

// ── the phone ─────────────────────────────────────────────────────────
function phoneOpen(processId, lot) {
  const def = PROCESSES[processId];
  const m = MApp.LotModel.using({
    process: def.process,
    outputItemName: (lot && lot.outputItemName) || def.process.outputItemName,
    colors: def.colors,
    axesData: def.axes,
    recipe: def.recipe,
    poolRows: MApp.LotModel.withComingColors(ALL_POOL, ALL_COMING),
    items: ITEMS,
    colorMaster: COLORS,
    stock: []
  });
  if (lot) m.restore(lot);
  const row = (color, group) => m.rows.find(r => r.color === color && (group === undefined || r.group === group));
  return {
    model: m,
    async check(color, group) { const r = row(color, group); m.toggle(r, !r.checked); },
    type(color, qty, group) { m.setQty(row(color, group), String(qty)); },
    async primary(key) { m.setPrimary(key); },
    async all(groupKey, on = true) { m.toggleGroup(groupKey, on); },
    allocate(p, c, qty) { m.setAllocation(p, c, String(qty)); },
    qty(value) { m.plainQty = String(value); },
    async manualColors() {
      const next = MApp.LotModel.using({ ...m.ctx, manualColors: true });
      Object.assign(this, phoneWrap(next));
    },
    groups() {
      return m.rows.map(r => ({ color: r.color, group: r.group, primary: r.isPrimary === undefined ? undefined : String(r.isPrimary) }));
    },
    result() {
      return {
        colorBreakdown: m.mode === 'colors' ? m.checkedColorQtys() : null,
        componentsConsumed: m.payloadLines()
      };
    }
  };
}

function phoneWrap(m) {
  const row = (color, group) => m.rows.find(r => r.color === color && (group === undefined || r.group === group));
  return {
    model: m,
    async check(color, group) { const r = row(color, group); m.toggle(r, !r.checked); },
    type(color, qty, group) { m.setQty(row(color, group), String(qty)); },
    result() { return { colorBreakdown: m.checkedColorQtys(), componentsConsumed: m.payloadLines() }; }
  };
}

// Desktop's pool table leaves poolColor off where the phone sends it blank,
// and a line with no unit may carry it blank or not at all -- the server
// reads each pair the same (production_service._pool_bucket_color; a blank
// unit is the base unit).
const comparable = lines => lines.map(l => ({ ...l, poolColor: l.poolColor || '', unit: l.unit || '' }));

async function both(processId, steps, lot) {
  const d = await desktopOpen(processId, lot);
  const p = phoneOpen(processId, lot);
  for (const step of steps) {
    await step(d);
    await step(p);
  }
  return { desktop: d.result(), phone: p.result(), d, p };
}

describe('frames whose painting lot is still Pending', () => {
  const steps = [f => f.check('Blue-Golden'), f => f.type('Blue-Golden', 20), f => f.check('Red-Grey'), f => f.type('Red-Grey', 5)];
  const frames = lines => lines.filter(l => l.itemName === 'Painted Frame Holiday 12')
    .map(l => [l.colorGroup, l.sourceType, l.qty]);

  test('are drawn colour by colour, the same from both screens', async () => {
    const { desktop, phone } = await both('PRC-HOL', steps);
    expect(comparable(phone.componentsConsumed)).toEqual(comparable(desktop.componentsConsumed));
    expect(phone.colorBreakdown).toEqual(desktop.colorBreakdown);
    expect(frames(desktop.componentsConsumed)).toEqual([['Blue-Golden', 'POOL', 20], ['Red-Grey', 'POOL', 5]]);
    // A part with one colour in the pool still names that colour itself.
    expect(desktop.componentsConsumed.find(l => l.itemName === 'Rim Zinc 12')).toMatchObject({ poolColor: 'Black', qty: 50 });
  });

  test('say on both screens that none are ready and how many are pending', async () => {
    const { p } = await both('PRC-HOL', []);
    await App.Production.refreshColorChecklistAvailability();
    const hint = $$('#productionColorChecklist .production-color-row')
      .find(r => r.dataset.color === 'Blue-Golden').querySelector('.production-color-avail');
    expect(hint.textContent).toBe('0 avail. · 30 pending');
    expect(hint.title).toBe('Painted Frame Holiday 12: 0 available  •  Pending: LOT-PNH-0001 (30, Rakesh)');
    expect(hint.classList.contains('is-coming')).toBe(true);
    expect(hint.classList.contains('text-danger')).toBe(false);

    const avail = p.model.rowAvailability(p.model.rows.find(r => r.color === 'Blue-Golden'));
    expect(MApp.LotModel.availText(avail.qty, avail.coming)).toBe('0 avail. · 30 pending');
    expect(MApp.LotModel.comingLotsText(avail.parts.flatMap(x => x.lots))).toBe('Pending: LOT-PNH-0001 (30, Rakesh)');
  });
});

beforeEach(() => {
  jest.resetModules();
  global.fetch = jest.fn();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  loadShared();
});

afterEach(() => {
  delete global.App;
});

// ── the flows ────────────────────────────────────────────────────────
const FLOWS = {
  'flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part': ['PRC-PNT', [
    s => s.check('Red'), s => s.type('Red', 20),
    s => s.check('Blue'), s => s.type('Blue', 15)
  ]],
  'flat colours, a colour ticked, typed, then ticked off again': ['PRC-PNT', [
    s => s.check('Red'), s => s.type('Red', 12),
    s => s.check('Blue'), s => s.type('Blue', 7),
    s => s.check('Red')
  ]],
  'a pool-driven group with packing sub-groups riding along': ['PRC-PKG', [
    s => s.check('Red-White'), s => s.type('Red-White', 10),
    s => s.check('Blue-White'), s => s.type('Blue-White', 6),
    s => s.check('KIT BAG 20"'),
    s => s.check('SMALL KIT 20"')
  ]],
  'a sub-group given its own number': ['PRC-PKG', [
    s => s.check('Red-White'), s => s.type('Red-White', 10),
    s => s.check('KIT BAG 20"'), s => s.type('KIT BAG 20"', 4)
  ]],
  'two axes: mudguard colours follow the frame colours they name': ['PRC-ASM', [
    s => s.check('Red-White'), s => s.type('Red-White', 12),
    s => s.check('Blue-White'), s => s.type('Blue-White', 8)
  ]],
  'two axes: a secondary colour no frame names, on the whole lot': ['PRC-ASM', [
    s => s.check('Red-White'), s => s.type('Red-White', 12),
    s => s.check('Black')
  ]],
  'two axes with no Primary yet, then a split the grid has to record': ['PRC-RIM', [
    s => s.primary('pool:painted frame 26'),
    s => s.check('Blue-White'), s => s.type('Blue-White', 24),
    s => s.check('Pink-White'), s => s.type('Pink-White', 16),
    s => s.check('BCP'), s => s.type('BCP', 30),
    s => s.check('Black'), s => s.type('Black', 10),
    s => s.allocate('Blue-White', 'BCP', 24), s => s.allocate('Blue-White', 'Black', 0),
    s => s.allocate('Pink-White', 'BCP', 6), s => s.allocate('Pink-White', 'Black', 10)
  ]],
  'two axes, both rim colours on every frame': ['PRC-RIM', [
    s => s.primary('pool:painted frame 26'),
    s => s.check('Blue-White'), s => s.type('Blue-White', 24),
    s => s.all('tag:rim color')
  ]],
  'the colours a process paints, picked as Primary over the rib it consumes': ['PRC-PF', [
    s => s.primary('own:painted frame kalpi 20 inch'),
    s => s.check('Red'), s => s.type('Red', 10),
    s => s.check('Blue'), s => s.type('Blue', 5),
    s => s.check('Black'),
    s => s.check('KIT BAG 20"')
  ]],
  'a single quantity': ['PRC-CUT', [
    s => s.qty(40)
  ]],
  'a composite frame colour that already names the rim': ['PRC-CMP', [
    s => s.check('Blue-White / BCP'), s => s.type('Blue-White / BCP', 10),
    s => s.check('Pink-White / BCP'), s => s.type('Pink-White / BCP', 4)
  ]],
  'a packing sub-group beside a common part with a per-colour sibling': ['PRC-KIT', [
    s => s.check('Red'), s => s.type('Red', 10),
    s => s.check('Blue'), s => s.type('Blue', 5),
    s => s.check('KIT BAG 20"')
  ]],
  'colours added by hand to a process that has none': ['PRC-CUT', [
    s => s.manualColors(),
    s => s.check('Red'), s => s.type('Red', 5),
    s => s.check('Sea Green'), s => s.type('Sea Green', 3)
  ]],
  'a rim colour two frame colours name': ['PRC-WHT', [
    s => s.check('Blue-White'), s => s.type('Blue-White', 10),
    s => s.check('Red-White'), s => s.type('Red-White', 5),
    s => s.check('Red-Black'), s => s.type('Red-Black', 7)
  ]],
  'a frame colour unticked while another still names its rim': ['PRC-WHT', [
    s => s.check('Blue-White'), s => s.type('Blue-White', 10),
    s => s.check('Red-White'), s => s.type('Red-White', 5),
    s => s.check('Blue-White')
  ]]
};

describe.each(Object.entries(FLOWS))('%s', (_label, [processId, steps]) => {
  test('the checklist is desktop\'s: same colours, same groups, same roles', async () => {
    const d = await desktopOpen(processId);
    const p = phoneOpen(processId);
    expect(p.groups()).toEqual(d.groups());
  });

  test('the colour breakdown is desktop\'s', async () => {
    const { desktop, phone } = await both(processId, steps);
    expect(phone.colorBreakdown).toEqual(desktop.colorBreakdown);
  });

  test('the components consumed are desktop\'s, line for line', async () => {
    const { desktop, phone } = await both(processId, steps);
    expect(desktop.componentsConsumed.length).toBeGreaterThan(0);
    expect(comparable(phone.componentsConsumed)).toEqual(comparable(desktop.componentsConsumed));
  });
});

describe('a rim colour more than one frame colour names', () => {
  const qtyOf = (r, color) => r.colorBreakdown.find(c => c.color === color)?.qty;

  test('takes every frame it pairs with, on both', async () => {
    const [processId, steps] = FLOWS['a rim colour two frame colours name'];
    const { desktop, phone } = await both(processId, steps);
    // Taking the first match gave White 10, leaving 17 rims on 22 frames.
    for (const r of [desktop, phone]) {
      expect(qtyOf(r, 'White')).toBe(15);
      expect(qtyOf(r, 'Black')).toBe(7);
    }
  });

  test('stays on the lot while a frame that names it is still ticked, on both', async () => {
    const [processId, steps] = FLOWS['a frame colour unticked while another still names its rim'];
    const { desktop, phone } = await both(processId, steps);
    // Unticking the Blue-White frames used to untick White too, though the
    // Red-White frames still carry it.
    for (const r of [desktop, phone]) expect(qtyOf(r, 'White')).toBe(5);
  });
});

describe('what the lot will be credited as, before it is saved', () => {
  // The pool folds an axis away only when it restates the frame colour.
  // Desktop and the phone used to drop any entry that merely shared a word
  // with one frame colour, so a lot with a Red-Black frame among others
  // read "Now producing: Blue-White, Red-Black" while the pool credited
  // "Blue-White / Black" and "Red-Black / Black". With ONE frame colour the
  // shared word proves nothing, and the process's own history decides
  // (warehouse_service.independent_axes_by_process).
  const previews = async (processId, steps) => {
    const { p } = await both(processId, steps);
    App.Production._updateColorCombinationPreview();
    return {
      desktop: document.getElementById('productionColorCombinationPreview').innerText,
      phone: p.model.combinationPreview()
    };
  };
  // Ticking Red-Black ticks the Black rim and the Red mudguard with it.
  const singleRedBlack = [
    s => s.check('Red-Black'), s => s.type('Red-Black', 10),
    s => s.type('Black', 10), s => s.type('Red', 10)
  ];

  test('a lot of several frame colours keeps the rim on every one, Red-Black included', async () => {
    // Ticking a frame colour ticks the rim and mudguard rows that name it
    // (Blue-White: Blue; Red-Black: Black and Red), on both.
    const r = await previews('PRC-SRIM-NEW', [
      s => s.check('Blue-White'), s => s.type('Blue-White', 10),
      s => s.check('Red-Black'), s => s.type('Red-Black', 10),
      s => s.type('Black', 20), s => s.type('Blue', 10), s => s.type('Red', 10)
    ]);
    expect(r.desktop).toBe('Now producing: Blue-White / Black, Red-Black / Black');
    expect(r.phone).toBe(r.desktop);
  });

  test('one Red-Black frame on a Black rim reads Red-Black / Black, its mudguard still folded', async () => {
    const r = await previews('PRC-SRIM', singleRedBlack);
    expect(r.desktop).toBe('Now producing: Red-Black / Black');
    expect(r.phone).toBe(r.desktop);
  });

  test('with no lot yet showing the rim apart, the name decides as before', async () => {
    const r = await previews('PRC-SRIM-NEW', singleRedBlack);
    expect(r.desktop).toBe('Now producing: Red-Black');
    expect(r.phone).toBe(r.desktop);
  });

  test('one frame colour on two rims asks which went with which, on both', async () => {
    const { p } = await both('PRC-SRIM', [
      s => s.check('Red-Black'), s => s.type('Red-Black', 10),
      s => s.type('Black', 6),
      s => s.check('BCP'), s => s.type('BCP', 4)
    ]);
    const shapeOf = shape => shape && {
      axisKey: shape.axisKey,
      rows: shape.primaries.map(x => x.color),
      columns: shape.columns.map(x => x.color).sort()
    };
    const desktop = shapeOf(App.Production._allocationShape());
    expect(desktop).toEqual({ axisKey: 'pool:fitted rim 14', rows: ['Red-Black'], columns: ['BCP', 'Black'] });
    expect(shapeOf(p.model.allocationShape())).toEqual(desktop);
  });
});

describe('an allocation cell below zero', () => {
  test('is refused on both, though its row adds up', async () => {
    const [processId, steps] = FLOWS['two axes with no Primary yet, then a split the grid has to record'];
    const negative = [
      ...steps.slice(0, -4),
      s => s.allocate('Blue-White', 'BCP', 29), s => s.allocate('Blue-White', 'Black', -5),
      s => s.allocate('Pink-White', 'BCP', 6), s => s.allocate('Pink-White', 'Black', 10)
    ];
    const { p } = await both(processId, negative);
    expect(App.Production.allocationBlockingError()).toContain('negative');
    expect(p.model.allocationError()).toContain('negative');
  });
});

describe('a secondary colour\'s own parts', () => {
  // A "Red" mudguard beside a "Red-White" frame is its own part, which no
  // frame column records. Desktop used to drop its column on the names
  // alone and save the lot with no mudguard consumed; both now record it.
  test('a mudguard that follows its frame is consumed, on both', async () => {
    const [processId, steps] = FLOWS['two axes: mudguard colours follow the frame colours they name'];
    const { desktop, phone } = await both(processId, steps);
    const mudguards = r => r.componentsConsumed.filter(l => /^Mudguard/.test(l.itemName)).map(l => [l.itemName, l.colorGroup, l.qty]);
    expect(mudguards(desktop)).toEqual([['Mudguard Red', 'Red', 24], ['Mudguard Blue', 'Blue', 16]]);
    expect(mudguards(phone)).toEqual(mudguards(desktop));
  });

  test('a part a counting colour already records is recorded once', async () => {
    const [processId, steps] = FLOWS['a composite frame colour that already names the rim'];
    const { desktop, phone } = await both(processId, steps);
    for (const r of [desktop, phone]) {
      expect(r.componentsConsumed.filter(l => l.itemName === 'Rim BCP').map(l => [l.colorGroup, l.qty]))
        .toEqual([['Blue-White / BCP', 20], ['Pink-White / BCP', 8]]);
    }
  });

  test('a common part is consumed under counting colours only, never again under a sub-group', async () => {
    const [processId, steps] = FLOWS['a packing sub-group beside a common part with a per-colour sibling'];
    const { desktop, phone } = await both(processId, steps);
    for (const r of [desktop, phone]) {
      expect(r.componentsConsumed.filter(l => /^Chain Cover/.test(l.itemName)).map(l => [l.itemName, l.colorGroup, l.qty]))
        .toEqual([['Chain Cover Red', 'Red', 10], ['Chain Cover', 'Blue', 5]]);
      expect(r.componentsConsumed.find(l => l.itemName === 'Poly Bag')).toMatchObject({ colorGroup: 'KIT BAG 20"', qty: 15 });
    }
  });
});

describe('what the port had to get right', () => {
  test('a pool item in several colours is drawn per colour, not from arbitrary buckets', async () => {
    const [processId, steps] = FLOWS['a pool-driven group with packing sub-groups riding along'];
    const { phone } = await both(processId, steps);
    const frames = phone.componentsConsumed.filter(l => l.itemName === 'Painted Frame 20');
    expect(frames.map(l => [l.colorGroup, l.qty])).toEqual([['Blue-White', 6], ['Red-White', 10]]);
  });

  test('a pool item that exists in one colour names that bucket and stays common', async () => {
    const [processId, steps] = FLOWS['flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part'];
    const { phone } = await both(processId, steps);
    const mudguard = phone.componentsConsumed.find(l => l.itemName === 'Painted Mudguard');
    expect(mudguard).toMatchObject({ colorGroup: 'COMMON', poolColor: 'Black', qty: 70 });
  });

  test('sub-groups ride along without adding to the lot total', async () => {
    const [processId, steps] = FLOWS['a pool-driven group with packing sub-groups riding along'];
    const { phone, p } = await both(processId, steps);
    expect(p.model.lotTotal()).toBe(16);
    expect(phone.colorBreakdown.filter(c => !c.countsTowardTotal).map(c => c.color)).toEqual(['KIT BAG 20"', 'SMALL KIT 20"']);
  });

  test('a common part with a per-colour sibling is not consumed twice', async () => {
    const [processId, steps] = FLOWS['flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part'];
    const { phone } = await both(processId, steps);
    const covers = phone.componentsConsumed.filter(l => /^Chain Cover/.test(l.itemName));
    expect(covers.map(l => [l.itemName, l.colorGroup, l.qty])).toEqual([['Chain Cover Red', 'Red', 20], ['Chain Cover', 'Blue', 15]]);
  });

  test('a recipe name is sent as Items Master spells it', async () => {
    const [processId, steps] = FLOWS['flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part'];
    const { phone } = await both(processId, steps);
    expect(phone.componentsConsumed.some(l => l.itemName === 'Primer' && l.qty === 4.375)).toBe(true);
  });

  test('a per-colour line keeps its recipe unit, on both', async () => {
    // Desktop used to drop it, and the server read the Kg quantity as the
    // item's base unit.
    const [processId, steps] = FLOWS['flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part'];
    const { phone, desktop } = await both(processId, steps);
    const pick = r => r.componentsConsumed.find(l => l.itemName === 'Paint(Gloss) Red');
    expect(pick(phone).unit).toBe('Kg');
    expect(pick(desktop).unit).toBe('Kg');
  });
});

// ── an existing lot ──────────────────────────────────────────────────
describe('editing a lot', () => {
  // Saved the way desktop saves it.
  async function savedLot(processId, steps) {
    const d = await desktopOpen(processId);
    for (const step of steps) await step(d);
    const r = d.result();
    return {
      rowIdx: 7, processId, lotNumber: 'LOT-T-0001', qty: 0, date: '14/09/2026', dateRaw: '2026-09-14',
      status: 'Pending', assignedTo: 'rakesh', outputItemName: PROCESSES[processId].process.outputItemName,
      colorBreakdown: r.colorBreakdown || [], color: '',
      componentsConsumed: r.componentsConsumed
    };
  }

  test('opened and saved with no change, it sends back exactly what it saved', async () => {
    const [processId, steps] = FLOWS['a pool-driven group with packing sub-groups riding along'];
    const lot = await savedLot(processId, steps);
    lot.componentsConsumed[1].qty = 13; // corrected by hand at a desk
    const p = phoneOpen(processId, lot);
    expect(p.result().colorBreakdown).toEqual(lot.colorBreakdown.map(c => ({ ...c })));
    expect(p.model.payloadLines()).toEqual(lot.componentsConsumed.map(c => ({
      itemName: c.itemName, size: c.size, narration: c.narration, color: c.color, sourceType: c.sourceType,
      qty: c.qty, colorGroup: c.colorGroup, poolColor: c.poolColor || '', unit: c.unit || ''
    })));
  });

  test('a restored checklist is the one desktop restores, allocation included', async () => {
    const [processId, steps] = FLOWS['two axes with no Primary yet, then a split the grid has to record'];
    const lot = await savedLot(processId, steps);
    // Saving that lot wrote its Primary back onto the process
    // (save_production's write-back), so the process has one now.
    const axes = PROCESSES[processId].axes;
    axes.primaryIsDefault = false;
    try {
      const d = await desktopOpen(processId, lot);
      const p = phoneOpen(processId, lot);
      expect(p.result().colorBreakdown).toEqual(d.result().colorBreakdown);
      expect(p.result().colorBreakdown).toEqual(lot.colorBreakdown);
    } finally {
      axes.primaryIsDefault = true;
    }
  });

  test('a lot whose process still has no Primary opens with the one it was saved with', async () => {
    // The lot's own answer sits in its breakdown, and both read it from
    // there rather than asking again on every edit.
    const [processId, steps] = FLOWS['two axes with no Primary yet, then a split the grid has to record'];
    const lot = await savedLot(processId, steps);
    const d = await desktopOpen(processId, lot);
    const picked = $$('#productionColorChecklist input[name="productionPrimaryAxisPick"]').find(r => r.checked);
    expect(picked && picked.value).toBe('pool:painted frame 26');
    expect(d.result().colorBreakdown).toEqual(lot.colorBreakdown);
    const p = phoneOpen(processId, lot);
    expect(p.model.primaryKey).toBe('pool:painted frame 26');
    expect(p.result().colorBreakdown).toEqual(lot.colorBreakdown);
    expect(p.model.validate()).toBe('');
  });

  test('a lot opens on the group it was saved with, after the process default moved', async () => {
    // Every save writes its Primary back onto the process, so a later lot
    // that picked the rims moves the default under this one. Opened on the
    // rims, this lot of 40 frames totalled its rim rows instead -- and a
    // save to fix a remark recounted it that way.
    const [processId, steps] = FLOWS['two axes with no Primary yet, then a split the grid has to record'];
    const lot = await savedLot(processId, steps);
    const axes = PROCESSES[processId].axes;
    const before = { key: axes.primaryAxisKey, isDefault: axes.primaryIsDefault };
    axes.primaryAxisKey = 'tag:rim color';
    axes.primaryIsDefault = false;
    try {
      const d = await desktopOpen(processId, lot);
      const picked = $$('#productionColorChecklist input[name="productionPrimaryAxisPick"]').find(r => r.checked);
      expect(picked && picked.value).toBe('pool:painted frame 26');
      expect(d.result().colorBreakdown).toEqual(lot.colorBreakdown);
      const p = phoneOpen(processId, lot);
      expect(p.model.primaryKey).toBe('pool:painted frame 26');
      expect(p.result().colorBreakdown).toEqual(lot.colorBreakdown);
    } finally {
      axes.primaryAxisKey = before.key;
      axes.primaryIsDefault = before.isDefault;
    }
  });

  test('a changed quantity moves the recipe\'s lines with it, as desktop\'s does', async () => {
    const [processId, steps] = FLOWS['flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part'];
    const lot = await savedLot(processId, steps);
    const { desktop, phone } = await both(processId, [s => s.type('Red', 30)], lot);
    const byKey = lines => new Map(comparable(lines).map(l => [`${l.itemName}|${l.colorGroup}`, l.qty]));
    expect(byKey(phone.componentsConsumed)).toEqual(byKey(desktop.componentsConsumed));
  });

  test('but a line entered by hand keeps its number', async () => {
    const [processId, steps] = FLOWS['flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part'];
    const lot = await savedLot(processId, steps);
    const primer = lot.componentsConsumed.find(l => l.itemName === 'Primer');
    primer.qty = 5; // the recipe says 4.375; someone recorded what was really used
    const p = phoneOpen(processId, lot);
    await p.type('Red', 30);
    const lines = p.model.payloadLines();
    expect(lines.find(l => l.itemName === 'Primer').qty).toBe(5);
    expect(lines.find(l => l.itemName === 'Frame---Red').qty).toBe(30);
    expect(lines.find(l => l.itemName === 'Poly Bag').qty).toBe(45);
  });

  test('a rim ticked on a saved lot that had none is drawn from the pool, on both', async () => {
    // LOT-FTD003-0043 and -0051, 2026-11-13: the rim was left unticked when
    // the lot was logged, and ticked at a desk afterwards. The tick filled
    // the rim's quantity but not its pool cell, so the lot was saved with
    // the rim colour and no rim drawn. Only typing the quantity filled it.
    const lot = await savedLot('PRC-SRIM', [s => s.check('Blue-White'), s => s.type('Blue-White', 10)]);
    lot.status = 'Completed';
    const rimLines = r => r.componentsConsumed
      .filter(l => l.itemName === 'Fitted Rim 14')
      .map(l => [l.colorGroup, l.qty]);
    expect(rimLines(lot)).toEqual([]);

    const d = await desktopOpen('PRC-SRIM', lot);
    await d.check('Black');
    const p = phoneOpen('PRC-SRIM', lot);
    await p.check('Black');

    // Two rims a frame (the recipe's rate), ten frames.
    expect(rimLines(d.result())).toEqual([['Black', 20]]);
    expect(rimLines(p.result())).toEqual(rimLines(d.result()));
    expect(comparable(p.result().componentsConsumed)).toEqual(comparable(d.result().componentsConsumed));
  });

  // 2026-11-13: in an edited lot, a frame quantity changed on desktop moved
  // neither the mudguard and rim rows that follow it nor their Warehouse
  // Pool lines -- restored rows had lost "follows the lot". The phone kept
  // them following; both now do, by the same rule.
  const twoFrames = [
    s => s.check('Blue-White'), s => s.type('Blue-White', 10),
    s => s.check('Red-Black'), s => s.type('Red-Black', 10)
  ];
  const checklistOf = r => Object.fromEntries(r.colorBreakdown.map(c => [c.color, c.qty]));
  const poolOf = r => Object.fromEntries(r.componentsConsumed
    .filter(l => l.sourceType === 'POOL')
    .map(l => [`${l.itemName} ${l.colorGroup}`, l.qty]));

  test('a frame quantity changed while editing moves the mudguards and rim that follow it, on both', async () => {
    // Ticking Red-Black ticks the Black rim (the lot total, 20) and each
    // frame ticks its mudguard. Two rims and two mudguards a frame.
    const lot = await savedLot('PRC-SRIM', twoFrames);
    const d = await desktopOpen('PRC-SRIM', lot);
    const p = phoneOpen('PRC-SRIM', lot);
    for (const s of [d, p]) {
      s.type('Blue-White', 12);
      s.type('Red-Black', 6);
    }
    for (const r of [d.result(), p.result()]) {
      expect(checklistOf(r)).toEqual({ 'Blue-White': 12, 'Red-Black': 6, Black: 18, Blue: 12, Red: 6 });
      expect(poolOf(r)).toMatchObject({ 'Fitted Rim 14 Black': 36, 'Mudguard 14 Blue': 24, 'Mudguard 14 Red': 12 });
    }
    expect(comparable(p.result().componentsConsumed)).toEqual(comparable(d.result().componentsConsumed));
  });

  test('a mudguard typed by hand before saving stays as typed while editing, on both', async () => {
    const lot = await savedLot('PRC-SRIM', [...twoFrames, s => s.type('Blue', 9)]);
    const d = await desktopOpen('PRC-SRIM', lot);
    const p = phoneOpen('PRC-SRIM', lot);
    for (const s of [d, p]) s.type('Blue-White', 12);
    for (const r of [d.result(), p.result()]) {
      expect(checklistOf(r)).toMatchObject({ 'Blue-White': 12, Blue: 9, Black: 22 });
      expect(poolOf(r)).toMatchObject({ 'Mudguard 14 Blue': 18, 'Fitted Rim 14 Black': 44 });
    }
  });

  test('a colour ticked off takes its lines with it; one ticked on brings its recipe', async () => {
    const [processId, steps] = FLOWS['flat colours: per-colour parts, a common part overridden for one colour, a shared item, a one-colour pool part'];
    const lot = await savedLot(processId, [steps[0], steps[1]]);
    const p = phoneOpen(processId, lot);
    await p.check('Red');
    await p.check('Blue');
    await p.type('Blue', 9);
    const groups = new Set(p.model.payloadLines().map(l => l.colorGroup));
    expect(groups.has('Red')).toBe(false);
    expect(p.model.payloadLines().find(l => l.itemName === 'Frame---Blue').qty).toBe(9);
  });
});

// 2026-12-23. The sections follow what the Warehouse Pool holds today, and a
// saved colour used to go to whichever row had its name: 30 lots opened with
// another quantity, and re-saving one would have kept it. 36 opened as 72
// where a mudguard colour had become a frame colour too; LOT-PC1IDM-0001's 30
// opened as 20, its Blue-White frames under "Other".
describe('a saved colour goes back where the lot counted it', () => {
  const FRAME = 'pool:fitted frame 14 crysta';
  const MUDGUARD = 'pool:mudguard rib 14';
  const entry = (color, qty, axisKey, countsTowardTotal) =>
    ({ color, qty, size: '', axisKey, isCustom: false, countsTowardTotal });
  const draw = (itemName, colorGroup, qty, poolColor = '') =>
    ({ itemName, size: 'GENERAL', narration: '', color: '', sourceType: 'POOL', qty, colorGroup, poolColor, unit: '' });
  const lotOf = (processId, colorBreakdown, componentsConsumed = []) => ({
    rowIdx: 7, processId, lotNumber: 'LOT-T-0002', qty: 0, date: '14/09/2026', dateRaw: '2026-09-14',
    status: 'Completed', assignedTo: 'rakesh', outputItemName: PROCESSES[processId].process.outputItemName,
    colorBreakdown, color: '', componentsConsumed
  });
  const forms = async lot => [await desktopOpen(lot.processId, lot), phoneOpen(lot.processId, lot)];
  const checked = (s, counts) => s.result().colorBreakdown
    .filter(c => (c.countsTowardTotal !== false) === counts)
    .map(c => `${c.color} ${c.qty} ${c.axisKey}`).sort();
  // What each pool row is asked for, whichever line asks.
  const drawn = s => {
    const by = {};
    s.result().componentsConsumed.filter(l => l.sourceType === 'POOL').forEach(l => {
      const key = `${l.itemName} ${l.poolColor || l.colorGroup}`;
      by[key] = (by[key] || 0) + l.qty;
    });
    return by;
  };
  const addColour = async (s, color, group) => {
    if (s.model) { expect(s.model.addCustomColor(color, group)).toBe(''); return; }
    const name = document.getElementById('productionCustomColorInput');
    name.innerHTML = `<option value="${color}">${color}</option>`;
    name.value = color;
    document.getElementById('productionCustomColorGroupSelect').value = group;
    App.Production.addCustomColorRow();
    await new Promise(r => setTimeout(r, 0));
  };

  test('a frame counted under "Other" opens in the frame section, still counted', async () => {
    const lot = lotOf('PRC-CRY', [
      entry('Blue', 10, MUDGUARD, false), entry('Pink', 10, MUDGUARD, false),
      entry('Pink-White', 10, FRAME, true), entry('Purple-White', 10, FRAME, true),
      entry('Blue-White', 10, 'other', true)
    ]);
    for (const s of await forms(lot)) {
      expect(checked(s, true)).toEqual([`Blue-White 10 ${FRAME}`, `Pink-White 10 ${FRAME}`, `Purple-White 10 ${FRAME}`]);
      expect(checked(s, false)).toEqual([`Blue 10 ${MUDGUARD}`, `Pink 10 ${MUDGUARD}`]);
      expect(s.groups().filter(g => g.color === 'Blue-White')).toHaveLength(1);
    }
  });

  test('a colour only noted stays a note, though the frame section lists it too', async () => {
    const lot = lotOf('PRC-CRY', [entry('Pink-White', 12, FRAME, true), entry('Blue-White', 6, 'other', false)]);
    for (const s of await forms(lot)) {
      expect(checked(s, true)).toEqual([`Pink-White 12 ${FRAME}`]);
      expect(checked(s, false)).toEqual(['Blue-White 6 other']);
    }
  });

  test('ticking it in the frame section moves it there, with its quantity', async () => {
    const lot = lotOf('PRC-CRY', [entry('Pink-White', 12, FRAME, true), entry('Blue-White', 6, 'other', false)]);
    for (const s of await forms(lot)) {
      await s.check('Blue-White', FRAME);
      expect(checked(s, true)).toEqual([`Blue-White 6 ${FRAME}`, `Pink-White 12 ${FRAME}`]);
      expect(checked(s, false).filter(c => c.startsWith('Blue-White'))).toEqual([]);
      expect(s.groups().filter(g => g.color === 'Blue-White')).toHaveLength(1);
    }
  });

  // LOT-PC1IDM-0001's Blue-White had its seat, stickers and grips under
  // "Other". Moved to the frames, each was added a second time: its row is
  // headed "Maharaja SEAT", and the recipe looked for the item's own name.
  describe('a noted colour with parts of its own', () => {
    const part = (itemName, colorGroup, qty, size = 'GENERAL') =>
      ({ itemName, size, narration: '', color: '', sourceType: 'ITEM', qty, colorGroup, poolColor: '', unit: '' });
    const lot = lotOf('PRC-CRYP', [entry('Pink-White', 12, FRAME, true), entry('Blue-White', 6, 'other', false)], [
      part('Maharaja-SEAT---BLUE-WHITE', 'Blue-White', 6, '14 inch'),
      part('Maharaja-SEAT---PINK-WHITE', 'Pink-White', 12, '14 inch'),
      part('Grip Small BLUE-WHITE', 'Blue-White', 12),
      part('Crysta Sticker BLUE-WHITE', 'Blue-White', 6),
      draw('Fitted Frame 14 Crysta', 'Pink-White', 12)
    ]);
    const parts = s => s.result().componentsConsumed
      .filter(l => l.sourceType === 'ITEM').map(l => `${l.itemName} ${l.qty}`).sort();
    const recipeParts = names => names.filter(p => !p.includes('Sticker'));
    // The sticker is the one the lot was packed with, not the recipe's newer one.
    const SAVED = ['Crysta Sticker BLUE-WHITE 6', 'Grip Small BLUE-WHITE 12',
      'Maharaja-SEAT---BLUE-WHITE 6', 'Maharaja-SEAT---PINK-WHITE 12'];

    test('keeps each of them once when it is moved to the frames', async () => {
      for (const s of await forms(lot)) {
        expect(parts(s)).toEqual(SAVED);
        await s.check('Blue-White', FRAME);
        expect(parts(s)).toEqual(SAVED);
        expect(drawn(s)).toMatchObject({ 'Fitted Frame 14 Crysta Blue-White': 6, 'Fitted Frame 14 Crysta Pink-White': 12 });
      }
    });

    test('and they follow its quantity from then on', async () => {
      for (const s of await forms(lot)) {
        await s.check('Blue-White', FRAME);
        s.type('Blue-White', 8, FRAME);
        expect(recipeParts(parts(s))).toEqual([
          'Grip Small BLUE-WHITE 16', 'Maharaja-SEAT---BLUE-WHITE 8', 'Maharaja-SEAT---PINK-WHITE 12'
        ]);
      }
    });

    test('the same through "Select all"', async () => {
      for (const s of await forms(lot)) {
        await s.all(FRAME);
        expect(parts(s)).toEqual(SAVED);
      }
    });

    test('and changing Primary and back adds none of them twice', async () => {
      for (const s of await forms(lot)) {
        await s.primary(MUDGUARD);
        await s.primary(FRAME);
        expect(recipeParts(parts(s))).toEqual(recipeParts(SAVED));
      }
    });
  });

  test('a colour only "Other" lists can be put in the frame section by hand', async () => {
    for (const s of [await desktopOpen('PRC-CRY'), phoneOpen('PRC-CRY')]) {
      expect(s.groups().find(g => g.color === 'Orange-White').group).toBe('other');
      await addColour(s, 'Orange-White', FRAME);
      s.type('Orange-White', 8);
      expect(checked(s, true)).toEqual([`Orange-White 8 ${FRAME}`]);
      expect(s.groups().filter(g => g.color === 'Orange-White')).toEqual([
        { color: 'Orange-White', group: FRAME, primary: 'true' }
      ]);
    }
  });

  test('but one the section already lists is refused, as before', async () => {
    const d = await desktopOpen('PRC-CRY');
    await addColour(d, 'Pink-White', MUDGUARD);
    expect(App.Utils.showToast).toHaveBeenCalledWith('"Pink-White" is already in this lot\'s checklist.', true);
    expect(phoneOpen('PRC-CRY').model.addCustomColor('Pink-White', MUDGUARD)).toContain('already in this lot');
  });

  test('frames counted under their mudguards\' colours still count', async () => {
    // LOT-PKG008-0001: July's form counted its 40 as Blue, Pink and so on,
    // drawn from the Blue-White and Pink-White frames. It opened at 0 and
    // could not be saved.
    const lot = lotOf('PRC-CRY', [entry('Blue', 7, 'group_1', true), entry('Pink', 10, 'group_1', true)], [
      draw('Fitted Frame 14 Crysta', 'Blue', 7, 'Blue-White'), draw('Fitted Frame 14 Crysta', 'Pink', 10, 'Pink-White')
    ]);
    for (const s of await forms(lot)) {
      expect(checked(s, true)).toEqual([`Blue 7 ${FRAME}`, `Pink 10 ${FRAME}`]);
      expect(drawn(s)).toEqual({ 'Fitted Frame 14 Crysta Blue-White': 7, 'Fitted Frame 14 Crysta Pink-White': 10 });
    }
  });

  test('frames counted under a name the pool has since made longer keep their draw', async () => {
    // LOT-PKG010-0001: 12 frames logged as "Pink-White", which the pool now
    // holds as "Pink-White / Black". Saved again, it used none.
    const key = 'pool:painted frame 26';
    const lot = lotOf('PRC-CMP', [entry('Pink-White', 12, key, true)],
      [draw('Painted Frame 26', 'Pink-White', 12, 'Pink-White / BCP')]);
    for (const s of await forms(lot)) {
      expect(checked(s, true)).toEqual([`Pink-White 12 ${key}`]);
      expect(drawn(s)).toEqual({ 'Painted Frame 26 Pink-White / BCP': 12 });
    }
  });

  test('every pool line is put back whole, whatever colour it is under', async () => {
    // LOT-PC1IDM-0001's frames are half under the frame's colour and half
    // under the mudguard's, all from the frame's row. Opening a lot and
    // saving it untouched dropped such lines from 35 of 1,497 lots.
    const lot = lotOf('PRC-CRY', [
      entry('Pink', 10, MUDGUARD, false), entry('Pink-White', 10, FRAME, true), entry('Purple-White', 10, FRAME, true)
    ], [
      draw('Fitted Frame 14 Crysta', 'Pink-White', 5), draw('Fitted Frame 14 Crysta', 'Pink', 5, 'Pink-White'),
      draw('Fitted Frame 14 Crysta', 'Purple-White', 5), draw('Fitted Frame 14 Crysta', 'Purple', 5, 'Purple-White'),
      draw('Fitted Frame 14 Crysta', 'Orange-White', 3), draw('Mudguard Rib 14', 'Pink', 10)
    ]);
    for (const s of await forms(lot)) {
      expect(drawn(s)).toEqual({
        'Fitted Frame 14 Crysta Pink-White': 10, 'Fitted Frame 14 Crysta Purple-White': 10,
        'Fitted Frame 14 Crysta Orange-White': 3, 'Mudguard Rib 14 Pink': 10
      });
    }
  });

  test('a line saved for the whole lot is divided by what each colour made', async () => {
    // Desktop's table has a column a colour. In equal parts, LOT-PKG007-0001's
    // 54 frames read 10.8 each, for colours of 7 to 15.
    const lot = lotOf('PRC-CRY', [entry('Pink-White', 9, FRAME, true), entry('Purple-White', 3, FRAME, true)],
      [draw('Fitted Frame 14 Crysta', 'COMMON', 12)]);
    const d = await desktopOpen('PRC-CRY', lot);
    expect(drawn(d)).toEqual({ 'Fitted Frame 14 Crysta Pink-White': 9, 'Fitted Frame 14 Crysta Purple-White': 3 });
  });
});

describe('what a line naming no colour can draw on', () => {
  test('leaves out the rows marked "Not stock", on both', () => {
    // Packing Holiday IBC 16 inch offered 560 fitted frames when there were 0:
    // every one was in a row no draw without a colour can be paid from.
    const rows = [
      pool('Fitted Frame 16', 'Blue-White', 25, { countsTowardTotal: true }),
      pool('Fitted Frame 16', 'Blue', 560, { countsTowardTotal: false }),
      pool('Fitted Frame 16', 'Red-White', 9, { countsTowardTotal: true, productTag: 'PRD-1' })
    ];
    loadDesktop();
    const poolAvail = App.Production._poolAvailByItemColor(rows);
    const desktop = bucket => App.Production._onHandFor({ pool: true, name: 'Fitted Frame 16', bucket }, { poolAvail }).qty;
    const def = PROCESSES['PRC-PKG'];
    const m = MApp.LotModel.using({
      process: def.process, outputItemName: def.process.outputItemName, colors: def.colors, axesData: def.axes,
      recipe: def.recipe, poolRows: rows, items: ITEMS, colorMaster: COLORS, stock: []
    });
    const phone = poolColor => m.lineAvailability({ sourceType: 'POOL', itemName: 'Fitted Frame 16', colorGroup: 'COMMON', poolColor });

    expect([desktop(''), phone('')]).toEqual([25, 25]);
    // A line that names the row itself still can.
    expect([desktop('Blue'), phone('Blue')]).toEqual([560, 560]);
  });
});

// The owner's rule: a kit bag and a small kit go in the same carton as the
// cycle, so 20 cycles with 20 of each are 20, not 60.
describe('kit bags and small kits', () => {
  const FRAME = 'pool:painted frame ferari 24';
  const KITS = 'tag:painted frame ferari 24';
  const total = s => s.result().colorBreakdown
    .filter(c => c.countsTowardTotal !== false).reduce((sum, c) => sum + c.qty, 0);

  test('are recorded, and never add to the lot', async () => {
    for (const s of [await desktopOpen('PRC-FER'), phoneOpen('PRC-FER')]) {
      await s.check('Red-GREY');
      s.type('Red-GREY', 20);
      await s.all(KITS);
      const kits = s.result().colorBreakdown.filter(c => c.axisKey === KITS);
      expect(kits.map(c => [c.color, c.qty, c.countsTowardTotal])).toEqual([
        ['Kit Bag 24"', 20, false], ['Small Kit 24"', 20, false]
      ]);
      expect(total(s)).toBe(20);
    }
  });

  test('never divide the frames between them, on both', async () => {
    // Two small kits short: the forms asked how the 20 frames divide between
    // the kit bag and the small kit, and no answer adds up.
    const d = await desktopOpen('PRC-FER');
    const p = phoneOpen('PRC-FER');
    for (const s of [d, p]) {
      await s.check('Black-SeaGreen'); s.type('Black-SeaGreen', 12);
      await s.check('Red-GREY'); s.type('Red-GREY', 8);
      await s.all(KITS);
      s.type('Small Kit 24"', 18);
      expect(s.result().colorBreakdown.map(c => c.qty)).toEqual([12, 8, 20, 18]);
      expect(s.result().colorBreakdown.some(c => c.splits)).toBe(false);
    }
    expect(App.Production.allocationBlockingError()).toBe('');
    expect(p.model.allocationError()).toBe('');
  });

  test('one of them alone is no part of the colour produced, on both', async () => {
    const d = await desktopOpen('PRC-FER');
    const p = phoneOpen('PRC-FER');
    for (const s of [d, p]) {
      await s.check('Red-GREY'); s.type('Red-GREY', 20);
      await s.check('Kit Bag 24"');
    }
    App.Production._updateColorCombinationPreview();
    expect(document.getElementById('productionColorCombinationPreview').innerText).toBe('Now producing: Red-GREY');
    expect(p.model.combinationPreview()).toBe('Now producing: Red-GREY');
  });

  test('are no choice of Primary', async () => {
    await desktopOpen('PRC-FER');
    expect($$('#productionColorChecklist input[name="productionPrimaryAxisPick"]').map(r => r.value)).toEqual([FRAME]);
    const p = phoneOpen('PRC-FER');
    expect(p.model.groups.filter(g => g.radio).map(g => g.key)).toEqual([FRAME]);
  });

  test('saved as the lot\'s quantity, they open uncounted', async () => {
    // LOT-PFI2IT-0017: 5 cycles, saved as 10 because only its kits counted.
    const lot = {
      rowIdx: 7, processId: 'PRC-FER', lotNumber: 'LOT-T-0003', qty: 10, date: '14/09/2026', dateRaw: '2026-09-14',
      status: 'Completed', assignedTo: 'rakesh', outputItemName: '24 inch Ferari IBC', color: '', componentsConsumed: [],
      colorBreakdown: ['Kit Bag 24"', 'Small Kit 24"'].map(color =>
        ({ color, qty: 5, size: '', axisKey: KITS, isCustom: false, countsTowardTotal: true }))
    };
    for (const s of [await desktopOpen('PRC-FER', lot), phoneOpen('PRC-FER', lot)]) {
      expect(total(s)).toBe(0);
      expect(s.result().colorBreakdown.map(c => c.qty)).toEqual([5, 5]);
    }
  });
});

describe('the operator\'s own numbers', () => {
  test('a typed component quantity outlasts later changes to the colours', () => {
    const p = phoneOpen('PRC-PNT');
    p.check('Red'); p.type('Red', 20);
    const line = p.model.lines().find(l => l.itemName === 'Frame---Red');
    p.model.pinQty(line.id, 19);
    p.type('Red', 25);
    expect(p.model.payloadLines().find(l => l.itemName === 'Frame---Red').qty).toBe(19);
    expect(p.model.payloadLines().find(l => l.itemName === 'Poly Bag').qty).toBe(25);
    p.model.unpin(line.id);
    expect(p.model.payloadLines().find(l => l.itemName === 'Frame---Red').qty).toBe(25);
  });

  test('a removed line stays removed; an added one is sent', () => {
    const p = phoneOpen('PRC-CUT');
    p.qty(10);
    const rod = p.model.lines().find(l => l.itemName === 'Weld Rod');
    p.model.removeLine(rod.id);
    p.model.addLine({ itemName: 'Thinner', size: 'GENERAL', narration: '', color: '', sourceType: 'ITEM', qty: 1.5, colorGroup: 'COMMON', poolColor: '', unit: '' });
    p.qty(12);
    expect(p.model.payloadLines().map(l => [l.itemName, l.qty])).toEqual([['MS Tube', 18], ['Thinner', 1.5]]);
  });

  // Desktop's per-row item picker: a recipe row given another item keeps
  // its place and goes on following the lot, as the row did.
  test('a line given another item keeps its place and follows the lot as before', () => {
    const p = phoneOpen('PRC-CUT');
    p.qty(10);
    const rod = p.model.lines().find(l => l.itemName === 'Weld Rod');
    p.model.swapLine(rod.id, { itemName: 'Thinner', size: 'GENERAL', narration: '', color: '', sourceType: 'ITEM', poolColor: '', unit: '' });
    expect(p.model.payloadLines().map(l => [l.itemName, l.qty])).toEqual([['MS Tube', 15], ['Thinner', 2]]);
    p.qty(20);
    expect(p.model.payloadLines().map(l => [l.itemName, l.qty])).toEqual([['MS Tube', 30], ['Thinner', 4]]);
    p.model.useRecipe(rod.id);
    expect(p.model.payloadLines().map(l => l.itemName)).toEqual(['MS Tube', 'Weld Rod']);
  });

  // Desktop's drag handles: the order set is the order the lot is sent in.
  test('the arranged order is the order sent, and outlasts a new quantity', () => {
    const p = phoneOpen('PRC-CUT');
    p.qty(10);
    p.model.addLine({ itemName: 'Thinner', size: 'GENERAL', narration: '', color: '', sourceType: 'ITEM', qty: 1.5, colorGroup: 'COMMON', poolColor: '', unit: '' });
    const thinner = p.model.lines().find(l => l.itemName === 'Thinner');
    expect(p.model.moveLine(thinner.id, -1)).toBe(true);
    expect(p.model.moveLine(thinner.id, -1)).toBe(true);
    expect(p.model.moveLine(thinner.id, -1)).toBe(false); // already first
    p.qty(12);
    expect(p.model.payloadLines().map(l => [l.itemName, l.qty])).toEqual([['Thinner', 1.5], ['MS Tube', 18], ['Weld Rod', 2.4]]);
  });

  test('a secondary colour typed by hand stops following the lot', () => {
    const p = phoneOpen('PRC-ASM');
    p.check('Red-White'); p.type('Red-White', 12);
    p.check('Black');
    expect(p.model.rowQty(p.model.rows.find(r => r.color === 'Black'))).toBe(12);
    p.type('Black', 5);
    p.type('Red-White', 20);
    expect(p.model.rowQty(p.model.rows.find(r => r.color === 'Black'))).toBe(5);
  });
});

// ── one mudguard per frame ───────────────────────────────────────────
// Purple-Wine names a Purple mudguard and a Wine one. Ticking the frame used
// to tick both, so the operator's usual click on Wine took Wine off and ten
// lots were saved with Purple (2026-12-23). The tick is only a suggestion: on
// some models a lot's mudguards are changed, left out or added to.
const MUD = 'pool:mudguard 16', FRAMES = 'pool:painted frame 16';
const MUD_FRAMES = ['Purple-Wine', 'Blue-White', 'Blue-Sky Blue', 'Red-White', 'Green', 'Metallic Purple', 'Copper'];
const MUDGUARDS = ['Black', 'Blue', 'Green', 'Metallic Purple', 'Purple', 'Red', 'Sky Blue', 'White', 'Wine'];
PROCESSES['PRC-MUD'] = {
  process: { processId: 'PRC-MUD', processName: 'Fitting Frame 16', processType: 'Fitting', outputItemName: 'Fitted Frame 16 inch', sequence: 3, active: true, isFinalStage: false },
  colors: [...new Set([...MUD_FRAMES, ...MUDGUARDS])],
  axes: {
    axes: [
      { key: FRAMES, label: 'Painted Frame 16', colors: MUD_FRAMES, source: 'pool' },
      { key: MUD, label: 'Mudguard 16', colors: MUDGUARDS, source: 'pool' }
    ],
    primaryAxisKey: FRAMES, primaryIsDefault: false,
    usualPartners: { [MUD]: { 'purple-wine': 'Wine', 'metallic purple': 'Purple' } }
  },
  recipe: [
    comp('Painted Frame 16', 'COMMON', 1, { sourceType: 'POOL', size: '16 inch' }),
    comp('Mudguard 16', 'COMMON', 1, { sourceType: 'POOL', size: '16 inch' })
  ],
  pool: [
    ...MUD_FRAMES.map(c => pool('Painted Frame 16', c, 50)),
    ...MUDGUARDS.map(c => pool('Mudguard 16', c, 50))
  ]
};
ALL_POOL.push(...PROCESSES['PRC-MUD'].pool);

// The same frames with rims instead.
const RIM = 'pool:fitted rim 16', RIMS = ['Black', 'White'], RIM_FRAMES = ['Blue-White', 'Red-Black', 'Green'];
PROCESSES['PRC-ONERIM'] = {
  process: { ...PROCESSES['PRC-MUD'].process, processId: 'PRC-ONERIM' },
  colors: [...RIM_FRAMES, ...RIMS],
  axes: {
    axes: [
      { key: FRAMES, label: 'Painted Frame 16', colors: RIM_FRAMES, source: 'pool' },
      { key: RIM, label: 'Fitted Rim 16', colors: RIMS, source: 'pool' }
    ],
    primaryAxisKey: FRAMES, primaryIsDefault: false
  },
  recipe: [comp('Painted Frame 16', 'COMMON', 1, { sourceType: 'POOL', size: '16 inch' }), comp('Fitted Rim 16', 'COMMON', 1, { sourceType: 'POOL', size: '16 inch' })],
  pool: [...RIM_FRAMES.map(c => pool('Painted Frame 16', c, 50)), ...RIMS.map(c => pool('Fitted Rim 16', c, 50))]
};
ALL_POOL.push(...PROCESSES['PRC-ONERIM'].pool);

test('the one rim left ticked is on every cycle: unlike a mudguard, a rim is never left out', async () => {
  const frame = (color, qty) => [s => s.check(color, FRAMES), s => s.type(color, qty, FRAMES)];
  const r = await both('PRC-ONERIM', [...frame('Blue-White', 10), ...frame('Red-Black', 7), ...frame('Green', 5), s => s.check('White', RIM)]);
  const rims = b => b.colorBreakdown.filter(c => c.axisKey === RIM).map(c => `${c.color} ${c.qty}`).join(', ');

  expect([rims(r.desktop), rims(r.phone)]).toEqual(['Black 22', 'Black 22']);
  expect([App.Production.sectionQuestion(), r.p.model.sectionQuestion()]).toEqual(['', '']);
});

describe('A frame that two mudguard colours name takes one of them', () => {
  const frame = (color, qty) => [s => s.check(color, FRAMES), s => s.type(color, qty, FRAMES)];
  const click = color => s => s.check(color, MUD);
  const muds = r => r.colorBreakdown.filter(c => c.axisKey === MUD).map(c => `${c.color} ${c.qty}`).join(', ');
  const drawn = r => r.componentsConsumed.filter(c => c.itemName === 'Mudguard 16')
    .map(c => `${c.poolColor || c.colorGroup} ${c.qty}`).sort().join(', ');
  const notes = r => ({
    d: $$('#productionColorChecklist .production-color-pair').map(n => n.textContent).filter(Boolean).join('; '),
    p: r.p.model.rows.map(x => r.p.model.pairNote(x)).filter(Boolean).join('; ')
  });
  // Both forms: the mudguards saved, the ones taken out of the pool, and what is asked before saving ('' for nothing).
  const expectBoth = (r, want, question = '') => {
    const says = question && `Mudguard 16: ${question}\n\nSave the lot like this?`;
    expect([muds(r.desktop), drawn(r.desktop), App.Production.sectionQuestion()]).toEqual([want, want, says]);
    expect([muds(r.phone), drawn(r.phone), r.p.model.sectionQuestion()]).toEqual([want, want, says]);
  };

  const TICKED = {
    'the one earlier lots kept': [frame('Purple-Wine', 7), 'Wine 7'],
    'the one earlier lots kept, though one has the frame\'s own name': [frame('Metallic Purple', 6), 'Purple 6'],
    'with no history, the colour its name starts with': [[...frame('Blue-White', 10), ...frame('Red-White', 5)], 'Blue 10, Red 5'],
    'with no history, its own name': [frame('Green', 4), 'Green 4'],
    'two frames on the same mudguard are added up': [[...frame('Blue-White', 10), ...frame('Blue-Sky Blue', 5)], 'Blue 15'],
    'a frame ticked off takes its own mudguard with it, and no other': [
      [...frame('Purple-Wine', 7), ...frame('Blue-White', 10), s => s.check('Purple-Wine', FRAMES)], 'Blue 10'],
    'a frame ticked off leaves a mudguard another frame still needs': [
      [...frame('Blue-White', 10), ...frame('Blue-Sky Blue', 5), s => s.check('Blue-White', FRAMES)], 'Blue 5'],
    'every frame at once': [[s => s.all(FRAMES), ...MUD_FRAMES.slice(0, 6).map((c, i) => s => s.type(c, i + 1, FRAMES)), s => s.check('Copper', FRAMES)],
      'Blue 5, Green 5, Purple 6, Red 4, Wine 1']
  };
  test.each(Object.entries(TICKED))('ticked by the form: %s', async (_name, [steps, want]) => {
    expectBoth(await both('PRC-MUD', steps), want);
  });

  const TWO = [...frame('Green', 4), ...frame('Purple-Wine', 7)];
  const CHANGED = {
    'a click on the other name takes the place of the ticked one': [[...TWO, click('Purple')], 'Green 4, Purple 7'],
    'clicked before its frame, nothing else is ticked': [[click('Purple'), ...frame('Purple-Wine', 7)], 'Purple 7'],
    'the last click decides': [[...TWO, click('Purple'), click('Wine')], 'Green 4, Wine 7'],
    'and again': [[...TWO, click('Purple'), click('Wine'), click('Purple')], 'Green 4, Purple 7'],
    'it takes only the frame it can be for': [
      [...frame('Blue-White', 10), ...frame('Blue-Sky Blue', 5), click('Sky Blue')], 'Blue 10, Sky Blue 5'],
    'to a colour no frame names, the old one off first': [[...TWO, click('Wine'), click('Black')], 'Black 7, Green 4'],
    'to a colour no frame names, the new one on first': [[...TWO, click('Black'), click('Wine')], 'Black 7, Green 4'],
    'and the new one follows its frame': [
      [...TWO, click('Wine'), click('Black'), s => s.type('Purple-Wine', 9, FRAMES), s => s.type('Green', 5, FRAMES)], 'Black 9, Green 5'],
    'all of them to one colour': [[...TWO, click('Black'), click('Wine'), click('Green')], 'Black 11'],
    'some of each, typed': [[...TWO, s => s.type('Wine', 4, MUD), click('Purple'), s => s.type('Purple', 3, MUD)], 'Green 4, Purple 3, Wine 4'],
    'a frame no mudguard is named after': [[...frame('Copper', 5), click('Black')], 'Black 5']
  };
  test.each(Object.entries(CHANGED))('changed by hand: %s', async (_name, [steps, want]) => {
    expectBoth(await both('PRC-MUD', steps), want);
  });

  test('changed to a colour that is not in the list', async () => {
    const add = async s => {
      if (s.model) { expect(s.model.addCustomColor('Rust', MUD)).toBe(''); return; }
      const name = document.getElementById('productionCustomColorInput');
      name.innerHTML = '<option value="Rust">Rust</option>';
      name.value = 'Rust';
      document.getElementById('productionCustomColorGroupSelect').value = MUD;
      App.Production.addCustomColorRow();
      await new Promise(done => setTimeout(done, 0));
    };
    const r = await both('PRC-MUD', [...TWO, click('Wine'), add]);
    expect(muds(r.desktop)).toBe('Green 4, Rust 7');
    expect(muds(r.phone)).toBe('Green 4, Rust 7');
    expect([App.Production.sectionQuestion(), r.p.model.sectionQuestion()]).toEqual(['', '']);
  });

  const ASKED = {
    'one left out: the others keep their own frames': [[...TWO, click('Wine')], 'Green 4', 'no colour is ticked for Purple-Wine.'],
    'one left out, then a quantity changed': [[...TWO, click('Wine'), s => s.type('Green', 6, FRAMES)], 'Green 6', 'no colour is ticked for Purple-Wine.'],
    'the old habit, a click on the one the form ticked': [[...frame('Purple-Wine', 7), click('Wine')], '', 'no colour is ticked.'],
    'all left out, one by one': [[...TWO, click('Wine'), click('Green')], '', 'no colour is ticked.'],
    'all left out with the section\'s own box': [[...TWO, s => s.all(MUD, false)], '', 'no colour is ticked.'],
    'none ticked at all': [frame('Copper', 5), '', 'no colour is ticked.'],
    'one more on top': [[...TWO, click('Black')], 'Black 11, Green 4, Wine 7', 'the ticked colours add up to 22, but the lot is 11.'],
    'a quantity typed short': [[...TWO, s => s.type('Wine', 5, MUD)], 'Green 4, Wine 5', 'the ticked colours add up to 9, but the lot is 11.']
  };
  test.each(Object.entries(ASKED))('asked about before saving: %s', async (_name, [steps, want, question]) => {
    expectBoth(await both('PRC-MUD', steps), want, question);
  });

  test('says which frame a quantity is for, only where the name does not', async () => {
    let r = await both('PRC-MUD', TWO);
    expect(notes(r)).toEqual({ d: 'for Purple-Wine', p: 'for Purple-Wine' });
    r = await both('PRC-MUD', [...TWO, click('Wine'), click('Black')]);
    expect(notes(r)).toEqual({ d: 'for Purple-Wine', p: 'for Purple-Wine' });
    r = await both('PRC-MUD', [...TWO, click('Black'), click('Wine'), click('Green')]);
    expect(notes(r)).toEqual({ d: '', p: '' });
  });

  // ── a saved lot, as the desktop form saves it ──
  const saved = async steps => {
    const d = await desktopOpen('PRC-MUD');
    for (const step of steps) await step(d);
    const { colorBreakdown, componentsConsumed } = d.result();
    const qty = colorBreakdown.filter(c => c.countsTowardTotal !== false).reduce((sum, c) => sum + c.qty, 0);
    return { rowIdx: 0, processId: 'PRC-MUD', lotNumber: 'LOT-M-1', status: 'Pending', qty, colorBreakdown, componentsConsumed };
  };
  const edit = async (r, ...steps) => {
    for (const s of [r.d, r.p]) for (const step of steps) await step(s);
    return { ...r, desktop: r.d.result(), phone: r.p.result() };
  };

  test('opens as saved with both colours, and is asked about only once changed', async () => {
    const lot = await saved([...frame('Purple-Wine', 7), click('Purple'), s => s.type('Purple', 7, MUD), click('Wine')]);
    let r = await both('PRC-MUD', [], lot);
    expectBoth(r, 'Purple 7, Wine 7');
    r = await edit(r, s => s.type('Wine', 6, MUD));
    expectBoth(r, 'Purple 7, Wine 6', 'the ticked colours add up to 13, but the lot is 7.');
    r = await edit(r, click('Purple'), s => s.type('Wine', 7, MUD));
    expectBoth(r, 'Wine 7');
  });

  test('a lot saved with a changed mudguard goes on following its frame', async () => {
    const r = await both('PRC-MUD', [], await saved([...TWO, click('Wine'), click('Black')]));
    expectBoth(r, 'Black 7, Green 4');
    expectBoth(await edit(r, s => s.type('Purple-Wine', 9, FRAMES)), 'Black 9, Green 4');
  });

  test('a lot saved without mudguards is left alone', async () => {
    const r = await both('PRC-MUD', [], await saved([...TWO, s => s.all(MUD, false)]));
    expectBoth(r, '');
    expectBoth(await edit(r, s => s.type('Purple-Wine', 9, FRAMES)), '');
  });

  test.each([['Purple-Wine', 'Purple', 'Wine'], ['Blue-Sky Blue', 'Sky Blue', 'Blue']])(
    'the lots saved wrong: %s with %s takes one click on %s', async (frameColor, wrong, right) => {
      const lot = await saved([...frame('Green', 4), ...frame(frameColor, 7), click(wrong)]);
      expect(muds(lot)).toBe(`Green 4, ${wrong} 7`);
      const r = await both('PRC-MUD', [click(right)], lot);
      expectBoth(r, [`${right} 7`, 'Green 4'].sort().join(', '));
    });
});
