/**
 * Api.mutate's per-action mutation id, and the request timeout
 * (DATA-003, REL-001).
 *
 * `mutate()` used to call `_newMutationId()` on every invocation, so the
 * server-side idempotency table could never match for ordinary desktop use --
 * it was pure write amplification, and double-submit protection rested
 * entirely on client-side button disabling, which a second tab, an Enter-key
 * repeat or a user-initiated retry all defeat.
 *
 * An id is now derived per USER ACTION (method + args) and held until the
 * server has answered, so one intended action that becomes two requests
 * carries one id and the server executes it once.
 *
 * Separately, `fetch()` has no default timeout, so a stalled request never
 * settled and the caller's spinner spun forever with no recovery but a page
 * reload.
 */

'use strict';

const fs = require('fs');
const path = require('path');

function loadApi() {
  const src = [
    fs.readFileSync(path.join(__dirname, '..', 'api.js'), 'utf8'),
    'global.Api = Api;',
  ].join('\n');
  // eslint-disable-next-line no-eval
  eval(src);
}

/** Capture the X-Mutation-Id of every request a test makes. */
function stubFetch(responder) {
  const seen = [];
  global.fetch = jest.fn((url, opts) => {
    seen.push({
      url,
      mutationId: opts.headers['X-Mutation-Id'],
      body: JSON.parse(opts.body),
      signal: opts.signal,
    });
    return responder
      ? responder(url, opts, seen.length)
      : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: null, message: '' }) });
  });
  return seen;
}

beforeEach(() => {
  jest.useRealTimers();
  document.body.innerHTML = '<meta name="csrf-token" content="tok">';
  loadApi();
});

afterEach(() => {
  delete global.fetch;
});

