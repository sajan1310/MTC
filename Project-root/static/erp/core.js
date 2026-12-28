'use strict';
// core.js -- App shell, ported from Apps_Script/Script_Core.html's shared
// pieces (Api/escapeHtml/formatCurrency live in api.js, loaded first).
// Classic scripts share one top-level scope, so `App` is declared here and
// each future module's own <module>.js just extends it (`App.PO = {...}`,
// etc.) -- same load-order contract source used (Script_Core MUST load
// before any Script_<Module>.html).
//
// App.State is a minimal scaffold this round -- source's own App.State
// holds a large per-module cache (globalPOs, globalItems, selection
// arrays, pagination state, ...) that only exists because those modules
// exist. Each later round adds its own fields here as that module lands,
// rather than pre-declaring fields for modules that aren't built yet.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// Lazily loads a script once, returning the same promise for repeat calls.
//
// `integrity` is REQUIRED for anything served from a third-party CDN: without
// it a compromised or swapped CDN file executes with full access to an
// authenticated ERP session. crossorigin="anonymous" has to go with it --
// without that the response is opaque, the browser cannot verify the hash, and
// the asset is blocked outright rather than checked. Same-origin scripts
// (static/erp/vendor/**) need neither.
//
// A mismatch fires onerror, so it lands in the same rejection path as a
// network failure and the caller's existing error handling covers it.
const _scriptLoadPromises = {};
function loadScript(src, integrity) {
  if (!_scriptLoadPromises[src]) {
    _scriptLoadPromises[src] = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      if (integrity) {
        script.integrity = integrity;
        script.crossOrigin = 'anonymous';
      }
      script.onload = () => resolve();
      script.onerror = () => {
        delete _scriptLoadPromises[src];
        reject(new Error(`Failed to load script: ${src}`));
      };
      document.head.appendChild(script);
    });
  }
  return _scriptLoadPromises[src];
}

// The element focus should return to when the modal closes (A11Y-005).
//
// Bootstrap's focus trap restores focus to whatever was focused when it
// activated, which works for a modal opened by a data-bs-toggle button. Every
// modal here is opened programmatically from a click handler, an async
// callback or a keyboard shortcut, so what was focused at activate time is
// often the <body> -- and focus lands at the top of the document on close,
// dropping a keyboard user back past fourteen nav buttons from wherever they
// actually were.
let _focusBeforeModal = null;

function rememberFocusForModal(el) {
  const active = document.activeElement;
  if (active && active !== document.body && !el.contains(active)) {
    _focusBeforeModal = active;
  }
  if (el.dataset.focusRestoreBound === '1') return;
  el.dataset.focusRestoreBound = '1';
  el.addEventListener('hidden.bs.modal', () => {
    const target = _focusBeforeModal;
    _focusBeforeModal = null;
    // Still in the document: it may have been re-rendered away while the
    // modal was open, which is exactly when blindly focusing it would throw.
    if (target && document.contains(target) && typeof target.focus === 'function') {
      target.focus();
    }
  });
}

function safeModalShow(id) {
  const el = document.getElementById(id);
  if (!el || typeof bootstrap === 'undefined') return;
  rememberFocusForModal(el);
  const isNested = Array.from(document.querySelectorAll('.modal.show')).some(m => m !== el);
  if (isNested) {
    const existing = bootstrap.Modal.getInstance(el);
    if (existing) existing.dispose();
    el.style.zIndex = 1070;
    new bootstrap.Modal(el, { backdrop: false, keyboard: true }).show();
  } else {
    el.style.zIndex = '';
    bootstrap.Modal.getOrCreateInstance(el).show();
  }
}

function safeModalHide(id) {
  const el = document.getElementById(id);
  if (el && typeof bootstrap !== 'undefined') {
    bootstrap.Modal.getOrCreateInstance(el).hide();
  }
}

function setDisabled(id, state) {
  const el = document.getElementById(id);
  if (el) el.disabled = !!state;
}

// Bootstrap 5 doesn't support real nested modals -- re-sync the body
// scroll-lock to reality every time any modal finishes hiding, instead of
// trusting Bootstrap's per-instance bookkeeping (which strips the lock as
// soon as ANY modal closes, even if another is still open underneath it).
document.addEventListener('hidden.bs.modal', (e) => {
  const stillOpen = document.querySelectorAll('.modal.show').length;
  if (stillOpen === 0) {
    document.body.classList.remove('modal-open');
    document.body.style.removeProperty('overflow');
    document.body.style.removeProperty('padding-right');
    document.querySelectorAll('.modal-backdrop').forEach(el => el.remove());
  } else {
    document.body.classList.add('modal-open');
  }
  // Prev/Next context (App.Nav) is only meaningful while the modal it was
  // opened for is still showing -- drop it as soon as that modal closes so
  // a later unrelated open of the same modal never inherits a stale
  // record list or nav bar.
  if (e.target?.id) App.Nav.clear(e.target.id);
});

// Keyboard shortcut for App.Nav: N/P or the Left/Right arrows step to the
// next/previous record in whichever edit modal currently has focus.
// Deliberately ignores every text-entry control (input/textarea/select,
// incl. Select2's hidden search input) -- "N"/"P" are ordinary letters
// that appear constantly in Narration/Remarks/Item Name fields, and the
// arrows already have a native job there, so firing on those would
// hijack normal typing instead of navigating.
document.addEventListener('keydown', (e) => {
  // `key` is only guaranteed on a real keystroke. A synthetic keydown --
  // dispatched by a widget library, a password manager, or any extension
  // injected into the page -- can arrive as a bare Event with no `key` at
  // all, and this listener sees every keydown in the app, so reading it
  // unguarded threw a TypeError into the console on each one.
  const key = String(e.key || '').toLowerCase();
  if (!key) return;
  const delta = (key === 'n' || key === 'arrowright') ? 1
    : (key === 'p' || key === 'arrowleft') ? -1
    : null;
  if (delta === null) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

  const target = e.target;
  if (target.matches?.('input, textarea, select') || target.isContentEditable) return;

  const modalEl = target.closest?.('.modal.show');
  if (!modalEl || !App.Nav._ctx[modalEl.id]) return;

  e.preventDefault();
  App.Nav.go(modalEl.id, delta);
});

// The Remarks boxes that show one line are <textarea>s, because the phone's
// take several and a one-line <input> joins those into one: opening such a
// record and saving it would change its text. Enter still saves the form
// there, as in any one-line box; Shift+Enter starts a new line.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !e.target.matches?.('textarea[data-one-line]')) return;
  e.preventDefault();
  Array.from(e.target.form?.elements || []).find(el => el.type === 'submit')?.click();
});

// Two things Select2 4.1 gets wrong on jQuery 3.6, in every dropdown in the
// app, so they are put right here once rather than at each of its 29 setups.
//
// Opening a list leaves focus on the closed box, so what is typed straight
// after goes nowhere until the search box is clicked.
window.jQuery?.(document)?.on?.('select2:open', () => {
  document.querySelector('.select2-container--open .select2-search__field')?.focus();
});

// Escape closes the list and then carries on up to the dialog around it,
// which closes too and takes whatever was typed into the form with it. Caught
// on the way down, so that Escape closes the list and nothing else. With no
// list open it reaches the dialog as it always has.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const open = document.querySelector('select.select2-hidden-accessible + .select2-container--open');
  if (!open) return;
  e.stopPropagation();
  e.preventDefault();
  window.jQuery(open.previousElementSibling).select2('close');
}, true);

