/**
 * A whole list the server says has not changed is not sent again.
 *
 * The server names the version of the data a list was read from
 * (X-Data-Version); api.js sends it back as `known` and takes `unchanged` for
 * an answer. The server's half is tests/erp/test_unchanged.py.
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** A server with one list, and the number of times it sent the whole of it. */
let store;
let asked;

function reply(json, headers = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: name => (name === 'content-type' ? 'application/json' : headers[name] || null) },
    json: async () => json,
  };
}

const AT = '2026-12-27T10:00:00.000Z';
const listReply = () => reply(
  { success: true, data: JSON.parse(JSON.stringify(store.data)) },
  { 'X-Data-Version': store.version }
);

beforeEach(() => {
  jest.useFakeTimers();
  document.head.innerHTML = '<meta name="csrf-token" content="t">';
  delete window.__erpEarlyCalls;
  eval(`${fs.readFileSync(path.join(__dirname, '..', 'api.js'), 'utf8')}\nglobal.Api = Api;`);
  store = { version: 'v1', data: [{ id: 1 }] };
  asked = [];
  global.fetch = jest.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    asked.push({ method: url.split('/').pop(), known: body.known });
    if (url.endsWith('/saveBill')) return reply({ success: true, data: null });
    if (body.known === store.version) return reply({ success: true, unchanged: true, at: AT });
    return listReply();
  });
});

afterEach(() => {
  jest.useRealTimers();
  delete global.fetch;
});

const later = () => jest.advanceTimersByTime(16_000); // past the 15 s read cache

test('the copy already here answers while nothing has changed', async () => {
  const first = await Api.call('getBillData');
  later();
  const second = await Api.call('getBillData');

  expect(asked.map(a => a.known)).toEqual([undefined, 'v1']);
  expect(second).toEqual({ success: true, data: [{ id: 1 }] });
  expect(second).toBe(first);
});

test('a change comes with the new list, and its version replaces the old', async () => {
  await Api.call('getBillData');
  later();
  store = { version: 'v2', data: [{ id: 1 }, { id: 2 }] };
  expect((await Api.call('getBillData')).data).toHaveLength(2);
  later();
  expect((await Api.call('getBillData')).data).toHaveLength(2);
  expect(asked.map(a => a.known)).toEqual([undefined, 'v1', 'v2']);
});

test('nothing is kept across a save made here', async () => {
  await Api.call('getBillData');
  await Api.mutate('saveBill', {});
  await Api.call('getBillData');
  expect(asked.map(a => a.known)).toEqual([undefined, undefined, undefined]);
});

test('an answer overtaken by a save is asked for again in full', async () => {
  await Api.call('getBillData');
  const answer = global.fetch;
  global.fetch = jest.fn(async (url, init) => {
    const res = await answer(url, init);
    Api.invalidateCache();
    global.fetch = answer;
    return res;
  });
  const res = await Api.callFresh('getBillData');
  expect(res.data).toEqual([{ id: 1 }]);
  expect(asked.map(a => a.known)).toEqual([undefined, 'v1', undefined]);
});

test('a reload the user asked for still asks the server', async () => {
  await Api.call('getBillData');
  store = { version: 'v2', data: [] };
  expect((await Api.callFresh('getBillData')).data).toEqual([]);
});

test('each question has its own copy', async () => {
  await Api.call('getBillData');
  later();
  await Api.call('getPOData');
  await Api.call('getBillData', 7);
  expect(asked.map(a => a.known)).toEqual([undefined, undefined, undefined]);
});

test('a reply without a version is not kept', async () => {
  global.fetch = jest.fn(async (url, init) => {
    asked.push({ known: JSON.parse(init.body).known });
    return reply({ success: true, data: [] });
  });
  await Api.call('getColors');
  later();
  await Api.call('getColors');
  expect(asked.map(a => a.known)).toEqual([undefined, undefined]);
});

test('a refusal is not kept either', async () => {
  global.fetch = jest.fn(async (url, init) => {
    asked.push({ known: JSON.parse(init.body).known });
    return reply({ success: false, message: 'Busy' }, { 'X-Data-Version': 'v1' });
  });
  await Api.call('getBillData');
  await Api.call('getBillData');
  expect(asked.map(a => a.known)).toEqual([undefined, undefined]);
});

test('the figures the page asked for early are kept like any others', async () => {
  window.__erpEarlyCalls = {
    getDashboardData: { at: Date.now(), response: Promise.resolve(listReply()) },
  };
  await Api.call('getDashboardData');
  later();
  await Api.call('getDashboardData');
  expect(asked.map(a => a.known)).toEqual(['v1']);
});

test('the Dashboard says it was brought up to date just now', async () => {
  store.data = { generatedAt: '2026-12-27T09:55:00.000Z', kpis: {} };
  await Api.call('getDashboardData');
  later();
  expect((await Api.call('getDashboardData')).data.generatedAt).toBe(AT);
});
