/**
 * One phone, several people. What the app keeps on it outlives a sign-out:
 * the lists it read, and the entries made without a connection. A return an
 * Admin logged offline was saved in the name of whoever signed in next, and
 * vendor rates stayed on the phone for somebody who may not see them.
 *
 * Run against the real api.js, offline-cache.js, mobile.js and mobile-sw.js.
 * The server knows one session at a time and, like the real one, takes a
 * call only with that session's own token.
 */

'use strict';

if (typeof structuredClone === 'undefined') {
  global.structuredClone = obj => JSON.parse(JSON.stringify(obj));
}

require('fake-indexeddb/auto');
const fs = require('fs');
const path = require('path');

const read = relPath => fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');

function loadAsGlobal(relPath, exportName) {
  eval(read(relPath).replace(new RegExp(`^const ${exportName} = `, 'm'), `global.${exportName} = `));
}

const ASHA = { id: 7, name: 'Asha', email: 'asha@example.com', role: 'admin', seesMoney: true, appVersion: '1' };
const BALU = { id: 12, name: 'Balu', email: 'balu@example.com', role: 'floor', seesMoney: false, appVersion: '1' };

const settle = () => new Promise(resolve => { setTimeout(resolve, 60); });

let session; // who the server has signed in
let saved;   // [method, first argument, whose name it is in]
let sayNext; // what the server answers instead, once each

beforeEach(() => {
  jest.resetModules();
  global.indexedDB = require('fake-indexeddb').indexedDB;
  saved = [];
  sayNext = [];
  global.fetch = jest.fn(async (url, opts = {}) => {
    const answer = (status, body) => ({ ok: status === 200, status, headers: { get: () => 'application/json' }, json: async () => body });
    if (sayNext.length && url.includes('/rpc/')) {
      const next = sayNext.shift();
      if (next === 'signed out') session = null;
    }
    if (!session) return answer(401, { success: false, message: 'Your session has expired.' });
    const token = `token-of-${session.id}`;
    if (url === '/api/erp/csrf-token') return answer(200, { success: true, data: { csrfToken: token, userId: String(session.id) } });
    if (opts.headers['X-CSRFToken'] !== token) return answer(400, { error: 'The CSRF tokens do not match.' });
    saved.push([url.split('/').pop(), JSON.parse(opts.body).args[0], session.name]);
    return answer(200, { success: true, message: 'Saved.' });
  });
});

afterEach(() => {
  delete global.fetch;
  delete window.MOBILE_CURRENT_USER;
});

// The app as it starts for `person`: a new page, on the same phone.
function openApp(person) {
  session = person;
  window.MOBILE_CURRENT_USER = person;
  document.head.innerHTML = `<meta name="csrf-token" content="token-of-${person.id}">`;
  document.body.innerHTML = `
    <div id="mapp-toast-stack"></div><span id="mapp-tab-more-badge" class="mb-hidden"></span>
    <div id="sync-issues-summary"></div><div id="sync-issues-list"></div>`;
  loadAsGlobal('api.js', 'Api');
  loadAsGlobal('offline-cache.js', 'OfflineCache');
  loadAsGlobal('mobile.js', 'MApp');
  OfflineCache.signedIn(person);
}

const queue = what => OfflineCache.outbox.enqueue(Api.newMutationId(), 'saveReturn', [what]);
const waiting = async () => (await OfflineCache.outbox.listPending()).map(e => e.args[0]);

// A worker the browser has just started for a sync: it has no page, no token
// and no idea who anyone is.
async function backgroundSync() {
  const listeners = {};
  const page = { OfflineCache: global.OfflineCache, Api: global.Api };
  const scope = {
    addEventListener: (name, fn) => { listeners[name] = fn; },
    clients: { matchAll: async () => [] },
    location: { origin: 'https://erp.test' }
  };
  let done;
  new Function('self', 'caches', 'importScripts', 'document', 'window', `
    ${read('offline-cache.js')}
    ${read('api.js').split('// ── Shared formatting/escaping helpers')[0]}
    ${read('mobile-sw.js')}
  `)(scope, {}, () => {}, undefined, undefined);
  listeners.sync({ tag: 'outbox-flush', waitUntil: p => { done = p; } });
  await done;
  Object.assign(global, page);
}