const App = {
  companyLogo: null,

  // Print-only accent color (Script_Core.html) -- needed by the PO/Vendor/
  // Item print-page builders, all currently unreachable dead code until
  // App.Print exists, but kept here since they reference it unconditionally.
  BRAND_COLOR: '#C0392B',

  // Forward-declared empty arrays for globals other not-yet-ported modules
  // will own (globalPOs/globalBills/globalReturns/globalIssues/globalItems)
  // -- Vendor's ledger/pending-orders calculation reads these defensively
  // (`App.State.globalPOs || []`, matching source's own guard style for
  // globalReturns/globalIssues), so declaring them now means each of those
  // modules' own future round just overwrites the array with real data and
  // the ledger starts working with zero further changes here. Same
  // guard-now-activate-later shape the backend port used throughout.
  State: {
    confirmCallback: null,
    globalPOs: [],
    globalBills: [],
    globalReturns: [],
    globalIssues: [],
    globalItems: [],
    globalProduction: [],
    globalStockAdjustments: [],
    globalStock: [],
    filteredStock: [],

    // PO Ledger's own pagination/filter/selection state (Script_PO.html).
    filteredPOs: [],
    poCurrentPage: 1,
    poRowsPerPage: 15,
    poSearchTerm: '',
    poStatusFilter: 'all',
    poSortBy: 'poNumberDesc',
    selectedPOs: [],
    allPendingPOs: [],
    filteredPendingPOs: [],
    rowSeq: 0,

    // Every list's date window, keyed by module -- see App.Utils.dateRange
    // and the date button that sets it (App.ListControls). A single day is
    // a window whose two ends are the same date, so there is one date
    // filter per list, never two that both apply.
    dateRanges: {},

    // Bill Ledger's own pagination/filter/selection state (Script_Bill.html).
    filteredBills: [],
    billCurrentPage: 1,
    billRowsPerPage: 15,
    billSearchTerm: '',
    billSortBy: 'dateDesc',
    selectedBills: [],
    billAutoMatchTimer: null,
    billAutoMatchPromise: null,

    // Return Ledger's own pagination/filter/selection state (Script_Return.html).
    filteredReturns: [],
    returnCurrentPage: 1,
    returnRowsPerPage: 15,
    returnSearchTerm: '',
    returnSortBy: 'dateDesc',
    selectedReturns: [],

    // Wastage Log's own pagination/filter/selection state -- the Return
    // Ledger tab's Wastage sub-tab (Script_Return.html's App.Wastage).
    globalWastage: [],
    filteredWastage: [],
    wastageCurrentPage: 1,
    wastageRowsPerPage: 15,
    wastageSearchTerm: '',
    wastageSortBy: 'dateDesc',
    selectedWastage: [],

    // Items Stock sub-tab's own pagination/filter/selection state
    // (Script_Stock.html's App.Stock). globalStock/filteredStock were
    // already forward-declared in Round 1.
    stockCurrentPage: 1,
    stockRowsPerPage: 20,
    stockSearchTerm: '',
    stockDeadSortMode: 'default',
    selectedStock: [],

    // Warehouse Pool sub-tab's own state (Script_Stock.html's App.Stock,
    // "Warehouse Pool" section) -- intermediate/finished process outputs
    // (painted frames, fitted rims, packed products...), grouped by
    // Process using the same 3-tier picker as the Processes sub-tab.
    globalWarehousePool: [],
    globalWarehousePoolOpening: [],
    globalWarehousePoolAdjustments: [],
    warehousePoolColorsByProcess: {},
    warehousePoolSearchTerm: '',
    warehousePoolGroupOrder: ['size', 'type', 'model'],
    selectedWarehousePool: [],

    // globalDispatch was forward-declared in Round 17 for the Warehouse
    // Pool Ledger (a plain data cache read via the real getDispatchData
    // RPC, no dependency on this module). Its own pagination/filter/
    // selection/sort state for the Dispatched Goods sub-tab, plus
    // globalReadyToDispatch/filteredReadyToDispatch for the Ready to
    // Dispatch sub-tab, land here now that App.Dispatch itself exists.
    // globalDispatch stays FLAT (one entry per line, header fields
    // repeated) after the header+lines redesign (migration 023) -- client.js
    // and stock.js both already iterate it assuming that shape.
    // globalDispatchBills/filteredDispatchBills are a separate, client-side-
    // grouped view (App.Dispatch.buildDispatchBills) the Dispatch module's
    // own ledger table/modal use instead.
    globalDispatch: [],
    globalDispatchBills: [],
    filteredDispatchBills: [],
    // Remembered so the date window can re-run the same search rather than
    // silently clearing the search box's effect when a date is picked.
    dispatchSearchTerm: '',
    globalReadyToDispatch: [],
    filteredReadyToDispatch: [],
    dispatchCurrentPage: 1,
    dispatchRowsPerPage: 15,
    dispatchSortBy: 'dateDesc',
    selectedDispatch: [],

    // Dispatch Plan (App.DispatchPlan, static/erp/dispatch-plan.js) -- the
    // day-ahead drag-and-drop board's own data. FLAT, one entry per plan
    // line (same "flat cache, grouped client-side" convention as
    // globalDispatch/buildDispatchBills above) -- App.DispatchPlan groups
    // it into per-client cards itself. dispatchPlanDate defaults to
    // tomorrow (see api.js's tomorrowIso) the first time the sub-tab loads.
    globalDispatchPlans: [],
    dispatchPlanDate: '',

    // Set by App.Dispatch.openPrefilledDispatchModal when a plan card is
    // being converted, read once by the dispatchForm submit handler and
    // included as saveDispatch's sourcePlanLineIds so the converted
    // card's lines get marked fulfilled atomically with the bill save.
    dispatchSourcePlanLineIds: [],

    // Clients / PI-Estimates (Script_Clients.html's App.Client) -- its
    // own pagination/filter/selection state for both sub-tabs, plus the
    // Global Pending Orders modal's own list (allPendingOrders --
    // distinct from PO Ledger's unrelated allPendingPOs).
    globalClients: [],
    filteredClients: [],
    clientCurrentPage: 1,
    clientRowsPerPage: 15,
    selectedClients: [],
    globalOrders: [],
    filteredOrders: [],
    orderCurrentPage: 1,
    orderRowsPerPage: 15,
    orderSearchTerm: '',
    orderSortBy: 'orderNumberDesc',
    selectedOrders: [],
    allPendingOrders: [],
    filteredPendingOrders: [],

    // Small header-shortcut masters (Unit/Color/Model/Process Type),
    // deferred since Round 1 -- ported this round alongside Stock since
    // Script_Stock.html bundles them together and Item Master's Base/
    // Purchase Unit fields need unitList populated.
    globalUnits: [],
    globalColors: [],
    globalModels: [],
    globalProcessTypes: [],
    selectedUnits: [],
    selectedColors: [],
    selectedModels: [],
    selectedProcessTypes: [],

    // Process Master's own state (Script_Process.html's App.Process).
    globalProcesses: [],
    filteredProcesses: [],
    selectedProcesses: [],
    collapsedProcessGroups: new Set(),
    processGroupOrder: ['size', 'type', 'model'],
    // Forward-declared in Round 8 so Process's contractor-rate mini-table
    // select2 degraded gracefully before Contractors existed -- now
    // populated for real by App.Contractor.loadData()/ensureLoaded().
    globalContractors: [],
    currentProcessContractorRates: { processName: '', rates: [] },

    // Item Ledger, keyed by item name lowercased -> the server's own
    // getItemLedgerData payload ({entries, reconciliation}). Cached per
    // name because the ledger is computed server-side from the same terms
    // as the Current Stock formula rather than reassembled in the browser.
    itemLedgers: {},

    // Product BOM's own state (Script_Items.html's App.BOM).
    globalBOMs: [],
    filteredBOMs: [],
    selectedBOMs: [],
    bomCurrentPage: 1,
    bomRowsPerPage: 10,

    // Contractors & Rate Card's own state (Script_Contractors.html's
    // App.Contractor).
    filteredContractors: [],
    globalContractorLedger: [],
    selectedContractors: [],
    selectedContractorRates: [],
    selectedContractorServiceCharges: [],
    selectedContractorPayments: [],
    currentContractorRates: { contractorName: '', rates: [] },
    currentContractorServiceCharges: { contractorName: '', charges: [] },
    currentAccountLedgerContractor: '',
    currentAccountLedgerData: null,
    // The ledger was the one table with no paging: a contractor with two
    // years of lots rendered every row at once. The date window is applied
    // before the slice, so the page numbers describe the window.
    ledgerCurrentPage: 1,
    ledgerRowsPerPage: 25,
    ledgerDateFrom: '',
    ledgerDateTo: '',

    // Production Lot's own list/report state (Script_Production.html's
    // App.Production) -- globalProduction was already forward-declared
    // in Round 1. productionAllSearchTerm backs the "All Activity"
    // sub-tab's search box. currentProductionSheet remembers which lot
    // + color columns are in play while the Production Sheet modal is
    // open (Save/Reset/Add-row/Add-color actions all read it).
    filteredProduction: [],
    selectedProduction: [],
    productionCurrentPage: 1,
    productionRowsPerPage: 15,
    productionSortBy: 'dateDesc',
    productionAllSearchTerm: '',
    currentProductionSheet: null,

    // Issued Stock Log (Script_Return.html's App.Issue, despite living
    // in Production's own Issued Stock sub-tab) -- globalIssues was
    // already forward-declared in Round 1.
    filteredIssues: [],
    selectedIssues: [],
    issueCurrentPage: 1,
    issueRowsPerPage: 15,
    issueSearchTerm: '',
    issueSortBy: 'dateDesc',

    // Users tab (admin-only, users.js's App.Users) -- same flat state
    // shape as every other module here. No pagination: user lists are
    // small enough that the flag isn't worth adding until it isn't.
    globalUsers: [],
    filteredUsers: [],
    usersSearchTerm: '',
    // Bulk deactivation's checkbox column (Super Admin only) -- user-id
    // strings, same shape as every other tab's selection array.
    selectedUsers: [],
    // Custom roles (roles_service.py) -- fetched alongside globalUsers.
    globalCustomRoles: []
  },

  // ── Bulk Selection Helpers ────────────────────────────────────────────
  // Generic helpers shared by every tab's "Delete Selected" / "Print
  // Selected" checkbox columns. Selection state is a plain array of
  // string keys (vendor names, PO numbers, row indexes, etc.).
  Selection: {
    toggle(arr, key, isSelected) {
      const idx = arr.indexOf(key);
      if (isSelected) {
        if (idx === -1) arr.push(key);
      } else if (idx !== -1) {
        arr.splice(idx, 1);
      }
    },

    isSelected(arr, key) {
      return arr.indexOf(key) !== -1;
    },

    toggleAll(arr, chkClass, masterChk) {
      const isChecked = masterChk.checked;
      $$('.' + chkClass).forEach(chk => {
        chk.checked = isChecked;
        this.toggle(arr, chk.dataset.key, isChecked);
      });
    },

    syncFromRows(arr, chkClass, selectAllId) {
      const checkboxes = $$('.' + chkClass);
      checkboxes.forEach(chk => this.toggle(arr, chk.dataset.key, chk.checked));
      const selectAllChk = document.getElementById(selectAllId);
      if (selectAllChk) {
        selectAllChk.checked = checkboxes.length > 0 && checkboxes.every(chk => chk.checked);
      }
    },

    updateButton(btnId, count, label) {
      const btn = document.getElementById(btnId);
      if (!btn) return;
      if (count > 0) {
        btn.classList.remove('d-none');
        btn.innerHTML = `${label} (${count})`;
      } else {
        btn.classList.add('d-none');
      }
    }
  },

  // ── Prev/Next record navigation + unsaved-changes guard ──────────────
  // Generic across every edit modal in the app: a module calls
  // App.Nav.register(modalId, ids, currentId, openFn) when it opens an
  // edit modal, and this builds its own Prev/Next bar (inserted at the
  // top of the modal's own submit-button container, no per-modal HTML
  // needed) plus wires N/P and arrow-key shortcuts and an Exit action
  // that warns before discarding unsaved edits. A module with no matching
  // HTML support (no submit button found) is a silent no-op -- this must
  // never be a hard dependency for a modal to open at all.
  Nav: {
    _ctx: {},

    // `extraDirtyFn` (optional) lets a module report unsaved state that
    // _serialize can't see -- e.g. a dynamically-rendered sub-table with
    // no id/name-bearing inputs at snapshot time.
    register(modalId, ids, currentId, openFn, extraDirtyFn) {
      this._ctx[modalId] = { ids: (ids || []).slice(), currentId, openFn, extraDirtyFn };
      this._ensureBar(modalId);
      this._snapshot(modalId);
      this._updateBar(modalId);
    },

    clear(modalId) {
      delete this._ctx[modalId];
      const bar = document.getElementById(modalId)?.querySelector('.app-modal-nav');
      if (bar) bar.style.display = 'none';
    },

    go(modalId, delta) {
      const ctx = this._ctx[modalId];
      if (!ctx) return;
      const idx = this._indexOf(ctx.ids, ctx.currentId);
      const targetIdx = idx + delta;
      if (targetIdx < 0 || targetIdx >= ctx.ids.length) return;
      const targetId = ctx.ids[targetIdx];
      const proceed = () => ctx.openFn(targetId);

      if (this.isDirty(modalId)) {
        App.Utils.confirmAction('You have unsaved changes in this form. Discard them and continue?', proceed);
      } else {
        proceed();
      }
    },

    isDirty(modalId) {
      const ctx = this._ctx[modalId];
      const modalEl = document.getElementById(modalId);
      if (!ctx || !modalEl) return false;
      if (this._serialize(modalEl) !== ctx.snapshot) return true;
      try {
        return !!(ctx.extraDirtyFn && ctx.extraDirtyFn());
      } catch (e) {
        // A broken hook must never wedge Exit/Prev/Next.
        return false;
      }
    },

    // The Exit button (edit-mode-only -- each module's openEditModal swaps
    // Cancel for Exit) closes the modal WITHOUT saving, exactly like
    // Cancel always has, but first warns if the form has unsaved edits.
    // Saving-and-staying-open is the Save button's own job; Exit never
    // touches the server.
    exit(modalId) {
      const modalEl = document.getElementById(modalId);
      const proceed = () => {
        if (modalEl && typeof bootstrap !== 'undefined') {
          bootstrap.Modal.getInstance(modalEl)?.hide();
        }
      };
      if (this.isDirty(modalId)) {
        App.Utils.confirmAction('You have unsaved changes in this form. Discard them and continue?', proceed);
      } else {
        proceed();
      }
    },

    _indexOf(ids, id) {
      const key = JSON.stringify(id);
      return ids.findIndex(x => JSON.stringify(x) === key);
    },

    _serialize(modalEl) {
      const data = {};
      modalEl.querySelectorAll('input, select, textarea').forEach(el => {
        const key = el.id || el.name;
        if (!key) return;
        data[key] = (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value;
      });
      return JSON.stringify(data);
    },

    _snapshot(modalId) {
      const ctx = this._ctx[modalId];
      const modalEl = document.getElementById(modalId);
      if (ctx && modalEl) ctx.snapshot = this._serialize(modalEl);
    },

    _ensureBar(modalId) {
      const modalEl = document.getElementById(modalId);
      if (!modalEl) return;

      // Every edit modal in this app puts Cancel/Save inside .modal-body
      // (a "text-end" div), not a real Bootstrap .modal-footer -- anchor
      // off the submit button's own parent instead so this works without
      // depending on a footer element none of them actually have.
      let bar = modalEl.querySelector('.app-modal-nav');
      if (!bar) {
        const submitBtn = modalEl.querySelector('button[type="submit"]');
        const container = modalEl.querySelector('.modal-footer') || submitBtn?.parentElement;
        if (!container) return;

        bar = document.createElement('div');
        bar.className = 'app-modal-nav d-flex align-items-center mb-2';
        bar.innerHTML =
          '<button type="button" class="btn btn-sm btn-outline-secondary app-modal-nav-prev" title="Previous record (P or &larr;)"><i class="bi bi-chevron-left"></i> Prev</button>' +
          '<span class="mx-2 small text-muted app-modal-nav-pos"></span>' +
          '<button type="button" class="btn btn-sm btn-outline-secondary app-modal-nav-next" title="Next record (N or &rarr;)">Next <i class="bi bi-chevron-right"></i></button>';
        container.insertBefore(bar, container.firstChild);
        bar.querySelector('.app-modal-nav-prev').addEventListener('click', () => App.Nav.go(modalId, -1));
        bar.querySelector('.app-modal-nav-next').addEventListener('click', () => App.Nav.go(modalId, 1));
      }
      bar.style.display = '';
    },

    _updateBar(modalId) {
      const ctx = this._ctx[modalId];
      const modalEl = document.getElementById(modalId);
      const bar = modalEl?.querySelector('.app-modal-nav');
      if (!ctx || !bar) return;

      const idx = this._indexOf(ctx.ids, ctx.currentId);
      const pos = bar.querySelector('.app-modal-nav-pos');
      if (pos) pos.textContent = idx >= 0 ? `${idx + 1} of ${ctx.ids.length}` : '';
      bar.querySelector('.app-modal-nav-prev').disabled = idx <= 0;
      bar.querySelector('.app-modal-nav-next').disabled = idx < 0 || idx >= ctx.ids.length - 1;
    }
  },

  // ── Notification History & Panel ─────────────────────────────────────
  // The bell shows a panel of past toast notifications, since the toast
  // itself now auto-dismisses after 3s (see Modals/toast-container's
  // data-bs-delay). Persisted in localStorage so history survives a
  // reload; capped at 50 entries.
  Notify: {
    STORAGE_KEY: 'maharaja-erp-notifications',
    SEEN_LOGS_KEY: 'maharaja-erp-seen-logs',
    items: [],
    unreadCount: 0,
    isOpen: false,
    _listenersBound: false,

    // Click-to-navigate target for a notification whose `link` names one of
    // these keys — {tab, goto(value)}. `goto` resolves the live array index
    // and opens that record's edit modal; a link of {type:'tab', tab:'...'}
    // (no resolver) just switches tabs, used when a notification covers
    // multiple records or the exact one can't be pinpointed server-side.
    NAV: {
      po: {
        tab: 'poLedger',
        async goto(value) {
          await App.PO.loadData();
          const idx = App.State.globalPOs.findIndex(p => String(p.poNumber) === String(value));
          if (idx > -1) App.PO.openEditModal(idx);
        }
      },
      bill: {
        tab: 'billLedger',
        async goto(value) {
          await App.Bill.loadData();
          // Bill identity is (vendor, billNumber) -- see billKey -- since
          // cross-vendor duplicate bill numbers are allowed.
          const [vendor, billNumber] = String(value).split('␟');
          const key = App.Bill.billKey({ vendor, billNumber });
          const idx = App.State.globalBills.findIndex(b => App.Bill.billKey(b) === key);
          if (idx > -1) App.Bill.openEditModal(idx);
        }
      },
      return: {
        tab: 'returnLedger',
        async goto(value) {
          App.Return.switchSubTab('returnsSubTab');
          await App.Return.loadData();
          const idx = App.State.globalReturns.findIndex(r => String(r.returnNumber) === String(value));
          if (idx > -1) App.Return.openEditModal(idx);
        }
      },
      item: {
        tab: 'itemMaster',
        async goto(value) {
          await App.Item.loadData();
          const [name, size] = String(value).split('␟');
          if (name) App.Item.openEditModal(name, size || '');
        }
      },
      bom: {
        tab: 'productsTab',
        async goto(value) {
          App.Products.switchSubTab('bomTab');
          await App.BOM.loadData();
          const idx = App.State.globalBOMs.findIndex(b => String(b.productId) === String(value));
          if (idx > -1) App.BOM.openEditModal(idx);
        }
      },
      process: {
        tab: 'productsTab',
        async goto(value) {
          App.Products.switchSubTab('processTab');
          await App.Process.loadData();
          const idx = App.State.globalProcesses.findIndex(p => String(p.processId) === String(value));
          if (idx > -1) App.Process.openEditModal(idx);
        }
      },
      production: {
        tab: 'productionTab',
        async goto(value) {
          await App.Production.loadData({ quiet: true });
          const idx = App.State.globalProduction.findIndex(p => String(p.rowIdx) === String(value));
          if (idx > -1) App.Production.openEditModal(idx);
        }
      },
      dispatch: {
        tab: 'dispatchTab',
        // Dispatch became header+lines (migration 023): App.Dispatch.
        // openEditDispatchModal now takes a dispatchNumber directly (a bill,
        // not a single flat row/array index) -- matches the reference's own
        // post-e37529e openEditDispatchModal(value) call exactly, since
        // "value" here is the same dispatchNumber save_dispatch's toast link
        // carries.
        async goto(value) {
          await App.Dispatch.enterTab();
          App.Dispatch.switchSubTab('dispatchedGoodsSubTab');
          App.Dispatch.openEditDispatchModal(String(value));
        }
      },
      client: {
        tab: 'clientsTab',
        async goto(value) {
          await App.Client.enterTab();
          App.Client.switchSubTab('clientsListSubTab');
          App.Client.openEditClientModal(value);
        }
      },
      clientOrder: {
        tab: 'clientsTab',
        async goto(value) {
          await App.Client.enterTab();
          App.Client.switchSubTab('clientOrdersSubTab');
          const idx = App.State.globalOrders.findIndex(o => String(o.orderNumber) === String(value));
          if (idx > -1) App.Client.openEditOrderModal(idx);
        }
      },
      contractor: {
        tab: 'contractorsTab',
        async goto(value) {
          await App.Contractor.loadData();
          App.Contractor.openProfileModal(value);
        }
      },
      vendor: {
        tab: 'vendorMaster',
        async goto(value) {
          await App.Vendor.loadData();
          App.Vendor.openProfileModal(value);
        }
      },
      stock: {
        tab: 'stockTab',
        async goto() { await App.Stock.loadData(); }
      }
    },

    load() {
      try {
        const raw = localStorage.getItem(this.STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          // Another person's, on a computer that several people sign in on.
          // (Without a name: from before it carried one.)
          if ((parsed?.userId ?? App.Utils.currentUserId()) !== App.Utils.currentUserId()) return;
          if (Array.isArray(parsed?.items)) {
            this.items = parsed.items.map(item => ({
              ...item,
              timestamp: item.timestamp ? new Date(item.timestamp) : new Date()
            }));
            this.unreadCount = Number(parsed.unreadCount) || 0;
            this.updateBadge();
          }
        }
      } catch (e) {
        console.warn('[Notify] Failed to load persisted notifications:', e);
      }
    },

    save() {
      try {
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify({
          userId: App.Utils.currentUserId(),
          items: this.items.slice(0, 50),
          unreadCount: this.unreadCount
        }));
      } catch (e) {
        console.warn('[Notify] Storage access denied:', e);
      }
    },

    // `options.link` -- {type, value?} per NAV above -- makes the
    // notification clickable-to-navigate. `options.detail` is the full
    // explanation shown in the detail modal when there's no link (e.g. a
    // plain error); when omitted, the detail modal falls back to `message`
    // itself.
    add(message, isError = false, options = {}) {
      if (!message) return;
      const notif = {
        id: Date.now() + '-' + Math.random().toString(36).substring(2, 5),
        message: String(message),
        isError: !!isError,
        timestamp: new Date(),
        unread: true,
        link: options.link || null,
        detail: options.detail || null
      };
      this.items.unshift(notif);
      if (this.items.length > 50) this.items.pop();
      this.unreadCount++;
      this.save();
      this.updateBadge();
      if (this.isOpen) {
        this.render();
      }
      this._renderAllModalIfOpen();
    },

    remove(id, event) {
      if (event && typeof event.stopPropagation === 'function') {
        event.stopPropagation();
      }
      const idx = this.items.findIndex(item => item.id === id);
      if (idx !== -1) {
        if (this.items[idx].unread && this.unreadCount > 0) {
          this.unreadCount--;
        }
        this.items.splice(idx, 1);
        this.save();
        this.updateBadge();
        this.render();
        this._renderAllModalIfOpen();
      }
    },

    // Click handler for a notification row (not its dismiss button).
    // Navigates to the linked record/tab when possible, otherwise shows the
    // full message in the detail modal -- the "error explanation" fallback
    // for notifications with no resolvable destination.
    async openItem(id) {
      const notif = this.items.find(n => n.id === id);
      if (!notif) return;

      if (notif.unread) {
        notif.unread = false;
        this.unreadCount = Math.max(0, this.unreadCount - 1);
        this.save();
        this.updateBadge();
      }
      this.close();
      safeModalHide('notifAllModal');

      const link = notif.link;
      if (link && link.type === 'tab' && link.tab) {
        App.Navigation.showTab(link.tab);
        return;
      }
      const nav = link && this.NAV[link.type];
      if (nav) {
        App.Navigation.showTab(nav.tab);
        try {
          await nav.goto(link.value);
        } catch (e) {
          App.Utils.showToast('Could not open the related record — it may have been deleted or changed since.', true);
        }
        return;
      }
      this.showDetail(id);
    },

    showDetail(id) {
      const notif = this.items.find(n => n.id === id);
      if (!notif) return;
      const titleEl = document.getElementById('notifDetailTitle');
      const bodyEl = document.getElementById('notifDetailBody');
      const timeEl = document.getElementById('notifDetailTime');
      if (titleEl) titleEl.textContent = notif.isError ? 'Error Details' : 'Notification Details';
      if (bodyEl) bodyEl.textContent = notif.detail || notif.message;
      if (timeEl) timeEl.textContent = notif.timestamp instanceof Date && !isNaN(notif.timestamp.getTime())
        ? notif.timestamp.toLocaleString()
        : '';
      safeModalShow('notifDetailModal');
    },

    viewAll() {
      this.close();
      this.renderAllModal();
      safeModalShow('notifAllModal');
    },

    renderAllModal() {
      const listEl = document.getElementById('notif-all-list');
      if (!listEl) return;
      if (this.items.length === 0) {
        listEl.innerHTML = '<div class="notif-empty">No notifications yet.</div>';
        return;
      }
      listEl.innerHTML = this.items.map(item => this._rowHtml(item)).join('');
    },

    _renderAllModalIfOpen() {
      const modalEl = document.getElementById('notifAllModal');
      if (modalEl && modalEl.classList.contains('show')) this.renderAllModal();
    },

    toggle() {
      if (this.isOpen) {
        this.close();
      } else {
        this.open();
      }
    },

    open() {
      const panel = document.getElementById('notif-panel');
      const btn = document.getElementById('notif-bell-btn');
      if (!panel) return;

      this.isOpen = true;
      panel.style.display = 'flex';
      if (btn) btn.setAttribute('aria-expanded', 'true');

      this.unreadCount = 0;
      this.items.forEach(item => { item.unread = false; });
      this.save();
      this.updateBadge();
      this.render();

      this._bindOutsideListeners();
    },

    close() {
      const panel = document.getElementById('notif-panel');
      const btn = document.getElementById('notif-bell-btn');
      if (panel) panel.style.display = 'none';
      if (btn) btn.setAttribute('aria-expanded', 'false');
      this.isOpen = false;

      this._unbindOutsideListeners();
    },

    clear() {
      this.items = [];
      this.unreadCount = 0;
      this.save();
      this.updateBadge();
      this.render();
      this._renderAllModalIfOpen();
    },

    updateBadge() {
      const badge = document.getElementById('notif-badge');
      if (!badge) return;
      if (this.unreadCount > 0) {
        badge.textContent = this.unreadCount > 99 ? '99+' : String(this.unreadCount);
        badge.style.display = 'inline-flex';
      } else {
        badge.style.display = 'none';
      }
    },

    formatTime(date) {
      if (!(date instanceof Date) || isNaN(date.getTime())) return '';
      const diffMs = Date.now() - date.getTime();
      const diffSec = Math.floor(diffMs / 1000);
      if (diffSec < 10) return 'Just now';
      if (diffSec < 60) return `${diffSec}s ago`;
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return `${diffMin}m ago`;
      const diffHours = Math.floor(diffMin / 60);
      if (diffHours < 24) return `${diffHours}h ago`;
      const diffDays = Math.floor(diffHours / 24);
      if (diffDays < 7) return `${diffDays}d ago`;
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    },

    render() {
      const listEl = document.getElementById('notif-list');
      const clearBtn = document.getElementById('notif-clear-btn');
      if (clearBtn) {
        clearBtn.disabled = this.items.length === 0;
      }
      if (!listEl) return;

      if (this.items.length === 0) {
        listEl.innerHTML = '<div class="notif-empty">No notifications yet.</div>';
        return;
      }

      // The dropdown panel is a quick-glance list -- only the most recent
      // handful; "View all" (notifAllModal) shows every item.
      listEl.innerHTML = this.items.slice(0, 8).map(item => this._rowHtml(item)).join('');
    },

    // Shared row markup for both the dropdown panel and the "View all"
    // modal, so the two stay visually/behaviorally identical.
    _rowHtml(item) {
      const errorClass = item.isError ? ' notif-error' : '';
      const unreadClass = item.unread ? ' notif-unread' : '';
      const timeStr = this.formatTime(item.timestamp);
      const goHint = item.link
        ? '<i class="bi bi-box-arrow-up-right notif-item-go" title="Go to record"></i>'
        : (item.isError ? '<i class="bi bi-info-circle notif-item-go" title="View details"></i>' : '');
      return `
            <div class="notif-item notif-item-clickable${errorClass}${unreadClass}" data-notif-id="${escapeHtml(item.id)}" onclick="App.Notify.openItem(this.dataset.notifId)" role="button" tabindex="0">
              <div class="notif-item-dot"></div>
              <div class="notif-item-body">
                <div class="notif-item-msg">${escapeHtml(item.message)}</div>
                <div class="notif-item-time">${timeStr}</div>
              </div>
              ${goHint}
              <button type="button" class="notif-item-remove" title="Dismiss notification" onclick="App.Notify.remove(this.closest('.notif-item').dataset.notifId, event)">&times;</button>
            </div>
          `;
    },

    _handleOutsideClick(e) {
      const wrap = document.querySelector('.notif-wrap');
      if (wrap && !wrap.contains(e.target)) {
        App.Notify.close();
      }
    },

    _handleKeyDown(e) {
      if (e.key === 'Escape') {
        App.Notify.close();
        const btn = document.getElementById('notif-bell-btn');
        if (btn) btn.focus();
      }
    },

    _bindOutsideListeners() {
      if (this._listenersBound) return;
      this._listenersBound = true;
      this._onOutsideClick = this._handleOutsideClick.bind(this);
      this._onKeyDown = this._handleKeyDown.bind(this);
      setTimeout(() => {
        if (this.isOpen) {
          document.addEventListener('click', this._onOutsideClick);
          document.addEventListener('keydown', this._onKeyDown);
        }
      }, 0);
    },

    _unbindOutsideListeners() {
      if (!this._listenersBound) return;
      this._listenersBound = false;
      if (this._onOutsideClick) document.removeEventListener('click', this._onOutsideClick);
      if (this._onKeyDown) document.removeEventListener('keydown', this._onKeyDown);
    },

    async checkSmartAlerts() {
      if (!this._alertKeys) this._alertKeys = new Set();

      // An alert is for somebody who can open the page it points at. For a
      // custom role without that page the fetch would only be refused.
      const seesStock = App.Navigation.canOpen('stockTab');
      const seesPOs = App.Navigation.canOpen('poLedger');

      // Fetch stock data if state is empty
      if (seesStock && (!App.State?.globalStock || App.State.globalStock.length === 0) && typeof Api !== 'undefined') {
        try {
          const res = await Api.call('getStockData');
          if (res?.success && Array.isArray(res.data)) {
            App.State.globalStock = res.data;
          }
        } catch (e) { /* ignore best effort */ }
      }

      // 1. Low Stock Smart Alert
      const stockItems = seesStock ? (App.State?.globalStock || []) : [];
      const lowStock = stockItems.filter(i => (i.isLowStock || (Number(i.threshold) > 0 && Number(i.currentStock) <= Number(i.threshold))));
      if (lowStock.length > 0) {
        const key = `lowstock-${lowStock.length}-${lowStock.slice(0, 3).map(i => i.name + i.size).join('|')}`;
        if (!this._alertKeys.has(key)) {
          this._alertKeys.add(key);
          const preview = lowStock.slice(0, 2).map(i => `${i.name}${i.size ? ` [${i.size}]` : ''} (${i.currentStock} left)`).join(', ');
          const extra = lowStock.length > 2 ? ` and ${lowStock.length - 2} more` : '';
          this.add(`⚠️ Smart Alert: ${lowStock.length} item(s) below threshold (${preview}${extra}).`, true, { link: { type: 'stock' } });
        }
      }

      // 2. Overdue Pending Purchase Orders Alert (pending > 7 days)
      if (seesPOs && typeof App.PO !== 'undefined') {
        try { await App.PO.ensureLoaded(); } catch (e) { /* ignore best effort */ }
      }
      const pos = seesPOs ? (App.State?.globalPOs || []) : [];
      const now = new Date();
      const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
      const overduePOs = pos.filter(po => {
        if (!po || po.status === PO_STATUS.COMPLETED || po.status === PO_STATUS.CANCELLED) return false;
        const poDate = parseRecordDate(po.poDateRaw, po.poDate);
        return !isNaN(poDate.getTime()) && (now - poDate) > SEVEN_DAYS_MS;
      });
      if (overduePOs.length > 0) {
        const key = `overduepo-${overduePOs.length}-${overduePOs.slice(0, 3).map(p => p.poNumber).join('|')}`;
        if (!this._alertKeys.has(key)) {
          this._alertKeys.add(key);
          const nums = overduePOs.slice(0, 3).map(p => `#${p.poNumber}`).join(', ');
          const extra = overduePOs.length > 3 ? ` and ${overduePOs.length - 3} more` : '';
          this.add(`📋 Smart Alert: ${overduePOs.length} purchase order(s) pending >7 days (${nums}${extra}).`, false, { link: { type: 'tab', tab: 'poLedger' } });
        }
      }
    },

    // Surfaces backend-detected problems -- Internal Ledger Audit findings
    // (module_audit.js's port, erp.ledger_audit_log via
    // getRecentNotificationLogs) -- into the same notification feed, so
    // findings from a scheduler run nobody was watching still show up here.
    // Dedupes against a persisted "seen" set (unlike _alertKeys, which is
    // in-memory only) so the same log row isn't re-notified on every page
    // reload. See ledger_audit_service.get_recent_notification_logs's own
    // docstring for why this covers ledger-audit findings only, not
    // arbitrary backend errors (source's Logs-sheet script-error half has
    // no equivalent table here).
    async checkBackendAlerts() {
      if (typeof Api === 'undefined') return;
      // Ledger findings are for whoever runs the system, not a custom role.
      if (App.Navigation.isLimited()) return;

      let seen;
      try {
        seen = new Set(JSON.parse(localStorage.getItem(this.SEEN_LOGS_KEY) || '[]'));
      } catch (e) {
        seen = new Set();
      }

      let res;
      try {
        res = await Api.call('getRecentNotificationLogs');
      } catch (e) {
        return; // best-effort -- a failure here must never block startup
      }
      if (!res?.success || !Array.isArray(res.data)) return;

      let sawNew = false;
      res.data.forEach(log => {
        if (!log?.key || seen.has(log.key)) return;
        seen.add(log.key);
        sawNew = true;

        const link = this._guessBackendLink(log);
        if (log.action === 'LEDGER_AUDIT_FINDING') {
          this.add(`📒 Ledger Audit: ${log.details}`, true, { link, detail: log.details });
        } else {
          this.add(`⚙️ Backend error in ${log.source || 'a background process'}: ${log.details}`, true, {
            link,
            detail: `${log.action}${log.source ? ' — ' + log.source : ''}\n${log.details}`
          });
        }
      });

      if (sawNew) {
        try {
          localStorage.setItem(this.SEEN_LOGS_KEY, JSON.stringify(Array.from(seen).slice(-300)));
        } catch (e) { /* storage denied -- dedupe just won't persist */ }
      }
    },

    // Best-effort {type, value|tab} guess for a ledger-audit log row --
    // never throws, returns null when nothing can be inferred (falls back
    // to the detail modal, which is always correct even with no link).
    _guessBackendLink(log) {
      if (log.action === 'LEDGER_AUDIT_FINDING') {
        const findingType = String(log.details || '').split(':')[0].trim();
        if (findingType === 'over_billed_po_line') return { type: 'po', value: log.recordId };
        if (findingType === 'orphaned_return_bill_ref' || findingType === 'return_item_not_on_bill') {
          return { type: 'return', value: log.recordId };
        }
        return null;
      }
      // Regular script errors log the failing function's name in `source`
      // -- not a stable record id, so only guess which TAB it likely
      // relates to, never a specific record.
      const fn = String(log.source || '');
      const guesses = [
        ['PO', 'po'], ['Bill', 'bill'], ['Return', 'return'], ['Dispatch', 'dispatch'],
        ['Production', 'production'], ['Process', 'process'], ['Contractor', 'contractor'],
        ['Vendor', 'vendor'], ['Client', 'client'], ['BOM', 'bom'], ['Item', 'item'], ['Stock', 'stock']
      ];
      const hit = guesses.find(([token]) => fn.includes(token));
      return hit ? { type: 'tab', tab: this.NAV[hit[1]]?.tab } : null;
    }
  },

  // ── A photo, large ───────────────────────────────────────────────────
  // Opened from an inspection checklist to compare the material with its
  // Items Master photo. Built on first use and mounted inside whatever
  // dialog is open: Bootstrap's focus trap pulls focus back out of anything
  // outside it, so a viewer laid over the dialog from outside could never
  // take the keyboard. Escape, the close button, or a click on the photo
  // close it -- and Escape closes only it, not the dialog underneath.
  // `opts.onChange` adds a "Change photo" button.
  PhotoViewer: {
    _el: null,
    _onChange: null,
    _returnFocus: null,

    open(src, title, opts) {
      if (!src) return;
      const host = document.querySelector('.modal.show') || document.body;
      if (!this._el) this._el = this._build();
      if (this._el.parentNode !== host) host.appendChild(this._el);
      this._onChange = (opts && opts.onChange) || null;
      this._el.querySelector('.photo-viewer-title').textContent = title || 'Photo';
      const img = this._el.querySelector('img');
      img.src = src;
      img.alt = title ? `Photo of ${title}` : 'Photo';
      this._el.querySelector('.photo-viewer-change').hidden = !this._onChange;
      this._returnFocus = document.activeElement;
      this._el.hidden = false;
      this._el.querySelector('.photo-viewer-close').focus();
    },

    close() {
      if (!this._el || this._el.hidden) return;
      this._el.hidden = true;
      if (this._returnFocus && this._returnFocus.isConnected) this._returnFocus.focus();
    },

    _build() {
      const el = document.createElement('div');
      el.className = 'photo-viewer-overlay';
      el.hidden = true;
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
      el.setAttribute('aria-label', 'Photo');
      el.innerHTML = `
        <div class="photo-viewer-bar">
          <span class="photo-viewer-title"></span>
          <button type="button" class="btn btn-light btn-sm fw-bold photo-viewer-change" hidden><i class="bi bi-camera me-1"></i>Change photo</button>
          <button type="button" class="btn-close btn-close-white photo-viewer-close" aria-label="Close"></button>
        </div>
        <img alt="">`;
      el.querySelector('.photo-viewer-close').addEventListener('click', () => this.close());
      el.querySelector('img').addEventListener('click', () => this.close());
      el.querySelector('.photo-viewer-change').addEventListener('click', () => {
        const onChange = this._onChange;
        this.close();
        if (onChange) onChange();
      });
      el.addEventListener('keydown', ev => {
        if (ev.key !== 'Escape') return;
        ev.stopPropagation();
        this.close();
      });
      return el;
    }
  },

  // ── Shared UX primitives ─────────────────────────────────────────────
  Utils: {
    // What a browser keeps for one person is kept under this: its storage
    // outlives a sign-out, and the next to sign in may be somebody else.
    currentUserId() {
      return document.querySelector('meta[name="current-user-id"]')?.getAttribute('content') || '';
    },

    // ── Announcements to assistive technology (A11Y-005, A11Y-006) ───────
    //
    // Everything on these tabs happens without a page load: data arrives,
    // tables re-render, a filter narrows 1,600 rows to 3, a sort reverses
    // the order. A sighted user sees all of it. A screen-reader user was
    // told none of it -- the DOM changed silently beneath a cursor that had
    // not moved, so the only way to discover the result was to navigate the
    // whole table again and infer it.
    //
    // A polite live region, NOT a focus jump. Moving focus to the table
    // after an async load sounds helpful and is hostile in practice: loads
    // finish while the user is still typing in the search box, and yanking
    // the caret out mid-word is worse than saying nothing. "polite" waits
    // for a pause in speech instead of interrupting.
    _lastAnnouncement: null,

    announce(message) {
      const text = String(message || '').trim();
      if (!text) return;
      const region = document.getElementById('a11y-announcer');
      if (!region) return;
      // A re-render that changed nothing should say nothing: tables re-render
      // for reasons the user did not cause, and repeating "Showing 1 to 25 of
      // 40 Items" every time is noise that trains people to ignore the region.
      if (App.Utils._lastAnnouncement === text) return;
      App.Utils._lastAnnouncement = text;
      // Same string twice in a row is not re-announced by most screen
      // readers, and "3 results" after a different search is worth hearing
      // again. Clearing first forces it to count as a change.
      region.textContent = '';
      window.setTimeout(() => { region.textContent = text; }, 50);
    },

    /** "Showing 12 of 1,633 items" -- the sentence a sighted user reads off the table. */
    announceRowCount(shown, total, noun) {
      const label = noun || 'rows';
      if (total === undefined || total === null || shown === total) {
        App.Utils.announce(`${shown} ${label}`);
      } else {
        App.Utils.announce(`Showing ${shown} of ${total} ${label}`);
      }
    },

    // ── Form validation, programmatically associated (A11Y-007) ──────────
    //
    // Validation failures surfaced as toasts: "Every ticked process needs a
    // Qty per Unit greater than 0". The toast names the rule but not the
    // field, appears in a corner unrelated to the form, and removes itself
    // after a few seconds. A sighted user scans the form and guesses. A
    // screen-reader user gets nothing at all -- no aria-invalid anywhere, so
    // no field announces itself as the problem, and by the time they have
    // navigated to the form the toast is gone.
    //
    // These attach the message TO the field: aria-invalid marks it, and
    // aria-describedby ties the text to it so it is read as part of the
    // field rather than as unrelated page content.

    /** Mark one field invalid and attach `message` to it. */
    markFieldInvalid(field, message) {
      const el = typeof field === 'string' ? document.getElementById(field) : field;
      if (!el) return;

      el.classList.add('is-invalid');
      el.setAttribute('aria-invalid', 'true');

      const id = `${el.id || `field-${Math.random().toString(36).slice(2)}`}-error`;
      let feedback = document.getElementById(id);
      if (!feedback) {
        feedback = document.createElement('div');
        feedback.id = id;
        feedback.className = 'invalid-feedback';
        // After the field, so the reading order matches the visual order.
        el.insertAdjacentElement('afterend', feedback);
      }
      feedback.textContent = String(message || 'This value is not valid.');

      // Appended rather than replacing: a field may already point at help
      // text, and clobbering that would trade one lost message for another.
      const described = (el.getAttribute('aria-describedby') || '')
        .split(/\s+/).filter(Boolean);
      if (!described.includes(id)) {
        described.push(id);
        el.setAttribute('aria-describedby', described.join(' '));
      }
    },

    /** Clear every invalid mark inside `scope` (a form element or its id). */
    clearFieldErrors(scope) {
      const root = typeof scope === 'string' ? document.getElementById(scope) : scope;
      if (!root) return;
      root.querySelectorAll('[aria-invalid="true"]').forEach(el => {
        el.classList.remove('is-invalid');
        el.removeAttribute('aria-invalid');
        const id = `${el.id}-error`;
        const described = (el.getAttribute('aria-describedby') || '')
          .split(/\s+/).filter(Boolean).filter(x => x !== id);
        if (described.length) el.setAttribute('aria-describedby', described.join(' '));
        else el.removeAttribute('aria-describedby');
      });
      root.querySelectorAll('.invalid-feedback').forEach(el => { el.textContent = ''; });
    },

    /**
     * Run the browser's own constraint validation over a form.
     *
     * The forms already carry `required`, `maxlength`, `min` and `step`, and
     * none of it was ever checked: every save is a button click against a
     * form that is never submitted, so the browser had no reason to
     * validate. Constraints that had been written down were simply not
     * enforced.
     *
     * Returns true when the form is valid. When it is not, the first
     * offending field is marked, described, announced and focused -- focus
     * last, because moving it before the message exists means a screen
     * reader announces the field without the reason.
     */
    validateForm(form) {
      const el = typeof form === 'string' ? document.getElementById(form) : form;
      if (!el || typeof el.checkValidity !== 'function') return true;

      App.Utils.clearFieldErrors(el);
      if (el.checkValidity()) return true;

      const invalid = Array.from(el.elements || []).filter(
        f => typeof f.checkValidity === 'function' && !f.checkValidity() && !f.disabled,
      );
      invalid.forEach(field => {
        App.Utils.markFieldInvalid(field, field.validationMessage);
      });

      const first = invalid[0];
      if (first) {
        const label = (
          el.querySelector(`label[for="${first.id}"]`)?.textContent
          || first.getAttribute('aria-label')
          || first.name
          || 'A field'
        ).replace(/\s*\*\s*$/, '').trim();
        App.Utils.announce(`${label}: ${first.validationMessage}`);
        if (typeof first.focus === 'function') first.focus();
      }
      return false;
    },

    // ── Search debounce (UX-002) ─────────────────────────────────────────
    //
    // The 28 desktop search boxes were wired `onkeyup="App.X.filterY(this.value)"`,
    // so every keystroke re-filtered the dataset and re-rendered the whole
    // table. On Stock -- 1,633 rows in production -- typing a six-character
    // item name did that six times, and the typing itself stutters because
    // the render blocks the main thread between keystrokes. The mobile shell
    // has had a debounce since it was written; the desktop never got one.
    //
    // A WeakMap keyed on the input element, so each box has its own timer and
    // two open dialogs cannot cancel each other's. WeakMap rather than a
    // plain object because entries then disappear with the elements when a
    // dialog's markup is replaced, instead of accumulating.
    _filterTimers: new WeakMap(),

    debouncedFilter(el, fn, wait) {
      if (typeof fn !== 'function') return;
      if (!el) { fn(); return; }
      clearTimeout(App.Utils._filterTimers.get(el));
      App.Utils._filterTimers.set(el, setTimeout(fn, wait || 200));
    },

    // ── Table load states (UX-001) ───────────────────────────────────────
    //
    // Twenty-four table loaders wrote a "Loading ..." row into a tbody and
    // then, on failure, showed a toast and returned. The toast vanishes after
    // a few seconds; the row does not. So a failed load left a table saying
    // it was loading, permanently, and the only visible evidence of the
    // failure disappeared on its own. A user could sit in front of "Loading
    // Clients..." indefinitely with nothing to click and no reason to think
    // anything was wrong.
    //
    // These two helpers make the failure state as durable as the loading
    // state, and give it the one thing the user actually wants: a way to try
    // again without reloading the page.

    /** Placeholder row while a table's data is in flight. */
    tableLoading(tbody, colspan, label) {
      const el = typeof tbody === 'string' ? document.getElementById(tbody) : tbody;
      if (!el) return;
      // Remembered so tableError can span the same columns without every
      // caller having to pass the count a second time -- and get it wrong.
      el.dataset.loadColspan = String(colspan);
      el.innerHTML =
        `<tr><td colspan="${colspan}" class="text-center p-4 text-muted">` +
        `<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>` +
        `${escapeHtml(label || 'Loading…')}</td></tr>`;
    },

    /**
     * Error row replacing the placeholder, with a Retry button.
     *
     * `retry` is stored rather than inlined into an onclick attribute: the
     * markup here interpolates a server-supplied message, and an inline
     * handler beside interpolated text is the shape that turns a message into
     * script (SEC-004).
     */
    tableError(tbody, message, retry) {
      const el = typeof tbody === 'string' ? document.getElementById(tbody) : tbody;
      if (!el) return;
      const colspan = el.dataset.loadColspan || 1;
      const text = escapeHtml(
        message || 'Could not load this data.',
      );
      el.innerHTML =
        `<tr><td colspan="${colspan}" class="text-center p-4">` +
        `<div class="text-danger mb-2">` +
        `<i class="bi bi-exclamation-triangle me-1" aria-hidden="true"></i>${text}</div>` +
        `<button type="button" class="btn btn-sm btn-outline-secondary" ` +
        `data-action="retry-table-load">Retry</button></td></tr>`;
      // role="alert" so a screen reader is told the load failed rather than
      // being left on a table that silently stopped changing.
      const cell = el.querySelector('td');
      if (cell) cell.setAttribute('role', 'alert');

      const button = el.querySelector('[data-action="retry-table-load"]');
      if (button && typeof retry === 'function') {
        button.addEventListener('click', () => {
          App.Utils.tableLoading(el, colspan, 'Retrying…');
          retry();
        });
      } else if (button) {
        // No retry available: do not show a button that does nothing.
        button.remove();
      }
    },

    // `link` -- {type, value?} per App.Notify.NAV -- makes the resulting
    // bell notification clickable-to-navigate straight to the form/list
    // the action affected.
    showToast(message, isError = false, link = null) {
      if (App.Notify && typeof App.Notify.add === 'function') {
        App.Notify.add(message, isError, { link });
      }
      const toastEl = document.getElementById('systemToast');
      const msgEl = document.getElementById('toastMessage');
      if (msgEl) msgEl.innerText = message || '';
      if (!toastEl) {
        console[isError ? 'error' : 'log'](message);
        return;
      }

      toastEl.classList.remove('bg-success', 'bg-danger');
      toastEl.classList.add(isError ? 'bg-danger' : 'bg-success');

      if (typeof bootstrap !== 'undefined') {
        // Long enough to be read: an error that says what to do next, or a
        // save that warns of something, doesn't fit in the three seconds of
        // "Bill saved." Without the fade, whose end would still reach a toast
        // this one has replaced.
        bootstrap.Toast.getInstance(toastEl)?.dispose();
        const delay = Math.max(3000, String(message || '').length * 70);
        new bootstrap.Toast(toastEl, { animation: false, delay }).show();
      }
    },

    // Which copy of a saved record a form was filled from. It goes back with
    // the save, and the server refuses the save if somebody has changed the
    // record since: the form would put the old values back over theirs.
    // Called as the form is filled, with the record it is filled from --
    // never as it is saved, when the list behind may have been read again.
    // A new record has no version.
    keepVersion(formId, record, name = 'expectedVersion') {
      const form = document.getElementById(formId);
      if (!form) return;
      let field = form.querySelector(`input[name="${name}"]`);
      if (!field) {
        field = document.createElement('input');
        field.type = 'hidden';
        field.name = name;
        form.append(field);
      }
      field.value = record?.version || '';
    },

    // Shows a saved record's own value in a <select>, adding it to the list
    // when it isn't there: the list may not have loaded, the entry may have
    // been deleted since, or it never was on it (the phone lets a dispatch
    // take any client name). Assigned without an option the box just goes
    // blank, and the next Save stores the blank over the record.
    setSavedChoice(selectEl, value, label) {
      if (!selectEl) return;
      const saved = String(value || '').trim();
      const options = Array.from(selectEl.options);
      const known = options.find(o => o.value === saved) || options.find(o => this.sameText(o.value, saved));
      if (!known && saved) selectEl.add(new Option(label || this.formatNameCase(saved), saved));
      selectEl.value = known ? known.value : saved;
      if (window.jQuery?.fn?.select2 && window.jQuery(selectEl).data('select2'))
        window.jQuery(selectEl).trigger('change.select2');
    },

    // What to ask before a return, a wastage note or an issue is saved with a
    // date far from today, or '' when there is nothing to ask. A date box
    // moves on by itself: "26" and then a "2", with the "1" of December
    // missed, is 26 February, and an issue saved like that is older than the
    // counts since and takes nothing off the stock. `saved` is the date the
    // record already has -- keeping it is nothing to ask about.
    farDateQuestion(what, date, saved = '') {
      const DAYS_BACK = 31;
      // The server refuses a year typed as "26" (0026) and says why.
      if (!date || date === saved || date < '2000') return '';
      const days = Math.round((Date.parse(todayIso()) - Date.parse(date)) / 86400000);
      if (!(days > DAYS_BACK || days < 0)) return '';
      const shown = date.split('-').reverse().join('/');
      const away = Math.abs(days) === 1 ? '1 day' : `${Math.abs(days)} days`;
      return days < 0
        ? `The ${what} date is ${shown}, ${away} from now. Save it with this date?`
        : `The ${what} date is ${shown}, ${away} ago. Save it with this date?\n\n`
          + 'The stock of an item counted since then will not change.';
    },

    confirmAction(message, callback) {
      const msgText = document.getElementById('confirmMessageText');
      if (msgText) {
        msgText.style.whiteSpace = 'pre-line';
        msgText.innerText = message;
      }
      App.State.confirmCallback = callback;

      const el = document.getElementById('confirmModal');
      if (!el || typeof bootstrap === 'undefined') return;

      const existing = bootstrap.Modal.getInstance(el);
      if (existing) existing.dispose();

      rememberFocusForModal(el);
      const isNested = Array.from(document.querySelectorAll('.modal.show')).some(m => m !== el);
      new bootstrap.Modal(el, { backdrop: isNested ? false : true, keyboard: !isNested }).show();
    },

    // A picked photo as a JPEG data: URL no larger than maxDim on its long
    // side -- what the phone's MApp.Util.resizeImageToBase64 does, so a photo
    // taken on either is the same size.
    // A photo shrunk to at most `maxDim` px on its longest side, as a JPEG
    // data: URL. The phone's MApp.Util.resizeImageToBase64 takes the same
    // steps; see there for why: a camera photo is no longer read into a
    // data: URL and decoded at full size on the main thread (48-190 MB for
    // 12-48 MP), it is decoded straight to about `maxDim` off it.
    async resizeImageFile(file, maxDim) {
      if (!file || !String(file.type || '').startsWith('image/')) {
        throw new Error('Please choose an image file.');
      }
      const frame = await this._jpegFrameSize(file);
      let source = null;
      let release = () => {};
      if (typeof createImageBitmap === 'function') {
        const options = { imageOrientation: 'from-image', resizeQuality: 'high' };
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
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        canvas.width = 0;
        canvas.height = 0;
        return dataUrl;
      } finally {
        release();
      }
    },

    // Width and height from a JPEG's frame header, read from its first
    // 256 KB without decoding it; null when it is not a JPEG or the header
    // lies further in (MApp.Util._jpegFrameSize on the phone).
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

    // Placeholder for a module not yet ported this round -- keeps a Quick
    // Action / nav click from throwing instead of silently doing nothing.
    notPortedYet(feature) {
      this.showToast(`${feature || 'This feature'} isn't wired up yet.`, true);
    },

    setFieldValues(fields) {
      Object.entries(fields).forEach(([id, val]) => {
        const el = document.getElementById(id);
        if (el) el.value = val;
      });
    },

    // Toggles an edit modal's footer between its two states, shared by
    // every module's openCreateModal (isEditMode=false) and
    // openEditModal (isEditMode=true) pair:
    //   - Add New: Cancel (discard, close) + a Save/Create-labeled submit
    //     button.
    //   - Edit: Exit (App.Nav.exit -- warns before discarding unsaved
    //     edits) + a submit button labeled per submitLabel. Exit is the
    //     intended close path from edit mode so Prev/Next keeps working
    //     without the operator losing their place.
    // Centralized so this toggle doesn't drift into slightly different
    // shapes across every modal that uses it.
    setFormButtonsForMode(cancelBtnId, exitBtnId, submitBtnId, isEditMode, submitLabel) {
      const cancelBtn = document.getElementById(cancelBtnId);
      const exitBtn = document.getElementById(exitBtnId);
      const submitBtn = document.getElementById(submitBtnId);
      if (cancelBtn) cancelBtn.style.display = isEditMode ? 'none' : '';
      if (exitBtn) exitBtn.style.display = isEditMode ? '' : 'none';
      if (submitBtn && submitLabel !== undefined) submitBtn.innerText = submitLabel;
    },

    // Removes the closest <tr> a button lives in, unless it's the last
    // remaining row in that <tbody> (a vendor-rows/component-rows table
    // must always keep at least one row to add into).
    removeRow(buttonEl) {
      const row = buttonEl?.closest('tr');
      const tbody = buttonEl?.closest('tbody');
      if (row && tbody && $$('tr', tbody).length > 1) {
        row.remove();
      }
    },

    // Fills #formContact from Vendor Master (preferred) or, failing that,
    // the most recent PO that used this vendor -- so a vendor picked by
    // free-text (Select2 tags:true) before Vendor Master even lists them
    // still gets a contact prefilled if any past PO recorded one.
    updateVendorContact(vendorName) {
      const contactEl = document.getElementById('formContact');
      if (!contactEl) return;
      const vendor = (App.State.globalVendors || []).find(
        v => App.Utils.sameText(v.name, vendorName) && v.contact
      );
      if (vendor) {
        contactEl.value = vendor.contact;
        return;
      }
      const match = App.State.globalPOs.find(
        po => App.Utils.sameText(po.vendor, vendorName) && po.contact
      );
      contactEl.value = match?.contact || '';
    },

    // Sizes that actually exist for a given item name in Item Master, so
    // PO/Bill size pickers can be filtered to valid sizes for the item just
    // entered. Returns [] if the name doesn't match any known item.
    getSizesForItemName(name) {
      const nameLower = String(name || '').trim().toLowerCase();
      if (!nameLower) return [];
      const sizes = new Set();
      (App.State.globalItems || []).forEach(item => {
        if (String(item.name || '').trim().toLowerCase() === nameLower && item.size) {
          sizes.add(item.size);
        }
      });
      return [...sizes];
    },

    // Filters a row's per-row size <datalist> to the sizes valid for the
    // entered item name, falling back to the full size list for unrecognized
    // item names (so registering a brand-new item via PO/Bill still works).
    // The size itself is not touched: this also runs on a saved record just
    // opened, and an item kept both with and without a size would be moved
    // from one to the other by saving it. See followItemSize.
    applyDependentSizeList(nameInput, sizeListSelector) {
      const row = nameInput.closest('tr');
      if (!row) return;
      const sizeInput = row.querySelector(sizeListSelector);
      const datalist = row.querySelector('datalist.row-size-list');
      if (!sizeInput || !datalist) return;

      const name = nameInput.value.trim();
      let sizes = App.Utils.getSizesForItemName(name);
      if (!sizes.length) {
        sizes = [...new Set((App.State.globalItems || []).map(i => i.size).filter(Boolean))];
      }

      datalist.innerHTML = sizes.map(s => `<option value="${escapeHtml(s)}">`).join('');
    },

    // Keeps a line's size with its item, as either is typed. An item is its
    // name and its size together: "Rim Black" left with the 24 of "Rim" books
    // the goods to a new item nobody meant to create.
    //
    // A size belongs to the item it was typed or saved for. Another item
    // keeps it only if it comes in that size; a name not in Items Master
    // keeps it as well, since it may be half typed or new. Otherwise the line
    // takes the one size the item comes in, or none if there is a choice to
    // make -- and "no size" is one of the choices.
    followItemSize(triggerEl, nameSelector, sizeSelector) {
      const row = triggerEl.closest('tr');
      const nameInput = row?.querySelector(nameSelector);
      const sizeInput = row?.querySelector(sizeSelector);
      if (!nameInput || !sizeInput) return;

      const k = v => String(v || '').trim().toLowerCase();
      const name = k(nameInput.value);
      if (triggerEl === sizeInput) {
        sizeInput.dataset.ownSize = sizeInput.value.trim();
        sizeInput.dataset.ownFor = name;
      }
      if (triggerEl !== nameInput) return;

      // What the row was opened with, until the operator types a size.
      const own = sizeInput.dataset.ownSize ?? sizeInput.defaultValue;
      const ownFor = sizeInput.dataset.ownFor ?? k(nameInput.defaultValue);
      const versions = (App.State.globalItems || []).filter(i => k(i.name) === name);
      const sizes = new Set(versions.map(i => k(i.size)));
      const keep = name === ownFor || (own && (!ownFor || !sizes.size || sizes.has(k(own))));
      sizeInput.value = keep ? own : (sizes.size === 1 ? versions[0].size || '' : '');
    },

    // The Items Master record for a name + size, or undefined.
    // The small copy of a photo a list shows at 32-48 px
    // (items_service.photo_thumbnail): about a tenth of the bytes and a
    // twentieth of the memory of the whole photo, which the viewer still
    // opens. Anything that is not an ERP photo address is left as it is.
    photoThumbUrl(url) {
      const s = String(url || '');
      if (!/^\/erp\/(item|pool)-photo\/\d+/.test(s)) return s;
      return `${s}${s.includes('?') ? '&' : '?'}size=thumb`;
    },

    findItemRecord(name, size) {
      const k = v => String(v || '').trim().toLowerCase();
      return (App.State.globalItems || []).find(i =>
        k(i.name) === k(name) && k(i.size) === k(size));
    },

    // How many of an item's Base Unit one `unitName` makes -- the rule
    // units_service.convert_qty_to_base_unit saves by: a factor ratio
    // within one family, Weight -> Count through the item's weight per Base
    // Unit, and a unit the Units master doesn't know counted as one Base
    // Unit. null when the two can't be converted.
    baseUnitsPer(unitName, item) {
      const k = v => String(v || '').trim().toLowerCase();
      const units = App.State.globalUnits || [];
      const find = name => units.find(u => k(u.unitName) === k(name));
      const base = find((item && item.baseUnit) || 'Pcs') || { family: 'Count', factorToBase: 1 };
      const from = find(unitName) || { family: base.family, factorToBase: 1 };
      if (from.family === base.family) {
        return Number(from.factorToBase) / (Number(base.factorToBase) || 1);
      }
      const weight = Number(item && item.weightPerBaseUnit) || 0;
      if (from.family === 'Weight' && base.family === 'Count' && weight > 0) {
        return Number(from.factorToBase) / weight;
      }
      return null;
    },

    // What a quantity of a Warehouse Pool item converts by: always to pieces,
    // whatever Base Unit its name has in Items Master, `item`. Mirrors
    // items_service.pool_unit_info.
    poolUnitItem(item) {
      const weight = Number(item && item.weightPerBaseUnit) || 0;
      const perBase = weight && App.Utils.baseUnitsPer(item.baseUnit || 'Pcs', { baseUnit: 'Pcs' });
      return { baseUnit: 'Pcs', weightPerBaseUnit: perBase ? weight / perBase : 0 };
    },

    // A suggested rate brought into the unit a line is in. `source` is
    // { rate, unit, perBase }: a figure as quoted, the unit it was quoted
    // in, and its rate per Base Unit (ratePerBaseUnit, from the server).
    // In its own unit it comes back untouched; with no `unit`, per Base
    // Unit. null when the units can't be converted -- no rate is better
    // than one in the wrong unit.
    rateInUnit(source, unit, item) {
      if (!source) return null;
      const k = v => String(v || '').trim().toLowerCase();
      const perBase = source.perBase !== undefined && source.perBase !== null
        ? Number(source.perBase) : Number(source.rate);
      if (!unit) return Math.round(perBase * 10000) / 10000;
      if (k(unit) === k(source.unit)) return Number(source.rate);
      const per = App.Utils.baseUnitsPer(unit, item);
      if (per === null || !(per > 0)) return null;
      return Math.round(perBase * per * 10000) / 10000;
    },

    // Puts a suggestion for a line -- its narration, its rate -- in `input`,
    // or takes the last one out when there is none ('') for the item and
    // vendor the line has now. Only over an empty box or an earlier
    // suggestion: what was typed, or saved with the line, is the operator's.
    // The mark is what tells the two apart, so typing has to clear it.
    suggest(input, value) {
      if (input.value.trim() !== '' && input.dataset.suggested !== '1') return;
      input.value = value;
      if (value === '') delete input.dataset.suggested;
      else input.dataset.suggested = '1';
    },

    // Runs `handler` with the value the operator picks in a select. Select2
    // reports a pick through jQuery alone, which a plain `change` listener
    // never hears, and the `change` it triggers there also fires when a
    // saved record is opened or the list is rebuilt -- neither is a pick.
    onPick(id, handler) {
      const select = document.getElementById(id);
      if (!select) return;
      select.addEventListener('change', () => handler(select.value));
      if (window.jQuery) window.jQuery(select).on('select2:select', () => handler(select.value));
    },

    // What a row's quantity comes to in its item's Base Unit -- "= 28800
    // Pcs" -- whenever it is entered in a unit that converts; '' otherwise.
    unitHintText(item, qty, unit) {
      if (!item || !unit) return '';
      const baseUnit = item.baseUnit || 'Pcs';
      if (String(unit).trim().toLowerCase() === baseUnit.trim().toLowerCase()) return '';
      const per = App.Utils.baseUnitsPer(unit, item);
      if (per === null || per === 1) return '';
      const n = toNumber(qty);
      return n > 0
        ? `= ${formatQty(n * per)} ${baseUnit}`
        : `1 ${String(unit).trim()} = ${formatQty(per)} ${baseUnit}`;
    },

    // Keeps a row's "= N Pcs" line (data-role="unit-conv-hint", under its
    // quantity) in step with its item, quantity and unit.
    refreshUnitHint(row, nameSelector, sizeSelector, qtySelector, unitItem = App.Utils.findItemRecord) {
      if (!row) return;
      const qtyInput = row.querySelector(qtySelector);
      if (!qtyInput) return;
      const name = row.querySelector(nameSelector)?.value?.trim() || '';
      const size = row.querySelector(sizeSelector)?.value?.trim() || '';
      const unit = row.querySelector('.item-unit')?.value?.trim() || '';
      const text = App.Utils.unitHintText(unitItem(name, size), qtyInput.value, unit);
      let hint = row.querySelector('[data-role="unit-conv-hint"]');
      if (!hint) {
        if (!text) return;
        hint = document.createElement('div');
        hint.className = 'form-text unit-conv-hint';
        hint.dataset.role = 'unit-conv-hint';
        qtyInput.insertAdjacentElement('afterend', hint);
      }
      hint.textContent = text;
    },

    // A PO/Bill row's Unit is its item's Base Unit, and only the operator
    // changes it: a quantity and rate are read in another unit only when
    // someone picked that unit on the row. Choosing a different item puts
    // the row back on that item's Base Unit; a row opened from a saved
    // document (getRowHtml stamps data-unit-item) keeps its saved unit
    // until then.
    //
    // It used to take the item's Purchase Unit, which every save rewrites
    // to the unit its line used -- so the same spoke defaulted to Gross on
    // one bill and to Pcs on the next, and one bill typed in pieces turned
    // the next PO to pieces too.
    //
    // A name not in Items Master has no unit to give, so the row goes back
    // to the one it was opened with or the operator picked. The unit of the
    // item before it used to stay: "Spoke Nipple", typed past "Spoke", was
    // put on file in Gross.
    applyDefaultBaseUnit(triggerEl, nameSelector, sizeSelector, unitSelector) {
      const row = triggerEl.closest('tr');
      if (!row) return;
      const unitInput = row.querySelector(unitSelector);
      const nameInput = row.querySelector(nameSelector);
      if (!unitInput || !nameInput) return;

      const name = nameInput.value.trim();
      const sizeInput = row.querySelector(sizeSelector);
      const size = sizeInput ? sizeInput.value.trim() : '';
      const key = App.Utils.itemUnitKey(name, size);
      if (triggerEl === unitInput) {
        unitInput.dataset.ownUnit = unitInput.value.trim();
        row.dataset.unitItem = key;
        return;
      }

      const own = unitInput.dataset.ownUnit ?? unitInput.defaultValue;
      const item = name && row.dataset.unitItem !== key ? App.Utils.findItemRecord(name, size) : null;
      unitInput.value = item ? item.baseUnit || 'Pcs' : own;
    },

    // The data-unit-item stamp of a row: the item its own unit is for, the
    // one it was saved with or the operator picked (applyDefaultBaseUnit).
    itemUnitKey(name, size) {
      return `${String(name || '').trim().toLowerCase()}|${String(size || '').trim().toLowerCase()}`;
    },

    // Whether a line still, or again, has the item it was opened with. A
    // name typed over and put back leaves the line as it was saved.
    onSavedItem(nameInput, sizeInput) {
      return !!nameInput.defaultValue && App.Utils.itemUnitKey(nameInput.value, sizeInput.value)
        === App.Utils.itemUnitKey(nameInput.defaultValue, sizeInput.defaultValue);
    },

    // Aggregates outstanding (ordered - billed) quantity per item (name+size)
    // across all open POs, so Item Master / Item Ledger / search can all
    // share one source of truth. Returns a Map keyed by "name|size"
    // (lowercased) -> { qty, poNumbers: Set }. Safe before PO/Bill are
    // ported -- App.State.globalPOs starts as an empty array, so the loop
    // body (including the App.Bill._getBilledQty call PO/Bill's own round
    // will make real) never runs.
    getPendingByItem() {
      // Shared with MApp (print-templates.js): the Item Ledger prints this
      // and both shells must agree on what is still owed.
      return PrintTemplates.pendingByItem(App.State.globalPOs, App.State.globalBills);
    },

    // Case/whitespace-insensitive equality for name-like fields (vendor,
    // item, contractor, ... names) -- "SEAT"/"seat"/"Seat" are the same
    // real-world thing. Use instead of === wherever two user-typed/stored
    // strings are compared this way (not for programmatic IDs/enums).
    sameText(a, b) {
      return String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();
    },

    // What an edit keeps: a saved lot or dispatch holds on to its own rate
    // unless its contractor changes (save_production, save_dispatch). 0 means
    // it has none to keep, so the rate card decides. The cost hints use this
    // so they show what the save will do, not what today's card says.
    keptRate(savedContractor, savedRate, contractor) {
      return this.sameText(savedContractor, contractor) ? toNumber(savedRate) : 0;
    },

    // Display casing for name-like fields (Assigned By/To, ...) so
    // "ANIL"/"anil"/"Anil" -- all the same real contractor per sameText --
    // render identically instead of as visibly different strings. First
    // letter capital, rest lowercase; does not touch what's stored/saved.
    formatNameCase(text) {
      const s = String(text == null ? '' : text).trim();
      return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
    },

    // Same real color, ignoring case/whitespace -- a color name reaches the
    // browser from several independent places (Color Master, a recipe's
    // Color Sub-Group, a Warehouse Pool bucket, a saved lot's Color
    // Breakdown), and "Blue"/"BLUE"/"blue" is one color in every one of them.
    sameColor(a, b) {
      return this.sameText(a, b);
    },

    // True when a component row's Color Sub-Group is the COMMON sentinel
    // rather than a real color name.
    isCommonColorGroup(colorGroup) {
      return String(colorGroup == null ? '' : colorGroup).trim().toUpperCase() === 'COMMON';
    },

    // Keyword search: every whitespace-split keyword must appear somewhere
    // in the haystack, regardless of order.
    matchesKeywords(haystack, term) {
      const keywords = String(term || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
      if (!keywords.length) return true;
      const text = String(haystack || '').toLowerCase();
      return keywords.every(kw => text.includes(kw));
    },

    // Select2 matcher using keyword search -- pass as `matcher:` in any
    // Select2 config to replace the default substring match with
    // multi-word keyword matching.
    select2Matcher(params, data) {
      if (!params.term) return data;
      return App.Utils.matchesKeywords(data.text, params.term) ? data : null;
    },

    // Helper to resolve select2 dropdownParent container (modal if inside one, else document.body)
    select2DropdownParent(target) {
      if (!target) return window.jQuery ? window.jQuery(document.body) : document.body;
      const $target = window.jQuery ? window.jQuery(target) : null;
      if (!$target || !$target.length) return window.jQuery ? window.jQuery(document.body) : document.body;
      const $modal = $target.closest ? $target.closest('.modal') : null;
      return ($modal && $modal.length) ? $modal : window.jQuery(document.body);
    },

    // Fixed bicycle-size categories a Process's Output Item Name may embed
    // (e.g. "Painted Frame Ford 14 inch D/Gaddi"). Output Item Name is the
    // only place size is recorded on a Process, so it's matched as a
    // substring rather than read from a dedicated column.
    PROCESS_SIZE_LIST: ['12 inch', '14 inch', '16 inch', '20 inch', '24 inch', '26 inch'],

    // Returns the size token found in text (e.g. a Process's Output Item
    // Name), or 'General' if none of PROCESS_SIZE_LIST appears in it.
    getSizeFromOutputItemName(text) {
      const lower = String(text || '').toLowerCase();
      return this.PROCESS_SIZE_LIST.find(s => lower.includes(s)) || 'General';
    },

    // Returns the Model Master name found in text (e.g. a Process's Output
    // Item Name), or 'General' if none of the current models appears in
    // it. Models are read live from App.State.globalModels (not a fixed
    // list like PROCESS_SIZE_LIST) since new models can be added in Model
    // Master at any time. Longest name first, so a multi-word model (e.g.
    // "Eagle Pro") wins over a shorter one that's also a substring of it
    // (e.g. "Eagle").
    getModelFromOutputItemName(text) {
      const lower = String(text || '').toLowerCase();
      const models = [...(App.State.globalModels || [])].sort((a, b) => String(b.name || '').length - String(a.name || '').length);
      const match = models.find(m => m.name && lower.includes(String(m.name).toLowerCase()));
      return match ? match.name : 'General';
    },

    // Auto-selects a <select>'s only remaining real option (any option
    // besides a blank-value placeholder) once filtering/cascading has
    // narrowed it down to exactly one choice. Never overrides a value the
    // select already holds, and intentionally does NOT dispatch a
    // 'change' event -- callers that need to cascade into a dependent
    // dropdown read select.value right after calling this and pass it
    // along themselves. Returns true if it changed the value.
    autoSelectOnlyOption(selectEl) {
      if (!selectEl || selectEl.value) return false;
      const realOptions = Array.from(selectEl.options).filter(o => o.value !== '');
      if (realOptions.length !== 1) return false;
      selectEl.value = realOptions[0].value;
      if (window.jQuery?.fn?.select2 && window.jQuery(selectEl).data('select2'))
        window.jQuery(selectEl).trigger('change.select2');
      return true;
    },

    // Every list's date window, keyed by module.
    //
    // One store rather than two State keys per module: eight lists want a
    // window, and sixteen near-identical keys is sixteen chances for one to
    // be reset in a place the others are not. Reading a key that was never
    // set gives an empty window, which means "show everything" -- so a
    // module that has not opted in behaves exactly as it did.
    dateRange(key) {
      const all = App.State.dateRanges || (App.State.dateRanges = {});
      return all[key] || (all[key] = { from: '', to: '' });
    },

    // Pulls the two inputs into the store and reports the window. Called by
    // each module's own filterByDateRange, which then re-runs its filters --
    // the store does not know how to re-render anything, deliberately.
    readDateRange(key, fromId, toId) {
      const range = this.dateRange(key);
      range.from = document.getElementById(fromId)?.value || '';
      range.to = document.getElementById(toId)?.value || '';
      return range;
    },

    clearDateRange(key, fromId, toId) {
      const fromEl = document.getElementById(fromId);
      const toEl = document.getElementById(toId);
      if (fromEl) fromEl.value = '';
      if (toEl) toEl.value = '';
      return this.readDateRange(key, fromId, toId);
    },

    // Is this record's date inside the [from, to] window?
    //
    // One predicate for every module's date-range filter. The modules that
    // had any date filter at all had an EXACT-match one ("show me the 4th"),
    // which answers a question nobody asks of a ledger -- the real question
    // is "this week", "last month", "since the audit".
    //
    // Both ends are inclusive and either may be blank, so a half-open range
    // ("everything since the 1st") is expressed by leaving the other end
    // empty rather than by picking an arbitrary far date.
    //
    // Compared as YYYY-MM-DD strings, which sort lexicographically in date
    // order -- no Date objects, so no timezone can shift a record across a
    // boundary. dateToInputValue is the same conversion the single-date
    // filters already use, so a record that matched one matches this.
    //
    // An undated record is OUT whenever a window is set: it cannot be shown
    // to fall inside one, and quietly including it would inflate every
    // filtered total. With no window set, everything passes untouched.
    inDateRange(rawIso, display, from, to) {
      // Lives in api.js now -- MApp filters by date too and there must be
      // one answer to "is this row in the period".
      return inDateRange(rawIso, display, from, to);
    },

    // Clamps a requested page number to a valid range for the given item count.
    clampPage(page, totalItems, rowsPerPage) {
      const totalPages = Math.max(1, Math.ceil(totalItems / rowsPerPage));
      return Math.max(1, Math.min(totalPages, toNumber(page, 1)));
    },

    // Renders a "Showing X-Y of Z" label + Bootstrap pagination control.
    // actionName is the data-action value the delegated click handler
    // (bindGlobalEvents, below) dispatches on click.
    renderPagination(containerId, totalItems, currentPage, rowsPerPage, actionName, label = 'Records') {
      const container = document.getElementById(containerId);
      if (!container) return;

      if (!totalItems) {
        container.innerHTML = '';
        // The case most worth announcing: a filter that matched nothing
        // leaves an empty table and, without this, complete silence.
        App.Utils.announce(`No ${label.toLowerCase()} found`);
        return;
      }

      const totalPages = Math.ceil(totalItems / rowsPerPage);
      const startItem = (currentPage - 1) * rowsPerPage + 1;
      const endItem = Math.min(currentPage * rowsPerPage, totalItems);

      // The same sentence the sighted user reads off the summary line, said
      // out loud (A11Y-005). Every module funnels through here, so one call
      // covers loads, filters, sorts and page changes across all 12 tables
      // -- and it cannot drift from what is on screen, because it IS what is
      // on screen.
      App.Utils.announce(`Showing ${startItem} to ${endItem} of ${totalItems} ${label}`);

      let html = `<span class="text-secondary fw-bold">Showing ${startItem}–${endItem} of ${totalItems} ${label}</span>`;

      if (totalPages > 1) {
        html += `<ul class="pagination pagination-sm mb-0 shadow-sm">
          <li class="page-item ${currentPage === 1 ? 'disabled' : ''}">
            <button class="page-link text-dark" data-action="${actionName}" data-page="${currentPage - 1}">Prev</button>
          </li>`;

        let ellipsisLeft = false;
        let ellipsisRight = false;

        for (let i = 1; i <= totalPages; i++) {
          if (i === 1 || i === totalPages || (i >= currentPage - 1 && i <= currentPage + 1)) {
            const active = currentPage === i;
            html += `<li class="page-item ${active ? 'active' : ''}">
              <button class="page-link ${active ? 'bg-info border-info text-dark' : 'text-dark'}"
                      data-action="${actionName}" data-page="${i}">${i}</button>
            </li>`;
          } else if (currentPage > i && !ellipsisLeft) {
            html += '<li class="page-item disabled"><span class="page-link text-muted">…</span></li>';
            ellipsisLeft = true;
          } else if (i > currentPage && !ellipsisRight && totalPages > i) {
            html += '<li class="page-item disabled"><span class="page-link text-muted">…</span></li>';
            ellipsisRight = true;
          }
        }

        html += `<li class="page-item ${currentPage === totalPages ? 'disabled' : ''}">
          <button class="page-link text-dark" data-action="${actionName}" data-page="${currentPage + 1}">Next</button>
        </li></ul>`;
      }

      container.innerHTML = html;
    }
  },

  // ── Keyword suggestions under a free-text box ───────────────────────────
  // The Item boxes on Return Goods and Log Wastage. The browser's datalist
  // matched what was typed as one piece, so "26 rim" never found Rim in size
  // 26 and "frame 20" never found Painted Frame 20. Here every word typed
  // must appear somewhere in the item (its name, its size, the processes that
  // make it) in any order: App.Utils.matchesKeywords, the rule every Select2
  // list here uses. The phone's pickers search the same way (MApp.Search).
  //
  // A box opts in with data-suggest="<source>". A row's size box can be named
  // with data-suggest-size="<selector>", and a pick then fills both. The box
  // stays free text. A pick fires `input`, so a row's sizes, unit and colours
  // follow exactly as they do for a typed name.
  KeywordSuggest: {
    MAX_SHOWN: 50,
    // name -> () => [{ value, label, size?, sub?, detail? }]. `detail` is
    // shown but not searched: "42 available" in the searched text would make
    // "20" match every item holding 20-something.
    _sources: {
      items: () => App.KeywordSuggest.itemOptions()
    },
    _input: null,
    _options: [],
    _matches: [],
    _active: -1,
    _menu: null,
    _picking: false,

    register(name, getOptions) {
      this._sources[name] = getOptions;
    },

    // Every Items Master item, one per name and size.
    itemOptions() {
      const seen = new Set();
      const options = [];
      (App.State.globalItems || []).forEach(item => {
        const name = String(item.name || '').trim();
        const size = String(item.size || '').trim();
        const key = App.Utils.itemUnitKey(name, size);
        if (!name || seen.has(key)) return;
        seen.add(key);
        options.push({ value: name, label: name, size });
      });
      const order = (a, b) => a.localeCompare(b, undefined, { numeric: true });
      return options.sort((a, b) => order(a.label, b.label) || order(a.size, b.size));
    },

    // The matches, best first. A word typed that starts a word in the item
    // counts for more than one found inside a word, and an item whose name
    // starts with the first word, or is exactly what was typed, comes first.
    // Equal scores keep the source's own order.
    search(options, term) {
      const words = this._words(term);
      if (!words.length) return options.slice();
      const typed = words.join(' ');
      const hits = [];
      options.forEach((option, i) => {
        const text = [option.label, option.size, option.sub].filter(Boolean).join(' ').toLowerCase();
        if (!App.Utils.matchesKeywords(text, typed)) return;
        const name = String(option.label || '').toLowerCase();
        let score = words.reduce((sum, w) => sum + (this._startsWord(text, w) ? 2 : 1), 0);
        if (name.startsWith(words[0])) score += 3;
        if (name === typed) score += 10;
        hits.push({ option, score, i });
      });
      return hits.sort((a, b) => b.score - a.score || a.i - b.i).map(h => h.option);
    },

    _words(term) {
      return String(term || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    },

    _startsWord(text, word) {
      for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
        if (at === 0 || !/[a-z0-9]/.test(text.charAt(at - 1))) return true;
      }
      return false;
    },

    // `text`, escaped, with each word typed in bold.
    _mark(text, words) {
      const s = String(text || '');
      const lower = s.toLowerCase();
      if (lower.length !== s.length) return escapeHtml(s);
      const hit = new Array(s.length).fill(false);
      words.forEach(w => {
        for (let at = lower.indexOf(w); at !== -1; at = lower.indexOf(w, at + 1)) {
          hit.fill(true, at, at + w.length);
        }
      });
      let html = '';
      for (let i = 0, j = 0; i < s.length; i = j) {
        while (j < s.length && hit[j] === hit[i]) j++;
        const part = escapeHtml(s.slice(i, j));
        html += hit[i] ? `<mark>${part}</mark>` : part;
      }
      return html;
    },

    // `first`: start on the best match, so Enter takes it -- after typing,
    // or ArrowDown. A click only shows the list.
    open(input, first) {
      if (input.disabled || input.readOnly) return;
      const source = this._sources[input.dataset.suggest];
      if (!source) return;
      if (this._input !== input) {
        this.close();
        this._input = input;
        this._options = source() || [];
      }
      this._matches = this.search(this._options, input.value);
      this._active = first && this._matches.length ? 0 : -1;
      this._render();
    },

    close() {
      if (this._menu) {
        this._menu.hidden = true;
        this._menu.innerHTML = '';
      }
      if (this._input) {
        this._input.setAttribute('aria-expanded', 'false');
        this._input.removeAttribute('aria-activedescendant');
      }
      this._input = null;
      this._options = [];
      this._matches = [];
      this._active = -1;
    },

    pick(index) {
      const option = this._matches[index];
      const input = this._input;
      if (!option || !input) return;
      this.close();
      input.value = option.value;
      const sizeSelector = input.dataset.suggestSize;
      const sizeInput = sizeSelector && option.size !== undefined
        ? input.closest('tr')?.querySelector(sizeSelector) : null;
      this._picking = true;
      try {
        if (sizeInput) {
          sizeInput.value = option.size;
          sizeInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } finally {
        this._picking = false;
      }
    },

    _shownCount() {
      return Math.min(this._matches.length, this.MAX_SHOWN);
    },

    _render() {
      const input = this._input;
      const words = this._words(input.value);
      const shown = this._matches.slice(0, this.MAX_SHOWN);
      let html = shown.map((o, i) => {
        const sub = [o.sub ? this._mark(o.sub, words) : '', o.detail ? escapeHtml(o.detail) : ''].filter(Boolean);
        return `<div class="kw-suggest-option${i === this._active ? ' active' : ''}" role="option" id="kwSuggestOpt${i}" data-index="${i}" aria-selected="${i === this._active}">
          <span class="kw-suggest-label">${this._mark(o.label, words)}</span>${o.size ? ` <span class="kw-suggest-size">Size ${this._mark(o.size, words)}</span>` : ''}
          ${sub.length ? `<div class="kw-suggest-sub">${sub.join(' · ')}</div>` : ''}
        </div>`;
      }).join('');
      if (!shown.length) {
        html = `<div class="kw-suggest-note">${this._options.length ? 'Nothing matches every word typed.' : 'Nothing to choose from.'}</div>`;
      } else if (this._matches.length > shown.length) {
        html += `<div class="kw-suggest-note">${shown.length} of ${this._matches.length} shown. Type another word to narrow them.</div>`;
      }

      const menu = this._menuEl();
      menu.innerHTML = html;
      menu.hidden = false;
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-autocomplete', 'list');
      input.setAttribute('aria-controls', menu.id);
      input.setAttribute('aria-expanded', 'true');
      this._showActive();
      this._place();
    },

    // Inside the dialog, not on <body>: the dialog keeps focus to itself.
    _menuEl() {
      if (!this._menu) {
        const menu = document.createElement('div');
        menu.id = 'kwSuggestMenu';
        menu.className = 'kw-suggest';
        menu.setAttribute('role', 'listbox');
        menu.hidden = true;
        // A press would take focus off the box, which closes the list
        // before the click could land.
        menu.addEventListener('mousedown', e => e.preventDefault());
        menu.addEventListener('click', e => {
          const option = e.target.closest('.kw-suggest-option');
          if (option) this.pick(Number(option.dataset.index));
        });
        this._menu = menu;
      }
      const host = this._input.closest('.modal') || document.body;
      if (this._menu.parentNode !== host) host.appendChild(this._menu);
      return this._menu;
    },

    _move(delta) {
      const count = this._shownCount();
      if (!count) return;
      this._active = this._active < 0
        ? (delta > 0 ? 0 : count - 1)
        : (this._active + delta + count) % count;
      this._showActive();
    },

    _showActive() {
      this._menu.querySelectorAll('.kw-suggest-option').forEach((el, i) => {
        el.classList.toggle('active', i === this._active);
        el.setAttribute('aria-selected', String(i === this._active));
      });
      if (this._active < 0) {
        this._input.removeAttribute('aria-activedescendant');
        return;
      }
      this._input.setAttribute('aria-activedescendant', `kwSuggestOpt${this._active}`);
      this._menu.querySelector('.kw-suggest-option.active')?.scrollIntoView?.({ block: 'nearest' });
    },

    // Fixed to the window, so a table's scroll box can't clip it; opens
    // upward when there is more room above the box than below.
    _place() {
      const input = this._input;
      if (!input || !this._menu) return;
      const r = input.getBoundingClientRect();
      if (!input.isConnected || r.bottom < 0 || r.top > window.innerHeight) {
        this.close();
        return;
      }
      const width = Math.min(Math.max(r.width, 320), window.innerWidth - 16);
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const up = below < 200 && above > below;
      const style = this._menu.style;
      style.width = `${width}px`;
      style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - width - 8))}px`;
      style.maxHeight = `${Math.min(320, up ? above : below)}px`;
      style.top = up ? '' : `${r.bottom + 2}px`;
      style.bottom = up ? `${window.innerHeight - r.top + 2}px` : '';
    },

    _onKeydown(e) {
      const input = e.target;
      if (!input.matches?.('input[data-suggest]')) return;
      const isOpen = this._input === input;
      switch (e.key) {
        case 'ArrowDown':
        case 'ArrowUp':
          e.preventDefault();
          if (isOpen) this._move(e.key === 'ArrowDown' ? 1 : -1);
          else this.open(input, true);
          break;
        case 'Enter':
          if (!isOpen) break;
          if (this._active >= 0) {
            // A pick, not a submit of the form around the box.
            e.preventDefault();
            e.stopPropagation();
            this.pick(this._active);
          } else {
            this.close();
          }
          break;
        case 'Escape':
          // Closes the list and not the dialog, as for Select2 above.
          if (!isOpen) break;
          e.preventDefault();
          e.stopPropagation();
          this.close();
          break;
        case 'Tab':
          if (isOpen) this.close();
          break;
        default:
      }
    },

    // Bound once, to the document, since rows come and go with every form
    // opened. Each listener goes through App rather than `this`, so it
    // reaches whichever App is current (the tests load core.js afresh for
    // every test, on one document). Keys are caught on the way down, before
    // the dialog or the form can act on Escape or Enter.
    listen() {
      const bound = Symbol.for('erp.keywordSuggest');
      if (document[bound]) return;
      document[bound] = true;
      const self = () => App.KeywordSuggest;
      document.addEventListener('input', e => {
        if (!self()._picking && e.target.matches?.('input[data-suggest]')) self().open(e.target, !!e.target.value.trim());
      });
      document.addEventListener('click', e => {
        if (e.target.matches?.('input[data-suggest]') && self()._input !== e.target) self().open(e.target, false);
      });
      document.addEventListener('keydown', e => self()._onKeydown(e), true);
      document.addEventListener('focusout', e => {
        if (e.target === self()._input) self().close();
      });
      document.addEventListener('scroll', e => {
        if (self()._input && !self()._menu?.contains(e.target)) self()._place();
      }, true);
      window.addEventListener('resize', () => self()._place());
      document.addEventListener('hide.bs.modal', () => self().close());
    }
  },

  // ── One-row list toolbars: the date button and the ⇅ sort menu ─────────
  //
  // Every ledger's toolbar is search · date · ⇅ · actions, on one row. It
  // used to carry an "on this date" box and a separate from-to range, both
  // applied at once, so a day left in one and a range in the other could
  // empty a list with nothing on screen saying why. With a grey hint line
  // under every control they also needed more than the 900px the toolbar
  // is given, and Sort wrapped onto a second row.
  //
  // The date control is built here from a placeholder in the partial:
  //   <div class="list-date" data-list="bill" data-module="Bill"
  //        data-noun="bills"></div>
  // data-list keys the shared window (App.Utils.dateRange) and names the
  // pop-up's inputs billDateFrom/billDateTo, so each module's own
  // filterByDateRange/clearDateRange keep working unchanged: this control
  // only ever writes those two inputs and then calls them. A single day is
  // a window whose two ends are the same date.
  //
  // The sort menu is a Bootstrap dropdown written into each partial,
  // because its choices differ per list:
  //   <div class="dropdown list-sort" data-list="bill" data-module="Bill"
  //        data-state="billSortBy" data-default="dateDesc" data-noun="bills">
  // with one .dropdown-item[data-sort] per order. Headers opt in with
  // th[data-sort-keys="dateDesc,dateAsc"] inside table[data-list="bill"]:
  // a first click picks the first key, the next click the other one. Both
  // go through the module's sortBy(), and both are redrawn after every
  // change, so the menu's tick and the header's arrow always agree.
  ListControls: {
    // Quick picks, in the order the pop-up lists them.
    PRESETS: [
      ['today', 'Today'],
      ['yesterday', 'Yesterday'],
      ['week', 'This week'],
      ['month', 'This month'],
      ['lastMonth', 'Last month']
    ],

    MONTHS: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],

    // Mounted sort menus by list: { el, module, state, def, noun }.
    _sorts: {},

    // The window a quick pick stands for, both ends inclusive. Worked out
    // on calendar days in UTC, never from a local time, so no timezone can
    // move an end across midnight; Date.UTC rolls day 0 and month -1 back
    // into the previous month and year. A week runs Monday to Sunday.
    presetRange(key, today = todayIso()) {
      const [y, m, d] = today.split('-').map(Number);
      const day = (yy, mm, dd) => new Date(Date.UTC(yy, mm, dd)).toISOString().slice(0, 10);
      const monday = d - ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7);
      switch (key) {
        case 'today': return { from: today, to: today };
        case 'yesterday': return { from: day(y, m - 1, d - 1), to: day(y, m - 1, d - 1) };
        case 'week': return { from: day(y, m - 1, monday), to: day(y, m - 1, monday + 6) };
        case 'month': return { from: day(y, m - 1, 1), to: day(y, m, 0) };
        case 'lastMonth': return { from: day(y, m - 2, 1), to: day(y, m - 1, 0) };
        default: return { from: '', to: '' };
      }
    },

    // Which quick pick a window is, or '' when it is none of them.
    presetFor(from, to, today = todayIso()) {
      if (!from || !to) return '';
      const hit = this.PRESETS.find(([key]) => {
        const r = this.presetRange(key, today);
        return r.from === from && r.to === to;
      });
      return hit ? hit[0] : '';
    },

    // What the date button says: the quick pick's name when the window is
    // one, otherwise the dates themselves, as short as they read clearly.
    label(from, to, today = todayIso()) {
      if (!from && !to) return 'All dates';
      const preset = this.presetFor(from, to, today);
      if (preset) return this.PRESETS.find(([key]) => key === preset)[1];

      const parts = iso => iso.split('-').map(Number);
      const full = iso => { const [y, m, d] = parts(iso); return `${d} ${this.MONTHS[m - 1]} ${y}`; };
      if (from && to) {
        if (from === to) return full(from);
        const [fy, fm, fd] = parts(from);
        const [ty, tm, td] = parts(to);
        if (from < to && fy === ty && fm === tm) return `${fd}–${td} ${this.MONTHS[tm - 1]} ${ty}`;
        if (from < to && fy === ty) return `${fd} ${this.MONTHS[fm - 1]} – ${td} ${this.MONTHS[tm - 1]} ${ty}`;
        return `${full(from)} – ${full(to)}`;
      }
      return from ? `From ${full(from)}` : `Up to ${full(to)}`;
    },

    mountAll(root = document) {
      root.querySelectorAll('.list-date[data-list]').forEach(el => this.mountDate(el));
      root.querySelectorAll('.list-sort[data-list]').forEach(el => this.mountSort(el));
    },

    // ── Date ──
    mountDate(el) {
      if (el.dataset.mounted) return;
      el.dataset.mounted = '1';
      const list = el.dataset.list;
      const id = part => `${list}Date${part}`;
      const presets = [...this.PRESETS, ['all', 'All dates']].map(([key, text]) =>
        `<button type="button" class="list-date-preset" data-preset="${key}" aria-pressed="false">${text}</button>`
      ).join('');

      // The menu sits beside its toggle, inside the group: Bootstrap looks
      // for a dropdown's menu among the toggle's siblings, and positions
      // it against the whole group (data-bs-reference="parent").
      el.innerHTML = `
        <div class="list-date-group">
          <button type="button" class="btn list-ctl list-date-btn" id="${id('Btn')}"
                  data-bs-toggle="dropdown" data-bs-auto-close="outside" data-bs-reference="parent"
                  aria-expanded="false" aria-haspopup="dialog" aria-controls="${id('Menu')}">
            <i class="bi bi-calendar3" aria-hidden="true"></i>
            <span class="list-date-label">All dates</span>
            <i class="bi bi-chevron-down list-date-caret" aria-hidden="true"></i>
          </button>
          <button type="button" class="btn list-ctl list-date-clear" title="Clear date filter"
                  aria-label="Clear date filter" hidden><i class="bi bi-x-lg" aria-hidden="true"></i></button>
          <div class="dropdown-menu list-menu list-date-menu" id="${id('Menu')}" role="dialog"
               aria-label="Filter ${el.dataset.noun || 'records'} by date">
            <div class="list-date-presets">${presets}</div>
            <label class="list-date-caption" for="${id('Day')}">Single day</label>
            <input type="date" class="form-control list-date-day" id="${id('Day')}">
            <span class="list-date-caption" id="${id('Between')}">Between</span>
            <div class="list-date-range" role="group" aria-labelledby="${id('Between')}">
              <input type="date" class="form-control" id="${id('From')}" aria-label="From">
              <span class="list-date-and">and</span>
              <input type="date" class="form-control" id="${id('To')}" aria-label="To">
            </div>
            <div class="list-date-foot">
              <button type="button" class="list-date-reset">Clear</button>
              <button type="button" class="btn btn-primary btn-sm list-date-done">Done</button>
            </div>
          </div>
        </div>`;

      const toggle = el.querySelector('.list-date-btn');
      const close = () => {
        if (window.bootstrap?.Dropdown) window.bootstrap.Dropdown.getOrCreateInstance(toggle).hide();
      };

      el.addEventListener('click', e => {
        const preset = e.target.closest('[data-preset]');
        if (preset) {
          const r = this.presetRange(preset.dataset.preset);
          this.applyDate(el, r.from, r.to);
          close();
          toggle.focus();
        } else if (e.target.closest('.list-date-clear')) {
          // The button hides itself, so focus goes back to the date button.
          this.clearDate(el);
          toggle.focus();
        } else if (e.target.closest('.list-date-reset')) {
          this.clearDate(el);
        } else if (e.target.closest('.list-date-done')) {
          close();
          toggle.focus();
        }
      });

      el.addEventListener('change', e => {
        if (e.target.id === id('Day')) {
          this.applyDate(el, e.target.value, e.target.value);
        } else if (e.target.id === id('From') || e.target.id === id('To')) {
          App[el.dataset.module]?.filterByDateRange();
          this.syncDate(list);
        }
      });

      this.syncDate(list);
    },

    applyDate(el, from, to) {
      const list = el.dataset.list;
      const fromEl = document.getElementById(`${list}DateFrom`);
      const toEl = document.getElementById(`${list}DateTo`);
      if (fromEl) fromEl.value = from;
      if (toEl) toEl.value = to;
      App[el.dataset.module]?.filterByDateRange();
      this.syncDate(list);
    },

    clearDate(el) {
      App[el.dataset.module]?.clearDateRange();
      this.syncDate(el.dataset.list);
    },

    // Redraws the button and the pop-up from the window store, the one
    // place a list's dates live.
    syncDate(list) {
      const el = document.querySelector(`.list-date[data-list="${list}"]`);
      if (!el || !el.dataset.mounted) return;
      const { from, to } = App.Utils.dateRange(list);
      const set = Boolean(from || to);
      const text = this.label(from, to);
      const input = part => document.getElementById(`${list}Date${part}`);

      el.classList.toggle('is-set', set);
      el.querySelector('.list-date-label').textContent = text;
      el.querySelector('.list-date-btn').setAttribute('aria-label',
        `Filter ${el.dataset.noun || 'records'} by date: ${text}`);
      el.querySelector('.list-date-clear').hidden = !set;
      input('Day').value = from && from === to ? from : '';
      input('From').value = from;
      input('To').value = to;

      const current = set ? this.presetFor(from, to) : 'all';
      el.querySelectorAll('[data-preset]').forEach(b =>
        b.setAttribute('aria-pressed', String(b.dataset.preset === current)));
    },

    // ── Sort ──
    mountSort(el) {
      if (el.dataset.mounted) return;
      el.dataset.mounted = '1';
      const list = el.dataset.list;
      this._sorts[list] = {
        el,
        module: el.dataset.module,
        state: el.dataset.state,
        def: el.dataset.default,
        noun: el.dataset.noun || 'records'
      };

      el.addEventListener('click', e => {
        const item = e.target.closest('[data-sort]');
        if (item) this.applySort(list, item.dataset.sort);
      });

      document.querySelectorAll(`table[data-list="${list}"] th[data-sort-keys]`)
        .forEach(th => this.wrapHeader(th, list));
      this.syncSort(list);
    },

    // Turns a header's label into a sort button. Anything else in the
    // header keeps its place: Production Log's column-filter funnels stay
    // buttons of their own beside it.
    wrapHeader(th, list) {
      if (th.querySelector('.th-sort-btn')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'th-sort-btn';
      Array.from(th.childNodes).forEach(node => {
        if (!(node.nodeType === 1 && node.classList.contains('th-filter-btn'))) btn.appendChild(node);
      });
      btn.title = `Sort by ${btn.textContent.trim()}`;
      const ind = document.createElement('i');
      ind.className = 'bi bi-arrow-down-up th-sort-ind';
      ind.setAttribute('aria-hidden', 'true');
      btn.appendChild(ind);
      th.insertBefore(btn, th.firstChild);
      th.classList.add('th-sortable');

      btn.addEventListener('click', () => {
        const keys = th.dataset.sortKeys.split(',');
        const current = App.State[this._sorts[list].state];
        this.applySort(list, current === keys[0] && keys[1] ? keys[1] : keys[0]);
      });
    },

    applySort(list, key) {
      const cfg = this._sorts[list];
      const mod = cfg && App[cfg.module];
      if (!mod || typeof mod.sortBy !== 'function') return;
      mod.sortBy(key);
      this.syncSort(list);
    },

    // Marks the current order in the menu, on the ⇅ button (highlighted
    // whenever it is not the list's default order) and on its column.
    syncSort(list) {
      const cfg = this._sorts[list];
      if (!cfg) return;
      const current = App.State[cfg.state];
      let text = '';
      cfg.el.querySelectorAll('[data-sort]').forEach(item => {
        const on = item.dataset.sort === current;
        item.classList.toggle('is-current', on);
        if (on) {
          item.setAttribute('aria-current', 'true');
          text = item.textContent.trim();
        } else {
          item.removeAttribute('aria-current');
        }
      });

      const btn = cfg.el.querySelector('.list-sort-btn');
      if (btn) {
        btn.classList.toggle('is-set', Boolean(current) && current !== cfg.def);
        btn.title = text ? `Sort: ${text}` : 'Sort';
        btn.setAttribute('aria-label', text ? `Sort ${cfg.noun}: ${text}` : `Sort ${cfg.noun}`);
      }

      const desc = /Desc$/.test(current || '');
      document.querySelectorAll(`table[data-list="${list}"] th.th-sortable`).forEach(th => {
        const on = th.dataset.sortKeys.split(',').includes(current);
        th.setAttribute('aria-sort', on ? (desc ? 'descending' : 'ascending') : 'none');
        const ind = th.querySelector('.th-sort-ind');
        if (ind) {
          const glyph = on ? (desc ? 'bi-caret-down-fill' : 'bi-caret-up-fill') : 'bi-arrow-down-up';
          ind.className = `bi ${glyph} th-sort-ind`;
        }
      });
    }
  },

  // ── My Profile (self-service, every role) ───────────────────────────────
  // Two independent forms/mutations (updateMyProfile / changeMyPassword,
  // see profile_service.py) since a mistake in one (e.g. a password typo)
  // shouldn't block saving the other.
  // ── Offline password prompt ───────────────────────────────────────────
  //
  // An account created by Google sign-in has no password (get_or_create_user
  // in app/utils.py inserts name/email/role/profile_picture only). That is
  // invisible while the internet is up and total once it is not: on the
  // factory LAN there is no route to accounts.google.com, and Google refuses
  // to register a private-IP redirect URI in any case, so the account simply
  // cannot sign in.
  //
  // So this is a standing banner rather than a toast: it must survive until
  // the thing it warns about is actually fixed, and the window in which it
  // can be acted on closes the moment the internet does. The trade-off of
  // not blocking the app outright is that some accounts will still be
  // missing a password on cut-over day, which is why DEPLOYMENT.md pairs
  // this with a query for finding them.
  OfflinePassword: {
    // Dismissal lives in sessionStorage, not localStorage, and is keyed by
    // user id. Both halves matter:
    //
    //   sessionStorage  -- what this warns about is a permanent lockout, so
    //     a dismissal that outlived the browser session would quietly
    //     delete the only warning the account ever gets. Closing the banner
    //     buys quiet for today; it comes back next time the app is opened.
    //   keyed by user id -- shop-floor terminals are shared. Without the
    //     key, one user dismissing it would suppress the warning for the
    //     next person who signs in on that same tab.
    DISMISS_KEY: 'maharaja-erp-offline-password-dismissed',

    // Whether the signed-in account can authenticate without Google. Read
    // from the meta at startup and flipped by onPasswordSet(); the profile
    // modal reads it too, so the wording there and the banner can never
    // disagree about which state the account is in.
    hasPassword: true,

    init() {
      const meta = document.querySelector('meta[name="current-user-has-password"]');
      // Absent meta means an older template or a page that does not emit it.
      // Treated as "has a password": a spurious banner on every load for
      // every user is worse than a missing one, and the server-side query in
      // DEPLOYMENT.md is the real backstop either way.
      this.hasPassword = !meta || meta.getAttribute('content') !== 'no';

      // Unconditional, and deliberately outside the banner's own early
      // return below: the modal must stop asking an account with no
      // password to prove a current one even when the banner has been
      // dismissed, or the dismissal would take the fix down with it.
      App.Profile.applyPasswordMode(this.hasPassword);

      if (this.hasPassword) return;

      const prompt = document.getElementById('offlinePasswordPrompt');
      if (!prompt) return;

      document.getElementById('offlinePasswordPromptBtn')
        ?.addEventListener('click', () => App.Profile.openModal());
      document.getElementById('offlinePasswordPromptClose')
        ?.addEventListener('click', () => {
          App.OfflinePassword._setDismissed(true);
          App.OfflinePassword.hidePrompt();
        });

      if (this._isDismissed()) return;
      this.showPrompt();
    },

    // Called after changeMyPassword succeeds. Hidden here rather than left
    // to the next page load, because leaving the banner up after the user
    // did exactly what it asked reads as "that did not work".
    onPasswordSet() {
      this.hasPassword = true;
      this._setDismissed(false);
      this.hidePrompt();
      App.Profile.applyPasswordMode(true);
    },

    showPrompt() {
      const prompt = document.getElementById('offlinePasswordPrompt');
      if (!prompt) return;
      prompt.classList.remove('d-none');
      prompt.classList.add('d-flex');
      this._publishHeight();

      // The banner wraps to two or three lines on a narrow window, and the
      // header's offset has to follow or it overlaps. Registered once, only
      // for the accounts that actually see the banner.
      if (!this._resizeBound) {
        this._resizeBound = true;
        window.addEventListener('resize', () => App.OfflinePassword._publishHeight());
      }
    },

    hidePrompt() {
      const prompt = document.getElementById('offlinePasswordPrompt');
      if (!prompt) return;
      prompt.classList.add('d-none');
      prompt.classList.remove('d-flex');
      this._publishHeight();
    },

    // The banner is pinned to the top (styles.css #offlinePasswordPrompt) so
    // it cannot scroll away -- it sits above .app-header in the document,
    // and the app scrolls itself down on load restoring the last tab, which
    // used to carry the banner off the top of the screen before anyone could
    // read it. Pinning means the header has to start below it, and only this
    // knows how tall "it" is. 0 when hidden, which is the common case and
    // leaves the header exactly where it has always been.
    _publishHeight() {
      const prompt = document.getElementById('offlinePasswordPrompt');
      const shown = prompt && !prompt.classList.contains('d-none');
      const px = shown ? Math.ceil(prompt.getBoundingClientRect().height) : 0;
      document.documentElement.style.setProperty('--offline-banner-offset', `${px}px`);
    },

    _dismissKey() {
      // No id (older template) falls back to a shared key rather than
      // skipping dismissal entirely -- a button that visibly does nothing
      // is worse than one that is slightly over-broad on a page that should
      // not occur anyway.
      return `${this.DISMISS_KEY}:${App.Utils.currentUserId() || 'unknown'}`;
    },

    // Storage can throw outright, not just come back empty (Safari private
    // browsing, "block all cookies"). A banner is not worth a broken page,
    // and a failed read must land on "not dismissed" so the warning shows.
    _isDismissed() {
      try {
        return sessionStorage.getItem(this._dismissKey()) === '1';
      } catch (e) {
        return false;
      }
    },

    _setDismissed(dismissed) {
      try {
        if (dismissed) sessionStorage.setItem(this._dismissKey(), '1');
        else sessionStorage.removeItem(this._dismissKey());
      } catch (e) { /* storage inaccessible -- banner returns on reload */ }
    }
  },

  Profile: {
    // Switches the password section between "change" and "set" wording, and
    // hides the Current Password field entirely for an account that has
    // none. A Google-created account has no current password to type, so
    // showing the field asked the user to work out that "blank" was the
    // right answer -- and change_my_password (profile_service.py) already
    // skips the check when password_hash IS NULL, so the field was never
    // doing anything for them anyway.
    applyPasswordMode(hasPassword) {
      const field = document.getElementById('currentPasswordField');
      if (field) field.classList.toggle('d-none', !hasPassword);

      // Cleared as well as hidden. The input stays in the form (so
      // submitPassword's form.currentPassword still resolves), and a value
      // typed before the mode switched would otherwise be submitted from a
      // field the user can no longer see.
      const input = document.querySelector('#myPasswordForm [name="currentPassword"]');
      if (input && !hasPassword) input.value = '';

      const heading = document.getElementById('myPasswordHeading');
      if (heading) heading.textContent = hasPassword ? 'Change Password' : 'Set a Password';
      const btn = document.getElementById('myPasswordSaveBtn');
      if (btn) btn.textContent = hasPassword ? 'Change Password' : 'Set Password';
    },

    openModal() {
      const profileForm = document.getElementById('myProfileForm');
      if (profileForm) profileForm.reset();
      const passwordForm = document.getElementById('myPasswordForm');
      if (passwordForm) passwordForm.reset();
      // reset() restores the field's markup value but not the mode -- and
      // the modal can be opened before or after a password is set, so
      // re-apply rather than trusting whatever the last open left behind.
      this.applyPasswordMode(App.OfflinePassword.hasPassword);
      safeModalShow('myProfileModal');
    },

    async submitProfile(e) {
      e.preventDefault();
      const form = e.target;
      const name = form.name.value.trim();
      const email = form.email.value.trim();

      const btn = document.getElementById('myProfileSaveBtn');
      if (btn) btn.disabled = true;
      try {
        const res = await Api.mutate('updateMyProfile', name, email);
        App.Utils.showToast(res?.message || (res?.success ? 'Profile updated.' : 'Failed to update profile.'), !res?.success);
        if (res?.success) {
          // The header/dropdown's name+avatar-initial are rendered from
          // Jinja at page load, not re-fetched -- patch them directly so
          // the change is visible without a full reload.
          const nameEl = document.querySelector('.account-name');
          if (nameEl) nameEl.textContent = name || email;
          const avatarEl = document.querySelector('.account-avatar');
          if (avatarEl) avatarEl.textContent = (name || email || '?').charAt(0).toUpperCase();
        }
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to update profile.', true);
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async submitPassword(e) {
      e.preventDefault();
      const form = e.target;
      const currentPassword = form.currentPassword.value;
      const newPassword = form.newPassword.value;
      const confirmNewPassword = form.confirmNewPassword.value;

      if (newPassword !== confirmNewPassword) {
        App.Utils.showToast('New passwords do not match.', true);
        return;
      }

      const btn = document.getElementById('myPasswordSaveBtn');
      if (btn) btn.disabled = true;
      try {
        const res = await Api.mutate('changeMyPassword', currentPassword, newPassword, confirmNewPassword);
        App.Utils.showToast(res?.message || (res?.success ? 'Password updated.' : 'Failed to update password.'), !res?.success);
        if (res?.success) {
          form.reset();
          // The account now has a password, so the banner has nothing left
          // to warn about and the modal must start asking for a current
          // password again on the next change.
          App.OfflinePassword.onPasswordSet();
        }
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to update password.', true);
      } finally {
        if (btn) btn.disabled = false;
      }
    }
  },

  // ── Navigation ────────────────────────────────────────────────────────
  Navigation: {
    LAST_TAB_KEY: 'maharaja-erp-last-tab',

    // The tab currently on screen. Tracked so handleHashChange can tell a
    // real back/forward navigation from a hash that already matches what's
    // displayed, and skip re-running that tab's data load.
    current: null,

    // A tab id is only usable if its nav button actually exists: role-gated
    // tabs like usersTab disappear for non-admins, and a stale id from an
    // older build -- or a hand-edited URL -- shouldn't crash navigation.
    isValidTab(id) {
      return !!id && !!document.getElementById(`btn-${id}`);
    },

    // True for a custom role, whose shell holds only the pages it was granted.
    isLimited() {
      const meta = document.querySelector('meta[name="current-user-access"]');
      return !!meta && meta.content === 'limited';
    },

    // Whether this person has that page. Asked before reading a list that
    // only its own page shows: the server refuses it to a role without it.
    canOpen(id) {
      return !this.isLimited() || this.isValidTab(id);
    },

    // Where a load with nothing to restore opens. A custom role has no
    // Dashboard button, so it opens on its first page. Null when it has no
    // page at all: the Dashboard panel stays up and explains that.
    landingTab() {
      if (this.isValidTab('dashboardTab')) return 'dashboardTab';
      const first = document.querySelector('#mainTabs .nav-link[data-tab]');
      return first ? first.dataset.tab : null;
    },

    tabFromHash() {
      const id = String(location.hash || '').replace(/^#/, '');
      return this.isValidTab(id) ? id : null;
    },

    // Which tab a fresh page load lands on. The hash wins because it is
    // per-browser-tab state; localStorage is only the fallback for a tab
    // opened without one (a bookmark to bare /erp, or the first load after
    // this shipped).
    //
    // localStorage used to decide this alone, which broke having two tabs
    // open on two modules: the key is shared by every tab on the origin, so
    // whichever module was clicked most recently *anywhere* overwrote it and
    // both tabs then snapped to that module on their next reload, losing
    // whatever the other one was parked on.
    resolveInitialTab() {
      const fromHash = this.tabFromHash();
      if (fromHash) return fromHash;
      let stored = null;
      try { stored = localStorage.getItem(this.LAST_TAB_KEY); } catch (e) { /* storage inaccessible */ }
      return this.isValidTab(stored) ? stored : this.landingTab();
    },

    // Keeps the URL in step with the visible tab. `replace` is for the
    // initial restore, which shouldn't leave a synthetic entry sitting
    // behind the user's first Back press. Writing through the history API
    // rather than assigning location.hash deliberately fires no hashchange,
    // so this never re-enters showTab.
    syncHash(id, replace) {
      const target = `#${id}`;
      if (location.hash === target) return;
      try {
        history[replace ? 'replaceState' : 'pushState'](null, '', target);
      } catch (e) {
        location.hash = id; // history API unavailable (sandboxed iframe, file://)
      }
    },

    // Back/forward between tabs lands here, as does a hand-edited hash.
    // showTab's own syncHash call is a no-op by then (the hash already
    // matches), so this adds no history entry of its own.
    handleHashChange() {
      const id = this.tabFromHash();
      if (!id || id === this.current) return;
      this.showTab(id);
    },

    showTab(id, opts) {
      // A link from one page into a page this account doesn't have (an
      // alert, a cross-reference) stays where it is. Every content panel is
      // in the DOM whatever the role, so without this it would open an empty
      // shell whose data the server refuses.
      if (!this.isValidTab(id)) return undefined;

      // The address first, while the page is still as the last frame drew
      // it. history.pushState records the scroll position of the entry
      // being left, and for that the browser brings layout up to date on the
      // spot. After the panels below had changed places that meant laying
      // out the incoming panel inside this click, then again once its own
      // module had redrawn it: 60-170 ms of a tab switch at an office PC's
      // speed (lab, 2026-11-14), the largest single part of its delay.
      // Asked for here, nothing has changed yet and it costs nothing.
      this.current = id;
      this.syncHash(id, !!(opts && opts.replace));
      try { localStorage.setItem(this.LAST_TAB_KEY, id); } catch (e) { /* storage inaccessible */ }

      this.showPanel(id);

      if (typeof App.Dashboard !== 'undefined') App.Dashboard.stopAutoRefresh();

      // A click on the sidebar shows the tab first and fills it a moment
      // later. Filling it is the slow part -- a ledger redrawn, its vendor
      // boxes rebuilt, the Dashboard's charts -- and done inside the click it
      // held the screen still for 300-600 ms before the tab even changed
      // (lab, 2026-11-14, an office PC's speed). The highlight and the panel
      // now appear at once, as the panel was last left, and its own load
      // starts as soon as that has been drawn.
      //
      // Only for the click: code that opens a tab and carries straight on
      // (a Dashboard tile opening a form, a link into another ledger) gets
      // the load started before showTab returns, as it always has. And only
      // if the tab is still the one on screen by then -- somebody clicking
      // through the sidebar does not start the loads of tabs they have
      // already left, nor the Dashboard's refresh timer behind another tab.
      if (opts && opts.paintFirst) {
        return this.afterPaint().then(() => (this.current === id ? this._loadTab(id) : undefined));
      }
      return this._loadTab(id);
    },

    // The sidebar highlight and the panel on screen, and nothing else: no
    // address, no load. showTab does this as part of every switch. The
    // page's start-up also does it once on its own, before the page is first
    // shown, so a reload on Stock opens on Stock: the markup ships with the
    // Dashboard's panel showing, and that panel would otherwise be on screen
    // for the first frame.
    showPanel(id) {
      // The sidebar before the panels, for the same reason showTab writes
      // the address first: the button just clicked has the focus, and
      // changing a focused element's tabindex makes the browser work out on
      // the spot whether it can still hold it -- with the panels already
      // swapped, that was a layout of the incoming panel inside the click
      // (80 ms on Purchase Orders; lab, 2026-11-14).
      //
      // aria-selected and roving tabindex, not just the visual class
      // (A11Y-001). The markup ships aria-selected="true" on the Dashboard
      // button and nothing ever changed it, so a screen reader announced
      // "Dashboard, selected" on every tab of the application no matter what
      // was actually on screen -- the one piece of state a tablist exists to
      // convey was permanently wrong.
      //
      // tabindex moves with it (the roving-tabindex pattern): a tablist
      // should be ONE stop in the page's tab order, with the arrow keys
      // moving between tabs. Leaving all 14 focusable meant tabbing to the
      // content took 14 presses, which is what the skip link had to work
      // around.
      $$('#mainTabs .nav-link').forEach(btn => {
        const selected = btn.id === `btn-${id}`;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
        btn.setAttribute('tabindex', selected ? '0' : '-1');
      });

      $$('.tab-content').forEach(tab => {
        tab.style.display = tab.id === id ? 'block' : 'none';
      });
    },

    // Resolves once the browser has drawn what is on the page now: the next
    // animation frame, and then the task after it, by which time that frame
    // has been laid out and painted.
    //
    // A tab in the background runs no animation frames until it is shown,
    // and nothing here may wait for that, so a hidden page does not wait at
    // all. The one-second timer is only for a frame that never comes for
    // some other reason. It used to be 100 ms, counted from the click: at an
    // office PC's speed the click's own work took longer than that, so the
    // timer was already due when the click finished and ran ahead of the
    // frame -- the tab was filled before it was drawn after all, and a
    // Purchase Orders click took twice as long as before (lab, 2026-11-15).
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

    _loadTab(id) {
      // Only the tab being switched to fetches its data -- each module loads
      // lazily right here, on its own visit, rather than every module eagerly
      // fetching on every page load regardless of which tab is shown (see
      // Init). Returns that one load's promise so a caller like Init can
      // await/report on it instead of every module racing in parallel.
      let loadPromise;
      if (id === 'dashboardTab' && typeof App.Dashboard !== 'undefined') {
        loadPromise = App.Dashboard.loadData();
        App.Dashboard.startAutoRefresh();
      } else if (id === 'vendorMaster' && typeof App.Vendor !== 'undefined') {
        loadPromise = App.Vendor.loadData({ fresh: true });
      } else if (id === 'itemMaster' && typeof App.Item !== 'undefined') {
        loadPromise = App.Item.loadData({ fresh: true });
      } else if (id === 'poLedger' && typeof App.PO !== 'undefined') {
        loadPromise = App.PO.loadData();
      } else if (id === 'billLedger' && typeof App.Bill !== 'undefined') {
        loadPromise = App.Bill.loadData();
      } else if (id === 'returnLedger' && typeof App.Return !== 'undefined') {
        loadPromise = App.Return.enterTab();
      } else if (id === 'stockTab' && typeof App.Stock !== 'undefined') {
        loadPromise = App.Stock.loadData();
      } else if (id === 'productsTab' && typeof App.Products !== 'undefined') {
        loadPromise = App.Products.enterTab();
      } else if (id === 'contractorsTab' && typeof App.Contractor !== 'undefined') {
        loadPromise = App.Contractor.loadData();
      } else if (id === 'productionTab' && typeof App.Production !== 'undefined') {
        loadPromise = App.Production.loadData({ quiet: true });
      } else if (id === 'clientsTab' && typeof App.Client !== 'undefined') {
        loadPromise = App.Client.enterTab();
      } else if (id === 'dispatchTab' && typeof App.Dispatch !== 'undefined') {
        loadPromise = App.Dispatch.enterTab();
      } else if (id === 'usersTab' && typeof App.Users !== 'undefined') {
        loadPromise = App.Users.loadData();
      } else if (id === 'activityTab' && typeof App.Activity !== 'undefined') {
        loadPromise = App.Activity.loadData();
      }
      // Every other module's own `else if (id === '<tab>') loadPromise =
      // App.<Module>.loadData();` branch lands here in that module's own
      // round -- same guarded pattern Navigation.showTab already used in
      // source for not-yet-loaded modules.
      return loadPromise;
    }
  },

  // ── Logo Management ──────────────────────────────────────────────────
  Logo: {
    async load() {
      try {
        const res = await Api.call('getLogo');
        if (res?.success && res.data) {
          App.companyLogo = res.data;
          App.Print.injectLogo();
          this._updateHeaderUI(res.data);
        }
      } catch (e) {
        console.warn('[Logo] Failed to load saved logo:', e);
      }
    },

    upload(file) {
      if (!file || !file.type.startsWith('image/')) {
        App.Utils.showToast('Please select an image file.', true);
        return;
      }
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          // Compress to max 300px wide, JPEG 0.75 to keep chunks small
          const MAX_W = 300;
          const scale = Math.min(1, MAX_W / img.width);
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/png');

          // Source split this into 8000-char chunks to stay under Apps
          // Script's ~9KB PropertiesService value limit -- kept here only
          // as the wire shape saveLogo's args expect (an array), not
          // because Postgres has any such limit (see
          // company_settings_service.py, which just joins them back).
          const CHUNK = 8000;
          const chunks = [];
          for (let i = 0; i < dataUrl.length; i += CHUNK) chunks.push(dataUrl.slice(i, i + CHUNK));

          Api.mutate('saveLogo', chunks)
            .then(res => {
              if (res?.success) {
                App.companyLogo = dataUrl;
                App.Print.injectLogo();
                this._updateHeaderUI(dataUrl);
                App.Utils.showToast('Logo saved — all print templates updated.');
              } else {
                App.Utils.showToast(res?.message || 'Failed to save logo.', true);
              }
            })
            .catch(err => App.Utils.showToast(err.message || 'Failed to save logo.', true));
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    },

    clear() {
      Api.mutate('clearLogo')
        .then(res => {
          if (res?.success) {
            App.companyLogo = null;
            App.Print.injectLogo();
            this._updateHeaderUI(null);
            App.Utils.showToast('Logo removed.');
          } else {
            App.Utils.showToast(res?.message || 'Failed to remove logo.', true);
          }
        })
        .catch(err => App.Utils.showToast(err.message || 'Failed to remove logo.', true));
    },

    _updateHeaderUI(dataUrl) {
      const container = document.getElementById('brand-icon-container');
      const svg = document.getElementById('brand-icon-svg');
      const logoImg = document.getElementById('brand-icon-logo');
      const clearBtn = document.getElementById('logo-clear-btn');

      if (dataUrl) {
        if (svg) svg.style.display = 'none';
        if (logoImg) { logoImg.src = dataUrl; logoImg.style.display = 'block'; }
        if (container) container.style.background = 'transparent';
      } else {
        if (svg) svg.style.display = '';
        if (logoImg) { logoImg.src = ''; logoImg.style.display = 'none'; }
        if (container) container.style.background = 'linear-gradient(135deg, var(--primary-color) 0%, var(--primary-light) 100%)';
      }

      if (clearBtn) clearBtn.style.display = dataUrl ? 'inline-flex' : 'none';
    }
  },

  // ── Company Details (admins, from the account menu) ──────────────────
  Company: {
    async openModal() {
      const form = document.getElementById('companyForm');
      try {
        // Asked for, not taken from the page: another admin may have changed
        // them since it was opened.
        const res = await Api.call('getCompany');
        if (!res?.success) throw new Error(res?.message || 'Could not load the company details.');
        for (const [name, value] of Object.entries(res.data)) form.elements[name].value = value;
        safeModalShow('companyModal');
      } catch (err) {
        App.Utils.showToast(err.message, true);
      }
    },

    async save(event) {
      event.preventDefault();
      const form = event.target;
      const button = form.querySelector('[type="submit"]');
      button.disabled = true;
      try {
        const res = await Api.mutate('saveCompany', Object.fromEntries(new FormData(form)));
        if (!res?.success) throw new Error(res?.message || 'Failed to save the company details.');
        // The server writes the name into the title, the header and every
        // printed document as it builds the page.
        location.reload();
      } catch (err) {
        App.Utils.showToast(err.message, true);
        button.disabled = false;
      }
    }
  },

  // targetTab is the tab about to be shown (the last one the user was on,
  // or Dashboard by default -- see the DOMContentLoaded handler). Only that
  // tab's own data loads here; every other module was previously fetched
  // unconditionally on every single page load regardless of which tab the
  // user actually landed on (Dashboard *and* Vendor, Item, PO, Bill, Return
  // every time), which was most of this app's "heavy first load" cost. Each
  // other module now lazy-loads the moment its own tab is switched to (see
  // Navigation.showTab) instead.
  async Init(targetTab, opts) {
    // Load persisted company logo and notification history (non-blocking,
    // best-effort).
    this.Logo.load();
    if (this.Notify) this.Notify.load();
    // Only administrators have the form. An installation whose first one was
    // made by hand never saw the setup page.
    if (window.COMPANY && !window.COMPANY.name && document.getElementById('companyForm')) void this.Company.openModal();

    const promises = [App.Navigation.showTab(targetTab || 'dashboardTab', opts)];

    // Unit Master stays eager (matches source) since Item Master's
    // Base/Purchase Unit fields need unitList populated whenever that
    // modal opens, which can happen before the user ever visits Stock or
    // Item Master itself -- unlike the per-tab data above, there's no
    // single "visit" that reliably happens before it's needed.
    // Color/Model/ProcessType stay lazy (ensureLoaded() from their own
    // openModal()) -- nothing needs them before their own modal opens.
    if (this.Unit) promises.push(this.Unit.ensureLoaded());

    const results = await Promise.allSettled(promises);
    const failed = results.filter(r => r.status === 'rejected');
    failed.forEach(r => console.error('[Init] data load failed:', r.reason));
    if (failed.length > 0) {
      this.Utils.showToast('Failed to load some data. Check your connection and retry.', true);
    }

    // Trigger smart notifications (low stock, pending POs) and surface any
    // backend-logged ledger-audit findings since the last visit --
    // best-effort, never blocks init.
    //
    // The smart alerts wait a few seconds and then for an idle moment. They
    // read the stock list and the whole PO ledger -- with it the bills,
    // returns and vendors, ~1.2 MB -- and ran the instant the first screen
    // was up: on a cold morning (2026-11-06) those reads queued on the
    // server with the user's first real click, and parsing them here held
    // the tab while that click was answered. An alert a few seconds later
    // loses nothing.
    if (this.Notify) {
      const smartAlerts = () => this.Notify.checkSmartAlerts()
        .catch(e => console.error('[Init] checkSmartAlerts failed:', e));
      setTimeout(() => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(smartAlerts, { timeout: 10000 });
        else smartAlerts();
      }, 8000);
      this.Notify.checkBackendAlerts().catch(e => console.error('[Init] checkBackendAlerts failed:', e));
    }
  }
};

