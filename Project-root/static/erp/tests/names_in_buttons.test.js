/**
 * A name works whatever is in it.
 *
 * Buttons carried the name inside their own code -- delete('D'Souza') -- and
 * the browser stops reading that at the second quote: a contractor called
 * D'Souza could not be opened or deleted, nor the stock of a 26'' rim
 * corrected. A name is data, so it now sits beside the code, on the button or
 * its row, and the code asks for it there.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { mountDesktop, resetDesktop, flush } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

const SCRIPTS_DIR = path.join(__dirname, '..');

/** What is put into the code of a button: every ${...} inside an on...="...", but for the comments. */
function valuesInHandlers(script) {
  const source = script.replace(/^\s*\/\/.*$/gm, '');
  const values = [];
  const start = /\bon[a-z]+="/g;
  while (start.exec(source)) {
    let depth = 0;
    let from = 0;
    for (let i = start.lastIndex; i < source.length && (depth || source[i] !== '"'); i += 1) {
      if (!depth && source.startsWith('${', i)) {
        depth = 1;
        i += 1;
        from = i + 1;
      } else if (depth && source[i] === '{') {
        depth += 1;
      } else if (depth && source[i] === '}') {
        depth -= 1;
        if (!depth) values.push(source.slice(from, i));
      }
    }
  }
  return values;
}

// Made by the page itself: a place in a list, the id of a row it has just
// built, a fixed word.
const ITS_OWN = [
  'i', 'idx', 'o.idx', 'rowId', 'groupId', 'cardId', // which line, row or card
  'ns', 'action', 'onclick', 'd.key', 'c.key', // the phone's module, drawer and tab names
  'band', // the priorities of the stock audit
  'key' // Inspection: JSON, escaped as a whole
];
const NUMBERS = [
  'items.length', 'b.totalQty', 'e.rowIdx', 'e.rawAmount', 'lot.rowIdx', 'r.rowIdx', 'g.id', 'item.currentStock',
  'r.countsTowardTotal === false'
];
const isNumber = value => NUMBERS.includes(value) || /^(Number|toNumber)\([\w.]+\)$/.test(value);

describe('the code of a button', () => {
  const scripts = fs.readdirSync(SCRIPTS_DIR).filter(f => f.endsWith('.js'));

  test.each(scripts)('in %s holds nothing that anybody typed', file => {
    const values = valuesInHandlers(fs.readFileSync(path.join(SCRIPTS_DIR, file), 'utf8'));
    expect(values.filter(value => !ITS_OWN.includes(value) && !isNumber(value))).toEqual([]);
  });

  test('is read right by this test', () => {
    expect(valuesInHandlers('<a onclick="go(\'${esc(a.b || {})}\', ${n})" title="${t}"> <i onchange="x(this)">'))
      .toEqual(['esc(a.b || {})', 'n']);
    const total = scripts.map(f => valuesInHandlers(fs.readFileSync(path.join(SCRIPTS_DIR, f), 'utf8')).length);
    expect(total.reduce((a, b) => a + b, 0)).toBeGreaterThan(100);
  });
});

// Every character that means something to HTML, to a script or to a URL.
const NAME = 'D\'Souza 26\'\' "A\\B" <b>&amp; 50%2F';
const SIZE = '26" \'x\' 1½\'';
const enc = encodeURIComponent;
const STOCK = { name: NAME, size: SIZE, initialStock: 1, currentStock: 4, threshold: 2, isLowStock: true, deadStock: true };
const PROCESS = {
  processId: NAME, processName: NAME, outputItemName: NAME, processType: NAME, lotPrefix: 'FR', sequence: 1, active: true
};
const LINES = [{ name: NAME, size: SIZE, qty: 1, unit: 'Pcs' }];