describe('DATA-003: one mutation id per user action', () => {
  test('the same save fired twice in quick succession reuses one id', async () => {
    const seen = stubFetch();
    const payload = { billNumber: 'B-1', vendor: 'Sharma' };

    await Api.mutate('saveBill', payload);
    await Api.mutate('saveBill', payload);

    expect(seen).toHaveLength(2);
    expect(seen[0].mutationId).toBe(seen[1].mutationId);
  });

  test('a double-click that fires both calls before either resolves shares an id', async () => {
    // The realistic shape of a double submit: the second click lands while
    // the first request is still in flight.
    let resolvers = [];
    const seen = stubFetch(() => new Promise(res => resolvers.push(res)));

    const first = Api.mutate('saveDispatch', { lines: [1] });
    const second = Api.mutate('saveDispatch', { lines: [1] });

    expect(seen).toHaveLength(2);
    expect(seen[0].mutationId).toBe(seen[1].mutationId);

    resolvers.forEach(r => r({ ok: true, status: 200, json: async () => ({ success: true }) }));
    await Promise.all([first, second]);
  });

  test('different arguments get different ids', async () => {
    const seen = stubFetch();
    await Api.mutate('saveBill', { billNumber: 'B-1' });
    await Api.mutate('saveBill', { billNumber: 'B-2' });
    expect(seen[0].mutationId).not.toBe(seen[1].mutationId);
  });

  test('different methods get different ids', async () => {
    const seen = stubFetch();
    await Api.mutate('saveBill', { x: 1 });
    await Api.mutate('saveUnit', { x: 1 });
    expect(seen[0].mutationId).not.toBe(seen[1].mutationId);
  });

  test('every id is a well-formed UUID', async () => {
    // rpc.py rejects anything else with a 400 before doing any work.
    const seen = stubFetch();
    await Api.mutate('saveBill', { billNumber: 'B-1' });
    expect(seen[0].mutationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  });

  test('an HTTP error keeps the id, so a retry reaches the stored envelope', async () => {
    // The server WAS reached, so it may have executed. Retrying with the same
    // id is what lets rpc.py replay the stored result instead of re-running.
    let attempt = 0;
    const seen = stubFetch(() => {
      attempt += 1;
      return attempt === 1
        ? Promise.resolve({ ok: false, status: 500, json: async () => ({ message: 'boom' }) })
        : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
    });

    await expect(Api.mutate('saveBill', { billNumber: 'B-8' })).rejects.toThrow();
    await Api.mutate('saveBill', { billNumber: 'B-8' });

    expect(seen[0].mutationId).toBe(seen[1].mutationId);
  });

  test('mutateWithId still honours an explicitly supplied id', async () => {
    // The mobile offline outbox depends on this: it must replay a queued
    // action under the exact id its original attempt used.
    const seen = stubFetch();
    await Api.mutateWithId('saveBill', '11111111-2222-4333-8444-555555555555', { x: 1 });
    expect(seen[0].mutationId).toBe('11111111-2222-4333-8444-555555555555');
  });

  test('read calls carry no mutation id at all', async () => {
    const seen = stubFetch();
    await Api.call('getStockData');
    expect(seen[0].mutationId).toBeUndefined();
  });
});

/**
 * A server that keeps its side of it, as app/erp/mutations.py does: an id
 * runs once, and a repeat gets the first answer. `ways` says how each request
 * in turn goes; what was stored is returned.
 */
function server(...ways) {
  const answers = new Map();
  const stored = [];
  global.fetch = jest.fn(async (url, opts) => {
    const way = ways.shift() || 'is answered';
    if (way === 'never arrives') throw new TypeError('Failed to fetch');
    const id = opts.headers['X-Mutation-Id'];
    const replayed = answers.has(id);
    if (!replayed) {
      if (way !== 'is refused') stored.push(JSON.parse(opts.body).args);
      answers.set(id, way === 'is refused' ? { success: false, message: 'No stock.' } : { success: true, message: 'Saved.' });
    }
    if (way === 'loses its answer') throw new TypeError('Failed to fetch');
    if (way === 'times out') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (way === 'ends in a gateway error') return { ok: false, status: 504, json: async () => { throw new SyntaxError('<html>'); } };
    const headers = { get: name => (name === 'X-Mutation-Replayed' && replayed ? '1' : null) };
    const cut = way === 'is cut off halfway';
    return { ok: true, status: 200, headers, json: async () => { if (cut) throw new TypeError('network error'); return { ...answers.get(id) }; } };
  });
  return stored;
}

const PAYMENT = { contractorName: 'Ravi', amount: 5000 };
const NOT_TWICE = /It had already gone through the first time and was not done twice\./;

describe.each([
  ['desktop', (...call) => Api.mutate(...call)],
  ['phone', (method, ...args) => Api.mutateWithId(method, Api.actionId(method, ...args), ...args)]
])('a save nobody answered, on the %s', (shell, send) => {
  afterEach(() => jest.restoreAllMocks());
  const later = ms => { const now = Date.now() + ms; jest.spyOn(Date, 'now').mockReturnValue(now); };

  test.each(['loses its answer', 'times out', 'ends in a gateway error', 'is cut off halfway'])(
    'a payment that %s is stored once, however much later it is pressed again', async way => {
      const stored = server(way);
      await expect(send('recordContractorPayment', PAYMENT)).rejects.toThrow(/Try again without changing anything/);
      await send('saveItem', { name: 'Rim' });
      later(3 * 3600 * 1000);
      const res = await send('recordContractorPayment', PAYMENT);
      expect(res.message).toMatch(NOT_TWICE);
      expect(stored).toEqual([[PAYMENT], [{ name: 'Rim' }]]);
    });

  test('a payment that never reached the server is stored by the second press', async () => {
    const stored = server('never arrives');
    await expect(send('recordContractorPayment', PAYMENT)).rejects.toThrow(/Try again without changing anything/);
    expect((await send('recordContractorPayment', PAYMENT)).message).toBe('Saved.');
    expect(stored).toEqual([[PAYMENT]]);
  });

  test('once told that it had gone through, a third press means a second payment', async () => {
    const stored = server('loses its answer');
    await expect(send('recordContractorPayment', PAYMENT)).rejects.toThrow();
    await send('recordContractorPayment', PAYMENT);
    await send('recordContractorPayment', PAYMENT);
    expect(stored).toHaveLength(2);
  });

  test('a refused save is tried afresh, not given the old refusal back', async () => {
    const stored = server('is refused');
    expect((await send('saveDispatch', { qty: 5 })).success).toBe(false);
    expect((await send('saveDispatch', { qty: 5 })).success).toBe(true);
    expect(stored).toHaveLength(1);
  });

  test.each(['is answered', 'loses its answer'])('a quantity set to 6, to 5 and to 6 again is three saves, when the first one %s', async way => {
    const stored = server(way);
    for (const qty of [6, 5, 6]) await send('saveDispatchPlanLine', { lineId: 1, qty }).catch(() => {});
    expect(stored.map(([line]) => line.qty)).toEqual([6, 5, 6]);
  });

  test('a new line of the plan is added once, whatever was saved before it is tried again', async () => {
    const stored = server('loses its answer');
    await expect(send('saveDispatchPlanLine', { qty: 6 })).rejects.toThrow();
    await send('saveDispatchPlanLine', { lineId: 1, qty: 2 });
    await send('saveDispatchPlanLine', { qty: 6 });
    expect(stored).toEqual([[{ qty: 6 }], [{ lineId: 1, qty: 2 }]]);
  });

  test('a PO closed, reopened and closed again ends closed, also when the first answer got lost', async () => {
    const stored = server('loses its answer');
    await expect(send('closePO', '1029', 'Completed')).rejects.toThrow();
    await send('reopenPO', '1029');
    await send('closePO', '1029', 'Completed');
    expect(stored).toEqual([['1029', 'Completed'], ['1029'], ['1029', 'Completed']]);
  });

  test('a delete whose answer got lost is not reported as "not found" by the second press', async () => {
    const stored = server('loses its answer');
    await expect(send('deleteVendor', 'Acme')).rejects.toThrow();
    expect((await send('deleteVendor', 'Acme')).success).toBe(true);
    expect(stored).toHaveLength(1);
  });
});

describe('the same thing entered twice', () => {
  test('on the desktop within ten seconds it is an Enter-key repeat, and says so', async () => {
    const stored = server();
    await Api.mutate('recordContractorPayment', PAYMENT);
    expect((await Api.mutate('recordContractorPayment', PAYMENT)).message).toMatch(NOT_TWICE);
    expect(stored).toHaveLength(1);
  });

  test('on the phone, where a save can wait in the outbox, it is two', async () => {
    const stored = server('never arrives');
    const waiting = Api.actionId('saveReturn', { qty: 1 });
    await expect(Api.mutateWithId('saveReturn', waiting, { qty: 1 })).rejects.toThrow();
    expect(Api.actionId('saveReturn', { qty: 1 })).toBe(waiting);
    Api.forgetAction(waiting); // the outbox has it now
    expect(Api.actionId('saveReturn', { qty: 1 })).not.toBe(waiting);
    expect(stored).toHaveLength(0);
  });
});

describe('REL-001: request timeout', () => {
  test('an abort signal is attached to every request', () => {
    const seen = stubFetch();
    Api.call('getStockData');
    expect(seen[0].signal).toBeDefined();
  });

  test('an aborted request rejects as a retryable network error', async () => {
    stubFetch(() => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    });

    // isNetworkError routes it into the offline outbox's existing retry
    // logic, unchanged -- an unresponsive server is indistinguishable from
    // an outage from here.
    await expect(Api.call('getStockData')).rejects.toMatchObject({
      isNetworkError: true,
      isTimeout: true,
    });
  });

  test('a genuine network failure is not reported as a timeout', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(Api.call('getStockData')).rejects.toMatchObject({
      isNetworkError: true,
      isTimeout: false,
    });
  });
});