window.App = App;
App.KeywordSuggest.listen();

function bindGlobalEvents() {
  const logoInput = document.getElementById('logo-upload-input');
  if (logoInput) {
    logoInput.addEventListener('change', function () {
      if (this.files?.[0]) {
        App.Logo.upload(this.files[0]);
        this.value = ''; // reset so the same file can be re-selected
      }
    });
  }

  document.getElementById('confirmActionBtn')?.addEventListener('click', () => {
    safeModalHide('confirmModal');
    const cb = App.State.confirmCallback;
    App.State.confirmCallback = null;
    if (typeof cb === 'function') cb();
  });

  const confirmModalEl = document.getElementById('confirmModal');
  if (confirmModalEl) {
    confirmModalEl.addEventListener('hidden.bs.modal', () => {
      App.State.confirmCallback = null;
    });
  }

  // Sidebar nav clicks (data-action="show-tab") + any other future
  // data-action delegate land here, mirroring source's single delegated
  // click handler instead of one listener per button.
  document.body.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    switch (btn.dataset.action) {
      case 'show-tab':
        App.Navigation.showTab(btn.dataset.tab, { paintFirst: true });
        break;
      // Dashboard delegates. These replace inline onclick handlers that
      // interpolated an id straight into a JS string literal
      // (onclick="...openPipelineStage('${escapeHtml(id)}')") -- escapeHtml
      // escapes for HTML, not for a JS string, so any process/product id
      // containing an apostrophe broke the handler outright.
      case 'dash-pipeline-stage':
        App.Dashboard.openPipelineStage(decodeURIComponent(btn.dataset.processid || ''));
        break;
      case 'dash-dispatch-product':
        App.Dashboard.openDispatchFor(decodeURIComponent(btn.dataset.productid || ''));
        break;
      case 'dash-new-dispatch':
        App.Dashboard.openNewDispatch();
        break;
      case 'dash-retry':
        App.Dashboard.loadData();
        break;
      case 'not-ported-yet':
        App.Utils.notPortedYet(btn.dataset.feature);
        break;
      case 'vendor-page':
        App.Vendor.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'remove-row':
        App.Utils.removeRow(btn);
        break;
      case 'item-page':
        App.Item.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'item-ledger':
        App.Item.openLedgerModal(decodeURIComponent(btn.dataset.name || ''), decodeURIComponent(btn.dataset.size || ''));
        break;
      case 'item-edit':
        App.Item.openEditModal(decodeURIComponent(btn.dataset.name || ''), decodeURIComponent(btn.dataset.size || ''));
        break;
      case 'item-delete':
        App.Item.delete(decodeURIComponent(btn.dataset.name || ''), decodeURIComponent(btn.dataset.size || ''));
        break;
      case 'po-print':
        App.PO.print(toNumber(btn.dataset.index));
        break;
      case 'po-edit':
        App.PO.openEditModal(toNumber(btn.dataset.index));
        break;
      case 'po-pdf':
        App.PO.downloadPDF(toNumber(btn.dataset.index), btn);
        break;
      case 'po-share':
        App.PO.share(toNumber(btn.dataset.index), btn);
        break;
      case 'po-delete':
        // As the button holds it: a PO, bill or return number is not
        // URI-encoded there, and decoding one with a % in it threw.
        App.PO.delete(btn.dataset.ponumber || '');
        break;
      case 'po-page':
        App.PO.changePage(toNumber(btn.dataset.page, 1));
        break;
      // Activity Log (AUDIT-001). Guarded on App.Activity existing: the
      // module's <script> tag is admin-only, so for everyone else these
      // actions never render in the first place -- but a stale cached shell
      // could still carry the markup, and a TypeError here would break every
      // other delegated action on the page, not just this one.
      case 'activity-page':
        if (typeof App.Activity !== 'undefined') App.Activity.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'activity-refresh':
        if (typeof App.Activity !== 'undefined') App.Activity.loadData();
        break;
      case 'activity-clear':
        if (typeof App.Activity !== 'undefined') App.Activity.clearFilters();
        break;
      case 'activity-detail':
        if (typeof App.Activity !== 'undefined') App.Activity.openDetail(btn.dataset.id);
        break;
      case 'bill-print':
        App.Bill.print(toNumber(btn.dataset.index));
        break;
      case 'bill-edit':
        App.Bill.openEditModal(toNumber(btn.dataset.index));
        break;
      case 'bill-delete':
        App.Bill.delete(btn.dataset.vendor || '', btn.dataset.billnumber || '');
        break;
      case 'bill-page':
        App.Bill.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'contractor-ledger-page':
        App.Contractor.changeLedgerPage(toNumber(btn.dataset.page, 1));
        break;
      case 'return-print':
        App.Return.print(toNumber(btn.dataset.index));
        break;
      case 'return-edit':
        App.Return.openEditModal(toNumber(btn.dataset.index));
        break;
      case 'return-delete':
        App.Return.delete(btn.dataset.returnnumber || '');
        break;
      case 'return-page':
        App.Return.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'wastage-page':
        App.Wastage.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'stock-page':
        App.Stock.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'production-page':
        App.Production.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'issue-page':
        App.Issue.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'inspection-page':
        if (typeof App.Inspection !== 'undefined') App.Inspection.changePage(toNumber(btn.dataset.page, 1));
        break;
      case 'client-page':
        App.Client.changeClientsPage(toNumber(btn.dataset.page, 1));
        break;
      case 'order-page':
        App.Client.changeOrdersPage(toNumber(btn.dataset.page, 1));
        break;
      case 'dispatch-page':
        App.Dispatch.changeDispatchPage(toNumber(btn.dataset.page, 1));
        break;
    }
  });

  document.getElementById('myProfileForm')?.addEventListener('submit', e => App.Profile.submitProfile(e));
  document.getElementById('myPasswordForm')?.addEventListener('submit', e => App.Profile.submitPassword(e));
}