// What is drawn, how, where, and what each button must hand over.
const LISTS = [
  ['contractors', () => {
    App.State.filteredContractors = [{ contractorName: NAME }];
    App.Contractor.renderTable();
  }, 'contractorTableBody', { 'Contractor.openProfileModal': [NAME], 'Contractor.delete': [NAME] }],

  ['a contractor\'s payments', () => {
    App.State.currentAccountLedgerContractor = NAME;
    App.State.currentAccountLedgerData = {
      entries: [{ type: 'Payment', rowIdx: 5, date: '20/12/2026', rawAmount: 50, amount: 50, balance: 0 }]
    };
    App.Contractor.renderLedgerTable();
  }, 'contractorLedgerBody', { 'Contractor.deletePayment': [5, NAME, 50, '20/12/2026'] }],

  ['units', () => {
    App.State.globalUnits = [{ unitName: NAME, family: 'Count', factorToBase: 1 }];
    App.Unit.renderTable();
  }, 'unitTableBody', { 'Unit.edit': [NAME], 'Unit.delete': [NAME] }],

  ['colours', () => {
    App.State.globalColors = [{ name: NAME }];
    App.Color.renderTable();
  }, 'colorMasterTableBody', { 'Color.edit': [NAME], 'Color.delete': [NAME] }],

  ['models', () => {
    App.State.globalModels = [{ name: NAME }];
    App.Model.renderTable();
  }, 'modelMasterTableBody', { 'Model.edit': [NAME], 'Model.delete': [NAME] }],

  ['process types', () => {
    App.State.globalProcessTypes = [{ name: NAME }];
    App.ProcessType.renderTable();
  }, 'processTypeMasterTableBody', { 'ProcessType.edit': [NAME], 'ProcessType.delete': [NAME] }],

  ['Items Stock', () => {
    App.State.filteredStock = [STOCK];
    App.Stock.renderTable();
  }, 'stockTableBody', {
    'Stock.editStockCell': [expect.any(HTMLElement), enc(NAME), enc(SIZE)],
    'Stock.openAdjustModal': [NAME, SIZE, 4]
  }],

  ['dead stock', () => {
    App.State.globalStock = [STOCK];
    App.Stock.openDeadStockDialog();
  }, 'deadStockModalBody', { 'Stock.unmarkDeadStockFromDialog': [enc(NAME), enc(SIZE), expect.any(HTMLElement)] }],

  ['the low stock report', () => {
    App.State.globalStock = [STOCK];
    App.State.selectedLowStockPreview = [];
    App.Stock.renderLowStockPreviewChecklist();
  }, 'lowStockPreviewChecklist', {
    'Stock.toggleLowStockPreviewGroup': [enc(NAME), false],
    'Stock.toggleLowStockPreviewRow': [enc(`${NAME}|${SIZE}`), false]
  }],

  ['a stock group\'s items', () => {
    App.State.globalStock = [STOCK];
    App.StockGroup._itemsDialogSelected = [];
    App.StockGroup.renderItemsChecklist();
  }, 'stockGroupItemsChecklist', {
    'StockGroup.toggleItemsDialogGroup': [enc(NAME), false],
    'StockGroup.toggleItemsDialogRow': [enc(`${NAME}|${SIZE}`), false]
  }],

  ['the Warehouse Pool', () => {
    App.State.globalProcesses = [PROCESS];
    App.State.globalWarehousePool = [];
    App.Stock.renderWarehousePoolTable();
  }, 'warehousePoolTableBody', { 'Stock.openWarehousePoolProcessModal': [enc(NAME)] }],

  ['the combinations of a process', () => {
    App.State.globalWarehousePool = [{
      processId: NAME, outputItemName: NAME, productTag: SIZE, color: NAME, producedQty: 4, consumedQty: 0, availableQty: 4
    }];
    App.State.warehousePoolColorsByProcess = { [NAME]: { colors: [NAME], removable: [NAME] } };
    App.Stock.renderWarehousePoolProcessModalBody(PROCESS);
  }, 'warehousePoolProcessModalBody', {
    'Stock.editPoolStockCell': [expect.any(HTMLElement), enc(NAME), enc(NAME), enc(SIZE), enc(NAME)],
    'Stock.toggleWarehousePoolBucketCounts': [enc(NAME), enc(NAME), enc(SIZE), enc(NAME), false],
    'Stock.openPoolLedgerModal': [enc(NAME), enc(SIZE), enc(NAME)],
    'Stock.removeWarehousePoolCombination': [NAME],
    'Stock.choosePoolPhoto': [enc(NAME), enc(NAME)]
  }],

  ['items that have no stock row', () => {
    App.State.globalItems = [{ name: NAME, size: SIZE }];
    App.State.globalStock = [];
    App.Item.openSyncReview();
  }, 'syncReviewBody', { 'Item.keepOrphan': [NAME, SIZE, 0], 'Item.discardOrphan': [NAME, SIZE] }],

  ['processes', () => {
    App.State.globalProcesses = [PROCESS];
    App.State.filteredProcesses = [PROCESS];
    App.State.processGroupOrder = [];
    App.Process.renderTable();
  }, 'processTableBody', {
    'Process.onDragStart': [expect.any(Event), NAME], 'Process.onDrop': [expect.any(Event), NAME], 'Process.delete': [NAME]
  }],

  ['processes under group headings', () => {
    App.State.globalProcesses = [PROCESS];
    App.State.filteredProcesses = [PROCESS];
    App.State.processGroupOrder = ['type'];
    App.Process.renderTable();
  }, 'processTableBody', { 'Process.toggleGroup': [`type:${NAME}`] }],

  ['processes to import from', () => App.Process.renderImportPickerList([PROCESS]), 'importProcessList', {
    'Process.chooseImportCandidate': [NAME]
  }],

  ['products', () => {
    const component = { itemName: NAME, size: SIZE, qtyPerProduct: 1, rate: 1, vendor: NAME };
    App.State.globalBOMs = [{ productId: NAME, productName: NAME, components: [1, 2, 3, 4].map(() => component) }];
    App.State.filteredBOMs = App.State.globalBOMs;
    App.BOM.renderTable();
  }, 'bomTableBody', {
    'BOM.toggleComponents': [NAME, true], 'BOM.onDragStart': [expect.any(Event), NAME],
    'BOM.onDrop': [expect.any(Event), NAME], 'BOM.delete': [NAME]
  }],

  ['orders', () => {
    App.State.globalOrders = [{ orderNumber: NAME, orderDate: '20/12/2026', clientName: NAME, status: 'Estimate', lines: [] }];
    App.State.filteredOrders = App.State.globalOrders;
    App.Client.renderOrdersTable();
  }, 'clientOrdersTableBody', { 'Client.deleteOrder': [NAME] }],

  ['products ready to dispatch', () => {
    App.State.filteredReadyToDispatch = [{
      productId: NAME, key: NAME, productName: NAME, readyQty: 5, colorBreakdown: [{ color: NAME, qty: 5 }]
    }];
    App.Dispatch.renderReadyTable();
  }, 'readyToDispatchTableBody', { 'Dispatch.openColorBreakdown': [NAME], 'Dispatch.openCreateDispatchModal': [NAME] }],

  ['dispatches', () => {
    App.State.filteredDispatchBills = [{ dispatchNumber: NAME, clientName: NAME, items: [{ productName: NAME, qty: 3 }], totalQty: 3 }];
    App.Dispatch.renderDispatchTable();
  }, 'dispatchTableBody', {
    'Dispatch.print': [NAME], 'Dispatch.openEditDispatchModal': [NAME], 'Dispatch.delete': [NAME, 1, 3]
  }],

  ['stock issues', () => {
    App.State.filteredIssues = [{ issueId: NAME, issuedTo: NAME, items: LINES }];
    App.Issue.renderTable();
  }, 'issueTableBody', {
    'Issue.openEditModal': [NAME], 'Issue.print': [NAME], 'Issue.downloadPDF': [NAME, expect.any(HTMLElement)],
    'Issue.share': [NAME, expect.any(HTMLElement)], 'Issue.deleteSingle': [NAME]
  }],

  ['wastage', () => {
    App.State.filteredWastage = [{ wastageId: NAME, vendor: NAME, items: LINES }];
    App.Wastage.renderTable();
  }, 'wastageTableBody', { 'Wastage.openEditModal': [NAME], 'Wastage.deleteSingle': [NAME] }],

  ['roles', () => {
    App.State.globalCustomRoles = [{ roleKey: NAME, roleName: NAME, userCount: 0 }];
    App.Users.renderRolesTable();
  }, 'customRolesTableBody', { 'Users.editRole': [NAME], 'Users.deleteRole': [NAME] }],

  ['the colours of a lot, by group', () => {
    const list = document.createElement('div');
    list.id = 'colourGroups';
    list.innerHTML = App.Production._buildColorGroupHeader(NAME, NAME);
    document.body.appendChild(list);
  }, 'colourGroups', { 'Production.toggleColorGroup': [expect.any(HTMLElement), NAME] }],

  ['alerts', () => {
    const list = document.createElement('div');
    list.id = 'alertList';
    list.innerHTML = App.Notify._rowHtml({ id: NAME, message: NAME, timestamp: 0 });
    document.body.appendChild(list);
  }, 'alertList', { 'Notify.openItem': [NAME], 'Notify.remove': [NAME, expect.any(Event)] }]
];

