'use strict';
// api.js -- the client-side seam ported from Apps_Script/Script_ApiCore.html's
// _apiCall. Source wrapped google.script.run in a Promise; this wraps a POST
// to /api/erp/rpc/<method> (app/erp/rpc.py) the same way, adding the two
// things Apps Script's transport handled for free: CSRF (this Flask app's
// erp_rpc_bp is not CSRF-exempt -- see app/__init__.py) and X-Mutation-Id
// (rpc.py requires one, a UUID, for any RPC method whose registry.py spec has
// mutation=True -- replays of the same id return the cached first-execution
// result instead of re-running the method).
//
// Api.call(method, ...args) is for read-only methods. Api.mutate(method, ...args)
// is for mutating ones -- callers must pick the right one; there is no way to
// ask the server which a method is without an extra round trip, and every
// ported view already knows which of its own calls are saves/deletes.
//
// Api.mutateWithId(method, mutationId, ...args) + Api.actionId(method, ...args)
// (Phase 6 Round 3) exist for the mobile offline outbox: it needs the exact
// same mutation-id on both a live attempt and any later replay of that same
// user action, so the caller has to hold it, where .mutate() keeps it inside.
//
// Phase 6 (Background Sync): this file is also loaded inside the mobile
// service worker (mobile-sw.js's importScripts) so a background sync event
// can replay the outbox without the page being open. A service worker has
// no `document` -- _csrfToken() below falls back to an explicit override
// (Api.setCsrfToken, called by the page via a postMessage the SW forwards
// to itself) instead of the meta-tag read that only works in page context.