// ── Page chrome: dark mode + sidebar collapse ───────────────────────────
// Ported from Index.html's own inline bootstrap script -- page-local, not
// part of App, same as source (this logic lives in Index.html itself,
// never in Script_Core.html).
document.addEventListener('DOMContentLoaded', async () => {
  const container = document.getElementById('app-container');
  // The panel the page is about to open on, in place before the page is
  // shown. The page now appears whole rather than through a fade (see the
  // rule beside #app-container in index.html), and the fade was what hid
  // the Dashboard's panel during the frame before Init switched to the tab
  // last open. Init's showTab below still does the rest: the address, the
  // remembered tab and the tab's own load.
  const opening = App.Navigation.resolveInitialTab();
  if (opening) App.Navigation.showPanel(opening);
  if (container) container.classList.add('loaded');

  // Before anything that can fail: a Google-only account has a limited
  // window to set a password, and it closes when the internet does.
  App.OfflinePassword.init();

  const safeGetItem = (key) => {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  };
  const safeSetItem = (key, val) => {
    try { localStorage.setItem(key, val); } catch (e) { /* storage inaccessible */ }
  };

  const THEME_KEY = 'maharaja-erp-theme';
  const html = document.documentElement;
  const toggleBtn = document.getElementById('dark-mode-toggle');
  const moonIcon = document.getElementById('dm-icon-moon');
  const sunIcon = document.getElementById('dm-icon-sun');

  function isDark() {
    return html.getAttribute('data-theme') === 'dark';
  }
  function syncToggleIcon() {
    if (!toggleBtn) return;
    if (isDark()) {
      moonIcon.style.display = 'none';
      sunIcon.style.display = '';
      toggleBtn.title = 'Switch to Light Mode';
    } else {
      moonIcon.style.display = '';
      sunIcon.style.display = 'none';
      toggleBtn.title = 'Switch to Dark Mode';
    }
  }
  if (toggleBtn) {
    syncToggleIcon();
    toggleBtn.addEventListener('click', () => {
      document.body.classList.add('theme-transitioning');
      if (isDark()) {
        html.removeAttribute('data-theme');
        safeSetItem(THEME_KEY, 'light');
      } else {
        html.setAttribute('data-theme', 'dark');
        safeSetItem(THEME_KEY, 'dark');
      }
      syncToggleIcon();
      setTimeout(() => document.body.classList.remove('theme-transitioning'), 350);
    });
  }

  const SIDEBAR_KEY = 'maharaja-erp-sidebar-collapsed';
  const sidebar = document.getElementById('app-sidebar');
  const sidebarToggleBtn = document.getElementById('sidebar-toggle-btn');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');
  const MOBILE_BREAKPOINT = 768;
  const isMobile = () => window.innerWidth <= MOBILE_BREAKPOINT;

  function openMobileSidebar() {
    sidebar.classList.add('mobile-open');
    sidebarBackdrop.classList.add('show');
    sidebarToggleBtn.setAttribute('aria-expanded', 'true');
  }
  function closeMobileSidebar() {
    sidebar.classList.remove('mobile-open');
    sidebarBackdrop.classList.remove('show');
    sidebarToggleBtn.setAttribute('aria-expanded', 'false');
  }

  if (sidebar && sidebarToggleBtn) {
    if (!isMobile() && safeGetItem(SIDEBAR_KEY) === 'true') {
      sidebar.classList.add('collapsed');
      sidebarToggleBtn.setAttribute('aria-expanded', 'false');
    }
    sidebarToggleBtn.addEventListener('click', () => {
      if (isMobile()) {
        sidebar.classList.contains('mobile-open') ? closeMobileSidebar() : openMobileSidebar();
      } else {
        const collapsed = sidebar.classList.toggle('collapsed');
        sidebarToggleBtn.setAttribute('aria-expanded', String(!collapsed));
        safeSetItem(SIDEBAR_KEY, String(collapsed));
      }
    });
    sidebarBackdrop?.addEventListener('click', closeMobileSidebar);
    sidebar.addEventListener('click', (e) => {
      if (isMobile() && e.target.closest('[data-action="show-tab"]')) closeMobileSidebar();
    });
  }

  bindGlobalEvents();
  App.ListControls.mountAll();

  // Reload/refresh used to always land back on Dashboard because the tab
  // shown was whatever the static HTML marked active, with nothing to say
  // otherwise -- and Init() didn't decide which tab to load until after it
  // had already eagerly fetched every module's data. Decide the target tab
  // FIRST, before Init() runs, so it loads only that tab's data (and shows
  // it) instead of every module's. resolveInitialTab reads the URL hash
  // first and only falls back to localStorage, which is what lets two
  // browser tabs sit on two different modules across a reload -- see its
  // comment for the cross-tab clobbering that caused.
  //
  // Back/forward between tabs arrives as a hashchange; registering before
  // Init means a hash typed or restored mid-boot isn't missed. {replace:
  // true} keeps this first write out of the history stack, so Back leaves
  // the app instead of bouncing off a synthetic entry.
  window.addEventListener('hashchange', () => App.Navigation.handleHashChange());

  // Arrow-key navigation for the sidebar tablist (A11Y-003).
  //
  // role="tablist" is a promise about keyboard behaviour, not only a label:
  // assistive technology tells the user the arrow keys move between tabs,
  // because that is what the role means. Here they did nothing, so a
  // screen-reader user was told to press a key that had no effect.
  //
  // Home/End included because they are part of the same pattern, and cheap.
  // Vertical keys first (this list is a column) but horizontal ones work
  // too, since the same list becomes a horizontal bar on narrow screens.
  document.getElementById('mainTabs')?.addEventListener('keydown', (e) => {
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'];
    if (!keys.includes(e.key)) return;

    // Every rendered nav-link. No visibility filtering: the sidebar is
    // server-rendered per role, so a tab the user may not open is not in the
    // DOM at all -- and `current === -1` below already covers focus being
    // somewhere else entirely.
    const tabs = Array.from(document.querySelectorAll('#mainTabs .nav-link'))
      .filter(btn => !btn.disabled && !btn.hasAttribute('hidden'));
    if (!tabs.length) return;

    const current = tabs.indexOf(document.activeElement);
    if (current === -1) return;

    let next;
    if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (current + 1) % tabs.length;
    else next = (current - 1 + tabs.length) % tabs.length;

    e.preventDefault();
    // Move focus only. Activating on arrow would load a module's data on
    // every keypress while someone is simply moving through the list --
    // Enter and Space (which a <button> handles natively) activate.
    tabs[next].focus();
  });

  // One frame for the browser to paint the page it has just been allowed to
  // show (`loaded`, above) before Init's start-up work, which otherwise ran
  // first: the dashboard's first paint -- LCP -- waited for all of it.
  // Measured Oct 2026: LCP 1,788 -> 1,364 ms. A page opened in the
  // background gets no frames and does not wait (see afterPaint).
  await App.Navigation.afterPaint();
  await App.Init(App.Navigation.resolveInitialTab(), { replace: true });

  // Register the shell service worker (Phase 5: PWA installability).
  // Scoped to /erp/sw.js, not /static/erp/sw.js, so its default scope
  // naturally covers /erp/* -- see app/erp/pages.py's service_worker
  // route for why. Registration failures (e.g. sandboxed iframe, browser
  // without SW support) are non-fatal -- the app works identically
  // without it, just without install/offline-shell support.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/erp/sw.js', { scope: '/erp' })
      .catch(err => console.warn('[PWA] Service worker registration failed:', err));
  }
});