describe('a name with quotes in it', () => {
  beforeAll(() => mountDesktop({ pages: ['users'], scripts: ['users.js', 'print.js'] }));

  beforeEach(() => {
    resetDesktop({ success: true, data: {} });
  });

  afterEach(async () => {
    await flush();
    jest.restoreAllMocks();
    document.querySelectorAll('#colourGroups, #alertList').forEach(el => el.remove());
  });

  test.each(LISTS)('%s: every button gets it, letter for letter', async (_list, draw, id, expected) => {
    draw();
    const root = document.getElementById(id);
    const buttons = [...root.querySelectorAll('*')].flatMap(el => el.getAttributeNames()
      .filter(name => /^on[a-z]+$/.test(name))
      .map(name => ({ el, name, code: el.getAttribute(name) })));

    // The browser drops a handler it cannot read.
    expect(buttons.filter(({ el, name }) => typeof el[name] !== 'function').map(b => b.code)).toEqual([]);

    // A press on a button inside a row presses the row too: each on its own.
    const got = {};
    for (const call of Object.keys(expected)) {
      const [module, fn] = call.split('.');
      const spy = jest.spyOn(App[module], fn).mockImplementation(() => {});
      const button = buttons.find(b => b.code.includes(`App.${call}(`));
      if (!button) throw new Error(`no button calls App.${call}`);
      const type = button.name.slice(2);
      button.el.dispatchEvent(new Event(type, { bubbles: false, cancelable: true }));
      got[call] = spy.mock.calls[0];
      spy.mockRestore();
    }
    expect(got).toEqual(expected);
  });
});