const Api = (() => {
  let _csrfOverride = null;

  // ── Read cache (stale-while-revalidate-lite) ───────────────────────────
  // Fixes the "every tab switch re-downloads the whole table" problem
  // (App.Navigation.showTab in core.js unconditionally calls each module's
  // loadData(), and no getXData method paginates -- see PERFORMANCE_AUDIT.md
  // PERF-003). A cache hit resolves instantly with no network round trip; a
  // miss behaves exactly as before. Concurrent identical calls (two views
  // asking for the same data at once) share one in-flight request.
  //
  // Invalidation is deliberately blunt: ANY successful (or failed, in case a
  // network error masked a write that actually landed) Api.mutate() clears
  // the whole cache, rather than trying to map which of the 135 RPC methods'
  // getters a given mutation affects -- no such mapping exists, and guessing
  // wrong would show stale data after a save, which is worse than the extra
  // re-fetches a full clear costs.
  //
  // A short denylist bypasses the cache entirely for methods where a stale
  // answer would be actively wrong, not just annoying: BOM-access and
  // stock-adjustment-conflict checks must reflect the live server state at
  // the moment they're asked, and testConnection is a diagnostic that must
  // always hit the network.
  // Ceiling on any single RPC round trip (REL-001). Generous: the slowest
  // legitimate calls here are whole-table reads like getStockData, which get
  // slower as the database grows (see PERF-002), and a bulk save can take
  // seconds. This is a backstop against a request that will NEVER return, not
  // a performance budget -- set it too tight and a slow-but-working save is
  // reported as a failure the user then repeats.
  const REQUEST_TIMEOUT_MS = 45_000;

  const CACHE_TTL_MS = 15_000;
  const NO_CACHE_METHODS = new Set(['verifyBOMAccess', 'checkStockAdjustmentConflicts', 'testConnection']);
  const _cache = new Map();    // key -> {value, at}
  const _inflight = new Map(); // key -> Promise

  // ── A list that has not changed is not sent again ──────────────────────
  // The server names the version of the data a whole list was read from
  // (X-Data-Version, app/erp/unchanged.py). Asked for the list again with
  // that version, it answers `unchanged` for as long as nothing has been
  // written, and the copy kept here is the answer: the same object, as a
  // repeat within CACHE_TTL_MS already is.
  const _kept = new Map(); // key -> {version, value}

  function _keep(method, args, res, body) {
    const version = res.headers?.get?.('X-Data-Version');
    if (version && body?.success) _kept.set(_cacheKey(method, args), { version, value: body });
    return body;
  }

  // The copy an `unchanged` answer stands for, or null if it is gone: this
  // tab saved something while the answer was on its way.
  function _keptValue(method, args, answer) {
    const kept = _kept.get(_cacheKey(method, args));
    if (!kept) return null;
    // The Dashboard says when its figures were read, and that was just now.
    if (kept.value.data?.generatedAt) kept.value.data.generatedAt = answer.at;
    return kept.value;
  }

  function _cacheKey(method, args) {
    return method + '::' + JSON.stringify(args || []);
  }

  function _invalidateCache() {
    _cache.clear();
    _kept.clear();
    _inflight.clear();
    // A request the page sent early (below) is a read like any other, and
    // after a write it may be out of date.
    const early = _earlyCalls();
    if (early) Object.keys(early).forEach(method => { delete early[method]; });
  }

  // ── Requests the page sent before this file had loaded ─────────────────
  // The first screen's figures are the slowest thing a page waits for, and
  // the request for them used to go out only once the page and its scripts
  // had been read and run: about a second in on an office PC or a budget
  // phone (lab, 2026-11-14). The page now sends it itself, early -- from the
  // end of the <head> in templates/erp/index.html, straight after the top
  // bar in mobile.html -- as the same POST _request sends, and leaves it in
  // window.__erpEarlyCalls[method] = { at, response, doneAt }.
  //
  // The first Api.call for that method, with no arguments, takes it instead
  // of sending another, on the read cache's own terms: still in flight, or
  // answered within CACHE_TTL_MS. Only a plain JSON answer is used as it
  // stands. Anything else -- an expired session, an error page, no
  // connection -- is asked again through _request, which knows what to do
  // with each, so a page whose early request failed behaves exactly as one
  // that never sent it. And it is never waited for past REQUEST_TIMEOUT_MS
  // from when it was sent, the most _request itself would wait.
  //
  // Not loaded in a page (mobile-sw.js imports this file): there are none.
  function _earlyCalls() {
    return (typeof window !== 'undefined' && window.__erpEarlyCalls) || null;
  }

  function _takeEarly(method, args) {
    if (args && args.length) return null;
    const early = _earlyCalls();
    const call = early && early[method];
    if (!call || !call.response || typeof call.response.then !== 'function') return null;
    delete early[method]; // a response can be read once
    if (call.doneAt && Date.now() - call.doneAt >= CACHE_TTL_MS) return null;
    return call;
  }

  const TOO_LATE = {};

  function _fromEarly(call, method, args) {
    const askAgain = () => _request(method, args, null);
    const sentAt = Number(call.at) || Date.now();
    const left = Math.max(0, REQUEST_TIMEOUT_MS - (Date.now() - sentAt));
    let timer = null;
    const tooLate = new Promise(resolve => { timer = setTimeout(() => resolve(TOO_LATE), left); });
    return Promise.race([call.response.then(res => res, () => null), tooLate]).then(res => {
      clearTimeout(timer);
      if (res === TOO_LATE) throw _timeoutError();
      if (!res) return askAgain();
      const type = res.headers?.get?.('content-type') || '';
      if (!res.ok || !type.includes('json')) return askAgain();
      return res.json().then(body => _keep(method, args, res, body), askAgain);
    });
  }

  function _networkError(cause, mutationId) {
    const err = new Error(mutationId ? NO_ANSWER : (cause && cause.message) || 'Network request failed.');
    err.isNetworkError = true;
    err.isTimeout = false;
    return err;
  }

  function _timeoutError(mutationId) {
    const err = new Error(mutationId ? NO_ANSWER
      : `The server did not respond within ${Math.round(REQUEST_TIMEOUT_MS / 1000)}s. It may still be working — check before retrying.`
    );
    err.isNetworkError = true;
    err.isTimeout = true;
    return err;
  }

  // Let the dashboard (and any other listener) know that server state
  // has changed so it can refresh live graphs without waiting out a
  // full polling interval. Detail carries the method name in case a
  // listener wants to filter (e.g. ignore profile-only mutations).
  function _notifyMutation(method) {
    try { document.dispatchEvent(new CustomEvent('app:mutation', { detail: { method } })); }
    catch (_) { /* IE11 / jsdom: not worth failing a save over */ }
  }

  async function _cachedRequest(method, args) {
    if (NO_CACHE_METHODS.has(method)) return _request(method, args, null);

    const key = _cacheKey(method, args);
    const hit = _cache.get(key);
    if (hit && (Date.now() - hit.at) < CACHE_TTL_MS) return hit.value;

    const pending = _inflight.get(key);
    if (pending) return pending;

    const early = _takeEarly(method, args);
    const p = (early ? _fromEarly(early, method, args) : _request(method, args, null)).then(
      value => {
        // Only cache a SUCCESSFUL envelope (API-001).
        //
        // Domain failures come back as HTTP 200 with {success:false} (see
        // app/erp/rpc.py), so the previous unconditional _cache.set() stored
        // failures too. A transient error -- a lock conflict, a validation
        // race, a momentary backend fault -- was then replayed from cache for
        // the next 15 seconds, so the user pressing the button again got the
        // identical error back without a request ever reaching the server. It
        // looked like a hard failure rather than something worth retrying.
        if (value && value.success) {
          _cache.set(key, { value, at: Date.now() });
        }
        _inflight.delete(key);
        return value;
      },
      err => { _inflight.delete(key); throw err; }
    );
    _inflight.set(key, p);
    return p;
  }

  function _csrfToken() {
    if (_csrfOverride) return _csrfOverride;
    if (typeof document === 'undefined') return ''; // service worker context, no override set yet
    return document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
  }

  // ── A lapsed session, recovered in place ───────────────────────────────
  // A phone keeps this app open for days and a session lasts 24 hours, so
  // most mornings every call came back 401 "Your session has expired" -- ten
  // in a row at 09:23 on 2026-11-06 -- although the remember-me cookie would
  // have signed the user straight back in. The page's token belonged to the
  // session that had gone, and the only way out was reloading the app.
  //
  // One GET to the server starts the new session the cookie allows and
  // returns its token (app/erp/pages.py's fresh_csrf_token). The token goes
  // into the page, and the call is repeated once. Somebody who really is
  // signed out gets the same 401 as before. A call refused at 401 never ran
  // -- the session check comes first -- so repeating a save is safe, and it
  // keeps its mutation id besides.
  //
  // Calls that fail together share one refresh, and a call that was sent
  // before another's refresh landed just goes again with the new token. A
  // refresh the server refuses is not tried again for a while, so a page
  // that really is signed out does not ask on every call.
  //
  // The session may be somebody else's by now, on a phone that several people
  // sign in on. A page does not take that one over: what was typed on it
  // would be saved in the other person's name.
  const SESSION_TOKEN_URL = '/api/erp/csrf-token';
  const REFRESH_FAILURE_HOLD_MS = 10_000;
  let _refreshing = null;
  let _refreshFailedAt = 0;

  function _pageUserId() {
    if (typeof document === 'undefined') return null;
    return window.MOBILE_CURRENT_USER?.id
      || document.querySelector('meta[name="current-user-id"]')?.getAttribute('content') || null;
  }

  // Resolves { userId } of whoever is signed in, whose token is then the one
  // in use, or null.
  async function _fetchFreshToken() {
    try {
      const res = await fetch(SESSION_TOKEN_URL, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
      const type = res.headers?.get?.('content-type') || '';
      if (!res.ok || !type.includes('json')) return null;
      const body = await res.json();
      const { csrfToken: token, userId } = (body?.success && body.data) || {};
      const pageUserId = _pageUserId();
      if (!token || (pageUserId && String(pageUserId) !== String(userId))) return null;
      if (typeof document === 'undefined') {
        _csrfOverride = token;
        return { userId };
      }
      const meta = document.querySelector('meta[name="csrf-token"]');
      if (!meta) return null;
      meta.setAttribute('content', token);
      // The mobile service worker keeps its own copy for Background Sync.
      try { document.dispatchEvent(new CustomEvent('api:csrf-refreshed', { detail: { token } })); }
      catch { /* no CustomEvent: nothing is listening either */ }
      return { userId };
    } catch {
      return null;
    }
  }

  function _refreshSession() {
    // A service worker has no page to put a token into (see _csrfToken).
    if (typeof document === 'undefined') return Promise.resolve(false);
    if (_refreshing) return _refreshing;
    if (Date.now() - _refreshFailedAt < REFRESH_FAILURE_HOLD_MS) return Promise.resolve(false);
    const attempt = _fetchFreshToken().then(session => {
      if (!session) _refreshFailedAt = Date.now();
      if (_refreshing === attempt) _refreshing = null;
      return !!session;
    });
    _refreshing = attempt;
    return attempt;
  }

  async function _request(method, args, mutationId, isRetry) {
    const sentToken = _csrfToken();
    const headers = { 'Content-Type': 'application/json', 'X-CSRFToken': sentToken };
    if (mutationId) headers['X-Mutation-Id'] = mutationId;
    // Left out of the body when there is none.
    const known = mutationId ? undefined : _kept.get(_cacheKey(method, args))?.version;

    let res;
    // REL-001. fetch() has NO default timeout: a request that stalls -- a
    // half-open TCP connection after the factory WiFi drops, a captive
    // portal swallowing packets, a worker wedged mid-query -- never settles.
    // The awaiting caller's spinner then spins forever, and the user's only
    // recovery is reloading the page and losing whatever they had typed.
    //
    // An abort is reported as a network error, deliberately: it is
    // indistinguishable from an outage from the client's point of view, and
    // routing it down that path means the mobile offline outbox's existing
    // retry logic picks it up unchanged rather than needing a new case.
    const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      : null;
    try {
      res = await fetch(`/api/erp/rpc/${method}`, {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ args: args || [], known }),
        signal: controller ? controller.signal : undefined
      });
    } catch (networkErr) {
      // The fetch itself never completed -- DNS failure, no connection,
      // CORS, a dropped connection before any response arrived, or our own
      // abort above. This is the ONLY case that means "still offline, retry
      // later"; see isNetworkError below.
      if (networkErr && networkErr.name === 'AbortError') throw _timeoutError(mutationId);
      throw _networkError(networkErr, mutationId);
    } finally {
      if (timer) clearTimeout(timer);
    }

    // An expired session used to arrive here as a 200 (see the non-JSON
    // guard below); the server now answers /api/ with a 401 envelope
    // instead. Flagged separately from a generic HTTP error because it is
    // the one HTTP failure the user can actually fix -- callers show
    // err.message, and "signed out" is a far more useful thing to read
    // than a parse error. It still travels as an isHttpError, so the
    // mobile outbox keeps treating it exactly like a stale CSRF token:
    // marked failed and retryable from Sync Issues after signing back in.
    if (res.status === 401) {
      if (!isRetry && (_csrfToken() !== sentToken || await _refreshSession())) {
        return _request(method, args, mutationId, true);
      }
      const err = new Error('Your session has expired. Please sign in again.');
      err.isHttpError = true;
      err.isAuthError = true;
      err.status = 401;
      throw err;
    }

    if (!res.ok && res.status !== 200) {
      // The server WAS reached and responded -- a real HTTP-level failure
      // (a CSRF token that expired since this page loaded, a 500, rate
      // limiting, ...). Distinct from isNetworkError: retrying this
      // blindly forever would never succeed on its own, unlike a genuine
      // outage. Callers (the offline outbox) must mark this failed, not
      // silently requeue it -- see mobile.js's MApp.Outbox.flush().
      let message = mutationId && res.status >= 500
        ? NO_ANSWER
        : `Backend method "${method}" failed (HTTP ${res.status}).`;
      try {
        const body = await res.json();
        if (body && (body.message || body.error)) {
          message = body.message || body.error;
        }
      } catch (e) { /* non-JSON error body -- keep the generic message */ }
      const err = new Error(message);
      err.isHttpError = true;
      err.status = res.status;
      throw err;
    }

    // A 200 that is not JSON is an HTML page wearing an RPC's clothes:
    // a login or SSO page reached through a redirect fetch() followed
    // silently, a captive portal, or a proxy error page. Parsing it threw
    // `SyntaxError: Unexpected token '<', "<!DOCTYPE "...` from deep inside
    // whichever caller happened to fire first, which told the user nothing
    // about what was actually wrong. The 401 above covers this app's own
    // expired sessions; this covers everything between the browser and it.
    const contentType = res.headers?.get?.('content-type') || '';
    if (contentType && !contentType.includes('json')) {
      // Capture WHAT came back, not just that it was wrong.
      //
      // This failure is intermittent in the field and identical in every
      // module (they all come through here), so the one question that
      // matters -- which box between the browser and Flask produced this
      // page -- was the one thing the error never carried. res.redirected
      // and res.url settle it without guessing: a followed 302 to the login
      // page reports redirected:true with /login as the final URL, while a
      // proxy or captive-portal interstitial reports redirected:false at the
      // original URL. The body's first line names the rest.
      let snippet = '';
      try {
        snippet = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 300);
      } catch (e) { /* body already consumed or unreadable -- diagnostics only */ }
      const finalUrl = res.url || '';
      console.error(`[Api] ${method}: expected JSON, got "${contentType}"`, {
        status: res.status, redirected: res.redirected, finalUrl, bodyStart: snippet
      });

      const looksLikeLogin = /\/login/i.test(finalUrl) || /sign in|log in|login/i.test(snippet);
      const err = new Error(
        looksLikeLogin
          ? 'Your session has expired. Please sign in again.'
          : 'The server returned a page instead of data. Check the console for what it sent.'
      );
      err.isHttpError = true;
      err.isAuthError = true;
      err.status = res.status;
      err.responseSnippet = snippet;
      err.finalUrl = finalUrl;
      throw err;
    }

    const body = await res.json().catch(err => {
      // Cut off halfway: as good as no answer.
      throw err && err.name === 'TypeError' ? _networkError(err, mutationId) : err;
    });
    // The server ran this id before and sent what it answered then.
    if (body && res.headers?.get?.('X-Mutation-Replayed')) body.replayed = true;
    if (mutationId) return body;
    if (body?.unchanged) return _keptValue(method, args, body) || _request(method, args, null);
    return _keep(method, args, res, body);
  }

  function _newMutationId() {
    return (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
          const r = (Math.random() * 16) | 0;
          return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
        });
  }

  // ── One id per user action (DATA-003) ──────────────────────────────────
  // The server runs a mutation id once and answers every repeat of it with
  // the stored result. The same call sent again is the same action, and goes
  // out under the same id, if nothing else was sent in between and
  //
  //  - it has no answer yet: it is in flight, the connection dropped, it
  //    timed out, or a gateway answered in the server's place. It may well
  //    have gone through. The id used to be dropped here, and a payment of
  //    5,000 whose reply got lost was stored again by the second press.
  //  - or it was saved within the last 10 s: an Enter-key repeat, an
  //    impatient click.
  //
  // Once anything else has been sent it is a new action. A quantity set to 6,
  // to 5 and to 6 again is three saves; the third used to be given the first
  // one's answer, and 5 stayed. Only a call that adds a record each time
  // (ADDS_A_RECORD) keeps its id for as long as it has no answer, whatever
  // was sent since: the others do no harm twice.
  //
  // Refused, nothing was stored, so trying again is a new attempt.
  const DEDUPE_WINDOW_MS = 10_000;
  const MAX_ACTIONS = 200;
  const _actions = new Map();   // key -> { id, savedAt }, savedAt 0 until then
  let _lastKey = null;

  // Sent twice under two ids, these store two records. The rest set or remove
  // something, or are refused the second time: the name or number is taken.
  const ADDS_A_RECORD = new Set([
    'savePO', 'saveReturn', 'saveClientOrder', 'saveDispatch', 'saveDispatchPlanLine',
    'saveProduction', 'saveProductionReceipt', 'saveIssueStock', 'saveWastage',
    'saveWarehousePoolOpening', 'saveBOM', 'recordContractorPayment'
  ]);

  // An edit carries the version it was opened on, so each one is a different
  // call -- but for a line of the dispatch plan, which has none.
  function _addsARecord(method, args) {
    return ADDS_A_RECORD.has(method) && !(args[0] && args[0].lineId);
  }

  function _actionKey(method, args) {
    try {
      return method + '::' + JSON.stringify(args || []);
    } catch (e) {
      // Argument that will not serialise (a cyclic object, a DOM node). Fall
      // back to a unique key so this call simply gets its own id rather than
      // colliding with an unrelated one.
      return method + '::' + _newMutationId();
    }
  }

  function _actionId(method, args) {
    const key = _actionKey(method, args);
    const nothingSince = key === _lastKey;
    _lastKey = key;
    const hit = _actions.get(key);
    if (hit) {
      const same = hit.savedAt
        ? nothingSince && Date.now() - hit.savedAt < DEDUPE_WINDOW_MS
        : nothingSince || _addsARecord(method, args);
      if (same) return hit.id;
    }

    // This one is new, so whatever was saved before it is over. Those without
    // an answer are kept, though not without end.
    _actions.forEach((action, k) => { if (action.savedAt || k === key) _actions.delete(k); });
    if (_actions.size >= MAX_ACTIONS) _actions.delete(_actions.keys().next().value);
    const id = _newMutationId();
    _actions.set(key, { id, savedAt: 0 });
    return id;
  }

  function _forgetAction(id) {
    _actions.forEach((action, key) => { if (action.id === id) _actions.delete(key); });
  }

  const NO_ANSWER = 'No answer came back from the server. Try again without changing anything: '
    + 'if it already went through, it will not be done twice.';
  const ALREADY_DONE = 'It had already gone through the first time and was not done twice.';

  function _send(method, id, args) {
    return _request(method, args, id).then(
      res => {
        _invalidateCache();
        _notifyMutation(method);
        if (!res || !res.success) {
          _forgetAction(id);
        } else if (res.replayed) {
          // Said out loud, for somebody who did mean a second one. Sent once
          // more, it is one.
          res.message = `${res.message || ''} ${ALREADY_DONE}`.trim();
          _forgetAction(id);
        } else {
          _actions.forEach(action => { if (action.id === id) action.savedAt = Date.now(); });
        }
        return res;
      },
      err => {
        _invalidateCache();
        // Notified on failure for the same reason the cache is cleared on
        // failure: a network error may have masked a write that actually
        // landed. A refresh that turns out to have been unnecessary costs
        // one read; missing a save that did commit shows stale data.
        _notifyMutation(method);
        throw err;
      }
    );
  }

  return {
    call(method, ...args) {
      return _cachedRequest(method, args);
    },

    // Bypasses the read cache entirely. For the rare caller that must see
    // live server state even within the 15s window (most callers don't need
    // this -- the NO_CACHE_METHODS denylist above already excludes the
    // methods where that's a correctness requirement, not just a preference).
    callFresh(method, ...args) {
      return _request(method, args, null);
    },

    // Drops every cached read. Exposed mainly for tests and for callers that
    // know something changed the server didn't tell this tab about (e.g. the
    // mobile outbox reconciling after a background sync).
    invalidateCache: _invalidateCache,

    // One mutation id per USER ACTION, not per network call (DATA-003): see
    // _actionId above.
    //
    // This used to mint a fresh UUID on every invocation, which meant the
    // server-side idempotency table could never match for ordinary desktop
    // use -- it was pure write amplification, and double-submit protection
    // rested entirely on client-side button disabling (defeated by a second
    // tab, an Enter-key repeat, or a user retrying after a network stall).
    mutate(method, ...args) {
      return _send(method, _actionId(method, args), args);
    },

    // For the phone, whose saves can end up in the offline outbox: the SAME
    // mutation id has to serve the live attempt and a replay hours later, so
    // that a request which reached the server but lost its answer on the way
    // back doesn't run twice.
    //
    // actionId gives the id of an earlier press that got no answer, else a
    // new one. An answered save is over at once here, so the same thing
    // entered twice on purpose is stored twice. Once the outbox has the save,
    // forgetAction says that this action is over as well.
    actionId(method, ...args) {
      return _actionId(method, args);
    },

    forgetAction: _forgetAction,

    newMutationId: _newMutationId,

    mutateWithId(method, mutationId, ...args) {
      return _send(method, mutationId, args).then(res => { _forgetAction(mutationId); return res; });
    },

    // For the offline outbox, before it sends anything: { userId } of whoever
    // the server has signed in, whose token is then the one in use, or null
    // for nobody, for somebody else than whose page this is, and for no
    // connection. A token is only good in its own session, so what is sent
    // next is saved in that person's name or not at all.
    session: _fetchFreshToken,

    // Phase 6 (Background Sync) -- lets the service worker (which has no
    // meta-tag to read) use a CSRF token the page handed it via
    // postMessage. Page contexts never need to call this; the meta-tag
    // read in _csrfToken() already works there.
    setCsrfToken(token) {
      _csrfOverride = token || null;
    }
  };
})();

