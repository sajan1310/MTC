/**
 * A list with nothing in it has been loaded.
 *
 * The desktop's pages read each other's lists, and "already loaded?" was
 * asked of the list's length. Loading the purchase orders asks for the
 * vendors, and loading the vendors asks for the purchase orders and the
 * returns, so in a company without a single PO, or a single return, each
 * went on asking the other. The answers come from the read cache by then, so
 * nothing ever paused the loop: the page locked up and its memory grew by
 * gigabytes, on every page that needs one of these lists.
 */

'use strict';

const { mountDesktop, resetDesktop, flush } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

// More than any page needs, and few enough to stop at when there is no end.
const LIMIT = 60;

const LISTS = {
  getPOData: { poNumber: '1001', vendor: 'Acme', poDate: '20/12/2026', items: [] },
  getBillData: { billNumber: 'V-7', vendor: 'Acme', billDate: '20/12/2026', items: [] },
  getReturnData: { returnNumber: 'RET-1', vendor: 'Acme', returnDate: '20/12/2026', items: [] },
  getVendorsData: { name: 'Acme' }
};

let asked;

/** Every list is empty but `filled`, and the server stops answering at LIMIT. */
function serve(filled = [], { refuse = [] } = {}) {
  asked = [];
  Api.call = jest.fn(method => {
    asked.push(method);
    if (asked.length > LIMIT) return new Promise(() => {});
    if (refuse.includes(method)) return Promise.resolve({ success: false, message: 'No access.' });
    return Promise.resolve({ success: true, data: filled.includes(method) ? [LISTS[method]] : [] });
  });
}

/** Whether `work` came to an end, or was still asking when it was cut off. */
async function ends(work) {
  let done = false;
  work.then(() => { done = true; });
  for (let i = 0; i < 20 && !done && asked.length <= LIMIT; i += 1) await flush();
  return done && asked.length <= LIMIT;
}

const PAGES = [
  ['Vendors', () => App.Vendor.loadData()],
  ['Purchase Orders', () => App.PO.loadData()],
  ['Bills', () => App.Bill.loadData()],
  ['Returns', () => App.Return.enterTab()],
  ['Items', () => App.Item.loadData()],
  ['Production', () => App.Production.loadData()],
  ['Dispatch', () => App.Dispatch.enterTab()]
];

// A page just opened, that has read nothing yet.
function freshPage() {
  resetDesktop({ success: true, message: 'Saved.', data: {} });
  ['globalItems', 'globalVendors', 'globalClients', 'globalBOMs', 'globalProcesses', 'globalStock', 'globalReadyToDispatch']
    .forEach(list => { App.State[list] = []; });
}

beforeAll(mountDesktop);
beforeEach(freshPage);

// A loop that has no end is cut off here, before the next test has a server
// that answers again.
afterEach(async () => {
  Api.call = () => new Promise(() => {});
  await new Promise(resolve => { setTimeout(resolve, 0); });
});

describe.each(PAGES)('%s opens', (_page, open) => {
  test('in a company with nothing on file', async () => {
    serve();
    expect(await ends(open())).toBe(true);
  });

  test('with purchase orders but no returns', async () => {
    serve(['getPOData', 'getBillData', 'getVendorsData']);
    expect(await ends(open())).toBe(true);
  });

  test('with returns but no purchase orders', async () => {
    serve(['getReturnData', 'getBillData', 'getVendorsData']);
    expect(await ends(open())).toBe(true);
  });

  test('when one of the lists is refused', async () => {
    for (const list of Object.keys(LISTS)) {
      freshPage();
      serve([], { refuse: [list] });
      expect([list, await ends(open())]).toEqual([list, true]);
    }
  });
});

describe.each([
  ['PO', 'getPOData'], ['Bill', 'getBillData'], ['Return', 'getReturnData'], ['Vendor', 'getVendorsData']
])('the %s list', (module, method) => {
  const times = () => asked.filter(m => m === method).length;
  const read = async how => {
    expect(await ends(App[module][how]())).toBe(true);
    return times();
  };

  test('is read once by those who only look something up in it, empty or not', async () => {
    serve();
    const first = await read('ensureLoaded');
    expect(await read('ensureLoaded')).toBe(first);
  });

  test('is read again by its own page', async () => {
    serve();
    const first = await read('ensureLoaded');
    expect(await read('loadData')).toBeGreaterThan(first);
  });

  test('is asked for again after it could not be read', async () => {
    serve([], { refuse: [method] });
    await read('ensureLoaded');
    serve([method]);
    expect(await read('ensureLoaded')).toBeGreaterThan(0);
  });
});