// These three hold the number as it is; the page's one click handler used to
// decode it, and threw on RET-5% -- the button did nothing.
describe('the number of a document, with a % in it', () => {
  const NUMBER = '100%/26 <A&B> %41';
  beforeAll(() => window.bindGlobalEvents());
  beforeEach(() => resetDesktop({ success: true, data: {} }));
  afterEach(() => jest.restoreAllMocks());

  const DOCUMENTS = [
    ['PO', () => App.PO, { poNumber: NUMBER, vendor: '5% Traders', items: LINES }, 'POs', '[data-action="po-delete"]', [NUMBER]],
    ['bill', () => App.Bill, { billNumber: NUMBER, vendor: '5% Traders', items: LINES }, 'Bills', '[data-action="bill-delete"]', ['5% Traders', NUMBER]],
    ['return', () => App.Return, { returnNumber: NUMBER, vendor: '5% Traders', items: LINES }, 'Returns', '[data-action="return-delete"]', [NUMBER]]
  ];

  test.each(DOCUMENTS)('%s: Delete gets it, letter for letter', (_what, moduleOf, record, list, selector, expected) => {
    App.State[`global${list}`] = [record];
    App.State[`filtered${list}`] = [record];
    moduleOf().renderTable();
    const spy = jest.spyOn(moduleOf(), 'delete').mockImplementation(() => {});

    document.querySelector(selector).click();

    expect(spy.mock.calls).toEqual([expected]);
  });
});

test('the company logo is only ever a picture', () => {
  App.companyLogo = 'data:image/png;base64,AA==" alt="<b>x</b>';
  const holder = document.createElement('div');
  holder.innerHTML = `<div class="print-brand-text"></div>${App.Print.brandHeaderHtml('#000')}`;
  document.body.appendChild(holder);
  App.Print.injectLogo();
  const pictures = [...holder.querySelectorAll('img')];
  expect(pictures.map(img => img.getAttribute('src'))).toEqual([App.companyLogo, App.companyLogo]);
  expect(pictures.some(img => img.hasAttribute('alt'))).toBe(false);
  App.companyLogo = null;
  holder.remove();
});