// ── Shared formatting/escaping helpers ──────────────────────────────────
// Ported from Script_Core.html -- used by every rendered view, not just
// Dashboard, so they live here alongside Api rather than in core.js.

const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch]);
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Rates, costs and money are for Admin, Super Admin and a custom role granted
// Prices & amounts. The server blanks them for everyone else
// (app/erp/services/financials.py), so what would print here is a zero, and
// "₹0.00" reads as a real figure.
function moneyIsHidden() {
  const user = window.MOBILE_CURRENT_USER;
  if (user) {
    if (typeof user.seesMoney === 'boolean') return !user.seesMoney;
    return user.role !== 'admin' && user.role !== 'super_admin';
  }
  const meta = document.querySelector('meta[name="current-user-money"]');
  return !!meta && meta.content === 'no';
}

function formatCurrency(value) {
  if (moneyIsHidden()) return '—';
  return `₹${toNumber(value).toFixed(2)}`;
}

// What one unit costs, to the four decimals a worked-out rate has: 250 a
// Gross is 1.7361 a piece. As "₹1.74" it doesn't make the amount beside it.
function formatRate(value) {
  if (moneyIsHidden()) return '—';
  const rate = Number(toNumber(value).toFixed(4));
  const inPaise = rate.toFixed(2);
  return `₹${Number(inPaise) === rate ? inPaise : rate}`;
}