describe('API-001: only successful envelopes are cached', () => {
  test('a failure envelope is not served from cache on retry', async () => {
    // Domain failures come back as HTTP 200 {success:false}, so the previous
    // unconditional cache replayed a transient error for 15s and a user
    // pressing the button again never reached the server.
    let attempt = 0;
    const seen = stubFetch(() => {
      attempt += 1;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => (attempt === 1
          ? { success: false, data: null, message: 'Temporarily locked.' }
          : { success: true, data: [1], message: '' }),
      });
    });

    const first = await Api.call('getStockData');
    expect(first.success).toBe(false);

    const second = await Api.call('getStockData');
    expect(second.success).toBe(true);
    expect(seen).toHaveLength(2);   // the retry actually reached the server
  });

  test('a successful envelope IS cached', async () => {
    const seen = stubFetch();
    await Api.call('getStockData');
    await Api.call('getStockData');
    expect(seen).toHaveLength(1);
  });
});

/**
 * The `app:mutation` event (dashboard live refresh).
 *
 * This is the dispatch half of the contract; dashboard_status.test.js owns
 * the listening half. Kept apart because the failure that made the feature
 * inert on first attempt was in the WIRING, not in either half: the event
 * fired correctly into a document that had no listener attached.
 */
describe('app:mutation event', () => {
  // Every app:mutation seen during the current test. jsdom keeps ONE
  // document per file, so the listener is torn down after each test rather
  // than left to leak into the ones after it.
  let seen;
  let handler;

  beforeEach(() => {
    seen = [];
    handler = e => seen.push(e.detail);
    document.addEventListener('app:mutation', handler);
  });

  afterEach(() => document.removeEventListener('app:mutation', handler));

  test('a successful mutate announces itself, naming the method', async () => {
    stubFetch();
    await Api.mutate('saveProduction', { qty: 1 });
    expect(seen).toEqual([{ method: 'saveProduction' }]);
  });

  test('mutateWithId announces itself too -- the outbox replay path', async () => {
    stubFetch();
    await Api.mutateWithId('saveIssue', 'fixed-id-1', { qty: 2 });
    expect(seen).toEqual([{ method: 'saveIssue' }]);
  });

  test('a FAILED mutate still announces, because the write may have landed', async () => {
    global.fetch = jest.fn(() => Promise.reject(Object.assign(
      new Error('offline'), { isNetworkError: true }
    )));
    await expect(Api.mutate('saveProduction', { qty: 1 })).rejects.toThrow();
    // Same reasoning as _invalidateCache on the error path: an unnecessary
    // refresh costs one read, a missed commit shows stale data.
    expect(seen).toEqual([{ method: 'saveProduction' }]);
  });

  test('a plain read announces nothing', async () => {
    stubFetch();
    await Api.call('getDashboardData');
    expect(seen).toEqual([]);
  });
});