describe('an entry waiting on the phone', () => {
  test("goes out in its owner's name, or not at all", async () => {
    openApp(ASHA);
    await queue('return of Asha');

    openApp(BALU);
    await queue('return of Balu');
    await MApp.Outbox.flush();
    expect(saved).toEqual([['saveReturn', 'return of Balu', 'Balu']]);

    openApp(ASHA);
    expect(await waiting()).toEqual(['return of Asha']);
    await MApp.Outbox.flush();
    expect(saved[1]).toEqual(['saveReturn', 'return of Asha', 'Asha']);
    expect(await OfflineCache.outbox.listAll()).toEqual([]);
  });

  test('from the background sync as well, which gets itself a token', async () => {
    openApp(ASHA);
    await queue('return of Asha');
    openApp(BALU);
    await queue('return of Balu');

    await backgroundSync();
    expect(saved).toEqual([['saveReturn', 'return of Balu', 'Balu']]);

    session = null;
    await backgroundSync();
    session = ASHA;
    await backgroundSync();
    expect(saved[1]).toEqual(['saveReturn', 'return of Asha', 'Asha']);
  });

  test('waits, not failed, when the session ends halfway through the queue', async () => {
    openApp(ASHA);
    await queue(1);
    await queue(2);
    sayNext = ['go on', 'signed out'];
    await MApp.Outbox.flush();
    expect(saved).toHaveLength(1);
    expect((await OfflineCache.outbox.listAll()).map(e => [e.args[0], e.status])).toEqual([[2, 'pending']]);
  });

  test('is not for the next person to see, count or discard, but they are told of it', async () => {
    openApp(ASHA);
    await queue(1);
    await queue(2);
    await OfflineCache.outbox.markFailed((await OfflineCache.outbox.listAll())[0].id, 'No such vendor: Secret & Sons');
    await queue(3);
    await OfflineCache.outbox.markSaved((await OfflineCache.outbox.listAll())[2].id, 'Saved. Warning: 450 over.');

    openApp(BALU);
    await MApp.SyncIssues.load();
    await MApp.SyncIssues.updateSummary();
    await MApp.Outbox.updateBadge();
    await MApp.Outbox.showNotices();
    const told = '2 entries by Asha are on this phone, and will be sent when Asha signs in on it.';
    expect(document.getElementById('sync-issues-summary').textContent).toBe(told);
    expect(document.getElementById('sync-issues-list').textContent).toContain(told);
    expect(document.body.textContent).not.toMatch(/Secret|450/);
    expect(document.querySelectorAll('[data-discard]')).toHaveLength(0);
    expect(document.getElementById('mapp-tab-more-badge').classList.contains('mb-hidden')).toBe(true);
    expect(await OfflineCache.outbox.countPendingForMethod('saveReturn')).toBe(0);

    openApp(ASHA);
    await MApp.SyncIssues.updateSummary();
    expect(document.getElementById('sync-issues-summary').textContent).toBe('2 item(s) need attention.');
    await MApp.Outbox.showNotices();
    expect(document.body.textContent).toContain('450 over');
  });

  test('from before it carried a name belongs to who opens the app first', async () => {
    loadAsGlobal('api.js', 'Api');
    loadAsGlobal('offline-cache.js', 'OfflineCache');
    await queue('from an older version');

    openApp(ASHA);
    expect(await waiting()).toEqual(['from an older version']);
    openApp(BALU);
    expect(await waiting()).toEqual([]);
  });
});

describe('the lists kept for use without a connection', () => {
  const stock = async () => (await OfflineCache.get('getStockData'))?.response;

  test('are gone for the next person, and for the same one under other rights', async () => {
    openApp(ASHA);
    await OfflineCache.put('getStockData', { rate: 987.65 });
    expect(await stock()).toEqual({ rate: 987.65 });
    openApp({ ...ASHA, appVersion: '2' });
    expect(await stock()).toEqual({ rate: 987.65 });

    openApp({ ...ASHA, seesMoney: false });
    expect(await stock()).toBeUndefined();

    await OfflineCache.put('getStockData', { rate: 0 });
    openApp(BALU);
    expect(await stock()).toBeUndefined();
  });
});

describe('signing out', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../../templates/logout_confirm.html'), 'utf8')
    .replace(/\{#[\s\S]*?#\}/g, '');

  test('the phone sends what is waiting first', async () => {
    openApp(ASHA);
    await queue('return of Asha');
    const event = { preventDefault: jest.fn(), currentTarget: { href: '#signed-out' } };
    await MApp.Outbox.signOut(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(saved).toEqual([['saveReturn', 'return of Asha', 'Asha']]);
    expect(window.location.hash).toBe('#signed-out');
    window.location.hash = '';
  });

  test('removes the lists, keeps what could not be sent and says so', async () => {
    openApp(ASHA);
    await queue(1);
    await OfflineCache.put('getStockData', { rate: 987.65 });

    document.body.innerHTML = page.match(/<main[\s\S]*<\/main>/)[0];
    const form = document.getElementById('sign-out');
    form.submit = jest.fn();
    eval(page.match(/<script>([\s\S]*)<\/script>/)[1].replace('{{ current_user.id }}', ASHA.id));
    await settle();
    expect(document.getElementById('waiting').hidden).toBe(false);
    expect(document.getElementById('waiting').textContent).toBe(
      '1 entry has not reached the server yet. It stays on this device and can be sent when you sign in here again.');

    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(form.submit).not.toHaveBeenCalled(); // not before they are gone
    await settle();
    expect(form.submit).toHaveBeenCalledTimes(1);
    expect(await OfflineCache.get('getStockData')).toBeNull();
    expect(await waiting()).toEqual([1]);
  });
});

test("a page left open does not go on in the next person's session", async () => {
  openApp(ASHA);
  session = null;
  await expect(Api.mutate('saveReturn', 'typed by Asha')).rejects.toMatchObject({ isAuthError: true });

  openApp(ASHA);
  sayNext = ['signed out'];
  const save = Api.mutate('saveReturn', 'typed by Asha');
  await Promise.resolve();
  session = BALU; // on another tab
  await expect(save).rejects.toMatchObject({ isAuthError: true });
  expect(saved).toEqual([]);
  expect(document.querySelector('meta[name="csrf-token"]').content).toBe('token-of-7');
});