// Resolves a sortable Date from a record's ISO timestamp, falling back to
// its DD/MM/YYYY display date (e.g. PO/Bill poDate/billDate fields).
function parseRecordDate(rawIso, displayDate) {
  if (rawIso) {
    const fromRaw = new Date(rawIso);
    if (!isNaN(fromRaw.getTime())) return fromRaw;
  }
  const parts = String(displayDate || '').split('/');
  if (parts.length === 3) {
    return new Date(parts.reverse().join('-'));
  }
  return new Date(NaN);
}

// Ported from Script_Production.html's App.Production.formatQty -- trims
// trailing zeros after fixing to 4 decimals. Lives here (not in a
// production.js that doesn't exist yet) since it's a pure numeric
// formatter with no Production-specific coupling; used by dashboard.js.
function formatQty(value) {
  const n = toNumber(value);
  return Number(n.toFixed(4)).toString();
}

// Mirrors config.js#PO_STATUS (server) exactly -- the one client-side copy
// of the 3 status strings module_po.js#_attachPoStatus derives from the
// Bill ledger, plus Cancelled, which only a person sets (closePO; a PO set
// by hand carries it in po.closedAs). Ported from Script_ApiCore.html,
// which both desktop and mobile shells load before their own module scripts.
const PO_STATUS = Object.freeze({
  ISSUED: 'PO Issued',
  PARTIAL: 'Partially Received',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled'
});

