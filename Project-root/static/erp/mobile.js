'use strict';
// mobile.js -- MApp, ported from Apps_Script/Mobile_Script.html.
//
// Own MApp namespace, sharing nothing with desktop's App except the
// Api.call/Api.mutate wrapper (api.js, already shared with desktop) and
// the print.html templates (App.Print.trigger's desktop implementation
// isn't reused directly -- MApp.Print below is its own small port of the
// same trigger(containerId, documentTitle) contract, since the desktop
// App.Print also tracks a companyLogo
// injectLogo() step that source's own Mobile_Script.html MApp.Print
// deliberately doesn't replicate -- ported faithfully to that narrower
// scope, not upgraded to match desktop's).
//
// Structure: MApp.Api / MApp.Toast / MApp.Util / MApp.Shell / MApp.Sheet /
// MApp.Picker are the shared engine; MApp.Home / MApp.Stock / MApp.Production /
// MApp.Dispatch / MApp.Returns / MApp.Items / MApp.PO / MApp.Bill /
// MApp.Directory / MApp.More are one module per tab/feature, each with a
// mount() called by MApp.Shell.showTab().
//
// All ten modules (Home, Stock, Production, Dispatch, Returns, Items, PO,
// Bill, Directory, More) are now shipped for real -- MApp.Shell.showTab()'s
// `mod && typeof mod.mount === 'function'` guard remains in place purely
// as a defensive mirror of desktop's `typeof App.X !== 'undefined'` guard,
// same "guard now, activate later" spirit as desktop's notPortedYet(), in
// case a module is ever pulled during a future round.
const MApp = {};

// ================================================================
// GAS API WRAPPER — source's own MApp.Api was `{ call: _apiCall }`,
// a single verb, because google.script.run needed no CSRF token or
// per-mutation idempotency key. This Flask backend's RPC bridge does
// (see api.js's own header) via Api.call (read) vs Api.mutate (write) --
// so MApp.Api exposes both, and every mutating MApp.*.save()/submit*()
// call below uses .mutate, not .call, unlike source's single _apiCall.
// ================================================================
MApp.Api = { call: Api.call, mutate: Api.mutate };

// ── OFFLINE READ CACHE (Phase 6 Round 1) ────────────────────────────
// callCached(method) is for the small, deliberately short list of
// read-only, zero-argument calls a field worker is likely to want a
// glance at even with no signal (see offline-cache.js's own header for
// why this is a plain "last known good" cache, not a true delta-sync
// system). It is NOT a replacement for MApp.Api.call -- most calls
// should still use .call directly; only Home/Stock's own load paths use
// this. A network-level failure (the fetch itself rejecting) falls back
// to the last cached response, tagged with _offlineCachedAt so the
// caller can show a staleness banner; a normal {success:false} business
// response is returned as-is and never triggers the cache fallback,
// since that's a real answer from a reachable server, not an outage.
MApp.Api.callCached = async function (method) {
  try {
    const res = await Api.call(method);
    MApp.OfflineWrites.store(method, res); // fire-and-forget
    return res;
  } catch (err) {
    const cached = await OfflineCache.get(method);
    if (cached) {
      return { ...cached.response, _offlineCachedAt: cached.cachedAt };
    }
    throw err;
  }
};

// ── Writing the offline copy, out of the way of taps ────────────────
// Storing a response blocks the main thread while IndexedDB copies it. For
// getProductionData (7.5 MB by November 2026) that was 250-410 ms on a
// budget phone (lab, 4x CPU), and it ran the moment the list arrived --
// right after the tap that opened Production -- so a search typed then
// waited for it: the phone's worst INP, 400-660 ms. Three things now:
//   - the same response is stored once. Api.call answers a repeat within
//     15 s from memory with the very object stored last time, and every
//     remount of a tab wrote all of it again;
//   - storing waits for an idle moment, newest response per method, one
//     method per moment, so two big lists never add up to one long task;
//   - offline-cache.js stores JSON text, about a third of the cost.
MApp.OfflineWrites = {
  _last: new Map(),    // method -> the response last handed over
  _pending: new Map(), // method -> the response waiting to be stored
  _scheduled: false,

  store(method, res) {
    if (this._last.get(method) === res) return;
    this._last.set(method, res);
    this._pending.set(method, res);
    this._schedule();
  },

  _schedule() {
    if (this._scheduled || this._pending.size === 0) return;
    this._scheduled = true;
    const run = () => { this._scheduled = false; this._writeOne(); };
    // The timeout bounds the wait on a page that never goes idle.
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 5000 });
    else setTimeout(run, 500);
  },

  _writeOne() {
    const next = this._pending.keys().next();
    if (next.done) return;
    const method = next.value;
    const res = this._pending.get(method);
    this._pending.delete(method);
    try { OfflineCache.put(method, res); } catch { /* best effort, as ever */ }
    this._schedule();
  }
};

// ── OFFLINE OUTBOX + REPLAY (Phase 6 Round 3) ───────────────────────
// Round 3 scoped this to exactly one mutation (adjustStockManually) --
// the one whose payload is plain strings/numbers, not a server row ID
// that could go stale by replay time. Now extended to all 5: a stale
// reference (a deleted process, a product no longer ready to dispatch)
// was never actually a correctness gap in this design -- it just
// surfaces as an ordinary {success:false} business rejection on replay,
// which the markFailed branch below already handles fine (keeps the
// entry, records the real server message, stops retrying it, and lets
// the rest of the queue continue). No mutation needed special-casing.
//
// The badge lives on the More tab (not per-mutation-type) since outbox
// entries can now come from 5 different screens -- one place to check
// "is anything unsynced" beats duplicating badge logic 4-5 times.
MApp.Outbox = {
  _flushing: false,

  async flush() {
    if (this._flushing) return;
    this._flushing = true;
    // Entries the server answered this pass, either way. Only those change
    // anything on screen.
    let settled = 0;

    try {
      const pending = await OfflineCache.outbox.listPending();
      for (const entry of pending) {
        let res;
        try {
          res = await Api.mutateWithId(entry.method, entry.mutationId, ...entry.args);
        } catch (err) {
          if (err && err.isNetworkError) {
            // Still offline (or reconnected only briefly) -- stop here,
            // leave this and every remaining entry pending for next time.
            break;
          }
          // A real HTTP-level failure (e.g. a CSRF token that expired
          // since this was queued -- a real risk for a replay that could
          // happen hours or days later via Background Sync, not just a
          // quick reconnect). Not safe to retry blindly forever: mark it
          // failed (visible in Sync Issues, retryable there with a fresh
          // token once the page is open again) and move on to the rest
          // of the queue, same as an ordinary {success:false} below.
          await OfflineCache.outbox.markFailed(entry.id, err.message);
          settled += 1;
          continue;
        }

        if (res && res.success) {
          await OfflineCache.outbox.markDone(entry.id);
        } else {
          // A real, reachable-server rejection (e.g. a stale reference) --
          // stop retrying this one, but don't let it block the rest of
          // the queue.
          await OfflineCache.outbox.markFailed(entry.id, res && res.message);
        }
        settled += 1;
      }
    } finally {
      this._flushing = false;
      this.updateBadge();
      if (typeof MApp.SyncIssues !== 'undefined') MApp.SyncIssues.updateSummary();
      // flush() runs at every start and on every reconnect, and redrew the
      // screen each time -- an empty outbox included -- so a list could
      // jump back to its top, search gone, a moment after it was opened or
      // whenever the Wi-Fi blinked.
      if (settled > 0) this._refreshCurrentTab();
    }
  },

  async updateBadge() {
    const badge = document.getElementById('mapp-tab-more-badge');
    if (!badge) return;
    const count = await OfflineCache.outbox.countPendingAndFailed();
    if (count > 0) {
      badge.textContent = count > 9 ? '9+' : String(count);
      badge.classList.remove('mb-hidden');
    } else {
      badge.classList.add('mb-hidden');
    }
  },

  // Provisional-ID reconciliation: once a flush pass finishes, whatever
  // tab the user currently has open should stop showing its "N waiting
  // to sync" banner for anything that just replayed. Only refreshes the
  // CURRENTLY VISIBLE tab (via MApp.Shell.current, the same module-name
  // derivation MApp.Shell.showTab itself uses) -- a tab the user isn't
  // looking at will pick up the accurate count next time they visit it
  // (mount()/openLedgerSheet() re-checks), so there's no need to eagerly
  // refresh screens off-screen.
  _refreshCurrentTab() {
    MApp.Shell.refreshCurrentTab();
  },

  // ── Background Sync (Phase 6 Item 4) ──────────────────────────────
  // Everything above already works with no browser support for this --
  // the 'online' listener and the boot-time flush() call are the
  // fallback and always run first while the app is open. This is
  // strictly additive: it lets a queued mutation replay even after the
  // tab is closed, once the browser decides connectivity is back.
  _registration: null,

  async initBackgroundSync() {
    if (!('serviceWorker' in navigator)) return;
    try {
      // navigator.serviceWorker.ready resolves once a worker is ACTIVE
      // for this scope, regardless of whether this specific register()
      // call installed it (e.g. a second tab reusing an existing
      // registration) -- the right thing to wait on either way, since
      // mobile-sw.js calls skipWaiting()/clients.claim() itself.
      const registration = await navigator.serviceWorker.ready;
      this._registration = registration;
      this._sendCsrfToken(registration);
      // api.js swaps in a new token when the session lapses under an open
      // page; the worker's copy has to follow, or Background Sync replays
      // with the dead one.
      document.addEventListener('api:csrf-refreshed', () => this._sendCsrfToken(registration));
      this.requestSync();
    } catch (e) {
      // Non-fatal -- the foreground online/boot flush still works.
    }
  },

  // A service worker has no `document` to read the CSRF meta tag from
  // (see api.js's _csrfToken()) -- hand it the page's own token instead.
  // This is necessarily a point-in-time snapshot: if the page has been
  // open for over an hour (Flask-WTF's default WTF_CSRF_TIME_LIMIT),
  // this token may itself already be stale. That's fine -- a stale
  // token now surfaces as an ordinary isHttpError failure (markFailed,
  // visible in Sync Issues, retryable once the page is reloaded and a
  // fresh token is sent) instead of looping forever, which is exactly
  // the failure mode the error-classification fix above exists for.
  _sendCsrfToken(registration) {
    if (!registration.active) return;
    const meta = document.querySelector('meta[name="csrf-token"]');
    registration.active.postMessage({ type: 'csrf-token', token: meta ? meta.getAttribute('content') : '' });
  },

  // Arms a one-shot Background Sync event for the SW to pick up the
  // outbox next time the browser regains connectivity, even if this tab
  // has since closed. Best-effort and silently a no-op where
  // unsupported (Safari, Firefox as of writing) -- those browsers rely
  // entirely on the foreground 'online'/boot flush() above.
  requestSync() {
    const registration = this._registration;
    if (!registration || !('sync' in registration)) return;
    registration.sync.register('outbox-flush').catch(() => {});
  }
};

// The service worker notifies open pages after it replays the outbox in
// the background (see mobile-sw.js's 'sync' handler) so this tab's badge
// and any visible list reflect it immediately instead of only on next
// visit/reload.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data && event.data.type === 'outbox-flushed') {
      MApp.Outbox.updateBadge();
      if (typeof MApp.SyncIssues !== 'undefined') MApp.SyncIssues.updateSummary();
      MApp.Outbox._refreshCurrentTab();
    }
  });
}

// ================================================================
// TOAST
// ================================================================
MApp.Toast = {
  show(message, type) {
    const stack = document.getElementById('mapp-toast-stack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'mb-toast' + (type === 'error' ? ' mb-toast-error' : type === 'success' ? ' mb-toast-success' : '');
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, type === 'error' ? 4200 : 2600);
  },
  success(message) { this.show(message, 'success'); },
  error(message) { this.show(message, 'error'); },

  // A toast that waits for an answer instead of expiring. Used for the
  // "new version" prompt: an update the operator missed because it faded
  // after 2.6 seconds is an update that never happens. Returns a dismiss
  // function so the caller can take it down itself.
  action(message, label, onAct) {
    const stack = document.getElementById('mapp-toast-stack');
    if (!stack) return () => {};
    const el = document.createElement('div');
    el.className = 'mb-toast mb-toast-action';
    // The stack is pointer-events:none so toasts never block the list
    // underneath; this one has a button, so it opts back in.
    el.style.pointerEvents = 'auto';

    const text = document.createElement('span');
    text.textContent = message;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mb-toast-action-btn';
    btn.textContent = label;

    const dismiss = () => el.remove();
    btn.addEventListener('click', () => { dismiss(); if (onAct) onAct(); });
    el.appendChild(text);
    el.appendChild(btn);
    stack.appendChild(el);
    return dismiss;
  }
};

// ================================================================
// HAPTICS — best-effort tactile feedback for tab switches, pull-to-
// refresh, and sheet dismissal. navigator.vibrate is Android-only (no-op
// on iOS Safari, which has no web vibration API); every call site treats
// it as a nice-to-have, never a requirement.
// ================================================================
MApp.Haptics = {
  _supported: typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function',
  light() { if (this._supported) navigator.vibrate(8); },
  success() { if (this._supported) navigator.vibrate([12, 40, 12]); }
};

// ================================================================
// SHARED UTILITIES
// ================================================================
MApp.Util = {
  // The small copy of a photo a card shows (items_service.photo_thumbnail),
  // as App.Utils.photoThumbUrl on the desktop; the viewer opens the whole one.
  photoThumbUrl(url) {
    const s = String(url || '');
    if (!/^\/erp\/(item|pool)-photo\/\d+/.test(s)) return s;
    return `${s}${s.includes('?') ? '&' : '?'}size=thumb`;
  },

  escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  toNumber(val) {
    const n = parseFloat(val);
    return isNaN(n) ? 0 : n;
  },

  // Display casing for name-like fields (Assigned By/To, contractor/client
  // names) -- same rule as core.js's App.Utils.formatNameCase, duplicated
  // here since this page never loads core.js. Display-only.
  formatNameCase(str) {
    const s = String(str == null ? '' : str).trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
  },

  // For a date input's default value / server payload — local YYYY-MM-DD,
  // not toISOString() (which shifts to UTC and can land on the wrong day).
  // ── Stale-open guard ─────────────────────────────────────────────────
  // A form that opens, awaits its reference data, then paints, can be
  // overtaken: tap Edit on one lot, tap Edit on another before the first
  // load lands, and the first response repaints the form the second one is
  // now showing. The markup on screen is lot A's; `this.editingLot` is lot
  // B. Saving then writes A's numbers onto B, and nothing looks wrong.
  //
  // MApp.Bill solved this for itself with a private _formSeq counter. This
  // is that idiom, once, for every form that needs it:
  //
  //     const stale = MApp.Util.openGuard(this);
  //     await this._ensureRefData();
  //     if (stale()) return;
  //
  // Each owner gets its own counter, so two different sheets opening at
  // once do not cancel each other. `key` gives an owner a second counter:
  // a list refreshing in place (keepScroll below) must not cancel a form
  // opening on the same module, nor the other way round.
  openGuard(owner, key) {
    const target = owner || {};
    const seq = key || '_openSeq';
    target[seq] = (target[seq] || 0) + 1;
    const mine = target[seq];
    return () => target[seq] !== mine;
  },

  // ── Refreshing a list in place ───────────────────────────────────────
  // A change made from a list -- a lot's status, an item saved, a stock
  // count corrected, a sync finishing -- reloaded it the way the screen
  // first opens: the cards swapped for skeletons, which collapses the page
  // so the scroll lands at the top; the search emptied (on the tabs only
  // in memory, so the box still showed words over an unfiltered list); a
  // filter brought from Home dropped; "Show more" folded back; a sheet
  // opened a second time over itself. Every change sent the operator back
  // to the start of the list.
  //
  // A refresh in place keeps all of that: the list stays on screen while
  // the data comes, then is redrawn under the same search, filter and
  // pages, at the same scroll -- which this returns the function to put
  // back once the redraw is done.
  keepScroll(el) {
    const scroller = el && el.closest && (el.closest('.mb-sheet-body') || el.closest('#mapp-content'));
    if (!scroller) return () => {};
    const top = scroller.scrollTop;
    return () => { scroller.scrollTop = top; };
  },

  // A refresh in place that fails leaves the list where it is and says so:
  // the operator is still reading it, and "No connection" in its place
  // would start them over as surely as the skeleton did. A first load has
  // nothing to keep, so it gets the error state and its Retry.
  loadFailed(container, message, onRetry, keep) {
    if (keep && container && container.childElementCount > 0) {
      MApp.Toast.error("Couldn't refresh the list. It may be out of date.");
      return;
    }
    this.renderError(container, message, onRetry);
  },

  todayInputValue() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  },

  // dateRaw is an ISO timestamp string (see getProductionData/getDispatchData)
  formatDateDisplay(dateRaw) {
    if (!dateRaw) return '—';
    const d = new Date(dateRaw);
    if (isNaN(d.getTime())) return '—';
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${d.getDate()} ${months[d.getMonth()]}`;
  },

  isToday(dateRaw) {
    if (!dateRaw) return false;
    return String(dateRaw).slice(0, 10) === this.todayInputValue();
  },

  debounce(fn, wait) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), wait);
    };
  },

  // Resolves once the browser has drawn what is on the page now: the task
  // after the next animation frame. A page in the background gets no
  // frames, so it does not wait; the one-second timer covers a frame that
  // never comes for any other reason.
  afterPaint() {
    return new Promise(resolve => {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (hidden || typeof requestAnimationFrame !== 'function') {
        setTimeout(resolve, 0);
        return;
      }
      requestAnimationFrame(() => setTimeout(resolve, 0));
      setTimeout(resolve, 1000);
    });
  },

  // Renders `count` skeleton cards into a container while a load() is in flight.
  renderSkeleton(container, count) {
    if (!container) return;
    container.innerHTML = Array.from({ length: count || 3 })
      .map(() => '<div class="mb-skel mb-skel-card"></div>')
      .join('');
  },

  // icon defaults to a simple inbox glyph — good enough for every empty state
  // in this app; body copy is what actually varies per screen.
  renderEmpty(container, { title, body }) {
    if (!container) return;
    container.innerHTML = `
      <div class="mb-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l1.5-5h15L21 9"/><path d="M3 9h18v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9z"/><path d="M9 13a3 3 0 0 0 6 0"/></svg>
        <div class="mb-state-title">${this.escapeHtml(title)}</div>
        <div class="mb-state-body">${this.escapeHtml(body)}</div>
      </div>`;
  },

  // The "no connection — retry" state required for every list load failure.
  renderError(container, message, onRetry) {
    if (!container) return;
    container.innerHTML = `
      <div class="mb-state mb-state-error">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>
        <div class="mb-state-title">No connection</div>
        <div class="mb-state-body">${this.escapeHtml(message || "Couldn't reach the server. Check your connection and try again.")}</div>
        <button type="button" class="mb-state-retry">Retry</button>
      </div>`;
    const btn = container.querySelector('.mb-state-retry');
    if (btn && typeof onRetry === 'function') btn.addEventListener('click', onRetry);
  },

  // Disables/enables every input, select, textarea and button inside a
  // sheet body + swaps the footer save button's label — the "hard-disable
  // the whole form" requirement, so a fast-tapping operator can never
  // trigger a second overlapping save.
  setSheetBusy(sheetBodyId, saveBtnId, isBusy, busyLabel, idleLabel) {
    const body = document.getElementById(sheetBodyId);
    if (body) {
      body.querySelectorAll('input, select, textarea, button').forEach(el => {
        el.disabled = isBusy;
      });
    }
    const btn = document.getElementById(saveBtnId);
    if (btn) {
      btn.disabled = isBusy;
      btn.textContent = isBusy ? (busyLabel || 'Saving…') : (idleLabel || btn.dataset.idleLabel || btn.textContent);
      if (!isBusy && idleLabel) btn.dataset.idleLabel = idleLabel;
    }
  },

  statusChipClass(status) {
    switch (String(status || '').trim()) {
      case 'Pending': return 'mb-chip-pending';
      case 'In Progress': return 'mb-chip-inprogress';
      case 'Completed': return 'mb-chip-completed';
      case 'Cancelled': return 'mb-chip-cancelled';
      // PO status (module_po.js#_attachPoStatus, mirrored client-side as
      // the shared PO_STATUS constant in api.js) reuses this same chip
      // set rather than adding new colors -- blue for issued (mirrors
      // desktop's bg-primary), amber for partial (an "in-between, needs
      // attention" cue; desktop uses bg-info/cyan, but that hue has no
      // chip here yet). PO_STATUS.COMPLETED already matches the
      // 'Completed' case above, shared with Production's own status.
      case PO_STATUS.ISSUED: return 'mb-chip-inprogress';
      case PO_STATUS.PARTIAL: return 'mb-chip-pending';
      default: return '';
    }
  },

  // Mirrors App.Production.formatQty() on desktop -- round to 4dp then
  // strip trailing zeros via the Number()->toString() round-trip, so
  // quantities never show binary-float noise like "3.0000000000000004".
  formatQty(value) {
    const n = this.toNumber(value);
    return Number(n.toFixed(4)).toString();
  },

  // Mirrors formatCurrency() on desktop.
  formatCurrency(value) {
    if (!MApp.Access.seesMoney()) return '—';
    return `₹${this.toNumber(value).toFixed(2)}`;
  },

  // Phase 6 Round 1 -- the "you're looking at cached data" banner shown
  // when MApp.Api.callCached() fell back to IndexedDB. Reuses the
  // .mb-offline-banner class (already styled, previously only used for
  // the "low-stock filter active" notice). grid-column:1/-1 is a no-op
  // outside a CSS grid parent (Stock's list is plain block flow) and
  // makes it span full-width as the first item inside Home's .mb-stat-grid.
  offlineBannerHtml(cachedAtMs) {
    return `
      <div class="mb-offline-banner" style="grid-column:1 / -1;">
        <span>Showing data from ${this.relativeTime(cachedAtMs)} — you're offline</span>
      </div>`;
  },

  relativeTime(ms) {
    const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (diffSec < 60) return 'just now';
    const diffMin = Math.round(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.round(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.round(diffHr / 24)}d ago`;
  },

  // Phase 6 (provisional-ID reconciliation, lightweight version) -- "N
  // still waiting to sync" banner, shown by each of the 5 screens with a
  // queueable action when OfflineCache.outbox.countPendingForMethod(...)
  // is > 0. Reuses .mb-offline-banner's shape but overrides to the
  // enamel-blue "in progress" tone (not red) -- this isn't a problem,
  // it's a normal queued-and-will-sync state, same distinction the app
  // already draws between statusChipClass's blue "In Progress" and red
  // "Cancelled". Deliberately a count banner, not a fabricated list
  // card per queued record -- rendering a fully realistic optimistic
  // card in 5 differently-shaped lists (and reconciling each one away
  // individually once synced) is a larger, riskier undertaking than the
  // actual ask here: don't let a queued save go invisible.
  pendingSyncBannerHtml(count, singular, plural) {
    const noun = count === 1 ? singular : (plural || `${singular}s`);
    return `
      <div class="mb-offline-banner" style="background:var(--mb-enamel-blue-bg);color:var(--mb-enamel-blue-ink);grid-column:1 / -1;">
        <span>${count} ${noun} waiting to sync</span>
      </div>`;
  },

  // ── Master-data CRUD helpers (Phase 1+) ─────────────────────────────
  // Shared "fire a mutation, toast the server's message on failure" flow
  // for the growing set of master-data writes that don't need offline-
  // outbox queuing -- unlike the shop-floor actions (Log Lot, Dispatch,
  // Return, PO, Stock Adjust), these are ordinarily done with a normal
  // connection, so a network failure here is just a retryable error, not
  // something to queue for a later background sync. `args` is the
  // positional argument list Api.mutateWithId forwards as-is (most of
  // these RPCs take a single form_data object; a few, like deleteItem,
  // take multiple plain args).
  async mutateSimple(method, args, successMsg) {
    try {
      const res = await Api.mutateWithId(method, Api.newMutationId(), ...args);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not save. Please try again.');
        return res || { success: false };
      }
      if (successMsg) MApp.Toast.success(successMsg);
      return res;
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server. Please try again.');
      return { success: false, _networkError: true };
    }
  },

  // A native confirm() is a deliberately small choice here -- every other
  // destructive action in this app is a single record a user just opened
  // and is looking straight at, so a blocking browser prompt costs one
  // extra tap without needing a whole styled sheet component for it.
  confirmDelete(label) {
    return window.confirm(`Delete ${label}? This can't be undone.`);
  },

  // A photo shrunk to at most `maxDim` px on its longest side, as the JPEG
  // data: URL every photo RPC takes (saveItem caps it at 3,000,000
  // characters). Desktop: App.Utils.resizeImageFile, the same steps.
  //
  // A camera photo is 12-50 megapixels. This used to read the whole file
  // into a data: URL (several MB of text, twice over) and decode it at full
  // size on the main thread -- 48 MB for 12 MP, about 190 MB for 48 MP --
  // only to draw it at 800 px. On the inspection tablet that froze the
  // screen for seconds, and with the camera app holding memory too it could
  // run the tab out of it: the photo was lost and the page reloaded
  // (2026-11-24). Now the size is read from the file's own header, the
  // browser decodes it straight to about `maxDim` off the main thread
  // (createImageBitmap), and nothing the size of the original is kept.
  async resizeImageToBase64(file, maxDim) {
    return MApp.Util._shrinkPhoto(file, maxDim, 0.85);
  },

  // Width and height from a JPEG's frame header, read from the first
  // 256 KB without decoding anything; null when it is not a JPEG or the
  // header lies further in. A camera's EXIF orientation is not applied:
  // only which side is longer is needed, and _shrinkPhoto measures again.
  async _jpegFrameSize(file) {
    try {
      const head = new DataView(await file.slice(0, 262144).arrayBuffer());
      if (head.byteLength < 4 || head.getUint16(0) !== 0xFFD8) return null;
      const frames = [0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF];
      let i = 2;
      while (i + 9 < head.byteLength) {
        if (head.getUint8(i) !== 0xFF) return null;
        const marker = head.getUint8(i + 1);
        if (marker === 0xFF) { i += 1; continue; }
        if (frames.includes(marker)) {
          return { width: head.getUint16(i + 7), height: head.getUint16(i + 5) };
        }
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) { i += 2; continue; }
        i += 2 + head.getUint16(i + 2);
      }
    } catch { /* unreadable: decode it to find out */ }
    return null;
  },

  async _shrinkPhoto(file, maxDim, quality) {
    if (!file || (file.type && !String(file.type).startsWith('image/'))) {
      throw new Error('That file is not a readable image.');
    }
    const frame = await MApp.Util._jpegFrameSize(file);
    let source = null;
    let release = () => {};
    if (typeof createImageBitmap === 'function') {
      const options = { imageOrientation: 'from-image', resizeQuality: 'high' };
      // One side only: the browser keeps the proportions, and whichever way
      // EXIF turns the picture, the canvas below fits it exactly.
      const large = frame ? Math.max(frame.width, frame.height) > maxDim : file.size > 1048576;
      if (large) {
        if (!frame || frame.width >= frame.height) options.resizeWidth = maxDim;
        else options.resizeHeight = maxDim;
      }
      try {
        const bitmap = await createImageBitmap(file, options);
        source = bitmap;
        release = () => bitmap.close();
      } catch {
        source = null;
      }
    }
    if (!source) {
      // No createImageBitmap, or it refused the file: an <img> on the file
      // itself, still never a data: URL of the original.
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.decoding = 'async';
      try {
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = url;
        });
      } catch {
        URL.revokeObjectURL(url);
        throw new Error('That file is not a readable image.');
      }
      source = img;
      release = () => URL.revokeObjectURL(url);
    }
    try {
      const width = source.naturalWidth || source.width;
      const height = source.naturalHeight || source.height;
      if (!width || !height) throw new Error('That file is not a readable image.');
      const scale = Math.min(1, maxDim / Math.max(width, height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      // Give the canvas's memory back now rather than at the next GC.
      canvas.width = 0;
      canvas.height = 0;
      return dataUrl;
    } finally {
      release();
    }
  },

  // One photo from the camera (`camera`) or the gallery, or null. Two
  // routes because Chrome on Android 14+ offers only the gallery to a plain
  // image input; capture="environment" is what opens the camera.
  pickImageFile(camera) {
    return new Promise(resolve => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      if (camera) input.setAttribute('capture', 'environment');
      input.hidden = true;
      input.addEventListener('change', () => {
        resolve(input.files && input.files[0] ? input.files[0] : null);
        input.remove();
      });
      // Backed out of the camera or the gallery: nothing was chosen. Without
      // this the promise waited for good and the input stayed in the page.
      input.addEventListener('cancel', () => {
        resolve(null);
        input.remove();
      });
      document.body.appendChild(input);
      input.click();
    });
  }
};

// ================================================================
// FORM — renders fields from a spec, and validates them where the
// operator can see it.
//
// Validation was 23 calls to MApp.Toast.error(): a message at the bottom
// of the screen, unattached to the field that caused it, gone in 4.2
// seconds, with no way to bring it back. On a long form the offending
// field is often scrolled out of view, and nothing scrolled to it. There
// was no aria-invalid anywhere in the app, so a screen-reader user had
// nothing to navigate by at all.
//
// A field spec is:
//   { key, label, type, required, hint, placeholder, validate }
// type drives the keyboard as well as the markup -- 'tel' is the reason
// entering a vendor's phone number stops raising a full QWERTY.
//
// Usage:
//   MApp.Form.render('entity-form-body', spec, record);
//   const values = MApp.Form.read(spec);          // trimmed
//   if (!MApp.Form.validate(spec, values)) return; // paints + focuses
// ================================================================
MApp.Form = {
  // [input type, inputmode, autocomplete] per field type. The mobile
  // keyboard is chosen here rather than at 20-odd call sites.
  TYPES: {
    text: ['text', null, null],
    tel: ['tel', 'tel', 'tel'],
    email: ['email', 'email', 'email'],
    decimal: ['number', 'decimal', null],
    integer: ['number', 'numeric', null],
    date: ['date', null, null],
    password: ['password', null, 'new-password'],
    multiline: [null, null, null]
  },

  _id(spec, field) {
    return `${spec.id}-${field.key}`;
  },

  render(bodyId, spec, record) {
    const body = document.getElementById(bodyId);
    if (!body) return;
    const values = record || {};
    body.innerHTML = spec.fields.map(f => this._fieldHtml(spec, f, values[f.key])).join('');
  },

  _fieldHtml(spec, field, value) {
    const id = this._id(spec, field);
    const [type, inputmode, autocomplete] = this.TYPES[field.type] || this.TYPES.text;
    const val = MApp.Util.escapeHtml(value == null ? '' : String(value));
    const label = MApp.Util.escapeHtml(field.label || field.key);
    // aria-describedby points at BOTH the hint and the error slot; the
    // error element is empty until validate() fills it, and an empty
    // referenced node contributes nothing to the announcement.
    const described = [field.hint ? `${id}-hint` : null, `${id}-error`].filter(Boolean).join(' ');
    const attrs = [
      `id="${id}"`,
      `aria-describedby="${described}"`,
      field.required ? 'aria-required="true"' : '',
      field.placeholder ? `placeholder="${MApp.Util.escapeHtml(field.placeholder)}"` : '',
      inputmode ? `inputmode="${inputmode}"` : '',
      autocomplete ? `autocomplete="${autocomplete}"` : 'autocomplete="off"',
      field.type === 'decimal' || field.type === 'integer' ? 'step="any"' : ''
    ].filter(Boolean).join(' ');

    const control = field.type === 'multiline'
      ? `<textarea ${attrs} rows="${field.rows || 2}">${val}</textarea>`
      : `<input type="${type}" ${attrs} value="${val}">`;

    return `
      <div class="mb-field" data-field="${MApp.Util.escapeHtml(field.key)}">
        <label for="${id}">${label}${field.required ? ' <span class="mb-field-req" aria-hidden="true">*</span>' : ''}</label>
        ${control}
        ${field.hint ? `<div class="mb-field-hint" id="${id}-hint">${MApp.Util.escapeHtml(field.hint)}</div>` : ''}
        <div class="mb-field-error" id="${id}-error" hidden></div>
      </div>`;
  },

  read(spec) {
    const out = {};
    spec.fields.forEach(f => {
      const el = document.getElementById(this._id(spec, f));
      if (!el) return;
      const raw = el.value == null ? '' : String(el.value);
      out[f.key] = f.type === 'decimal' || f.type === 'integer' ? raw.trim() : raw.trim();
    });
    return out;
  },

  // Returns true when the form is valid. When it is not, every offending
  // field is marked and the FIRST one is scrolled to and focused -- the
  // half of this that a toast could never do.
  validate(spec, values) {
    this.clearErrors(spec);
    const vals = values || this.read(spec);
    const failed = [];

    spec.fields.forEach(field => {
      const value = vals[field.key];
      let message = null;

      if (field.required && !value) {
        message = `${field.label || field.key} is required.`;
      } else if (value && (field.type === 'decimal' || field.type === 'integer')) {
        const n = Number(value);
        if (!isFinite(n)) message = `${field.label} must be a number.`;
        else if (field.type === 'integer' && !Number.isInteger(n)) message = `${field.label} must be a whole number.`;
        else if (field.min != null && n < field.min) message = `${field.label} must be at least ${field.min}.`;
      } else if (value && field.type === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
        message = 'Enter a valid email address.';
      }

      if (!message && field.validate) message = field.validate(value, vals) || null;
      if (message) failed.push({ field, message });
    });

    failed.forEach(({ field, message }) => this.setError(spec, field.key, message));

    if (failed.length) {
      const first = document.getElementById(this._id(spec, failed[0].field));
      if (first) {
        // scrollIntoView before focus: focusing alone scrolls the field to
        // whichever edge it entered from, which on a phone often leaves it
        // under the sheet header.
        if (first.scrollIntoView) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
        first.focus({ preventScroll: true });
      }
      return false;
    }
    return true;
  },

  setError(spec, key, message) {
    const field = spec.fields.find(f => f.key === key);
    if (!field) return;
    const id = this._id(spec, field);
    const input = document.getElementById(id);
    const error = document.getElementById(`${id}-error`);
    if (input) input.setAttribute('aria-invalid', 'true');
    if (error) { error.textContent = message; error.hidden = false; }
    const wrap = input && input.closest('.mb-field');
    if (wrap) wrap.classList.add('mb-field-invalid');
  },

  clearErrors(spec) {
    spec.fields.forEach(f => {
      const id = this._id(spec, f);
      const input = document.getElementById(id);
      const error = document.getElementById(`${id}-error`);
      if (input) input.removeAttribute('aria-invalid');
      if (error) { error.textContent = ''; error.hidden = true; }
      const wrap = input && input.closest('.mb-field');
      if (wrap) wrap.classList.remove('mb-field-invalid');
    });
  }
};

// ================================================================
// UPDATE — offers a reload when a new version is ready, instead of
// swapping the app out from under whoever is using it.
//
// mobile-sw.js used to call skipWaiting() the moment it finished
// installing. A deploy while an operator had a half-filled Log Lot form
// open therefore replaced the cached assets underneath the running page:
// the page kept the old mobile.js in memory while the worker served new
// ones to every subsequent request, with nothing on screen to say so.
//
// Now the new worker waits. This offers the reload, and only sends
// skip-waiting when the operator accepts -- and it will not ask at all
// while a sheet is open, because a sheet is a half-entered record and a
// reload would discard it.
// ================================================================
MApp.Update = {
  RETRY_MS: 30000,
  _waiting: null,
  _dismiss: null,
  _reloading: false,

  watch(registration) {
    if (!registration) return;

    // Already waiting when this page loaded (installed during a previous
    // visit and never accepted).
    if (registration.waiting && navigator.serviceWorker.controller) {
      this._offer(registration.waiting);
    }

    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        // `controller` being present is what distinguishes an UPDATE from
        // this app's very first install -- on a first install there is
        // nothing to reload into and no interruption to warn about.
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          this._offer(installing);
        }
      });
    });
  },

  _offer(worker) {
    this._waiting = worker;
    // Never interrupt a half-entered record. Ask again once the sheet
    // stack is empty; the update keeps until then either way.
    if (MApp.Sheet._stack.length > 0) {
      setTimeout(() => { if (this._waiting) this._offer(this._waiting); }, this.RETRY_MS);
      return;
    }
    if (this._dismiss) return; // already asking

    this._dismiss = MApp.Toast.action(
      'A new version is ready.',
      'Reload',
      () => this.apply()
    );
  },

  apply() {
    this._dismiss = null;
    if (!this._waiting) return;
    this._waiting.postMessage({ type: 'skip-waiting' });
    this._waiting = null;
  },

  // The new worker taking control is the signal that the swap is done and
  // the page can safely reload into it. Guarded so the reload happens
  // once even if controllerchange fires more than once.
  initReloadOnActivate() {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (this._reloading) return;
      this._reloading = true;
      window.location.reload();
    });
  }
};

// ================================================================
// SEARCH — one keyword matcher for every list in the app.
//
// Replaces eleven hand-written onSearch() methods, each of which took the
// whole query as ONE substring and tested it against one to three
// hard-coded fields. That fails the query shape operators actually use: a
// bike is identified on the floor by size, model and colour, and those
// live in three different fields on every record here, so "26 kalpi red"
// matched nothing anywhere.
//
// The rule that fixes it is AND across tokens, OR across fields. Every
// whitespace-separated token must appear SOMEWHERE in the record; no
// single token has to be in any particular field.
//
// Usage, per module:
//   SEARCH: { fields: [{ key, weight, label, get }] }
//   this.entries  = MApp.Search.index(rows, this.SEARCH);   // once, on load
//   this.filtered = MApp.Search.run(this.entries, term);    // per query
// ================================================================
MApp.Search = {
  // ── Normalisation ──────────────────────────────────────────────────
  // NFKD + combining-mark strip so "Kalpí" and "Kalpi" are one token.
  // Punctuation becomes a SPACE rather than being deleted, so "PO-1042"
  // indexes as "po 1042" and is found by "1042", by "po 1042", and by
  // "po-1042" (which normalises to the same two tokens) alike.
  norm(value) {
    return String(value == null ? '' : value)
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  },

  tokens(query) {
    const normalised = this.norm(query);
    return normalised ? normalised.split(' ') : [];
  },

  // ── Query grammar ──────────────────────────────────────────────────
  // Parsed from the RAW query, before norm() strips the operators.
  //
  //   red kalpi        both tokens must appear, anywhere
  //   -kalpi           exclude rows containing it
  //   vendor:acme      match only within that field
  //   -vendor:acme     exclude rows whose vendor matches
  //   "26 inch"        the words, adjacent, in that order
  //
  // Before this, `-kalpi` normalised to `kalpi` and returned exactly the
  // rows the operator was trying to exclude, and `vendor:acme` became the
  // two tokens "vendor" and "acme" -- the first appearing nowhere, so the
  // whole query silently returned nothing. Both inverted or discarded
  // intent without saying so.
  parse(query, fields) {
    const out = { include: [], exclude: [], phrases: [], excludePhrases: [], scoped: [], unknownFields: [] };
    // Quoted runs stay whole; everything else splits on whitespace.
    const parts = String(query || '').match(/-?"[^"]*"|\S+/g) || [];

    for (let part of parts) {
      let negate = false;
      if (part.charAt(0) === '-' && part.length > 1) { negate = true; part = part.slice(1); }

      // "quoted phrase"
      if (part.charAt(0) === '"') {
        const phrase = this.norm(part.replace(/"/g, ''));
        if (phrase) (negate ? out.excludePhrases : out.phrases).push(phrase);
        continue;
      }

      // field:value -- the field name is matched against the spec's own
      // keys and labels, so both `vendor:` and `assignedto:` work.
      const scoped = part.match(/^([A-Za-z][A-Za-z0-9_]*):(.+)$/);
      if (scoped) {
        const key = this._resolveField(scoped[1], fields);
        const valueTokens = this.tokens(scoped[2]);
        if (key) {
          valueTokens.forEach(token => out.scoped.push({ key, token, negate }));
          continue;
        }
        // Unknown field: search the VALUE as ordinary text rather than
        // returning nothing, and record the name so the UI can say the
        // qualifier was ignored instead of leaving a silent empty list.
        out.unknownFields.push(scoped[1]);
        valueTokens.forEach(t => (negate ? out.exclude : out.include).push(t));
        continue;
      }

      this.tokens(part).forEach(t => (negate ? out.exclude : out.include).push(t));
    }
    return out;
  },

  _resolveField(name, fields) {
    const wanted = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const match = (fields || []).find(f =>
      String(f.key || '').toLowerCase().replace(/[^a-z0-9]/g, '') === wanted ||
      String(f.label || '').toLowerCase().replace(/[^a-z0-9]/g, '') === wanted);
    return match ? match.key : null;
  },

  // ── Indexing ───────────────────────────────────────────────────────
  _fieldText(row, field) {
    const raw = field.get ? field.get(row) : row[field.key];
    return this.norm(Array.isArray(raw) ? raw.join(' ') : raw);
  },

  // Precomputes each row's haystacks ONCE per data load. The old code
  // called .toLowerCase() on every field of every row on every keystroke.
  // _words is the de-duplicated word list, used only by the fuzzy pass.
  index(rows, spec) {
    const fields = (spec && spec.fields) || [];
    return (rows || []).map(row => {
      const fieldHays = fields.map(f => this._fieldText(row, f));
      const hay = fieldHays.join(' ');
      return { row, fields, _fieldHays: fieldHays, _hay: hay, _words: hay ? [...new Set(hay.split(' '))] : [] };
    });
  },

  // ── Token matching ─────────────────────────────────────────────────
  // Substring, EXCEPT for tokens of three characters or fewer, which must
  // sit at a word start. "rim" matching "trimming" is noise on a parts
  // list; requiring a word start kills it while still letting "kal" find
  // "kalpi" and "rim" find "Rim 26". Longer tokens keep plain substring
  // matching, because a document number like "1042" inside "lot1042" has
  // no word boundary to sit at and must stay findable.
  _hit(hay, token) {
    if (!hay) return false;
    if (token.length > 3) return hay.indexOf(token) !== -1;
    return hay === token || hay.startsWith(token + '') && hay.charAt(token.length) === ' '
      ? true
      : this._pattern('(^| )' + token).test(hay);
  },

  // ── Fuzzy fallback ─────────────────────────────────────────────────
  // Edit distance is allowed only in proportion to token length, and
  // never at all below four characters: "red" and "rod" are two colours,
  // and guessing between them on a shop floor is worse than finding
  // nothing. Three characters of slack on a long word is safe; one
  // character on a short one is not.
  _maxEdits(token) {
    if (token.length <= 3) return 0;
    if (token.length <= 6) return 1;
    return 2;
  },

  // Bounded Levenshtein: bails out as soon as the best possible result
  // exceeds `max`, so a non-match on a long word costs almost nothing.
  _editDistance(a, b, max) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const curr = [i];
      let best = i;
      for (let jj = 1; jj <= b.length; jj++) {
        const cost = a.charAt(i - 1) === b.charAt(jj - 1) ? 0 : 1;
        curr[jj] = Math.min(prev[jj] + 1, curr[jj - 1] + 1, prev[jj - 1] + cost);
        if (curr[jj] < best) best = curr[jj];
      }
      if (best > max) return max + 1;
      prev = curr;
    }
    return prev[b.length];
  },

  // `memo` (one per search) remembers each token/word verdict: records share
  // most of their words ("20", "inch", a model name), and the fuzzy pass
  // over 1,400 lots worked the same pairs out again and again -- ~130 ms of
  // a ~320 ms keystroke on a phone (2026-11-04). Same answers, once each.
  _fuzzyHit(entry, token, memo) {
    const max = this._maxEdits(token);
    if (!max) return false;
    return entry._words.some(word => {
      if (!memo) return this._editDistance(token, word, max) <= max;
      const key = token + '\u0001' + word;
      let near = memo.get(key);
      if (near === undefined) {
        near = this._editDistance(token, word, max) <= max;
        memo.set(key, near);
      }
      return near;
    });
  },

  _tokenInEntry(entry, token, fuzzy, memo) {
    if (this._hit(entry._hay, token)) return true;
    return fuzzy ? this._fuzzyHit(entry, token, memo) : false;
  },

  // A compiled pattern per source, kept: _hit and _score built a new RegExp
  // for every record and token. Neither pattern is global, so a kept one
  // carries no state from one test to the next.
  _patterns: new Map(),

  _pattern(source) {
    let re = this._patterns.get(source);
    if (!re) {
      if (this._patterns.size > 500) this._patterns.clear();
      re = new RegExp(source);
      this._patterns.set(source, re);
    }
    return re;
  },

  _scopedHay(entry, key) {
    const i = entry.fields.findIndex(f => f.key === key);
    return i === -1 ? '' : entry._fieldHays[i];
  },

  // ── Matching + ranking ─────────────────────────────────────────────
  // Returns the matching rows, best first. An empty query returns
  // everything in its original order.
  //
  // Sorting is by score only, and Array.prototype.sort is stable, so rows
  // that score EQUALLY keep their original relative order: searching a
  // vendor name leaves that vendor's bills newest-first, while searching
  // a bill number floats the exact match to the top.
  run(entries, query) {
    const list = entries || [];
    const fields = (list[0] && list[0].fields) || [];
    const parsed = this.parse(query, fields);
    const hasPositive = parsed.include.length || parsed.phrases.length || parsed.scoped.length;
    const hasNegative = parsed.exclude.length || parsed.excludePhrases.length;

    if (!hasPositive && !hasNegative) return this._decorate(list.map(e => e.row), { query: '' });

    // Exact pass first. Fuzzy only ever runs as a FALLBACK, so an
    // approximate match can never displace, dilute or outrank a real one.
    let hits = this._collect(list, parsed, false);
    let fuzzy = false;
    if (!hits.length && hasPositive) {
      const candidates = this._collect(list, parsed, true);
      if (candidates.length) { hits = candidates; fuzzy = true; }
    }

    hits.sort((a, b) => b.score - a.score);
    return this._decorate(hits.map(h => {
      Object.defineProperty(h.entry.row, '_matchedOn', {
        value: h.matchedOn, configurable: true, enumerable: false, writable: true
      });
      return h.entry.row;
    }), { query: String(query || ''), fuzzy, unknownFields: parsed.unknownFields });
  },

  _collect(list, parsed, fuzzy) {
    const hits = [];
    const memo = fuzzy ? new Map() : null;
    for (const entry of list) {
      if (parsed.exclude.some(t => this._hit(entry._hay, t))) continue;
      if (parsed.excludePhrases.some(p => entry._hay.indexOf(p) !== -1)) continue;
      if (parsed.phrases.some(p => entry._hay.indexOf(p) === -1)) continue;

      let ok = true;
      for (const s of parsed.scoped) {
        const hay = this._scopedHay(entry, s.key);
        const found = this._hit(hay, s.token) ||
          (fuzzy && this._maxEdits(s.token) > 0 &&
            hay.split(' ').some(w => this._editDistance(s.token, w, this._maxEdits(s.token)) <= this._maxEdits(s.token)));
        if (s.negate ? found : !found) { ok = false; break; }
      }
      if (!ok) continue;

      for (const token of parsed.include) {
        if (!this._tokenInEntry(entry, token, fuzzy, memo)) { ok = false; break; }
      }
      if (!ok) continue;

      hits.push(this._score(entry, parsed, fuzzy));
    }
    return hits;
  },

  _score(entry, parsed, fuzzy) {
    const wanted = parsed.include.concat(parsed.scoped.filter(s => !s.negate).map(s => s.token));
    let score = 0;
    const matchedOn = [];
    entry.fields.forEach((field, i) => {
      const hay = entry._fieldHays[i];
      if (!hay) return;
      for (const token of wanted) {
        if (!this._hit(hay, token)) continue;
        // A whole-word hit beats a mid-word one, and a field that STARTS
        // with the token beats both -- so an exact lot number outranks a
        // record that merely contains those digits somewhere.
        const wholeWord = this._pattern('(^| )' + token + '( |$)').test(hay);
        const startsWith = hay.startsWith(token);
        score += (field.weight || 1) * (startsWith ? 3 : wholeWord ? 2 : 1);
        if (field.label && matchedOn.indexOf(field.label) === -1) matchedOn.push(field.label);
      }
    });
    // Every fuzzy hit ranks below every exact one within the same result
    // set; the set is already all-fuzzy or all-exact, so this only keeps
    // scores honest for the caller.
    if (fuzzy) score = score / 2;
    return { entry, score, matchedOn };
  },

  // Diagnostics ride on the returned array, non-enumerably, so the 13
  // render call sites keep receiving a plain array of rows.
  _decorate(rows, meta) {
    Object.defineProperty(rows, '_meta', {
      value: { fuzzy: false, unknownFields: [], ...meta },
      configurable: true, enumerable: false, writable: true
    });
    return rows;
  }
};

// ================================================================
// PAGING — progressive reveal, replacing thirteen hard caps.
//
// Every list rendered `rows.slice(0, N)` with no way to see row N+1.
// Production and Dispatch cap at 50, so a lot logged three weeks ago was
// not merely hard to find, it was unreachable: no scroll, no page, no
// filter got to it. Phase 2 made the cap visible ("Showing 50 of 312");
// this makes it passable.
//
// Deliberately "show more" rather than infinite scroll: an operator on a
// factory floor with gloves scrolls past things, and an accidental fetch
// of 300 more rows on a low-end handset is a stall they cannot cancel.
// A tap is explicit, and it keeps the scroll position stable.
//
// Usage, inside a render() -- one call, plus one concatenation:
//   const page = MApp.Paging.take('production', rows, () => this.render());
//   listEl.innerHTML = page.rows.map(...).join('') + MApp.Paging.moreHtml(page);
// and MApp.Paging.reset('production') wherever the result set changes
// (a load, or a new query).
// ================================================================
MApp.Paging = {
  DEFAULT_SIZE: 50,
  _shown: {},
  _rerender: {},

  // Called on every data load and whenever the query changes, so a new
  // search starts from the first page rather than inheriting however far
  // the previous one had been expanded.
  reset(key, size) {
    this._shown[key] = size || this.DEFAULT_SIZE;
  },

  // take() also records how to re-render this list, so expanding a page
  // needs no per-screen click wiring -- one delegated listener (below)
  // serves all thirteen. Screens call exactly one Paging function.
  take(key, rows, onRender) {
    const all = rows || [];
    if (this._shown[key] == null) this.reset(key);
    if (typeof onRender === 'function') this._rerender[key] = onRender;
    const limit = this._shown[key];
    return {
      key,
      rows: all.slice(0, limit),
      total: all.length,
      shown: Math.min(limit, all.length),
      hasMore: all.length > limit,
      step: this.DEFAULT_SIZE,
      // Carried through from MApp.Search.run so the count line can say
      // when results are approximate. Undefined for lists that are not
      // search results.
      meta: all._meta
    };
  },

  // Appended to the list's own innerHTML string, so a render stays a
  // single assignment rather than an assignment plus DOM surgery.
  moreHtml(page) {
    if (!page || !page.hasMore) return '';
    const remaining = page.total - page.shown;
    const next = Math.min(remaining, page.step);
    return `
      <button type="button" class="mb-btn mb-btn-secondary mb-load-more" data-paging-key="${MApp.Util.escapeHtml(page.key)}">
        Show ${next} more <span class="mb-load-more-sub">(${remaining} not shown)</span>
      </button>`;
  },

  // One delegated listener for every list in the app. Bound at boot, so
  // it survives the innerHTML rebuilds that would drop a per-button
  // handler, and costs nothing per render.
  init() {
    document.addEventListener('click', e => {
      const btn = e.target.closest && e.target.closest('.mb-load-more');
      if (!btn) return;
      const key = btn.dataset.pagingKey;
      if (!key) return;
      this._shown[key] = (this._shown[key] || this.DEFAULT_SIZE) + this.DEFAULT_SIZE;
      const rerender = this._rerender[key];
      if (rerender) rerender();
    });
  }
};
MApp.Paging.init();

// ================================================================
// SEARCH BOX — the one search input, upgraded in place.
//
// Every .mb-search input was type="text" with an inline
// oninput="MApp.X.onSearch(this.value)". That meant: no native clear
// button (clearing a query was eleven backspaces with a gloved thumb), a
// keyboard whose return key said "return" rather than "Search", iOS
// capitalising the first letter of every query, and a full innerHTML
// rebuild plus event rebind on every keystroke -- MApp.Util.debounce()
// existed but was called from nowhere in the file.
//
// attach() owns all of that so no screen has to remember any of it.
// ================================================================
MApp.SearchBox = {
  DEBOUNCE_MS: 120,

  // ── Waiting longer where the redraw is slow ─────────────────────────
  // A list is redrawn once typing has paused for DEBOUNCE_MS. Where the
  // redraw itself takes longer than that -- fifty lot cards on a budget
  // phone or tablet: 400-550 ms (lab, 4x CPU, 2026-11-14) -- it started in
  // the gap after every letter and the next letter then waited for it to
  // finish: letters appeared in the box up to 0.7 s after they were typed.
  //
  // So the pause a box waits for is the time its own last redraw took on
  // this device, when that is longer, and never more than MAX_DEBOUNCE_MS.
  // A device that redraws inside 120 ms behaves exactly as it did.
  MAX_DEBOUNCE_MS: 350,
  _cost: {},

  waitFor(inputId) {
    const cost = Number(this._cost[inputId]) || 0;
    return Math.min(this.MAX_DEBOUNCE_MS, Math.max(this.DEBOUNCE_MS, Math.round(cost)));
  },

  _now() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
  },

  // Runs one redraw of this box's list and notes how long it took. A search
  // is timed here; a list also draws itself through this when it first
  // loads -- the same fifty cards -- so the box already knows what a redraw
  // costs on this device when the first letter is typed.
  timed(inputId, redraw) {
    const started = this._now();
    redraw();
    this._timeRedraw(inputId, started);
  },

  // To the end of the frame the redraw appears in, not only the end of the
  // handler: laying the cards out and painting them is most of the time.
  _timeRedraw(inputId, started) {
    const done = () => { this._cost[inputId] = this._now() - started; };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(done, 0));
    else done();
  },

  // Idempotent: sheets live permanently in the DOM and their open() runs
  // again on every visit, so attach() must be safe to call repeatedly.
  attach(inputId, onQuery) {
    const input = document.getElementById(inputId);
    if (!input) return null;

    const wrap = input.closest('.mb-search');
    const api = {
      input,
      value: () => input.value,
      reset: () => { input.value = ''; this._syncClear(input); this.setCount(inputId, null); },
      setCount: (shown, total) => this.setCount(inputId, shown, total)
    };

    if (input.dataset.mbSearchBound === '1') {
      // Re-attaching replaces the callback (the module object is the same,
      // but its closure may capture fresh state) without stacking listeners.
      this._handlers[inputId] = onQuery;
      return api;
    }
    input.dataset.mbSearchBound = '1';
    this._handlers[inputId] = onQuery;

    // type="search" gives the platform clear affordance where one exists;
    // enterkeyhint relabels the return key; autocapitalize/autocorrect stop
    // the OS "helping" with item codes and vendor names.
    input.setAttribute('type', 'search');
    input.setAttribute('enterkeyhint', 'search');
    input.setAttribute('autocapitalize', 'none');
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('spellcheck', 'false');
    input.removeAttribute('oninput');
    input.oninput = null;

    if (wrap) {
      wrap.classList.add('mb-search-sticky');
      if (!wrap.querySelector('.mb-search-clear')) {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'mb-search-clear';
        clear.setAttribute('aria-label', 'Clear search');
        clear.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
        clear.addEventListener('click', () => {
          input.value = '';
          this._syncClear(input);
          this._fire(inputId, '');   // immediate: clearing is not typing
          input.focus();
        });
        wrap.appendChild(clear);
      }
      if (!wrap.nextElementSibling || !wrap.nextElementSibling.classList.contains('mb-search-count')) {
        const count = document.createElement('div');
        count.className = 'mb-search-count';
        // The only way a screen-reader user learns the list changed under
        // a search that never moves focus.
        count.setAttribute('role', 'status');
        count.setAttribute('aria-live', 'polite');
        count.hidden = true;
        wrap.insertAdjacentElement('afterend', count);
      }
    }

    // What was in the box when the key was pressed, after a pause as long
    // as this box needs (waitFor).
    let pending = null;
    input.addEventListener('input', () => {
      this._syncClear(input);
      const value = input.value;
      clearTimeout(pending);
      pending = setTimeout(() => this._fire(inputId, value), this.waitFor(inputId));
    });
    // Enter should apply what is typed now, not wait out the debounce.
    input.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      this._fire(inputId, input.value);
      input.blur(); // drops the keyboard so the results are visible
    });

    this._syncClear(input);
    return api;
  },

  _handlers: {},

  _fire(inputId, value) {
    const handler = this._handlers[inputId];
    if (!handler) return;
    this.timed(inputId, () => handler(value));
  },

  _syncClear(input) {
    const wrap = input.closest('.mb-search');
    const clear = wrap && wrap.querySelector('.mb-search-clear');
    if (clear) clear.hidden = !input.value;
  },

  // "Showing 50 of 312" is also how the silent list caps finally become
  // visible: before this, thirteen screens truncated with no indication,
  // so a record past the cap simply appeared not to exist.
  setCount(inputId, shown, total, meta) {
    const input = document.getElementById(inputId);
    const wrap = input && input.closest('.mb-search');
    const el = wrap && wrap.nextElementSibling;
    if (!el || !el.classList.contains('mb-search-count')) return;

    if (shown == null) { el.hidden = true; el.textContent = ''; return; }
    const searching = !!(input.value || '').trim();

    const notes = [];
    // The safety half of fuzzy matching: approximate results must never
    // look like exact ones. Without this the operator has no way to tell
    // that what they are reading is a guess.
    if (meta && meta.fuzzy) notes.push('No exact matches — showing near matches');
    if (meta && meta.unknownFields && meta.unknownFields.length) {
      const names = meta.unknownFields.join(', ');
      notes.push(`${names} isn't a field — searched the text instead`);
    }

    let text = '';
    if (total != null && shown < total) {
      // No "refine your search" any more -- MApp.Paging puts a Show-more
      // button under the list, so the rest is reachable rather than
      // something the operator has to word a better query to see.
      text = `Showing ${shown} of ${total}`;
    } else if (searching) {
      text = shown === 1 ? '1 match' : `${shown} matches`;
    }

    if (!text && !notes.length) { el.hidden = true; el.textContent = ''; return; }
    el.textContent = notes.length ? [text, ...notes].filter(Boolean).join(' · ') : text;
    el.classList.toggle('mb-search-count-note', notes.length > 0);
    el.hidden = false;
  }
};

// ================================================================
// ACCESS — which pages this account's shell shows.
//
// A custom role grants a chosen set of pages, and a page it can't open is
// only noise: the server refuses it anyway (app/erp/rpc.py is the real gate,
// this is UX). Everything that lists destinations asks here, so the tab bar,
// the drawer, More, Home and search cannot disagree.
//
// A need is a tab id from roles_service.ASSIGNABLE_TABS ('stockTab'), or one
// of four words: 'full' (any built-in role), 'admin', 'figures' (the
// Dashboard's numbers) or 'prices' (may enter the entries that carry prices,
// see services/financials.py). Join with | where any one will do, and with +
// where all of them are needed: 'prices+dispatchTab'.
//
// With no window.MOBILE_CURRENT_USER everything is allowed: the page was not
// rendered by pages.py, and the gate above still holds.
// ================================================================
MApp.Access = {
  _user() { return window.MOBILE_CURRENT_USER || null; },

  // {tab: level} for a custom role, null for every built-in role.
  levels() {
    const user = this._user();
    return (user && user.tabLevels) || null;
  },

  isLimited() { return this.levels() !== null; },

  // Prices & amounts is a grant, not a page, so it doesn't count as one.
  hasNoPages() {
    const levels = this.levels();
    return !!levels && Object.keys(levels).filter(key => key !== 'financials').length === 0;
  },

  seesFigures() {
    const user = this._user();
    return !user || user.seesFigures !== false;
  },

  // Rates, costs and amounts. A page from before this flag existed falls
  // back to the role, which was the whole rule then.
  seesMoney() {
    const user = this._user();
    if (!user) return true;
    return typeof user.seesMoney === 'boolean' ? user.seesMoney : this._isAdmin();
  },

  entersPrices() {
    const user = this._user();
    if (!user) return true;
    return typeof user.entersPrices === 'boolean' ? user.entersPrices : this._isAdmin();
  },

  _isAdmin() {
    const user = this._user();
    return !user || user.role === 'admin' || user.role === 'super_admin';
  },

  _has(need) {
    if (need === 'figures') return this.seesFigures();
    if (need === 'admin') return this._isAdmin();
    if (need === 'prices') return this.entersPrices();
    const levels = this.levels();
    if (levels === null) return true;
    if (need === 'full') return false;
    return Object.prototype.hasOwnProperty.call(levels, need);
  },

  allows(needs) {
    return !needs || String(needs).split('|')
      .some(option => option.split('+').every(need => this._has(need)));
  },

  // Starting a job takes Editor. Viewer and Commenter can open the page but
  // the server refuses the save, so offering the job is offering a failure.
  // Jobs that carry a price go further: those also need 'prices'.
  canEdit(tab) {
    const levels = this.levels();
    return levels === null || levels[tab] === 'editor';
  },

  // Removes what this account can't use, then any More section left with
  // nothing but its heading. Run over each cloned screen, and once at boot
  // over the sheets, whose buttons are in the page from the start.
  apply(root) {
    if (!root) return;
    root.querySelectorAll('[data-needs]').forEach(el => {
      if (!this.allows(el.dataset.needs)) el.remove();
    });
    root.querySelectorAll('[data-needs-edit]').forEach(el => {
      if (!this.canEdit(el.dataset.needsEdit)) el.remove();
    });
    root.querySelectorAll('[data-dest]').forEach(el => {
      const dest = MApp.Shortcuts.destination(el.dataset.dest);
      if (dest && !this.allows(dest.needs)) el.remove();
    });
    root.querySelectorAll('.mapp-group').forEach(el => {
      if (![...el.children].some(child => child.tagName !== 'SUMMARY')) el.remove();
    });
  }
};

// ================================================================
// SHELL — tab routing. Each tab root is a <template id="tpl-*"> in
// mobile_views.html, cloned fresh into #mapp-content on every visit so a
// tab always starts from its skeleton state rather than stale DOM.
// ================================================================
MApp.Shell = {
  TABS: ['home', 'stock', 'production', 'dispatch', 'more'],
  TITLES: { home: 'Home', stock: 'Stock', production: 'Production', dispatch: 'Dispatch', more: 'More' },
  // Home and More are every account's: Home is the launcher, More holds the
  // account and sign-out.
  NEEDS: { stock: 'stockTab', production: 'productionTab', dispatch: 'dispatchTab' },
  LAST_TAB_KEY: 'maharaja-erp-mobile-last-tab',
  current: null,

  allowed(tab) {
    return this.TABS.indexOf(tab) > -1 && MApp.Access.allows(this.NEEDS[tab]);
  },

  init() {
    window.addEventListener('hashchange', () => this.handleHashChange());
    this.showTab(this.resolveInitialTab(), { replace: true });
  },

  tabFromHash() {
    const tab = String(location.hash || '').replace(/^#/, '');
    return this.allowed(tab) ? tab : null;
  },

  // Same split as the desktop shell's Navigation.resolveInitialTab: the URL
  // hash is per-browser-tab and so wins, localStorage is the origin-wide
  // fallback for a tab opened without a hash. Reading localStorage alone
  // meant two tabs open on two modules overwrote each other's "last tab",
  // and both then reloaded onto whichever was touched most recently.
  resolveInitialTab() {
    const fromHash = this.tabFromHash();
    if (fromHash) return fromHash;
    let stored = null;
    try { stored = localStorage.getItem(this.LAST_TAB_KEY); } catch (e) { /* storage inaccessible */ }
    return this.allowed(stored) ? stored : 'home';
  },

  // Written through the history API rather than by assigning location.hash
  // so it fires no hashchange and never re-enters showTab. `replace` keeps
  // the boot-time write from leaving an entry behind the user's first Back.
  syncHash(tab, replace) {
    const target = `#${tab}`;
    if (location.hash === target) return;
    try {
      history[replace ? 'replaceState' : 'pushState'](null, '', target);
    } catch (e) {
      location.hash = tab; // history API unavailable
    }
  },

  handleHashChange() {
    const tab = this.tabFromHash();
    if (!tab || tab === this.current) return;
    this.showTab(tab);
  },

  // Which tab reads as selected, and where the indicator sits.
  //
  // Split out of showTab because the bar is rebuilt whenever the operator
  // changes which tabs they want (MApp.TabBar.render), and the new buttons
  // have to be painted without navigating anywhere.
  //
  // The indicator is positioned against the tabs ACTUALLY SHOWN, not
  // against the full screen list: a hidden Stock tab must not leave a gap
  // the indicator slides into. A screen reached while its tab is hidden --
  // by hash, or from the drawer -- simply has no indicator to show, which
  // is honest.
  paintTabs(tab) {
    const shown = MApp.TabBar.visible();
    shown.forEach(t => {
      const btn = document.getElementById('mapp-tab-' + t);
      if (!btn) return;
      const active = t === tab;
      btn.classList.toggle('active', active);
      if (btn.hasAttribute('role')) btn.setAttribute('aria-selected', String(active));
    });

    const indicator = document.getElementById('mapp-tab-indicator');
    if (!indicator) return;
    const idx = shown.indexOf(tab);
    indicator.style.visibility = idx === -1 ? 'hidden' : '';
    if (idx > -1) indicator.style.transform = `translateX(${idx * 100}%)`;
  },

  showTab(tab, opts) {
    if (!this.allowed(tab)) return;
    const changed = tab !== this.current;
    // The screen the app opens on, as opposed to one switched to.
    const opening = this.current === null;
    this.current = tab;
    this.syncHash(tab, !!(opts && opts.replace));
    try { localStorage.setItem(this.LAST_TAB_KEY, tab); } catch (e) { /* storage inaccessible */ }

    const titleEl = document.getElementById('mapp-topbar-title');
    if (titleEl) titleEl.textContent = this.TITLES[tab];

    this.paintTabs(tab);

    const topbar = document.querySelector('.mapp-topbar');
    if (topbar) topbar.classList.remove('mapp-elevated');

    const content = document.getElementById('mapp-content');
    const tpl = document.getElementById('tpl-' + tab);
    if (content) {
      content.classList.remove('mapp-screen-enter');
      content.innerHTML = '';
      if (tpl) content.appendChild(tpl.content.cloneNode(true));
      MApp.Access.apply(content);
      content.scrollTop = 0;
      if (typeof MApp.PullToRefresh !== 'undefined') MApp.PullToRefresh.attach(content);
      // A screen switched to fades in. The one the app opens on appears
      // whole: a fade's first frame is drawn at opacity 0, which the
      // browser does not count as the screen appearing, so the greeting on
      // screen at about a second was counted (Largest Contentful Paint) only
      // when something repainted it, at 2.2-2.4 s (lab, phone, 2026-11-15).
      // It also spares start-up the layout the replay below forces.
      if (!opening) {
        void content.offsetWidth; // force reflow so the enter animation replays every switch
        content.classList.add('mapp-screen-enter');
      }
    }

    if (changed) MApp.Haptics.light();

    const moduleName = tab.charAt(0).toUpperCase() + tab.slice(1);
    const mod = MApp[moduleName];
    if (mod && typeof mod.mount === 'function') mod.mount();
  },

  // Re-runs the currently visible tab's own data load — shared by
  // MApp.Outbox's post-flush refresh and MApp.PullToRefresh, both of
  // which just want "whatever's on screen right now, reloaded" without
  // caring which module that happens to be. In place (MApp.Util.keepScroll):
  // fresh data, the same search, filter and scroll. A module whose tab can
  // show more than one list says which with refresh().
  refreshCurrentTab() {
    const tab = this.current;
    if (!tab) return;
    const moduleName = tab.charAt(0).toUpperCase() + tab.slice(1);
    const mod = MApp[moduleName];
    if (mod && typeof mod.refresh === 'function') return mod.refresh();
    if (mod && typeof mod.load === 'function') return mod.load({ keep: true });
    if (mod && typeof mod.mount === 'function') return mod.mount();
  }
};

// Elevates the topbar with a shadow once the current screen has scrolled
// under it — a cheap depth cue, and a hint that there's more content
// above the fold isn't the case anymore. #mapp-content itself is never
// replaced (only its innerHTML), so one listener at boot covers every tab.
document.addEventListener('DOMContentLoaded', () => {
  const content = document.getElementById('mapp-content');
  const topbar = document.querySelector('.mapp-topbar');
  if (!content || !topbar) return;
  content.addEventListener('scroll', () => {
    topbar.classList.toggle('mapp-elevated', content.scrollTop > 4);
  }, { passive: true });
});

// ================================================================
// SHEET — full-screen form overlays (Log Lot, New Dispatch, ...)
// ================================================================
MApp.Sheet = {
  // Entries are { id, onDismiss } -- onDismiss lets a sheet that owns
  // more state than its DOM (the Picker, which has a pending promise to
  // settle) be torn down correctly when something other than its own
  // close button dismisses it.
  _stack: [],
  _drag: null,
  // True only while a popstate is being handled. close() reads it to know
  // the history entry is already gone and must not be popped a second
  // time -- which matters through indirection like popstate -> onDismiss
  // -> Picker.cancel() -> Sheet.close().
  _inPopstate: false,
  // How many history entries close() has asked the browser to unwind that
  // have not come back as popstate yet. history.back() is asynchronous, so
  // without this the popstate it causes arrives AFTER the sheet is already
  // off the stack and gets read as a Back press against the sheet
  // underneath. Picking a vendor in New Bill closed the whole bill form
  // that way -- and so did every other picker opened over a form.
  _pendingBack: 0,
  DRAG_DISMISS_PX: 110,

  open(sheetId, opts) {
    const backdrop = document.getElementById('mapp-sheet-backdrop');
    const sheet = document.getElementById(sheetId);
    if (!sheet) return;
    // Already open: a list sheet re-opened to show a change made from it.
    // A second stack entry and history entry left a Back press that seemed
    // to do nothing, one per save.
    if (this.isOpen(sheetId)) return;
    if (backdrop) backdrop.classList.add('open');
    sheet.classList.add('open');
    document.body.style.overflow = 'hidden';
    // A sheet covers the tab bar, so anything that positions itself above
    // the tab bar (the multi-select action bar) must drop to the bottom
    // edge while one is open, or it floats with a strip of sheet showing
    // underneath it.
    document.body.classList.add('mb-sheet-open');
    this._stack.push({ id: sheetId, onDismiss: opts && opts.onDismiss });

    // Sheets are this app's entire secondary navigation (Log Lot, New
    // Dispatch, Log Return, ~20 of them) and none of them used to
    // participate in history. Android's hardware Back and iOS's back-swipe
    // therefore fell through to MApp.Shell's hash router, which switched
    // the tab BEHIND the open sheet -- or, on the first history entry,
    // exited the PWA. Either way a half-entered lot was gone with no
    // warning. One entry per sheet, pushed with no URL argument so the
    // hash is untouched: Back over it fires popstate (which we handle)
    // and NOT hashchange (which Shell handles), so the two routers never
    // fight over the same gesture.
    try {
      history.pushState({ mappSheet: sheetId }, '');
    } catch (e) { /* history API unavailable -- Back reverts to old behaviour */ }
  },

  // `fromHistory` is set only by the popstate handler below.
  close(sheetId, fromHistory) {
    const sheet = document.getElementById(sheetId);
    const wasTop = this._stack.length > 0 && this._stack[this._stack.length - 1].id === sheetId;
    if (sheet) sheet.classList.remove('open');
    this._stack = this._stack.filter(entry => entry.id !== sheetId);
    if (this._stack.length === 0) {
      const backdrop = document.getElementById('mapp-sheet-backdrop');
      if (backdrop) backdrop.classList.remove('open');
      document.body.style.overflow = '';
      document.body.classList.remove('mb-sheet-open');
    }

    // Closing by any route other than Back (the X button, a successful
    // save, picking a picker option) leaves behind the history entry
    // open() pushed. Consume it, or the user's next Back press moves over
    // a stale entry and appears to do nothing. Only for the top sheet:
    // closing something mid-stack out of order would pop the wrong entry,
    // and leaving that one behind is the safer of the two failures.
    if (!fromHistory && !this._inPopstate && wasTop) {
      // Counted, not flagged: two sheets can close in the same tick (a
      // picker resolving a form that then saves and closes itself), and a
      // boolean would let the second popstate through to dismiss a third
      // sheet that nobody asked to close.
      try {
        history.back();
        this._pendingBack += 1;
      } catch (e) { /* history API unavailable */ }
    }
  },

  isOpen(sheetId) {
    return this._stack.some(entry => entry.id === sheetId);
  },

  // Closes the topmost sheet the way a Back press or Escape should:
  // through its own dismiss handler when it has one, so a Picker's
  // pending promise still settles.
  dismissTop(fromHistory) {
    const top = this._stack[this._stack.length - 1];
    if (!top) return false;
    if (typeof top.onDismiss === 'function') top.onDismiss();
    else this.close(top.id, fromHistory);
    return true;
  },

  initHistory() {
    window.addEventListener('popstate', () => {
      // Our own history.back() coming back to us. The sheet it belonged to
      // is already closed; dismissing anything now would take a sheet the
      // user is still using.
      if (this._pendingBack > 0) {
        this._pendingBack -= 1;
        return;
      }
      if (this._stack.length === 0) return; // not ours -- let Shell's hashchange handle it
      this._inPopstate = true;
      try {
        this.dismissTop(true);
      } finally {
        this._inPopstate = false;
      }
    });

    // Escape closes the top sheet. This app is used with bluetooth
    // barcode scanners, which present as keyboards, so a hardware Escape
    // is a real input path here -- and it costs nothing on touch.
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || this._stack.length === 0) return;
      e.preventDefault();
      this.dismissTop(false);
    });
  },

  // Swipe-down-to-dismiss — drag starting on a sheet's own header (the
  // grip cue in .mb-sheet-header::before) follows the finger 1:1, then
  // either snaps back or finishes the close past DRAG_DISMISS_PX. Bound
  // once at boot via delegation since every .mb-sheet already lives
  // permanently in the DOM (unlike tab screens, sheets are never re-cloned).
  initDrag() {
    document.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const header = e.target.closest('.mb-sheet-header');
      if (!header || e.target.closest('.mapp-topbar-btn')) return;
      const sheet = header.closest('.mb-sheet');
      if (!sheet || !sheet.classList.contains('open')) return;
      this._drag = { sheet, startY: e.clientY, dy: 0, pointerId: e.pointerId };
      sheet.classList.add('mb-dragging');
      try { header.setPointerCapture(e.pointerId); } catch (err) { /* unsupported target */ }
    });

    document.addEventListener('pointermove', e => {
      const d = this._drag;
      if (!d || e.pointerId !== d.pointerId) return;
      const dy = Math.max(0, e.clientY - d.startY);
      d.dy = dy;
      // Sets the Y variable, not transform: the sheet composes its
      // transform from --mb-sheet-x (frame centring on a tablet) and
      // --mb-sheet-y, and assigning transform here would discard the X.
      d.sheet.style.setProperty('--mb-sheet-y', dy + 'px');
    });

    const end = e => {
      const d = this._drag;
      if (!d || e.pointerId !== d.pointerId) return;
      this._drag = null;
      d.sheet.classList.remove('mb-dragging');
      d.sheet.style.removeProperty('--mb-sheet-y');
      if (d.dy > MApp.Sheet.DRAG_DISMISS_PX) {
        MApp.Haptics.light();
        MApp.Sheet.close(d.sheet.id);
      }
    };
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  }
};
MApp.Sheet.initDrag();
MApp.Sheet.initHistory();

// ================================================================
// PICKER — generic full-screen searchable picker (replaces Select2).
// Usage: const picked = await MApp.Picker.open({ title, items }); items:
// [{ value, label, sublabel, detail }]. Resolves the chosen item, or null
// if dismissed. `detail` is optional: shown after the sublabel, but NOT
// searched -- for a live figure such as stock on hand, which in the
// searched text would make "rim 20" match every rim holding 20-something.
// ================================================================
MApp.Picker = {
  _resolve: null,
  _items: [],
  _selectedValue: null,

  // An item with searchOnly stays out of the list until someone types. `hint`
  // says so, above the list, for as long as nothing has been typed.
  open({ title, items, selectedValue, searchable = true, allowCustom = false, hint = '' }) {
    // A picker session is already pending (e.g. a fast double-tap on two
    // different "Choose an item" buttons) -- resolve it with null so it
    // doesn't hang forever, and so this new session's selection can't get
    // silently misattributed to it.
    if (this._resolve) {
      const prevResolve = this._resolve;
      this._resolve = null;
      prevResolve(null);
    }
    return new Promise(resolve => {
      this._resolve = resolve;
      this._items = items || [];
      this._selectedValue = selectedValue;
      this._allowCustom = allowCustom;
      this._hint = hint;

      const titleEl = document.getElementById('mapp-picker-title');
      if (titleEl) titleEl.textContent = title || 'Choose';

      const searchWrap = document.getElementById('mapp-picker-search-wrap');
      const searchInput = document.getElementById('mapp-picker-search');
      if (searchWrap) searchWrap.style.display = searchable ? '' : 'none';
      if (searchInput) searchInput.value = '';

      this._entries = MApp.Search.index(this._items, this.SEARCH);
      MApp.SearchBox.attach('mapp-picker-search', t => this.onSearch(t));

      this._renderList(this._listed(this._items, ''), '');
      // onDismiss so a Back press or Escape settles the pending promise
      // (as cancel() does) instead of closing the DOM and leaving whoever
      // awaited open() hanging forever.
      MApp.Sheet.open('mapp-picker-sheet', { onDismiss: () => this.cancel() });

      if (searchable && searchInput) {
        setTimeout(() => searchInput.focus(), 280);
      }
    });
  },

  // Same matcher as every list, which is what lets a picker find "26 inch
  // Kalpi" by typing "kalpi 26". The raw term is still passed through to
  // _renderList for the allowCustom free-text option, which compares
  // against what was actually typed rather than the normalised form.
  SEARCH: {
    fields: [
      { key: 'label', weight: 10, label: 'Name' },
      { key: 'sublabel', weight: 4, label: 'Detail' }
    ]
  },

  onSearch(term) {
    this._renderList(this._listed(MApp.Search.run(this._entries || [], term), term), term || '');
  },

  _listed(items, term) {
    return String(term || '').trim() ? items : items.filter(item => !item.searchOnly);
  },

  _renderList(items, term) {
    const list = document.getElementById('mapp-picker-list');
    if (!list) return;

    // Free-text option: offered whenever allowCustom is set and the typed
    // term doesn't already exactly match an existing option — lets
    // "Assigned To" take an in-house name with no Contractor Master entry,
    // same as desktop's Select2 tags:true behavior.
    const trimmedTerm = String(term || '').trim();
    const exactMatch = trimmedTerm && (items || []).some(i => String(i.label || '').toLowerCase() === trimmedTerm.toLowerCase());
    const showCustomOption = this._allowCustom && trimmedTerm && !exactMatch;
    const hint = trimmedTerm ? '' : this._hint;

    if ((!items || items.length === 0) && !showCustomOption) {
      MApp.Util.renderEmpty(list, hint
        ? { title: 'Nothing to show yet', body: hint }
        : { title: 'No matches', body: 'Try a different search term.' });
      return;
    }

    list.innerHTML = '';

    if (hint) {
      const hintEl = document.createElement('div');
      hintEl.className = 'mb-field-hint mapp-picker-hint';
      hintEl.textContent = hint;
      list.appendChild(hintEl);
    }

    if (showCustomOption) {
      const customBtn = document.createElement('button');
      customBtn.type = 'button';
      customBtn.className = 'mb-picker-option';
      customBtn.style.color = 'var(--mb-safety)';
      customBtn.style.fontWeight = '700';
      customBtn.textContent = `Use "${trimmedTerm}"`;
      customBtn.addEventListener('click', () => {
        MApp.Sheet.close('mapp-picker-sheet');
        const resolve = this._resolve;
        this._resolve = null;
        if (resolve) resolve({ value: trimmedTerm, label: trimmedTerm, isCustom: true });
      });
      list.appendChild(customBtn);
    }

    (items || []).forEach(item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mb-picker-option' + (item.value === this._selectedValue ? ' selected' : '');
      const subText = [item.sublabel, item.detail].filter(Boolean).join(' · ');
      const sub = subText
        ? `<br><span class="mb-text-sm mb-text-steel">${MApp.Util.escapeHtml(subText)}</span>`
        : '';
      btn.innerHTML = `<span>${MApp.Util.escapeHtml(item.label)}${sub}</span>`;
      btn.addEventListener('click', () => {
        MApp.Sheet.close('mapp-picker-sheet');
        const resolve = this._resolve;
        this._resolve = null;
        if (resolve) resolve(item);
      });
      list.appendChild(btn);
    });
  },

  cancel() {
    MApp.Sheet.close('mapp-picker-sheet');
    const resolve = this._resolve;
    this._resolve = null;
    if (resolve) resolve(null);
  }
};

// ================================================================
// PULL-TO-REFRESH — drag down from the very top of #mapp-content to
// re-run the current tab's own load()/mount(). Only arms once the
// content is already scrolled to its top (checked continuously, not
// just at drag-start) so it never fights normal scrolling, and never
// blocks the browser's own scroll while content.scrollTop > 0.
// ================================================================
MApp.PullToRefresh = {
  THRESHOLD: 64,
  _indicator: null,
  _drag: null,

  init() {
    const content = document.getElementById('mapp-content');
    if (!content) return;

    this._indicator = document.createElement('div');
    this._indicator.className = 'mb-ptr-indicator';
    this._indicator.setAttribute('aria-hidden', 'true');
    this._indicator.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/></svg>';
    this.attach(content);

    content.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (content.scrollTop > 0) return;
      this._drag = { startY: e.clientY, dy: 0, pointerId: e.pointerId, ready: false };
    });

    content.addEventListener('pointermove', e => {
      const d = this._drag;
      if (!d || e.pointerId !== d.pointerId) return;
      if (content.scrollTop > 0) { this._cancel(); return; }
      const dy = e.clientY - d.startY;
      if (dy <= 0) { d.dy = 0; this._setHeight(0, false); return; }
      e.preventDefault();
      d.dy = dy;
      this._setHeight(Math.min(dy * 0.5, this.THRESHOLD + 24), false);
      const ready = dy * 0.5 >= this.THRESHOLD;
      if (ready !== d.ready) {
        d.ready = ready;
        this._indicator.classList.toggle('mb-ptr-ready', ready);
        if (ready) MApp.Haptics.light();
      }
    }, { passive: false });

    const end = e => {
      const d = this._drag;
      if (!d || e.pointerId !== d.pointerId) return;
      this._drag = null;
      if (d.ready) this._refresh();
      else this._setHeight(0, true);
    };
    content.addEventListener('pointerup', end);
    content.addEventListener('pointercancel', end);
  },

  _cancel() {
    this._drag = null;
    this._setHeight(0, true);
  },

  // Re-inserted as #mapp-content's first child on every tab switch, since
  // MApp.Shell.showTab() clears the container's innerHTML wholesale to
  // re-clone each tab's <template> fresh.
  attach(content) {
    if (this._indicator && this._indicator.parentNode !== content) {
      content.insertBefore(this._indicator, content.firstChild);
    }
  },

  _setHeight(px, animated) {
    if (!this._indicator) return;
    this._indicator.classList.toggle('mb-ptr-animated', !!animated);
    this._indicator.style.height = px + 'px';
  },

  async _refresh() {
    this._indicator.classList.remove('mb-ptr-ready');
    this._indicator.classList.add('mb-ptr-spinning');
    this._setHeight(this.THRESHOLD, true);
    MApp.Haptics.success();
    try {
      await MApp.Shell.refreshCurrentTab();
    } finally {
      this._indicator.classList.remove('mb-ptr-spinning');
      this._setHeight(0, true);
    }
  }
};

// ================================================================
// PRINT — shows the one requested #print-*-container (reused as-is from
// print.html, the same templates desktop's App.Print populates), calls
// window.print(), restores on 'afterprint'.
// ================================================================
// ================================================================
// PREFS — the choices a person makes once and should not have to make
// again. Four things already kept their own localStorage key (the last
// tab, the Home layout, the tab bar, the theme); this is one place for
// everything after that, so a new preference is a line rather than a
// fifth private key-and-try/catch.
//
// Per browser, not per account: these are "how I like this phone to
// behave", and there is no server round trip in the way of reading them.
// Storage can be unavailable (a private window, cleared site data), so
// every read falls back to the supplied default and every write is
// allowed to fail silently -- a remembered preference is a convenience
// and must never be the reason a screen does not open.
// ================================================================
MApp.Prefs = {
  KEY: 'mapp.prefs.v1',
  _cache: null,

  _all() {
    if (this._cache) return this._cache;
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(this.KEY) || 'null'); }
    catch (e) { stored = null; }
    this._cache = (stored && typeof stored === 'object') ? stored : {};
    return this._cache;
  },

  get(key, fallback) {
    const all = this._all();
    return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : fallback;
  },

  set(key, value) {
    const all = this._all();
    all[key] = value;
    try { localStorage.setItem(this.KEY, JSON.stringify(all)); }
    catch (e) { /* storage unavailable -- the preference lasts this session */ }
    return value;
  },

  toggle(key, fallback) {
    return this.set(key, !this.get(key, fallback));
  }
};

MApp.Print = {
  // What print-templates.js asks for, in this shell's spelling. Desktop's
  // App.Print.templateDeps() is the same object said in App.Utils terms;
  // between them they are the whole shell-specific part of a document.
  // sameText is deliberately absent -- the shared default already matches
  // App.Utils.sameText exactly, and a second spelling of it is one more
  // thing to drift.
  templateDeps() {
    return {
      escapeHtml: MApp.Util.escapeHtml.bind(MApp.Util),
      toNumber: MApp.Util.toNumber.bind(MApp.Util),
      formatCurrency: MApp.Util.formatCurrency.bind(MApp.Util),
      formatNameCase: MApp.Util.formatNameCase.bind(MApp.Util),
      brandColor: MApp.Print.BRAND_COLOR
    };
  },

  // Desktop's App.BRAND_COLOR. The printed PO's table header is this red
  // on both shells.
  BRAND_COLOR: '#C0392B',

  // Data URL of the company logo, or null for the text fallback. Same
  // contract as desktop's App.companyLogo.
  companyLogo: null,

  // A challan printed from the shop floor and the same challan printed
  // from the office used to be different documents: desktop's
  // App.Print.trigger() calls injectLogo() and MApp's port deliberately
  // did not, so every phone-printed challan, PO and bill went to the
  // customer unbranded. Ported now, including the text fallback, so both
  // surfaces produce the same document.
  injectLogo() {
    document.querySelectorAll('.print-brand-text').forEach(el => {
      if (this.companyLogo) {
        el.innerHTML = `<img src="${MApp.Util.escapeHtml(this.companyLogo)}" style="max-height:60px;max-width:220px;object-fit:contain;-webkit-print-color-adjust:exact;print-color-adjust:exact;">`;
      } else {
        el.textContent = 'Maharaja Bikes';
      }
    });
  },

  // ── Canonical A4 page geometry ─────────────────────────────────────
  // Must stay in step with the @page rule in mobile_styles.css AND with
  // App.Print's copy in print.js -- the shared production-sheet renderer
  // measures its auto-fit against these to decide whether the sheet fits
  // one page, and a phone and a desk disagreeing about the page would
  // produce two different documents from one builder.
  PAGE_MARGIN_MM: 6,
  get PAGE_WIDTH_PX() { return Math.floor((210 - 2 * this.PAGE_MARGIN_MM) * 96 / 25.4); },
  get PAGE_HEIGHT_PX() { return Math.floor((297 - 2 * this.PAGE_MARGIN_MM) * 96 / 25.4); },

  // Same readability palette desktop prints with (production.js's
  // PRINT_PALETTE). Duplicated rather than imported because the two shells
  // share no module system -- mobile_contrast.test.js pins them equal.
  PRINT_PALETTE: Object.freeze({
    HEAD_BG: '#cfe8d5',
    HEAD_INK: '#0b5132',
    ZEBRA: '#eef4ef',
    RULE: '#c8d3ca',
    GRID_STRONG: '#8fae99',
    INK_PRIMARY: '#111',
    INK_MUTED: '#5b6b60'
  }),

  // The masthead for a document built in JS rather than cloned from a
  // static template. Mirrors desktop's App.Print.brandHeaderHtml exactly,
  // because PrintTemplates renders the same document from either shell and
  // the two mastheads have to be the same masthead.
  brandHeaderHtml(BRAND) {
    if (this.companyLogo) {
      return `<img src="${MApp.Util.escapeHtml(this.companyLogo)}" style="max-height:60px;max-width:220px;object-fit:contain;display:block;margin:0 auto;-webkit-print-color-adjust:exact;print-color-adjust:exact;">`;
    }
    return `<div style="font-size:32px;font-weight:800;color:${BRAND};letter-spacing:2px;text-transform:uppercase;font-family:'Segoe UI',Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;">Maharaja Bikes</div>`;
  },

  // callCached, not call: printing is a shop-floor action and the factory
  // LAN is not reliable, so the logo has to survive an outage the same way
  // Home/Stock/Production/Dispatch data does. Best-effort throughout --
  // a missing logo prints the brand name, it never blocks a print.
  async loadLogo() {
    try {
      const res = await MApp.Api.callCached('getLogo');
      if (res && res.success && res.data) {
        this.companyLogo = res.data;
        this.injectLogo();
      }
    } catch (e) {
      /* offline with nothing cached -- the text fallback is correct here */
    }
  },

  // ── Fitting a wide table to the page ──────────────────────────────────
  // Desktop's App.Print.FIT_TIERS, copied because print.js is desktop's and
  // this shell never loads it -- mobile_print_css.test.js reads both and
  // fails if the thresholds drift apart. The widest row picks a tier, the
  // tier trades type size for column room, and anything under the first
  // threshold is left exactly as the template drew it.
  //
  // This shell used to send `density: ''` on every download, on the grounds
  // that the phone only reached narrow documents. That stopped being true
  // when it gained the item, vendor and client ledgers, the BOM sheet and
  // the stock pivot: a 16-column table then wrapped every cell to one
  // character per line.
  FIT_TIERS: [
    { maxColumns: 8, className: '' },
    { maxColumns: 12, className: 'print-fit-compact' },
    { maxColumns: 16, className: 'print-fit-dense' },
    { maxColumns: Infinity, className: 'print-fit-xdense' }
  ],

  // The widest row, counting colSpan -- a header cell spanning three
  // columns commits the table to three columns of width.
  columnCount(root) {
    let widest = 0;
    (root ? root.querySelectorAll('tr') : []).forEach(row => {
      let n = 0;
      for (const cell of row.cells || []) n += cell.colSpan || 1;
      if (n > widest) widest = n;
    });
    return widest;
  },

  _tierFor(columns) {
    const tier = this.FIT_TIERS.find(t => columns <= t.maxColumns);
    return tier ? tier.className : '';
  },

  // For the PDF request: the server has no DOM to count with, so the class
  // travels in the payload. Parsed detached -- never inserted, nothing laid
  // out -- only the table structure is read.
  fitDensityFor(html) {
    if (!html) return '';
    const holder = document.createElement('div');
    holder.innerHTML = html;
    return this._tierFor(this.columnCount(holder));
  },

  // For window.print(): the class goes on the container itself, and is
  // taken off again once the print dialog closes.
  fitToPage(container) {
    if (!container) return '';
    const names = this.FIT_TIERS.map(t => t.className).filter(Boolean);
    container.classList.remove(...names);
    const cls = this._tierFor(this.columnCount(container));
    if (cls) container.classList.add(cls);
    return cls;
  },

  // ── Page orientation ─────────────────────────────────────────────────
  // Desktop's App.Print.setPageOrientation. mobile_styles.css says portrait
  // for everything; a landscape job appends a later @page rule and cleanup
  // takes it away, so orientation belongs to one print job rather than to
  // the shell. The Print path here used to ignore `landscape` altogether:
  // the stock pivot came off the phone's printer portrait, squeezed, while
  // the same pivot downloaded as a landscape PDF.
  ORIENTATION_STYLE_ID: 'mapp-print-orientation',

  // Desktop's App.Print.AUTO_LANDSCAPE_COLUMNS: past this many columns even
  // the densest tier is cramped on portrait A4, and turning the page buys
  // more width than any font change can. `landscape: 'auto'` asks for it.
  AUTO_LANDSCAPE_COLUMNS: 12,

  setPageOrientation(landscape) {
    this.clearPageOrientation();
    if (!landscape) return;
    const style = document.createElement('style');
    style.id = this.ORIENTATION_STYLE_ID;
    style.textContent = `@page { size: a4 landscape; margin: ${this.PAGE_MARGIN_MM}mm; }`;
    document.head.appendChild(style);
  },

  clearPageOrientation() {
    const existing = document.getElementById(this.ORIENTATION_STYLE_ID);
    if (existing) existing.remove();
  },

  // Desktop's App.Print.titleToFilename. The title is the suggested "Save
  // as PDF" name, so it loses only what Windows and macOS refuse in one.
  titleToFilename(title) {
    return String(title == null ? '' : title)
      .replace(/[/\\:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'Document';
  },

  // Desktop's App.Print._docDate: a Date, an ISO string or the dd/mm/yyyy
  // the lists display, as yymmdd (sorts) or ddmmyy (reads like the screen).
  // Anything unparseable is today rather than a wrong date.
  _docDate(value, format = 'yymmdd') {
    let d;
    if (value instanceof Date) {
      d = value;
    } else if (typeof value === 'string' && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(value)) {
      const [dd, mm, yyyy] = value.split('/');
      d = new Date(Number(yyyy), Number(mm) - 1, Number(dd));
    } else if (value) {
      d = new Date(value);
    } else {
      d = new Date();
    }
    if (isNaN(d.getTime())) d = new Date();

    const pad = n => String(n).padStart(2, '0');
    const yy = String(d.getFullYear()).slice(-2);
    const mm = pad(d.getMonth() + 1);
    const dd = pad(d.getDate());
    return format === 'ddmmyy' ? `${dd}${mm}${yy}` : `${yy}${mm}${dd}`;
  },

  // Desktop's App.Print.docNameFromLabel: a document named after the thing
  // it is about, in the operator's own words, plus its date and, where it
  // has one, its own number --
  // "20 inch Rider D-Gaddi Steel Rim S-Kid Type_210826_LOT-PKG014-0003".
  // The number keeps two lots of one item on one day apart; the reasons are
  // in print.js.
  DOC_LABEL_NAME_MAX: 116,

  docNameFromLabel(label, date, fallback = 'Document', key = '') {
    const stamp = this._docDate(date, 'ddmmyy');
    const id = String(key || '').trim() ? this.titleToFilename(key).slice(0, 24) : '';
    const tail = `_${stamp}${id ? `_${id}` : ''}`;
    const name = this.titleToFilename(label);
    const head = name === 'Document' ? fallback : name;
    return `${head.slice(0, this.DOC_LABEL_NAME_MAX - tail.length).trim()}${tail}`;
  },

  // ── Document names: CODE_KEY_PARTY[_YYMMDD] ──────────────────────────
  // Desktop's App.Print.docName and the helpers under it -- "PO_1204_Mahadev"
  // -- ported so a PO saved from the phone and the same PO saved at a desk
  // are the same file. The phone named it "PO_1204_Mahadev_Industries", and
  // a folder holding both had the one purchase order twice under two names.
  // The reasoning behind each rule is in print.js; mobile_bulk_documents
  // .test.js runs desktop's copy on the same inputs and fails on any drift.
  DOC_KEY_MAX: 18,
  DOC_PARTY_MAX: 16,
  // Characters, in one sanitised filename segment.
  DOC_SEGMENT_MAX: 50,

  sanitizeFilename(text = '', allowSpaces = true) {
    const pattern = allowSpaces ? /[^a-zA-Z0-9\s_-]/g : /[^a-zA-Z0-9_-]/g;
    return (
      String(text)
        .replace(pattern, '')
        .trim()
        .replace(/\s+/g, '_')
        .slice(0, this.DOC_SEGMENT_MAX) || 'Document'
    );
  },

  _docTag(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(16).slice(-4).padStart(4, '0');
  },

  _docParty(text) {
    const raw = String(text || '').trim();
    const words = raw
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    if (!words.length) return raw ? `x${this._docTag(raw)}` : '';

    const first = words[0].slice(0, this.DOC_PARTY_MAX);
    if (words[1] && first.length + words[1].length <= this.DOC_PARTY_MAX) {
      return first + words[1];
    }
    return first;
  },

  docName({ type, key = '', party = '', date = null } = {}) {
    const segments = [type || 'DOC'];

    let cleanKey = this.sanitizeFilename(String(key), false);
    const repeated = new RegExp(`^${type}[-_]?`, 'i');
    if (type && repeated.test(cleanKey)) cleanKey = cleanKey.replace(repeated, '');
    cleanKey = cleanKey.slice(0, this.DOC_KEY_MAX);

    if (key && cleanKey && cleanKey !== 'Document') segments.push(cleanKey);

    const cleanParty = this._docParty(party);
    if (cleanParty) segments.push(cleanParty);

    if (date) segments.push(this._docDate(date === true ? null : date));

    return segments.join('_');
  },

  docFilename(spec) {
    return `${this.docName(spec)}.pdf`;
  },

  // Named like the documents inside it, CODE_YYMMDD -- desktop's
  // bulkZipName. It is also the title of a multi-file share.
  bulkZipName(type) {
    return `${type}_${this._docDate()}.zip`;
  },

  // options.landscape -- true, or 'auto' to rotate only past
  // AUTO_LANDSCAPE_COLUMNS, exactly as desktop's trigger() reads it.
  trigger(containerId, documentTitle, options = {}) {
    this.injectLogo();
    // '.print-container' is the same hook desktop print.js and both
    // stylesheets use. It replaces an '[id^="print-"]' prefix match, which
    // was wrong in a way that only showed up on the PO: that prefix also
    // matches #print-grand-total-container, a block NESTED inside the PO
    // template, so printing a purchase order from the phone hid its own
    // grand-total block. Only the 11 top-level containers carry the class.
    document.querySelectorAll('.print-container').forEach(el => {
      el.classList.remove('active-print');
      el.style.display = 'none';
    });

    const container = document.getElementById(containerId);
    let fitClass = '';
    if (container) {
      container.classList.add('active-print');
      container.style.display = 'block';
      fitClass = this.fitToPage(container);
    }

    const landscape = options.landscape === 'auto'
      ? this.columnCount(container) > this.AUTO_LANDSCAPE_COLUMNS
      : !!options.landscape;

    const originalTitle = document.title;
    document.title = this.titleToFilename(documentTitle || originalTitle);
    this.setPageOrientation(landscape);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      document.title = originalTitle;
      this.clearPageOrientation();
      if (container) {
        container.classList.remove('active-print');
        if (fitClass) container.classList.remove(fitClass);
        container.style.display = 'none';
      }
      window.removeEventListener('afterprint', cleanup);
    };

    window.addEventListener('afterprint', cleanup);
    window.print();
    setTimeout(cleanup, 1000);
  },

  // ── PDF: download and share ──────────────────────────────────────────
  // window.print() cannot hand back a file, so a phone could print a
  // challan and had no way to keep one or send one. Desktop has had
  // Download PDF since the server renderer landed; POST /erp/render-pdf is
  // a generic endpoint that takes the same print-container markup this
  // shell already builds, so the whole gap was a caller.
  //
  // Share is new to the product rather than ported, and it is the one of
  // the three that only makes sense here: a challan into WhatsApp is what
  // the office asks the floor for, and the alternative today is a photo of
  // a screen.

  _csrfToken() {
    return document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
  },

  // Set false the first time the server proves it cannot render (503) or
  // has no endpoint (404), so the rest of the session stops asking and falls
  // straight to the message. A failed fetch does NOT set it: a phone pauses
  // its VPN and resumes it, and latched, every later tap said "No
  // connection" without trying until the app was reloaded.
  serverPdfAvailable: null,
  lastPdfError: null,
  // ...and, when the server named its own reason, its words for it.
  lastPdfMessage: null,

  // How long a render may go unanswered -- desktop's App.Print limits, for
  // the same reason. fetch() has no time limit of its own, so a reply that
  // never reached the phone left Download and Share doing nothing, and
  // saying nothing, for as long as the screen stayed open.
  RENDER_WAIT_MS: 30000,
  RENDER_WAIT_PER_DOCUMENT_MS: 2000,
  RENDER_WAIT_MAX_MS: 130000,
  // From the reply starting to the whole file being here.
  RENDER_BODY_WAIT_MS: 60000,

  _renderWaitMs(body) {
    const documents = Array.isArray(body && body.documents) ? body.documents.length : 1;
    return Math.min(
      this.RENDER_WAIT_MS + documents * this.RENDER_WAIT_PER_DOCUMENT_MS,
      this.RENDER_WAIT_MAX_MS
    );
  },

  TIMED_OUT: {},

  // `pending`, or TIMED_OUT once `ms` has passed -- desktop's App.Print
  // _within. Giving up also aborts the request, and the rejection that abort
  // causes is the limit being applied, not a lost connection.
  _within(ms, controller, pending) {
    let timer;
    let timedOut = false;
    const limit = new Promise(resolve => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(this.TIMED_OUT);
        if (controller) controller.abort();
      }, ms);
    });
    const settled = pending.catch(err => {
      if (timedOut) return this.TIMED_OUT;
      throw err;
    });
    return Promise.race([settled, limit]).finally(() => clearTimeout(timer));
  },

  // Whether a 2xx reply is the file that was asked for: a PDF from the
  // single endpoint, an archive from the batch one. A redirect, or any other
  // type, is a page where the file should be -- the login screen after a
  // session lapsed -- and saved or shared under the document's name it was a
  // ".pdf" that would not open. Silent when the reply says nothing.
  _isFileReply(res, url) {
    if (res.redirected) return false;
    const type = res.headers && typeof res.headers.get === 'function'
      ? String(res.headers.get('Content-Type') || '').toLowerCase()
      : '';
    if (!type) return true;
    return type.startsWith(url === '/erp/render-pdf-batch' ? 'application/zip' : 'application/pdf');
  },

  // A Download button downloads. It does NOT quietly become a print
  // dialog -- the same reasoning desktop records: the user asked for a
  // file, a print dialog is a different task with a different outcome,
  // and appearing without warning is not a fallback. Say what happened
  // and name the alternative.
  PDF_ERRORS: {
    offline: 'No connection to the server, so nothing was downloaded. Use Print to save this through the print dialog instead.',
    'no-renderer': 'The server has no PDF renderer installed. Print still works meanwhile.',
    'no-endpoint': 'This server does not have the PDF endpoint — it is probably an older build and needs restarting. Print still works meanwhile.',
    rejected: 'The server refused the request, which usually means the session expired. Reload and try again.',
    // Worded from the phone's side, as desktop's are: the server may well
    // have rendered and sent the file.
    'no-reply': 'No PDF reached this phone in time, so nothing was downloaded. Try once more. Print still works meanwhile.',
    'cut-off': 'The PDF began to arrive and then stopped, so nothing was downloaded. That is the connection, not the document. Try once more.',
    // These three used to read "could not render this document" -- singular
    // for a stack, and wrong about the cause.
    'too-large': 'This is too much to send in one go, so nothing was downloaded. Pick fewer and try again.',
    busy: 'The server is turning requests away for a moment, so nothing was downloaded. Wait a minute and try again.',
    slow: 'The server took too long to make the PDFs, so nothing was downloaded. Pick fewer and try again.',
    failed: 'The server could not render the PDF. Nothing was downloaded.'
  },

  reportPdfUnavailable() {
    MApp.Toast.error(this.lastPdfMessage
      ? `${this.lastPdfMessage} Nothing was downloaded.`
      : (this.PDF_ERRORS[this.lastPdfError] || this.PDF_ERRORS.failed));
  },

  // The JSON envelope a refusal carried, or null -- desktop's App.Print
  // _replyBody. A proxy's own error page (nginx's 413) is not read.
  async _replyBody(res) {
    const type = res.headers && typeof res.headers.get === 'function'
      ? String(res.headers.get('Content-Type') || '').toLowerCase()
      : '';
    if (!type.includes('application/json') || typeof res.json !== 'function') return null;
    try {
      return await res.json();
    } catch {
      return null;
    }
  },

  // A file this page was already sent comes from memory: desktop's
  // App.Print render cache, for the same reason. A share sheet opens only
  // within about five seconds of a tap and a stack of sheets takes the
  // server longer, so the first Share asks for a second tap ("Ready to
  // share"); sharing the same stack again, or after Download PDFs, needs
  // none. Keyed by the whole request, HTML included, so never stale.
  RENDER_CACHE_MAX_ENTRIES: 8,
  RENDER_CACHE_MAX_BYTES: 16 * 1024 * 1024,
  _renderCache: new Map(),

  _renderCacheBytes(key, blob) {
    return key.length * 2 + ((blob && blob.size) || 0);
  },

  _cachedRender(key) {
    const blob = this._renderCache.get(key);
    if (!blob) return null;
    this._renderCache.delete(key);
    this._renderCache.set(key, blob);
    return blob;
  },

  _rememberRender(key, blob) {
    if (this._renderCacheBytes(key, blob) > this.RENDER_CACHE_MAX_BYTES / 2) return;
    this._renderCache.set(key, blob);
    let total = 0;
    this._renderCache.forEach((b, k) => { total += this._renderCacheBytes(k, b); });
    for (const [k, b] of this._renderCache) {
      if (this._renderCache.size <= this.RENDER_CACHE_MAX_ENTRIES &&
          total <= this.RENDER_CACHE_MAX_BYTES) break;
      total -= this._renderCacheBytes(k, b);
      this._renderCache.delete(k);
    }
  },

  // Same status taxonomy as desktop's App.Print._postForBlob: which of
  // these five happened decides what the operator is told, and "could not
  // reach the renderer" covers four situations that need different
  // answers.
  async _postForBlob(body, url = '/erp/render-pdf') {
    this.lastPdfMessage = null;
    const payload = JSON.stringify(body);
    const cacheKey = `${url}\n${payload}`;
    const cached = this._cachedRender(cacheKey);
    if (cached) { this.lastPdfError = null; return cached; }
    if (this.serverPdfAvailable === false) return null;

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let res;
    try {
      res = await this._within(this._renderWaitMs(body), controller, fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': this._csrfToken() },
        credentials: 'same-origin',
        body: payload,
        signal: controller ? controller.signal : undefined
      }));
    } catch (err) {
      // Never completed: offline, or the server is unreachable. The
      // common case on this LAN, and the reason Print stays the fallback.
      // Not latched (see serverPdfAvailable) -- the next tap tries again.
      this.lastPdfError = 'offline';
      return null;
    }
    if (res === this.TIMED_OUT) { this.lastPdfError = 'no-reply'; return null; }

    if (res.status === 503) { this.lastPdfError = 'no-renderer'; this.serverPdfAvailable = false; return null; }
    if (res.status === 404) { this.lastPdfError = 'no-endpoint'; this.serverPdfAvailable = false; return null; }
    if (res.status === 401) { this.lastPdfError = 'rejected'; return null; }
    if (res.status === 400 || res.status === 403) {
      // The PDF endpoints' own refusals name their reason ("Too many
      // documents in one export", an account awaiting approval); a CSRF
      // failure, which carries `error`, is a stale page a reload answers.
      const said = await this._replyBody(res);
      if (said && said.message && !said.error) this.lastPdfMessage = String(said.message);
      this.lastPdfError = 'rejected';
      return null;
    }
    if (res.status === 413) { this.lastPdfError = 'too-large'; return null; }
    if (res.status === 429) { this.lastPdfError = 'busy'; return null; }
    if (res.status === 504) { this.lastPdfError = 'slow'; return null; }
    if (!res.ok) { this.lastPdfError = 'failed'; return null; }
    if (!this._isFileReply(res, url)) { this.lastPdfError = 'rejected'; return null; }

    this.serverPdfAvailable = true;
    let blob;
    try {
      blob = await this._within(this.RENDER_BODY_WAIT_MS, controller, res.blob());
    } catch {
      // Dropped mid-file rather than stalled. Same outcome: no file.
      blob = this.TIMED_OUT;
    }
    if (blob === this.TIMED_OUT) { this.lastPdfError = 'cut-off'; return null; }
    this.lastPdfError = null;
    this._rememberRender(cacheKey, blob);
    return blob;
  },

  // ── What a PDF is rendered from ──────────────────────────────────────
  // POST /erp/render-pdf renders the markup it is sent inside a page shell
  // of its own -- page size, margins, pagination, nothing else. Sent the
  // container's INNER markup, as this used to, a document lost everything
  // the print dialog prints it with: the frame (the container's own
  // padding and its top and bottom brand rules) and every style that is
  // not inline, so the Item Ledger's tables, badges and group bars came
  // out as bare text. On a phone the PDF is the copy that leaves the
  // device -- Share is how a challan reaches WhatsApp -- so it now carries
  // what Print uses: the container itself, and the rules this page prints
  // it under, read back from the live stylesheets rather than kept as a
  // second copy.
  //
  // Desktop's own Download sends the inner markup and is unchanged: its
  // templates and its print path are read-only from here.

  // Bootstrap stripes a table with an inset box-shadow, which WeasyPrint
  // does not draw, so the stripe goes in as the colour it composites to on
  // paper (white, under the shim's 3% and Bootstrap's 5% black). 70.0 added
  // box-shadow and draws .shadow-sm's drop shadow, but measured on 70.0 this
  // inset stripe still does not render: without this rule stripes print
  // #f8f8f8 instead of #ebebeb. With it they are pixel-identical to 69.0.
  PDF_ADDENDUM: '.print-container .table-striped > tbody > tr:nth-of-type(odd) > * { background-color: #ebebeb; }',

  // mobile_styles.css's document rules -- those confined to print
  // containers, and its @media print block -- then the utilities in
  // partials/print.html (the only <style> in this page's body): document
  // order, which is the order that settles their ties on paper.
  printCss() {
    if (this._printCss) return this._printCss;
    const parts = [];
    const rulesOf = sheet => {
      try { return Array.from((sheet && sheet.cssRules) || []); } catch (e) { return []; }
    };
    Array.from(document.styleSheets)
      .filter(sheet => !!sheet.href && /\/mobile_styles\.css(\?|$)/.test(sheet.href))
      .forEach(sheet => rulesOf(sheet).forEach(rule => {
        const print = rule.media && rule.media.mediaText.trim().toLowerCase() === 'print';
        const documentRule = typeof rule.selectorText === 'string' && rule.selectorText.includes('.print-container');
        if (print || documentRule) parts.push(rule.cssText);
      }));
    document.querySelectorAll('body > style').forEach(el => {
      rulesOf(el.sheet).forEach(rule => parts.push(rule.cssText));
    });
    this._printCss = parts.join('\n');
    return this._printCss;
  },

  // The container as Print shows it: revealed, and sized to the page.
  pdfDocumentHtml(el) {
    const clone = el.cloneNode(true);
    clone.classList.add('active-print');
    clone.style.display = 'block';
    this.fitToPage(clone);
    return `<style>${this.printCss()}\n${this.PDF_ADDENDUM}</style>${clone.outerHTML}`;
  },

  // Renders whatever is currently inside a print container. The container
  // is populated by the same _populatePrintData the Print button uses, so
  // the downloaded file and the printed page are one document.
  //
  // `onePage`: the document is laid out to fit one page (the Production
  // Sheet), measured in this phone's fonts. The server has none of them, so
  // it may shrink the sheet slightly to keep it on one page rather than
  // spill its closing rule onto a second (pdf_render_service.ONE_PAGE_ZOOMS).
  async _pdfFor(containerId, filename, landscape, onePage) {
    const el = document.getElementById(containerId);
    if (!el) return null;
    this.injectLogo();
    return this._postForBlob({
      html: this.pdfDocumentHtml(el),
      // Only an explicit true. 'auto' is a Print-dialog decision: desktop
      // rotates the printed pivot past 12 columns and downloads it portrait,
      // with the density tier doing the fitting.
      landscape: landscape === true,
      // Same tier desktop's downloadOne sends. This was hard-coded '' on
      // the grounds that the phone only reached narrow documents; it now
      // reaches the ledgers and pivots too.
      density: this.fitDensityFor(el.innerHTML),
      filename,
      onePage: onePage === true
    });
  },

  _pdfName(filename) {
    return filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;
  },

  async download(containerId, filename, opts) {
    const name = this._pdfName(filename);
    // The chooser has closed by now, so without this a render on mobile data
    // was a few seconds of nothing at all -- a stack already says so.
    MApp.Toast.show('Preparing the PDF…');
    const blob = await this._pdfFor(containerId, name, opts && opts.landscape, opts && opts.onePage);
    if (!blob) { this.reportPdfUnavailable(); return false; }
    this.saveBlob(blob, name);
    return true;
  },

  saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoked on a later turn: revoking synchronously cancels the
    // download in some browsers before they have read the blob.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },

  // Feature-detected with a real File, because canShare({files}) is the
  // only reliable test -- navigator.share exists on browsers that cannot
  // take files at all, and desktop Chrome is one of them. A button that
  // opens nothing is worse than a button that is not there.
  canShareFiles() {
    try {
      if (!navigator.share || !navigator.canShare) return false;
      const probe = new File([new Blob([''], { type: 'application/pdf' })], 'p.pdf', { type: 'application/pdf' });
      return navigator.canShare({ files: [probe] });
    } catch (e) {
      return false;
    }
  },

  async share(containerId, filename, opts) {
    const name = this._pdfName(filename);
    MApp.Toast.show('Preparing the PDF…');
    const blob = await this._pdfFor(containerId, name, opts && opts.landscape, opts && opts.onePage);
    if (!blob) { this.reportPdfUnavailable(); return false; }

    // Through _shareFiles, the way a stack shares. The tap that chose Share
    // lapses after about five seconds, and a render that outlasts it is
    // refused (NotAllowedError). That used to end in "Could not share"; now
    // the operator is offered a Share button and the share rides on that
    // press. Dismissing the sheet is still not reported as a failure.
    const file = new File([blob], name, { type: 'application/pdf' });
    return (await this._shareFiles([file], name, false, 'Share PDF')) === 'shared';
  },

  // ── Many documents, one file each ────────────────────────────────────
  // A stack of lots or purchase orders went out of the phone as ONE PDF --
  // every sheet a page of "Production_Sheets_4.pdf" -- where desktop's
  // Download PDFs gives one file per record, each under the name that
  // record always gets. Four lots for four contractors cannot be sent as
  // one attachment. This is desktop's path: the same POST
  // /erp/render-pdf-batch, which renders every document in one request and
  // answers with a ZIP of separately-named PDFs, unpacked here.
  //
  // `documents` is [{ filename, html, landscape }] -- the html already in
  // the self-contained form _pdfFor sends, one document per entry.
  //
  // `combineAs` also asks for every document joined into one PDF of that
  // name, which comes back as one entry more, last (render_batch).
  async _renderMany(documents, zipName, combineAs = null) {
    const sized = documents.map(doc => ({
      ...doc,
      landscape: doc.landscape === true,
      density: doc.density || this.fitDensityFor(doc.html)
    }));
    const body = { documents: sized, zipName };
    if (combineAs) body.combineAs = combineAs;
    const blob = await this._postForBlob(body, '/erp/render-pdf-batch');
    if (!blob) { this.reportPdfUnavailable(); return null; }
    const files = await this.unzip(blob);
    if (!files.length) {
      MApp.Toast.error('The server returned nothing to download.');
      return null;
    }
    return files;
  },

  async downloadMany(documents, zipName) {
    if (!documents || !documents.length) return false;
    MApp.Toast.show(`Preparing ${documents.length} PDF${documents.length === 1 ? '' : 's'}…`);
    const files = await this._renderMany(documents, zipName);
    if (!files) return false;
    files.forEach(f => this.saveBlob(f.blob, f.name));
    MApp.Toast.success(`${files.length} PDF${files.length === 1 ? '' : 's'} downloaded.`);
    return true;
  },

  // Chrome turns down a share of more than ten files, so a longer stack
  // goes either as one joined PDF or in tens -- the operator picks.
  SHARE_MAX_FILES: 10,

  // Desktop's App.Print.combinedShareName: "PRD_261102_All_25.pdf".
  combinedShareName(title, count) {
    return `${title}_All_${count}.pdf`;
  },

  async shareMany(documents, zipName) {
    if (!documents || !documents.length) return false;
    MApp.Toast.show(`Preparing ${documents.length} PDF${documents.length === 1 ? '' : 's'}…`);
    const title = String(zipName || '').replace(/\.zip$/i, '') || 'Documents';
    // More than one share can carry: the server joins them into one PDF as
    // well, in the same render, so either way out is ready on one tap.
    const overLimit = documents.length > this.SHARE_MAX_FILES;
    const rendered = await this._renderMany(documents, zipName,
      overLimit ? this.combinedShareName(title, documents.length) : null);
    if (!rendered) return false;

    const asFile = f => new File([f.blob], f.name, { type: 'application/pdf' });
    // One entry more than was sent is the joined PDF; a server from before
    // it sends none, and the stack goes in tens as it always did.
    const combined = overLimit && rendered.length === documents.length + 1
      ? asFile(rendered.pop())
      : null;
    const files = rendered.map(asFile);

    if (combined) {
      // The pick is a fresh tap, so the share sheet opens on it either way.
      const rounds = Math.ceil(files.length / this.SHARE_MAX_FILES);
      const picked = await MApp.Picker.open({
        title: `${files.length} PDFs ready`,
        searchable: false,
        items: [
          { value: 'one', label: 'Share as one PDF', sublabel: `All ${files.length} in ${combined.name}` },
          {
            value: 'tens',
            label: `Share ${this.SHARE_MAX_FILES} at a time`,
            sublabel: `Separate files, in ${rounds} shares — one share carries ${this.SHARE_MAX_FILES} at most`
          }
        ]
      });
      if (!picked) return false;
      if (picked.value === 'one') {
        return (await this._shareFiles([combined], title, false, `Share ${combined.name}`)) === 'shared';
      }
    }

    const batches = [];
    for (let i = 0; i < files.length; i += this.SHARE_MAX_FILES) {
      batches.push(files.slice(i, i + this.SHARE_MAX_FILES));
    }

    for (let b = 0; b < batches.length; b++) {
      const batch = batches[b];
      const first = b * this.SHARE_MAX_FILES + 1;
      const range = batches.length > 1 ? ` (${first}–${first + batch.length - 1} of ${files.length})` : '';
      const outcome = await this._shareFiles(batch, title, b > 0, `Share ${batch.length} PDF${batch.length === 1 ? '' : 's'}${range}`);
      if (outcome !== 'shared') return false;
    }
    return true;
  },

  // A share sheet opens only inside the few seconds after a tap. The tap
  // that chose Share has usually lapsed by the time the server has
  // rendered a stack, and one share sheet uses its tap up, so every later
  // batch needs one too. Either way the operator is offered a button to
  // press -- the share then rides on that press.
  async _shareFiles(files, title, askFirst, label) {
    const ask = async () => {
      const picked = await MApp.Picker.open({
        title: 'Ready to share',
        searchable: false,
        items: [{ value: 'share', label, sublabel: files.map(f => f.name).join(', ') }]
      });
      return !!picked;
    };

    if (askFirst && !(await ask())) return 'cancelled';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (navigator.canShare && !navigator.canShare({ files })) {
          MApp.Toast.error('This phone cannot share these files together. Use Download PDFs instead.');
          return 'failed';
        }
        await navigator.share({ files, title });
        return 'shared';
      } catch (err) {
        if (err && err.name === 'AbortError') return 'cancelled';
        if (err && err.name === 'NotAllowedError' && attempt === 0) {
          if (!(await ask())) return 'cancelled';
          continue;
        }
        MApp.Toast.error(files.length === 1
          ? 'Could not share this document. It can still be downloaded.'
          : 'Could not share these documents. They can still be downloaded.');
        return 'failed';
      }
    }
    return 'failed';
  },

  // Desktop's App.Print.unzip: the batch endpoint writes its archive with
  // ZIP_STORED (a PDF's streams are compressed already), so reading it
  // needs no inflate -- a DEFLATEd entry is skipped rather than handed
  // over as corrupt bytes.
  async unzip(blob) {
    const view = new DataView(await blob.arrayBuffer());
    const bytes = new Uint8Array(view.buffer);
    const decoder = new TextDecoder();
    const files = [];

    let i = 0;
    while (i + 30 <= bytes.length && view.getUint32(i, true) === 0x04034B50) {
      const method = view.getUint16(i + 8, true);
      const size = view.getUint32(i + 18, true);
      const nameLen = view.getUint16(i + 26, true);
      const extraLen = view.getUint16(i + 28, true);
      const nameAt = i + 30;
      const dataAt = nameAt + nameLen + extraLen;

      if (method === 0) {
        files.push({
          name: decoder.decode(bytes.subarray(nameAt, nameAt + nameLen)),
          blob: new Blob([bytes.subarray(dataAt, dataAt + size)], { type: 'application/pdf' })
        });
      }
      i = dataAt + size;
    }
    return files;
  },

  // A populated print container as the self-contained document the PDF
  // renderer is sent -- what _pdfFor sends for one, captured so a batch can
  // hold many.
  capturePdfDocument(containerId, filename, landscape, onePage) {
    const el = document.getElementById(containerId);
    if (!el) return null;
    this.injectLogo();
    return {
      filename: this._pdfName(filename),
      html: this.pdfDocumentHtml(el),
      landscape: landscape === true,
      density: this.fitDensityFor(el.innerHTML),
      // See _pdfFor.
      onePage: onePage === true
    };
  },

  // A populated print container lifted out as one page of a bulk print job.
  // It sheds its id and every id inside it (two pages in one document would
  // duplicate each, and shadow the real container on the next render), its
  // .print-container class (@media print hides every print container that
  // is not the one printing, and this one now sits INSIDE the bulk
  // container), and its inline display:none.
  liftPage(containerId) {
    const host = document.getElementById(containerId);
    if (!host) return '';
    const page = host.cloneNode(true);
    page.removeAttribute('id');
    page.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    page.classList.remove('print-container');
    page.style.display = 'block';
    return page.outerHTML;
  },

  // One button per card rather than three. Three icons on a list row is
  // most of the row, and two of the three are occasional; the picker is
  // already this app's way of choosing one of a few things.
  //
  // `populate` fills the print container for the record in question --
  // the same call the Print path makes -- so all three actions describe
  // one document.
  // `toggles` are per-document switches -- desktop's Print Options
  // checkboxes, which this shell had nowhere to put. Each is
  // { key, label, on, onLabel, offLabel }; tapping one flips the stored
  // preference and reopens the list, so the state is visible at the moment
  // of choosing rather than buried in a settings screen. The choice is
  // remembered (MApp.Prefs), because somebody who prints POs without rates
  // prints every PO without rates.
  //
  // `separate` makes a stack of records Download and Share as one file per
  // record: { count, noun, zipName, documents(landscape) -> [{ filename,
  // html, landscape }] }. Print still prints the stack as one job through
  // `populate` -- a print dialog produces one document, whatever it is fed.
  //
  // `onePage` rides through to Download and Share -- see _pdfFor.
  async chooseAction({ containerId, filename, title, populate, landscape, toggles, separate, onePage }) {
    const switches = toggles || [];
    const many = separate && separate.count > 1;
    const each = many ? `${separate.count} files, one per ${separate.noun || 'record'}` : '';
    for (;;) {
      const items = [
        { value: 'print', label: 'Print', sublabel: many ? `All ${separate.count} in one print job` : 'Opens the print dialog' },
        { value: 'download', label: many ? 'Download PDFs' : 'Download PDF', sublabel: many ? each : 'Saves a file' }
      ];
      if (this.canShareFiles()) {
        items.push({ value: 'share', label: 'Share', sublabel: many ? each : 'Send it from this phone' });
      }
      switches.forEach((t, i) => items.push({
        value: `toggle:${i}`,
        label: t.on() ? t.onLabel : t.offLabel,
        sublabel: 'Tap to change'
      }));

      const chosen = await MApp.Picker.open({
        title: title || 'Document', items, searchable: false
      });
      if (!chosen) return;
      if (String(chosen.value).startsWith('toggle:')) {
        switches[Number(String(chosen.value).split(':')[1])].flip();
        continue;
      }
      return this._runAction(chosen, { containerId, filename, landscape, populate, separate, onePage });
    }
  },

  // `landscape` may be a function, read at the moment of acting: a
  // document whose orientation is one of its own toggles (the Production
  // Sheet) has to print the way the toggle stands when Print is tapped,
  // not the way it stood when the list opened.
  async _runAction(picked, { containerId, filename, landscape: orientation, populate, separate, onePage }) {
    if (separate && picked.value !== 'print') {
      const landscapeNow = typeof orientation === 'function' ? orientation() : orientation;
      const documents = (await separate.documents(landscapeNow)) || [];
      if (picked.value === 'download') { await this.downloadMany(documents, separate.zipName); return; }
      await this.shareMany(documents, separate.zipName);
      return;
    }

    // Awaited: the challan's populate has to fetch Client Master and
    // Items Master for the consignee's GSTIN and each line's HSN, and an
    // un-awaited populate would print the container before they land.
    if (typeof populate === 'function') await populate();
    const landscape = typeof orientation === 'function' ? orientation() : orientation;
    if (picked.value === 'print') { this.trigger(containerId, filename, { landscape }); return; }
    if (picked.value === 'download') { await this.download(containerId, filename, { landscape, onePage }); return; }
    await this.share(containerId, filename, { landscape, onePage });
  },

  // The stock / Warehouse Pool pivot, into desktop's own template.
  //
  // #print-low-stock-container is in the shared partials/print.html that
  // mobile.html already includes, and PrintTemplates builds its rows -- so
  // this is desktop's document, filled from the phone, rather than a
  // mobile-shaped imitation of it.
  //
  // Landscape 'auto', as desktop's printStockPivot asks: the pivot grows a
  // column per size, so past a dozen of them the long edge of the page
  // helps more than smaller type -- and below that, portrait is right.
  // This was a flat `true`, which the Print path ignored anyway.
  pivot(items, poolItems, { reportType, subtitle, emptyMessage, filename }) {
    const { headerHtml, bodyHtml } = PrintTemplates.stockPivotMarkup(
      items, poolItems, emptyMessage,
      // MApp.Production owns it, not MApp.Util -- same helper desktop's
      // App.Utils exposes, just a different home in this shell.
      { sizeFromOutputItemName: n => MApp.Production.getSizeFromOutputItemName(n) }
    );

    const set = (id, html, asText) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (asText) el.innerText = html; else el.innerHTML = html;
    };

    return this.chooseAction({
      containerId: 'print-low-stock-container',
      filename: filename || 'Report',
      title: reportType || 'Report',
      landscape: 'auto',
      populate: () => {
        set('print-low-stock-header-row', headerHtml);
        set('print-low-stock-body', bodyHtml);
        set('print-low-stock-subtitle', subtitle || '', true);
        set('print-low-stock-report-type', reportType || '', true);
        set('print-low-stock-date', new Date().toLocaleDateString('en-GB'), true);
      }
    });
  },

  // ── Per-record notes ─────────────────────────────────────────────────
  // Desktop renders one self-contained page per record into the shared
  // #print-bulk-container and prints them as a single multi-page job
  // (App.Print.renderBulkPages). This is that, and it exists so the phone
  // can print the Stock Issue Receipt, the Goods Return Note and the
  // Wastage Report as the SAME documents -- it used to print a list of the
  // whole log instead, which is a different document answering a different
  // question and no use to anyone signing for goods.
  //
  // `cellsOwn`: the pages draw their own table cells, so the print rules'
  // baseline cell styling must leave them alone -- the same print-cells-own
  // switch the PO and stock pivot templates carry in their markup. Set or
  // cleared on every job, so one job's choice never outlives it.
  //
  // `toggles` are chooseAction's own per-document switches, passed
  // straight through: a bulk job's pages are built inside populate(), so a
  // switch that changes how a page is laid out (the Production Sheet's
  // Page choice) has to be flipped before the pages exist, which is
  // exactly when chooseAction offers them.
  bulk(records, buildPageHtml, { filename, title, landscape, cellsOwn, toggles, separate } = {}) {
    const list = records || [];
    if (!list.length) {
      MApp.Toast.error('Nothing to print.');
      return;
    }
    return this.chooseAction({
      containerId: 'print-bulk-container',
      filename: filename || 'Document',
      title: title || 'Document',
      landscape,
      toggles,
      separate,
      populate: () => this.fillBulk(list, buildPageHtml, cellsOwn)
    });
  },

  // One page per record into #print-bulk-container. What bulk()'s Print
  // prints, and -- given one record at a time -- what a per-record PDF is
  // captured from, so each file is that record's page of the print job.
  fillBulk(records, buildPageHtml, cellsOwn) {
    const container = document.getElementById('print-bulk-container');
    if (container) container.classList.toggle('print-cells-own', !!cellsOwn);
    const body = document.getElementById('print-bulk-body');
    if (!body) return;
    body.innerHTML = records.map((record, idx) => {
      const pageStyle = idx < records.length - 1
        ? 'page-break-after:always;break-after:page;'
        : '';
      return `<div class="bulk-print-page" style="${pageStyle}">${buildPageHtml(record)}</div>`;
    }).join('');
  },

  // What print-templates.js's three note builders ask for, on top of
  // templateDeps(): the letterhead, which is a logo when one is configured
  // and the company name when it is not.
  noteDeps() {
    return { ...this.templateDeps(), brandHeaderHtml: b => this.brandHeaderHtml(b) };
  },

  // ── Reports ──────────────────────────────────────────────────────────
  // Stock, the low-stock report, the Warehouse Pool, returns, issued stock
  // and wastage are the same document -- a title, what it was taken from,
  // and a table -- so they share one template rather than six near-copies
  // that drift. Desktop prints all of these; mobile could print none of
  // them, which is the gap this closes.
  //
  // Landscape by default: these tables are wider than they are tall, and a
  // six-column report squeezed onto portrait A4 is a report nobody reads.
  report({ title, subtitle, columns, rows, filename, footer, landscape }) {
    const esc = MApp.Util.escapeHtml;
    const cols = columns || [];

    const populate = () => {
      const set = (id, html) => {
        const el = document.getElementById(id);
        if (el) el.innerHTML = html;
      };
      set('print-report-title', esc(title || 'Report'));
      set('print-report-subtitle', esc(subtitle || ''));
      set('print-report-head', `<tr>${cols.map(c => `
        <th style="border:1px solid #bbb;padding:4px 6px;background:#eef3fb;text-align:${c.align || 'left'};">
          ${esc(c.label)}
        </th>`).join('')}</tr>`);

      set('print-report-body', (rows || []).length
        ? rows.map(r => `<tr>${cols.map(c => `
            <td style="border:1px solid #ddd;padding:3px 6px;text-align:${c.align || 'left'};">
              ${esc(String(c.get(r) ?? ''))}
            </td>`).join('')}</tr>`).join('')
        : `<tr><td colspan="${cols.length || 1}" style="border:1px solid #ddd;padding:8px;text-align:center;color:#666;">Nothing to report.</td></tr>`);

      set('print-report-footer', footer ? esc(footer) : '');
    };

    return this.chooseAction({
      containerId: 'print-report-container',
      filename: filename || 'Report',
      title: title || 'Report',
      landscape: landscape !== false,
      populate
    });
  }
};

// Cross-tab one-shot pre-filters set by Home's stat tiles, consumed and
// cleared by the target tab's own mount().
MApp.State = {
  stockFilter: '',
  // 'pool' sends the Stock tab to its Warehouse Pool pane on the next
  // mount. Read and cleared there, same as the filters below.
  stockView: '',
  productionFilter: '',
  dispatchFilter: '',
  lastDashboard: null // cached getMobileDashboard() payload, reused by the More tab's About row
};

// ================================================================
// HOME LAYOUT — which figures and charts Home shows.
//
// Home shipped with three fixed tiles. They are the right three for most
// people and the wrong three for anyone whose job is contractor
// payables, or purchase orders, or watching a queue drain. The numbers
// all existed; the choice did not.
//
// The blocks below declare which endpoint feeds them, and that is the
// whole reason this file is careful. getMobileDashboard is three numbers
// and is offline-cached; getDashboardData is the full set and is not
// cheap -- Home has always used the small one deliberately. So the cost
// follows the choice: pick only default tiles and Home makes exactly the
// request it always did. Pick anything else and it additionally asks for
// the full payload, renders the cheap tiles first, and fills the rest in
// when they land.
// ================================================================
MApp.HomeLayout = {
  KEY: 'maharaja-erp-mobile-home-blocks',

  // source: 'mobile' -- in getMobileDashboard, cached, free
  //         'full'   -- needs getDashboardData
  BLOCKS: [
    // ── Figures ────────────────────────────────────────────────────────
    { key: 'pendingProduction', group: 'Production', label: 'Pending production',
      source: 'mobile', kind: 'tile', accent: 'mb-accent-blue',
      value: d => d.pendingProductionCount || 0, tab: 'production' },
    { key: 'inProgressProduction', group: 'Production', label: 'In progress',
      source: 'full', kind: 'tile', accent: 'mb-accent-blue',
      value: d => (d.kpis || {}).inProgressProductionCount || 0, tab: 'production' },
    { key: 'queuedProduction', group: 'Production', label: 'Queued',
      source: 'full', kind: 'tile',
      value: d => (d.kpis || {}).queuedProductionCount || 0, tab: 'production' },
    { key: 'oldestPending', group: 'Production', label: 'Oldest pending lot',
      source: 'full', kind: 'tile', accent: 'mb-accent-red',
      value: d => (d.kpis || {}).oldestPendingProductionDays || 0, unit: 'days',
      tab: 'production' },

    { key: 'todaysDispatches', group: 'Dispatch', label: 'Today’s dispatches',
      source: 'mobile', kind: 'tile', accent: 'mb-accent-safety',
      value: d => d.todaysDispatchCount || 0, tab: 'dispatch' },
    { key: 'readyToDispatch', group: 'Dispatch', label: 'Ready to dispatch',
      source: 'full', kind: 'tile', accent: 'mb-accent-safety',
      value: d => (d.kpis || {}).readyToDispatchUnits || 0, unit: 'units',
      tab: 'dispatch' },

    { key: 'lowStock', group: 'Stock', label: 'Low-stock alerts',
      source: 'mobile', kind: 'tile', wide: true,
      value: d => d.lowStockCount || 0, alertWhenPositive: true, tab: 'stock' },
    { key: 'lowStockDeficit', group: 'Stock', label: 'Total shortfall',
      source: 'full', kind: 'tile',
      value: d => (d.kpis || {}).lowStockTotalDeficit || 0, unit: 'units', tab: 'stock' },

    { key: 'openPos', group: 'Money', label: 'Open POs',
      source: 'full', kind: 'tile',
      value: d => (d.kpis || {}).openPoCount || 0,
      sub: d => MApp.Util.formatCurrency((d.kpis || {}).openPoValue || 0) },
    { key: 'billsThisMonth', group: 'Money', label: 'Bills this month',
      source: 'full', kind: 'tile',
      value: d => (d.kpis || {}).billsThisMonthCount || 0,
      sub: d => MApp.Util.formatCurrency((d.kpis || {}).billsThisMonthValue || 0) },
    { key: 'contractorPayables', group: 'Money', label: 'Contractor payables',
      source: 'full', kind: 'tile', accent: 'mb-accent-red', wide: true,
      value: d => MApp.Util.formatCurrency((d.kpis || {}).contractorPayablesDue || 0),
      sub: d => `${(d.kpis || {}).contractorPayablesCount || 0} contractor(s)` },

    // ── Charts ─────────────────────────────────────────────────────────
    // Drawn as inline SVG from data the server already returns. No
    // charting library: this app self-hosts everything because it runs on
    // factory LANs with no reliable internet, and the service worker only
    // caches same-origin /static/erp/ URLs.
    { key: 'dispatchTrend', group: 'Charts', label: 'Dispatch, last 30 days',
      source: 'full', kind: 'chart', chart: 'sparkline',
      series: d => d.dispatchTrend || [] },
    // The desktop dashboard's Process WIP Pipeline, drawn here rather than
    // ported: desktop reaches for Chart.js from a CDN, and this app has no
    // charting library on purpose -- it runs on factory LANs with no
    // reliable internet and the worker only caches same-origin URLs. Same
    // question, same numbers, inline SVG.
    //
    // Small multiples, one ring per Process Type, because the two
    // questions asked of this section are different sizes: which part of
    // the shop is loaded, and which process inside it. A single ring
    // answers the first and buries the second.
    { key: 'wipPipeline', group: 'Charts', label: 'Process WIP pipeline',
      source: 'full', kind: 'chart', chart: 'donuts',
      series: d => MApp.Home._stageBands(d.pipeline, d.upcoming) },
    // A pie is a claim that the slices add up to something -- so each of
    // these three is parts of a whole, and each says what its whole is.
    // The two whose rows the server truncates pass a `total` as well, and
    // the remainder becomes an explicit Other slice: a pie of the top
    // five drawn as if it were everything is a lie about proportion.
    { key: 'productionMix', group: 'Charts', label: 'Lots by status',
      source: 'full', kind: 'chart', chart: 'pie',
      // A GROUP BY over every lot: already the whole, nothing withheld.
      series: d => (d.productionStatusBreakdown || [])
        .map(r => ({ label: r.status, value: r.count })) },
    { key: 'lowStockWorst', group: 'Charts', label: 'Where the shortfall is',
      source: 'full', kind: 'chart', chart: 'pie',
      total: d => (d.kpis || {}).lowStockTotalDeficit || 0,
      series: d => (d.lowStockItems || [])
        .map(r => ({ label: `${r.name}${r.size ? ' · ' + r.size : ''}`, value: r.deficit })) },
    { key: 'payablesByContractor', group: 'Charts', label: 'Payables by contractor',
      source: 'full', kind: 'chart', chart: 'pie', money: true,
      total: d => (d.kpis || {}).contractorPayablesDue || 0,
      series: d => (d.contractorPayables || [])
        .map(r => ({ label: MApp.Util.formatNameCase(r.contractorName), value: r.balanceDue })) }
  ],

  // The three Home has always shown. Anyone who never opens the picker
  // keeps exactly the screen -- and exactly the one request -- they had.
  // Deliberately all-cheap: every default comes from getMobileDashboard,
  // so Home stays instant and still renders offline.
  //
  // A chart was tried here and taken out again. Any chart is source:'full',
  // which would put getDashboardData on the critical path of every Home
  // visit and leave the tiles blank offline -- a poor trade in an app whose
  // whole offline design exists because it runs on factory LANs. The charts
  // now live on the full dashboard, which already pays for that payload;
  // Home still offers them through Choose figures for anyone who wants one.
  DEFAULTS: ['pendingProduction', 'todaysDispatches', 'lowStock'],

  block(key) {
    return this.BLOCKS.find(b => b.key === key) || null;
  },

  read() {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(this.KEY) || 'null'); } catch (e) { stored = null; }
    // Absent or malformed means never chosen, which is what gets the
    // defaults. A valid EMPTY array is a choice -- somebody who wants
    // only the activity list -- and is honoured, not quietly refilled.
    if (!Array.isArray(stored)) return this.DEFAULTS.slice();
    // Filtered through the catalogue: a key from an older build that no
    // longer exists must not leave a hole in the render.
    return stored.filter(k => this.block(k));
  },

  write(keys) {
    try { localStorage.setItem(this.KEY, JSON.stringify(keys)); } catch (e) { /* storage inaccessible */ }
  },

  selected() {
    // Rendered in catalogue order rather than pick order, so the grid
    // keeps a stable shape and related figures stay together.
    const chosen = new Set(this.read());
    return this.BLOCKS.filter(b => chosen.has(b.key));
  },

  // True when anything chosen needs the expensive payload. This is the
  // question Home asks before deciding to make a second request.
  needsFullData() {
    return this.selected().some(b => b.source === 'full');
  },

  // ── The picker ───────────────────────────────────────────────────────
  open() {
    this._draft = new Set(this.read());
    this.render();
    MApp.Sheet.open('sheet-home-layout');
  },

  close() { MApp.Sheet.close('sheet-home-layout'); },

  toggle(key) {
    if (!this.block(key)) return;
    if (this._draft.has(key)) this._draft.delete(key);
    else this._draft.add(key);
    this.render();
  },

  reset() {
    this._draft = new Set(this.DEFAULTS);
    this.render();
  },

  render() {
    const body = document.getElementById('home-layout-body');
    if (!body) return;

    const groups = [];
    this.BLOCKS.forEach(b => {
      let g = groups.find(x => x.name === b.group);
      if (!g) { g = { name: b.group, blocks: [] }; groups.push(g); }
      g.blocks.push(b);
    });

    body.innerHTML = groups.map(g => `
      <div class="mapp-section-label">${MApp.Util.escapeHtml(g.name)}</div>
      ${g.blocks.map(b => {
    const on = this._draft.has(b.key);
    return `
        <button type="button" class="mb-card mb-card-tappable" data-block-toggle="${MApp.Util.escapeHtml(b.key)}">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(b.label)}</div>
              ${b.source === 'full'
    ? '<div class="mb-card-sub">Needs the full dashboard — a slower load</div>'
    : '<div class="mb-card-sub">Always loaded, works offline</div>'}
            </div>
            <span class="mb-chip${on ? ' mb-chip-completed' : ''}">${on ? 'Shown' : 'Hidden'}</span>
          </div>
        </button>`;
  }).join('')}
    `).join('');

    body.querySelectorAll('[data-block-toggle]').forEach(btn => {
      btn.addEventListener('click', () => this.toggle(btn.dataset.blockToggle));
    });

    const note = document.getElementById('home-layout-note');
    if (note) {
      const heavy = [...this._draft].filter(k => (this.block(k) || {}).source === 'full').length;
      note.textContent = heavy
        ? `${heavy} of these need the full dashboard, so Home will take a moment longer and those tiles will not be there offline.`
        : 'All of these come from the small payload Home already caches, so it stays instant and works offline.';
    }
  },

  save() {
    // An empty Home is a real choice -- somebody who only wants the
    // activity list -- so it is allowed rather than silently refilled.
    this.write([...this._draft]);
    this.close();
    MApp.Home.mount();
  }
};

// ================================================================
// HOME
// ================================================================
MApp.Home = {
  async mount() {
    this.renderGreeting();
    this._dropEmptySections();
    // Before the await: the shortcuts are read from localStorage and owe
    // the network nothing, so they should be tappable while the figures are
    // still loading -- and they are the fastest route out of Home.
    MApp.Shortcuts.render();

    // Home without the figures is the launcher above and nothing else, so
    // there is nothing to fetch.
    if (!MApp.Access.seesFigures()) return;

    const statsEl = document.getElementById('home-stats');
    const activityEl = document.getElementById('home-activity');

    // The figures and the dashboard keep the room they took last time, so
    // what is below them does not jump when they fill in (see _holdHeight).
    this._holdHeight('home-stats');
    this._holdHeight('home-dashboard', '100vh');

    // The last figures this phone was given, on screen while the server
    // answers. Home used to stay skeletons until it did -- and on a cold
    // morning (2026-11-06) the server took 66 and 117 s and then failed, so
    // the first screen of the day was blank and then an error. Not awaited:
    // the request below goes out at the same moment, and the live figures
    // never wait for the stored ones.
    const gen = (this._mountGen = (this._mountGen || 0) + 1);
    const lastShown = this._paintLastFigures(gen);

    // The full dashboard is asked for together with the small figures, not
    // after them. It is drawn after them, as before -- the order on screen
    // is unchanged -- but the two waits now overlap instead of adding up:
    // the dashboard's numbers arrived a whole request later than they had
    // to (0.7 s + 1.0 s in the lab, 2026-11-14). The empty catch only keeps
    // a failure quiet if nothing below gets as far as awaiting it;
    // _loadFullData still sees the failure and says so.
    const fullRequest = MApp.Api.call('getDashboardData');
    fullRequest.catch(() => {});

    try {
      const res = await MApp.Api.callCached('getMobileDashboard');
      if (!res || !res.success) {
        await this._liveFiguresFailed(gen, lastShown, res && res.message, statsEl, activityEl);
        return;
      }
      this._doneGen = gen;
      MApp.State.lastDashboard = res.data || {};
      // With the full figures this page already holds, as _loadFullData
      // merges them: a chosen full-dashboard tile showed 0 until they came.
      this.render({ ...MApp.State.lastDashboard, ...(this._full || {}) }, res._offlineCachedAt,
        { settle: this._paintedGen === gen });
      this._setFreshness('');

      // Always now: the whole dashboard lives on this screen, so the full
      // payload is always wanted. The order is what keeps that affordable
      // -- the cached three-number payload has already painted the chosen
      // figures and the activity list above, so this fills in beneath a
      // screen that is already useful rather than holding it blank.
      //
      // Offline it simply never arrives, and _markFullBlocksUnavailable
      // says so in place of the dashboard rather than leaving skeletons
      // pulsing at somebody forever.
      //
      // In a frame of its own, once the figures above are on screen. When
      // both answers are already in hand -- the read cache on a quick return
      // to Home, the page's own early requests at start-up -- the dashboard
      // (5,800 px of it on a phone) was otherwise laid out in the same frame
      // as the tap or the start-up: a tap on Home took 190-210 ms and the
      // tablet's start-up frame 370-600 ms (lab, 2026-11-17).
      await MApp.Util.afterPaint();
      await this._loadFullData(fullRequest);
    } catch (err) {
      await this._liveFiguresFailed(gen, lastShown, err && err.message, statsEl, activityEl);
    }
  },

  // Paints the copy callCached last stored, dimmed, with its age beside
  // today's date. Resolves true if it painted something.
  //
  // Nothing on the screen moves when the live figures replace it: the same
  // tiles and rows in the same places, the age in the date line, which
  // never wraps -- so this costs no layout shift (CLS).
  async _paintLastFigures(gen) {
    let hit;
    try { hit = await OfflineCache.get('getMobileDashboard'); } catch { hit = null; }
    const cached = hit && hit.response;
    // Never over what the server has already answered (figures or an
    // error), nor over a newer visit to Home.
    if (!cached || !cached.success || this._doneGen >= gen || gen !== this._mountGen) return false;

    // A copy from an earlier day knows nothing about today's dispatches:
    // that tile waits for the live figure rather than showing yesterday's
    // under "Today's".
    const sameDay = new Date(hit.cachedAt).toDateString() === new Date().toDateString();
    this.render({ ...(cached.data || {}), ...(this._full || {}) }, null,
      { stale: true, pendingKeys: sameDay ? [] : ['todaysDispatches'] });
    this._setFreshness(`figures from ${MApp.Util.relativeTime(hit.cachedAt)}, updating…`);
    this._paintedGen = gen;
    return true;
  },

  async _liveFiguresFailed(gen, lastShown, message, statsEl, activityEl) {
    // A stored copy still being read gets a moment, not forever.
    const shown = await Promise.race([lastShown, new Promise(r => setTimeout(() => r(false), 1000))]);
    this._doneGen = gen;
    if (gen !== this._mountGen) return; // a newer visit to Home owns the screen
    // Nothing more is coming to fill the room that was being held.
    this._releaseHeight('home-stats', false);
    this._releaseHeight('home-dashboard', false);
    if (!shown) {
      MApp.Util.renderError(statsEl, message, () => this.mount());
      if (activityEl) activityEl.innerHTML = '';
      return;
    }
    // The last figures stay up, labelled as old; the error is a toast, so
    // it covers nothing and moves nothing.
    this._setFreshness('figures could not be updated');
    MApp.Toast.action(message || 'Could not update the figures.', 'Retry', () => this.mount());
  },

  // The note after today's date: how old the figures on screen are.
  _setFreshness(text) {
    const dateEl = document.getElementById('home-date');
    if (!dateEl) return;
    let note = dateEl.querySelector('.mapp-home-freshness');
    if (!text) {
      if (note) note.remove();
      return;
    }
    if (!note) {
      note = document.createElement('span');
      note.className = 'mapp-home-freshness';
      dateEl.appendChild(note);
    }
    note.textContent = ` · ${text}`;
  },

  // A heading over nothing reads as something failed to load.
  _dropEmptySections() {
    const quick = document.getElementById('home-quick');
    if (quick && !quick.querySelector('button')) quick.remove();
    const note = document.getElementById('home-no-pages');
    if (!note) return;
    if (MApp.Access.hasNoPages()) note.hidden = false;
    else note.remove();
  },

  // Fills in the blocks that were rendered as placeholders. Failing here
  // is not failing the screen: the cheap tiles and the activity list are
  // already up, and offline this request simply will not arrive.
  //
  // `request` is the one mount() already sent; the Retry on a failed
  // dashboard calls this with nothing and sends its own.
  async _loadFullData(request) {
    try {
      const res = await (request || MApp.Api.call('getDashboardData'));
      if (!res || !res.success) { this._markFullBlocksUnavailable(); return; }
      this._full = res.data || {};
      const merged = { ...MApp.State.lastDashboard, ...this._full };
      this.renderBlocks(merged);
      // The chosen figures are complete now, charts included.
      this._releaseHeight('home-stats');
      MApp.Dashboard.render(merged);
    } catch (err) {
      this._markFullBlocksUnavailable();
    }
  },

  // ── Keeping the page still while it fills ──────────────────────────
  // The dashboard is drawn into the middle of this screen a moment after
  // the screen itself, and it is long. On a phone what it pushed down was
  // already off the bottom; on a tablet "Recent activity" sat in plain
  // view under two placeholder cards and was thrown off the screen when
  // the dashboard arrived -- a layout shift of 0.33, where anything over
  // 0.25 is rated poor (lab, 800x1280, 2026-11-14).
  //
  // So a block that fills in late is held open at the height it had the
  // last time it was drawn on a screen this wide, and what is below it
  // starts where it will end up. The very first time there is no height
  // to go by: the dashboard is then held to one screenful, which keeps
  // everything after it below the fold until it has arrived.
  HEIGHTS_KEY: 'maharaja-erp-mobile-home-heights',

  _heights() {
    try { return JSON.parse(localStorage.getItem(this.HEIGHTS_KEY)) || {}; } catch { return {}; }
  },

  // Which screen, and which way up it is held: the heights differ. Read
  // from `screen`, not from the window -- asking a phone's window for its
  // size makes it lay the page out on the spot, in the middle of the tap
  // that opened Home.
  _heightKey(id) { return `${id}@${screen.width}x${screen.height}`; },

  // `firstTime` is what to hold the block to before any height is known.
  _holdHeight(id, firstTime) {
    const el = document.getElementById(id);
    if (!el) return;
    const known = Number(this._heights()[this._heightKey(id)]) || 0;
    const hold = known > 0 ? `${Math.round(known)}px` : (firstTime || '');
    if (hold) el.style.minHeight = hold;
  },

  // The block has what it is going to have. `remember` is false when that
  // is an error or nothing at all, which says nothing about its real size.
  _releaseHeight(id, remember = true) {
    const el = document.getElementById(id);
    if (!el) return;
    el.style.minHeight = '';
    if (!remember) return;
    // Measured once the frame that shows it has been laid out and drawn --
    // the task after the animation frame -- when reading a height costs
    // nothing. Asked for here, the browser would lay the page out on the
    // spot, and then again for the frame; asked for inside the animation
    // frame, it lays it out there, inside a script, which then counts as a
    // long task where the same work in the frame does not.
    const measure = () => {
      if (!el.isConnected) return;
      const height = Math.round(el.getBoundingClientRect().height);
      if (!(height > 0)) return;
      const heights = this._heights();
      const key = this._heightKey(id);
      if (heights[key] === height) return;
      heights[key] = height;
      try { localStorage.setItem(this.HEIGHTS_KEY, JSON.stringify(heights)); } catch { /* storage inaccessible */ }
    };
    const afterTheFrame = () => setTimeout(measure, 0);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(afterTheFrame);
    else afterTheFrame();
  },

  _markFullBlocksUnavailable() {
    this._releaseHeight('home-stats', false);
    this._releaseHeight('home-dashboard', false);
    document.querySelectorAll('[data-block-pending]').forEach(el => {
      const val = el.querySelector('.mb-stat-tile-value');
      if (val) val.textContent = '—';
      const chart = el.querySelector('.mapp-chart-body');
      if (chart) chart.innerHTML = '<div class="mb-text-sm mb-text-steel">Not available offline.</div>';
    });
    // The dashboard is the bulk of this screen now, so leaving its
    // skeletons pulsing would read as "still loading" indefinitely. It says
    // what happened and offers the retry instead.
    const dash = document.getElementById(MApp.Dashboard.CONTAINER_ID);
    if (dash) {
      MApp.Util.renderError(dash, 'The dashboard needs a connection.', () => this._loadFullData());
    }
  },

  // opts.stale: the last stored copy, painted dimmed while the live one
  // loads (see _paintLastFigures); opts.pendingKeys: blocks that copy cannot
  // answer; opts.settle: the live figures replacing that copy, which are in
  // the same places already and so skip the entrance animation.
  render(data, offlineCachedAt, opts = {}) {
    const statsEl = document.getElementById('home-stats');
    if (statsEl) {
      const banner = offlineCachedAt ? MApp.Util.offlineBannerHtml(offlineCachedAt) : '';
      statsEl.innerHTML = banner + '<div class="mb-stat-grid" id="home-blocks"></div>';
      statsEl.classList.toggle('mapp-home-stale', !!opts.stale);
      this.renderBlocks(data, opts.pendingKeys);
    }

    const activityEl = document.getElementById('home-activity');
    if (activityEl) {
      activityEl.classList.toggle('mapp-home-stale', !!opts.stale);
      const entrance = opts.settle ? '' : ' mb-stagger-in';
      const activity = data.recentActivity || [];
      if (activity.length === 0) {
        MApp.Util.renderEmpty(activityEl, {
          title: 'No activity yet',
          body: 'Production lots and dispatches will show up here as they happen.'
        });
      } else {
        activityEl.innerHTML = activity.map((a, i) => {
          const isDispatch = a.type === 'dispatch';
          const icon = isDispatch
            ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="7" width="14" height="10" rx="1"/><path d="M15 10h4l3 3v4h-7z"/><circle cx="6" cy="19" r="1.6"/><circle cx="17.5" cy="19" r="1.6"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l6-3.5-6-3.5z"/></svg>';
          return `
          <div class="mb-card${entrance}" style="--i:${i};">
            <div class="mb-activity-row">
              <div class="mb-activity-icon ${isDispatch ? 'mb-accent-safety' : 'mb-accent-blue'}">${icon}</div>
              <div class="mb-activity-body">
                <div class="mb-card-row">
                  <span class="mb-card-title">${MApp.Util.escapeHtml(a.title)}</span>
                  <span class="mb-text-sm mb-text-steel">${MApp.Util.formatDateDisplay(a.dateRaw)}</span>
                </div>
                <div class="mb-card-sub">${MApp.Util.escapeHtml(a.subtitle)}</div>
              </div>
            </div>
          </div>`;
        }).join('');
      }
    }
  },

  // ── The chosen blocks ──────────────────────────────────────────────
  // Re-run twice on a customised Home: once with the small payload, once
  // more when the full one lands. A block whose source has not arrived
  // yet draws its frame and a dash rather than a zero -- "we do not know
  // yet" and "there are none" are different answers, and on a dashboard
  // the difference is the whole point.
  renderBlocks(data, pendingKeys = []) {
    const host = document.getElementById('home-blocks');
    if (!host) return;

    const blocks = MApp.HomeLayout.selected();
    if (blocks.length === 0) {
      host.innerHTML = `
        <div class="mb-card" style="grid-column:1 / -1;">
          <div class="mb-card-sub">No figures chosen.
            <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" onclick="MApp.HomeLayout.open()">Pick some</button>.
          </div>
        </div>`;
      return;
    }

    const ready = key => key !== 'full' || !!this._full;

    host.innerHTML = blocks.map(b => {
      const pending = !ready(b.source) || pendingKeys.includes(b.key);
      const attrs = pending ? ' data-block-pending="1"' : '';
      return b.kind === 'chart'
        ? this._chartHtml(b, data, pending, attrs)
        : this._tileHtml(b, data, pending, attrs);
    }).join('');

    host.querySelectorAll('[data-block-tab]').forEach(el => {
      el.addEventListener('click', () => this.goTo(el.dataset.blockTab));
    });
  },

  _tileHtml(b, data, pending, attrs) {
    const value = pending ? '—' : b.value(data);
    const sub = !pending && b.sub ? b.sub(data) : '';
    const alert = b.alertWhenPositive && !pending && Number(value) > 0;
    const accent = alert ? ' mb-accent-red' : (b.accent ? ' ' + b.accent : '');
    const tag = b.tab ? 'button' : 'div';
    const tabAttr = b.tab ? ` type="button" data-block-tab="${MApp.Util.escapeHtml(b.tab)}"` : '';
    return `
      <${tag} class="mb-stat-tile${accent}"${b.wide ? ' style="grid-column:1 / -1;"' : ''}${tabAttr}${attrs}>
        <div class="mb-stat-tile-top">
          <span class="mb-stat-tile-label">${MApp.Util.escapeHtml(b.label)}</span>
        </div>
        <div class="mb-stat-tile-value${alert ? ' mb-alert' : ''}">${MApp.Util.escapeHtml(String(value))}</div>
        ${sub ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(sub)}</div>` : ''}
        ${!pending && b.unit ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(b.unit)}</div>` : ''}
      </${tag}>`;
  },

  _chartHtml(b, data, pending, attrs) {
    const body = pending
      ? '<div class="mb-skel mb-skel-line" style="width:100%;height:48px;"></div>'
      : (b.chart === 'sparkline'
        ? this._sparkline(b.series(data))
        : b.chart === 'donuts'
          ? this._donuts(b.series(data))
          // `total` is how a block declares that its rows are a top-N and
          // names the real whole they came out of.
          : this._pie(b.series(data), { money: b.money, total: b.total ? b.total(data) : 0 }));
    return `
      <div class="mb-card mapp-chart" style="grid-column:1 / -1;"${attrs}>
        <div class="mb-stat-tile-label">${MApp.Util.escapeHtml(b.label)}</div>
        <div class="mapp-chart-body mb-mt-2">${body}</div>
      </div>`;
  },

  // Inline SVG, no library: this app self-hosts everything because it
  // runs on factory LANs with no reliable internet, and the service
  // worker only caches same-origin /static/erp/ URLs.
  //
  // aria-hidden with a text summary beside it, rather than a chart that
  // announces 30 unlabelled numbers: the shape is for eyes, the total
  // and the peak are what a screen reader can actually use.
  _sparkline(series) {
    const points = (series || []).map(p => Number(p.qty) || 0);
    if (points.length < 2) return '<div class="mb-text-sm mb-text-steel">Not enough days yet.</div>';

    const max = Math.max(...points, 1);
    const w = 100, h = 32;
    const step = w / (points.length - 1);
    const path = points
      .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(2)},${(h - (v / max) * h).toFixed(2)}`)
      .join(' ');
    const total = points.reduce((a, v) => a + v, 0);
    const peak = Math.max(...points);

    return `
      <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="mapp-spark" aria-hidden="true">
        <path d="${path}" fill="none" stroke="var(--mb-safety)" stroke-width="1.5"
              vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/>
      </svg>
      <div class="mb-card-sub mb-mt-2">${MApp.Util.formatQty(total)} units over ${points.length} days · peak ${MApp.Util.formatQty(peak)}</div>`;
  },

  // Slice colours come from the enamel palette, which keeps the same
  // paint codes in both themes (see mobile_contrast.test.js) -- so a
  // slice does not change meaning when the theme does. Six, then Other:
  // past that the wedges are thinner than a fingertip and the legend is
  // doing all the work anyway.
  PIE_COLOURS: [
    'var(--mb-enamel-blue)', 'var(--mb-enamel-green)', 'var(--mb-enamel-amber)',
    'var(--mb-enamel-red)', 'var(--mb-enamel-slate)', 'var(--mb-safety)'
  ],
  PIE_MAX_SLICES: 6,

  /**
   * A pie is a claim that the slices add up to something, so this needs
   * to be told what the whole IS. Two of the three callers hand it rows
   * the server has already truncated to a top-N; `total` is that set's
   * real sum, and the difference becomes an explicit Other slice. A pie
   * of the top five drawn as if it were everything is not a simplified
   * chart, it is a wrong one -- every percentage on it would be inflated.
   */
  // Process WIP, folded into one band per Process Type.
  //
  // Mirrors desktop's App.Dashboard._stageBands deliberately, including the
  // two judgements that are easy to get wrong: a process whose type was
  // never set still appears, under "Other", because dropping it would
  // silently lose stock from the totals; and the busiest band comes first,
  // because the question this answers is which part of the shop is loaded
  // and the answer belongs where the eye starts.
  _stageBands(pipeline, upcoming) {
    const byProcess = new Map();
    const merge = (stages, key) => (stages || []).forEach(stage => {
      const id = stage.processId;
      const row = byProcess.get(id) || {
        processId: id,
        processName: stage.processName || id,
        processType: String(stage.processType || '').trim(),
        sequence: MApp.Util.toNumber(stage.sequence),
        wip: 0,
        queued: 0
      };
      row.processType = row.processType || String(stage.processType || '').trim();
      row[key] = MApp.Util.toNumber(stage.totalQty);
      byProcess.set(id, row);
    });
    merge(pipeline, 'wip');
    merge(upcoming, 'queued');

    const bands = new Map();
    [...byProcess.values()]
      .filter(r => r.wip + r.queued > 0)
      .sort((a, b) => a.sequence - b.sequence)
      .forEach(row => {
        const name = row.processType || 'Other';
        if (!bands.has(name)) bands.set(name, { name, total: 0, slices: [] });
        const band = bands.get(name);
        band.slices.push({ label: row.processName, value: row.wip + row.queued });
        band.total += row.wip + row.queued;
      });

    return [...bands.values()].sort((a, b) => b.total - a.total);
  },

  // One ring per band, its processes as the slices.
  //
  // A ring rather than a pie because each carries a number in the middle:
  // the band's own total is the thing being compared BETWEEN cards, and a
  // solid pie has nowhere to put it.
  _donuts(bands) {
    const rows = (bands || []).filter(b => b && b.total > 0);
    if (!rows.length) {
      return '<div class="mb-text-sm mb-text-steel">No open production lots at any stage.</div>';
    }

    const R = 42, HOLE = 26, C = 46;
    const point = (frac, radius) => {
      const a = frac * Math.PI * 2 - Math.PI / 2;
      return [(C + radius * Math.cos(a)).toFixed(3), (C + radius * Math.sin(a)).toFixed(3)];
    };

    return `<div class="mapp-donut-grid">${rows.map(band => {
      let acc = 0;
      const arcs = band.slices.map((s, i) => {
        const frac = s.value / band.total;
        const fill = this.PIE_COLOURS[i % this.PIE_COLOURS.length];
        // One process filling the band: start and end coincide and an arc
        // between identical points draws nothing, so draw the ring itself.
        if (frac >= 0.9999) {
          return `<path d="M${C},${C - R} A${R},${R} 0 1,1 ${C - 0.01},${C - R} Z
                           M${C},${C - HOLE} A${HOLE},${HOLE} 0 1,0 ${C + 0.01},${C - HOLE} Z"
                        fill="${fill}" fill-rule="evenodd"/>`;
        }
        const [ox1, oy1] = point(acc, R);
        const [ih1, iv1] = point(acc, HOLE);
        acc += frac;
        const [ox2, oy2] = point(acc, R);
        const [ih2, iv2] = point(acc, HOLE);
        const large = frac > 0.5 ? 1 : 0;
        return `<path d="M${ox1},${oy1} A${R},${R} 0 ${large},1 ${ox2},${oy2} L${ih2},${iv2} A${HOLE},${HOLE} 0 ${large},0 ${ih1},${iv1} Z" fill="${fill}"/>`;
      }).join('');

      // The existing pie legend classes, not new ones: these rows are the
      // same object and should not drift apart visually.
      const legend = band.slices.map((s, i) => `
        <div class="mapp-pie-row">
          <span class="mapp-pie-swatch" style="background:${this.PIE_COLOURS[i % this.PIE_COLOURS.length]};"></span>
          <span class="mapp-pie-label">${MApp.Util.escapeHtml(s.label)}</span>
          <span class="mapp-pie-value">${MApp.Util.formatQty(s.value)}</span>
        </div>`).join('');

      return `
        <div class="mapp-donut-card">
          <div class="mb-stat-tile-label">${MApp.Util.escapeHtml(band.name)}</div>
          <svg viewBox="0 0 ${C * 2} ${C * 2}" class="mapp-donut" role="img"
               aria-label="${MApp.Util.escapeHtml(band.name)}: ${MApp.Util.formatQty(band.total)} in progress or pending">
            ${arcs}
            <text x="${C}" y="${C}" text-anchor="middle" dominant-baseline="central"
                  class="mapp-donut-total" font-size="18">${MApp.Util.formatQty(band.total)}</text>
          </svg>
          <div class="mapp-pie-legend">${legend}</div>
        </div>`;
    }).join('')}</div>`;
  },

  _pie(series, opts) {
    const o = opts || {};
    const fmt = v => (o.money ? MApp.Util.formatCurrency(v) : MApp.Util.formatQty(v));

    let rows = (series || [])
      .map(r => ({ label: String(r.label || ''), value: Number(r.value) || 0 }))
      .filter(r => r.value > 0)
      .sort((a, b) => b.value - a.value);

    if (rows.length === 0) return '<div class="mb-text-sm mb-text-steel">Nothing to show.</div>';

    // Anything past the sixth slice, plus whatever the server held back,
    // is one Other wedge rather than a fringe of unreadable slivers.
    let other = 0;
    if (rows.length > this.PIE_MAX_SLICES) {
      other += rows.slice(this.PIE_MAX_SLICES).reduce((a, r) => a + r.value, 0);
      rows = rows.slice(0, this.PIE_MAX_SLICES);
    }
    const shown = rows.reduce((a, r) => a + r.value, 0);
    const declared = Number(o.total) || 0;
    if (declared > shown + other + 0.0001) other += declared - shown - other;
    if (other > 0.0001) rows.push({ label: 'Other', value: other, isOther: true });

    const total = rows.reduce((a, r) => a + r.value, 0);
    if (total <= 0) return '<div class="mb-text-sm mb-text-steel">Nothing to show.</div>';

    const R = 50, C = 52; // radius, centre -- 2px of margin for the stroke
    const point = frac => {
      // Start at twelve o'clock and go clockwise, which is how a pie is
      // read. -PI/2 rotates the zero angle up from three o'clock.
      const a = frac * Math.PI * 2 - Math.PI / 2;
      return [(C + R * Math.cos(a)).toFixed(3), (C + R * Math.sin(a)).toFixed(3)];
    };

    let acc = 0;
    const wedges = rows.map((r, i) => {
      const frac = r.value / total;
      const fill = r.isOther ? 'var(--mb-steel-light)' : this.PIE_COLOURS[i % this.PIE_COLOURS.length];
      // A single slice covering the whole circle has identical start and
      // end points, and an arc between two identical points draws
      // nothing at all. It is a circle, so draw a circle.
      if (frac >= 0.9999) {
        return `<circle cx="${C}" cy="${C}" r="${R}" fill="${fill}"/>`;
      }
      const [x1, y1] = point(acc);
      acc += frac;
      const [x2, y2] = point(acc);
      const large = frac > 0.5 ? 1 : 0;
      return `<path d="M${C},${C} L${x1},${y1} A${R},${R} 0 ${large},1 ${x2},${y2} Z" fill="${fill}"/>`;
    }).join('');

    // The SVG is decoration; the legend carries the numbers. A pie read
    // aloud as a list of unlabelled wedges tells nobody anything.
    const legend = rows.map((r, i) => {
      const pct = Math.round((r.value / total) * 100);
      const swatch = r.isOther ? 'var(--mb-steel-light)' : this.PIE_COLOURS[i % this.PIE_COLOURS.length];
      return `
      <div class="mapp-pie-row">
        <span class="mapp-pie-swatch" style="background:${swatch};" aria-hidden="true"></span>
        <span class="mapp-pie-label">${MApp.Util.escapeHtml(r.label)}</span>
        <span class="mapp-pie-value">${MApp.Util.escapeHtml(fmt(r.value))} · ${pct}%</span>
      </div>`;
    }).join('');

    return `
      <div class="mapp-pie-wrap">
        <svg viewBox="0 0 104 104" class="mapp-pie" aria-hidden="true">${wedges}</svg>
        <div class="mapp-pie-legend">${legend}</div>
      </div>
      <div class="mb-card-sub mb-mt-2">Total ${MApp.Util.escapeHtml(fmt(total))}</div>`;
  },

  renderGreeting() {
    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    const greetingEl = document.getElementById('home-greeting');
    if (greetingEl) greetingEl.textContent = greeting;

    const dateEl = document.getElementById('home-date');
    if (dateEl) {
      const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      const now = new Date();
      dateEl.textContent = `${days[now.getDay()]}, ${now.getDate()} ${months[now.getMonth()]}`;
    }
  },

  goTo(tab) {
    if (tab === 'production') MApp.State.productionFilter = 'pending';
    if (tab === 'dispatch') MApp.State.dispatchFilter = 'today';
    if (tab === 'stock') MApp.State.stockFilter = 'lowstock';
    MApp.Shell.showTab(tab);
  }
};

// ================================================================
// STOCK — search-first item list. "Searches as you type" is a pure
// client-side filter over the already-loaded list (no per-keystroke API
// call). Tapping a card expands recent movements.
//
// Those movements used to be merged client-side from six datasets
// (Bill/Return/Wastage/Issue/Production/Stock-adjustment), on the stated
// grounds that "there is no dedicated item ledger server endpoint
// (confirmed: the desktop Item Ledger tab derives it the same way)".
// That was true when written and is not any more: getItemLedgerData
// exists, desktop moved onto it, and its docstring records exactly why
// deriving this in the browser is wrong. It now backs this panel too --
// see _loadMovements for what the merge got wrong.
// ================================================================
MApp.Stock = {
  // Narration and unit were not searchable before; on a 1,600-row stock
  // list the extra fields are the difference between finding a part and
  // scrolling for it.
  SEARCH: {
    fields: [
      { key: 'name', weight: 10, label: 'Item' },
      { key: 'size', weight: 6, label: 'Size' },
      { key: 'narration', weight: 3, label: 'Narration' },
      { key: 'unit', weight: 1, label: 'Unit' }
    ]
  },

  searchTerm: '',
  all: [],
  filtered: [],
  expandedKey: null,
  _ledgerCache: null, // per item name, for the session -- see _loadMovements

  mount() {
    this.expandedKey = null;
    this._ledgerCache = null;
    const searchInput = document.getElementById('stock-search');
    if (searchInput) searchInput.value = '';

    // Reset per tab ENTRY, not per view switch: MApp.Shell re-clones the
    // tab template on every entry, so a pane that was loaded during the
    // last visit is an empty div now.
    this._mounted = {};

    // MApp.State.stockView is the handoff from anything that navigates
    // straight to the pool -- the More tab's card, global search, a pool
    // write reloading afterwards. Read once and cleared, exactly like
    // stockFilter below it.
    const wanted = MApp.State.stockView === 'pool' ? 'pool' : 'stock';
    MApp.State.stockView = '';
    this.showView(wanted);
  },

  // ── The two views ────────────────────────────────────────────────────
  // Stock and Warehouse Pool answer the same floor question -- how much
  // of this do we have -- out of two different records: what the item
  // master holds, and what is in progress between process stages. They
  // share a tab because that is how the question gets asked, and a
  // segmented switch rather than a filter chip because swapping which
  // record you are reading is not the same act as narrowing one list.
  view: 'stock',

  showView(view) {
    const target = view === 'pool' ? 'pool' : 'stock';
    const switched = this.view !== target;
    this.view = target;

    ['stock', 'pool'].forEach(v => {
      const pane = document.getElementById('stock-pane-' + v);
      if (pane) pane.hidden = v !== target;
      const tab = document.getElementById('stock-view-tab-' + v);
      if (tab) tab.setAttribute('aria-selected', String(v === target));
    });

    // Both the screen heading and the top bar follow, so the answer on
    // screen is never labelled with the other record's name.
    const label = target === 'pool' ? 'Warehouse Pool' : 'Stock';
    const titleEl = document.getElementById('stock-screen-title');
    if (titleEl) titleEl.textContent = label;
    const topbarEl = document.getElementById('mapp-topbar-title');
    if (topbarEl) topbarEl.textContent = label;

    // Each side loads the first time it is shown and not again on every
    // toggle -- flipping back and forth is a normal fidget and should
    // not cost a round trip. A pool write reloads its own side.
    this._mounted = this._mounted || {};
    if (target === 'pool') {
      if (!this._mounted.pool) { this._mounted.pool = true; MApp.Pool.mount(); }
    } else if (!this._mounted.stock) {
      this._mounted.stock = true;
      this.load();
    }
    if (switched) MApp.Haptics.light();
  },

  // `keep`: the refresh after a change made from this list, or a sync --
  // the list stays up and comes back under the same search, filter and
  // scroll (MApp.Util.keepScroll). Without it the screen starts over, as
  // it should when it opens.
  async load(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('stock-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      MApp.Util.renderSkeleton(listEl, 5);
      // Taken now rather than when the data lands, so a refresh that
      // overtakes this load finds Home's filter already in place.
      this._lowStockOnly = MApp.State.stockFilter === 'lowstock';
      MApp.State.stockFilter = '';
      // What the box says: empty on a fresh screen, and whatever was typed
      // when a failed load is retried.
      const box = document.getElementById('stock-search');
      this.searchTerm = box ? box.value : '';
      MApp.Paging.reset('stock');
    }

    // getItemsData is supplementary here (unit lookup only, already has a
    // 'Pcs' fallback below) -- best-effort, caught independently so it
    // can never block Stock's own offline-cached render when it fails
    // (e.g. genuinely offline, and getItemsData itself isn't cached this
    // round). Kicked off alongside getStockData to keep them parallel,
    // same as before.
    const itemsPromise = MApp.Api.call('getItemsData').catch(() => null);

    try {
      const stockRes = await MApp.Api.callCached('getStockData');
      if (stale()) return;
      if (!stockRes || !stockRes.success) {
        MApp.Util.loadFailed(listEl, stockRes && stockRes.message, () => this.load(), keep);
        return;
      }

      const itemsRes = await itemsPromise;
      if (stale()) return;
      const unitByKey = {};
      if (itemsRes && itemsRes.success) {
        (itemsRes.data || []).forEach(it => {
          unitByKey[this._key(it.name, it.size)] = it.baseUnit || 'Pcs';
        });
      }

      this.all = (stockRes.data || []).map(s => ({
        ...s,
        unit: unitByKey[this._key(s.name, s.size)] || 'Pcs'
      }));

      this._offlineCachedAt = stockRes._offlineCachedAt || null;
      this._pendingSyncCount = await OfflineCache.outbox.countPendingForMethod('adjustStockManually');
      if (stale()) return;

      MApp.SearchBox.attach('stock-search', term => this.onSearch(term));
      this._applyFilters();

      const restoreScroll = MApp.Util.keepScroll(listEl);
      MApp.SearchBox.timed('stock-search', () => this.render());
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.load(), keep);
    }
  },

  // The tab shows the Stock list or the Warehouse Pool. A refresh is of
  // the one on screen: pull-to-refresh on the pool reloaded the stock list
  // hidden behind it and left the pool as it was.
  refresh() {
    return this.view === 'pool' ? MApp.Pool.load({ keep: true }) : this.load({ keep: true });
  },

  _key(name, size) {
    return String(name || '').trim().toLowerCase() + '||' + String(size || '').trim().toLowerCase();
  },

  onSearch(term) {
    this.searchTerm = term || '';
    // A new query starts at page one.
    MApp.Paging.reset('stock');
    this._applyFilters();
    this.render();
  },

  // One place decides what `filtered` is, so the low-stock filter and the
  // search term compose instead of each clobbering the other -- clearing
  // the search inside a low-stock view used to drop you back to the full
  // list.
  //
  // The search index is built once per list and filter, not per keystroke:
  // rebuilt on every search it cost ~170 ms of a ~1 s keypress on a phone
  // (2026-11-04). `of` is the list it was built from, so a load or refresh
  // (a new this.all) builds it again.
  _applyFilters() {
    const low = !!this._lowStockOnly;
    const kept = this._indexed;
    if (!kept || kept.of !== this.all || kept.low !== low) {
      const base = low ? this.all.filter(s => s.isLowStock) : this.all;
      this._indexed = { of: this.all, low, entries: MApp.Search.index(base, this.SEARCH) };
    }
    this.filtered = MApp.Search.run(this._indexed.entries, this.searchTerm);
  },

  clearLowStockFilter() {
    this._lowStockOnly = false;
    MApp.Paging.reset('stock');
    this._applyFilters();
    this.render();
  },

  render() {
    const listEl = document.getElementById('stock-list');
    if (!listEl) return;

    const lowStockBanner = this._lowStockOnly
      ? `<div class="mb-offline-banner" style="background:var(--mb-safety-faint);color:var(--mb-ink);margin-bottom:var(--mb-sp-3);">
           <span>Showing low-stock items only</span>
           <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" onclick="MApp.Stock.clearLowStockFilter()">Clear</button>
         </div>`
      : '';
    const offlineBanner = this._offlineCachedAt ? MApp.Util.offlineBannerHtml(this._offlineCachedAt) : '';
    const pendingBanner = this._pendingSyncCount > 0
      ? MApp.Util.pendingSyncBannerHtml(this._pendingSyncCount, 'correction')
      : '';
    const banner = offlineBanner + pendingBanner + lowStockBanner;

    // Fifty cards at a time, as every other list here. It drew all ~1,600 on
    // each keystroke: ~1 s from tap to screen on a phone (2026-11-04).
    const page = MApp.Paging.take('stock', this.filtered, () => this.render());
    MApp.SearchBox.setCount('stock-search', page.shown, page.total, page.meta);

    if (this.filtered.length === 0) {
      listEl.innerHTML = banner;
      const empty = document.createElement('div');
      listEl.appendChild(empty);
      const term = (this.searchTerm || '').trim();
      MApp.Util.renderEmpty(empty, {
        title: 'No items found',
        body: term
          ? `Nothing matches “${term}”.`
          : (this._lowStockOnly ? 'Nothing is currently below its threshold.' : 'No stock records yet.')
      });
      return;
    }

    // data-idx (a plain array index) drives the toggle instead of
    // interpolating the item's name/size into an inline onclick string —
    // item names come from sheet data and may contain quote characters
    // that would otherwise break out of an inline handler's string literal.
    // page.rows is the first stretch of this.filtered, so data-idx still
    // indexes this.filtered.
    listEl.innerHTML = banner + page.rows.map((item, idx) => {
      const key = this._key(item.name, item.size);
      const isOpen = this.expandedKey === key;
      return `
        <button type="button" class="mb-card mb-card-tappable" style="border:none;width:100%;" data-stock-toggle data-idx="${idx}">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(item.name)}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(item.size || 'No size')}</div>
            </div>
            <div style="text-align:right;">
              <div class="mb-card-number${item.isLowStock ? ' mb-alert' : ''}">${item.currentStock}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(item.unit)}</div>
            </div>
          </div>
          ${item.isLowStock || item.deadStock ? `<div class="mb-mt-2" style="display:flex;gap:6px;flex-wrap:wrap;">
            ${item.isLowStock ? '<span class="mb-chip mb-chip-lowstock">Low stock</span>' : ''}
            ${item.deadStock ? '<span class="mb-chip">Dead stock</span>' : ''}
          </div>` : ''}
        </button>
        <div id="stock-expand-${idx}" class="${isOpen ? '' : 'mb-hidden'}" style="margin:-8px 0 12px;padding:0 var(--mb-sp-2);"></div>
      `;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-stock-toggle]').forEach(btn => {
      btn.addEventListener('click', () => this.toggleExpand(parseInt(btn.dataset.idx, 10)));
    });

    if (this.expandedKey) {
      const idx = this.filtered.findIndex(i => this._key(i.name, i.size) === this.expandedKey);
      if (idx !== -1 && idx < page.rows.length) this._renderMovements(idx, this.filtered[idx]);
    }
  },

  async toggleExpand(idx) {
    const item = this.filtered[idx];
    if (!item) return;
    const key = this._key(item.name, item.size);
    const panel = document.getElementById('stock-expand-' + idx);
    if (!panel) return;

    if (this.expandedKey === key) {
      this.expandedKey = null;
      panel.classList.add('mb-hidden');
      panel.innerHTML = '';
      return;
    }

    // Collapse any previously open panel
    document.querySelectorAll('[id^="stock-expand-"]').forEach(el => {
      el.classList.add('mb-hidden');
      el.innerHTML = '';
    });

    this.expandedKey = key;
    panel.classList.remove('mb-hidden');
    await this._renderMovements(idx, item);
  },

  async _renderMovements(idx, item) {
    const panel = document.getElementById('stock-expand-' + idx);
    if (!panel) return;
    panel.innerHTML = '<div class="mb-skel mb-skel-line" style="width:60%;"></div><div class="mb-skel mb-skel-line" style="width:40%;"></div>';

    // Two actions on an expanded item: correct the figure, or print the
    // full Item Ledger & Comparison desktop prints -- stock by size,
    // vendor rate comparison and every movement behind the number.
    const adjustBtn = `<div style="display:flex;gap:var(--mb-sp-4);flex-wrap:wrap;">
      <button type="button" class="mb-btn-text" style="padding:8px 0;" onclick="MApp.Stock.openAdjustSheet(${idx})">Adjust stock</button>
      <button type="button" class="mb-btn-text" style="padding:8px 0;" onclick="MApp.Stock.printLedger(${idx})">Print ledger</button>
    </div>`;

    try {
      const movements = await this._loadMovements(item.name, item.size);

      if (movements.length === 0) {
        panel.innerHTML = adjustBtn + '<div class="mb-text-sm mb-text-steel" style="padding:var(--mb-sp-2) 0;">No recorded movements for this item yet.</div>';
        return;
      }

      panel.innerHTML = adjustBtn + movements.slice(0, 8).map(m => {
        const delta = (m.incomingQty || 0) - (m.outgoingQty || 0);
        const signed = `${delta >= 0 ? '+' : ''}${MApp.Util.formatQty(delta)}`;
        // A stock count states the shelf, so it shows what was counted --
        // that is the figure stock starts from, and its balance -- rather
        // than a signed movement. A row a later count already holds
        // (superseded) did happen, so it keeps its signed quantity, muted
        // and labelled: nothing that predates a count can move the stock
        // again. A row the Stock formula never counts -- a "Ledger only"
        // bill, or a PO, an intent to buy rather than a receipt -- is shown
        // for context and never given a signed quantity that would read as
        // a movement.
        const isCount = m.kind === 'ADJUSTMENT';
        const counts = m.countsTowardStock !== false;
        const qtyHtml = isCount
          ? `<span style="font-weight:700;color:var(--mb-ink);">counted ${MApp.Util.formatQty(m.countedQty)}</span>`
          : m.superseded === true
            ? `<span class="mb-text-steel">${signed} · inside count</span>`
            : counts
              ? `<span style="font-weight:700;color:${delta >= 0 ? 'var(--mb-enamel-green-ink)' : 'var(--mb-enamel-red-ink)'};">${signed}</span>`
              : '<span class="mb-text-steel">not counted</span>';
        // enteredQty differs from the base quantity whenever the line was
        // entered in a non-base unit -- a line entered in Dozen moves 12.
        // Showing both is the point: the old client-side version showed
        // only the as-entered figure, so it read 1.
        const entered = m.enteredQty != null && Math.abs(m.enteredQty - Math.abs(delta)) > 0.0001
          ? ` <span class="mb-text-steel">(${MApp.Util.formatQty(m.enteredQty)} ${MApp.Util.escapeHtml(m.unit || '')})</span>`
          : '';
        return `
        <div class="mb-flex-row" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--mb-steel-faint);">
          <div>
            <div class="mb-text-sm" style="font-weight:600;color:var(--mb-ink);">${MApp.Util.escapeHtml(m.type)}${m.ref ? ' ' + MApp.Util.escapeHtml(m.ref) : ''}</div>
            <div class="mb-text-sm mb-text-steel">${MApp.Util.formatDateDisplay(m.dateRaw)}${m.party ? ' · ' + MApp.Util.escapeHtml(MApp.Util.formatNameCase(m.party)) : ''}</div>
          </div>
          <div class="mb-text-sm" style="text-align:right;white-space:nowrap;">
            ${qtyHtml}${entered}
            ${m.balance != null ? `<div class="mb-text-sm mb-text-steel">bal ${MApp.Util.formatQty(m.balance)}</div>` : ''}
          </div>
        </div>`;
      }).join('');
    } catch (err) {
      panel.innerHTML = adjustBtn + `<div class="mb-text-sm" style="color:var(--mb-enamel-red-ink);">Couldn't load movement history: ${MApp.Util.escapeHtml(err.message || '')}</div>`;
    }
  },

  // getItemLedgerData returns every movement for one Items Master NAME,
  // across all its size variants, so the size filter happens here.
  //
  // This replaces a client-side merge of six separate datasets that was
  // wrong in two ways the server endpoint exists to fix: quantities were
  // as-entered rather than base units (a line entered in Dozen showed 1
  // while moving 12), and every bill line was counted -- including ones
  // the operator had explicitly excluded from Stock through the
  // stock-adjustment conflict flow, which the server marks
  // countsTowardStock:false. It also cost six round trips per expand,
  // on a factory LAN, to compute an answer the server already had.
  //
  // Cached per item name for the session: expanding, collapsing and
  // re-expanding a card is a normal fidget and should not refetch.
  // ── Item Ledger & Comparison ─────────────────────────────────────────
  // Desktop's third print template, and the one the phone could not reach.
  // Not because the data was missing -- every collection it needs is
  // already a call away -- but because the document joins six of them and
  // nothing on this shell did that joining. PrintTemplates.itemLedgerSections
  // does it for both shells now.
  //
  // Loaded on demand rather than at mount: five extra datasets is a real
  // cost on a phone, and most visits to Stock never print anything.
  async printLedger(idx) {
    const item = (this.filtered || [])[idx];
    if (!item) return;
    const name = item.name;

    MApp.Toast.show('Building the ledger…');
    let src;
    try {
      const [items, stock, vendors, pos, bills, ledger] = await Promise.all([
        MApp.Api.call('getItemsData'),
        MApp.Api.call('getStockData'),
        MApp.Api.call('getVendorsData'),
        MApp.Api.call('getPOData'),
        MApp.Api.call('getBillData'),
        MApp.Api.call('getItemLedgerData', name)
      ]);
      const ok = r => (r && r.success && r.data) || [];
      src = {
        items: ok(items),
        stock: ok(stock),
        vendors: ok(vendors),
        pos: ok(pos),
        bills: ok(bills),
        itemLedgers: { [String(name).toLowerCase()]: (ledger && ledger.success && ledger.data) || {} }
      };
    } catch (err) {
      MApp.Toast.error('Could not load the item ledger: ' + (err.message || ''));
      return;
    }

    const { stockHtml, compHtml, histHtml } =
      PrintTemplates.itemLedgerSections(name, src, {
        ...MApp.Print.templateDeps(),
        // Desktop reads this off its own loaded PO/bill state. The phone
        // has the same two collections in `src`, so the pending figure is
        // derived from them rather than from a second source of truth.
        getPendingByItem: () => PrintTemplates.pendingByItem(src.pos, src.bills)
      });

    const set = (id, html, fallback) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = html || fallback;
    };
    const nameEl = document.getElementById('print-item-name');
    if (nameEl) nameEl.textContent = name;
    const dateEl = document.getElementById('print-item-report-date');
    if (dateEl) dateEl.textContent = new Date().toLocaleDateString('en-GB');

    set('print-item-stock-body', stockHtml,
      '<tr><td colspan="4" class="text-center text-muted p-4">No stock record found for this item.</td></tr>');
    set('print-item-comparison-body', compHtml,
      '<tr><td colspan="6" class="text-center text-muted p-4">No variant comparisons available.</td></tr>');
    set('print-item-history-body', histHtml,
      '<div class="text-center text-muted p-4">No transaction history found for this item.</div>');

    // A size group left collapsed on screen must still print in full --
    // the same thing desktop does to its copy.
    const hist = document.getElementById('print-item-history-body');
    if (hist) hist.querySelectorAll('.collapse').forEach(el => el.classList.add('show'));

    return MApp.Print.chooseAction({
      containerId: 'print-item-ledger-container',
      filename: `Item_Ledger_${String(name).replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      title: `Item Ledger — ${name}`
    });
  },

  async _loadMovements(name, size) {
    this._ledgerCache = this._ledgerCache || {};
    const key = String(name || '').trim().toLowerCase();
    if (!this._ledgerCache[key]) {
      const res = await MApp.Api.call('getItemLedgerData', name);
      if (!res || !res.success) throw new Error((res && res.message) || 'Could not load the item ledger.');
      this._ledgerCache[key] = (res.data && res.data.entries) || [];
    }
    const wanted = String(size || '').trim().toLowerCase();
    return this._ledgerCache[key].filter(e => String(e.size || '').trim().toLowerCase() === wanted);
  },

  // ── MANUAL STOCK ADJUSTMENT — mirrors desktop's App.Stock.handleAdjustSubmit
  // (module_stock.js#adjustStockManually unchanged server-side). Negative
  // corrected values are intentionally allowed here (same exception as
  // desktop) so field operations aren't blocked; the user can fix the
  // number later once the real cause is investigated.
  openAdjustSheet(idx) {
    const item = this.filtered[idx];
    if (!item) return;
    this._adjustItem = item;

    const label = document.getElementById('stock-adjust-item-label');
    if (label) label.value = `${item.name} (${item.size || 'GENERAL'})`;
    const oldVal = document.getElementById('stock-adjust-old-value');
    if (oldVal) oldVal.value = item.currentStock;
    const newVal = document.getElementById('stock-adjust-new-value');
    if (newVal) newVal.value = item.currentStock;
    const reason = document.getElementById('stock-adjust-reason');
    if (reason) reason.value = '';

    const thresholdEl = document.getElementById('stock-threshold-value');
    if (thresholdEl) thresholdEl.value = item.threshold != null ? item.threshold : '';
    this._deadStock = !!item.deadStock;
    this._paintDeadToggle();

    MApp.Sheet.open('sheet-stock-adjust');
  },

  // The tab shows Stock or the Warehouse Pool; one button prints whichever
  // is in front of you. A single control that quietly printed the other
  // pane would be worse than two.
  printCurrentView() {
    if (this.view === 'pool') { MApp.Pool.printReport(); return; }
    this.printReport();
  },

  // Desktop prints the stock list and the low-stock report; the phone
  // could print neither. Prints what is ON SCREEN -- the current search and
  // the low-stock filter included -- because a report that silently ignores
  // the filter you set is a different document from the one you are looking
  // at.
  // The SAME pivot desktop prints -- items down the page, sizes across it
  // -- not a flat list. A warehouse carries one item in a dozen sizes, and
  // a row per combination is a report nobody reads. This rendered exactly
  // that until the builder became shared.
  //
  // Prints what is ON SCREEN, filters included: a report that silently
  // ignored the low-stock filter you set is a different document from the
  // one you are looking at.
  printReport() {
    const rows = this.filtered || [];
    const low = !!this._lowStockOnly;
    MApp.Print.pivot(rows, [], {
      reportType: low ? 'Inventory Alert (Low Stock)' : 'Stock Report',
      subtitle: low ? 'Items at or below their threshold' : 'Inventory Status Report',
      emptyMessage: low ? 'Nothing is below its threshold.' : 'No stock records found.',
      filename: low ? 'Low_Stock_Report' : 'Stock_List'
    });
  },

  closeAdjustSheet() {
    MApp.Sheet.close('sheet-stock-adjust');
  },

  // ── Low-stock settings ──────────────────────────────────────────────
  // Home leads with a "Low-stock alerts" tile and Stock has a low-stock
  // filter, and until now nothing on the phone could change the threshold
  // that raises either. The app was sounding an alarm it gave no way to
  // tune, which is the shape of thing that teaches people to ignore it.
  //
  // Saved separately from the stock correction above. That correction is
  // an audited event about what is physically on the shelf; these two are
  // settings about how the item is WATCHED. One Save meaning both would
  // make an audit entry out of changing a threshold.
  toggleDeadStock() {
    this._deadStock = !this._deadStock;
    this._paintDeadToggle();
  },

  _paintDeadToggle() {
    const btn = document.getElementById('stock-dead-toggle');
    if (!btn) return;
    btn.textContent = this._deadStock ? 'Yes' : 'No';
    btn.setAttribute('aria-pressed', this._deadStock ? 'true' : 'false');
    btn.classList.toggle('mb-placeholder', !this._deadStock);
  },

  async saveSettings() {
    const item = this._adjustItem;
    if (!item) return;
    // Deliberately not MApp.Util.toNumber here: it answers 0 for "abc" and
    // for an empty field, and 0 is a threshold the server will happily
    // store -- it just switches the item's low-stock alert off for good.
    const raw = String(document.getElementById('stock-threshold-value')?.value ?? '').trim();
    const threshold = parseFloat(raw);
    if (raw === '' || !isFinite(threshold) || threshold < 0) {
      MApp.Toast.error('Enter a threshold of zero or more.');
      return;
    }

    const btn = document.getElementById('stock-settings-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }

    // Two independent mutations. The threshold is sent only when it
    // actually changed, so re-saving to flip the dead-stock flag does not
    // write an identical threshold back.
    // NaN when the item had no threshold at all, which compares unequal to
    // every number -- so setting an unset threshold to 0 still sends.
    const current = item.threshold == null || item.threshold === ''
      ? NaN
      : parseFloat(item.threshold);

    let ok = true;
    if (threshold !== current) {
      const res = await MApp.Util.mutateSimple(
        'updateThreshold', [item.name, item.size || '', threshold], null
      );
      ok = ok && res.success;
    }
    if (ok && this._deadStock !== !!item.deadStock) {
      const res = await MApp.Util.mutateSimple(
        'updateDeadStock', [item.name, item.size || '', this._deadStock], null
      );
      ok = ok && res.success;
    }

    if (btn) { btn.disabled = false; btn.textContent = 'Save low-stock settings'; }
    if (ok) {
      MApp.Toast.success('Low-stock settings saved.');
      this.closeAdjustSheet();
      this.load({ keep: true });
    }
  },

  // The movements an open card shows are cached per item name for the
  // session (_loadMovements). After a correction that cache is the one
  // thing still saying the old figure, so the card refetches it.
  _forgetMovements(item) {
    if (this._ledgerCache) delete this._ledgerCache[String(item.name || '').trim().toLowerCase()];
  },

  // Note: source's own _apiCall handled both reads and writes with one
  // verb (no CSRF/mutation-id needed under google.script.run) -- this
  // Flask backend's adjustStockManually is mutation=True (registry.py).
  //
  // Phase 6 Round 3: the mutation-id is generated ONCE, up front, and
  // reused for both this live attempt and any later outbox replay (via
  // Api.mutateWithId, not Api.mutate, which would generate a fresh one
  // per call) -- so if this request actually reaches the server but its
  // response is lost (a connection drop mid-response, not mid-request),
  // a later replay under the SAME id is recognized as a duplicate and
  // returns the cached result instead of adjusting stock twice.
  async submitAdjust() {
    const item = this._adjustItem;
    if (!item) return;

    const newValue = parseFloat(document.getElementById('stock-adjust-new-value')?.value);
    const reason = (document.getElementById('stock-adjust-reason')?.value || '').trim();

    if (isNaN(newValue)) {
      MApp.Toast.error('Corrected stock must be a valid number.');
      return;
    }
    if (!reason) {
      MApp.Toast.error('Please provide a reason for this adjustment.');
      return;
    }

    const mutationId = Api.newMutationId();
    const args = [item.name, item.size, newValue, reason];
    // When the shelf was counted. Sent only with a count that has to wait in
    // the outbox: it may reach the server hours later, and anything entered
    // in between happened after the count, so the count takes effect when it
    // was made, not on arrival (stock_service._queued_count_moment). A live
    // save leaves it to the server's clock.
    const countedAt = new Date().toISOString();

    MApp.Util.setSheetBusy('stock-adjust-body', 'stock-adjust-save-btn', true, 'Saving…');
    try {
      const res = await Api.mutateWithId('adjustStockManually', mutationId, ...args);
      if (!res || !res.success) {
        // Reached the server -- a real rejection, not an outage. Unchanged
        // from before this round: no outbox fallback for a business error.
        MApp.Toast.error((res && res.message) || 'Could not adjust stock.');
        MApp.Util.setSheetBusy('stock-adjust-body', 'stock-adjust-save-btn', false, null, 'Save Correction');
        return;
      }
      MApp.Toast.success(res.message || 'Stock adjusted.');
      this.closeAdjustSheet();
      MApp.Util.setSheetBusy('stock-adjust-body', 'stock-adjust-save-btn', false, null, 'Save Correction');
      this._forgetMovements(item);
      this.load({ keep: true });
    } catch (err) {
      if (err && err.isNetworkError) {
        // The fetch itself never reached the server -- queue it under the
        // same mutationId instead of failing outright.
        await OfflineCache.outbox.enqueue(mutationId, 'adjustStockManually', [...args, countedAt]);
        MApp.Outbox.updateBadge();
        MApp.Outbox.requestSync();
        MApp.Toast.success('Saved — will sync when back online.');
        this.closeAdjustSheet();
        MApp.Util.setSheetBusy('stock-adjust-body', 'stock-adjust-save-btn', false, null, 'Save Correction');
        this.load({ keep: true });
        return;
      }
      // Reached the server but got a real HTTP-level failure (e.g. a CSRF
      // token that expired since this page loaded) -- not safe to queue
      // for blind retry, unlike a genuine outage.
      MApp.Toast.error(err.message || 'Could not adjust stock. Please try again.');
      MApp.Util.setSheetBusy('stock-adjust-body', 'stock-adjust-save-btn', false, null, 'Save Correction');
    }
  }
};

// ================================================================
// LOT MODEL — the Production Lot form's colour checklist and the
// components a lot consumes, held as data instead of DOM.
//
// Desktop's Production Lot form (production.js, read-only reference) is
// where these rules were worked out, one hard-won case at a time: which
// colours count toward the lot total and which only ride along, which
// secondary colours follow a primary one, when a recipe row is common,
// per colour, or split across the colours of a Warehouse Pool item, what
// single-colour pool bucket a common row draws from. Desktop keeps that
// state in its checkboxes and table cells. A phone screen cannot show
// those tables, so the phone used to keep a much smaller model of its
// own -- and a lot logged on the phone recorded different consumption
// from the identical lot logged at a desk (a pool item drawn from
// arbitrary buckets, a sub-group added into the lot total, a common part
// consumed twice beside its per-colour sibling).
//
// This is desktop's model, ported method for method (each carries the
// name it has in production.js), minus the DOM: rows and groups instead
// of checklist markup, and every table cell recomputed from the current
// state instead of patched as each event fires. The two agree -- desktop
// patches every cell a change touches, so after any edit its tables hold
// what a full recompute would -- and mobile_lot_model_parity.test.js
// holds them to it by driving desktop's own form alongside this.
// ================================================================
MApp.LotModel = {
  SUB_GROUP_BUCKET_LABEL: 'Other (recorded per color — does not add to the lot total)',

  // ctx: { process, outputItemName, colors (getProcessColorGroups),
  //        axesData (getProcessColorAxes), recipe (getProcessComponentsData),
  //        poolRows (getWarehousePoolData), items (getItemsData),
  //        colorMaster (getColors), stock (getStockData), manualColors }
  using(ctx) {
    const m = Object.create(this);
    m.ctx = Object.assign({ colors: [], recipe: [], poolRows: [], items: [], colorMaster: [], stock: [] }, ctx || {});
    m.G = MApp.SheetGrouping.using({ items: m.ctx.items, colors: m.ctx.colorMaster });
    m.groups = [];
    m.rows = [];
    m.options = [];
    m.primaryKey = '';
    m.allocationValues = {};
    m.plainQty = '';
    m.seq = 0;
    m.rowSeq = 0;
    m.manual = false;
    m.pins = new Map();
    m.swaps = new Map();
    m.removed = new Set();
    m.added = [];
    // Line ids in the order the operator arranged them, or null while the
    // recipe's own order stands -- see _arranged.
    m.order = null;
    m.saved = null;
    m.matrixRows = [];
    m.poolColorMap = m.getPoolColorAwareItemNames();
    m.build();
    return m;
  },

  // ── shared text rules (core.js / api.js) ────────────────────────────
  sameText(a, b) {
    return String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();
  },

  isCommon(colorGroup) {
    return String(colorGroup == null ? '' : colorGroup).trim().toUpperCase() === 'COMMON';
  },

  num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  },

  // production.js#formatQty -- four decimals, trailing zeros dropped. The
  // form's inputs hold this string, so every quantity desktop saves has
  // been through it once.
  formatQty(value) {
    return Number(this.num(value).toFixed(4)).toString();
  },

  fq(value) {
    return this.num(this.formatQty(value));
  },

  // production.js#_colorNamesMatch
  colorNamesMatch(a, b) {
    const x = String(a || '').trim().toLowerCase();
    const y = String(b || '').trim().toLowerCase();
    if (!x || !y) return false;
    if (x === y) return true;
    const shorter = x.length <= y.length ? x : y;
    const longer = x.length <= y.length ? y : x;
    const escaped = shorter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[-/\\s])${escaped}($|[-/\\s])`).test(longer);
  },

  // production.js#_mirrorAxisKeys -- the non-counting axes Pass 1 folds
  // away as the counting colour restated. One counting colour proves
  // nothing by name (a Black rim "matches" a Red-Black frame), so an axis
  // this process's own lots show does not follow it is never folded then.
  mirrorAxisKeys(primaryColors, otherEntries) {
    const mirrors = new Set();
    if (!primaryColors.length) return mirrors;
    const byAxis = new Map();
    (otherEntries || []).forEach(e => {
      const key = String(e.axisKey || '').trim().toLowerCase();
      if (!byAxis.has(key)) byAxis.set(key, []);
      byAxis.get(key).push(e);
    });
    const oneColour = new Set(primaryColors.map(c => String(c || '').trim().toLowerCase())).size === 1;
    const independent = new Set(((this.ctx.axesData || {}).independentAxisKeys || [])
      .map(k => String(k || '').trim().toLowerCase()));
    byAxis.forEach((entries, key) => {
      if (!primaryColors.every(pc => entries.some(e => this.colorNamesMatch(pc, e.color)))) return;
      if (oneColour && key && independent.has(key)) return;
      mirrors.add(key);
    });
    return mirrors;
  },

  // production.js#_matchedColorToken
  matchedColorToken(colorGroup, color) {
    const cg = String(colorGroup || '').trim();
    if (!cg) return null;
    if (this.sameText(cg, color)) return String(color || '').trim();
    const segments = String(color || '').split(' / ').map(x => x.trim()).filter(Boolean);
    return segments.find(seg => this.sameText(seg, cg)) || null;
  },

  // ── pool colours (production.js#getPoolColorAwareItemNames) ──────────
  getPoolColorAwareItemNames() {
    const comps = this.ctx.recipe || [];
    const axes = this._axes();
    const commonPoolItems = new Set(comps
      .filter(c => c.sourceType === 'POOL' && (!c.colorGroup || this.isCommon(c.colorGroup)))
      .map(c => (c.itemName || '').trim().toLowerCase()));

    const colorSets = new Map();
    (this.ctx.poolRows || []).forEach(r => {
      const key = (r.outputItemName || '').trim().toLowerCase();
      if (!r.color || !commonPoolItems.has(key)) return;
      if (!colorSets.has(key)) colorSets.set(key, new Set());
      colorSets.get(key).add(r.color);
    });
    axes.forEach(axis => {
      if ((axis.source !== 'pool' && axis.source !== 'merged') || !Array.isArray(axis.colors)) return;
      (axis.label || '').split(',').map(s => s.trim().toLowerCase()).forEach(key => {
        if (!commonPoolItems.has(key)) return;
        if (!colorSets.has(key)) colorSets.set(key, new Set());
        axis.colors.forEach(col => colorSets.get(key).add(col));
      });
    });

    const result = new Map();
    colorSets.forEach((set, key) => result.set(key, Array.from(set).sort()));
    return result;
  },

  poolColorsFor(itemName) {
    return this.poolColorMap.get(String(itemName || '').trim().toLowerCase()) || [];
  },

  _axes() {
    const data = this.ctx.axesData;
    return (data && Array.isArray(data.axes)) ? data.axes : [];
  },

  // ── the checklist (production.js#renderGroupedColorChecklist) ────────
  build() {
    this.groups = [];
    this.rows = [];
    this.options = [];
    this.primaryKey = '';
    const colors = this.ctx.colors || [];

    if (this.ctx.manualColors) {
      this.mode = 'colors';
      this.manual = true;
      this.groups.push({ key: '', label: 'Colors produced', radio: false });
      this._addRows(this._manualColorNames(), '', true, undefined);
    } else if (colors.length === 0) {
      this.mode = 'qty';
    } else {
      this.mode = 'colors';
      this._buildGrouped(colors);
    }
    this.poolDefs = this._buildPoolDefs();
  },

  _manualColorNames(extra) {
    return Array.from(new Set([
      ...(this.ctx.colorMaster || []).map(c => c.name).filter(Boolean),
      ...(extra || [])
    ]));
  },

  _buildGrouped(colors) {
    const axes = this._axes();
    if (axes.length >= 2) {
      const data = this.ctx.axesData || {};
      const primaryAxisKey = data.primaryIsDefault ? '' : (data.primaryAxisKey || '');
      axes.forEach(axis => {
        const isPrimary = !!primaryAxisKey && axis.key === primaryAxisKey;
        this.groups.push({ key: axis.key, label: axis.label, radio: true, source: axis.source });
        this._addRows(axis.colors || [], axis.key, false, isPrimary);
        this.options.push({ key: axis.key, label: axis.label, isPrimary, source: axis.source });
      });
      this.primaryKey = primaryAxisKey;
      this._subGroupBucket(this._nonAxisSubGroupColors(colors, axes));
      return;
    }

    const comps = this.ctx.recipe || [];
    const multiColorItems = comps.filter(c => c.sourceType === 'POOL' && (!c.colorGroup || this.isCommon(c.colorGroup))
      && this.poolColorsFor(c.itemName).length > 1);
    const clusters = new Map();
    multiColorItems.forEach(c => {
      const itemColors = this.poolColorsFor(c.itemName);
      const signature = itemColors.slice().sort((a, b) => a.localeCompare(b)).join('|').toLowerCase();
      if (!clusters.has(signature)) clusters.set(signature, { colorSet: new Set(itemColors.map(x => x.toLowerCase())), itemNames: [] });
      clusters.get(signature).itemNames.push(c.itemName);
    });

    if (clusters.size === 0) {
      if (axes.length > 0) this._axisAndSubGroup(colors, axes[0]);
      else {
        this.groups.push({ key: '', label: 'Colors produced', radio: false });
        this._addRows(colors, '', false, undefined);
      }
      return;
    }

    const used = new Set();
    let groupIdx = 0;
    let primaryAssigned = false;
    clusters.forEach(({ colorSet, itemNames }) => {
      const matching = colors.filter(col => colorSet.has(col.toLowerCase()) && !used.has(col.toLowerCase()));
      if (matching.length === 0) return;
      matching.forEach(c => used.add(c.toLowerCase()));
      groupIdx++;
      const key = `group_${groupIdx}`;
      const isPrimary = !primaryAssigned;
      primaryAssigned = true;
      this.groups.push({ key, label: itemNames.join(', '), radio: false, source: 'pool' });
      this._addRows(matching, key, false, isPrimary);
      this.options.push({ key, label: itemNames.join(', '), isPrimary, source: 'pool' });
    });
    this._subGroupBucket(colors.filter(c => !used.has(c.toLowerCase())));
  },

  // production.js#_renderAxisAndSubGroupChecklist
  _axisAndSubGroup(colors, axis) {
    const subGroupColors = this._nonAxisSubGroupColors(colors, [axis]);
    const subLower = new Set(subGroupColors.map(c => String(c).trim().toLowerCase()));
    const axisColors = colors.filter(c => !subLower.has(String(c).trim().toLowerCase()));
    const ownColors = subGroupColors.filter(c => this.G._isColorGroupName(c));
    const ownAxis = this._outputItemColorAxis(ownColors);

    if (axisColors.length > 0 && ownAxis) {
      [{ ...axis, colors: axisColors }, ownAxis].forEach(a => {
        this.groups.push({ key: a.key, label: a.label, radio: true, source: a.source });
        this._addRows(a.colors, a.key, false, false);
        this.options.push({ key: a.key, label: a.label, isPrimary: false, source: a.source });
      });
      this._subGroupBucket(subGroupColors.filter(c => !this.G._isColorGroupName(c)));
      return;
    }
    if (axisColors.length > 0) {
      this.groups.push({ key: axis.key, label: axis.label, radio: false, source: axis.source });
      this._addRows(axisColors, axis.key, false, true);
      this.options.push({ key: axis.key, label: axis.label, isPrimary: true, source: axis.source });
    }
    this._subGroupBucket(subGroupColors);
  },

  // production.js#_outputItemColorAxis
  _outputItemColorAxis(ownColors) {
    if (!ownColors || ownColors.length === 0) return null;
    const label = String(this.ctx.outputItemName || '').trim();
    if (!label) return null;
    return { key: `own:${label.toLowerCase()}`, label, colors: ownColors, source: 'output' };
  },

  // production.js#_nonAxisSubGroupColors
  _nonAxisSubGroupColors(colors, axes) {
    const axisColorsLower = new Set();
    (axes || []).forEach(a => (a.colors || []).forEach(c => axisColorsLower.add(String(c).trim().toLowerCase())));
    return (colors || []).filter(c => !axisColorsLower.has(String(c).trim().toLowerCase()));
  },

  // production.js#_renderSubGroupBucket
  _subGroupBucket(colors) {
    if (!colors || colors.length === 0) return;
    this.groups.push({ key: 'other', label: this.SUB_GROUP_BUCKET_LABEL, radio: false, source: 'other' });
    this._addRows(colors, 'other', false, false);
    this.options.push({ key: 'other', label: 'Other', isPrimary: false, source: 'other' });
  },

  _newRow(color, group, isCustom, isPrimary) {
    return { id: `r${++this.rowSeq}`, color, group: group || '', isCustom: !!isCustom, isPrimary, checked: false, qty: '', autoSynced: false, seq: 0 };
  },

  _addRows(colors, group, isCustom, isPrimary) {
    colors.forEach(color => this.rows.push(this._newRow(color, group, isCustom, isPrimary)));
  },

  hasRadio() {
    return this.groups.some(g => g.radio);
  },

  // production.js#_axisGroupHeadingText
  groupHeading(group) {
    if (!group.radio) return group.label;
    if (!this.primaryKey) return group.label;
    return group.key === this.primaryKey ? `${group.label} — Color Group (Primary)` : `${group.label} — Sub-Group`;
  },

  rowById(id) {
    return this.rows.find(r => r.id === id) || null;
  },

  rowsIn(groupKey) {
    return this.rows.filter(r => r.group === groupKey);
  },

  // ── quantities ──────────────────────────────────────────────────────
  // What the row's Qty box holds. A checked secondary row that nobody has
  // typed into follows the lot (production.js#_nonPrimaryFillQty); every
  // other row holds what was typed.
  rowQtyText(row) {
    if (!row.checked) return '';
    if (row.isPrimary === false && row.autoSynced) {
      const fill = this.nonPrimaryFillQty(row);
      return fill > 0 ? this.formatQty(fill) : '';
    }
    return row.qty === '' || row.qty == null ? '' : String(row.qty);
  },

  rowQty(row) {
    return this.num(this.rowQtyText(row)) || 0;
  },

  // production.js#_primaryColorAxisTotal
  primaryAxisTotal() {
    return this.rows.filter(r => r.isPrimary === true && r.checked)
      .reduce((sum, r) => sum + (this.num(r.qty) || 0), 0);
  },

  // production.js#_nonPrimaryFillQty
  nonPrimaryFillQty(row) {
    const checkedOnAxis = this.rows.filter(r => r.isPrimary === false && r.group === row.group && r.checked);
    if (checkedOnAxis.length <= 1) return this.primaryAxisTotal();
    const matched = this.matchingPrimaryColorQty(row.color);
    return matched !== null ? matched : this.primaryAxisTotal();
  },

  // production.js#_matchingPrimaryColorQty -- every checked primary colour
  // this one pairs with, not the first found (White rims under Blue-White 10
  // and Red-White 5 frames are 15), and an exact name ahead of a word match
  // ("Blue" belongs with the Blue frames, not the Sky Blue ones).
  matchingPrimaryColorQty(color) {
    const target = String(color || '').trim();
    if (!target) return null;
    const primaries = this.rows.filter(x => x.isPrimary === true && x.checked);
    const exact = primaries.filter(r => this.sameText(r.color, target));
    const matched = exact.length > 0 ? exact : primaries.filter(r => this.colorNamesMatch(r.color, target));
    if (matched.length === 0) return null;
    return matched.reduce((sum, r) => sum + (this.num(r.qty) || 0), 0);
  },

  // production.js#_rawCheckedColorQtys
  rawCheckedColorQtys() {
    return this.rows.filter(r => r.checked).map(r => ({
      color: r.color,
      qty: this.rowQty(r),
      isCustom: !!r.isCustom,
      countsTowardTotal: r.isPrimary !== false,
      axisKey: r.group || ''
    }));
  },

  // production.js#getCheckedColorQtys
  checkedColorQtys() {
    const shape = this.allocationShape();
    return this.rawCheckedColorQtys().map(entry => {
      if (!entry.countsTowardTotal) return entry;
      const splits = this._splitsFor(entry.color, shape);
      return splits ? { ...entry, splits } : entry;
    });
  },

  lotTotal() {
    if (this.mode === 'qty') return this.num(this.plainQty) || 0;
    return this.rawCheckedColorQtys().filter(c => c.countsTowardTotal).reduce((s, c) => s + c.qty, 0);
  },

  // production.js#_totalQtyForColorName
  totalQtyForColorName(color) {
    const lower = String(color || '').trim().toLowerCase();
    const named = this.rawCheckedColorQtys().filter(cc => String(cc.color || '').trim().toLowerCase() === lower);
    const counting = named.filter(cc => cc.countsTowardTotal);
    return (counting.length > 0 ? counting : named).reduce((s, cc) => s + cc.qty, 0);
  },

  // ── checklist edits ─────────────────────────────────────────────────
  // production.js#handleColorCheckToggle (+ _syncMatchingNonPrimaryRows)
  toggle(row, checked) {
    if (!row || row.checked === checked) return;
    this._setChecked(row, checked);
    if (row.isPrimary === true) this._syncMatchingNonPrimaryRows(row.color, checked);
  },

  _setChecked(row, checked) {
    row.checked = checked;
    if (!checked) {
      row.qty = '';
      row.autoSynced = false;
      return;
    }
    row.seq = ++this.seq;
    if (row.isPrimary === false) row.autoSynced = true;
    this._colorComps(row.color);
  },

  _syncMatchingNonPrimaryRows(primaryColor, checked) {
    const target = String(primaryColor || '').trim();
    if (!target) return;
    this.rows.filter(r => r.isPrimary === false && this.colorNamesMatch(r.color, target))
      .forEach(r => {
        if (r.checked === checked) return;
        // Unticking only undoes the cascade's own ticks: a row the operator
        // typed into is theirs, and one another still-ticked primary colour
        // pairs with is still needed (production.js, same rule).
        if (!checked && (!r.autoSynced || this.matchingPrimaryColorQty(r.color) !== null)) return;
        this._setChecked(r, checked);
      });
  },

  // production.js#toggleColorGroup
  toggleGroup(groupKey, checked) {
    const toggledPrimary = [];
    this.rowsIn(groupKey).forEach(r => {
      if (r.checked === checked) return;
      this._setChecked(r, checked);
      if (r.isPrimary === true) toggledPrimary.push(r.color);
    });
    toggledPrimary.forEach(c => this._syncMatchingNonPrimaryRows(c, checked));
  },

  // production.js#onColorQtyChanged -- a typed quantity is the operator's,
  // so a secondary row stops following the lot the moment it is typed in.
  setQty(row, value) {
    if (!row) return;
    row.qty = value == null ? '' : String(value);
    if (row.isPrimary === false) row.autoSynced = false;
  },

  // production.js#setPrimaryColorAxisChoice
  setPrimary(groupKey) {
    if (!this.groups.some(g => g.radio && g.key === groupKey)) return;
    // A row that was following the lot keeps the number it showed: it is
    // about to become a counting row, and counting rows hold what they hold.
    this.rows.filter(r => r.group === groupKey && r.autoSynced).forEach(r => {
      r.qty = this.rowQtyText(r);
      r.autoSynced = false;
    });
    this.rows.filter(r => r.group).forEach(r => { r.isPrimary = r.group === groupKey; });
    this.primaryKey = groupKey;
  },

  // production.js#addCustomColorRow. Returns an error string, or '' once
  // the colour is on the checklist and checked.
  addCustomColor(name, groupKey) {
    const color = String(name || '').trim();
    if (!color) return 'Type a colour name first.';
    if (this.rows.some(r => String(r.color || '').toLowerCase() === color.toLowerCase())) {
      return `"${color}" is already in this lot's checklist.`;
    }
    let target = groupKey ? this.options.find(o => o.key === groupKey) : null;
    if (!target && !groupKey && this.options.length === 1) target = this.options[0];

    const poolDef = this._poolDefForCustomColor(target);
    if (poolDef && !poolDef.colors.some(c => c.toLowerCase() === color.toLowerCase())) {
      poolDef.colors.push(color);
      poolDef.colors.sort((a, b) => a.localeCompare(b));
    }

    let row;
    if (target) {
      // The group's CURRENT role, not the one recorded when the checklist
      // was drawn: desktop reads the stale one, so a colour filed into a
      // group picked as Primary after the fact never counted.
      const sibling = this.rowsIn(target.key)[0];
      const isPrimary = sibling ? sibling.isPrimary : target.isPrimary;
      row = this._newRow(color, target.key, true, isPrimary);
      const siblings = this.rowsIn(target.key);
      const at = siblings.length ? this.rows.indexOf(siblings[siblings.length - 1]) + 1 : this.rows.length;
      this.rows.splice(at, 0, row);
    } else {
      if (!this.groups.some(g => g.key === 'custom')) this.groups.push({ key: 'custom', label: 'Custom', radio: false });
      const structured = this.rows.some(r => r.isPrimary !== undefined);
      row = this._newRow(color, 'custom', true, structured ? false : undefined);
      this.rows.push(row);
    }
    this.toggle(row, true);
    return '';
  },

  // production.js#_poolDefForCustomColor
  _poolDefForCustomColor(target) {
    const defs = this.poolDefs || [];
    if (!target) return defs.length === 1 ? defs[0] : null;
    if (target.source !== 'pool' && target.source !== 'merged') return null;
    const names = target.label.split(',').map(s => s.trim().toLowerCase());
    return defs.find(d => d.rows.some(r => names.includes((r.itemName || '').trim().toLowerCase()))) || null;
  },

  // production.js#_updateColorCombinationPreview
  combinationPreview() {
    const checked = this.checkedColorQtys().filter(c => c.qty > 0 && c.color);
    const primaryEntries = checked.filter(c => c.countsTowardTotal !== false);
    const otherEntries = checked.filter(c => c.countsTowardTotal === false);
    if (primaryEntries.length === 0) return '';
    const primaryColors = primaryEntries.map(e => e.color);
    const inherited = new Set();
    primaryColors.forEach(pc => {
      const segs = String(pc || '').split(' / ').map(s => s.trim()).filter(Boolean);
      if (segs.length >= 2) segs.forEach(s => inherited.add(s.toLowerCase()));
    });
    const mirrorAxes = this.mirrorAxisKeys(primaryColors, otherEntries);
    const independent = otherEntries.filter(e => inherited.has(String(e.color || '').trim().toLowerCase())
      || !mirrorAxes.has(String(e.axisKey || '').trim().toLowerCase()));
    const axisCounts = new Map();
    independent.forEach(e => {
      const key = String(e.axisKey || '').trim().toLowerCase() || '__no_axis_key__';
      axisCounts.set(key, (axisCounts.get(key) || 0) + 1);
    });
    if (Array.from(axisCounts.values()).some(c => c > 1)) {
      return `Now producing: ${primaryColors.join(', ')} — plus ${independent.length} other color(s) tracked separately (can't combine unambiguously)`;
    }
    const axisPos = new Map();
    this.rows.forEach((r, i) => {
      const k = String(r.group || '').trim().toLowerCase();
      if (k && !axisPos.has(k)) axisPos.set(k, i);
    });
    const posOf = e => {
      const k = String(e.axisKey || '').trim().toLowerCase();
      return axisPos.has(k) ? axisPos.get(k) : Number.MAX_SAFE_INTEGER;
    };
    const combos = primaryEntries.map(pe => [pe].concat(independent).sort((a, b) => posOf(a) - posOf(b)).map(e => e.color).join(' / '));
    return `Now producing: ${combos.join(', ')}`;
  },

  // ── the cross-axis allocation grid (production.js#_allocationShape) ──
  allocationShape() {
    const checked = this.rawCheckedColorQtys().filter(c => c.qty > 0 && c.color);
    const primaries = checked.filter(c => c.countsTowardTotal);
    if (primaries.length === 0) return null;
    const primaryColors = primaries.map(p => p.color);
    const byAxis = new Map();
    checked.filter(c => !c.countsTowardTotal).forEach(c => {
      const key = c.axisKey || '';
      if (!byAxis.has(key)) byAxis.set(key, []);
      byAxis.get(key).push(c);
    });
    const mirrorAxes = this.mirrorAxisKeys(primaryColors, checked.filter(c => !c.countsTowardTotal));
    const independent = [...byAxis.entries()].filter(([key]) =>
      !mirrorAxes.has(String(key || '').trim().toLowerCase()));
    const lotTotal = primaries.reduce((s, p) => s + p.qty, 0);
    const isCoConsumption = entries => entries.every(e => Math.abs(e.qty - lotTotal) < 0.0001);
    const splittable = independent.filter(([, entries]) => entries.length > 1 && !isCoConsumption(entries));
    if (splittable.length > 1) return { tooMany: true };
    if (splittable.length === 0) return null;
    const [axisKey, columns] = splittable[0];
    return { primaries, axisKey, columns };
  },

  cellKey(primaryColor, columnColor) {
    return `${primaryColor}||${columnColor}`;
  },

  setAllocation(primaryColor, columnColor, value) {
    this.allocationValues[this.cellKey(primaryColor, columnColor)] = value == null ? '' : String(value);
  },

  allocationRowTotal(shape, primaryColor) {
    return shape.columns.reduce((s, c) => s + (this.num(this.allocationValues[this.cellKey(primaryColor, c.color)]) || 0), 0);
  },

  // production.js#allocationBlockingError
  allocationError() {
    const shape = this.allocationShape();
    if (!shape || shape.tooMany) return '';
    // A cell below zero can still leave its row adding up, and would put a
    // negative into a real pool bucket; the server refuses it too.
    const negative = shape.primaries.filter(p => shape.columns.some(c =>
      (this.num(this.allocationValues[this.cellKey(p.color, c.color)]) || 0) < 0));
    if (negative.length > 0) {
      return 'Colour allocation has a negative quantity for ' + negative.map(p => `"${p.color}"`).join(', ')
        + ' — each cell is how many of that colour went with that column, so it cannot be below zero.';
    }
    const bad = shape.primaries.filter(p => Math.abs(this.allocationRowTotal(shape, p.color) - p.qty) >= 0.0001);
    if (bad.length === 0) return '';
    return 'Colour allocation is incomplete: ' + bad.map(p => `"${p.color}"`).join(', ')
      + ' — each row of the allocation grid must add up to that colour\'s own quantity.';
  },

  _splitsFor(primaryColor, shape) {
    if (!shape || shape.tooMany) return null;
    if (!shape.primaries.some(p => p.color === primaryColor)) return null;
    return shape.columns.map(c => ({
      qty: this.num(this.allocationValues[this.cellKey(primaryColor, c.color)]) || 0,
      axes: { [shape.axisKey]: c.color }
    }));
  },

  // production.js#loadAllocationValues
  loadAllocation(breakdown) {
    this.allocationValues = {};
    (breakdown || []).forEach(entry => {
      (entry.splits || []).forEach(cell => {
        const colors = Object.values(cell.axes || {});
        if (colors.length !== 1) return;
        this.allocationValues[this.cellKey(entry.color, colors[0])] = String(cell.qty ?? '');
      });
    });
  },

  // ── availability hints (production.js#_colorRowAvailability) ────────
  poolAvailByItemColor() {
    if (this._poolAvail) return this._poolAvail;
    const byItem = new Map();
    (this.ctx.poolRows || []).forEach(r => {
      if (r.productTag) return;
      const item = String(r.outputItemName || '').trim().toLowerCase();
      if (!item) return;
      if (!byItem.has(item)) byItem.set(item, new Map());
      const colors = byItem.get(item);
      const color = String(r.color || '').trim().toLowerCase();
      colors.set(color, (colors.get(color) || 0) + (Number(r.availableQty) || 0));
    });
    this._poolAvail = byItem;
    return byItem;
  },

  poolAvailForColor(colorMap, color) {
    if (!colorMap) return null;
    const key = String(color || '').trim().toLowerCase();
    if (!key) return null;
    if (colorMap.has(key)) return colorMap.get(key);
    let total = 0;
    colorMap.forEach((qty, bucket) => {
      if (bucket.split(' / ').map(t => t.trim()).includes(key)) total += qty;
    });
    return total;
  },

  rowAvailability(row) {
    const opt = this.options.find(o => o.key === row.group);
    if (!opt) return null;
    const comps = this.ctx.recipe || [];
    const labelParts = opt.label.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const poolItems = comps.filter(c => c.sourceType === 'POOL' && labelParts.includes(String(c.itemName || '').trim().toLowerCase()));
    const axisLabel = opt.label.trim().toLowerCase();
    const tagComps = comps.filter(c => String(c.colorAxis || '').trim().toLowerCase() === axisLabel && axisLabel);
    const parts = [];
    const avail = this.poolAvailByItemColor();
    const addPool = itemName => {
      const qty = this.poolAvailForColor(avail.get(String(itemName || '').trim().toLowerCase()), row.color);
      if (qty !== null) parts.push({ label: itemName, qty });
    };
    poolItems.forEach(c => addPool(c.itemName));
    tagComps.filter(c => this.matchedColorToken(c.colorGroup, row.color)).forEach(c => {
      if (c.sourceType === 'POOL') { addPool(c.itemName); return; }
      const qty = this.stockFor(c.itemName, c.size);
      if (qty !== null) parts.push({ label: c.itemName, qty });
    });
    if (parts.length === 0) return null;
    return { qty: parts.reduce((min, p) => Math.min(min, p.qty), Infinity), parts };
  },

  stockFor(itemName, size) {
    const name = String(itemName || '').trim().toLowerCase();
    const sz = String(size || '').trim().toLowerCase();
    const entry = (this.ctx.stock || []).find(s => String(s.name || '').trim().toLowerCase() === name
      && (!sz || String(s.size || '').trim().toLowerCase() === sz));
    return entry ? (Number(entry.currentStock) || 0) : null;
  },

  // What one consumption line can draw on: Stock for an item, the pool
  // bucket it names for a pool line (the item's whole untagged balance
  // for a line that names none). Null when nothing is known.
  lineAvailability(line) {
    if (line.sourceType !== 'POOL') return this.stockFor(line.itemName, line.size);
    const colorMap = this.poolAvailByItemColor().get(String(line.itemName || '').trim().toLowerCase());
    if (!colorMap) return 0;
    const bucket = String(line.poolColor || '').trim() || (this.isCommon(line.colorGroup) ? '' : String(line.colorGroup || '').trim());
    if (bucket) return this.poolAvailForColor(colorMap, bucket);
    let total = 0;
    colorMap.forEach(q => { total += q; });
    return total;
  },

  // ── components consumed ─────────────────────────────────────────────
  // The item <option> desktop selects for a component names it the way
  // Items Master spells it (production.js#_buildItemPreselectOption); a
  // pool item or an unknown name goes through as written.
  _optionName(itemName, size, sourceType) {
    if (!itemName) return '';
    if (sourceType === 'POOL') return String(itemName).trim();
    const item = (this.ctx.items || []).find(i => this.sameText(i.name, itemName)
      && (this.sameText(size || '', i.size || '') || (!size && !i.size)));
    return String(item ? item.name : itemName).trim();
  },

  // production.js#_sharedItemSlotKeys
  _sharedItemSlotKeys(components) {
    const byKey = new Map();
    (components || []).forEach(c => {
      if (!c.colorGroup || this.isCommon(c.colorGroup) || c.sourceType === 'POOL') return;
      const key = this.G._itemSlotKey(c.itemName, c.size);
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key).add(String(c.colorGroup).trim().toLowerCase());
    });
    const shared = new Set();
    byKey.forEach((groups, key) => { if (groups.size > 1) shared.add(key); });
    return shared;
  },

  // production.js#_axisKeyForPoolItemNames
  _axisKeyForPoolItemNames(itemNames) {
    const namesLower = (itemNames || []).map(n => String(n || '').trim().toLowerCase()).filter(Boolean);
    if (namesLower.length === 0) return '';
    const opt = this.options.find(o => (o.source === 'pool' || o.source === 'merged')
      && o.label.split(',').map(s => s.trim().toLowerCase()).some(l => namesLower.includes(l)));
    return opt ? opt.key : '';
  },

  // production.js#_renderPoolColorGroups ('create'): one table per colour
  // signature among the common pool items that exist in 2+ colours.
  _buildPoolDefs() {
    if (this.mode !== 'colors') return [];
    const rows = (this.ctx.recipe || []).filter(c => (!c.colorGroup || this.isCommon(c.colorGroup))
      && c.sourceType === 'POOL' && this.poolColorsFor(c.itemName).length > 1);
    const bySig = new Map();
    rows.forEach(row => {
      const colors = this.poolColorsFor(row.itemName);
      const signature = colors.slice().sort((a, b) => a.localeCompare(b)).join('|').toLowerCase();
      if (!bySig.has(signature)) bySig.set(signature, { colors: colors.slice(), rows: [] });
      bySig.get(signature).rows.push(row);
    });
    return Array.from(bySig.values()).map(d => ({ ...d, axisKey: this._axisKeyForPoolItemNames(d.rows.map(r => r.itemName)) }));
  },

  _axisScoped(axisKey) {
    const all = this.rawCheckedColorQtys();
    return axisKey ? all.filter(cc => cc.axisKey === axisKey) : all;
  },

  // production.js#_checkedPoolGroupColors
  _checkedPoolGroupColors(colors, axisKey) {
    const scoped = this._axisScoped(axisKey).filter(cc => cc.qty > 0);
    const exact = new Set(scoped.map(cc => String(cc.color || '').trim().toLowerCase()));
    const matchedExactly = colors.filter(c => exact.has(String(c).trim().toLowerCase()));
    if (matchedExactly.length > 0) return matchedExactly;
    const tokens = new Set();
    scoped.forEach(cc => (cc.color || '').split(' / ').forEach(t => {
      const tl = t.trim().toLowerCase();
      if (tl) tokens.add(tl);
    }));
    return colors.filter(c => tokens.has(c.toLowerCase()));
  },

  // production.js#_checkedQtyForPoolColor
  _checkedQtyForPoolColor(colorLower, checked) {
    const exactTotal = checked.reduce((s, cc) => (String(cc.color || '').trim().toLowerCase() === colorLower ? s + cc.qty : s), 0);
    if (exactTotal > 0) return exactTotal;
    return checked.reduce((s, cc) => {
      const tokens = (cc.color || '').split(' / ').map(t => t.trim().toLowerCase()).filter(Boolean);
      return tokens.includes(colorLower) ? s + cc.qty : s;
    }, 0);
  },

  // Which colours get a Per-Color Components column, in the order they
  // were checked -- production.js#addMatrixColorColumn. (Desktop also
  // removes a secondary colour's column once it is left empty -- see
  // _colorComps for what it keeps -- which an empty column cannot change.)
  matrixColumns() {
    const ordered = this.rows.filter(r => r.checked).sort((a, b) => a.seq - b.seq);
    const columns = [];
    ordered.forEach(r => {
      if (columns.some(c => this.sameText(c.color, r.color))) return;
      columns.push({ color: r.color });
    });
    return columns;
  },

  // production.js#_isSecondaryOnlyColor
  _isSecondaryOnlyColor(color) {
    const rows = this.rows.filter(r => r.checked && this.sameText(r.color, color));
    return rows.length > 0 && rows.every(r => r.isPrimary === false);
  },

  // production.js#_recordedByCountingColor
  _recordedByCountingColor(colorGroup) {
    if (!colorGroup) return false;
    return this.rows.some(r => r.checked && r.isPrimary !== false && this.matchedColorToken(colorGroup, r.color));
  },

  // One colour's recipe rows, each against the Per-Color Components row
  // it lands on (production.js#populateColorMatrixForColors): rows tagged
  // with that colour, by token, then the common parts that have a
  // per-colour sibling elsewhere in the recipe. A row is created the
  // first time any colour needs it and never removed -- desktop's table
  // keeps the rows a colour made after that colour is ticked off, and
  // which row came first decides both the order lines go out in and whose
  // narration and source a shared row carries.
  _colorComps(color) {
    const recipe = this.ctx.recipe || [];
    const G = this.G;
    if (!this._sharedKeys) this._sharedKeys = this._sharedItemSlotKeys(recipe);
    if (!this._overrides) this._overrides = G._getCommonItemsWithColorOverride(recipe);
    const ensureRow = (name, size, sourceType, narration) => {
      const key = `${String(name || '').trim()}|${String(size || '').trim()}`.toLowerCase();
      let row = this.matrixRows.find(r => r.key === key);
      if (!row) {
        row = { key, name: String(name || '').trim(), size: String(size || '').trim(), sourceType: sourceType === 'POOL' ? 'POOL' : 'ITEM', narration: String(narration || '').trim() };
        this.matrixRows.push(row);
      }
      return row;
    };
    const out = [];
    // A colour only secondary rows carry names units already counted under
    // the Primary colours: its column takes the parts tagged to it that no
    // counting column already takes, and no common parts.
    const secondaryOnly = this._isSecondaryOnlyColor(color);
    const colorComps = recipe
      .map(c => ({ comp: c, token: this.matchedColorToken(c.colorGroup, color) }))
      .filter(x => x.token)
      .filter(x => !(secondaryOnly && this._recordedByCountingColor(x.comp.colorGroup)))
      .map(({ comp, token }) => ({
        comp,
        displayName: this._sharedKeys.has(G._itemSlotKey(comp.itemName, comp.size))
          ? (comp.itemName || '').trim()
          : G._stripColorSubstring(comp.itemName || '', token)
      }));
    colorComps.forEach(({ comp, displayName }) => {
      out.push({ comp, row: ensureRow(displayName, comp.size, comp.sourceType, G._resolveDisplayNarration(comp.itemName, comp.size, comp.narration)) });
    });
    const overridden = new Set(colorComps.map(c => G._itemSlotKey(c.displayName, c.comp.size)));
    (secondaryOnly ? [] : this._overrides).forEach(c => {
      if (overridden.has(G._itemSlotKey(c.itemName, c.size))) return;
      out.push({ comp: c, row: ensureRow(c.itemName, c.size, c.sourceType, G._resolveDisplayNarration(c.itemName, c.size, c.narration)) });
    });
    return out;
  },

  // The whole lot's consumption, from the recipe -- desktop's
  // serializeComponentsConsumed + serializeColorMatrix +
  // serializePoolColorGroups, in that order.
  recipeLines() {
    const recipe = this.ctx.recipe || [];
    const G = this.G;
    const lines = [];

    if (this.mode === 'qty') {
      const lotQty = this.lotTotal();
      recipe.filter(c => !c.colorGroup || this.isCommon(c.colorGroup) || this.sameText(c.colorGroup, ''))
        .forEach(c => lines.push({
          itemName: this._optionName(c.itemName, c.size, c.sourceType),
          size: String(c.size || '').trim(),
          narration: G._resolveDisplayNarration(c.itemName, c.size, c.narration),
          color: '',
          sourceType: c.sourceType === 'POOL' ? 'POOL' : 'ITEM',
          qty: this.fq(lotQty * this.num(c.qtyPerUnit)),
          poolColor: '',
          colorGroup: 'COMMON',
          unit: c.unit || ''
        }));
      return lines;
    }

    // populateCommonComponentsFromProcess
    const total = this.lotTotal();
    const overrides = G._getCommonItemsWithColorOverride(recipe);
    recipe.filter(c => !c.colorGroup || this.isCommon(c.colorGroup)).forEach(c => {
      const poolColors = this.poolColorsFor(c.itemName);
      if (c.sourceType === 'POOL' && poolColors.length > 1) return;
      if (overrides.includes(c)) return;
      const single = c.sourceType === 'POOL' && poolColors.length === 1 ? poolColors[0] : '';
      lines.push({
        itemName: this._optionName(c.itemName, c.size, c.sourceType),
        size: String(c.size || '').trim(),
        narration: G._resolveDisplayNarration(c.itemName, c.size, c.narration),
        color: single,
        sourceType: c.sourceType === 'POOL' ? 'POOL' : 'ITEM',
        qty: this.fq(total * this.num(c.qtyPerUnit)),
        poolColor: c.sourceType === 'POOL' ? single : '',
        colorGroup: 'COMMON',
        unit: c.unit || ''
      });
    });

    // populateColorMatrixForColors, one checked colour at a time
    const columns = this.matrixColumns();
    const cells = new Map();
    columns.forEach(col => {
      const T = this.totalQtyForColorName(col.color);
      this._colorComps(col.color).forEach(({ comp: c, row }) => {
        cells.set(`${row.key}\u0000${col.color.toLowerCase()}`, {
          itemName: this._optionName(c.itemName, c.size, c.sourceType),
          poolColor: c.poolColor || '',
          unit: c.unit || '',
          qty: this.fq(T !== 0 ? T * this.num(c.qtyPerUnit) : this.num(c.qtyPerUnit))
        });
      });
    });
    this.matrixRows.forEach(row => {
      columns.forEach(col => {
        const cell = cells.get(`${row.key}\u0000${col.color.toLowerCase()}`);
        if (!cell || !cell.itemName || !(cell.qty > 0)) return;
        lines.push({
          itemName: cell.itemName,
          size: row.size,
          narration: row.narration,
          color: '',
          sourceType: row.sourceType,
          qty: cell.qty,
          colorGroup: col.color,
          poolColor: row.sourceType === 'POOL' ? cell.poolColor : '',
          // Desktop's per-colour table has no unit column, so these lines
          // have always gone out without one -- which the server reads as
          // "already in the base unit". The recipe row knows its unit, and
          // a Dozen-measured part consumed as Pcs is wrong by twelve, so
          // the phone keeps it, as it always has for these lines.
          unit: cell.unit
        });
      });
    });

    // serializePoolColorGroups
    (this.poolDefs || []).forEach(def => {
      const visible = this._checkedPoolGroupColors(def.colors, def.axisKey);
      const scoped = this._axisScoped(def.axisKey);
      def.rows.forEach(r => {
        visible.forEach(color => {
          const t = this._checkedQtyForPoolColor(String(color || '').trim().toLowerCase(), scoped);
          if (!(t > 0)) return;
          const qty = this.fq(t * this.num(r.qtyPerUnit));
          if (!(qty > 0)) return;
          lines.push({
            itemName: String(r.itemName || '').trim(),
            size: String(r.size || '').trim(),
            narration: String(r.narration || '').trim(),
            color: '',
            sourceType: 'POOL',
            qty,
            colorGroup: color,
            poolColor: '',
            unit: r.unit || ''
          });
        });
      });
    });
    return lines;
  },


  // ── one line's identity, and the edits made to lines ────────────────
  lineKey(line) {
    return [line.itemName, line.size, line.colorGroup || 'COMMON', line.sourceType === 'POOL' ? 'POOL' : 'ITEM', line.poolColor]
      .map(v => String(v == null ? '' : v).trim().toLowerCase()).join('|');
  },

  _withIds(lines) {
    const seen = new Map();
    return lines.map(line => {
      const key = this.lineKey(line);
      const n = seen.get(key) || 0;
      seen.set(key, n + 1);
      return { ...line, id: `${key}#${n}` };
    });
  },

  // Is a saved line's colour still one this lot produces? The server
  // drops any that is not (production_service.save_production), so the
  // phone does not offer to send one.
  _stillInLot(line) {
    if (this.isCommon(line.colorGroup || 'COMMON')) return true;
    const cg = String(line.colorGroup || '').trim().toLowerCase();
    const colors = this.rawCheckedColorQtys().map(c => String(c.color || '').trim().toLowerCase());
    return colors.some(c => c === cg
      || c.split(' / ').map(t => t.trim()).includes(cg)
      || this.colorNamesMatch(c, cg));
  },

  // The state that decides what the recipe asks for. Saved consumption is
  // sent back untouched while this is what it was when the lot opened.
  signature() {
    return JSON.stringify({ mode: this.mode, qty: this.mode === 'qty' ? this.lotTotal() : null, colors: this.checkedColorQtys() });
  },

  // An existing lot: its checklist exactly as saved (production.js
  // #openEditModal) and its recorded consumption kept as the baseline.
  restore(lot) {
    const breakdown = (Array.isArray(lot.colorBreakdown) && lot.colorBreakdown.length > 0)
      ? lot.colorBreakdown
      : (lot.color ? [{ color: lot.color, qty: lot.qty }] : []);

    if (this.mode === 'qty' && breakdown.length > 0) {
      this.ctx.manualColors = true;
      this.manual = true;
      this.mode = 'colors';
      this.groups = [{ key: '', label: 'Colors produced', radio: false }];
      this.rows = [];
      this._addRows(this._manualColorNames(breakdown.map(b => b.color).filter(Boolean)), '', true, undefined);
      this.poolDefs = this._buildPoolDefs();
    }

    if (this.mode === 'qty') {
      this.plainQty = lot.qty == null ? '' : String(lot.qty);
    } else {
      // Which group this lot counted is recorded on it. A process whose
      // Primary is still only the recipe-order default would otherwise ask
      // again on every edit, with the lot's own answer sitting right there.
      //
      // Read whenever the lot has a clear record, not only while the process
      // has no Primary of its own: every save writes its pick back onto the
      // process, so a later lot that picked differently moved the default,
      // and this lot then opened totalled on the other group. Only counting
      // rows that all name ONE pickable group are a clear record -- history
      // from before one group had to be chosen keeps the process default
      // (production.js#_restoreLotPrimaryAxis, same rule).
      if (this.hasRadio()) {
        const sameKey = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
        const recorded = new Set(breakdown
          .filter(b => b && b.countsTowardTotal !== false && b.axisKey)
          .map(b => this.groups.find(g => g.radio && sameKey(g.key, b.axisKey)))
          .filter(Boolean));
        if (recorded.size === 1) {
          const [group] = recorded;
          if (!sameKey(group.key, this.primaryKey)) this.setPrimary(group.key);
        }
      }
      const claimed = new Set();
      breakdown.forEach(entry => {
        if (!entry || !entry.color) return;
        const free = this.rows.filter(r => !claimed.has(r));
        let row = entry.axisKey ? free.find(r => r.group === entry.axisKey && this.sameText(r.color, entry.color)) : null;
        if (!row) row = free.find(r => this.sameText(r.color, entry.color));
        if (!row) {
          const real = this.options.find(o => String(o.key || '').toLowerCase() === String(entry.axisKey || '').toLowerCase());
          const groupKey = real ? real.key : 'custom';
          if (!real && !this.groups.some(g => g.key === 'custom')) this.groups.push({ key: 'custom', label: 'Custom', radio: false });
          const sibling = real ? this.rowsIn(real.key)[0] : null;
          const isPrimary = real ? (sibling ? sibling.isPrimary : !!real.isPrimary) : (entry.countsTowardTotal !== false);
          row = this._newRow(entry.color, groupKey, !real, isPrimary);
          this.rows.push(row);
        }
        claimed.add(row);
        row.checked = true;
        row.seq = ++this.seq;
        row.qty = entry.qty == null ? '' : String(entry.qty);
        row.autoSynced = false;
      });
      // A secondary row saved at exactly what it would have followed was
      // following the lot; it goes on following it. One saved at anything
      // else was typed, and stays as typed.
      this.rows.filter(r => r.checked && r.isPrimary === false).forEach(r => {
        const fill = this.nonPrimaryFillQty(r);
        if (fill > 0 && Math.abs(this.num(r.qty) - this.fq(fill)) < 0.0001) r.autoSynced = true;
      });
      this.loadAllocation(breakdown);
    }

    this.saved = (lot.componentsConsumed || []).map(c => ({
      itemName: String(c.itemName || '').trim(),
      size: String(c.size || '').trim(),
      narration: String(c.narration || '').trim(),
      color: String(c.color || '').trim(),
      sourceType: String(c.sourceType || '').trim().toUpperCase() === 'POOL' ? 'POOL' : 'ITEM',
      qty: this.num(c.qty),
      colorGroup: String(c.colorGroup || '').trim() || 'COMMON',
      poolColor: String(c.poolColor || '').trim(),
      unit: String(c.unit || '').trim()
    })).filter(c => c.itemName);
    this.restoredSignature = this.signature();
    this.restoredLines = this.recipeLines();
  },

  // The lines the lot will be saved with, before this session's edits.
  //   New lot: the recipe.
  //   Existing lot, nothing that feeds the recipe changed: what it saved.
  //   Existing lot, quantities or colours changed: every saved line that
  //   is exactly what the recipe asked for follows the recipe to its new
  //   amount; every saved line that differs from the recipe was entered by
  //   hand and is kept as entered -- a manual entry outranks the
  //   calculation. Lines for a colour the lot no longer makes go (the
  //   server would drop them anyway); a newly checked colour brings its
  //   recipe lines in.
  baseLines() {
    const fresh = this.recipeLines();
    if (!this.saved || this.saved.length === 0) return fresh;
    if (this.signature() === this.restoredSignature) return this.saved.map(l => ({ ...l }));

    const index = lines => {
      const map = new Map();
      lines.forEach(l => {
        const k = this.lineKey(l);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(l);
      });
      return map;
    };
    const before = index(this.restoredLines || []);
    const after = index(fresh);
    const out = [];
    const taken = new Set();
    const savedKeys = new Set(this.saved.map(l => this.lineKey(l)));
    this.saved.forEach(s => {
      const k = this.lineKey(s);
      const was = (before.get(k) || [])[0];
      if (was && Math.abs(was.qty - s.qty) <= 0.0006) {
        const now = (after.get(k) || [])[0];
        if (now) out.push({ ...s, qty: now.qty });
        taken.add(k);
        return;
      }
      if (!this._stillInLot(s)) return;
      out.push({ ...s });
      taken.add(k);
    });
    fresh.forEach(l => {
      const k = this.lineKey(l);
      if (taken.has(k) || savedKeys.has(k) || before.has(k)) return;
      out.push(l);
    });
    return out;
  },

  // Recipe lines, then the operator's own edits on top: a typed quantity
  // replaces the calculated one, a line changed to another item keeps its
  // place and its quantity, a removed line stays removed, an added line is
  // kept as added -- all in the order the operator arranged, if they did.
  lines() {
    const base = this._withIds(this.baseLines()).filter(l => !this.removed.has(l.id)).map(l => {
      const swap = this.swaps.get(l.id);
      const line = swap ? { ...l, ...swap } : { ...l };
      const pinned = this.pins.has(l.id);
      if (pinned) line.qty = this.pins.get(l.id);
      return { ...line, edited: pinned || !!swap, swapped: !!swap };
    });
    return this._arranged(base.concat(this.added.map(l => ({ ...l, edited: true, addedByHand: true }))));
  },

  // Which part of the list a line is shown in: the whole lot ('') or one
  // colour. Lines move up and down among their own part only.
  sectionOf(line) {
    return this.isCommon(line.colorGroup) ? '' : line.colorGroup;
  },

  // The order the operator set with the arrows, or the recipe's own while
  // they set none. A line the arranged order has never seen -- a colour
  // checked afterwards, a material added since -- follows the arranged
  // lines in the recipe's order, so it lands at the bottom of its part.
  _arranged(lines) {
    if (!this.order) return lines;
    const at = new Map(this.order.map((id, i) => [id, i]));
    const placed = lines.filter(l => at.has(l.id)).sort((a, b) => at.get(a.id) - at.get(b.id));
    return placed.concat(lines.filter(l => !at.has(l.id)));
  },

  // One line up (-1) or down (+1) among the lines of its own part. The
  // order is what the lot saves (payloadLines), and so the order the
  // Production Sheet, its print and a later edit list the materials in --
  // the order desktop's drag handles set. Swaps the line with its
  // neighbour in that part and leaves every other line where it is.
  moveLine(id, delta) {
    const all = this.lines();
    const line = all.find(l => l.id === id);
    if (!line) return false;
    const part = all.filter(l => this.sectionOf(l) === this.sectionOf(line));
    const other = part[part.indexOf(line) + delta];
    if (!other) return false;
    const i = all.indexOf(line);
    const j = all.indexOf(other);
    const ids = all.map(l => l.id);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    this.order = ids;
    return true;
  },

  pinQty(id, qty) {
    const added = this.added.find(l => l.id === id);
    if (added) { added.qty = qty; return; }
    this.pins.set(id, qty);
  },

  unpin(id) {
    this.pins.delete(id);
  },

  // Another item on the same line -- what desktop's per-row item picker
  // does. The line keeps its place, its quantity and what it is for (the
  // whole lot or one colour); `fields` say what is drawn and from where.
  swapLine(id, fields) {
    const added = this.added.find(l => l.id === id);
    if (added) { Object.assign(added, fields); return; }
    this.swaps.set(id, { ...fields });
  },

  // "Use recipe": the line as the recipe (or, editing a lot, as it was
  // saved) has it -- its own item as well as its own quantity.
  useRecipe(id) {
    this.pins.delete(id);
    this.swaps.delete(id);
  },

  removeLine(id) {
    const i = this.added.findIndex(l => l.id === id);
    if (i !== -1) { this.added.splice(i, 1); return; }
    this.removed.add(id);
    this.pins.delete(id);
    this.swaps.delete(id);
  },

  addLine(line) {
    const id = `add:${++this.rowSeq}`;
    this.added.push({ ...line, id });
    return id;
  },

  // What goes to saveProduction.
  payloadLines() {
    return this.lines().map(l => ({
      itemName: l.itemName,
      size: l.size || '',
      narration: l.narration || '',
      color: l.color || '',
      sourceType: l.sourceType === 'POOL' ? 'POOL' : 'ITEM',
      qty: this.num(l.qty),
      colorGroup: l.colorGroup || 'COMMON',
      poolColor: l.poolColor || '',
      unit: l.unit || ''
    }));
  },

  primaryLabel() {
    const g = this.groups.find(x => x.radio && x.key === this.primaryKey);
    return g ? g.label : '';
  },

  // production.js's submit handler, the checks it makes before sending.
  validate() {
    if (this.mode === 'qty') {
      if (String(this.plainQty).trim() === '' || !Number.isFinite(Number(this.plainQty))) return 'Enter the quantity produced.';
      return '';
    }
    const checked = this.checkedColorQtys();
    if (checked.length === 0) return 'Check at least one colour and enter its quantity.';
    if (checked.some(c => c.qty === 0)) return 'Every checked colour needs a quantity.';
    if (this.hasRadio() && !this.primaryKey) return 'Pick which group is Primary — its quantities become this lot\'s total.';
    return this.allocationError();
  }
};

// ================================================================
// PRODUCTION — card list + the "Log Lot" full-screen sheet, the primary
// action screen.
//
// The form asks what desktop's Production Lot form asks, in the same
// order, and records what desktop records (MApp.LotModel holds desktop's
// rules):
//   1. Which process -- one search across every active process, or the
//      Size → Model → Process Type cascade to narrow it down first.
//   2. How many -- one quantity, or a quantity per colour. The colours
//      arrive grouped exactly as desktop groups them: the Primary group
//      whose quantities make the lot total, secondary groups that follow
//      it, the "Other" sub-groups recorded alongside, the grid that says
//      which colour went with which when the numbers alone cannot.
//   3. What it consumed -- the recipe scaled to those quantities, every
//      line open to correction. A corrected line keeps its number: a
//      manual entry outranks the calculation.
//   4. Who made it, for how much, and where it stands.
// Logging a lot keeps the sheet open on the same process, ready for the
// next lot -- a supervisor logs several of one process in a row.
// ================================================================
MApp.Production = {
  PROCESS_SIZE_LIST: ['12 inch', '14 inch', '16 inch', '20 inch', '24 inch', '26 inch'],

  // Production had no search at all and capped its list at 50 rows, so the
  // 51st lot was unreachable by any interaction the app offered. Process
  // name, contractor, status and colour are all searchable here because
  // that is how a lot is described on the floor -- "26 kalpi red" spans
  // three of these fields and matched nothing before.
  SEARCH: {
    fields: [
      { key: 'lotNumber', weight: 10, label: 'Lot' },
      { key: 'process', weight: 6, label: 'Process',
        get: l => (MApp.Production.processById[l.processId] || {}).processName || l.processId },
      { key: 'assignedTo', weight: 5, label: 'Assigned to' },
      { key: 'status', weight: 4, label: 'Status' },
      { key: 'productName', weight: 4, label: 'Product' },
      // A lot's colours live in colorBreakdown (and, on a lot logged
      // before breakdowns existed, in color). This read a colorQty field
      // no lot has ever carried, so "red" matched no lot by its colour.
      { key: 'colors', weight: 3, label: 'Colour',
        get: l => (l.colorBreakdown || []).map(c => c && c.color).concat(l.color ? [l.color] : []) },
      { key: 'output', weight: 2, label: 'Output item', get: l => l.outputItemName || '' },
      { key: 'date', weight: 2, label: 'Date',
        get: l => MApp.Util.formatDateDisplay(l.dateRaw) }
    ]
  },

  // deleteProductionBulk takes production row IDs plus, per row, what the
  // list showed -- the server skips (rather than deletes) any lot that has
  // changed since, the same guard desktop's bulk delete sends.
  SELECT: {
    key: 'production',
    noun: 'lot',
    plural: 'lots',
    method: 'deleteProductionBulk',
    payload: rows => [
      rows.map(r => r.rowIdx),
      rows.map(r => ({ rowIdx: r.rowIdx, expectedProductId: r.productId || '', expectedQty: r.qty }))
    ],
    onDone: () => MApp.Production.load({ keep: true }),

    // The same long-press selection that arms a bulk delete also arms a
    // bulk document job: the lots picked out of the list go to the
    // printer, to a PDF or into a share sheet as one multi-page set of
    // production sheets. Selecting the four lots a contractor is coming
    // to collect is how "print these" is actually asked on the floor, and
    // the phone could only ever produce one sheet at a time.
    documents: {
      label: 'Sheets',
      run: rows => MApp.ProductionSheet.printSheets(rows)
    }
  },

  entries: [],
  searchTerm: '',
  lots: [],
  // What the list is showing after search and the pending filter -- what
  // the print/download/share actions act on. Set by render().
  filtered: [],
  allProcesses: [],
  activeProcesses: [],
  processById: {},
  models: [],
  processTypes: [],
  contractors: [],
  colorMaster: [],
  items: [],
  bomProducts: null,
  _pendingOnly: false,

  selection: { size: '', model: '', type: '', processId: '', process: null, productId: '', productName: '' },
  model: null,
  selectedStatus: 'Pending',
  selectedAssignedTo: '',
  selectedExtraChargeType: '',
  selectedExtraChargeAmount: 0,
  outputItemName: '',
  editingLot: null,
  _procSelectSeq: 0,
  _materialsOpen: false,
  // The process the last lot from this sheet was logged under; see pickProcess.
  _lastLoggedProcessId: '',

  mount() {
    this.bomProducts = null;
    this.load();
  },

  // `keep`: the refresh after a change made from this list -- a status,
  // an edit, a delete, a lot logged, a sync. The list stays up and comes
  // back under the same search, filter, pages and scroll
  // (MApp.Util.keepScroll); a status change no longer sends the storekeeper
  // back to the top of the lots. Without it the screen starts over, as it
  // should when it opens.
  async load(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('production-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      MApp.Util.renderSkeleton(listEl, 4);
      // Taken now rather than when the data lands, so a refresh that
      // overtakes this load finds Home's filter already in place.
      this._pendingOnly = MApp.State.productionFilter === 'pending';
      MApp.State.productionFilter = '';
      // What the box says: empty on a fresh screen, and whatever was typed
      // when a failed load is retried.
      const box = document.getElementById('production-search');
      this.searchTerm = box ? box.value : '';
      MApp.Paging.reset('production');
    }

    // getProcessData here is supplementary (display-name lookup for
    // processById, plus the Log Lot cascade's own reference data) --
    // best-effort, caught independently so it can never block
    // Production's own offline-cached list render, same pattern as
    // Round 1's Stock fix. On failure the list still renders (falling
    // back to raw processId instead of a friendly name) and opening
    // Log Lot still degrades exactly as it already did offline.
    const procPromise = MApp.Api.call('getProcessData').catch(() => null);

    try {
      const lotsRes = await MApp.Api.callCached('getProductionData');
      if (stale()) return;
      if (!lotsRes || !lotsRes.success) {
        MApp.Util.loadFailed(listEl, lotsRes && lotsRes.message, () => this.load(), keep);
        return;
      }

      const procRes = await procPromise;
      if (stale()) return;
      this.lots = lotsRes.data || [];
      // A failed read keeps the processes already loaded rather than
      // emptying them. load() runs after every lot is logged, so offline
      // an empty list meant the cleared sheet's process picker offered
      // nothing at all -- not even the process just logged.
      if (procRes && procRes.success) this.allProcesses = procRes.data || [];
      this.activeProcesses = this.allProcesses.filter(p => p.active);
      this.processById = {};
      this.allProcesses.forEach(p => { this.processById[p.processId] = p; });

      this._offlineCachedAt = lotsRes._offlineCachedAt || null;
      this._pendingSyncCount = await OfflineCache.outbox.countPendingForMethod('saveProduction');
      if (stale()) return;

      // Indexed after processById is built -- the Process field resolves
      // through it, so indexing earlier would bake in raw processIds.
      this.entries = MApp.Search.index(this.lots, this.SEARCH);
      MApp.SearchBox.attach('production-search', term => this.onSearch(term));

      const restoreScroll = MApp.Util.keepScroll(listEl);
      MApp.SearchBox.timed('production-search', () => this.render());
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.load(), keep);
    }
  },

  onSearch(term) {
    this.searchTerm = term || '';
    // A new query starts at page one rather than inheriting however far
    // the previous result set had been expanded.
    MApp.Paging.reset('production');
    this.render();
  },

  // "Red 20 · Blue 20" -- the colours that make up the lot's quantity,
  // then any it records alongside. Blank for a single-quantity lot.
  _colorSummary(lot) {
    const breakdown = (lot.colorBreakdown || []).filter(c => c && c.color);
    if (breakdown.length === 0) return lot.color ? String(lot.color) : '';
    const fmt = q => Number(Number(q || 0).toFixed(4)).toString();
    const counting = breakdown.filter(c => c.countsTowardTotal !== false).map(c => `${c.color} ${fmt(c.qty)}`);
    const others = breakdown.filter(c => c.countsTowardTotal === false).map(c => c.color);
    const shown = counting.slice(0, 4);
    let text = shown.join(' · ');
    if (counting.length > shown.length) text += ` · +${counting.length - shown.length} more`;
    if (others.length) text += `${text ? ' — ' : ''}with ${others.slice(0, 3).join(', ')}${others.length > 3 ? '…' : ''}`;
    return text;
  },

  render() {
    const listEl = document.getElementById('production-list');
    if (!listEl) return;

    let lots = MApp.Search.run(this.entries, this.searchTerm);
    const offlineBanner = this._offlineCachedAt ? MApp.Util.offlineBannerHtml(this._offlineCachedAt) : '';
    const pendingSyncBanner = this._pendingSyncCount > 0
      ? MApp.Util.pendingSyncBannerHtml(this._pendingSyncCount, 'lot')
      : '';
    const pendingOnlyBanner = this._pendingOnly
      ? `<div class="mb-offline-banner" style="background:var(--mb-safety-faint);color:var(--mb-ink);margin-bottom:var(--mb-sp-3);">
           <span>Showing pending &amp; in-progress lots only</span>
           <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-clear-filter>Clear</button>
         </div>`
      : '';
    const banner = offlineBanner + pendingSyncBanner + pendingOnlyBanner;
    if (this._pendingOnly) {
      lots = lots.filter(l => l.status === 'Pending' || l.status === 'In Progress');
    }

    // Every lot the search and the pending filter leave, not just the
    // page of them on screen: a document is printed from what was asked
    // for, and paging is a scrolling convenience that has no business
    // deciding what lands on paper.
    this.filtered = lots;

    const page = MApp.Paging.take('production', lots, () => this.render());
    const shown = page.rows;
    MApp.SearchBox.setCount('production-search', page.shown, page.total, page.meta);

    if (lots.length === 0) {
      listEl.innerHTML = banner;
      const empty = document.createElement('div');
      listEl.appendChild(empty);
      MApp.Util.renderEmpty(empty, this.searchTerm.trim()
        ? { title: 'No matching lots', body: `Nothing matches “${this.searchTerm.trim()}”.` }
        : { title: 'No lots logged today', body: 'Tap + to log the first lot.' });
    } else {
      listEl.innerHTML = banner + shown.map((l, i) => {
        const process = this.processById[l.processId];
        const processName = process ? process.processName : l.processId;
        const colors = this._colorSummary(l);
        // What the lot credits the Warehouse Pool as, when that is not the
        // process's own output -- a rework or variant run. Desktop shows it
        // on the form; on a card it is the one thing that says this lot's
        // stock went somewhere unusual.
        const output = l.outputItemName && process && !MApp.LotModel.sameText(l.outputItemName, process.outputItemName)
          ? l.outputItemName : '';
        const extras = [
          this._receivedText(l) ? `<span class="mapp-lot-extra mapp-lot-received">${MApp.Util.escapeHtml(this._receivedText(l))}</span>` : '',
          colors ? `<span class="mapp-lot-colors-text">${MApp.Util.escapeHtml(colors)}</span>` : '',
          l.productName ? `<span class="mapp-lot-extra">For ${MApp.Util.escapeHtml(l.productName)}</span>` : '',
          output ? `<span class="mapp-lot-extra">Output: ${MApp.Util.escapeHtml(output)}</span>` : '',
          Number(l.contractorPayable) > 0 ? `<span class="mapp-lot-extra">Payable ${MApp.Util.escapeHtml(MApp.Util.formatCurrency(l.contractorPayable))}</span>` : ''
        ].filter(Boolean);
        return `
          <div class="mb-card">
            <div class="mb-card-row">
              <div>
                <div class="mb-card-title">${MApp.Util.escapeHtml(l.lotNumber)}</div>
                <div class="mb-card-sub">${MApp.Util.escapeHtml(processName)}</div>
              </div>
              <div style="text-align:right;">
                <div class="mb-card-number">${MApp.Util.escapeHtml(MApp.LotModel.formatQty(l.qty))}</div>
                <div class="mb-card-sub">${MApp.Util.escapeHtml(MApp.Util.formatNameCase(l.assignedTo) || '—')}</div>
              </div>
            </div>
            ${extras.length ? `<div class="mapp-lot-extras">${extras.join('')}</div>` : ''}
            ${MApp.LotRef.tagsHtml(l.lotRefs)}
            <!-- Status and date together on the left, actions on the right.
                 The date was stacked under the process name, which left
                 everything hugging the left edge with the quantity marooned
                 opposite it; it belongs beside the status because the two
                 are read as one thought -- what state is this lot in, and
                 since when. -->
            <div class="mapp-lot-footer mb-mt-2">
              <div class="mapp-lot-meta">
                ${this._statusSelectHtml(l, i)}
                <span class="mapp-lot-date">${MApp.Util.escapeHtml(MApp.Util.formatDateDisplay(l.dateRaw) || '—')}</span>
              </div>
              <div class="mapp-lot-actions">
                ${this._receiveActionHtml(l, i)}
                <button type="button" class="mapp-lot-action" title="Edit lot" aria-label="Edit lot" data-lot-action="edit" data-lot-index="${i}">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
                </button>
                <button type="button" class="mapp-lot-action" title="Production sheet" aria-label="Production sheet" data-lot-action="sheet" data-lot-index="${i}">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2h9l3 3v17H6z"/><path d="M9 9h6M9 13h6M9 17h4"/></svg>
                </button>
                <button type="button" class="mapp-lot-action mapp-lot-action-danger" title="Delete lot" aria-label="Delete lot" data-lot-action="delete" data-lot-index="${i}">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/></svg>
                </button>
              </div>
            </div>
          </div>`;
      }).join('') + MApp.Paging.moreHtml(page);

      // A saved change reloads the list (changeStatus), which redraws the
      // select in its new colour; a refused one puts back what it showed.
      listEl.querySelectorAll('select[data-lot-action="status"]').forEach(sel => {
        sel.addEventListener('change', async () => {
          const lot = shown[Number(sel.dataset.lotIndex)];
          const prev = sel.dataset.shown;
          // Long-press selection: a tap on a card means "toggle this lot",
          // never "change its status" (the CSS also keeps the tap off the
          // select while selecting).
          if (!lot || MApp.Select.isActive(this.SELECT.key)) {
            sel.value = prev;
            return;
          }
          if (sel.value === prev) return;
          sel.disabled = true;
          try {
            if (!(await this.changeStatus(lot, sel.value))) sel.value = prev;
          } finally {
            if (sel.isConnected) sel.disabled = false;
          }
        });
      });

      listEl.querySelectorAll('button[data-lot-action]').forEach(btn => {
        btn.addEventListener('click', () => {
          // Index into the array the rows were rendered FROM. It happened
          // to be safe to index `lots` while mapping `shown` only because
          // one is a prefix of the other -- but Edit/Delete acting on the
          // wrong lot is not a bug worth leaving to that coincidence.
          const lot = shown[Number(btn.dataset.lotIndex)];
          if (!lot) return;
          if (btn.dataset.lotAction === 'edit') this.openEditSheet(lot);
          else if (btn.dataset.lotAction === 'sheet') MApp.ProductionSheet.open(lot);
          else if (btn.dataset.lotAction === 'receive') this.openReceiveSheet(lot);
          else this.deleteLot(lot);
        });
      });

      listEl.querySelectorAll('button[data-lot-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
          // While selecting, a tap on a card toggles that lot.
          if (!MApp.Select.isActive(this.SELECT.key)) MApp.LotRef.view(Number(btn.dataset.lotRef));
        });
      });

      MApp.Select.enable(listEl, shown, this.SELECT);
    }

    const clearBtn = listEl.querySelector('[data-clear-filter]');
    if (clearBtn) clearBtn.addEventListener('click', () => { this._pendingOnly = false; this.render(); });
  },

  // ── Download / print / share, over more than one lot ─────────────────
  // Production could produce exactly one document: a single lot's sheet,
  // and only with that lot's sheet open. Everything the tab is actually
  // asked for -- today's run as one list, or a stack of sheets for the
  // lots going out -- had no route at all, on a screen whose whole point
  // is that it is the one in the operator's hand.
  //
  // Two documents, because they answer different questions: the log is
  // the lots (one row each, for reconciling), the sheets are the
  // materials (one page each, for picking and counting). Both go through
  // MApp.Print's own chooser, so each one prints, downloads as a PDF or
  // goes into the phone's share sheet -- the bulk download and bulk share
  // this tab never had.
  //
  // Both act on what the list is showing, so the search box and the
  // pending filter are how a job is narrowed. A specific handful of lots
  // instead: long-press to select them and use Sheets on the selection
  // bar (SELECT.documents above).
  async printMenu() {
    const lots = this.filtered || [];
    if (lots.length === 0) {
      MApp.Toast.error('No lots to print.');
      return;
    }
    const n = lots.length;
    const picked = await MApp.Picker.open({
      title: 'Production',
      searchable: false,
      items: [
        { value: 'log', label: 'Production log', sublabel: `${n} lot${n === 1 ? '' : 's'}, one row each` },
        { value: 'sheets', label: 'Production sheets', sublabel: `${n} sheet${n === 1 ? '' : 's'}, one page each` }
      ]
    });
    if (!picked) return;
    if (picked.value === 'log') this.printReport();
    else MApp.ProductionSheet.printSheets(lots);
  },

  printReport() {
    const lots = this.filtered || [];
    const term = (this.searchTerm || '').trim();
    const parts = [`${lots.length} lot${lots.length === 1 ? '' : 's'}`];
    if (term) parts.push(`matching "${term}"`);
    if (this._pendingOnly) parts.push('pending & in progress only');

    MApp.Print.report({
      title: 'Production Log',
      subtitle: parts.join(' · '),
      filename: 'Production_Log',
      columns: [
        { label: 'Date', get: l => MApp.Util.formatDateDisplay(l.dateRaw) },
        { label: 'Lot', get: l => l.lotNumber || '' },
        { label: 'Process', get: l => (this.processById[l.processId] || {}).processName || l.processId || '' },
        { label: 'Output item', get: l => l.outputItemName || '' },
        { label: 'Colours', get: l => this._colorSummary(l) },
        { label: 'Qty', align: 'right', get: l => MApp.LotModel.formatQty(l.qty) },
        { label: 'Assigned to', get: l => MApp.Util.formatNameCase(l.assignedTo || '') },
        { label: 'Status', get: l => l.status || 'Pending' },
        // Blank rather than a printed zero: a lot with no rate on file and
        // a lot that genuinely costs nothing are not the same thing, and
        // "₹0.00" down a column reads as the second.
        { label: 'Payable', align: 'right',
          get: l => (Number(l.contractorPayable) > 0 ? MApp.Util.formatCurrency(l.contractorPayable) : '') }
      ],
      rows: lots
    });
  },

  STATUS_OPTIONS: ['Pending', 'In Progress', 'Completed', 'Cancelled'],

  // The STATUS_OPTIONS entry a stored status means, matched the way the
  // server compares statuses -- trimmed, in any case -- with a blank one
  // read as Pending. null for anything else, such as a value an import left.
  _statusOption(status) {
    const s = String(status || '').trim().toLowerCase() || 'pending';
    return this.STATUS_OPTIONS.find(o => o.toLowerCase() === s) || null;
  },

  // A lot card's status, as an inline dropdown. A stored status that is not
  // one of the four still shows as itself (a disabled first option) rather
  // than silently as "Pending", and data-shown keeps what the select showed,
  // so a refused change can put exactly that back.
  _statusSelectHtml(lot, i) {
    const e = MApp.Util.escapeHtml;
    const current = this._statusOption(lot.status);
    const shown = current || String(lot.status).trim();
    const options = (current ? '' : `<option value="${e(shown)}" selected disabled>${e(shown)}</option>`)
      + this.STATUS_OPTIONS.map(s => `<option value="${s}"${s === current ? ' selected' : ''}>${s}</option>`).join('');
    return `<select class="mb-chip mb-chip-select ${MApp.Util.statusChipClass(shown)}" data-lot-action="status" data-lot-index="${i}" data-shown="${e(shown)}" aria-label="Status for lot ${e(lot.lotNumber)}">${options}</select>`;
  },

  // Marking a lot done at the machine. Previously this meant opening the
  // full edit sheet -- process cascade, colour checklist and all -- to
  // change one field, which is why it is the single most obvious phone
  // action in the product and was the one it could not do.
  //
  // Two things this does NOT do with the server's answer:
  //
  //   It does not send a canned success message. Completing a lot can
  //   drive a Warehouse Pool bucket negative, and the server says so in
  //   its own message ("Warehouse Pool stock will now show negative for
  //   this item"). MApp.Util.mutateSimple replaces that with whatever
  //   string the caller passed, which would swallow exactly the signal
  //   this app treats as important, so the toast is raised here instead.
  //
  //   It does not skip expected_qty. That is a concurrency guard: the
  //   server refuses the update if the record has been modified or
  //   shifted since this list was drawn, which on a phone showing a list
  //   loaded some time ago is a real possibility rather than a formality.
  //
  // The status comes from the card's dropdown (_statusSelectHtml). Resolves
  // true once the server has saved it, false for anything else.
  async changeStatus(lot, newStatus) {
    if (!newStatus || newStatus === lot.status) return false;
    // A partly received lot asks first -- the same question desktop asks.
    const note = this._statusChangeNote(lot, newStatus);
    if (note && !window.confirm(note)) return false;

    try {
      const res = await Api.mutateWithId(
        'updateProductionStatus', Api.newMutationId(), lot.rowIdx, lot.qty, newStatus
      );
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not update the status.');
        return false;
      }
      // The server's own message, warning and all.
      MApp.Toast.success(res.message || `Status set to ${newStatus}.`);
      this.load({ keep: true });
      return true;
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server. Please try again.');
      return false;
    }
  },

  // ── Receive against a lot (migration 055) ──────────────────────────────
  // A lot that comes back in parts records each delivery, colour by colour.
  // What came back goes into the Warehouse Pool when it is received and
  // uses up its share of the lot's materials; the rest is the lot's
  // balance, and receiving the last of it completes the lot. The same
  // getProductionReceipts / saveProductionReceipt / deleteProductionReceipt
  // desktop uses. Online only, like a status change: a receipt is checked
  // against the lot's balance as it stands on the server.

  _isOpenStatus(status) {
    const s = String(status || '').trim().toLowerCase();
    return s === '' || s === 'pending' || s === 'in progress';
  },

  // The card's "Received 4 · Balance 6" line: shown while a lot is open,
  // and on a cancelled lot that received something before it was dropped.
  _receivedText(lot) {
    const q = n => MApp.Util.formatQty(Number(n) || 0);
    const received = Number(lot.receivedQty) || 0;
    if (this._isOpenStatus(lot.status)) {
      return `${received > 0 ? `Received ${q(received)} · ` : ''}Balance ${q(lot.balanceQty)}`;
    }
    if (received > 0 && this._statusOption(lot.status) === 'Cancelled') return `Received ${q(received)}`;
    return '';
  },

  _receiveActionHtml(lot, i) {
    const open = this._isOpenStatus(lot.status) && Number(lot.qty) > 0;
    if (!open && !(Number(lot.receiptCount) > 0)) return '';
    const label = open ? 'Receive' : 'Receipts';
    return `<button type="button" class="mapp-lot-action" title="${label}" aria-label="${label}" data-lot-action="receive" data-lot-index="${i}">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v11"/><path d="M7 9l5 5 5-5"/><path d="M4 15v5h16v-5"/></svg>
                </button>`;
  },

  _statusChangeNote(lot, newStatus) {
    const q = n => MApp.Util.formatQty(Number(n) || 0);
    const received = Number(lot.receivedQty) || 0;
    const balance = Number(lot.balanceQty) || 0;
    if (!(received > 0 && balance > 0)) return null;
    const head = `Lot ${lot.lotNumber} has received ${q(received)} of ${q(lot.qty)}.`;
    if (newStatus === 'Completed') {
      return `${head}\n\nMarking it Completed counts the ${q(balance)} not received yet as received now: they go into the Warehouse Pool and use up their materials.`;
    }
    if (newStatus === 'Cancelled') {
      return `${head}\n\nCancelling keeps the ${q(received)} received and drops the ${q(balance)} not received.`;
    }
    return null;
  },

  async openReceiveSheet(lot) {
    this._receiveLot = lot;
    this._receiveData = null;
    const body = document.getElementById('receive-lot-body');
    if (body) body.innerHTML = '<div class="mb-field-hint">Loading…</div>';
    const footer = document.getElementById('receive-lot-footer');
    if (footer) footer.hidden = true;
    const title = document.getElementById('receive-lot-title');
    if (title) title.textContent = `Receive · ${lot.lotNumber}`;
    MApp.Sheet.open('sheet-receive-lot');
    await this.loadReceipts();
  },

  closeReceiveSheet() {
    MApp.Sheet.close('sheet-receive-lot');
  },

  async loadReceipts() {
    const lot = this._receiveLot;
    if (!lot) return;
    const body = document.getElementById('receive-lot-body');
    try {
      const res = await MApp.Api.call('getProductionReceipts', lot.rowIdx);
      if (!res || !res.success) throw new Error((res && res.message) || 'Could not load the receipts.');
      this._receiveData = res.data;
      this.renderReceiveSheet();
    } catch (err) {
      if (body) {
        body.innerHTML = `<div class="mb-offline-banner" style="background:var(--mb-enamel-red-bg);color:var(--mb-enamel-red-ink);display:block;">${MApp.Util.escapeHtml(err.message || 'Could not load the receipts.')}</div>`;
      }
    }
  },

  _receiptLineLabel(line) {
    if (!line.color) return 'Whole lot';
    return line.size ? `${line.color} (${line.size})` : line.color;
  },

  renderReceiveSheet() {
    const data = this._receiveData;
    const body = document.getElementById('receive-lot-body');
    if (!data || !body) return;
    const e = MApp.Util.escapeHtml;
    const q = n => e(MApp.Util.formatQty(Number(n) || 0));
    const { lot, lines, receipts, canReceive } = data;
    const process = this.processById[lot.processId];

    let closed = '';
    if (lot.status === 'Completed') closed = 'This lot is Completed, so all of it counts as received.';
    else if (lot.status === 'Cancelled') closed = 'This lot is Cancelled. What was received stays received; the rest was dropped.';
    else if (!canReceive) closed = 'Nothing is left to receive on this lot.';

    const today = MApp.Util.todayInputValue();
    const lineFields = canReceive ? lines.map((line, i) => {
      const open = line.balance > 0;
      return `<div class="mb-field">
          <label for="receive-line-${i}">${e(this._receiptLineLabel(line))}</label>
          <div class="mapp-receive-line">
            <input type="number" id="receive-line-${i}" class="mapp-receive-qty" data-line="${i}" inputmode="decimal" step="any" min="0"
              max="${line.balance}" placeholder="0" ${open ? '' : 'disabled'}>
            <button type="button" class="mb-btn mb-btn-secondary mapp-receive-all" data-line="${i}" ${open ? '' : 'disabled'}>All</button>
          </div>
          <div class="mb-field-hint">Lot ${q(line.qty)} · Received ${q(line.received)} · Balance ${q(line.balance)}</div>
        </div>`;
    }).join('') : '';

    const history = (receipts || []).length
      ? receipts.map(r => `
          <div class="mb-card">
            <div class="mb-card-row">
              <div>
                <div class="mb-card-title">${e(r.date)}</div>
                <div class="mb-card-sub">${r.lines.map(l => (l.color ? `${e(this._receiptLineLabel(l))} ${q(l.qty)}` : q(l.qty))).join(' · ')}</div>
                ${r.remarks ? `<div class="mb-card-sub">${e(r.remarks)}</div>` : ''}
                ${r.byName ? `<div class="mb-card-sub">By ${e(r.byName)}</div>` : ''}
              </div>
              <div style="text-align:right;">
                <div class="mb-card-number">${q(r.qty)}</div>
                ${this._isOpenStatus(lot.status) ? `<button type="button" class="mb-btn-text mapp-receipt-delete" data-receipt-id="${Number(r.id)}">Delete</button>` : ''}
              </div>
            </div>
          </div>`).join('')
      : '<div class="mb-field-hint">Nothing received against this lot yet.</div>';

    body.innerHTML = `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${e(lot.lotNumber)}</div>
            <div class="mb-card-sub">${e(process ? process.processName : lot.processId)}</div>
            <div class="mb-card-sub">${e(MApp.Util.formatNameCase(lot.assignedTo) || '—')}</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number">${q(lot.balanceQty)}</div>
            <div class="mb-card-sub">balance of ${q(lot.qty)}</div>
            <div class="mb-card-sub">received ${q(lot.receivedQty)}</div>
          </div>
        </div>
      </div>
      ${closed ? `<div class="mb-offline-banner mb-mt-2" style="background:var(--mb-safety-faint);color:var(--mb-ink);display:block;">${e(closed)}</div>` : ''}
      ${canReceive ? `
        <div class="mapp-section-label mb-mt-4">Receiving now</div>
        ${lineFields}
        <div class="mb-field">
          <label for="receive-lot-date">Received on</label>
          <input type="date" id="receive-lot-date" value="${e(today)}" min="${e(lot.dateRaw || '')}" max="${e(today)}">
        </div>
        <div class="mb-field">
          <label for="receive-lot-remarks">Remarks</label>
          <textarea id="receive-lot-remarks" rows="2" maxlength="500" placeholder="e.g. challan no., vehicle, who brought it"></textarea>
        </div>` : ''}
      <div class="mapp-section-label mb-mt-4">Received so far</div>
      ${history}`;

    const footer = document.getElementById('receive-lot-footer');
    if (footer) footer.hidden = !canReceive;

    body.querySelectorAll('.mapp-receive-all').forEach(btn => {
      btn.addEventListener('click', () => {
        const line = lines[Number(btn.dataset.line)];
        const input = body.querySelector(`.mapp-receive-qty[data-line="${btn.dataset.line}"]`);
        if (line && input) input.value = line.balance;
      });
    });
    body.querySelectorAll('.mapp-receipt-delete').forEach(btn => {
      btn.addEventListener('click', () => this.deleteReceipt(Number(btn.dataset.receiptId)));
    });
  },

  async saveReceipt() {
    const lot = this._receiveLot;
    const data = this._receiveData;
    const body = document.getElementById('receive-lot-body');
    if (!lot || !data || !body) return;

    const entered = [];
    body.querySelectorAll('.mapp-receive-qty').forEach(input => {
      const line = data.lines[Number(input.dataset.line)];
      const qty = parseFloat(input.value);
      if (line && isFinite(qty) && qty > 0) entered.push({ line, qty });
    });
    if (entered.length === 0) {
      MApp.Toast.error('Enter how many came back.');
      return;
    }
    const over = entered.find(x => x.qty > x.line.balance + 1e-9);
    if (over) {
      MApp.Toast.error(`Only ${MApp.Util.formatQty(over.line.balance)} of ${this._receiptLineLabel(over.line)} ${over.line.balance === 1 ? 'is' : 'are'} still to come.`);
      return;
    }

    const btn = document.getElementById('receive-lot-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      const res = await Api.mutateWithId('saveProductionReceipt', Api.newMutationId(), {
        rowIdx: lot.rowIdx,
        date: (document.getElementById('receive-lot-date') || {}).value || '',
        remarks: ((document.getElementById('receive-lot-remarks') || {}).value || '').trim(),
        lines: entered.map(x => ({ color: x.line.color, size: x.line.size, qty: x.qty }))
      });
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not save the receipt.');
        return;
      }
      // The server's own message: what is still to come, a completion, or
      // a pool warning.
      MApp.Toast.success(res.message || 'Receipt saved.');
      this.closeReceiveSheet();
      this.load({ keep: true });
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server. Please try again.');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Save receipt'; }
    }
  },

  async deleteReceipt(receiptId) {
    const data = this._receiveData;
    const receipt = data && data.receipts.find(r => Number(r.id) === Number(receiptId));
    if (!receipt) return;
    if (!window.confirm(`Delete the receipt of ${MApp.Util.formatQty(receipt.qty)} dated ${receipt.date}? Its items come back out of the Warehouse Pool and its materials go back into stock.`)) return;
    const res = await MApp.Util.mutateSimple('deleteProductionReceipt', [Number(receiptId)], null);
    if (!res || !res.success) return;
    MApp.Toast.success(res.message || 'Receipt deleted.');
    await this.loadReceipts();
    this.load({ keep: true });
  },

  // Desktop's delete: the lot's product and quantity go along so the
  // server refuses a lot that changed since this list was drawn, and the
  // server's own message comes back -- deleting a lot whose pool credit
  // was already drawn on says so, and a canned "Lot deleted." swallowed it.
  async deleteLot(lot) {
    if (!MApp.Util.confirmDelete(lot.lotNumber)) return;
    const res = await MApp.Util.mutateSimple('deleteProduction', [lot.rowIdx, lot.productId || '', lot.qty], null);
    if (!res || !res.success) return;
    MApp.Toast.success(res.message || 'Lot deleted.');
    this.load({ keep: true });
  },

  // ── Size/Model/Process Type helpers (mirror desktop's App.Utils, kept
  // local since the mobile bundle shares nothing with desktop Script.html) ──
  getSizeFromOutputItemName(text) {
    const lower = String(text || '').toLowerCase();
    return this.PROCESS_SIZE_LIST.find(s => lower.includes(s)) || 'General';
  },

  getModelFromOutputItemName(text) {
    const lower = String(text || '').toLowerCase();
    const models = [...(this.models || [])].sort((a, b) => String(b.name || '').length - String(a.name || '').length);
    const match = models.find(m => m.name && lower.includes(String(m.name).toLowerCase()));
    return match ? match.name : 'General';
  },

  _resetFormState() {
    // Abandon any onProcessSelected still in flight. Its guard is the
    // ONLY thing standing between a slow process load and a form that has
    // since been torn down, and until this bump the guard only ever moved
    // when a NEW process was picked -- so a load started before the sheet
    // was closed still passed `mySeq === _procSelectSeq` when it landed,
    // and painted the old process's colour groups, quantity grid and
    // recipe into the freshly-reopened blank form. selection.process was
    // null by then, so the form looked filled in but Log Lot answered
    // "Choose a process first": stale on screen and dead to the touch.
    this._procSelectSeq++;
    this.selection = { size: '', model: '', type: '', processId: '', process: null, productId: '', productName: '' };
    this.model = null;
    this.outputItemName = '';
    this.selectedStatus = 'Pending';
    this.selectedAssignedTo = '';
    this.selectedExtraChargeType = '';
    this.selectedExtraChargeAmount = 0;
    this._materialsOpen = false;
    this._rateCache = {};
    MApp.LotRef.reset();
  },

  // ── Log Lot sheet ──────────────────────────────────────────────────
  async openLogLotSheet() {
    const stale = MApp.Util.openGuard(this);
    this.editingLot = null;
    this._resetFormState();

    const titleEl = document.querySelector('#sheet-log-lot h2');
    if (titleEl) titleEl.textContent = 'Log Lot';
    const saveBtn = document.getElementById('log-lot-save-btn');
    if (saveBtn) saveBtn.textContent = 'Log Lot';

    document.getElementById('log-lot-body').innerHTML = this._skeletonFormHtml();
    MApp.Sheet.open('sheet-log-lot');

    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureRefData();
      if (stale()) return;
      document.getElementById('log-lot-body').innerHTML = this._formHtml(null);
      this._wireForm();
    } catch (err) {
      MApp.Toast.error('Could not load production reference data: ' + (err.message || ''));
      this.closeLogLotSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  closeLogLotSheet() {
    // Closing abandons an in-flight process load as well, so it cannot
    // keep writing to this.model and this.selection behind a shut sheet.
    this._procSelectSeq++;
    MApp.LotRef.closeDetail();
    MApp.Sheet.close('sheet-log-lot');
  },

  // ── Edit — processId is immutable on an existing lot (save_production's
  // own contract: "Process cannot be changed on an existing lot"), so the
  // cascade is replaced by a locked label and everything else is the
  // create form, restored from what the lot saved.
  async openEditSheet(lot) {
    const stale = MApp.Util.openGuard(this);
    this.editingLot = lot;
    this._resetFormState();
    this.selection.processId = lot.processId;
    this.selection.productId = lot.productId || '';
    this.selection.productName = lot.productName || '';
    this.selectedStatus = lot.status || 'Pending';
    this.selectedAssignedTo = lot.assignedTo || '';
    this.selectedExtraChargeType = lot.extraChargeType || '';
    this.selectedExtraChargeAmount = MApp.Util.toNumber(lot.extraChargeAmount);

    const titleEl = document.querySelector('#sheet-log-lot h2');
    if (titleEl) titleEl.textContent = 'Edit Lot';
    const saveBtn = document.getElementById('log-lot-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save Changes';

    document.getElementById('log-lot-body').innerHTML = this._skeletonFormHtml();
    MApp.Sheet.open('sheet-log-lot');
    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureRefData();
      if (stale()) return;
      const process = this.processById[lot.processId] || this.allProcesses.find(p => p.processId === lot.processId) || null;
      this.selection.process = process;
      // selection.size/model/type are the cascade FILTER and nothing else
      // (see _cascadeMatches). An edit renders no cascade -- the process is
      // locked -- so there is nothing to seed, and what used to read those
      // fields for this lot's own size and type now reads the process.
      // This lot's own saved Output Item Name, not the process default --
      // reopening a customised lot must not quietly reset it.
      this.outputItemName = lot.outputItemName || (process ? (process.outputItemName || '') : '');
      document.getElementById('log-lot-body').innerHTML = this._formHtml(lot);
      this._wireForm();
      if (process) await this.onProcessSelected(lot.processId, { lot });
      this._showContractorRate();
    } catch (err) {
      MApp.Toast.error('Could not load this lot: ' + (err.message || ''));
      this.closeLogLotSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  async _ensureRefData() {
    // In place: this is for the form, and must not reset the list behind it.
    if (this.allProcesses.length === 0) await this.load({ keep: true });

    const [modelsRes, typesRes, contractorsRes, colorsRes, itemsRes] = await Promise.all([
      MApp.Api.call('getModels'),
      MApp.Api.call('getProcessTypes'),
      MApp.Api.call('getContractorsData'),
      // Colour Master and Items Master decide which colour names are real
      // colours and how a component is spelled -- the same two lists
      // desktop's form reads. Best-effort: without them the form still
      // works, as desktop's does with nothing loaded.
      MApp.Api.callCached('getColors').catch(() => null),
      MApp.Api.callCached('getItemsData').catch(() => null)
    ]);
    this.models = (modelsRes && modelsRes.success) ? (modelsRes.data || []) : [];
    this.processTypes = (typesRes && typesRes.success) ? (typesRes.data || []) : [];
    this.contractors = (contractorsRes && contractorsRes.success) ? (contractorsRes.data || []) : [];
    this.colorMaster = (colorsRes && colorsRes.success) ? (colorsRes.data || []) : [];
    this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
  },

  _skeletonFormHtml() {
    return `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
    `;
  },

  _pickerFieldHtml(id, label, placeholder, disabled) {
    const has = !!label;
    return `<button type="button" class="mb-picker-field${has ? '' : ' mb-placeholder'}" id="${id}"${disabled ? ' disabled' : ''}>${MApp.Util.escapeHtml(has ? label : placeholder)}</button>`;
  },

  // One form for both paths. `lot` is the lot being edited, or null.
  _formHtml(lot) {
    const e = MApp.Util.escapeHtml;
    const status = this.selectedStatus || 'Pending';
    const process = this.selection.process;
    const shown = this._cascadeShown();
    const processBlock = lot
      ? `
      <div class="mb-field">
        <label>Process</label>
        <input type="text" value="${e(process ? process.processName : lot.processId)}" readonly>
        <div class="mb-field-hint">Lot ${e(lot.lotNumber || '')} — the process on an existing lot can't be changed; delete and re-log it under a different process instead.</div>
      </div>`
      : `
      <div class="mb-field">
        <label>Process</label>
        ${this._pickerFieldHtml('lot-process-field', process ? process.processName : '', 'Search all processes…', false)}
        <div class="mb-field-hint" id="lot-process-hint">${process ? e(this._processSublabel(process)) : 'Type any part of the name, or narrow it by size, model and type below.'}</div>
      </div>
      <div class="mapp-lot-cascade">
        <div class="mb-field">
          <label>Size</label>
          ${this._pickerFieldHtml('lot-size-field', shown.size, 'Any size', false)}
        </div>
        <div class="mb-field">
          <label>Model</label>
          ${this._pickerFieldHtml('lot-model-field', shown.model, shown.size ? 'Any model' : 'Choose a size first', !shown.size)}
        </div>
        <div class="mb-field">
          <label>Process type</label>
          ${this._pickerFieldHtml('lot-type-field', shown.type, shown.model ? 'Any type' : 'Choose a model first', !shown.model)}
        </div>
      </div>`;

    return `
      <div class="mb-field">
        <label for="lot-date">Date</label>
        <input type="date" id="lot-date" value="${lot ? dateToInputValue(lot.dateRaw, lot.date) : (this._keepDate || MApp.Util.todayInputValue())}">
      </div>

      ${processBlock}

      <div class="mb-field mb-hidden" id="lot-output-wrap">
        <label for="lot-output">Output item</label>
        <input type="text" id="lot-output" value="${e(this.outputItemName)}" autocomplete="off">
        <div class="mb-field-hint">What this lot adds to the Warehouse Pool. Change it only for a rework or variant run — it stays the process's own for every other lot.</div>
      </div>

      <div class="mb-field mb-hidden" id="lot-product-tag-wrap">
        <label>Product tag (optional)</label>
        ${this._pickerFieldHtml('lot-product-field', this.selection.productName, 'Choose a product...', false)}
        <div class="mb-field-hint">Only needed so Dispatch can find this lot's stock — leave blank for an intermediate stage.</div>
      </div>

      <div id="lot-qty-section" class="mb-mb-4"></div>
      <div id="lot-alloc-section"></div>
      <div id="lot-refs-section"></div>
      <div id="lot-materials-section"></div>

      <div class="mb-field">
        <label>Assigned to</label>
        ${this._pickerFieldHtml('lot-assignedto-field', MApp.Util.formatNameCase(this.selectedAssignedTo), 'Choose or add a name...', false)}
        <div class="mb-field-hint" id="lot-rate-hint" hidden></div>
      </div>

      <div class="mb-field">
        <label>Extra charge (optional)</label>
        ${this._pickerFieldHtml('lot-extracharge-field', this.selectedExtraChargeType ? this._extraChargeLabel() : '', 'None', false)}
      </div>

      <div class="mb-field">
        <label for="lot-assignedby">Assigned by (optional)</label>
        <input type="text" id="lot-assignedby" placeholder="Supervisor name" value="${e(lot ? (lot.assignedBy || '') : (this._keepAssignedBy || ''))}">
      </div>

      <div class="mb-field">
        <label>Status</label>
        <div class="mb-color-chip-list" id="lot-status-row">
          ${this.STATUS_OPTIONS.map(s => `<button type="button" class="mb-color-chip${s === status ? ' checked' : ''}" style="min-width:auto;padding:10px 16px;" data-status="${s}" aria-pressed="${s === status}">${s}</button>`).join('')}
        </div>
      </div>

      <div class="mb-field">
        <label for="lot-remarks">Remarks (optional)</label>
        <textarea id="lot-remarks" rows="3" placeholder="Notes for this lot...">${e(lot ? (lot.remarks || '') : '')}</textarea>
      </div>
    `;
  },

  _extraChargeLabel() {
    if (!this.selectedExtraChargeType) return 'None';
    return this.selectedExtraChargeAmount
      ? `${this.selectedExtraChargeType} (+${MApp.Util.formatCurrency(this.selectedExtraChargeAmount)})`
      : this.selectedExtraChargeType;
  },

  _wireForm() {
    const body = document.getElementById('log-lot-body');
    if (!body) return;
    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
    on('lot-process-field', () => this.pickProcess());
    on('lot-size-field', () => this.pickSize());
    on('lot-model-field', () => this.pickModel());
    on('lot-type-field', () => this.pickProcessType());
    on('lot-product-field', () => this.pickProductTag());
    on('lot-assignedto-field', () => this.pickAssignedTo());
    on('lot-extracharge-field', () => this.pickExtraCharge());
    body.querySelectorAll('#lot-status-row [data-status]').forEach(btn => {
      btn.addEventListener('click', () => this.setStatus(btn.dataset.status));
    });
    const output = document.getElementById('lot-output');
    if (output) output.addEventListener('input', () => { this.outputItemName = output.value; });
    this._applyProcessVisibility();
  },

  _updateFieldLabel(id, label, placeholder) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = label || placeholder || '';
    el.classList.toggle('mb-placeholder', !label);
  },

  _processSublabel(p) {
    const size = this.getSizeFromOutputItemName(p.outputItemName);
    const model = this.getModelFromOutputItemName(p.outputItemName);
    return [size, model, p.processType || 'General', p.sequence != null ? `Stage ${p.sequence}` : ''].filter(Boolean).join(' · ');
  },

  // selection.size/model/type are the FILTER the operator sets, and the
  // process picker offers only what matches it. They used to double as a
  // readout of whichever process was picked -- the pick wrote that
  // process's own size, model and type INTO the filter, so re-opening the
  // process picker offered only the processes matching all three, which
  // for most lots is the one process just chosen. The readout lives in
  // _cascadeShown() instead: the fields show it, and nothing filters on it.
  _cascadeMatches() {
    return this.activeProcesses
      .filter(p => !this.selection.size || this.getSizeFromOutputItemName(p.outputItemName) === this.selection.size)
      .filter(p => !this.selection.model || this.getModelFromOutputItemName(p.outputItemName) === this.selection.model)
      .filter(p => !this.selection.type || (p.processType || 'General') === this.selection.type);
  },

  // What the Size, Model and Process type fields SHOW: the operator's own
  // narrowing wherever they set one, and otherwise the chosen process's
  // own size, model and type -- so picking a process by name fills all
  // three in, as the sheet always did, without any of it narrowing the
  // process list (see _cascadeMatches).
  _cascadeShown() {
    const s = this.selection;
    const p = s.process;
    return {
      size: s.size || (p ? this.getSizeFromOutputItemName(p.outputItemName) : ''),
      model: s.model || (p ? this.getModelFromOutputItemName(p.outputItemName) : ''),
      type: s.type || (p ? (p.processType || 'General') : '')
    };
  },

  _applyCascadeEnabledStates() {
    const shown = this._cascadeShown();
    const modelBtn = document.getElementById('lot-model-field');
    const typeBtn = document.getElementById('lot-type-field');
    if (modelBtn) modelBtn.disabled = !shown.size;
    if (typeBtn) typeBtn.disabled = !shown.model;
    this._updateFieldLabel('lot-size-field', shown.size, 'Any size');
    this._updateFieldLabel('lot-model-field', shown.model, shown.size ? 'Any model' : 'Choose a size first');
    this._updateFieldLabel('lot-type-field', shown.type, shown.model ? 'Any type' : 'Choose a model first');
  },

  // Disables every picker + Save while a process's colour groups and
  // recipe are loading, then re-derives each picker's state from the
  // selection -- no remembered "previous" state to restore.
  _setCascadeBusy(isBusy) {
    ['lot-size-field', 'lot-model-field', 'lot-type-field', 'lot-process-field', 'lot-product-field'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.disabled = isBusy;
    });
    const saveBtn = document.getElementById('log-lot-save-btn');
    if (saveBtn) saveBtn.disabled = isBusy;
    if (!isBusy) this._applyCascadeEnabledStates();
  },

  // Narrowing the cascade drops a chosen process that no longer fits it.
  // Compared by id: load() replaces the process objects, so the chosen one
  // can be an earlier copy of a process that still fits.
  _cascadeChanged() {
    const p = this.selection.process;
    if (p && !this._cascadeMatches().some(m => m.processId === p.processId)) this._clearProcess();
    this._applyCascadeEnabledStates();
  },

  _clearProcess() {
    this._procSelectSeq++;
    this.selection.processId = '';
    this.selection.process = null;
    this.selection.productId = '';
    this.selection.productName = '';
    this.model = null;
    this.outputItemName = '';
    this._updateFieldLabel('lot-process-field', '', 'Search all processes…');
    const hint = document.getElementById('lot-process-hint');
    if (hint) hint.textContent = 'Type any part of the name, or narrow it by size, model and type below.';
    this._applyProcessVisibility();
    this._renderLotSections();
  },

  async pickSize() {
    const sizesPresent = new Set(this.activeProcesses.map(p => this.getSizeFromOutputItemName(p.outputItemName)));
    const ordered = this.PROCESS_SIZE_LIST.filter(s => sizesPresent.has(s));
    if (sizesPresent.has('General')) ordered.push('General');
    const items = [{ value: '', label: 'Any size' }, ...ordered.map(s => ({ value: s, label: s }))];

    const picked = await MApp.Picker.open({ title: 'Choose a size', items, selectedValue: this._cascadeShown().size, searchable: false });
    if (!picked) return;
    this.selection.size = picked.value;
    this.selection.model = '';
    this.selection.type = '';
    this._cascadeChanged();
  },

  // Model and type are chosen WITHIN what the fields above them show. When
  // that is a chosen process's own size (or size and model) rather than a
  // filter the operator set, picking a specific model (or type) makes it
  // part of the filter -- a model is only ever offered for the size on
  // screen, so narrowing by it is narrowing by that size too. "Any"
  // narrows by nothing, so it adopts nothing.
  async pickModel() {
    const { size } = this._cascadeShown();
    if (!size) return;
    const matches = this.activeProcesses.filter(p => this.getSizeFromOutputItemName(p.outputItemName) === size);
    const modelsPresent = new Set(matches.map(p => this.getModelFromOutputItemName(p.outputItemName)));
    const masterNames = (this.models || []).map(m => m.name);
    const ordered = masterNames.filter(n => modelsPresent.has(n));
    if (modelsPresent.has('General')) ordered.push('General');
    const items = [{ value: '', label: 'Any model' }, ...ordered.map(m => ({ value: m, label: m }))];

    const picked = await MApp.Picker.open({ title: 'Choose a model', items, selectedValue: this._cascadeShown().model });
    if (!picked) return;
    if (picked.value) this.selection.size = size;
    this.selection.model = picked.value;
    this.selection.type = '';
    this._cascadeChanged();
  },

  async pickProcessType() {
    const { size, model } = this._cascadeShown();
    if (!model) return;
    const matches = this.activeProcesses
      .filter(p => this.getSizeFromOutputItemName(p.outputItemName) === size)
      .filter(p => this.getModelFromOutputItemName(p.outputItemName) === model);
    const typesPresent = new Set(matches.map(p => p.processType || 'General'));
    const masterNames = (this.processTypes || []).map(t => t.name);
    const ordered = masterNames.filter(t => typesPresent.has(t));
    if (typesPresent.has('General')) ordered.push('General');
    const items = [{ value: '', label: 'Any type' }, ...ordered.map(t => ({ value: t, label: t }))];

    const picked = await MApp.Picker.open({ title: 'Choose a process type', items, selectedValue: this._cascadeShown().type });
    if (!picked) return;
    if (picked.value) {
      this.selection.size = size;
      this.selection.model = model;
    }
    this.selection.type = picked.value;
    this._cascadeChanged();
  },

  // Every active process the cascade allows -- all of them when nothing
  // is narrowed -- searchable by any word of its name or of its size,
  // model and type. The processes logged most recently come first: the
  // one a supervisor wants is nearly always one they logged today. The one
  // logged from THIS sheet leads, whatever the lot list says: the sheet
  // clears after each lot, the next lot is most often the same process for
  // someone else, and the list may not have reloaded yet -- offline it
  // cannot, so the lot just queued is not in it at all.
  async pickProcess() {
    const recentRank = new Map();
    if (this._lastLoggedProcessId) recentRank.set(this._lastLoggedProcessId, 0);
    (this.lots || []).forEach(l => {
      if (l.processId && !recentRank.has(l.processId) && recentRank.size < 6) recentRank.set(l.processId, recentRank.size);
    });
    const matches = this._cascadeMatches().slice().sort((a, b) => {
      const ra = recentRank.has(a.processId) ? recentRank.get(a.processId) : Infinity;
      const rb = recentRank.has(b.processId) ? recentRank.get(b.processId) : Infinity;
      if (ra !== rb) return ra - rb;
      return String(a.processName || '').localeCompare(String(b.processName || '')) || (a.sequence - b.sequence);
    });
    if (matches.length === 0) {
      MApp.Toast.error('No active process matches that size, model and type.');
      return;
    }
    const items = matches.map(p => ({
      value: p.processId,
      label: p.processName,
      sublabel: (recentRank.has(p.processId) ? 'Recent · ' : '') + this._processSublabel(p)
    }));
    const picked = await MApp.Picker.open({ title: 'Choose a process', items, selectedValue: this.selection.processId });
    if (!picked) return;
    await this.onProcessSelected(picked.value);
  },

  // Loads everything desktop's form loads for a process and builds the
  // lot model from it. `opts.lot` restores an existing lot.
  async onProcessSelected(processId, opts = {}) {
    const process = this.activeProcesses.find(p => p.processId === processId)
      || (opts.lot ? this.allProcesses.find(p => p.processId === processId) : null);
    if (!process) return;

    // Tapping through processes quickly (picking the wrong one, then
    // correcting) can let an EARLIER process's slower response land AFTER
    // the one actually selected now -- with no guard, that stale response
    // used to silently overwrite the form with a DIFFERENT process's
    // colour groups. Same mySeq idiom as Bills/Vendors openForm().
    const mySeq = ++this._procSelectSeq;

    // Deliberately does NOT write the cascade FILTER -- see _cascadeMatches.
    // Whatever the operator narrowed by stays narrowed by exactly that, and
    // a process picked from the full list leaves the filter open. The
    // fields still fill in with this process's size, model and type, as a
    // readout (_cascadeShown), painted here rather than once the loads land.
    this.selection.processId = processId;
    this.selection.process = process;
    MApp.LotRef.load(processId, opts.lot ? opts.lot.rowIdx : null);
    if (!opts.lot) {
      this.selection.productId = '';
      this.selection.productName = '';
      this.outputItemName = process.outputItemName || '';
      const output = document.getElementById('lot-output');
      if (output) output.value = this.outputItemName;
      this._updateFieldLabel('lot-product-field', '', 'Choose a product...');
    }
    this._updateFieldLabel('lot-process-field', process.processName, 'Search all processes…');
    const hint = document.getElementById('lot-process-hint');
    if (hint) hint.textContent = this._processSublabel(process);
    this._applyCascadeEnabledStates();

    this._setCascadeBusy(true);
    const qtySection = document.getElementById('lot-qty-section');
    if (qtySection) qtySection.innerHTML = '<div class="mb-skel mb-skel-card" style="height:96px;"></div>';
    try {
      const soft = p => p.catch(() => null);
      const [groupsRes, axesRes, compRes, poolRes, stockRes] = await Promise.all([
        MApp.Api.call('getProcessColorGroups', processId),
        MApp.Api.call('getProcessColorAxes', processId),
        MApp.Api.call('getProcessComponentsData', processId),
        // Advisory only -- which pool colours exist decides how a pool
        // component is split, and both feed the "avail." hints -- so a
        // failure here degrades the hints, never the form.
        soft(MApp.Api.call('getWarehousePoolData')),
        soft(MApp.Api.call('getStockData'))
      ]);
      if (mySeq !== this._procSelectSeq) return;
      const ok = r => !!(r && r.success);

      if (process.isFinalStage && this.bomProducts === null) {
        const bomRes = await MApp.Api.call('getBOMProductionData');
        if (mySeq !== this._procSelectSeq) return;
        this.bomProducts = ok(bomRes) ? (bomRes.data || []) : [];
      }

      const ctx = {
        process,
        outputItemName: this.outputItemName || process.outputItemName || '',
        colors: ok(groupsRes) ? (groupsRes.data || []) : [],
        axesData: ok(axesRes) ? (axesRes.data || {}) : {},
        recipe: ok(compRes) ? (compRes.data || []) : [],
        poolRows: ok(poolRes) ? (poolRes.data || []) : [],
        stock: ok(stockRes) ? (stockRes.data || []) : [],
        items: this.items,
        colorMaster: this.colorMaster
      };
      // Only a process whose own three reads all came back is kept for the
      // offline rebuild below: rebuilt from a half load, it would come back
      // missing its colours or its recipe.
      if (ok(groupsRes) && ok(axesRes) && ok(compRes)) this._rememberProcessCtx(processId, ctx);
      this.model = MApp.LotModel.using(ctx);
      if (opts.lot) this.model.restore(opts.lot);
      this._applyProcessVisibility();
      this._renderLotSections();
      this._showContractorRate();
    } catch (err) {
      if (mySeq !== this._procSelectSeq) return;
      // No network to read the process from. The sheet clears after every
      // lot, so logging a run of lots into the outbox means picking the
      // same process again -- and that process was loaded for the lot just
      // logged. It is rebuilt from what that load brought back, which is
      // what kept the sheet usable offline back when it stayed on the
      // process instead of clearing -- and said so, because its recipe,
      // stock and pool figures are as of that load, not now. A process
      // never loaded here still fails, as it always has.
      const kept = (err && err.isNetworkError && !opts.lot) ? this._processCtx.get(processId) : null;
      if (kept) {
        this._reseedFromContext(process, kept.ctx);
        MApp.Toast.show(`You're offline — ${process.processName} as loaded ${MApp.Util.relativeTime(kept.loadedAt)}. Stock and pool figures are from then.`);
        return;
      }
      MApp.Toast.error('Could not load this process: ' + (err.message || ''));
      if (qtySection) qtySection.innerHTML = '';
    } finally {
      if (mySeq === this._procSelectSeq) this._setCascadeBusy(false);
    }
  },

  // Each process's reference data as last loaded, and when, newest last,
  // for the offline rebuild in onProcessSelected. A handful is plenty: it
  // is the processes of the run being logged, not a cache of the factory.
  _processCtx: new Map(),
  PROCESS_CTX_KEEP: 8,

  _rememberProcessCtx(processId, ctx) {
    this._processCtx.delete(processId);
    this._processCtx.set(processId, { ctx, loadedAt: Date.now() });
    while (this._processCtx.size > this.PROCESS_CTX_KEEP) {
      this._processCtx.delete(this._processCtx.keys().next().value);
    }
  },

  _applyProcessVisibility() {
    const process = this.selection.process;
    const outputWrap = document.getElementById('lot-output-wrap');
    if (outputWrap) outputWrap.classList.toggle('mb-hidden', !process);
    const tagWrap = document.getElementById('lot-product-tag-wrap');
    if (tagWrap) tagWrap.classList.toggle('mb-hidden', !(process && (process.isFinalStage || this.selection.productId)));
  },

  async pickProductTag() {
    if (this.bomProducts === null) {
      const bomRes = await MApp.Api.call('getBOMProductionData').catch(() => null);
      this.bomProducts = (bomRes && bomRes.success) ? (bomRes.data || []) : [];
    }
    const items = [{ value: '', label: 'No product tag' }, ...this.bomProducts.map(p => ({ value: p.productId, label: p.productName, sublabel: p.productId }))];
    const picked = await MApp.Picker.open({ title: 'Choose a product', items, selectedValue: this.selection.productId });
    if (!picked) return;
    this.selection.productId = picked.value;
    this.selection.productName = picked.value ? picked.label : '';
    this._updateFieldLabel('lot-product-field', this.selection.productName, 'Choose a product...');
  },

  // Fixed from source's own c.name -- getContractorsData returns
  // contractorName (verified via Round M2's ledger-source reads and
  // desktop's own Round 10/19 fix for the same field), not name.
  async pickAssignedTo() {
    const items = (this.contractors || []).map(c => ({ value: c.contractorName, label: MApp.Util.formatNameCase(c.contractorName) }));
    const picked = await MApp.Picker.open({
      title: 'Assigned to', items, selectedValue: this.selectedAssignedTo, allowCustom: true
    });
    if (!picked) return;
    this.selectedAssignedTo = picked.value;
    this._updateFieldLabel('lot-assignedto-field', picked.label, 'Choose or add a name...');
    // A fresh contractor pick invalidates whatever Extra Charge was
    // showing (it belonged to the previous contractor's own rate card) --
    // same reasoning as desktop's refreshExtraChargeOptions reset.
    this.selectedExtraChargeType = '';
    this.selectedExtraChargeAmount = 0;
    this._updateFieldLabel('lot-extracharge-field', '', 'None');
    this._showContractorRate();
  },

  // What this contractor is paid for this process type and size, and --
  // once the lot has a quantity -- what this lot will pay them: the same
  // (rate + extra charge) × quantity save_production bills. The rate is on
  // their rate card and was only visible at a desk, so the person logging
  // the lot could not see what it would cost, and a missing rate card
  // entry only surfaced later as a zero payable.
  async _showContractorRate() {
    const hint = document.getElementById('lot-rate-hint');
    if (!hint) return;
    const contractor = this.selectedAssignedTo;
    // The rate card is keyed on THIS LOT'S process type and size, so both
    // come off the chosen process. They used to be read off the cascade
    // fields, which happened to hold the same two values only because a
    // process pick overwrote them -- and stopped holding them at all once
    // the cascade went back to being the filter it is named after.
    const process = this.selection.process;
    const processType = process ? (process.processType || 'General') : '';
    const size = process ? this.getSizeFromOutputItemName(process.outputItemName) : '';
    if (!contractor || !process) { hint.textContent = ''; hint.hidden = true; return; }

    // The pick may have changed again while this was in flight.
    const token = ++this._rateSeq;
    try {
      const res = await MApp.Api.call('getContractorRateForProcessType', contractor, processType, size || '');
      if (token !== this._rateSeq) return;
      const rate = res && res.success ? MApp.Util.toNumber(res.data && res.data.ratePerUnit != null ? res.data.ratePerUnit : res.data) : 0;
      this._rate = rate;
      this._paintRateHint();
    } catch (err) {
      if (token === this._rateSeq) { hint.textContent = ''; hint.hidden = true; }
    }
  },

  _rate: 0,
  _rateSeq: 0,

  // What an edit keeps: a saved lot holds on to its own rate and extra charge
  // unless its contractor changes (save_production). 0 means it has none to
  // keep, so the rate card decides.
  _keptLotAmount(amount) {
    const lot = this.editingLot;
    const same = lot && MApp.LotModel.sameText(lot.assignedTo, this.selectedAssignedTo);
    return same ? MApp.Util.toNumber(amount) : 0;
  },

  _paintRateHint() {
    const hint = document.getElementById('lot-rate-hint');
    if (!hint || !this.selectedAssignedTo) return;
    const lot = this.editingLot;
    const kept = lot ? this._keptLotAmount(lot.contractorRate) : 0;
    const keptExtra = lot && MApp.LotModel.sameText(lot.extraChargeType, this.selectedExtraChargeType)
      ? this._keptLotAmount(lot.extraChargeAmount)
      : 0;
    const rate = kept || this._rate || 0;
    const extra = keptExtra || this.selectedExtraChargeAmount || 0;
    const qty = this.model ? this.model.lotTotal() : 0;
    hint.hidden = false;
    if (rate <= 0 && extra <= 0) {
      hint.textContent = 'No rate on file for this contractor and process type — the payable will be zero.';
      hint.style.color = 'var(--mb-enamel-amber-ink)';
      return;
    }
    let text = `${kept ? 'Saved rate' : 'Rate on file'}: ${MApp.Util.formatCurrency(rate)} per unit.`;
    if (kept && kept !== this._rate) text += ` The rate card says ${MApp.Util.formatCurrency(this._rate)}.`;
    if (qty) {
      text += ` Payable ${MApp.Util.formatCurrency(qty * (rate + extra))} (${MApp.LotModel.formatQty(qty)} × ${MApp.Util.formatCurrency(rate)}`;
      if (extra) text += ` + ${this.selectedExtraChargeType} ${MApp.Util.formatCurrency(extra)}`;
      text += ').';
    }
    hint.textContent = text;
    hint.style.color = 'var(--mb-steel)';
  },

  // Extra Charge (Layer 2) options are scoped to whichever contractor is
  // currently Assigned To -- every contractor can offer a different set,
  // so this always fetches fresh rather than caching across contractors.
  async pickExtraCharge() {
    if (!this.selectedAssignedTo) {
      MApp.Toast.error('Choose a contractor first.');
      return;
    }
    let charges = [];
    try {
      const res = await MApp.Api.call('getContractorServiceChargesForContractor', this.selectedAssignedTo);
      charges = (res && res.success) ? (res.data || []) : [];
    } catch (err) {
      charges = [];
    }
    const items = [
      { value: '', label: 'None' },
      ...charges.map(c => ({ value: c.serviceType, label: `${c.serviceType} (+${MApp.Util.formatCurrency(c.chargeAmount)})`, amount: MApp.Util.toNumber(c.chargeAmount) }))
    ];
    const picked = await MApp.Picker.open({ title: 'Extra charge', items, selectedValue: this.selectedExtraChargeType });
    if (!picked) return;
    this.selectedExtraChargeType = picked.value;
    this.selectedExtraChargeAmount = picked.value ? (picked.amount || 0) : 0;
    this._updateFieldLabel('lot-extracharge-field', picked.value ? picked.label : '', 'None');
    this._paintRateHint();
  },

  setStatus(status) {
    this.selectedStatus = status;
    document.querySelectorAll('#lot-status-row [data-status]').forEach(btn => {
      const on = btn.dataset.status === status;
      btn.classList.toggle('checked', on);
      btn.setAttribute('aria-pressed', String(on));
    });
  },

  // ── Quantity / colours ──────────────────────────────────────────────
  _renderLotSections() {
    this._renderQtySection();
    this._renderAllocation();
    this._renderMaterials();
    this._paintRateHint();
  },

  _renderQtySection() {
    const el = document.getElementById('lot-qty-section');
    if (!el) return;
    const m = this.model;
    if (!m) { el.innerHTML = ''; return; }
    const e = MApp.Util.escapeHtml;

    if (m.mode === 'qty') {
      el.innerHTML = `
        <div class="mb-field mapp-lot-qty-field">
          <label for="lot-qty">Quantity</label>
          <input type="number" id="lot-qty" inputmode="decimal" step="any" placeholder="0" value="${e(m.plainQty)}">
          <button type="button" class="mb-btn-text mapp-lot-link" data-enable-colors>+ Record colours for this lot</button>
        </div>`;
      const input = el.querySelector('#lot-qty');
      input.addEventListener('input', () => { m.plainQty = input.value; this._refreshDerived(input); });
      el.querySelector('[data-enable-colors]').addEventListener('click', () => this.enableManualColors());
      return;
    }

    const radioGroups = m.groups.filter(g => g.radio);
    let html = '';
    if (radioGroups.length) {
      html += `
        <div class="mapp-section-label">Which group is Primary?</div>
        <div class="mb-field-hint">Its quantities become this lot's total. The others are recorded per colour but don't add to it.</div>
        <div class="mapp-lot-primary" role="radiogroup" aria-label="Primary group">
          ${radioGroups.map(g => `
            <button type="button" role="radio" class="mapp-lot-primary-opt" aria-checked="${g.key === m.primaryKey}" data-primary-key="${e(g.key)}">
              <span class="mapp-lot-radio" aria-hidden="true"></span><span>${e(g.label)}</span>
            </button>`).join('')}
        </div>`;
    }

    m.groups.forEach(g => {
      const rows = m.rowsIn(g.key);
      if (rows.length === 0) return;
      const allChecked = rows.every(r => r.checked);
      const roles = new Set(rows.map(r => r.isPrimary));
      let role = '';
      if (roles.size === 1 && !(g.radio && !m.primaryKey)) {
        const v = rows[0].isPrimary;
        if (v === true) role = 'Adds to the lot total';
        else if (v === false) role = 'Recorded per colour';
      }
      html += `
        <section class="mapp-lot-group" data-group="${e(g.key)}">
          <div class="mapp-lot-group-head">
            <div>
              <div class="mapp-lot-group-title">${e(g.key === '' ? 'Colours produced' : m.groupHeading(g))}</div>
              ${role ? `<div class="mapp-lot-group-role">${role}</div>` : ''}
            </div>
            ${rows.length > 1 ? `<button type="button" class="mb-btn-text mapp-lot-link" data-group-all="${e(g.key)}" data-check="${allChecked ? 'false' : 'true'}">${allChecked ? 'Clear all' : 'Select all'}</button>` : ''}
          </div>
          <div class="mapp-lot-color-list">
            ${rows.map(r => this._colorRowHtml(r)).join('')}
          </div>
        </section>`;
    });

    const total = m.lotTotal();
    html += `
      <div class="mapp-lot-total" aria-live="polite">
        <span>Lot total</span><strong id="lot-total-qty">${e(MApp.LotModel.formatQty(total))}</strong>
      </div>
      <div class="mb-field-hint" id="lot-combo-preview">${e(m.combinationPreview())}</div>
      <div class="mapp-lot-color-tools">
        <button type="button" class="mb-btn-text mapp-lot-link" data-add-color>+ Add another colour</button>
        ${m.manual ? '<button type="button" class="mb-btn-text mapp-lot-link" data-revert-qty>Back to a single quantity</button>' : ''}
      </div>`;
    el.innerHTML = html;

    el.querySelectorAll('[data-primary-key]').forEach(btn => btn.addEventListener('click', () => {
      m.setPrimary(btn.dataset.primaryKey);
      this._renderLotSections();
    }));
    el.querySelectorAll('[data-group-all]').forEach(btn => btn.addEventListener('click', () => {
      m.toggleGroup(btn.dataset.groupAll, btn.dataset.check === 'true');
      this._renderLotSections();
    }));
    el.querySelectorAll('[data-row-toggle]').forEach(btn => btn.addEventListener('click', () => {
      const row = m.rowById(btn.dataset.rowToggle);
      if (!row) return;
      m.toggle(row, !row.checked);
      this._renderLotSections();
      // Checking a colour is nearly always followed by its quantity.
      if (row.checked && !m.rowQtyText(row)) {
        const input = document.querySelector(`[data-row-qty="${row.id}"]`);
        if (input) input.focus();
      }
    }));
    el.querySelectorAll('[data-row-qty]').forEach(input => input.addEventListener('input', () => {
      m.setQty(m.rowById(input.dataset.rowQty), input.value);
      this._refreshDerived(input);
    }));
    const add = el.querySelector('[data-add-color]');
    if (add) add.addEventListener('click', () => this.addCustomColor());
    const revert = el.querySelector('[data-revert-qty]');
    if (revert) revert.addEventListener('click', () => this.revertToSingleQty());
  },

  _colorRowHtml(r) {
    const m = this.model;
    const e = MApp.Util.escapeHtml;
    const avail = m.rowAvailability(r);
    const availHtml = avail
      ? `<span class="mapp-lot-color-avail${avail.qty <= 0 ? ' is-empty' : ''}" title="${e(avail.parts.map(p => `${p.label}: ${MApp.LotModel.formatQty(p.qty)}`).join(' • '))}">${e(MApp.LotModel.formatQty(avail.qty))} avail.</span>`
      : '';
    const following = r.checked && r.isPrimary === false && r.autoSynced;
    return `
      <div class="mapp-lot-color${r.checked ? ' is-checked' : ''}">
        <button type="button" class="mapp-lot-color-toggle" aria-pressed="${r.checked}" data-row-toggle="${r.id}">
          <span class="mapp-lot-check" aria-hidden="true"></span>
          <span class="mb-color-chip-swatch" style="background:${this._swatchColor(r.color)};"></span>
          <span class="mapp-lot-color-name">${e(r.color)}</span>
          ${availHtml}
        </button>
        ${r.checked ? `
          <input type="number" class="mapp-lot-color-qty" inputmode="decimal" step="any" placeholder="Qty"
            aria-label="${e(r.color)} quantity" data-row-qty="${r.id}" value="${e(m.rowQtyText(r))}">` : ''}
        ${following ? '<div class="mapp-lot-color-note">Follows the lot — type to set it yourself</div>' : ''}
      </div>`;
  },

  // Best-effort CSS swatch for a Color Master name — recognizes common
  // color words, else a deterministic hash-based hue so unrecognized
  // names still get a distinct, stable dot.
  _swatchColor(name) {
    const known = {
      blue: '#1d5fa8', red: '#c81e3a', green: '#1e8a5f', orange: '#ff6a13',
      black: '#14181c', white: '#f3f5f6', yellow: '#e8a400', pink: '#e0669b',
      purple: '#7b4fa6', grey: '#8a97a0', gray: '#8a97a0', silver: '#b7c0c6',
      gold: '#c9a227', maroon: '#7a2030', navy: '#1b3a63', teal: '#1f7a7a', brown: '#7a5230'
    };
    const lower = String(name || '').toLowerCase();
    for (const key in known) {
      if (lower.includes(key)) return known[key];
    }
    let hash = 0;
    for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
    return `hsl(${hash % 360}, 55%, 45%)`;
  },

  // After a typed quantity: everything that follows from it, without
  // re-rendering the box being typed in.
  _refreshDerived(activeInput) {
    const m = this.model;
    if (!m) return;
    document.querySelectorAll('[data-row-qty]').forEach(input => {
      if (input === activeInput) return;
      const row = m.rowById(input.dataset.rowQty);
      if (row) input.value = m.rowQtyText(row);
    });
    const total = document.getElementById('lot-total-qty');
    if (total) total.textContent = MApp.LotModel.formatQty(m.lotTotal());
    const preview = document.getElementById('lot-combo-preview');
    if (preview) preview.textContent = m.combinationPreview();
    this._renderAllocation();
    this._renderMaterials();
    this._paintRateHint();
  },

  // production.js#addCustomColorRow -- a one-off colour for this lot. With
  // two or more groups, the operator says which one it belongs to; left
  // unfiled it is recorded separately and does not add to the total.
  async addCustomColor() {
    const m = this.model;
    if (!m) return;
    const have = new Set(m.rows.map(r => String(r.color || '').toLowerCase()));
    const items = (this.colorMaster || []).map(c => c.name).filter(n => n && !have.has(n.toLowerCase()))
      .map(n => ({ value: n, label: n }));
    const picked = await MApp.Picker.open({ title: 'Add a colour', items, allowCustom: true });
    if (!picked) return;
    let groupKey = '';
    if (m.options.length >= 2) {
      const choice = await MApp.Picker.open({
        title: `Which group is "${picked.value}" in?`,
        searchable: false,
        items: [
          { value: '', label: 'Not in any group', sublabel: 'Recorded separately — does not add to the lot total' },
          ...m.options.map(o => {
            const sibling = m.rowsIn(o.key)[0];
            const counts = sibling ? sibling.isPrimary === true : o.isPrimary;
            return { value: o.key, label: o.label, sublabel: counts ? 'Primary — adds to the lot total' : 'Recorded per colour' };
          })
        ]
      });
      if (!choice) return;
      groupKey = choice.value;
    }
    const error = m.addCustomColor(picked.value, groupKey);
    if (error) { MApp.Toast.error(error); return; }
    this._renderLotSections();
  },

  // production.js#enableManualColors -- a process with no colour groups of
  // its own can still record this one lot per colour, from Color Master.
  enableManualColors() {
    const m = this.model;
    if (!m) return;
    if (!(this.colorMaster || []).length) {
      MApp.Toast.error('No colours configured yet — add one in Color Master first.');
      return;
    }
    this.model = MApp.LotModel.using({ ...m.ctx, colorMaster: this.colorMaster, manualColors: true });
    this._carryLotEdits(m, this.model);
    this._renderLotSections();
  },

  revertToSingleQty() {
    const m = this.model;
    if (!m) return;
    this.model = MApp.LotModel.using({ ...m.ctx, manualColors: false });
    this._carryLotEdits(m, this.model);
    this._renderLotSections();
  },

  // An existing lot's recorded consumption survives a switch between a
  // single quantity and colours, as desktop's does.
  _carryLotEdits(from, to) {
    if (from.saved) {
      to.saved = from.saved;
      to.restoredSignature = from.restoredSignature;
      to.restoredLines = from.restoredLines;
    }
  },

  // ── Allocation grid ────────────────────────────────────────────────
  _axisQualifierLabel(axisKey) {
    const key = String(axisKey || '').trim();
    if (!key) return '';
    const m = key.match(/^(pool|tag):(.+)$/i);
    return m ? m[2] : key;
  },

  _renderAllocation() {
    const el = document.getElementById('lot-alloc-section');
    if (!el) return;
    const m = this.model;
    const shape = m && m.mode === 'colors' ? m.allocationShape() : null;
    if (!shape) { el.innerHTML = ''; return; }
    const e = MApp.Util.escapeHtml;
    const fq = v => MApp.LotModel.formatQty(v);

    if (shape.tooMany) {
      el.innerHTML = `
        <div class="mapp-lot-alloc">
          <div class="mapp-lot-alloc-status is-bad">Two separate sub-groups each have several colours checked.</div>
          <div class="mb-field-hint">This lot cannot be recorded as one combination — split it into separate lots, one per colour of the second sub-group, or the Warehouse Pool will credit each colour on its own.</div>
        </div>`;
      return;
    }

    // Typing into the grid re-renders only its totals, so a half-typed
    // cell keeps its focus; a checklist change rebuilds it.
    const focused = document.activeElement && document.activeElement.dataset
      ? document.activeElement.dataset.allocCell : null;
    const axisLabel = this._axisQualifierLabel(shape.axisKey) || 'the second sub-group';
    el.innerHTML = `
      <div class="mapp-lot-alloc">
        <div class="mapp-section-label">Which went with which</div>
        <div class="mb-field-hint">This batch has ${shape.columns.length} ${e(axisLabel)} colours checked, so the quantities alone can't say which went with which. Enter how many of each colour used each one.</div>
        <div class="mapp-lot-alloc-scroll">
          <table class="mapp-lot-alloc-table">
            <thead><tr><th scope="col">Colour</th><th scope="col">Made</th>${shape.columns.map(c => `<th scope="col">${e(c.color)}</th>`).join('')}<th scope="col">Allocated</th></tr></thead>
            <tbody>
              ${shape.primaries.map(p => `
                <tr>
                  <th scope="row">${e(p.color)}</th>
                  <td>${e(fq(p.qty))}</td>
                  ${shape.columns.map(c => `<td><input type="number" inputmode="decimal" step="any" aria-label="${e(p.color)} with ${e(c.color)}"
                    data-alloc-cell="${e(m.cellKey(p.color, c.color))}" data-alloc-p="${e(p.color)}" data-alloc-c="${e(c.color)}"
                    value="${e(m.allocationValues[m.cellKey(p.color, c.color)] ?? '')}"></td>`).join('')}
                  <td data-alloc-total="${e(p.color)}"></td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="mapp-lot-alloc-status" id="lot-alloc-status"></div>
      </div>`;
    el.querySelectorAll('[data-alloc-cell]').forEach(input => {
      input.addEventListener('input', () => {
        m.setAllocation(input.dataset.allocP, input.dataset.allocC, input.value);
        this._paintAllocationTotals(shape);
      });
      if (focused && input.dataset.allocCell === focused) input.focus();
    });
    this._paintAllocationTotals(shape);
  },

  _paintAllocationTotals(shape) {
    const m = this.model;
    const problems = [];
    document.querySelectorAll('[data-alloc-total]').forEach(td => {
      const p = shape.primaries.find(x => x.color === td.dataset.allocTotal);
      if (!p) return;
      const total = m.allocationRowTotal(shape, p.color);
      const ok = Math.abs(total - p.qty) < 0.0001;
      if (!ok) problems.push(`${p.color}: ${MApp.LotModel.formatQty(total)} of ${MApp.LotModel.formatQty(p.qty)}`);
      td.textContent = MApp.LotModel.formatQty(total);
      td.className = ok ? 'is-ok' : 'is-bad';
    });
    const status = document.getElementById('lot-alloc-status');
    if (!status) return;
    status.className = `mapp-lot-alloc-status ${problems.length ? 'is-bad' : 'is-ok'}`;
    status.textContent = problems.length
      ? `Each row must add up to that colour's own quantity — ${problems.join('; ')}.`
      : '✓ Allocation complete.';
  },

  // ── Materials consumed ─────────────────────────────────────────────
  // The recipe, scaled to the lot, one line per thing consumed -- grouped
  // the way desktop's three tables group it: the whole lot, then each
  // colour. Every quantity can be corrected here, and a corrected one
  // stays as typed while the colours and quantities above change.
  _renderMaterials() {
    const el = document.getElementById('lot-materials-section');
    if (!el) return;
    const m = this.model;
    if (!m) { el.innerHTML = ''; return; }
    const e = MApp.Util.escapeHtml;
    const fq = v => MApp.LotModel.formatQty(v);
    const lines = m.lines();
    const edited = lines.filter(l => l.edited).length;
    const noQtyYet = m.mode === 'colors' ? m.rawCheckedColorQtys().length === 0 : String(m.plainQty).trim() === '';

    const sections = new Map();
    lines.forEach(l => {
      const key = m.sectionOf(l);
      if (!sections.has(key)) sections.set(key, []);
      sections.get(key).push(l);
    });
    const order = [...sections.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : 0));

    // `part` is the line's own part of the list (the whole lot or one
    // colour), which is where its arrows move it.
    const lineHtml = (l, index, part) => {
      const avail = m.lineAvailability(l);
      const short = avail !== null && Number(l.qty) > avail;
      const unit = l.unit || m.G._resolveDisplayUnit(l.itemName, l.size) || '';
      const sub = [
        l.sourceType === 'POOL' ? `Warehouse Pool${l.poolColor ? ` · ${l.poolColor}` : ''}` : 'Stock',
        avail !== null ? `${fq(avail)} avail.` : '',
        l.addedByHand ? 'Added by hand' : (l.swapped ? 'Changed by hand' : (l.edited ? 'Entered by hand' : ''))
      ].filter(Boolean).join(' · ');
      return `
        <div class="mapp-mat${l.edited ? ' is-edited' : ''}${short ? ' is-short' : ''}">
          <div class="mapp-mat-main">
            <div class="mapp-mat-name">${e(l.itemName)}${l.size ? ` <span class="mapp-mat-size">${e(l.size)}</span>` : ''}</div>
            <div class="mapp-mat-sub">${e(sub)}</div>
          </div>
          <div class="mapp-mat-qty">
            <input type="number" inputmode="decimal" step="any" aria-label="${e(l.itemName)} quantity" data-mat-qty="${e(l.id)}" value="${e(fq(l.qty))}">
            <span class="mapp-mat-unit">${e(unit)}</span>
          </div>
          <div class="mapp-mat-tools">
            ${part.length > 1 ? MApp.Reorder.controlsHtml('mat-move', index, part.length, e(l.id)) : ''}
            <div class="mapp-mat-actions">
              <button type="button" class="mb-btn-text mapp-lot-link" data-mat-change="${e(l.id)}">Change</button>
              ${l.edited && !l.addedByHand ? `<button type="button" class="mb-btn-text mapp-lot-link" data-mat-reset="${e(l.id)}">Use recipe</button>` : ''}
              <button type="button" class="mb-btn-text mapp-lot-link mapp-mat-remove" data-mat-remove="${e(l.id)}">Remove</button>
            </div>
          </div>
        </div>`;
    };

    const body = lines.length === 0
      ? `<div class="mb-field-hint">${noQtyYet ? 'Enter the quantity to see what this lot consumes.' : 'This process has no recipe — add what the lot consumed below.'}</div>`
      : order.map(key => {
        const part = sections.get(key);
        return `
          <div class="mapp-mat-section">
            <div class="mapp-section-label">${e(key === '' ? 'Whole lot' : key)}</div>
            ${part.map((l, i) => lineHtml(l, i, part)).join('')}
          </div>`;
      }).join('');

    const open = this._materialsOpen || edited > 0;
    el.innerHTML = `
      <details class="mapp-lot-mats"${open ? ' open' : ''}>
        <summary>
          <span class="mapp-lot-mats-title">Materials consumed</span>
          <span class="mapp-lot-mats-count">${lines.length} line${lines.length === 1 ? '' : 's'}${edited ? ` · ${edited} by hand` : ''}</span>
        </summary>
        <div class="mb-field-hint">From the process recipe, scaled to this lot. Change any quantity to what was actually used — it stays as you enter it. Change puts another item on a line in its place; the arrows set the order the lot lists its materials in.</div>
        ${body}
        <button type="button" class="mb-btn-text mapp-lot-link" data-mat-add>+ Add material</button>
      </details>`;

    const details = el.querySelector('details');
    details.addEventListener('toggle', () => { this._materialsOpen = details.open; });
    el.querySelectorAll('[data-mat-change]').forEach(btn => btn.addEventListener('click', () => {
      this.changeMaterial(btn.dataset.matChange);
    }));
    el.querySelectorAll('[data-mat-move]').forEach(btn => btn.addEventListener('click', () => {
      this.moveMaterial(btn.dataset.matMove, Number(btn.dataset.reorderDelta));
    }));
    el.querySelectorAll('[data-mat-qty]').forEach(input => {
      input.addEventListener('change', () => {
        if (String(input.value).trim() === '' || !Number.isFinite(Number(input.value))) {
          MApp.Toast.error('Enter a number — or Remove the line.');
          this._renderMaterials();
          return;
        }
        m.pinQty(input.dataset.matQty, Number(input.value));
        this._materialsOpen = true;
        this._renderMaterials();
      });
    });
    el.querySelectorAll('[data-mat-reset]').forEach(btn => btn.addEventListener('click', () => {
      m.useRecipe(btn.dataset.matReset);
      this._renderMaterials();
    }));
    el.querySelectorAll('[data-mat-remove]').forEach(btn => btn.addEventListener('click', () => {
      m.removeLine(btn.dataset.matRemove);
      this._materialsOpen = true;
      this._renderMaterials();
    }));
    el.querySelector('[data-mat-add]').addEventListener('click', () => this.addMaterial());
  },

  // Up or down within its own part of the list (the whole lot, or one
  // colour). The arrow keeps focus, so the same button can be tapped again
  // to carry the line further.
  moveMaterial(id, delta) {
    const m = this.model;
    if (!m || !m.moveLine(id, delta)) return;
    MApp.Haptics.light();
    this._materialsOpen = true;
    this._renderMaterials();
    const el = document.getElementById('lot-materials-section');
    const again = el && [...el.querySelectorAll('[data-mat-move]')]
      .find(b => b.dataset.matMove === id && Number(b.dataset.reorderDelta) === delta);
    if (again && !again.disabled) again.focus();
  },

  // Another item on a line, in place -- desktop's per-row item picker. The
  // line keeps its place in the list, its quantity and what it is for (the
  // whole lot or one colour). Removing it and adding the new item instead
  // put the new one at the bottom, out of the order the lot is printed in.
  async changeMaterial(id) {
    const m = this.model;
    if (!m) return;
    const line = m.lines().find(l => l.id === id);
    if (!line) return;
    const picked = await MApp.Picker.open({ title: `Change ${line.itemName}`, items: this._materialOptions(), allowCustom: true });
    if (!picked) return;
    const isPool = picked.src === 'POOL';
    const itemName = picked.isCustom ? picked.value : picked.name;
    const size = picked.isCustom ? '' : (picked.size || '');
    m.swapLine(id, {
      itemName,
      size,
      narration: isPool ? '' : m.G._resolveDisplayNarration(itemName, size, ''),
      color: isPool ? (picked.poolColor || '') : '',
      sourceType: isPool ? 'POOL' : 'ITEM',
      poolColor: isPool ? (picked.poolColor || '') : '',
      unit: this._unitAfterChange(line, itemName, size, isPool)
    });
    this._materialsOpen = true;
    this._renderMaterials();
  },

  // The quantity stays, so the unit it is counted in stays too -- when the
  // new item is kept in the same base unit as the old: 2 Gross of one spoke
  // is 2 Gross of another. Otherwise the number is read in the new item's
  // own base unit, which the line then shows beside it, rather than carried
  // into a unit the item is not kept in: 18 Mtr of tube would have become
  // 18 Mtr of bells. The pool counts pieces and has no unit to carry.
  _unitAfterChange(line, itemName, size, isPool) {
    const unit = String(line.unit || '').trim();
    if (!unit || isPool || line.sourceType === 'POOL') return '';
    const G = this.model.G;
    const before = String(G._resolveDisplayUnit(line.itemName, line.size) || '').trim().toLowerCase();
    const after = String(G._resolveDisplayUnit(itemName, size) || '').trim().toLowerCase();
    return before && before === after ? unit : '';
  },

  // What a material line can be: any Items Master item, or a Warehouse Pool
  // bucket (item and colour).
  //
  // Every option says what it holds -- a pool bucket its balance, a Stock
  // item its stock on hand in its own unit -- because this is the moment
  // the material is chosen. The Stock items used to say only "Stock", so
  // one with nothing on the shelf looked no different from one with
  // plenty. The figure rides in `detail`, which the picker shows but does
  // not search (see MApp.Picker).
  _materialOptions() {
    const m = this.model;
    const fq = v => MApp.LotModel.formatQty(v);
    // One pass over Stock, keyed as Items Master names the item and size.
    // An item with no Stock row gets no figure, rather than a zero that
    // would claim a count nobody made.
    const key = (name, size) => `${String(name || '').trim().toLowerCase()}|${String(size || '').trim().toLowerCase()}`;
    const onHand = new Map();
    (m.ctx.stock || []).forEach(s => {
      const k = key(s.name, s.size);
      if (!onHand.has(k)) onHand.set(k, Number(s.currentStock) || 0);
    });
    const items = (this.items || []).map((it, i) => {
      const qty = onHand.get(key(it.name, it.size));
      return {
        value: `item:${i}`, label: it.size ? `${it.name} [${it.size}]` : it.name, sublabel: 'Stock',
        detail: qty === undefined ? '' : `${fq(qty)} ${it.baseUnit || 'Pcs'} avail.`,
        src: 'ITEM', name: it.name, size: it.size || '', unit: ''
      };
    });
    const avail = m.poolAvailByItemColor();
    const pool = [];
    avail.forEach((colors, itemLower) => {
      const name = ((m.ctx.poolRows || []).find(r => String(r.outputItemName || '').trim().toLowerCase() === itemLower) || {}).outputItemName || itemLower;
      colors.forEach((qty, colorLower) => {
        const color = ((m.ctx.poolRows || []).find(r => String(r.outputItemName || '').trim().toLowerCase() === itemLower
          && String(r.color || '').trim().toLowerCase() === colorLower) || {}).color || '';
        pool.push({ value: `pool:${pool.length}`, label: color ? `${name} · ${color}` : name, sublabel: 'Warehouse Pool', detail: `${fq(qty)} avail.`, src: 'POOL', name, size: '', poolColor: color });
      });
    });
    return pool.concat(items);
  },

  // Desktop's "+ Add Component": any Items Master item, or a Warehouse
  // Pool bucket (item and colour), for the whole lot or one colour. It
  // starts at one per unit of what it is for.
  async addMaterial() {
    const m = this.model;
    if (!m) return;
    const picked = await MApp.Picker.open({ title: 'Add material', items: this._materialOptions(), allowCustom: true });
    if (!picked) return;

    let scope = 'COMMON';
    let perUnitOf = m.lotTotal();
    if (m.mode === 'colors') {
      const colors = [];
      m.rawCheckedColorQtys().forEach(c => { if (!colors.some(x => m.sameText(x.color, c.color))) colors.push(c); });
      if (colors.length) {
        const choice = await MApp.Picker.open({
          title: 'Used for',
          searchable: false,
          items: [{ value: 'COMMON', label: 'The whole lot' }, ...colors.map(c => ({ value: c.color, label: c.color, sublabel: `${MApp.LotModel.formatQty(m.totalQtyForColorName(c.color))} units` }))]
        });
        if (!choice) return;
        scope = choice.value;
        if (scope !== 'COMMON') perUnitOf = m.totalQtyForColorName(scope);
      }
    }
    const isPool = picked.src === 'POOL';
    const name = picked.isCustom ? picked.value : picked.name;
    m.addLine({
      itemName: name,
      size: picked.size || '',
      narration: isPool ? '' : m.G._resolveDisplayNarration(name, picked.size || '', ''),
      color: isPool ? (picked.poolColor || '') : '',
      sourceType: isPool ? 'POOL' : 'ITEM',
      qty: MApp.LotModel.fq(perUnitOf > 0 ? perUnitOf : 1),
      colorGroup: scope,
      poolColor: isPool ? (picked.poolColor || '') : '',
      unit: ''
    });
    this._materialsOpen = true;
    this._renderMaterials();
  },

  // ── Save ───────────────────────────────────────────────────────────
  // Note: source's own single-verb _apiCall handled both reads and
  // writes -- saveProduction is mutation=True server-side (registry.py),
  // so this call uses Api.mutateWithId, not .call, unlike source.
  async saveLot() {
    const process = this.selection.process;
    const m = this.model;
    if (!process || !m) {
      MApp.Toast.error('Choose a process first.');
      return;
    }
    if (!this.selectedAssignedTo) {
      MApp.Toast.error('Choose or add who this lot is assigned to.');
      return;
    }
    const invalid = m.validate();
    if (invalid) {
      MApp.Toast.error(invalid);
      return;
    }
    const total = m.lotTotal();
    // Zero and negative lots are allowed -- a correction or reversal is
    // logged as one rather than by editing history -- but never by a slip.
    if (total <= 0 && !window.confirm(`This lot's total is ${MApp.LotModel.formatQty(total)}. Save it as a correction lot?`)) return;

    const componentsConsumed = m.payloadLines();
    if (componentsConsumed.length === 0) {
      MApp.Toast.error('Add what this lot consumed — a lot needs at least one material.');
      return;
    }

    const formData = {
      date: document.getElementById('lot-date')?.value || MApp.Util.todayInputValue(),
      processId: process.processId,
      assignedBy: (document.getElementById('lot-assignedby')?.value || '').trim(),
      assignedTo: this.selectedAssignedTo,
      extraChargeType: this.selectedExtraChargeType || '',
      status: this.selectedStatus || 'Pending',
      remarks: (document.getElementById('lot-remarks')?.value || '').trim(),
      // Always sent, as desktop's form always sends it: save_production
      // falls back to the process default only when this is blank, so a
      // customised lot keeps its own bucket and a new one gets the default.
      outputItemName: String(this.outputItemName || '').trim() || (process.outputItemName || ''),
      componentsConsumed: JSON.stringify(componentsConsumed)
    };

    if (m.mode === 'qty') {
      formData.qty = total;
    } else {
      formData.colorBreakdown = JSON.stringify(m.checkedColorQtys());
      const primary = m.primaryLabel();
      if (primary) {
        formData.primaryColorAxis = primary;
        // The key identifies the group; a label can be shared by two groups,
        // and the own-output group has no server-side axis (production.js,
        // same pair). Outbox entries queued before this send the label alone,
        // and the server still resolves those as it always has.
        formData.primaryColorAxisKey = m.primaryKey || '';
      }
    }

    if (process.isFinalStage || this.selection.productId) {
      formData.productId = this.selection.productId || '';
      formData.productName = this.selection.productName || '';
    }

    if (this.editingLot) formData.rowIdx = this.editingLot.rowIdx;

    // Left out unless references loaded: the server then keeps what the lot
    // is connected to, so an edit made offline can't wipe it.
    const lotRefs = MApp.LotRef.payload();
    if (lotRefs !== null) formData.lotRefs = lotRefs;

    // Phase 6: mutation-id generated once, reused for both this live
    // attempt and any later outbox replay (see MApp.Stock.submitAdjust's
    // own comment for why -- same reasoning applies to every mutation).
    const mutationId = Api.newMutationId();

    const isEdit = !!this.editingLot;
    const busyLabel = isEdit ? 'Saving…' : 'Logging…';
    const idleLabel = isEdit ? 'Save Changes' : 'Log Lot';

    MApp.Util.setSheetBusy('log-lot-body', 'log-lot-save-btn', true, busyLabel);
    let saved = null;
    try {
      const res = await Api.mutateWithId('saveProduction', mutationId, formData);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not save this lot.');
        MApp.Util.setSheetBusy('log-lot-body', 'log-lot-save-btn', false, null, idleLabel);
        this._applyCascadeEnabledStates();
        return;
      }
      // The server's own message: it names the lot, and says when a
      // component was dropped or a pool bucket will go negative.
      saved = { message: res.message || (isEdit ? 'Lot updated.' : `Lot logged${res.data && res.data.lotNumber ? ' — ' + res.data.lotNumber : ''}.`) };
    } catch (err) {
      if (err && err.isNetworkError) {
        // The fetch itself never reached the server -- queue under the
        // same mutationId. A stale processId/productId reference (the
        // process was deleted/deactivated by replay time) isn't a gap
        // here: it just surfaces as an ordinary {success:false} on
        // replay, which MApp.Outbox.flush() already handles (marks this
        // one entry failed with the real server message, doesn't block
        // the rest of the queue).
        await OfflineCache.outbox.enqueue(mutationId, 'saveProduction', [formData]);
        MApp.Outbox.updateBadge();
        MApp.Outbox.requestSync();
        saved = { message: 'Saved — will sync when back online.', offline: true };
      } else {
        // Reached the server but got a real HTTP-level failure -- not safe
        // to queue for blind retry.
        MApp.Toast.error(err.message || 'Could not save this lot. Please try again.');
        MApp.Util.setSheetBusy('log-lot-body', 'log-lot-save-btn', false, null, idleLabel);
        this._applyCascadeEnabledStates();
        return;
      }
    }

    // Outside the try on purpose. The lot is saved by this point, so a
    // failure while rebuilding the form must not fall into the catch above
    // and be reported as "Could not save this lot. Please try again." --
    // that reads as a failed save, and gets the same lot logged twice.
    await this._onLotSaved(saved.message);
  },

  // An edit closes the sheet. A new lot leaves it OPEN and cleared, ready
  // for the next one. It used to stay on the process just logged, with
  // that process's colours and materials still on screen -- a form that
  // read as though the lot had not been logged at all. Picking the next
  // process is one search (pickProcess), the one just used is first on
  // its list, and offline it comes back from what its load brought
  // (onProcessSelected).
  async _onLotSaved(message) {
    const toast = String(message || '').includes('Warning') ? MApp.Toast.error : MApp.Toast.success;
    toast.call(MApp.Toast, message);
    const saveBtn = document.getElementById('log-lot-save-btn');
    if (this.editingLot) {
      this.editingLot = null;
      this.closeLogLotSheet();
    } else {
      // Read before the reset clears the selection -- see pickProcess.
      this._lastLoggedProcessId = this.selection.processId || '';
      try {
        await this.resetLogLotForm({ keepDateAndSupervisor: true });
      } catch (err) {
        // The lot is saved; only the form for the NEXT one failed to
        // rebuild. Close it rather than leave a half-built sheet behind,
        // which reads as though the save itself had gone wrong.
        MApp.Toast.error('Lot saved, but the form could not be reset: ' + (err.message || ''));
        this.closeLogLotSheet();
      }
    }
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Log Lot'; }
    this.load({ keep: true });
  },

  // A blank create form: process, size/model/type, colours, quantities,
  // materials, contractor, extra charge, status and remarks all cleared.
  // After a lot is logged the date and "Assigned by" carry over -- they
  // say when, and by whom, a run of lots is being logged, not anything
  // about the lot just logged, and a run logged for a past date would
  // otherwise slip back to today on the second lot without anyone seeing.
  async resetLogLotForm({ keepDateAndSupervisor = false } = {}) {
    this._keepDate = keepDateAndSupervisor ? (document.getElementById('lot-date')?.value || '') : '';
    this._keepAssignedBy = keepDateAndSupervisor ? (document.getElementById('lot-assignedby')?.value || '') : '';
    this._resetFormState();
    const body = document.getElementById('log-lot-body');
    if (!body) return;
    body.innerHTML = this._formHtml(null);
    this._wireForm();
    this._keepDate = '';
    this._keepAssignedBy = '';
    // Back to the top, where the next lot starts: Log Lot is pressed at
    // the bottom of a long form, and the cleared one is much shorter.
    body.scrollTop = 0;
  },

  // The half of onProcessSelected that needs no network: restore the
  // selection this process implies and build a blank lot model from
  // reference data already loaded for it. Synchronous, so it cannot be
  // overtaken -- its one caller, onProcessSelected's offline path, has
  // already checked that its own load is still the current one.
  _reseedFromContext(process, ctx) {
    // Same as onProcessSelected: the cascade filter is the operator's and
    // is left where they left it; the fields show this process through
    // _cascadeShown (painted by _applyCascadeEnabledStates below).
    this.selection.processId = process.processId;
    this.selection.process = process;
    this.outputItemName = process.outputItemName || '';
    const output = document.getElementById('lot-output');
    if (output) output.value = this.outputItemName;
    this._updateFieldLabel('lot-process-field', process.processName, 'Search all processes…');
    const hint = document.getElementById('lot-process-hint');
    if (hint) hint.textContent = this._processSublabel(process);

    this.model = MApp.LotModel.using(Object.assign({}, ctx, {
      process,
      outputItemName: this.outputItemName,
      manualColors: false
    }));
    this._applyProcessVisibility();
    this._renderLotSections();
    this._showContractorRate();
    this._applyCascadeEnabledStates();
  }
};

// ================================================================
// LOT REFERENCE — the optional field on Log Lot, and one lot shown read-only
// beside it (migration 057). Desktop's is App.LotRef / App.LotPanel in
// lot-reference.js; which lots are related, and which date a lot shows, are
// decided in lot_reference_service.py, so both agree.
// ================================================================
MApp.LotRef = {
  _seq: 0,
  _detailSeq: 0,
  // getRelatedLots' reply for the chosen process.
  _data: null,
  // 'idle' (no process yet), 'failed' (offline), or 'ready'.
  _state: 'idle',
  // The connected lots, in the order they were connected.
  _picked: [],
  // The lots walked through in the detail sheet, newest last.
  _trail: [],

  reset() {
    this._seq++;
    this._data = null;
    this._state = 'idle';
    this._picked = [];
    this.closeDetail();
    this._render();
  },

  // Fire and forget from onProcessSelected: the field is optional, so it
  // must never hold the form up. Offline it just says so.
  async load(processId, rowIdx) {
    this.reset();
    const seq = this._seq;
    let res;
    try {
      res = await MApp.Api.call('getRelatedLots', processId, rowIdx || null);
    } catch {
      res = null;
    }
    if (seq !== this._seq) return;
    if (!res || !res.success) {
      this._state = 'failed';
    } else if (res.data && res.data.applicable) {
      this._data = res.data;
      this._picked = res.data.references.slice();
      this._state = 'ready';
    }
    this._render();
  },

  // What saveLot sends, or null to send nothing: the server then leaves the
  // lot's connections alone. Only a list that loaded can say what to keep.
  payload() {
    return this._state === 'ready' ? JSON.stringify(this._picked.map(lot => lot.rowIdx)) : null;
  },

  _available() {
    const picked = new Set(this._picked.map(lot => lot.rowIdx));
    return this._data.lots.filter(lot => !picked.has(lot.rowIdx));
  },

  _dateText(lot) {
    return `${lot.dateLabel} ${lot.date}`;
  },

  async add() {
    const items = this._available().map(lot => ({
      value: lot.rowIdx,
      label: lot.lotNumber,
      sublabel: [lot.outputItemName, lot.status === 'Completed' ? '' : lot.status, lot.usedUp ? 'Looks used up' : ''].filter(Boolean).join(' · '),
      // Not searched: typing a lot number must not match a date.
      detail: this._dateText(lot),
      // Waits for someone to type: a wrong quantity must never put the right
      // lot out of reach (the owner, 2026-10-31).
      searchOnly: lot.usedUp
    }));
    const hint = items.some(item => item.searchOnly)
      ? 'Lots that look used up are hidden. Type a lot number to find them.'
      : '';
    const picked = await MApp.Picker.open({ title: this._scope(), items, hint });
    if (!picked) return;
    const lot = this._data.lots.find(l => l.rowIdx === picked.value);
    if (lot && !this._picked.includes(lot)) this._picked.push(lot);
    this._render();
  },

  remove(rowIdx) {
    this._picked = this._picked.filter(lot => lot.rowIdx !== rowIdx);
    this._render();
  },

  // A lot's connections, as tags on its card in the Production list. Only the
  // number: the sheet opens when one is tapped.
  tagsHtml(refs) {
    if (!refs || !refs.length) return '';
    const e = MApp.Util.escapeHtml;
    const tags = refs.map(lot => (lot.deleted
      ? `<span class="mapp-lot-ref-tag mapp-lot-ref-deleted">${e(lot.lotNumber)}</span>`
      : `<button type="button" class="mapp-lot-ref-tag" data-lot-ref="${Number(lot.rowIdx)}">${e(lot.lotNumber)}</button>`));
    return `<div class="mapp-lot-ref-tags">${tags.join('')}</div>`;
  },

  _scope() {
    const { sequence, model, size } = this._data;
    return `Stage ${sequence} lots for ${[model, size].filter(v => v && v !== 'General').join(' ')}`;
  },

  _render() {
    const section = document.getElementById('lot-refs-section');
    if (!section) return;
    const e = MApp.Util.escapeHtml;
    if (this._state === 'idle') {
      section.innerHTML = '';
      return;
    }
    if (this._state === 'failed') {
      section.innerHTML = `
        <div class="mb-field">
          <label>Lot reference (optional)</label>
          <div class="mb-field-hint">Lot references need a connection. The lot can still be saved.</div>
        </div>`;
      return;
    }
    const available = this._available();
    const left = available.length;
    let placeholder = 'No more lots to add';
    if (available.some(lot => lot.usedUp)) placeholder = 'Search by lot number, used-up lots too…';
    else if (left) placeholder = 'Search by lot number…';
    else if (this._data.lots.length === 0) placeholder = `No ${this._scope()}`;
    // Each picked lot is only a link to it, as on desktop: the sheet opens
    // when it is tapped, and the form gives its details no room of its own.
    const links = this._picked.map(lot => `
      <span class="mapp-lot-ref-chip">
        ${lot.deleted
          ? `<span class="mapp-lot-ref-link mapp-lot-ref-deleted">${e(lot.lotNumber)}</span>`
          : `<button type="button" class="mapp-lot-ref-link" data-view="${Number(lot.rowIdx)}">${e(lot.lotNumber)}</button>`}
        <button type="button" class="mapp-lot-ref-remove" data-remove="${Number(lot.rowIdx)}" aria-label="Remove ${e(lot.lotNumber)}">×</button>
      </span>`).join('');
    section.innerHTML = `
      <div class="mb-field">
        <label>Lot reference (optional)</label>
        <button type="button" class="mb-picker-field mb-placeholder" id="lot-ref-add"${left ? '' : ' disabled'}>${e(placeholder)}</button>
        ${links ? `<div class="mapp-lot-ref-chips">${links}</div>` : ''}
      </div>`;
    section.querySelector('#lot-ref-add')?.addEventListener('click', () => this.add());
    section.querySelectorAll('[data-view]').forEach(btn => {
      btn.addEventListener('click', () => this.view(Number(btn.dataset.view)));
    });
    section.querySelectorAll('[data-remove]').forEach(btn => {
      btn.addEventListener('click', () => this.remove(Number(btn.dataset.remove)));
    });
  },

  // ── One lot, read-only ─────────────────────────────────────────────
  view(rowIdx) {
    this._trail = [rowIdx];
    MApp.Sheet.open('sheet-lot-detail');
    this._showDetail();
  },

  // To a lot listed in the sheet, keeping the way back.
  walk(rowIdx) {
    this._trail.push(rowIdx);
    this._showDetail();
  },

  back() {
    if (this._trail.length < 2) return;
    this._trail.pop();
    this._showDetail();
  },

  closeDetail() {
    this._detailSeq++;
    if (MApp.Sheet.isOpen('sheet-lot-detail')) MApp.Sheet.close('sheet-lot-detail');
  },

  async _showDetail() {
    const rowIdx = this._trail[this._trail.length - 1];
    const seq = ++this._detailSeq;
    const body = document.getElementById('lot-detail-body');
    const title = document.getElementById('lot-detail-title');
    const backBtn = document.getElementById('lot-detail-back');
    if (!body) return;
    title.textContent = 'Lot';
    backBtn.style.display = this._trail.length > 1 ? '' : 'none';
    body.innerHTML = '<div class="mb-skel mb-skel-card" style="height:56px;"></div>';
    body.scrollTop = 0;

    let res;
    try {
      res = await MApp.Api.call('getLotDetail', rowIdx);
    } catch {
      res = { success: false, message: 'This lot needs a connection to view.' };
    }
    if (seq !== this._detailSeq) return;
    if (!res || !res.success) {
      body.innerHTML = `<div class="mb-field-hint">${MApp.Util.escapeHtml((res && res.message) || 'This lot could not be loaded.')}</div>`;
      return;
    }
    title.textContent = res.data.lot.lotNumber;
    body.innerHTML = this._detailHtml(res.data);
    body.querySelectorAll('[data-walk]').forEach(btn => {
      btn.addEventListener('click', () => this.walk(Number(btn.dataset.walk)));
    });
  },

  _fact(label, value) {
    const e = MApp.Util.escapeHtml;
    return value === '' || value === null || value === undefined
      ? ''
      : `<div><dt>${e(label)}</dt><dd>${e(value)}</dd></div>`;
  },

  _lotCard(lot) {
    const e = MApp.Util.escapeHtml;
    const sub = [lot.processType || lot.processName, lot.status === 'Completed' ? '' : lot.status, this._dateText(lot)]
      .filter(Boolean).join(' · ');
    return lot.deleted
      ? `<div class="mb-card"><div class="mb-card-title">${e(lot.lotNumber)}</div><div class="mb-card-sub">Deleted · ${e(sub)}</div></div>`
      : `<button type="button" class="mb-card mb-card-tappable" data-walk="${Number(lot.rowIdx)}"><div class="mb-card-title">${e(lot.lotNumber)}</div><div class="mb-card-sub">${e(sub)}</div></button>`;
  },

  _detailHtml({ lot, receipts, references }) {
    const e = MApp.Util.escapeHtml;
    const q = n => MApp.Util.formatQty(Number(n) || 0);
    const chip = `mb-chip-${String(lot.status).toLowerCase().replace(/\s+/g, '')}`;
    const facts = [
      this._fact('Process', lot.processName),
      this._fact('Stage', lot.sequence),
      this._fact('Lot date', lot.lotDate),
      this._fact('Completed', lot.completedOn),
      this._fact('Assigned to', MApp.Util.formatNameCase(lot.assignedTo)),
      this._fact('Quantity', q(lot.qty)),
      lot.receivedQty ? this._fact('Received', q(lot.receivedQty)) : '',
      lot.balanceQty ? this._fact('Balance', q(lot.balanceQty)) : '',
      this._fact('Colours', lot.colors.join(', '))
    ].join('');
    const section = (label, html) => (html ? `<div class="mapp-section-label mb-mt-4">${e(label)}</div>${html}` : '');
    return `
      <div class="mb-mb-4"><span class="mb-chip ${chip}">${e(lot.status)}</span></div>
      <div class="mb-card-sub">${e(lot.outputItemName)}</div>
      <dl class="mapp-lot-facts">${facts}</dl>
      ${section('Connected lots', references.map(l => this._lotCard(l)).join(''))}
      ${section('Received', receipts.map(r => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div><div class="mb-card-title">${e(r.date)}</div>${r.byName ? `<div class="mb-card-sub">By ${e(r.byName)}</div>` : ''}</div>
            <div class="mb-card-title">${e(q(r.qty))}</div>
          </div>
        </div>`).join(''))}
      ${section('Materials', lot.materials.map(m => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${e([m.itemName, m.size].filter(Boolean).join(' '))}</div>
              ${m.color && m.color !== 'COMMON' ? `<div class="mb-card-sub">${e(m.color)}</div>` : ''}
            </div>
            <div class="mb-card-title">${e([q(m.qty), m.unit].filter(Boolean).join(' '))}</div>
          </div>
        </div>`).join(''))}
      ${section('Remarks', lot.remarks ? `<div class="mb-card-sub">${e(lot.remarks)}</div>` : '')}`;
  }
};
// ================================================================
// DISPATCH — card list + "New Dispatch" sheet + Print Challan, which
// reuses print.html's #print-dispatch-container verbatim (that
// template is dedicated to dispatch challans only — confirmed not
// shared with PO/other print types) via MApp.Print.trigger.
// ================================================================
MApp.Dispatch = {
  dispatches: [],
  clients: [],
  readyToDispatch: [],
  contractors: [],
  _todayOnly: false,
  // Phase 2: header-only fields stay in `selection`; line items (product +
  // qty, one-or-more) move to `lines` -- saveDispatch already accepts
  // form_data.lines as an array server-side, mobile was just choosing to
  // always send a length-1 one.
  selection: { clientName: '', logisticsContractor: '' },
  lines: [],
  editingDispatchNumber: null,

  // Dispatch had no search and the same 50-row cap as Production. Client
  // and product are what an operator actually remembers about a challan.
  SEARCH: {
    fields: [
      { key: 'dispatchNumber', weight: 10, label: 'Challan' },
      { key: 'clientName', weight: 7, label: 'Client' },
      { key: 'productName', weight: 6, label: 'Product' },
      { key: 'logisticsContractor', weight: 4, label: 'Transport' },
      { key: 'date', weight: 2, label: 'Date',
        get: d => MApp.Util.formatDateDisplay(d.dateRaw) }
    ]
  },

  // getDispatchData is flattened one-row-per-line, so several cards can
  // share a dispatchNumber. deleteDispatchBulk deletes whole dispatches,
  // matching deleteDispatch's own contract -- so the payload is
  // de-duplicated, and selecting two lines of one challan deletes that
  // challan once rather than erroring on the second.
  SELECT: {
    key: 'dispatch',
    noun: 'dispatch',
    plural: 'dispatches',
    method: 'deleteDispatchBulk',
    payload: rows => [[...new Set(rows.map(r => r.dispatchNumber))]],
    onDone: () => MApp.Dispatch.load({ keep: true })
  },

  entries: [],
  searchTerm: '',

  mount() {
    this.load();
  },

  onSearch(term) {
    this.searchTerm = term || '';
    MApp.Paging.reset('dispatch');
    this.render();
  },

  // `keep`: the refresh after a change made from this list, or a sync --
  // the list stays up and comes back under the same search, filter, pages
  // and scroll (MApp.Util.keepScroll). Without it the screen starts over,
  // as it should when it opens.
  async load(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('dispatch-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      MApp.Util.renderSkeleton(listEl, 4);
      // Taken now rather than when the data lands, so a refresh that
      // overtakes this load finds Home's filter already in place.
      this._todayOnly = MApp.State.dispatchFilter === 'today';
      MApp.State.dispatchFilter = '';
      // What the box says: empty on a fresh screen, and whatever was typed
      // when a failed load is retried.
      const box = document.getElementById('dispatch-search');
      this.searchTerm = box ? box.value : '';
      MApp.Paging.reset('dispatch');
    }

    // getClientsData here is supplementary (client address/gstin lookup
    // for print(), plus the New Dispatch sheet's own reference data) --
    // best-effort, caught independently so it can never block Dispatch's
    // own offline-cached list render, same pattern as Round 1's Stock fix
    // and this round's Production fix.
    const clientsPromise = MApp.Api.call('getClientsData').catch(() => null);

    try {
      const dispatchRes = await MApp.Api.callCached('getDispatchData');
      if (stale()) return;
      if (!dispatchRes || !dispatchRes.success) {
        MApp.Util.loadFailed(listEl, dispatchRes && dispatchRes.message, () => this.load(), keep);
        return;
      }

      const clientsRes = await clientsPromise;
      if (stale()) return;
      this.dispatches = dispatchRes.data || [];
      this.clients = (clientsRes && clientsRes.success) ? (clientsRes.data || []) : [];

      this._offlineCachedAt = dispatchRes._offlineCachedAt || null;
      this._pendingSyncCount = await OfflineCache.outbox.countPendingForMethod('saveDispatch');
      if (stale()) return;

      this.entries = MApp.Search.index(this.dispatches, this.SEARCH);
      MApp.SearchBox.attach('dispatch-search', term => this.onSearch(term));

      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.load(), keep);
    }
  },

  render() {
    const listEl = document.getElementById('dispatch-list');
    if (!listEl) return;

    let list = MApp.Search.run(this.entries, this.searchTerm);
    const offlineBanner = this._offlineCachedAt ? MApp.Util.offlineBannerHtml(this._offlineCachedAt) : '';
    const pendingSyncBanner = this._pendingSyncCount > 0
      ? MApp.Util.pendingSyncBannerHtml(this._pendingSyncCount, 'dispatch', 'dispatches')
      : '';
    const todayBanner = this._todayOnly
      ? `<div class="mb-offline-banner" style="background:var(--mb-safety-faint);color:var(--mb-ink);margin-bottom:var(--mb-sp-3);">
           <span>Showing today's dispatches only</span>
           <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-clear-filter>Clear</button>
         </div>`
      : '';
    const banner = offlineBanner + pendingSyncBanner + todayBanner;
    if (this._todayOnly) {
      list = list.filter(d => MApp.Util.isToday(d.dateRaw));
    }

    const page = MApp.Paging.take('dispatch', list, () => this.render());
    const shown = page.rows;
    MApp.SearchBox.setCount('dispatch-search', page.shown, page.total, page.meta);

    if (list.length === 0) {
      listEl.innerHTML = banner;
      const empty = document.createElement('div');
      listEl.appendChild(empty);
      MApp.Util.renderEmpty(empty, this.searchTerm.trim()
        ? { title: 'No matching dispatches', body: `Nothing matches “${this.searchTerm.trim()}”.` }
        : { title: 'No dispatches yet', body: 'Tap + to record the first dispatch.' });
    } else {
      listEl.innerHTML = banner + shown.map((d, idx) => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(d.dispatchNumber)}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(MApp.Util.formatNameCase(d.clientName) || 'Direct supply')}</div>
            </div>
            <div style="text-align:right;">
              <div class="mb-card-number">${d.qty}</div>
              <div class="mb-card-sub">${MApp.Util.formatDateDisplay(d.dateRaw)}</div>
            </div>
          </div>
          <div class="mb-card-sub mb-mt-2">${MApp.Util.escapeHtml(d.productName)}</div>
          <button type="button" class="mb-btn mb-btn-secondary mb-mt-2" style="min-height:40px;" data-print-idx="${idx}">Challan…</button>
          <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
            <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-dispatch-action="edit" data-dispatch-number="${MApp.Util.escapeHtml(d.dispatchNumber)}">Edit</button>
            <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-dispatch-action="delete" data-dispatch-number="${MApp.Util.escapeHtml(d.dispatchNumber)}">Delete</button>
          </div>
        </div>
      `).join('') + MApp.Paging.moreHtml(page);
    }

    const clearBtn = listEl.querySelector('[data-clear-filter]');
    if (clearBtn) clearBtn.addEventListener('click', () => { this._todayOnly = false; this.render(); });

    listEl.querySelectorAll('[data-print-idx]').forEach(btn => {
      // `shown`, not `list` -- the indices were emitted while mapping the
      // sliced array, and printing the wrong challan is not a mistake to
      // leave resting on the two arrays sharing a prefix.
      btn.addEventListener('click', () => this.documentActions(parseInt(btn.dataset.printIdx, 10), shown));
    });

    // A dispatch with multiple lines renders as several cards sharing the
    // same dispatchNumber (getDispatchData is flattened one-row-per-line,
    // same as the rest of this list) -- Edit/Delete operate on the whole
    // dispatch (all its lines), matching deleteDispatch's own contract, so
    // any of its cards' buttons resolves to the same grouped action.
    listEl.querySelectorAll('[data-dispatch-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const number = btn.dataset.dispatchNumber;
        if (btn.dataset.dispatchAction === 'edit') this.openEditSheet(number);
        else this.deleteDispatch(number);
      });
    });

    MApp.Select.enable(listEl, shown, this.SELECT);
  },

  // Fills #print-dispatch-container for one challan. Split out of the old
  // print(idx) so Download and Share populate the identical document
  // rather than each building their own.
  // The challan comes from print-templates.js, the same builder desktop
  // uses. The phone's own copy used to omit the consignee address, the
  // GSTIN and every line's HSN -- on a GST delivery challan that is not a
  // styling difference, it is a different document.
  async _populatePrintData(d) {
    const deps = await this._printDeps();
    PrintTemplates.dispatchDocument(d, deps);
  },

  // Client Master and Items Master, fetched once per session: the challan
  // needs the consignee's address/GSTIN and each line's HSN, and none of
  // the three lives on the dispatch record.
  async _printDeps() {
    if (!this._printLookups) {
      const [clientsRes, itemsRes] = await Promise.all([
        MApp.Api.call('getClientsData').catch(() => null),
        MApp.Api.call('getItemsData').catch(() => null)
      ]);
      this._printLookups = {
        clients: (clientsRes && clientsRes.success && clientsRes.data) || [],
        items: (itemsRes && itemsRes.success && itemsRes.data) || []
      };
    }
    return { ...MApp.Print.templateDeps(), ...this._printLookups };
  },

  // Print, Download and Share over one populated container, so all three
  // describe the same challan.
  documentActions(idx, listRef) {
    const d = (listRef || this.dispatches)[idx];
    if (!d) return;
    MApp.Print.chooseAction({
      containerId: 'print-dispatch-container',
      filename: `Challan_${d.dispatchNumber}`,
      title: `Challan ${d.dispatchNumber}`,
      populate: () => this._populatePrintData(d)
    });
  },

  // ── New Dispatch sheet ──────────────────────────────────────────────
  async openNewDispatchSheet() {
    const stale = MApp.Util.openGuard(this);
    this.editingDispatchNumber = null;
    this.selection = { clientName: '', logisticsContractor: '' };
    this.lines = [{ productId: '', productName: '', qty: '', readyQty: null }];

    const titleEl = document.querySelector('#sheet-new-dispatch h2');
    if (titleEl) titleEl.textContent = 'New Dispatch';
    const saveBtn = document.getElementById('new-dispatch-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save Dispatch';

    document.getElementById('new-dispatch-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-new-dispatch');

    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureRefData();
      if (stale()) return;
      document.getElementById('new-dispatch-body').innerHTML = this._formHtml();
    } catch (err) {
      MApp.Toast.error('Could not load dispatch reference data: ' + (err.message || ''));
      this.closeNewDispatchSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  closeNewDispatchSheet() {
    MApp.Sheet.close('sheet-new-dispatch');
  },

  // ── Edit (Phase 2) — groups every line sharing this dispatchNumber
  // (getDispatchData is flattened one-row-per-line) back into `this.lines`,
  // and reuses the header fields off any one of those rows (they're
  // duplicated per line in the flattened list).
  async openEditSheet(dispatchNumber) {
    const stale = MApp.Util.openGuard(this);
    const groupLines = this.dispatches.filter(d => d.dispatchNumber === dispatchNumber);
    if (groupLines.length === 0) return;
    const header = groupLines[0];

    this.editingDispatchNumber = dispatchNumber;
    this.selection = { clientName: header.clientName || '', logisticsContractor: header.logisticsContractor || '' };
    this.lines = groupLines.map(l => ({ productId: l.productId, productName: l.productName, qty: l.qty, readyQty: null }));

    const titleEl = document.querySelector('#sheet-new-dispatch h2');
    if (titleEl) titleEl.textContent = 'Edit Dispatch';
    const saveBtn = document.getElementById('new-dispatch-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save Changes';

    document.getElementById('new-dispatch-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-new-dispatch');
    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureRefData();
      if (stale()) return;
      document.getElementById('new-dispatch-body').innerHTML = this._formHtml();

      const setValue = (id, val) => { const el = document.getElementById(id); if (el) el.value = val || ''; };
      setValue('dispatch-date', dateToInputValue(header.dateRaw, header.dispatchDate));
      setValue('dispatch-transport', header.transport);
      setValue('dispatch-order-number', header.orderNumber);
      setValue('dispatch-invoice-number', header.invoiceNumber);
      setValue('dispatch-private-mark', header.privateMark);
      setValue('dispatch-gr-number', header.grNumber);
      setValue('dispatch-remarks', header.remarks);

      if (header.clientName) {
        const clientField = document.getElementById('dispatch-client-field');
        if (clientField) { clientField.textContent = MApp.Util.formatNameCase(header.clientName); clientField.classList.remove('mb-placeholder'); }
      }
      if (header.logisticsContractor) {
        const logisticsField = document.getElementById('dispatch-logistics-field');
        if (logisticsField) { logisticsField.textContent = MApp.Util.formatNameCase(header.logisticsContractor); logisticsField.classList.remove('mb-placeholder'); }
      }
    } catch (err) {
      MApp.Toast.error('Could not load this dispatch: ' + (err.message || ''));
      this.closeNewDispatchSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  async deleteDispatch(dispatchNumber) {
    if (!MApp.Util.confirmDelete(dispatchNumber)) return;
    const res = await MApp.Util.mutateSimple('deleteDispatch', [dispatchNumber], 'Dispatch deleted.');
    if (res.success) this.load({ keep: true });
  },

  async _ensureRefData() {
    // In place: this is for the form, and must not reset the list behind it.
    if (this.clients.length === 0) await this.load({ keep: true });

    const [readyRes, contractorsRes] = await Promise.all([
      MApp.Api.call('getReadyToDispatchData'),
      MApp.Api.call('getContractorsData')
    ]);
    this.readyToDispatch = (readyRes && readyRes.success) ? (readyRes.data || []) : [];
    this.contractors = (contractorsRes && contractorsRes.success) ? (contractorsRes.data || []) : [];
  },

  _formHtml() {
    return `
      <div class="mb-field">
        <label for="dispatch-date">Date</label>
        <input type="date" id="dispatch-date" value="${MApp.Util.todayInputValue()}">
      </div>

      <div class="mb-field">
        <label>Client</label>
        <button type="button" class="mb-picker-field mb-placeholder" id="dispatch-client-field" onclick="MApp.Dispatch.pickClient()">Choose a client (optional)...</button>
      </div>

      <div class="mapp-section-label">Items</div>
      <div id="dispatch-lines">${this._linesHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.Dispatch.addLine()">+ Add Item</button>

      <div class="mb-field">
        <label for="dispatch-transport">Transport / vehicle</label>
        <input type="text" id="dispatch-transport" placeholder="e.g. Truck no. PB-10-1234">
      </div>

      <div class="mb-field">
        <label>Logistics contractor (optional)</label>
        <button type="button" class="mb-picker-field mb-placeholder" id="dispatch-logistics-field" onclick="MApp.Dispatch.pickLogistics()">Choose or add...</button>
      </div>

      <div class="mb-field">
        <label for="dispatch-order-number">PI / Estimate reference (optional)</label>
        <input type="text" id="dispatch-order-number" placeholder="e.g. ORD-1042">
      </div>

      <div class="mb-field">
        <label for="dispatch-invoice-number">Invoice number (optional)</label>
        <input type="text" id="dispatch-invoice-number">
      </div>

      <div class="mb-field">
        <label for="dispatch-private-mark">Private mark (optional)</label>
        <input type="text" id="dispatch-private-mark">
      </div>

      <div class="mb-field">
        <label for="dispatch-gr-number">GR number (optional)</label>
        <input type="text" id="dispatch-gr-number">
      </div>

      <div class="mb-field">
        <label for="dispatch-remarks">Remarks (optional)</label>
        <textarea id="dispatch-remarks" rows="3" placeholder="Notes for this dispatch..."></textarea>
      </div>
    `;
  },

  async pickClient() {
    const items = (this.clients || []).map(c => ({ value: c.name, label: MApp.Util.formatNameCase(c.name) }));
    const picked = await MApp.Picker.open({ title: 'Choose a client', items, selectedValue: this.selection.clientName, allowCustom: true });
    if (!picked) return;
    this.selection.clientName = picked.value;
    const el = document.getElementById('dispatch-client-field');
    if (el) { el.textContent = picked.label; el.classList.remove('mb-placeholder'); }
  },

  // ── Line items (Phase 2) ─────────────────────────────────────────────
  _linesHtml() {
    if (this.lines.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No items added yet.</div>';
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Product</label>
          <button type="button" class="mb-picker-field${line.productId ? '' : ' mb-placeholder'}" onclick="MApp.Dispatch.pickLineProduct(${i})">${MApp.Util.escapeHtml(line.productName || 'Choose a product...')}</button>
          ${line.readyQty != null ? `<div class="mb-field-hint">${line.readyQty} unit(s) ready to dispatch</div>` : ''}
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Quantity</label>
          <input type="number" inputmode="decimal" min="0" step="1" value="${line.qty || ''}" oninput="MApp.Dispatch.updateLineQty(${i}, this.value)">
        </div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.Dispatch.removeLine(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  addLine() {
    this.lines.push({ productId: '', productName: '', qty: '', readyQty: null });
    const el = document.getElementById('dispatch-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push({ productId: '', productName: '', qty: '', readyQty: null });
    const el = document.getElementById('dispatch-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  updateLineQty(i, value) {
    if (!this.lines[i]) return;
    this.lines[i].qty = MApp.Util.toNumber(value);
  },

  async pickLineProduct(i) {
    if (!this.lines[i]) return;
    const items = (this.readyToDispatch || []).map(p => ({
      value: p.productId, label: p.productName, sublabel: `Ready: ${p.readyQty}`
    }));
    const picked = await MApp.Picker.open({ title: 'Choose a product', items, selectedValue: this.lines[i].productId });
    if (!picked) return;

    const match = (this.readyToDispatch || []).find(p => p.productId === picked.value);
    this.lines[i].productId = picked.value;
    this.lines[i].productName = picked.label;
    this.lines[i].readyQty = match ? match.readyQty : null;

    const el = document.getElementById('dispatch-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  // Fixed from source's own c.name -- getContractorsData returns
  // contractorName, not name (same fix as Production's pickAssignedTo).
  async pickLogistics() {
    const items = (this.contractors || []).map(c => ({ value: c.contractorName, label: MApp.Util.formatNameCase(c.contractorName) }));
    const picked = await MApp.Picker.open({ title: 'Logistics contractor', items, selectedValue: this.selection.logisticsContractor, allowCustom: true });
    if (!picked) return;
    this.selection.logisticsContractor = picked.value;
    const el = document.getElementById('dispatch-logistics-field');
    if (el) { el.textContent = picked.label; el.classList.remove('mb-placeholder'); }
  },

  // Note: source's own single-verb _apiCall handled both reads and
  // writes -- saveDispatch is mutation=True server-side (registry.py),
  // so this call uses Api.mutateWithId, not .call, unlike source.
  async save() {
    const validLines = this.lines.filter(l => l.productId && l.qty > 0);
    if (validLines.length === 0) {
      MApp.Toast.error('Add at least one item with a product and quantity greater than zero.');
      return;
    }

    const formData = {
      dispatchDate: document.getElementById('dispatch-date')?.value || MApp.Util.todayInputValue(),
      clientName: this.selection.clientName || '',
      lines: JSON.stringify(validLines.map(l => ({ productId: l.productId, productName: l.productName, qty: l.qty }))),
      transport: (document.getElementById('dispatch-transport')?.value || '').trim(),
      logisticsContractor: this.selection.logisticsContractor || '',
      orderNumber: (document.getElementById('dispatch-order-number')?.value || '').trim(),
      invoiceNumber: (document.getElementById('dispatch-invoice-number')?.value || '').trim(),
      privateMark: (document.getElementById('dispatch-private-mark')?.value || '').trim(),
      grNumber: (document.getElementById('dispatch-gr-number')?.value || '').trim(),
      remarks: (document.getElementById('dispatch-remarks')?.value || '').trim()
    };
    if (this.editingDispatchNumber) formData.existingDispatchNumber = this.editingDispatchNumber;

    const isEdit = !!this.editingDispatchNumber;
    const idleLabel = isEdit ? 'Save Changes' : 'Save Dispatch';
    const mutationId = Api.newMutationId();

    MApp.Util.setSheetBusy('new-dispatch-body', 'new-dispatch-save-btn', true, 'Saving…');
    try {
      const res = await Api.mutateWithId('saveDispatch', mutationId, formData);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not save this dispatch.');
        MApp.Util.setSheetBusy('new-dispatch-body', 'new-dispatch-save-btn', false, null, idleLabel);
        return;
      }
      this._onDispatchSaved(isEdit ? 'Dispatch updated.' : `Dispatch saved${res.data && res.data.dispatchNumber ? ' — ' + res.data.dispatchNumber : ''}.`);
    } catch (err) {
      if (err && err.isNetworkError) {
        // The fetch itself never reached the server -- queue under the
        // same mutationId. A stale Ready-to-Dispatch reference by replay
        // time isn't a gap: it surfaces as an ordinary {success:false},
        // already handled by MApp.Outbox.flush()'s markFailed branch.
        await OfflineCache.outbox.enqueue(mutationId, 'saveDispatch', [formData]);
        MApp.Outbox.updateBadge();
        MApp.Outbox.requestSync();
        this._onDispatchSaved('Saved — will sync when back online.');
        return;
      }
      // Reached the server but got a real HTTP-level failure -- not safe
      // to queue for blind retry.
      MApp.Toast.error(err.message || 'Could not save this dispatch. Please try again.');
      MApp.Util.setSheetBusy('new-dispatch-body', 'new-dispatch-save-btn', false, null, idleLabel);
    }
  },

  // Create keeps the sheet open (reset to a blank line) for fast repeat
  // entry, same rationale as Production's Log Lot; an edit closes it.
  _onDispatchSaved(message) {
    MApp.Toast.success(message);
    if (this.editingDispatchNumber) {
      this.editingDispatchNumber = null;
      this.closeNewDispatchSheet();
      const saveBtn = document.getElementById('new-dispatch-save-btn');
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Dispatch'; }
    } else {
      this.selection = { clientName: '', logisticsContractor: '' };
      this.lines = [{ productId: '', productName: '', qty: '', readyQty: null }];
      document.getElementById('new-dispatch-body').innerHTML = this._formHtml();
      const saveBtn = document.getElementById('new-dispatch-save-btn');
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Dispatch'; }
    }
    this.load({ keep: true });
  }
};
// ================================================================
// RETURNS — card list (recent only, quick field glance) + "Log Return"
// sheet. Logs one item per return, unlike desktop's multi-item form —
// a deliberate scope narrowing for fast field entry (saveReturn accepts
// a multi-item array; the mobile client just always sends a length-1 one).
// ================================================================
MApp.Returns = {
  // deleteReturnsBulk keys on the return NUMBER, and getReturnData is
  // one row per header (not flattened per line like Dispatch), so a card
  // is a whole return and the numbers need no de-duplicating.
  SELECT: {
    key: 'returns', noun: 'return', plural: 'returns',
    method: 'deleteReturnsBulk',
    payload: rows => [rows.map(r => r.returnNumber)],
    onDone: () => MApp.Returns.load({ keep: true })
  },

  returns: [],
  vendors: [],
  items: [],
  // Phase 2: header-only fields stay in `selection`; line items (item +
  // qty + price + reason, one-or-more) move to `lines` -- saveReturn
  // already accepts form_data.items as an array server-side (and
  // getReturnData already returns one row per return HEADER with a
  // nested `items` array, not flattened per-line like Dispatch/
  // Production), mobile was just choosing to always send a length-1 one.
  selection: { vendor: '' },
  lines: [],
  editingReturnNumber: null,

  mount() {
    this.load();
  },

  // `keep`: the refresh after a return is saved or deleted -- in place,
  // at the same scroll (MApp.Util.keepScroll).
  async load(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('more-returns-list');
    if (!listEl) return;
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) MApp.Util.renderSkeleton(listEl, 2);

    try {
      const res = await MApp.Api.call('getReturnData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.load(), keep);
        return;
      }
      this.returns = (res.data || []).slice(0, 8);
      this._pendingSyncCount = await OfflineCache.outbox.countPendingForMethod('saveReturn');
      if (stale()) return;
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.load(), keep);
    }
  },

  render() {
    const listEl = document.getElementById('more-returns-list');
    if (!listEl) return;

    const pendingSyncBanner = this._pendingSyncCount > 0
      ? MApp.Util.pendingSyncBannerHtml(this._pendingSyncCount, 'return')
      : '';

    if (this.returns.length === 0) {
      listEl.innerHTML = pendingSyncBanner;
      const empty = document.createElement('div');
      listEl.appendChild(empty);
      MApp.Util.renderEmpty(empty, { title: 'No returns logged', body: 'Tap "Log Return" to record the first one.' });
      return;
    }

    listEl.innerHTML = pendingSyncBanner + this.returns.map((r, i) => `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(r.returnNumber)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(r.vendor)}</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number">${r.totalQty}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(r.returnDate || '')}</div>
          </div>
        </div>
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-return-action="edit" data-return-index="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-return-action="print" data-return-index="${i}">Print Note</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-return-action="delete" data-return-index="${i}">Delete</button>
        </div>
      </div>
    `).join('');

    listEl.querySelectorAll('[data-return-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const record = this.returns[Number(btn.dataset.returnIndex)];
        if (!record) return;
        if (btn.dataset.returnAction === 'edit') this.openEditSheet(record);
        else if (btn.dataset.returnAction === 'print') this.printNote(Number(btn.dataset.returnIndex));
        else this.deleteReturn(record);
      });
    });

    MApp.Select.enable(listEl, this.returns, this.SELECT);
  },

  async openNewReturnSheet() {
    const stale = MApp.Util.openGuard(this);
    this.editingReturnNumber = null;
    this.selection = { vendor: '' };
    this.lines = [{ name: '', size: '', unit: 'Pcs', qty: '', price: '', reason: '' }];

    const titleEl = document.querySelector('#sheet-log-return h2');
    if (titleEl) titleEl.textContent = 'Log Return';
    const saveBtn = document.getElementById('log-return-save-btn');
    if (saveBtn) saveBtn.textContent = 'Log Return';

    document.getElementById('log-return-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-log-return');

    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureRefData();
      if (stale()) return;
      document.getElementById('log-return-body').innerHTML = this._formHtml();
    } catch (err) {
      MApp.Toast.error('Could not load return reference data: ' + (err.message || ''));
      this.closeNewReturnSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  // The Goods Return Note desktop prints, from the same builder. A return
  // goes back to a vendor with paper attached, so the phone needed the
  // document and not a listing of the log.
  printNote(index) {
    const rec = (this.returns || [])[index];
    if (!rec) return;
    MApp.Print.bulk([rec], r => PrintTemplates.returnNote(r, MApp.Print.noteDeps()), {
      filename: `Goods_Return_Note_${rec.returnNumber || index + 1}`,
      title: 'Goods Return Note'
    });
  },

  closeNewReturnSheet() {
    MApp.Sheet.close('sheet-log-return');
  },

  // ── Edit (Phase 2) — getReturnData already groups by header (unlike
  // Dispatch/Production's flattened lists), so the tapped record already
  // carries its full `items` array; just adopt it as `this.lines`.
  async openEditSheet(record) {
    const stale = MApp.Util.openGuard(this);
    this.editingReturnNumber = record.returnNumber;
    this.selection = { vendor: record.vendor || '' };
    this.lines = (record.items || []).map(it => ({
      name: it.name, size: it.size || '', unit: it.unit || 'Pcs',
      qty: it.qty, price: it.price, reason: it.reason || ''
    }));
    if (this.lines.length === 0) this.lines.push({ name: '', size: '', unit: 'Pcs', qty: '', price: '', reason: '' });

    const titleEl = document.querySelector('#sheet-log-return h2');
    if (titleEl) titleEl.textContent = 'Edit Return';
    const saveBtn = document.getElementById('log-return-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save Changes';

    document.getElementById('log-return-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-log-return');
    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureRefData();
      if (stale()) return;
      document.getElementById('log-return-body').innerHTML = this._formHtml();

      const dateEl = document.getElementById('return-date');
      if (dateEl) dateEl.value = dateToInputValue(record.returnDateRaw, record.returnDate);
      const remarksEl = document.getElementById('return-remarks');
      if (remarksEl) remarksEl.value = record.remarks || '';
      if (record.vendor) {
        const vendorField = document.getElementById('return-vendor-field');
        if (vendorField) { vendorField.textContent = record.vendor; vendorField.classList.remove('mb-placeholder'); }
      }
    } catch (err) {
      MApp.Toast.error('Could not load this return: ' + (err.message || ''));
      this.closeNewReturnSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  async deleteReturn(record) {
    if (!MApp.Util.confirmDelete(record.returnNumber)) return;
    const res = await MApp.Util.mutateSimple('deleteReturn', [record.returnNumber], 'Return deleted.');
    if (res.success) this.load({ keep: true });
  },

  async _ensureRefData() {
    const [vendorsRes, itemsRes] = await Promise.all([
      MApp.Api.call('getVendorsData'),
      MApp.Api.call('getItemsData')
    ]);
    this.vendors = (vendorsRes && vendorsRes.success) ? (vendorsRes.data || []) : [];
    this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
  },

  _formHtml() {
    return `
      <div class="mb-field">
        <label for="return-date">Date</label>
        <input type="date" id="return-date" value="${MApp.Util.todayInputValue()}">
      </div>

      <div class="mb-field">
        <label>Vendor</label>
        <button type="button" class="mb-picker-field mb-placeholder" id="return-vendor-field" onclick="MApp.Returns.pickVendor()">Choose a vendor...</button>
      </div>

      <div class="mapp-section-label">Items</div>
      <div id="return-lines">${this._linesHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.Returns.addLine()">+ Add Item</button>

      <div class="mb-field">
        <label for="return-remarks">Remarks (optional)</label>
        <textarea id="return-remarks" rows="3"></textarea>
      </div>
    `;
  },

  async pickVendor() {
    const items = (this.vendors || []).map(v => ({ value: v.name, label: MApp.Util.formatNameCase(v.name) }));
    const picked = await MApp.Picker.open({ title: 'Choose a vendor', items, selectedValue: this.selection.vendor, allowCustom: true });
    if (!picked) return;
    this.selection.vendor = picked.value;
    const el = document.getElementById('return-vendor-field');
    if (el) { el.textContent = picked.label; el.classList.remove('mb-placeholder'); }
  },

  // ── Line items (Phase 2) ─────────────────────────────────────────────
  _linesHtml() {
    if (this.lines.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No items added yet.</div>';
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Item</label>
          <button type="button" class="mb-picker-field${line.name ? '' : ' mb-placeholder'}" onclick="MApp.Returns.pickLineItem(${i})">${line.name ? MApp.Util.escapeHtml(line.name) + (line.size ? ` (${MApp.Util.escapeHtml(line.size)})` : '') : 'Choose an item...'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity</label>
          <input type="number" inputmode="decimal" min="0" step="1" value="${line.qty || ''}" oninput="MApp.Returns.updateLine(${i}, 'qty', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Rate (per unit)</label>
          <input type="number" inputmode="decimal" min="0" step="0.01" value="${line.price || ''}" oninput="MApp.Returns.updateLine(${i}, 'price', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Reason</label>
          <input type="text" placeholder="e.g. Defective, Excess, Wrong item" value="${MApp.Util.escapeHtml(line.reason || '')}" oninput="MApp.Returns.updateLine(${i}, 'reason', this.value)">
        </div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.Returns.removeLine(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  addLine() {
    this.lines.push({ name: '', size: '', unit: 'Pcs', qty: '', price: '', reason: '' });
    const el = document.getElementById('return-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push({ name: '', size: '', unit: 'Pcs', qty: '', price: '', reason: '' });
    const el = document.getElementById('return-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  updateLine(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = (key === 'qty' || key === 'price') ? MApp.Util.toNumber(value) : value;
  },

  async pickLineItem(i) {
    if (!this.lines[i]) return;
    const items = (this.items || []).map(it => ({
      value: it.name + '||' + it.size, label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose an item', items, selectedValue: this.lines[i].name + '||' + this.lines[i].size
    });
    if (!picked || !this.lines[i]) return;

    const match = (this.items || []).find(it => (it.name + '||' + it.size) === picked.value);
    this.lines[i].name = match ? match.name : picked.label;
    this.lines[i].size = match ? match.size : '';
    this.lines[i].unit = match ? match.baseUnit : 'Pcs';

    const el = document.getElementById('return-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  // Note: source's own single-verb _apiCall handled both reads and
  // writes -- saveReturn is mutation=True server-side (registry.py),
  // so this call uses Api.mutateWithId, not .call, unlike source.
  async save() {
    if (!this.selection.vendor) {
      MApp.Toast.error('Choose a vendor first.');
      return;
    }
    const validLines = this.lines.filter(l => l.name && l.qty > 0);
    if (validLines.length === 0) {
      MApp.Toast.error('Add at least one item with a name and quantity greater than zero.');
      return;
    }
    if (validLines.some(l => !l.reason)) {
      MApp.Toast.error('Enter a reason for every item.');
      return;
    }

    const formData = {
      returnDate: document.getElementById('return-date')?.value || MApp.Util.todayInputValue(),
      vendor: this.selection.vendor,
      contact: '',
      remarks: (document.getElementById('return-remarks')?.value || '').trim(),
      items: JSON.stringify(validLines.map(l => ({
        name: l.name, size: l.size || '', narration: '', unit: l.unit || 'Pcs',
        qty: l.qty, price: l.price || 0, reason: l.reason
      })))
    };
    if (this.editingReturnNumber) formData.existingReturnNumber = this.editingReturnNumber;

    const isEdit = !!this.editingReturnNumber;
    const idleLabel = isEdit ? 'Save Changes' : 'Log Return';
    const mutationId = Api.newMutationId();

    MApp.Util.setSheetBusy('log-return-body', 'log-return-save-btn', true, 'Saving…');
    try {
      const res = await Api.mutateWithId('saveReturn', mutationId, formData);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not save this return.');
        MApp.Util.setSheetBusy('log-return-body', 'log-return-save-btn', false, null, idleLabel);
        return;
      }
      this._onReturnSaved(isEdit ? 'Return updated.' : `Return logged${res.data && res.data.returnNumber ? ' — ' + res.data.returnNumber : ''}.`);
    } catch (err) {
      if (err && err.isNetworkError) {
        // The fetch itself never reached the server -- queue under the
        // same mutationId. Vendor/item are matched by name (not an
        // opaque row ID), same low staleness risk as adjustStockManually.
        await OfflineCache.outbox.enqueue(mutationId, 'saveReturn', [formData]);
        MApp.Outbox.updateBadge();
        MApp.Outbox.requestSync();
        this._onReturnSaved('Saved — will sync when back online.');
        return;
      }
      // Reached the server but got a real HTTP-level failure -- not safe
      // to queue for blind retry.
      MApp.Toast.error(err.message || 'Could not save this return. Please try again.');
      MApp.Util.setSheetBusy('log-return-body', 'log-return-save-btn', false, null, idleLabel);
    }
  },

  // Create keeps the sheet open (reset to a blank line) for fast repeat
  // entry, same rationale as Production/Dispatch; an edit closes it.
  _onReturnSaved(message) {
    MApp.Toast.success(message);
    if (this.editingReturnNumber) {
      this.editingReturnNumber = null;
      this.closeNewReturnSheet();
      const saveBtn = document.getElementById('log-return-save-btn');
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Log Return'; }
    } else {
      this.selection = { vendor: '' };
      this.lines = [{ name: '', size: '', unit: 'Pcs', qty: '', price: '', reason: '' }];
      document.getElementById('log-return-body').innerHTML = this._formHtml();
      const saveBtn = document.getElementById('log-return-save-btn');
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Log Return'; }
    }
    this.load({ keep: true });
  }
};
// ================================================================
// PURCHASE HINTS — a line's narration and rate, from what has been
// bought before. Used by the New PO and Bill forms below.
//
// Desktop's PO and Bill forms suggest a line's narration and fill its rate
// as the item is entered (po.js#refreshNarrationList / #autoFillRate,
// bill.js#getLatestRate). The phone's had neither: a PO raised here went
// out with no narration and a rate typed from memory, and editing one here
// saved every line's narration as blank.
//
// Desktop's rules, in desktop's order, over the same three sources --
// Items Master, the PO list and the Bill Ledger -- so one line gets one
// suggestion whichever shell it is entered on. mobile_purchase_hints
// .test.js runs desktop's own functions on the same records and requires
// the answers to agree.
//
// A suggestion only ever fills an EMPTY field, or one it filled itself.
// Whatever the operator typed stays typed.
// ================================================================
MApp.PurchaseHints = {
  // The PO list and Bill Ledger, for a form about to open. Best-effort:
  // with no signal the form still opens, with nothing to suggest.
  //
  // Held for a few minutes, because the Bill Ledger is the biggest read
  // the phone makes and a run of bills entered one after another would
  // otherwise fetch it for every one. A save drops it (invalidate), so the
  // next form suggests from what was just entered. A failed read is not
  // held -- the next form asks again.
  HOLD_MS: 5 * 60 * 1000,
  _held: null,

  load() {
    const now = Date.now();
    if (this._held && now - this._held.at < this.HOLD_MS) return this._held.promise;
    const list = r => (r && r.success && Array.isArray(r.data) ? r.data : null);
    const held = { at: now };
    held.promise = Promise.all([
      MApp.Api.call('getPOData').catch(() => null),
      MApp.Api.call('getBillData').catch(() => null)
    ]).then(([pos, bills]) => {
      if (!list(pos) || !list(bills)) {
        if (this._held === held) this._held = null;
      }
      return { pos: list(pos) || [], bills: list(bills) || [] };
    });
    this._held = held;
    return held.promise;
  },

  invalidate() {
    this._held = null;
  },

  _k(v) {
    return String(v == null ? '' : v).trim().toLowerCase();
  },

  // po.js#refreshNarrationList: the narrations this item + size has been
  // bought under -- this vendor's first, any vendor's if it has none --
  // then the Items Master's own. Item identity is name + size; narration
  // only describes it, and can differ by vendor.
  narrations({ pos, bills, items }, { name, size, vendor }) {
    const k = v => this._k(v);
    const nameKey = k(name);
    const sizeKey = k(size);
    const vendorKey = k(vendor);
    if (!nameKey) return [];

    const collect = requireVendor => {
      const found = new Set();
      const scan = records => (records || []).forEach(rec => {
        if (requireVendor && k(rec.vendor) !== vendorKey) return;
        (rec.items || []).forEach(it => {
          if (k(it.name) === nameKey && k(it.size) === sizeKey && it.narration) found.add(it.narration);
        });
      });
      scan(pos);
      scan(bills);
      return found;
    };

    let found = vendorKey ? collect(true) : new Set();
    if (found.size === 0) found = collect(false);
    if (found.size === 0) {
      const master = (items || []).find(i => k(i.name) === nameKey && k(i.size) === sizeKey);
      if (master && master.narration) found.add(master.narration);
    }
    return [...found];
  },

  // bill.js#getLatestRate, less its first step -- the linked PO's own
  // line -- which the Bill form takes from its PO match instead. The
  // vendor's rate in Items Master; else the latest PO, then bill, for this
  // item + size (+ vendor, when there is one), an exact narration first.
  // Says where the rate came from as well, so the form can.
  //
  // Per the item's Base Unit, the unit every line here is in: a vendor's
  // rate is held per the item's Purchase Unit and a PO or bill line's in
  // its own unit, so each comes as its ratePerBaseUnit -- Rs 100 a Gross
  // fills a line of pieces at Rs 0.6944, not at Rs 100 a piece.
  latestRate({ pos, bills, items }, { name, size, narration, vendor }) {
    const k = v => this._k(v);
    const perBase = (converted, asQuoted) => {
      const n = converted !== undefined && converted !== null ? Number(converted) : Number(asQuoted);
      return Math.round(n * 10000) / 10000;
    };
    const nameKey = k(name);
    const sizeKey = k(size);
    const narrationKey = k(narration);
    const vendorKey = k(vendor);
    if (!nameKey) return null;

    const master = (items || []).find(i => k(i.name) === nameKey && k(i.size) === sizeKey);
    if (master && vendorKey) {
      const v = (master.vendors || []).find(x => k(x.vendor) === vendorKey);
      if (v) return { rate: perBase(v.ratePerBaseUnit, v.rate), source: 'this vendor\'s rate in Items Master' };
    }

    const find = (records, exactNarration, describe) => {
      for (const rec of records || []) {
        if (vendorKey && k(rec.vendor) !== vendorKey) continue;
        const line = (rec.items || []).find(i =>
          k(i.name) === nameKey && k(i.size) === sizeKey &&
          (!exactNarration || k(i.narration) === narrationKey));
        if (line) return { rate: perBase(line.ratePerBaseUnit, line.price), source: describe(rec) };
      }
      return null;
    };
    const fromPo = rec => `PO ${rec.poNumber}${rec.poDate ? ` (${rec.poDate})` : ''}`;
    const fromBill = rec => `bill ${rec.billNumber}${rec.billDate ? ` (${rec.billDate})` : ''}`;

    return find(pos, true, fromPo) || find(bills, true, fromBill)
      || find(pos, false, fromPo) || find(bills, false, fromBill);
  },

  // A line's Narration field. Free text, always; beneath it, as chips, the
  // narrations this item has been bought under when there is a choice to
  // make. `ns` is the owning form's global ('MApp.PO' / 'MApp.Bill'), and
  // a chip names its narration by position rather than carrying the text
  // inside an onclick attribute.
  fieldHtml(ns, prefix, i, line) {
    const esc = v => MApp.Util.escapeHtml(v);
    return `
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label for="${prefix}-narration-${i}">Narration</label>
          <input type="text" id="${prefix}-narration-${i}" maxlength="200" autocomplete="off"
                 value="${esc(line.narration || '')}" placeholder="${line.name ? 'Describe this item (optional)' : 'Choose an item first'}"
                 oninput="${ns}.updateNarration(${i}, this.value)">
          <div id="${prefix}-narration-chips-${i}">${this.chipsHtml(ns, i, line)}</div>
        </div>`;
  },

  chipsHtml(ns, i, line) {
    const others = (line.narrationOptions || [])
      .map((n, idx) => ({ n, idx }))
      .filter(o => o.n !== line.narration);
    if (!others.length) return '';
    return `<div class="mb-filter-chip-row" style="margin:var(--mb-sp-1) 0 0;">${others.map(o =>
      `<button type="button" class="mb-filter-chip" onclick="${ns}.pickNarration(${i}, ${o.idx})">${MApp.Util.escapeHtml(o.n)}</button>`
    ).join('')}</div>`;
  },

  // The line under a rate field: where a filled-in rate came from, or --
  // once the operator has typed their own -- what it was last time.
  rateNote(line) {
    const hint = line.rateHint;
    if (!hint) return '';
    const rate = MApp.Util.formatCurrency(hint.rate);
    if (line.priceAuto) return `Filled from ${hint.source}. Type a rate to change it.`;
    if (MApp.Util.toNumber(line.price) !== MApp.Util.toNumber(hint.rate)) return `Last rate ${rate}, from ${hint.source}.`;
    return '';
  }
};
// ================================================================
// PO LEDGER — getPOData already returns po.status and per-line
// receivedQty/pendingQty (see module_po.js#_attachPoStatus), so the list
// is a straight read + status-chip + pending-line surface, no new server
// work needed. Print reuses the SAME #print-po-container markup from
// print.html the desktop PO Ledger populates (see po.js's own
// populatePrintData) -- always includes rates/totals (no toggle, unlike
// desktop's printWithRates/printWithTotal checkboxes) to keep the first
// mobile pass simple.
//
// "New PO" (openNewSheet/save) is the one write action here, calling the
// SAME savePO used by desktop, unchanged. Like MApp.Returns, it logs
// exactly one item per PO instead of desktop's multi-line form -- fast
// field entry; a PO with several distinct items should still be raised
// on desktop. Editing/deleting an existing PO is intentionally NOT built
// here, matching every other mobile write flow (Production/Dispatch/
// Returns): mobile only ever creates new records.
// ================================================================
MApp.PO = {
  // deletePOsBulk takes PO numbers, as deletePO does for one.
  SELECT: {
    key: 'po', noun: 'purchase order', plural: 'purchase orders',
    method: 'deletePOsBulk',
    payload: rows => [rows.map(r => r.poNumber)],
    onDone: () => MApp.PO.openLedgerSheet(),

    // Desktop's Print Selected / Download PDFs: the POs picked out of the
    // list, printed as one job or saved and shared as one file per PO.
    documents: {
      label: 'Print / Share',
      run: rows => MApp.PO.printMany(rows)
    }
  },

  // Narration and item names were not searchable before, so a PO could only
  // be found by its number or vendor -- never by what was ordered.
  SEARCH: {
    fields: [
      { key: 'poNumber', weight: 10, label: 'PO' },
      { key: 'vendor', weight: 7, label: 'Vendor' },
      { key: 'status', weight: 4, label: 'Status' },
      { key: 'items', weight: 5, label: 'Item', get: p => (p.items || []).map(i => i && i.name) },
      { key: 'date', weight: 2, label: 'Date', get: p => MApp.Util.formatDateDisplay(p.dateRaw) }
    ]
  },

  pos: [],
  filtered: [],
  statusFilter: 'all',
  searchTerm: '',
  vendors: [],
  items: [],
  // Phase 2: header-only fields stay in `selection`; line items (item +
  // qty + price, one-or-more) move to `lines` -- savePO already accepts
  // form_data.items as an array server-side (and getPOData already
  // returns one row per PO header with a nested `items` array, per
  // po.items used by render()/print() above), mobile was just choosing
  // to always send a length-1 one.
  selection: { vendor: '', contact: '' },
  lines: [],
  editingPoNumber: null,

  // Opened again while it is open -- a PO saved, deleted or bulk-deleted
  // from it -- this is a refresh in place (MApp.Util.keepScroll): the
  // search, the status filter, the pages and the scroll all stay.
  async openLedgerSheet() {
    const keep = MApp.Sheet.isOpen('sheet-po-ledger');
    const listEl = document.getElementById('po-ledger-list');
    // Its own counter: openGuard(this) belongs to the PO form.
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const searchInput = document.getElementById('po-ledger-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('po');
      MApp.SearchBox.attach('po-ledger-search', term => this.onSearch(term));
      this.statusFilter = 'all';
      this._updateFilterChips();
      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Sheet.open('sheet-po-ledger');
    }

    try {
      const res = await MApp.Api.call('getPOData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.openLedgerSheet(), keep);
        return;
      }
      this.pos = res.data || [];
      this._pendingSyncCount = await OfflineCache.outbox.countPendingForMethod('savePO');
      if (stale()) return;
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.openLedgerSheet(), keep);
    }
  },

  closeLedgerSheet() {
    MApp.Sheet.close('sheet-po-ledger');
  },

  onSearch(term) {
    MApp.Paging.reset('po');
    this.searchTerm = String(term || '').trim().toLowerCase();
    this._applyFilters();
  },

  filterByStatus(status) {
    this.statusFilter = status;
    this._updateFilterChips();
    this._applyFilters();
  },

  _updateFilterChips() {
    document.querySelectorAll('#po-ledger-status-bar .mb-filter-chip').forEach(chip => {
      chip.classList.toggle('active', chip.dataset.status === this.statusFilter);
    });
  },

  _applyFilters() {
    const base = this.statusFilter === 'all'
      ? this.pos
      : this.pos.filter(po => po.status === this.statusFilter);
    this.filtered = MApp.Search.run(MApp.Search.index(base, this.SEARCH), this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('po-ledger-list');
    if (!listEl) return;

    const pendingSyncBanner = this._pendingSyncCount > 0
      ? MApp.Util.pendingSyncBannerHtml(this._pendingSyncCount, 'PO', 'POs')
      : '';

    if (this.filtered.length === 0) {
      listEl.innerHTML = pendingSyncBanner;
      const empty = document.createElement('div');
      listEl.appendChild(empty);
      MApp.Util.renderEmpty(empty, {
        title: 'No purchase orders found',
        body: this.pos.length === 0 ? 'No POs recorded yet.' : 'Try a different search or filter.'
      });
      return;
    }

    const page = MApp.Paging.take('po', this.filtered, () => this.render());
    MApp.SearchBox.setCount('po-ledger-search', page.shown, page.total, page.meta);
    listEl.innerHTML = pendingSyncBanner + page.rows.map(po => {
      const idx = this.pos.indexOf(po);
      const pendingLines = (po.items || [])
        .filter(item => (item.pendingQty || 0) > 0.0001)
        .map(item => `${this._lineLabel(po, item)}: ${MApp.Util.formatQty(item.pendingQty)} ${MApp.Util.escapeHtml(item.unit || '')} pending`)
        .join('<br>');
      // Completed or cancelled by hand: what never came, and who said so.
      const verb = po.closedAs === PO_STATUS.CANCELLED ? 'cancelled' : 'short';
      const shortLines = (po.items || [])
        .filter(item => (item.shortQty || 0) > 0.0001)
        .map(item => `${this._lineLabel(po, item)}: ${MApp.Util.formatQty(item.shortQty)} ${MApp.Util.escapeHtml(item.unit || '')} ${verb}`)
        .join('<br>');

      return `
      <div class="mb-card">
        <div class="mb-card-row" style="justify-content:space-between;align-items:flex-start;">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(po.poNumber)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(po.vendor || '')} · ${MApp.Util.escapeHtml(po.poDate || '')}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            ${this._statusHtml(po, idx)}
            <button type="button" class="mapp-topbar-btn" aria-label="Document actions for PO ${MApp.Util.escapeHtml(po.poNumber)}" onclick="MApp.PO.documentActions(${idx})">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 14h12v8H6z"/></svg>
            </button>
          </div>
        </div>
        <div class="mb-card-sub" style="margin-top:4px;">Qty: ${this._qtyText(po)} · Total: ${MApp.Util.formatCurrency(po.grandTotal)}</div>
        ${pendingLines ? `<div class="mb-card-sub" style="margin-top:4px;color:var(--mb-enamel-amber-ink);">${pendingLines}</div>` : ''}
        ${shortLines ? `<div class="mb-card-sub" style="margin-top:4px;">${shortLines}</div>` : ''}
        ${this._closedHtml(po)}
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-po-action="edit" data-po-index="${idx}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-po-action="delete" data-po-index="${idx}">Delete</button>
        </div>
      </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('button[data-po-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const po = this.pos[Number(btn.dataset.poIndex)];
        if (!po) return;
        if (btn.dataset.poAction === 'edit') this.openEditSheet(po);
        else this.deletePo(po);
      });
    });

    // The dropdown only asks: it goes straight back to what the PO is, and
    // the list redraws once the server has saved a change.
    listEl.querySelectorAll('select[data-po-action="status"]').forEach(sel => {
      sel.addEventListener('change', () => {
        const choice = sel.value;
        const shown = sel.dataset.shown;
        sel.value = shown;
        const po = this.pos[Number(sel.dataset.poIndex)];
        // Long-press selection: a tap means "toggle this PO", never a status.
        if (!po || choice === shown || MApp.Select.isActive(this.SELECT.key)) return;
        this.setStatus(po, choice);
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // A line's item as the card names it: name and size -- one PO often
  // orders RIM---BLACK in two sizes -- and the narration when the PO orders
  // the same item and size on another line too (desktop's
  // App.PO.distinguishingNarration).
  _lineLabel(po, item) {
    const e = MApp.Util.escapeHtml;
    const part = v => String(v == null ? '' : v).trim().toLowerCase();
    const twins = (po.items || []).filter(i => part(i.name) === part(item.name) && part(i.size) === part(item.size));
    const narration = twins.length > 1 ? String(item.narration || '').trim() : '';
    return `${e(item.name)}${item.size ? ` [${e(item.size)}]` : ''}${narration ? ` “${e(narration)}”` : ''}`;
  },

  // "2000" -- or, for a PO ordering in more than one unit, a total per
  // unit: 1000 Pair and 1000 Set are not "2000".
  _qtyText(po) {
    const sums = new Map();
    (po.items || []).forEach(i => {
      const unit = String(i.unit || 'Pcs').trim();
      const entry = sums.get(unit.toLowerCase()) || { unit, qty: 0 };
      entry.qty += MApp.Util.toNumber(i.qty);
      sums.set(unit.toLowerCase(), entry);
    });
    if (sums.size <= 1) return MApp.Util.formatQty(po.totalQty);
    return [...sums.values()]
      .map(s => `${MApp.Util.formatQty(s.qty)} ${MApp.Util.escapeHtml(s.unit)}`)
      .join(' + ');
  },

  // The card's status: a dropdown when there is something a person may set
  // (poStatusChoices, shared with desktop), otherwise the plain chip.
  _statusHtml(po, idx) {
    const e = MApp.Util.escapeHtml;
    const status = po.status || PO_STATUS.ISSUED;
    const chip = MApp.Util.statusChipClass(status);
    const choices = poStatusChoices(po);
    if (!choices.length) return `<span class="mb-chip ${chip}">${e(status)}</span>`;
    const options = [{ value: status, label: status }, ...choices]
      .map((c, i) => `<option value="${e(c.value)}"${i === 0 ? ' selected' : ''}>${e(c.label)}</option>`)
      .join('');
    return `<select class="mb-chip mb-chip-select ${chip}" data-po-action="status" data-po-index="${idx}" data-shown="${e(status)}" aria-label="Status for PO ${e(po.poNumber)}">${options}</select>`;
  },

  _closedHtml(po) {
    if (!po.closedAs) return '';
    const e = MApp.Util.escapeHtml;
    const verb = po.closedAs === PO_STATUS.CANCELLED ? 'Cancelled' : 'Marked complete';
    const by = po.closedBy ? ` by ${e(po.closedBy)}` : '';
    const at = po.closedAt ? `, ${e(po.closedAt)}` : '';
    const note = po.closeNote ? ` — “${e(po.closeNote)}”` : '';
    return `<div class="mb-card-sub" style="margin-top:4px;font-style:italic;">${verb}${by}${at}${note}</div>`;
  },

  // Desktop's Status dropdown (App.PO.onStatusSelect), as native dialogs:
  // Completed or Cancelled names what stops being pending and takes an
  // optional reason in the same prompt; Reopen asks to confirm. The
  // server's own message is the toast.
  async setStatus(po, choice) {
    let res;
    if (choice === 'reopen') {
      if (!window.confirm(`Reopen PO ${po.poNumber}? It goes back to ${po.statusFromBills || PO_STATUS.ISSUED}, and whatever it is still owed counts as pending again.`)) return;
      res = await MApp.Util.mutateSimple('reopenPO', [po.poNumber], null);
    } else {
      const left = (po.items || [])
        .filter(item => (item.pendingQty || 0) > 0.0001)
        .map(item => `${item.name}${item.size ? ` [${item.size}]` : ''}: ${MApp.Util.formatQty(item.pendingQty)} ${item.unit || ''}`)
        .join('\n');
      const ask = choice === PO_STATUS.CANCELLED ? `Cancel PO ${po.poNumber}?` : `Mark PO ${po.poNumber} complete?`;
      const note = window.prompt(`${ask}\n\nNo longer pending:\n${left}\n\nReason (optional):`, '');
      if (note === null) return;
      res = await MApp.Util.mutateSimple('closePO', [po.poNumber, choice, note.trim()], null);
    }
    if (!res || !res.success) return;
    MApp.Toast.success(res.message || 'PO status updated.');
    this._refreshLedger();
  },

  // Desktop's name for a PO, for its Print title and Download filename
  // alike: "PO_1204_Mahadev".
  _printTitle(po) {
    return MApp.Print.docName({ type: 'PO', key: po.poNumber, party: po.vendor });
  },

  // Several POs: Print is one job, Download and Share one file per PO,
  // each under the name that PO gets on its own. The Rates and Total
  // switches are the same remembered ones the single PO uses, and hold for
  // every PO in the stack.
  printMany(pos) {
    const list = (pos || []).filter(Boolean);
    if (list.length === 0) {
      MApp.Toast.error('No purchase orders to print.');
      return;
    }
    return MApp.Print.bulk(list, po => {
      this._populatePrintData(po);
      return MApp.Print.liftPage('print-po-container');
    }, {
      // Desktop titles its Print Selected job this way.
      filename: list.length === 1 ? this._printTitle(list[0]) : 'Purchase_Orders_Selected',
      title: `Purchase Orders (${list.length})`,
      // The PO template draws its own cells (print-cells-own on its
      // container), so the bulk container has to say the same.
      cellsOwn: true,
      toggles: this._printToggles(),
      separate: {
        count: list.length,
        noun: 'PO',
        zipName: MApp.Print.bulkZipName('PO'),
        documents: () => list
          .map(po => {
            this._populatePrintData(po);
            return MApp.Print.capturePdfDocument('print-po-container', this._printTitle(po), false);
          })
          .filter(Boolean)
      }
    });
  },

  // Print, Download and Share over one populated container, so all three
  // describe the same document.
  // Desktop's two Print Options checkboxes, which this shell had no
  // equivalent of: a PO sent to a vendor for a quote should not carry the
  // rates you already agreed, and a PO printed for the gate needs neither
  // rates nor a total. Both are remembered, because whoever prints POs
  // without rates prints every PO without rates.
  PREF_RATES: 'po.print.includeRates',
  PREF_TOTAL: 'po.print.includeTotal',

  _printOptions() {
    return {
      includeRates: MApp.Prefs.get(this.PREF_RATES, true),
      includeTotal: MApp.Prefs.get(this.PREF_TOTAL, true)
    };
  },

  documentActions(index) {
    const po = this.pos[index];
    if (!po) return;
    MApp.Print.chooseAction({
      containerId: 'print-po-container',
      filename: this._printTitle(po),
      title: `PO ${po.poNumber}`,
      toggles: this._printToggles(),
      populate: () => this._populatePrintData(po)
    });
  },

  _printToggles() {
    return [
      {
        on: () => MApp.Prefs.get(this.PREF_RATES, true),
        flip: () => MApp.Prefs.toggle(this.PREF_RATES, true),
        onLabel: 'Rates: shown', offLabel: 'Rates: hidden'
      },
      {
        // A total with no rates to add up is a number from nowhere, so
        // hiding the rates hides the total with them -- which is what
        // the shared builder does too.
        on: () => MApp.Prefs.get(this.PREF_RATES, true)
          && MApp.Prefs.get(this.PREF_TOTAL, true),
        flip: () => MApp.Prefs.toggle(this.PREF_TOTAL, true),
        onLabel: 'Total: shown', offLabel: 'Total: hidden'
      }
    ];
  },

  // Mirrors desktop po.js's populatePrintData() -- same #print-po-container
  // field IDs (shared markup from print.html) -- but always includes
  // rates/totals, no printWithRates/printWithTotal checkboxes like desktop has.
  // One builder for both shells (print-templates.js). The phone's own
  // copy printed the vendor raw where desktop title-cases it, and had
  // drifted on the rate/total columns.
  _populatePrintData(po) {
    PrintTemplates.poDocument(po, MApp.Print.templateDeps(), this._printOptions());
  },

  // ── New PO sheet ─────────────────────────────────────────────────────
  async openNewSheet() {
    const stale = MApp.Util.openGuard(this);
    this.editingPoNumber = null;
    this.selection = { vendor: '', contact: '' };
    this.lines = [this._blankLine()];

    const titleEl = document.querySelector('#sheet-new-po h2');
    if (titleEl) titleEl.textContent = 'New PO';
    const saveBtn = document.getElementById('new-po-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save PO';

    document.getElementById('new-po-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-new-po');

    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureNewPoRefData();
      if (stale()) return;
      document.getElementById('new-po-body').innerHTML = this._newPoFormHtml();
    } catch (err) {
      MApp.Toast.error('Could not load PO reference data: ' + (err.message || ''));
      this.closeNewSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  closeNewSheet() {
    MApp.Sheet.close('sheet-new-po');
  },

  // ── Edit (Phase 2) — getPOData already groups by header (same shape as
  // Returns), so the tapped record already carries its full `items` array;
  // just adopt it as `this.lines`. PO number itself is left unchanged
  // (existingPoNumber only) -- renaming a PO number is a desktop task.
  async openEditSheet(po) {
    const stale = MApp.Util.openGuard(this);
    this.editingPoNumber = po.poNumber;
    this.selection = { vendor: po.vendor || '', contact: po.contact || '' };
    // Narration carried across: without it, saving an edit from the phone
    // sent every line's narration as blank and wiped them on the server.
    this.lines = (po.items || []).map(it => ({
      ...this._blankLine(),
      name: it.name, size: it.size || '', unit: it.unit || 'Pcs', qty: it.qty, price: it.price,
      narration: it.narration || ''
    }));
    if (this.lines.length === 0) this.lines.push(this._blankLine());

    const titleEl = document.querySelector('#sheet-new-po h2');
    if (titleEl) titleEl.textContent = 'Edit PO';
    const saveBtn = document.getElementById('new-po-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save Changes';

    document.getElementById('new-po-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-new-po');
    if (saveBtn) saveBtn.disabled = true;

    try {
      await this._ensureNewPoRefData();
      if (stale()) return;
      // The saved PO's own narrations and rates are left exactly as they
      // are; only the choices and the last-rate notes are worked out.
      this.lines.forEach(line => this._applyHints(line, { fill: false }));
      document.getElementById('new-po-body').innerHTML = this._newPoFormHtml();

      const setValue = (id, val) => { const el = document.getElementById(id); if (el) el.value = val || ''; };
      setValue('new-po-date', dateToInputValue(po.poDateRaw, po.poDate));
      setValue('new-po-contact', po.contact);
      setValue('new-po-remarks', po.poRemarks);
      if (po.vendor) {
        const vendorField = document.getElementById('new-po-vendor-field');
        if (vendorField) { vendorField.textContent = po.vendor; vendorField.classList.remove('mb-placeholder'); }
      }
    } catch (err) {
      MApp.Toast.error('Could not load this PO: ' + (err.message || ''));
      this.closeNewSheet();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  async deletePo(po) {
    if (!MApp.Util.confirmDelete(po.poNumber)) return;
    const res = await MApp.Util.mutateSimple('deletePO', [po.poNumber], 'PO deleted.');
    if (res.success) this._refreshLedger();
  },

  async _ensureNewPoRefData() {
    const [vendorsRes, itemsRes, history] = await Promise.all([
      MApp.Api.call('getVendorsData'),
      MApp.Api.call('getItemsData'),
      MApp.PurchaseHints.load()
    ]);
    this.vendors = (vendorsRes && vendorsRes.success) ? (vendorsRes.data || []) : [];
    this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
    this.history = history;
  },

  history: { pos: [], bills: [] },

  // A line: the item, and whether its narration and rate were filled in by
  // a suggestion (and so may be re-suggested) or typed by the operator
  // (and so are never touched again).
  _blankLine() {
    return {
      name: '', size: '', unit: 'Pcs', qty: '', price: '', narration: '',
      narrationOptions: [], narrationAuto: false, priceAuto: false, rateHint: null
    };
  },

  _hintData() {
    return { pos: this.history.pos, bills: this.history.bills, items: this.items };
  },

  // po.js's order on an item change: the narration list (filled outright
  // when it holds exactly one), then the rate for that narration.
  // `fill: false` works out the choices and notes only -- for a saved PO
  // opened to edit, whose values are the operator's.
  _applyHints(line, { fill = true } = {}) {
    line.narrationOptions = MApp.PurchaseHints.narrations(this._hintData(), {
      name: line.name, size: line.size, vendor: this.selection.vendor
    });
    if (fill && (!line.narration || line.narrationAuto)) {
      const only = line.narrationOptions.length === 1 ? line.narrationOptions[0] : '';
      line.narration = only;
      line.narrationAuto = !!only;
    }
    this._applyRate(line, { fill });
  },

  _applyRate(line, { fill = true } = {}) {
    const hit = MApp.PurchaseHints.latestRate(this._hintData(), {
      name: line.name, size: line.size, narration: line.narration, vendor: this.selection.vendor
    });
    line.rateHint = hit && hit.rate > 0 ? hit : null;
    if (!fill) return;
    const typed = line.price !== '' && line.price != null && !line.priceAuto;
    if (typed) return;
    if (line.rateHint) {
      line.price = line.rateHint.rate;
      line.priceAuto = true;
    } else if (line.priceAuto) {
      // Filled for an item or vendor the line no longer has, and nothing
      // on record for the new one: a stale rate is worse than none.
      line.price = '';
      line.priceAuto = false;
    }
  },

  _newPoFormHtml() {
    return `
      <div class="mb-field">
        <label for="new-po-date">Date</label>
        <input type="date" id="new-po-date" value="${MApp.Util.todayInputValue()}">
      </div>

      <div class="mb-field">
        <label>Vendor</label>
        <button type="button" class="mb-picker-field mb-placeholder" id="new-po-vendor-field" onclick="MApp.PO.pickVendor()">Choose a vendor...</button>
      </div>

      <div class="mb-field">
        <label for="new-po-contact">Contact / dispatch address (optional)</label>
        <input type="text" id="new-po-contact" maxlength="100">
      </div>

      <div class="mapp-section-label">Items</div>
      <div id="new-po-lines">${this._linesHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.PO.addLine()">+ Add Item</button>

      <div class="mb-field">
        <label for="new-po-remarks">Remarks (optional)</label>
        <textarea id="new-po-remarks" rows="3" placeholder="Shown in the printed PO document..."></textarea>
      </div>
    `;
  },

  async pickVendor() {
    const items = (this.vendors || []).map(v => ({ value: v.name, label: MApp.Util.formatNameCase(v.name) }));
    const picked = await MApp.Picker.open({ title: 'Choose a vendor', items, selectedValue: this.selection.vendor, allowCustom: true });
    if (!picked) return;
    this.selection.vendor = picked.value;
    const el = document.getElementById('new-po-vendor-field');
    if (el) { el.textContent = picked.label; el.classList.remove('mb-placeholder'); }

    // Mirrors desktop's App.Utils.updateVendorContact -- auto-fill the
    // contact field from this vendor's last known contact, if any.
    const match = (this.vendors || []).find(v => v.name === picked.value);
    if (match && match.contact) {
      this.selection.contact = match.contact;
      const contactInput = document.getElementById('new-po-contact');
      if (contactInput) contactInput.value = match.contact;
    }

    // Narrations and rates are this vendor's first -- desktop re-fills
    // every line's rate on a vendor change, too.
    this.lines.forEach(line => { if (line.name) this._applyHints(line); });
    this._renderLines();
  },

  // ── Line items (Phase 2) ─────────────────────────────────────────────
  _linesHtml() {
    if (this.lines.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No items added yet.</div>';
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Item</label>
          <button type="button" class="mb-picker-field${line.name ? '' : ' mb-placeholder'}" onclick="MApp.PO.pickLineItem(${i})">${line.name ? MApp.Util.escapeHtml(line.name) + (line.size ? ` (${MApp.Util.escapeHtml(line.size)})` : '') : 'Choose an item...'}</button>
        </div>
        ${MApp.PurchaseHints.fieldHtml('MApp.PO', 'new-po-line', i, line)}
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity</label>
          <input type="number" inputmode="decimal" min="0" step="1" value="${line.qty || ''}" oninput="MApp.PO.updateLine(${i}, 'qty', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label for="new-po-line-price-${i}">Rate (per unit)</label>
          <input type="number" id="new-po-line-price-${i}" inputmode="decimal" min="0" step="0.01" value="${line.price === '' || line.price == null ? '' : line.price}" oninput="MApp.PO.updatePrice(${i}, this.value)">
          <div class="mb-text-sm mb-text-steel" id="new-po-line-rate-note-${i}" style="margin-top:var(--mb-sp-1);">${MApp.Util.escapeHtml(MApp.PurchaseHints.rateNote(line))}</div>
        </div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.PO.removeLine(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  _renderLines() {
    const el = document.getElementById('new-po-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  // Repaints what a suggestion can change on one line -- its rate, the
  // note under it, its narration chips -- without re-rendering the list,
  // which would take the keyboard away from whatever is being typed.
  _refreshLine(i) {
    const line = this.lines[i];
    if (!line) return;
    const price = document.getElementById(`new-po-line-price-${i}`);
    if (price && document.activeElement !== price) price.value = line.price === '' || line.price == null ? '' : line.price;
    const note = document.getElementById(`new-po-line-rate-note-${i}`);
    if (note) note.textContent = MApp.PurchaseHints.rateNote(line);
    const chips = document.getElementById(`new-po-line-narration-chips-${i}`);
    if (chips) chips.innerHTML = MApp.PurchaseHints.chipsHtml('MApp.PO', i, line);
  },

  addLine() {
    this.lines.push(this._blankLine());
    this._renderLines();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push(this._blankLine());
    this._renderLines();
  },

  updateLine(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = MApp.Util.toNumber(value);
  },

  // A typed rate is the operator's, and no suggestion replaces it. Clearing
  // the field hands it back to the suggestions.
  updatePrice(i, value) {
    const line = this.lines[i];
    if (!line) return;
    line.price = String(value).trim() === '' ? '' : MApp.Util.toNumber(value);
    line.priceAuto = false;
    this._refreshLine(i);
  },

  // Typed narration is kept as typed. The rate follows it, because the
  // rate lookup prefers a line bought under this exact narration.
  updateNarration(i, value) {
    const line = this.lines[i];
    if (!line) return;
    line.narration = value;
    line.narrationAuto = false;
    this._applyRate(line);
    this._refreshLine(i);
  },

  pickNarration(i, idx) {
    const line = this.lines[i];
    if (!line || !line.narrationOptions || line.narrationOptions[idx] == null) return;
    line.narration = line.narrationOptions[idx];
    line.narrationAuto = false;
    this._applyRate(line);
    this._renderLines();
  },

  async pickLineItem(i) {
    if (!this.lines[i]) return;
    const items = (this.items || []).map(it => ({
      value: it.name + '||' + it.size, label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose an item', items, selectedValue: this.lines[i].name + '||' + this.lines[i].size
    });
    if (!picked || !this.lines[i]) return;

    const match = (this.items || []).find(it => (it.name + '||' + it.size) === picked.value);
    this.lines[i].name = match ? match.name : picked.label;
    this.lines[i].size = match ? match.size : '';
    this.lines[i].unit = match ? match.baseUnit : 'Pcs';
    this._applyHints(this.lines[i]);

    this._renderLines();
  },

  // Note: source's own single-verb _apiCall handled both reads and
  // writes -- savePO is mutation=True server-side (registry.py), so
  // this call uses Api.mutateWithId, not .call, unlike source.
  async save() {
    if (!this.selection.vendor) {
      MApp.Toast.error('Choose a vendor first.');
      return;
    }
    const validLines = this.lines.filter(l => l.name && l.qty > 0);
    if (validLines.length === 0) {
      MApp.Toast.error('Add at least one item with a name and quantity greater than zero.');
      return;
    }

    const formData = {
      poDate: document.getElementById('new-po-date')?.value || MApp.Util.todayInputValue(),
      vendor: this.selection.vendor,
      contact: (document.getElementById('new-po-contact')?.value || '').trim(),
      poRemarks: (document.getElementById('new-po-remarks')?.value || '').trim(),
      items: JSON.stringify(validLines.map(l => ({
        name: l.name, size: l.size || '', narration: String(l.narration || '').trim(), unit: l.unit || 'Pcs',
        qty: l.qty, price: l.price || 0
      })))
    };
    if (this.editingPoNumber) formData.existingPoNumber = this.editingPoNumber;

    const isEdit = !!this.editingPoNumber;
    const idleLabel = isEdit ? 'Save Changes' : 'Save PO';
    const mutationId = Api.newMutationId();

    MApp.Util.setSheetBusy('new-po-body', 'new-po-save-btn', true, 'Saving…');
    try {
      const res = await Api.mutateWithId('savePO', mutationId, formData);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not save this PO.');
        MApp.Util.setSheetBusy('new-po-body', 'new-po-save-btn', false, null, idleLabel);
        return;
      }
      this._onPoSaved(isEdit ? 'PO updated.' : `PO saved${res.data && res.data.poNumber ? ' — ' + res.data.poNumber : ''}.`, idleLabel);
    } catch (err) {
      if (err && err.isNetworkError) {
        // The fetch itself never reached the server -- queue under the
        // same mutationId. Vendor/item are matched by name (not an
        // opaque row ID), same low staleness risk as adjustStockManually.
        await OfflineCache.outbox.enqueue(mutationId, 'savePO', [formData]);
        MApp.Outbox.updateBadge();
        MApp.Outbox.requestSync();
        this._onPoSaved('Saved — will sync when back online.', idleLabel);
        return;
      }
      // Reached the server but got a real HTTP-level failure -- not safe
      // to queue for blind retry.
      MApp.Toast.error(err.message || 'Could not save this PO. Please try again.');
      MApp.Util.setSheetBusy('new-po-body', 'new-po-save-btn', false, null, idleLabel);
    }
  },

  _onPoSaved(message, idleLabel) {
    MApp.PurchaseHints.invalidate();
    MApp.Toast.success(message);
    this.editingPoNumber = null;
    this.closeNewSheet();
    MApp.Util.setSheetBusy('new-po-body', 'new-po-save-btn', false, null, idleLabel || 'Save PO');
    this._refreshLedger();
  },

  // The ledger behind the New PO sheet, once a PO is saved or deleted:
  // refreshed in place (openLedgerSheet). A failed refresh says the LIST
  // may be out of date, never that the save failed -- the PO is saved by
  // the time this runs. Not on screen, there is nothing to refresh:
  // opening the ledger fetches it.
  _refreshLedger() {
    if (MApp.Sheet.isOpen('sheet-po-ledger')) this.openLedgerSheet();
  }
};
// ================================================================
// BILL LEDGER (read-only) — same pattern as MApp.PO, but bills have no
// status field (no filter chips needed) and print reuses
// #print-bill-container (desktop bill.js's own populatePrintData)
// instead.
// ================================================================
MApp.Bill = {
  // deleteBillsBulk keys on (vendor, billNumber) pairs -- the same two
  // values deleteBill takes as separate arguments.
  SELECT: {
    key: 'bill', noun: 'bill', plural: 'bills',
    method: 'deleteBillsBulk',
    payload: rows => [rows.map(r => ({ vendor: r.vendor, billNumber: r.billNumber }))],
    onDone: () => MApp.Bill.openLedgerSheet()
  },

  // Item names make a bill findable by what was received, not only by its
  // number or the vendor who sent it.
  SEARCH: {
    fields: [
      { key: 'billNumber', weight: 10, label: 'Bill' },
      { key: 'vendor', weight: 7, label: 'Vendor' },
      { key: 'items', weight: 5, label: 'Item', get: b => (b.items || []).map(i => i && i.name) },
      { key: 'poNumbers', weight: 4, label: 'PO', get: b => b.poNumbers || [] },
      { key: 'date', weight: 2, label: 'Date', get: b => MApp.Util.formatDateDisplay(b.dateRaw) }
    ]
  },

  bills: [],
  filtered: [],
  searchTerm: '',
  // Phase 3: New/Edit form state. GOODS bills only for v1 -- see
  // sheet-bill-form's own comment in mobile_views.html for why Labor Job
  // bills stay a desktop task. `editingBillVendor` is the ORIGINAL vendor
  // (kept separate from the editable `selection.vendor`) since saveBill's
  // identity lookup is (existingVendor, existingBillNumber), not just the
  // bill number -- same "old identity preserved separately" pattern as
  // Items' originalName/originalSize.
  vendors: [],
  items: [],
  selection: { vendor: '', contact: '' },
  lines: [],
  editingBillNumber: null,
  editingBillVendor: null,
  _formSeq: 0,

  // Opened again while it is open -- a bill saved, deleted or bulk-deleted
  // from it -- this is a refresh in place (MApp.Util.keepScroll): the
  // search, the pages and the scroll all stay.
  async openLedgerSheet() {
    const keep = MApp.Sheet.isOpen('sheet-bill-ledger');
    const listEl = document.getElementById('bill-ledger-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const searchInput = document.getElementById('bill-ledger-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('bill');
      MApp.SearchBox.attach('bill-ledger-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Sheet.open('sheet-bill-ledger');
    }

    try {
      const res = await MApp.Api.call('getBillData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.openLedgerSheet(), keep);
        return;
      }
      this.bills = res.data || [];
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.openLedgerSheet(), keep);
    }
  },

  closeLedgerSheet() {
    MApp.Sheet.close('sheet-bill-ledger');
  },

  onSearch(term) {
    MApp.Paging.reset('bill');
    this.searchTerm = String(term || '').trim().toLowerCase();
    this._applyFilters();
  },

  _applyFilters() {
    this.filtered = MApp.Search.run(MApp.Search.index(this.bills, this.SEARCH), this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('bill-ledger-list');
    if (!listEl) return;

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No bills found',
        body: this.bills.length === 0 ? 'No bills recorded yet.' : 'Try a different search term.'
      });
      return;
    }

    const page = MApp.Paging.take('bill', this.filtered, () => this.render());
    MApp.SearchBox.setCount('bill-ledger-search', page.shown, page.total, page.meta);
    listEl.innerHTML = page.rows.map(bill => {
      const idx = this.bills.indexOf(bill);
      const poRef = (bill.poNumbers || []).length
        ? bill.poNumbers.map(p => p === 'DIRECT' ? 'Direct' : `PO-${MApp.Util.escapeHtml(String(p))}`).join(', ')
        : 'N/A';

      return `
      <div class="mb-card">
        <div class="mb-card-row" style="justify-content:space-between;align-items:flex-start;">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(bill.billNumber)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(bill.vendor || '')} · ${MApp.Util.escapeHtml(bill.billDate || '')}</div>
          </div>
          <button type="button" class="mapp-topbar-btn" aria-label="Document actions for bill ${MApp.Util.escapeHtml(bill.billNumber)}" onclick="MApp.Bill.documentActions(${idx})">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 14h12v8H6z"/></svg>
          </button>
        </div>
        <div class="mb-card-sub" style="margin-top:4px;">Qty: ${MApp.Util.formatQty(bill.totalQty)} · Total: ${MApp.Util.formatCurrency(bill.totalAmount)}</div>
        <div class="mb-card-sub" style="margin-top:4px;">${poRef}</div>
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-bill-action="edit" data-bill-index="${idx}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-bill-action="delete" data-bill-index="${idx}">Delete</button>
        </div>
      </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-bill-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const bill = this.bills[Number(btn.dataset.billIndex)];
        if (!bill) return;
        if (btn.dataset.billAction === 'edit') this.openForm(bill);
        else this.deleteBillRecord(bill);
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  _printTitle(bill) {
    return `Bill_${bill.billNumber}_${String(bill.vendor || '').replace(/[^a-zA-Z0-9 \-]/g, '').trim().replace(/\s+/g, '_')}`;
  },

  documentActions(index) {
    const bill = this.bills[index];
    if (!bill) return;
    MApp.Print.chooseAction({
      containerId: 'print-bill-container',
      filename: this._printTitle(bill),
      title: `Bill ${bill.billNumber}`,
      populate: () => this._populatePrintData(bill)
    });
  },

  // Mirrors desktop bill.js's populatePrintData() -- same #print-bill
  // -container field IDs (shared markup from print.html). Unlike PO's
  // print container, the items-table header here is static HTML already,
  // so only the body + summary fields need populating.
  // Shared with desktop -- see _populatePrintData on PO above.
  _populatePrintData(bill) {
    PrintTemplates.billDocument(bill, MApp.Print.templateDeps());
  },

  // ── New/Edit Bill sheet (Phase 3) ────────────────────────────────────
  async openForm(bill) {
    const mySeq = ++this._formSeq;
    this.editingBillNumber = bill ? bill.billNumber : null;
    this.editingBillVendor = bill ? bill.vendor : null;
    this.selection = { vendor: bill ? bill.vendor : '', contact: bill ? bill.contact : '' };
    clearTimeout(this._matchTimer);
    this._matchSeq++;
    // A saved line keeps the PO it was saved against (`savedLink`) until
    // something about it changes. Re-matching it regardless -- which the
    // save used to do for every line -- asks for this bill's own quantity
    // against a PO that already counts it as billed, and can move an
    // untouched line to Direct or to the next PO.
    this.lines = bill
      ? (bill.items || []).map(it => {
          const po = String(it.poNumber || '').trim();
          const linked = po && po.toUpperCase() !== 'DIRECT';
          return {
            ...this._blankLine(),
            name: it.name, size: it.size || '', unit: it.unit || 'Pcs', qty: it.qty, price: it.price,
            gst: it.gstRatePct, narration: it.narration || '',
            allocs: linked ? [{ poNumber: po, qty: it.qty }] : [],
            savedLink: true
          };
        })
      : [this._blankLine()];
    if (this.lines.length === 0) this.lines.push(this._blankLine());

    const titleEl = document.getElementById('bill-form-title');
    if (titleEl) titleEl.textContent = bill ? 'Edit Bill' : 'New Bill';
    const saveBtn = document.getElementById('bill-form-save-btn');
    if (saveBtn) saveBtn.textContent = bill ? 'Save Changes' : 'Save Bill';

    document.getElementById('bill-form-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-bill-form');
    if (saveBtn) saveBtn.disabled = true;

    try {
      const [vendorsRes, itemsRes, history] = await Promise.all([
        MApp.Api.call('getVendorsData'),
        MApp.Api.call('getItemsData'),
        MApp.PurchaseHints.load()
      ]);
      // A newer openForm() call superseded this one while we were awaiting --
      // don't let this stale response repaint the (now different) form.
      if (mySeq !== this._formSeq) return;
      this.vendors = (vendorsRes && vendorsRes.success) ? (vendorsRes.data || []) : [];
      this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
      this.history = history;
      // A saved bill's narrations and rates stay as saved: choices and
      // last-rate notes only.
      this.lines.forEach(line => this._applyHints(line, { fill: false }));

      document.getElementById('bill-form-body').innerHTML = this._billFormHtml(bill);

      if (bill && bill.vendor) {
        const vendorField = document.getElementById('bill-form-vendor-field');
        if (vendorField) { vendorField.textContent = bill.vendor; vendorField.classList.remove('mb-placeholder'); }
      }
    } catch (err) {
      if (mySeq !== this._formSeq) return;
      MApp.Toast.error('Could not load bill reference data: ' + (err.message || ''));
      this.closeForm();
      return;
    } finally {
      if (mySeq === this._formSeq && saveBtn) saveBtn.disabled = false;
    }
  },

  closeForm() {
    MApp.Sheet.close('sheet-bill-form');
  },

  _billFormHtml(bill) {
    return `
      <div class="mb-field">
        <label for="bill-form-number">Bill Number</label>
        <input type="text" id="bill-form-number" value="${MApp.Util.escapeHtml(bill ? bill.billNumber : '')}" ${bill ? 'readonly' : ''}>
      </div>

      <div class="mb-field">
        <label for="bill-form-date">Invoice Date</label>
        <input type="date" id="bill-form-date" value="${bill ? dateToInputValue(bill.billDateRaw, bill.billDate) : MApp.Util.todayInputValue()}" onchange="MApp.Bill.onDateChange()">
      </div>

      <div class="mb-field">
        <label>Vendor</label>
        <button type="button" class="mb-picker-field mb-placeholder" id="bill-form-vendor-field" onclick="MApp.Bill.pickVendor()">Choose a vendor...</button>
      </div>

      <div class="mb-field">
        <label for="bill-form-contact">Contact (optional)</label>
        <input type="text" id="bill-form-contact" value="${MApp.Util.escapeHtml(bill ? bill.contact : '')}">
      </div>

      <div class="mapp-section-label">Items</div>
      <div id="bill-form-lines">${this._linesHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.Bill.addLine()">+ Add Item</button>

      <div class="mb-field">
        <label for="bill-form-remarks">Remarks (optional)</label>
        <textarea id="bill-form-remarks" rows="3">${MApp.Util.escapeHtml(bill ? bill.remarks : '')}</textarea>
      </div>
    `;
  },

  async pickVendor() {
    const items = (this.vendors || []).map(v => ({ value: v.name, label: MApp.Util.formatNameCase(v.name) }));
    const picked = await MApp.Picker.open({ title: 'Choose a vendor', items, selectedValue: this.selection.vendor, allowCustom: true });
    if (!picked) return;
    this.selection.vendor = picked.value;
    const el = document.getElementById('bill-form-vendor-field');
    if (el) { el.textContent = picked.label; el.classList.remove('mb-placeholder'); }

    // Another vendor's POs, narrations and rates: every line is up for
    // matching again, and its suggestions are this vendor's now.
    this.lines.forEach(line => {
      line.savedLink = false;
      if (line.name) this._applyHints(line);
    });
    this._renderLines();
    this.scheduleMatch(0);
  },

  onDateChange() {
    // A bill cannot draw down a PO raised after it, so the date decides
    // which POs are candidates.
    this.lines.forEach(line => { line.savedLink = false; });
    this.scheduleMatch(0);
  },

  // ── Narration and rate ───────────────────────────────────────────────
  // MApp.PurchaseHints' rules, as the PO form uses them, plus the step
  // desktop's getLatestRate puts FIRST on a bill: the rate on the PO line
  // this bill line draws down. That comes from the PO match (matchPos),
  // quoted by the server in this line's own unit.
  history: { pos: [], bills: [] },

  _blankLine() {
    return {
      name: '', size: '', unit: 'Pcs', qty: '', price: '', gst: 18, narration: '',
      narrationOptions: [], narrationAuto: false, priceAuto: false, rateHint: null,
      allocs: [], poManual: false, savedLink: false, keptRate: ''
    };
  },

  _hintData() {
    return { pos: this.history.pos, bills: this.history.bills, items: this.items };
  },

  _applyHints(line, { fill = true } = {}) {
    line.narrationOptions = MApp.PurchaseHints.narrations(this._hintData(), {
      name: line.name, size: line.size, vendor: this.selection.vendor
    });
    if (fill && (!line.narration || line.narrationAuto)) {
      const only = line.narrationOptions.length === 1 ? line.narrationOptions[0] : '';
      line.narration = only;
      line.narrationAuto = !!only;
    }
    this._applyRate(line, { fill });
  },

  // The PO line this line draws down, with its rate in this line's unit --
  // or null for a Direct line, or when the server could not convert.
  _linkedPo(line) {
    if (line.poManual) return null;
    const a = (line.allocs || [])[0];
    if (!a || a.poNumber === 'DIRECT' || a.poRateInBillUnit == null) return null;
    return { poNumber: a.poNumber, rate: Number(a.poRateInBillUnit), poRate: a.poRate, poUnit: a.poUnit };
  },

  _applyRate(line, { fill = true } = {}) {
    const po = this._linkedPo(line);
    const hit = po
      ? { rate: po.rate, source: `PO ${po.poNumber}` }
      : MApp.PurchaseHints.latestRate(this._hintData(), {
          name: line.name, size: line.size, narration: line.narration, vendor: this.selection.vendor
        });
    line.rateHint = hit && hit.rate > 0 ? hit : null;
    if (!fill) return;
    const typed = line.price !== '' && line.price != null && !line.priceAuto;
    if (typed) return;
    if (line.rateHint) {
      line.price = line.rateHint.rate;
      line.priceAuto = true;
    } else if (line.priceAuto) {
      line.price = '';
      line.priceAuto = false;
    }
  },

  // A typed rate that disagrees with the PO it is billed against. The
  // bill's rate is what gets saved -- it is what was actually charged --
  // but the operator is shown the PO's and offered it, as desktop does.
  _rateConflict(line) {
    const po = this._linkedPo(line);
    if (!po || line.priceAuto) return null;
    const price = MApp.Util.toNumber(line.price);
    if (!(price > 0) || Math.abs(price - po.rate) <= 0.01) return null;
    if (line.keptRate === `${po.poNumber}|${price}`) return null;
    return { ...po, billRate: price };
  },

  _rateBlockHtml(line, i) {
    const conflict = this._rateConflict(line);
    if (!conflict) {
      return `<div class="mb-text-sm mb-text-steel" style="margin-top:var(--mb-sp-1);">${MApp.Util.escapeHtml(MApp.PurchaseHints.rateNote(line))}</div>`;
    }
    const esc = v => MApp.Util.escapeHtml(v);
    const money = v => MApp.Util.formatCurrency(v);
    const unit = line.unit || 'unit';
    const poUnit = conflict.poUnit || unit;
    const poSide = MApp.PurchaseHints._k(poUnit) === MApp.PurchaseHints._k(unit)
      ? `${money(conflict.poRate)}/${esc(poUnit)}`
      : `${money(conflict.poRate)}/${esc(poUnit)} (${money(conflict.rate)}/${esc(unit)})`;
    return `
      <div class="mb-mt-2" style="display:flex; flex-direction:column; gap:var(--mb-sp-1);">
        <div class="mb-text-sm" style="color:var(--mb-enamel-amber-ink);">PO ${esc(conflict.poNumber)} rate is ${poSide}; this bill says ${money(conflict.billRate)}/${esc(unit)}.</div>
        <div style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" onclick="MApp.Bill.usePoRate(${i})">Use PO rate</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" onclick="MApp.Bill.keepBillRate(${i})">Keep bill rate</button>
        </div>
      </div>`;
  },

  usePoRate(i) {
    const line = this.lines[i];
    const po = line && this._linkedPo(line);
    if (!po) return;
    line.price = po.rate;
    line.priceAuto = true;
    this._applyRate(line);
    this._refreshLine(i);
  },

  keepBillRate(i) {
    const line = this.lines[i];
    const po = line && this._linkedPo(line);
    if (!po) return;
    line.keptRate = `${po.poNumber}|${MApp.Util.toNumber(line.price)}`;
    this._refreshLine(i);
  },

  // ── Line items (Phase 3) ─────────────────────────────────────────────
  _linesHtml() {
    if (this.lines.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No items added yet.</div>';
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Item</label>
          <button type="button" class="mb-picker-field${line.name ? '' : ' mb-placeholder'}" onclick="MApp.Bill.pickLineItem(${i})">${line.name ? MApp.Util.escapeHtml(line.name) + (line.size ? ` (${MApp.Util.escapeHtml(line.size)})` : '') : 'Choose an item...'}</button>
        </div>
        ${MApp.PurchaseHints.fieldHtml('MApp.Bill', 'bill-form-line', i, line)}
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity</label>
          <input type="number" inputmode="decimal" min="0" step="1" value="${line.qty === '' ? '' : line.qty}" oninput="MApp.Bill.updateLine(${i}, 'qty', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label for="bill-form-line-price-${i}">Unit Price</label>
          <input type="number" id="bill-form-line-price-${i}" inputmode="decimal" min="0" step="0.01" value="${line.price === '' || line.price == null ? '' : line.price}" oninput="MApp.Bill.updatePrice(${i}, this.value)">
          <div id="bill-form-line-rate-${i}">${this._rateBlockHtml(line, i)}</div>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>GST %</label>
          <input type="number" inputmode="decimal" min="0" step="0.01" value="${line.gst != null ? line.gst : 18}" oninput="MApp.Bill.updateLine(${i}, 'gst', this.value)">
        </div>
        <div id="bill-form-line-po-${i}">${this._poBadgeHtml(line, i)}</div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.Bill.removeLine(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  // Which PO this line draws down, and a tap to unlink it. Desktop shows
  // the same information as a badge per row; this is that, sized for a
  // phone. `manual` means the operator chose Direct and a later
  // suggestion must not silently overwrite that choice.
  _poBadgeHtml(line, i) {
    const allocs = line.allocs || [];
    const label = line.poManual || !allocs.length
      ? 'Direct — not against a PO'
      : allocs.map(a => (a.poNumber === 'DIRECT' ? 'Direct' : `PO-${a.poNumber}`) +
          (allocs.length > 1 ? ` (${MApp.Util.formatQty(a.qty)})` : '')).join(' + ');
    const linked = !line.poManual && allocs.length;
    return `
      <div class="mb-mt-2" style="display:flex; align-items:center; gap:var(--mb-sp-2); flex-wrap:wrap;">
        <span class="mb-chip ${linked ? 'mb-chip-inprogress' : ''}">${MApp.Util.escapeHtml(label)}</span>
        ${linked ? `<button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" onclick="MApp.Bill.unlinkPo(${i})">Unlink</button>` : ''}
      </div>`;
  },

  unlinkPo(i) {
    const line = this.lines[i];
    if (!line) return;
    line.poManual = true;
    line.allocs = [];
    // A rate that came from the PO goes with the link.
    if (line.priceAuto) this._applyRate(line);
    this._renderLines();
  },

  _renderLines() {
    const el = document.getElementById('bill-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  // What a match or a suggestion can change on one line -- its rate and
  // the note or choice under it, its PO badge, its narration chips --
  // repainted in place. Re-rendering the list would take the keyboard away
  // from whatever is being typed while a match comes back.
  _refreshLine(i) {
    const line = this.lines[i];
    if (!line) return;
    const price = document.getElementById(`bill-form-line-price-${i}`);
    if (price && document.activeElement !== price) price.value = line.price === '' || line.price == null ? '' : line.price;
    const rate = document.getElementById(`bill-form-line-rate-${i}`);
    if (rate) rate.innerHTML = this._rateBlockHtml(line, i);
    const po = document.getElementById(`bill-form-line-po-${i}`);
    if (po) po.innerHTML = this._poBadgeHtml(line, i);
    const chips = document.getElementById(`bill-form-line-narration-chips-${i}`);
    if (chips) chips.innerHTML = MApp.PurchaseHints.chipsHtml('MApp.Bill', i, line);
  },

  // Asks the server which open PO lines each bill line most likely belongs
  // to, and records the answer on the lines.
  //
  // Without this, mobile sent no per-item `po` and no top-level
  // `poNumbers`, so bill_service.py defaulted every line to "DIRECT" --
  // a bill entered on the phone drew down no PO's pending quantity at
  // all. The auto-match is a convenience; the LINK is data, and it was
  // missing entirely.
  //
  // It runs as the form is filled in (scheduleMatch), not only at save,
  // because the PO it finds is where a blank Unit Price is filled from.
  // At save it runs once more with `fillRates: false`: the rates saved are
  // the rates the operator last saw.
  //
  // Advisory, exactly like desktop's: the server itself fails open and
  // returns an empty list rather than blocking bill entry, and so does
  // this.
  _matchSeq: 0,
  _matchTimer: null,

  scheduleMatch(delay = 500) {
    clearTimeout(this._matchTimer);
    this._matchTimer = setTimeout(() => { this._matchTimer = null; this.matchPos(); }, delay);
  },

  async matchPos({ fillRates = true } = {}) {
    clearTimeout(this._matchTimer);
    this._matchTimer = null;
    const seq = ++this._matchSeq;
    const vendor = this.selection.vendor;
    const lines = this.lines.filter(l => l.name && l.qty > 0 && !l.poManual && !l.savedLink);
    if (!vendor || !lines.length) return;

    // rowIndex refers to the position in THIS payload, so it has to be
    // mapped back to the real line afterwards. A rate the form filled in is
    // not sent as the bill's: the server prefers a PO whose rate matches
    // the bill's, and a suggestion is not evidence of what was charged.
    const payload = lines.map((l, idx) => ({
      rowIndex: idx, name: l.name, size: l.size || '', narration: l.narration || '',
      unit: l.unit || 'Pcs', qty: l.qty, price: l.priceAuto ? 0 : (MApp.Util.toNumber(l.price) || 0)
    }));
    const billDate = document.getElementById('bill-form-date')?.value || MApp.Util.todayInputValue();
    // Editing a saved bill: the server leaves that bill's own lines out of
    // what each PO has received. Counted in, they made the PO look already
    // received by this very bill -- editing bill 288 from 500 to 498 cartons
    // found PO 1187 full and saved the line Direct.
    const editing = this.editingBillNumber
      ? { vendor: this.editingBillVendor || vendor, billNumber: this.editingBillNumber }
      : null;

    let results = [];
    try {
      const res = await MApp.Api.call('suggestPoAllocations', vendor, payload, billDate, editing);
      results = (res && res.success && res.data) ? res.data : [];
    } catch (err) {
      return; // offline or failing: leave the lines as they are
    }
    // A later match has been asked for since -- its answer, not this one.
    if (seq !== this._matchSeq) return;

    const byRow = {};
    results.forEach(r => { byRow[r.rowIndex] = r; });
    lines.forEach((line, idx) => {
      // Never overwrite a deliberate Unlink, even if a suggestion for
      // that line arrives afterwards -- the same rule desktop applies
      // with its `autoMatched === 'manual'` check.
      if (line.poManual) return;
      const result = byRow[idx];
      const allocs = (result && result.allocations || []).map(a => ({
        poNumber: a.poNumber, qty: a.qty, poRate: a.poRate, poUnit: a.poUnit, poRateInBillUnit: a.poRateInBillUnit
      }));
      if (result && result.unmatchedQty > 0 && allocs.length) {
        allocs.push({ poNumber: 'DIRECT', qty: result.unmatchedQty });
      }
      line.allocs = allocs;
      this._applyRate(line, { fill: fillRates });
      const at = this.lines.indexOf(line);
      if (at !== -1) this._refreshLine(at);
    });
  },

  addLine() {
    this.lines.push(this._blankLine());
    this._renderLines();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push(this._blankLine());
    this._renderLines();
    this.scheduleMatch();
  },

  updateLine(i, key, value) {
    const line = this.lines[i];
    if (!line) return;
    line[key] = MApp.Util.toNumber(value);
    if (key === 'qty') {
      line.savedLink = false;
      this.scheduleMatch();
    }
  },

  // A typed rate is the operator's; no suggestion replaces it. It is also
  // what the PO match prefers to agree with, so it re-asks.
  updatePrice(i, value) {
    const line = this.lines[i];
    if (!line) return;
    line.price = String(value).trim() === '' ? '' : MApp.Util.toNumber(value);
    line.priceAuto = false;
    line.savedLink = false;
    this._refreshLine(i);
    this.scheduleMatch();
  },

  updateNarration(i, value) {
    const line = this.lines[i];
    if (!line) return;
    line.narration = value;
    line.narrationAuto = false;
    line.savedLink = false;
    this._applyRate(line);
    this._refreshLine(i);
    this.scheduleMatch();
  },

  pickNarration(i, idx) {
    const line = this.lines[i];
    if (!line || !line.narrationOptions || line.narrationOptions[idx] == null) return;
    line.narration = line.narrationOptions[idx];
    line.narrationAuto = false;
    line.savedLink = false;
    this._applyRate(line);
    this._renderLines();
    this.scheduleMatch(0);
  },

  async pickLineItem(i) {
    if (!this.lines[i]) return;
    const items = (this.items || []).map(it => ({
      value: it.name + '||' + it.size, label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose an item', items, selectedValue: this.lines[i].name + '||' + this.lines[i].size
    });
    const line = this.lines[i];
    if (!picked || !line) return;

    const match = (this.items || []).find(it => (it.name + '||' + it.size) === picked.value);
    line.name = match ? match.name : picked.label;
    line.size = match ? match.size : '';
    line.unit = match ? match.baseUnit : 'Pcs';
    // A different item is a different PO line, if any.
    line.savedLink = false;
    line.poManual = false;
    line.allocs = [];
    this._applyHints(line);

    this._renderLines();
    this.scheduleMatch(0);
  },

  async saveBill() {
    if (!this.selection.vendor) {
      MApp.Toast.error('Choose a vendor first.');
      return;
    }
    const billNumber = (document.getElementById('bill-form-number')?.value || '').trim();
    if (!billNumber) {
      MApp.Toast.error('Enter a bill number.');
      return;
    }
    const validLines = this.lines.filter(l => l.name && l.qty > 0);
    if (validLines.length === 0) {
      MApp.Toast.error('Add at least one item with a name and quantity greater than zero.');
      return;
    }

    // Settle the PO match before serialising -- desktop's flush at submit.
    // The links may still move here; the rates do not; a rate the operator
    // never saw is not the one to save.
    await this.matchPos({ fillRates: false });

    const formData = {
      billNumber,
      billDate: document.getElementById('bill-form-date')?.value || MApp.Util.todayInputValue(),
      vendor: this.selection.vendor,
      contact: (document.getElementById('bill-form-contact')?.value || '').trim(),
      remarks: (document.getElementById('bill-form-remarks')?.value || '').trim(),
      // A line allocated across several POs stays ONE line on screen but
      // saveBill links one PO per item, so it is expanded into one item
      // per allocation here, at save time -- the same place desktop
      // expands it. A line with no allocation sends DIRECT explicitly
      // rather than relying on the server's default, so the payload says
      // what it means.
      items: JSON.stringify(validLines.flatMap(l => {
        const base = {
          name: l.name, size: l.size || '', narration: String(l.narration || '').trim(), unit: l.unit || 'Pcs',
          price: l.price || 0, gst: l.gst != null ? l.gst : 18
        };
        const allocs = l.poManual ? [] : (l.allocs || []);
        if (allocs.length > 1) return allocs.map(a => ({ ...base, qty: a.qty, po: a.poNumber }));
        return [{ ...base, qty: l.qty, po: allocs.length ? allocs[0].poNumber : 'DIRECT' }];
      }))
    };
    if (this.editingBillNumber) {
      formData.existingBillNumber = this.editingBillNumber;
      formData.existingVendor = this.editingBillVendor;
    }

    // Stock-correction conflict check, mirroring desktop's pre-save flow in
    // bill.js. Without this MApp sent no excludeFromStockKeys at all, which
    // bill_service.py reads as an empty set -- so every item on a
    // phone-entered bill hit Stock's Billed Qty even when the bill predates
    // a physical recount that already counted those goods. Silent double
    // counting, and exactly the kind of discrepancy a recount is meant to
    // resolve. Advisory: a failure here must never block the save, same as
    // desktop.
    formData.excludeFromStockKeys = '[]';
    try {
      // The RPC wants the item array itself, not formData.items' JSON string.
      const conflictItems = validLines.map(l => ({ name: l.name, size: l.size || '' }));
      const conflictRes = await MApp.Api.call('checkStockAdjustmentConflicts', conflictItems, formData.billDate);
      if (conflictRes && conflictRes.success && conflictRes.data && conflictRes.data.length) {
        const choice = await this.showStockConflictChoice(conflictRes.data);
        if (choice === 'cancel') return;
        if (choice === 'ledger') {
          formData.excludeFromStockKeys = JSON.stringify(
            conflictRes.data.map(c => `${c.itemName}|${c.size || ''}`.trim().toLowerCase())
          );
        }
      }
    } catch (err) {
      /* advisory only -- fall through and save with excludeFromStockKeys '[]' */
    }

    const isEdit = !!this.editingBillNumber;
    const saveBtn = document.getElementById('bill-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

    const res = await MApp.Util.mutateSimple('saveBill', [formData], isEdit ? 'Bill updated.' : 'Bill saved.');
    if (res.success) {
      MApp.PurchaseHints.invalidate();
      this.closeForm();
      this.openLedgerSheet();
      return;
    }
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = isEdit ? 'Save Changes' : 'Save Bill'; }
  },

  // Resolves to 'update' (bill hits Stock normally), 'ledger' (saved but
  // excluded from Stock's Billed Qty sum) or 'cancel' (abort the save).
  // Dismissing the sheet -- X, Back or Escape -- means cancel: the safe
  // default when the operator did not actively choose.
  _stockConflictResolve: null,

  showStockConflictChoice(conflicts) {
    const listEl = document.getElementById('bill-stock-conflict-list');
    if (listEl) {
      listEl.innerHTML = conflicts.map(c => `
        <div class="mb-card">
          <div class="mb-card-title">${MApp.Util.escapeHtml(c.itemName)}${c.size ? ` <span class="mb-card-sub">(${MApp.Util.escapeHtml(c.size)})</span>` : ''}</div>
          <div class="mb-card-sub">Recounted ${MApp.Util.escapeHtml(MApp.Util.formatDateDisplay(c.adjustmentDate))}${c.reason ? ` — ${MApp.Util.escapeHtml(c.reason)}` : ''}</div>
        </div>`).join('');
    }
    return new Promise(resolve => {
      this._stockConflictResolve = resolve;
      MApp.Sheet.open('sheet-bill-stock-conflict', {
        onDismiss: () => this.resolveStockConflict('cancel')
      });
    });
  },

  resolveStockConflict(choice) {
    MApp.Sheet.close('sheet-bill-stock-conflict');
    const resolve = this._stockConflictResolve;
    this._stockConflictResolve = null;
    if (resolve) resolve(choice);
  },

  async deleteBillRecord(bill) {
    if (!MApp.Util.confirmDelete(bill.billNumber)) return;
    const res = await MApp.Util.mutateSimple('deleteBill', [bill.vendor, bill.billNumber], 'Bill deleted.');
    if (res.success) this.openLedgerSheet();
  }
};
// ================================================================
// ISSUED STOCK LOG (Phase 3, More tab) — read + create + delete. No
// edit-existing UI on mobile: saveIssueStock's own existingIssueId
// support is itself a PWA-only addition with no desktop equivalent (see
// issue_service.py's module docstring) -- create/delete-only here
// matches desktop's actual practice, same call as Wastage below.
// ================================================================
MApp.Issue = {
  SELECT: {
    key: 'issue', noun: 'issue record', plural: 'issue records',
    method: 'deleteIssueBulk',
    payload: rows => [rows.map(r => r.issueId)],
    onDone: () => MApp.Issue.open(),

    // Desktop's Print Selected / Download PDFs / Share Selected: the
    // receipts picked out of the list, printed as one job or saved and
    // shared as one file each.
    documents: {
      label: 'Print / Share',
      run: rows => MApp.Issue.printMany(rows)
    }
  },

  // issuedTo and item names were already searchable; size and narration are
  // what distinguishes two issues of the same part.
  SEARCH: {
    fields: [
      { key: 'issuedTo', weight: 9, label: 'Issued to' },
      { key: 'items', weight: 8, label: 'Item', get: r => (r.items || []).map(i => i && i.name) },
      { key: 'sizes', weight: 4, label: 'Size', get: r => (r.items || []).map(i => i && i.size) },
      { key: 'remarks', weight: 3, label: 'Remarks' },
      { key: 'date', weight: 2, label: 'Date', get: r => MApp.Util.formatDateDisplay(r.dateRaw) }
    ]
  },

  records: [],
  filtered: [],
  searchTerm: '',
  items: [],
  lines: [],

  // Opened again while it is open -- an issue saved or deleted from it --
  // this is a refresh in place (MApp.Util.keepScroll): search, pages and
  // scroll all stay.
  async open() {
    const keep = MApp.Sheet.isOpen('sheet-issue-log');
    const listEl = document.getElementById('issue-log-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const searchInput = document.getElementById('issue-log-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('issue');
      MApp.SearchBox.attach('issue-log-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 4);
      MApp.Sheet.open('sheet-issue-log');
    }

    try {
      const res = await MApp.Api.call('getIssueData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.open(), keep);
        return;
      }
      this.records = res.data || [];
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.open(), keep);
    }
  },

  // Desktop prints this log; the phone could not. One row per LINE, not
  // per record: a record can carry several items and a report that hides
  // them behind a count cannot be reconciled against the shelf.
  printReport() {
    const rows = [];
    (this.filtered || []).forEach(rec => {
      (rec.items || []).forEach(it => rows.push({ rec, it }));
    });
    MApp.Print.report({
      title: 'Issued Stock',
      subtitle: `${rows.length} line(s)${this.searchTerm ? ` matching "${this.searchTerm}"` : ''}`,
      filename: 'Issued_Stock',
      columns: [
        { label: 'Date', get: r => MApp.Util.formatDateDisplay(r.rec.dateRaw) },
        { label: 'Issued to', get: r => MApp.Util.formatNameCase(r.rec.issuedTo || '') },
        { label: 'Item', get: r => (r.it && r.it.name) || '' },
        { label: 'Size', get: r => (r.it && r.it.size) || '' },
        { label: 'Qty', align: 'right', get: r => MApp.Util.formatQty(r.it && r.it.qty) },
        { label: 'Remarks', get: r => r.rec.remarks || '' }
      ],
      rows
    });
  },

  // The receipt a person signs, one page per record, from the same builder
  // desktop uses. Separate from printReport() above, which prints the LOG:
  // both are real documents and the phone now has both, where before it
  // had only the list.
  // The toolbar button now asks which document: the log (a listing, for
  // reconciling against the shelf) or the notes (one signed page per
  // record). Desktop has both as separate buttons; a phone toolbar has
  // room for one, so it asks.
  async printMenu() {
    const picked = await MApp.Picker.open({
      title: 'Issued Stock',
      searchable: false,
      items: [
        { value: 'log', label: 'Issued Stock log', sublabel: 'One row per line, for reconciling' },
        { value: 'notes', label: 'Stock Issue Receipts', sublabel: 'One page per record, to sign' }
      ]
    });
    if (!picked) return;
    if (picked.value === 'log') this.printReport();
    else this.printAllNotes();
  },

  // Desktop's name for a receipt, for its Print title and its file alike:
  // "ISS_20260928-101530_RameshKumar".
  docName(rec) {
    return MApp.Print.docName({ type: 'ISS', key: rec.issueId, party: rec.issuedTo });
  },

  _notePage(rec) {
    return PrintTemplates.issueNote(rec, MApp.Print.noteDeps());
  },

  // One card's receipt: Print, Download PDF or Share.
  printNote(rec) {
    if (!rec) return;
    return MApp.Print.bulk([rec], r => this._notePage(r), {
      filename: this.docName(rec),
      title: 'Stock Issue Receipt'
    });
  },

  // Receipts picked out of the list: Print is one job, Download and Share
  // one file per receipt, each under the name it gets on its own.
  printMany(records) {
    const list = (records || []).filter(Boolean);
    if (list.length === 0) {
      MApp.Toast.error('No issue records to print.');
      return;
    }
    return MApp.Print.bulk(list, r => this._notePage(r), {
      // Desktop titles its Print Selected job this way.
      filename: list.length === 1 ? this.docName(list[0]) : 'Stock_Issue_Receipts_Selected',
      title: `Stock Issue Receipts (${list.length})`,
      separate: {
        count: list.length,
        noun: 'receipt',
        zipName: MApp.Print.bulkZipName('ISS'),
        documents: () => list
          .map(rec => {
            MApp.Print.fillBulk([rec], r => this._notePage(r));
            return MApp.Print.capturePdfDocument('print-bulk-container', this.docName(rec), false);
          })
          .filter(Boolean)
      }
    });
  },

  // Every record currently in view, as one multi-page job -- desktop's
  // "Print Selected".
  printAllNotes() {
    MApp.Print.bulk(this.filtered || [],
      r => PrintTemplates.issueNote(r, MApp.Print.noteDeps()),
      { filename: 'Stock_Issue_Receipt_Selected', title: 'Stock Issue Receipt' });
  },

  close() {
    MApp.Sheet.close('sheet-issue-log');
  },

  onSearch(term) {
    MApp.Paging.reset('issue');
    this.searchTerm = String(term || '').trim().toLowerCase();
    this._applyFilters();
  },

  _applyFilters() {
    this.filtered = MApp.Search.run(MApp.Search.index(this.records, this.SEARCH), this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('issue-log-list');
    if (!listEl) return;

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No issued stock records found',
        body: this.records.length === 0 ? 'Tap "Log Issue" to record the first one.' : 'Try a different search term.'
      });
      return;
    }

    const page = MApp.Paging.take('issue', this.filtered, () => this.render());
    MApp.SearchBox.setCount('issue-log-search', page.shown, page.total, page.meta);
    listEl.innerHTML = page.rows.map((r, i) => {
      const itemSummary = (r.items || []).map(it => `${MApp.Util.escapeHtml(it.name)} (${MApp.Util.formatQty(it.qty)} ${MApp.Util.escapeHtml(it.unit || '')})`).join(', ');
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(r.issuedTo)}</div>
            <div class="mb-card-sub">${itemSummary}</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number">${MApp.Util.formatQty(r.totalQty)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(r.date || '')}</div>
          </div>
        </div>
        ${r.reference ? `<div class="mb-card-sub mb-mt-2">Ref: ${MApp.Util.escapeHtml(r.reference)}</div>` : ''}
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-issue-action="edit" data-issue-index="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-issue-action="document" data-issue-index="${i}">Print / Share</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-issue-action="delete" data-issue-index="${i}">Delete</button>
        </div>
      </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-issue-index]').forEach(btn => {
      btn.addEventListener('click', () => {
        // page.rows, not this.filtered: the indices were emitted while
        // mapping the paged array. The two share a prefix today, which is
        // not a property worth resting Edit and Delete on.
        const record = page.rows[Number(btn.dataset.issueIndex)];
        if (!record) return;
        if (btn.dataset.issueAction === 'edit') this.openForm(record);
        else if (btn.dataset.issueAction === 'document') this.printNote(record);
        else this.deleteIssue(record);
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // `record` opens the form in edit mode. saveIssueStock has accepted
  // existingIssueId since it was written -- the server could edit and the
  // screen could not, so correcting a mistyped issue meant deleting the
  // record and retyping it.
  async openForm(record) {
    const stale = MApp.Util.openGuard(this);
    this.editingIssueId = record ? record.issueId : null;
    this.lines = record && (record.items || []).length
      ? record.items.map(it => ({
        name: it.name || '', size: it.size || '', unit: it.unit || 'Pcs',
        qty: it.qty, rate: it.rate || ''
      }))
      : [{ name: '', size: '', unit: 'Pcs', qty: '', rate: '' }];
    this._editingRecord = record || null;

    const titleEl = document.querySelector('#sheet-issue-form h2');
    if (titleEl) titleEl.textContent = record ? 'Edit Issue' : 'Log Issue';
    const saveLabel = document.getElementById('issue-form-save-btn');
    if (saveLabel) saveLabel.textContent = record ? 'Save Changes' : 'Log Issue';

    document.getElementById('issue-form-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-issue-form');

    const saveBtn = document.getElementById('issue-form-save-btn');
    if (saveBtn) saveBtn.disabled = true;

    try {
      // Always refetch (not just "if empty") so an item added earlier in
      // this same session shows up in the picker without a page reload.
      const itemsRes = await MApp.Api.call('getItemsData');
      if (stale()) return;
      this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
      document.getElementById('issue-form-body').innerHTML = this._formHtml();
    } catch (err) {
      MApp.Toast.error('Could not load reference data: ' + (err.message || ''));
      this.closeForm();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  closeForm() {
    MApp.Sheet.close('sheet-issue-form');
  },

  _formHtml() {
    // Values come from _editingRecord in edit mode and are blank on
    // create, so one template serves both.
    const r = this._editingRecord || {};
    const v = s => MApp.Util.escapeHtml(s == null ? '' : String(s));
    const date = r.dateRaw ? String(r.dateRaw).slice(0, 10) : MApp.Util.todayInputValue();
    return `
      <div class="mb-field">
        <label for="issue-form-date">Date</label>
        <input type="date" id="issue-form-date" value="${v(date)}">
      </div>
      <div class="mb-field">
        <label for="issue-form-issuedto">Issued To</label>
        <input type="text" id="issue-form-issuedto" placeholder="Contractor or person name" value="${v(r.issuedTo)}">
      </div>
      <div class="mb-field">
        <label for="issue-form-reference">Reference (optional)</label>
        <input type="text" id="issue-form-reference" placeholder="e.g. Production Lot #" value="${v(r.reference)}">
      </div>

      <div class="mapp-section-label">Items</div>
      <div id="issue-form-lines">${this._linesHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.Issue.addLine()">+ Add Item</button>

      <div class="mb-field">
        <label for="issue-form-remarks">Remarks (optional)</label>
        <textarea id="issue-form-remarks" rows="3">${v(r.remarks)}</textarea>
      </div>
    `;
  },

  _linesHtml() {
    if (this.lines.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No items added yet.</div>';
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Item</label>
          <button type="button" class="mb-picker-field${line.name ? '' : ' mb-placeholder'}" onclick="MApp.Issue.pickLineItem(${i})">${line.name ? MApp.Util.escapeHtml(line.name) + (line.size ? ` (${MApp.Util.escapeHtml(line.size)})` : '') : 'Choose an item...'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity</label>
          <input type="number" inputmode="decimal" min="0" step="1" value="${line.qty === '' ? '' : line.qty}" oninput="MApp.Issue.updateLine(${i}, 'qty', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Rate (optional)</label>
          <input type="number" inputmode="decimal" min="0" step="0.01" value="${line.rate === '' ? '' : line.rate}" oninput="MApp.Issue.updateLine(${i}, 'rate', this.value)">
        </div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.Issue.removeLine(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  addLine() {
    this.lines.push({ name: '', size: '', unit: 'Pcs', qty: '', rate: '' });
    const el = document.getElementById('issue-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push({ name: '', size: '', unit: 'Pcs', qty: '', rate: '' });
    const el = document.getElementById('issue-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  updateLine(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = MApp.Util.toNumber(value);
  },

  async pickLineItem(i) {
    if (!this.lines[i]) return;
    const items = (this.items || []).map(it => ({
      value: it.name + '||' + it.size, label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose an item', items, selectedValue: this.lines[i].name + '||' + this.lines[i].size
    });
    if (!picked || !this.lines[i]) return;
    const match = (this.items || []).find(it => (it.name + '||' + it.size) === picked.value);
    this.lines[i].name = match ? match.name : picked.label;
    this.lines[i].size = match ? match.size : '';
    this.lines[i].unit = match ? match.baseUnit : 'Pcs';

    const el = document.getElementById('issue-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  async save() {
    const issuedTo = (document.getElementById('issue-form-issuedto')?.value || '').trim();
    if (!issuedTo) {
      MApp.Toast.error('Enter who this stock was issued to.');
      return;
    }
    const validLines = this.lines.filter(l => l.name && l.qty > 0);
    if (validLines.length === 0) {
      MApp.Toast.error('Add at least one item with a name and quantity greater than zero.');
      return;
    }

    const formData = {
      date: document.getElementById('issue-form-date')?.value || MApp.Util.todayInputValue(),
      issuedTo,
      reference: (document.getElementById('issue-form-reference')?.value || '').trim(),
      remarks: (document.getElementById('issue-form-remarks')?.value || '').trim(),
      items: JSON.stringify(validLines.map(l => ({ name: l.name, size: l.size || '', unit: l.unit || 'Pcs', qty: l.qty, rate: l.rate || 0 })))
    };
    // The issueId itself never changes on edit -- it has no override
    // field, same as on create (see issue_service.py).
    if (this.editingIssueId) formData.existingIssueId = this.editingIssueId;

    const isEdit = !!this.editingIssueId;
    const saveBtn = document.getElementById('issue-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

    const res = await MApp.Util.mutateSimple(
      'saveIssueStock', [formData], isEdit ? 'Issue updated.' : 'Stock issue logged.'
    );
    if (res.success) {
      this.closeForm();
      this.open();
      return;
    }
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = isEdit ? 'Save Changes' : 'Log Issue'; }
  },

  // deleteIssueBulk takes a plain array (not a form_data object), sent as
  // a single positional arg -- a one-element array for a single-record
  // delete, matching desktop's own "delete one" = "bulk-delete of one".
  async deleteIssue(record) {
    if (!MApp.Util.confirmDelete(record.issueId)) return;
    const res = await MApp.Util.mutateSimple('deleteIssueBulk', [[record.issueId]], 'Issue record deleted.');
    if (res.success) this.open();
  }
};
// ================================================================
// WASTAGE LOG (Phase 3, More tab) — read + create + delete, same scope
// call as Issued Stock above (no edit-existing UI on mobile).
//
// A line is raw material off Items Stock, or -- since migration 048 -- a
// processed item off the Warehouse Pool (a painted frame that came out
// defective): sourceType 'POOL', named by its bucket's item, colour and
// product tag, as desktop's form sends it.
// ================================================================
MApp.Wastage = {
  SELECT: {
    key: 'wastage', noun: 'wastage record', plural: 'wastage records',
    method: 'deleteWastageBulk',
    payload: rows => [rows.map(r => r.wastageId)],
    onDone: () => MApp.Wastage.open()
  },

  // Same shape as the issue log: vendor plus the items on the record.
  SEARCH: {
    fields: [
      { key: 'vendor', weight: 9, label: 'Vendor' },
      { key: 'items', weight: 8, label: 'Item', get: r => (r.items || []).map(i => i && i.name) },
      { key: 'sizes', weight: 4, label: 'Size', get: r => (r.items || []).map(i => i && i.size) },
      { key: 'colors', weight: 4, label: 'Colour', get: r => (r.items || []).map(i => i && i.color) },
      { key: 'remarks', weight: 3, label: 'Remarks' },
      { key: 'date', weight: 2, label: 'Date', get: r => MApp.Util.formatDateDisplay(r.dateRaw) }
    ]
  },

  records: [],
  filtered: [],
  searchTerm: '',
  items: [],
  // Warehouse Pool buckets a line can be written off (sub-group buckets
  // excluded -- they hold no stock of their own), and process names for
  // the picker, both fetched as the form opens.
  poolBuckets: [],
  processNames: {},
  lines: [],

  _blankLine(sourceType = 'ITEM') {
    return sourceType === 'POOL'
      ? { sourceType: 'POOL', name: '', color: '', productTag: '', unit: 'Pcs', qty: '', reason: '', picked: false }
      : { sourceType: 'ITEM', name: '', size: '', unit: 'Pcs', qty: '', reason: '' };
  },

  // A pool line is told apart by its colour (and product, if tagged), an
  // item line by its size.
  _lineName(it) {
    if (!it) return '';
    const detail = it.sourceType === 'POOL'
      ? [it.color, it.productTag].filter(Boolean).join(' · ')
      : it.size;
    return `${it.name || ''}${detail ? ` (${detail})` : ''}`;
  },

  // Opened again while it is open -- a write-off saved or deleted from it
  // -- this is a refresh in place (MApp.Util.keepScroll): search, pages
  // and scroll all stay.
  async open() {
    const keep = MApp.Sheet.isOpen('sheet-wastage-log');
    const listEl = document.getElementById('wastage-log-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const searchInput = document.getElementById('wastage-log-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('wastage');
      MApp.SearchBox.attach('wastage-log-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 4);
      MApp.Sheet.open('sheet-wastage-log');
    }

    try {
      const res = await MApp.Api.call('getWastageData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.open(), keep);
        return;
      }
      this.records = res.data || [];
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.open(), keep);
    }
  },

  // Desktop prints this log; the phone could not. One row per LINE, not
  // per record: a record can carry several items and a report that hides
  // them behind a count cannot be reconciled against the shelf.
  printReport() {
    const rows = [];
    (this.filtered || []).forEach(rec => {
      (rec.items || []).forEach(it => rows.push({ rec, it }));
    });
    MApp.Print.report({
      title: 'Wastage Log',
      subtitle: `${rows.length} line(s)${this.searchTerm ? ` matching "${this.searchTerm}"` : ''}`,
      filename: 'Wastage_Log',
      columns: [
        { label: 'Date', get: r => MApp.Util.formatDateDisplay(r.rec.dateRaw) },
        { label: 'Vendor', get: r => MApp.Util.formatNameCase(r.rec.vendor || '') },
        // A pool line's colour goes with its name; it has no size.
        { label: 'Item', get: r => (r.it && r.it.sourceType === 'POOL' ? this._lineName(r.it) : (r.it && r.it.name)) || '' },
        { label: 'Size', get: r => (r.it && r.it.size) || '' },
        { label: 'Qty', align: 'right', get: r => MApp.Util.formatQty(r.it && r.it.qty) },
        { label: 'Remarks', get: r => r.rec.remarks || '' }
      ],
      rows
    });
  },

  close() {
    MApp.Sheet.close('sheet-wastage-log');
  },

  // The toolbar button now asks which document: the log (a listing, for
  // reconciling against the shelf) or the notes (one signed page per
  // record). Desktop has both as separate buttons; a phone toolbar has
  // room for one, so it asks.
  async printMenu() {
    const picked = await MApp.Picker.open({
      title: 'Wastage',
      searchable: false,
      items: [
        { value: 'log', label: 'Wastage log', sublabel: 'One row per line, for reconciling' },
        { value: 'notes', label: 'Wastage Report', sublabel: 'One page per record, to sign' }
      ]
    });
    if (!picked) return;
    if (picked.value === 'log') this.printReport();
    else this.printAllNotes();
  },


  // Desktop's Wastage Report (return.js#buildWastagePrintPageHtml): ONE
  // page -- a heading, when it was printed and how many records, then each
  // entry in turn. The phone printed a page per entry with no heading,
  // which is not the document desktop hands over.
  //
  // Desktop writes that page into a popup window of its own. A popup on a
  // phone is a coin toss, so it goes into the bulk container instead, as a
  // single item, inside .mb-standalone-doc: the popup never had desktop's
  // app styling, so the print rules stand back inside it
  // (mobile_styles.css), and cellsOwn keeps the baseline cell rule off its
  // tables. The type, colour and inset below are the popup's own body
  // rule, plus the 4mm by which the browser's default page margin (about
  // 10mm) exceeds this shell's 6mm, so the text sits where desktop's does.
  reportHtml(records) {
    const esc = MApp.Util.escapeHtml;
    const entries = records.map(w => PrintTemplates.wastageNote(w, MApp.Print.templateDeps())).join('');
    return `<div class="mb-standalone-doc" style="font-family:Arial, sans-serif;font-size:14px;line-height:normal;color:#212529;padding:calc(24px + 4mm);">
  <h2 style="font-family:inherit;font-size:1.5em;font-weight:bold;line-height:normal;color:inherit;margin:0 0 4px 0;text-transform:none;letter-spacing:normal;">Wastage Report</h2>
  <div class="header-meta" style="color:#666;font-size:12px;margin-bottom:20px;">Printed: ${esc(new Date().toLocaleDateString('en-IN'))} &nbsp;|&nbsp; Records: ${records.length}</div>
  ${entries}
</div>`;
  },

  _printReport(records, filename) {
    if (!records.length) {
      MApp.Toast.error('Nothing to print.');
      return;
    }
    // Every entry on one page, so the records travel to bulk() as one item.
    MApp.Print.bulk([records], all => this.reportHtml(all), {
      filename, title: 'Wastage Report', cellsOwn: true
    });
  },

  printNote(index) {
    const rec = (this.filtered || [])[index];
    if (!rec) return;
    this._printReport([rec], `Wastage_${rec.wastageId || index + 1}`);
  },

  printAllNotes() {
    this._printReport(this.filtered || [], 'Wastage_Report');
  },

  onSearch(term) {
    MApp.Paging.reset('wastage');
    this.searchTerm = String(term || '').trim().toLowerCase();
    this._applyFilters();
  },

  _applyFilters() {
    this.filtered = MApp.Search.run(MApp.Search.index(this.records, this.SEARCH), this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('wastage-log-list');
    if (!listEl) return;

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No wastage records found',
        body: this.records.length === 0 ? 'Tap "Log Wastage" to record the first one.' : 'Try a different search term.'
      });
      return;
    }

    const page = MApp.Paging.take('wastage', this.filtered, () => this.render());
    MApp.SearchBox.setCount('wastage-log-search', page.shown, page.total, page.meta);
    listEl.innerHTML = page.rows.map((r, i) => {
      const itemSummary = (r.items || []).map(it => {
        const colour = it.sourceType === 'POOL' && it.color ? ` · ${MApp.Util.escapeHtml(it.color)}` : '';
        return `${MApp.Util.escapeHtml(it.name)}${colour} (${MApp.Util.formatQty(it.qty)} ${MApp.Util.escapeHtml(it.unit || '')})`;
      }).join(', ');
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(r.vendor || 'No vendor')}</div>
            <div class="mb-card-sub">${itemSummary}</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number">${MApp.Util.formatQty(r.totalQty)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(r.date || '')}</div>
          </div>
        </div>
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-wastage-action="edit" data-wastage-index="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-wastage-action="delete" data-wastage-index="${i}">Delete</button>
        </div>
      </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-wastage-index]').forEach(btn => {
      btn.addEventListener('click', () => {
        // page.rows, not this.filtered -- the indices were emitted while
        // mapping the paged array.
        const record = page.rows[Number(btn.dataset.wastageIndex)];
        if (!record) return;
        if (btn.dataset.wastageAction === 'edit') this.openForm(record);
        else this.deleteWastage(record);
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // Same shape as MApp.Issue: saveWastage has accepted existingWastageId
  // since it was written (it folds the source's separate edit RPC into
  // one optional field), so the server could edit a wastage record while
  // the screen could only delete and retype it.
  async openForm(record) {
    const stale = MApp.Util.openGuard(this);
    this.editingWastageId = record ? record.wastageId : null;
    this._editingRecord = record || null;
    this.lines = record && (record.items || []).length
      ? record.items.map(it => (it.sourceType === 'POOL'
        ? {
          sourceType: 'POOL', name: it.name || '', color: it.color || '', productTag: it.productTag || '',
          unit: 'Pcs', qty: it.qty, reason: it.reason || '', picked: true
        }
        : {
          sourceType: 'ITEM', name: it.name || '', size: it.size || '', unit: it.unit || 'Pcs',
          qty: it.qty, reason: it.reason || ''
        }))
      : [this._blankLine()];

    const titleEl = document.querySelector('#sheet-wastage-form h2');
    if (titleEl) titleEl.textContent = record ? 'Edit Wastage' : 'Log Wastage';
    const label = document.getElementById('wastage-form-save-btn');
    if (label) label.textContent = record ? 'Save Changes' : 'Log Wastage';

    document.getElementById('wastage-form-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-wastage-form');

    const saveBtn = document.getElementById('wastage-form-save-btn');
    if (saveBtn) saveBtn.disabled = true;

    try {
      // Always refetch (not just "if empty") so an item added earlier in
      // this same session shows up in the picker without a page reload --
      // and the pool's colours and Available figures are today's. A pool
      // that will not load leaves Items Stock lines working; the process
      // names are only labels.
      const [itemsRes, poolRes, procRes] = await Promise.all([
        MApp.Api.call('getItemsData'),
        MApp.Api.call('getWarehousePoolData').catch(() => null),
        MApp.Api.callCached('getProcessData').catch(() => null)
      ]);
      if (stale()) return;
      this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
      this.poolLoadFailed = !(poolRes && poolRes.success);
      this.poolBuckets = (poolRes && poolRes.success ? (poolRes.data || []) : [])
        .filter(b => String(b.outputItemName || '').trim() && b.countsTowardTotal !== false);
      this.processNames = {};
      (procRes && procRes.success ? (procRes.data || []) : []).forEach(p => {
        this.processNames[p.processId] = p.processName;
      });
      document.getElementById('wastage-form-body').innerHTML = this._formHtml();
    } catch (err) {
      MApp.Toast.error('Could not load reference data: ' + (err.message || ''));
      this.closeForm();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  closeForm() {
    MApp.Sheet.close('sheet-wastage-form');
  },

  _formHtml() {
    // One template serves create and edit; values are blank on create.
    const r = this._editingRecord || {};
    const v = x => MApp.Util.escapeHtml(x == null ? '' : String(x));
    const date = r.dateRaw ? String(r.dateRaw).slice(0, 10) : MApp.Util.todayInputValue();
    return `
      <div class="mb-field">
        <label for="wastage-form-date">Date</label>
        <input type="date" id="wastage-form-date" value="${v(date)}">
      </div>
      <div class="mb-field">
        <label for="wastage-form-vendor">Vendor (optional)</label>
        <input type="text" id="wastage-form-vendor" value="${v(r.vendor)}">
      </div>

      <div class="mapp-section-label">Items</div>
      <div id="wastage-form-lines">${this._linesHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2" onclick="MApp.Wastage.addLine()">+ Add Item</button>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.Wastage.addLine('POOL')">+ Add from Warehouse Pool</button>

      <div class="mb-field">
        <label for="wastage-form-remarks">Remarks (optional)</label>
        <textarea id="wastage-form-remarks" rows="3">${v(r.remarks)}</textarea>
      </div>
    `;
  },

  _linesHtml() {
    if (this.lines.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No items added yet.</div>';
    const esc = MApp.Util.escapeHtml;
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        ${line.sourceType === 'POOL' ? `
        <div class="mb-card-sub mb-mb-2">From Warehouse Pool</div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Processed item</label>
          <button type="button" class="mb-picker-field${line.name ? '' : ' mb-placeholder'}" onclick="MApp.Wastage.pickPoolItem(${i})">${line.name ? esc(line.name) : 'Choose a processed item...'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Colour</label>
          <button type="button" class="mb-picker-field${line.picked ? '' : ' mb-placeholder'}" onclick="MApp.Wastage.pickPoolBucket(${i})"${line.name ? '' : ' disabled'}>${line.picked ? esc(this._bucketLabel(line.productTag, line.color)) : 'Choose a colour...'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity (pcs)</label>
          <input type="number" inputmode="numeric" min="0" step="1" value="${line.qty === '' ? '' : line.qty}" oninput="MApp.Wastage.updateLine(${i}, 'qty', this.value)">
        </div>` : `
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Item</label>
          <button type="button" class="mb-picker-field${line.name ? '' : ' mb-placeholder'}" onclick="MApp.Wastage.pickLineItem(${i})">${line.name ? esc(line.name) + (line.size ? ` (${esc(line.size)})` : '') : 'Choose an item...'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity</label>
          <input type="number" inputmode="decimal" min="0" step="1" value="${line.qty === '' ? '' : line.qty}" oninput="MApp.Wastage.updateLine(${i}, 'qty', this.value)">
        </div>`}
        <div class="mb-field" style="margin-bottom:0;">
          <label>Reason</label>
          <input type="text" value="${esc(line.reason || '')}" oninput="MApp.Wastage.updateLineText(${i}, 'reason', this.value)">
        </div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.Wastage.removeLine(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  _renderLines() {
    const el = document.getElementById('wastage-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  addLine(sourceType = 'ITEM') {
    this.lines.push(this._blankLine(sourceType));
    this._renderLines();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push(this._blankLine());
    this._renderLines();
  },

  // ── Warehouse Pool lines ─────────────────────────────────────────────
  // A bucket is (Output Item Name, Product Tag, Colour) -- desktop's form
  // keys it the same way, with the same U+241F separator.
  _bucketKey(productTag, color) {
    return `${productTag || ''}␟${color || ''}`;
  },

  _bucketLabel(productTag, color) {
    return [color || 'No colour', productTag ? `Product ${productTag}` : ''].filter(Boolean).join(' · ');
  },

  _bucketsFor(name) {
    const key = String(name || '').trim().toLowerCase();
    return (this.poolBuckets || [])
      .filter(b => String(b.outputItemName).trim().toLowerCase() === key)
      .sort((a, b) => String(a.color || '').localeCompare(String(b.color || ''))
        || String(a.productTag || '').localeCompare(String(b.productTag || '')));
  },

  async pickPoolItem(i) {
    const line = this.lines[i];
    if (!line) return;
    const byName = new Map();
    (this.poolBuckets || []).forEach(b => {
      const name = String(b.outputItemName).trim();
      const entry = byName.get(name.toLowerCase()) || { name, processes: new Set(), available: 0 };
      if (this.processNames[b.processId]) entry.processes.add(this.processNames[b.processId]);
      entry.available += Number(b.availableQty) || 0;
      byName.set(name.toLowerCase(), entry);
    });
    if (!byName.size) {
      MApp.Toast.error(this.poolLoadFailed
        ? 'The Warehouse Pool could not be loaded. Close this form and open it again.'
        : 'There is nothing in the Warehouse Pool to write off.');
      return;
    }
    const items = [...byName.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(e => ({
        value: e.name, label: e.name, sublabel: [...e.processes].join(', '),
        detail: `${MApp.Util.formatQty(e.available)} available`
      }));
    const picked = await MApp.Picker.open({ title: 'Choose a processed item', items, selectedValue: line.name });
    if (!picked || this.lines[i] !== line) return;
    if (picked.value !== line.name) {
      // Another item, other buckets: a colour chosen for the last one would
      // be the wrong shelf.
      line.color = '';
      line.productTag = '';
      line.picked = false;
    }
    line.name = picked.value;
    const buckets = this._bucketsFor(line.name);
    if (buckets.length === 1) {
      line.color = buckets[0].color || '';
      line.productTag = buckets[0].productTag || '';
      line.picked = true;
    }
    this._renderLines();
  },

  async pickPoolBucket(i) {
    const line = this.lines[i];
    if (!line || !line.name) return;
    const buckets = this._bucketsFor(line.name);
    if (!buckets.length) {
      MApp.Toast.error(`"${line.name}" is not in the Warehouse Pool any more.`);
      return;
    }
    const items = buckets.map(b => ({
      value: this._bucketKey(b.productTag, b.color),
      label: b.color || 'No colour',
      sublabel: b.productTag ? `Product ${b.productTag}` : '',
      detail: `${MApp.Util.formatQty(b.availableQty)} available`
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose the colour',
      items,
      selectedValue: line.picked ? this._bucketKey(line.productTag, line.color) : null,
      searchable: items.length > 6
    });
    if (!picked || this.lines[i] !== line) return;
    const bucket = buckets.find(b => this._bucketKey(b.productTag, b.color) === picked.value);
    if (!bucket) return;
    line.color = bucket.color || '';
    line.productTag = bucket.productTag || '';
    line.picked = true;
    this._renderLines();
  },

  updateLine(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = MApp.Util.toNumber(value);
  },

  updateLineText(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = value;
  },

  async pickLineItem(i) {
    if (!this.lines[i]) return;
    const items = (this.items || []).map(it => ({
      value: it.name + '||' + it.size, label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose an item', items, selectedValue: this.lines[i].name + '||' + this.lines[i].size
    });
    if (!picked || !this.lines[i]) return;
    const match = (this.items || []).find(it => (it.name + '||' + it.size) === picked.value);
    this.lines[i].name = match ? match.name : picked.label;
    this.lines[i].size = match ? match.size : '';
    this.lines[i].unit = match ? match.baseUnit : 'Pcs';

    this._renderLines();
  },

  async save() {
    const unpicked = this.lines.find(l => l.sourceType === 'POOL' && l.name && !l.picked);
    if (unpicked) {
      MApp.Toast.error(`Choose which colour of "${unpicked.name}" was wasted.`);
      return;
    }
    const validLines = this.lines.filter(l => l.name && l.qty > 0);
    if (validLines.length === 0) {
      MApp.Toast.error('Add at least one item with a name and quantity greater than zero.');
      return;
    }

    const formData = {
      date: document.getElementById('wastage-form-date')?.value || MApp.Util.todayInputValue(),
      vendor: (document.getElementById('wastage-form-vendor')?.value || '').trim(),
      remarks: (document.getElementById('wastage-form-remarks')?.value || '').trim(),
      items: JSON.stringify(validLines.map(l => (l.sourceType === 'POOL'
        ? {
          sourceType: 'POOL', name: l.name, color: l.color || '', productTag: l.productTag || '',
          unit: 'Pcs', qty: l.qty, reason: l.reason || ''
        }
        : {
          sourceType: 'ITEM', name: l.name, size: l.size || '', unit: l.unit || 'Pcs',
          qty: l.qty, reason: l.reason || ''
        })))
    };
    if (this.editingWastageId) formData.existingWastageId = this.editingWastageId;

    const isEdit = !!this.editingWastageId;
    const saveBtn = document.getElementById('wastage-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

    // The server's own message, not a fixed one: a write-off taking more
    // than the pool holds saves with a Warning in it, and the operator
    // should see that rather than a plain "logged" (the Log Lot form shows
    // its pool warning the same way).
    const res = await MApp.Util.mutateSimple('saveWastage', [formData], null);
    if (res.success) {
      const message = res.message || (isEdit ? 'Wastage updated.' : 'Wastage logged.');
      (String(message).includes('Warning') ? MApp.Toast.error : MApp.Toast.success).call(MApp.Toast, message);
      this.closeForm();
      this.open();
      return;
    }
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = isEdit ? 'Save Changes' : 'Log Wastage'; }
  },

  async deleteWastage(record) {
    if (!MApp.Util.confirmDelete(record.wastageId)) return;
    const res = await MApp.Util.mutateSimple('deleteWastageBulk', [[record.wastageId]], 'Wastage record deleted.');
    if (res.success) this.open();
  }
};
// ================================================================
// ITEMS LOOKUP (More tab) — read-only search sheet over the full item
// master, for a quick "does this item exist / what's it called" check.
// ================================================================
MApp.Items = {
  // deleteItemsBulk keys on {name, size} and skips anything still in
  // use server-side, so a selection that includes a referenced item
  // deletes the rest and reports the skip rather than failing whole.
  SELECT: {
    key: 'items', noun: 'item', plural: 'items',
    method: 'deleteItemsBulk',
    payload: rows => [rows.map(r => ({ name: r.name, size: r.size || '' }))],
    onDone: () => MApp.Items.openLookupSheet()
  },

  // Unit and stock group widen a lookup that previously only saw name,
  // size and narration.
  SEARCH: {
    fields: [
      { key: 'name', weight: 10, label: 'Item' },
      { key: 'size', weight: 6, label: 'Size' },
      { key: 'narration', weight: 4, label: 'Narration' },
      { key: 'baseUnit', weight: 2, label: 'Unit' },
      { key: 'stockGroup', weight: 2, label: 'Group' }
    ]
  },

  items: [],
  filtered: [],
  editingItem: null,
  vendorRows: [],
  photoBase64: null,
  // The shrink of the photo just picked (onPhotoChange), while it runs.
  _photoTask: null,

  // Opened again while it is open -- after an item is saved or deleted
  // from it -- this is a refresh in place (MApp.Util.keepScroll): the
  // search being worked through, the pages shown and the scroll all stay,
  // so adding photos to item after item does not start over at the top.
  async openLookupSheet() {
    const keep = MApp.Sheet.isOpen('sheet-items-lookup');
    const stale = MApp.Util.openGuard(this);
    const listEl = document.getElementById('items-lookup-list');
    if (!keep) {
      const searchInput = document.getElementById('items-lookup-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('items');
      MApp.SearchBox.attach('items-lookup-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Sheet.open('sheet-items-lookup');
    }

    try {
      const res = await MApp.Api.call('getItemsData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.openLookupSheet(), keep);
        return;
      }
      this.items = res.data || [];

      // Stock-on-hand lives in a separate sheet (getStockData), keyed by
      // (name, size) -- fetched alongside items but allowed to fail open:
      // this is a secondary enhancement, not the primary data this screen
      // exists for, so a stock-load failure shouldn't block the lookup
      // itself (items just render without a stock figure).
      try {
        const stockRes = await MApp.Api.call('getStockData');
        if (stockRes && stockRes.success) {
          const stockMap = new Map();
          (stockRes.data || []).forEach(s => {
            stockMap.set(s.name.toLowerCase() + '|' + s.size.toLowerCase(), s);
          });
          this.items.forEach(it => {
            const stock = stockMap.get(it.name.toLowerCase() + '|' + (it.size || '').toLowerCase());
            it.currentStock = stock ? stock.currentStock : null;
            it.isLowStock = stock ? stock.isLowStock : false;
          });
        }
      } catch (stockErr) {
        // Non-critical -- item lookup still works without stock figures.
      }
      if (stale()) return;

      this.filtered = this.searchTerm
        ? MApp.Search.run(MApp.Search.index(this.items, this.SEARCH), this.searchTerm)
        : this.items;
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.openLookupSheet(), keep);
    }
  },

  closeLookupSheet() {
    MApp.Sheet.close('sheet-items-lookup');
  },

  onSearch(term) {
    MApp.Paging.reset('items');
    this.searchTerm = term || '';
    this.filtered = MApp.Search.run(MApp.Search.index(this.items, this.SEARCH), this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('items-lookup-list');
    if (!listEl) return;

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, { title: 'No items found', body: 'Try a different search term.' });
      return;
    }

    // currentStock is null when getStockData() failed or this item/size
    // has no Stock row yet (see openLookupSheet) -- distinct from a real 0.
    const page = MApp.Paging.take('items', this.filtered, () => this.render());
    MApp.SearchBox.setCount('items-lookup-search', page.shown, page.total, page.meta);
    listEl.innerHTML = page.rows.map((it, i) => `
      <div class="mb-card">
        <div class="mb-card-row">
          <div class="mb-item-ident">
            ${it.image ? `
            <button type="button" class="mb-item-thumb" data-item-action="photo" data-edit-item="${i}" aria-label="View photo of ${MApp.Util.escapeHtml(it.name)}">
              <img alt="" loading="lazy" decoding="async" data-photo-row="${i}">
            </button>` : ''}
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(it.name)}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(it.size || 'No size')}${it.narration ? ' · ' + MApp.Util.escapeHtml(it.narration) : ''}</div>
            </div>
          </div>
          ${it.currentStock !== null && it.currentStock !== undefined ? `
          <div style="text-align:right;">
            <div class="mb-card-number${it.isLowStock ? ' mb-alert' : ''}">${MApp.Util.formatQty(it.currentStock)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(it.baseUnit)}</div>
          </div>` : `<div class="mb-card-sub">${MApp.Util.escapeHtml(it.baseUnit)}</div>`}
        </div>
        ${it.isLowStock ? '<div class="mb-mt-2"><span class="mb-chip mb-chip-lowstock">Low stock</span></div>' : ''}
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-item-action="edit" data-edit-item="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-item-action="processes" data-edit-item="${i}">Used in</button>
        </div>
      </div>
    `).join('') + MApp.Paging.moreHtml(page);

    // `image` is the photo's address (/erp/item-photo/<id>?v=...), fetched
    // only for a card on screen and then kept by the browser. It was a data:
    // URL of tens of thousands of characters until 2026-11-03, which is why
    // it is assigned here rather than written into the markup above.
    listEl.querySelectorAll('img[data-photo-row]').forEach(img => {
      const item = page.rows[Number(img.dataset.photoRow)];
      if (item && item.image) img.src = MApp.Util.photoThumbUrl(item.image);
    });

    listEl.querySelectorAll('[data-edit-item]').forEach(btn => {
      btn.addEventListener('click', () => {
        // page.rows, not this.filtered -- the indices were emitted while
        // mapping the paged array.
        const item = page.rows[Number(btn.dataset.editItem)];
        if (!item) return;
        if (btn.dataset.itemAction === 'processes') MApp.ItemProcesses.open(item);
        else if (btn.dataset.itemAction === 'photo') MApp.PhotoViewer.open(item.image, this._photoTitle(item));
        else this.openForm(item);
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // ── Add/Edit (Phase 1) ──────────────────────────────────────────────
  openForm(item) {
    this.editingItem = item || null;
    // Vendors saved without a rate come back with a blank one. saveItem
    // replaces the whole list, so one left off the form is deleted by the
    // next save.
    this.vendorRows = item ? [
      ...(Array.isArray(item.vendors) ? item.vendors : []).map(v => ({ vendor: v.vendor, rate: v.rate })),
      ...(Array.isArray(item.unpricedVendors) ? item.unpricedVendors : []).map(vendor => ({ vendor, rate: '' }))
    ] : [];
    this.photoBase64 = item ? (item.image || null) : null;
    this._photoTask = null;

    const titleEl = document.getElementById('item-form-title');
    if (titleEl) titleEl.textContent = item ? 'Edit Item' : 'Add Item';

    this._renderForm();

    const deleteBtn = document.getElementById('item-form-delete-btn');
    if (deleteBtn) deleteBtn.classList.toggle('mb-hidden', !item);
    const saveBtn = document.getElementById('item-form-save-btn');
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }

    MApp.Sheet.open('sheet-item-form');
  },

  closeForm() {
    MApp.Sheet.close('sheet-item-form');
  },

  _renderForm() {
    const body = document.getElementById('item-form-body');
    if (!body) return;
    const it = this.editingItem || {};
    // Two photo inputs, because Chrome on Android 14 and later answers a
    // plain image input with the gallery picker alone, with no way to the
    // camera. capture= goes straight to the camera; the other keeps the
    // gallery.
    body.innerHTML = `
      <fieldset class="mb-field">
        <legend>Photo</legend>
        <div id="item-form-photo"></div>
        <input type="file" accept="image/*" capture="environment" id="item-form-photo-camera" hidden aria-label="Take photo" onchange="MApp.Items.onPhotoChange(this.files[0]); this.value = '';">
        <input type="file" accept="image/*" id="item-form-photo-gallery" hidden aria-label="Choose photo from gallery" onchange="MApp.Items.onPhotoChange(this.files[0]); this.value = '';">
      </fieldset>
      <div class="mb-field">
        <label for="item-form-name">Item Name</label>
        <input type="text" id="item-form-name" value="${MApp.Util.escapeHtml(it.name || '')}">
      </div>
      <div class="mb-field">
        <label for="item-form-size">Size</label>
        <input type="text" id="item-form-size" value="${MApp.Util.escapeHtml(it.size || '')}">
      </div>
      <div class="mb-field">
        <label for="item-form-narration">Narration</label>
        <input type="text" id="item-form-narration" value="${MApp.Util.escapeHtml(it.narration || '')}">
      </div>
      <div class="mb-field">
        <label for="item-form-spec">Specification</label>
        <input type="text" id="item-form-spec" value="${MApp.Util.escapeHtml(it.specification || '')}">
      </div>
      <div class="mb-field">
        <label for="item-form-remarks">Remarks</label>
        <textarea id="item-form-remarks" rows="2">${MApp.Util.escapeHtml(it.remarks || '')}</textarea>
      </div>
      <div class="mb-field">
        <label for="item-form-base-unit">Base Unit</label>
        <input type="text" id="item-form-base-unit" value="${MApp.Util.escapeHtml(it.baseUnit || 'Pcs')}">
      </div>
      <div class="mb-field">
        <label for="item-form-purchase-unit">Purchase Unit</label>
        <input type="text" id="item-form-purchase-unit" value="${MApp.Util.escapeHtml(it.purchaseUnit || '')}" placeholder="Same as base unit">
      </div>
      <div class="mb-field">
        <label for="item-form-weight">Weight per Base Unit</label>
        <input type="number" id="item-form-weight" inputmode="decimal" min="0" step="any" value="${it.weightPerBaseUnit != null ? it.weightPerBaseUnit : ''}">
      </div>
      ${!this.editingItem ? `
      <div class="mb-field">
        <label for="item-form-initial-stock">Initial Stock</label>
        <input type="number" id="item-form-initial-stock" inputmode="decimal" min="0" step="any" placeholder="0">
      </div>` : ''}
      <div class="mapp-section-label mb-mt-4">Vendors &amp; Rates</div>
      <div id="item-form-vendor-rows">${this._vendorRowsHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2" onclick="MApp.Items.addVendorRow()">+ Add Vendor &amp; Rate</button>
    `;
    this._renderPhotoField();
  },

  _vendorRowsHtml() {
    if (this.vendorRows.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-4">No vendors linked yet.</div>';
    return this.vendorRows.map((row, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Vendor Name</label>
          <input type="text" value="${MApp.Util.escapeHtml(row.vendor || '')}" oninput="MApp.Items.updateVendorRow(${i}, 'vendor', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Rate (optional)</label>
          <input type="number" inputmode="decimal" min="0" step="any" value="${row.rate != null ? row.rate : ''}" oninput="MApp.Items.updateVendorRow(${i}, 'rate', this.value)">
        </div>
        <button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.Items.removeVendorRow(${i})">Remove</button>
      </div>
    `).join('');
  },

  addVendorRow() {
    this.vendorRows.push({ vendor: '', rate: '' });
    const el = document.getElementById('item-form-vendor-rows');
    if (el) el.innerHTML = this._vendorRowsHtml();
  },

  removeVendorRow(i) {
    this.vendorRows.splice(i, 1);
    const el = document.getElementById('item-form-vendor-rows');
    if (el) el.innerHTML = this._vendorRowsHtml();
  },

  updateVendorRow(i, key, value) {
    if (!this.vendorRows[i]) return;
    // A cleared rate stays blank rather than turning into a 0 that the next
    // redraw of the rows would show.
    this.vendorRows[i][key] = key === 'rate' && value !== '' ? MApp.Util.toNumber(value) : value;
  },

  // The form's photo, which opens full size on a tap, and what can be done
  // to it. A data: URL, so the <img> gets its src from _renderPhotoField
  // rather than through this markup.
  _photoFieldHtml() {
    const cameraIcon = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
    const galleryIcon = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';
    return `
      ${this.photoBase64 ? `
      <div class="mb-item-photo-current">
        <button type="button" class="mb-item-thumb mb-item-photo-preview" aria-label="View photo" onclick="MApp.Items.viewFormPhoto()">
          <img id="item-form-photo-preview" alt="">
        </button>
        <button type="button" class="mb-btn-text" style="color:var(--mb-enamel-red-ink);" onclick="MApp.Items.removePhoto()">Remove photo</button>
      </div>` : ''}
      <div class="mb-item-photo-actions">
        <button type="button" class="mb-btn mb-btn-secondary" onclick="document.getElementById('item-form-photo-camera').click()">${cameraIcon}Take photo</button>
        <button type="button" class="mb-btn mb-btn-secondary" onclick="document.getElementById('item-form-photo-gallery').click()">${galleryIcon}Gallery</button>
      </div>`;
  },

  _renderPhotoField() {
    const el = document.getElementById('item-form-photo');
    if (!el) return;
    el.innerHTML = this._photoFieldHtml();
    const preview = document.getElementById('item-form-photo-preview');
    if (preview && this.photoBase64) preview.src = this.photoBase64;
  },

  // A camera photo is several MB; it is shrunk to 800px before it goes
  // anywhere (see resizeImageToBase64), which takes a moment on a slow
  // phone. saveItem waits for it, so a Save tapped straight after the
  // camera closes still sends the photo.
  onPhotoChange(file) {
    if (!file) return Promise.resolve();
    const task = MApp.Util.resizeImageToBase64(file, 800).then(dataUrl => {
      // Superseded: another photo was picked, the photo removed, or the
      // form reopened on a different item while this one was shrinking.
      if (this._photoTask !== task) return;
      this.photoBase64 = dataUrl;
      this._renderPhotoField();
    }, err => {
      if (this._photoTask === task) MApp.Toast.error(err.message || 'Could not read that photo.');
    }).finally(() => {
      if (this._photoTask === task) this._photoTask = null;
    });
    this._photoTask = task;
    return task;
  },

  removePhoto() {
    this.photoBase64 = null;
    this._photoTask = null;
    this._renderPhotoField();
  },

  viewFormPhoto() {
    if (!this.photoBase64) return;
    const name = (document.getElementById('item-form-name')?.value || '').trim();
    const size = (document.getElementById('item-form-size')?.value || '').trim();
    MApp.PhotoViewer.open(this.photoBase64, this._photoTitle({ name: name || 'New item', size }));
  },

  _photoTitle(item) {
    return item.size ? `${item.name} · ${item.size}` : item.name;
  },

  async saveItem() {
    const name = (document.getElementById('item-form-name')?.value || '').trim();
    if (!name) { MApp.Toast.error('Enter an item name.'); return; }

    const saveBtn = document.getElementById('item-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    if (this._photoTask) await this._photoTask;

    const formData = {
      itemName: name,
      itemSize: (document.getElementById('item-form-size')?.value || '').trim(),
      itemNarration: (document.getElementById('item-form-narration')?.value || '').trim(),
      itemSpec: (document.getElementById('item-form-spec')?.value || '').trim(),
      itemRemarks: (document.getElementById('item-form-remarks')?.value || '').trim(),
      itemBaseUnit: (document.getElementById('item-form-base-unit')?.value || '').trim() || 'Pcs',
      itemPurchaseUnit: (document.getElementById('item-form-purchase-unit')?.value || '').trim(),
      itemWeightPerBaseUnit: MApp.Util.toNumber(document.getElementById('item-form-weight')?.value),
      vendors: JSON.stringify(this.vendorRows.filter(r => r.vendor))
    };
    if (this.photoBase64) formData.itemImage = this.photoBase64;
    if (this.editingItem) {
      formData.originalName = this.editingItem.name;
      formData.originalSize = this.editingItem.size || '';
    } else {
      const initialStockEl = document.getElementById('item-form-initial-stock');
      if (initialStockEl && initialStockEl.value !== '') formData.itemInitialStock = MApp.Util.toNumber(initialStockEl.value);
    }

    // A name/size collision with a DIFFERENT existing item comes back as an
    // ordinary {success:false} here (data.mergeable, per saveItem's own
    // contract) -- mutateSimple's generic failure toast already surfaces
    // the server's message, and per this phase's scope decision, mobile
    // stops there rather than offering a merge flow (that stays a desktop
    // task, same as the other complex/rare screens in the hybrid plan).
    const res = await MApp.Util.mutateSimple('saveItem', [formData], 'Item saved.');
    if (res.success) {
      this.closeForm();
      this.openLookupSheet();
      return;
    }
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
  },

  async deleteItem() {
    if (!this.editingItem) return;
    if (!MApp.Util.confirmDelete(this.editingItem.name)) return;

    const res = await MApp.Util.mutateSimple('deleteItem', [this.editingItem.name, this.editingItem.size || ''], 'Item deleted.');
    if (res.success) {
      this.closeForm();
      this.openLookupSheet();
    }
  }
};

// ================================================================
// PHOTO VIEWER — an item's photo filling the screen, opened by a tap on
// it in the Items list or the item form. A sheet like the rest, so Back,
// Escape and a swipe down on its header close it, as does a tap on the
// photo; it sits above every other sheet because it opens over the form.
// ================================================================
MApp.PhotoViewer = {
  _onChange: null,

  // `opts.onChange`, when given, puts a "Change photo" button under the
  // photo (an inspection row whose item the inspector may re-photograph);
  // it closes the viewer and calls back.
  open(src, title, opts) {
    const img = document.getElementById('photo-viewer-img');
    if (!src || !img) return;
    img.src = src;
    img.alt = title ? `Photo of ${title}` : 'Photo';
    const titleEl = document.getElementById('photo-viewer-title');
    if (titleEl) titleEl.textContent = title || 'Photo';
    this._onChange = (opts && opts.onChange) || null;
    const footer = document.getElementById('photo-viewer-footer');
    if (footer) footer.hidden = !this._onChange;
    MApp.Sheet.open('sheet-photo-viewer');
  },

  close() {
    MApp.Sheet.close('sheet-photo-viewer');
  },

  change() {
    const onChange = this._onChange;
    this.close();
    if (onChange) onChange();
  }
};

// ================================================================
// RATES — what each vendor charges for an item (asked 2026-12-06, for
// Admin and Super Admin). Search finds an item by its name, size,
// narration or a vendor's name; a tap compares its vendors.
//
// rates_service.getItemRates does the joining: every goods bill line, PO
// line and Items Master vendor rate, per the unit the item is bought in,
// before GST. A vendor's place is set by its latest purchase, its newest
// bill or PO, and the cheapest of those is the item's lowest rate (the
// owner's choice); its Items Master rate is shown beside it and never
// decides. Each purchase shows the date on the document and, when it was
// entered on a later day, that day as well (asked 2026-12-06).
// ================================================================
MApp.Rates = {
  SEARCH: {
    fields: [
      { key: 'name', weight: 10, label: 'Item' },
      { key: 'size', weight: 6, label: 'Size' },
      { key: 'vendorNames', weight: 5, label: 'Vendor' },
      { key: 'narration', weight: 4, label: 'Narration' },
      { key: 'unit', weight: 1, label: 'Unit' }
    ]
  },
  items: [],
  filtered: [],
  searchTerm: '',
  current: null,
  _index: null,

  // Opened again while it is open, this refreshes in place: the search,
  // the pages shown and the scroll all stay.
  async open() {
    const keep = MApp.Sheet.isOpen('sheet-rates');
    const stale = MApp.Util.openGuard(this);
    const listEl = document.getElementById('rates-list');
    if (!keep) {
      const input = document.getElementById('rates-search');
      if (input) input.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('rates');
      MApp.SearchBox.attach('rates-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Sheet.open('sheet-rates');
    }
    try {
      const res = await MApp.Api.call('getItemRates');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.open(), keep);
        return;
      }
      this.items = (res.data && res.data.items) || [];
      this._index = MApp.Search.index(this.items, this.SEARCH);
      this.filtered = this._filter();
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.open(), keep);
    }
  },

  close() {
    MApp.Sheet.close('sheet-rates');
  },

  _filter() {
    return this.searchTerm ? MApp.Search.run(this._index, this.searchTerm) : this.items;
  },

  onSearch(term) {
    MApp.Paging.reset('rates');
    this.searchTerm = term || '';
    if (!this._index) return; // still loading: the load filters by it
    this.filtered = this._filter();
    this.render();
  },

  render() {
    const listEl = document.getElementById('rates-list');
    if (!listEl) return;
    const page = MApp.Paging.take('rates', this.filtered, () => this.render());
    if (this.filtered.length === 0) {
      MApp.SearchBox.setCount('rates-search', null);
      MApp.Util.renderEmpty(listEl, this.items.length
        ? { title: 'No rates found', body: 'Try a different item, size or vendor.' }
        : { title: 'No rates yet', body: 'Rates come from bills, POs and the vendor rates in Items Master.' });
      return;
    }
    MApp.SearchBox.setCount('rates-search', page.shown, page.total, page.meta);
    const e = MApp.Util.escapeHtml;
    listEl.innerHTML = page.rows.map((it, i) => {
      return this._cardHtml(it, i, e);
    }).join('') + MApp.Paging.moreHtml(page);
    listEl.querySelectorAll('[data-rate-item]').forEach(btn => {
      btn.addEventListener('click', () => {
        const item = page.rows[Number(btn.dataset.rateItem)];
        if (item) this.openItem(item);
      });
    });
  },

  _plural(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
  },

  // One item: its lowest latest purchase and who charged it, or -- for one
  // never bought -- its lowest Items Master rate, said to be a quote.
  _cardHtml(it, i, e) {
    const ident = [it.size, it.narration].filter(Boolean).map(e).join(' · ');
    const bought = it.lowestRate !== null && it.lowestRate !== undefined;
    const last = it.purchases[0];
    const lines = bought
      ? [
        `Lowest: ${e(it.lowestVendor)} · ${this._plural(it.vendors.length, 'vendor')}`,
        `Last bought ${e(last.date)} from ${e(last.vendor)}${this._sincePreviousHtml(it.lastChangePct)}`
      ]
      : [`Not bought yet · ${this._plural(it.vendors.length, 'vendor')} in Items Master`];
    return `
      <button type="button" class="mb-card mb-card-tappable mb-rate-card" data-rate-item="${i}">
        <span class="mb-card-row">
          <span class="mb-rate-ident">
            <span class="mb-card-title">${e(it.name)}</span>
            ${ident ? `<span class="mb-card-sub">${ident}</span>` : ''}
          </span>
          <span class="mb-rate-figure">
            <span class="mb-card-number">${MApp.Util.formatCurrency(bought ? it.lowestRate : it.lowestQuoteRate)}</span>
            <span class="mb-card-sub">per ${e(it.unit)}${bought ? '' : ', quoted'}</span>
          </span>
        </span>
        ${lines.map(line => `<span class="mb-card-sub mb-rate-line">${line}</span>`).join('')}
      </button>`;
  },

  // A vendor's latest purchase against its one before: "▲ 4.0% dearer".
  // Dearer is red and cheaper green; the arrow is for the eye, the words
  // for everyone. '' for no change, or nothing to compare with.
  _changeHtml(pct) {
    if (!pct) return '';
    const up = pct > 0;
    return `<span class="${up ? 'mb-rate-up' : 'mb-rate-down'}"><span aria-hidden="true">${up ? '▲' : '▼'}</span> ${Math.abs(pct).toFixed(1)}% ${up ? 'dearer' : 'cheaper'}</span>`;
  },

  // After "Last bought ... from <vendor>" on a card.
  _sincePreviousHtml(pct) {
    if (pct === null || pct === undefined) return '';
    return pct === 0 ? ', the same as their previous' : `, ${this._changeHtml(pct)} than their previous`;
  },

  // ── One item ────────────────────────────────────────────────────────
  openItem(item) {
    this.current = item;
    MApp.Paging.reset('rateHistory');
    const title = document.getElementById('rate-item-title');
    if (title) title.textContent = item.name;
    this.renderItem();
    MApp.Sheet.open('sheet-rate-item');
    const body = document.getElementById('rate-item-body');
    if (body) body.scrollTop = 0;
  },

  closeItem() {
    MApp.Sheet.close('sheet-rate-item');
  },

  renderItem() {
    const it = this.current;
    const body = document.getElementById('rate-item-body');
    if (!it || !body) return;
    const e = MApp.Util.escapeHtml;
    const ident = [it.size, it.narration].filter(Boolean).map(e).join(' · ');
    const cheapest = it.vendors.length && it.vendors[0].latest !== null ? it.purchases[it.vendors[0].latest] : null;
    const lowest = cheapest ? cheapest.ratePerBaseUnit : null;
    const perBase = it.basePerUnit !== 1 ? ` (${MApp.Util.formatQty(it.basePerUnit)} ${e(it.baseUnit)})` : '';
    const page = MApp.Paging.take('rateHistory', it.purchases, () => this.renderItem());
    // "Show more" closes the history card, inside it.
    const history = page.rows.map(p => {
      return this._purchaseHtml(it, p, e);
    }).join('') + MApp.Paging.moreHtml(page);
    body.innerHTML = `
      ${ident ? `<div class="mb-card-sub">${ident}</div>` : ''}
      <p class="mb-rate-note">Rates per ${e(it.unit)}${perBase}, before GST. Vendors are ranked by their latest bill or PO.</p>
      <h3 class="mb-rate-heading">Vendors</h3>
      <div class="mb-rate-vendors" role="list">${it.vendors.map(v => this._vendorHtml(it, v, lowest, e)).join('')}</div>
      <h3 class="mb-rate-heading">Purchases${it.purchases.length ? ` (${it.purchases.length})` : ''}</h3>
      ${it.purchases.length
    ? `<div class="mb-rate-history">${history}</div>`
    : '<p class="mb-field-hint">No bill or PO for this item yet. The rates above are the vendors\' rates in Items Master.</p>'}`;
  },

  _docLabel(p, e) {
    return `${p.source === 'bill' ? 'Bill' : 'PO'} ${e(p.number)}`;
  },

  // "dated 12/11/2026", and the day it went into the ERP when that was later.
  _datesHtml(p, e) {
    const entered = p.enteredIso && p.enteredIso !== p.dateIso ? ` · entered ${e(p.enteredOn)}` : '';
    return `${e(p.date)}${entered}`;
  },

  _vendorHtml(it, v, lowest, e) {
    const money = value => MApp.Util.formatCurrency(value);
    const latest = v.latest !== null ? it.purchases[v.latest] : null;
    const master = v.masterRate !== null && v.masterRate !== undefined;
    if (!latest) {
      const saved = it.masterSavedOn ? ` · item saved ${e(it.masterSavedOn)}` : '';
      return `
        <div class="mb-rate-vendor" role="listitem">
          <div class="mb-card-row">
            <span class="mb-rate-vendor-name">${e(v.vendor)}</span>
            <span class="mb-rate-amount">${money(v.masterRate)}</span>
          </div>
          <div class="mb-card-sub">Items Master rate${saved}</div>
          <div class="mb-card-sub">No bill or PO from this vendor yet</div>
        </div>`;
    }
    const isLowest = lowest !== null && latest.ratePerBaseUnit <= lowest;
    const diff = lowest ? ((latest.ratePerBaseUnit - lowest) / lowest) * 100 : 0;
    const badge = isLowest
      ? '<span class="mb-chip mb-chip-completed">Lowest</span>'
      : `<span class="mb-rate-diff">+${diff.toFixed(1)}%</span>`;
    const previous = v.previous !== null ? it.purchases[v.previous] : null;
    const now = v.changePct === 0 ? ' · the same now' : v.changePct ? ` · now ${this._changeHtml(v.changePct)}` : '';
    const change = previous
      ? `<div class="mb-card-sub">Previous ${money(previous.rate)} on ${e(previous.date)}${now}</div>`
      : '';
    return `
      <div class="mb-rate-vendor${isLowest ? ' is-lowest' : ''}" role="listitem">
        <div class="mb-card-row">
          <span class="mb-rate-vendor-name">${e(v.vendor)}</span>
          <span class="mb-rate-figure">
            <span class="mb-rate-amount">${money(latest.rate)}</span>
            ${badge}
          </span>
        </div>
        <div class="mb-card-sub">Latest: ${this._docLabel(latest, e)} · ${this._datesHtml(latest, e)} · ${this._plural(v.purchaseCount, 'purchase')}</div>
        ${change}
        ${master ? `<div class="mb-card-sub">Items Master rate ${money(v.masterRate)}</div>` : ''}
      </div>`;
  },

  // One bill or PO line: what was entered on it (quantity, unit, price as
  // typed) and the rate that makes, per the unit the item is shown in.
  _purchaseHtml(it, p, e) {
    const asEntered = `${MApp.Util.formatQty(p.qty)} ${e(p.unit)} at ${MApp.Util.formatCurrency(p.price)}`;
    const narration = p.narration ? ` · ${e(p.narration)}` : '';
    return `
      <div class="mb-rate-row">
        <div class="mb-rate-row-main">
          <div><strong>${this._docLabel(p, e)}</strong> · ${e(p.vendor)}</div>
          <div class="mb-card-sub">${this._datesHtml(p, e)}</div>
          <div class="mb-card-sub">${asEntered}${narration}</div>
        </div>
        <span class="mb-rate-amount">${MApp.Util.formatCurrency(p.rate)}</span>
      </div>`;
  }
};

// ================================================================
// DIRECTORY (read-only) — shared by Vendors/Clients/Contractors, one
// sheet instance reused across all 3 (see sheet-directory in
// mobile_views.html): the 3 desktop list APIs are structurally identical
// (name, contact, address, gstin/gstPan, remarks) and none of them
// returns a pre-computed "outstanding" figure -- that's a client-side
// calculation on desktop (e.g. App.Vendor.calculateLedgerAndPending)
// built from separate PO/Bill/Return/Payment reads, out of scope for
// this read-only first pass. Contact renders as a tel: link.
// ================================================================
MApp.Directory = {
  // Address was not searchable, so a vendor could not be found by the town
  // they are in -- which is often all anyone remembers.
  SEARCH: {
    fields: [
      { key: 'name', weight: 10, label: 'Name' },
      { key: 'contact', weight: 6, label: 'Contact' },
      { key: 'address', weight: 3, label: 'Address' },
      { key: 'gstin', weight: 3, label: 'GSTIN' }
    ]
  },

  // Phase 1 (mobile-parity): saveMethod/deleteMethod/nameFormKey/identityKey/
  // fields turn this same read-only config into a create+edit+delete driver
  // for sheet-entity-form -- `fields` excludes the name field itself (every
  // type has one, rendered separately in openForm) and maps 1:1 onto each
  // save RPC's form_data keys (confirmed against items_service.py's siblings:
  // vendors_service/clients_service/contractors_service all take flat
  // name+contact+address+…+remarks, no Select2/nested structure).
  CONFIGS: {
    vendor: {
      title: 'Vendors', api: 'getVendorsData', emptyBody: 'No vendors registered yet.',
      saveMethod: 'saveVendor', deleteMethod: 'deleteVendor',
      nameFormKey: 'vendorName', identityKey: 'originalVendorName',
      fields: [
        { key: 'contact', label: 'Contact Number' },
        { key: 'gstin', label: 'GSTIN' },
        { key: 'address', label: 'Address', multiline: true },
        { key: 'remarks', label: 'Remarks', multiline: true }
      ]
    },
    client: {
      title: 'Clients', api: 'getClientsData', emptyBody: 'No clients registered yet.',
      saveMethod: 'saveClient', deleteMethod: 'deleteClient',
      nameFormKey: 'clientName', identityKey: 'originalClientName',
      fields: [
        { key: 'contact', label: 'Contact Number' },
        { key: 'gstin', label: 'GSTIN' },
        { key: 'address', label: 'Address', multiline: true },
        { key: 'remarks', label: 'Remarks', multiline: true }
      ]
    },
    contractor: {
      title: 'Contractors', api: 'getContractorsData', emptyBody: 'No contractors registered yet.',
      saveMethod: 'saveContractor', deleteMethod: 'deleteContractor',
      nameFormKey: 'contractorName', identityKey: 'originalContractorName',
      fields: [
        { key: 'contact', label: 'Contact Number' },
        { key: 'gstPan', label: 'GST / PAN' },
        { key: 'address', label: 'Address', multiline: true },
        { key: 'remarks', label: 'Remarks', multiline: true }
      ]
    }
  },
  type: null,
  items: [],
  filtered: [],
  searchTerm: '',
  editingRecord: null,
  _rateContractor: null,
  _paymentContractor: null,

  async open(type) {
    const cfg = this.CONFIGS[type];
    if (!cfg) return;
    this.type = type;

    const titleEl = document.getElementById('directory-title');
    if (titleEl) titleEl.textContent = cfg.title;
    const fabLabelEl = document.getElementById('directory-fab-label');
    if (fabLabelEl) fabLabelEl.textContent = 'Add ' + cfg.title.replace(/s$/, '');

    const listEl = document.getElementById('directory-list');
    const searchInput = document.getElementById('directory-search');
    if (searchInput) {
      searchInput.value = '';
      searchInput.placeholder = `Search ${cfg.title.toLowerCase()}...`;
    }
    this.searchTerm = '';
    MApp.SearchBox.attach('directory-search', term => this.onSearch(term));
    MApp.Util.renderSkeleton(listEl, 5);
    MApp.Sheet.open('sheet-directory');

    try {
      const res = await MApp.Api.call(cfg.api);
      if (!res || !res.success) {
        MApp.Util.renderError(listEl, res && res.message, () => this.open(type));
        return;
      }
      this.items = this._normalize(type, res.data || []);
      this.filtered = this.items;
      this.render();

      // Contractors only, and after the list is already on screen: the
      // overview is a nicety and must never delay the thing it sits above.
      if (type === 'contractor') {
        const html = await MApp.ContractorDetail.overviewHtml();
        const listEl = document.getElementById('directory-list');
        if (html && listEl && this.type === 'contractor') {
          listEl.insertAdjacentHTML('afterbegin', html);
        }
      }
    } catch (err) {
      MApp.Util.renderError(listEl, err && err.message, () => this.open(type));
    }
  },

  // Contractors' own records use contractorName, not name (getContractorsData
  // -- confirmed in Round M3's pickAssignedTo fix). Vendors/Clients already
  // use name directly. Normalizing here keeps render()/onSearch() identical
  // across all 3 types, matching source's own "structurally identical" design
  // intent -- source itself only worked for vendor/client since it read
  // e.name unconditionally, and would have shown blank contractor names.
  _normalize(type, records) {
    if (type !== 'contractor') return records;
    return records.map(c => ({ ...c, name: c.contractorName }));
  },

  // One sheet serves vendors, clients and contractors, so unlike every
  // other screen's static SELECT this one is built per open(): the bulk
  // method and the noun both depend on which type is showing. All three
  // RPCs take a plain array of names, which is what deleteVendor /
  // deleteClient / deleteContractor already send for one.
  BULK_METHODS: {
    vendor: 'deleteVendorsBulk',
    client: 'deleteClientsBulk',
    contractor: 'deleteContractorsBulk'
  },

  _selectConfig() {
    const cfg = this.CONFIGS[this.type] || {};
    const singular = (cfg.title || 'entry').replace(/s$/, '').toLowerCase();
    return {
      key: 'directory-' + this.type,
      noun: singular,
      plural: singular + 's',
      method: this.BULK_METHODS[this.type],
      payload: rows => [rows.map(r => r.name)],
      onDone: () => MApp.Directory.open(MApp.Directory.type)
    };
  },

  close() {
    MApp.Sheet.close('sheet-directory');
  },

  onSearch(term) {
    MApp.Paging.reset('directory');
    this.searchTerm = term || '';
    this.filtered = MApp.Search.run(MApp.Search.index(this.items, this.SEARCH), this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('directory-list');
    if (!listEl) return;
    const cfg = this.CONFIGS[this.type] || {};

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: `No ${(cfg.title || 'entries').toLowerCase()} found`,
        body: this.items.length === 0 ? (cfg.emptyBody || 'None recorded yet.') : 'Try a different search term.'
      });
      return;
    }

    const page = MApp.Paging.take('directory', this.filtered, () => this.render());
    MApp.SearchBox.setCount('directory-search', page.shown, page.total, page.meta);
    listEl.innerHTML = page.rows.map(e => {
      const contactHtml = e.contact
        ? `<a href="tel:${MApp.Util.escapeHtml(e.contact)}" onclick="event.stopPropagation()">${MApp.Util.escapeHtml(e.contact)}</a>`
        : 'No contact on file';
      // Contractors get 2 extra quick-add actions (Rate/Payment) alongside
      // Edit; Vendors/Clients just get Edit. Kept as separate <button>s
      // (not a tappable card) so nothing here nests interactive content.
      const actions = this.type === 'contractor'
        // "Account" leads, because reading the balance is what an
        // operator opens a contractor for -- and until now it was the one
        // thing they could not do. The three quick-adds stay, but the
        // detail sheet offers them too, alongside what they produced.
        ? [['account', 'Account'], ['edit', 'Edit'], ['rate', '+ Rate'], ['charge', '+ Charge'], ['payment', '+ Payment']]
        : (this.type === 'vendor' || this.type === 'client')
          ? [['edit', 'Edit'], ['ledger', 'Ledger']]
          : [['edit', 'Edit']];
      const actionsHtml = actions.map(([action, label]) =>
        `<button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-action="${action}" data-name="${MApp.Util.escapeHtml(e.name)}">${label}</button>`
      ).join('');
      return `
        <div class="mb-card">
          <div class="mb-card-title">${MApp.Util.escapeHtml(MApp.Util.formatNameCase(e.name))}</div>
          <div class="mb-card-sub">${contactHtml}</div>
          ${e.address ? `<div class="mb-card-sub" style="margin-top:2px;">${MApp.Util.escapeHtml(e.address)}</div>` : ''}
          <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">${actionsHtml}</div>
        </div>
      `;
    }).join('') + MApp.Paging.moreHtml(page);

    MApp.Select.enable(listEl, page.rows, this._selectConfig());

    listEl.querySelectorAll('[data-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const record = this.filtered.find(x => x.name === btn.dataset.name);
        if (!record) return;
        if (btn.dataset.action === 'account') MApp.ContractorDetail.open(record.name);
        else if (btn.dataset.action === 'edit') this.openForm(record);
        else if (btn.dataset.action === 'rate') this.openRateSheet(record.name);
        else if (btn.dataset.action === 'charge') this.openExtraChargeSheet(record.name);
        else if (btn.dataset.action === 'payment') this.openPaymentSheet(record.name);
        else if (btn.dataset.action === 'ledger') this.printLedger(record);
      });
    });
  },

  // ── Add/Edit (Phase 1) ──────────────────────────────────────────────
  // ── The vendor and client statements ─────────────────────────────────
  // Desktop prints these from its detail modals, into two templates of its
  // own (#print-vendor-ledger-container, #print-client-ledger-container),
  // by copying the modal's tables across. This used to print the BULK page
  // instead, which is a different document: a blue client ledger under
  // other headings where desktop's is orange, and a vendor ledger whose
  // five column titles sat over eight columns of figures, with no Balance.
  // Now it fills desktop's own templates with the rows desktop's modals
  // draw, so the two shells print one document. There is no modal here to
  // copy from, so the rows are drawn directly -- the same markup, which
  // mobile_print_documents.test.js checks against desktop's own code.
  //
  // The collections are fetched on demand, and only the ones the document
  // needs: loading them on every visit to a directory nobody is printing
  // from is a poor trade on a phone.
  async printLedger(record) {
    const isClient = this.type === 'client';
    MApp.Toast.show('Building the ledger…');
    const ok = r => (r && r.success && r.data) || [];
    let src;
    if (isClient) {
      const [dispatches, orders] = await Promise.all([
        MApp.Api.call('getDispatchData').catch(() => null),
        MApp.Api.call('getClientOrdersData').catch(() => null)
      ]);
      src = { dispatches: ok(dispatches), orders: ok(orders) };
    } else {
      const [pos, bills, returns, issues] = await Promise.all([
        MApp.Api.call('getPOData').catch(() => null),
        MApp.Api.call('getBillData').catch(() => null),
        MApp.Api.call('getReturnData').catch(() => null),
        MApp.Api.call('getIssueData').catch(() => null)
      ]);
      src = { pos: ok(pos), bills: ok(bills), returns: ok(returns), issues: ok(issues) };
    }

    return MApp.Print.chooseAction({
      containerId: isClient ? 'print-client-ledger-container' : 'print-vendor-ledger-container',
      filename: `${isClient ? 'Client' : 'Vendor'}_Ledger_${String(record.name || '').replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      title: isClient ? 'Client Ledger' : 'Vendor Ledger',
      populate: () => (isClient
        ? this._populateClientLedger(record, src)
        : this._populateVendorLedger(record, src))
    });
  },

  _printText(id, value) {
    const el = document.getElementById(id);
    if (el) el.innerText = value;
  },

  _printHtml(id, value) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = value;
  },

  // Desktop's vendors.js#printLedger, field for field: the name as stored
  // (desktop prints the vendor's own spelling, not title case), and '-' or
  // 'No remarks' for whatever is blank.
  _populateVendorLedger(record, src) {
    const { ledger, pendingList } =
      PrintTemplates.vendorLedger(record.name, src, MApp.Print.templateDeps());
    this._printText('print-vendor-name', record.name);
    this._printText('print-vendor-gstin', record.gstin || '-');
    this._printText('print-vendor-contact', record.contact || '-');
    this._printText('print-vendor-address', record.address || '-');
    this._printText('print-vendor-remarks', record.remarks || 'No remarks');
    this._printHtml('print-vendor-ledger-body', this._vendorLedgerRows(ledger));
    this._printHtml('print-vendor-pending-body', this._vendorPendingRows(pendingList));
  },

  // The Ledger Transaction History rows desktop's vendor modal draws
  // (vendors.js#populateLedgerAndPending), which its Print copies into the
  // template's nine columns.
  _vendorLedgerRows(ledger) {
    const esc = MApp.Util.escapeHtml;
    // Zero is a real balance (everything received has gone back), so it
    // prints "0"; a PO moves nothing and prints "-". Negative is shown, not
    // clamped -- more went back than ever came in, which is worth seeing.
    const balanceCell = entry => {
      if (entry.balance === null || entry.balance === undefined) {
        return '<span class="text-muted">-</span>';
      }
      const n = Math.round(MApp.Util.toNumber(entry.balance) * 10000) / 10000;
      return n < 0 ? `<span class="text-danger">${n}</span>` : String(n);
    };

    let lHtml = '';
    ledger.forEach(entry => {
      lHtml += `<tr>
          <td>${esc(entry.dateStr)}</td>
          <td><span class="badge ${entry.badgeClass}">${esc(entry.type)}</span></td>
          <td><strong class="text-dark">${esc(entry.ref)}</strong></td>
          <td><small class="text-muted">${esc(entry.items)}</small></td>
          <td class="text-center text-primary fw-bold">${entry.orderQty || '-'}</td>
          <td class="text-center text-success fw-bold">${entry.incomingQty || '-'}</td>
          <td class="text-center text-danger fw-bold">${entry.outgoingQty || '-'}</td>
          <td class="text-center fw-bold">${balanceCell(entry)}</td>
          <td class="fw-bold text-end">${MApp.Util.formatCurrency(entry.value)}</td>
        </tr>`;
    });
    return lHtml || '<tr><td colspan="9" class="text-center text-muted p-4">No transaction history found.</td></tr>';
  },

  // Over-receipt is its own figure, not a negative pending -- see
  // PrintTemplates.vendorLedger.
  _vendorPendingRows(pendingList) {
    const esc = MApp.Util.escapeHtml;
    let pHtml = '';
    const qty = v => MApp.Util.formatQty(v);
    pendingList.forEach(item => {
      const over = Number(item.over) || 0;
      // Each figure in the PO's own unit (PrintTemplates.vendorLedger).
      const unit = item.unit ? ` ${esc(item.unit)}` : '';
      pHtml += `<tr>
          <td><strong class="text-primary">${esc(item.name)}</strong></td>
          <td>${esc(item.size) || '-'}</td>
          <td class="text-center">${qty(item.ordered)}${unit}</td>
          <td class="text-center">${qty(item.received)}${unit}${over ? ` <small class="text-success fw-bold">+${qty(over)} over</small>` : ''}</td>
          <td class="${item.pending > 0 ? 'text-danger' : 'text-success'} fw-bold text-center">${qty(item.pending)}${unit}</td>
        </tr>`;
    });
    return pHtml || '<tr><td colspan="5" class="text-center text-success fw-bold p-4">No pending orders. All caught up!</td></tr>';
  },

  // Desktop's client.js#printLedger: the name in title case (desktop does
  // that for clients, not vendors), and the three tables its ledger modal
  // draws -- which PrintTemplates.clientLedgerSections builds for both.
  _populateClientLedger(record, src) {
    const s = PrintTemplates.clientLedgerSections(record.name, src, {
      ...MApp.Print.templateDeps(),
      formatQty: v => MApp.Util.formatQty(v),
      piDisplayStatus: o => this._piDisplayStatus(o, src.dispatches)
    });
    this._printText('print-client-name', MApp.Util.formatNameCase(record.name));
    this._printText('print-client-gstin', record.gstin || '-');
    this._printText('print-client-contact', record.contact || '-');
    this._printText('print-client-address', record.address || '-');
    this._printText('print-client-remarks', record.remarks || 'No remarks');
    this._printHtml('print-client-orders-body', s.ordersHtml);
    this._printHtml('print-client-pending-body', s.pendingHtml);
    this._printHtml('print-client-dispatch-body', s.dispatchHtml);
  },

  // Desktop's client.js#calculatePIDisplayStatus -- the badge each order
  // carries on the ledger. `dispatches` is every dispatch, not just this
  // client's: an order's progress is counted against its own number.
  _piDisplayStatus(order, dispatches) {
    if (order.status === 'Cancelled') return { label: 'Cancelled', badgeClass: 'bg-danger' };
    if (order.status === 'Estimate') return { label: 'Estimate', badgeClass: 'bg-secondary' };

    const lines = order.lines || [];
    const totalOrdered = lines.reduce((sum, l) => sum + (Number(l.qty) || 0), 0);
    const totalDispatched = (dispatches || [])
      .filter(d => d.orderNumber === order.orderNumber)
      .reduce((sum, d) => sum + (Number(d.qty) || 0), 0);

    if (totalOrdered > 0 && totalDispatched >= totalOrdered - 0.0001) {
      return { label: 'Dispatched', badgeClass: 'bg-success' };
    }
    if (totalDispatched > 0) {
      return { label: 'Partially Dispatched', badgeClass: 'bg-info' };
    }
    if (lines.some(l => l.productionPushed)) {
      return { label: 'In Production', badgeClass: 'bg-primary' };
    }
    return { label: 'Order Confirmed', badgeClass: 'bg-warning text-dark' };
  },

  // The MApp.Form spec for whichever directory type is showing. `type`
  // per field is what finally gives the contact field a phone keypad:
  // it was type="text" on a card advertised as tap-to-call, while 24
  // numeric fields elsewhere in the app already carried inputmode.
  formSpec() {
    const cfg = this.CONFIGS[this.type] || { fields: [] };
    const singular = (cfg.title || 'Entry').replace(/s$/, '');
    const TYPE_BY_KEY = { contact: 'tel', email: 'email' };
    return {
      id: 'entity-form',
      fields: [
        { key: 'name', label: `${singular} Name`, type: 'text', required: true }
      ].concat((cfg.fields || []).map(f => ({
        key: f.key,
        label: f.label,
        type: f.multiline ? 'multiline' : (TYPE_BY_KEY[f.key] || 'text')
      })))
    };
  },

  openForm(record) {
    const cfg = this.CONFIGS[this.type];
    if (!cfg) return;
    this.editingRecord = record || null;
    const singular = cfg.title.replace(/s$/, '');

    const titleEl = document.getElementById('entity-form-title');
    if (titleEl) titleEl.textContent = record ? `Edit ${singular}` : `Add ${singular}`;

    MApp.Form.render('entity-form-body', this.formSpec(), record || {});

    const deleteBtn = document.getElementById('entity-form-delete-btn');
    if (deleteBtn) deleteBtn.classList.toggle('mb-hidden', !record);
    const saveBtn = document.getElementById('entity-form-save-btn');
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }

    MApp.Sheet.open('sheet-entity-form');
  },

  closeForm() {
    MApp.Sheet.close('sheet-entity-form');
  },

  async saveEntity() {
    const cfg = this.CONFIGS[this.type];
    if (!cfg) return;
    const singular = cfg.title.replace(/s$/, '');
    const spec = this.formSpec();
    const values = MApp.Form.read(spec);
    // Marks the field, keeps the message there, and scrolls to it -- the
    // toast this replaced said "Enter a vendor name." at the bottom of the
    // screen and was gone before a gloved operator had finished reading it.
    if (!MApp.Form.validate(spec, values)) return;

    const formData = { [cfg.nameFormKey]: values.name };
    cfg.fields.forEach(f => { formData[f.key] = values[f.key] || ''; });
    if (this.editingRecord) formData[cfg.identityKey] = this.editingRecord.name;

    const saveBtn = document.getElementById('entity-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

    const res = await MApp.Util.mutateSimple(cfg.saveMethod, [formData], `${singular} saved.`);
    if (res.success) {
      this.closeForm();
      this.open(this.type);
    } else if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
    }
  },

  async deleteEntity() {
    const cfg = this.CONFIGS[this.type];
    if (!cfg || !this.editingRecord) return;
    const singular = cfg.title.replace(/s$/, '');
    if (!MApp.Util.confirmDelete(this.editingRecord.name)) return;

    const res = await MApp.Util.mutateSimple(cfg.deleteMethod, [this.editingRecord.name], `${singular} deleted.`);
    if (res.success) {
      this.closeForm();
      this.open(this.type);
    }
  },

  // ── Contractor quick-add sub-flows (Phase 1) ────────────────────────

  // Process Type options are fetched fresh on open rather than relying on
  // MApp.Production.processTypes -- this sheet must work even if the
  // Production tab was never visited this session. Size reuses
  // MApp.Production.PROCESS_SIZE_LIST directly (no session load needed).
  async _populateRateTypeAndSizeSelects() {
    const typeSelect = document.getElementById('contractor-rate-process-type');
    const sizeSelect = document.getElementById('contractor-rate-size');
    if (!typeSelect || !sizeSelect) return;

    typeSelect.innerHTML = '<option value="">Loading…</option>';
    let types = [];
    try {
      const res = await MApp.Api.call('getProcessTypes');
      types = (res && res.success) ? (res.data || []) : [];
    } catch (err) {
      types = [];
    }
    typeSelect.innerHTML = '<option value="">Choose a Process Type…</option>' +
      types.map(t => `<option value="${MApp.Util.escapeHtml(t.name)}">${MApp.Util.escapeHtml(t.name)}</option>`).join('') +
      '<option value="Dispatch / Logistics">Dispatch / Logistics</option>';

    const sizes = [...MApp.Production.PROCESS_SIZE_LIST, 'General'];
    sizeSelect.innerHTML = '<option value="">Choose a Size…</option>' +
      sizes.map(s => `<option value="${MApp.Util.escapeHtml(s)}">${MApp.Util.escapeHtml(s)}</option>`).join('');
  },

  async openRateSheet(contractorName) {
    this._rateContractor = contractorName;
    const nameEl = document.getElementById('contractor-rate-name');
    if (nameEl) nameEl.value = MApp.Util.formatNameCase(contractorName);
    ['contractor-rate-value', 'contractor-rate-remarks'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    await this._populateRateTypeAndSizeSelects();
    MApp.Sheet.open('sheet-contractor-rate');
  },

  closeRateSheet() {
    MApp.Sheet.close('sheet-contractor-rate');
  },

  async saveRate() {
    const processType = (document.getElementById('contractor-rate-process-type')?.value || '').trim();
    const size = (document.getElementById('contractor-rate-size')?.value || '').trim();
    const rate = MApp.Util.toNumber(document.getElementById('contractor-rate-value')?.value);
    if (!processType || !size) { MApp.Toast.error('Choose a Process Type and Size.'); return; }
    if (!rate || rate <= 0) { MApp.Toast.error('Enter a rate greater than zero.'); return; }

    const formData = {
      contractorName: this._rateContractor,
      processType,
      size,
      ratePerUnit: rate,
      remarks: (document.getElementById('contractor-rate-remarks')?.value || '').trim()
    };

    const saveBtn = document.getElementById('contractor-rate-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('saveContractorRate', [formData], 'Rate saved.');
    if (res.success) this.closeRateSheet();
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Rate'; }
  },

  // ── Contractor Extra Charges (Layer 2, Phase 1 quick-add) ───────────
  openExtraChargeSheet(contractorName) {
    this._extraChargeContractor = contractorName;
    const nameEl = document.getElementById('contractor-extra-charge-name');
    if (nameEl) nameEl.value = MApp.Util.formatNameCase(contractorName);
    ['contractor-extra-charge-service-type', 'contractor-extra-charge-amount', 'contractor-extra-charge-remarks'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    MApp.Sheet.open('sheet-contractor-extra-charge');
  },

  closeExtraChargeSheet() {
    MApp.Sheet.close('sheet-contractor-extra-charge');
  },

  async saveExtraCharge() {
    const serviceType = (document.getElementById('contractor-extra-charge-service-type')?.value || '').trim();
    const chargeAmount = MApp.Util.toNumber(document.getElementById('contractor-extra-charge-amount')?.value);
    if (!serviceType) { MApp.Toast.error('Enter a service type.'); return; }
    if (!chargeAmount || chargeAmount <= 0) { MApp.Toast.error('Enter a charge amount greater than zero.'); return; }

    const formData = {
      contractorName: this._extraChargeContractor,
      serviceType,
      chargeAmount,
      remarks: (document.getElementById('contractor-extra-charge-remarks')?.value || '').trim()
    };

    const saveBtn = document.getElementById('contractor-extra-charge-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('saveContractorServiceCharge', [formData], 'Extra charge saved.');
    if (res.success) this.closeExtraChargeSheet();
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Charge'; }
  },

  openPaymentSheet(contractorName) {
    this._paymentContractor = contractorName;
    const nameEl = document.getElementById('contractor-payment-name');
    if (nameEl) nameEl.value = MApp.Util.formatNameCase(contractorName);
    const dateEl = document.getElementById('contractor-payment-date');
    if (dateEl) dateEl.value = MApp.Util.todayInputValue();
    ['contractor-payment-amount', 'contractor-payment-mode', 'contractor-payment-remarks'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    MApp.Sheet.open('sheet-contractor-payment');
  },

  closePaymentSheet() {
    MApp.Sheet.close('sheet-contractor-payment');
  },

  async savePayment() {
    const amount = MApp.Util.toNumber(document.getElementById('contractor-payment-amount')?.value);
    if (!amount || amount <= 0) { MApp.Toast.error('Enter an amount greater than zero.'); return; }

    const formData = {
      contractorName: this._paymentContractor,
      date: document.getElementById('contractor-payment-date')?.value || MApp.Util.todayInputValue(),
      amount: amount,
      modeReference: (document.getElementById('contractor-payment-mode')?.value || '').trim(),
      remarks: (document.getElementById('contractor-payment-remarks')?.value || '').trim()
    };

    const saveBtn = document.getElementById('contractor-payment-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('recordContractorPayment', [formData], 'Payment recorded.');
    if (res.success) this.closePaymentSheet();
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Record Payment'; }
  }
};


// ================================================================
// CUSTOM ROLES (Admin) — who can see and change which tab.
//
// The plan filed this as "read-only + handoff", on the assumption that a
// permissions editor is a desktop job. Reading the contract says
// otherwise: a role is a name plus eleven tabs each set to one of three
// levels. That is a list of eleven rows with a three-way choice, which
// is a shape a phone is good at -- and it is the same segmented control
// already used for the theme.
//
// The levels and the tab list are the server's, mirrored here rather
// than invented: _validate_permissions rejects an unknown tab or level
// outright, so a picker offering anything else would be offering a save
// that bounces.
// ================================================================
MApp.Roles = {
  TABS: [
    ['vendorMaster', 'Vendors'],
    ['itemMaster', 'Items Master'],
    ['poLedger', 'Purchase Orders'],
    ['billLedger', 'Bill Ledger'],
    ['returnLedger', 'Returns'],
    ['stockTab', 'Stock'],
    ['productsTab', 'Products & Processes'],
    ['contractorsTab', 'Contractors'],
    ['productionTab', 'Production'],
    ['inspectionTab', 'Inspection'],
    ['clientsTab', 'Clients'],
    ['dispatchTab', 'Dispatch'],
    ['financials', 'Prices & amounts']
  ],
  // Said under a row whose meaning isn't its name.
  HINTS: {
    financials: 'No access: amounts show as a dash. View or Comment: amounts show on its pages. Edit: it can also enter bills, POs and other priced entries where it has Edit.'
  },
  LEVELS: [
    ['none', 'No access'],
    ['viewer', 'View'],
    ['commenter', 'Comment'],
    ['editor', 'Edit']
  ],

  roles: [],
  editing: null,
  draft: null,

  async open() {
    const listEl = document.getElementById('roles-list');
    MApp.Util.renderSkeleton(listEl, 3);
    MApp.Sheet.open('sheet-roles');
    await this.load();
  },

  close() { MApp.Sheet.close('sheet-roles'); },

  async load() {
    const listEl = document.getElementById('roles-list');
    if (!listEl) return;
    try {
      const res = await MApp.Api.call('getCustomRoles');
      if (!res || !res.success) {
        MApp.Util.renderError(listEl, res && res.message, () => this.load());
        return;
      }
      this.roles = res.data || [];
      this.render();
    } catch (err) {
      MApp.Util.renderError(listEl, err && err.message, () => this.load());
    }
  },

  render() {
    const listEl = document.getElementById('roles-list');
    if (!listEl) return;

    if (this.roles.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No custom roles',
        body: 'Admin and Super Admin are built in. Tap Add to define a role between them.'
      });
      return;
    }

    listEl.innerHTML = this.roles.map((r, i) => {
      const granted = Object.values(r.permissions || {}).filter(v => v && v !== 'none').length;
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(r.roleName)}</div>
            <div class="mb-card-sub">${granted} of ${this.TABS.length} tabs</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number">${r.userCount}</div>
            <div class="mb-card-sub">${r.userCount === 1 ? 'user' : 'users'}</div>
          </div>
        </div>
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-role-action="edit" data-role-index="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-role-action="delete" data-role-index="${i}">Delete</button>
        </div>
      </div>`;
    }).join('');

    listEl.querySelectorAll('[data-role-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const role = this.roles[Number(btn.dataset.roleIndex)];
        if (!role) return;
        if (btn.dataset.roleAction === 'edit') this.openForm(role);
        else this.remove(role);
      });
    });
  },

  openForm(role) {
    this.editing = role || null;
    // A tab absent from permissions means no access. Kept as an explicit
    // 'none' in the draft so every row has a selected state, then
    // stripped again on save -- the server rejects 'none' as a level.
    this.draft = {};
    this.TABS.forEach(([key]) => {
      const level = (role && role.permissions && role.permissions[key]) || 'none';
      this.draft[key] = level;
    });

    const titleEl = document.getElementById('role-form-title');
    if (titleEl) titleEl.textContent = role ? `Edit ${role.roleName}` : 'New role';
    const nameEl = document.getElementById('role-form-name');
    if (nameEl) {
      nameEl.value = role ? role.roleName : '';
      // The key is derived from the name server-side and is what users
      // are stored against, so renaming an existing role is not offered
      // here rather than silently doing nothing.
      nameEl.disabled = !!role;
    }

    this.renderPermissions();
    MApp.Sheet.open('sheet-role-form');
  },

  closeForm() { MApp.Sheet.close('sheet-role-form'); },

  renderPermissions() {
    const body = document.getElementById('role-form-permissions');
    if (!body) return;
    body.innerHTML = this.TABS.map(([key, label]) => `
      <div class="mb-field">
        <label>${MApp.Util.escapeHtml(label)}</label>
        ${this.HINTS[key] ? `<div class="mb-field-hint">${MApp.Util.escapeHtml(this.HINTS[key])}</div>` : ''}
        <div class="mb-segmented" role="tablist" aria-label="${MApp.Util.escapeHtml(label)} access">
          ${this.LEVELS.map(([level, text]) => `
            <button type="button" role="tab" data-role-tab="${key}" data-role-level="${level}"
                    aria-selected="${this.draft[key] === level ? 'true' : 'false'}">${text}</button>`).join('')}
        </div>
      </div>`).join('');

    body.querySelectorAll('[data-role-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.draft[btn.dataset.roleTab] = btn.dataset.roleLevel;
        this.renderPermissions();
      });
    });
  },

  async save() {
    const name = String(document.getElementById('role-form-name')?.value || '').trim();
    if (!this.editing && !name) {
      MApp.Toast.error('Give the role a name.');
      return;
    }

    // 'none' is this screen's word for "not granted", not the server's --
    // _validate_permissions rejects it as a level. An absent key is how
    // no-access is actually expressed.
    const permissions = {};
    Object.entries(this.draft).forEach(([key, level]) => {
      if (level && level !== 'none') permissions[key] = level;
    });

    const btn = document.getElementById('role-form-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = this.editing
      ? await MApp.Util.mutateSimple('updateCustomRole', [this.editing.roleKey, this.editing.roleName, permissions], null)
      : await MApp.Util.mutateSimple('createCustomRole', [name, permissions], null);
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
    if (!res.success) return;

    MApp.Toast.success(res.message || 'Role saved.');
    this.closeForm();
    this.load();
  },

  async remove(role) {
    // The server refuses while the role is still assigned and says how
    // many hold it. Nothing is pre-judged here, but a role with users on
    // it is worth warning about before the round trip.
    const warning = role.userCount > 0
      ? ` ${role.userCount} user(s) still hold it, so this will be refused until they are reassigned.`
      : '';
    if (!window.confirm(`Delete the role “${role.roleName}”?${warning}`)) return;

    const res = await MApp.Util.mutateSimple('deleteCustomRole', [role.roleKey], null);
    if (res.success) {
      MApp.Toast.success(res.message || 'Role deleted.');
      this.load();
    }
  }
};
// ================================================================
// ADMIN — USERS & ROLES (Phase 4, minimal v1). Entry point is Jinja-
// gated (mobile_views.html's More tab, {% if current_user.is_admin %}),
// but every RPC here is independently enforced server-side regardless
// (roles=frozenset({"admin"}) in app/erp/rpc.py) -- that Jinja gate is
// UX only, same as desktop's own. This sheet ASSIGNS a role; defining
// one is MApp.Roles above it. That editor was filed as desktop-only on
// the assumption a permissions matrix needs a desktop -- reading the
// contract said otherwise: a role is a name plus eleven tabs at one of
// three levels, which is eleven rows with a three-way choice.
// ================================================================
MApp.Admin = {
  // bulkDeactivateUsers SKIPS rather than refuses two kinds of account --
  // the caller's own, and any other super_admin -- so a select-all that
  // catches either still deactivates the rest and says what it left. The
  // server message carries that, which is why none is supplied here.
  SELECT: {
    key: 'adminUsers', noun: 'user', plural: 'users',
    method: 'bulkDeactivateUsers',
    verb: 'Deactivate',
    pastTense: 'deactivated',
    note: 'They can be reactivated afterwards; nothing they recorded is removed.',
    payload: rows => [rows.map(u => u.id)],
    onDone: () => MApp.Admin.open()
  },

  // Role is searchable so an admin can list everyone with a given role by
  // typing it, which previously needed a scroll through the whole list.
  SEARCH: {
    fields: [
      { key: 'name', weight: 10, label: 'Name' },
      { key: 'email', weight: 8, label: 'Email' },
      { key: 'role', weight: 5, label: 'Role', get: u => MApp.Admin._roleLabel(u.role) },
      { key: 'status', weight: 3, label: 'Status', get: u => (u.isActive ? 'active' : 'inactive') }
    ]
  },

  users: [],
  filtered: [],
  searchTerm: '',
  customRoles: [],

  ROLE_LABELS: {
    pending_approval: 'Pending Approval',
    user: 'User',
    admin: 'Admin',
    super_admin: 'Super Admin'
  },

  // Opened again while it is open -- a user saved, deactivated or deleted
  // from it -- this is a refresh in place (MApp.Util.keepScroll): search,
  // pages and scroll all stay.
  async open() {
    const keep = MApp.Sheet.isOpen('sheet-admin-users');
    const listEl = document.getElementById('admin-users-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const searchInput = document.getElementById('admin-users-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('admin');
      MApp.SearchBox.attach('admin-users-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Sheet.open('sheet-admin-users');
    }

    try {
      const [usersRes, rolesRes] = await Promise.all([
        MApp.Api.call('getUsersData'),
        MApp.Api.call('getCustomRoles').catch(() => null)
      ]);
      if (stale()) return;
      if (!usersRes || !usersRes.success) {
        MApp.Util.loadFailed(listEl, usersRes && usersRes.message, () => this.open(), keep);
        return;
      }
      this.users = usersRes.data || [];
      // Best-effort -- an admin (not super_admin) may not have custom
      // roles configured yet; a failure here shouldn't block the user list.
      this.customRoles = (rolesRes && rolesRes.success) ? (rolesRes.data || []) : [];
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.open(), keep);
    }
  },

  close() {
    MApp.Sheet.close('sheet-admin-users');
  },

  onSearch(term) {
    MApp.Paging.reset('admin');
    this.searchTerm = String(term || '').trim().toLowerCase();
    this._applyFilters();
  },

  _applyFilters() {
    this.filtered = MApp.Search.run(MApp.Search.index(this.users, this.SEARCH), this.searchTerm);
    this.render();
  },

  _roleLabel(role) {
    if (this.ROLE_LABELS[role]) return this.ROLE_LABELS[role];
    const custom = this.customRoles.find(r => r.roleKey === role);
    return custom ? custom.roleName : role;
  },

  _roleChipClass(role) {
    if (role === 'admin' || role === 'super_admin') return 'mb-chip-inprogress';
    if (role === 'pending_approval') return 'mb-chip-pending';
    if (role === 'user') return 'mb-chip-completed';
    return '';
  },

  render() {
    const listEl = document.getElementById('admin-users-list');
    if (!listEl) return;

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No users found',
        body: this.users.length === 0 ? 'No users yet.' : 'Try a different search term.'
      });
      return;
    }

    // Self-targeting actions (change own role / deactivate self) are
    // blocked server-side anyway (users_service.py's own guards), but
    // hiding them here avoids a guaranteed round-trip error for the one
    // row where they'd always fail.
    const myEmail = String((window.MOBILE_CURRENT_USER || {}).email || '').toLowerCase();

    const page = MApp.Paging.take('admin', this.filtered, () => this.render());
    MApp.SearchBox.setCount('admin-users-search', page.shown, page.total, page.meta);
    listEl.innerHTML = page.rows.map((u, i) => {
      const isSelf = u.email.toLowerCase() === myEmail;
      const actions = isSelf ? '<div class="mb-mt-2 mb-text-sm mb-text-steel">This is you</div>' : `
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-admin-action="role" data-admin-index="${i}">Change Role</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;${u.active ? 'color:var(--mb-enamel-red-ink);' : ''}" data-admin-action="${u.active ? 'deactivate' : 'reactivate'}" data-admin-index="${i}">${u.active ? 'Deactivate' : 'Reactivate'}</button>
        </div>`;
      return `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(MApp.Util.formatNameCase(u.name))}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(u.email)}</div>
            </div>
            <span class="mb-chip ${this._roleChipClass(u.role)}">${MApp.Util.escapeHtml(this._roleLabel(u.role))}</span>
          </div>
          ${!u.active ? '<div class="mb-mt-2"><span class="mb-chip mb-chip-cancelled">Inactive</span></div>' : ''}
          ${actions}
        </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-admin-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const user = this.filtered[Number(btn.dataset.adminIndex)];
        if (!user) return;
        const action = btn.dataset.adminAction;
        if (action === 'role') this.changeRole(user);
        else if (action === 'deactivate') this.deactivate(user);
        else this.reactivate(user);
      });
    });

    // Deactivating is reversible and the server skips what it must not
    // touch, so this is the one bulk action here that is safe to offer.
    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // Only a super_admin can hand out the Admin role itself (server-enforced
  // in updateUserRole too) -- omitted from the picker entirely for a
  // plain admin rather than offered-then-rejected.
  async changeRole(user) {
    const builtIn = ['pending_approval', 'user'];
    if ((window.MOBILE_CURRENT_USER || {}).role === 'super_admin') builtIn.push('admin');
    const items = builtIn.map(r => ({ value: r, label: this.ROLE_LABELS[r] }))
      .concat(this.customRoles.map(r => ({ value: r.roleKey, label: r.roleName })));

    const picked = await MApp.Picker.open({ title: `Role for ${MApp.Util.formatNameCase(user.name)}`, items, selectedValue: user.role });
    if (!picked) return;

    const res = await MApp.Util.mutateSimple('updateUserRole', [user.id, picked.value], `${MApp.Util.formatNameCase(user.name)} is now ${picked.label}.`);
    if (res.success) this.open();
  },

  async deactivate(user) {
    if (!MApp.Util.confirmDelete(`${MApp.Util.formatNameCase(user.name)}'s access`)) return;
    const res = await MApp.Util.mutateSimple('deactivateUser', [user.id], `${MApp.Util.formatNameCase(user.name)} deactivated.`);
    if (res.success) this.open();
  },

  async reactivate(user) {
    const res = await MApp.Util.mutateSimple('reactivateUser', [user.id], `${MApp.Util.formatNameCase(user.name)} reactivated.`);
    if (res.success) this.open();
  },

  // ── Create User ──────────────────────────────────────────────────────
  openCreateForm() {
    document.getElementById('admin-user-form-body').innerHTML = this._createFormHtml();
    MApp.Sheet.open('sheet-admin-user-form');
  },

  closeCreateForm() {
    MApp.Sheet.close('sheet-admin-user-form');
  },

  _createFormHtml() {
    const isSuperAdmin = (window.MOBILE_CURRENT_USER || {}).role === 'super_admin';
    return `
      <div class="mb-field">
        <label for="admin-user-name">Name</label>
        <input type="text" id="admin-user-name">
      </div>
      <div class="mb-field">
        <label for="admin-user-email">Email</label>
        <input type="email" id="admin-user-email" autocomplete="off">
      </div>
      <div class="mb-field">
        <label for="admin-user-password">Password</label>
        <input type="password" id="admin-user-password" autocomplete="new-password">
      </div>
      <div class="mb-field">
        <label for="admin-user-confirm">Confirm Password</label>
        <input type="password" id="admin-user-confirm" autocomplete="new-password">
      </div>
      <div class="mb-field">
        <label>Role</label>
        <select id="admin-user-role">
          <option value="user" selected>User</option>
          ${isSuperAdmin ? '<option value="admin">Admin</option>' : ''}
        </select>
      </div>
    `;
  },

  async createUser() {
    const name = (document.getElementById('admin-user-name')?.value || '').trim();
    const email = (document.getElementById('admin-user-email')?.value || '').trim();
    const password = document.getElementById('admin-user-password')?.value || '';
    const confirm = document.getElementById('admin-user-confirm')?.value || '';
    const role = document.getElementById('admin-user-role')?.value || 'user';

    if (!name || !email || !password || !confirm) {
      MApp.Toast.error('Fill in every field.');
      return;
    }
    if (password !== confirm) {
      MApp.Toast.error('Passwords do not match.');
      return;
    }

    const saveBtn = document.getElementById('admin-user-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Creating…'; }

    const res = await MApp.Util.mutateSimple('createUser', [name, email, password, confirm, role], `${name} created.`);
    if (res.success) {
      this.closeCreateForm();
      this.open();
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Create User'; }
      return;
    }
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Create User'; }
  }
};


// ================================================================
// REORDER — move one row up or down in a sequence.
//
// reorderProcesses and reorderBOM both take the WHOLE ordered list and
// renumber sequence = position in it. That is the trap this module
// exists to close: sending the visible page, or a search's matches,
// renumbers those rows and silently leaves every other row's sequence
// pointing at the old arrangement. Process sequence decides what the
// Log Lot cascade offers next, so a wrong one is not cosmetic.
//
// So a move always recomputes against the full list, and is not offered
// at all while a search is narrowing it -- with three of forty rows on
// screen, "up" has no answer the operator would predict.
// ================================================================
MApp.Reorder = {
  // The list with `index` moved by `delta`, or null when that would fall
  // off either end. Returns a new array; the caller keeps the old one
  // until the server agrees.
  moved(list, index, delta) {
    const to = index + delta;
    if (!Array.isArray(list) || index < 0 || index >= list.length) return null;
    if (to < 0 || to >= list.length) return null;
    const next = list.slice();
    const [row] = next.splice(index, 1);
    next.splice(to, 0, row);
    return next;
  },

  // Up/down controls for one card. Rendered only when the list is whole:
  // `disabled` at the ends rather than hidden, so the row does not change
  // width as it travels. `value` is what the buttons carry, when that is
  // not the position itself -- a production lot's material lines carry
  // their line id, already escaped for the attribute.
  controlsHtml(action, index, total, value = index) {
    const btn = (delta, label, path) => `
      <button type="button" class="mb-btn-text mapp-reorder-btn"
              data-${action}="${value}" data-reorder-delta="${delta}"
              aria-label="${label}"
              ${(delta < 0 && index === 0) || (delta > 0 && index === total - 1) ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
             stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>
      </button>`;
    return `
      <span class="mapp-reorder">
        ${btn(-1, 'Move up', '<path d="M18 15l-6-6-6 6"/>')}
        ${btn(1, 'Move down', '<path d="M6 9l6 6 6-6"/>')}
      </span>`;
  }
};
// ================================================================
// PROCESSES (Phase 5, More tab) — header fields + Common Components only.
// Color Sub-Groups/Primary Axis/Dispatch Differentiator/Linked Processes
// stay a desktop task (see mobile_views.html's sheet-process-form comment:
// an edit here preserves them, and save() says when only the desktop can
// supply a missing Primary Axis). Not
// admin-gated -- saveProcess/deleteProcess carry no roles= restriction
// server-side, matching desktop's own open access.
// ================================================================
MApp.Process = {
  SELECT: {
    key: 'process', noun: 'process', plural: 'processes',
    method: 'deleteProcessesBulk',
    payload: rows => [rows.map(r => r.processId)],
    onDone: () => MApp.Process.open()
  },

  // Process type and the output item's size/model are how a process is
  // actually described on the floor.
  SEARCH: {
    fields: [
      { key: 'processName', weight: 10, label: 'Process' },
      { key: 'outputItemName', weight: 7, label: 'Output' },
      { key: 'processType', weight: 5, label: 'Type' },
      { key: 'processId', weight: 4, label: 'ID' }
    ]
  },

  processes: [],
  filtered: [],
  searchTerm: '',
  items: [],
  editingProcess: null,
  // Rows this screen doesn't have UI for (color sub-groups, POOL-sourced
  // Common rows) -- read on edit and resent completely untouched, since
  // saveProcess replaces the whole components[] array on every save, not
  // a diff. Never populated on create (nothing to preserve).
  preservedComponents: [],
  preservedColorLinks: [],
  lines: [],
  _formSeq: 0,

  // Opened again while it is open -- a process saved, deleted or moved
  // from it -- this is a refresh in place (MApp.Util.keepScroll): search,
  // pages and scroll all stay, so a process walked down a long list one
  // tap at a time stays in view.
  async open() {
    const keep = MApp.Sheet.isOpen('sheet-process-list');
    const listEl = document.getElementById('process-list-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const searchInput = document.getElementById('process-list-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('process');
      MApp.SearchBox.attach('process-list-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Sheet.open('sheet-process-list');
    }

    try {
      const res = await MApp.Api.call('getProcessData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.open(), keep);
        return;
      }
      this.processes = res.data || [];
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.open(), keep);
    }
  },

  close() {
    MApp.Sheet.close('sheet-process-list');
  },

  onSearch(term) {
    MApp.Paging.reset('process');
    this.searchTerm = String(term || '').trim().toLowerCase();
    this._applyFilters();
  },

  _applyFilters() {
    this.filtered = MApp.Search.run(MApp.Search.index(this.processes, this.SEARCH), this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('process-list-list');
    if (!listEl) return;

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No processes found',
        body: this.processes.length === 0 ? 'Tap + to add the first one.' : 'Try a different search term.'
      });
      return;
    }

    const page = MApp.Paging.take('process', this.filtered, () => this.render());
    MApp.SearchBox.setCount('process-list-search', page.shown, page.total, page.meta);
    // Only when the list is whole. reorderProcesses renumbers by position
    // in the array it is sent, so a move computed from a search's matches
    // would renumber those and leave every other process pointing at the
    // old order -- and process sequence is what the Log Lot cascade reads.
    const reorderable = !this.searchTerm.trim();
    listEl.innerHTML = page.rows.map((p, i) => `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(p.processName)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(p.outputItemName || '')}</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-sub">Stage ${MApp.Util.escapeHtml(String(p.sequence))}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(p.lotPrefix || '')}</div>
            ${reorderable ? MApp.Reorder.controlsHtml('process-move', this.processes.indexOf(p), this.processes.length) : ''}
          </div>
        </div>
        ${!p.active ? '<div class="mb-mt-2"><span class="mb-chip mb-chip-cancelled">Inactive</span></div>' : ''}
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-process-action="edit" data-process-index="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-process-action="wip" data-process-index="${i}">Availability</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-process-action="colors" data-process-index="${i}">Colours</button>
        </div>
        <div class="mb-card-sub mb-mt-2" id="process-wip-${i}" hidden></div>
      </div>`).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-process-index]').forEach(btn => {
      btn.addEventListener('click', () => {
        // page.rows, not this.filtered -- indices come from the paged map.
        const process = page.rows[Number(btn.dataset.processIndex)];
        if (!process) return;
        if (btn.dataset.processAction === 'wip') this.showWip(process, Number(btn.dataset.processIndex));
        else if (btn.dataset.processAction === 'colors') MApp.ProcessColors.open(process);
        else this.openForm(process);
      });
    });

    listEl.querySelectorAll('[data-process-move]').forEach(btn => {
      btn.addEventListener('click', e => {
        // Stops the card's own long-press selection claiming the tap.
        e.stopPropagation();
        this.move(Number(btn.dataset.processMove), Number(btn.dataset.reorderDelta));
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // Sends the WHOLE order, because that is what the server renumbers
  // from. The local list is only rebuilt once the server has agreed: a
  // failed reorder that left the screen rearranged would show an
  // ordering the lot numbers do not follow.
  async move(index, delta) {
    const next = MApp.Reorder.moved(this.processes, index, delta);
    if (!next) return;

    const res = await MApp.Util.mutateSimple(
      'reorderProcesses', [next.map(p => p.processId)], null
    );
    if (!res.success) return;

    MApp.Toast.success(res.message || 'Process order updated.');
    MApp.Haptics.light();
    // The sheet is open, so this is the refresh in place. It called
    // this.load(), which this module has never had: the reorder saved, the
    // call threw, and the list kept showing the old order.
    this.open();
  },

  // What is actually available in the pool for this process's inputs.
  // Answers "can I run this now?" at the racks, which previously meant
  // opening the pool on a desktop and reading it against the recipe by
  // hand. Toggles inline rather than opening a sheet -- it is a glance,
  // not a screen.
  async showWip(process, idx) {
    const el = document.getElementById('process-wip-' + idx);
    if (!el) return;
    if (!el.hidden) { el.hidden = true; return; }

    el.hidden = false;
    el.textContent = 'Checking availability…';
    try {
      const res = await MApp.Api.call('getProcessWipData', process.processId);
      if (!res || !res.success) {
        el.textContent = (res && res.message) || "Couldn't load availability.";
        return;
      }
      const rows = res.data || [];
      if (!rows.length) {
        el.textContent = 'No pool-sourced inputs on this process.';
        return;
      }
      // A null availableQty is "no pool bucket for this input", which is
      // not the same as zero and must not read as it.
      el.innerHTML = rows.map(r => {
        const known = r.availableQty != null;
        const short = known && r.availableQty <= 0;
        return `<div style="color:${short ? 'var(--mb-enamel-red-ink)' : 'inherit'};">
          ${MApp.Util.escapeHtml(r.outputItemName)}: ${known ? MApp.Util.formatQty(r.availableQty) + ' available' : 'no pool bucket'}
        </div>`;
      }).join('');
    } catch (err) {
      el.textContent = "Couldn't load availability.";
    }
  },

  async openForm(process) {
    const stale = MApp.Util.openGuard(this);
    const mySeq = ++this._formSeq;
    this.editingProcess = process || null;
    this.preservedComponents = [];
    this.preservedColorLinks = [];
    this.lines = [{ itemName: '', size: '', unit: '', qtyPerUnit: '', remarks: '' }];

    const titleEl = document.getElementById('process-form-title');
    if (titleEl) titleEl.textContent = process ? 'Edit Process' : 'Add Process';
    const deleteBtn = document.getElementById('process-form-delete-btn');
    if (deleteBtn) deleteBtn.classList.toggle('mb-hidden', !process);
    const saveBtn = document.getElementById('process-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Save Process'; }

    document.getElementById('process-form-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-process-form');

    try {
      if (this.items.length === 0) {
        const itemsRes = await MApp.Api.call('getItemsData');
        if (mySeq !== this._formSeq) return;
        this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
        if (stale()) return;
      }

      if (process) {
        const [compRes, linksRes] = await Promise.all([
          MApp.Api.call('getProcessComponentsData', process.processId),
          MApp.Api.call('getProcessColorLinksData', process.processId)
        ]);
        // A newer openForm() call superseded this one while we were
        // awaiting -- don't let this stale response repaint the form.
        if (mySeq !== this._formSeq) return;
        const allComponents = (compRes && compRes.success) ? (compRes.data || []) : [];
        const editable = allComponents.filter(c => this._isEditableRow(c));
        this.preservedComponents = allComponents.filter(c => !this._isEditableRow(c));
        this.lines = editable.length > 0
          ? editable.map(c => ({ ...c }))
          : [{ itemName: '', size: '', unit: '', qtyPerUnit: '', remarks: '' }];
        this.preservedColorLinks = (linksRes && linksRes.success) ? (linksRes.data || []) : [];
      }

      document.getElementById('process-form-body').innerHTML = this._formHtml(process);
    } catch (err) {
      if (mySeq !== this._formSeq) return;
      MApp.Toast.error('Could not load this process: ' + (err.message || ''));
      this.closeForm();
      return;
    } finally {
      if (mySeq === this._formSeq && saveBtn) saveBtn.disabled = false;
    }
  },

  // A COMMON, ITEM-sourced row is the only kind mobile's flat Common
  // Components list can safely represent -- a color sub-group row or a
  // POOL-sourced row (references another process's output, not an Items
  // Master entry) both need UI this screen doesn't build, so they're
  // preserved instead (see preservedComponents above).
  _isEditableRow(c) {
    return String(c.colorGroup || '').toUpperCase() === 'COMMON' && String(c.sourceType || '').toUpperCase() !== 'POOL';
  },

  closeForm() {
    MApp.Sheet.close('sheet-process-form');
  },

  _formHtml(process) {
    return `
      <div class="mb-field">
        <label for="process-form-name">Process Name</label>
        <input type="text" id="process-form-name" value="${MApp.Util.escapeHtml(process ? process.processName : '')}">
      </div>
      <div class="mb-field">
        <label for="process-form-sequence">Sequence</label>
        <input type="number" id="process-form-sequence" inputmode="numeric" min="1" step="1" value="${process ? process.sequence : ''}">
      </div>
      <div class="mb-field">
        <label for="process-form-prefix">Lot Prefix</label>
        <input type="text" id="process-form-prefix" maxlength="6" style="text-transform:uppercase;" value="${MApp.Util.escapeHtml(process ? process.lotPrefix : '')}">
        <div class="mb-field-hint">1-6 letters/numbers, must be unique across every process.</div>
      </div>
      <div class="mb-field">
        <label for="process-form-output">Output Item Name</label>
        <input type="text" id="process-form-output" value="${MApp.Util.escapeHtml(process ? process.outputItemName : '')}">
      </div>
      <div class="mb-field">
        <label for="process-form-type">Process Type (optional)</label>
        <input type="text" id="process-form-type" value="${MApp.Util.escapeHtml(process ? (process.processType || '') : '')}">
      </div>
      <div class="mb-field">
        <label class="mb-flex-row" style="cursor:pointer;">
          <input type="checkbox" id="process-form-final" ${process && process.isFinalStage ? 'checked' : ''} style="width:20px;height:20px;">
          <span>Final stage (produces a dispatchable product)</span>
        </label>
      </div>
      <div class="mb-field">
        <label class="mb-flex-row" style="cursor:pointer;">
          <input type="checkbox" id="process-form-active" ${!process || process.active ? 'checked' : ''} style="width:20px;height:20px;">
          <span>Active</span>
        </label>
      </div>
      <div class="mb-field">
        <label for="process-form-remarks">Remarks (optional)</label>
        <textarea id="process-form-remarks" rows="2">${MApp.Util.escapeHtml(process ? (process.remarks || '') : '')}</textarea>
      </div>

      <div class="mapp-section-label">Common Components</div>
      ${process && this.preservedComponents.length > 0 ? `<div class="mb-field-hint mb-mb-2">This process also has ${this.preservedComponents.length} color-specific/pooled component row(s) not shown here — edit those on desktop.</div>` : ''}
      <div id="process-form-lines">${this._linesHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.Process.addLine()">+ Add Component</button>
    `;
  },

  _linesHtml() {
    if (this.lines.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No components added yet.</div>';
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Item</label>
          <button type="button" class="mb-picker-field${line.itemName ? '' : ' mb-placeholder'}" onclick="MApp.Process.pickLineItem(${i})">${line.itemName ? MApp.Util.escapeHtml(line.itemName) + (line.size ? ` (${MApp.Util.escapeHtml(line.size)})` : '') : 'Choose an item...'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Qty per unit</label>
          <input type="number" inputmode="decimal" min="0" step="any" value="${line.qtyPerUnit || ''}" oninput="MApp.Process.updateLine(${i}, 'qtyPerUnit', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Remarks (optional)</label>
          <input type="text" value="${MApp.Util.escapeHtml(line.remarks || '')}" oninput="MApp.Process.updateLineText(${i}, 'remarks', this.value)">
        </div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.Process.removeLine(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  addLine() {
    this.lines.push({ itemName: '', size: '', unit: '', qtyPerUnit: '', remarks: '' });
    const el = document.getElementById('process-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push({ itemName: '', size: '', unit: '', qtyPerUnit: '', remarks: '' });
    const el = document.getElementById('process-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  updateLine(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = MApp.Util.toNumber(value);
  },

  updateLineText(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = value;
  },

  async pickLineItem(i) {
    if (!this.lines[i]) return;
    const items = (this.items || []).map(it => ({
      value: it.name + '||' + it.size, label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose an item', items, selectedValue: this.lines[i].itemName + '||' + this.lines[i].size
    });
    if (!picked || !this.lines[i]) return;
    const match = (this.items || []).find(it => (it.name + '||' + it.size) === picked.value);
    this.lines[i].itemName = match ? match.name : picked.label;
    this.lines[i].size = match ? match.size : '';
    this.lines[i].unit = match ? match.baseUnit : '';

    const el = document.getElementById('process-form-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  async save() {
    const name = (document.getElementById('process-form-name')?.value || '').trim();
    const prefix = (document.getElementById('process-form-prefix')?.value || '').trim().toUpperCase();
    const output = (document.getElementById('process-form-output')?.value || '').trim();
    const sequence = MApp.Util.toNumber(document.getElementById('process-form-sequence')?.value);
    if (!name) { MApp.Toast.error('Enter a process name.'); return; }
    if (!prefix) { MApp.Toast.error('Enter a lot prefix.'); return; }
    if (!output) { MApp.Toast.error('Enter an output item name.'); return; }
    if (!sequence || sequence <= 0) { MApp.Toast.error('Enter a sequence greater than zero.'); return; }

    const editableRows = this.lines.filter(l => l.itemName).map(l => ({
      itemName: l.itemName, size: l.size || '', narration: '', qtyPerUnit: l.qtyPerUnit || 1,
      unit: l.unit || '', remarks: l.remarks || '', sourceType: 'ITEM', colorGroup: 'COMMON', colorAxis: ''
    }));
    const components = editableRows.concat(this.preservedComponents.map(c => ({
      itemName: c.itemName, size: c.size, narration: c.narration, qtyPerUnit: c.qtyPerUnit,
      unit: c.unit, remarks: c.remarks, sourceType: c.sourceType, colorGroup: c.colorGroup, colorAxis: c.colorAxis
    })));

    const formData = {
      processName: name,
      lotPrefix: prefix,
      outputItemName: output,
      sequence,
      processType: (document.getElementById('process-form-type')?.value || '').trim(),
      isFinalStage: !!document.getElementById('process-form-final')?.checked,
      active: !!document.getElementById('process-form-active')?.checked,
      remarks: (document.getElementById('process-form-remarks')?.value || '').trim(),
      components: JSON.stringify(components)
    };
    const isEdit = !!this.editingProcess;
    if (isEdit) {
      formData.processId = this.editingProcess.processId;
      // Resent as saved: the Color Axes these name come only from the pool
      // rows and colour sub-groups this screen preserves untouched, so the
      // desktop's choices still hold. Left out, saveProcess read them as
      // blank -- wiping the Dispatch Differentiator, and refusing any
      // process with 2+ axes for want of a Primary Axis this screen has no
      // picker for (reported 2026-12-06).
      formData.primaryColorAxis = this.editingProcess.primaryColorAxis || '';
      formData.dispatchDifferentiator = this.editingProcess.dispatchDifferentiator || '';
      if (!formData.primaryColorAxis && this.preservedComponents.length) {
        // A process saved before 2+ axes required a choice can still have
        // none. Only the desktop form can make it, so say so instead of
        // passing on saveProcess's "pick a Primary Axis", which points at
        // a picker that isn't here.
        let preview = null;
        try {
          preview = await MApp.Api.call('previewProcessColorAxes', formData.processId, components);
        } catch { /* saveProcess below gives its own answer */ }
        if (preview && preview.success && preview.data && preview.data.primaryRequired) {
          MApp.Toast.error('This process has two or more colour choices and no Primary Axis yet. Choose it on the computer (Products & Processes → edit this process), then save here.');
          return;
        }
      }
      // Preserved verbatim -- mobile never edits Linked Processes, but
      // omitting this field entirely would wipe them (saveProcess treats
      // a missing colorLinks key the same as an explicit empty array).
      formData.colorLinks = JSON.stringify(this.preservedColorLinks.map(l => ({
        otherProcessId: l.otherProcessId, myColor: l.myColor, theirColor: l.theirColor,
        myAxisKey: l.myAxisKey, theirAxisKey: l.theirAxisKey
      })));
    }

    const saveBtn = document.getElementById('process-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

    const res = await MApp.Util.mutateSimple('saveProcess', [formData], isEdit ? 'Process updated.' : 'Process saved.');
    if (res.success) {
      this.closeForm();
      this.open();
      return;
    }
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Process'; }
  },

  async deleteProcess() {
    if (!this.editingProcess) return;
    if (!MApp.Util.confirmDelete(this.editingProcess.processName)) return;
    const res = await MApp.Util.mutateSimple('deleteProcess', [this.editingProcess.processId], 'Process deleted.');
    if (res.success) {
      this.closeForm();
      this.open();
    }
  }
};

// ================================================================
// BOM / PRODUCT RECIPES (Phase 5, More tab) — password-gated exactly like
// desktop: verifyBOMAccess mints a session token (erp.bom_access_tokens,
// 6h TTL) that every BOM read/write requires. Cached in a module-level
// variable for the rest of this page load, mirroring desktop's
// sessionStorage persist-for-session behavior (a PWA relaunch re-prompts,
// same as a fresh browser tab does on desktop). save()/deleteBom() bypass
// the shared MApp.Util.mutateSimple helper (unlike every other Phase 1-4
// write) because they need one extra branch mutateSimple doesn't support:
// detecting an expired/invalid token from the response and re-prompting
// instead of just toasting a generic error.
// ================================================================
MApp.BOM = {
  // deleteBOMsBulk is password-gated like every other BOM write, so
  // the unlock token rides along as the second argument exactly as
  // deleteBOM sends it.
  SELECT: {
    key: 'bom', noun: 'recipe', plural: 'recipes',
    method: 'deleteBOMsBulk',
    payload: rows => [rows.map(r => r.productId), MApp.BOM.token],
    onDone: () => MApp.BOM.open()
  },

  // productId was not searchable at all, so a recipe could not be found by
  // the code printed on the work order.
  SEARCH: {
    fields: [
      { key: 'productName', weight: 10, label: 'Product' },
      { key: 'productId', weight: 7, label: 'ID' }
    ]
  },

  token: null,
  products: [],
  filtered: [],
  searchTerm: '',
  items: [],
  editingProduct: null,
  components: [],
  costs: [],

  async open() {
    if (!this.token) {
      const errEl = document.getElementById('bom-unlock-error');
      if (errEl) errEl.textContent = '';
      const pwEl = document.getElementById('bom-unlock-password');
      if (pwEl) pwEl.value = '';
      MApp.Sheet.open('sheet-bom-unlock');
      return;
    }
    await this._loadList();
  },

  closeUnlock() {
    MApp.Sheet.close('sheet-bom-unlock');
  },

  async unlock() {
    const password = document.getElementById('bom-unlock-password')?.value || '';
    const errEl = document.getElementById('bom-unlock-error');
    if (errEl) errEl.textContent = '';
    if (!password) {
      if (errEl) errEl.textContent = 'Enter the password.';
      return;
    }
    const btn = document.getElementById('bom-unlock-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }

    try {
      const res = await MApp.Api.call('verifyBOMAccess', password);
      if (!res || !res.success) {
        if (errEl) errEl.textContent = (res && res.message) || 'Incorrect password.';
        return;
      }
      this.token = res.data && res.data.token;
      MApp.Sheet.close('sheet-bom-unlock');
      await this._loadList();
    } catch (err) {
      if (errEl) errEl.textContent = err.message || 'Could not reach the server.';
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Unlock'; }
    }
  },

  // Run again while the list is open -- a recipe saved, deleted or moved
  // from it -- this is a refresh in place (MApp.Util.keepScroll): search,
  // pages and scroll all stay.
  async _loadList() {
    const keep = MApp.Sheet.isOpen('sheet-bom-list');
    const listEl = document.getElementById('bom-list-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const searchInput = document.getElementById('bom-list-search');
      if (searchInput) searchInput.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('bom');
      MApp.SearchBox.attach('bom-list-search', term => this.onSearch(term));
      MApp.Util.renderSkeleton(listEl, 4);
      MApp.Sheet.open('sheet-bom-list');
    }

    try {
      const res = await MApp.Api.call('getBOMData', this.token);
      if (stale()) return;
      if (!res || !res.success) {
        if (this._isAccessError(res)) { this._resetToken(); return; }
        MApp.Util.loadFailed(listEl, res && res.message, () => this._loadList(), keep);
        return;
      }
      this.products = res.data || [];
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this._loadList(), keep);
    }
  },

  _isAccessError(res) {
    return !!(res && res.message && /password-protected/i.test(res.message));
  },

  _resetToken() {
    this.token = null;
    MApp.Sheet.close('sheet-bom-list');
    MApp.Toast.error('Your BOM session expired — enter the password again.');
    this.open();
  },

  close() {
    MApp.Sheet.close('sheet-bom-list');
  },

  onSearch(term) {
    MApp.Paging.reset('bom');
    this.searchTerm = String(term || '').trim().toLowerCase();
    this._applyFilters();
  },

  _applyFilters() {
    this.filtered = MApp.Search.run(MApp.Search.index(this.products, this.SEARCH), this.searchTerm);
    this.render();
  },

  // The BOM Cost Sheet desktop prints, from the same builder: the
  // components grouped as the recipe groups them, the extra costs, and
  // what the product costs to make. The recipes were on screen here and
  // there was no way to put one on paper.
  printCostSheet(index) {
    const bom = (this.filtered || [])[index];
    if (!bom) return;
    MApp.Print.bulk([bom], b => PrintTemplates.bomCostSheet(b, {
      ...MApp.Print.noteDeps(),
      formatQty: v => MApp.Util.formatQty(v)
    }), {
      filename: `BOM_${String(bom.productId || bom.productName || index + 1).replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      title: 'BOM Cost Sheet'
    });
  },

  render() {
    const listEl = document.getElementById('bom-list-list');
    if (!listEl) return;

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No recipes found',
        body: this.products.length === 0 ? 'Tap + to add the first one.' : 'Try a different search term.'
      });
      return;
    }

    const page = MApp.Paging.take('bom', this.filtered, () => this.render());
    MApp.SearchBox.setCount('bom-list-search', page.shown, page.total, page.meta);
    // reorderBOM renumbers by position in the array it is sent, so a move
    // computed from a search's matches would renumber those and leave
    // every other recipe pointing at the old order.
    const reorderable = !this.searchTerm.trim();
    listEl.innerHTML = page.rows.map((p, i) => `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(p.productName)}</div>
            <div class="mb-card-sub">${(p.components || []).length} component(s)</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number">${MApp.Util.formatCurrency((p.totalCost || 0) + (p.totalAdditionalCost || 0))}</div>
            <div class="mb-card-sub">Total cost</div>
            ${reorderable ? MApp.Reorder.controlsHtml('bom-move', this.products.indexOf(p), this.products.length) : ''}
          </div>
        </div>
        <div class="mb-mt-2" style="display:flex;gap:var(--mb-sp-4);flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-bom-index="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-bom-print="${i}">Cost Sheet</button>
        </div>
      </div>`).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-bom-index]').forEach(btn => {
      btn.addEventListener('click', () => {
        const product = this.filtered[Number(btn.dataset.bomIndex)];
        if (product) this.openForm(product);
      });
    });

    listEl.querySelectorAll('[data-bom-print]').forEach(btn => {
      btn.addEventListener('click', () => this.printCostSheet(Number(btn.dataset.bomPrint)));
    });

    listEl.querySelectorAll('[data-bom-move]').forEach(btn => {
      btn.addEventListener('click', ev => {
        // Stops the card's own long-press selection claiming the tap.
        ev.stopPropagation();
        this.move(Number(btn.dataset.bomMove), Number(btn.dataset.reorderDelta));
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // The whole order, and the unlock token every BOM write carries.
  // The local list is only rebuilt once the server has agreed.
  async move(index, delta) {
    const next = MApp.Reorder.moved(this.products, index, delta);
    if (!next) return;

    const res = await MApp.Util.mutateSimple(
      'reorderBOM', [next.map(x => x.productId), this.token], null
    );
    if (!res.success) {
      if (this._isAccessError(res)) this._resetToken();
      return;
    }

    MApp.Toast.success(res.message || 'Recipe order updated.');
    MApp.Haptics.light();
    this._loadList();
  },

  async openForm(product) {
    const stale = MApp.Util.openGuard(this);
    this.editingProduct = product || null;
    this.components = product
      ? (product.components || []).map(c => ({ ...c }))
      : [{ itemName: '', size: '', narration: '', color: '', vendor: '', rate: '', qtyPerProduct: '', processId: '' }];
    this.costs = product ? (product.additionalCosts || []).map(c => ({ ...c })) : [];

    const titleEl = document.getElementById('bom-form-title');
    if (titleEl) titleEl.textContent = product ? 'Edit Recipe' : 'Add Recipe';
    const deleteBtn = document.getElementById('bom-form-delete-btn');
    if (deleteBtn) deleteBtn.classList.toggle('mb-hidden', !product);
    const saveBtn = document.getElementById('bom-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Save Recipe'; }

    document.getElementById('bom-form-body').innerHTML = `
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>
      <div class="mb-skel mb-skel-card" style="height:56px;"></div>`;
    MApp.Sheet.open('sheet-bom-form');

    try {
      if (this.items.length === 0) {
        const itemsRes = await MApp.Api.call('getItemsData');
        this.items = (itemsRes && itemsRes.success) ? (itemsRes.data || []) : [];
      }
            if (stale()) return;
document.getElementById('bom-form-body').innerHTML = this._formHtml(product);
    } catch (err) {
      MApp.Toast.error('Could not load reference data: ' + (err.message || ''));
      this.closeForm();
      return;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  },

  closeForm() {
    MApp.Sheet.close('sheet-bom-form');
  },

  _formHtml(product) {
    return `
      <div class="mb-field">
        <label for="bom-form-name">Product Name</label>
        <input type="text" id="bom-form-name" value="${MApp.Util.escapeHtml(product ? product.productName : '')}">
      </div>
      <div class="mb-field">
        <label for="bom-form-remarks">Remarks (optional)</label>
        <textarea id="bom-form-remarks" rows="2">${MApp.Util.escapeHtml(product ? (product.remarks || '') : '')}</textarea>
      </div>

      <div class="mapp-section-label">Components</div>
      <div id="bom-form-components">${this._componentsHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.BOM.addComponent()">+ Add Component</button>

      <div class="mapp-section-label">Additional Costs (optional)</div>
      <div id="bom-form-costs">${this._costsHtml()}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2 mb-mb-4" onclick="MApp.BOM.addCost()">+ Add Cost</button>
    `;
  },

  // ── Components ────────────────────────────────────────────────────
  _componentsHtml() {
    if (this.components.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No components added yet.</div>';
    return this.components.map((c, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Item</label>
          <button type="button" class="mb-picker-field${c.itemName ? '' : ' mb-placeholder'}" onclick="MApp.BOM.pickComponentItem(${i})">${c.itemName ? MApp.Util.escapeHtml(c.itemName) + (c.size ? ` (${MApp.Util.escapeHtml(c.size)})` : '') : 'Choose an item...'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity per Product</label>
          <input type="number" inputmode="decimal" min="0" step="any" value="${c.qtyPerProduct || ''}" oninput="MApp.BOM.updateComponent(${i}, 'qtyPerProduct', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Vendor (optional)</label>
          <input type="text" value="${MApp.Util.escapeHtml(c.vendor || '')}" oninput="MApp.BOM.updateComponentText(${i}, 'vendor', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Rate (optional)</label>
          <input type="number" inputmode="decimal" min="0" step="0.01" value="${c.rate || ''}" oninput="MApp.BOM.updateComponent(${i}, 'rate', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Color (optional)</label>
          <input type="text" value="${MApp.Util.escapeHtml(c.color || '')}" oninput="MApp.BOM.updateComponentText(${i}, 'color', this.value)">
        </div>
        ${this.components.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.BOM.removeComponent(${i})">Remove</button>` : ''}
      </div>
    `).join('');
  },

  addComponent() {
    this.components.push({ itemName: '', size: '', narration: '', color: '', vendor: '', rate: '', qtyPerProduct: '', processId: '' });
    const el = document.getElementById('bom-form-components');
    if (el) el.innerHTML = this._componentsHtml();
  },

  removeComponent(i) {
    this.components.splice(i, 1);
    if (this.components.length === 0) this.components.push({ itemName: '', size: '', narration: '', color: '', vendor: '', rate: '', qtyPerProduct: '', processId: '' });
    const el = document.getElementById('bom-form-components');
    if (el) el.innerHTML = this._componentsHtml();
  },

  updateComponent(i, key, value) {
    if (!this.components[i]) return;
    this.components[i][key] = MApp.Util.toNumber(value);
  },

  updateComponentText(i, key, value) {
    if (!this.components[i]) return;
    this.components[i][key] = value;
  },

  async pickComponentItem(i) {
    if (!this.components[i]) return;
    const items = (this.items || []).map(it => ({
      value: it.name + '||' + it.size, label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
    }));
    const picked = await MApp.Picker.open({
      title: 'Choose an item', items, selectedValue: this.components[i].itemName + '||' + this.components[i].size
    });
    if (!picked || !this.components[i]) return;
    const match = (this.items || []).find(it => (it.name + '||' + it.size) === picked.value);
    this.components[i].itemName = match ? match.name : picked.label;
    this.components[i].size = match ? match.size : '';

    const el = document.getElementById('bom-form-components');
    if (el) el.innerHTML = this._componentsHtml();
  },

  // ── Additional Costs ─────────────────────────────────────────────────
  _costsHtml() {
    if (this.costs.length === 0) return '<div class="mb-text-sm mb-text-steel mb-mb-2">No additional costs added.</div>';
    return this.costs.map((c, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Description</label>
          <input type="text" value="${MApp.Util.escapeHtml(c.description || '')}" oninput="MApp.BOM.updateCostText(${i}, 'description', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Rate</label>
          <input type="number" inputmode="decimal" min="0" step="0.01" value="${c.rate || ''}" oninput="MApp.BOM.updateCost(${i}, 'rate', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Process (optional)</label>
          <input type="text" value="${MApp.Util.escapeHtml(c.processName || '')}" oninput="MApp.BOM.updateCostText(${i}, 'processName', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Contractor (optional)</label>
          <input type="text" value="${MApp.Util.escapeHtml(c.contractorName || '')}" oninput="MApp.BOM.updateCostText(${i}, 'contractorName', this.value)">
        </div>
        <button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.BOM.removeCost(${i})">Remove</button>
      </div>
    `).join('');
  },

  addCost() {
    this.costs.push({ description: '', rate: '', processName: '', contractorName: '' });
    const el = document.getElementById('bom-form-costs');
    if (el) el.innerHTML = this._costsHtml();
  },

  removeCost(i) {
    this.costs.splice(i, 1);
    const el = document.getElementById('bom-form-costs');
    if (el) el.innerHTML = this._costsHtml();
  },

  updateCost(i, key, value) {
    if (!this.costs[i]) return;
    this.costs[i][key] = MApp.Util.toNumber(value);
  },

  updateCostText(i, key, value) {
    if (!this.costs[i]) return;
    this.costs[i][key] = value;
  },

  async save() {
    const name = (document.getElementById('bom-form-name')?.value || '').trim();
    if (!name) { MApp.Toast.error('Enter a product name.'); return; }
    const validComponents = this.components.filter(c => c.itemName);
    if (validComponents.length === 0) {
      MApp.Toast.error('Add at least one component.');
      return;
    }
    const zeroQtyComponent = validComponents.find(c => !(MApp.Util.toNumber(c.qtyPerProduct) > 0));
    if (zeroQtyComponent) {
      MApp.Toast.error(`Enter a quantity per product for ${zeroQtyComponent.itemName}.`);
      return;
    }

    const formData = {
      productName: name,
      remarks: (document.getElementById('bom-form-remarks')?.value || '').trim(),
      components: JSON.stringify(validComponents.map(c => ({
        itemName: c.itemName, size: c.size || '', narration: c.narration || '', rate: c.rate || 0,
        vendor: c.vendor || '', qtyPerProduct: c.qtyPerProduct || 0, processId: c.processId || '', color: c.color || ''
      }))),
      additionalCosts: JSON.stringify(this.costs.filter(c => c.description).map(c => ({
        description: c.description, rate: c.rate || 0, processName: c.processName || '', contractorName: c.contractorName || ''
      })))
    };
    const isEdit = !!this.editingProduct;
    if (isEdit) formData.productId = this.editingProduct.productId;

    const saveBtn = document.getElementById('bom-form-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

    try {
      const res = await Api.mutateWithId('saveBOM', Api.newMutationId(), formData, this.token);
      if (!res || !res.success) {
        if (this._isAccessError(res)) { this.closeForm(); this._resetToken(); return; }
        MApp.Toast.error((res && res.message) || 'Could not save this recipe.');
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Recipe'; }
        return;
      }
      MApp.Toast.success(isEdit ? 'Recipe updated.' : 'Recipe saved.');
      this.closeForm();
      this._loadList();
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server.');
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Recipe'; }
    }
  },

  async deleteBom() {
    if (!this.editingProduct) return;
    if (!MApp.Util.confirmDelete(this.editingProduct.productName)) return;

    try {
      const res = await Api.mutateWithId('deleteBOM', Api.newMutationId(), this.editingProduct.productId, this.token);
      if (!res || !res.success) {
        if (this._isAccessError(res)) { this.closeForm(); this._resetToken(); return; }
        MApp.Toast.error((res && res.message) || 'Could not delete this recipe.');
        return;
      }
      MApp.Toast.success('Recipe deleted.');
      this.closeForm();
      this._loadList();
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server.');
    }
  }
};

// ================================================================
// SYNC ISSUES (More tab, Phase 6) -- every offline-queued mutation,
// pending or failed, in one place, with per-item Retry/Discard. The
// count banners on each individual screen (Round 2's
// pendingSyncBannerHtml) tell you SOMETHING is queued; this is where
// you go to actually see what, and do something about a stuck one.
// ================================================================
MApp.SyncIssues = {
  entries: [],

  // Human-readable labels for the 5 queueable RPC methods -- the outbox
  // itself only knows raw method names.
  METHOD_LABELS: {
    adjustStockManually: 'Stock Adjustment',
    saveProduction: 'Log Lot',
    saveDispatch: 'New Dispatch',
    saveReturn: 'Log Return',
    savePO: 'New PO'
  },

  async open() {
    const listEl = document.getElementById('sync-issues-list');
    MApp.Util.renderSkeleton(listEl, 3);
    MApp.Sheet.open('sheet-sync-issues');
    await this.load();
  },

  close() {
    MApp.Sheet.close('sheet-sync-issues');
  },

  async load() {
    this.entries = await OfflineCache.outbox.listAll();
    this.render();
  },

  render() {
    const listEl = document.getElementById('sync-issues-list');
    if (!listEl) return;

    if (this.entries.length === 0) {
      MApp.Util.renderEmpty(listEl, { title: 'All synced', body: 'Nothing is waiting to sync.' });
      return;
    }

    listEl.innerHTML = this.entries.map(entry => {
      const label = this.METHOD_LABELS[entry.method] || entry.method;
      const isFailed = entry.status === 'failed';
      return `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(label)}</div>
              <div class="mb-card-sub">Queued ${MApp.Util.relativeTime(entry.queuedAt)}</div>
            </div>
            <span class="mb-chip ${isFailed ? 'mb-chip-cancelled' : 'mb-chip-pending'}">${isFailed ? 'Failed' : 'Waiting'}</span>
          </div>
          ${isFailed && entry.lastError ? `<div class="mb-card-sub mb-mt-2" style="color:var(--mb-enamel-red-ink);">${MApp.Util.escapeHtml(entry.lastError)}</div>` : ''}
          <div class="mb-flex-row mb-mt-2" style="gap:var(--mb-sp-3);">
            ${isFailed ? `<button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-retry="${entry.id}">Retry</button>` : ''}
            <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-discard="${entry.id}">Discard</button>
          </div>
        </div>`;
    }).join('');

    listEl.querySelectorAll('[data-retry]').forEach(btn => {
      btn.addEventListener('click', () => this.retry(parseInt(btn.dataset.retry, 10)));
    });
    listEl.querySelectorAll('[data-discard]').forEach(btn => {
      btn.addEventListener('click', () => this.discard(parseInt(btn.dataset.discard, 10)));
    });
  },

  async retry(id) {
    // A fresh mutation_id, not the original one -- see offline-cache.js's
    // outboxRetry() comment: the entry already got a definitive server
    // response once (that's why it's `failed`, not still `pending`), and
    // the server caches that response under its mutation_id forever, so
    // reusing it here would just replay the same stale rejection.
    await OfflineCache.outbox.retry(id, Api.newMutationId());
    await this.load();
    MApp.Outbox.updateBadge();
    MApp.Toast.success('Will retry now.');
    MApp.Outbox.flush(); // attempt immediately rather than waiting for the next online/boot trigger
    MApp.Outbox.requestSync(); // also arm Background Sync in case this immediate attempt fails too
  },

  // Native confirm() rather than building a custom confirm-sheet
  // component for this one destructive, infrequent action -- discarding
  // permanently loses the queued data, so SOME friction is appropriate.
  async discard(id) {
    if (!window.confirm('Discard this queued item? It will not be saved.')) return;
    await OfflineCache.outbox.discard(id);
    await this.load();
    MApp.Outbox.updateBadge();
    this.updateSummary();
    MApp.Toast.success('Discarded.');
  },

  async updateSummary() {
    const el = document.getElementById('sync-issues-summary');
    if (!el) return;
    const count = await OfflineCache.outbox.countPendingAndFailed();
    el.textContent = count > 0 ? `${count} item(s) need attention` : 'All synced';
  }
};

// ================================================================
// SELECT — long-press multi-select, and the bulk delete behind it.
//
// Desktop selects rows with checkboxes in a table and a mouse. The same
// capability on a phone is a long press to enter selection mode, then
// plain taps to add and remove. One component covers every list, so the
// ~20 *Bulk RPC methods that had no mobile route become one config block
// per screen rather than twenty implementations.
//
// This is the only destructive feature in the app that operates on more
// than one record at a time, on a device used with gloves, so it is built
// to fail in the safe direction:
//
//  - Entering selection mode takes a deliberate half-second press. A tap
//    can never start it.
//  - enable() refuses to arm the feature unless the number of rendered
//    row elements exactly matches the number of rows it was given. A
//    markup change that breaks that mapping makes selection quietly
//    unavailable instead of deleting the wrong records.
//  - The confirm names the count and the noun ("Delete 7 lots?"), never
//    a bare "Are you sure?".
//  - Selection is dropped on every re-render, so a filtered-out row can
//    never stay silently selected.
// ================================================================
MApp.Select = {
  LONG_PRESS_MS: 500,
  MOVE_CANCEL_PX: 10,

  // { key, config, rows, nodes, selected:Set<number>, listEl }
  _state: null,
  _press: null,

  // Called at the end of a render, with the rows that were rendered.
  enable(listEl, rows, config) {
    if (!listEl || !config || !config.method) return;
    const nodes = [...listEl.querySelectorAll(config.rowSelector || '.mb-card')];

    // The safety interlock. If the DOM and the data have drifted apart --
    // a banner that matches the row selector, a template edit that adds a
    // card -- index N in one is no longer index N in the other, and a
    // bulk delete would act on records the operator never chose. Refuse
    // rather than guess.
    if (nodes.length !== rows.length) {
      if (this._state && this._state.key === config.key) this.exit();
      return;
    }

    // A re-render invalidates any previous selection: the rows may have
    // been filtered, paged or reloaded underneath it.
    if (this._state && this._state.key === config.key) this.exit();

    this._bindLongPress(listEl, nodes, rows, config);
  },

  _bindLongPress(listEl, nodes, rows, config) {
    nodes.forEach((node, idx) => {
      node.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (this.isActive(config.key)) return; // already selecting: taps toggle
        const start = { x: e.clientX, y: e.clientY };
        this._press = setTimeout(() => {
          this._press = null;
          this._start(listEl, nodes, rows, config, idx);
        }, this.LONG_PRESS_MS);

        const cancel = ev => {
          if (ev && ev.type === 'pointermove' &&
              Math.abs(ev.clientX - start.x) < this.MOVE_CANCEL_PX &&
              Math.abs(ev.clientY - start.y) < this.MOVE_CANCEL_PX) return;
          clearTimeout(this._press);
          this._press = null;
          node.removeEventListener('pointerup', cancel);
          node.removeEventListener('pointercancel', cancel);
          node.removeEventListener('pointermove', cancel);
        };
        node.addEventListener('pointerup', cancel);
        node.addEventListener('pointercancel', cancel);
        node.addEventListener('pointermove', cancel);
      });

      node.addEventListener('click', e => {
        if (!this.isActive(config.key)) return;
        // Swallow the row's own actions (Edit / Delete / Print) while
        // selecting -- a tap means "toggle this row" and nothing else.
        e.preventDefault();
        e.stopPropagation();
        this.toggle(idx);
      }, true);
    });
  },

  _start(listEl, nodes, rows, config, idx) {
    this._state = { key: config.key, config, rows, nodes, listEl, selected: new Set([idx]) };
    MApp.Haptics.light();
    document.body.classList.add('mb-selecting');
    this._paint();
  },

  isActive(key) {
    return !!(this._state && this._state.key === key);
  },

  toggle(idx) {
    const s = this._state;
    if (!s) return;
    if (s.selected.has(idx)) s.selected.delete(idx);
    else s.selected.add(idx);
    // Deselecting the last row leaves selection mode, so there is never a
    // selection bar offering to delete nothing.
    if (s.selected.size === 0) { this.exit(); return; }
    this._paint();
  },

  exit() {
    if (this._state) {
      this._state.nodes.forEach(n => n.classList.remove('mb-selected'));
    }
    this._state = null;
    document.body.classList.remove('mb-selecting');
    const bar = document.getElementById('mapp-select-bar');
    if (bar) bar.classList.remove('open');
  },

  _paint() {
    const s = this._state;
    if (!s) return;
    s.nodes.forEach((n, i) => n.classList.toggle('mb-selected', s.selected.has(i)));

    const bar = document.getElementById('mapp-select-bar');
    const label = document.getElementById('mapp-select-count');
    if (label) {
      const n = s.selected.size;
      const noun = n === 1 ? (s.config.noun || 'item') : (s.config.plural || (s.config.noun || 'item') + 's');
      label.textContent = `${n} ${noun} selected`;
    }

    // Selection has been a way to delete several records and nothing
    // else. A screen whose records are also DOCUMENTS (Production's lots
    // and their sheets) declares `documents` on its config and gets a
    // second, non-destructive button here -- print, download or share the
    // selection as one job. Hidden, not disabled, on every screen that
    // declares none: an always-present button that does nothing on most
    // screens is worse than no button.
    const docsBtn = document.getElementById('mapp-select-docs');
    if (docsBtn) {
      const docs = s.config.documents;
      docsBtn.classList.toggle('mb-hidden', !docs);
      if (docs) docsBtn.textContent = docs.label || 'Print';
    }
    if (bar) bar.classList.add('open');
  },

  // The selection as a document job. Leaves selection mode first, exactly
  // as deleteSelected does: the rows are already in hand, and a selection
  // bar left standing over a print dialog or a share sheet has nothing
  // left to act on.
  async documentsForSelected() {
    const s = this._state;
    if (!s || !s.selected.size) return;
    const docs = s.config.documents;
    if (!docs || typeof docs.run !== 'function') return;
    const rows = [...s.selected].sort((a, b) => a - b).map(i => s.rows[i]);
    this.exit();
    await docs.run(rows);
  },

  async deleteSelected() {
    const s = this._state;
    if (!s || !s.selected.size) return;
    const rows = [...s.selected].sort((a, b) => a - b).map(i => s.rows[i]);
    const n = rows.length;
    const noun = n === 1 ? (s.config.noun || 'item') : (s.config.plural || (s.config.noun || 'item') + 's');

    // Names the count and the noun. "Are you sure?" on a destructive
    // multi-record action tells the operator nothing they need.
    //
    // `note` replaces the default tail where "this can't be undone" is the
    // wrong thing to say -- deleting a master-data entry does not touch
    // the records already using it, and saying otherwise would stop
    // someone doing a tidy-up that is in fact safe.
    const tail = s.config.note || "This can't be undone.";
    //  for the one action here that is not a delete: deactivating
    // a user is reversible, and asking "Delete 3 users?" would describe
    // something worse than what the button does.
    const verb = s.config.verb || 'Delete';
    if (!window.confirm(`${verb} ${n} ${noun}? ${tail}`)) return;

    const config = s.config;
    const args = config.payload(rows);
    this.exit();

    // The server's own message wins over the count we were about to
    // announce. Several of these endpoints delete PART of a selection on
    // purpose -- deleteItemsBulk skips items still in use, and
    // deleteClientOrdersBulk skips any PI with a dispatch or a queued
    // production lot against it -- and each says so, naming what it left
    // behind. "5 items deleted" over the top of that is not merely
    // uninformative, it is wrong.
    const res = await MApp.Util.mutateSimple(config.method, args, null);
    if (!res || !res.success) return;
    MApp.Toast.success(res.message || `${n} ${noun} ${(s.config.pastTense || 'deleted')}.`);
    if (typeof config.onDone === 'function') config.onDone();
  }
};

// The masters are reference data for Items and for Processes & Recipes, so a
// custom role reaches them through either page. Same rule as the header
// shortcuts in index.html.
const MASTER_DATA_NEEDS = 'itemMaster|productsTab';

// ================================================================
// GLOBAL SEARCH — one box over every dataset and every destination.
//
// Reaching the Wastage log used to be More -> scroll -> tap -> search,
// and any cross-module lookup ("which PO covered this item?") required
// the operator to already know which module owned the answer. This is
// one gesture from any tab, and because it indexes DESTINATIONS as well
// as records it is also the filter the More tab's fourteen entries never
// had.
//
// Records deep-link by navigating to the owning module with its own
// search prefilled, rather than trying to open one specific record's
// sheet. That reuses machinery that already works on every screen, and
// lands the operator on a filtered list they can act on -- a narrower,
// more honest promise than a per-record router that would need bespoke
// knowledge of thirteen modules to be correct.
// ================================================================
MApp.GlobalSearch = {
  // Destinations are indexed exactly like records, so "wast", "recipe" or
  // "roles" all resolve. keywords carries the words an operator would
  // actually type for a screen whose label they cannot remember.
  DESTINATIONS: [
    { label: 'Home', keywords: 'dashboard today activity', run: () => MApp.Shell.showTab('home') },
    { label: 'Stock', needs: 'stockTab', keywords: 'items quantity low stock levels', run: () => MApp.Shell.showTab('stock') },
    { label: 'Production', needs: 'productionTab', keywords: 'lots log lot process', run: () => MApp.Shell.showTab('production') },
    { label: 'Dispatch', needs: 'dispatchTab', keywords: 'challan client delivery', run: () => MApp.Shell.showTab('dispatch') },
    { label: 'Log Lot', needs: 'productionTab', keywords: 'new production lot create', run: () => MApp.Production.openLogLotSheet() },
    // Both forms carry prices, so saving one needs 'prices' too (financials.py).
    { label: 'New Dispatch', needs: 'prices+dispatchTab', keywords: 'challan create send', run: () => MApp.Dispatch.openNewDispatchSheet() },
    { label: 'Log Return', needs: 'prices+returnLedger', keywords: 'returns vendor create', run: () => MApp.Returns.openNewReturnSheet() },
    { label: 'Issued Stock', needs: 'productionTab', keywords: 'issue contractor material log', run: () => MApp.Issue.open() },
    { label: 'Wastage', needs: 'returnLedger', keywords: 'waste loss scrap log', run: () => MApp.Wastage.open() },
    { label: 'PO Ledger', needs: 'poLedger', keywords: 'purchase orders pending', run: () => MApp.PO.openLedgerSheet() },
    { label: 'Bill Ledger', needs: 'billLedger', keywords: 'bills invoices vendor', run: () => MApp.Bill.openLedgerSheet() },
    { label: 'Items lookup', needs: 'itemMaster', keywords: 'item master search parts', run: () => MApp.Items.openLookupSheet() },
    { label: 'Rates', needs: 'admin', keywords: 'rate price compare vendor cheapest lowest cost purchase quote', run: () => MApp.Rates.open() },
    { label: 'Vendors', needs: 'vendorMaster', keywords: 'suppliers directory contact', run: () => MApp.Directory.open('vendor') },
    { label: 'Clients', needs: 'clientsTab', keywords: 'customers directory contact', run: () => MApp.Directory.open('client') },
    { label: 'Contractors', needs: 'contractorsTab', keywords: 'directory contact rates labour', run: () => MApp.Directory.open('contractor') },
    { label: 'Processes', needs: 'productsTab', keywords: 'stages output recipe components', run: () => MApp.Process.open() },
    { label: 'Product Recipes', needs: 'productsTab', keywords: 'bom bill of materials components', run: () => MApp.BOM.open() },
    { label: 'Users & Roles', needs: 'admin', keywords: 'admin accounts permissions', run: () => MApp.Admin.open() },
    { label: 'Sync Issues', keywords: 'offline outbox pending failed queue', run: () => MApp.SyncIssues.open() },
    { label: 'Account', keywords: 'profile name email password change my', run: () => MApp.Account.open() },
    { label: 'Warehouse Pool', needs: 'stockTab', keywords: 'pool buckets negative available wip intermediate stock tab', run: () => MApp.Pool.open() },
    { label: 'System Status', needs: 'full', keywords: 'backup health activity log notifications audit', run: () => MApp.Status.open() },
    // The dashboard is Home now, so searching for it goes to Home rather
    // than opening a sheet that no longer exists.
    { label: 'Dashboard', needs: 'figures', keywords: 'kpi totals payables ready low stock overview home', run: () => MApp.Shell.showTab('home') },
    { label: 'Colours', needs: MASTER_DATA_NEEDS, keywords: 'colour color master paint shade', run: () => MApp.Master.open('color') },
    { label: 'Models', needs: MASTER_DATA_NEEDS, keywords: 'model master kalpi ranger', run: () => MApp.Master.open('model') },
    { label: 'Process Types', needs: MASTER_DATA_NEEDS, keywords: 'process type master stage', run: () => MApp.Master.open('processType') },
    { label: 'Units', needs: MASTER_DATA_NEEDS, keywords: 'unit master conversion dozen kg factor', run: () => MApp.Master.open('unit') },
    { label: 'Stock Groups', needs: 'stockTab', keywords: 'group set collection low stock report stickers bolts', run: () => MApp.StockGroups.open() },
    { label: 'PI / Estimates', needs: 'clientsTab', keywords: 'client order proforma invoice quote estimate confirm', run: () => MApp.ClientOrders.open() },
    { label: 'Opening balances', needs: 'stockTab', keywords: 'pool opening stock credit rack correction warehouse', run: () => MApp.PoolOpenings.open() },
    { label: 'Dispatch plan', needs: 'dispatchTab', keywords: 'plan planned loading bay tomorrow schedule challan client', run: () => MApp.DispatchPlan.open() },
    { label: 'Custom Roles', needs: 'admin', keywords: 'permissions access admin role tab viewer editor', run: () => MApp.Roles.open() }
  ],

  // What this account can reach, read at use rather than at load so a test
  // or a role change cannot leave the list behind.
  destinations() { return this.DESTINATIONS.filter(d => MApp.Access.allows(d.needs)); },
  sources() { return this.SOURCES.filter(s => MApp.Access.allows(s.needs)); },

  DEST_SPEC: {
    fields: [
      { key: 'label', weight: 10, label: 'Screen' },
      { key: 'keywords', weight: 4, label: 'Screen' }
    ]
  },

  // Only the datasets that are already offline-cached, so global search
  // keeps working on a factory LAN that has dropped -- the condition this
  // app was built for. Extending this list is one entry per dataset once
  // that dataset is added to MApp.Api.callCached's set.
  SOURCES: [
    {
      id: 'stock', label: 'Stock', method: 'getStockData', tab: 'stock', needs: 'stockTab',
      searchInput: 'stock-search',
      spec: { fields: [
        { key: 'name', weight: 10, label: 'Item' },
        { key: 'size', weight: 6, label: 'Size' }
      ] },
      title: r => r.name,
      subtitle: r => [r.size, r.currentStock != null ? `${MApp.Util.formatQty(r.currentStock)} in stock` : null].filter(Boolean).join(' · '),
      term: r => r.name
    },
    {
      id: 'production', label: 'Production', method: 'getProductionData', tab: 'production', needs: 'productionTab',
      searchInput: 'production-search',
      spec: { fields: [
        { key: 'lotNumber', weight: 10, label: 'Lot' },
        { key: 'assignedTo', weight: 5, label: 'Assigned to' },
        { key: 'status', weight: 4, label: 'Status' }
      ] },
      title: r => r.lotNumber,
      subtitle: r => [r.status, MApp.Util.formatNameCase(r.assignedTo)].filter(Boolean).join(' · '),
      term: r => r.lotNumber
    },
    {
      id: 'dispatch', label: 'Dispatch', method: 'getDispatchData', tab: 'dispatch', needs: 'dispatchTab',
      searchInput: 'dispatch-search',
      spec: { fields: [
        { key: 'dispatchNumber', weight: 10, label: 'Challan' },
        { key: 'clientName', weight: 7, label: 'Client' },
        { key: 'productName', weight: 6, label: 'Product' }
      ] },
      title: r => r.dispatchNumber,
      subtitle: r => [MApp.Util.formatNameCase(r.clientName) || 'Direct supply', r.productName].filter(Boolean).join(' · '),
      term: r => r.dispatchNumber
    }
  ],

  PER_GROUP: 5,
  _indexes: {},
  _loaded: false,
  _term: '',

  open() {
    this._term = '';
    MApp.Sheet.open('sheet-global-search');
    MApp.SearchBox.attach('global-search-input', term => this.onSearch(term));
    const input = document.getElementById('global-search-input');
    if (input) {
      input.value = '';
      setTimeout(() => input.focus(), 280);
    }
    this.render();
    this._loadSources();
  },

  close() {
    MApp.Sheet.close('sheet-global-search');
  },

  onSearch(term) {
    this._term = term || '';
    this.render();
  },

  // Best-effort and non-blocking: destinations are searchable instantly,
  // and each dataset joins the index as it arrives. A source that fails
  // (offline with nothing cached) simply contributes nothing rather than
  // breaking the whole search.
  async _loadSources() {
    this._indexes.destinations = MApp.Search.index(this.destinations(), this.DEST_SPEC);
    await Promise.all(this.sources().map(async source => {
      try {
        const res = await MApp.Api.callCached(source.method);
        if (res && res.success) {
          this._indexes[source.id] = MApp.Search.index(res.data || [], source.spec);
        }
      } catch (e) {
        /* unreachable and uncached -- this group is simply absent */
      }
    }));
    this._loaded = true;
    this.render();
  },

  render() {
    const el = document.getElementById('global-search-results');
    if (!el) return;
    const term = this._term.trim();

    if (!term) {
      el.innerHTML = `
        <div class="mapp-section-label">Go to</div>
        ${this._groupHtml('destinations', 'Screens', this.destinations().slice(0, 6), null)}`;
      this._bind(el);
      return;
    }

    const destHits = MApp.Search.run(this._indexes.destinations || [], term);
    const groups = [{ id: 'destinations', label: 'Screens', rows: destHits, source: null }];

    this.sources().forEach(source => {
      const entries = this._indexes[source.id];
      if (!entries) return;
      const hits = MApp.Search.run(entries, term);
      if (hits.length) groups.push({ id: source.id, label: source.label, rows: hits, source });
    });

    const total = groups.reduce((n, g) => n + g.rows.length, 0);
    if (!total) {
      MApp.Util.renderEmpty(el, {
        title: 'Nothing found',
        body: this._loaded
          ? `Nothing matches “${term}”.`
          : 'Still loading — results will fill in as data arrives.'
      });
      return;
    }

    el.innerHTML = groups
      .filter(g => g.rows.length)
      .map(g => this._groupHtml(g.id, g.label, g.rows, g.source))
      .join('');
    this._bind(el);
  },

  _groupHtml(groupId, label, rows, source) {
    const shown = rows.slice(0, this.PER_GROUP);
    const more = rows.length > shown.length
      ? `<div class="mb-card-sub" style="padding:0 var(--mb-sp-1) var(--mb-sp-3);">+${rows.length - shown.length} more — open ${MApp.Util.escapeHtml(label)} to see them</div>`
      : '';
    const cards = shown.map((row, i) => {
      const title = source ? source.title(row) : row.label;
      const sub = source ? source.subtitle(row) : 'Screen';
      return `
        <button type="button" class="mb-card mb-card-tappable" style="border:none;width:100%;text-align:left;"
                data-group="${MApp.Util.escapeHtml(groupId)}" data-idx="${i}">
          <div class="mb-card-row">
            <span class="mb-card-title">${MApp.Util.escapeHtml(String(title == null ? '' : title))}</span>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>
          </div>
          <div class="mb-card-sub">${MApp.Util.escapeHtml(String(sub == null ? '' : sub))}</div>
        </button>`;
    }).join('');
    // Stashed so the click handler resolves by index rather than
    // interpolating record values into an inline onclick, where a name
    // containing a quote would break out of the handler's string.
    this._lastGroups = this._lastGroups || {};
    this._lastGroups[groupId] = { rows: shown, source };
    return `<div class="mapp-section-label">${MApp.Util.escapeHtml(label)}</div>${cards}${more}`;
  },

  _bind(el) {
    el.querySelectorAll('[data-group]').forEach(btn => {
      btn.addEventListener('click', () => {
        const group = (this._lastGroups || {})[btn.dataset.group];
        if (!group) return;
        const row = group.rows[Number(btn.dataset.idx)];
        if (!row) return;
        this.close();
        if (!group.source) { row.run(); return; }
        this._goToRecord(group.source, row);
      });
    });
  },

  // Navigate to the owning tab and prefill its search with something that
  // identifies this record, so the operator lands on a list already
  // filtered to it.
  _goToRecord(source, row) {
    MApp.Shell.showTab(source.tab);
    const term = String(source.term(row) || '');
    // The tab's mount() is async (it fetches, then attaches its search
    // box), so the prefill has to wait for the input to exist. Give up
    // quietly rather than spin: the operator is on the right screen
    // either way, which is most of the value.
    let tries = 0;
    const prefill = () => {
      const input = document.getElementById(source.searchInput);
      if (!input) {
        if (tries++ < 20) setTimeout(prefill, 100);
        return;
      }
      input.value = term;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setTimeout(prefill, 120);
  }
};

// ================================================================
// MASTER DATA — colours, models, process types, units.
//
// These feed every picker in the app, so a value that was missing had no
// route in on a phone: the Log Lot cascade simply could not be completed
// until someone opened a laptop. Twenty-one RPC methods were unreachable
// here, and four of them are the ones that unblock a shift.
//
// One screen serves all four because three of them share an identical
// {name, remarks} contract and units differ only by two extra fields --
// the same reasoning MApp.Directory already uses for vendors, clients and
// contractors. The spec IS the difference between them.
// ================================================================
MApp.Master = {
  TYPES: {
    color: {
      title: 'Colours', singular: 'Colour',
      read: 'getColors', save: 'saveColor', remove: 'deleteColor', removeBulk: 'deleteColorsBulk',
      note: 'Components already tagged with one keep the text, but it will no longer appear in suggestions.',
      identity: 'name', originalKey: 'originalName',
      fields: [
        { key: 'name', label: 'Colour Name', type: 'text', required: true },
        { key: 'remarks', label: 'Remarks', type: 'multiline' }
      ]
    },
    model: {
      title: 'Models', singular: 'Model',
      read: 'getModels', save: 'saveModel', remove: 'deleteModel', removeBulk: 'deleteModelsBulk',
      note: 'Records already naming one keep the text, but it will no longer appear in suggestions.',
      identity: 'name', originalKey: 'originalName',
      fields: [
        { key: 'name', label: 'Model Name', type: 'text', required: true },
        { key: 'remarks', label: 'Remarks', type: 'multiline' }
      ]
    },
    processType: {
      title: 'Process Types', singular: 'Process Type',
      read: 'getProcessTypes', save: 'saveProcessType', remove: 'deleteProcessType', removeBulk: 'deleteProcessTypesBulk',
      note: 'Processes already using one keep the text, but it will no longer appear in suggestions.',
      identity: 'name', originalKey: 'originalName',
      fields: [
        { key: 'name', label: 'Process Type', type: 'text', required: true },
        { key: 'remarks', label: 'Remarks', type: 'multiline' }
      ]
    },
    unit: {
      title: 'Units', singular: 'Unit',
      read: 'getUnitsData', save: 'saveUnit', remove: 'deleteUnit', removeBulk: 'deleteUnitsBulk',
      note: 'Items already using one keep the text, but it will no longer appear in suggestions.',
      identity: 'unitName', originalKey: 'originalUnitName',
      // factorToBase is how many base units one of these is. Getting it
      // wrong silently rescales every quantity entered in this unit, so
      // it is required and must be positive.
      fields: [
        { key: 'unitName', label: 'Unit Name', type: 'text', required: true },
        { key: 'family', label: 'Family', type: 'text', required: true,
          hint: 'Units convert only within a family, e.g. Count, Weight.' },
        { key: 'factorToBase', label: 'Factor to base unit', type: 'decimal', required: true, min: 0,
          hint: 'How many base units one of these equals. A Dozen is 12.' },
        { key: 'remarks', label: 'Remarks', type: 'multiline' }
      ]
    }
  },

  type: null,
  rows: [],
  entries: [],
  filtered: [],
  searchTerm: '',
  editing: null,

  cfg() { return this.TYPES[this.type] || {}; },

  // Built per render rather than declared as a constant, because which
  // endpoint a bulk delete calls depends on the register that is open.
  // The key is the same for all four on purpose: MApp.Select exits any
  // selection whose key matches when the list re-renders, so switching
  // from Colours to Units cannot leave a colour selection live behind a
  // list of units.
  selectSpec() {
    const cfg = this.cfg();
    const singular = (cfg.singular || 'entry').toLowerCase();
    return {
      key: 'master',
      noun: singular,
      plural: singular + 's',
      note: cfg.note,
      method: cfg.removeBulk,
      payload: rows => [rows.map(r => r[cfg.identity])],
      onDone: () => this.open(this.type)
    };
  },

  searchSpec() {
    return { fields: this.cfg().fields.map(f => ({ key: f.key, weight: 5, label: f.label })) };
  },

  async open(type) {
    if (!this.TYPES[type]) return;
    this.type = type;
    this.searchTerm = '';
    const cfg = this.cfg();
    const titleEl = document.getElementById('master-title');
    if (titleEl) titleEl.textContent = cfg.title;
    const input = document.getElementById('master-search');
    if (input) { input.value = ''; input.placeholder = `Search ${cfg.title.toLowerCase()}…`; }
    MApp.SearchBox.attach('master-search', term => this.onSearch(term));

    const listEl = document.getElementById('master-list');
    MApp.Util.renderSkeleton(listEl, 5);
    MApp.Sheet.open('sheet-master');

    try {
      const res = await MApp.Api.call(cfg.read);
      if (!res || !res.success) {
        MApp.Util.renderError(listEl, res && res.message, () => this.open(type));
        return;
      }
      if (this.type !== type) return; // a different register was opened meanwhile
      this.rows = res.data || [];
      this.entries = MApp.Search.index(this.rows, this.searchSpec());
      MApp.Paging.reset('master');
      this.filtered = this.rows;
      this.render();
    } catch (err) {
      MApp.Util.renderError(listEl, err && err.message, () => this.open(type));
    }
  },

  close() { MApp.Sheet.close('sheet-master'); },

  onSearch(term) {
    this.searchTerm = term || '';
    MApp.Paging.reset('master');
    this.filtered = MApp.Search.run(this.entries, this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('master-list');
    if (!listEl) return;
    const cfg = this.cfg();

    const page = MApp.Paging.take('master', this.filtered, () => this.render());
    MApp.SearchBox.setCount('master-search', page.shown, page.total, page.meta);

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: `No ${cfg.title.toLowerCase()} found`,
        body: this.searchTerm.trim() ? `Nothing matches “${this.searchTerm.trim()}”.` : 'Tap Add to create the first one.'
      });
      return;
    }

    listEl.innerHTML = page.rows.map((r, i) => `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(r[cfg.identity])}</div>
            ${this.type === 'unit'
    ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(r.family || '')} · 1 = ${MApp.Util.formatQty(r.factorToBase)} base</div>`
    : (r.remarks ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(r.remarks)}</div>` : '')}
          </div>
        </div>
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-master-action="edit" data-master-index="${i}">Edit</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-master-action="delete" data-master-index="${i}">Delete</button>
        </div>
      </div>`).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-master-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = page.rows[Number(btn.dataset.masterIndex)];
        if (!row) return;
        if (btn.dataset.masterAction === 'edit') this.openForm(row);
        else this.remove(row);
      });
    });

    MApp.Select.enable(listEl, page.rows, this.selectSpec());
  },

  formSpec() {
    return { id: 'master-form', fields: this.cfg().fields };
  },

  openForm(record) {
    const cfg = this.cfg();
    this.editing = record || null;
    const titleEl = document.getElementById('master-form-title');
    if (titleEl) titleEl.textContent = (record ? 'Edit ' : 'Add ') + cfg.singular;
    MApp.Form.render('master-form-body', this.formSpec(), record || {});
    MApp.Sheet.open('sheet-master-form');
  },

  closeForm() { MApp.Sheet.close('sheet-master-form'); },

  async save() {
    const cfg = this.cfg();
    const spec = this.formSpec();
    const values = MApp.Form.read(spec);
    if (!MApp.Form.validate(spec, values)) return;

    const formData = { ...values };
    // An edit is identified by the name it had BEFORE this form, not the
    // one now typed -- renaming is a normal edit here.
    if (this.editing) formData[cfg.originalKey] = this.editing[cfg.identity];

    const btn = document.getElementById('master-form-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple(cfg.save, [formData], `${cfg.singular} saved.`);
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
    if (res.success) { this.closeForm(); this.open(this.type); }
  },

  async remove(row) {
    const cfg = this.cfg();
    const name = row[cfg.identity];
    // Not a referential check: the server soft-deletes the row without
    // asking who points at it, so records already carrying this name keep
    // it as text and only the pickers stop offering it. Say that, rather
    // than the generic "this can't be undone", which is both untrue of a
    // soft delete and scarier than the thing deserves.
    if (!window.confirm(`Delete ${cfg.singular.toLowerCase()} “${name}”? ${cfg.note}`)) return;
    const res = await MApp.Util.mutateSimple(cfg.remove, [name], `${cfg.singular} deleted.`);
    if (res.success) this.open(this.type);
  }
};

// ================================================================
// STOCK GROUPS (More tab) — named collections of item/size rows.
//
// The point of a group is that somebody already did the picking: the
// Low Stock Report filters and prints group-wise instead of making the
// operator re-select the same forty rows every time. Building one was
// desktop-only, which meant the person who knows which parts belong
// together -- the one standing at the rack -- could not record it.
//
// Two sheets, because they are two different jobs: the register (name
// and remarks) and the membership checklist, which is a long list of
// every item/size row in stock.
// ================================================================
MApp.StockGroups = {
  SEARCH: {
    fields: [
      { key: 'name', weight: 10, label: 'Group' },
      { key: 'remarks', weight: 3, label: 'Remarks' }
    ]
  },

  groups: [],
  entries: [],
  filtered: [],
  searchTerm: '',
  editing: null,

  // Opened again while it is open -- a group saved or deleted from it --
  // this is a refresh in place (MApp.Util.keepScroll): search, pages and
  // scroll all stay.
  async open() {
    const keep = MApp.Sheet.isOpen('sheet-stock-groups');
    const listEl = document.getElementById('stock-groups-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const input = document.getElementById('stock-groups-search');
      if (input) input.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('stockGroups');
      MApp.SearchBox.attach('stock-groups-search', term => this.onSearch(term));

      MApp.Util.renderSkeleton(listEl, 4);
      MApp.Sheet.open('sheet-stock-groups');
    }

    try {
      const res = await MApp.Api.call('getStockGroupsData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.open(), keep);
        return;
      }
      this.groups = res.data || [];
      this.entries = MApp.Search.index(this.groups, this.SEARCH);
      this.filtered = this.searchTerm ? MApp.Search.run(this.entries, this.searchTerm) : this.groups;
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.open(), keep);
    }
  },

  close() { MApp.Sheet.close('sheet-stock-groups'); },

  onSearch(term) {
    this.searchTerm = term || '';
    MApp.Paging.reset('stockGroups');
    this.filtered = MApp.Search.run(this.entries, this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('stock-groups-list');
    if (!listEl) return;

    const page = MApp.Paging.take('stockGroups', this.filtered, () => this.render());
    MApp.SearchBox.setCount('stock-groups-search', page.shown, page.total, page.meta);

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No stock groups',
        body: this.searchTerm.trim()
          ? `Nothing matches “${this.searchTerm.trim()}”.`
          : 'Tap Add to make one, then choose which item/size rows belong to it.'
      });
      return;
    }

    listEl.innerHTML = page.rows.map((g, i) => {
      const count = (g.items || []).length;
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(g.name)}</div>
            ${g.remarks ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(g.remarks)}</div>` : ''}
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number">${count}</div>
            <div class="mb-card-sub">${count === 1 ? 'row' : 'rows'}</div>
          </div>
        </div>
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-group-action="items" data-group-index="${i}">Manage items</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-group-action="edit" data-group-index="${i}">Rename</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-group-action="delete" data-group-index="${i}">Delete</button>
        </div>
      </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-group-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const g = page.rows[Number(btn.dataset.groupIndex)];
        if (!g) return;
        const action = btn.dataset.groupAction;
        if (action === 'items') this.openItems(g);
        else if (action === 'edit') this.openForm(g);
        else this.remove(g);
      });
    });
  },

  formSpec() {
    return {
      id: 'stock-group-form',
      fields: [
        { key: 'name', label: 'Group Name', type: 'text', required: true },
        { key: 'remarks', label: 'Remarks', type: 'multiline' }
      ]
    };
  },

  openForm(group) {
    this.editing = group || null;
    const titleEl = document.getElementById('stock-group-form-title');
    if (titleEl) titleEl.textContent = group ? `Rename “${group.name}”` : 'Add Stock Group';
    MApp.Form.render('stock-group-form-body', this.formSpec(), group || {});
    MApp.Sheet.open('sheet-stock-group-form');
  },

  closeForm() { MApp.Sheet.close('sheet-stock-group-form'); },

  async save() {
    const spec = this.formSpec();
    const values = MApp.Form.read(spec);
    if (!MApp.Form.validate(spec, values)) return;

    // The server keys an edit off a numeric id and skips its duplicate-
    // name check only when the name is unchanged, so the id has to be the
    // real one rather than the typed name.
    const editing = this.editing;
    const payload = {
      id: editing ? editing.id : null,
      name: values.name,
      remarks: values.remarks || ''
    };

    const btn = document.getElementById('stock-group-form-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('saveStockGroup', [payload], null);
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
    if (!res.success) return;

    MApp.Toast.success(res.message || 'Stock group saved.');
    this.closeForm();
    await this.open();

    // A group with nothing in it does nothing, so a brand-new one goes
    // straight into its own checklist rather than leaving the operator to
    // find the Manage items button on their own.
    if (!editing) {
      const id = res.data && res.data.id;
      const created = this.groups.find(g => g.id === id);
      if (created) this.openItems(created);
    }
  },

  async remove(group) {
    // Soft delete, and the membership rows are deliberately left behind
    // server-side, so this is recoverable in the database. It is still a
    // named thing somebody built by hand, so say what goes.
    const n = (group.items || []).length;
    if (!window.confirm(`Delete stock group “${group.name}”? Its ${n} item/size row(s) stop being grouped; the items themselves are untouched.`)) return;
    const res = await MApp.Util.mutateSimple('deleteStockGroup', [group.id], null);
    if (res.success) {
      MApp.Toast.success(res.message || 'Stock group deleted.');
      this.open();
    }
  },

  // ── Membership checklist ────────────────────────────────────────────
  // Keyed on MApp.Stock._key(name, size), the same normalisation the
  // Stock tab uses, so a group built here and one built on desktop agree
  // about what "the same row" means.
  itemsGroup: null,
  selectedKeys: null,
  itemsSearch: '',
  itemsFilter: 'all',
  stockRows: [],
  stockEntries: [],

  // Name and size are separate fields, and the operator types both at
  // once ("jungle king 16"), so the checklist goes through MApp.Search
  // like every other list rather than matching the query as one string.
  ITEMS_SEARCH: {
    fields: [
      { key: 'name', weight: 10, label: 'Item' },
      { key: 'size', weight: 5, label: 'Size' }
    ]
  },

  async openItems(group) {
    this.itemsGroup = group;
    this.itemsSearch = '';
    this.itemsFilter = 'all';
    this.selectedKeys = new Set((group.items || []).map(it => MApp.Stock._key(it.name, it.size)));

    const titleEl = document.getElementById('stock-group-items-title');
    if (titleEl) titleEl.textContent = `Items — ${group.name}`;
    const input = document.getElementById('stock-group-items-search');
    if (input) input.value = '';
    MApp.SearchBox.attach('stock-group-items-search', term => {
      this.itemsSearch = term || '';
      this.renderItems();
    });
    this._paintFilterChips();

    const body = document.getElementById('stock-group-items-body');
    MApp.Util.renderSkeleton(body, 5);
    MApp.Sheet.open('sheet-stock-group-items');

    try {
      const res = await MApp.Api.callCached('getStockData');
      if (!res || !res.success) {
        MApp.Util.renderError(body, res && res.message, () => this.openItems(group));
        return;
      }
      this.stockRows = res.data || [];
      this.stockEntries = MApp.Search.index(this.stockRows, this.ITEMS_SEARCH);
      this.renderItems();
    } catch (err) {
      MApp.Util.renderError(body, err && err.message, () => this.openItems(group));
    }
  },

  closeItems() { MApp.Sheet.close('sheet-stock-group-items'); },

  setItemsFilter(mode) {
    this.itemsFilter = mode || 'all';
    this._paintFilterChips();
    this.renderItems();
  },

  _paintFilterChips() {
    const bar = document.getElementById('stock-group-items-filters');
    if (!bar) return;
    bar.querySelectorAll('[data-items-filter]').forEach(b => {
      const on = b.dataset.itemsFilter === this.itemsFilter;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  },

  // The rows the current search and filter leave on screen. Select all
  // and Select none act on exactly this set: a "select all" that quietly
  // reached past the filter would be the one destructive control here,
  // because the save replaces the group's whole membership.
  visibleRows() {
    return MApp.Search.run(this.stockEntries, this.itemsSearch).filter(r => {
      const on = this.selectedKeys.has(MApp.Stock._key(r.name, r.size));
      if (this.itemsFilter === 'selected' && !on) return false;
      if (this.itemsFilter === 'unselected' && on) return false;
      return true;
    });
  },

  selectAllVisible(on) {
    this.visibleRows().forEach(r => {
      const key = MApp.Stock._key(r.name, r.size);
      if (on) this.selectedKeys.add(key);
      else this.selectedKeys.delete(key);
    });
    this.renderItems();
  },

  toggleRow(name, size) {
    const key = MApp.Stock._key(name, size);
    if (this.selectedKeys.has(key)) this.selectedKeys.delete(key);
    else this.selectedKeys.add(key);
    this.renderItems();
  },

  toggleItem(name, on) {
    this.visibleRows()
      .filter(r => String(r.name) === String(name))
      .forEach(r => {
        const key = MApp.Stock._key(r.name, r.size);
        if (on) this.selectedKeys.add(key);
        else this.selectedKeys.delete(key);
      });
    this.renderItems();
  },

  renderItems() {
    const body = document.getElementById('stock-group-items-body');
    if (!body) return;

    const countEl = document.getElementById('stock-group-items-count');
    if (countEl) {
      const n = this.selectedKeys.size;
      countEl.textContent = n === 1 ? '1 row selected' : `${n} rows selected`;
    }

    const visible = this.visibleRows();
    if (visible.length === 0) {
      MApp.Util.renderEmpty(body, {
        title: 'Nothing to show',
        body: 'No stock row matches this search and filter.'
      });
      return;
    }

    // One card per item name, its sizes as chips inside it. Stock is one
    // row per item/size and a flat list of a thousand of those is
    // unreadable on a phone -- the sizes of one item belong together, and
    // the header toggles all of them at once.
    const byName = new Map();
    visible.forEach(r => {
      if (!byName.has(r.name)) byName.set(r.name, []);
      byName.get(r.name).push(r);
    });
    const names = [...byName.keys()].sort((a, b) => String(a).localeCompare(String(b)));

    body.innerHTML = names.map(name => {
      const rows = byName.get(name).slice()
        .sort((a, b) => String(a.size || '').localeCompare(String(b.size || '')));
      const on = rows.filter(r => this.selectedKeys.has(MApp.Stock._key(r.name, r.size))).length;
      const all = on === rows.length;
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div class="mb-card-title">${MApp.Util.escapeHtml(name)}</div>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;"
                  data-item-toggle="${MApp.Util.escapeHtml(name)}" data-item-on="${all ? '0' : '1'}">
            ${on}/${rows.length} · ${all ? 'Clear all' : 'Select all'}
          </button>
        </div>
        <div class="mb-color-chip-list mb-mt-2">
          ${rows.map(r => {
    const checked = this.selectedKeys.has(MApp.Stock._key(r.name, r.size));
    return `
            <div class="mb-color-chip${checked ? ' checked' : ''}">
              <button type="button" class="mb-color-chip-toggle" aria-pressed="${checked ? 'true' : 'false'}"
                      data-size-item="${MApp.Util.escapeHtml(r.name)}" data-size-toggle="${MApp.Util.escapeHtml(r.size || '')}">
                <span>${MApp.Util.escapeHtml(r.size || 'GENERAL')}</span>
                <span class="mb-text-sm${r.isLowStock ? ' mb-alert' : ' mb-text-steel'}">${MApp.Util.formatQty(r.currentStock)}</span>
              </button>
            </div>`;
  }).join('')}
        </div>
      </div>`;
    }).join('');

    body.querySelectorAll('[data-item-toggle]').forEach(btn => {
      btn.addEventListener('click', () => this.toggleItem(btn.dataset.itemToggle, btn.dataset.itemOn === '1'));
    });
    body.querySelectorAll('[data-size-toggle]').forEach(btn => {
      btn.addEventListener('click', () => this.toggleRow(btn.dataset.sizeItem, btn.dataset.sizeToggle));
    });
  },

  async saveItems() {
    const group = this.itemsGroup;
    if (!group) return;

    // Sent as the whole desired set rather than a diff: setStockGroupItems
    // deletes the group's rows and re-inserts these. That also makes an
    // empty selection a real instruction -- empty the group -- rather
    // than a mistake to swallow, so it is confirmed, not blocked.
    const keys = [...this.selectedKeys];
    if (keys.length === 0 &&
        !window.confirm(`Save “${group.name}” with no items? The group stays, but nothing is in it.`)) return;

    // The key is lower-cased for comparison and the server stores what it
    // is given, so send the stock row's own casing back, not the key's.
    // A key with no matching row is one the group already held for an
    // item that has since left Stock; it is carried through unchanged
    // rather than silently dropped by this screen.
    const byKey = {};
    (this.stockRows || []).forEach(r => { byKey[MApp.Stock._key(r.name, r.size)] = r; });
    const payload = keys.map(key => {
      const row = byKey[key];
      if (row) return { name: row.name, size: row.size || '' };
      const at = key.lastIndexOf('||');
      return { name: key.slice(0, at), size: key.slice(at + 2) };
    });

    const btn = document.getElementById('stock-group-items-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple(
      'setStockGroupItems', [{ groupId: group.id, items: payload }], null
    );
    if (btn) { btn.disabled = false; btn.textContent = 'Save items'; }
    if (!res.success) return;

    MApp.Toast.success(res.message || 'Group items saved.');
    this.closeItems();
    this.open();
  }
};


// ================================================================
// DISPATCH PLAN — what is meant to go out, and on what day.
//
// Desktop plans this on a drag-and-drop board: pool items on the left,
// client cards on the right, lines dragged between them. That board is
// the wrong object on a phone and always would be. What survives the
// translation is the thing the floor actually needs from it -- today's
// list, by client, and whether each line has gone yet.
//
// So this is a checklist over the same lines. saveDispatchPlanLine
// upserts ONE line rather than resubmitting a whole plan (see migration
// 027), which is what makes a checklist a faithful client for it: every
// edit here is exactly one line, the same unit the board's drags are.
// ================================================================
MApp.DispatchPlan = {
  lines: [],
  planDate: '',
  clients: [],
  products: [],
  editing: null,
  selection: null,

  async open(dateIso) {
    this.planDate = dateIso || MApp.Util.todayInputValue();
    const dateEl = document.getElementById('dispatch-plan-date');
    if (dateEl) dateEl.value = this.planDate;

    const listEl = document.getElementById('dispatch-plan-list');
    MApp.Util.renderSkeleton(listEl, 4);
    MApp.Sheet.open('sheet-dispatch-plan');
    await this.load();
  },

  close() { MApp.Sheet.close('sheet-dispatch-plan'); },

  onDateChange(value) {
    this.planDate = value || MApp.Util.todayInputValue();
    this.load();
  },

  // `keep`: the refresh after a line is saved or removed -- in place, at
  // the same scroll (MApp.Util.keepScroll).
  async load(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('dispatch-plan-list');
    if (!listEl) return;
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) MApp.Util.renderSkeleton(listEl, 4);
    try {
      const res = await MApp.Api.call('getDispatchPlans');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.load(), keep);
        return;
      }
      this.lines = res.data || [];
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.load(), keep);
    }
  },

  forDate() {
    return this.lines
      .filter(l => String(l.planDate || '').slice(0, 10) === this.planDate)
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  },

  render() {
    const listEl = document.getElementById('dispatch-plan-list');
    if (!listEl) return;

    const rows = this.forDate();
    const done = rows.filter(l => l.fulfilled).length;

    const summary = document.getElementById('dispatch-plan-summary');
    if (summary) {
      summary.textContent = rows.length === 0
        ? 'Nothing planned for this day.'
        : `${done} of ${rows.length} dispatched`;
    }

    if (rows.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'Nothing planned',
        body: 'Tap Add to put a line on this day’s plan.'
      });
      return;
    }

    // Grouped by client, because that is how the loading bay works
    // through it -- one vehicle, one client, everything for them at once.
    const byClient = new Map();
    rows.forEach(l => {
      const key = l.clientName || 'Unassigned';
      if (!byClient.has(key)) byClient.set(key, []);
      byClient.get(key).push(l);
    });

    listEl.innerHTML = [...byClient.entries()].map(([client, lines]) => `
      <div class="mapp-section-label">${MApp.Util.escapeHtml(MApp.Util.formatNameCase(client))}</div>
      ${lines.map(l => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(l.productName || l.productId)}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(l.productId)}${l.transport ? ' · ' + MApp.Util.escapeHtml(l.transport) : ''}</div>
            </div>
            <div style="text-align:right;">
              <div class="mb-card-number">${MApp.Util.formatQty(l.qty)}</div>
            </div>
          </div>
          ${l.remarks ? `<div class="mb-card-sub mb-mt-2">${MApp.Util.escapeHtml(l.remarks)}</div>` : ''}
          ${l.fulfilled
    // A dispatched line is a record, not a plan any more. The server
    // refuses to edit or remove one, so offering either would be
    // offering a save that bounces.
    ? `<div class="mb-mt-2"><span class="mb-chip mb-chip-completed">Dispatched${l.fulfilledDispatchNumber ? ' · ' + MApp.Util.escapeHtml(l.fulfilledDispatchNumber) : ''}</span></div>`
    : `<div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
             <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-plan-action="edit" data-plan-line="${l.lineId}">Edit</button>
             <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-plan-action="remove" data-plan-line="${l.lineId}">Remove</button>
           </div>`}
        </div>`).join('')}
    `).join('');

    listEl.querySelectorAll('[data-plan-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const line = rows.find(l => String(l.lineId) === btn.dataset.planLine);
        if (!line) return;
        if (btn.dataset.planAction === 'edit') this.openForm(line);
        else this.remove(line);
      });
    });
  },

  // ── The form ─────────────────────────────────────────────────────────
  async openForm(line) {
    const stale = MApp.Util.openGuard(this);
    this.editing = line || null;
    this.selection = {
      clientName: line ? line.clientName : '',
      productId: line ? line.productId : '',
      productName: line ? (line.productName || '') : ''
    };

    const titleEl = document.getElementById('dispatch-plan-form-title');
    if (titleEl) titleEl.textContent = line ? 'Edit plan line' : 'Add to plan';
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    set('plan-line-date', line ? String(line.planDate || '').slice(0, 10) : this.planDate);
    set('plan-line-qty', line ? line.qty : '');
    set('plan-line-rate', line && line.rate ? line.rate : '');
    set('plan-line-remarks', line ? (line.remarks || '') : '');
    set('plan-line-transport', line ? (line.transport || '') : '');

    this._paintClient();
    this._paintProduct();
    MApp.Sheet.open('sheet-dispatch-plan-form');

    const [clientsRes, productsRes] = await Promise.all([
      MApp.Api.call('getClientsData').catch(() => null),
      MApp.Api.call('getBOMProductionData').catch(() => null)
    ]);
      if (stale()) return;
    this.clients = clientsRes && clientsRes.success ? (clientsRes.data || []) : [];
    this.products = productsRes && productsRes.success ? (productsRes.data || []) : [];
  },

  closeForm() { MApp.Sheet.close('sheet-dispatch-plan-form'); },

  _paintClient() {
    const el = document.getElementById('plan-line-client-field');
    if (!el) return;
    const name = this.selection.clientName;
    el.textContent = name ? MApp.Util.formatNameCase(name) : 'Choose a client…';
    el.classList.toggle('mb-placeholder', !name);
  },

  _paintProduct() {
    const el = document.getElementById('plan-line-product-field');
    if (!el) return;
    const id = this.selection.productId;
    el.textContent = id ? `${this.selection.productName || id} (${id})` : 'Choose a product…';
    el.classList.toggle('mb-placeholder', !id);
  },

  async pickClient() {
    if (!this.clients.length) { MApp.Toast.error('Client list is still loading. Try again in a moment.'); return; }
    const picked = await MApp.Picker.open({
      title: 'Choose a client',
      items: this.clients.map(c => ({ value: c.name, label: MApp.Util.formatNameCase(c.name), sublabel: c.contact || '' })),
      selectedValue: this.selection.clientName
    });
    if (!picked) return;
    this.selection.clientName = picked.value;
    this._paintClient();
  },

  async pickProduct() {
    if (!this.products.length) { MApp.Toast.error('Product list is still loading. Try again in a moment.'); return; }
    const picked = await MApp.Picker.open({
      title: 'Choose a product',
      items: this.products.map(p => ({ value: p.productId, label: p.productName, sublabel: p.productId })),
      selectedValue: this.selection.productId
    });
    if (!picked) return;
    const match = this.products.find(p => p.productId === picked.value);
    this.selection.productId = picked.value;
    this.selection.productName = match ? match.productName : picked.label;
    this._paintProduct();
  },

  async save() {
    if (!this.selection.clientName) { MApp.Toast.error('Choose a client.'); return; }
    if (!this.selection.productId) { MApp.Toast.error('Choose a product.'); return; }

    const qty = MApp.Util.toNumber(document.getElementById('plan-line-qty')?.value);
    if (!(qty > 0)) { MApp.Toast.error('Enter a quantity greater than zero.'); return; }

    // A new line goes to the end of its day rather than the front. The
    // board's order is somebody's loading sequence, and inserting into
    // the middle of it from here would rearrange a plan nobody asked to
    // rearrange.
    const sortOrder = this.editing
      ? (this.editing.sortOrder || 0)
      : this.forDate().reduce((n, l) => Math.max(n, l.sortOrder || 0), 0) + 1;

    const payload = {
      lineId: this.editing ? this.editing.lineId : '',
      planDate: document.getElementById('plan-line-date')?.value || this.planDate,
      clientName: this.selection.clientName,
      productId: this.selection.productId,
      qty,
      sortOrder,
      rate: MApp.Util.toNumber(document.getElementById('plan-line-rate')?.value),
      remarks: document.getElementById('plan-line-remarks')?.value || '',
      transport: document.getElementById('plan-line-transport')?.value || ''
    };

    const btn = document.getElementById('dispatch-plan-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('saveDispatchPlanLine', [payload], null);
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
    if (!res.success) return;

    MApp.Toast.success(res.message || 'Plan updated.');
    this.closeForm();
    // The saved line may have moved to another day, so follow it rather
    // than leaving the operator looking at a list it is no longer in. That
    // is another day's list, from its top; the same day is kept in place.
    const sameDay = this.planDate === payload.planDate;
    this.planDate = payload.planDate;
    const dateEl = document.getElementById('dispatch-plan-date');
    if (dateEl) dateEl.value = this.planDate;
    this.load({ keep: sameDay });
  },

  async remove(line) {
    if (!window.confirm(`Remove ${line.productName || line.productId} for ${MApp.Util.formatNameCase(line.clientName)} from this plan? The dispatch itself is not affected.`)) return;
    const res = await MApp.Util.mutateSimple('deleteDispatchPlanLine', [line.lineId], null);
    if (res.success) {
      MApp.Toast.success(res.message || 'Removed from plan.');
      this.load({ keep: true });
    }
  }
};
// ================================================================
// CLIENT ORDERS — PI / Estimates (More tab).
//
// A PI is where a client's order enters the system, and marking one
// "Order Confirmed" is what queues the Production lots against it. That
// whole entry point was desktop-only: an order taken on the phone had to
// wait for somebody to reach a laptop before any of it could be made.
//
// Header plus lines, edit-by-replace, exactly like BOM. Product IDs come
// from getBOMProductionData because the server validates every line
// against BOM and rejects anything not defined there -- so the picker
// offers only what will be accepted, rather than letting the operator
// type something the save will bounce.
// ================================================================
MApp.ClientOrders = {
  STATUSES: ['Estimate', 'Order Confirmed', 'Cancelled'],

  // deleteClientOrdersBulk deletes what it can and names what it skipped
  // (anything with a dispatch record or a queued production lot), so a
  // selection that includes an untouchable PI still clears the rest.
  SELECT: {
    key: 'clientOrder', noun: 'PI / Estimate', plural: 'PI / Estimates',
    method: 'deleteClientOrdersBulk',
    payload: rows => [rows.map(r => r.orderNumber)],
    onDone: () => MApp.ClientOrders.open()
  },

  // Product name and ID make an order findable by what was ordered, not
  // only by its number or the client who placed it.
  SEARCH: {
    fields: [
      { key: 'orderNumber', weight: 10, label: 'PI' },
      { key: 'clientName', weight: 8, label: 'Client' },
      { key: '_products', weight: 5, label: 'Products' },
      { key: 'status', weight: 2, label: 'Status' },
      { key: 'orderRemarks', weight: 2, label: 'Remarks' }
    ]
  },

  orders: [],
  entries: [],
  filtered: [],
  searchTerm: '',
  statusFilter: 'all',
  clients: [],
  products: [],
  editing: null,
  lines: [],
  selection: null,

  // Opened again while it is open -- an order saved, deleted or
  // bulk-deleted from it -- this is a refresh in place
  // (MApp.Util.keepScroll): search, pages and scroll all stay.
  async open() {
    const keep = MApp.Sheet.isOpen('sheet-client-orders');
    const listEl = document.getElementById('client-orders-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      const input = document.getElementById('client-orders-search');
      if (input) input.value = '';
      this.searchTerm = '';
      MApp.Paging.reset('clientOrder');
      MApp.SearchBox.attach('client-orders-search', term => this.onSearch(term));

      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Sheet.open('sheet-client-orders');
    }

    try {
      const res = await MApp.Api.call('getClientOrdersData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.open(), keep);
        return;
      }
      this.orders = (res.data || []).map(o => ({
        ...o,
        _products: (o.lines || []).map(l => `${l.productId} ${l.productName}`).join(' ')
      }));
      this.entries = MApp.Search.index(this.orders, this.SEARCH);
      this._applyFilters();
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.open(), keep);
    }
  },

  close() { MApp.Sheet.close('sheet-client-orders'); },

  onSearch(term) {
    this.searchTerm = term || '';
    MApp.Paging.reset('clientOrder');
    this._applyFilters();
    this.render();
  },

  filterBy(status) {
    this.statusFilter = status || 'all';
    MApp.Paging.reset('clientOrder');
    const bar = document.getElementById('client-orders-filters');
    if (bar) {
      bar.querySelectorAll('[data-order-filter]').forEach(b => {
        const on = b.dataset.orderFilter === this.statusFilter;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    this._applyFilters();
    this.render();
  },

  _applyFilters() {
    const hits = MApp.Search.run(this.entries, this.searchTerm);
    this.filtered = this.statusFilter === 'all'
      ? hits
      : hits.filter(o => o.status === this.statusFilter);
  },

  _statusChipClass(status) {
    if (status === 'Order Confirmed') return 'mb-chip-completed';
    if (status === 'Cancelled') return 'mb-chip-cancelled';
    return 'mb-chip-pending';
  },

  render() {
    const listEl = document.getElementById('client-orders-list');
    if (!listEl) return;

    const page = MApp.Paging.take('clientOrder', this.filtered, () => this.render());
    MApp.SearchBox.setCount('client-orders-search', page.shown, page.total, page.meta);

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No PI / Estimates',
        body: this.searchTerm.trim() || this.statusFilter !== 'all'
          ? 'Nothing matches this search and filter.'
          : 'Tap New to record the first one.'
      });
      return;
    }

    listEl.innerHTML = page.rows.map((o, i) => {
      const lines = o.lines || [];
      const totalQty = lines.reduce((sum, l) => sum + (Number(l.qty) || 0), 0);
      // A line the server could not map to a single final-stage process
      // is marked Manual: the PI is confirmed but nothing was queued for
      // it, and somebody has to log that lot by hand. That is the one
      // thing on this card worth interrupting for.
      const manual = lines.filter(l => l.needsManualProduction).length;
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(o.orderNumber)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(MApp.Util.formatNameCase(o.clientName))}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(o.orderDate || '')}</div>
          </div>
          <div style="text-align:right;">
            <span class="mb-chip ${this._statusChipClass(o.status)}">${MApp.Util.escapeHtml(o.status)}</span>
            <div class="mb-card-sub mb-mt-2">${lines.length} line(s) · ${MApp.Util.formatQty(totalQty)}</div>
          </div>
        </div>
        ${manual ? `<div class="mb-mt-2 mb-text-sm" style="color:var(--mb-enamel-amber-ink);">${manual} line(s) need a Production lot logged by hand.</div>` : ''}
        ${o.orderRemarks ? `<div class="mb-card-sub mb-mt-2">${MApp.Util.escapeHtml(o.orderRemarks)}</div>` : ''}
        <div class="mb-mt-2" style="display:flex; gap:var(--mb-sp-4); flex-wrap:wrap;">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-order-action="edit" data-order-index="${i}">Open</button>
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-order-action="delete" data-order-index="${i}">Delete</button>
        </div>
      </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-order-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const o = page.rows[Number(btn.dataset.orderIndex)];
        if (!o) return;
        if (btn.dataset.orderAction === 'edit') this.openForm(o);
        else this.remove(o);
      });
    });

    MApp.Select.enable(listEl, page.rows, this.SELECT);
  },

  // ── Form ─────────────────────────────────────────────────────────────
  async openForm(order) {
    const stale = MApp.Util.openGuard(this);
    this.editing = order || null;
    this.selection = {
      clientName: order ? order.clientName : '',
      status: order ? order.status : 'Estimate'
    };
    this.lines = order && (order.lines || []).length
      ? order.lines.map(l => ({
        productId: l.productId,
        productName: l.productName,
        qty: l.qty,
        lineRemarks: l.lineRemarks || ''
      }))
      : [{ productId: '', productName: '', qty: '', lineRemarks: '' }];

    const titleEl = document.getElementById('client-order-form-title');
    if (titleEl) titleEl.textContent = order ? order.orderNumber : 'New PI / Estimate';

    const dateEl = document.getElementById('client-order-date');
    if (dateEl) dateEl.value = (order && order.dateRaw) || MApp.Util.todayInputValue();
    const remarksEl = document.getElementById('client-order-remarks');
    if (remarksEl) remarksEl.value = (order && order.orderRemarks) || '';

    this._paintClient();
    this._paintStatus();
    this._renderLines();
    MApp.Sheet.open('sheet-client-order-form');

    // Both pickers are best-effort and independent: a failed client list
    // must not also cost the operator the product list.
    const [clientsRes, productsRes] = await Promise.all([
      MApp.Api.call('getClientsData').catch(() => null),
      MApp.Api.call('getBOMProductionData').catch(() => null)
    ]);
        if (stale()) return;
this.clients = clientsRes && clientsRes.success ? (clientsRes.data || []) : [];
    this.products = productsRes && productsRes.success ? (productsRes.data || []) : [];
  },

  closeForm() { MApp.Sheet.close('sheet-client-order-form'); },

  _paintClient() {
    const el = document.getElementById('client-order-client-field');
    if (!el) return;
    const name = this.selection.clientName;
    el.textContent = name ? MApp.Util.formatNameCase(name) : 'Choose a client…';
    el.classList.toggle('mb-placeholder', !name);
  },

  _paintStatus() {
    const el = document.getElementById('client-order-status-field');
    if (el) el.textContent = this.selection.status;
    // Confirming is the consequential one and it is not obvious from the
    // word alone that saving here creates Production lots.
    const hint = document.getElementById('client-order-status-hint');
    if (hint) {
      hint.textContent = this.selection.status === 'Order Confirmed'
        ? 'Saving queues a Pending Production lot for each line whose product maps to one final-stage process. Lines that do not map are flagged for you to log by hand.'
        : 'Nothing is queued into Production until this is Order Confirmed.';
    }
  },

  async pickClient() {
    if (!this.clients.length) {
      MApp.Toast.error('Client list is still loading. Try again in a moment.');
      return;
    }
    const picked = await MApp.Picker.open({
      title: 'Choose a client',
      items: this.clients.map(c => ({ value: c.name, label: MApp.Util.formatNameCase(c.name), sublabel: c.contact || '' })),
      selectedValue: this.selection.clientName
    });
    if (!picked) return;
    this.selection.clientName = picked.value;
    this._paintClient();
  },

  async pickStatus() {
    const picked = await MApp.Picker.open({
      title: 'Status',
      items: this.STATUSES.map(s => ({ value: s, label: s })),
      selectedValue: this.selection.status
    });
    if (!picked) return;
    this.selection.status = picked.value;
    this._paintStatus();
  },

  _linesHtml() {
    return this.lines.map((line, i) => `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Product</label>
          <button type="button" class="mb-picker-field${line.productId ? '' : ' mb-placeholder'}" onclick="MApp.ClientOrders.pickLineProduct(${i})">${line.productId ? MApp.Util.escapeHtml(line.productName || line.productId) + ` (${MApp.Util.escapeHtml(line.productId)})` : 'Choose a product…'}</button>
        </div>
        <div class="mb-field" style="margin-bottom:var(--mb-sp-2);">
          <label>Quantity</label>
          <input type="number" inputmode="decimal" min="0" step="any" value="${line.qty || ''}" oninput="MApp.ClientOrders.updateLine(${i}, 'qty', this.value)">
        </div>
        <div class="mb-field" style="margin-bottom:0;">
          <label>Line remarks</label>
          <input type="text" value="${MApp.Util.escapeHtml(line.lineRemarks || '')}" oninput="MApp.ClientOrders.updateLine(${i}, 'lineRemarks', this.value)">
        </div>
        ${this.lines.length > 1 ? `<button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" onclick="MApp.ClientOrders.removeLine(${i})">Remove</button>` : ''}
      </div>`).join('');
  },

  _renderLines() {
    const el = document.getElementById('client-order-lines');
    if (el) el.innerHTML = this._linesHtml();
  },

  addLine() {
    this.lines.push({ productId: '', productName: '', qty: '', lineRemarks: '' });
    this._renderLines();
  },

  removeLine(i) {
    this.lines.splice(i, 1);
    if (this.lines.length === 0) this.lines.push({ productId: '', productName: '', qty: '', lineRemarks: '' });
    this._renderLines();
  },

  updateLine(i, key, value) {
    if (!this.lines[i]) return;
    this.lines[i][key] = key === 'qty' ? MApp.Util.toNumber(value) : value;
  },

  async pickLineProduct(i) {
    if (!this.lines[i]) return;
    if (!this.products.length) {
      MApp.Toast.error('Product list is still loading. Try again in a moment.');
      return;
    }
    const picked = await MApp.Picker.open({
      title: 'Choose a product',
      items: this.products.map(p => ({ value: p.productId, label: p.productName, sublabel: p.productId })),
      selectedValue: this.lines[i].productId
    });
    if (!picked || !this.lines[i]) return;
    const match = this.products.find(p => p.productId === picked.value);
    this.lines[i].productId = picked.value;
    this.lines[i].productName = match ? match.productName : picked.label;
    this._renderLines();
  },

  async save() {
    const client = this.selection.clientName;
    if (!client) { MApp.Toast.error('Choose a client.'); return; }

    const lines = this.lines
      .filter(l => l.productId && MApp.Util.toNumber(l.qty) > 0)
      .map(l => ({
        productId: l.productId,
        productName: l.productName,
        qty: MApp.Util.toNumber(l.qty),
        lineRemarks: String(l.lineRemarks || '').trim()
        // productionPushed is deliberately not sent: save_client_order
        // recomputes it per product from the rows already in the table
        // (a COUNT, not a flag), so a second line for a product that was
        // pushed once is not wrongly marked pushed. A value from here
        // would be ignored, and sending one would read as if it mattered.
      }));

    if (lines.length === 0) {
      MApp.Toast.error('Add at least one product line with a quantity.');
      return;
    }

    const payload = {
      orderNumber: this.editing ? this.editing.orderNumber : '',
      clientName: client,
      status: this.selection.status,
      orderDate: document.getElementById('client-order-date')?.value || '',
      orderRemarks: document.getElementById('client-order-remarks')?.value || '',
      lines
    };

    const btn = document.getElementById('client-order-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('saveClientOrder', [payload], null);
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
    if (!res.success) return;

    // The server's message is the only place that says how many lines
    // were queued into Production and how many need logging by hand.
    // Replacing it with "Saved." would drop the half of the outcome the
    // operator has to act on.
    MApp.Toast.success(res.message || 'PI / Estimate saved.');
    this.closeForm();
    this.open();
  },

  async remove(order) {
    // The server refuses this outright when the PI has dispatch records
    // or a queued Production lot, and says which. Nothing is pre-judged
    // here; the refusal is reported as it comes back.
    if (!window.confirm(`Delete PI / Estimate ${order.orderNumber} for ${MApp.Util.formatNameCase(order.clientName)}? Its ${(order.lines || []).length} line(s) go with it.`)) return;
    const res = await MApp.Util.mutateSimple('deleteClientOrder', [order.orderNumber], null);
    if (res.success) {
      MApp.Toast.success(res.message || 'PI / Estimate deleted.');
      this.open();
    }
  }
};

// ================================================================
// PRODUCTION SHEET — a lot's customized component list.
//
// What actually goes out with a lot is not always what its recipe says:
// a substitution asked for by the customer, a size swapped at the
// machine. The Production Sheet records that separately from the lot's
// real consumption, which it never touches. Making one was desktop-only,
// so the change was made at the machine and written down at a desk later
// if at all.
//
// Desktop renders this as a Common table plus a per-colour matrix with
// one column per colour. That is a rendering, not the data: underneath
// it is a flat list of components each tagged with its own colour, which
// is exactly what save_production_sheet stores and reads back. This
// screen groups that same list by colour down the page instead of across
// it -- nothing is lost, and a wide editable grid is the wrong shape for
// a phone held in one hand.
//
// Printing it WAS the one thing left out, on the grounds that desktop's
// layout was its own work. It is back: the sheet is what goes out to the
// floor with the lot, and a sheet you can fill in on a phone but only
// print from a desk is half a feature.
// ================================================================
// ================================================================
// PRODUCTION SHEET GROUPING -- desktop's, verbatim.
//
// How a lot's components become the printed Production Sheet: Common
// items listed once; the per-colour items folded into one row per ITEM
// with a quantity under each colour (and a "(Pink)"-style tag where a
// colour uses a different literal item); packing and variant buckets that
// are not colours kept apart as sub-groups. Deciding which entries are
// one row is most of it -- four passes, each explained where it lives, in
// production.js.
//
// This is that code. Desktop's print path is the reference and is
// read-only from here, so the methods are copied rather than shared, with
// their names kept so each can be found beside its original, and only
// their reads of desktop's App.State rewired to the lookups one grouping
// is made with. mobile_production_sheet_print.test.js runs desktop's
// production.js against the same lots and fails if the two disagree.
// ================================================================
MApp.SheetGrouping = {
  // One grouping, bound to Items Master (a component's narration and base
  // unit) and Color Master (which groups are colours, and which words in
  // an item's name are its colour).
  using({ items, colors } = {}) {
    return Object.assign(Object.create(this), {
      items: items || [],
      colors: colors || [],
      _colorVocabCache: null,
      _colorVocabCacheSrc: null
    });
  },

  items: [],
  colors: [],

  // core.js's App.Utils.isCommonColorGroup and sameText.
  isCommonColorGroup(colorGroup) {
    return String(colorGroup == null ? '' : colorGroup).trim().toUpperCase() === 'COMMON';
  },

  sameText(a, b) {
    return String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();
  },

  // api.js's toNumber, which production.js calls as a global. Kept here
  // rather than read off the global so the grouping does not depend on
  // what else a page has loaded -- and it is Number(), not MApp.Util's
  // parseFloat, so a quantity reads exactly as desktop reads it.
  toNumber(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  },

  // production.js#_resolveSheetColorKey
  _resolveSheetColorKey(comp) {
    const colorGroup = String(comp.colorGroup || '').trim();
    if (colorGroup && !this.isCommonColorGroup(colorGroup)) return colorGroup;
    return String(comp.color || '').trim();
  },

  // production.js#_isColorGroupName
  _isColorGroupName(name) {
    let rest = String(name || '').trim().toLowerCase();
    if (!rest) return false;
    if (this.isCommonColorGroup(rest)) return false;

    const master = (this.colors || [])
      .map(c => String(c.name || '').trim().toLowerCase())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    if (master.length === 0) return true;

    let matchedAny = false;
    while (rest) {
      const withoutDelim = rest.replace(/^[-/\s]+/, '');
      if (withoutDelim !== rest) { rest = withoutDelim; continue; }
      const hit = master.find(m => rest.startsWith(m));
      if (!hit) return false;
      rest = rest.slice(hit.length);
      matchedAny = true;
    }
    return matchedAny;
  },

  // production.js#_lookupSheetItem
  _lookupSheetItem(itemName, size) {
    const name = String(itemName || '').trim();
    if (!name) return null;
    return (this.items || []).find(i =>
      this.sameText(i.name, name) && this.sameText(i.size || '', size || ''));
  },

  // production.js#_resolveDisplayUnit
  _resolveDisplayUnit(itemName, size) {
    const match = this._lookupSheetItem(itemName, size);
    if (match === null) return '';
    return (match && match.baseUnit) || 'Pcs';
  },

  // production.js#_sheetRowUnit
  _sheetRowUnit(row) {
    if (row && row.unit) return row.unit;
    return this._resolveDisplayUnit(row?.itemName, row?.size);
  },

  // production.js#_resolveDisplayNarration
  _resolveDisplayNarration(itemName, size, fallback) {
    const stored = String(fallback || '').trim();
    const match = this._lookupSheetItem(itemName, size);
    if (!match) return stored;
    return String(match.narration || '').trim();
  },

  // production.js#_getCommonItemsWithColorOverride
  _getCommonItemsWithColorOverride(components) {
    const overrideKeys = new Set((components || [])
      .filter(c => c.colorGroup && !this.isCommonColorGroup(c.colorGroup) && c.sourceType !== 'POOL')
      .map(c => this._itemSlotKey(this._stripColorSubstring(c.itemName || '', c.colorGroup), c.size))
    );
    return (components || []).filter(c =>
      (!c.colorGroup || this.isCommonColorGroup(c.colorGroup)) &&
      c.sourceType !== 'POOL' &&
      overrideKeys.has(this._itemSlotKey(c.itemName, c.size))
    );
  },

  // production.js#_stripColorSubstring
  _stripColorSubstring(itemName, color) {
    if (!color || !itemName) return itemName;
    const lowerName = itemName.toLowerCase();
    const candidates = this._isColorGroupName(color)
      ? [color, ...color.split(/[\s\-_]+/)].filter(Boolean)
      : [color];

    for (const candidate of candidates) {
      const idx = lowerName.indexOf(candidate.toLowerCase());
      if (idx === -1) continue;
      const stripped = (itemName.slice(0, idx) + itemName.slice(idx + candidate.length))
        .replace(/[\s\-_]+/g, ' ')
        .trim();
      return stripped || itemName;
    }
    return itemName;
  },

  // production.js#_itemSlotKey
  _itemSlotKey(name, size) {
    return `${(name || '').trim().toLowerCase()}|${(size || '').trim().toLowerCase()}`;
  },

  // production.js#_colorMasterVocabulary
  _colorMasterVocabulary() {
    const colors = this.colors || [];
    if (this._colorVocabCacheSrc === colors && this._colorVocabCache) return this._colorVocabCache;

    const words = new Set();
    const phrases = [];
    colors.forEach(c => {
      const name = String((c && c.name) || '').trim();
      if (!name) return;
      const tokens = name.split(/[^a-z0-9]+/i).map(t => t.toLowerCase()).filter(Boolean);
      if (tokens.length === 0) return;
      if (tokens.length === 1) words.add(tokens[0]);
      else phrases.push(tokens);
    });
    phrases.sort((a, b) => b.length - a.length);

    this._colorVocabCacheSrc = colors;
    this._colorVocabCache = { words, phrases };
    return this._colorVocabCache;
  },

  // production.js#_stripAllColorTokens
  _stripAllColorTokens(itemName) {
    const raw = String(itemName || '').trim();
    if (!raw) return raw;
    const { words, phrases } = this._colorMasterVocabulary();
    if (words.size === 0 && phrases.length === 0) return raw;

    const parts = raw.split(/([^a-z0-9]+)/i).filter(p => p !== '');
    const tokens = [];
    for (let i = 0; i < parts.length; i += 2) tokens.push({ text: parts[i], sep: parts[i + 1] || '', drop: false });

    const lower = tokens.map(t => t.text.toLowerCase());
    phrases.forEach(phrase => {
      for (let i = 0; i + phrase.length <= tokens.length; i++) {
        if (tokens.slice(i, i + phrase.length).some(t => t.drop)) continue;
        if (phrase.every((p, k) => lower[i + k] === p)) {
          for (let k = 0; k < phrase.length; k++) tokens[i + k].drop = true;
        }
      }
    });
    tokens.forEach((t, i) => { if (words.has(lower[i])) t.drop = true; });

    const kept = tokens.filter(t => !t.drop);
    if (kept.length === 0) return raw;

    let out = '';
    kept.forEach((t, i) => {
      if (i === 0) { out = t.text; return; }
      const sep = kept[i - 1].sep;
      out += /^[-_]$/.test(sep) ? `-${t.text}` : ` ${t.text}`;
    });
    out = out.trim();
    return out || raw;
  },

  // production.js#_colorStrippedKey
  _colorStrippedKey(residue, size) {
    return this._itemSlotKey(String(residue || '').replace(/[\s\-_]+/g, ' ').trim(), size);
  },

  // production.js#_reconstructPerColorRows
  _reconstructPerColorRows(entries) {
    if (!entries || entries.length === 0) return [];

    const indexOf = new Map(entries.map((e, i) => [e, i]));
    const firstIndexOf = cells => Math.min(...cells.map(c => indexOf.get(c)));
    const rowFrom = cells => ({
      firstIndex: firstIndexOf(cells),
      size: cells[0].size,
      narration: cells[0].narration,
      unit: cells.find(c => c.unit)?.unit || '',
      cells
    });

    const byItemKey = new Map();
    entries.forEach(e => {
      const key = this._itemSlotKey(e.itemName, e.size);
      if (!byItemKey.has(key)) byItemKey.set(key, []);
      byItemKey.get(key).push(e);
    });

    const sharedRowCells = [];
    const remaining = [];
    byItemKey.forEach(group => {
      const colorsInGroup = new Set(group.map(e => e.colorKey));
      if (colorsInGroup.size > 1) {
        sharedRowCells.push(group);
      } else {
        remaining.push(...group);
      }
    });
    const sharedRows = this._pairTwoColorSharedRowGroups(sharedRowCells).map(rowFrom);
    const remainingOrdered = remaining.slice().sort((a, b) => indexOf.get(a) - indexOf.get(b));

    const byColor = new Map();
    remainingOrdered.forEach(e => {
      if (!byColor.has(e.colorKey)) byColor.set(e.colorKey, []);
      byColor.get(e.colorKey).push(e);
    });
    const colorKeys = Array.from(byColor.keys());
    const counts = colorKeys.map(c => byColor.get(c).length);
    const evenCoverage = colorKeys.length > 1 && counts.every(n => n === counts[0]);

    const rowsByName = () => this._reconstructPerColorRowsByName(remainingOrdered)
      .map(row => ({ ...row, firstIndex: firstIndexOf(row.cells) }));

    let positionalRows;
    if (evenCoverage) {
      const zipped = Array.from({ length: counts[0] }, (_, i) => rowFrom(colorKeys.map(c => byColor.get(c)[i])));
      positionalRows = this._positionalRowsAgreeWithNames(zipped) ? zipped : rowsByName();
    } else {
      positionalRows = rowsByName();
    }

    const allRows = this._mergeRowsByColorStrippedName([...sharedRows, ...positionalRows]);
    return allRows.sort((a, b) => a.firstIndex - b.firstIndex);
  },

  // production.js#_positionalRowsAgreeWithNames
  _positionalRowsAgreeWithNames(rows) {
    return (rows || []).every(row => {
      const residues = new Set((row.cells || [])
        .map(c => this._stripAllColorTokens(c.itemName || '').trim().toLowerCase())
        .filter(Boolean));
      return residues.size <= 1;
    });
  },

  // production.js#_mergeRowsByColorStrippedName
  _mergeRowsByColorStrippedName(rows) {
    if (!rows || rows.length < 2) return rows || [];

    const order = [];
    const groups = new Map();
    rows.forEach(row => {
      const residue = this._stripAllColorTokens(row.cells[0]?.itemName || '');
      const key = this._colorStrippedKey(residue, row.size);
      if (!groups.has(key)) { groups.set(key, { residue, rows: [] }); order.push(key); }
      groups.get(key).rows.push(row);
    });

    const merged = [];
    order.forEach(key => {
      const group = groups.get(key);
      if (group.rows.length === 1) { merged.push(group.rows[0]); return; }

      const seen = new Set();
      const disjoint = group.rows.every(row =>
        row.cells.every(cell => {
          const c = String(cell.colorKey || '').trim().toLowerCase();
          if (seen.has(c)) return false;
          seen.add(c);
          return true;
        }));
      if (!disjoint) { merged.push(...group.rows); return; }

      const cells = group.rows.flatMap(row => row.cells);
      merged.push({
        firstIndex: Math.min(...group.rows.map(r => r.firstIndex)),
        size: group.rows[0].size,
        narration: group.rows.find(r => r.narration)?.narration || '',
        unit: group.rows.find(r => r.unit)?.unit || '',
        label: group.residue,
        cells
      });
    });
    return merged;
  },

  // production.js#_pairTwoColorSharedRowGroups
  _pairTwoColorSharedRowGroups(sharedRowCellGroups) {
    const byColorPair = new Map();
    const untouched = [];
    (sharedRowCellGroups || []).forEach(cells => {
      const colorsInRow = Array.from(new Set(cells.map(c => c.colorKey)));
      if (colorsInRow.length !== 2) { untouched.push(cells); return; }
      const key = colorsInRow.slice().sort().join('\u0000');
      if (!byColorPair.has(key)) byColorPair.set(key, { colors: colorsInRow, rows: [] });
      byColorPair.get(key).rows.push(cells);
    });

    const pairGroups = Array.from(byColorPair.values());
    if (pairGroups.length < 2) return [...untouched, ...pairGroups.flatMap(g => g.rows)];

    const seenColors = new Set();
    let disjoint = true;
    pairGroups.forEach(g => g.colors.forEach(c => {
      if (seenColors.has(c)) disjoint = false;
      seenColors.add(c);
    }));
    const counts = pairGroups.map(g => g.rows.length);
    const evenCounts = counts.every(n => n === counts[0]);
    if (!disjoint || !evenCounts) return [...untouched, ...pairGroups.flatMap(g => g.rows)];

    const merged = Array.from({ length: counts[0] }, (_, i) => pairGroups.flatMap(g => g.rows[i]));
    return [...untouched, ...merged];
  },

  // production.js#_reconstructPerColorRowsByName
  _reconstructPerColorRowsByName(entries) {
    const groupsByItemKey = new Map();
    entries.forEach(e => {
      const key = this._itemSlotKey(e.itemName, e.size);
      if (!groupsByItemKey.has(key)) groupsByItemKey.set(key, new Set());
      groupsByItemKey.get(key).add(e.colorKey);
    });
    const sharedKeys = new Set();
    groupsByItemKey.forEach((set, key) => { if (set.size > 1) sharedKeys.add(key); });

    const rows = [];
    const rowIndex = new Map();
    entries.forEach(e => {
      const displayName = sharedKeys.has(this._itemSlotKey(e.itemName, e.size))
        ? (e.itemName || '').trim()
        : this._stripColorSubstring(e.itemName || '', e.colorKey);
      const rowKey = [displayName, e.size || ''].join('|').toLowerCase();
      let row = rowIndex.get(rowKey);
      if (!row) {
        row = { size: e.size, narration: e.narration, unit: e.unit, cells: [] };
        rowIndex.set(rowKey, row);
        rows.push(row);
      }
      if (!row.unit) row.unit = e.unit;
      row.cells.push(e);
    });
    return rows;
  },

  // production.js#_rowDisplayName
  _rowDisplayName(row) {
    if (row.label) return row.label;
    const primary = row.cells[0];
    const distinctNames = Array.from(new Set(row.cells.map(c => (c.itemName || '').trim().toLowerCase())));
    if (distinctNames.length === 1) return (primary.itemName || '').trim();
    if (distinctNames.length < row.cells.length) {
      return this._longestCommonTokenPrefix(row.cells.map(c => c.itemName)) || (primary.itemName || '').trim();
    }
    return this._stripRowOwnColorSubstring(primary.itemName || '', row.cells.map(c => c.colorKey));
  },

  // production.js#_stripRowOwnColorSubstring
  _stripRowOwnColorSubstring(itemName, colorKeys) {
    for (const color of colorKeys) {
      const stripped = this._stripColorSubstring(itemName, color);
      if (stripped !== itemName) return stripped;
    }
    return itemName;
  },

  // production.js#_longestCommonTokenPrefix
  _longestCommonTokenPrefix(names) {
    const tokenLists = (names || []).map(n => String(n || '').split(/([^a-z0-9]+)/i).filter(p => p !== ''));
    if (tokenLists.length === 0) return '';
    const shortest = Math.min(...tokenLists.map(t => t.length));
    let prefix = [];
    for (let i = 0; i < shortest; i++) {
      const token = tokenLists[0][i];
      if (!tokenLists.every(list => list[i].toLowerCase() === token.toLowerCase())) break;
      prefix.push(token);
    }
    return prefix.join('').replace(/[\s\-_]+$/, '').trim();
  },

  // production.js#_cellItemTag
  _cellItemTag(rowLabel, cellItemName) {
    const labelTokens = new Set(
      String(rowLabel || '').split(/[^a-z0-9]+/i).map(t => t.trim().toLowerCase()).filter(Boolean)
    );

    const parts = String(cellItemName || '').split(/([^a-z0-9]+)/i).filter(p => p !== '');
    const segments = [];
    let segment = '';
    for (let i = 0; i < parts.length; i += 2) {
      const token = parts[i];
      if (!token || labelTokens.has(token.toLowerCase())) {
        if (segment) { segments.push(segment); segment = ''; }
        continue;
      }
      if (!segment) {
        segment = token;
      } else {
        const sep = parts[i - 1] || '';
        segment += /^[-_]$/.test(sep) ? `-${token}` : ` ${token}`;
      }
    }
    if (segment) segments.push(segment);
    return segments.join(' ');
  },

  // production.js#groupComponentsForSheet
  groupComponentsForSheet(components, knownColors) {
    const common = [];
    const colors = new Set(knownColors || []);

    const commonOverrideComps = this._getCommonItemsWithColorOverride(components || []);
    const pendingCommonOverrides = [];
    const perColorEntries = [];

    (components || []).forEach(comp => {
      const colorKey = this._resolveSheetColorKey(comp);
      const qty = comp.requiredQty !== undefined ? this.toNumber(comp.requiredQty) : this.toNumber(comp.qty);
      const narration = this._resolveDisplayNarration(comp.itemName, comp.size, comp.narration);
      const unit = this._resolveDisplayUnit(comp.itemName, comp.size);

      if (!colorKey) {
        if (commonOverrideComps.includes(comp)) {
          const overriddenColors = new Set(
            (components || [])
              .filter(o => o !== comp && this._resolveSheetColorKey(o) &&
                this._itemSlotKey(this._stripColorSubstring(o.itemName || '', this._resolveSheetColorKey(o)), o.size) === this._itemSlotKey(comp.itemName, comp.size))
              .map(o => this._resolveSheetColorKey(o))
          );
          pendingCommonOverrides.push({ comp, qty, narration, unit, overriddenColors });
          return;
        }
        common.push({ itemName: comp.itemName || '', size: comp.size || '', narration, unit, qty });
        return;
      }

      colors.add(colorKey);
      perColorEntries.push({ colorKey, itemName: comp.itemName || '', size: comp.size || '', narration, unit, qty, poolColor: (comp.poolColor || '').trim() });
    });

    const matrixSlots = this._reconstructPerColorRows(perColorEntries).map(row => {
      const itemName = this._rowDisplayName(row);
      const slot = { itemName, size: row.size, narration: row.narration, unit: row.unit, colors: {}, cellItems: {}, cellPoolColors: {} };
      row.cells.forEach(cell => {
        slot.colors[cell.colorKey] = (slot.colors[cell.colorKey] || 0) + cell.qty;
        slot.cellItems[cell.colorKey] = cell.itemName;
        if (cell.poolColor) slot.cellPoolColors[cell.colorKey] = cell.poolColor;
      });
      return slot;
    });

    const matrixIndex = new Map();
    matrixSlots.forEach(s => matrixIndex.set([s.itemName, s.size].join('|').toLowerCase(), s));

    const allColors = Array.from(colors);
    pendingCommonOverrides.forEach(({ comp, qty, narration, unit, overriddenColors }) => {
      const fallbackColors = allColors.filter(c => !overriddenColors.has(c));
      if (fallbackColors.length === 0) return;
      const perColorQty = qty / fallbackColors.length;
      const displayName = comp.itemName || '';
      const slotKey = [displayName, comp.size || ''].join('|').toLowerCase();
      let slot = matrixIndex.get(slotKey);
      if (!slot) {
        slot = { itemName: displayName, size: comp.size || '', narration, unit, colors: {}, cellItems: {}, cellPoolColors: {} };
        matrixIndex.set(slotKey, slot);
        matrixSlots.push(slot);
      }
      if (!slot.unit) slot.unit = unit;
      fallbackColors.forEach(c => {
        slot.colors[c] = (slot.colors[c] || 0) + perColorQty;
        if (!slot.cellItems[c]) slot.cellItems[c] = displayName;
      });
    });

    return { common, matrixSlots, colors: allColors.sort((a, b) => a.localeCompare(b)) };
  },

  // production.js#_groupMatrixSlotsForSheet
  _groupMatrixSlotsForSheet(matrixSlots) {
    const groups = new Map();
    const manualSlots = [];
    (matrixSlots || []).forEach(slot => {
      const slotColors = Object.keys(slot.colors || {});
      if (slotColors.length === 0) { manualSlots.push(slot); return; }
      const sortedColors = slotColors.slice().sort((a, b) => a.localeCompare(b));
      const signature = sortedColors.join('|').toLowerCase();
      if (!groups.has(signature)) groups.set(signature, { colors: sortedColors, slots: [] });
      groups.get(signature).slots.push(slot);
    });
    return { autoGroups: Array.from(groups.values()), manualSlots };
  },
};

// ================================================================
// INSPECTION — a floor inspector goes through a production lot's
// checklist (its live Production Sheet), ticking each item that is
// accounted for and writing a remark on any that is not right, ticks "Needs
// admin review" when something is wrong, and clears the lot.
// inspection_service.py owns every rule: what the checklist
// is, which ticks still count after an admin edits the lot, who may clear
// what, and whether the sheet moved under a submit. This screen draws what
// it is given and sends one decision at a time, then takes the server's
// word for the result -- an item's state after a tap comes back with the
// save.
//
// Clearing never changes the lot's own status (only Completed moves
// stock). The first tick moves a Pending lot to In Progress, and the
// server says when it did.
// ================================================================
MApp.Inspection = {
  // Where a lot stands, as inspection_service.stage() names it. A badge on
  // each lot and a chip each; the list itself keeps the server's order
  // (see _applyFilters).
  STAGES: {
    needs_review: { label: 'Needs review', cls: 'mb-insp-stage-review' },
    complete: { label: 'All checked', cls: 'mb-insp-stage-complete' },
    partial: { label: 'Partially checked', cls: 'mb-insp-stage-partial' },
    not_started: { label: 'Not started', cls: 'mb-insp-stage-not-started' },
    cleared: { label: 'Inspected', cls: 'mb-insp-stage-cleared' }
  },

  SEARCH: {
    fields: [
      { key: 'lotNumber', weight: 10, label: 'Lot' },
      { key: 'processName', weight: 7, label: 'Process' },
      { key: 'outputItemName', weight: 5, label: 'Item' },
      { key: 'date', weight: 3, label: 'Date' }
    ]
  },

  lots: [],
  filtered: [],
  filter: 'all',
  searchTerm: '',
  data: null,
  rowIdx: null,
  _saving: new Set(),
  _reconcile: null,
  // The row whose remark is open in sheet-inspection-remark.
  _remarkKey: null,

  // ── The lot list ───────────────────────────────────────────────────
  async open() {
    const searchInput = document.getElementById('inspections-search');
    if (searchInput) searchInput.value = '';
    this.searchTerm = '';
    MApp.SearchBox.attach('inspections-search', term => this.onSearch(term));
    this.filter = 'all';
    this._paintFilterChips();
    this._watchWidth();
    MApp.Paging.reset('inspection');
    MApp.Sheet.open('sheet-inspections');
    await this.load();
  },

  close() {
    MApp.Sheet.close('sheet-inspections');
  },

  // _listReady says the list on screen is drawn from this.lots: not the
  // skeleton, not an error with its Retry -- which a redraw must not paint
  // over (_watchWidth).
  //
  // `keep`: back from a lot's checklist -- the list stays up, ready, and
  // comes back under the same search, filter, pages and scroll
  // (MApp.Util.keepScroll), so the next lot down is where it was.
  async load(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('inspections-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      this._listReady = false;
      MApp.Util.renderSkeleton(listEl, 4);
    }
    try {
      const res = await MApp.Api.call('getInspectionLots');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.load(), keep);
        return;
      }
      this.lots = res.data || [];
      this._listReady = true;
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this._applyFilters();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.load(), keep);
    }
  },

  onSearch(term) {
    MApp.Paging.reset('inspection');
    this.searchTerm = String(term || '').trim();
    this._applyFilters();
  },

  filterBy(filter) {
    this.filter = filter;
    this._paintFilterChips();
    MApp.Paging.reset('inspection');
    this._applyFilters();
  },

  _paintFilterChips() {
    document.querySelectorAll('#inspections-filter-bar .mb-filter-chip').forEach(chip => {
      chip.classList.toggle('active', chip.dataset.inspFilter === this.filter);
    });
  },

  _stage(insp) {
    const stage = (insp || {}).stage;
    return this.STAGES[stage] ? stage : 'not_started';
  },

  // "To inspect" is the work list: every lot not yet cleared that is still
  // Pending or In Progress, or whose inspection has been started. A started
  // one stays until it is cleared even if Production completes the lot
  // meanwhile -- it used to drop out half-checked, and showed again only
  // under its stage chip. A cancelled lot cannot be inspected (the server
  // refuses), so it never shows here. Every other chip is one stage;
  // "Inspected" includes lots completed since.
  _matches(lot) {
    const stage = this._stage(lot.inspection);
    if (this.filter === 'all') {
      const status = String(lot.status || '').toLowerCase();
      const started = ['in_progress', 'flagged'].includes((lot.inspection || {}).status);
      return stage !== 'cleared' && status !== 'cancelled'
        && (status === 'pending' || status === 'in progress' || started);
    }
    return stage === this.filter;
  },

  // In the server's order -- newest lot first -- whatever stage each is at.
  // The list used to sort by stage (needs review, then all checked, then
  // partly checked, then untouched), so ticking one item moved a lot from
  // the bottom block to the top, and coming back to the list at the same
  // scroll position it was no longer there: lots seemed to disappear from
  // one load and reappear in another (reported 2026-11-03). The stage is
  // on every row, and each stage has its own chip.
  _applyFilters() {
    const base = this.lots.filter(lot => this._matches(lot));
    this.filtered = MApp.Search.run(MApp.Search.index(base, this.SEARCH), this.searchTerm);
    this.render();
  },

  // Cards on a phone; on a wider screen a table, one row per lot, the list
  // element itself holding the table (owner, 2026-10-26: "use tabular
  // format").
  render() {
    const listEl = document.getElementById('inspections-list');
    if (!listEl) return;
    const wide = this._wide();
    listEl.classList.toggle('mb-insp-tabular', wide && this.filtered.length > 0);
    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: this.lots.length ? 'No lots here' : 'Nothing to inspect',
        body: this.lots.length ? 'Try a different search or filter.' : 'Pending and In Progress lots, and any inspection under way, appear here.'
      });
      return;
    }
    const page = MApp.Paging.take('inspection', this.filtered, () => this.render());
    MApp.SearchBox.setCount('inspections-search', page.shown, page.total, page.meta);
    const e = MApp.Util.escapeHtml;
    listEl.innerHTML = (wide ? this._tableHeadHtml() : '') + page.rows.map(lot => {
      return wide ? this._rowHtml(lot, e) : this._cardHtml(lot, e);
    }).join('') + MApp.Paging.moreHtml(page);
    listEl.querySelectorAll('[data-insp-lot]').forEach(btn => {
      btn.addEventListener('click', () => this.openChecklist(Number(btn.dataset.inspLot)));
    });
  },

  // The width from which the inspection screens are tables: the same 46rem
  // as the checklist's table in mobile_styles.css.
  WIDE: '(min-width: 46rem)',

  _wide() {
    return typeof window.matchMedia === 'function' && window.matchMedia(this.WIDE).matches;
  },

  // Redraws the lot list when the screen crosses that width -- a tablet
  // turned between portrait and landscape -- so the layout always fits.
  _watchWidth() {
    if (this._widthQuery || typeof window.matchMedia !== 'function') return;
    this._widthQuery = window.matchMedia(this.WIDE);
    if (typeof this._widthQuery.addEventListener !== 'function') return;
    this._widthQuery.addEventListener('change', () => {
      if (this._isOpen('sheet-inspections') && this._listReady) this.render();
    });
  },

  // The table's columns. The ticked count is in the Inspection badge
  // ("Partially checked 2/5"), so it takes no column of its own.
  _tableHeadHtml() {
    return `
      <div class="mb-insp-lhead" aria-hidden="true">
        <span>Lot</span><span>Process · Item</span><span>Lot status</span><span>Inspection</span><span>Updated</span>
      </div>`;
  },

  // One lot as a row of the table: the whole row opens its checklist.
  _rowHtml(lot, e) {
    return `
      <button type="button" class="mb-insp-lrow" data-insp-lot="${e(lot.rowIdx)}">
        <span><span class="mb-card-title">${e(lot.lotNumber)}</span><span class="mb-insp-lsub">${e(lot.date)}</span></span>
        <span>${e(lot.processName)}<span class="mb-insp-lsub">${e(lot.outputItemName || lot.productName || '')}</span></span>
        <span><span class="mb-chip ${MApp.Util.statusChipClass(lot.status)}">${e(lot.status)}</span></span>
        <span>${this._stateBadge(lot)}${this._remarkCount(lot) ? `<span class="mb-insp-lsub">${e(this._remarkCount(lot))}</span>` : ''}</span>
        <span class="mb-insp-lsub">${e(this._when(lot.lastUpdated))}</span>
      </button>`;
  },

  // "Partially checked 3/5", "Needs review 2/5": the stage, with the count
  // wherever it is not already implied.
  _stateBadge(lot) {
    const insp = lot.inspection || {};
    const s = insp.summary || {};
    const stage = this._stage(insp);
    const { label, cls } = this.STAGES[stage];
    if (stage === 'cleared') {
      return `<span class="mb-insp-badge ${cls}">${label}${insp.changedSinceCleared ? ' · sheet changed since' : ''}</span>`;
    }
    const recheck = (s.revised || 0) + (s.added || 0);
    const count = stage === 'partial' || stage === 'needs_review' ? ` ${s.checked}/${s.total}` : '';
    return `<span class="mb-insp-badge ${cls}">${label}${count}${recheck ? ` · ${recheck} to re-check` : ''}</span>`;
  },

  // "2 item remarks": how many items the inspector wrote a remark on.
  _remarkCount(lot) {
    const n = Number(((lot.inspection || {}).summary || {}).remarked) || 0;
    return n ? `${n} item remark${n === 1 ? '' : 's'}` : '';
  },

  _cardHtml(lot, e) {
    const updated = this._when(lot.lastUpdated);
    const remarks = this._remarkCount(lot);
    const sub = [lot.processName, lot.outputItemName].filter(Boolean).map(e).join(' · ');
    return `
      <button type="button" class="mb-card mb-card-tappable mb-insp-card" style="border:none;" data-insp-lot="${e(lot.rowIdx)}">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${e(lot.lotNumber)}</div>
            <div class="mb-card-sub">${sub}</div>
          </div>
          <span class="mb-chip ${MApp.Util.statusChipClass(lot.status)}">${e(lot.status)}</span>
        </div>
        <div class="mb-insp-card-meta">
          ${this._stateBadge(lot)}
          <span>${e(lot.itemCount)} item${lot.itemCount === 1 ? '' : 's'}</span>
          ${remarks ? `<span>${e(remarks)}</span>` : ''}
          ${updated ? `<span>Updated ${e(updated)}</span>` : ''}
        </div>
      </button>`;
  },

  // "25 Oct, 14:05": read at a glance on a card.
  _when(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  },

  _isOpen(sheetId) {
    return MApp.Sheet._stack.some(s => s.id === sheetId);
  },

  // ── The checklist ──────────────────────────────────────────────────
  // Opening a lot changes nothing on it. Its first check does (server).
  async openChecklist(rowIdx) {
    this.rowIdx = rowIdx;
    MApp.Sheet.open('sheet-inspection');
    await this._loadChecklist();
  },

  closeChecklist() {
    MApp.Sheet.close('sheet-inspection');
    // Counts and badges on the list may have moved while it was open.
    if (this._isOpen('sheet-inspections')) this.load({ keep: true });
  },

  async _loadChecklist() {
    const stale = MApp.Util.openGuard(this);
    const body = document.getElementById('inspection-body');
    const footer = document.getElementById('inspection-footer');
    this.data = null;
    this._saving = new Set();
    MApp.Util.renderSkeleton(body, 5);
    if (footer) footer.innerHTML = '';
    try {
      const res = await MApp.Api.call('getInspection', this.rowIdx);
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.renderError(body, res && res.message, () => this._loadChecklist());
        return;
      }
      this.data = res.data;
      this.renderChecklist();
    } catch (err) {
      if (stale()) return;
      MApp.Util.renderError(body, err && err.message, () => this._loadChecklist());
    }
  },

  renderChecklist() {
    const d = this.data;
    const body = document.getElementById('inspection-body');
    if (!d || !body) return;
    const e = MApp.Util.escapeHtml;
    const lot = d.lot;
    const insp = d.inspection || {};
    const closed = insp.status === 'cleared';
    const title = document.getElementById('inspection-title');
    if (title) title.textContent = `Inspect ${lot.lotNumber}`;

    // Three parts, in this order in the page as on a phone's screen, so a
    // screen reader meets them as they are seen (mobile_styles.css
    // .mb-insp-layout): the lot's details, the checklist, and the admin
    // review -- a panel of its own, never a row of the material list. On a
    // wide screen the details and the review move beside the checklist.
    const facts = [lot.lotNumber, lot.date, `${MApp.Util.formatQty(lot.qty)} units`]
      .concat(lot.colors.length ? [lot.colors.join(', ')] : []);
    // A photo column when anything on this sheet has a photo, or an item
    // the inspector can photograph -- every Warehouse Pool row, and every
    // row with an Items Master item.
    this._withPhotos = d.items.some(i => i.photoUrl || i.canSetPhoto);
    // An "In stock" column when the records know any row's item.
    this._withStock = d.items.some(i => i.stock);
    body.innerHTML = `
      <div class="mb-insp-layout">
        <div class="mb-insp-head">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${e(lot.processName)}</div>
              <div class="mb-card-sub">${e(lot.outputItemName || lot.productName || '')}</div>
            </div>
            <span class="mb-chip ${MApp.Util.statusChipClass(lot.status)}" id="inspection-lot-status">${e(lot.status)}</span>
          </div>
          <div class="mb-insp-card-meta">${facts.map(f => `<span>${e(f)}</span>`).join('')}</div>
        </div>
        <div class="mb-insp-main">
          ${this._bannerHtml(d, e)}
          <div class="mb-insp-progress" id="inspection-progress" role="status" aria-live="polite"></div>
          <div class="mb-insp-list${this._withPhotos ? ' mb-insp-with-photos' : ''}${this._withStock ? ' mb-insp-with-stock' : ''}" role="list">
            ${d.items.length
              ? this._itemHeadHtml() + d.items.map(item => this._itemHtml(item, e, closed)).join('')
              : '<div class="mb-field-hint">This lot has nothing on its Production Sheet to inspect.</div>'}
          </div>
          ${d.removed.length ? this._removedHtml(d.removed, e) : ''}
        </div>
        ${closed ? this._clearedRemarksHtml(insp, e) : this._remarksHtml(d, e)}
      </div>`;

    body.querySelectorAll('[data-insp-row]').forEach(row => this._bindRow(row));
    const review = document.getElementById('inspection-needs-review');
    if (review) review.addEventListener('change', () => this.saveReview());
    this._paintProgress();
    this._paintFooter();
  },

  _bindRow(row) {
    const box = row.querySelector('[data-insp-key]');
    if (box) box.addEventListener('change', () => this.toggle(box.dataset.inspKey));
    const photo = row.querySelector('[data-insp-photo]');
    if (photo) {
      // The row is the box's label: a tap on the photo opens it, and must
      // not tick the item as well.
      photo.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const key = row.dataset.inspRow;
        const item = this.data && this.data.items.find(i => i.key === key);
        if (!item) return;
        if (item.photoUrl) {
          MApp.PhotoViewer.open(item.photoUrl, this._photoTitle(item),
            item.canSetPhoto ? { onChange: () => this.choosePhoto(key) } : null);
        } else {
          this.choosePhoto(key);
        }
      });
      // Offline, or the photo was removed since: no broken-image icon.
      const img = photo.querySelector('img');
      if (img) img.addEventListener('error', () => img.remove());
    }
    const remark = row.querySelector('[data-insp-remark]');
    if (remark) {
      // Inside the box's label too: a tap writes a remark, never a tick.
      remark.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        this.editRemark(row.dataset.inspRow);
      });
    }
  },

  _photoTitle(item) {
    return [item.itemName, item.size, item.photoColor].filter(Boolean).join(' · ');
  },

  // The item's photo, small, beside its box: a tap shows it full screen,
  // with "Change photo" under it. An item with none shows a camera to add
  // one. A Warehouse Pool row's photo is its pool item's in the colour of
  // the bucket it draws on (photoSource "pool", photoColor; the one the
  // Warehouse Pool shows on that bucket); any other row's is its Items
  // Master item's. A row neither knows keeps an empty slot so the names
  // stay in line.
  _photoHtml(item, e) {
    if (!this._withPhotos) return '';
    const title = e(this._photoTitle(item));
    if (item.photoUrl) {
      return `<button type="button" class="mb-insp-photo" data-insp-photo aria-label="View photo of ${title}">
          <img src="${e(MApp.Util.photoThumbUrl(item.photoUrl))}" alt="" loading="lazy" decoding="async">
        </button>`;
    }
    if (item.canSetPhoto) {
      return `<button type="button" class="mb-insp-photo mb-insp-photo-add" data-insp-photo aria-label="Add a photo of ${title}">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h3l2-3h8l2 3h3v12H3z"/><circle cx="12" cy="13" r="3.5"/></svg>
        </button>`;
    }
    return '<span class="mb-insp-photo mb-insp-photo-none" aria-hidden="true"></span>';
  },

  // Take a photo or pick one, shrink it, and put it on the row's item
  // (setInspectionItemPhoto). Two routes, as on the item form: Chrome on
  // Android 14+ offers only the gallery to a plain image input.
  //
  // One photo at a time: while one is being shrunk or saved, another tap
  // does nothing and the row's camera says it is busy -- a second photo
  // started on top of the first doubled the work on a tablet already short
  // of memory.
  async choosePhoto(key) {
    if (this._photoBusy) return;
    const item = this.data && this.data.items.find(i => i.key === key);
    if (!item || !item.canSetPhoto) return;
    const picked = await MApp.Picker.open({
      title: item.photoUrl ? 'Change photo' : 'Add photo',
      searchable: false,
      items: [
        { value: 'camera', label: 'Take photo' },
        { value: 'gallery', label: 'Choose from gallery' }
      ]
    });
    if (!picked || this._photoBusy) return;
    this._rememberCamera(item);
    let file;
    try {
      file = await this._pickFile(picked.value === 'camera');
    } finally {
      this._forgetCamera();
    }
    if (!file) return;
    this._photoBusy = true;
    this._markPhotoBusy(key, true);
    try {
      let dataUrl;
      try {
        dataUrl = await MApp.Util.resizeImageToBase64(file, 800);
      } catch (err) {
        MApp.Toast.error(err.message || 'Could not read that photo.');
        return;
      }
      file = null;
      await this.savePhoto(key, dataUrl);
    } finally {
      this._photoBusy = false;
      this._markPhotoBusy(key, false);
    }
  },

  _pickFile(camera) {
    return MApp.Util.pickImageFile(camera);
  },

  _markPhotoBusy(key, busy) {
    const row = [...document.querySelectorAll('[data-insp-row]')].find(r => r.dataset.inspRow === key);
    const btn = row && row.querySelector('[data-insp-photo]');
    if (!btn) return;
    btn.classList.toggle('is-busy', busy);
    btn.disabled = busy;
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
  },

  // ── When the camera closes the app ─────────────────────────────────
  // Android may close the browser to give the camera app its memory. The
  // photo is lost and the page starts again from Home, the lot nowhere in
  // sight. So the lot and the item are noted before the camera opens (this
  // tab's sessionStorage survives the restart) and, if the app comes back
  // without them having been cleared, it reopens that lot's checklist and
  // says to take the photo again.
  CAMERA_KEY: 'mapp.inspectionCamera',
  CAMERA_RESUME_MS: 15 * 60 * 1000,

  _rememberCamera(item) {
    try {
      sessionStorage.setItem(this.CAMERA_KEY, JSON.stringify({
        rowIdx: this.rowIdx, item: item.itemName || '', at: Date.now()
      }));
    } catch { /* private mode: nothing to resume from */ }
  },

  _forgetCamera() {
    try { sessionStorage.removeItem(this.CAMERA_KEY); } catch { /* as above */ }
  },

  async resumeAfterCamera() {
    let pending = null;
    try {
      pending = JSON.parse(sessionStorage.getItem(this.CAMERA_KEY) || 'null');
    } catch {
      // No storage, or a note that does not parse: nothing to resume.
    }
    this._forgetCamera();
    if (!pending || pending.rowIdx == null || !(Date.now() - Number(pending.at) < this.CAMERA_RESUME_MS)) return;
    try {
      await this.open();
      await this.openChecklist(pending.rowIdx);
    } finally {
      MApp.Toast.error(`The app was closed while the camera was open, so the photo${pending.item ? ` of ${pending.item}` : ''} was not saved. Take it again.`);
    }
  },

  async savePhoto(key, dataUrl) {
    const d = this.data;
    if (!d) return;
    try {
      const res = await MApp.Api.mutate('setInspectionItemPhoto', this.rowIdx, key, dataUrl);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'The photo was not saved.');
        return;
      }
      // The photo is the item's: every row of the same item shows it -- of
      // the same size for an Items Master item, of the same pool colour (any
      // size) for a pool item.
      const pool = res.data.photoSource === 'pool';
      const lower = s => String(s || '').trim().toLowerCase();
      const same = i => lower(i.itemName) === lower(res.data.itemName)
        && (pool
          ? i.photoSource === 'pool' && lower(i.photoColor) === lower(res.data.photoColor)
          : i.photoSource !== 'pool' && lower(i.size) === lower(res.data.size));
      d.items.filter(same).forEach(i => {
        i.photoUrl = res.data.photoUrl;
        if (this.data === d) this._repaintRow(i);
      });
      MApp.Toast.success(res.message || 'Photo saved.');
    } catch (err) {
      MApp.Toast.error((err && err.message) || 'No connection. The photo was not saved.');
    }
  },

  _bannerHtml(d, e) {
    const insp = d.inspection || {};
    if (insp.status === 'cleared') {
      const changed = insp.changedSinceCleared
        ? '<div>The Production Sheet has changed since this lot was cleared.</div>' : '';
      return `<div class="mb-insp-banner mb-insp-banner-cleared">Cleared by ${e(insp.clearedByName)} (${e(insp.clearedByRole)}) · ${e(this._when(insp.clearedAt))}${changed}</div>`;
    }
    if (insp.status === 'flagged') {
      const by = insp.flaggedByName ? ` by ${e(insp.flaggedByName)}` : '';
      return d.canReturn
        ? `<div class="mb-insp-banner mb-insp-banner-flagged">Needs admin review${by}. Read the remarks, then clear the lot or send it back.</div>`
        : `<div class="mb-insp-banner mb-insp-banner-flagged">Needs admin review${by}. You can keep ticking; an admin reviews the lot and can clear it.</div>`;
    }
    if (insp.returnedAt) {
      const note = String(insp.reviewNote || '').trim();
      const said = note ? `: ${e(note)}${/[.!?]$/.test(note) ? '' : '.'}` : '.';
      return `<div class="mb-insp-banner">Sent back by an admin${said} Items that changed are marked Revised or New.</div>`;
    }
    return '';
  },

  // The checklist table's column names. Shown from 46rem, where every row
  // lays its cells out under them; a phone hides it.
  _itemHeadHtml() {
    return `
      <div class="mb-insp-thead" aria-hidden="true">
        <span></span>${this._withPhotos ? '<span>Photo</span>' : ''}<span>Item</span><span>Size</span><span>Colour</span><span>Specification</span><span class="mb-insp-num">Qty</span>${this._withStock ? '<span class="mb-insp-num">In stock</span>' : ''}<span>Remark</span>
      </div>`;
  },

  // One checklist row. The whole row is the box's label, so a tap anywhere
  // on it ticks the item. A phone shows size, colour and specification as
  // one line under the name (.mb-insp-meta); a wider screen shows each in
  // its own column (.mb-insp-cell) instead.
  _itemHtml(item, e, closed) {
    const meta = [item.size, item.color, item.narration].filter(Boolean).map(e).join(' · ');
    const qty = `${e(MApp.Util.formatQty(item.qty))}${item.unit ? ` ${e(item.unit)}` : ''}`;
    const badge = item.state === 'revised'
      ? '<span class="mb-insp-badge mb-insp-badge-revised">Revised</span>'
      : item.state === 'new' ? '<span class="mb-insp-badge mb-insp-badge-new">New</span>' : '';
    const ticked = item.state === 'checked';
    const off = closed || this._saving.has(item.key) ? ' disabled' : '';
    const cls = ['mb-insp-row', ticked ? 'is-ticked' : '', badge ? 'is-changed' : ''].filter(Boolean).join(' ');
    return `
      <label class="${cls}" role="listitem" data-insp-row="${e(item.key)}">
        <input type="checkbox" class="mb-insp-check" data-insp-key="${e(item.key)}"${ticked ? ' checked' : ''}${off}>
        ${this._photoHtml(item, e)}
        <span class="mb-insp-item">
          <span class="mb-insp-name">${e(item.itemName)} ${badge}</span>
          ${meta ? `<span class="mb-insp-meta">${meta}</span>` : ''}
          <span class="mb-insp-cell">${e(item.size)}</span>
          <span class="mb-insp-cell">${e(item.color)}</span>
          <span class="mb-insp-cell">${e(item.narration)}</span>
          <span class="mb-insp-qty">${qty}${this._wasHtml(item, e)}</span>
          ${this._stockHtml(item, e)}
          ${this._remarkHtml(item, e)}
        </span>
        ${this._remarkBtnHtml(item, e, closed)}
      </label>`;
  },

  // ── Item remarks ───────────────────────────────────────────────────
  // The inspector's note on one item -- what is wrong with it, or what
  // should change -- for the admin reviewing the lot (inspection_service
  // setInspectionItemRemark). A phone shows it under the item; a wider
  // screen across the row, under its cells. The speech-bubble button at
  // the row's end (the Remark column from 46rem) writes or changes it in
  // sheet-inspection-remark. A cleared lot shows its remarks and keeps the
  // column's place empty.
  _remarkHtml(item, e) {
    const r = item.remark;
    if (!r) return '';
    const by = [r.byName, this._when(r.at)].filter(Boolean).map(e).join(' · ');
    return `<span class="mb-insp-remark">${e(r.text)}${by ? ` <span class="mb-insp-remark-by">— ${by}</span>` : ''}</span>`;
  },

  _remarkBtnHtml(item, e, closed) {
    if (closed) return '<span class="mb-insp-remark-btn mb-insp-remark-none" aria-hidden="true"></span>';
    const label = `${item.remark ? 'Change the remark on' : 'Write a remark on'} ${item.itemName}`;
    return `<button type="button" class="mb-insp-remark-btn${item.remark ? ' is-set' : ''}" data-insp-remark aria-label="${e(label)}">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/>${item.remark ? '<path d="M8 9h8M8 12.5h5"/>' : ''}</svg>
      </button>`;
  },

  _hasItemRemarks() {
    const d = this.data;
    return !!d && (d.items.some(i => i.remark) || d.removed.some(r => r.remark));
  },

  editRemark(key) {
    const item = this.data && this.data.items.find(i => i.key === key);
    if (!item) return;
    this._remarkKey = key;
    const e = MApp.Util.escapeHtml;
    const r = item.remark;
    const head = document.getElementById('inspection-remark-item');
    if (head) {
      const meta = [item.size, item.color, item.narration].filter(Boolean).map(e).join(' · ');
      head.innerHTML = `<div class="mb-card-title">${e(item.itemName)}</div>
        <div class="mb-card-sub">${meta ? `${meta} · ` : ''}${e(MApp.Util.formatQty(item.qty))}${item.unit ? ` ${e(item.unit)}` : ''}</div>`;
    }
    const field = document.getElementById('inspection-remark-text');
    if (field) field.value = r ? r.text : '';
    const by = document.getElementById('inspection-remark-by');
    if (by) by.textContent = r ? `Written by ${[r.byName, this._when(r.at)].filter(Boolean).join(', ')}` : '';
    const remove = document.getElementById('inspection-remark-remove-btn');
    if (remove) remove.style.display = r ? '' : 'none'; // .mb-btn's display beats [hidden]
    MApp.Sheet.open('sheet-inspection-remark');
    if (field) field.focus();
  },

  closeRemark() {
    if (this._isOpen('sheet-inspection-remark')) MApp.Sheet.close('sheet-inspection-remark');
  },

  // Saves the open remark -- or, with `remove`, takes it off. The sheet
  // closes on success and stays open, text and all, when it fails.
  async saveRemark(remove) {
    const d = this.data;
    const key = this._remarkKey;
    const item = d && d.items.find(i => i.key === key);
    if (!item) return;
    const field = document.getElementById('inspection-remark-text');
    const text = remove ? '' : (field ? field.value : '');
    if (text.trim() === (item.remark ? item.remark.text : '')) {
      this.closeRemark(); // nothing to save
      return;
    }
    const buttons = ['inspection-remark-save-btn', 'inspection-remark-remove-btn']
      .map(id => document.getElementById(id)).filter(Boolean);
    buttons.forEach(b => { b.disabled = true; });
    try {
      const res = await MApp.Api.mutate('setInspectionItemRemark', this.rowIdx, key, text);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'The remark was not saved.');
        return;
      }
      if (this.data !== d) return;
      item.remark = res.data.remark;
      d.summary = res.data.summary;
      if (res.data.stage) d.inspection.stage = res.data.stage;
      this.closeRemark();
      this._repaintRow(item);
      this._paintProgress();
      MApp.Toast.success(res.message || 'Remark saved.');
    } catch (err) {
      MApp.Toast.error((err && err.message) || 'No connection. The remark was not saved.');
    } finally {
      buttons.forEach(b => { b.disabled = false; });
    }
  },

  // What the records say is on hand for the row's item (inspection_service
  // attach_stock): its Current Stock, or the Warehouse Pool bucket it draws
  // from. Red when the lot needs more than that, or the figure is below
  // zero. A phone shows it under the quantity; a wider screen in a column.
  _stockHtml(item, e) {
    if (!this._withStock) return '';
    const s = item.stock;
    if (!s) return '<span class="mb-insp-stock mb-insp-stock-none">—</span>';
    const where = s.source === 'pool' ? `Pool${s.color ? ` · ${e(s.color)}` : ''}` : 'Stock';
    const qty = `${e(MApp.Util.formatQty(s.qty))}${s.unit ? ` ${e(s.unit)}` : ''}`;
    const warn = s.short || Number(s.qty) < 0;
    return `<span class="mb-insp-stock${warn ? ' is-short' : ''}"><span class="mb-insp-stock-where">${where}</span> ${qty}${s.short ? ' <span class="mb-insp-stock-note">less than this lot needs</span>' : ''}</span>`;
  },

  // "was 50" / spec was "Zinc": what a Revised row was when last seen.
  _wasHtml(item, e) {
    const prev = item.previous;
    if (!prev) return '';
    const parts = [];
    if (prev.qty !== null && prev.qty !== undefined && Number(prev.qty) !== Number(item.qty)) {
      parts.push(`was ${e(MApp.Util.formatQty(prev.qty))}`);
    }
    if (String(prev.narration || '').toLowerCase() !== String(item.narration || '').toLowerCase()) {
      parts.push(`spec was "${e(prev.narration || '—')}"`);
    }
    return parts.length ? ` <span class="mb-insp-was">${parts.join(', ')}</span>` : '';
  },

  _removedHtml(removed, e) {
    return `
      <div class="mb-insp-removed">
        <div class="mapp-section-label">Removed from the sheet since inspection began</div>
        ${removed.map(r => {
          const name = [r.itemName, r.size, r.color].filter(Boolean).map(e).join(' · ');
          return `<div class="mb-insp-meta">${name} — ${e(MApp.Util.formatQty(r.qty))}${this._remarkHtml(r, e)}</div>`;
        }).join('')}
      </div>`;
  },

  // The admin review panel: "Needs admin review" and the remarks it is
  // about, apart from the material list. Ticking the box saves at once
  // (saveReview); the remarks say what the admin should look at.
  _remarksHtml(d, e) {
    const insp = d.inspection || {};
    const flagged = insp.status === 'flagged';
    const sendBack = flagged && d.canReturn ? `
      <div class="mb-field">
        <label for="inspection-review-note">Note for the inspector (optional)</label>
        <textarea id="inspection-review-note" rows="2" maxlength="1000" placeholder="What was changed on the lot"></textarea>
      </div>
      <button type="button" class="mb-btn mb-btn-secondary" id="inspection-return-btn" onclick="MApp.Inspection.sendBack()">Send back for re-inspection</button>` : '';
    return `
      <section class="mb-insp-review-panel" aria-labelledby="inspection-review-heading">
        <h3 class="mapp-section-label" id="inspection-review-heading">Admin review</h3>
        <label class="mb-insp-review">
          <input type="checkbox" class="mb-insp-check" id="inspection-needs-review"${flagged ? ' checked' : ''}>
          <span>
            <span class="mb-insp-review-title">Needs admin review</span>
            <span class="mb-field-hint">Something is wrong or missing. An admin reviews the lot and can clear it.</span>
          </span>
        </label>
        <div class="mb-field">
          <label for="inspection-remarks">Remarks</label>
          <textarea id="inspection-remarks" rows="4" maxlength="2000" placeholder="What is wrong or missing, for the admin">${e(insp.remarks || '')}</textarea>
        </div>
        <div class="mb-insp-remark-actions">
          <button type="button" class="mb-btn mb-btn-secondary" id="inspection-save-remarks-btn" onclick="MApp.Inspection.saveReview()">Save remarks</button>
        </div>
        ${sendBack}
      </section>`;
  },

  _clearedRemarksHtml(insp, e) {
    if (!insp.remarks) return '';
    return `
      <section class="mb-insp-review-panel" aria-labelledby="inspection-review-heading">
        <h3 class="mapp-section-label" id="inspection-review-heading">Remarks</h3>
        <div class="mb-insp-meta">${e(insp.remarks)}</div>
      </section>`;
  },

  _paintProgress() {
    const el = document.getElementById('inspection-progress');
    const s = this.data && this.data.summary;
    if (!el || !s) return;
    const pct = s.total ? Math.round((s.checked / s.total) * 100) : 0;
    const extra = [this.STAGES[this._stage(this.data.inspection)].label];
    if (s.revised) extra.push(`${s.revised} revised`);
    if (s.added) extra.push(`${s.added} new`);
    const short = this.data.items.filter(i => i.stock && i.stock.short).length;
    if (short) extra.push(`${short} short of stock`);
    if (s.remarked) extra.push(`${s.remarked} with a remark`);
    el.innerHTML = `
      <div class="mb-insp-progress-text"><strong>${s.checked}/${s.total}</strong> items ticked · ${extra.join(' · ')}</div>
      <div class="mb-insp-progress-bar" role="progressbar" aria-label="Items ticked" aria-valuemin="0" aria-valuemax="${s.total}" aria-valuenow="${s.checked}"><span style="width:${pct}%"></span></div>`;
  },

  // The sign-off: who is clearing the lot, and the one primary action. An
  // inspector clears a lot once every item is ticked and nobody asked for a
  // review; an admin clears any open lot, after seeing what is not ticked.
  _paintFooter() {
    const footer = document.getElementById('inspection-footer');
    const d = this.data;
    if (!footer || !d) return;
    const e = MApp.Util.escapeHtml;
    const insp = d.inspection || {};
    if (insp.status === 'cleared') {
      footer.innerHTML = '<button type="button" class="mb-btn mb-btn-secondary" onclick="MApp.Inspection.closeChecklist()">Back to lots</button>';
      return;
    }
    const s = d.summary || {};
    const review = insp.status === 'flagged';
    const left = (s.total || 0) - (s.checked || 0);
    const items = `${left} item${left === 1 ? '' : 's'}`;
    let why;
    let ready;
    if (d.canAcknowledge) {
      why = review ? 'Needs your review: read the remarks, then clear the lot or send it back.'
        : !s.complete ? `${items} not ticked. You can still clear the lot; you will see them first.` : '';
      ready = (s.total || 0) > 0;
    } else {
      why = review ? 'Waiting for an admin to review this lot.'
        : !s.complete ? `${items} still to tick.` : '';
      ready = s.complete && !review;
    }
    footer.innerHTML = `
      <div class="mb-insp-inspector">Inspector: <strong>${e(d.inspector.name)}</strong> <span aria-hidden="true">|</span> Role: <strong>${e(d.inspector.roleLabel)}</strong></div>
      ${why ? `<div class="mb-field-hint" id="inspection-why">${e(why)}</div>` : ''}
      <button type="button" class="mb-btn mb-btn-primary" id="inspection-clear-btn" onclick="MApp.Inspection.submit()"${ready ? '' : ' disabled'}${why ? ' aria-describedby="inspection-why"' : ''}>Complete Inspection &amp; Clear Lot</button>`;
  },

  _rowEl(key) {
    return [...document.querySelectorAll('#inspection-body [data-insp-row]')].find(el => el.dataset.inspRow === key) || null;
  },

  _repaintRow(item) {
    const el = this._rowEl(item.key);
    if (!el) return;
    el.insertAdjacentHTML('afterend', this._itemHtml(item, MApp.Util.escapeHtml, false));
    const fresh = el.nextElementSibling;
    el.remove();
    if (fresh) this._bindRow(fresh);
  },

  // Tick or untick one item. The box shows the tap at once and is held
  // until the save answers; the row is then redrawn from what was saved.
  async toggle(key) {
    const d = this.data;
    const item = d && d.items.find(i => i.key === key);
    if (!item || this._saving.has(key)) return;
    const next = item.state === 'checked' ? '' : 'checked';
    this._saving.add(key);
    const box = this._rowEl(key)?.querySelector('[data-insp-key]');
    if (box) box.disabled = true;
    try {
      const res = await MApp.Api.mutate('setInspectionCheck', this.rowIdx, key, next, item.fingerprint);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'That tick was not saved.');
        // Most refusals mean the sheet moved; show it as it is now.
        await this._loadChecklist();
        return;
      }
      if (res.data.item) Object.assign(item, res.data.item);
      d.summary = res.data.summary;
      if (res.data.stage) d.inspection.stage = res.data.stage;
      if (res.data.lotStatus && res.data.lotStatus !== d.lot.status) {
        d.lot.status = res.data.lotStatus;
        const chip = document.getElementById('inspection-lot-status');
        if (chip) {
          chip.textContent = d.lot.status;
          chip.className = `mb-chip ${MApp.Util.statusChipClass(d.lot.status)}`;
        }
        if (res.message) MApp.Toast.success(res.message);
      }
      MApp.Haptics.light();
    } catch (err) {
      MApp.Toast.error((err && err.message) || 'No connection. That tick was not saved.');
    } finally {
      this._saving.delete(key);
      if (this.data === d) {
        this._repaintRow(item);
        this._paintProgress();
        this._paintFooter();
      }
    }
  },

  // Saves "Needs admin review" and the remarks together: the box saves the
  // moment it changes, "Save remarks" whenever the text does. Asking for a
  // review needs remarks saying what the admin should look at -- here, or
  // on an item.
  async saveReview() {
    const d = this.data;
    if (!d) return;
    const box = document.getElementById('inspection-needs-review');
    const field = document.getElementById('inspection-remarks');
    const saved = d.inspection.status === 'flagged';
    const needsReview = box ? box.checked : saved;
    const remarks = field ? field.value : '';
    if (needsReview && !remarks.trim() && !this._hasItemRemarks()) {
      if (box) box.checked = saved;
      MApp.Toast.error('Write what the admin should look at, here or on an item, then tick Needs admin review.');
      if (field) field.focus();
      return;
    }
    const btn = document.getElementById('inspection-save-remarks-btn');
    if (box) box.disabled = true;
    if (btn) btn.disabled = true;
    try {
      const res = await MApp.Api.mutate('setInspectionReview', this.rowIdx, needsReview, remarks);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Not saved.');
        if (box) box.checked = saved;
        return;
      }
      Object.assign(d.inspection, {
        status: res.data.status, remarks: res.data.remarks,
        stage: res.data.stage, flaggedByName: res.data.flaggedByName
      });
      if (res.data.summary) d.summary = res.data.summary;
      MApp.Toast.success(res.message || 'Saved.');
      // The banner, the footer and an admin's "Send back" all follow the box.
      const nowFlagged = d.inspection.status === 'flagged';
      if (nowFlagged !== saved) this.renderChecklist();
    } catch (err) {
      MApp.Toast.error((err && err.message) || 'No connection. Not saved.');
      if (box) box.checked = saved;
    } finally {
      if (box && box.isConnected) box.disabled = false;
      if (btn && btn.isConnected) btn.disabled = false;
    }
  },

  // Admin only (the server enforces it): a flagged lot goes back to the
  // inspector, who then sees what changed as Revised / New.
  async sendBack() {
    const note = (document.getElementById('inspection-review-note') || {}).value || '';
    const btn = document.getElementById('inspection-return-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await MApp.Api.mutate('returnInspection', this.rowIdx, note);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'The lot was not sent back.');
        return;
      }
      MApp.Toast.success(res.message);
      await this._loadChecklist();
    } catch (err) {
      MApp.Toast.error((err && err.message) || 'No connection. The lot was not sent back.');
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  },

  // ── Submit: reconcile against the live sheet, then clear ──────────
  // The server re-reads the sheet. If it moved, nothing is written and the
  // differences come back for the dialog below; an admin may accept them,
  // echoing the token of exactly the list they were shown.
  async submit(acknowledgeToken) {
    if (!this.data) return;
    const btn = document.getElementById(acknowledgeToken ? 'inspection-acknowledge-btn' : 'inspection-clear-btn');
    const idle = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Checking the Production Sheet…';
    }
    try {
      const res = acknowledgeToken
        ? await MApp.Api.mutate('clearInspection', this.rowIdx, acknowledgeToken)
        : await MApp.Api.mutate('clearInspection', this.rowIdx);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'The lot was not cleared.');
        this.closeReconcile();
        await this._loadChecklist();
        return;
      }
      if (res.data.cleared) {
        this.closeReconcile();
        this._showCleared(res.data);
        return;
      }
      this._openReconcile(res.data);
    } catch (err) {
      MApp.Toast.error((err && err.message) || 'No connection. The lot was not cleared.');
    } finally {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = idle;
      }
    }
  },

  // What clearing would accept, in two parts: the sheet's changes since the
  // lot was ticked, and -- for an admin -- the items nobody ticked.
  _openReconcile(result) {
    this._reconcile = result;
    const body = document.getElementById('inspection-reconcile-body');
    const footer = document.getElementById('inspection-reconcile-footer');
    if (!body || !footer) return;
    const e = MApp.Util.escapeHtml;
    const all = result.discrepancies || [];
    const changes = all.filter(x => x.kind !== 'unchecked');
    const unticked = all.filter(x => x.kind === 'unchecked');
    const n = unticked.length;
    const title = document.getElementById('inspection-reconcile-title');
    if (title) title.textContent = changes.length ? 'Production Sheet changed' : 'Items not ticked';
    body.innerHTML = `
      ${result.changedAgain ? '<div class="mb-insp-banner mb-insp-banner-flagged">The list changed while you were deciding. This is how it stands now.</div>' : ''}
      ${changes.length ? `
        <p class="mb-insp-question">Targeted changes have been detected in the live Production Sheet. Do you confirm these changes apply to this inspected lot?</p>
        <div class="mb-insp-diff" role="list">${changes.map(x => this._diffHtml(x, e)).join('')}</div>` : ''}
      ${n ? `
        <p class="mb-insp-question">${n} item${n === 1 ? ' is' : 's are'} not ticked. Clear the lot without ${n === 1 ? 'it' : 'them'}?</p>
        <div class="mb-insp-diff" role="list">${unticked.map(x => this._diffHtml(x, e)).join('')}</div>` : ''}
      ${result.canAcknowledge ? '' : '<p class="mb-field-hint">Only an admin can accept these changes without re-inspecting. Re-inspect the changed items, or tick Needs admin review.</p>'}`;
    footer.innerHTML = `
      <button type="button" class="mb-btn mb-btn-secondary" onclick="MApp.Inspection.reinspect()">${changes.length ? 'Re-inspect Modified Items' : 'Back to the checklist'}</button>
      ${result.canAcknowledge ? '<button type="button" class="mb-btn mb-btn-primary" id="inspection-acknowledge-btn" onclick="MApp.Inspection.acknowledge()">Acknowledge &amp; Proceed</button>' : ''}`;
    if (!this._isOpen('sheet-inspection-reconcile')) MApp.Sheet.open('sheet-inspection-reconcile');
  },

  // "Spoke 12G · 26in: quantity changed from 50 to 45", with the
  // inspector's remark on the item under it when there is one.
  _diffHtml(x, e) {
    const name = [x.itemName, x.size, x.color].filter(Boolean).map(e).join(' · ');
    const remark = x.remark ? `<span class="mb-insp-remark">${e(x.remark)}</span>` : '';
    if (x.kind === 'unchecked') {
      return `<div class="mb-insp-diff-row" role="listitem"><span class="mb-insp-badge">Not ticked</span> ${name}: ${e(MApp.Util.formatQty(x.qty))}${x.unit ? ` ${e(x.unit)}` : ''}${remark}</div>`;
    }
    if (x.kind === 'added') {
      return `<div class="mb-insp-diff-row" role="listitem"><span class="mb-insp-badge mb-insp-badge-new">New</span> ${name}: added, ${e(MApp.Util.formatQty(x.qty))}${remark}</div>`;
    }
    if (x.kind === 'removed') {
      return `<div class="mb-insp-diff-row" role="listitem"><span class="mb-insp-badge mb-insp-badge-flagged">Removed</span> ${name}: no longer on the sheet${remark}</div>`;
    }
    const changes = (x.changes || []).map(c => (c.field === 'qty'
      ? `quantity changed from ${e(MApp.Util.formatQty(c.from))} to ${e(MApp.Util.formatQty(c.to))}`
      : `specification changed from "${e(c.from || '—')}" to "${e(c.to || '—')}"`)).join('; ');
    return `<div class="mb-insp-diff-row" role="listitem"><span class="mb-insp-badge mb-insp-badge-revised">Changed</span> ${name}: ${changes || 'changed'}${remark}</div>`;
  },

  closeReconcile() {
    if (this._isOpen('sheet-inspection-reconcile')) MApp.Sheet.close('sheet-inspection-reconcile');
  },

  // Back to the checklist as the sheet now stands: unchanged rows keep
  // their ticks, changed and added ones come back unticked and badged.
  async reinspect() {
    this.closeReconcile();
    await this._loadChecklist();
  },

  acknowledge() {
    if (!this._reconcile || !this._reconcile.token) return Promise.resolve();
    return this.submit(this._reconcile.token);
  },

  _showCleared(result) {
    const e = MApp.Util.escapeHtml;
    const name = (result.inspector && result.inspector.name) || (this.data && this.data.inspector.name) || '';
    if (this.data) this.data.inspection.status = 'cleared';
    const accepted = result.acknowledged || [];
    const unticked = accepted.filter(x => x.kind === 'unchecked').length;
    const notes = [];
    if (accepted.length > unticked) notes.push('Production Sheet changes accepted by an admin');
    if (unticked) notes.push(`${unticked} item${unticked === 1 ? '' : 's'} cleared by an admin without a tick`);
    const body = document.getElementById('inspection-body');
    const footer = document.getElementById('inspection-footer');
    if (body) {
      body.innerHTML = `
        <div class="mb-insp-done" role="status">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 12.5l2.5 2.5L16 9.5"/></svg>
          <p class="mb-insp-done-title">Thank you, ${e(name)}. Your lot has been cleared for ${e(result.processName)}.</p>
          <p class="mb-field-hint">Lot ${e(result.lotNumber)}${notes.map(note => ` · ${e(note)}`).join('')}</p>
        </div>`;
    }
    if (footer) {
      footer.innerHTML = '<button type="button" class="mb-btn mb-btn-primary" onclick="MApp.Inspection.closeChecklist()">Back to the lot list</button>';
    }
    MApp.Haptics.light();
  }
};

MApp.ProductionSheet = {
  lot: null,
  rows: [],
  remarks: '',

  // The lot's own recorded consumption is the fallback, not a BOM:
  // production lots are tied to a Process recipe, not a Product recipe,
  // so there is nothing else to fall back to. Same rule as desktop's
  // _populateProductionSheetData.
  //
  // Each row keeps the component it came from (`src`): the printed sheet
  // is grouped by desktop's code, which reads more of a component than
  // this screen shows -- its colour group, whether it came from the
  // Warehouse Pool, the pool bucket it was drawn from.
  _rowsFor(lot) {
    const custom = lot.customComponents || [];
    const source = custom.length > 0 ? custom : (lot.componentsConsumed || []);
    return source.map(c => ({
      itemName: c.itemName || '',
      size: c.size || '',
      narration: c.narration || '',
      color: this._colorKey(c),
      requiredQty: c.requiredQty !== undefined ? MApp.Util.toNumber(c.requiredQty) : MApp.Util.toNumber(c.qty),
      src: c
    }));
  },

  // A recorded-consumption row carries colorGroup ('COMMON' for the
  // shared ones); a saved sheet row carries color and no colorGroup at
  // all. Reading both is what lets a sheet be re-opened into the same
  // grouping it was saved from -- desktop's _resolveSheetColorKey.
  _colorKey(c) {
    const group = String(c.colorGroup || '').trim();
    if (group && group.toUpperCase() !== 'COMMON') return group;
    return String(c.color || '').trim();
  },

  open(lot) {
    if (!lot) return;
    this.lot = lot;
    this.rows = this._rowsFor(lot);
    this.remarks = lot.sheetRemarks || '';
    // Every column printed again for a newly opened sheet, as desktop's
    // Print options re-tick them all for each lot.
    this._excluded = new Set();

    const titleEl = document.getElementById('production-sheet-title');
    if (titleEl) titleEl.textContent = `Sheet — ${lot.lotNumber}`;
    const subEl = document.getElementById('production-sheet-sub');
    if (subEl) {
      subEl.textContent = `${lot.productName || lot.outputItemName || lot.processId || ''} · ${MApp.Util.formatQty(lot.qty)} unit(s)`;
    }
    const remarksEl = document.getElementById('production-sheet-remarks');
    if (remarksEl) remarksEl.value = this.remarks;

    this.render();
    MApp.Sheet.open('sheet-production-sheet');
  },

  // ── Printing: desktop's Production Sheet ─────────────────────────────
  // Desktop prints this sheet from its Production Sheet dialog. It groups
  // the lot's components (groupComponentsForSheet: Common items once, the
  // per-colour items as one row per item with a quantity under each
  // colour, packing buckets in a Sub-Group table of their own), lays them
  // out in the dialog, and reads the dialog back into
  // PrintTemplates.productionSheet.
  //
  // The phone handed that builder a table of its own making instead: a row
  // for every colour line, sub-groups treated as colours, no units, no
  // narration, the process NAME where desktop titles the sheet by process
  // TYPE, blank Product fields on every lot that is not a finished product
  // -- and no remarks at all (see _fillRemarks). Same builder, a different
  // sheet.
  //
  // sheetData() is desktop's sheet as data: the object desktop's
  // _buildProductionSheetForExport hands the builder, from the same
  // grouping (MApp.SheetGrouping) over the same lookups desktop's
  // Production tab always has loaded. mobile_production_sheet_print.test.js
  // runs desktop's production.js on the same lots and requires the two to
  // be equal.
  //
  // The rows are this screen's EDITED ones: it exists to correct the list,
  // and printing the uncorrected copy would hand the floor the numbers the
  // operator had just finished changing.

  // Desktop's Page option. Remembered: whoever prints wide colour sets
  // landscape prints them landscape every time.
  PREF_LANDSCAPE: 'productionSheet.print.landscape',

  // The components as this screen now has them -- quantities as edited,
  // removed rows gone, added rows in.
  _components() {
    return this._componentsFrom(this.rows);
  },

  // Split out from _components() so a bulk job can build a lot's
  // components WITHOUT going through this.rows, which belongs to whatever
  // single lot happens to be open on screen.
  _componentsFrom(rows) {
    return (rows || []).map(r => (r.src
      ? { ...r.src, requiredQty: r.requiredQty }
      : { itemName: r.itemName, size: r.size, narration: r.narration, color: r.color, requiredQty: r.requiredQty }));
  },

  // Items Master, Color Master and the processes -- which desktop's
  // Production tab loads before a lot is ever on screen
  // (production.js#loadData). Through the offline cache, so a sheet still
  // prints from the last good copy with no signal.
  async _lookups() {
    const list = r => (r && r.success && Array.isArray(r.data) ? r.data : []);
    const [items, colors, processes] = await Promise.all([
      MApp.Api.callCached('getItemsData').catch(() => null),
      MApp.Api.callCached('getColors').catch(() => null),
      MApp.Api.callCached('getProcessData').catch(() => null)
    ]);
    return { items: list(items), colors: list(colors), processes: list(processes) };
  },

  // Desktop's sheet, as the object its export hands PrintTemplates.
  sheetData(lot, components, { items, colors, processes, remarks = '', landscape = false, excluded = [] } = {}) {
    const g = MApp.SheetGrouping.using({ items, colors });
    const fmt = v => MApp.Util.formatQty(v);

    // production.js#_populateProductionSheetData
    const knownColors = (lot.colorBreakdown || []).map(c => c.color).filter(Boolean);
    const { common, matrixSlots, colors: groups } = g.groupComponentsForSheet(components, knownColors);
    const colorGroups = groups.filter(c => g._isColorGroupName(c));
    const subGroups = groups.filter(c => !g._isColorGroupName(c));

    // What _buildProductionSheetForExport reads back off the dialog: each
    // value trimmed, names and narrations escaped, the narration riding
    // inside the name, quantities as the dialog formats them, and the
    // "(Pink)"-style tag renderMatrixSheetRow puts under a colour's
    // quantity where that colour uses a different literal item.
    const text = v => MApp.Util.escapeHtml(String(v == null ? '' : v).trim());
    const named = (name, narration) => (text(narration) ? `${text(name)}(${text(narration)})` : text(name));
    const unitOf = row => String(g._sheetRowUnit(row) || '').trim();

    const commonRows = common.map(row => ({
      name: named(row.itemName, row.narration),
      qty: row.qty !== undefined ? fmt(row.qty) : '',
      unit: unitOf(row)
    }));

    const matrixRow = (slot, columns) => {
      const qtyByGroup = {};
      const tagByGroup = {};
      columns.forEach(c => {
        const val = slot.colors ? slot.colors[c] : undefined;
        qtyByGroup[c] = val === undefined ? '' : fmt(val);
        const cellItemName = slot.cellItems ? slot.cellItems[c] : '';
        const cellPoolColor = slot.cellPoolColors ? (slot.cellPoolColors[c] || '') : '';
        const tag = cellPoolColor || (cellItemName ? g._cellItemTag(slot.itemName, cellItemName) : '');
        if (tag) tagByGroup[c] = `(${tag})`;
      });
      return { name: named(slot.itemName, slot.narration), unit: unitOf(slot), qtyByGroup, tagByGroup };
    };

    // production.js#renderProductionSheetTable: one table per colour
    // signature, in first-appearance order, then the catch-all table.
    const { autoGroups, manualSlots } = g._groupMatrixSlotsForSheet(matrixSlots);
    const matrix = [
      ...autoGroups.flatMap(group => group.slots.map(slot => matrixRow(slot, group.colors))),
      ...(colorGroups.length > 0 ? manualSlots.map(slot => matrixRow(slot, colorGroups)) : [])
    ];

    // production.js#_requirementSheetTitle
    const process = (processes || []).find(pr => pr.processId === lot.processId);
    const processType = String((process && process.processType) || '').trim();

    return {
      title: processType ? `${processType} Requirement Sheet` : 'Production Material Requirement Sheet',
      date: String(lot.date == null ? '' : lot.date),
      productId: String(lot.productId || lot.lotNumber || ''),
      productName: String(lot.productName || lot.outputItemName || lot.processId || ''),
      qty: fmt(lot.qty),
      lotColor: lot.color || '',
      remarks,
      landscape: !!landscape,
      excluded: [...excluded],
      colors: colorGroups,
      subGroups,
      common: commonRows,
      matrix
    };
  },

  // The shared builder takes a sheet's remarks from DESKTOP's dialog
  // (#productionSheetRemarks), which this page does not have -- so no sheet
  // printed from a phone ever carried them. Filled in here instead, after
  // the builder, which is where and when it fills them on desktop.
  _fillRemarks(remarks) {
    const value = String(remarks || '').trim();
    const section = document.getElementById('print-prod-remarks-section');
    if (section) section.style.display = value ? '' : 'none';
    const el = document.getElementById('print-prod-remarks-text');
    if (el) el.innerText = value;
  },

  // Desktop's _productionSheetDocName: the Output Item Name the operator
  // typed, plus the lot's date. With none recorded desktop falls to the
  // lot's model, which reads 'General' when nothing matches.
  docName(lot) {
    return MApp.Print.docNameFromLabel(lot.outputItemName || 'General', lot.date, 'Production Sheet', lot.lotNumber);
  },

  async printSheet() {
    const lot = this.lot || {};
    this._readQtys();
    MApp.Toast.show('Preparing the sheet…');
    const lookups = await this._lookups();
    const components = this._components();
    const remarksEl = document.getElementById('production-sheet-remarks');
    const remarks = remarksEl ? remarksEl.value : (this.remarks || '');

    // Desktop's Print options: the Page choice, and one tick per column --
    // colours first, then sub-groups -- all ticked when a sheet opens.
    const excluded = this._excluded || (this._excluded = new Set());
    const landscape = () => MApp.Prefs.get(this.PREF_LANDSCAPE, false);
    const { colors, subGroups } = this.sheetData(lot, components, lookups);
    const columnToggles = [...colors, ...subGroups].map(c => ({
      on: () => !excluded.has(c),
      flip: () => (excluded.has(c) ? excluded.delete(c) : excluded.add(c)),
      onLabel: `${c}: printed`,
      offLabel: `${c}: left off`
    }));

    return MApp.Print.chooseAction({
      containerId: 'print-production-sheet-container',
      filename: this.docName(lot),
      title: `Production Sheet ${lot.lotNumber || ''}`.trim(),
      landscape,
      // Fitted to one page in this phone's fonts; the server may shrink it
      // slightly to keep it there (see MApp.Print._pdfFor).
      onePage: true,
      toggles: [
        {
          on: landscape,
          flip: () => MApp.Prefs.toggle(this.PREF_LANDSCAPE, false),
          onLabel: 'Page: landscape',
          offLabel: 'Page: portrait'
        },
        ...columnToggles
      ],
      // Built when an action is chosen, so the sheet is measured to the
      // page it will actually print on.
      populate: () => {
        const data = this.sheetData(lot, components, {
          ...lookups, remarks, landscape: landscape(), excluded: [...excluded]
        });
        PrintTemplates.productionSheet(data, {
          formatQty: v => MApp.Util.formatQty(v),
          sameColor: (a, b) => MApp.SheetGrouping.sameText(a, b),
          palette: MApp.Print.PRINT_PALETTE,
          pageHeightPx: MApp.Print.PAGE_HEIGHT_PX,
          pageWidthPx: MApp.Print.PAGE_WIDTH_PX
        });
        this._fillRemarks(data.remarks);
      }
    });
  },

  // ── Many lots, one job ───────────────────────────────────────────────
  // printSheet() above needs this sheet OPEN, for one lot, which is the
  // only way the phone could ever produce a production sheet. A stack of
  // them -- the lots on a contractor's collection, a morning's run -- is
  // what the floor asks for, and desktop cannot do it either.
  //
  // These are the lots' SAVED sheets: their customised components if they
  // have any, their recorded consumption if they do not, and their own
  // saved remarks. Nothing here reads this screen's edit state, which
  // belongs to whichever single lot is open and would otherwise leak one
  // lot's uncommitted corrections onto another lot's page.
  //
  // Every column prints. The per-column ticks on the single-lot path are
  // a judgement about one sheet; there is no honest way to apply one lot's
  // answer to twenty other lots' colour sets.
  async printSheets(lots, { filename, title } = {}) {
    const list = (lots || []).filter(Boolean);
    if (list.length === 0) {
      MApp.Toast.error('No lots to print.');
      return;
    }

    MApp.Toast.show(`Preparing ${list.length} sheet${list.length === 1 ? '' : 's'}…`);
    const lookups = await this._lookups();
    const landscape = () => MApp.Prefs.get(this.PREF_LANDSCAPE, false);

    return MApp.Print.bulk(list, lot => this._pageHtmlFor(lot, lookups, landscape()), {
      // Desktop's names: a lot's own sheet is named after what it makes
      // (docName), and a print job of several is PRD_<yymmdd>, as desktop's
      // Print Selected titles it.
      filename: filename || (list.length === 1
        ? this.docName(list[0])
        : MApp.Print.docName({ type: 'PRD', date: true })),
      title: title || `Production Sheets (${list.length})`,
      landscape,
      // The sheet draws its own cells (print-cells-own on its container),
      // at the sizes its fit loop measured; the bulk container has to say
      // the same, or Print repaints them at 11px and the page count with it.
      cellsOwn: true,
      // Same Page preference the single-lot sheet uses, and the same
      // switch, so one operator's choice holds however they print.
      toggles: [{
        on: landscape,
        flip: () => MApp.Prefs.toggle(this.PREF_LANDSCAPE, false),
        onLabel: 'Page: landscape',
        offLabel: 'Page: portrait'
      }],
      // Download and Share: one PDF per lot, each under the name a single
      // lot's sheet gets, in a batch named as desktop's Download PDFs
      // names it. Sequential, as desktop's is: every lot renders through
      // the one shared container, and overlapping builds would corrupt
      // each other.
      separate: {
        count: list.length,
        noun: 'lot',
        zipName: MApp.Print.bulkZipName('PRD'),
        documents: isLandscape => list
          .map(lot => {
            this._renderLot(lot, lookups, isLandscape);
            return MApp.Print.capturePdfDocument(
              'print-production-sheet-container', this.docName(lot), !!isLandscape, true);
          })
          .filter(Boolean)
      }
    });
  },

  // One lot's sheet as standalone markup for a bulk page.
  //
  // Rendered through the SAME builder the single-lot path uses, into the
  // same container, because that container is where the fit-to-page loop
  // lives: PrintTemplates.productionSheet lays it out offscreen at the
  // real page width and steps down the density tiers until it fits. Build
  // the markup some second way and a bulk page would quietly stop being
  // the document a single print produces. So it is rendered there and
  // lifted out afterwards.
  //
  // The lifted copy (MApp.Print.liftPage) sheds its ids, its
  // .print-container class and its inline display:none. Everything else --
  // the frame, the green top rule, the type, the tables' own inline
  // styling -- rides along, and the stylesheet's `.print-container *` rules
  // still reach it through the bulk container, so a bulk page prints as
  // the single sheet does.
  _pageHtmlFor(lot, lookups, landscape) {
    this._renderLot(lot, lookups, landscape);
    return MApp.Print.liftPage('print-production-sheet-container');
  },

  // One lot's SAVED sheet, rendered into the shared sheet container.
  _renderLot(lot, lookups, landscape) {
    const data = this.sheetData(lot, this._componentsFrom(this._rowsFor(lot)), {
      ...lookups,
      remarks: lot.sheetRemarks || '',
      landscape: !!landscape,
      excluded: []
    });
    PrintTemplates.productionSheet(data, {
      formatQty: v => MApp.Util.formatQty(v),
      sameColor: (a, b) => MApp.SheetGrouping.sameText(a, b),
      palette: MApp.Print.PRINT_PALETTE,
      pageHeightPx: MApp.Print.PAGE_HEIGHT_PX,
      pageWidthPx: MApp.Print.PAGE_WIDTH_PX
    });
    this._fillRemarks(data.remarks);
  },

  close() { MApp.Sheet.close('sheet-production-sheet'); },

  render() {
    const body = document.getElementById('production-sheet-body');
    if (!body) return;

    const custom = (this.lot.customComponents || []).length > 0;
    const banner = custom
      ? ''
      : '<div class="mb-field-hint mb-mb-4">Starting from what this lot actually consumed. Nothing is customized until you save.</div>';

    if (this.rows.length === 0) {
      body.innerHTML = banner;
      const empty = document.createElement('div');
      body.appendChild(empty);
      MApp.Util.renderEmpty(empty, {
        title: 'No components',
        body: 'This lot recorded no consumption. Add the rows this sheet should show.'
      });
      return;
    }

    // Grouped by colour, blank first: the shared components come before
    // the ones that only apply to one colour, which is the order they are
    // read in on the floor.
    const groups = new Map();
    this.rows.forEach((r, i) => {
      const key = r.color || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ row: r, i });
    });
    const keys = [...groups.keys()].sort((a, b) => {
      if (a === '') return -1;
      if (b === '') return 1;
      return a.localeCompare(b);
    });

    body.innerHTML = banner + keys.map(key => `
      <div class="mapp-section-label">${key ? MApp.Util.escapeHtml(key) : 'Common — all colours'}</div>
      ${groups.get(key).map(({ row, i }) => `
        <div class="mb-card" style="padding:var(--mb-sp-3);">
          <div class="mb-card-title">${MApp.Util.escapeHtml(row.itemName)}</div>
          ${row.size || row.narration ? `<div class="mb-card-sub">${MApp.Util.escapeHtml([row.size, row.narration].filter(Boolean).join(' · '))}</div>` : ''}
          <div class="mb-field mb-mt-2" style="margin-bottom:0;">
            <label for="prod-sheet-qty-${i}">Required quantity</label>
            <input type="number" id="prod-sheet-qty-${i}" inputmode="decimal" min="0" step="any"
                   value="${row.requiredQty === '' ? '' : row.requiredQty}" data-sheet-qty="${i}">
          </div>
          <button type="button" class="mb-btn-text mb-mt-2" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-sheet-remove="${i}">Remove</button>
        </div>`).join('')}
    `).join('');

    body.querySelectorAll('[data-sheet-qty]').forEach(input => {
      input.addEventListener('input', () => {
        const row = this.rows[Number(input.dataset.sheetQty)];
        if (row) row.requiredQty = MApp.Util.toNumber(input.value);
      });
    });
    body.querySelectorAll('[data-sheet-remove]').forEach(btn => {
      btn.addEventListener('click', () => this.removeRow(Number(btn.dataset.sheetRemove)));
    });
  },

  // Reads the live inputs before any action that re-renders, so a
  // quantity typed but not yet blurred is not thrown away by adding a
  // row or removing another one.
  _readQtys() {
    const body = document.getElementById('production-sheet-body');
    if (!body) return;
    body.querySelectorAll('[data-sheet-qty]').forEach(input => {
      const row = this.rows[Number(input.dataset.sheetQty)];
      if (row) row.requiredQty = MApp.Util.toNumber(input.value);
    });
  },

  removeRow(i) {
    this._readQtys();
    this.rows.splice(i, 1);
    this.render();
  },

  async addRow() {
    this._readQtys();
    const items = await this._items();
    if (!items.length) {
      MApp.Toast.error('Could not load the item list. Try again in a moment.');
      return;
    }
    const picked = await MApp.Picker.open({
      title: 'Add an item',
      items: items.map(it => ({
        value: it.name + '||' + (it.size || ''), label: it.name, sublabel: it.size ? `Size: ${it.size}` : ''
      }))
    });
    if (!picked) return;
    const match = items.find(it => (it.name + '||' + (it.size || '')) === picked.value);

    // A new row lands in Common. Tagging it to a colour is the one thing
    // this screen cannot infer, and guessing a colour would put a
    // quantity against a colour nobody chose.
    this.rows.push({
      itemName: match ? match.name : picked.label,
      size: match ? (match.size || '') : '',
      narration: '',
      color: '',
      requiredQty: ''
    });
    this.render();
  },

  async _items() {
    if (this._itemCache) return this._itemCache;
    try {
      const res = await MApp.Api.call('getItemsData');
      this._itemCache = (res && res.success) ? (res.data || []) : [];
    } catch (err) {
      this._itemCache = [];
    }
    return this._itemCache;
  },

  // Back to what the lot actually consumed. The customization is only
  // discarded once this is saved, so this is a local reset, not a write.
  reset() {
    if (!window.confirm('Discard this sheet’s changes and go back to what the lot consumed? Nothing is saved until you tap Save.')) return;
    this.rows = (this.lot.componentsConsumed || []).map(c => ({
      itemName: c.itemName || '',
      size: c.size || '',
      narration: c.narration || '',
      color: this._colorKey(c),
      requiredQty: MApp.Util.toNumber(c.qty),
      src: c
    }));
    this.render();
  },

  async save() {
    const lot = this.lot;
    if (!lot) return;
    this._readQtys();

    const remarksEl = document.getElementById('production-sheet-remarks');
    const remarks = remarksEl ? remarksEl.value.trim() : '';

    // The server drops any row with no item name and any quantity outside
    // 0..10,000,000; filtering here means the saved sheet matches what is
    // on screen rather than quietly losing rows on the way.
    const components = this.rows
      .filter(r => r.itemName && MApp.Util.toNumber(r.requiredQty) > 0)
      .map(r => ({
        itemName: r.itemName,
        size: r.size || '',
        narration: r.narration || '',
        color: r.color || '',
        requiredQty: MApp.Util.toNumber(r.requiredQty)
      }));

    // An empty sheet is a real instruction -- it clears the customization
    // and the lot falls back to its recorded consumption -- but it is not
    // what someone who mistyped a quantity meant, so it is confirmed.
    if (components.length === 0 &&
        !window.confirm('Save an empty sheet? This clears the customization and the lot goes back to showing what it consumed.')) return;

    const btn = document.getElementById('production-sheet-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }

    // expected_product_id / expected_qty are the server's concurrency
    // guard: it refuses if the lot shifted since this list was drawn,
    // which on a phone showing a list loaded some time ago is a real
    // possibility. Sent exactly as desktop sends them.
    let res;
    try {
      res = await Api.mutateWithId(
        'saveProductionSheet', Api.newMutationId(),
        lot.rowIdx, lot.productId, lot.qty, JSON.stringify(components), remarks
      );
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server. Please try again.');
      if (btn) { btn.disabled = false; btn.textContent = 'Save sheet'; }
      return;
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Save sheet'; }

    if (!res || !res.success) {
      MApp.Toast.error((res && res.message) || 'Could not save this sheet.');
      return;
    }

    // Patch the lot in place from what the server echoed back, so
    // re-opening the sheet shows what was stored rather than what was
    // typed -- the server normalises narration against Items Master.
    lot.customComponents = (res.data && res.data.customComponents) || components;
    lot.sheetRemarks = (res.data && res.data.sheetRemarks) || remarks;

    MApp.Toast.success(res.message || 'Production sheet saved.');
    this.close();
  }
};

// ================================================================
// FULL DASHBOARD — the drill-down behind Home's three tiles.
//
// Home deliberately uses getMobileDashboard: three numbers is the right
// default on a phone, and computing the full set on every tab visit
// would not be. But defaulting to less is different from being capped at
// less, and the reduced endpoint was the only dashboard mobile could ever
// show. This is the rest of it, on request.
// ================================================================
MApp.Dashboard = {
  // Where the dashboard draws itself. Home owns the container now; it used
  // to be a sheet's body behind a "Full dashboard" button, which put the
  // figures somebody opens the app to read one tap further away than the
  // app's own front page.
  //
  // Home does the fetching -- it already loads getDashboardData for any
  // chosen figure the small payload cannot supply -- so this module is
  // rendering only. That is why there is no open()/close() any more: there
  // is nothing to open.
  CONTAINER_ID: 'home-dashboard',

  // The dashboard's quick actions. A dashboard is for deciding what to do
  // next, and this one had no way to then do it -- read the figures, close
  // the sheet, find the tab, open the form.
  //
  // Closes first rather than stacking the form on top, so each of these
  // opens under exactly the preconditions Home's own quick actions already
  // open under: no sheet beneath, nothing for the form's own close() to
  // Every chart the app can draw, on the one screen that already has the
  // data for them.
  //
  // They existed only as opt-in Home blocks, off by default, with nothing
  // saying so -- so the screen actually named "dashboard" showed no chart
  // at all. Every chart is source:'full', and the whole dashboard is on
  // Home now, so that payload is being fetched regardless and the charts
  // cost nothing beyond it. The chosen figures above still come from the
  // small cached payload, so they are up before this arrives.
  //
  // Reuses the existing renderers rather than reimplementing them: the
  // catalogue on HomeLayout carries each chart's series, its truncation
  // `total` and its money flag, and MApp.Home owns the drawing. A second
  // copy of either would drift. The grid wrapper is what _chartHtml's
  // `grid-column: 1 / -1` needs in order to mean anything.
  _chartsHtml(data) {
    const blocks = ((MApp.HomeLayout && MApp.HomeLayout.BLOCKS) || [])
      .filter(b => b.kind === 'chart');
    if (!blocks.length || typeof MApp.Home._chartHtml !== 'function') return '';
    return `
      <div class="mapp-section-label mb-mt-4">Charts</div>
      <div class="mb-stat-grid">
        ${blocks.map(b => MApp.Home._chartHtml(b, data, false, '')).join('')}
      </div>`;
  },

  render(data) {
    const body = document.getElementById(this.CONTAINER_ID);
    if (!body) return;
    const k = data.kpis || {};
    const money = v => MApp.Util.formatCurrency(v || 0);
    const qty = v => MApp.Util.formatQty(v || 0);

    const tile = (label, value, sub) => `
      <div class="mb-stat-tile" style="cursor:default;">
        <div class="mb-stat-tile-top"><span class="mb-stat-tile-label">${MApp.Util.escapeHtml(label)}</span></div>
        <div class="mb-stat-tile-value">${MApp.Util.escapeHtml(String(value))}</div>
        ${sub ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(sub)}</div>` : ''}
      </div>`;

    const list = (rows, render, emptyText) => rows && rows.length
      ? rows.map(render).join('')
      : `<div class="mb-text-sm mb-text-steel" style="padding:var(--mb-sp-2) 0;">${emptyText}</div>`;

    body.innerHTML = `
      <div class="mb-stat-grid">
        ${tile('Open POs', k.openPoCount || 0, money(k.openPoValue))}
        ${tile('Bills this month', k.billsThisMonthCount || 0, money(k.billsThisMonthValue))}
        ${tile('Low stock', k.lowStockCount || 0, `${qty(k.lowStockTotalDeficit)} short`)}
        ${tile('In progress', k.inProgressProductionCount || 0, `${k.queuedProductionCount || 0} queued`)}
        ${tile('Ready to dispatch', qty(k.readyToDispatchUnits), `${k.readyToDispatchProductCount || 0} product(s)`)}
        ${tile('Contractor payables', money(k.contractorPayablesDue), `${k.contractorPayablesCount || 0} contractor(s)`)}
      </div>

      ${this._chartsHtml(data)}

      ${k.oldestPendingProductionDays ? `
        <div class="mb-offline-banner" style="background:var(--mb-enamel-amber-bg);color:var(--mb-enamel-amber-ink);margin:var(--mb-sp-3) 0;">
          <span>Oldest pending lot has been waiting ${k.oldestPendingProductionDays} day(s).</span>
        </div>` : ''}

      <div class="mapp-section-label mb-mt-4">Low stock</div>
      ${list(data.lowStockItems, i => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(i.name)}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(i.size || 'General')}</div>
            </div>
            <div style="text-align:right;">
              <div class="mb-card-number mb-alert">${qty(i.currentStock)}</div>
              <div class="mb-card-sub">need ${qty(i.threshold)}</div>
            </div>
          </div>
        </div>`, 'Nothing below its threshold.')}
      ${data.lowStockTotalCount > (data.lowStockItems || []).length
    ? `<div class="mb-card-sub">+${data.lowStockTotalCount - data.lowStockItems.length} more — open Stock to see them all.</div>` : ''}

      <div class="mapp-section-label mb-mt-4">Ready to dispatch</div>
      ${list(data.readyToDispatchItems, r => `
        <div class="mb-card">
          <div class="mb-card-row">
            <span class="mb-card-title">${MApp.Util.escapeHtml(r.productName)}</span>
            <span class="mb-card-number">${qty(r.readyQty)}</span>
          </div>
        </div>`, 'Nothing ready.')}

      <div class="mapp-section-label mb-mt-4">Contractor payables</div>
      ${list(data.contractorPayables, c => `
        <div class="mb-card">
          <div class="mb-card-row">
            <span class="mb-card-title">${MApp.Util.escapeHtml(MApp.Util.formatNameCase(c.contractorName))}</span>
            <span class="mb-card-number">${money(c.balanceDue)}</span>
          </div>
        </div>`, 'Nothing outstanding.')}`;

    // Drawn: Home stops holding the room for it, and remembers how much
    // it took for the next visit (MApp.Home._holdHeight).
    MApp.Home._releaseHeight(this.CONTAINER_ID);
  }
};

// ================================================================
// USED IN PROCESSES — which recipes consume one item, and how much.
//
// The read half answers a question asked constantly on the floor and
// previously only answerable at a desk: "what actually uses this part?"
// The write half toggles membership and edits the per-unit quantity.
//
// A removal is not blocked when the process already has lots, because
// past lots keep their own snapshotted Components Consumed and only
// FUTURE lots change -- the server's own reasoning. It is worth saying
// out loud though, so the operator knows the process is live.
// ================================================================
MApp.ItemProcesses = {
  item: null,
  rows: [],

  async open(item) {
    this.item = item;
    this.rows = [];
    const titleEl = document.getElementById('item-processes-title');
    if (titleEl) titleEl.textContent = item.name + (item.size ? ` (${item.size})` : '');
    const body = document.getElementById('item-processes-body');
    MApp.Util.renderSkeleton(body, 4);
    MApp.Sheet.open('sheet-item-processes');

    try {
      const res = await MApp.Api.call('getProcessesForItem', item.name, item.size || '');
      if (!res || !res.success) {
        MApp.Util.renderError(body, res && res.message, () => this.open(item));
        return;
      }
      // A copy per row: `inRecipe` and `qtyPerUnit` are edited in place
      // and the original response stays the baseline for what changed.
      this.rows = (res.data || []).map(p => ({ ...p, _inRecipe: p.inRecipe, _qty: p.qtyPerUnit }));
      this.render();
    } catch (err) {
      MApp.Util.renderError(body, err && err.message, () => this.open(item));
    }
  },

  close() { MApp.Sheet.close('sheet-item-processes'); },

  render() {
    const body = document.getElementById('item-processes-body');
    if (!body) return;
    if (this.rows.length === 0) {
      MApp.Util.renderEmpty(body, {
        title: 'No processes defined',
        body: 'There are no processes to map this item to yet.'
      });
      return;
    }

    body.innerHTML = this.rows.map((p, i) => `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(p.processName)}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(p.processType || 'General')}${p.active ? '' : ' · inactive'}</div>
          </div>
          <button type="button" class="mb-chip ${p._inRecipe ? 'mb-chip-completed' : ''}"
                  style="border:none;cursor:pointer;min-height:var(--mb-tap-min);"
                  aria-pressed="${p._inRecipe ? 'true' : 'false'}"
                  data-toggle-recipe="${i}">${p._inRecipe ? 'In recipe' : 'Not used'}</button>
        </div>
        ${p._inRecipe ? `
          <div class="mb-field mb-mt-2" style="margin-bottom:0;">
            <label for="item-proc-qty-${i}">Quantity per unit${p.unit ? ` (${MApp.Util.escapeHtml(p.unit)})` : ''}</label>
            <input type="number" id="item-proc-qty-${i}" inputmode="decimal" min="0" step="any"
                   value="${p._qty == null ? '' : p._qty}" data-qty-index="${i}">
          </div>` : ''}
        ${(p.colorVariants || []).length ? `<div class="mb-card-sub mb-mt-2">${p.colorVariants.length} colour variant(s) — edit those on desktop.</div>` : ''}
      </div>`).join('');

    body.querySelectorAll('[data-toggle-recipe]').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = this.rows[Number(btn.dataset.toggleRecipe)];
        if (!row) return;
        this._readQtys();
        row._inRecipe = !row._inRecipe;
        // A newly-added mapping needs a quantity; default rather than
        // send an empty one the server would reject.
        if (row._inRecipe && (row._qty == null || row._qty === '')) row._qty = 1;
        this.render();
      });
    });
  },

  _readQtys() {
    this.rows.forEach((row, i) => {
      const el = document.getElementById('item-proc-qty-' + i);
      if (el) row._qty = el.value;
    });
  },

  async save() {
    this._readQtys();
    const mappings = this.rows.map(p => ({
      processId: p.processId,
      inRecipe: !!p._inRecipe,
      qtyPerUnit: p._inRecipe ? MApp.Util.toNumber(p._qty) : 0
    }));

    const bad = this.rows.find(p => p._inRecipe && MApp.Util.toNumber(p._qty) <= 0);
    if (bad) {
      MApp.Toast.error(`Enter a quantity greater than zero for ${bad.processName}.`);
      return;
    }

    // Removing an item from a live process only affects future lots, but
    // say so rather than let it be discovered later.
    const removed = this.rows.filter(p => p.inRecipe && !p._inRecipe);
    if (removed.length && !window.confirm(
      `Remove this item from ${removed.length} process${removed.length === 1 ? '' : 'es'}? `
      + 'Lots already logged keep the components they were built with; only future lots change.'
    )) return;

    const btn = document.getElementById('item-processes-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple(
      'saveItemProcessMappings', [this.item.name, this.item.size || '', mappings], 'Processes updated.'
    );
    if (btn) { btn.disabled = false; btn.textContent = 'Save Changes'; }
    if (res.success) this.close();
  }
};

// ================================================================
// SYSTEM STATUS — backup health, recent ledger notifications, and the
// activity log. All three RPCs existed and none was reachable from a
// phone, so "is the backup healthy?" could only be answered at a desk.
//
// The backup section follows the server's own rule about defaults:
// snapshot_verified starts False on purpose, because before any run has
// happened "is there a verified backup?" must answer NO rather than
// render blank and look fine. Nothing here paints an unknown state as
// reassuring.
// ================================================================
MApp.Status = {
  _polling: null,

  isAdmin() {
    const role = (window.MOBILE_CURRENT_USER || {}).role || '';
    return role === 'admin' || role === 'super_admin';
  },

  async open() {
    const body = document.getElementById('status-body');
    MApp.Util.renderSkeleton(body, 4);
    MApp.Sheet.open('sheet-status');
    await this.refresh();
  },

  close() {
    clearTimeout(this._polling);
    this._polling = null;
    MApp.Sheet.close('sheet-status');
  },

  async refresh() {
    // The activity log is admin-only server-side (rpc.py enforces
    // roles={"admin"}); asking as a non-admin would just be a denied call,
    // so don't make it. This is UX, not the gate.
    const [backup, notifications, activity] = await Promise.all([
      MApp.Api.call('getBackupStatus').catch(() => null),
      MApp.Api.call('getRecentNotificationLogs').catch(() => null),
      this.isAdmin() ? MApp.Api.call('getActivityLog', {}, 1, 20).catch(() => null) : Promise.resolve(null)
    ]);
    this.render({
      backup: (backup && backup.success) ? (backup.data || {}) : null,
      notifications: (notifications && notifications.success) ? (notifications.data || []) : null,
      activity: (activity && activity.success) ? (activity.data || {}) : null
    });
  },

  render(data) {
    const body = document.getElementById('status-body');
    if (!body) return;
    const b = data.backup;

    let backupHtml;
    if (!b) {
      backupHtml = `<div class="mb-card"><div class="mb-card-sub">Couldn't reach the backup service.</div></div>`;
    } else {
      // Verified is the only reassuring state. NEVER, a failure, and an
      // unreachable check all read as not-verified rather than as blank.
      const verified = b.snapshot_verified === true;
      const failures = Number(b.consecutive_failures || 0);
      const running = b.run_state === 'running';
      backupHtml = `
        <div class="mb-card">
          <div class="mb-card-row">
            <span class="mb-card-title">Database backup</span>
            <span class="mb-chip ${verified ? 'mb-chip-completed' : 'mb-chip-cancelled'}">${verified ? 'Verified' : 'Not verified'}</span>
          </div>
          <div class="mb-card-sub mb-mt-2">
            ${b.last_verified_at
    ? 'Last verified ' + MApp.Util.escapeHtml(String(b.last_verified_at))
    : 'No backup has been verified yet.'}
          </div>
          ${failures > 0 ? `<div class="mb-card-sub" style="color:var(--mb-enamel-red-ink);">${failures} consecutive failure${failures === 1 ? '' : 's'}.</div>` : ''}
          ${b.message ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(String(b.message))}</div>` : ''}
          ${running ? `<div class="mb-card-sub" style="color:var(--mb-enamel-blue-ink);">Running${b.run_phase_label ? ' — ' + MApp.Util.escapeHtml(String(b.run_phase_label)) : ''}${b.run_percent != null ? ' (' + b.run_percent + '%)' : ''}</div>` : ''}
          ${this.isAdmin() ? `<button type="button" class="mb-btn mb-btn-secondary mb-mt-2" id="status-backup-btn" ${running ? 'disabled' : ''} onclick="MApp.Status.runBackup()">${running ? 'Backup running…' : 'Run a backup now'}</button>` : ''}
        </div>`;
    }

    const notifHtml = data.notifications === null
      ? `<div class="mb-card"><div class="mb-card-sub">Couldn't load recent notifications.</div></div>`
      : (data.notifications.length === 0
        ? `<div class="mb-text-sm mb-text-steel" style="padding:var(--mb-sp-2) 0;">Nothing recent.</div>`
        : data.notifications.slice(0, 20).map(n => `
          <div class="mb-card">
            <div class="mb-card-row">
              <span class="mb-card-title">${MApp.Util.escapeHtml(n.action || '')}</span>
              <span class="mb-card-sub">${MApp.Util.formatDateDisplay(n.timestamp)}</span>
            </div>
            ${n.details ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(String(n.details))}</div>` : ''}
          </div>`).join(''));

    let activityHtml = '';
    if (this.isAdmin()) {
      const entries = data.activity && data.activity.entries;
      activityHtml = `
        <div class="mapp-section-label mb-mt-4">Activity log</div>
        ${data.activity === null
    ? `<div class="mb-card"><div class="mb-card-sub">Couldn't load the activity log.</div></div>`
    : (!entries || entries.length === 0
      ? `<div class="mb-text-sm mb-text-steel" style="padding:var(--mb-sp-2) 0;">No activity recorded.</div>`
      : entries.slice(0, 20).map(e => `
            <div class="mb-card">
              <div class="mb-card-row">
                <div>
                  <div class="mb-card-title">${MApp.Util.escapeHtml(e.action || '')}</div>
                  <div class="mb-card-sub">${MApp.Util.escapeHtml(e.userEmail || '')}${e.entityType ? ' · ' + MApp.Util.escapeHtml(e.entityType) : ''}</div>
                </div>
                <span class="mb-chip ${e.status === 'success' ? 'mb-chip-completed' : 'mb-chip-cancelled'}">${MApp.Util.escapeHtml(e.status || '')}</span>
              </div>
              <div class="mb-card-sub mb-mt-2">${MApp.Util.formatDateDisplay(e.timestamp)}${e.detail ? ' · ' + MApp.Util.escapeHtml(String(e.detail)) : ''}</div>
            </div>`).join(''))}`;
    }

    body.innerHTML = `
      <div class="mapp-section-label">Backup</div>
      ${backupHtml}
      <div class="mapp-section-label mb-mt-4">Recent notifications</div>
      ${notifHtml}
      ${activityHtml}`;
  },

  // triggerBackup returns before the work is done, so the outcome is
  // polled -- and the run state is read from a shared record rather than
  // one worker's memory, which is why polling works across gunicorn
  // workers at all. Stops when the sheet closes.
  async runBackup() {
    const btn = document.getElementById('status-backup-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Starting…'; }
    const res = await MApp.Util.mutateSimple('triggerBackup', [], 'Backup started.');
    if (!res.success) {
      if (btn) { btn.disabled = false; btn.textContent = 'Run a backup now'; }
      return;
    }
    this._poll(0);
  },

  _poll(attempt) {
    clearTimeout(this._polling);
    // ~2 minutes at 4s, then stop rather than poll a factory LAN forever.
    if (attempt > 30) return;
    this._polling = setTimeout(async () => {
      // _stack holds {id, onDismiss} entries, not bare ids.
      if (!MApp.Sheet._stack.some(entry => entry.id === 'sheet-status')) return;
      await this.refresh();
      const running = document.getElementById('status-backup-btn');
      if (running && running.disabled) this._poll(attempt + 1);
    }, 4000);
  }
};

// ================================================================
// WAREHOUSE POOL — read-only, and deliberately so.
//
// A negative bucket here is a SIGNAL, not a number to be corrected. This
// screen therefore offers no adjust, no zero and no delete: the mobile
// job is to let someone on the floor SEE a negative and know which kind
// it is, not to let them tidy it away where the evidence lives.
//
// Two kinds, and telling them apart is the whole point:
//
//   Attribution -- nothing was ever produced in this colour, yet real
//     consumption is recorded against it. The units are almost always
//     sitting in a sibling bucket under a fuller composite name, so the
//     stock exists and is merely misfiled. Desktop reports 189 of 241
//     negative units in this pool are this shape.
//   Needs a count -- produced and consumed both moved, and it still went
//     negative. That is the one that may mean a physical recount is owed.
//
// Once both are just a red negative they are indistinguishable, and the
// genuine "a count is owed" signal gets lost among the misfiled ones.
// Same classification desktop uses (stock.js#isUnattributed), including
// naming the sibling buckets whose colour contains this one.
// ================================================================
MApp.Pool = {
  // Mirrors warehouse_service.color_segments (COLOR_COMBO_DELIMITER
  // = " / "): the axis values of a composite bucket colour.
  // "Purple-Wine / Black" -> ["Purple-Wine", "Black"].
  colorSegments(color) {
    return String(color || '').split(' / ').map(s => s.trim()).filter(Boolean);
  },

  SEARCH: {
    fields: [
      { key: 'outputItemName', weight: 10, label: 'Item' },
      { key: 'color', weight: 6, label: 'Colour' },
      { key: 'productTag', weight: 5, label: 'Product' },
      { key: 'processId', weight: 3, label: 'Process' }
    ]
  },

  rows: [],
  entries: [],
  filtered: [],
  searchTerm: '',
  filter: 'all',
  // {"item\ncolour", lower-cased: photo address} (getPoolItemPhotos): one
  // photo per pool item and colour, '' for no colour -- the one inspection
  // checklist rows drawing on that bucket show.
  photos: {},

  // producedQty === 0 with real consumption and a colour: the debit side
  // opened this bucket on its own, naming a colour no credit ever used.
  isAttribution(r) {
    return r.producedQty === 0 && r.consumedQty > 0 && !!r.color;
  },

  needsCount(r) {
    return r.availableQty < 0 && !this.isAttribution(r);
  },

  // The buckets for the same item that DID produce, and whose composite
  // colour contains this bucket's colour as one of its segments. Naming
  // them is what lets someone act on an attribution negative without
  // deleting or zeroing anything.
  siblings(r) {
    if (!this.isAttribution(r)) return [];
    const item = String(r.outputItemName || '').trim().toLowerCase();
    const color = String(r.color || '').trim().toLowerCase();
    return this.rows
      .filter(x => String(x.outputItemName || '').trim().toLowerCase() === item
        && x.producedQty > 0
        && this.colorSegments(x.color).some(s => s.toLowerCase() === color))
      .map(x => x.color);
  },

  // Called by MApp.Stock the first time the pool pane is shown in a tab
  // visit. Resets the query and filter, because the pane's markup came
  // back fresh from the template and its inputs are blank again.
  mount() {
    this.searchTerm = '';
    this.filter = 'all';
    MApp.SearchBox.attach('pool-search', term => this.onSearch(term));
    this.load();
  },

  // Navigates to the pool rather than opening it: this list is the second
  // pane of the Stock tab now, not a sheet. Kept under the old name
  // because every entry point into the pool -- the More tab's card,
  // global search -- asks for it this way.
  open() {
    MApp.State.stockView = 'pool';
    if (MApp.Shell.current === 'stock') {
      // Already here: re-mount rather than rely on showTab, which is a
      // no-op for the tab it is already on and would leave the pane
      // hidden behind the stock list.
      MApp.Stock.mount();
      return;
    }
    MApp.Shell.showTab('stock');
  },

  // `keep`: the refresh after an adjustment, a bucket flag, an opening or
  // a sync -- the buckets stay up and come back under the same search,
  // filter, pages and scroll (MApp.Util.keepScroll). Without it the pane
  // starts over, as it should when it opens.
  async load(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('pool-list');
    // The pane is only in the DOM while the Stock tab is showing it, and
    // several things that recalculate the pool -- an opening balance, a
    // colour exclusion -- can be done from screens where it is not. They
    // ask for a refresh unconditionally; this is where that costs
    // nothing instead of throwing.
    if (!listEl) return;
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    if (!keep) {
      MApp.Util.renderSkeleton(listEl, 5);
      MApp.Paging.reset('pool');
    }

    try {
      // Photos are extras: the buckets come up without them.
      const [res, photosRes] = await Promise.all([
        MApp.Api.call('getWarehousePoolData'),
        MApp.Api.call('getPoolItemPhotos').catch(() => null)
      ]);
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.load(), keep);
        return;
      }
      this.photos = this._photoMap(photosRes && photosRes.success ? photosRes.data : null);
      this.rows = res.data || [];
      this.entries = MApp.Search.index(this.rows, this.SEARCH);
      this._applyFilters();
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.load(), keep);
    }
  },

  onSearch(term) {
    this.searchTerm = term || '';
    MApp.Paging.reset('pool');
    this._applyFilters();
    this.render();
  },

  filterBy(kind) {
    this.filter = kind;
    document.querySelectorAll('#pool-filter-bar .mb-filter-chip').forEach(chip => {
      chip.classList.toggle('active', chip.dataset.poolFilter === kind);
    });
    MApp.Paging.reset('pool');
    this._applyFilters();
    this.render();
  },

  _applyFilters() {
    const matched = MApp.Search.run(this.entries, this.searchTerm);
    this.filtered = matched.filter(r => {
      if (this.filter === 'negative') return r.availableQty < 0;
      if (this.filter === 'attribution') return this.isAttribution(r);
      if (this.filter === 'recount') return this.needsCount(r);
      return true;
    });
  },

  render() {
    const listEl = document.getElementById('pool-list');
    if (!listEl) return;

    const negatives = this.rows.filter(r => r.availableQty < 0);
    const attribution = negatives.filter(r => this.isAttribution(r)).length;
    const banner = negatives.length ? `
      <div class="mb-offline-banner" style="background:var(--mb-enamel-amber-bg);color:var(--mb-enamel-amber-ink);margin-bottom:var(--mb-sp-3);display:block;">
        <div><strong>${negatives.length} negative bucket${negatives.length === 1 ? '' : 's'}.</strong></div>
        <div class="mb-text-sm">${attribution} look like attribution — the units are probably in a sibling bucket. ${negatives.length - attribution} may need a physical count.</div>
      </div>` : '';

    const page = MApp.Paging.take('pool', this.filtered, () => this.render());
    MApp.SearchBox.setCount('pool-search', page.shown, page.total, page.meta);

    if (this.filtered.length === 0) {
      listEl.innerHTML = banner;
      const empty = document.createElement('div');
      listEl.appendChild(empty);
      MApp.Util.renderEmpty(empty, {
        title: 'Nothing here',
        body: this.searchTerm.trim() ? `Nothing matches “${this.searchTerm.trim()}”.` : 'No buckets in this view.'
      });
      return;
    }

    listEl.innerHTML = banner + page.rows.map((r, i) => {
      const negative = r.availableQty < 0;
      const attributionCase = this.isAttribution(r);
      const sibs = this.siblings(r);

      // Named, not just coloured: "negative" alone is the state that
      // makes the two kinds indistinguishable.
      const flag = !negative ? '' : attributionCase
        ? `<div class="mb-card-sub" style="color:var(--mb-enamel-amber-ink);margin-top:var(--mb-sp-2);">
             Never produced in this colour, yet ${MApp.Util.formatQty(r.consumedQty)} consumed.
             ${sibs.length
    ? 'Likely belongs to: ' + MApp.Util.escapeHtml(sibs.join(', ')) + '. An attribution issue, not a shortage.'
    : 'No sibling bucket carries this colour — check the consuming recipe.'}
           </div>`
        : `<div class="mb-card-sub" style="color:var(--mb-enamel-red-ink);margin-top:var(--mb-sp-2);">
             Produced and consumed both moved and it still went negative — this one may need a physical count.
           </div>`;

      return `
        <div class="mb-card">
          <div class="mb-card-row">
            <div class="mb-item-ident">
              ${this._photoHtml(r, i)}
              <div>
                <div class="mb-card-title">${MApp.Util.escapeHtml(r.outputItemName)}</div>
                <div class="mb-card-sub">${r.color ? MApp.Util.escapeHtml(r.color) : 'No colour'}${r.productTag ? ' · ' + MApp.Util.escapeHtml(r.productTag) : ''}</div>
              </div>
            </div>
            <div style="text-align:right;">
              <div class="mb-card-number${negative ? ' mb-alert' : ''}">${MApp.Util.formatQty(r.availableQty)}</div>
              <div class="mb-card-sub">${MApp.Util.formatQty(r.producedQty)} in · ${MApp.Util.formatQty(r.consumedQty)} out</div>
            </div>
          </div>
          ${flag}
          ${r.countsTowardTotal === false
    ? `<div class="mb-card-sub mb-mt-2">Sub-group — recorded per colour on units already counted, so it is left out of this process's totals and out of Ready to Dispatch.</div>`
    : ''}
          <div class="mb-mt-2">
            <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-pool-ledger="${i}">View ledger</button>
            <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-pool-adjust="${i}">Correct count</button>
            ${r.color
    ? `<button type="button" class="mb-btn-text" style="padding:0;min-height:auto;" data-pool-counts="${i}">${r.countsTowardTotal === false ? 'Count as stock' : 'Not stock'}</button>`
    : ''}
          </div>
        </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-pool-ledger]').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = page.rows[Number(btn.dataset.poolLedger)];
        if (row) this.openLedger(row);
      });
    });

    listEl.querySelectorAll('[data-pool-adjust]').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = page.rows[Number(btn.dataset.poolAdjust)];
        if (row) this.openAdjust(row);
      });
    });

    listEl.querySelectorAll('[data-pool-counts]').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = page.rows[Number(btn.dataset.poolCounts)];
        if (row) this.setBucketCounts(row);
      });
    });

    listEl.querySelectorAll('[data-pool-photo]').forEach(btn => {
      btn.addEventListener('click', () => {
        const row = page.rows[Number(btn.dataset.poolPhoto)];
        if (row) this.openPhoto(row);
      });
      // Offline, or the photo was replaced since: no broken-image icon.
      const img = btn.querySelector('img');
      if (img) img.addEventListener('error', () => img.remove());
    });
  },

  // ── The bucket's photo ─────────────────────────────────────────────
  // One per item and colour (migration 060): a Red-White frame and a Black
  // one each have their own, and product tags share their colour's. A tap
  // shows it full screen with "Change photo"; a colour with none shows a
  // camera to add one, never another colour's photo.
  _photoKey(name, color) {
    return `${String(name || '').trim().toLowerCase()}\n${String(color || '').trim().toLowerCase()}`;
  },

  // getPoolItemPhotos' [{outputItemName, color, photoUrl}] as a lookup.
  _photoMap(list) {
    const map = {};
    (Array.isArray(list) ? list : []).forEach(p => {
      if (p && p.outputItemName && p.photoUrl) map[this._photoKey(p.outputItemName, p.color)] = p.photoUrl;
    });
    return map;
  },

  _photoUrl(row) {
    return this.photos[this._photoKey(row.outputItemName, row.color)] || '';
  },

  _photoLabel(row) {
    return [row.outputItemName, row.color].map(s => String(s || '').trim()).filter(Boolean).join(' · ');
  },

  _photoHtml(row, i) {
    if (!row.outputItemName) return '';
    const name = MApp.Util.escapeHtml(this._photoLabel(row));
    const url = this._photoUrl(row);
    if (url) {
      return `<button type="button" class="mb-item-thumb" data-pool-photo="${i}" aria-label="View photo of ${name}">
          <img src="${MApp.Util.escapeHtml(MApp.Util.photoThumbUrl(url))}" alt="" loading="lazy" decoding="async">
        </button>`;
    }
    return `<button type="button" class="mb-item-thumb mb-item-thumb-add" data-pool-photo="${i}" aria-label="Add a photo of ${name}">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h3l2-3h8l2 3h3v12H3z"/><circle cx="12" cy="13" r="3.5"/></svg>
      </button>`;
  },

  openPhoto(row) {
    const url = this._photoUrl(row);
    if (!url) {
      this.choosePhoto(row);
      return;
    }
    MApp.PhotoViewer.open(url, this._photoLabel(row), { onChange: () => this.choosePhoto(row) });
  },

  // Take a photo or pick one, shrink it, and put it on the bucket's colour
  // of the pool item (setPoolItemPhoto) -- the same photo the inspection
  // rows drawing on it show.
  async choosePhoto(row) {
    const picked = await MApp.Picker.open({
      title: this._photoUrl(row) ? 'Change photo' : 'Add photo',
      searchable: false,
      items: [
        { value: 'camera', label: 'Take photo' },
        { value: 'gallery', label: 'Choose from gallery' }
      ]
    });
    if (!picked) return;
    const file = await MApp.Util.pickImageFile(picked.value === 'camera');
    if (!file) return;
    let dataUrl;
    try {
      dataUrl = await MApp.Util.resizeImageToBase64(file, 800);
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not read that photo.');
      return;
    }
    try {
      const res = await MApp.Api.mutate('setPoolItemPhoto', row.outputItemName, dataUrl, row.color || '');
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'The photo was not saved.');
        return;
      }
      this.photos[this._photoKey(res.data.outputItemName, res.data.color)] = res.data.photoUrl;
      const listEl = document.getElementById('pool-list');
      const restoreScroll = listEl ? MApp.Util.keepScroll(listEl) : () => {};
      this.render();
      restoreScroll();
      MApp.Toast.success(res.message || 'Photo saved.');
    } catch (err) {
      MApp.Toast.error((err && err.message) || 'No connection. The photo was not saved.');
    }
  },

  // Declare a bucket stock or a sub-group. Where a production lot credited
  // it the server reads the answer off the lot; this is for the buckets no
  // lot ever touched (opening stock, a correction), where nothing can infer
  // it -- see migration 044.
  //
  // Confirmed rather than instant, unlike desktop: the same tap target
  // sits beside "Correct count", and this one silently moves a process
  // total and what Dispatch will offer.
  async setBucketCounts(row) {
    const excluded = row.countsTowardTotal === false;
    const label = row.outputItemName + (row.color ? ' · ' + row.color : '');
    if (!window.confirm(excluded
      ? `Count “${label}” as stock again? Its quantity goes back into this process's totals and into Ready to Dispatch.`
      : `Mark “${label}” a sub-group? It stays listed with its own history, but its quantity leaves this process's totals and Ready to Dispatch.`)) return;

    const res = await MApp.Util.mutateSimple(
      'setWarehousePoolBucketCountsTowardTotal',
      [row.outputItemName, row.processId, row.productTag || '', row.color || '', excluded],
      null
    );
    if (res.success) {
      MApp.Toast.success(res.message || 'Bucket updated.');
      this.load({ keep: true });
    }
  },

  // getWarehousePoolLedger replays the pool's own arithmetic server-side.
  // Its docstring records that the client used to assemble this and had
  // drifted from the backend in five ways, so this must never be derived
  // here. Note the three SEPARATE arguments: Api.call is variadic, and
  // passing them as one array yields HTTP 200, success true, and a
  // silently empty ledger.
  async openLedger(row) {
    const titleEl = document.getElementById('pool-ledger-title');
    if (titleEl) titleEl.textContent = row.outputItemName + (row.color ? ' · ' + row.color : '');
    MApp.Sheet.open('sheet-pool-ledger');
    await this.renderLedger(row);
  },

  // Fetches and draws the ledger without opening the sheet again, so a
  // delete can redraw it: Sheet.open pushes a history entry every time.
  async renderLedger(row) {
    const body = document.getElementById('pool-ledger-body');
    MApp.Util.renderSkeleton(body, 4);

    try {
      const res = await MApp.Api.call('getWarehousePoolLedger', row.outputItemName, row.productTag || '', row.color || '');
      if (!res || !res.success) {
        MApp.Util.renderError(body, res && res.message, () => this.renderLedger(row));
        return;
      }
      const entries = res.data || [];
      if (!entries.length) {
        MApp.Util.renderEmpty(body, { title: 'No movements', body: 'Nothing has moved in or out of this bucket.' });
        return;
      }
      // A movement a later Recount absorbed: listed so the balance can be
      // traced, dimmed because it no longer moves it (migration 045). Same
      // distinction the desktop modal draws -- both read one server field
      // rather than each deciding for themselves what is superseded.
      body.innerHTML = entries.map((e, i) => {
        const sup = e.superseded === true;
        const variance = typeof e.variance === 'number'
          ? `<div class="mb-card-sub">counted ${MApp.Util.formatQty(e.countedQty)} · book ${MApp.Util.formatQty(e.computedBalance)} · var ${e.variance > 0 ? '+' : ''}${MApp.Util.formatQty(e.variance)}</div>`
          : '';
        // Only a manual line carries an entryId -- opening stock, a
        // correction or a recount. A lot or a dispatch is deleted where it
        // was entered.
        const del = e.entryId === null || e.entryId === undefined
          ? ''
          : `<div class="mb-mt-2"><button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-ledger-delete="${i}">Delete</button></div>`;
        return `
        <div class="mb-card"${sup ? ' style="opacity:.6;"' : ''}>
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(e.type)}${e.ref ? ' · ' + MApp.Util.escapeHtml(e.ref) : ''}</div>
              <div class="mb-card-sub">${MApp.Util.formatDateDisplay(e.dateRaw)}${e.remarks ? ' · ' + MApp.Util.escapeHtml(e.remarks) : ''}</div>
              ${sup ? '<div class="mb-card-sub">inside a later count</div>' : ''}${variance}
            </div>
            <div style="text-align:right;white-space:nowrap;">
              <div style="font-weight:700;color:${sup ? 'var(--mb-ink-3, #888)' : (e.inQty ? 'var(--mb-enamel-green-ink)' : 'var(--mb-enamel-red-ink)')};">
                ${e.inQty ? '+' + MApp.Util.formatQty(e.inQty) : '-' + MApp.Util.formatQty(e.outQty)}
              </div>
              <div class="mb-card-sub">bal ${MApp.Util.formatQty(e.balance)}</div>
            </div>
          </div>${del}
        </div>`;
      }).join('');
      body.querySelectorAll('[data-ledger-delete]').forEach(btn => {
        btn.addEventListener('click', () => this.deleteLedgerEntry(entries[Number(btn.dataset.ledgerDelete)], row));
      });
    } catch (err) {
      MApp.Util.renderError(body, err && err.message, () => this.renderLedger(row));
    }
  },

  // MApp.PoolOpenings.deleteEntry asks the server what the bucket will read
  // first and says so; this redraws the ledger and the pool behind it.
  async deleteLedgerEntry(entry, row) {
    if (!entry) return;
    const res = await MApp.PoolOpenings.deleteEntry(entry.entryId);
    if (res && res.success) {
      this.renderLedger(row);
      this.load({ keep: true });
    }
  },

  closeLedger() { MApp.Sheet.close('sheet-pool-ledger'); },

  // Desktop has bulkPrintWarehousePool; the phone had nothing. Counts
  // toward total is a column rather than a filter: a sub-group bucket is
  // still stock movement somebody may need to see, it simply is not units,
  // and a report that dropped those rows would not reconcile against the
  // screen that lists them.
  // Desktop's bulkPrintWarehousePool renders the pool through the SAME
  // pivot the stock report uses, so this does too -- one document, one
  // layout, whichever shell printed it.
  //
  // Sub-group buckets go in as pool rows like any other: they are real
  // movement somebody may need to see, and the pivot names each bucket in
  // full (item, tag, colour) so what is and is not units stays legible.
  printReport() {
    MApp.Print.pivot([], this.filtered || [], {
      reportType: 'Warehouse Pool',
      subtitle: 'Work in progress between process stages',
      emptyMessage: 'No pool buckets found.',
      filename: 'Warehouse_Pool'
    });
  },

  // ── Manual correction ────────────────────────────────────────────────
  // adjustWarehousePoolManually does not set the bucket directly: it
  // appends a compensating opening row for (new - old) and recalculates,
  // then records the before/after in the adjustment log. So a correction
  // is an auditable event, not an overwrite -- which is the only reason
  // it is safe to offer on a phone at all.
  //
  // What is NOT safe, and is refused below, is using it to make a
  // negative bucket stop being negative when the negative is an
  // attribution case. warehouse_service._assert_produced_stays_nonnegative
  // says it plainly in its own docstring: a negative available qty "is the
  // legitimate over-consumption signal ... and it must stay visible so the
  // shortfall gets counted and entered". The server guards only the
  // arithmetic that cannot be true (produced going negative) and leaves
  // this to the caller. On an attribution bucket the units are not
  // missing -- they were credited to a sibling colour -- so zeroing it
  // destroys the trail the next stage's checklist reads and fixes
  // nothing.
  openAdjust(row) {
    if (!row) return;
    this._adjustRow = row;

    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val;
    };
    set('pool-adjust-bucket', row.outputItemName + (row.color ? ' · ' + row.color : '')
      + (row.productTag ? ' · ' + row.productTag : ''));
    set('pool-adjust-old', MApp.Util.formatQty(row.availableQty));
    set('pool-adjust-new', row.availableQty);
    set('pool-adjust-reason', '');

    const note = document.getElementById('pool-adjust-note');
    if (note) {
      if (this.isAttribution(row)) {
        const sibs = this.siblings(row);
        note.innerHTML = `<strong>This is an attribution negative, not a shortage.</strong>
          Nothing was ever produced in this colour, yet ${MApp.Util.formatQty(row.consumedQty)} was consumed —
          ${sibs.length
    ? 'the units were credited to ' + MApp.Util.escapeHtml(sibs.join(', ')) + '.'
    : 'and no sibling bucket carries this colour, so the consuming recipe is what to check.'}
          Correcting this to zero would hide it without moving a single part. Fix the recipe or the lot's colour pairing instead.`;
        note.hidden = false;
      } else if (row.availableQty < 0) {
        note.innerHTML = `<strong>Count this one first.</strong> Both sides moved and it still went negative,
          so the number to enter is what is physically on the shelf — not zero.`;
        note.hidden = false;
      } else {
        note.hidden = true;
        note.innerHTML = '';
      }
    }

    MApp.Sheet.open('sheet-pool-adjust');
  },

  closeAdjust() { MApp.Sheet.close('sheet-pool-adjust'); },

  async submitAdjust() {
    const row = this._adjustRow;
    if (!row) return;

    const raw = String(document.getElementById('pool-adjust-new')?.value ?? '').trim();
    const newQty = parseFloat(raw);
    if (raw === '' || !isFinite(newQty)) {
      MApp.Toast.error('Enter the corrected quantity.');
      return;
    }
    const reason = String(document.getElementById('pool-adjust-reason')?.value || '').trim();
    if (!reason) {
      MApp.Toast.error('A reason is required — the server records it against this correction.');
      return;
    }
    if (newQty === row.availableQty) {
      MApp.Toast.error('That is the value it already has.');
      return;
    }

    // The one refusal. Narrow on purpose: only an attribution negative,
    // and only a correction that lifts it out of negative. Anything else
    // -- including a correction that leaves it negative, and any
    // correction to a bucket that needs a physical count -- goes through.
    if (this.isAttribution(row) && row.availableQty < 0 && newQty >= 0) {
      const sibs = this.siblings(row);
      MApp.Toast.error(sibs.length
        ? `Not this way. These units are in ${sibs.join(', ')} — correct the pairing, not this bucket.`
        : 'Not this way. Nothing was produced in this colour, so there is nothing here to count. Check the consuming recipe.');
      return;
    }

    const delta = newQty - row.availableQty;
    const label = row.outputItemName + (row.color ? ' · ' + row.color : '');
    if (!window.confirm(
      `Correct ${label} from ${MApp.Util.formatQty(row.availableQty)} to ${MApp.Util.formatQty(newQty)}`
      + ` (${delta > 0 ? '+' : ''}${MApp.Util.formatQty(delta)})?`
      + ' This is logged against your name in the adjustment history.')) return;

    const btn = document.getElementById('pool-adjust-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }

    let res;
    try {
      res = await Api.mutateWithId(
        'adjustWarehousePoolManually', Api.newMutationId(),
        row.outputItemName, row.processId, row.productTag || '', row.color || '',
        newQty, reason
      );
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server. Please try again.');
      if (btn) { btn.disabled = false; btn.textContent = 'Save correction'; }
      return;
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Save correction'; }

    if (!res || !res.success) {
      // A no-op edit comes back success:false WITH the current value
      // attached, deliberately (the server bypasses build_response to do
      // it), so the screen can reconcile instead of arguing with a stale
      // number.
      if (res && res.data && res.data.oldAvailableQty !== undefined) {
        row.availableQty = res.data.oldAvailableQty;
        const el = document.getElementById('pool-adjust-old');
        if (el) el.value = MApp.Util.formatQty(row.availableQty);
      }
      MApp.Toast.error((res && res.message) || 'Could not save this correction.');
      return;
    }

    // The entered figure always holds -- the server widens the correction
    // until it does. What can differ is how much widening that took: a
    // bucket carrying an unattributed colour-agnostic (COMMON) shortfall
    // has part of any correction drained straight back out, so the pool
    // needs more than the difference on screen to land on the count. That
    // surplus is consumption recorded against stock the pool never had, and
    // it is exactly the thing an audit later has to account for -- too
    // important to fade after 2.6 seconds, so it gets the toast that waits.
    const applied = res.data && res.data.appliedDelta;
    const expected = res.data && res.data.expectedDelta;
    if (typeof applied === 'number' && typeof expected === 'number' && applied !== expected) {
      MApp.Toast.action(res.message, 'Got it', () => {});
      this.closeAdjust();
      this.load({ keep: true });
      return;
    }

    MApp.Toast.success(res.message || 'Warehouse Pool stock adjusted.');
    this.closeAdjust();
    // load(), not open(): the pane is already on screen behind the sheet
    // that just closed, and open() would re-enter the whole tab.
    this.load({ keep: true });
  },

  // ── Adjustment history ───────────────────────────────────────────────
  // Every correction, who made it and why. A pool number that changed
  // without a lot behind it is exactly the thing somebody later needs to
  // account for, and the record existed with no way to read it here.
  async openHistory() {
    const body = document.getElementById('pool-history-body');
    MApp.Util.renderSkeleton(body, 5);
    MApp.Sheet.open('sheet-pool-history');

    try {
      const res = await MApp.Api.call('getWarehousePoolAdjustmentHistory');
      if (!res || !res.success) {
        MApp.Util.renderError(body, res && res.message, () => this.openHistory());
        return;
      }
      const rows = res.data || [];
      if (!rows.length) {
        MApp.Util.renderEmpty(body, {
          title: 'No corrections',
          body: 'No pool bucket has been corrected by hand.'
        });
        return;
      }
      body.innerHTML = rows.map(a => {
        const delta = a.newValue - a.oldValue;
        return `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(a.outputItemName)}</div>
              <div class="mb-card-sub">${a.color ? MApp.Util.escapeHtml(a.color) : 'No colour'}${a.productTag ? ' · ' + MApp.Util.escapeHtml(a.productTag) : ''}</div>
            </div>
            <div style="text-align:right;white-space:nowrap;">
              <div style="font-weight:700;color:${delta >= 0 ? 'var(--mb-enamel-green-ink)' : 'var(--mb-enamel-red-ink)'};">
                ${MApp.Util.formatQty(a.oldValue)} → ${MApp.Util.formatQty(a.newValue)}
              </div>
              <div class="mb-card-sub">${MApp.Util.formatDateDisplay(a.date)}</div>
            </div>
          </div>
          <div class="mb-card-sub mb-mt-2">${MApp.Util.escapeHtml(a.reason)}</div>
          <div class="mb-card-sub">${MApp.Util.escapeHtml(a.user || 'unknown')}</div>
        </div>`;
      }).join('');
    } catch (err) {
      MApp.Util.renderError(body, err && err.message, () => this.openHistory());
    }
  },

  closeHistory() { MApp.Sheet.close('sheet-pool-history'); }
};

// ================================================================
// WAREHOUSE POOL OPENING BALANCES.
//
// The only way to credit a pool bucket without completing a lot: what
// was already on the rack before this system started counting, and the
// dated corrections adjustWarehousePoolManually writes as (new - old)
// deltas -- both land in the same table, which is why the correction
// entries show up in this list too and are labelled as such.
//
// A negative opening entry is legitimate and is how a downward
// correction is expressed. The server's only floor is that a bucket's
// PRODUCED quantity may not go below zero, since produced is the sum of
// credits and a negative one is not a shortage, it is arithmetically
// impossible. A negative AVAILABLE is left alone on purpose -- it is the
// over-consumption signal and has to stay visible.
// ================================================================
MApp.PoolOpenings = {
  SEARCH: {
    fields: [
      { key: 'outputItemName', weight: 10, label: 'Item' },
      { key: 'color', weight: 6, label: 'Colour' },
      { key: 'processName', weight: 4, label: 'Process' },
      { key: 'productTag', weight: 4, label: 'Product' },
      { key: 'remarks', weight: 2, label: 'Remarks' }
    ]
  },

  rows: [],
  entries: [],
  filtered: [],
  searchTerm: '',
  processes: [],
  products: [],
  colors: [],
  selection: null,

  async open() {
    // Opened again while it is open -- an opening saved from it -- this is
    // the refresh in place below, not a fresh list.
    if (MApp.Sheet.isOpen('sheet-pool-openings')) return this.reload({ keep: true });

    const listEl = document.getElementById('pool-openings-list');
    const input = document.getElementById('pool-openings-search');
    if (input) input.value = '';
    this.searchTerm = '';
    MApp.Paging.reset('poolOpening');
    MApp.SearchBox.attach('pool-openings-search', term => this.onSearch(term));

    MApp.Util.renderSkeleton(listEl, 4);
    MApp.Sheet.open('sheet-pool-openings');
    await this.reload();
  },

  // Fetches and draws the list without opening the sheet again. Sheet.open
  // pushed a history entry every time, so calling open() on a sheet that
  // was already up left a stale one behind and the next Back appeared to do
  // nothing. `keep`: after a change, in place -- search, pages and scroll
  // stay (MApp.Util.keepScroll).
  async reload(opts) {
    const keep = !!(opts && opts.keep);
    const listEl = document.getElementById('pool-openings-list');
    const stale = MApp.Util.openGuard(this, '_loadSeq');
    try {
      const res = await MApp.Api.call('getWarehousePoolOpeningData');
      if (stale()) return;
      if (!res || !res.success) {
        MApp.Util.loadFailed(listEl, res && res.message, () => this.reload(), keep);
        return;
      }
      this.rows = res.data || [];
      this.entries = MApp.Search.index(this.rows, this.SEARCH);
      // Whatever the search box still says.
      this.filtered = this.searchTerm.trim()
        ? MApp.Search.run(this.entries, this.searchTerm)
        : this.rows;
      const restoreScroll = MApp.Util.keepScroll(listEl);
      this.render();
      restoreScroll();
    } catch (err) {
      if (stale()) return;
      MApp.Util.loadFailed(listEl, err && err.message, () => this.reload(), keep);
    }
  },

  close() { MApp.Sheet.close('sheet-pool-openings'); },

  onSearch(term) {
    this.searchTerm = term || '';
    MApp.Paging.reset('poolOpening');
    this.filtered = MApp.Search.run(this.entries, this.searchTerm);
    this.render();
  },

  render() {
    const listEl = document.getElementById('pool-openings-list');
    if (!listEl) return;

    const page = MApp.Paging.take('poolOpening', this.filtered, () => this.render());
    MApp.SearchBox.setCount('pool-openings-search', page.shown, page.total, page.meta);

    if (this.filtered.length === 0) {
      MApp.Util.renderEmpty(listEl, {
        title: 'No opening balances',
        body: this.searchTerm.trim()
          ? `Nothing matches “${this.searchTerm.trim()}”.`
          : 'Nothing has been credited to a bucket outside a completed lot.'
      });
      return;
    }

    listEl.innerHTML = page.rows.map((r, i) => {
      // A correction writes into this same table with a "Correction: "
      // remark. Saying which is which matters: one is what was on the
      // rack to begin with, the other is somebody's later judgement.
      const isCorrection = /^Correction: /.test(r.remarks || '');
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div>
            <div class="mb-card-title">${MApp.Util.escapeHtml(r.outputItemName)}</div>
            <div class="mb-card-sub">${r.color ? MApp.Util.escapeHtml(r.color) : 'No colour'}${r.productTag ? ' · ' + MApp.Util.escapeHtml(r.productTag) : ''}</div>
            <div class="mb-card-sub">${MApp.Util.escapeHtml(r.processName || r.processId || '')} · ${MApp.Util.escapeHtml(r.date || '')}</div>
          </div>
          <div style="text-align:right;">
            <div class="mb-card-number" style="color:${r.qty < 0 ? 'var(--mb-enamel-red-ink)' : 'var(--mb-enamel-green-ink)'};">${r.qty > 0 ? '+' : ''}${MApp.Util.formatQty(r.qty)}</div>
          </div>
        </div>
        ${isCorrection ? '<div class="mb-mt-2"><span class="mb-chip">Correction</span></div>' : ''}
        ${r.remarks ? `<div class="mb-card-sub mb-mt-2">${MApp.Util.escapeHtml(r.remarks)}</div>` : ''}
        ${r.fromBill ? '<div class="mb-card-sub mb-mt-2">Change it on the bill.</div>' : `<div class="mb-mt-2">
          <button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-opening-delete="${i}">Delete</button>
        </div>`}
      </div>`;
    }).join('') + MApp.Paging.moreHtml(page);

    listEl.querySelectorAll('[data-opening-delete]').forEach(btn => {
      btn.addEventListener('click', () => {
        const r = page.rows[Number(btn.dataset.openingDelete)];
        if (r) this.remove(r);
      });
    });
  },

  // ── The form ─────────────────────────────────────────────────────────
  async openForm() {
    const stale = MApp.Util.openGuard(this);
    this.selection = { processId: '', process: null, color: '', productTag: '' };
    ['pool-opening-qty', 'pool-opening-remarks', 'pool-opening-output'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    const dateEl = document.getElementById('pool-opening-date');
    if (dateEl) dateEl.value = MApp.Util.todayInputValue();

    this._paintProcess();
    this._paintColor();
    this._paintTag();
    MApp.Sheet.open('sheet-pool-opening-form');

    const [procRes, bomRes] = await Promise.all([
      MApp.Api.call('getProcessData').catch(() => null),
      MApp.Api.call('getBOMProductionData').catch(() => null)
    ]);
        if (stale()) return;
this.processes = procRes && procRes.success ? (procRes.data || []).filter(p => p.active) : [];
    this.products = bomRes && bomRes.success ? (bomRes.data || []) : [];
  },

  closeForm() { MApp.Sheet.close('sheet-pool-opening-form'); },

  _paintProcess() {
    const el = document.getElementById('pool-opening-process-field');
    if (!el) return;
    const p = this.selection.process;
    el.textContent = p ? `${p.processName} (Seq ${p.sequence})` : 'Choose a process…';
    el.classList.toggle('mb-placeholder', !p);

    // The per-entry Output Item Name override, and the Product Tag, only
    // mean anything for a final-stage process's own finished output. The
    // server silently blanks both for a WIP process, so offering them
    // there would be offering an edit that quietly does nothing.
    const finalStage = !!(p && p.isFinalStage);
    const outputEl = document.getElementById('pool-opening-output');
    if (outputEl) {
      outputEl.value = p ? (p.outputItemName || '') : '';
      outputEl.readOnly = !finalStage;
    }
    const outputHint = document.getElementById('pool-opening-output-hint');
    if (outputHint) {
      outputHint.textContent = finalStage
        ? 'Override only if this batch is tagged differently from the process default.'
        : 'Set by the process. A per-entry name is only kept for a final-stage process.';
    }
    const tagField = document.getElementById('pool-opening-tag-field');
    if (tagField) tagField.closest('.mb-field').hidden = !finalStage;
  },

  _paintColor() {
    const el = document.getElementById('pool-opening-color-field');
    if (!el) return;
    const has = this.colors.length > 0;
    el.textContent = this.selection.color || (has ? 'Choose a colour…' : 'No colour');
    el.classList.toggle('mb-placeholder', !this.selection.color);
    const wrap = el.closest('.mb-field');
    if (wrap) wrap.hidden = !has;
    const hint = document.getElementById('pool-opening-color-hint');
    if (hint) {
      // Required, and worth saying why: an opening balance logged without
      // a colour on a colour-tracking process lands in an untagged bucket
      // that a colour-aware lot never looks at, so the stock is entered
      // and still invisible.
      hint.textContent = has
        ? 'Required. This process tracks stock per colour, and an untagged balance is one no lot will ever draw from.'
        : '';
    }
  },

  _paintTag() {
    const el = document.getElementById('pool-opening-tag-field');
    if (!el) return;
    el.textContent = this.selection.productTag || 'Untagged — stays in the pool';
    el.classList.toggle('mb-placeholder', !this.selection.productTag);
  },

  async pickProcess() {
    if (!this.processes.length) {
      MApp.Toast.error('Process list is still loading. Try again in a moment.');
      return;
    }
    const picked = await MApp.Picker.open({
      title: 'Choose a process',
      items: this.processes.map(p => ({
        value: p.processId, label: p.processName, sublabel: `Seq ${p.sequence}${p.isFinalStage ? ' · final stage' : ''}`
      })),
      selectedValue: this.selection.processId
    });
    if (!picked) return;

    this.selection.processId = picked.value;
    this.selection.process = this.processes.find(p => p.processId === picked.value) || null;
    // A colour chosen for the previous process means nothing here.
    this.selection.color = '';
    this.selection.productTag = '';
    this.colors = [];
    this._paintProcess();
    this._paintTag();
    this._paintColor();

    // Same source the server checks against, so "the picker offered
    // choices" and "a colour is required" can never disagree.
    const token = this.selection.processId;
    let colors = [];
    try {
      const res = await MApp.Api.call('getProcessColorGroups', token);
      colors = (res && res.success) ? (res.data || []) : [];
    } catch (err) {
      colors = [];
    }
    // A slower response for a process that is no longer chosen must not
    // paint its colours against the current one.
    if (this.selection.processId !== token) return;
    this.colors = colors;
    this._paintColor();
  },

  async pickColor() {
    if (!this.colors.length) return;
    const picked = await MApp.Picker.open({
      title: 'Choose a colour',
      items: this.colors.map(c => ({ value: c, label: c })),
      selectedValue: this.selection.color
    });
    if (!picked) return;
    this.selection.color = picked.value;
    this._paintColor();
  },

  async pickTag() {
    const items = [{ value: '', label: 'Untagged — stays in the pool' }].concat(
      this.products.map(p => ({ value: p.productId, label: p.productName, sublabel: p.productId }))
    );
    const picked = await MApp.Picker.open({
      title: 'Product tag', items, selectedValue: this.selection.productTag
    });
    if (!picked) return;
    this.selection.productTag = picked.value;
    this._paintTag();
  },

  async save() {
    if (!this.selection.processId) {
      MApp.Toast.error('Choose a process.');
      return;
    }
    if (this.colors.length > 0 && !this.selection.color) {
      MApp.Toast.error('This process tracks stock per colour — choose one, or the balance lands where no lot will look.');
      return;
    }

    const raw = String(document.getElementById('pool-opening-qty')?.value ?? '').trim();
    const qty = parseFloat(raw);
    if (raw === '' || !isFinite(qty)) {
      MApp.Toast.error('Enter the opening quantity.');
      return;
    }
    if (qty === 0) {
      MApp.Toast.error('An opening quantity of zero records nothing.');
      return;
    }

    // A negative entry is how a downward correction is written, and it is
    // allowed -- but it is not what someone recording what was on the
    // rack meant to type, so it is confirmed rather than assumed.
    if (qty < 0 && !window.confirm(
      `Record ${MApp.Util.formatQty(qty)} — a negative opening balance? That takes stock OUT of this bucket.`
      + ' Use it only to correct an earlier entry.')) return;

    const payload = {
      processId: this.selection.processId,
      outputItemName: document.getElementById('pool-opening-output')?.value || '',
      productTag: this.selection.productTag || '',
      color: this.selection.color || '',
      qty,
      date: document.getElementById('pool-opening-date')?.value || '',
      remarks: document.getElementById('pool-opening-remarks')?.value || ''
    };

    const btn = document.getElementById('pool-opening-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('saveWarehousePoolOpening', [payload], null);
    if (btn) { btn.disabled = false; btn.textContent = 'Record opening stock'; }
    if (!res.success) return;

    MApp.Toast.success(res.message || 'Opening stock recorded.');
    this.closeForm();
    this.open();
    // The server recalculated the pool, so the bucket list behind this
    // sheet is now wrong. A no-op when that pane is not on screen.
    MApp.Pool.load({ keep: true });
  },

  async remove(row) {
    const res = await this.deleteEntry(row.rowIdx);
    if (res && res.success) {
      this.reload({ keep: true });
      MApp.Pool.load({ keep: true });
    }
  },

  // The one delete flow for a manual pool entry -- opening stock, a
  // correction or a recount -- shared with the pool ledger. Deleting one
  // can drive a bucket negative, and the entry's own quantity is the wrong
  // number to quote: removing a recount hands the bucket back to the count
  // before it, and removing an older count, already inside a newer one,
  // moves nothing. So the server is asked what the bucket will read, and
  // the confirmation says that. Resolves to the delete's result, or null
  // when nothing was sent.
  async deleteEntry(rowIdx) {
    let entry;
    try {
      const res = await MApp.Api.call('previewDeleteWarehousePoolOpening', rowIdx);
      if (!res || !res.success) {
        MApp.Toast.error((res && res.message) || 'Could not look up this entry.');
        return null;
      }
      entry = res.data;
    } catch (err) {
      MApp.Toast.error(err.message || 'Could not reach the server. Please try again.');
      return null;
    }
    if (!window.confirm(this.deleteMessage(entry))) return null;

    // Both expected values or neither: the server only applies its
    // concurrency check when both arrive, and skipping it would let an
    // entry that changed after the preview was read be deleted anyway.
    const res = await MApp.Util.mutateSimple(
      'deleteWarehousePoolOpening', [entry.rowIdx, entry.outputItemName, entry.qty], null
    );
    if (res.success) MApp.Toast.success(res.message || 'Entry deleted.');
    return res;
  },

  deleteMessage(entry) {
    const fmt = q => MApp.Util.formatQty(q);
    const bucket = entry.bucketName
      + (entry.bucketColor ? ' · ' + entry.bucketColor : '')
      + (entry.bucketProductTag ? ' · ' + entry.bucketProductTag : '');
    const what = entry.type === 'Recount'
      ? `the recount that counted ${fmt(entry.countedQty)}`
      : `this ${entry.type.toLowerCase()} entry of ${entry.qty > 0 ? '+' : ''}${fmt(entry.qty)}`;
    const lines = [`Delete ${what}, dated ${entry.date}?`];
    lines.push(Math.abs(entry.qtyAfter - entry.currentQty) < 0.0001
      ? `${bucket} stays at ${fmt(entry.currentQty)}.`
      : `${bucket} will go from ${fmt(entry.currentQty)} to ${fmt(entry.qtyAfter)}.`);
    if (entry.type === 'Recount') {
      lines.push('A count cannot be put back with its original date: entered again, it is dated now.');
    }
    lines.push('The deletion is recorded in the adjustment history.');
    return lines.join('\n\n');
  }
};

// ================================================================
// PROCESS COLOUR COMBINATIONS — which colours a process's pool tracks.
//
// The pool derives a process's colour list from its recipe, its linked
// processes, and whatever colours have actually been seen in Production
// and Warehouse Pool. That derivation is usually right and sometimes
// picks up a combination nobody wanted, or misses one that is about to
// be run for the first time. Both fixes were desktop-only.
//
// Which rows may be removed is the server's call, not this screen's:
// getAllProcessColorGroups returns `removable`, the subset
// excludeWarehousePoolColors will actually accept -- not on the recipe,
// and carrying no real (non-manual) production or consumption history.
// Everything else is shown as protected rather than offered and then
// refused.
//
// That flag is also what keeps this screen away from the pool's
// negatives. An attribution bucket -- consumed but never produced --
// has real consumption history by definition, so its colour is never
// removable and this screen cannot be used to make one disappear.
// ================================================================
MApp.ProcessColors = {
  process: null,
  colors: [],
  removable: [],
  masterColors: [],

  isRemovable(color) {
    const c = String(color || '').trim().toLowerCase();
    return this.removable.some(r => String(r || '').trim().toLowerCase() === c);
  },

  async open(process) {
    if (!process) return;
    this.process = process;
    this.colors = [];
    this.removable = [];

    const titleEl = document.getElementById('process-colors-title');
    if (titleEl) titleEl.textContent = `Colours — ${process.processName}`;

    const body = document.getElementById('process-colors-body');
    MApp.Util.renderSkeleton(body, 4);
    MApp.Sheet.open('sheet-process-colors');

    await this.load();

    // Only needed by the Add button, and only after the list is up.
    if (!this.masterColors.length) {
      try {
        const res = await MApp.Api.call('getColors');
        this.masterColors = (res && res.success) ? (res.data || []) : [];
      } catch (err) {
        this.masterColors = [];
      }
    }
  },

  async load() {
    const body = document.getElementById('process-colors-body');
    const process = this.process;
    try {
      // One call returns every process's list; this screen reads its own
      // out of it rather than asking for a per-process endpoint that
      // does not carry `removable`.
      const res = await MApp.Api.call('getAllProcessColorGroups');
      if (!res || !res.success) {
        MApp.Util.renderError(body, res && res.message, () => this.load());
        return;
      }
      if (this.process !== process) return; // a different process was opened
      const entry = (res.data || {})[process.processId] || { colors: [], removable: [] };
      this.colors = entry.colors || [];
      this.removable = entry.removable || [];
      this.render();
    } catch (err) {
      MApp.Util.renderError(body, err && err.message, () => this.load());
    }
  },

  close() { MApp.Sheet.close('sheet-process-colors'); },

  render() {
    const body = document.getElementById('process-colors-body');
    if (!body) return;

    if (this.colors.length === 0) {
      MApp.Util.renderEmpty(body, {
        title: 'No colour combinations',
        body: 'This process does not track stock per colour. Adding one starts it doing so.'
      });
      return;
    }

    body.innerHTML = this.colors.map((c, i) => {
      const removable = this.isRemovable(c);
      return `
      <div class="mb-card">
        <div class="mb-card-row">
          <div class="mb-card-title">${MApp.Util.escapeHtml(c)}</div>
          ${removable
    ? `<button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-color-remove="${i}">Remove</button>`
    : '<span class="mb-chip">Protected</span>'}
        </div>
        ${removable
    ? ''
    // Named, because a greyed-out control that does not say why is
    // indistinguishable from a broken one.
    : '<div class="mb-card-sub mb-mt-2">On this process’s recipe, or it has real production or consumption history. Removing it would not stick — the pool rebuilds it from that same history.</div>'}
      </div>`;
    }).join('');

    body.querySelectorAll('[data-color-remove]').forEach(btn => {
      btn.addEventListener('click', () => this.remove(this.colors[Number(btn.dataset.colorRemove)]));
    });
  },

  async remove(color) {
    if (!color || !this.process) return;

    // Excluding a colour also DELETES its opening-stock and correction
    // rows, so the pool does not rebuild the bucket on the next
    // recalculation. That is real entered data going away, and it is the
    // part of this action nobody would guess from the word "Remove".
    if (!window.confirm(
      `Remove “${color}” from ${this.process.processName}?`
      + ' Any opening balance or correction recorded against this colour is deleted with it,'
      + ' and the pool is recalculated.')) return;

    const res = await MApp.Util.mutateSimple(
      'excludeWarehousePoolColors', [this.process.processId, [color]], null
    );
    // The server reports what it removed and what it refused, naming each
    // refusal's reason. A canned message would drop exactly the half that
    // says why nothing happened.
    if (res.success) {
      MApp.Toast.success(res.message || 'Combination removed.');
      this.load();
    }
  },

  async add() {
    if (!this.process) return;
    if (!this.masterColors.length) {
      MApp.Toast.error('Colour list is still loading. Try again in a moment.');
      return;
    }
    // Already-known colours are left in the picker on purpose: re-adding
    // one is how a previous exclusion is undone, and the server says so
    // plainly if it was already included rather than excluded.
    const picked = await MApp.Picker.open({
      title: 'Add a colour combination',
      items: this.masterColors.map(c => ({
        value: c.name, label: c.name,
        sublabel: this.colors.some(x => x.toLowerCase() === String(c.name).toLowerCase()) ? 'Already tracked' : (c.remarks || '')
      }))
    });
    if (!picked) return;

    const res = await MApp.Util.mutateSimple(
      'includeWarehousePoolColor', [this.process.processId, picked.value], null
    );
    if (res.success) {
      MApp.Toast.success(res.message || 'Combination added.');
      this.load();
    }
  }
};

// ================================================================
// CONTRACTOR DETAIL — the read side of what MApp could already write.
//
// Rates, extra charges and payments were all quick-addable from the
// Directory, and none of them could be read back. Write-without-read is
// the worst asymmetry in the app: an operator records a payment, has no
// way to confirm it landed, no way to see the balance it changed, and no
// way to correct a mistake -- so the predictable outcome is a duplicate
// entry, and the cleanup lands on whoever opens desktop next.
//
// Mirrors desktop's Rate Card / Extra Charges / Ledger panes. The three
// reads run in parallel and each is caught independently, so a slow or
// failing ledger does not hide the rate card.
// ================================================================
MApp.ContractorDetail = {
  name: null,
  data: null,

  // ── The date window ──────────────────────────────────────────────────
  // Desktop has had one on this ledger for a while; the phone did not, so
  // a contractor asking "what about August?" at the gate could only be
  // shown the whole account. The printed statement follows the screen, so
  // this is also what gives the paper its period line and opening row.
  range: { from: '', to: '' },

  _entriesInRange() {
    const all = ((this.data || {}).ledger || {}).entries || [];
    const { from, to } = this.range;
    if (!from && !to) return all;
    return all.filter(e => inDateRange(e.dateRaw, e.date, from, to));
  },

  // Shared with desktop (print-templates.js) so one account cannot carry
  // two different figures into the same window.
  _openingBalance() {
    return PrintTemplates.ledgerOpeningBalance(
      ((this.data || {}).ledger || {}).entries || [],
      this.range.from,
      e => dateToInputValue(e.dateRaw, e.date));
  },

  setRange(which, value) {
    this.range[which] = value || '';
    this.render();
  },

  clearRange() {
    this.range = { from: '', to: '' };
    this.render();
  },

  _rangeToolbarHtml() {
    const all = ((this.data || {}).ledger || {}).entries || [];
    const shown = this._entriesInRange().length;
    const { from, to } = this.range;
    const note = (from || to)
      ? `<div class="mb-text-sm mb-text-steel mb-mt-2">${shown} of ${all.length} entries in range</div>`
      : '';
    return `
      <div class="mb-card" style="padding:var(--mb-sp-3);">
        <div style="display:flex;gap:var(--mb-sp-2);align-items:flex-end;flex-wrap:wrap;">
          <div class="mb-field" style="flex:1 1 130px;margin-bottom:0;">
            <label for="contractor-ledger-from">From</label>
            <input type="date" id="contractor-ledger-from" value="${MApp.Util.escapeHtml(from)}"
              onchange="MApp.ContractorDetail.setRange('from', this.value)">
          </div>
          <div class="mb-field" style="flex:1 1 130px;margin-bottom:0;">
            <label for="contractor-ledger-to">To</label>
            <input type="date" id="contractor-ledger-to" value="${MApp.Util.escapeHtml(to)}"
              onchange="MApp.ContractorDetail.setRange('to', this.value)">
          </div>
          ${from || to ? `<button type="button" class="mb-btn mb-btn-secondary" style="flex:0 0 auto;"
            aria-label="Clear the date filter" onclick="MApp.ContractorDetail.clearRange()">Clear</button>` : ''}
        </div>
        ${note}
      </div>`;
  },

  // Every contractor's balance in one call, for the "who owes what"
  // question that otherwise means opening each contractor in turn.
  // Rendered as a banner above the contractor Directory list.
  async overviewHtml() {
    try {
      const res = await MApp.Api.call('getContractorLedgerData');
      if (!res || !res.success) return '';
      const owed = (res.data || []).filter(c => c.balanceDue > 0.0001)
        .sort((a, b) => b.balanceDue - a.balanceDue);
      if (!owed.length) return '';
      const total = owed.reduce((n, c) => n + c.balanceDue, 0);
      const top = owed.slice(0, 3)
        .map(c => `${MApp.Util.escapeHtml(MApp.Util.formatNameCase(c.contractorName))} ${MApp.Util.formatCurrency(c.balanceDue)}`)
        .join(' · ');
      return `
        <div class="mb-offline-banner" style="background:var(--mb-enamel-blue-bg);color:var(--mb-enamel-blue-ink);margin-bottom:var(--mb-sp-3);display:block;">
          <div><strong>${MApp.Util.formatCurrency(total)} owed across ${owed.length} contractor${owed.length === 1 ? '' : 's'}.</strong></div>
          <div class="mb-text-sm">${top}${owed.length > 3 ? ' …' : ''}</div>
        </div>`;
    } catch (err) {
      return ''; // an overview is a nicety; never let it break the list
    }
  },

  async open(contractorName) {
    this.name = contractorName;
    this.data = null;

    const titleEl = document.getElementById('contractor-detail-title');
    if (titleEl) titleEl.textContent = MApp.Util.formatNameCase(contractorName) || 'Contractor';
    const body = document.getElementById('contractor-detail-body');
    MApp.Util.renderSkeleton(body, 4);
    MApp.Sheet.open('sheet-contractor-detail');

    const [ledger, rates, charges] = await Promise.all([
      MApp.Api.call('getContractorAccountLedger', contractorName).catch(() => null),
      MApp.Api.call('getContractorRatesData', contractorName).catch(() => null),
      MApp.Api.call('getContractorServiceChargesData', contractorName).catch(() => null)
    ]);

    // A different contractor was opened while these were in flight.
    if (this.name !== contractorName) return;

    this.data = {
      ledger: (ledger && ledger.success) ? (ledger.data || {}) : null,
      rates: (rates && rates.success) ? (rates.data || []) : null,
      charges: (charges && charges.success) ? (charges.data || []) : null
    };
    this.render();
  },

  close() {
    MApp.Sheet.close('sheet-contractor-detail');
  },

  render() {
    const body = document.getElementById('contractor-detail-body');
    if (!body || !this.data) return;
    const { ledger, rates, charges } = this.data;
    const money = v => MApp.Util.formatCurrency(v);

    // A section that failed to load says so, rather than rendering as an
    // empty list -- "no rates on file" and "we could not fetch the rates"
    // are different answers and must not look the same.
    const failed = label =>
      `<div class="mb-text-sm mb-text-steel" style="padding:var(--mb-sp-2) 0;">Couldn't load ${label}.</div>`;
    const empty = text =>
      `<div class="mb-text-sm mb-text-steel" style="padding:var(--mb-sp-2) 0;">${text}</div>`;

    const summary = ledger ? `
      <div class="mb-card">
        <div class="mb-card-row">
          <span class="mb-card-sub">Balance due</span>
          <span class="mb-card-number ${ledger.balanceDue > 0 ? 'mb-alert' : ''}">${money(ledger.balanceDue)}</span>
        </div>
        <div class="mb-card-row mb-mt-2">
          <span class="mb-text-sm mb-text-steel">Payable ${money(ledger.totalPayable)}</span>
          <span class="mb-text-sm mb-text-steel">Paid ${money(ledger.totalPaid)}</span>
        </div>
        <button type="button" class="mb-btn mb-btn-secondary mb-mt-2" onclick="MApp.ContractorDetail.print()">Statement…</button>
      </div>` : failed('the account ledger');

    // Payments get their own section as well as their place in the
    // chronological ledger. The ledger is a STATEMENT -- it mixes derived
    // Payables with real Payment rows, so a selection across it would
    // offer to delete something that is not a record. Listing the
    // payments separately gives them a container of one row kind, which
    // is what MApp.Select's interlock requires and what makes a bulk
    // delete here honest.
    const payments = ledger ? (ledger.entries || []).filter(e => e.type === 'Payment') : [];
    const paymentRows = !ledger ? '' : (payments.length === 0
      ? empty('No payments recorded yet.')
      : payments.map(p => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${money(p.rawAmount)}</div>
              <div class="mb-card-sub">${MApp.Util.formatDateDisplay(p.dateRaw)}${p.ref && p.ref !== '-' ? ' · ' + MApp.Util.escapeHtml(p.ref) : ''}</div>
            </div>
          </div>
          ${p.description && p.description !== '-' ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(p.description)}</div>` : ''}
        </div>`).join(''));

    const inRange = this._entriesInRange();
    const ledgerRows = !ledger ? '' : (inRange.length === 0
      ? empty(this.range.from || this.range.to
        ? 'No entries in the selected dates.'
        : 'No ledger entries yet.')
      : inRange.slice(0, 30).map(e => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(e.type)}${e.ref && e.ref !== '-' ? ' · ' + MApp.Util.escapeHtml(e.ref) : ''}</div>
              <div class="mb-card-sub">${MApp.Util.formatDateDisplay(e.dateRaw)}${e.description && e.description !== '-' ? ' · ' + MApp.Util.escapeHtml(e.description) : ''}</div>
            </div>
            <div style="text-align:right;white-space:nowrap;">
              <div style="font-weight:700;color:${e.amount < 0 ? 'var(--mb-enamel-green-ink)' : 'var(--mb-ink)'};">${money(e.amount)}</div>
              <div class="mb-card-sub">bal ${money(e.balance)}</div>
            </div>
          </div>
          ${e.type === 'Payment' ? `<div class="mb-mt-2"><button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-del-payment="${MApp.Util.escapeHtml(String(e.rowIdx))}" data-amount="${MApp.Util.escapeHtml(String(e.rawAmount))}">Delete payment</button></div>` : ''}
        </div>`).join(''));

    const rateRows = !rates ? failed('the rate card') : (rates.length === 0
      ? empty('No rates on file.')
      : rates.map(r => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(r.processType)}</div>
              <div class="mb-card-sub">${MApp.Util.escapeHtml(r.size || 'All sizes')}${r.remarks ? ' · ' + MApp.Util.escapeHtml(r.remarks) : ''}</div>
            </div>
            <div class="mb-card-number">${money(r.ratePerUnit)}</div>
          </div>
          <div class="mb-mt-2"><button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-del-rate="${MApp.Util.escapeHtml(r.processType)}" data-size="${MApp.Util.escapeHtml(r.size || '')}">Delete rate</button></div>
        </div>`).join(''));

    const chargeRows = !charges ? failed('the extra charges') : (charges.length === 0
      ? empty('No extra charges on file.')
      : charges.map(c => `
        <div class="mb-card">
          <div class="mb-card-row">
            <div>
              <div class="mb-card-title">${MApp.Util.escapeHtml(c.serviceType)}</div>
              ${c.remarks ? `<div class="mb-card-sub">${MApp.Util.escapeHtml(c.remarks)}</div>` : ''}
            </div>
            <div class="mb-card-number">${money(c.chargeAmount)}</div>
          </div>
          <div class="mb-mt-2"><button type="button" class="mb-btn-text" style="padding:0;min-height:auto;color:var(--mb-enamel-red-ink);" data-del-charge="${MApp.Util.escapeHtml(c.serviceType)}">Delete charge</button></div>
        </div>`).join(''));

    body.innerHTML = `
      ${summary}
      <div class="mapp-section-label mb-mt-4">Ledger</div>
      ${ledger ? this._rangeToolbarHtml() : ''}
      ${ledgerRows}
      <div class="mapp-section-label mb-mt-4">Payments</div>
      <div id="contractor-payment-list">${paymentRows}</div>
      <div class="mapp-section-label mb-mt-4">Rate Card</div>
      <div id="contractor-rate-list">${rateRows}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2" onclick="MApp.Directory.openRateSheet(MApp.ContractorDetail.name)">+ Add Rate</button>
      <div class="mapp-section-label mb-mt-4">Extra Charges</div>
      <div id="contractor-charge-list">${chargeRows}</div>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-2" onclick="MApp.Directory.openExtraChargeSheet(MApp.ContractorDetail.name)">+ Add Charge</button>
      <button type="button" class="mb-btn mb-btn-secondary mb-mt-4 mb-mb-4" onclick="MApp.Directory.openPaymentSheet(MApp.ContractorDetail.name)">+ Record Payment</button>`;

    this._bind(body);

    // Long-press multi-select, per list. Each gets its OWN container:
    // MApp.Select refuses to arm unless the rendered row count matches the
    // data it was handed, and three lists sharing one container could
    // never satisfy that. Only lists whose rows are all one kind of record
    // get this -- the ledger mixes derived Payables with real Payment
    // rows, and a selection spanning both would offer to delete something
    // that is not a record at all.
    if (payments.length) {
      MApp.Select.enable(document.getElementById('contractor-payment-list'), payments, {
        key: 'contractor-payments', noun: 'payment', plural: 'payments',
        method: 'deleteContractorPaymentsBulk',
        payload: rows => [rows.map(p => p.rowIdx)],
        onDone: () => MApp.ContractorDetail.open(MApp.ContractorDetail.name)
      });
    }
    if (rates && rates.length) {
      MApp.Select.enable(document.getElementById('contractor-rate-list'), rates, {
        key: 'contractor-rates', noun: 'rate', plural: 'rates',
        method: 'deleteContractorRatesBulk',
        payload: rows => [rows.map(r => ({
          contractorName: r.contractorName, processType: r.processType, size: r.size || ''
        }))],
        onDone: () => MApp.ContractorDetail.open(MApp.ContractorDetail.name)
      });
    }
    if (charges && charges.length) {
      MApp.Select.enable(document.getElementById('contractor-charge-list'), charges, {
        key: 'contractor-charges', noun: 'charge', plural: 'charges',
        method: 'deleteContractorServiceChargesBulk',
        payload: rows => [rows.map(c => ({
          contractorName: c.contractorName, serviceType: c.serviceType
        }))],
        onDone: () => MApp.ContractorDetail.open(MApp.ContractorDetail.name)
      });
    }
  },

  _bind(body) {
    body.querySelectorAll('[data-del-rate]').forEach(btn => {
      btn.addEventListener('click', () => this._remove(
        'deleteContractorRate',
        [this.name, btn.dataset.delRate, btn.dataset.size || ''],
        `the ${btn.dataset.delRate} rate`, 'Rate deleted.'
      ));
    });
    body.querySelectorAll('[data-del-charge]').forEach(btn => {
      btn.addEventListener('click', () => this._remove(
        'deleteContractorServiceCharge',
        [this.name, btn.dataset.delCharge],
        `the ${btn.dataset.delCharge} charge`, 'Charge deleted.'
      ));
    });
    body.querySelectorAll('[data-del-payment]').forEach(btn => {
      // The expected contractor and amount ride along: the server uses
      // them to refuse a delete whose row has changed underneath, which
      // matters most on a phone that may have been showing this list for
      // a while.
      btn.addEventListener('click', () => this._remove(
        'deleteContractorPayment',
        [btn.dataset.delPayment, this.name, MApp.Util.toNumber(btn.dataset.amount)],
        `this ${MApp.Util.formatCurrency(btn.dataset.amount)} payment`, 'Payment deleted.'
      ));
    });
  },

  async _remove(method, args, label, successMsg) {
    if (!MApp.Util.confirmDelete(label)) return;
    const res = await MApp.Util.mutateSimple(method, args, successMsg);
    if (res.success) this.open(this.name);
  },

  // Print, filling the same print.html container desktop fills -- one of
  // eight templates MApp.Print could reach and never populated. A
  // contractor asking for their account is a conversation that happens at
  // the gate, not at a desk.
  print() {
    if (!this.data || !this.data.ledger) {
      MApp.Toast.error('The ledger has not loaded, so there is nothing to print.');
      return;
    }
    const ledger = this.data.ledger;
    const contractor = (MApp.Directory.items || []).find(
      c => String(c.name || '').trim().toLowerCase() === String(this.name || '').trim().toLowerCase()
    ) || {};

    const setText = (id, value) => {
      const el = document.getElementById(id);
      if (el) el.textContent = value == null ? '' : String(value);
    };
    setText('print-contractor-name', MApp.Util.formatNameCase(this.name));
    setText('print-contractor-gstpan', contractor.gstPan || '-');
    setText('print-contractor-contact', contractor.contact || '-');
    setText('print-contractor-address', contractor.address || '-');
    setText('print-contractor-remarks', contractor.remarks || 'No remarks');
    setText('print-contractor-report-date', new Date().toLocaleDateString('en-GB'));
    setText('print-contractor-total-payable', MApp.Util.formatCurrency(ledger.totalPayable));
    setText('print-contractor-total-paid', MApp.Util.formatCurrency(ledger.totalPaid));
    setText('print-contractor-balance-due', MApp.Util.formatCurrency(ledger.balanceDue));

    // The printed statement is the statement ON SCREEN: same window, same
    // opening row, same period line, from the same builder desktop uses.
    // Printing the whole account from a filtered screen hands somebody a
    // document that does not match what they were looking at, and they
    // have no way to tell, because every row in it is real.
    const { from, to } = this.range;
    const period = document.getElementById('print-contractor-period');
    if (period) period.textContent = PrintTemplates.ledgerPeriodLine(from, to);

    const bodyEl = document.getElementById('print-contractor-ledger-body');
    if (bodyEl) {
      bodyEl.innerHTML = PrintTemplates.contractorLedgerBody(
        this._entriesInRange(), this._openingBalance(), from, to,
        MApp.Print.templateDeps());
    }

    return MApp.Print.chooseAction({
      containerId: 'print-contractor-ledger-container',
      filename: `Contractor_Ledger_${String(this.name || '').replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      title: `Statement — ${MApp.Util.formatNameCase(this.name || '')}`
      // No populate: the container is filled by the lines above, which
      // run every time this is opened.
    });
  }
};

// ================================================================
// ACCOUNT — your own name, email and password.
//
// Both RPCs existed on the server and neither was reachable from the
// phone: changing your own password on a mobile-first app was simply
// impossible. Two independent forms with their own save buttons, for the
// reason desktop's core.js gives for the same split -- a typo in the
// password fields must not block saving a corrected email.
// ================================================================
MApp.Account = {
  PROFILE_SPEC: {
    id: 'account-profile',
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'email', label: 'Email', type: 'email', required: true }
    ]
  },

  // `current` is deliberately NOT required. An account created by Google
  // sign-in has no password_hash at all (see profile_service.py), and
  // making them prove a password they never set would lock them out of
  // ever setting one. The server decides; the hint says so.
  PASSWORD_SPEC: {
    id: 'account-password',
    fields: [
      { key: 'current', label: 'Current Password', type: 'password',
        hint: 'Leave blank if you sign in with Google and have never set one.' },
      { key: 'next', label: 'New Password', type: 'password', required: true },
      { key: 'confirm', label: 'Confirm New Password', type: 'password', required: true,
        validate: (v, all) => (v !== all.next ? 'The two passwords do not match.' : null) }
    ]
  },

  open() {
    const me = window.MOBILE_CURRENT_USER || {};
    MApp.Form.render('account-profile-body', this.PROFILE_SPEC, {
      name: document.getElementById('more-account-name')?.textContent?.trim() || me.name || '',
      email: me.email || ''
    });
    MApp.Form.render('account-password-body', this.PASSWORD_SPEC, {});
    MApp.Sheet.open('sheet-account');
  },

  close() {
    MApp.Sheet.close('sheet-account');
  },

  async saveProfile() {
    const values = MApp.Form.read(this.PROFILE_SPEC);
    if (!MApp.Form.validate(this.PROFILE_SPEC, values)) return;

    const btn = document.getElementById('account-profile-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const res = await MApp.Util.mutateSimple('updateMyProfile', [values.name, values.email], 'Profile updated.');
    if (btn) { btn.disabled = false; btn.textContent = 'Save Profile'; }
    if (!res.success) return;

    // The More tab's card is rendered from Jinja at page load and never
    // re-fetched, so patch it rather than leaving the old name on screen
    // until the next reload -- the same reasoning core.js gives.
    const nameEl = document.getElementById('more-account-name');
    if (nameEl) nameEl.textContent = values.name;
    const emailEl = document.getElementById('more-account-email');
    if (emailEl) emailEl.textContent = values.email;
    if (window.MOBILE_CURRENT_USER) window.MOBILE_CURRENT_USER.email = values.email;
  },

  async savePassword() {
    const values = MApp.Form.read(this.PASSWORD_SPEC);
    if (!MApp.Form.validate(this.PASSWORD_SPEC, values)) return;

    const btn = document.getElementById('account-password-save-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Changing…'; }
    const res = await MApp.Util.mutateSimple(
      'changeMyPassword', [values.current, values.next, values.confirm], 'Password changed.'
    );
    if (btn) { btn.disabled = false; btn.textContent = 'Change Password'; }
    if (!res.success) return;

    // Never leave a typed password sitting in the DOM after it has been
    // accepted -- the sheet stays open for the profile form above it.
    MApp.Form.render('account-password-body', this.PASSWORD_SPEC, {});
  }
};

// ================================================================
// THEME — System / Light / Dark.
//
// The app followed prefers-color-scheme and nothing else, which is the
// right default and the wrong only option. A phone on a factory floor
// goes from a dark shed to full glare in the time it takes to walk
// there, and the OS setting is usually on a schedule that has nothing to
// do with where its owner is standing.
//
// The choice is applied by stamping data-theme on <html>; the palette
// lives in the stylesheet under both that attribute and the media query
// (see the note above the dark block). Stored per device, not per user:
// it describes the screen in someone's hand, not their account.
// ================================================================
MApp.Theme = {
  KEY: 'maharaja-erp-mobile-theme',
  MODES: ['system', 'light', 'dark'],
  LABELS: { system: 'System', light: 'Light', dark: 'Dark' },

  // The two OS chrome colours, matching the topbar in each palette.
  BAR: { light: '#14181c', dark: '#0c1014' },

  read() {
    let stored = null;
    try { stored = localStorage.getItem(this.KEY); } catch (e) { /* storage inaccessible */ }
    return this.MODES.indexOf(stored) > -1 ? stored : 'system';
  },

  // Called at boot before anything renders, and again on every change.
  // 'system' removes the attribute rather than writing a value, so the
  // media query is back in charge and a phone that changes theme at dusk
  // still follows along without the app being reopened.
  apply(mode) {
    const value = this.MODES.indexOf(mode) > -1 ? mode : 'system';
    const root = document.documentElement;
    if (value === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', value);
    this._syncBarColour(value);
    return value;
  },

  set(mode) {
    const value = this.apply(mode);
    try { localStorage.setItem(this.KEY, value); } catch (e) { /* storage inaccessible */ }
    this._paintPicker();
    return value;
  },

  init() {
    this.apply(this.read());
  },

  // The <meta name="theme-color"> pair in the template is keyed on
  // prefers-color-scheme, so an explicit choice that disagrees with the
  // OS would leave the status bar painted for the other palette. A single
  // unconditional meta wins over both, and is removed again when the
  // choice goes back to System.
  _syncBarColour(mode) {
    const id = 'mapp-theme-color-override';
    const existing = document.getElementById(id);
    if (mode === 'system') {
      if (existing) existing.remove();
      return;
    }
    const meta = existing || document.createElement('meta');
    meta.id = id;
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', this.BAR[mode]);
    if (!existing) document.head.appendChild(meta);
  },

  // Rendered into the More tab on every mount, so it always opens showing
  // what is actually in force.
  render() {
    this._paintPicker();
  },

  _paintPicker() {
    const current = this.read();
    document.querySelectorAll('[data-theme-mode]').forEach(btn => {
      btn.setAttribute('aria-selected', String(btn.dataset.themeMode === current));
    });
    const hint = document.getElementById('theme-hint');
    if (hint) {
      hint.textContent = current === 'system'
        ? 'Following the phone’s own light/dark setting.'
        : `Always ${this.LABELS[current].toLowerCase()}, whatever the phone is set to.`;
    }
  }
};

// ================================================================
// LIST DENSITY — Comfortable / Compact / Grid.
//
// One card per row at a comfortable size is the right default and, on a
// stock list of a thousand-odd item/size rows, a lot of scrolling. The
// two alternatives are not different screens, only different amounts of
// the same screen at once: nothing here changes what a card contains. A
// density control that also hid fields would be a different feature
// wearing this one's name, and the field you cannot see is always the
// one you needed.
//
// Stamped on <html> like the theme, for the same reason: every list
// follows at once and no render function has to know this exists.
// ================================================================
MApp.Density = {
  KEY: 'maharaja-erp-mobile-density',
  MODES: ['comfortable', 'compact', 'grid'],
  LABELS: {
    comfortable: 'Comfortable',
    compact: 'Compact',
    grid: 'Grid'
  },
  BLURB: {
    comfortable: 'One card per row, full size.',
    compact: 'Same cards, tighter — about a third more rows per screen.',
    grid: 'Side by side where the screen is wide enough for it.'
  },

  read() {
    let stored = null;
    try { stored = localStorage.getItem(this.KEY); } catch (e) { /* storage inaccessible */ }
    return this.MODES.indexOf(stored) > -1 ? stored : 'comfortable';
  },

  // Comfortable removes the attribute rather than writing a value, so the
  // default costs no selector matching and the stylesheet reads as
  // "cards, plus two overrides" rather than three equal branches.
  apply(mode) {
    const value = this.MODES.indexOf(mode) > -1 ? mode : 'comfortable';
    const root = document.documentElement;
    if (value === 'comfortable') root.removeAttribute('data-density');
    else root.setAttribute('data-density', value);
    return value;
  },

  set(mode) {
    const value = this.apply(mode);
    try { localStorage.setItem(this.KEY, value); } catch (e) { /* storage inaccessible */ }
    this.paintButton();
    return value;
  },

  init() {
    this.apply(this.read());
    this.paintButton();
  },

  // In the top bar rather than buried in More: this is a per-list reading
  // preference, and the moment someone wants it is while they are looking
  // at the list that is too long.
  async choose() {
    const current = this.read();
    const picked = await MApp.Picker.open({
      title: 'List layout',
      items: this.MODES.map(m => ({
        value: m, label: this.LABELS[m], sublabel: this.BLURB[m]
      })),
      selectedValue: current
    });
    if (!picked) return;
    this.set(picked.value);
    MApp.Haptics.light();
  },

  paintButton() {
    const btn = document.getElementById('mapp-density-btn');
    if (!btn) return;
    const mode = this.read();
    btn.setAttribute('aria-label', `List layout: ${this.LABELS[mode]}`);
    // Three glyphs, one per mode, so the control shows the state it is in
    // instead of a generic icon that means "settings are somewhere".
    const icons = {
      comfortable: '<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/>',
      compact: '<rect x="3" y="4" width="18" height="3.4" rx="1"/><rect x="3" y="10.3" width="18" height="3.4" rx="1"/><rect x="3" y="16.6" width="18" height="3.4" rx="1"/>',
      grid: '<rect x="3" y="4" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="4" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="12.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="12.5" width="7.5" height="7.5" rx="1.5"/>'
    };
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">${icons[mode]}</svg>`;
  }
};

// ================================================================
// MORE-TAB SECTIONS — which ones are open.
//
// Twelve sections and about forty destinations. As a flat scroll that
// meant hunting, so each section is a <details> and the tab opens as an
// index. The disclosure itself is the browser's; this only remembers.
//
// Remembering matters more than it sounds: the More tab is re-cloned
// from its template on every visit, so without this every section would
// snap shut the moment you came back from the screen you just opened.
// ================================================================
MApp.MoreGroups = {
  KEY: 'maharaja-erp-mobile-more-groups',

  // Only sections the user has opened are stored. An absent key means
  // "never touched", which is what lets the markup's own `open`
  // attribute decide the default -- Account is open because signing out
  // should not be behind a disclosure.
  read() {
    try {
      const raw = localStorage.getItem(this.KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {}; // storage inaccessible, or someone else's data in the key
    }
  },

  write(state) {
    try { localStorage.setItem(this.KEY, JSON.stringify(state)); } catch (e) { /* storage inaccessible */ }
  },

  // Called from MApp.More.mount(), after the template has been cloned in.
  mount() {
    const state = this.read();
    document.querySelectorAll('.mapp-group[data-group]').forEach(el => {
      const key = el.dataset.group;
      if (Object.prototype.hasOwnProperty.call(state, key)) el.open = !!state[key];
      el.addEventListener('toggle', () => this._remember(key, el.open));
    });
  },

  _remember(key, open) {
    const state = this.read();
    state[key] = !!open;
    this.write(state);
  },

  // Every section at once, for when the index itself is what you want --
  // or when you want the old flat scroll back.
  setAll(open) {
    const state = this.read();
    document.querySelectorAll('.mapp-group[data-group]').forEach(el => {
      el.open = open;
      state[el.dataset.group] = open;
    });
    this.write(state);
  }
};

// ================================================================
// SHORTCUTS — the modules you actually use, one tap from Home.
//
// Five tabs hold Home, Stock, Production and Dispatch. Everything else --
// twenty destinations, including the bill and PO ledgers, the whole
// directory and both master screens -- lives behind More, which means
// More, then open the right disclosure group, then find the row. Three
// taps and a scan, every time, for a screen someone may open forty times a
// day. The tab bar cannot grow: five is already the limit at which targets
// stay thumb-sized on a 360px phone.
//
// So the app learns instead. Every launch is counted here, and Home shows
// the few that are actually used, most-used first. Nothing to configure,
// and it reflects THIS operator: a storeman converges on Bill Ledger and
// Items lookup, a supervisor on Processes and Product Recipes, and neither
// has to tell the app so.
//
// Counting lives in go() rather than in each module's own open(), so a
// destination is recorded when it is chosen -- not when some other screen
// happens to open the same sheet on its way somewhere else.
// ================================================================
MApp.Shortcuts = {
  KEY: 'maharaja-erp-mobile-module-use',
  MAX: 6,

  // Catalogue order is the tie-break, so a fresh install shows a sensible
  // row rather than an arbitrary one: the four most commonly wanted first.
  //
  // `needs` is what MApp.Access checks. It names the same tab that guards the
  // module's RPCs on the server (roles_service.TAB_BY_SERVICE_MODULE); an
  // entry without it belongs to the device, not to a role.
  DESTINATIONS: [
    { key: 'billLedger', label: 'Bills', needs: 'billLedger', open: () => MApp.Bill.openLedgerSheet() },
    { key: 'poLedger', label: 'POs', needs: 'poLedger', open: () => MApp.PO.openLedgerSheet() },
    { key: 'itemsLookup', label: 'Items', needs: 'itemMaster', open: () => MApp.Items.openLookupSheet() },
    // Admin and Super Admin only, as getItemRates is on the server.
    { key: 'rates', label: 'Rates', needs: 'admin', open: () => MApp.Rates.open() },
    { key: 'pool', label: 'Pool', needs: 'stockTab', open: () => MApp.Pool.open() },
    { key: 'inspection', label: 'Inspection', needs: 'inspectionTab', open: () => MApp.Inspection.open() },
    { key: 'vendors', label: 'Vendors', needs: 'vendorMaster', open: () => MApp.Directory.open('vendor') },
    { key: 'clients', label: 'Clients', needs: 'clientsTab', open: () => MApp.Directory.open('client') },
    { key: 'contractors', label: 'Contractors', needs: 'contractorsTab', open: () => MApp.Directory.open('contractor') },
    { key: 'dispatchPlan', label: 'Dispatch plan', needs: 'dispatchTab', open: () => MApp.DispatchPlan.open() },
    { key: 'clientOrders', label: 'PI / Estimates', needs: 'clientsTab', open: () => MApp.ClientOrders.open() },
    { key: 'issued', label: 'Issued Stock', needs: 'productionTab', open: () => MApp.Issue.open() },
    { key: 'wastage', label: 'Wastage', needs: 'returnLedger', open: () => MApp.Wastage.open() },
    { key: 'processes', label: 'Processes', needs: 'productsTab', open: () => MApp.Process.open() },
    { key: 'recipes', label: 'Recipes', needs: 'productsTab', open: () => MApp.BOM.open() },
    { key: 'stockGroups', label: 'Stock Groups', needs: 'stockTab', open: () => MApp.StockGroups.open() },
    { key: 'colors', label: 'Colours', needs: MASTER_DATA_NEEDS, open: () => MApp.Master.open('color') },
    { key: 'models', label: 'Models', needs: MASTER_DATA_NEEDS, open: () => MApp.Master.open('model') },
    { key: 'processTypes', label: 'Process Types', needs: MASTER_DATA_NEEDS, open: () => MApp.Master.open('processType') },
    { key: 'units', label: 'Units', needs: MASTER_DATA_NEEDS, open: () => MApp.Master.open('unit') },
    { key: 'syncIssues', label: 'Sync Issues', open: () => MApp.SyncIssues.open() },
    { key: 'status', label: 'System Status', needs: 'full', open: () => MApp.Status.open() }
  ],

  destination(key) {
    return this.DESTINATIONS.find(d => d.key === key) || null;
  },

  // The ones this account can open. Everything that lists modules reads this.
  available() {
    return this.DESTINATIONS.filter(d => MApp.Access.allows(d.needs));
  },

  counts() {
    try {
      const raw = JSON.parse(localStorage.getItem(this.KEY) || 'null');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) {
      return {}; // storage inaccessible, or someone else's data in the key
    }
  },

  // Most-used first, catalogue order breaking ties. Unused destinations
  // still appear (count 0) so a fresh install has a full row rather than an
  // empty promise -- and the order starts moving from the first launch.
  top(limit) {
    const counts = this.counts();
    const ranked = this.available().map((d, i) => ({ d, i, n: counts[d.key] || 0 }));
    ranked.sort((a, b) => (b.n - a.n) || (a.i - b.i));
    return ranked.slice(0, limit == null ? this.MAX : limit).map(r => r.d);
  },

  go(key) {
    const dest = this.destination(key);
    if (!dest || !MApp.Access.allows(dest.needs)) return;
    const counts = this.counts();
    counts[key] = (counts[key] || 0) + 1;
    try { localStorage.setItem(this.KEY, JSON.stringify(counts)); } catch (e) { /* storage inaccessible */ }
    // Re-rank while the operator is still on Home to see it happen; the row
    // is gone from view by the time the sheet is up either way.
    this.render();
    dest.open();
  },

  render() {
    const el = document.getElementById('home-shortcuts');
    if (!el) return;
    // Sync Issues is on every device, so it alone is not a reason for a
    // limited account to have a "Go to" row. It stays one tap away in More.
    const shown = this.top().filter(d => d.needs || !MApp.Access.isLimited());
    el.innerHTML = shown.map(d => `
      <button type="button" class="mb-quick-action mapp-shortcut"
              onclick="MApp.Shortcuts.go('${d.key}')">
        <span>${MApp.Util.escapeHtml(d.label)}</span>
      </button>`).join('');
    const section = document.getElementById('home-goto');
    if (section) section.hidden = shown.length === 0;
  }
};

// ================================================================
// SIDE DRAWER — every module, grouped by the job it belongs to.
//
// The tab bar holds five screens and cannot hold more: five is the limit
// at which targets stay thumb-sized at 360px. Everything else lived behind
// More, then a disclosure, then a row. The drawer is the other half of the
// answer to that -- one tap from any screen, everything in it, grouped by
// the job rather than by which module happens to own the record.
//
// Groups are <details>, the same disclosure the More tab uses, so the
// keyboard handling and the aria-expanded semantics are the platform's and
// the sections still work if this script never runs. Which ones are open
// is remembered, because a drawer that forgets is a drawer you re-open
// three times.
//
// Every entry resolves through MApp.Shortcuts, so the drawer and the
// learned "Go to" row cannot list different things, and opening a module
// from here counts towards that ranking like any other launch.
// ================================================================
MApp.Drawer = {
  KEY: 'maharaja-erp-mobile-drawer-groups',

  // Screens (a tab) and modules (a sheet) sit side by side deliberately:
  // which one a destination happens to be is an implementation detail of
  // this app, not something an operator looking for "Wastage" should have
  // to know.
  GROUPS: [
    { key: 'production', label: 'Production', open: true, items: [
      { tab: 'production', label: 'Production lots' },
      { dest: 'inspection' },
      { dest: 'issued' }, { dest: 'wastage' },
      { dest: 'processes' }, { dest: 'recipes' }
    ] },
    { key: 'stock', label: 'Stock', open: true, items: [
      { tab: 'stock', label: 'Stock' },
      { dest: 'pool' }, { dest: 'itemsLookup' }, { dest: 'stockGroups' }
    ] },
    { key: 'purchase', label: 'Purchase', items: [
      { dest: 'poLedger' }, { dest: 'billLedger' }, { dest: 'rates' },
      // The returns LIST lives inline on the More tab rather than in a
      // sheet of its own, so this navigates there and opens that section
      // instead of pretending a sheet exists.
      { group: 'returns', label: 'Return Goods' }
    ] },
    { key: 'sales', label: 'Sales & Dispatch', items: [
      { tab: 'dispatch', label: 'Dispatch' },
      { dest: 'dispatchPlan' }, { dest: 'clientOrders' }
    ] },
    { key: 'directory', label: 'Directory', items: [
      { dest: 'vendors' }, { dest: 'clients' }, { dest: 'contractors' }
    ] },
    { key: 'masters', label: 'Masters', items: [
      { dest: 'colors' }, { dest: 'models' },
      { dest: 'processTypes' }, { dest: 'units' }
    ] },
    { key: 'system', label: 'System', items: [
      { dest: 'syncIssues' }, { dest: 'status' },
      { tab: 'more', label: 'More & settings' }
    ] }
  ],

  _open: false,

  readGroups() {
    try {
      const raw = JSON.parse(localStorage.getItem(this.KEY) || 'null');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) {
      return {};
    }
  },

  rememberGroup(key, open) {
    const state = this.readGroups();
    state[key] = !!open;
    try { localStorage.setItem(this.KEY, JSON.stringify(state)); } catch (e) { /* storage inaccessible */ }
  },

  // The label comes from the Shortcuts catalogue unless an item overrides
  // it, so renaming a module is done in one place.
  _label(item) {
    if (item.label) return item.label;
    const dest = item.dest && MApp.Shortcuts.destination(item.dest);
    return dest ? dest.label : '';
  },

  // Whether this account can open the entry. Returns is the one section of
  // the More tab listed here, so it names its own need.
  _reachable(item) {
    if (item.tab) return MApp.Shell.allowed(item.tab);
    if (item.group === 'returns') return MApp.Access.allows('returnLedger');
    const dest = item.dest && MApp.Shortcuts.destination(item.dest);
    return !dest || MApp.Access.allows(dest.needs);
  },

  render() {
    const body = document.getElementById('mapp-drawer-body');
    if (!body) return;
    const stored = this.readGroups();
    const esc = MApp.Util.escapeHtml;

    body.innerHTML = this.GROUPS.map(g => {
      const items = g.items.filter(item => this._reachable(item));
      if (items.length === 0) return '';
      const isOpen = Object.prototype.hasOwnProperty.call(stored, g.key)
        ? stored[g.key]
        : !!g.open;
      const rows = items.map(item => {
        const label = this._label(item);
        if (!label) return '';
        const action = item.tab
          ? `MApp.Drawer.goTab('${item.tab}')`
          : item.group
            ? `MApp.Drawer.goGroup('${item.group}')`
            : `MApp.Drawer.goModule('${item.dest}')`;
        return `
          <button type="button" class="mapp-drawer-item" onclick="${action}">
            ${esc(label)}
          </button>`;
      }).join('');

      return `
        <details class="mapp-group" data-drawer-group="${g.key}"${isOpen ? ' open' : ''}>
          <summary class="mapp-group-summary">
            <span class="mapp-section-label">${esc(g.label)}</span>
            <svg class="mapp-group-chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
          </summary>
          ${rows}
        </details>`;
    }).join('');

    body.querySelectorAll('.mapp-group[data-drawer-group]').forEach(el => {
      el.addEventListener('toggle', () => this.rememberGroup(el.dataset.drawerGroup, el.open));
    });
  },

  toggle() { this._open ? this.close() : this.open(); },

  open() {
    const drawer = document.getElementById('mapp-drawer');
    const backdrop = document.getElementById('mapp-drawer-backdrop');
    if (!drawer) return;
    this.render();
    drawer.hidden = false;
    if (backdrop) backdrop.hidden = false;
    // Next frame, so the transition has a from-state to animate out of.
    requestAnimationFrame(() => drawer.classList.add('open'));
    this._open = true;
    const btn = document.getElementById('mapp-menu-btn');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    this._onKey = e => { if (e.key === 'Escape') this.close(); };
    document.addEventListener('keydown', this._onKey);
  },

  close() {
    const drawer = document.getElementById('mapp-drawer');
    const backdrop = document.getElementById('mapp-drawer-backdrop');
    this._open = false;
    if (drawer) {
      drawer.classList.remove('open');
      drawer.hidden = true;
    }
    if (backdrop) backdrop.hidden = true;
    const btn = document.getElementById('mapp-menu-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (this._onKey) {
      document.removeEventListener('keydown', this._onKey);
      this._onKey = null;
    }
  },

  goTab(tab) {
    this.close();
    MApp.Shell.showTab(tab);
  },

  // Counts the launch as well as opening it -- see MApp.Shortcuts.
  goModule(key) {
    this.close();
    MApp.Shortcuts.go(key);
  },

  // For a destination whose screen is a section of the More tab rather
  // than a sheet of its own.
  goGroup(groupKey) {
    this.close();
    MApp.Shell.showTab('more');
    MApp.More.openGroup(groupKey);
  }
};

// ================================================================
// BOTTOM TABS — which five, decided by the person using them.
//
// The bar held a fixed Home/Stock/Production/Dispatch/More. That is the
// right default and the wrong fixed answer: a storeman lives in Bills and
// Items and visits Production never, a supervisor the reverse. Five slots
// under the thumb are the most valuable real estate in the app, and until
// now nobody could spend them.
//
// Home is pinned. It is where the hash resolves by default, what the app
// opens on, and the screen every other one is reached from -- a tab bar
// without it is a shell you can get lost in. Everything else is a choice,
// including More, because the drawer now reaches every module and settings
// with it.
// ================================================================
MApp.TabBar = {
  KEY: 'maharaja-erp-mobile-tabs',
  FIXED: 'home',
  MIN: 2,
  MAX: 5,
  DEFAULTS: ['home', 'stock', 'production', 'dispatch', 'more'],

  // A screen is a tab template; a module is a sheet. Both can hold a slot.
  SCREENS: [
    { key: 'home', label: 'Home' },
    { key: 'stock', label: 'Stock' },
    { key: 'production', label: 'Production' },
    { key: 'dispatch', label: 'Dispatch' },
    { key: 'more', label: 'More' }
  ],

  choices() {
    return this.SCREENS
      .filter(s => MApp.Shell.allowed(s.key))
      .map(s => ({ key: s.key, label: s.label, kind: 'screen' }))
      .concat(MApp.Shortcuts.available().map(d => ({
        key: d.key, label: d.label, kind: 'module'
      })));
  },

  choice(key) {
    return this.choices().find(c => c.key === key) || null;
  },

  // The usual five, or for a custom role: Home, its own screens, its modules
  // up to the slots there are, and More, which holds the sign-out.
  defaults() {
    if (!MApp.Access.isLimited()) return this.DEFAULTS.slice();
    const screens = this.DEFAULTS.filter(k => k !== 'more' && MApp.Shell.allowed(k));
    const modules = MApp.Shortcuts.top(this.MAX)
      .filter(d => d.needs)
      .map(d => d.key);
    return screens.concat(modules).slice(0, this.MAX - 1).concat('more');
  },

  read() {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(this.KEY) || 'null'); } catch (e) { stored = null; }
    if (!Array.isArray(stored)) return this.defaults();
    // Filtered through the catalogue so a key from an older build, or a page
    // this account no longer has, cannot leave a dead slot, and re-pinned so
    // Home cannot be lost by editing storage by hand.
    const keys = stored.filter(k => this.choice(k));
    const withHome = keys.indexOf(this.FIXED) === -1
      ? [this.FIXED].concat(keys)
      : keys;
    // A shared phone remembers the last person's tabs. If next to none of
    // them are this account's, start it from its own rather than a bare bar.
    if (withHome.length < this.MIN) return this.defaults();
    return withHome.slice(0, this.MAX);
  },

  write(keys) {
    try { localStorage.setItem(this.KEY, JSON.stringify(keys)); } catch (e) { /* storage inaccessible */ }
  },

  visible() { return this.read(); },

  render() {
    const bar = document.querySelector('.mapp-tabbar');
    if (!bar) return;
    const keys = this.visible();
    const esc = MApp.Util.escapeHtml;

    const indicator = '<div class="mapp-tab-indicator" id="mapp-tab-indicator" aria-hidden="true"></div>';
    bar.innerHTML = indicator + keys.map(key => {
      const c = this.choice(key);
      if (!c) return '';
      const onclick = c.kind === 'screen'
        ? `MApp.Shell.showTab('${key}')`
        : `MApp.Shortcuts.go('${key}')`;
      // A module tab is not a screen, so it is never the selected one --
      // role=tab with aria-selected would be a lie about a button that
      // opens a sheet over whatever is showing.
      const role = c.kind === 'screen' ? ' role="tab" aria-selected="false"' : '';
      return `
        <button type="button" class="mapp-tab" id="mapp-tab-${key}"${role} onclick="${onclick}">
          ${this._icon(key)}
          <span>${esc(c.label)}</span>
        </button>`;
    }).join('');

    // The indicator spans one slot, so its width has to follow the count.
    const el = document.getElementById('mapp-tab-indicator');
    if (el) el.style.width = `${100 / Math.max(keys.length, 1)}%`;
    if (MApp.Shell.current) MApp.Shell.paintTabs(MApp.Shell.current);
  },

  ICONS: {
    home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V10"/>',
    stock: '<path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
    production: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l6-3.5-6-3.5z"/>',
    dispatch: '<rect x="1" y="7" width="14" height="10" rx="1"/><path d="M15 10h4l3 3v4h-7z"/><circle cx="6" cy="19" r="1.6"/><circle cx="17.5" cy="19" r="1.6"/>',
    more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>'
  },

  _icon(key) {
    // Modules have no icon of their own; a neutral one keeps the tab the
    // same height and shape as its neighbours rather than reflowing the bar.
    const path = this.ICONS[key] || '<rect x="4" y="4" width="16" height="16" rx="2"/>';
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
  },

  // ── Customise sheet ─────────────────────────────────────────────────
  open() {
    this.draft = this.visible().slice();
    this.renderChoices();
    MApp.Sheet.open('sheet-tabbar');
  },

  close() { MApp.Sheet.close('sheet-tabbar'); },

  renderChoices() {
    const body = document.getElementById('tabbar-choices');
    if (!body) return;
    const esc = MApp.Util.escapeHtml;
    const chosen = new Set(this.draft);

    body.innerHTML = this.choices().map(c => {
      const on = chosen.has(c.key);
      const pinned = c.key === this.FIXED;
      return `
        <label class="mb-card mb-card-row" style="cursor:${pinned ? 'default' : 'pointer'};">
          <span>
            <span class="mb-card-title">${esc(c.label)}</span>
            <span class="mb-card-sub">${c.kind === 'screen' ? 'Screen' : 'Module'}${pinned ? ' · always shown' : ''}</span>
          </span>
          <input type="checkbox" ${on ? 'checked' : ''} ${pinned ? 'disabled' : ''}
                 data-tab-choice="${c.key}" onchange="MApp.TabBar.toggle('${c.key}')">
        </label>`;
    }).join('');

    const note = document.getElementById('tabbar-note');
    if (note) {
      note.textContent = `${this.draft.length} of ${this.MAX} slots used.`;
    }
  },

  toggle(key) {
    if (key === this.FIXED) return;
    const at = this.draft.indexOf(key);
    if (at > -1) {
      if (this.draft.length <= this.MIN) {
        MApp.Toast.error(`Keep at least ${this.MIN} tabs.`);
        this.renderChoices();
        return;
      }
      this.draft.splice(at, 1);
    } else {
      if (this.draft.length >= this.MAX) {
        MApp.Toast.error(`Five tabs is the most that fit. Remove one first.`);
        this.renderChoices();
        return;
      }
      this.draft.push(key);
    }
    this.renderChoices();
  },

  save() {
    this.write(this.draft.slice());
    this.render();
    this.close();
    MApp.Toast.success('Tabs updated.');
  },

  reset() {
    this.draft = this.defaults();
    this.renderChoices();
  }
};

// ================================================================
// ONLY ON DESKTOP — the handoff screen.
//
// mobile_parity.test.js holds two maps. BACKLOG is empty: every method
// that was going to be ported has been. DESKTOP_ONLY is the other half of
// the same commitment -- capabilities kept on desktop deliberately,
// because a bulk import or a several-hundred-row reconciliation is worse
// on a phone, not better. That map has always required each entry to name
// "the MApp screen that must exist for it", and the test checked the
// label was non-empty. It never checked the screen was built, and it was
// not: a phone user who went looking for one of these met nothing at all.
// Silence is the degradation the map was written to prevent.
//
// This is that screen. CAPABILITIES is read straight back by the parity
// test, so a method declared desktop-only with no entry here fails the
// build -- the map and the handoff cannot drift apart.
//
// Each entry links to /erp with the desktop tab's own hash (core.js's
// Navigation.tabFromHash resolves it on load), so the handoff lands on
// the screen rather than on the dashboard.
// ================================================================
MApp.Handoff = {
  // parity:handoff-catalogue:start
  //
  // These markers are load-bearing for mobile_parity.test.js, which does
  // two opposite things with this block. It reads the method names here to
  // prove every desktop-only capability has a handoff. And it CUTS the
  // block out of mobile.js before its reachability scan -- that scan means
  // "the method name appears as a quoted string", so naming them here
  // would otherwise read as "MApp calls these now" and trip the ratchet
  // into declaring all eighteen entries stale. Naming a capability is not
  // implementing it. Keep both markers exactly as they are.
  CAPABILITIES: [
    {
      title: 'Audit report',
      body: 'Checks every ledger and lists what went wrong and where, most important first, to review and hand to Claude Code.',
      where: 'Dashboard → Audit (admin)',
      tab: '',
      why: 'A long, ranked list read side by side with the ledgers it points to, and copied out to a computer.',
      methods: ['runAudit', 'getAuditStatus', 'getAuditReport', 'setAuditFindingStatus', 'getAuditBrief']
    },
    {
      title: 'Items identity review',
      body: 'Items whose name or size drifted apart from the copy held elsewhere, reconciled one decision at a time.',
      where: 'Items Master → Sync Review',
      tab: 'itemMaster',
      why: 'A row-by-row judgement over a long list. On a phone you would lose your place.',
      methods: ['getItemIdentityDriftReport', 'fixItemIdentityDriftReference']
    },
    {
      title: 'Merge duplicate items',
      body: 'Fold two records for the same physical item into one, keeping the ledger history of both.',
      where: 'Items Master → Sync Review',
      tab: 'itemMaster',
      why: 'Irreversible, and it rewrites history on every document the item appears in.',
      methods: ['mergeItemEdit', 'mergeSelectedItems']
    },
    {
      title: 'Orphaned items cleanup',
      body: 'Items nothing references any more: keep them deliberately, or let the scheduled cleanup remove them.',
      where: 'Items Master → Sync Review',
      tab: 'itemMaster',
      why: 'A bulk decision over rows that need comparing side by side.',
      methods: ['keepOrphanItem', 'keepOrphanItemsBulk', 'runScheduledItemCleanup']
    },
    {
      title: 'Import items from Stock',
      body: 'Create Items Master records for everything the Stock sheet names but the master does not.',
      where: 'Items Master',
      tab: 'itemMaster',
      why: 'A bulk import — hundreds of rows in one action, reviewed before it commits.',
      methods: ['importItemsFromStock']
    },
    {
      title: 'Import stock data',
      body: 'Load opening stock in bulk from a prepared sheet.',
      where: 'Stock',
      tab: 'stockTab',
      why: 'A bulk import, with a review of what it would change before it commits.',
      methods: ['importStockData']
    },
    {
      title: 'Extract colours from Items Master',
      body: 'Read colour names out of existing item names and seed the Colour Master from them.',
      where: 'Stock → Colour Master',
      tab: 'stockTab',
      why: 'A one-off data-hygiene sweep across the whole master.',
      methods: ['extractColorsFromItemMaster']
    },
    {
      title: 'Recipe component drift',
      body: 'Where a process recipe and the BOM that uses it have fallen out of step.',
      where: 'Products & Processes',
      tab: 'productsTab',
      why: 'A comparison of two lists, which needs both on screen at once.',
      methods: ['getBomProcessComponentsDrift']
    },
    {
      title: 'Refresh components from Items Master',
      body: 'Pull renamed or re-sized items through into every process recipe and production lot that names them.',
      where: 'Products & Processes, and Production',
      tab: 'productsTab',
      why: 'A sweep across every recipe and lot at once.',
      methods: [
        'refreshProcessComponentsFromItemsMaster',
        'refreshProductionComponentsFromItemsMaster'
      ]
    },
    {
      title: 'Import process types',
      body: 'Derive the Process Type list from the process names already recorded.',
      where: 'Products & Processes',
      tab: 'productsTab',
      why: 'A one-off setup sweep, run once and then not again.',
      methods: ['importProcessTypesFromProcessNames']
    },
    {
      title: 'Sync vendors from PO history',
      body: 'Create vendor records for every name that appears on a purchase order but not in the master.',
      where: 'Vendors',
      tab: 'vendorMaster',
      why: 'A bulk backfill over the whole PO history.',
      methods: ['syncVendorsFromPOHistory']
    },
    {
      title: 'Company logo',
      body: 'The logo that heads every printed document — upload a new one, or remove it.',
      where: 'Top bar, beside the company name',
      tab: '',
      why: 'Needs a file picker and a look at the result on a full-size print preview.',
      methods: ['saveLogo', 'clearLogo']
    },
    {
      // Not a handoff: there is nothing on desktop worth going to. Listed
      // because the difference is visible -- desktop shows a "next ID"
      // and this app shows none -- and an unexplained difference reads as
      // a missing feature.
      title: 'Next recipe ID preview',
      body: 'Desktop shows the ID a new recipe will get. It is wrong: opening that form consumes a sequence value, so the recipe saves under the next one and the number shown is never the number assigned. This app shows no ID rather than one that lies — the real ID appears once the recipe is saved.',
      where: '',
      tab: '',
      why: '',
      methods: ['getNextProductId']
    }
  ],
  // parity:handoff-catalogue:end

  open() {
    this.render();
    MApp.Sheet.open('sheet-desktop-only');
  },

  close() { MApp.Sheet.close('sheet-desktop-only'); },

  render() {
    const el = document.getElementById('desktop-only-list');
    if (!el) return;
    const esc = MApp.Util.escapeHtml;

    el.innerHTML = this.CAPABILITIES.map(c => {
      // target="_top" for the same reason more-desktop-link uses it: an
      // installed PWA runs in its own window, and the desktop UI is not a
      // thing to render inside the app shell.
      const action = c.tab === '' && !c.where
        ? ''
        : `<a class="mb-btn-text" style="padding:0;min-height:auto;display:inline-block;margin-top:var(--mb-sp-2);"
              href="/erp${c.tab ? '#' + c.tab : ''}" target="_top">Open on desktop →</a>`;
      return `
      <div class="mb-card">
        <div class="mb-card-title">${esc(c.title)}</div>
        <div class="mb-card-sub mb-mt-2">${esc(c.body)}</div>
        ${c.where ? `<div class="mb-card-sub mb-mt-2"><strong>${esc(c.where)}</strong></div>` : ''}
        ${c.why ? `<div class="mb-field-hint">${esc(c.why)}</div>` : ''}
        ${action}
      </div>`;
    }).join('');
  }
};

// ================================================================
// MORE — links out to Returns/Items lookup/desktop UI + About row
// ================================================================
MApp.More = {
  mount() {
    MApp.MoreGroups.mount();
    MApp.Theme.render();
    this._wireDesktopLink();
    this.loadAbout();
    if (MApp.Access.allows('returnLedger')) MApp.Returns.mount();
    MApp.SyncIssues.updateSummary();
  },

  // Open one More-tab section and bring it into view.
  //
  // For destinations whose screen is a section of this tab rather than a
  // sheet of its own -- Returns is the one -- so the drawer can send
  // somebody to the returns list without that list first having to become
  // a sheet. Deferred a frame because the caller has usually just asked
  // Shell to swap the template in, and the section does not exist until
  // that has happened.
  openGroup(key) {
    requestAnimationFrame(() => {
      const el = document.querySelector(`.mapp-group[data-group="${key}"]`);
      if (!el) return;
      el.open = true;
      MApp.MoreGroups._remember(key, true);
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    });
  },

  // Adaptation from source: Mobile_Index.html's own doGet() served both
  // shells from the SAME path, differentiated only by a `ui=mobile` query
  // param -- so source strips that param and reuses window.location.pathname
  // to link back to the desktop shell. This Flask app instead routes them
  // as two distinct paths (/erp vs /erp/mobile -- see app/erp/pages.py),
  // so window.location.pathname here would just point back at /erp/mobile
  // itself. Links directly to /erp instead.
  _wireDesktopLink() {
    const link = document.getElementById('more-desktop-link');
    if (!link) return;
    link.href = '/erp';
  },

  async loadAbout() {
    // The page already carries both values. Only the figures' own payload
    // is worth reusing, and an account without figures never fetches it.
    if (!MApp.Access.seesFigures()) {
      const user = window.MOBILE_CURRENT_USER || {};
      this._renderAbout({ appVersion: user.appVersion, userEmail: user.email });
      return;
    }
    if (MApp.State.lastDashboard) {
      this._renderAbout(MApp.State.lastDashboard);
      return;
    }
    try {
      const res = await MApp.Api.call('getMobileDashboard');
      if (res && res.success) {
        MApp.State.lastDashboard = res.data;
        this._renderAbout(res.data);
      }
    } catch (err) {
      // Non-critical — the About row just keeps its default text.
    }
  },

  _renderAbout(data) {
    const el = document.getElementById('more-about-line');
    if (!el) return;
    const version = data.appVersion || '1.0.0';
    const email = data.userEmail || 'unknown user';
    // .textContent (not innerHTML) — no HTML-escaping needed or wanted here.
    el.textContent = `Maharaja Bikes ERP — Mobile v${version} — Signed in as ${email}`;
  }
};

// ================================================================
// BOOT
// ================================================================
document.addEventListener('DOMContentLoaded', () => {
  // Idempotent with the inline snippet in mobile.html's <head>, which is
  // what actually prevents the flash. This one also fixes up the
  // theme-color meta, which needs a <head> that exists.
  MApp.Theme.init();
  MApp.Density.init();
  MApp.PullToRefresh.init();
  MApp.Access.apply(document.body);
  // Before Shell.init: it paints the active tab, and the buttons it paints
  // have to exist. The static bar in mobile.html is the no-JS fallback and
  // the default set; this replaces it with whatever was chosen.
  MApp.TabBar.render();
  MApp.Shell.init();

  // Fire-and-forget: the logo is only needed by the time something is
  // printed, and a failure here must never delay or block the shell.
  MApp.Print.loadLogo();

  // Back on the lot whose photo was being taken when Android closed the
  // app for the camera (MApp.Inspection.resumeAfterCamera).
  MApp.Inspection.resumeAfterCamera().catch(() => {});

  // Register the mobile shell's own service worker (Phase 5: PWA
  // installability). Scoped to /erp/mobile/sw.js, not /static/erp/
  // mobile-sw.js, so its default scope naturally covers /erp/mobile/*
  // -- see app/erp/pages.py's mobile_service_worker route for why.
  // Registration failures are non-fatal -- the app works identically
  // without it, just without install/offline-shell support.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/erp/mobile/sw.js', { scope: '/erp/mobile' })
      .then(reg => MApp.Update.watch(reg))
      .catch(err => console.warn('[PWA] Mobile service worker registration failed:', err));
    MApp.Update.initReloadOnActivate();
  }

  // Phase 6 Round 3 -- replay any outbox entries queued in a previous
  // session (app was closed/reloaded while offline), and again whenever
  // the browser regains connectivity.
  MApp.Outbox.flush();
  window.addEventListener('online', () => MApp.Outbox.flush());

  // Phase 6 Item 4 -- arms Background Sync so the outbox can also replay
  // while the app isn't open at all. Independent of whether the
  // register() call above resolved this load (navigator.serviceWorker.ready
  // covers both cases); purely additive on top of the flush() calls above.
  MApp.Outbox.initBackgroundSync();
});