// What a PO's Status dropdown offers besides the status it has (closePO /
// reopenPO): Completed once part has come and the rest never will,
// Cancelled while it is not fully received, and Reopen to hand a PO set by
// hand back to its bills. Empty for a fully received PO. Both shells' PO
// lists build their dropdown from this, so they offer the same choices.
function poStatusChoices(po) {
  if (!po) return [];
  if (po.closedAs) {
    return [{ value: 'reopen', label: `Reopen (${po.statusFromBills || PO_STATUS.ISSUED})` }];
  }
  if (po.status === PO_STATUS.PARTIAL) {
    return [
      { value: PO_STATUS.COMPLETED, label: PO_STATUS.COMPLETED },
      { value: PO_STATUS.CANCELLED, label: PO_STATUS.CANCELLED }
    ];
  }
  if (po.status === PO_STATUS.ISSUED) {
    return [{ value: PO_STATUS.CANCELLED, label: PO_STATUS.CANCELLED }];
  }
  return [];
}

// Renders a PO/Bill line-item list as an HTML preview string. Handles both
// structured item objects and legacy plain-string item entries.
function formatItemsPreview(items) {
  if (!Array.isArray(items)) return '';
  return items
    .map(i =>
      typeof i === 'object' && i !== null
        ? `${escapeHtml(i.name)}${i.size ? ` [${escapeHtml(i.size)}]` : ''} (${escapeHtml(i.qty)} ${escapeHtml(i.unit || 'Pcs')})` +
          // Only a Labor Job line and one returned from the Warehouse Pool
          // have a colour.
          (i.color ? ` <span class="badge bg-info-subtle text-info-emphasis border border-info-subtle">${escapeHtml(i.color)}</span>` : '') +
          (i.sourceType === 'POOL' ? ' <span class="badge bg-secondary" title="Taken off the Warehouse Pool">Pool</span>' : '') +
          (i.addsToPool
            ? ' <span class="badge bg-success">Added to pool</span>'
            : (i.affectsStock === false ? ' <span class="badge bg-warning text-dark">Ledger only</span>' : ''))
        : escapeHtml(i)
    )
    .join('<br>');
}

function todayIso() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

// Same local-timezone field-based construction as todayIso (not
// toISOString(), which shifts to UTC and can land on the wrong day near
// midnight) -- Dispatch Plan's whole premise is "plan tomorrow", so this
// needs to be the browser's own tomorrow, not a UTC one.
function tomorrowIso() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

// Converts a record's raw ISO timestamp (preferred) or DD/MM/YYYY display
// date into the YYYY-MM-DD format <input type="date"> expects/produces.
// Is a record inside a [from, to] window? Both ends inclusive, both
// optional. dateToInputValue is the same conversion the single-date
// filters use, so a record that matched one matches this.
//
// An undated record is OUT whenever a window is set: it cannot be shown to
// fall inside one, and quietly including it would inflate every filtered
// total. With no window set, everything passes untouched.
//
// Here rather than in core.js because both shells filter by date and there
// must be one answer -- a contractor's statement printed from the gate and
// from the office cannot disagree about which rows are in the period.
function inDateRange(rawIso, display, from, to) {
  if (!from && !to) return true;
  const value = dateToInputValue(rawIso, display);
  if (!value) return false;
  if (from && value < from) return false;
  if (to && value > to) return false;
  return true;
}

function dateToInputValue(rawIso, displayDate) {
  if (rawIso) {
    const iso = String(rawIso).split('T')[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  }
  const d = String(displayDate || '');
  if (d.includes('/')) {
    const [day, month, year] = d.split('/');
    if (day && month && year?.length === 4) {
      return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return '';
}

function normalizeDateForInput(po) {
  if (!po) return '';
  return dateToInputValue(po.poDateRaw, po.poDate);
}
