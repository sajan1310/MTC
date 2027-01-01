'use strict';
// production.js -- App.Production, ported from Apps_Script/Script_Production.html.
//
// Round 11 scope (shipped): the Production Log list/report side --
// viewing, searching, sorting, inline status changes, delete, bulk
// print, the Colorwise Summary report, and the "All Activity" combined
// feed.
//
// Round 12 scope (shipped): the Create/Edit Lot modal shell -- cascading
// Size->Model->Process Type->Process dropdowns, the Components Consumed
// table, Assignment & Workflow -- plus full create/edit/save/delete for
// any lot whose Process has NO configured color sub-groups.
//
// Round 13 scope (shipped): the multi-axis Color Checklist system --
// checking off which colors a lot produces, per-color quantities, axis
// grouping (a process with 2+ independent Color Axes, e.g. Frame color
// + Rim color), primary-axis selection, custom one-off colors, and
// "+ Add Colors to this Lot" for a process with no auto-detected groups
// at all. Shipped with a guard: a process whose color-configured
// components also needed the Per-Color Component Matrix or Per-Process
// Warehouse Pool Color Group Matrix showed a blocking notice instead,
// since those two systems (each independently complex -- axis-scoped
// column sync, merged vs. manual rows, composite delimiter-joined pool
// colors) hadn't been wired up to real data yet.
//
// Round 14 scope (shipped): lifts that guard. Turned out most of the
// Matrix/Pool-split machinery was already fully, faithfully ported in
// Round 13 as scaffolding (populateCommonComponentsFromProcess,
// renderPoolColorSplitGroups, populateColorMatrixForColors, and every
// column/row helper) -- it simply never received real data while the
// guard stood. What Round 14 actually added:
//   - addComponentRow's `colorScope` handling (a readonly, locked Color
//     field + data-color-scope attribute) -- Round 12's own simplified
//     version silently dropped this, which only mattered once a
//     single-pool-color item (e.g. "Fitted Rim" always Black) could
//     reach that code path via the now-unguarded
//     populateCommonComponentsFromProcess.
//   - _poolDefForCustomColor -- lets a custom color assigned to a
//     pool-sourced group extend that group's own Per-Process Pool
//     Components table, now that _poolColorGroupDefs is genuinely
//     populated instead of always empty.
//   - populateComponentsConsumedDirect + renderPoolColorGroupsFromAccum
//     -- restores a saved lot's actual Matrix/Pool-split components when
//     editing, including the "legacy lot upgrade" path (a combined qty
//     saved before an item was recognized as multi-color gets split
//     evenly across colors as a starting point, with a toast telling
//     the operator to adjust and re-save).
//   - Removed the now-obsolete guard (_processNeedsColorMatrix /
//     _setMultiColorNotice / productionMultiColorNotice) entirely,
//     rather than leaving dead code behind.
//
// This completes the entire Create/Edit Production Lot modal.
//
// Round 15 scope (this round): the Production Sheet (lot-completion)
// modal -- viewProductionSheet and its full supporting cast
// (groupComponentsForSheet, the Common/Per-Color table renderers,
// add-row/add-color-column, reset-to-recorded, save, print). A fully
// editable, printable customization of a lot's already-recorded
// Components Consumed (e.g. a customer-requested substitution) that
// never touches the lot's real saved consumption record -- persisted
// separately via saveProductionSheet into customComponents/sheetRemarks.
// printProductionSheet is guarded behind App.Print not existing yet,
// same pattern as every other print entry point in this app; its
// builder logic stays ported (not stubbed) since it's pure DOM
// transcription with zero dependency on App.Print itself until the
// final App.Print.trigger(...) call. serializeProductionSheet's own
// module comment documents a confirmed field-name mismatch found and
// fixed this round (colorGroup vs. color).
//
// Adaptations from source (documented, not silent):
// - deleteProduction/deleteProductionBulk/updateProductionStatus/
//   saveProduction/saveProductionSheet all use Api.mutate (not
//   Api.call): every one is mutation=True on the backend.
// - initContractorSelect2's Select2 `data` reads `c.contractorName`, not
//   source's `c.name` -- see contractor.js's module header for the full
//   story of this backend field-name deviation (getContractorsData
//   returns contractorName, not name).
// - App.Issue (Issued Stock -- lives in Script_Return.html alongside
//   Return/Wastage, not this file, despite its UI living in Production's
//   own Issued Stock sub-tab) is now real -- see issue.js. The `typeof
//   App.Issue !== 'undefined'` guards in switchSubTab/buildAllActivityRows
//   activated with zero changes needed here, same "guard now, activate
//   later" shape used throughout this port.
// - bulkPrint is guarded behind App.Print not existing yet; its builder
//   (buildProductionSheetPrintPageHtml) stays as ported dead code.
// - openColorwiseSummaryModal is exactly what Dashboard's
//   openPipelineStage (Round 1) has been waiting on since it was first
//   guarded behind `typeof App.Production !== 'undefined' &&
//   App.Production.openColorwiseSummaryModal` -- the pipeline
//   drill-down activates with zero changes to dashboard.js.
// - viewProductionSheet (the lot-completion Production Sheet modal)
//   stays a stub -- its own later round, unaffected by this one.
// - Bug fix (verified empirically against the real saveProduction RPC,
//   not just read from source): source's enableManualColors calls
//   renderColorChecklistRows(colors) with no isCustom flag. Server-side,
//   saveProduction only honors a submitted colorBreakdown when the
//   process has configured color groups (enableManualColors exists
//   precisely for a process that has NONE) or has_custom_breakdown is
//   true -- with neither true, it silently fell back to reading the
//   plain qty field, which the submit handler had already deleted,
//   and always failed with "Production Quantity cannot be zero." Every
//   "Add Colors to this Lot" submission in the original app would have
//   hit this. Fixed here (and in openEditModal's matching restoration
//   path) by passing isCustom=true -- these rows genuinely are
//   process-undefined custom colors, exactly what that flag means.

App.State.productionColumnFilters = { process: [], outputItem: [], productTag: [], assignedBy: [], assignedTo: [], status: [] };

App.Production = {
  STATUS_OPTIONS: ['Pending', 'In Progress', 'Completed', 'Cancelled'],

  // Print-sheet readability palette. The Item Name cannot use bold (see
  // bodyCell in _buildProductionSheetForExport), so hierarchy is carried by
  // size + ink instead: near-black names against deliberately muted grey
  // Size/Narration, so the eye lands on the item first and the supporting
  // columns recede. ZEBRA is a real, visible band; RULE is a light hairline
  // so the banding, not a heavy grid, does the row tracking; GRID_STRONG
  // outlines the table so columns stay anchored.
  PRINT_PALETTE: Object.freeze({
    HEAD_BG: '#cfe8d5',
    HEAD_INK: '#0b5132',
    ZEBRA: '#eef4ef',
    RULE: '#c8d3ca',
    GRID_STRONG: '#8fae99',
    INK_PRIMARY: '#111',
    INK_MUTED: '#5b6b60'
  }),

  // Shared with .prod-color-table CSS -- every place below that sets a
  // pool-color-group/matrix table's inline min-width uses these. The
  // reserve covers the non-color columns: the reorder grip, Item / Pool
  // Name, Size, Narration, Source and ✕.
  // Per-column width specs for BOTH per-color tables. table-layout: fixed
  // means a column is exactly as wide as its header <th> says and nothing
  // in the cells can push it wider, so the widths have to be decided rather
  // than discovered -- and the CSS could only ever decide them for one
  // shape of lot. Leftover space handed to whichever columns happened to be
  // `auto` gave a single-color lot two ~565px free-text columns beside a
  // Size reading "G..." and an item picker clipped to "Mah...".
  //
  // So _applyColorTableLayout fits these to the width actually on offer:
  // every column starts at `pref`, then they grow or shrink together, in
  // proportion, each stopping at its own max/min. Nothing is stretched past
  // the point where the extra space stops being useful -- a table narrower
  // than the modal is the correct answer for a lot with one color.
  //
  // `max` bounds the AUTOMATIC fit only. A width the operator drags is
  // theirs and is clamped to PROD_COL_DRAG_MAX_PX instead: the point of the
  // handles is to overrule this table when a name needs more room.
  //
  // `grow` is how the fit shares out width that is left over once every
  // column has reached its max -- the table always fills the form, because
  // an empty band to the right of the last column is a gap, not a layout.
  // The weights say WHERE that width is worth having: a long item name or
  // a narration can always use more, a per-color cell holds a whole item
  // name on a merged row, while Size and Source hold a short string and a
  // fixed set of options and take none of it.
  PROD_COL_SPECS: {
    grip: { pref: 30, min: 30, max: 30, grow: 0 },
    item: { pref: 320, min: 170, max: 460, grow: 3 },
    size: { pref: 90, min: 64, max: 170, grow: 0 },
    narration: { pref: 240, min: 110, max: 420, grow: 2 },
    source: { pref: 155, min: 120, max: 200, grow: 0 },
    close: { pref: 30, min: 30, max: 30, grow: 0 },
    color: { pref: 88, min: 56, max: 220, grow: 2 },
    // A merged row's per-color cell carries its own item picker, not just a
    // quantity, so every color column in such a table needs picker room.
    colorMerged: { pref: 150, min: 90, max: 260, grow: 2 },
    colorCollapsed: { pref: 30, min: 30, max: 30, grow: 0 },
  },
  PROD_COL_DRAG_MAX_PX: 900,
  // Held back from the width the columns are fitted to. These tables are
  // border-collapse, and the outer border is drawn half outside the box, so
  // a table whose columns add up to exactly the wrapper's clientWidth
  // measures one pixel wider than it -- enough for a horizontal scrollbar
  // on a table that was meant to fit precisely.
  PROD_COL_TABLE_EDGE_PX: 1,
  PROD_COL_KEYBOARD_STEP_PX: 16,
  PROD_COL_WIDTH_STORE_KEY: 'maharaja-erp-prod-col-widths',

  PROD_COLOR_TABLE_FIXED_RESERVE_PX: 527,
  PROD_COLOR_TABLE_COLOR_COL_PX: 88,
  // What a collapsed (empty) color column reserves instead -- see
  // _refreshMatrixColumnCollapse. Wide enough for the vertical header
  // strip .prod-col-collapsed renders and nothing more.
  PROD_COLOR_TABLE_COLLAPSED_COL_PX: 30,

  // ── Row reordering (drag & sort) ──────────────────────────────────────
  // Available on all three component tables of the Create/Edit Production
  // Lot form: Common Components, Per-Color Components and Per-Process Pool
  // Components.
  //
  // The order is not cosmetic. serializeComponentsConsumed,
  // serializeColorMatrix and serializePoolColorGroups each read their
  // table top-to-bottom, the submit handler concatenates them in that
  // order, and _consolidate_duplicate_components preserves first-seen
  // order server-side -- so what the operator arranges here becomes the
  // order of the lot's stored components_consumed array, which is in turn
  // the order the Production Sheet, its print/PDF export, the bulk print
  // sheet and a later Edit Lot reopen all list the components in.

  // Monotonic id source for every dynamically built <tr> in this form.
  //
  // These ids were `Date.now() + '_' + Math.floor(Math.random() * 1000)`,
  // which is not unique in the way the DOM needs. Rows are built in tight
  // SYNCHRONOUS loops -- populateComponentsFromProcess adds one per recipe
  // component, _buildPoolColorGroupTable maps a whole table at once -- so
  // every row in one load shares the same Date.now() millisecond and the
  // id collapses to a single draw from 1000 values. Ten rows collide with
  // ~4% probability, and a collision is silent but real:
  // addComponentRow's own `document.getElementById(rowId)` resolves to the
  // EARLIER row, so the new row never gets its Select2 item picker while
  // the old one gets a second one, and removeComponentRow('...') then
  // deletes the wrong row -- dropping a component the operator never
  // touched out of the lot's saved consumption.
  //
  // A counter cannot collide by construction. It is also stable across a
  // reload of the same table, which no consumer depends on but makes a
  // failing test reproducible.
  _rowIdSeq: 0,

  _nextRowId(prefix) {
    return `${prefix}${++this._rowIdSeq}`;
  },

  // One row's grip cell. It gets a leading column of its own rather than
  // an icon tucked in beside ✕ because these tables scroll horizontally
  // once a batch has several colors -- a grip in the last column would
  // scroll out of reach exactly when a long row most needs moving.
  _dragCellHtml() {
    return '<td class="prod-drag-cell"><span class="prod-drag-handle" title="Drag to reorder — this order is what the saved lot and its printed sheet use"><i class="bi bi-grip-vertical"></i></span></td>';
  },

  // Bound once per <tbody> ELEMENT, tracked with a marker on the node
  // itself. clearComponentsTable/clearColorMatrix only empty a tbody's
  // innerHTML (the element survives), so one instance keeps working across
  // every reload of the Common and Per-Color tables; the Pool tables are
  // rebuilt as new elements each render and simply get a fresh instance.
  //
  // Degrades to a plain, non-draggable table when window.Sortable is
  // absent: it is loaded by the app's only type="module" script (see
  // index.html), which is deferred and may legitimately fail, and nothing
  // here is allowed to depend on it having arrived.
  _initRowSorting(tbody) {
    if (!tbody || tbody._prodRowSortable || !window.Sortable) return;
    tbody._prodRowSortable = window.Sortable.create(tbody, {
      handle: '.prod-drag-handle',
      draggable: 'tr',
      animation: 150,
      ghostClass: 'prod-row-ghost',
      chosenClass: 'prod-row-chosen',
      // An OPEN Select2 dropdown is rendered into the modal, not into the
      // row it belongs to, so dragging the <tr> out from under it would
      // leave it floating over whichever row landed there instead. The
      // CLOSED widget needs no such care -- it is a sibling of the original
      // <select> inside the same <td> and travels with the row, jQuery data
      // (and therefore the Select2 instance) surviving the DOM move.
      onStart: () => {
        if (!window.jQuery?.fn?.select2) return;
        window.jQuery(tbody).find('.prod-comp-item-select').each(function () {
          const $sel = window.jQuery(this);
          if ($sel.data('select2')) $sel.select2('close');
        });
      }
    });
  },

  // Per-load cache for getProcessComponentsData/getWarehousePoolData,
  // reset every time _compLoadSeq is bumped -- collapses what would
  // otherwise be several redundant round trips per Process selection
  // into one fetch per sheet.
  _procDataCache: null,

  _resetProcDataCache() {
    this._procDataCache = { components: new Map(), pool: null };
  },

  _fetchProcessComponents(processId) {
    if (!this._procDataCache) this._resetProcDataCache();
    const key = processId || '';
    if (!this._procDataCache.components.has(key)) {
      this._procDataCache.components.set(key, Api.call('getProcessComponentsData', processId));
    }
    return this._procDataCache.components.get(key);
  },

  _fetchWarehousePoolData() {
    if (!this._procDataCache) this._resetProcDataCache();
    if (!this._procDataCache.pool) {
      // Bucket cache filled off this one fetch rather than a second call:
      // a POOL item picker (see _wireItemSelect2) needs the live
      // item+color buckets SYNCHRONOUSLY, since Select2's transport is a
      // filter over a local array, and every path that opens the form has
      // already awaited this.
      //
      // The colours of lots still being made come with it (see
      // _withComingColors). Without them the form offers what the pool
      // holds, as it did before, so their failure is not the load's.
      this._procDataCache.pool = Promise.all([
        Api.call('getWarehousePoolData'),
        Api.call('getUnfinishedPoolColors').catch(() => null)
      ]).then(([res, coming]) => {
        const withComing = (res && res.success)
          ? { ...res, data: this._withComingColors(res.data, coming && coming.success ? coming.data : []) }
          : res;
        this._cachePoolBuckets(withComing);
        return withComing;
      });
    }
    return this._procDataCache.pool;
  },

  // The pool rows, with what Pending and In Progress lots will add to them:
  // `coming` is the quantity on the way and `comingLots` the lots it is in.
  // A colour nobody has finished yet has no pool row, so it gets one with
  // nothing available. The form can then offer it, split a component by it
  // and save the lot against it, before the lot making it is Completed.
  _withComingColors(poolRows, comingColors) {
    const rows = (poolRows || []).slice();
    const keyOf = r => `${String(r.outputItemName || '').trim().toLowerCase()}|${String(r.color || '').trim().toLowerCase()}`;
    const at = new Map();
    rows.forEach((r, i) => { if (!r.productTag && !at.has(keyOf(r))) at.set(keyOf(r), i); });
    (comingColors || []).forEach(c => {
      const coming = { coming: Number(c.qty) || 0, comingLots: c.lots || [] };
      const i = at.get(keyOf(c));
      if (i !== undefined) { rows[i] = { ...rows[i], ...coming }; return; }
      rows.push({
        outputItemName: c.outputItemName, processId: c.processId, productTag: '', color: c.color,
        producedQty: 0, consumedQty: 0, availableQty: 0, countsTowardTotal: true, ...coming
      });
    });
    return rows;
  },

  // "0 avail. · 30 pending": what is ready, then what lots still being made
  // will bring.
  _availText(qty, coming) {
    return `${this.formatQty(qty)} avail.${coming > 0 ? ` · ${this.formatQty(coming)} pending` : ''}`;
  },

  // "Pending: LOT-FPHS1I-0001 (30, Amarjeet)", for a hint's tooltip.
  _comingLotsText(lots) {
    return (lots || []).map(l =>
      `${l.status || 'Pending'}: ${l.lotNumber} (${[this.formatQty(l.qty), l.assignedTo].filter(Boolean).join(', ')})`).join('  •  ');
  },

  // [{ name, color, availableQty, coming }] -- one entry per live untagged
  // Warehouse Pool bucket, which is exactly the set a POOL component can
  // actually be drawn from. Tagged (product) buckets are excluded for the
  // same reason _poolAvailByItemColor excludes them: they are finished
  // output reserved to a product, not intermediate WIP.
  _cachePoolBuckets(res) {
    const rows = (res && res.success) ? (res.data || []) : [];
    const byKey = new Map();
    rows.forEach(r => {
      if (r.productTag) return;
      const name = String(r.outputItemName || '').trim();
      const color = String(r.color || '').trim();
      if (!name || !color) return;
      const key = `${name.toLowerCase()}|${color.toLowerCase()}`;
      const entry = byKey.get(key);
      if (entry) {
        entry.availableQty += Number(r.availableQty) || 0;
        entry.coming += Number(r.coming) || 0;
      } else {
        byKey.set(key, { name, color, availableQty: Number(r.availableQty) || 0, coming: Number(r.coming) || 0 });
      }
    });
    this._poolBuckets = Array.from(byKey.values())
      .sort((a, b) => a.name.localeCompare(b.name) || a.color.localeCompare(b.color));
  },

  // How one pool bucket reads in an item picker. The available quantity is
  // part of the label rather than a separate hint because this is the
  // moment the choice is made -- a color with nothing in it is exactly what
  // the operator needs to see BEFORE picking it, not after saving.
  _poolBucketLabel(item) {
    const size = item.size ? ` [${item.size}]` : '';
    if (!item.color) return `${item.name}${size}`;
    const avail = item.availableQty === undefined ? '' : ` — ${this._availText(item.availableQty, item.coming)}`;
    return `${item.name}${size} · ${item.color}${avail}`;
  },

  // Maps a status value to the inline background/text color of its row
  // select, mirroring the badge colors the status used to render as.
  statusStyleFor(status) {
    switch (status) {
      case 'Pending': return 'background-color:#ffc107;color:#000;';
      case 'In Progress': return 'background-color:#0dcaf0;color:#fff;';
      case 'Completed': return 'background-color:#198754;color:#fff;';
      case 'Cancelled': return 'background-color:#dc3545;color:#fff;';
      default: return 'background-color:#6c757d;color:#fff;';
    }
  },

  // The COMPLETE inline style for a Production Log row's status <select> --
  // its presentation (compact font, native arrow suppressed so the coloured
  // pill reads as a badge) plus the status colour.
  //
  // rowHtml and updateStatus must both use this. updateStatus used to
  // rewrite the attribute with statusStyleFor's colours ALONE, silently
  // dropping the presentation half: changing a lot's status inline made
  // that one row's control jump back to a full-size native dropdown, and it
  // stayed that way until the next full table render.
  STATUS_SELECT_BASE_STYLE: 'font-size:0.75rem;appearance:none;-webkit-appearance:none;-moz-appearance:none;background-image:none;padding-right:0.5rem;',

  statusSelectStyle(status) {
    return this.STATUS_SELECT_BASE_STYLE + this.statusStyleFor(status);
  },

  // Changes a lot's status directly from its table row, without opening
  // the Edit Lot modal.
  async updateStatus(selectEl) {
    const idx = Number(selectEl.dataset.rowIdx);
    const p = App.State.globalProduction[idx];
    if (!p) return;

    const newStatus = selectEl.value;
    const previousStatus = p.status;
    if (newStatus === previousStatus) return;

    // A partly received lot asks first: Completed counts its balance as
    // received, Cancelled drops it. The select shows the old status until
    // the user agrees, so dismissing the question changes nothing.
    const note = this.statusChangeNote(p, newStatus);
    if (note) {
      selectEl.value = previousStatus;
      App.Utils.confirmAction(note, () => {
        selectEl.value = newStatus;
        this._saveStatus(selectEl, p, newStatus, previousStatus);
      });
      return;
    }
    await this._saveStatus(selectEl, p, newStatus, previousStatus);
  },

  async _saveStatus(selectEl, p, newStatus, previousStatus) {
    selectEl.disabled = true;
    try {
      const res = await Api.mutate('updateProductionStatus', p.rowIdx, p.qty, newStatus);
      App.Utils.showToast(res.message, !res.success);
      if (res.success) {
        p.status = newStatus;
        selectEl.setAttribute('style', this.statusSelectStyle(newStatus));
        // The row's received/balance figures follow the status. Without
        // them the status alone, on the row as it is now: a refresh behind
        // the list (loadData) may have put a new one in p's place.
        this.patchRowInPlace((res.data && res.data.row) || { rowIdx: p.rowIdx, status: newStatus });
      } else {
        selectEl.value = previousStatus;
      }
    } catch (err) {
      selectEl.value = previousStatus;
      App.Utils.showToast(err.message || 'Failed to update status', true);
    } finally {
      selectEl.disabled = false;
    }
  },

  // What changing a partly received lot's status does to the part that has
  // not come back -- null when there is nothing to ask about.
  statusChangeNote(p, newStatus) {
    const received = Number(p.receivedQty) || 0;
    const balance = Number(p.balanceQty) || 0;
    if (!(received > 0 && balance > 0)) return null;
    const lot = `Lot #${p.lotNumber} has received ${this.formatQty(received)} of ${this.formatQty(p.qty)}.`;
    if (newStatus === 'Completed') {
      return `${lot}\n\nMarking it Completed counts the ${this.formatQty(balance)} not received yet as received now: they go into the Warehouse Pool and use up their materials.\n\nContinue?`;
    }
    if (newStatus === 'Cancelled') {
      return `${lot}\n\nCancelling keeps the ${this.formatQty(received)} received and drops the ${this.formatQty(balance)} not received.\n\nContinue?`;
    }
    return null;
  },

  // ── The list, and whole lots ─────────────────────────────────────────
  // getProductionList leaves out what only an opened lot needs -- its
  // materials, its saved sheet and its edit version -- and marks each lot
  // `brief`. They were 10 of the 12.8 MB every opening of this tab waited
  // for (2026-12-26). Whatever reads them, the lot form and the production
  // sheets, asks for whole lots first: withWholeLots.

  LOTS_PER_CALL: 100,

  // Fills in the brief ones among `lots`, in place. Throws when it can't:
  // a form or a sheet made from half a lot must never open.
  async _fillIn(lots) {
    const brief = lots.filter(p => p && p.brief);
    for (let i = 0; i < brief.length; i += this.LOTS_PER_CALL) {
      const some = brief.slice(i, i + this.LOTS_PER_CALL);
      const res = await Api.call('getProductionLots', some.map(p => p.rowIdx));
      if (!res || !res.success) throw new Error((res && res.message) || 'The server did not send the lot.');
      const whole = new Map((res.data || []).map(r => [String(r.rowIdx), r]));
      const gone = some.filter(p => !whole.has(String(p.rowIdx)));
      if (gone.length) {
        this.loadData({ quiet: true });
        throw new Error(`Lot ${gone.map(p => p.lotNumber || p.rowIdx).join(', ')} is not there any more.`);
      }
      some.forEach(p => {
        const row = whole.get(String(p.rowIdx));
        // Its row too: what the lot says now may not be what the list said.
        this.patchRowInPlace(row);
        Object.assign(p, row);
      });
    }
  },

  // True once every one of `lots` is whole, and the lists their sheets read
  // are in. False, with the reason on screen, when that failed.
  async withWholeLots(lots) {
    document.body.style.cursor = 'progress';
    try {
      await Promise.all([this._fillIn(lots), this._ensureSheetLookups()]);
      return true;
    } catch (err) {
      App.Utils.showToast(`Could not load ${lots.length === 1 ? 'this lot' : 'these lots'}: ${err.message || 'no answer from the server'}`, true);
      return false;
    } finally {
      document.body.style.cursor = '';
    }
  },

  // What a lot's sheet reads besides the lot. Items Master is more than an
  // item picker: component narration and Base Unit are resolved live against
  // globalItems (_resolveDisplayNarration / _resolveDisplayUnit), so without
  // it every component falls back to its stored narration and a blanket
  // 'Pcs' unit. Each is a no-op once its list is in.
  _ensureSheetLookups() {
    return Promise.all([
      App.Process.ensureLoaded(),
      App.Color.ensureLoaded(),
      App.Item.ensureLoaded()
    ]);
  },

  // The same lists, and the products of the lot form, read behind the list
  // once it is on screen, so the first lot opened need not wait for them.
  // Whatever opens before they are in asks for its own: _ensureFormLookups,
  // withWholeLots.
  _readAhead() {
    return Promise.all([
      this._ensureSheetLookups(),
      typeof App.BOM !== 'undefined' ? App.BOM.ensureProductListLoaded() : null
    ]).catch(err => console.warn('[Production] reading ahead:', err));
  },

  // Which load of the list is the newest, and how many saves have been
  // answered since the page opened (the listener at the end of this file).
  _listSeq: 0,
  _listLoading: null,
  _writes: 0,

  // `quiet`: opening the tab again. The list read last time is shown at once
  // and the new one takes its place when it lands, keeping whatever page,
  // filters and ticks have been set by then. Without it, or with nothing
  // read yet, the table says it is loading: after a save or a delete the old
  // rows would look as if nothing had happened.
  loadData(opts) {
    const quiet = !!(opts && opts.quiet) && App.State.globalProduction.length > 0;
    const seq = ++this._listSeq;
    this._listLoading = this._loadList(seq, quiet);
    return this._listLoading;
  },

  async _loadList(seq, quiet) {
    const tbody = document.getElementById('productionTableBody');
    if (quiet) {
      App.State.selectedProduction = [];
      this.filterData(App.State.productionSearchTerm || '');
      this.renderAllActivity();
      this._showUpdating(true);
    } else {
      this._showUpdating(false);
      if (tbody) App.Utils.tableLoading(tbody, 10, 'Loading Production Logs...');
    }

    try {
      // The process names are all the table itself needs. It used to wait
      // for the colours, products, items and stock too, and the items for
      // every PO, vendor, bill and return: 6 s on the evening of 2027-01-01,
      // for a list that was ready in one. See _readAhead.
      // A list asked for before a save and answered after it shows the lot
      // as it was: ask again. Three times at most, for a busy moment.
      let response;
      for (let tries = 0; tries < 3; tries += 1) {
        const writes = this._writes;
        [response] = await Promise.all([Api.call('getProductionList'), App.Process.ensureLoaded()]);
        // Overtaken by a later load, whose list is the one to show. Whoever
        // waits for this one waits for that.
        if (seq !== this._listSeq) return this._listLoading;
        if (this._writes === writes) break;
      }
      if (!response.success) {
        App.Utils.showToast(response.message, true);
        if (!quiet) App.Utils.tableError(tbody, response.message);
        return;
      }
      App.State.productionSortBy = App.State.productionSortBy || 'dateDesc';
      this.updateColumnFilterIcons();
      if (quiet) {
        this._replaceList(response.data);
      } else {
        App.State.globalProduction = response.data;
        App.State.productionCurrentPage = 1;
        App.State.selectedProduction = [];
        this.filterData(App.State.productionSearchTerm || '');
      }
      this.renderAllActivity();
    } catch (err) {
      if (seq !== this._listSeq) return this._listLoading;
      if (quiet) {
        App.Utils.showToast(`The production list could not be refreshed and may be out of date: ${err.message || 'no answer from the server'}`, true);
      } else {
        App.Utils.tableError(tbody, err && err.message);
        App.Utils.showToast(err.message || 'Failed to load production logs', true);
      }
    } finally {
      if (seq === this._listSeq) {
        this._showUpdating(false);
        void this._readAhead();
      }
    }
  },

  // Puts a fresh list under the operator's hands: same page, same filters,
  // ticks kept on the lots still there. The table is left alone when its
  // rows come out the same, so an open status box is not shut for nothing.
  _replaceList(rows) {
    const shown = () => this._pageItems().map(p => this.rowHtml(p, App.State.globalProduction.indexOf(p))).join('');
    const before = shown();
    const total = App.State.filteredProduction.length;
    const page = App.State.productionCurrentPage;

    App.State.globalProduction = rows;
    const there = new Set(rows.map(p => String(p.rowIdx)));
    App.State.selectedProduction = App.State.selectedProduction.filter(key => there.has(String(key)));
    this._applyFilters();
    App.State.productionCurrentPage = App.Utils.clampPage(page, App.State.filteredProduction.length, App.State.productionRowsPerPage);
    if (App.State.filteredProduction.length !== total || shown() !== before) this.renderTable();
    else this.updateBulkButtons();
  },

  // Says that a newer list is on its way.
  _showUpdating(on) {
    const el = document.getElementById('productionUpdating');
    if (el) el.hidden = !on;
  },

  switchSubTab(id) {
    $$('.production-sub-tab').forEach(t => t.style.display = 'none');
    const target = document.getElementById(id);
    if (target) target.style.display = 'block';

    $$('#productionSubTabs .nav-link').forEach(btn => btn.classList.remove('active'));
    document.getElementById('btn-' + id)?.classList.add('active');

    if (id === 'issuedStockSubTab' && typeof App.Issue !== 'undefined' && !App.State.globalIssues.length) {
      App.Issue.loadData();
    }
    if (id === 'productionAllSubTab') {
      const needsIssues = typeof App.Issue !== 'undefined' && !App.State.globalIssues.length;
      Promise.resolve(needsIssues ? App.Issue.loadData() : null).then(() => this.renderAllActivity());
    } else {
      // Leaving it: its pane is hidden now, so this empties the table.
      this.renderAllActivity();
    }
    // Loaded fresh on every visit: what the floor did changes while the
    // desk is looking at something else.
    if (id === 'inspectionsSubTab' && typeof App.Inspection !== 'undefined') {
      App.Inspection.load();
    }
  },

  // Normalizes Production Log lots + Issued Stock entries into one shape
  // so the "All Activity" sub-tab can list both chronologically, each
  // tagged with its own sub-group badge.
  buildAllActivityRows() {
    const prodRows = (App.State.globalProduction || []).map(p => ({
      dateRaw: p.dateRaw,
      date: p.date,
      typeBadge: '<span class="badge bg-success">Production</span>',
      id: p.lotNumber || '—',
      details: p.outputItemName || '',
      qty: p.qty,
      extra: p.status || '',
      searchText: `${p.lotNumber || ''} ${p.outputItemName || ''} ${p.assignedBy || ''} ${p.assignedTo || ''} ${p.status || ''}`
    }));

    const issueRows = (App.State.globalIssues || []).map(iss => ({
      dateRaw: iss.dateRaw,
      date: iss.date,
      typeBadge: '<span class="badge bg-dark">Stock Issue</span>',
      id: iss.issueId,
      details: (iss.items || []).map(it => `${it.name}${it.size ? ` (${it.size})` : ''} ×${it.qty}`).join(', '),
      qty: iss.totalQty,
      extra: iss.issuedTo || '',
      searchText: `${iss.issueId || ''} ${iss.issuedTo || ''} ${iss.reference || ''} ${(iss.items || []).map(it => it.name).join(' ')}`
    }));

    return [...prodRows, ...issueRows].sort(
      (a, b) => parseRecordDate(b.dateRaw, b.date) - parseRecordDate(a.dateRaw, a.date)
    );
  },

  filterAllActivity(term) {
    App.State.productionAllSearchTerm = String(term || '');
    this.renderAllActivity();
  },

  renderAllActivity() {
    const tbody = document.getElementById('productionAllTableBody');
    if (!tbody) return;

    // Drawn only while its sub-tab is on screen, and emptied when it is not.
    // Every Production load, and every issue saved, drew this table -- each
    // lot and issue, unpaged -- into a sub-tab nobody had open: 6,900
    // elements on the page became 22,900, and every later tab switch spent
    // 90-200 ms laying them out again (2026-11-04). switchSubTab draws it on
    // the way in.
    const pane = document.getElementById('productionAllSubTab');
    if (pane && pane.style.display === 'none') {
      tbody.innerHTML = '';
      return;
    }

    const term = (App.State.productionAllSearchTerm || '').toLowerCase().trim();
    let rows = this.buildAllActivityRows();
    if (term) rows = rows.filter(r => App.Utils.matchesKeywords(r.searchText, term));

    const emptyState = document.getElementById('productionAllEmptyState');
    if (!rows.length) {
      tbody.innerHTML = '';
      if (emptyState) emptyState.style.display = 'block';
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    tbody.innerHTML = rows.map(r => `
      <tr>
        <td>${escapeHtml(r.date || '')}</td>
        <td>${r.typeBadge}</td>
        <td><strong>${escapeHtml(String(r.id || ''))}</strong></td>
        <td>${escapeHtml(r.details || '')}</td>
        <td class="text-center fw-bold">${escapeHtml(String(r.qty ?? ''))}</td>
        <td>${escapeHtml(r.extra || '')}</td>
      </tr>`).join('');
  },

  // Production had no date filter either -- "which lots did we run in
  // March" meant scrolling.
  filterByDateRange() {
    App.Utils.readDateRange('production', 'productionDateFrom', 'productionDateTo');
    this.filterData(App.State.productionSearchTerm || '');
  },

  clearDateRange() {
    App.Utils.clearDateRange('production', 'productionDateFrom', 'productionDateTo');
    this.filterData(App.State.productionSearchTerm || '');
  },

  filterData(searchTerm) {
    App.State.productionSearchTerm = searchTerm || '';
    this._applyFilters();
    App.State.productionCurrentPage = 1;
    this.renderTable();
  },

  // The lots the search, the column filters and the dates leave, sorted.
  _applyFilters() {
    const term = String(App.State.productionSearchTerm || '').toLowerCase().trim();
    const base = term
      ? App.State.globalProduction.filter(p => {
        const haystack = [p.date, p.lotNumber, p.outputItemName, p.color, p.productId, p.productName, p.status, p.assignedBy, p.assignedTo, p.remarks].join(' ');
        return App.Utils.matchesKeywords(haystack, term);
      })
      : App.State.globalProduction;
    // Applied after the column filters rather than inside them:
    // applyColumnFilters returns early when no column filter is set, and
    // the window has to hold regardless of that.
    const range = App.Utils.dateRange('production');
    App.State.filteredProduction = this.applyColumnFilters(base)
      .filter(p => App.Utils.inDateRange(p.dateRaw, p.date, range.from, range.to));
    this.sortFiltered();
  },

  // Computes the value list for a column's filter dropdown. Status uses
  // the fixed STATUS_OPTIONS list (so a status can appear even if no
  // currently loaded lot has it yet); Process/Output Item/Product
  // Tag/Assigned By/To are derived from whatever's actually loaded.
  // Process is looked up through globalProcesses the same way rowHtml
  // resolves its label, so the filter option and the row's own display
  // text can never drift apart.
  getColumnFilterOptions(key) {
    if (key === 'status') return this.statusFilterOptions();

    const values = new Set();
    (App.State.globalProduction || []).forEach(p => {
      if (key === 'process') {
        const process = (App.State.globalProcesses || []).find(pr => pr.processId === p.processId);
        values.add(process ? process.processName : (p.processId || 'Uncategorized'));
      } else if (key === 'outputItem') {
        if (p.outputItemName) values.add(p.outputItemName);
      } else if (key === 'productTag') {
        if (p.productId) values.add(p.productId);
      } else if (key === 'assignedBy') {
        if (p.assignedBy) values.add(App.Utils.formatNameCase(p.assignedBy));
      } else if (key === 'assignedTo') {
        if (p.assignedTo) values.add(App.Utils.formatNameCase(p.assignedTo));
      }
    });

    return [...values]
      .sort((a, b) => a.localeCompare(b))
      .map(v => ({ value: v, label: v }));
  },

  // The Status filter: the lot's own status, and where its inspection
  // stands -- the tag under the status (asked 2026-12-14) -- each a group
  // of its own. A lot must match both groups when both have a pick
  // (applyColumnFilters). "All checked" is filed with partially complete,
  // as its tag is (INSPECTION_TAGS).
  INSPECTION_FILTER_PREFIX: 'inspection:',

  statusFilterOptions() {
    const lot = this.STATUS_OPTIONS.map(s => ({ value: s, label: s, group: 'Lot status' }));
    const labels = new Set();
    const inspection = [];
    Object.entries(this.INSPECTION_TAGS).forEach(([stage, tag]) => {
      if (labels.has(tag.label)) return;
      labels.add(tag.label);
      inspection.push({ value: this.INSPECTION_FILTER_PREFIX + this.inspectionFilterStage(stage), label: tag.label, group: 'Inspection' });
    });
    return lot.concat(inspection);
  },

  inspectionFilterStage(stage) {
    return stage === 'complete' ? 'partial' : (stage || '');
  },

  // Updates the funnel icon's active state in each header cell to reflect
  // whether that column currently has a filter applied. Scoped to the
  // Production Log sub-tab so it never touches another module's
  // same-named .th-filter-btn buttons (see Item Master's own version,
  // which is unscoped since it's the only user of that class today).
  updateColumnFilterIcons() {
    document.querySelectorAll('#productionLogSubTab .th-filter-btn').forEach(btn => {
      const key = btn.dataset.filterKey;
      const active = (App.State.productionColumnFilters[key] || []).length > 0;
      btn.classList.toggle('active', active);
    });
  },

  // Opens (or closes, if already open for this column) the Excel-style
  // checklist dropdown anchored under the clicked header's funnel icon.
  toggleColumnFilter(evt, key) {
    evt.stopPropagation();
    let panel = document.getElementById('productionColFilterPanel');

    if (panel && panel.dataset.key === key) {
      panel.remove();
      return;
    }
    if (panel) panel.remove();

    const btn = evt.currentTarget;
    panel = document.createElement('div');
    panel.id = 'productionColFilterPanel';
    panel.className = 'col-filter-panel';
    panel.dataset.key = key;
    panel.innerHTML = `
      <div class="po-ms-search-wrap">
        <input type="text" class="form-control form-control-sm" placeholder="Search...">
      </div>
      <div class="col-filter-actions">
        <button type="button" data-action="select-all">Select All</button>
        <button type="button" data-action="clear">Clear</button>
      </div>
      <ul class="po-ms-options"></ul>`;
    document.body.appendChild(panel);

    const rect = btn.getBoundingClientRect();
    panel.style.top = `${rect.bottom + window.scrollY + 4}px`;
    panel.style.left = `${Math.min(rect.left + window.scrollX, window.scrollX + document.documentElement.clientWidth - 250)}px`;

    const searchInput = panel.querySelector('input');
    const optionsList = panel.querySelector('.po-ms-options');

    // Status has two groups, lot status and inspection: all of it in view.
    if (key === 'status') optionsList.style.maxHeight = '420px';

    const renderOptions = (term) => {
      const allOptions = this.getColumnFilterOptions(key);
      const selected = App.State.productionColumnFilters[key] || [];
      const t = (term || '').toLowerCase().trim();
      const visible = allOptions.filter(o => !t || o.label.toLowerCase().includes(t));

      // A group's name above its first option (Status: Lot status,
      // Inspection); a heading, not a choice.
      let group = '';
      optionsList.innerHTML = visible.map(o => {
        const on = selected.includes(o.value);
        const head = o.group && o.group !== group ? `<li class="po-ms-group" role="presentation">${escapeHtml(o.group)}</li>` : '';
        group = o.group || '';
        return `${head}<li class="po-ms-option${on ? ' checked' : ''}" data-value="${escapeHtml(o.value)}">
          <span class="po-ms-check">${on ? '✓' : ''}</span>
          <span>${escapeHtml(o.label)}</span>
        </li>`;
      }).join('') || '<li class="po-ms-empty">No values found</li>';
    };

    searchInput.addEventListener('input', () => renderOptions(searchInput.value));
    searchInput.addEventListener('click', e => e.stopPropagation());
    panel.addEventListener('click', e => e.stopPropagation());

    panel.querySelector('[data-action="select-all"]').addEventListener('click', () => {
      const t = searchInput.value;
      const visibleValues = this.getColumnFilterOptions(key)
        .filter(o => !t.trim() || o.label.toLowerCase().includes(t.toLowerCase()))
        .map(o => o.value);
      App.State.productionColumnFilters[key] = [...new Set([...(App.State.productionColumnFilters[key] || []), ...visibleValues])];
      this.onColumnFilterChange(key);
      renderOptions(t);
    });

    panel.querySelector('[data-action="clear"]').addEventListener('click', () => {
      App.State.productionColumnFilters[key] = [];
      this.onColumnFilterChange(key);
      renderOptions(searchInput.value);
    });

    optionsList.addEventListener('click', e => {
      const li = e.target.closest('.po-ms-option');
      if (!li) return;
      const val = li.dataset.value;
      const sel = App.State.productionColumnFilters[key] || (App.State.productionColumnFilters[key] = []);
      const idx = sel.indexOf(val);
      if (idx === -1) sel.push(val);
      else sel.splice(idx, 1);
      this.onColumnFilterChange(key);
      renderOptions(searchInput.value);
    });

    renderOptions('');
    requestAnimationFrame(() => searchInput.focus());

    if (!document.body.dataset.productionColFilterOutsideClickBound) {
      document.body.dataset.productionColFilterOutsideClickBound = '1';
      document.addEventListener('click', e => {
        const openPanel = document.getElementById('productionColFilterPanel');
        if (openPanel && !openPanel.contains(e.target) && !e.target.closest('.th-filter-btn')) {
          openPanel.remove();
        }
      });
    }
  },

  onColumnFilterChange(key) {
    this.updateColumnFilterIcons();
    App.State.productionCurrentPage = 1;
    this.filterData(App.State.productionSearchTerm || '');
  },

  clearColumnFilters() {
    App.State.productionColumnFilters = { process: [], outputItem: [], productTag: [], assignedBy: [], assignedTo: [], status: [] };
    document.getElementById('productionColFilterPanel')?.remove();
    this.updateColumnFilterIcons();
    App.State.productionCurrentPage = 1;
    this.filterData(App.State.productionSearchTerm || '');
  },

  // Narrows a base list down to rows matching every active per-column
  // filter (AND across columns, OR within a column's checked values).
  applyColumnFilters(items) {
    const { process, outputItem, productTag, assignedBy, assignedTo, status } = App.State.productionColumnFilters;
    if (!process.length && !outputItem.length && !productTag.length && !assignedBy.length && !assignedTo.length && !status.length) return items;

    return items.filter(p => {
      if (process.length) {
        const proc = (App.State.globalProcesses || []).find(pr => pr.processId === p.processId);
        const label = proc ? proc.processName : (p.processId || 'Uncategorized');
        if (!process.includes(label)) return false;
      }
      if (outputItem.length && !outputItem.includes(p.outputItemName || '')) return false;
      if (productTag.length && !productTag.includes(p.productId || '')) return false;
      if (assignedBy.length && !assignedBy.includes(App.Utils.formatNameCase(p.assignedBy))) return false;
      if (assignedTo.length && !assignedTo.includes(App.Utils.formatNameCase(p.assignedTo))) return false;
      if (status.length && !this.matchesStatusFilter(p, status)) return false;
      return true;
    });
  },

  // A lot's own status among the lot statuses picked, and its inspection
  // among the inspection tags picked: either group with no pick lets every
  // lot through, and so does an inspection group with every tag picked
  // (Select All), which would otherwise drop the lots with no tag -- a
  // Cancelled lot never inspected.
  matchesStatusFilter(p, picked) {
    const prefix = this.INSPECTION_FILTER_PREFIX;
    const lot = picked.filter(v => !v.startsWith(prefix));
    const stages = picked.filter(v => v.startsWith(prefix)).map(v => v.slice(prefix.length));
    if (lot.length && !lot.includes(p.status || '')) return false;
    const every = this.statusFilterOptions().filter(o => o.value.startsWith(prefix)).length;
    if (stages.length && stages.length < every && !stages.includes(this.inspectionFilterStage(p.inspectionStage))) return false;
    return true;
  },

  // Field/direction combos picked from the toolbar's ⇅ menu or a sortable
  // column header (production.html). statusDesc exists so the Status
  // header can flip like every other sortable column.
  SORT_COMPARATORS: {
    dateDesc: (a, b) => parseRecordDate(b.dateRaw, b.date) - parseRecordDate(a.dateRaw, a.date),
    dateAsc: (a, b) => parseRecordDate(a.dateRaw, a.date) - parseRecordDate(b.dateRaw, b.date),
    outputItemAsc: (a, b) => String(a.outputItemName || '').localeCompare(String(b.outputItemName || '')),
    outputItemDesc: (a, b) => String(b.outputItemName || '').localeCompare(String(a.outputItemName || '')),
    qtyDesc: (a, b) => (b.qty || 0) - (a.qty || 0),
    qtyAsc: (a, b) => (a.qty || 0) - (b.qty || 0),
    statusAsc: (a, b) => String(a.status || '').localeCompare(String(b.status || '')),
    statusDesc: (a, b) => String(b.status || '').localeCompare(String(a.status || ''))
  },

  sortFiltered() {
    const cmp = this.SORT_COMPARATORS[App.State.productionSortBy];
    if (cmp) App.State.filteredProduction.sort(cmp);
  },

  sortBy(value) {
    App.State.productionSortBy = value;
    this.sortFiltered();
    App.State.productionCurrentPage = 1;
    this.renderTable();
  },

  changePage(page) {
    App.State.productionCurrentPage = App.Utils.clampPage(page, App.State.filteredProduction.length, App.State.productionRowsPerPage);
    this.renderTable();
  },

  // Opens the Colorwise Production Summary modal, populating the Process
  // filter from already-loaded process master data (no extra server
  // call). presetProcessId (optional) overrides the filter's last-used
  // value -- used by the Dashboard's pipeline drill-down.
  openColorwiseSummaryModal(presetProcessId) {
    const select = document.getElementById('colorwiseSummaryProcessFilter');
    if (select) {
      if (window.jQuery?.fn?.select2 && window.jQuery(select).data('select2'))
        window.jQuery(select).select2('destroy');
      const current = presetProcessId !== undefined ? presetProcessId : select.value;
      const options = (App.State.globalProcesses || [])
        .slice()
        .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
        .map(p => `<option value="${escapeHtml(p.processId)}">${escapeHtml(p.processName)} (Seq ${p.sequence})</option>`)
        .join('');
      select.innerHTML = '<option value="">All Processes</option>' + options;
      select.value = current;
      if (window.jQuery?.fn?.select2) {
        const $s = window.jQuery(select);
        const $modal = $s.closest('.modal');
        $s.select2({
          placeholder: 'All Processes',
          width: '100%',
          allowClear: true,
          matcher: App.Utils.select2Matcher,
          dropdownParent: $modal.length ? $modal : window.jQuery(document.body)
        });
      }
    }
    const statusSelect = document.getElementById('colorwiseSummaryStatusFilter');
    if (statusSelect && window.jQuery?.fn?.select2 && !window.jQuery(statusSelect).data('select2')) {
      const $ss = window.jQuery(statusSelect);
      const $modal = $ss.closest('.modal');
      $ss.select2({
        placeholder: 'All Statuses',
        width: '100%',
        allowClear: true,
        matcher: App.Utils.select2Matcher,
        dropdownParent: $modal.length ? $modal : window.jQuery(document.body)
      });
    }
    this.renderColorwiseSummary();
    const modalEl = document.getElementById('colorwiseSummaryModal');
    if (modalEl && typeof bootstrap !== 'undefined') new bootstrap.Modal(modalEl).show();
  },

  // Aggregates qty per color across all production lots (using each
  // lot's colorBreakdown when present, else its single Color field with
  // full lot qty), split by status, honoring the Process/Status filters.
  // Reads purely from already-loaded App.State.globalProduction -- no
  // server call.
  renderColorwiseSummary() {
    const tbody = document.getElementById('colorwiseSummaryBody');
    const emptyState = document.getElementById('colorwiseSummaryEmptyState');
    if (!tbody) return;

    const processFilter = (document.getElementById('colorwiseSummaryProcessFilter') || {}).value || '';
    const statusFilter = (document.getElementById('colorwiseSummaryStatusFilter') || {}).value || '';

    // Bucketed by color+axisKey, not color alone -- two independent Color
    // Axes can legitimately share a literal color name.
    const totals = {}; // "color||axisKey" -> { color, axisKey, Pending, 'In Progress', Completed, Cancelled, lots }
    const ensure = (color, axisKey) => {
      const key = color + '||' + (axisKey || '');
      if (!totals[key]) totals[key] = { color, axisKey: axisKey || '', Pending: 0, 'In Progress': 0, Completed: 0, Cancelled: 0, lots: 0 };
      return totals[key];
    };

    (App.State.globalProduction || []).forEach(p => {
      if (processFilter && p.processId !== processFilter) return;
      if (statusFilter && p.status !== statusFilter) return;

      const entries = (p.colorBreakdown && p.colorBreakdown.length > 0)
        ? p.colorBreakdown
        : (p.color ? [{ color: p.color, qty: p.qty }] : [{ color: 'Uncolored', qty: p.qty }]);

      entries.forEach(e => {
        const bucket = ensure(e.color || 'Uncolored', e.axisKey);
        bucket.lots += 1;
        if (bucket[p.status] !== undefined) bucket[p.status] += (Number(e.qty) || 0);
      });
    });

    const rows = Object.values(totals).sort((a, b) =>
      a.color.localeCompare(b.color) || a.axisKey.localeCompare(b.axisKey));
    if (rows.length === 0) {
      tbody.innerHTML = '';
      if (emptyState) emptyState.style.display = 'block';
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    // A color name split across 2+ rows only because different axes
    // share it needs its axis shown alongside, or those rows look like
    // an unexplained duplicate; a color used by just one axis (the
    // overwhelming common case) renders exactly as before.
    const colorRowCounts = {};
    rows.forEach(t => { colorRowCounts[t.color] = (colorRowCounts[t.color] || 0) + 1; });

    tbody.innerHTML = rows.map(t => {
      const total = t.Pending + t['In Progress'] + t.Completed + t.Cancelled;
      const qualifier = colorRowCounts[t.color] > 1 ? this._axisQualifierLabel(t.axisKey) : '';
      const label = qualifier
        ? `${escapeHtml(t.color)} <small class="text-muted">(${escapeHtml(qualifier)})</small>`
        : escapeHtml(t.color);
      return `<tr>
    <td class="fw-bold">${label}</td>
    <td class="text-center">${t.lots}</td>
    <td class="text-center">${this.formatQty(t.Pending)}</td>
    <td class="text-center">${this.formatQty(t['In Progress'])}</td>
    <td class="text-center fw-bold text-success">${this.formatQty(t.Completed)}</td>
    <td class="text-center text-muted">${this.formatQty(t.Cancelled)}</td>
    <td class="text-center fw-bold">${this.formatQty(total)}</td>
  </tr>`;
    }).join('');
  },

  // ── Work Order (Date + Contractor) ───────────────────────────────────
  // Step 1 of 2: filter modal. Step 2 (generateWorkOrderPreview) groups
  // that day's lots for that contractor by Output Item Name into the
  // actual preview -- see _buildWorkOrderHtml.
  async openWorkOrderModal() {
    const form = document.getElementById('workOrderForm');
    if (form) form.reset();
    const dateInput = document.getElementById('workOrderDate');
    if (dateInput) dateInput.value = todayIso();

    await App.Contractor.ensureLoaded();
    this._initWorkOrderContractorSelect2();

    safeModalShow('workOrderModal');
  },

  // Same shape as initContractorSelect2 above, but tags:false (deliberately
  // NOT allowClear-to-create) -- this is filtering for an EXISTING
  // contractor's lots, not assigning a possibly-new one to a lot.
  _initWorkOrderContractorSelect2() {
    const selectEl = document.getElementById('workOrderContractor');
    if (!selectEl || !window.jQuery?.fn?.select2) return;

    const $select = window.jQuery(selectEl);
    if ($select.data('select2')) $select.select2('destroy');
    selectEl.innerHTML = '<option value=""></option>';

    const $parentModal = $select.closest('.modal');
    $select.select2({
      placeholder: 'Select a contractor...',
      width: '100%',
      allowClear: true,
      matcher: App.Utils.select2Matcher,
      dropdownParent: $parentModal.length ? $parentModal : window.jQuery(document.body),
      data: (App.State.globalContractors || []).map(c => ({ id: c.contractorName, text: App.Utils.formatNameCase(c.contractorName) }))
    });
  },

  generateWorkOrderPreview(e) {
    if (e) e.preventDefault();
    const date = document.getElementById('workOrderDate')?.value || '';
    const contractor = (document.getElementById('workOrderContractor')?.value || '').trim();
    if (!date || !contractor) {
      App.Utils.showToast('Pick both a Date and a Contractor.', true);
      return;
    }

    const lots = (App.State.globalProduction || []).filter(p =>
      p.dateRaw === date && App.Utils.sameText(p.assignedTo, contractor));
    if (lots.length === 0) {
      App.Utils.showToast('No production lots found for that date and contractor.', true);
      return;
    }

    // Held so printWorkOrder() prints exactly what is on screen, rather
    // than re-reading the filter form -- which is still populated behind
    // this modal and can be edited via "Edit Filters".
    this._workOrderPreview = { date, contractor, lots };

    const content = document.getElementById('workOrderPreviewContent');
    if (content) content.innerHTML = this._buildWorkOrderHtml(date, contractor, lots);

    safeModalHide('workOrderModal');
    safeModalShow('workOrderPreviewModal');
  },

  backToWorkOrderFilters() {
    safeModalHide('workOrderPreviewModal');
    safeModalShow('workOrderModal');
  },

  // Splits `items` into the FEWEST bands of at most `maxPerBand`, each as
  // close to equal size as possible (e.g. 7 items, max 5 -> 4+3, not
  // 5+2) -- so a band never ends up with just one or two lonely entries
  // stranded in an otherwise-empty row. items.length <= maxPerBand
  // (the common case) always returns exactly one band.
  _evenBands(items, maxPerBand) {
    if (items.length === 0) return [];
    const bandCount = Math.ceil(items.length / maxPerBand);
    const perBand = Math.ceil(items.length / bandCount);
    const bands = [];
    for (let i = 0; i < items.length; i += perBand) {
      bands.push(items.slice(i, i + perBand));
    }
    return bands;
  },

  // One table per distinct Output Item Name among `lots` (already filtered
  // to a single date + contractor). Colors/quantities are the PRIMARY
  // color axis only (countsTowardTotal !== false -- same convention
  // _updateColorCombinationPreview/populateComponentsConsumedDirect
  // already use elsewhere in this file), summed across every lot in that
  // item's group so two lots of the same item on the same day combine
  // into one work order line per color instead of listing twice. A lot
  // with no colorBreakdown at all falls back to its own single
  // color/qty (or a bare qty if it has no color either), mirroring
  // buildProductionSheetPrintPageHtml's own fallback.
  //
  // Every text-bearing element below sets its OWN explicit `color` rather
  // than relying on inheritance -- this preview renders live, inside the
  // page's normal DOM (not a hidden print-only container like every other
  // module's builder), so in dark mode it would otherwise inherit
  // --text-primary/--text-secondary (near-white, meant for a dark
  // background) straight through onto this deliberately-white "paper"
  // background and go nearly illegible, which is exactly what happened
  // before this was added.
  //
  // Standard A4 (printWorkOrder uses App.Print's shared A4 page geometry,
  // no overrides), but still deliberately compact -- tighter padding/
  // margins/font sizes than the other A4 builders in this file, since a
  // Work Order is a short handoff slip, not a multi-page ledger. Assigned
  // By is hoisted into the shared header (shown once) when every lot in
  // this work order shares the same one, instead of repeating it on every
  // single table.
  _buildWorkOrderHtml(dateIso, contractor, lots) {
    const BRAND = '#198754';
    const INK = '#1a1a1a';
    const displayDate = lots[0]?.date || dateIso;

    const groups = new Map(); // outputItemName -> lots[]
    lots.forEach(p => {
      const key = p.outputItemName || '(No Output Item)';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    });

    const allAssignedBy = [...new Set(lots.map(p => App.Utils.formatNameCase(p.assignedBy)).filter(Boolean))];
    const commonAssignedBy = allAssignedBy.length === 1 ? allAssignedBy[0] : '';

    const tableBlocks = Array.from(groups.entries()).map(([itemName, groupLots]) => {
      // Same processId -> Process -> processType resolution as
      // _requirementSheetTitle/rowHtml's own processLabel elsewhere in
      // this file -- one Output Item Name is expected to come from one
      // Process in practice, so the first lot's processId is enough
      // (mirrors displayDate's own "just take the first lot's" shortcut
      // below). No bracket at all when the process has no Process Type
      // set, or can no longer be found (deleted/renamed since logged).
      const groupProcess = (App.State.globalProcesses || []).find(pr => pr.processId === groupLots[0]?.processId);
      const processType = String(groupProcess?.processType || '').trim();
      const displayItemName = processType ? `(${processType}) ${itemName}` : itemName;

      const lotNumbers = [...new Set(groupLots.map(p => p.lotNumber).filter(Boolean))].join(', ') || '-';
      const assignedByList = [...new Set(groupLots.map(p => App.Utils.formatNameCase(p.assignedBy)).filter(Boolean))].join(', ') || '-';
      // Only repeat Assigned By per-table when it ISN'T already covered by
      // the shared header line below (i.e. it varies somewhere in this
      // work order) -- a single common name is shown exactly once.
      const showAssignedByHere = !commonAssignedBy && assignedByList !== '-';

      const colorTotals = new Map(); // display label -> summed qty
      groupLots.forEach(p => {
        const primaryColors = (p.colorBreakdown || []).filter(c => c.countsTowardTotal !== false);
        if (primaryColors.length > 0) {
          primaryColors.forEach(c => {
            const label = c.color + (c.size ? ` (${c.size})` : '');
            colorTotals.set(label, (colorTotals.get(label) || 0) + (toNumber(c.qty) || 0));
          });
        } else {
          const label = p.color || '-';
          colorTotals.set(label, (colorTotals.get(label) || 0) + (toNumber(p.qty) || 0));
        }
      });

      const totalQty = Array.from(colorTotals.values()).reduce((sum, qty) => sum + qty, 0);
      // Colors as COLUMN HEADERS, one row of quantities underneath -- a
      // vertical color/qty pair per row wasted most of a page on
      // whitespace for what's usually just 3-6 colors. Bands are sized
      // ADAPTIVELY per item (_evenBands), not a fixed chunk size: an item
      // with <=MAX_COLS colors always gets exactly ONE band sized to its
      // own color count, so it fully occupies the table width instead of
      // (with a fixed chunk of 4) spilling its 5th color into its own
      // near-empty trailing row. An item that genuinely needs more than
      // MAX_COLS still wraps, but split as evenly as possible (e.g. 7
      // colors -> 4+3, not 6+1) so no band is left mostly blank either.
      //
      // MAX_COLS=5, not 6: a composite color name like "Silky Blue-Navy
      // Blue / Black" needs real column width to wrap onto 2-3 lines --
      // beyond 5 columns even A4 width leaves too little per column, and
      // the header text overflowed into neighboring cells instead of
      // wrapping (word-wrap/overflow-wrap alone weren't enough once the
      // column itself got too narrow). Each <th>/<td> gets an explicit
      // width so table-layout:fixed has something concrete to enforce.
      const MAX_COLS = 5;
      const colorEntries = Array.from(colorTotals.entries());
      const bands = this._evenBands(colorEntries, MAX_COLS);
      const colWidthPct = (100 / (bands[0]?.length || 1)).toFixed(2) + '%';
      const wrapStyle = 'word-wrap:break-word;overflow-wrap:break-word;word-break:break-word;white-space:normal;';
      // border-box, or the percentage widths below are CONTENT widths and
      // each column silently adds its own padding (4px a side) and border on
      // top of its share: five columns overflowed the page by ~46px, running
      // the right-hand column and the Total figure off the edge of the PDF.
      // The percentages already sum to 100%, so the box they describe has to
      // be the whole cell.
      const cellBox = 'box-sizing:border-box;';
      const bandsHtml = bands.map(band => `
        <tr style="background:#f1f3f5;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
          ${band.map(([color]) => `<th style="width:${colWidthPct};${cellBox}padding:3px 4px;border:1px solid #ddd;text-align:center;font-size:9px;font-weight:700;color:${INK};${wrapStyle}">${escapeHtml(color)}</th>`).join('')}
        </tr>
        <tr>
          ${band.map(([, qty]) => `<td style="width:${colWidthPct};${cellBox}padding:3px 4px;border:1px solid #ddd;text-align:center;font-weight:700;color:${INK};">${this.formatQty(qty)}</td>`).join('')}
        </tr>`).join('');
      // table-layout:fixed derives each column's width from the FIRST row's
      // cell count, so the Total row has to add up to exactly that width or
      // it does not line up with the colour columns above it.
      //
      // With two or more colours that is a label cell spanning all but the
      // last column plus the figure in the last one. With a SINGLE colour --
      // which is most lots -- there is no second column to put the figure
      // in, and `Math.max(widestBandCols - 1, 1)` still emitted a colspan-1
      // label AND a figure cell beside it: two cells in a one-column table.
      // The figure was laid out past the table's right edge and printed in
      // the page margin, outside the border, on every single-colour lot on
      // the sheet. One cell carrying both label and figure is the only
      // arrangement a one-column table has room for.
      const widestBandCols = bands.length > 0 ? bands[0].length : 1;
      const totalLabelSpan = widestBandCols - 1;
      const totalCell = `${cellBox}padding:3px 6px;border:1px solid #ddd;font-weight:700;text-align:right;color:${INK};`;
      const totalRowHtml = totalLabelSpan > 0
        ? `<td colspan="${totalLabelSpan}" style="${totalCell}">Total</td>
            <td style="width:${colWidthPct};${totalCell}">${this.formatQty(totalQty)}</td>`
        : `<td style="width:${colWidthPct};${totalCell}">Total <span style="margin-left:10px;">${this.formatQty(totalQty)}</span></td>`;

      return `
    <div style="margin-bottom:8px;page-break-inside:avoid;">
      <div style="display:flex;justify-content:space-between;align-items:baseline;background:${BRAND};color:#fff;padding:3px 8px;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
        <span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.3px;">${escapeHtml(displayItemName)}</span>
        <span style="font-size:9.5px;">Lot #${escapeHtml(lotNumbers)}</span>
      </div>
      ${showAssignedByHere ? `
      <div style="font-size:9px;color:#555;padding:2px 8px;border:1px solid #ddd;border-top:none;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
        Assigned By: <strong style="color:${INK};">${escapeHtml(assignedByList)}</strong>
      </div>` : ''}
      <table style="width:100%;border-collapse:collapse;font-size:10.5px;table-layout:fixed;">
        <tbody>
          ${bandsHtml}
          <tr>
            ${totalRowHtml}
          </tr>
        </tbody>
      </table>
    </div>`;
    }).join('');

    return `
<div style="background:#fff;color:${INK};font-family:'Segoe UI',Arial,sans-serif;font-size:11px;line-height:1.45;padding:10px 16px 10px 16px;margin:0;box-sizing:border-box;width:100%;border-top:4px solid ${BRAND};border-bottom:2px solid ${BRAND};-webkit-print-color-adjust:exact;print-color-adjust:exact;">
  <div style="text-align:center;padding:2px 0 4px 0;">
    ${App.Print.brandHeaderHtml(BRAND)}
    <div style="font-size:8px;color:#555;margin-top:2px;letter-spacing:0.2px;">${PrintTemplates.companyAddress()}</div>
    <div style="font-size:9.5px;color:${BRAND};font-weight:700;margin-top:2px;letter-spacing:0.8px;text-transform:uppercase;">
      Work Order
    </div>
  </div>
  <div style="height:1.5px;background:${BRAND};margin:0 0 6px 0;-webkit-print-color-adjust:exact;print-color-adjust:exact;"></div>

  <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid #ccc;">
    <div>
      <span style="font-size:8px;color:#666;text-transform:uppercase;letter-spacing:0.4px;">Date</span>
      <div style="font-size:11px;font-weight:700;color:${INK};">${escapeHtml(displayDate)}</div>
    </div>
    <div>
      <span style="font-size:8px;color:#666;text-transform:uppercase;letter-spacing:0.4px;">Assigned To</span>
      <div style="font-size:11px;font-weight:700;color:${INK};">${escapeHtml(App.Utils.formatNameCase(contractor))}</div>
    </div>
    ${commonAssignedBy ? `
    <div>
      <span style="font-size:8px;color:#666;text-transform:uppercase;letter-spacing:0.4px;">Assigned By</span>
      <div style="font-size:11px;font-weight:700;color:${INK};">${escapeHtml(commonAssignedBy)}</div>
    </div>` : ''}
  </div>

  ${tableBlocks}
</div>`;
  },

  // Standard A4, same as every other module's print output. A5 (used in an
  // earlier round) turned out too narrow once a composite color name like
  // "Silky Blue-Navy Blue / Black" needed real column width to wrap instead
  // of overflowing into its neighbor.
  //
  // #workOrderPreviewContent is a live preview inside a modal, and @media
  // print hides modals -- so this does not print the preview element. It
  // rebuilds the same HTML into the shared bulk container, which is the path
  // every other document in the app already takes. Preview and printed page
  // come from the same _buildWorkOrderHtml call, so they cannot disagree.
  // Named downloadWorkOrderPdf because that is what the button says and what
  // it has always been called; it now opens the print dialog, where "Save as
  // PDF" produces the file. printWorkOrder is the alias for anything that
  // reads better that way.
  async downloadWorkOrderPdf() {
    const preview = this._workOrderPreview;
    if (!preview) {
      App.Utils.showToast('Generate the work order preview first.', true);
      return;
    }

    await App.Print.downloadOne(
      this._buildWorkOrderHtml(preview.date, preview.contractor, preview.lots),
      App.Print.docName({ type: 'WO', party: preview.contractor, date: preview.date }),
      { buttonId: 'workOrderDownloadBtn' }
    );
  },

  // The same PDF, handed to the share sheet -- a work order goes to the
  // contractor it names.
  async shareWorkOrderPdf() {
    const preview = this._workOrderPreview;
    if (!preview) {
      App.Utils.showToast('Generate the work order preview first.', true);
      return;
    }

    await App.Print.shareOne(
      this._buildWorkOrderHtml(preview.date, preview.contractor, preview.lots),
      App.Print.docName({ type: 'WO', party: preview.contractor, date: preview.date }),
      { buttonId: 'workOrderShareBtn' }
    );
  },

  printWorkOrder() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const preview = this._workOrderPreview;
    if (!preview) {
      App.Utils.showToast('Generate the work order preview first.', true);
      return;
    }

    App.Print.triggerBulk(
      [preview],
      wo => this._buildWorkOrderHtml(wo.date, wo.contractor, wo.lots),
      App.Print.docName({ type: 'WO', party: preview.contractor, date: preview.date })
    );
  },

  // Human-readable qualifier for an axisKey, used only to disambiguate
  // two different axes that happen to produce the exact same color name.
  _axisQualifierLabel(axisKey) {
    const key = String(axisKey || '').trim();
    if (!key) return '';
    // Every prefix an axis key can carry: computed axes (pool:, tag:,
    // merged:) and the form's own-output group (own:). The last two used to
    // come through verbatim, as "merged:frame, rim".
    const m = key.match(/^(pool|tag|merged|own):(.+)$/i);
    return m ? m[2] : key;
  },

  // The lots on the page showing.
  _pageItems() {
    const { filteredProduction, productionCurrentPage: cur, productionRowsPerPage: rpp } = App.State;
    return filteredProduction.slice((cur - 1) * rpp, cur * rpp);
  },

  renderTable() {
    const tbody = document.getElementById('productionTableBody');
    if (!tbody) return;

    const emptyState = document.getElementById('productionEmptyState');
    if (App.State.filteredProduction.length === 0) {
      tbody.innerHTML = '';
      if (emptyState) emptyState.style.display = 'block';
      App.Utils.renderPagination('productionPagination', 0, 1, App.State.productionRowsPerPage, 'production-page', 'Production Lots');
      this.updateBulkButtons();
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    const { filteredProduction, productionCurrentPage: cur, productionRowsPerPage: rpp } = App.State;
    const pageItems = this._pageItems();

    const selectAllChk = document.getElementById('selectAllProduction');
    if (selectAllChk) {
      selectAllChk.checked = pageItems.length > 0 &&
        pageItems.every(p => App.Selection.isSelected(App.State.selectedProduction, String(p.rowIdx)));
    }

    let html = '';
    pageItems.forEach(p => {
      const idx = App.State.globalProduction.indexOf(p);
      html += this.rowHtml(p, idx);
    });

    tbody.innerHTML = html;

    App.Utils.renderPagination('productionPagination', filteredProduction.length, cur, rpp, 'production-page', 'Production Lots');
    this.updateBulkButtons();
  },

  // Where each lot's inspection stands, as a tag under its status (asked
  // 2026-12-12). The stage is inspection_service.stage()'s word, which
  // getProductionList sends as inspectionStage. "All checked" -- every item
  // ticked, not yet cleared -- reads as partially complete: the inspection
  // is not done until the lot is cleared. A Cancelled lot that was never
  // inspected has no stage and no tag. Colours are the Inspections list's.
  INSPECTION_TAGS: {
    not_started: { label: 'Inspection Pending', cls: 'bg-secondary-subtle text-secondary-emphasis' },
    partial: { label: 'Inspection partially complete', cls: 'bg-primary-subtle text-primary-emphasis' },
    complete: { label: 'Inspection partially complete', cls: 'bg-primary-subtle text-primary-emphasis' },
    needs_review: { label: 'Needs admin review', cls: 'bg-warning text-dark' },
    cleared: { label: 'Inspected', cls: 'bg-success' }
  },

  inspectionTagHtml(p) {
    const tag = this.INSPECTION_TAGS[p && p.inspectionStage];
    if (!tag) return '';
    return `<div class="mt-1"><span class="badge text-wrap ${tag.cls}" data-inspection-stage="${escapeHtml(p.inspectionStage)}">${escapeHtml(tag.label)}</span></div>`;
  },

  // Production > Inspections hands its freshly loaded lots here (on opening,
  // Refresh, and closing a lot that changed), so a tick, a review or a
  // clearance shows on the Production Log without reloading it. Only rows
  // whose stage moved are redrawn.
  syncInspectionStages(lots) {
    (lots || []).forEach(lot => {
      const stage = lot && lot.inspection && lot.inspection.stage;
      if (!stage) return;
      const p = (App.State.globalProduction || []).find(r => String(r.rowIdx) === String(lot.rowIdx));
      if (!p || p.inspectionStage === stage) return;
      p.inspectionStage = stage;
      const tr = document.querySelector(`#productionTableBody tr[data-row-key="${String(p.rowIdx)}"]`);
      if (tr) tr.outerHTML = this.rowHtml(p, App.State.globalProduction.indexOf(p));
    });
  },

  // Renders one <tr> for a Production Log record. Shared by renderTable's
  // full rebuild and patchRowInPlace's single-row swap below -- keeping
  // them on one code path means an in-place patch can never drift from
  // what a full reload would have rendered for that same row.
  rowHtml(p, idx) {
    const key = String(p.rowIdx);
    const checked = App.Selection.isSelected(App.State.selectedProduction, key) ? 'checked' : '';

    const process = (App.State.globalProcesses || []).find(pr => pr.processId === p.processId);
    const processLabel = process ? process.processName : (p.processId || 'Uncategorized');

    const statusOptions = this.STATUS_OPTIONS
      .map(s => `<option value="${s}" ${s === p.status ? 'selected' : ''}>${s}</option>`)
      .join('');

    const colorBadges = (p.colorBreakdown && p.colorBreakdown.length > 0)
      ? p.colorBreakdown.map(c => `<span class="badge bg-info text-dark me-1">${escapeHtml(c.color)}${c.size ? ` (${escapeHtml(c.size)})` : ''}: ${this.formatQty(c.qty)}</span>`).join('')
      : (p.color ? `<span class="badge bg-info text-dark">${escapeHtml(p.color)}</span>` : '');

    return `<tr data-row-key="${escapeHtml(key)}">
    <td class="text-center"><input type="checkbox" class="form-check-input production-select-chk" data-key="${escapeHtml(key)}" ${checked} onchange="App.Production.onRowSelectChange()"></td>
    <td>${escapeHtml(p.date)}</td>
    <td><strong>${escapeHtml(processLabel)}</strong><br><span class="badge bg-secondary">${escapeHtml(p.lotNumber || '-')}</span>${App.LotRef?.tagsHtml(p.lotRefs) || ''}</td>
    <td>${escapeHtml(p.outputItemName || '-')}${colorBadges ? `<br>${colorBadges}` : ''}</td>
    <td>${p.productId ? `<span class="badge bg-dark fs-6 shadow-sm">${escapeHtml(p.productId)}</span><br>${escapeHtml(p.productName || '')}` : '<span class="text-muted">—</span>'}</td>
    <td class="text-center fw-bold">${this.qtyCellHtml(p)}</td>
    <td>${escapeHtml(App.Utils.formatNameCase(p.assignedBy) || '-')}</td>
    <td>${escapeHtml(App.Utils.formatNameCase(p.assignedTo) || '-')}${p.contractorPayable ? `<br><span class="badge bg-light text-dark border">${formatCurrency(p.contractorPayable)}</span>` : ''}${p.extraChargeType ? `<br><span class="badge" style="background-color:#ffc107;color:#000;" title="Extra charge included in Total Payable above">${escapeHtml(p.extraChargeType)}</span>` : ''}</td>
    <td class="text-center">
      <select class="form-select form-select-sm fw-bold border-0 shadow-sm" style="${this.statusSelectStyle(p.status)}" data-row-idx="${idx}" onchange="App.Production.updateStatus(this)" title="Change status directly without opening Edit Lot">${statusOptions}</select>
      ${this.inspectionTagHtml(p)}
    </td>
    <td>
      ${this.receiveButtonHtml(p, idx)}
      <button class="btn btn-sm btn-outline-dark btn-action w-100 mb-1" onclick="App.Production.viewProductionSheet('${idx}')">Production Sheet</button>
      <button class="btn btn-sm btn-outline-primary btn-action w-100 mb-1" onclick="App.Production.openEditModal('${idx}')">Edit Lot</button>
      <button class="btn btn-sm btn-danger btn-action w-100" onclick="App.Production.delete('${idx}')">Delete</button>
    </td>
  </tr>`;
  },

  // Patches one already-loaded row's data + its rendered <tr> after an
  // Edit Lot save, instead of a full loadData() reload (a full
  // getProductionList round-trip + rebuilding every row's HTML), which
  // flashes "Loading Production Logs..." over the whole table and resets
  // scroll position on every single-row edit.
  //
  // Mutates the SAME row object already sitting in globalProduction (and
  // therefore filteredProduction too -- filterData() derives it via
  // .filter(), which holds the same object references, not copies) so
  // nothing else needs re-pointing; mirrors the in-place mutation
  // updateStatus() already does for the status field alone.
  //
  // Trade-off accepted for this: no re-sort/re-filter happens here, so if
  // the edit changed a value the active Sort/Search depends on (e.g. its
  // Date under "Sort by Date"), the row keeps its old position/visibility
  // until the next natural full reload (tab switch, filter, refresh).
  //
  // Returns false -- so the caller can fall back to loadData() -- when the
  // row isn't currently loaded (stale local state) or isn't on the
  // currently displayed page (nothing in the DOM to patch).
  patchRowInPlace(freshRow) {
    const key = String(freshRow.rowIdx);
    const existing = App.State.globalProduction.find(r => String(r.rowIdx) === key);
    if (!existing) return false;

    Object.assign(existing, freshRow);

    const tr = document.querySelector(`#productionTableBody tr[data-row-key="${key}"]`);
    if (!tr) return false;

    const idx = App.State.globalProduction.indexOf(existing);
    tr.outerHTML = this.rowHtml(existing, idx);
    return true;
  },

  // ── Receiving processed items against a lot (migration 055) ──────────
  // A lot that comes back in parts records each delivery, colour by colour.
  // What came back goes into the Warehouse Pool on the day it is received
  // and uses up its share of the lot's materials; the rest is the lot's
  // balance. Receiving the last of it marks the lot Completed.

  isOpenStatus(status) {
    const s = String(status || '').trim().toLowerCase();
    return s === '' || s === 'pending' || s === 'in progress';
  },

  // The Lot Qty cell: the lot, then -- while it is open -- what is still to
  // come, and what has come back once anything has.
  qtyCellHtml(p) {
    const fmt = n => escapeHtml(this.formatQty(n));
    const received = Number(p.receivedQty) || 0;
    let html = `${fmt(p.qty)} Units`;
    if (this.isOpenStatus(p.status)) {
      if (received > 0) html += `<div class="small fw-normal text-success">Received ${fmt(received)}</div>`;
      html += `<div class="small text-danger">Balance ${fmt(p.balanceQty)}</div>`;
    } else if (received > 0 && p.status === 'Cancelled') {
      html += `<div class="small fw-normal text-muted">Received ${fmt(received)}</div>`;
    }
    return html;
  },

  // Receive on an open lot; on a closed one that was received in parts,
  // the way back to its receipts.
  receiveButtonHtml(p, idx) {
    if (this.isOpenStatus(p.status) && Number(p.qty) > 0) {
      return `<button class="btn btn-sm btn-success btn-action w-100 mb-1" onclick="App.Production.openReceiveModal('${idx}')" title="Record processed items that came back against this lot">Receive</button>`;
    }
    if (Number(p.receiptCount) > 0) {
      return `<button class="btn btn-sm btn-outline-success btn-action w-100 mb-1" onclick="App.Production.openReceiveModal('${idx}')">Receipts</button>`;
    }
    return '';
  },

  async openReceiveModal(idx) {
    const p = App.State.globalProduction[Number(idx)];
    if (!p) return;
    this._receiveLot = p;
    this._receiveData = null;

    const summary = document.getElementById('receiveLotSummary');
    if (summary) summary.innerHTML = '<div class="text-muted">Loading…</div>';
    ['receiveLotLines', 'receiveLotHistory', 'receiveLotTotal'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    });
    const remarks = document.getElementById('receiveLotRemarks');
    if (remarks) remarks.value = '';
    const dateEl = document.getElementById('receiveLotDate');
    if (dateEl) dateEl.value = this._todayISO();

    const modalEl = document.getElementById('receiveLotModal');
    if (modalEl && typeof bootstrap !== 'undefined') {
      bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }
    await this.loadReceipts();
  },

  _todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  },

  async loadReceipts() {
    const p = this._receiveLot;
    if (!p) return;
    try {
      const res = await Api.call('getProductionReceipts', p.rowIdx);
      if (!res.success) throw new Error(res.message || 'Could not load the receipts.');
      this._receiveData = res.data;
      this.renderReceiveModal();
    } catch (err) {
      const summary = document.getElementById('receiveLotSummary');
      if (summary) summary.innerHTML = `<div class="alert alert-danger mb-0">${escapeHtml(err.message || 'Could not load the receipts.')}</div>`;
      const form = document.getElementById('receiveLotForm');
      if (form) form.style.display = 'none';
    }
  },

  _lineLabel(line) {
    if (!line.color) return 'Whole lot';
    return line.size ? `${line.color} (${line.size})` : line.color;
  },

  renderReceiveModal() {
    const data = this._receiveData;
    if (!data) return;
    const { lot, lines, receipts, canReceive } = data;
    const fmt = n => escapeHtml(this.formatQty(n));

    const process = (App.State.globalProcesses || []).find(pr => pr.processId === lot.processId);
    const title = document.getElementById('receiveLotTitle');
    if (title) title.textContent = `Receive — Lot #${lot.lotNumber}`;

    const summary = document.getElementById('receiveLotSummary');
    if (summary) {
      summary.innerHTML = `
        <div class="card border-0 shadow-sm"><div class="card-body py-2">
          <div class="row g-2">
            <div class="col-6 col-md-3"><span class="text-muted small text-uppercase">Process</span><div class="fw-bold">${escapeHtml(process ? process.processName : lot.processId)}</div></div>
            <div class="col-6 col-md-3"><span class="text-muted small text-uppercase">Output Item</span><div class="fw-bold">${escapeHtml(lot.outputItemName || '-')}</div></div>
            <div class="col-6 col-md-2"><span class="text-muted small text-uppercase">Contractor</span><div class="fw-bold">${escapeHtml(App.Utils.formatNameCase(lot.assignedTo) || '-')}</div></div>
            <div class="col-6 col-md-4"><span class="text-muted small text-uppercase">Lot · Received · Balance</span>
              <div class="fw-bold">${fmt(lot.qty)} · <span class="text-success">${fmt(lot.receivedQty)}</span> · <span class="text-danger">${fmt(lot.balanceQty)}</span></div></div>
          </div>
        </div></div>`;
    }

    const note = document.getElementById('receiveLotClosedNote');
    if (note) {
      let text = '';
      if (lot.status === 'Completed') text = 'This lot is Completed, so all of it counts as received.';
      else if (lot.status === 'Cancelled') text = 'This lot is Cancelled. What was received stays received; the rest was dropped.';
      else if (!canReceive) text = 'Nothing is left to receive on this lot.';
      note.textContent = text;
      note.style.display = text ? '' : 'none';
    }

    const form = document.getElementById('receiveLotForm');
    if (form) form.style.display = canReceive ? '' : 'none';

    const body = document.getElementById('receiveLotLines');
    if (body) {
      body.innerHTML = lines.map((line, i) => {
        const open = line.balance > 0;
        return `<tr>
          <td>${escapeHtml(this._lineLabel(line))}</td>
          <td class="text-end">${fmt(line.qty)}</td>
          <td class="text-end text-success">${fmt(line.received)}</td>
          <td class="text-end text-danger fw-bold">${fmt(line.balance)}</td>
          <td>
            <div class="input-group input-group-sm">
              <input type="number" class="form-control receive-line-qty" data-line="${i}" min="0" max="${line.balance}" step="any"
                inputmode="decimal" placeholder="0" aria-label="Receiving now: ${escapeHtml(this._lineLabel(line))}"
                ${open ? '' : 'disabled'} oninput="App.Production.updateReceiveTotal()">
              <button type="button" class="btn btn-outline-success" ${open ? '' : 'disabled'}
                onclick="App.Production.receiveAll(${i})" title="Fill in the whole balance">All</button>
            </div>
          </td>
        </tr>`;
      }).join('');
    }

    const dateEl = document.getElementById('receiveLotDate');
    if (dateEl) {
      if (lot.dateRaw) dateEl.min = lot.dateRaw;
      dateEl.max = this._todayISO();
    }
    this.updateReceiveTotal();
    this.renderReceiptHistory(receipts, this.isOpenStatus(lot.status));
  },

  renderReceiptHistory(receipts, canDelete) {
    const host = document.getElementById('receiveLotHistory');
    if (!host) return;
    if (!receipts || receipts.length === 0) {
      host.innerHTML = '<p class="text-muted small mb-0">Nothing received against this lot yet.</p>';
      return;
    }
    const fmt = n => escapeHtml(this.formatQty(n));
    host.innerHTML = `<div class="table-responsive"><table class="table table-sm table-bordered bg-white align-middle mb-0">
      <thead class="table-light"><tr>
        <th scope="col">Date</th><th scope="col" class="text-end">Qty</th><th scope="col">Colours</th>
        <th scope="col">Remarks</th><th scope="col">By</th>${canDelete ? '<th scope="col"><span class="visually-hidden">Delete</span></th>' : ''}
      </tr></thead>
      <tbody>${receipts.map(r => `<tr>
        <td>${escapeHtml(r.date)}</td>
        <td class="text-end fw-bold">${fmt(r.qty)}</td>
        <td>${r.lines.map(l => (l.color ? `${escapeHtml(this._lineLabel(l))}: ${fmt(l.qty)}` : fmt(l.qty))).join('<br>')}</td>
        <td>${escapeHtml(r.remarks || '')}</td>
        <td>${escapeHtml(r.byName || '')}</td>
        ${canDelete ? `<td class="text-center"><button type="button" class="btn btn-sm btn-outline-danger" onclick="App.Production.deleteReceipt(${Number(r.id)})" aria-label="Delete this receipt"><i class="bi bi-trash"></i></button></td>` : ''}
      </tr>`).join('')}</tbody></table></div>`;
  },

  receiveAll(i) {
    const line = this._receiveData && this._receiveData.lines[i];
    const input = document.querySelector(`#receiveLotLines .receive-line-qty[data-line="${i}"]`);
    if (!line || !input) return;
    input.value = line.balance;
    this.updateReceiveTotal();
  },

  // The receipt as entered: [{color, size, qty}] for every line with a
  // quantity. Anything not a positive number counts as blank.
  _enteredReceiptLines() {
    const lines = (this._receiveData && this._receiveData.lines) || [];
    const out = [];
    document.querySelectorAll('#receiveLotLines .receive-line-qty').forEach(input => {
      const line = lines[Number(input.dataset.line)];
      const qty = parseFloat(input.value);
      if (line && isFinite(qty) && qty > 0) out.push({ color: line.color, size: line.size, qty, balance: line.balance, label: this._lineLabel(line) });
    });
    return out;
  },

  updateReceiveTotal() {
    const el = document.getElementById('receiveLotTotal');
    if (!el) return;
    const total = this._enteredReceiptLines().reduce((s, l) => s + l.qty, 0);
    el.textContent = total > 0 ? `Receiving ${this.formatQty(total)} now` : '';
  },

  async submitReceipt(event) {
    if (event) event.preventDefault();
    const p = this._receiveLot;
    if (!p || !this._receiveData) return;

    const entered = this._enteredReceiptLines();
    if (entered.length === 0) {
      App.Utils.showToast('Enter how many came back.', true);
      return;
    }
    const over = entered.find(l => l.qty > l.balance + 1e-9);
    if (over) {
      App.Utils.showToast(`Only ${this.formatQty(over.balance)} of ${over.label} ${over.balance === 1 ? 'is' : 'are'} still to come.`, true);
      return;
    }
    const date = (document.getElementById('receiveLotDate') || {}).value || '';
    if (!date) {
      App.Utils.showToast('Enter the date the items were received.', true);
      return;
    }

    const btn = document.getElementById('receiveLotSubmitBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await Api.mutate('saveProductionReceipt', {
        rowIdx: p.rowIdx,
        date,
        remarks: ((document.getElementById('receiveLotRemarks') || {}).value || '').trim(),
        lines: entered.map(l => ({ color: l.color, size: l.size, qty: l.qty }))
      });
      App.Utils.showToast(res.message, !res.success);
      if (!res.success) return;
      this._applyFreshRow(res.data && res.data.row);
      const modalEl = document.getElementById('receiveLotModal');
      if (modalEl && typeof bootstrap !== 'undefined') bootstrap.Modal.getOrCreateInstance(modalEl).hide();
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to save the receipt', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  deleteReceipt(receiptId) {
    const data = this._receiveData;
    const receipt = data && data.receipts.find(r => Number(r.id) === Number(receiptId));
    if (!receipt) return;
    App.Utils.confirmAction(
      `Delete the receipt of ${this.formatQty(receipt.qty)} dated ${receipt.date}?\n\nIts items come back out of the Warehouse Pool and its materials go back into stock.`,
      async () => {
        try {
          const res = await Api.mutate('deleteProductionReceipt', Number(receiptId));
          App.Utils.showToast(res.message, !res.success);
          if (!res.success) return;
          this._applyFreshRow(res.data && res.data.row);
          await this.loadReceipts();
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete the receipt', true);
        }
      }
    );
  },

  // A lot the server just changed: patch its row, or reload when it is not
  // on the page. Keeps _receiveLot pointing at the live record.
  _applyFreshRow(row) {
    if (!row) return;
    if (!this.patchRowInPlace(row)) this.loadData();
    const live = (App.State.globalProduction || []).find(r => String(r.rowIdx) === String(row.rowIdx));
    if (live) this._receiveLot = live;
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedProduction, 'production-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedProduction, 'production-select-chk', 'selectAllProduction');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    const count = App.State.selectedProduction.length;
    App.Selection.updateButton('btnBulkDeleteProduction', count, '<i class="bi bi-trash"></i> Delete Selected');
    App.Selection.updateButton('btnBulkPrintProduction', count, '<i class="bi bi-printer"></i> Print Selected');
    App.Selection.updateButton('btnBulkDownloadPdfProduction', count, '<i class="bi bi-file-earmark-pdf"></i> Download PDFs');
    App.Selection.updateButton('btnBulkShareProduction', count, '<i class="bi bi-share"></i> Share Selected');
  },

  async bulkDelete() {
    const selected = App.State.selectedProduction.slice();
    if (selected.length === 0) return;

    // Lets the server skip (not blindly delete) any row that no longer
    // matches what was on screen when it was selected.
    const expectedRows = (App.State.globalProduction || [])
      .filter(p => App.Selection.isSelected(selected, String(p.rowIdx)))
      .map(p => ({ rowIdx: p.rowIdx, expectedProductId: p.productId, expectedQty: p.qty }));

    App.Utils.confirmAction(
      `Are you sure you want to permanently delete ${selected.length} selected production record(s)?`,
      async () => {
        try {
          const res = await Api.mutate('deleteProductionBulk', selected, expectedRows);
          App.Utils.showToast(res.message, !res.success);
          if (res.success) {
            App.State.selectedProduction = [];
            await this.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete production records', true);
        }
      }
    );
  },

  // Renders each selected lot through the SAME path Print Sheet uses --
  // populate the sheet, then take the markup out of the print container --
  // rather than through buildProductionSheetPrintPageHtml, which is a second,
  // simpler rendering of a production sheet.
  //
  // Driving bulk from that other builder is why one lot printed with a
  // different table layout depending on whether it was reached through "Print
  // Sheet" or "Print Selected". There is one layout now, and Download PDFs
  // shares it too.
  async bulkPrint() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const lots = this._selectedLots();
    if (lots.length === 0) return;

    const container = document.getElementById('print-production-sheet-container');
    if (!container) {
      console.warn('[Print] Production sheet container not found');
      return;
    }
    if (!(await this.withWholeLots(lots))) return;

    // The dialog may have a sheet open behind this; put it back afterwards so
    // printing a selection does not change what the user is looking at.
    const openSheet = App.State.currentProductionSheet;
    try {
      // Each page is the sheet as Print Sheet prints it: the container with
      // its frame (liftPage), drawing its own cells (cellsOwn) -- not
      // repainted at 11px by the print rules, which threw away the sizes
      // the sheet was fitted to one page with.
      App.Print.triggerBulk(
        lots,
        p => {
          this._populateProductionSheetData(p);
          this._buildProductionSheetForExport();
          return App.Print.liftPage('print-production-sheet-container');
        },
        App.Print.docName({ type: 'PRD', date: true }),
        { landscape: this._printOptions().landscape, cellsOwn: true }
      );
    } finally {
      App.State.currentProductionSheet = openSheet;
      if (openSheet) this._buildProductionSheetForExport();
    }
  },

  // "Download PDFs" -- one separately-named Production Sheet per selected lot.
  //
  // Each lot is populated into the print container and captured from there,
  // exactly as Print Sheet and the single Download PDF do. That is the whole
  // point: buildProductionSheetPrintPageHtml is a SECOND, simpler rendering of
  // a production sheet, and driving bulk export from it meant the file you got
  // from "Download PDFs" had a different table layout from the one you got
  // from "Print Sheet" for the very same lot.
  async bulkDownloadPDF() {
    const lots = this._selectedLots();
    if (!(await this.withWholeLots(lots))) return;
    const documents = this._selectedSheetDocuments(lots);
    if (!documents.length) return;
    await App.Print.downloadMany(documents, App.Print.bulkZipName('PRD'),
      { buttonId: 'btnBulkDownloadPdfProduction' });
  },

  // "Share Selected" -- the same files, handed to the share sheet.
  async bulkShare() {
    const lots = this._selectedLots();
    if (!(await this.withWholeLots(lots))) return;
    const documents = this._selectedSheetDocuments(lots);
    if (!documents.length) return;
    await App.Print.shareMany(documents, App.Print.bulkZipName('PRD'),
      { buttonId: 'btnBulkShareProduction' });
  },

  _selectedLots() {
    const selected = App.State.selectedProduction || [];
    if (selected.length === 0) return [];
    return App.State.globalProduction.filter(p => App.Selection.isSelected(selected, String(p.rowIdx)));
  },

  // The selected lots' sheets as separately-named documents, [] when there
  // is nothing to export. `lots` are whole ones (withWholeLots).
  //
  // Sequential on purpose -- every iteration reuses the one shared container,
  // so overlapping builds would interleave and corrupt each other's output.
  _selectedSheetDocuments(lots = this._selectedLots()) {
    if (lots.length === 0) return [];

    const container = document.getElementById('print-production-sheet-container');
    if (!container) {
      console.warn('[PDF] Production sheet container not found');
      return [];
    }

    const landscape = this._printOptions().landscape;
    // The dialog may have a sheet open behind this; put it back afterwards so
    // a bulk export does not silently change what the user is looking at.
    const openSheet = App.State.currentProductionSheet;
    const documents = [];

    try {
      for (const p of lots) {
        this._populateProductionSheetData(p);
        this._buildProductionSheetForExport();
        // The container itself, frame included, as the single Download PDF
        // sends it -- and onePage, so a server whose fonts run wider than
        // the browser's shrinks the sheet slightly rather than spill it.
        documents.push({
          filename: `${this._productionSheetDocName()}.pdf`,
          html: App.Print.documentHtml(container),
          landscape,
          onePage: true
        });
      }
    } finally {
      App.State.currentProductionSheet = openSheet;
      if (openSheet) this._buildProductionSheetForExport();
    }

    return documents;
  },

  // Builds a fully self-contained "Production Material Requirement Sheet"
  // page (mirrors #print-production-sheet-container's markup/styling)
  // for bulk printing.

  // Takes the record's POSITION in globalProduction, like every other row
  // action button (viewProductionSheet / openEditModal), rather than having
  // rowHtml interpolate rowIdx/productId/qty into the onclick attribute.
  //
  // That older shape built a JS string literal out of escapeHtml(productId),
  // and escapeHtml is an HTML escaper: the browser HTML-decodes an onclick
  // attribute BEFORE parsing it as JavaScript, so its &#39; turns back into
  // a bare ' inside the literal. A Product ID containing an apostrophe
  // therefore produced a syntax error (Delete silently did nothing) and, for
  // any product name an operator can type, was an injection point into this
  // page's own script context. Reading the record out of state instead means
  // no user text is ever concatenated into executable markup.
  delete(idx) {
    const p = App.State.globalProduction[Number(idx)];
    if (!p) return;
    const { rowIdx, productId, qty } = p;
    App.Utils.confirmAction(
      `Are you sure you want to permanently delete this Production Lot (Qty: ${qty})?`,
      async () => {
        try {
          const res = await Api.mutate('deleteProduction', rowIdx, productId, qty);
          App.Utils.showToast(res.message, !res.success);
          if (res.success) {
            await this.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete Production Log', true);
        }
      }
    );
  },

  // Rewrites the narration/unit/item-name STORED on every already-logged
  // lot to the current Items Master values
  // (production_service.refresh_production_components_from_items_master).
  //
  // Lots saved from now on write narration fresh anyway
  // (production_service._with_master_narration), so in normal use this is
  // a one-off catch-up for lots logged before an Items Master value was
  // set/corrected, or before an item was renamed/re-cased.
  //
  // Confirmed first because it writes across every historical lot at once,
  // and re-runnable: a lot already in sync is left untouched.
  refreshFromItemsMaster() {
    App.Utils.confirmAction(
      'Refresh every already-logged production lot\'s stored narration, unit, and item name to match Items Master?\n\n' +
      'Quantities, colours, item identities and status are never changed. Item name is only corrected to fix ' +
      'casing/spelling drift for the same item — never repointed to a different one. A blank unit is filled in with ' +
      'the item\'s Base Unit; a component recorded in another unit (Gross, say) keeps it, so its quantity ' +
      'still means what was recorded.\n\n' +
      'An open Production Sheet is re-rendered with the new values, discarding any edits in it you have not saved.',
      async () => {
        const btn = document.getElementById('btnRefreshProductionFromItems');
        const original = btn?.innerHTML;
        if (btn) {
          btn.disabled = true;
          btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span> Refreshing...';
        }
        try {
          const res = await Api.mutate('refreshProductionComponentsFromItemsMaster');
          App.Utils.showToast(res.message, !res.success);
          if (res.success) {
            const openSheetKey = this._openProductionSheetRowKey();
            if (typeof App.Item !== 'undefined') await App.Item.loadData();
            await this.loadData();
            await this._rerenderOpenProductionSheet(openSheetKey);
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to refresh production lots from Items Master', true);
        } finally {
          if (btn) {
            btn.disabled = false;
            btn.innerHTML = original;
          }
        }
      }
    );
  },

  // The stable rowIdx of the lot whose Production Sheet dialog is
  // currently open, or null if the dialog is closed. Used to re-render
  // that sheet after a refresh.
  _openProductionSheetRowKey() {
    const modalEl = document.getElementById('productionSheetModal');
    if (!modalEl || !modalEl.classList.contains('show')) return null;
    const p = this._lotOfSheet(App.State.currentProductionSheet);
    return p ? String(p.rowIdx) : null;
  },

  // The lot a sheet was made for, as the list has it now. Found by the lot
  // and not by its place in the list: a refresh behind the open dialog can
  // move every lot along by one, and Save would write this sheet onto the
  // lot that took its place.
  _lotOfSheet(sheet) {
    if (!sheet || !sheet.rowKey) return null;
    return (App.State.globalProduction || []).find(p => String(p.rowIdx) === sheet.rowKey) || null;
  },

  // Repaints an already-open Production Sheet dialog from the freshly
  // reloaded lot data, so a "Refresh from Items Master" is reflected in
  // the sheet the operator is looking at instead of only on the next
  // reopen. No-op when the dialog is closed (it rebuilds from scratch on
  // every open anyway) or when the lot is no longer present.
  async _rerenderOpenProductionSheet(rowKey) {
    if (!rowKey) return;
    const p = (App.State.globalProduction || []).find(r => String(r.rowIdx) === String(rowKey));
    if (!p) return;
    if (!(await this.withWholeLots([p]))) return;
    if (this._openProductionSheetRowKey() !== String(rowKey)) return;
    this._populateProductionSheetData(p);
  },

  // Trims floating-point noise (e.g. 0.1 * 3 = 0.30000000000000004) for
  // display. Duplicates api.js's shared formatQty verbatim, matching
  // source's own choice to keep its own copy here.
  formatQty(value) {
    const n = toNumber(value);
    return Number(n.toFixed(4)).toString();
  },

  // ── Create/Edit Lot modal: cascading Size->Model->Process Type->Process ──
  // Mirrors Process/BOM's own cascading-dropdown pattern (see process.js).

  _suppressCascade: false,
  _compLoadSeq: 0,

  populateProductSelect() {
    const select = document.getElementById('productionProductId');
    if (!select) return;

    const currentValue = select.value;
    let html = '<option value="">— Untagged (stays in Warehouse Pool only) —</option>';
    (App.State.globalBOMs || []).forEach(bom => {
      html += `<option value="${escapeHtml(bom.productId)}">${escapeHtml(bom.productId)} (${escapeHtml(bom.productName)})</option>`;
    });
    select.innerHTML = html;
    select.value = currentValue;
  },

  handleProductChange(productId) {
    const nameHiddenInput = document.getElementById('productionProductNameHidden');
    const idHiddenInput = document.getElementById('productionProductIdHidden');
    if (!productId) {
      if (nameHiddenInput) nameHiddenInput.value = '';
      if (idHiddenInput) idHiddenInput.value = '';
      return;
    }
    const matchedBOM = (App.State.globalBOMs || []).find(b => b.productId === productId);
    if (idHiddenInput) idHiddenInput.value = productId;
    if (nameHiddenInput) nameHiddenInput.value = matchedBOM ? matchedBOM.productName : '';
  },

  // Keeps an Edit Lot's own saved value selectable even when it is no
  // longer among the options the dropdown builds from. Every select in
  // this cascade is populated from ACTIVE processes only, so reopening a
  // lot whose process was since deactivated (or deleted, or whose
  // size/model/type combination no longer has any active process left)
  // assigned select.value a value with no matching <option> -- which the
  // DOM silently resolves to "". For Size/Model/Type that showed the
  // operator a blank, disabled field; for Process it was an outright save
  // blocker: the submit handler re-enables that field to read it into
  // FormData, read "", and the server rejected the save with 'A Process
  // must be selected for this lot.' on a lot that plainly has one.
  //
  // The lot's real value is preserved rather than silently swapped for a
  // valid-looking one -- an edit must never repoint a lot at a different
  // process as a side effect of merely opening it. The Process caller
  // passes an explicitly "(inactive)" label so the operator can see why
  // that option isn't in the normal list; the Size/Model/Type ones just
  // read back their own saved value.
  _ensureSelectedOption(select, value, label) {
    if (!select || !value) return;
    if (Array.from(select.options).some(o => o.value === value)) return;
    select.add(new Option(label || value, value, true, true));
  },

  populateSizeSelect(isDisabled = false, selectedValue = null) {
    const select = document.getElementById('productionSize');
    if (!select) return;

    select.disabled = Boolean(isDisabled);

    if (window.jQuery?.fn?.select2 && window.jQuery(select).data('select2')) {
      window.jQuery(select).select2('destroy');
    }

    const sizesPresent = new Set(
      (App.State.globalProcesses || []).filter(p => p.active).map(p => App.Utils.getSizeFromOutputItemName(p.outputItemName))
    );
    const ordered = App.Utils.PROCESS_SIZE_LIST.filter(s => sizesPresent.has(s));
    if (sizesPresent.has('General')) ordered.push('General');

    let html = '<option value="">Choose a Size...</option>';
    ordered.forEach(s => { html += `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`; });
    select.innerHTML = html;

    if (selectedValue !== null) {
      this._ensureSelectedOption(select, selectedValue);
      select.value = selectedValue;
    } else {
      select.value = '';
      if (!isDisabled) App.Utils.autoSelectOnlyOption(select);
    }

    if (window.jQuery?.fn?.select2) {
      window.jQuery(select).select2({
        placeholder: 'Choose a Size...',
        width: '100%',
        matcher: App.Utils.select2Matcher,
        dropdownParent: App.Utils.select2DropdownParent(select)
      });
    }
  },

  handleSizeChange(size) {
    if (this._suppressCascade) return;
    this.populateModelSelect(size);
    const modelSelect = document.getElementById('productionModel');
    return this.handleModelChange(modelSelect ? modelSelect.value : '');
  },

  populateModelSelect(sizeFilter, isDisabled = !sizeFilter, selectedValue = null) {
    const select = document.getElementById('productionModel');
    if (!select) return;

    select.disabled = Boolean(isDisabled);

    if (window.jQuery?.fn?.select2 && window.jQuery(select).data('select2')) {
      window.jQuery(select).select2('destroy');
    }

    const matches = (App.State.globalProcesses || []).filter(p => p.active)
      .filter(p => !sizeFilter || App.Utils.getSizeFromOutputItemName(p.outputItemName) === sizeFilter);

    const modelsPresent = new Set(matches.map(p => App.Utils.getModelFromOutputItemName(p.outputItemName)));
    const modelNames = (App.State.globalModels || []).map(m => m.name);
    const ordered = modelNames.filter(m => modelsPresent.has(m));
    if (modelsPresent.has('General')) ordered.push('General');

    let html = sizeFilter ? '<option value="">Choose a Model...</option>' : '<option value="">Choose a Size first...</option>';
    ordered.forEach(m => { html += `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`; });
    select.innerHTML = html;

    if (selectedValue !== null) {
      this._ensureSelectedOption(select, selectedValue);
      select.value = selectedValue;
    } else {
      select.value = '';
      if (!isDisabled && sizeFilter) App.Utils.autoSelectOnlyOption(select);
    }

    if (window.jQuery?.fn?.select2) {
      window.jQuery(select).select2({
        placeholder: sizeFilter ? 'Choose a Model...' : 'Choose a Size first...',
        width: '100%',
        matcher: App.Utils.select2Matcher,
        dropdownParent: App.Utils.select2DropdownParent(select)
      });
    }
  },

  handleModelChange(model) {
    if (this._suppressCascade) return;
    const size = document.getElementById('productionSize')?.value || '';
    this.populateProcessTypeSelect(size, model);
    const typeSelect = document.getElementById('productionProcessType');
    return this.handleProcessTypeChange(typeSelect ? typeSelect.value : '');
  },

  populateProcessTypeSelect(sizeFilter, modelFilter, isDisabled = !(sizeFilter && modelFilter), selectedValue = null) {
    const select = document.getElementById('productionProcessType');
    if (!select) return;

    select.disabled = Boolean(isDisabled);

    if (window.jQuery?.fn?.select2 && window.jQuery(select).data('select2')) {
      window.jQuery(select).select2('destroy');
    }

    const matches = (App.State.globalProcesses || []).filter(p => p.active)
      .filter(p => !sizeFilter || App.Utils.getSizeFromOutputItemName(p.outputItemName) === sizeFilter)
      .filter(p => !modelFilter || App.Utils.getModelFromOutputItemName(p.outputItemName) === modelFilter);

    const typesPresent = new Set(matches.map(p => String(p.processType || 'General').trim().toLowerCase()));
    const typeNames = (App.State.globalProcessTypes || []).map(t => t.name);
    const ordered = typeNames.filter(t => typesPresent.has(t.trim().toLowerCase()));
    if (typesPresent.has('general')) ordered.push('General');

    let html = modelFilter ? '<option value="">Choose a Process Type...</option>' : '<option value="">Choose a Model first...</option>';
    ordered.forEach(t => { html += `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`; });
    select.innerHTML = html;

    if (selectedValue !== null) {
      this._ensureSelectedOption(select, selectedValue);
      select.value = selectedValue;
    } else {
      select.value = '';
      if (!isDisabled && modelFilter) App.Utils.autoSelectOnlyOption(select);
    }

    if (window.jQuery?.fn?.select2) {
      window.jQuery(select).select2({
        placeholder: modelFilter ? 'Choose a Process Type...' : 'Choose a Model first...',
        width: '100%',
        matcher: App.Utils.select2Matcher,
        dropdownParent: App.Utils.select2DropdownParent(select)
      });
    }
  },

  handleProcessTypeChange(type) {
    if (this._suppressCascade) return;
    const size = document.getElementById('productionSize')?.value || '';
    const model = document.getElementById('productionModel')?.value || '';
    this.populateProcessSelect(size, type, model);
    const processSelect = document.getElementById('productionProcessId');
    return this.handleProcessChange(processSelect ? processSelect.value : '');
  },

  populateProcessSelect(sizeFilter, typeFilter, modelFilter, isDisabled = !(sizeFilter && modelFilter && typeFilter), selectedValue = null) {
    const select = document.getElementById('productionProcessId');
    if (!select) return;

    select.disabled = Boolean(isDisabled);

    if (window.jQuery?.fn?.select2 && window.jQuery(select).data('select2')) {
      window.jQuery(select).select2('destroy');
    }

    const matches = (App.State.globalProcesses || []).filter(p => p.active)
      .filter(p => !sizeFilter || App.Utils.getSizeFromOutputItemName(p.outputItemName) === sizeFilter)
      .filter(p => !modelFilter || App.Utils.getModelFromOutputItemName(p.outputItemName) === modelFilter)
      .filter(p => !typeFilter || App.Utils.sameText(p.processType || 'General', typeFilter));

    let html = typeFilter ? '<option value="">Choose a Process...</option>' : '<option value="">Choose a Process Type first...</option>';

    if (typeFilter) {
      const byStage = new Map();
      matches.forEach(p => {
        if (!byStage.has(p.sequence)) byStage.set(p.sequence, []);
        byStage.get(p.sequence).push(p);
      });
      [...byStage.keys()].sort((a, b) => a - b).forEach(seq => {
        html += `<optgroup label="Stage ${escapeHtml(String(seq))}">`;
        byStage.get(seq).forEach(p => { html += `<option value="${escapeHtml(p.processId)}">${escapeHtml(p.processName)}</option>`; });
        html += '</optgroup>';
      });
    } else {
      matches.forEach(p => { html += `<option value="${escapeHtml(p.processId)}">${escapeHtml(p.processName)} (Seq ${escapeHtml(String(p.sequence))})</option>`; });
    }

    select.innerHTML = html;

    if (selectedValue !== null) {
      const savedProcess = (App.State.globalProcesses || []).find(p => p.processId === selectedValue);
      this._ensureSelectedOption(select, selectedValue, `${savedProcess ? savedProcess.processName : selectedValue} (inactive)`);
      select.value = selectedValue;
    } else {
      select.value = '';
      if (!isDisabled && typeFilter) App.Utils.autoSelectOnlyOption(select);
    }

    this.initProcessSelect2();
  },

  initProcessSelect2() {
    const selectEl = document.getElementById('productionProcessId');
    if (!selectEl || !window.jQuery?.fn?.select2) return;
    const $select = window.jQuery(selectEl);
    if ($select.data('select2')) $select.select2('destroy');
    const $parentModal = $select.closest('.modal');
    $select.select2({ placeholder: 'Choose a Process...', width: '100%', matcher: App.Utils.select2Matcher, dropdownParent: $parentModal.length ? $parentModal : window.jQuery(document.body) });
  },

  // Fired when Process changes: populates Output Item Name / Product tag
  // visibility, then branches into the multi-axis Color Checklist (see
  // populateColorChecklist) when this process has configured color
  // sub-groups, or the plain single-Qty Components table otherwise.
  async handleProcessChange(processId) {
    if (this._suppressCascade) return;
    const seq = ++this._compLoadSeq;
    this._resetProcDataCache();
    App.LotRef?.load(processId);

    const tagWrapper = document.getElementById('productionProductTagWrapper');
    const outputEl = document.getElementById('productionOutputItemName');
    const process = (App.State.globalProcesses || []).find(p => p.processId === processId);

    if (outputEl) outputEl.value = process ? (process.outputItemName || '') : '';

    if (tagWrapper) tagWrapper.style.display = (process && process.isFinalStage) ? '' : 'none';
    if (!process || !process.isFinalStage) {
      const select = document.getElementById('productionProductId');
      if (select) select.value = '';
      this.handleProductChange('');
    }

    // Before the new process is read, not after: Save pressed in between
    // would store the last process's materials under this one.
    this.clearComponentsTable();
    this.clearColorMatrix();
    const colors = await this.populateColorChecklist(processId, seq);
    if (seq !== this._compLoadSeq) return;
    if (this._colorLoadError)
      App.Utils.showToast(`Could not load this process's colors: ${this._colorLoadError} Choose the process again before you save.`, true);

    const addColorsBtn = document.getElementById('productionAddColorsBtn');
    const revertColorsBtn = document.getElementById('productionRevertColorsBtn');
    if (revertColorsBtn) revertColorsBtn.style.display = 'none';
    if (colors.length === 0) {
      await this.populateComponentsFromProcess(processId, '', seq);
      if (seq !== this._compLoadSeq) return;
      if (addColorsBtn) addColorsBtn.style.display = processId ? '' : 'none';
    } else {
      await this.populateCommonComponentsFromProcess(processId, seq);
      if (seq !== this._compLoadSeq) return;
      if (addColorsBtn) addColorsBtn.style.display = 'none';
    }
    this.refreshPayableHint();
  },

  async populateComponentsFromProcess(processId, colorGroup, seq) {
    this.clearComponentsTable();
    if (!processId) return;

    try {
      const res = await this._fetchProcessComponents(processId);
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      const all = res.success ? (res.data || []) : [];
      const components = all.filter(c => !c.colorGroup || App.Utils.isCommonColorGroup(c.colorGroup) || App.Utils.sameText(c.colorGroup, colorGroup || ''));
      const lotQty = toNumber(document.getElementById('productionQty')?.value) || 0;
      components.forEach(c => this.addComponentRow({
        itemName: c.itemName,
        size: c.size,
        // Live from Items Master, not the recipe row's own possibly stale
        // stored value -- see _resolveDisplayNarration.
        narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration),
        sourceType: c.sourceType,
        qty: lotQty > 0 ? lotQty * c.qtyPerUnit : c.qtyPerUnit,
        qtyPerUnit: c.qtyPerUnit,
        unit: c.unit
      }));
      await this.refreshPoolAvailability();
    } catch (err) {
      if (seq === undefined || seq === this._compLoadSeq) App.Utils.showToast(err.message || 'Failed to load process recipe', true);
    }
  },

  // ── Colors to Produce checklist ──────────────────────────────────────
  // Ported from Script_Production.html's own Color Checklist system.

  // Populates the interactive Colors-to-Produce checklist with this
  // process's configured color sub-groups. Shows the checklist + Per-
  // Color matrix (hiding the single Qty field) only when at least one
  // color exists. Returns the list of colors. _colorLoadError says why, when
  // the colors or their groups could not be read: an empty list then means
  // "not known", not "none".
  async populateColorChecklist(processId, seq) {
    const wrapper = document.getElementById('productionColorWrapper');
    const checklistEl = document.getElementById('productionColorChecklist');
    const qtyWrapper = document.getElementById('productionQtyWrapper');
    const qtyInput = document.getElementById('productionQty');
    const sectionLabel = document.getElementById('productionComponentsSectionLabel');
    if (!wrapper || !checklistEl) return [];

    checklistEl.innerHTML = '';
    this._customColorGroupOptions = [];
    // A different process means different axes, so any allocation typed
    // against the old checklist describes colors that no longer exist.
    // The edit path re-seeds this from the saved lot afterwards.
    this.clearAllocationValues();
    this.refreshAllocationGrid();

    let colors = [];
    let failed = '';
    if (processId) {
      try {
        const res = await Api.call('getProcessColorGroups', processId);
        if (!res.success) throw new Error(res.message);
        colors = res.data || [];
      } catch (err) {
        failed = err?.message || 'please try again.';
      }
    }
    if (seq !== undefined && seq !== this._compLoadSeq) return colors;
    this._colorLoadError = failed;

    if (colors.length === 0) {
      wrapper.style.display = 'none';
      if (qtyWrapper) qtyWrapper.style.display = '';
      if (qtyInput) qtyInput.required = true;
      if (sectionLabel) sectionLabel.innerText = 'Components Consumed';
      this.hideColorMatrix();
      this._refreshCustomColorGroupSelect();
      this.initCustomColorInputSelect2();
      return [];
    }

    if (qtyWrapper) qtyWrapper.style.display = 'none';
    if (qtyInput) { qtyInput.required = false; qtyInput.value = ''; }
    wrapper.style.display = '';
    if (sectionLabel) sectionLabel.innerText = 'Common Components';
    this.showColorMatrix();

    await this.renderGroupedColorChecklist(processId, colors, seq);
    if (seq === undefined || seq === this._compLoadSeq) {
      this._refreshCustomColorGroupSelect();
      this.initCustomColorInputSelect2();
      // Paint the per-color "avail." hints as soon as the rows exist,
      // rather than waiting for the components tables further down to
      // finish loading -- this reads only already-cached data, and
      // refreshPoolAvailability re-runs it afterward once Stock has
      // landed too.
      await this.refreshColorChecklistAvailability(processId, seq);
    }

    return colors;
  },

  // Searchable Select2 for the "Custom Sub-Group" color input, sourced
  // from Color Master with free-text tags allowed (createTag) -- lets the
  // operator pick an existing Color Master name or type a genuinely new
  // one, instead of a plain text box with no autocomplete/dedup help.
  // Torn down and re-initialized each time the checklist reloads (see
  // populateColorChecklist) so it never leaks a stale instance across a
  // process switch.
  initCustomColorInputSelect2() {
    const selectEl = document.getElementById('productionCustomColorInput');
    if (!selectEl || !window.jQuery?.fn?.select2) return;

    const $select = window.jQuery(selectEl);
    if ($select.data('select2')) $select.select2('destroy');
    selectEl.innerHTML = '';

    const $modal = $select.closest('.modal');
    $select.select2({
      placeholder: 'Custom sub-group name…',
      width: '100%',
      tags: true,
      matcher: App.Utils.select2Matcher,
      dropdownParent: $modal.length ? $modal : window.jQuery(document.body),
      createTag(params) {
        const term = (params.term || '').trim();
        if (!term) return null;
        const existing = (App.State.globalColors || []).find(c => App.Utils.sameText(c.name, term));
        if (existing) return { id: existing.name, text: existing.name };
        return { id: term, text: term, newTag: true };
      }
    });
  },

  destroyCustomColorInputSelect2() {
    const selectEl = document.getElementById('productionCustomColorInput');
    if (selectEl && window.jQuery?.fn?.select2) {
      const $select = window.jQuery(selectEl);
      if ($select.data('select2')) $select.select2('destroy');
    }
  },

  _refreshCustomColorGroupSelect({ keepSelection = false } = {}) {
    const sel = document.getElementById('productionCustomColorGroupSelect');
    if (!sel) return;
    const options = this._customColorGroupOptions || [];
    if (options.length < 2) {
      sel.style.display = 'none';
      sel.innerHTML = '';
      return;
    }
    sel.style.display = '';
    // The picker only ever shows when 2+ groups exist -- i.e. when this
    // checklist HAS a primary/secondary structure -- so leaving a custom
    // color unfiled means it is not in the primary group and does not add
    // to the lot total. The label said the opposite, and the code used to
    // match the label (see addCustomColorRow); both now say "recorded
    // separately". To make an extra color count, file it into the Primary
    // group in this same picker.
    //
    // `keepSelection` is for a Primary change (the "(Primary)" suffix moves
    // with it): the groups are the same ones, so a group the operator had
    // already chosen here stays chosen. A reload for a different process
    // starts the picker afresh, as it always has.
    const previous = keepSelection ? sel.value : '';
    sel.innerHTML = '<option value="">Independent extra color (recorded separately — does not add to the lot total)</option>'
      + options.map(o => `<option value="${escapeHtml(o.key)}">${escapeHtml(o.kitsOnly ? 'Kits' : o.label)}${o.isPrimary ? ' (Primary)' : ''}</option>`).join('');
    if (previous && options.some(o => o.key === previous)) sel.value = previous;
  },

  _colorRowHtml(color, groupKey, isCustom, isPrimary) {
    const groupAttr = groupKey ? ` data-group="${escapeHtml(groupKey)}"` : '';
    const customAttr = isCustom ? ' data-custom="true"' : '';
    const primaryAttr = isPrimary === undefined ? '' : ` data-primary="${isPrimary ? 'true' : 'false'}"`;
    return `
      <div class="form-check d-flex align-items-center gap-2 production-color-row" data-color="${escapeHtml(color)}"${groupAttr}${customAttr}${primaryAttr}>
        <input class="form-check-input production-color-check" type="checkbox" onchange="App.Production.handleColorCheckToggle(this)">
        <label class="form-check-label fw-bold mb-0">${escapeHtml(color)}</label>
        <input type="number" class="form-control form-control-sm production-color-qty" style="width:100px;" step="any" placeholder="Qty" disabled oninput="App.Production.onColorQtyChanged(this.closest('.production-color-row'))">
        <span class="small text-muted production-color-avail"></span>
        <span class="small text-muted production-color-pair"></span>
      </div>`;
  },

  renderColorChecklistRows(colors, groupKey, isCustom, isPrimary) {
    const checklistEl = document.getElementById('productionColorChecklist');
    if (!checklistEl) return;
    colors.forEach(color => {
      checklistEl.insertAdjacentHTML('beforeend', this._colorRowHtml(color, groupKey, isCustom, isPrimary));
    });
  },

  // Live Warehouse Pool availability, keyed the same way the server's own
  // pool-availability map is keyed: untagged (intermediate WIP) rows only
  // -- a tagged bucket is already committed to a packed product and can't
  // be drawn on by a new lot -- summed per item name, then per color
  // bucket within it. Map<itemNameLower, Map<colorLower, qty>>, each inner
  // Map also carrying `inStock`: its rows' total without the ones marked
  // "Not stock", which is all a line naming no color can draw on; and
  // `coming`: Map<colorLower, { qty, lots }>, see _withComingColors.
  _poolAvailByItemColor(poolRows) {
    const byItem = new Map();
    (poolRows || []).forEach(r => {
      if (r.productTag) return;
      const item = String(r.outputItemName || '').trim().toLowerCase();
      if (!item) return;
      if (!byItem.has(item)) byItem.set(item, Object.assign(new Map(), { inStock: 0, coming: new Map() }));
      const colors = byItem.get(item);
      const color = String(r.color || '').trim().toLowerCase();
      const qty = Number(r.availableQty) || 0;
      colors.set(color, (colors.get(color) || 0) + qty);
      if (r.coming > 0) colors.coming.set(color, { qty: r.coming, lots: r.comingLots || [] });
      if (r.countsTowardTotal !== false) colors.inStock += qty;
    });
    return byItem;
  },

  // One item's available qty in one color. Exact bucket first; failing
  // that, every COMPOSITE bucket this color is one token of (a process
  // drawing on 2+ independent pool inputs at once keys its buckets by the
  // joined combination, e.g. "BCP / Blue-White"), mirroring the same
  // single-token -> composite-bucket resolution the server does so this
  // hint agrees with what a save would actually find. Unlike the server's
  // "exactly one source" rule, every matching composite is summed here:
  // those buckets are disjoint physical stock, so their total really is
  // how much of this color exists. Returns 0 (not null) for an item that
  // has pool history but no bucket for this color at all -- that's a real
  // "none available", not an unknown.
  _poolAvailForColor(colorMap, color) {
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

  // What lots still being made will add to that figure, read by the same
  // rule: { qty, lots }.
  _poolComingForColor(colorMap, color) {
    const found = { qty: 0, lots: [] };
    const key = String(color || '').trim().toLowerCase();
    if (!colorMap || !colorMap.coming || !key) return found;
    colorMap.coming.forEach((c, bucket) => {
      const named = colorMap.has(key) ? bucket === key : bucket.split(' / ').map(t => t.trim()).includes(key);
      if (!named) return;
      found.qty += c.qty;
      found.lots = found.lots.concat(c.lots);
    });
    return found;
  },

  // Which real inputs feed one checklist group -- i.e. what actually
  // limits how much of that group's colors this lot can produce. Two
  // shapes, matching the two ways a group is built in
  // renderGroupedColorChecklist: a 'pool'/'merged' axis (and every legacy
  // pool-item group) is labeled with its own pool item name(s), joined by
  // ', ' -- so the label resolves straight back to this recipe's
  // POOL-sourced components; a 'tag' axis is labeled with its COLOR_AXIS
  // name instead, and is fed by whichever recipe rows carry that axis
  // label, each color found per-color rather than per-group. The
  // 'other'/'custom' buckets have no configured source at all and resolve
  // to nothing -- deliberately blank rather than a misleading "0 avail."
  _groupInputSources(groupKey, comps) {
    const opt = (this._customColorGroupOptions || []).find(o => o.key === groupKey);
    if (!opt) return { poolItems: [], tagComps: [] };

    const labelParts = opt.label.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const poolItems = comps.filter(c =>
      c.sourceType === 'POOL' && labelParts.includes(String(c.itemName || '').trim().toLowerCase()));

    const axisLabel = opt.label.trim().toLowerCase();
    const tagComps = comps.filter(c =>
      String(c.colorAxis || '').trim().toLowerCase() === axisLabel && axisLabel);

    return { poolItems, tagComps };
  },

  // The availability hint for ONE checklist row: the smallest available
  // quantity across every input that color needs, since the scarcest one
  // is the real ceiling. Returns null when this row's group has no
  // resolvable input (Other/Custom, or a tag axis whose recipe rows don't
  // name this color) so the caller can leave the row blank instead of
  // asserting a zero it can't back up. `parts` carries the per-input
  // breakdown for the tooltip, which is what makes a multi-input group's
  // single min number interpretable.
  _colorRowAvailability(color, groupKey, ctx) {
    const { poolItems, tagComps } = this._groupInputSources(groupKey, ctx.comps);
    const parts = [];

    const addPool = (itemName) => {
      const colorMap = ctx.poolAvail.get(String(itemName || '').trim().toLowerCase());
      const qty = this._poolAvailForColor(colorMap, color);
      if (qty === null) return;
      const coming = this._poolComingForColor(colorMap, color);
      parts.push({ label: itemName, qty, coming: coming.qty, lots: coming.lots });
    };

    poolItems.forEach(c => addPool(c.itemName));

    tagComps
      // Token match, not whole-string: a tag row scoped to "Blue-White" is
      // genuinely consumed by a lot producing the composite "Blue-White /
      // BCP", so its stock constrains that row's availability. Same rule
      // the Per-Color Components table and saveProduction use.
      .filter(c => this._matchedColorToken(c.colorGroup, color))
      .forEach(c => {
        if (c.sourceType === 'POOL') {
          addPool(c.itemName);
          return;
        }
        const name = String(c.itemName || '').trim().toLowerCase();
        const size = String(c.size || '').trim().toLowerCase();
        const entry = (ctx.stock || []).find(s =>
          String(s.name || '').trim().toLowerCase() === name
          && (!size || String(s.size || '').trim().toLowerCase() === size));
        if (entry) parts.push({ label: c.itemName, qty: Number(entry.currentStock) || 0 });
      });

    if (parts.length === 0) return null;
    const qty = parts.reduce((min, p) => Math.min(min, p.qty), Infinity);
    return {
      qty,
      // How many more there will be once the unfinished lots are done: again
      // as many as the scarcest input allows.
      coming: parts.reduce((min, p) => Math.min(min, p.qty + (p.coming || 0)), Infinity) - qty,
      parts
    };
  },

  // Shows, next to every color in the Colors to Produce checklist, how
  // much of that color is actually available to build from right now --
  // the Warehouse Pool balance of the upstream item(s) that group is
  // driven by (see _groupInputSources), or plain Stock for an
  // ITEM-sourced tag-axis input. This is the producible ceiling for that
  // color, the same question the per-row "avail." hints in the
  // Components tables answer for their own rows (see
  // refreshPoolAvailability) -- just surfaced at the point the operator
  // actually decides which colors and how many to put in the lot, instead
  // of only after scrolling down to the component tables.
  //
  // Purely client-side over the two per-load cached reads the checklist
  // already made (_fetchProcessComponents/_fetchWarehousePoolData) plus
  // whatever Stock refreshPoolAvailability last loaded, so this costs no
  // extra server round trip and is safe to call after any re-render.
  async refreshColorChecklistAvailability(processId, seq) {
    const rows = $$('#productionColorChecklist .production-color-row');
    if (rows.length === 0) return;

    let comps = [];
    let poolRows = [];
    try {
      const [compRes, poolRes] = await Promise.all([
        this._fetchProcessComponents(processId),
        this._fetchWarehousePoolData()
      ]);
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      comps = compRes.success ? (compRes.data || []) : [];
      poolRows = poolRes.success ? (poolRes.data || []) : [];
    } catch (err) {
      // Ignored -- availability hints are advisory, not blocking (same
      // stance as refreshPoolAvailability).
      return;
    }

    const ctx = {
      comps,
      poolAvail: this._poolAvailByItemColor(poolRows),
      stock: App.State.globalStock || []
    };

    // Re-read the rows: the awaits above can only have resolved from cache
    // or a same-load fetch (seq-guarded), but a custom color row may have
    // been added in between.
    $$('#productionColorChecklist .production-color-row').forEach(row => {
      const availEl = row.querySelector('.production-color-avail');
      if (!availEl) return;
      const result = this._colorRowAvailability(row.dataset.color, row.dataset.group, ctx);
      if (!result) {
        availEl.innerText = '';
        availEl.title = '';
        availEl.classList.remove('text-danger', 'is-coming', 'fw-bold');
        availEl.classList.add('text-muted');
        return;
      }
      availEl.innerText = this._availText(result.qty, result.coming);
      // Only worth spelling out when several inputs feed this color and
      // the single min number alone doesn't say which one is the binding
      // constraint.
      availEl.title = result.parts.length > 1
        ? result.parts.map(p => `${p.label}: ${this.formatQty(p.qty)}`).join('  •  ')
        : `${result.parts[0].label}: ${this.formatQty(result.parts[0].qty)} available`;
      const comingLots = this._comingLotsText(result.parts.flatMap(p => p.lots || []));
      if (comingLots) availEl.title += `  •  ${comingLots}`;
      // Nothing (or less than nothing) available is the whole point of
      // showing this, and is far too easy to miss as plain gray text --
      // flagged the same way refreshPoolAvailability flags a negative
      // component balance. Producing it anyway is still allowed -- this
      // only warns. Nothing yet, but some on the way, is not a shortage.
      const empty = result.qty <= 0;
      const waiting = empty && result.coming > 0;
      availEl.classList.toggle('text-danger', empty && !waiting);
      availEl.classList.toggle('is-coming', waiting);
      availEl.classList.toggle('fw-bold', empty);
      availEl.classList.toggle('text-muted', !empty);
    });
  },

  _primaryColorAxisTotal() {
    return $$('#productionColorChecklist .production-color-row[data-primary="true"]')
      .filter(row => row.querySelector('.production-color-check')?.checked)
      .reduce((sum, row) => sum + (toNumber(row.querySelector('.production-color-qty')?.value) || 0), 0);
  },

  _colorNamesMatch(a, b) {
    const x = String(a || '').trim().toLowerCase();
    const y = String(b || '').trim().toLowerCase();
    if (!x || !y) return false;
    if (x === y) return true;
    const shorter = x.length <= y.length ? x : y;
    const longer = x.length <= y.length ? y : x;
    const escaped = shorter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[-/\\s])${escaped}($|[-/\\s])`).test(longer);
  },

  // A packing set ('Kit Bag 24"', 'Small Kit 24"'), not a colour: it goes in
  // the same carton as its cycle. process_service.is_kit_name.
  _isKitName(name) {
    return /\bkits?\b/i.test(String(name || ''));
  },

  // The non-counting axes that restate the counting colour -- a mirror,
  // folded away rather than combined -- by warehouse_service Pass 1's own
  // reading, so the preview and the allocation grid show what the pool
  // will credit. An axis is a mirror when it names a partner for EVERY
  // counting colour (Blue/Pink mudguards on Blue-White/Pink-White frames).
  // With ONE counting colour that proves nothing -- a Black rim "matches" a
  // Red-Black frame -- so an axis this process's own lots show does not
  // follow the counting colour (getProcessColorAxes' independentAxisKeys)
  // is never folded then. Keyed by the entries' axisKey, lowercased; '' for
  // entries without one, which keep the name rule.
  _mirrorAxisKeys(primaryColors, otherEntries) {
    const mirrors = new Set();
    if (!primaryColors.length) return mirrors;
    const byAxis = new Map();
    (otherEntries || []).forEach(e => {
      const key = String(e.axisKey || '').trim().toLowerCase();
      if (!byAxis.has(key)) byAxis.set(key, []);
      byAxis.get(key).push(e);
    });
    const oneColour = new Set(primaryColors.map(c => String(c || '').trim().toLowerCase())).size === 1;
    const independent = this._independentAxisKeys || new Set();
    byAxis.forEach((entries, key) => {
      if (!primaryColors.every(pc => entries.some(e => this._colorNamesMatch(pc, e.color)))) return;
      if (oneColour && key && independent.has(key)) return;
      mirrors.add(key);
    });
    return mirrors;
  },

  // The quantity a CHECKED non-primary axis row should be filled with.
  //
  // The pairing below (mirror the primary color this one shares a name
  // with) is right when a non-primary axis is genuinely produced one
  // variant per primary color -- a White rim for the Blue-White frames, a
  // Black one for the Red-Black frames. It is wrong when the axis carries
  // a SINGLE color, because then that color is on every unit in the lot
  // regardless of what the primary axis is doing: a lot of 42 frames in six
  // colors, all on Black rims, was filling Black with 7 rather than 42
  // purely because "Black" token-matches the "Red-Black" frame color (see
  // _colorNamesMatch, which matches a color against either half of a
  // composite by design).
  //
  // So a colour alone in its section is on the whole lot. A rim or mudguard
  // says which frames it is for more exactly than that (_framesFor); what is
  // left here is the kits and the names noted under "Other". This is
  // re-evaluated on every settled toggle (see _refreshAutoSyncedFallbackRows)
  // rather than fixed at check time -- checking a second color on the axis
  // has to move the first one off the lot total and onto its own pairing,
  // and unchecking it has to move it back.
  _nonPrimaryFillQty(row) {
    if (!row) return 0;
    const group = row.dataset.group;
    if (this._pairsOneToOne(row)) {
      const frames = this._framesFor(row, this._sectionPairs(group));
      return frames ? this._primaryQtySum(frames) : this._primaryColorAxisTotal();
    }
    const checkedOnAxis = $$('#productionColorChecklist .production-color-row[data-primary="false"]')
      .filter(r => r.dataset.group === group && r.querySelector('.production-color-check')?.checked);
    if (checkedOnAxis.length <= 1) return this._primaryColorAxisTotal();
    const matched = this._matchingPrimaryColorQty(row.dataset.color);
    return matched !== null ? matched : this._primaryColorAxisTotal();
  },

  // ── One mudguard per frame ───────────────────────────────────────────
  // Two mudguards can both be named by one frame: Purple and Wine by
  // Purple-Wine. A frame takes one of them, so it ticks one and its quantity
  // goes to one. Ticking both meant every such lot had to be put right by
  // hand, and the click that used to do it (on Wine) took Wine off and left
  // Purple saved on ten lots (2026-12-23).
  //
  // The tick is a suggestion. On some models a lot's mudguards are changed to
  // another colour, left out or added to (the owner, 2026-12-23), so whatever
  // is ticked by hand stands, and the quantities follow it.
  // MApp.LotModel does the same on the phone.

  // Kits go in the carton together and "Other" holds names, not a part's
  // colours: neither is one-per-frame.
  _pairsOneToOne(row) {
    return row.dataset.primary === 'false' && !this._isNoteGroup(row.dataset.group) && !this._isKitName(row.dataset.color);
  },

  _primaryQtySum(rows) {
    return rows.reduce((sum, row) => sum + (toNumber(row.querySelector('.production-color-qty')?.value) || 0), 0);
  },

  // The row of `rows` (same section, all named by `frameColor`) that goes
  // with that frame: what earlier lots kept (getProcessColorAxes'
  // usualPartners), else its own name, else the colour its name starts with.
  // Earlier lots first: Metallic Purple frames take a Purple mudguard even if
  // the pool should come to list a Metallic Purple one.
  _usualPartner(frameColor, rows) {
    if (rows.length <= 1) return rows[0] || null;
    const low = v => String(v || '').trim().toLowerCase();
    const frame = low(frameColor);
    const base = frame.split(' / ')[0].trim();
    const named = name => rows.find(r => low(r.dataset.color) === name);
    const usual = ((this._usualPartners || {})[low(rows[0].dataset.group)] || {})[frame];
    const starts = rows
      .filter(r => /^[-/\s]/.test(base.slice(low(r.dataset.color).length)) && base.startsWith(low(r.dataset.color)))
      .sort((a, b) => b.dataset.color.length - a.dataset.color.length);
    return (usual && named(low(usual))) || named(frame) || named(base) || starts[0] || rows[0];
  },

  // Which ticked row of a section stands for which ticked frame.
  // `matches`: row -> the frames that name it. `framesOf(row)`: the ones it
  // is for. A row ticked by hand that the usual choice left without a frame
  // takes the one it can only be meant for.
  _sectionPairs(group) {
    const ticked = r => r.querySelector('.production-color-check')?.checked;
    const all = $$('#productionColorChecklist .production-color-row');
    const frames = all.filter(r => r.dataset.primary === 'true' && ticked(r));
    const rows = all.filter(r => r.dataset.group === group && ticked(r) && this._pairsOneToOne(r));
    const matches = new Map(rows.map(r => {
      const own = frames.filter(f => App.Utils.sameColor(f.dataset.color, r.dataset.color));
      return [r, own.length ? own : frames.filter(f => this._colorNamesMatch(f.dataset.color, r.dataset.color))];
    }));
    const partner = new Map();
    frames.forEach(f => {
      const row = this._usualPartner(f.dataset.color, rows.filter(r => matches.get(r).includes(f)));
      if (row) partner.set(f, row);
    });
    const framesOf = row => frames.filter(f => partner.get(f) === row);
    rows.filter(r => r.dataset.byHand === 'true' && matches.get(r).length > 0 && framesOf(r).length === 0).forEach(r => {
      const free = matches.get(r).filter(f => partner.get(f)?.dataset.byHand !== 'true');
      if (free.length === 1) partner.set(free[0], r);
    });
    return { matches, partner, framesOf, frames };
  },

  // The frames a ticked row's quantity is read from; null for the whole lot.
  // Named by a frame, it is for the frames it stands for. A Black rim that
  // only the Red-Black frames name is still on every cycle when it is the one
  // rim ticked: no cycle goes out without a rim. A mudguard can be left out,
  // so there it depends on the other frames. Where they have one of their own
  // name it was taken off, and the GREY mudguard must not take over the
  // Purple-Wine cycles left without theirs.
  // Named by none, it is for the frames left without a colour: Black ticked in
  // place of Wine. With none left it is an addition, on every cycle until a
  // quantity is typed.
  _framesFor(row, pairs) {
    const named = pairs.matches.get(row) || [];
    if (named.length > 0) {
      const onEveryCycle = pairs.matches.size === 1 && (!/mudguard/i.test(row.dataset.group) || pairs.frames.every(f =>
        named.includes(f) || this._partnersOffered(row.dataset.group, f.dataset.color).length === 0));
      return onEveryCycle ? null : pairs.framesOf(row);
    }
    const left = pairs.frames.filter(f => !pairs.partner.has(f));
    return left.length > 0 ? left : null;
  },

  // A mudguard clicked by hand takes the place of the one ticked for the same
  // frame: the last click decides. One with a quantity typed beside it stays,
  // so a frame can still go out with some of each.
  async _dropReplacedTicks(row) {
    if (!this._pairsOneToOne(row)) return;
    const group = row.dataset.group;
    const { matches } = this._sectionPairs(group);
    const mine = matches.get(row) || [];
    const rivals = [...matches.keys()].filter(r => r !== row
      && r.dataset.autoSynced === 'true' && matches.get(r).some(f => mine.includes(f)));
    rivals.forEach(r => { delete r.dataset.byHand; });
    const pairs = this._sectionPairs(group);
    for (const r of rivals.filter(x => pairs.framesOf(x).length === 0)) {
      const chk = r.querySelector('.production-color-check');
      chk.checked = false;
      await this.handleColorCheckToggle(chk, false);
    }
  },

  // Says beside a row which frames its quantity is for, where that is not
  // plain from its name.
  _refreshPairNotes() {
    const cache = new Map();
    $$('#productionColorChecklist .production-color-row').filter(r => r.dataset.primary === 'false').forEach(row => {
      const note = row.querySelector('.production-color-pair');
      if (!note) return;
      const group = row.dataset.group;
      let names = [];
      if (row.dataset.autoSynced === 'true' && this._pairsOneToOne(row) && row.querySelector('.production-color-check')?.checked) {
        if (!cache.has(group)) cache.set(group, this._sectionPairs(group));
        const pairs = cache.get(group);
        const isNamed = pairs.matches.get(row).length > 0;
        const frames = this._framesFor(row, pairs) || [];
        names = (isNamed || frames.length < pairs.frames.length ? frames : []).map(f => f.dataset.color)
          .filter(c => !isNamed || this._partnersOffered(group, c).length > 1);
      }
      note.textContent = names.length > 0 ? `for ${names.join(', ')}` : '';
    });
  },

  // Every row of a section a frame colour names, ticked or not.
  _partnersOffered(group, frameColor) {
    return $$('#productionColorChecklist .production-color-row')
      .filter(r => r.dataset.group === group && this._pairsOneToOne(r) && this._colorNamesMatch(r.dataset.color, frameColor));
  },

  // {section: "its rows and the lot total"}, to tell a section the operator
  // has touched from one still as the lot was saved.
  _sectionFigures() {
    const out = {};
    $$('#productionColorChecklist .production-color-row')
      .filter(r => this._pairsOneToOne(r) && r.querySelector('.production-color-check')?.checked)
      .forEach(r => {
        const key = r.dataset.group;
        out[key] = `${out[key] || this._primaryColorAxisTotal()}|${r.dataset.color}=${toNumber(r.querySelector('.production-color-qty')?.value) || 0}`;
      });
    return out;
  },

  // What to ask before saving, '' when nothing: a rim or mudguard section with
  // no colour ticked, or whose colours do not add up to the lot. A question,
  // never a refusal, and never about a section still as the lot was saved.
  // LOT-FTD028-0031 went through without a rim, with nothing asked.
  sectionQuestion() {
    const figures = this._sectionFigures();
    const total = this._primaryColorAxisTotal();
    const rows = $$('#productionColorChecklist .production-color-row').filter(r => this._pairsOneToOne(r));
    const says = [];
    new Set(rows.map(r => r.dataset.group)).forEach(key => {
      if (this._savedSections && this._savedSections[key] === figures[key]) return;
      const label = ((this._customColorGroupOptions || []).find(o => o.key === key) || {}).label || 'the second section';
      const { frames, partner } = this._sectionPairs(key);
      if (!figures[key]) {
        if (frames.length > 0) says.push(`${label}: no colour is ticked.`);
        return;
      }
      const sum = this._primaryQtySum(rows.filter(r => r.dataset.group === key && r.querySelector('.production-color-check')?.checked));
      if (Math.abs(sum - total) < 0.0001) return;
      const bare = frames.filter(f => !partner.has(f));
      const isGap = bare.length > 0 && Math.abs(sum + this._primaryQtySum(bare) - total) < 0.0001;
      says.push(isGap
        ? `${label}: no colour is ticked for ${bare.map(f => f.dataset.color).join(', ')}.`
        : `${label}: the ticked colours add up to ${this.formatQty(sum)}, but the lot is ${this.formatQty(total)}.`);
    });
    return says.length ? `${says.join('\n')}\n\nSave the lot like this?` : '';
  },

  // How many of the lot's units a secondary colour pairs with: the checked
  // PRIMARY colours it name-matches, or null when none does.
  //
  // Every match counts, not just the first one found: White rims go on the
  // Blue-White frames AND the Red-White ones, so 10 + 5 frames need 15 rims --
  // taking the first match filled 10 and under-recorded the rims' own parts.
  // A primary colour that IS the secondary colour, exactly, wins over ones
  // that merely contain it as a word, since _colorNamesMatch also matches on
  // whitespace-separated words: a "Blue" rim beside "Sky Blue" (4) and "Blue"
  // (9) frames belongs with the 9, not with whichever row came first.
  _matchingPrimaryColorQty(nonPrimaryColor) {
    const target = String(nonPrimaryColor || '').trim();
    if (!target) return null;
    const primaryRows = $$('#productionColorChecklist .production-color-row[data-primary="true"]')
      .filter(row => row.querySelector('.production-color-check')?.checked);
    const exact = primaryRows.filter(row => App.Utils.sameColor(row.dataset.color, target));
    const matched = exact.length > 0
      ? exact
      : primaryRows.filter(row => this._colorNamesMatch(row.dataset.color, target));
    if (matched.length === 0) return null;
    return matched.reduce((sum, row) => sum + (toNumber(row.querySelector('.production-color-qty')?.value) || 0), 0);
  },

  // Finds which Per-Process Pool Components table def (see
  // renderPoolColorSplitGroups/renderPoolColorGroupsFromAccum), if any, a
  // custom color's chosen checklist group corresponds to -- so
  // addCustomColorRow can extend that table's own recognized colors.
  //   - No group picked (0 or 1 pool group at all): unambiguous, use
  //     that one pool def if it's the only one.
  //   - A pool-sourced group explicitly picked: match by item name --
  //     a pool axis's own label is built server-side as
  //     itemNames.join(', '), so splitting on the same separator
  //     recovers the real item name(s) to match against each def's rows.
  //   - A tag-based axis, or "Independent" picked among 2+ groups where
  //     more than one pool def exists: not pool-related, no def to
  //     extend.
  _poolDefForCustomColor(targetGroup) {
    const defs = this._poolColorGroupDefs || [];
    if (!targetGroup) {
      return defs.length === 1 ? defs[0] : null;
    }
    if (!this._isPoolBackedGroupSource(targetGroup.source)) return null;
    const itemNames = targetGroup.label.split(',').map(s => s.trim().toLowerCase());
    return defs.find(def => (def.rows || []).some(r => itemNames.includes((r.itemName || '').trim().toLowerCase()))) || null;
  },

  // Lets the operator tack on a one-off custom-named color/sub-group at
  // production-record time. Auto-checked so the operator only has to
  // fill in its quantity. When this process has 2+ real groups, the
  // operator must also say which one it belongs to.
  addCustomColorRow() {
    const input = document.getElementById('productionCustomColorInput');
    const name = (input?.value || '').trim();
    if (!name) return;

    const checklistEl = document.getElementById('productionColorChecklist');
    if (!checklistEl) return;

    const groupSelect = document.getElementById('productionCustomColorGroupSelect');
    const selectedKey = (groupSelect && groupSelect.style.display !== 'none') ? groupSelect.value : '';
    let targetGroup = selectedKey ? (this._customColorGroupOptions || []).find(o => o.key === selectedKey) : null;

    if (!targetGroup && (this._customColorGroupOptions || []).length === 1) {
      targetGroup = this._customColorGroupOptions[0];
    }

    // A colour that is only under "Other" can still be put where it belongs:
    // picking a section for it moves it there. Refusing it as "already in
    // the checklist" left no way to count a frame colour the form had filed
    // under "Other" (LOT-PC1IDM-0001's Blue-White).
    const sameName = $$('#productionColorChecklist .production-color-row')
      .filter(row => (row.dataset.color || '').toLowerCase() === name.toLowerCase());
    const movable = targetGroup && sameName.every(row =>
      this._isNoteGroup(row.dataset.group) && row.dataset.group !== targetGroup.key);
    if (sameName.length > 0 && !movable) {
      App.Utils.showToast(`"${name}" is already in this lot's checklist.`, true);
      return;
    }

    // A custom color assigned to (or defaulting to, when there's only
    // one group so the picker never showed at all) a POOL-sourced group
    // is additional output of that SAME real pool item -- extend that
    // item's own Per-Process Pool Components table with this new color
    // so the operator has somewhere to record its actual consumption
    // (see syncPoolColorGroupColumns, which picks up the new entry
    // itself once this color's checkbox is checked below).
    const poolDef = this._poolDefForCustomColor(targetGroup);
    if (poolDef && !poolDef.colors.some(c => c.toLowerCase() === name.toLowerCase())) {
      poolDef.colors.push(name);
      poolDef.colors.sort((a, b) => a.localeCompare(b));
    }

    let groupKey;
    if (targetGroup) {
      groupKey = targetGroup.key;
      const groupRows = $$('#productionColorChecklist .production-color-row')
        .filter(r => r.dataset.group === groupKey);
      const anchor = groupRows[groupRows.length - 1];
      const html = this._colorRowHtml(name, groupKey, true, targetGroup.isPrimary);
      if (anchor) anchor.insertAdjacentHTML('afterend', html);
      else checklistEl.insertAdjacentHTML('beforeend', html);
    } else {
      groupKey = 'custom';
      if (!checklistEl.querySelector('[data-group-master="custom"]')) {
        checklistEl.insertAdjacentHTML('beforeend', this._buildColorGroupHeader('custom', 'Custom'));
      }
      // Not filed into any group -- so not filed into the PRIMARY one, and
      // therefore recorded per color without adding to the lot total. (The
      // picked-group branch above already inherits its group's own
      // isPrimary, so a custom color put INTO the primary axis counts.)
      //
      // The single exception is a checklist with no primary/secondary
      // structure at all, where every checked color counts and there is
      // nothing for this row to be secondary to -- passing undefined there
      // leaves the flag off, exactly like the rows already on screen.
      const isPrimaryFlag = this._checklistHasPrimaryStructure() ? false : undefined;
      this.renderColorChecklistRows([name], 'custom', true, isPrimaryFlag);
    }
    if (input) {
      if (window.jQuery?.fn?.select2 && window.jQuery(input).data('select2')) {
        window.jQuery(input).val(null).trigger('change');
      } else {
        input.value = '';
      }
    }
    if (groupSelect) groupSelect.value = '';

    const row = $$('#productionColorChecklist .production-color-row')
      .find(r => r.dataset.group === groupKey && App.Utils.sameColor(r.dataset.color, name));
    if (sameName.length > 0) this._takeOverNote(row);
    const checkbox = row?.querySelector('.production-color-check');
    if (checkbox) {
      checkbox.checked = true;
      this.handleColorCheckToggle(checkbox);
    }
    this._syncColorGroupMasterCheckbox(groupKey);
  },

  // "Other" and "Custom": colours noted on the lot, never part of a section.
  _isNoteGroup(groupKey) {
    return groupKey === 'other' || groupKey === 'custom';
  },

  // `row` takes the place of the same colour noted under "Other": its
  // quantity comes along and the note goes. A form offers a colour in one of
  // the two only, so both are on screen just when a saved lot had it noted,
  // and ticking the section's row is the operator moving it. The parts the
  // note had stay in its column (see _wasNoted).
  _takeOverNote(row) {
    if (!row) return;
    const qtyInput = row.querySelector('.production-color-qty');
    $$('#productionColorChecklist .production-color-row')
      .filter(r => r !== row && this._isNoteGroup(r.dataset.group) && App.Utils.sameColor(r.dataset.color, row.dataset.color))
      .forEach(note => {
        const isTicked = !!note.querySelector('.production-color-check')?.checked;
        const noted = isTicked ? note.querySelector('.production-color-qty')?.value : '';
        if (qtyInput && noted && qtyInput.value === '') qtyInput.value = noted;
        if (isTicked) row.dataset.wasNoted = 'true';
        const groupKey = note.dataset.group;
        note.remove();
        if (!$$('#productionColorChecklist .production-color-row').some(r => r.dataset.group === groupKey)) {
          $$('#productionColorChecklist [data-group-master]')
            .find(m => m.dataset.groupMaster === groupKey)?.parentElement.remove();
          this._customColorGroupOptions = (this._customColorGroupOptions || []).filter(o => o.key !== groupKey);
          this._refreshCustomColorGroupSelect({ keepSelection: true });
        } else {
          this._syncColorGroupMasterCheckbox(groupKey);
        }
      });
  },

  // Has `row` just taken over a ticked note? Its column then already has the
  // parts the lot recorded for that colour. Asked once, by the tick itself.
  _wasNoted(row) {
    const moved = row?.dataset.wasNoted === 'true';
    if (moved) delete row.dataset.wasNoted;
    return moved;
  },

  // Puts one saved colour back on the checklist: the row to restore it into.
  //
  // What a lot counted is part of its record, and the sections a colour is
  // listed under are not: they follow what the Warehouse Pool holds today.
  // Matching a saved colour to whichever row had its name recounted 30 lots
  // on opening -- 36 became 72 where a mudguard colour had since become a
  // frame colour too, and 40 became 0 where the frames are now stored as
  // "Blue-White / Black" (2026-12-23). So the row must also count, or not
  // count, as it was saved. `free` are the rows no other saved colour has.
  _rowForSavedColor(entry, free) {
    const counts = entry.countsTowardTotal !== false;
    const named = free.filter(r => App.Utils.sameColor(r.dataset.color, entry.color));
    const axisKey = String(entry.axisKey || '').toLowerCase();
    const options = this._customColorGroupOptions || [];
    // A real axis answers for its own rows: the server decides whether they
    // count by the axis, not by the flag.
    const axis = /^(pool|tag|merged|own):/.test(axisKey)
      ? options.find(g => String(g.key || '').toLowerCase() === axisKey) : null;
    if (axis) {
      return named.find(r => r.dataset.group === axis.key)
        || this._addSavedColorRow(entry.color, axis.key, !!axis.isPrimary, named.length === 0);
    }
    const same = named.find(r => (r.dataset.primary !== 'false') === counts);
    if (same) return same;

    const main = options.find(g => g.isPrimary);
    if (counts && main) {
      const noted = named.find(r => this._isNoteGroup(r.dataset.group));
      const row = this._addSavedColorRow(entry.color, main.key, true, named.length === 0);
      if (noted) this._takeOverNote(row);
      return row;
    }
    if (!counts) return this._addSavedColorRow(entry.color, 'other', false, named.length === 0);
    // Nothing on the form counts yet (Primary still to be picked), or nothing
    // on it is divided into sections.
    return named[0] || this._addSavedColorRow(entry.color, 'custom', true, true);
  },

  // A row for a saved colour the checklist does not list where it belongs,
  // last in its section. `isNew` colours are on no list at all; marked
  // custom, they are accepted on save although nothing configures them.
  _addSavedColorRow(color, groupKey, isPrimary, isNew) {
    const checklistEl = document.getElementById('productionColorChecklist');
    if (!checklistEl) return null;
    const rowsOf = () => $$('#productionColorChecklist .production-color-row').filter(r => r.dataset.group === groupKey);
    const hasHeader = $$('#productionColorChecklist [data-group-master]').some(m => m.dataset.groupMaster === groupKey);
    if (groupKey === 'other' && !hasHeader) {
      this._renderSubGroupBucket(checklistEl, [color]);
      this._refreshCustomColorGroupSelect({ keepSelection: true });
    } else {
      if (!hasHeader) checklistEl.insertAdjacentHTML('beforeend', this._buildColorGroupHeader(groupKey, 'Custom'));
      const html = this._colorRowHtml(color, groupKey, isNew && this._isColorGroupName(color), isPrimary);
      const last = rowsOf().pop();
      if (last) last.insertAdjacentHTML('afterend', html);
      else checklistEl.insertAdjacentHTML('beforeend', html);
    }
    return rowsOf().filter(r => App.Utils.sameColor(r.dataset.color, color)).pop() || null;
  },

  // Fired by a group's "Select all" checkbox -- checks/unchecks every
  // not-already-matching color row tagged with this groupKey.
  async toggleColorGroup(checkboxEl, groupKey) {
    const seq = this._compLoadSeq;
    const checked = checkboxEl.checked;
    const rows = $$('#productionColorChecklist .production-color-row').filter(row => row.dataset.group === groupKey);
    const toggledColors = [];
    const toggledPrimaryColors = [];
    const movedColors = [];

    rows.forEach(row => {
      const chk = row.querySelector('.production-color-check');
      if (!chk || chk.checked === checked) return;
      chk.checked = checked;
      if (checked && row.dataset.primary === 'true') this._takeOverNote(row);
      if (this._wasNoted(row)) movedColors.push(row.dataset.color);
      const qtyInput = row.querySelector('.production-color-qty');
      if (qtyInput) {
        qtyInput.disabled = !checked;
        if (!checked) {
          qtyInput.value = '';
          delete row.dataset.autoSynced;
          delete row.dataset.byHand;
        } else if (row.dataset.primary === 'false') {
          // Filled once the whole group is ticked -- see below.
          row.dataset.autoSynced = 'true';
          row.dataset.byHand = 'true';
        }
      }
      toggledColors.push(row.dataset.color);
      if (row.dataset.primary === 'true') toggledPrimaryColors.push(row.dataset.color);
    });

    if (toggledColors.length === 0) return;

    // What a secondary row is filled with depends on how many rows are ticked
    // on its own axis (_nonPrimaryFillQty): one means the whole lot, two or
    // more means each tracks the primary colour it pairs with. This path used
    // its own older rule instead, row by row, so a one-colour rim group ticked
    // with "Select all" took the 7 of the one frame colour it shares a word
    // with rather than the lot's 42, and a sibling ticked beforehand kept the
    // whole-lot figure it no longer had. Settled here, once the count is
    // final, through the same re-flow a single toggle ends with -- before the
    // matrix below is filled, so its cells scale off the settled figures.
    this._refreshAutoSyncedFallbackRows();

    const processId = document.getElementById('productionProcessId')?.value;
    if (checked) {
      toggledColors.forEach(color => this.addMatrixColorColumn(color));
      this.syncPoolColorGroupColumns();
      if (processId) await this.populateColorMatrixForColors(processId, toggledColors, seq, groupKey, movedColors);
    } else {
      toggledColors.forEach(color => {
        this.removeMatrixColorColumn(color);
        this.refreshPoolColorGroupCells(groupKey);
      });
      this.syncPoolColorGroupColumns();
    }

    this.refreshCommonSuggestedQty();
    this.refreshPayableHint();
    checkboxEl.indeterminate = false;

    for (const primaryColor of toggledPrimaryColors) {
      await this._syncMatchingNonPrimaryRows(primaryColor, checked);
    }
    if (!checked && toggledPrimaryColors.length > 0) {
      await this._repopulateMatrixColumns(this._secondaryColorsSharingToken(toggledPrimaryColors), seq);
    }
    if (toggledPrimaryColors.length > 0) this._refreshAutoSyncedFallbackRows();

    this._pruneRedundantMatrixColumns();
    // From the settled checklist, as the single-toggle path does. "Select
    // all" on a secondary group is the most direct way to put two or more
    // colours on one axis -- exactly the case the grid exists for -- and it
    // used to leave the grid undrawn.
    this.refreshAllocationGrid();
    await this.refreshPoolAvailability();
  },

  // A process that resolves to exactly ONE Color Axis, but whose
  // configured color sub-groups include colors that axis does not own --
  // e.g. a "Kit Bag" / "Small Kit Bag 24-26" sub-group that isn't tied to
  // any process's own color history. Those are sub-groups, not a second
  // axis: they are recorded per color but must NOT add to the lot's total.
  //
  // The flat render this replaces emitted them through
  // renderColorChecklistRows(colors) with no groupKey and no isPrimary, so
  // _colorRowHtml wrote no data-primary attribute at all -- and
  // getCheckedColorQtys reads a MISSING attribute as counting
  // (row.dataset.primary !== 'false'). Every such sub-group was therefore
  // silently promoted to primary and added into the lot quantity.
  //
  // The server never agreed with that. save_production's
  // _is_primary_axis_row falls back, for exactly these rows (no axisKey,
  // not custom), to "is this color one of the primary axis's colors?" and
  // excludes everything else from the qty it stores. So the form's running
  // total -- and the component quantities and Payable scaled off it --
  // disagreed with what was actually saved, and checking ONLY sub-group
  // colors failed the save with 'At least one "<axis>" color is required
  // for this lot.' Giving each side of the split a real group key makes the
  // two agree by construction: the axis rows now carry that axis's own key
  // (matched by axis identity server-side), and the sub-group rows carry
  // an explicit countsTowardTotal:false the server honors directly.
  //
  // Returns false -- caller keeps the flat render -- when there is nothing
  // to split: no color belongs to the axis (splitting would leave an empty
  // primary group), or every color does (flat is already correct, and the
  // server already counts them all).
  SUB_GROUP_BUCKET_LABEL: 'Other (recorded per color — does not add to the lot total)',

  // Every color this process KNOWS (getProcessColorGroups) that no axis
  // owns. That list is recipe/pool colors UNION this process's own logged
  // production history UNION the operator's own INCLUDE overrides -- and
  // that last category is exactly the sub-group an operator designates by
  // hand in the Process editor ("Add Combination" exists to pre-seed a
  // color no recipe or pool signal would ever produce). None of those can
  // ever belong to a computed axis, so any render path that draws only
  // axis colors drops them silently.
  _nonAxisSubGroupColors(colors, axes) {
    const axisColorsLower = new Set();
    (axes || []).forEach(a => (a.colors || []).forEach(c => axisColorsLower.add(String(c).trim().toLowerCase())));
    return (colors || []).filter(c => !axisColorsLower.has(String(c).trim().toLowerCase()));
  },

  // Is this checklist running with a primary/secondary structure at all?
  // True as soon as ANY group has been designated -- an axis, a pool
  // cluster, or the non-counting sub-group bucket -- in which case a color
  // not placed in the primary group must not add to the lot total. False
  // only for the flat render (a process with no Color Axis, or "Add Colors
  // to this Lot"), where every checked color counts and "primary" has
  // nothing to mean. Read off the rendered rows rather than
  // _customColorGroupOptions, so it stays right for a shape that renders
  // groups without registering a pickable option for them.
  _checklistHasPrimaryStructure() {
    return $$('#productionColorChecklist .production-color-row[data-primary]').length > 0;
  },

  // Renders non-axis sub-groups as their own non-counting bucket. Shared by
  // all three grouped render paths so they can't drift.
  _renderSubGroupBucket(checklistEl, subGroupColors) {
    if (!subGroupColors || subGroupColors.length === 0) return;
    checklistEl.insertAdjacentHTML('beforeend', this._buildColorGroupHeader('other', this.SUB_GROUP_BUCKET_LABEL));
    this.renderColorChecklistRows(subGroupColors, 'other', false, false);
    // Registered as a pickable destination too, so "+ Add Custom Sub-Group"
    // can file a one-off color HERE explicitly. Without it the picker lists
    // only the counting groups, which on a process with one axis plus
    // sub-groups left the operator no way to add a custom color that
    // doesn't inflate the lot total.
    this._customColorGroupOptions.push({ key: 'other', label: 'Other', isPrimary: false, source: 'other' });
  },

  // Renders a single-axis process's checklist: that axis's own colors as
  // the counting group, everything else as non-counting sub-groups.
  //
  // Once a process HAS an axis, this always handles the whole list -- it
  // never hands back to the flat render. The flat render marks no row
  // primary at all, which getCheckedColorQtys reads as "counts", so falling
  // back to it for an awkward shape (an axis that owns none of the
  // configured colors) would put sub-groups back into the lot total by the
  // very default this exists to remove. Both halves are simply allowed to
  // be empty instead:
  //   - no axis colors: only the sub-group bucket renders, the running
  //     total is 0, and the operator can see there is nothing primary to
  //     produce -- which is the truth, and is what the server independently
  //     concludes too ('At least one "<axis>" color is required for this
  //     lot.').
  //   - no sub-group colors: only the axis group renders. Worth doing even
  //     though a flat render would total the same, because these rows now
  //     carry the axis's real key, so save_production matches them by axis
  //     identity rather than falling back to comparing color names.
  _renderAxisAndSubGroupChecklist(checklistEl, colors, axis) {
    const subGroupColors = this._nonAxisSubGroupColors(colors, [axis]);
    const subGroupLower = new Set(subGroupColors.map(c => String(c).trim().toLowerCase()));
    const axisColors = colors.filter(c => !subGroupLower.has(String(c).trim().toLowerCase()));

    // A sequence-1 process CONSUMES a pool item and PRODUCES its own colors,
    // and only the consumed item resolves as an axis -- nothing upstream
    // produces the output's own colors, so getProcessColorAxes cannot see
    // them. Handing the single axis the primary role by default therefore
    // totalled the wrong thing: a Painted Frame lot counted the Mudguard
    // ribs it consumed, while the frames it produced sat in the
    // non-counting "Other" bucket and then lost their matrix columns to
    // _pruneRedundantMatrixColumns, leaving their per-color components with
    // nowhere to be recorded.
    //
    // Neither group can be assumed primary, so both are rendered as real
    // pickable axes -- the same radio UI the 2+-axis path uses -- and the
    // operator says which one this lot's total is. Only leftovers that are
    // real COLORS are promoted; a genuine sub-group bucket (a packing set
    // like 'KIT BAG 24"', see _isColorGroupName) stays non-counting where it
    // belongs.
    const ownColors = subGroupColors.filter(c => this._isColorGroupName(c));
    const ownAxis = this._outputItemColorAxis(ownColors);

    if (axisColors.length > 0 && ownAxis) {
      [{ ...axis, colors: axisColors }, ownAxis].forEach(a => {
        checklistEl.insertAdjacentHTML('beforeend', this._buildColorAxisGroupHeader(a, null));
        this.renderColorChecklistRows(a.colors, a.key, false, false);
        this._customColorGroupOptions.push({ key: a.key, label: a.label, isPrimary: false, source: a.source });
      });
      this._renderSubGroupBucket(checklistEl, subGroupColors.filter(c => !this._isColorGroupName(c)));
      this._insertPrimaryAxisWarning(checklistEl);
      return;
    }

    if (axisColors.length > 0) {
      checklistEl.insertAdjacentHTML('beforeend', this._buildColorGroupHeader(axis.key, axis.label));
      this.renderColorChecklistRows(axisColors, axis.key, false, true);
      this._customColorGroupOptions.push({ key: axis.key, label: axis.label, isPrimary: true, source: axis.source });
    }
    this._renderSubGroupBucket(checklistEl, subGroupColors);
  },

  // A pickable axis standing for the colors THIS process outputs, named
  // after its Output Item Name. The key is prefixed 'own:' so it can never
  // collide with a computed axis key ('pool:', 'tag:', 'merged:'), which is
  // what makes it safe on save: production_service._is_primary_axis_row
  // treats a submitted axisKey as an axis identity only when it matches one
  // of the process's REAL axis keys, and falls back to the countsTowardTotal
  // flag the client computed for anything else -- which is exactly the flag
  // the Primary radio drives here.
  //
  // Null when there is nothing to promote, or when the form has no Output
  // Item Name to name the group after -- an unlabelled radio the operator
  // cannot identify is worse than the old single-axis default.
  _outputItemColorAxis(ownColors) {
    if (!ownColors || ownColors.length === 0) return null;
    const label = (document.getElementById('productionOutputItemName')?.value || '').trim();
    if (!label) return null;
    return { key: `own:${label.toLowerCase()}`, label, colors: ownColors, source: 'output' };
  },

  // Shared by both paths that can render axes with nothing designated
  // Primary yet, so the two can't drift.
  _insertPrimaryAxisWarning(checklistEl) {
    checklistEl.insertAdjacentHTML('afterbegin',
      '<div class="alert alert-warning py-1 px-2 small mb-2" style="flex: 1 0 100%;" id="productionPrimaryAxisWarning">' +
      'Pick which group below is <b>Primary</b> — its checked quantities become this lot\'s total. The others are recorded per-color but won\'t add to it.</div>');
  },

  // Splits the Colors to Produce checklist into sub-groups: one per Color
  // Axis when this process has 2+ (see getProcessColorAxes), else one per
  // multi-color pool item set, with any leftover in a final "Other" block.
  async renderGroupedColorChecklist(processId, colors, seq) {
    const checklistEl = document.getElementById('productionColorChecklist');
    if (!checklistEl) return;

    // Hoisted: the single-axis case is resolved further down, in the
    // fallback paths, long after this try block has returned or thrown.
    let axes = [];
    // Another process's history must not shape this one's preview while
    // this one's is loading, or if it fails to load.
    this._independentAxisKeys = new Set();
    this._usualPartners = {};
    this._savedSections = null;
    try {
      const axesRes = await Api.call('getProcessColorAxes', processId);
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      if (!axesRes.success) this._colorLoadError = axesRes.message || 'please try again.';
      axes = (axesRes.success && axesRes.data && Array.isArray(axesRes.data.axes)) ? axesRes.data.axes : [];
      this._independentAxisKeys = new Set(
        ((axesRes.success && axesRes.data && axesRes.data.independentAxisKeys) || [])
          .map(k => String(k || '').trim().toLowerCase()));
      this._usualPartners = (axesRes.success && axesRes.data && axesRes.data.usualPartners) || {};
      if (axes.length >= 2) {
        checklistEl.innerHTML = '';
        // primaryIsDefault true means nobody has actually chosen this axis
        // -- it's just the first one in recipe order, standing in because
        // this process's Primary Axis cell is still blank. Pre-checking its
        // radio anyway would let every lot save through the "Pick which
        // group is Primary" guard below without the operator ever making a
        // real choice, silently locking in whichever axis happens to sit
        // first in the recipe (which a later reorder could then flip).
        // Leaving nothing checked forces this lot's operator to be the one
        // who decides -- their pick then persists as the process's default
        // going forward (see save_production's write-back).
        const primaryAxisKey = axesRes.data.primaryIsDefault ? '' : (axesRes.data.primaryAxisKey || '');
        axes.forEach(axis => {
          const isPrimary = !!primaryAxisKey && axis.key === primaryAxisKey;
          // null, not false, while nothing is designated: the heading must
          // not label every group a Sub-Group before the operator has
          // answered the warning below. The ROWS still go out as
          // data-primary="false" -- nothing counts until a pick is made.
          checklistEl.insertAdjacentHTML('beforeend',
            this._buildColorAxisGroupHeader(axis, primaryAxisKey ? isPrimary : null));
          this.renderColorChecklistRows(axis.colors, axis.key, false, isPrimary);
          this._customColorGroupOptions.push({ key: axis.key, label: axis.label, isPrimary, source: axis.source, kitsOnly: !!axis.kitsOnly });
        });
        // This branch used to render ONLY axis.colors and discard `colors`
        // entirely, so on a 2+-axis process a sub-group the operator had
        // deliberately designated on the process -- and any color this
        // process had genuinely produced before -- simply never appeared in
        // Colors to Produce at all, with nothing to say why. They are
        // sub-groups, not a further axis, so they land in the same
        // non-counting bucket the other render paths give them.
        this._renderSubGroupBucket(checklistEl, this._nonAxisSubGroupColors(colors, axes));
        if (!primaryAxisKey) this._insertPrimaryAxisWarning(checklistEl);
        return;
      }
    } catch (err) {
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      this._colorLoadError = err?.message || 'please try again.';
    }

    let comps = [];
    let poolColorMap = new Map();
    try {
      const [compRes, pcm] = await Promise.all([
        this._fetchProcessComponents(processId),
        this.getPoolColorAwareItemNames(processId)
      ]);
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      comps = compRes.success ? (compRes.data || []) : [];
      poolColorMap = pcm;
    } catch (err) {
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      checklistEl.innerHTML = '';
      // Only a process with NO axis at all may use the flat render, where
      // every checked color counts -- see the groups.size === 0 branch.
      if (axes.length > 0) this._renderAxisAndSubGroupChecklist(checklistEl, colors, axes[0]);
      else this.renderColorChecklistRows(colors);
      return;
    }

    checklistEl.innerHTML = '';

    const multiColorItems = comps.filter(c => c.sourceType === 'POOL' && (!c.colorGroup || App.Utils.isCommonColorGroup(c.colorGroup))
      && (poolColorMap.get((c.itemName || '').trim().toLowerCase()) || []).length > 1);

    const groups = new Map();
    multiColorItems.forEach(c => {
      const itemColors = poolColorMap.get((c.itemName || '').trim().toLowerCase()) || [];
      const signature = itemColors.slice().sort((a, b) => a.localeCompare(b)).join('|').toLowerCase();
      if (!groups.has(signature)) groups.set(signature, { colorSet: new Set(itemColors.map(x => x.toLowerCase())), itemNames: [] });
      groups.get(signature).itemNames.push(c.itemName);
    });

    if (groups.size === 0) {
      // No multi-color pool cluster to group by -- but an axis may still
      // exist, and the moment one does, a color outside it is a sub-group:
      // recorded per color, never added to the lot total.
      //
      // The flat render below is the ONLY path that lets a checked color
      // count without belonging to a primary group, and it is reserved for
      // the one shape where that is right: a process with no axis at all,
      // where there is no primary/secondary distinction to draw and the
      // server independently totals every counted row the same way (see
      // save_production's no-primary-axis branch).
      if (axes.length > 0) this._renderAxisAndSubGroupChecklist(checklistEl, colors, axes[0]);
      else this.renderColorChecklistRows(colors);
      return;
    }

    const usedColors = new Set();
    let groupIdx = 0;
    // Only the first cluster (this process's earliest recipe row -- `groups`
    // preserves recipe order) drives the lot's total quantity, same "recipe
    // order wins" convention _default_primary_color_axis_label uses
    // server-side. Every other cluster is recorded per-color but excluded
    // from the total -- previously every cluster was hardcoded isPrimary:
    // true here, so an unlinked secondary group (e.g. a Kit Bag pool set)
    // double-counted its own checked quantities into the total alongside
    // the real primary group.
    let primaryAssigned = false;
    groups.forEach(({ colorSet, itemNames }) => {
      const matching = colors.filter(col => colorSet.has(col.toLowerCase()) && !usedColors.has(col.toLowerCase()));
      if (matching.length === 0) return;
      matching.forEach(c => usedColors.add(c.toLowerCase()));
      groupIdx++;
      const groupKey = `group_${groupIdx}`;
      const isPrimary = !primaryAssigned;
      primaryAssigned = true;
      checklistEl.insertAdjacentHTML('beforeend', this._buildColorGroupHeader(groupKey, itemNames.join(', ')));
      this.renderColorChecklistRows(matching, groupKey, false, isPrimary);
      this._customColorGroupOptions.push({ key: groupKey, label: itemNames.join(', '), isPrimary, source: 'pool' });
    });

    // Same non-counting bucket, same label, same pickable destination as
    // the axis-driven paths -- this branch used to build its own inline
    // 'Other' block, which is how the three paths drifted apart in the
    // first place.
    this._renderSubGroupBucket(checklistEl, colors.filter(c => !usedColors.has(c.toLowerCase())));
  },

  _buildColorGroupHeader(groupKey, label) {
    return `
      <div class="d-flex align-items-center gap-2 mt-2 mb-1" style="flex: 1 0 100%;">
        <input type="checkbox" class="form-check-input" data-group-master="${escapeHtml(groupKey)}" onchange="App.Production.toggleColorGroup(this, this.dataset.groupMaster)" title="Select all colors in this group">
        <span class="text-muted small fw-bold">${escapeHtml(label)}</span>
      </div>`;
  },

  // The visible text of an axis group's header. Two axes of the SAME
  // process carry the same axis.label -- that label is the upstream pool
  // item's own name, so a process whose colors were grouped under one
  // output item renders the identical heading twice with nothing to tell
  // the operator which is which. The role suffix is what distinguishes
  // them: the Primary axis's checked quantities ARE the lot's total output
  // (renderColorChecklistRows' isPrimary), every other axis is recorded per
  // color without adding to that total -- i.e. exactly the color-group vs
  // sub-group distinction. It follows the Primary pick rather than being
  // fixed per axis, because which axis counts is precisely what that pick
  // decides.
  //
  // Composed from data-axis-label + data-axis-role rather than baked into
  // the text, so setPrimaryColorAxisChoice can rebuild the heading when the
  // operator moves Primary without having to re-derive either part.
  // `isPrimary` null means NOTHING has been designated Primary yet. The
  // suffix is a statement about which group counts, so until that is
  // decided there is nothing true to say -- and saying "Sub-Group" on every
  // group, which is what a plain boolean produced, states the opposite of
  // what the warning above the list is asking the operator to resolve.
  _axisGroupHeadingText(label, isPrimary) {
    if (isPrimary === null) return label;
    return isPrimary ? `${label} — Color Group (Primary)` : `${label} — Sub-Group`;
  },

  // A kit bag and a small kit go in the same carton as their cycle: 20
  // cycles with 20 of each are 20 units. Their section has no Primary choice.
  KITS_GROUP_LABEL: 'Kits (packed in the same carton as the cycle — never added to the lot total)',

  _buildColorAxisGroupHeader(axis, isPrimary) {
    if (axis.kitsOnly) return this._buildColorGroupHeader(axis.key, this.KITS_GROUP_LABEL);
    return `
      <div class="d-flex align-items-center gap-2 mt-2 mb-1" style="flex: 1 0 100%;">
        <input type="checkbox" class="form-check-input" data-group-master="${escapeHtml(axis.key)}" onchange="App.Production.toggleColorGroup(this, this.dataset.groupMaster)" title="Select all colors in this group">
        <span class="text-muted small fw-bold axis-group-label" data-axis-label="${escapeHtml(axis.label)}">${escapeHtml(this._axisGroupHeadingText(axis.label, isPrimary))}</span>
        <label class="form-check form-check-inline mb-0 ms-2 small text-muted" title="This group's checked quantities become the lot's total output quantity">
          <input type="radio" class="form-check-input" name="productionPrimaryAxisPick" value="${escapeHtml(axis.key)}" data-axis-label="${escapeHtml(axis.label)}"
            ${isPrimary ? 'checked' : ''} onchange="App.Production.setPrimaryColorAxisChoice(this)">
          Primary
        </label>
      </div>`;
  },

  // Makes `axisKey` the Primary group: its rows count toward the lot total,
  // every other group's rows are recorded per colour. The designation half
  // of setPrimaryColorAxisChoice, split out so openEditModal can put back the
  // Primary a lot was SAVED with (see _restoreLotPrimaryAxis) without also
  // re-deriving the Per-Color Components table from the recipe -- on that
  // path the table holds what the lot recorded, and re-deriving it would
  // overwrite that.
  _applyPrimaryAxisDesignation(axisKey) {
    $$('#productionColorChecklist .production-color-row[data-group]').forEach(row => {
      const isPrimary = row.dataset.group === axisKey;
      row.dataset.primary = isPrimary ? 'true' : 'false';
      // A row that was following the lot keeps the number it showed: it is
      // becoming a counting row, and counting rows hold what they hold. Left
      // flagged, it would start following the lot again the moment Primary
      // moved back. Same rule as the phone's LotModel.setPrimary.
      if (isPrimary) delete row.dataset.autoSynced;
    });
    document.querySelectorAll('#productionColorChecklist .axis-group-label').forEach(labelEl => {
      const ownRadio = labelEl.closest('div')?.querySelector('input[name="productionPrimaryAxisPick"]');
      const label = labelEl.dataset.axisLabel || labelEl.textContent;
      // Rebuilt through the same composer the initial render used, so the
      // Color Group / Sub-Group suffix moves with the Primary pick instead
      // of being stripped off the first time the operator changes it.
      labelEl.textContent = this._axisGroupHeadingText(label, !!ownRadio?.checked);
    });
    // The group options follow the pick too. They are where addCustomColorRow
    // reads a group's role from, and they used to keep the role each group
    // had when the checklist was drawn: a colour filed into a group picked as
    // Primary afterwards was recorded as a sub-group and never counted, and
    // one filed into the group that had just stopped being Primary still did.
    (this._customColorGroupOptions || []).forEach(opt => { opt.isPrimary = opt.key === axisKey; });
    this._refreshCustomColorGroupSelect({ keepSelection: true });
    const warning = document.getElementById('productionPrimaryAxisWarning');
    if (warning) warning.remove();
  },

  async setPrimaryColorAxisChoice(radioEl) {
    this._applyPrimaryAxisDesignation(radioEl.value);
    // The secondary rows that follow the lot follow the PRIMARY group, which
    // just changed -- re-flowed here rather than on the next unrelated
    // toggle, so they never show figures derived from the old Primary.
    this._refreshAutoSyncedFallbackRows();
    this.refreshCommonSuggestedQty();
    this.refreshPayableHint();
    // Which colours count is exactly what the allocation grid is built from:
    // the primary rows become its rows and a split secondary axis its
    // columns. Left alone, the grid (and the cached shape the save validates
    // and sends) kept describing the old Primary.
    this.refreshAllocationGrid();

    // Which colours count just changed, and with it what every checked
    // colour's column carries: a colour that now counts takes the common
    // parts, one that no longer does gives them up and keeps only what no
    // counting column records (see populateColorMatrixForColors).
    const seq = this._compLoadSeq;
    const checkedColors = [];
    $$('#productionColorChecklist .production-color-row')
      .filter(r => r.querySelector('.production-color-check')?.checked)
      .forEach(r => { if (!checkedColors.some(c => App.Utils.sameColor(c, r.dataset.color))) checkedColors.push(r.dataset.color); });
    await this._repopulateMatrixColumns(checkedColors, seq);
    if (seq !== this._compLoadSeq) return;

    // A column that was exempt from pruning while its own axis was Primary
    // (see _pruneRedundantMatrixColumns) doesn't get re-evaluated on its
    // own -- nothing else re-checks existing columns once the Primary
    // designation moves elsewhere, so a color left over from the old
    // Primary axis would otherwise sit there empty forever, matching the
    // new Primary axis's colors but never getting pruned.
    this._pruneRedundantMatrixColumns();
    await this.refreshPoolAvailability();
  },

  // Puts back the Primary group a saved lot was recorded with, read off its
  // own colorBreakdown (the counting rows' axisKey) -- not whichever group
  // the process defaults to today.
  //
  // save_production writes every lot's Primary pick back onto the process,
  // so the default moves whenever a later lot picks differently. Reopening
  // an earlier lot then rendered the OTHER group as Primary and totalled
  // it: a lot saved as 40 on its rims reopened as 80 on its frames, and
  // saving it again -- to fix a remark -- recounted it that way, payable
  // included. The phone's LotModel.restore already reads the lot's pick
  // from the same place.
  //
  // Only an unambiguous record is honoured: counting rows that all belong to
  // ONE pickable group. A lot whose counting rows span several groups (history
  // from before one group had to be chosen) keeps the process default, which
  // is what it always opened with.
  _restoreLotPrimaryAxis(breakdown) {
    const radios = $$('#productionColorChecklist input[name="productionPrimaryAxisPick"]');
    if (radios.length === 0) return;
    const sameKey = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    const recorded = new Set();
    (breakdown || [])
      .filter(entry => entry && entry.countsTowardTotal !== false && entry.axisKey)
      .forEach(entry => {
        const radio = radios.find(r => sameKey(r.value, entry.axisKey));
        if (radio) recorded.add(radio);
      });
    if (recorded.size !== 1) return;
    const [radio] = recorded;
    if (radio.checked) return;
    radio.checked = true;
    this._applyPrimaryAxisDesignation(radio.value);
  },

  _syncColorGroupMasterCheckbox(groupKey) {
    if (!groupKey) return;
    const master = $$('#productionColorChecklist [data-group-master]').find(el => el.dataset.groupMaster === groupKey);
    if (!master) return;
    const rows = $$('#productionColorChecklist .production-color-row').filter(row => row.dataset.group === groupKey);
    const checkedCount = rows.filter(row => row.querySelector('.production-color-check')?.checked).length;
    master.checked = rows.length > 0 && checkedCount === rows.length;
    master.indeterminate = checkedCount > 0 && checkedCount < rows.length;
  },

  // Lets the operator manually switch a process with no auto-detected
  // color sub-groups over to the multi-color checklist for just this one
  // lot, using the full Color Master list.
  async enableManualColors() {
    const processId = document.getElementById('productionProcessId').value;
    if (!processId) return;
    const seq = ++this._compLoadSeq;
    this._resetProcDataCache();

    await App.Color.ensureLoaded();
    const colors = (App.State.globalColors || []).map(c => c.name).filter(Boolean);
    if (colors.length === 0) {
      App.Utils.showToast('No colors configured yet — add one via Manage Color Master first.', true);
      return;
    }

    const wrapper = document.getElementById('productionColorWrapper');
    const checklistEl = document.getElementById('productionColorChecklist');
    const qtyWrapper = document.getElementById('productionQtyWrapper');
    const qtyInput = document.getElementById('productionQty');
    const sectionLabel = document.getElementById('productionComponentsSectionLabel');
    if (!wrapper || !checklistEl) return;

    checklistEl.innerHTML = '';
    // Adaptation from source (a confirmed bug, verified empirically
    // against the real saveProduction RPC): source's own
    // enableManualColors calls renderColorChecklistRows(colors) with no
    // isCustom flag, so a lot logged this way would submit a
    // colorBreakdown with every entry's isCustom false. Server-side,
    // saveProduction only honors colorBreakdown when this process has
    // configured color groups (it has none here -- that's the whole
    // point of "Add Colors to this Lot") OR has_custom_breakdown is true
    // -- with neither true, it fell back to reading the (by then
    // deleted) plain qty field and always failed with "Production
    // Quantity cannot be zero." Passing isCustom=true here is the fix:
    // every one of these rows genuinely IS a custom, not-process-defined
    // color choice, exactly what the isCustom flag exists to mark.
    this.renderColorChecklistRows(colors, undefined, true);

    if (qtyWrapper) qtyWrapper.style.display = 'none';
    if (qtyInput) { qtyInput.required = false; qtyInput.value = ''; }
    wrapper.style.display = '';
    if (sectionLabel) sectionLabel.innerText = 'Common Components';
    this.showColorMatrix();

    this.clearComponentsTable();
    this.clearColorMatrix();
    await this.populateCommonComponentsFromProcess(processId, seq);
    if (seq !== this._compLoadSeq) return;

    const addBtn = document.getElementById('productionAddColorsBtn');
    if (addBtn) addBtn.style.display = 'none';
    const revertBtn = document.getElementById('productionRevertColorsBtn');
    if (revertBtn) revertBtn.style.display = '';
  },

  // Undoes enableManualColors() for this lot, restoring the plain Qty
  // field and that process's default (non-color-scoped) recipe.
  async revertToSingleQty() {
    const processId = document.getElementById('productionProcessId').value;
    const seq = ++this._compLoadSeq;
    this._resetProcDataCache();

    const wrapper = document.getElementById('productionColorWrapper');
    const checklistEl = document.getElementById('productionColorChecklist');
    if (checklistEl) checklistEl.innerHTML = '';
    if (wrapper) wrapper.style.display = 'none';
    this.hideColorMatrix();

    const qtyWrapper = document.getElementById('productionQtyWrapper');
    const qtyInput = document.getElementById('productionQty');
    if (qtyWrapper) qtyWrapper.style.display = '';
    if (qtyInput) qtyInput.required = true;

    const sectionLabel = document.getElementById('productionComponentsSectionLabel');
    if (sectionLabel) sectionLabel.innerText = 'Components Consumed';

    await this.populateComponentsFromProcess(processId, '', seq);
    if (seq !== this._compLoadSeq) return;

    const addBtn = document.getElementById('productionAddColorsBtn');
    if (addBtn) addBtn.style.display = processId ? '' : 'none';
    const revertBtn = document.getElementById('productionRevertColorsBtn');
    if (revertBtn) revertBtn.style.display = 'none';
  },

  async handleColorCheckToggle(checkboxEl, refreshAvailability = true) {
    const seq = this._compLoadSeq;
    const row = checkboxEl.closest('.production-color-row');
    const color = row?.dataset.color;
    const qtyInput = row?.querySelector('.production-color-qty');
    if (checkboxEl.checked && row?.dataset.primary === 'true') this._takeOverNote(row);
    const movedColors = this._wasNoted(row) ? [color] : [];
    // refreshAvailability is false only for a tick the form makes itself.
    const byHand = refreshAvailability && row?.dataset.primary === 'false';
    if (byHand && checkboxEl.checked) row.dataset.byHand = 'true';
    else if (row) delete row.dataset.byHand;
    if (qtyInput) {
      qtyInput.disabled = !checkboxEl.checked;
      if (!checkboxEl.checked) {
        qtyInput.value = '';
        if (row) delete row.dataset.autoSynced;
      } else if (row?.dataset.primary === 'false') {
        const fillQty = this._nonPrimaryFillQty(row);
        if (fillQty > 0) qtyInput.value = this.formatQty(fillQty);
        row.dataset.autoSynced = 'true';
      }
    }
    this._syncColorGroupMasterCheckbox(row?.dataset.group);
    if (!color) return;

    const processId = document.getElementById('productionProcessId')?.value;
    if (checkboxEl.checked) {
      this.addMatrixColorColumn(color);
      if (processId) await this.populateColorMatrixForColors(processId, [color], seq, row?.dataset.group, movedColors);
    } else {
      this.removeMatrixColorColumn(color);
      this.refreshPoolColorGroupCells(row?.dataset.group);
    }
    this.syncPoolColorGroupColumns();
    // A column a tick just added starts from the lot's SAVED figure, and an
    // edited lot has none for a colour it never used -- so the cell stayed
    // blank and the lot saved the colour with nothing drawn for it: a Black
    // rim ticked on LOT-FTD003-0043 and -0051 took no rims off the pool
    // (2026-11-13). Typing the quantity filled it; the tick now does too,
    // as on a new lot and on the phone. Same recompute onColorQtyChanged
    // runs, so a figure typed by hand is still left alone.
    if (checkboxEl.checked) this.refreshPoolColorGroupCells(row?.dataset.group);
    this.refreshCommonSuggestedQty();
    this.refreshPayableHint();

    if (row?.dataset.primary === 'true') {
      await this._syncMatchingNonPrimaryRows(color, checkboxEl.checked);
      // A secondary colour left checked had its parts recorded under this
      // colour's column; with that column gone they go back into its own.
      if (!checkboxEl.checked) await this._repopulateMatrixColumns(this._secondaryColorsSharingToken([color]), seq);
    }
    if (byHand && checkboxEl.checked) await this._dropReplacedTicks(row);

    // Same top-level-only gate as refreshPoolAvailability: this must see
    // the FULLY settled cascade (every matched non-primary row checked
    // and its column populated), so a nested call from
    // _syncMatchingNonPrimaryRows would judge half-built columns.
    if (refreshAvailability) {
      // Now covers a NON-primary toggle too, not just a primary one: what a
      // non-primary row is filled with depends on how many colors are
      // checked on its own axis (see _nonPrimaryFillQty), so its siblings
      // have to be re-evaluated whenever that count changes.
      this._refreshAutoSyncedFallbackRows();
      this._pruneRedundantMatrixColumns();
      // After the cascade, for the same reason: the allocation grid's rows
      // and columns ARE the settled checklist, so it must be built from the
      // finished state rather than a half-synced one.
      this.refreshAllocationGrid();
      await this.refreshPoolAvailability();
    }
  },

  // Re-applies _nonPrimaryFillQty to every auto-synced non-primary row.
  // Rows the operator typed into by hand are exempt: onColorQtyChanged
  // clears their autoSynced flag, and a manual entry must never be
  // overwritten by a later toggle elsewhere in the checklist.
  _refreshAutoSyncedFallbackRows() {
    $$('#productionColorChecklist .production-color-row[data-primary="false"]')
      .filter(r => r.dataset.autoSynced === 'true' && r.querySelector('.production-color-check')?.checked)
      .forEach(r => {
        const fillQty = this._nonPrimaryFillQty(r);
        const qi = r.querySelector('.production-color-qty');
        if (!qi) return;
        const next = fillQty > 0 ? this.formatQty(fillQty) : '';
        if (qi.value === next) return;
        qi.value = next;
        // Propagated the same way the primary branch of onColorQtyChanged
        // propagates its own re-sync: a rewritten quantity that never
        // reaches the matrix leaves the per-color cells showing figures
        // derived from the value this row used to hold. `false` marks it as
        // not a user edit, so the row keeps its autoSynced flag.
        this.onColorQtyChanged(r, false);
      });
  },

  // Ticks (or takes back) what goes with a frame colour: one colour per
  // section, and every match among kits and "Other".
  async _syncMatchingNonPrimaryRows(primaryColor, checked) {
    const target = String(primaryColor || '').trim();
    if (!target) return;
    const isTicked = row => !!row.querySelector('.production-color-check')?.checked;
    const matches = $$('#productionColorChecklist .production-color-row[data-primary="false"]')
      .filter(row => this._colorNamesMatch(row.dataset.color, target));

    let wanted = matches;
    if (checked) {
      const sections = new Map();
      matches.filter(row => this._pairsOneToOne(row)).forEach(row => {
        const key = row.dataset.group;
        sections.set(key, [...(sections.get(key) || []), row]);
      });
      wanted = matches.filter(row => !this._pairsOneToOne(row));
      sections.forEach((rows, key) => {
        // One ticked beforehand and still without another frame is for this one.
        const pairs = this._sectionPairs(key);
        const isFree = row => isTicked(row) && pairs.framesOf(row).every(f => App.Utils.sameColor(f.dataset.color, target));
        if (!rows.some(isFree)) wanted.push(this._usualPartner(target, rows));
      });
    }

    for (const row of wanted) {
      const chk = row.querySelector('.production-color-check');
      if (!chk || chk.checked === checked) continue;
      // Unticking only undoes what this cascade itself did. A row the operator
      // typed a quantity into is theirs, and a row another still-ticked
      // primary colour pairs with is still needed: unticking the Blue-White
      // frames used to take the White rims off a lot still producing
      // Red-White ones, and with them the rim parts' column.
      if (!checked) {
        if (row.dataset.autoSynced !== 'true') continue;
        const stillNeeded = this._pairsOneToOne(row)
          ? this._sectionPairs(row.dataset.group).framesOf(row).length > 0
          : this._matchingPrimaryColorQty(row.dataset.color) !== null;
        if (stillNeeded) continue;
      }
      chk.checked = checked;
      if (checked) row.dataset.autoSynced = 'true'; else delete row.dataset.autoSynced;
      await this.handleColorCheckToggle(chk, false);
    }
  },

  // Sums qty across every checked color row matching `color` by literal
  // name, across all axes -- a matrix column is keyed by literal color name
  // only (unlike the Pool tables, which are physically partitioned
  // one-table-per-axis), so two independent Color Axes can legitimately
  // share a color name (see renderColorwiseSummary). Degrades to "this
  // row's own qty" whenever the name is unique to one axis.
  // How many UNITS this lot produces in `color` -- the multiplier a
  // per-color component's qtyPerUnit is scaled by.
  //
  // Counting rows only (countsTowardTotal, i.e. the primary axis and the
  // flat single-axis checklist), for the same reason _currentLotTotalQty
  // counts only those: a non-primary axis row records how an already-counted
  // unit is broken down, it does not add a unit. Summing across every axis
  // double-counted whenever a color name appeared on both a counting and a
  // non-counting group -- a lot with the same output item rendered as both
  // its Color Group and a Sub-Group scaled every per-color component by 6
  // where 3 units were being produced, and the Per-Color Components table
  // asked for twice the material the lot actually consumes.
  //
  // Still a SUM rather than the one row that happened to change: a color
  // name is not unique to an axis, so several counting rows can legitimately
  // carry it (see renderColorwiseSummary). It degrades to that single row's
  // own qty in the ordinary case where the name appears once.
  //
  // Counting rows are only PREFERRED, though, not required. A Color
  // Sub-Group ('KIT BAG 26"', 'SMALL KIT 26"') is non-counting by
  // definition -- it records how many bags a lot packs, not how many units
  // it outputs -- so no counting row ever carries its name, and requiring
  // one left every sub-group column multiplied by zero: the operator saw
  // the sub-group's components arrive with their item pickers filled in and
  // a quantity of 0 in every cell, on a column that had a perfectly good
  // quantity of its own sitting in the checklist beside it. Falling back to
  // the non-counting rows only when NO counting row claims the name keeps
  // the double-count above impossible -- that case is precisely the one
  // where a counting row does claim it, and the fallback never runs.
  _totalQtyForColorName(color) {
    const colorLower = String(color || '').trim().toLowerCase();
    const named = this.getCheckedColorQtys()
      .filter(cc => String(cc.color || '').trim().toLowerCase() === colorLower);
    const counting = named.filter(cc => cc.countsTowardTotal);
    return (counting.length > 0 ? counting : named).reduce((sum, cc) => sum + cc.qty, 0);
  },

  onColorQtyChanged(row, isUserEdit = true) {
    this.refreshCommonSuggestedQty();
    this.refreshPayableHint();
    if (!row) return;
    const color = row.dataset.color;

    if (isUserEdit && row.dataset.primary === 'false') {
      delete row.dataset.autoSynced;
    }

    this.syncPoolColorGroupColumns();
    this.refreshPoolColorGroupCells(row.dataset.group);

    const colIndex = this.getMatrixColumnIndex(color);
    if (colIndex !== -1) {
      // A matrix column is keyed by literal color name only (unlike the
      // Pool tables, which are physically partitioned one-table-per-axis)
      // -- two independent Color Axes can legitimately share a color name
      // (see renderColorwiseSummary), so this must SUM every checked row
      // matching that name across all axes, not just the one that just
      // changed. Summing degrades to "this row's own qty" whenever the
      // name is unique to one axis (the common case), so it's a strict
      // generalization, not a behavior change there.
      const totalQty = this._totalQtyForColorName(color);
      document.querySelectorAll('#productionColorMatrixBody tr').forEach(matrixRow => {
        const cell = matrixRow.children[colIndex];
        const input = cell?.querySelector('.matrix-qty');
        const qtyPerUnit = input?.dataset.qtyPerUnit;
        if (input && !this._isManualQty(input) && qtyPerUnit !== undefined && qtyPerUnit !== '') {
          input.value = this.formatQty(totalQty * toNumber(qtyPerUnit));
        }
      });
      this._refreshMatrixColumns();
    }

    if (row.dataset.primary === 'true') {
      $$('#productionColorChecklist .production-color-row[data-primary="false"]')
        .filter(r => r.dataset.autoSynced === 'true' && r.querySelector('.production-color-check')?.checked)
        .forEach(r => {
          const fillQty = this._nonPrimaryFillQty(r);
          const qi = r.querySelector('.production-color-qty');
          if (qi) qi.value = fillQty > 0 ? this.formatQty(fillQty) : '';
          this.onColorQtyChanged(r, false);
        });
    }

    // Top-level call only, so the grid is rebuilt once per edit rather
    // than once per row the cascade above re-synced.
    if (isUserEdit) this.refreshAllocationGrid();
  },

  // ── Cross-axis allocation grid ───────────────────────────────────────
  // When a lot checks 2+ colors on ONE non-primary axis, its own numbers
  // no longer say which primary color went with which of them. Four frame
  // colors of 10 against a rim axis of 24/16 satisfy hundreds of different
  // pairings, so warehouse_service refuses to guess and credits bare
  // single-color buckets instead -- phantom stock that then shows up as
  // pickable colors in the NEXT stage's checklist and drives real buckets
  // negative when someone picks one. The grid records the pairing the
  // operator actually ran, which is the only place that fact exists.

  // { color, qty, isCustom, countsTowardTotal, axisKey } for every checked
  // color with a numeric quantity entered -- the unallocated reading, used
  // by everything that only cares about per-color quantities. Split out
  // from getCheckedColorQtys so the allocation shape can be derived from
  // it without recursing back through the version that embeds allocations.
  _rawCheckedColorQtys() {
    return $$('#productionColorChecklist .production-color-row')
      .filter(row => row.querySelector('.production-color-check')?.checked)
      .map(row => ({
        color: row.dataset.color,
        qty: toNumber(row.querySelector('.production-color-qty')?.value) || 0,
        isCustom: row.dataset.custom === 'true',
        countsTowardTotal: row.dataset.primary !== 'false',
        axisKey: row.dataset.group || ''
      }));
  },

  // What this lot needs allocated, or null when nothing does:
  //   { primaries: [...], axisKey, columns: [...] }
  // `{ tooMany: true }` for the one shape a 2-D grid cannot express --
  // two separate axes each carrying 2+ values, which needs a cube.
  _allocationShape() {
    const checked = this._rawCheckedColorQtys().filter(c => c.qty > 0 && c.color);
    const primaries = checked.filter(c => c.countsTowardTotal);
    if (primaries.length === 0) return null;
    const primaryColors = primaries.map(p => p.color);

    // Every cycle has its kits, so frames are never divided between them.
    // With 20 kit bags and 18 small kits to 20 frames, the grid asked for a
    // division that could not add up and blocked the save.
    const others = checked.filter(c => !c.countsTowardTotal && !this._isKitName(c.color));
    const byAxis = new Map();
    others.forEach(c => {
      const key = c.axisKey || '';
      if (!byAxis.has(key)) byAxis.set(key, []);
      byAxis.get(key).push(c);
    });

    // A MIRROR axis is the primary axis restated -- it carries a partner
    // for EVERY primary color (Blue/Orange/Pink against Blue-White/
    // Orange-White/Pink-White). The server folds it away rather than
    // crediting it, so there is nothing to allocate across. Same reading
    // as warehouse_service Pass 1, deliberately (see _mirrorAxisKeys) -- a
    // grid over an axis the server then folds would collect numbers that
    // go nowhere.
    const mirrorAxes = this._mirrorAxisKeys(primaryColors, others);
    const independent = [...byAxis.entries()].filter(([key]) =>
      !mirrorAxes.has(String(key || '').trim().toLowerCase()));

    // CO-CONSUMPTION is not a split. An axis whose every value carries the
    // WHOLE lot quantity is saying each unit got all of them -- 20 bikes
    // that each took a Kit Bag AND a Small Kit -- not that the lot divided
    // between them. There is no pairing to record: every value applies to
    // every unit, so demanding an allocation here would ask for a division
    // that does not exist and block the save until someone invented one.
    //
    // A genuine split reads the other way round: its values SUM to the lot
    // total (24 BCP + 16 Black across 40 frames), which is exactly the case
    // the numbers cannot resolve on their own.
    const lotTotal = primaries.reduce((sum, p) => sum + p.qty, 0);
    const isCoConsumption = entries =>
      entries.every(e => Math.abs(e.qty - lotTotal) < 0.0001);

    const splittable = independent.filter(([, entries]) =>
      entries.length > 1 && !isCoConsumption(entries));
    if (splittable.length > 1) return { tooMany: true };
    if (splittable.length === 0) return null;

    const [axisKey, columns] = splittable[0];
    return { primaries, axisKey, columns };
  },

  _allocationCellKey(primaryColor, columnColor) {
    return `${primaryColor}||${columnColor}`;
  },

  // Typed cell values survive a re-render, which happens on every
  // checklist edit -- otherwise changing one quantity would silently wipe
  // a grid the operator had already filled in.
  onAllocationCellInput(input) {
    this._allocationValues = this._allocationValues || {};
    this._allocationValues[input.dataset.cellKey] = input.value;
    this._paintAllocationTotals();
  },

  clearAllocationValues() {
    this._allocationValues = {};
  },

  // Rebuilds the grid's values from a saved lot's stored splits, so
  // reopening a lot shows the allocation it was saved with. Without this
  // an edit would present an empty grid, and -- because an incomplete
  // grid blocks the save -- the operator would have to retype an
  // allocation they had already recorded just to change the remarks.
  //
  // Only single-axis cells are read back: a cell naming 2+ axes has no
  // square on a 2-D grid, and _allocationShape reports that shape as
  // `tooMany` rather than rendering one.
  loadAllocationValues(breakdown) {
    this._allocationValues = {};
    (breakdown || []).forEach(entry => {
      (entry.splits || []).forEach(cellData => {
        const colors = Object.values(cellData.axes || {});
        if (colors.length !== 1) return;
        this._allocationValues[this._allocationCellKey(entry.color, colors[0])] =
          String(cellData.qty ?? '');
      });
    });
  },

  refreshAllocationGrid() {
    this._refreshPairNotes();
    const wrapper = document.getElementById('productionAllocationWrapper');
    const table = document.getElementById('productionAllocationTable');
    const help = document.getElementById('productionAllocationHelp');
    if (!wrapper || !table) return;

    const shape = this._allocationShape();
    this._allocationShapeCache = shape;

    if (!shape) {
      wrapper.style.display = 'none';
      return;
    }
    wrapper.style.display = '';

    if (shape.tooMany) {
      table.style.display = 'none';
      help.innerHTML = '<span class="text-warning fw-bold">Two separate sub-groups each have several colours checked.</span>'
        + ' This lot cannot be recorded as one combination — split it into separate lots, one per colour of the second sub-group,'
        + ' or the Warehouse Pool will credit each colour on its own.';
      document.getElementById('productionAllocationStatus').innerHTML = '';
      return;
    }
    table.style.display = '';

    // The group's own name where this checklist has one -- a pool-cluster key
    // such as "group_2" means nothing to the operator.
    const groupOption = (this._customColorGroupOptions || []).find(o => o.key === shape.axisKey);
    const axisLabel = (groupOption && groupOption.label) || this._axisQualifierLabel(shape.axisKey) || 'the second sub-group';
    help.innerText = `This batch has ${shape.columns.length} ${axisLabel} colours checked, so the quantities alone `
      + `can't say which went with which. Enter how many of each colour below used each one.`;
    // The grid divides the lot, so it can only be completed truthfully when
    // those colours' own quantities add up to the lot. When they don't, the
    // grid is not the fix, and saying so is the only way the operator finds
    // out -- the row checks below would otherwise just demand numbers that
    // cannot all be true.
    const lotTotal = shape.primaries.reduce((sum, p) => sum + p.qty, 0);
    const columnTotal = shape.columns.reduce((sum, c) => sum + c.qty, 0);
    if (Math.abs(columnTotal - lotTotal) >= 0.0001) {
      help.innerText += ` Note: the ${axisLabel} quantities checked above add up to ${this.formatQty(columnTotal)}, `
        + `but the lot is ${this.formatQty(lotTotal)}. If one of them is mistyped, correct it above; if some units `
        + `took more than one of these, log those units as a lot of their own.`;
    }

    this._allocationValues = this._allocationValues || {};
    const cell = (p, c) => escapeHtml(this._allocationValues[this._allocationCellKey(p.color, c.color)] ?? '');

    table.querySelector('thead').innerHTML = `
      <tr>
        <th scope="col">Colour</th>
        <th scope="col" class="text-end">Made</th>
        ${shape.columns.map(c => `<th scope="col" class="text-center">${escapeHtml(c.color)}</th>`).join('')}
        <th scope="col" class="text-end">Allocated</th>
      </tr>`;

    table.querySelector('tbody').innerHTML = shape.primaries.map(p => `
      <tr data-primary-color="${escapeHtml(p.color)}">
        <td class="fw-bold">${escapeHtml(p.color)}</td>
        <td class="text-end text-muted">${this.formatQty(p.qty)}</td>
        ${shape.columns.map(c => `
          <td>
            <input type="number" step="any" class="form-control form-control-sm production-allocation-cell"
              data-cell-key="${escapeHtml(this._allocationCellKey(p.color, c.color))}"
              value="${cell(p, c)}"
              oninput="App.Production.onAllocationCellInput(this)">
          </td>`).join('')}
        <td class="text-end production-allocation-rowtotal"></td>
      </tr>`).join('');

    this._paintAllocationTotals();
  },

  // Row totals must equal that colour's own quantity (the server rejects
  // a save where they don't); column totals are advisory -- shown because
  // a column drifting from its checklist quantity is usually the first
  // sign of a mistyped cell, but the checklist row is not authoritative
  // over the grid.
  _paintAllocationTotals() {
    const shape = this._allocationShapeCache;
    const statusEl = document.getElementById('productionAllocationStatus');
    if (!shape || shape.tooMany || !statusEl) return;

    const values = this._allocationValues || {};
    const problems = [];
    // Scanned rather than selected: a colour name legitimately contains
    // "/", spaces and hyphens, none of which survive being interpolated
    // into an attribute selector.
    const rows = $$('#productionAllocationTable tbody tr');

    shape.primaries.forEach(p => {
      const row = rows.find(r => r.dataset.primaryColor === p.color);
      const total = shape.columns.reduce((sum, c) =>
        sum + (toNumber(values[this._allocationCellKey(p.color, c.color)]) || 0), 0);
      // Same rule allocationBlockingError enforces: a row that adds up with a
      // cell below zero is still wrong, and must not be painted as complete.
      const hasNegative = shape.columns.some(c =>
        (toNumber(values[this._allocationCellKey(p.color, c.color)]) || 0) < 0);
      const ok = !hasNegative && Math.abs(total - p.qty) < 0.0001;
      if (hasNegative) problems.push(`${p.color}: a cell is below zero`);
      else if (!ok) problems.push(`${p.color}: ${this.formatQty(total)} of ${this.formatQty(p.qty)}`);
      const totalCell = row?.querySelector('.production-allocation-rowtotal');
      if (totalCell) {
        totalCell.innerText = this.formatQty(total);
        totalCell.className = `text-end production-allocation-rowtotal fw-bold ${ok ? 'text-success' : 'text-danger'}`;
      }
    });

    const colTotals = shape.columns.map(c => ({
      color: c.color,
      entered: shape.primaries.reduce((sum, p) =>
        sum + (toNumber(values[this._allocationCellKey(p.color, c.color)]) || 0), 0),
      checklist: c.qty
    }));

    document.getElementById('productionAllocationTable').querySelector('tfoot').innerHTML = `
      <tr>
        <th scope="row" class="text-muted fw-normal">Total</th>
        <th></th>
        ${colTotals.map(c => `<th class="text-center ${Math.abs(c.entered - c.checklist) < 0.0001 ? 'text-success' : 'text-warning'}">
            ${this.formatQty(c.entered)} <span class="text-muted fw-normal">/ ${this.formatQty(c.checklist)}</span>
          </th>`).join('')}
        <th></th>
      </tr>`;

    statusEl.innerHTML = problems.length === 0
      ? '<span class="text-success fw-bold">✓ Allocation complete.</span>'
      : `<span class="text-danger fw-bold">Each row must add up to that colour's own quantity, with no cell below zero — ${escapeHtml(problems.join('; '))}.</span>`;
  },

  // The blocking check saveProduction runs before submitting. Mirrors
  // production_service._validate_color_splits so the operator is stopped
  // here, with the grid still on screen, rather than by a server error.
  //
  // Worked out from the checklist as it stands, not from the shape the grid
  // was last drawn with. "Select all" and a Primary change used to leave that
  // cached shape describing an older checklist, so a lot that needed an
  // allocation could pass this check without one -- and the Warehouse Pool
  // then credited bare single-colour buckets, the phantom stock this grid
  // exists to prevent. The phone's LotModel.allocationError works the shape
  // out fresh the same way.
  allocationBlockingError() {
    const shape = this._allocationShape();
    if (!shape || shape.tooMany) return '';
    const values = this._allocationValues || {};
    // A cell says how many of the row's units went with one column colour,
    // so it cannot be negative: a row of 10 split as -5 and 15 adds up, and
    // would have put -5 into a real pool bucket. The server refuses it too.
    const negative = shape.primaries.filter(p => shape.columns.some(c =>
      (toNumber(values[this._allocationCellKey(p.color, c.color)]) || 0) < 0));
    if (negative.length > 0) {
      return 'Colour allocation has a negative quantity for '
        + negative.map(p => `"${p.color}"`).join(', ')
        + ' — each cell is how many of that colour went with that column, so it cannot be below zero.';
    }
    const bad = shape.primaries.filter(p => {
      const total = shape.columns.reduce((sum, c) =>
        sum + (toNumber(values[this._allocationCellKey(p.color, c.color)]) || 0), 0);
      return Math.abs(total - p.qty) >= 0.0001;
    });
    if (bad.length === 0) return '';
    return 'Colour allocation is incomplete: '
      + bad.map(p => `"${p.color}"`).join(', ')
      + ' — each row of the allocation grid must add up to that colour\'s own quantity.';
  },

  // `shape` is passed in by getCheckedColorQtys, which works it out once for
  // every entry it builds; the fallback to the drawn grid's cache is only for
  // a caller that has none.
  _allocationSplitsFor(primaryColor, shape = this._allocationShapeCache) {
    if (!shape || shape.tooMany) return null;
    if (!shape.primaries.some(p => p.color === primaryColor)) return null;
    const values = this._allocationValues || {};
    return shape.columns.map(c => ({
      qty: toNumber(values[this._allocationCellKey(primaryColor, c.color)]) || 0,
      axes: { [shape.axisKey]: c.color }
    }));
  },

  // { color, qty, isCustom, countsTowardTotal, axisKey } for every
  // checked color with a numeric quantity entered. Strict rule: only the
  // Primary group's checked colors ever count toward the lot total (no
  // exception for an unclassified "Other" leftover bucket) -- everything
  // else is recorded per-color but never added in.
  //
  // A primary entry additionally carries `splits` whenever the allocation
  // grid is showing -- see _allocationSplitsFor.
  getCheckedColorQtys() {
    // Live, for the same reason allocationBlockingError is: the splits sent
    // with a lot must describe the checklist being saved, not the one the
    // grid was last drawn for.
    const shape = this._allocationShape();
    return this._rawCheckedColorQtys().map(entry => {
      if (!entry.countsTowardTotal) return entry;
      const splits = this._allocationSplitsFor(entry.color, shape);
      return splits ? { ...entry, splits } : entry;
    });
  },

  _currentLotTotalQty() {
    return this.getCheckedColorQtys()
      .filter(c => c.countsTowardTotal)
      .reduce((sum, c) => sum + c.qty, 0);
  },

  // The lot-total multiplier currently in effect -- the plain Qty field in
  // single-color mode, or the running total across checked colors once
  // the multi-color checklist is active. Used to give a freshly added
  // manual component row (see addComponentRow) an immediate, correctly-
  // scaled starting qty instead of leaving it blank until the next
  // unrelated qty/color edit happens to trigger a recompute.
  _currentComponentQtyMultiplier() {
    const wrapper = document.getElementById('productionColorWrapper');
    const isMultiColor = !!wrapper && wrapper.style.display !== 'none';
    return isMultiColor ? this._currentLotTotalQty() : (toNumber(document.getElementById('productionQty')?.value) || 0);
  },

  // Map<itemNameLower, string[]> of live Warehouse Pool colors for every
  // COMMON POOL-sourced recipe component of this process.
  async getPoolColorAwareItemNames(processId) {
    try {
      const [compRes, poolRes, axesRes] = await Promise.all([
        this._fetchProcessComponents(processId),
        this._fetchWarehousePoolData(),
        Api.call('getProcessColorAxes', processId).catch(() => null)
      ]);
      const comps = compRes?.success ? (compRes.data || []) : [];
      const poolRows = poolRes?.success ? (poolRes.data || []) : [];
      const axes = (axesRes?.success && axesRes.data && Array.isArray(axesRes.data.axes)) ? axesRes.data.axes : [];

      const commonPoolItems = new Set(
        comps
          .filter(c => c.sourceType === 'POOL' && (!c.colorGroup || App.Utils.isCommonColorGroup(c.colorGroup)))
          .map(c => (c.itemName || '').trim().toLowerCase())
      );

      const colorSets = new Map();
      poolRows.forEach(r => {
        const key = (r.outputItemName || '').trim().toLowerCase();
        if (!r.color || !commonPoolItems.has(key)) return;
        if (!colorSets.has(key)) colorSets.set(key, new Set());
        colorSets.get(key).add(r.color);
      });

      axes.forEach(axis => {
        // A 'merged' axis (Process Color Links pairing a pool axis with
        // another axis) inherits its constituent axes' own labels joined
        // by ', ' -- per process_service.py's _merge_linked_axes, a pool
        // axis's label is already its item names, so this still resolves
        // correctly; a non-pool constituent's label (e.g. a tag axis'
        // "Rim Color") just won't match any commonPoolItems key below and
        // is harmlessly skipped.
        if ((axis.source !== 'pool' && axis.source !== 'merged') || !Array.isArray(axis.colors)) return;
        const itemNames = (axis.label || '').split(',').map(s => s.trim().toLowerCase());
        itemNames.forEach(key => {
          if (!commonPoolItems.has(key)) return;
          if (!colorSets.has(key)) colorSets.set(key, new Set());
          axis.colors.forEach(col => colorSets.get(key).add(col));
        });
      });

      const result = new Map();
      colorSets.forEach((set, key) => result.set(key, Array.from(set).sort()));
      return result;
    } catch (err) {
      return new Map();
    }
  },

  // Populates the COMMON rows of the recipe into the Common Components
  // table, suggested at qtyPerUnit x total quantity across every checked
  // color. A POOL-sourced component that's genuinely multi-color in the
  // Warehouse Pool is routed into its own Per-Process Pool Components
  // table instead (see renderPoolColorSplitGroups); one with just ONE
  // pool color (e.g. "Fitted Rim" is always Black) stays here as a
  // normal row whose BUCKET is that one color -- carried as `poolColor`,
  // with colorGroup left COMMON.
  //
  // That single color is not a per-output-color choice, it is a fixed
  // input -- exactly what process_service._pool_item_is_color_axis
  // already says of it ("a Fitted Rim that is always Black ... is a fixed
  // input, not a per-output-color choice"). The lot consumes it whatever
  // it produces, so nothing about the lot's own colors may gate it.
  //
  // This row used to lock its colorGroup to that color instead, which
  // asserts the opposite -- that the consumption belongs to an OUTPUT
  // color named "Black" -- and save_production's filter then dropped the
  // component outright from every lot not producing a "Black" (i.e.
  // nearly all of them), because a component scoped to a color the lot
  // does not produce would debit a bucket the lot has no claim on. The
  // material was simply never recorded. colorGroup and poolColor are the
  // two different questions _pool_bucket_color exists to separate, and
  // this path was answering the wrong one.
  //
  // A pool item with 2+ live colors is a genuine axis and is untouched --
  // it still goes down the per-color path (renderPoolColorSplitGroups).
  async populateCommonComponentsFromProcess(processId, seq) {
    this.clearComponentsTable();
    if (!processId) return;

    try {
      const [res, poolColorMap] = await Promise.all([
        this._fetchProcessComponents(processId),
        this.getPoolColorAwareItemNames(processId)
      ]);
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      const all = res.success ? (res.data || []) : [];
      const commonComps = all.filter(c => !c.colorGroup || App.Utils.isCommonColorGroup(c.colorGroup));
      const totalQty = this._currentLotTotalQty();

      const poolColorsFor = c => poolColorMap.get((c.itemName || '').trim().toLowerCase()) || [];
      const isMultiColorPoolAware = c => c.sourceType === 'POOL' && poolColorsFor(c).length > 1;
      const colorOverrideComps = this._getCommonItemsWithColorOverride(all);
      const trueCommon = commonComps.filter(c => !isMultiColorPoolAware(c) && !colorOverrideComps.includes(c));
      const poolColorSplit = commonComps.filter(isMultiColorPoolAware);

      trueCommon.forEach(c => {
        const poolColors = poolColorsFor(c);
        const singleColor = c.sourceType === 'POOL' && poolColors.length === 1 ? poolColors[0] : '';
        this.addComponentRow({
          itemName: c.itemName,
          size: c.size,
          // Live from Items Master, not the recipe row's own possibly stale
          // stored value -- see _resolveDisplayNarration.
          narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration),
          sourceType: c.sourceType,
          color: singleColor,
          poolColor: singleColor,
          poolScope: singleColor || undefined,
          qty: totalQty > 0 ? totalQty * c.qtyPerUnit : c.qtyPerUnit,
          qtyPerUnit: c.qtyPerUnit,
          unit: c.unit
        });
      });

      this.renderPoolColorSplitGroups(poolColorSplit, poolColorMap);

      await this.refreshPoolAvailability();
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to load process recipe', true);
    }
  },

  // A Common-tagged (ITEM-sourced) component "collides" with an explicit
  // per-color sibling when its own name matches that sibling's name once
  // the sibling's own color word is stripped -- e.g. "Chain Cover"
  // (Common) and "Chain Cover Green" (colorGroup Green). Pool-sourced
  // items are excluded -- they have their own multi-color handling.
  _getCommonItemsWithColorOverride(components) {
    const overrideKeys = new Set((components || [])
      .filter(c => c.colorGroup && !App.Utils.isCommonColorGroup(c.colorGroup) && c.sourceType !== 'POOL')
      .map(c => this._itemSlotKey(this._stripColorSubstring(c.itemName || '', c.colorGroup), c.size))
    );
    return (components || []).filter(c =>
      (!c.colorGroup || App.Utils.isCommonColorGroup(c.colorGroup)) &&
      c.sourceType !== 'POOL' &&
      overrideKeys.has(this._itemSlotKey(c.itemName, c.size))
    );
  },

  // Which part of `color` a recipe row's Color Sub-Group names, or null if
  // it names none of it. A checked color is often a COMPOSITE of the axes
  // this lot combines ("Blue-White / BCP"), while a recipe's color-specific
  // rows are tagged with ONE axis's own color ("Blue-White", or "BCP").
  // Matching the whole composite string against colorGroup therefore never
  // hit, so checking a composite color added its column to the Per-Color
  // Components table and then populated nothing into it -- the table looked
  // like it emptied itself whenever the colors changed.
  //
  // Both tokens of a composite legitimately apply at once: a lot producing
  // "Blue-White / BCP" consumes the frame-color-specific parts AND the
  // rim-color-specific parts. This mirrors save_production's own server-side
  // rule, which already accepts a component scoped to any single axis token
  // of a breakdown color.
  //
  // Returns the matched token rather than a boolean so the caller can strip
  // THAT token from the item's display name (see _stripColorSubstring)
  // instead of the full composite, which would never be found inside an item
  // name like "Frame---Blue-White".
  _matchedColorToken(colorGroup, color) {
    const cg = String(colorGroup || '').trim();
    if (!cg) return null;
    if (App.Utils.sameText(cg, color)) return String(color || '').trim();
    const segments = String(color || '').split(' / ').map(x => x.trim()).filter(Boolean);
    return segments.find(seg => App.Utils.sameText(seg, cg)) || null;
  },

  _stripColorSubstring(itemName, color) {
    if (!color || !itemName) return itemName;
    const lowerName = itemName.toLowerCase();
    // Only a real COLOR may be broken into its own words. A composite has
    // to be: a row scoped to "Blue-White" is named "Frame Blue" as often as
    // "Frame Blue-White", and the whole composite is never found inside the
    // short form. A SUB-GROUP bucket ('KIT BAG 24"', 'SMALL KIT 20"') is not
    // a color, and its words are ordinary nouns -- splitting one turned the
    // "Poly Bag" filed under it into "Poly", and a second bucket's "Small
    // Poly" into "Poly" as well, so two different bags arrived on the
    // Per-Color Components table under one indistinguishable name. The full
    // bucket name is still stripped, so an item that literally repeats its
    // own group's name is tidied up exactly as a color's is.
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

  _itemSlotKey(name, size) {
    return `${(name || '').trim().toLowerCase()}|${(size || '').trim().toLowerCase()}`;
  },

  // The colour vocabulary Pass 4 (_mergeRowsByColorStrippedName) strips
  // with, built from the Color Master (Stock > Color Master ->
  // App.State.globalColors) rather than from the lot's own checked
  // colours. The lot's own list is NOT enough: a "Chain Cover-ORBIT
  // BLACK-SILENCER" / "Chain Cover-ORBIT WHITE-SILENCER" pair hinges on
  // BLACK and WHITE, and neither is a colour of the lot those two are
  // filed under -- they describe the physical part, which is exactly the
  // naming this pass exists to see through.
  //
  // Two kinds of entry come out, and the distinction is the guard against
  // over-stripping:
  //   - phrases: a master colour whose NAME is more than one token
  //     ("Baby Pink") only ever strips when those tokens appear
  //     CONSECUTIVELY. "Baby" on its own is not a colour and must not eat
  //     the "Baby" out of an unrelated "Baby Seat".
  //   - words: a master colour that is a single token ("Blue", "White")
  //     strips wherever that whole token appears. A compound master entry
  //     like "Blue-White" contributes the phrase [blue, white] AND, via
  //     its own single-token master siblings, the words blue and white.
  //
  // Sorted longest-phrase-first so "Baby Pink" is consumed before "Pink"
  // gets a chance to take half of it. Cached against the globalColors
  // array identity -- this runs once per matrix row per name otherwise.
  _colorVocabCache: null,
  _colorVocabCacheSrc: null,

  _colorMasterVocabulary() {
    const colors = (App.State && App.State.globalColors) || [];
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

  // Removes EVERY Color Master colour from `itemName` and returns what is
  // left -- the part that identifies the physical component rather than
  // its colour variant ("Maharaja-SEAT BLUE-WHITE" and "Maharaja SEAT
  // WHITE" both reduce to "Maharaja SEAT").
  //
  // Deliberately token-wise, NOT the raw indexOf substring search
  // _stripColorSubstring uses. That one is safe only because it is handed
  // the single colour an entry is already tagged with; run the whole
  // Color Master through it and any colour that happens to be a substring
  // of an ordinary word corrupts the name -- "TAN" turns "Petrol Tank"
  // into "Petrol k", "RED" turns "COVERED SEAT" into "COVEED SEAT". Here
  // a colour has to BE a whole token (or a whole consecutive run of them)
  // before it is dropped.
  //
  // Returns the ORIGINAL name unchanged when stripping would leave
  // nothing alphanumeric behind -- an item literally named "BLUE-WHITE"
  // is its own identity, and an empty residue would otherwise collide
  // with every other fully-stripped name.
  _stripAllColorTokens(itemName) {
    const raw = String(itemName || '').trim();
    if (!raw) return raw;
    const { words, phrases } = this._colorMasterVocabulary();
    if (words.size === 0 && phrases.length === 0) return raw;

    // Alternating [token, delimiter, token, ...], same technique as
    // _cellItemTag, so surviving tokens can be rejoined with the
    // separator they originally carried instead of flattening to spaces.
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

    // Surviving tokens rejoin with the separator they originally carried, so
    // "ORBIT-STICKER-Backrest BLUE" reduces to "ORBIT-STICKER-Backrest" and
    // not to a flattened "ORBIT STICKER Backrest". The residue doubles as the
    // merged row's LABEL, so it has to stay readable; matching two residues
    // against each other is _colorStrippedKey's job, and that is where
    // delimiter differences get normalised away.
    let out = '';
    kept.forEach((t, i) => {
      if (i === 0) { out = t.text; return; }
      const sep = kept[i - 1].sep;
      // A point or a slash between two kept words stays: "MEGWHEEL-2.80"
      // rejoined with a space read as "MEGWHEEL-2 80".
      out += /^[-_]$/.test(sep) ? `-${t.text}` : /^[./]$/.test(sep) ? `${sep}${t.text}` : ` ${t.text}`;
    });
    out = out.trim();
    return out || raw;
  },

  // The comparison key for two colour-stripped names. Separators are
  // flattened here and nowhere else: the same physical part is routinely
  // typed "Maharaja-SEAT BLUE-WHITE" under one colour and "Maharaja SEAT
  // WHITE" under another, and those must land on one row even though their
  // residues ("Maharaja-SEAT" / "Maharaja SEAT") differ by a hyphen.
  _colorStrippedKey(residue, size) {
    return this._itemSlotKey(String(residue || '').replace(/[\s\-_]+/g, ' ').trim(), size);
  },

  // Reconstructs which entries belong to the same conceptual Per-Color
  // Components matrix ROW, given only the flat colorGroup-tagged list
  // saved on components_consumed (or a process recipe's own components).
  // Text-matching alone (_stripColorSubstring) cannot always do this: a
  // "Teddy Basket" can legitimately be a literal RED item under the lot's
  // Blue colour group and a literal BLUE item under Red, so stripping
  // finds nothing in common between the two and they never merge --
  // fragmenting one dragged/authored row into several single-colour rows
  // that then sort by WHICH colour they belong to instead of staying in
  // the order they were entered (see LOT-PF2IIS-0002).
  //
  // Four passes, most-confident signal first:
  //
  // PASS 1 -- exact shared name: an item saved under the LITERAL SAME
  // name+size under more than one colour (e.g. one physical two-tone
  // sticker used under both "Blue-White / Black" and "Red-White /
  // Black") is unambiguously one row, position or no position. Pulling
  // these out FIRST also protects the positional pass below from being
  // misled by them -- a shared item is often logged at a different
  // relative spot among its neighbours per colour than its non-shared
  // siblings (e.g. one colour pair's data entry listed the shared
  // sticker before an unrelated Handle Grip, the other pair listed it
  // after -- zipping the whole list by raw index would then merge the
  // sticker with that unrelated Handle Grip; see LOT-PC2IDS-0001).
  //
  // PASS 2 -- position across each colour's own remaining ordered list
  // (everything Pass 1 didn't already claim): partition into one list
  // per colour, then zip the Nth entry of every colour's list together
  // as one row, i.e. treat each colour's own list as a numbered
  // sub-group and align across colours by position -- mirroring how the
  // matrix was actually built (one row, one cell per colour, added left
  // to right). Only trustworthy when every colour's REMAINING list is
  // the same length; a colour that genuinely skips or adds an item
  // throws the alignment off, so that (and the single-colour case, where
  // "position" is meaningless) falls back to the older name-stripping
  // merge instead of risking a wrong pairing.
  //
  // PASS 3 -- pairing up 2-colour shared-row groups (see
  // _pairTwoColorSharedRowGroups): a physical item that's printed once
  // per OUTER colour pair rather than once per lot colour (e.g. a
  // sticker set with a "Red-BLUE" variant for one pair of colours and a
  // "PINK-SeaGreen" variant for another) is, after Pass 1, several
  // separate 2-colour rows -- correct, but not consolidated. Deliberately
  // narrow and opt-in: only 2-colour groups are ever considered, and only
  // merged when doing so is unambiguous (see that method's own comment).
  //
  // PASS 4 -- colour-stripped name match (see
  // _mergeRowsByColorStrippedName): everything above compares LITERAL
  // names, so a model that encodes the colour into the component name
  // ("Maharaja-SEAT BLUE-WHITE" vs "Maharaja SEAT WHITE") still ends up
  // as several rows. This last pass strips every Color Master colour out
  // of the names Passes 1-3 produced and merges rows whose remainder --
  // the physical part -- matches, as long as their colour columns don't
  // overlap. It only ever merges rows further, never re-pairs cells, so
  // it cannot disturb what the earlier passes decided.
  //
  // All rows are then handed back in original first-appearance order, so
  // which pass caught a given row never affects drag order.
  _reconstructPerColorRows(entries) {
    if (!entries || entries.length === 0) return [];

    const indexOf = new Map(entries.map((e, i) => [e, i]));
    const firstIndexOf = cells => Math.min(...cells.map(c => indexOf.get(c)));
    const rowFrom = cells => ({
      firstIndex: firstIndexOf(cells),
      size: cells[0].size,
      narration: cells[0].narration,
      unit: cells.find(c => c.unit)?.unit || '',
      // The ORIGINAL entry objects, not a re-shaped copy -- callers that
      // stash extra fields on their own entries (e.g. populateComponents-
      // ConsumedDirect's __ref back to the raw saved component, needed to
      // materialize a DOM row) get them back unchanged.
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

    // PASS 2 -- zip the i-th entry of every colour into one row. This is a
    // guess from SAVE ORDER, and it is a good one: serializeColorMatrix
    // writes row-major, so for anything this form saved, position and names
    // agree and the zip is exact where name-parsing would be fragile.
    //
    // It was applied unconditionally, though, and that is the defect. Save
    // order is only trustworthy while it holds; once one colour's entries
    // are stored in a different order from the others, the zip pairs every
    // row with the wrong item, names that would expose it are never
    // consulted, and re-saving writes the same wrong pairing back. Silent,
    // and self-perpetuating: on LOT-PKG012-0018 all nine rows showed the
    // wrong Red item, and 20 other lots carry the same shape.
    //
    // So the zip is now checked before it is trusted. The check compares
    // what is left of each cell's item name once EVERY Color Master colour
    // is stripped out (_stripAllColorTokens), not just the row's own
    // colour: an item is deliberately allowed to be paired with a lot
    // colour other than its own (a Red accessory under the Blue column for
    // contrast -- see groupComponentsForSheet), and stripping only the
    // row's colour would read that legitimate pairing as a scramble.
    // Residues agreeing means position and names tell the same story and
    // the zip stands, which is every healthy lot. Residues disagreeing
    // means position is contradicting the names, and the names are the
    // better evidence -- they survived the scramble, the save order did
    // not.
    //
    // Falling back can leave a corrupted lot's rows fragmented (a displaced
    // entry sits on its own row until someone re-files it). That is the
    // right trade: fragmented-but-honest shows the operator exactly which
    // entries are misplaced, where confidently-wrong states that a colour
    // consumed an item it never did.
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

  // Does the positional zip tell the same story the item names do? A row
  // whose cells all reduce to the same colour-stripped residue is one
  // physical component under several colours, which is what a row is. Two
  // different residues in one row means the zip has paired unrelated items,
  // and it can only have done that because the saved order of one colour
  // diverged from the others.
  //
  // _stripAllColorTokens never strips a name down to nothing -- it declines
  // rather than leave an empty residue (the same guard that stops "Petrol
  // Tank" becoming "Petrol k"). So an item named entirely out of colour
  // words compares by its full name, and two such cells in one row are
  // judged different unless they are spelled the same. That is the
  // conservative direction: it sends an already-odd row down the by-name
  // path rather than trusting a zip nothing corroborates.
  _positionalRowsAgreeWithNames(rows) {
    return (rows || []).every(row => {
      const cells = row.cells || [];
      const residues = new Set(cells
        .map(c => this._stripAllColorTokens(c.itemName || '').trim().toLowerCase())
        .filter(Boolean));
      // And one size: a row has one Size box, and saving writes it onto
      // every cell (serializeColorMatrix), so two sizes cannot share a row.
      const sizes = new Set(cells.map(c => String(c.size || '').trim().toLowerCase()));
      return residues.size <= 1 && sizes.size <= 1;
    });
  },

  // PASS 4 -- consolidate rows that are the same physical component named
  // once per colour variant ("Maharaja-SEAT BLUE-WHITE" under two
  // colours, "Maharaja SEAT WHITE" under three) by comparing what is left
  // of each row's item names once every Color Master colour is stripped
  // out (see _stripAllColorTokens).
  //
  // Runs LAST, on whatever Passes 1-3 produced, and only ever merges rows
  // further -- it can neither split a row nor re-pair cells those passes
  // already grouped, so the LOT-PF2IIS-0002 / LOT-PC2IDS-0001 cases they
  // exist for stay exactly as they were. It is what lets a lot whose
  // models encode the colour into the component NAME consolidate at all:
  // Pass 1 only matches LITERAL identical names, and Pass 3 refuses any
  // group that does not span exactly 2 colours, so a 2-colour variant
  // sitting next to a 3-colour one never merges on its own.
  //
  // Two guards, both required:
  //   - the residue must survive as something (an all-colour name keeps
  //     its raw form, see _stripAllColorTokens) and size must match, since
  //     one row carries one Size input;
  //   - the rows' colour sets must be PAIRWISE DISJOINT. Two rows both
  //     claiming the same colour column are two different physical parts
  //     competing for one cell -- merging would silently drop one of the
  //     two quantities, so the whole residue group is left alone instead.
  //
  // Merging is presentational only: each cell keeps its own literal item
  // (rows carry the ORIGINAL entry objects, and serializeColorMatrix reads
  // the item name off each merged cell's own picker), so nothing about
  // what the lot consumes or deducts changes here.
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
        // The residue IS the row's label here -- it is precisely the part
        // every merged name has in common. Without it _rowDisplayName
        // would fall to its case-2 common-token-prefix, which stops at the
        // first delimiter that differs and would label the example above
        // "Maharaja" instead of "Maharaja SEAT".
        label: group.residue,
        cells
      });
    });
    return merged;
  },

  // Pairs up 2-colour exact-shared-item rows (each already proven by
  // Pass 1 above to be ONE literal item across exactly 2 colours) into
  // fewer rows spanning more colours, when it's unambiguous to do so --
  // e.g. a sticker set's "Red-BLUE" variant (colours A+B) and its
  // "PINK-SeaGreen" variant (colours C+D) are really the same four
  // physical items, printed once per outer colour pair rather than once
  // per lot colour.
  //
  // Only merges when: every 2-colour group's own colour-set is disjoint
  // from every other's (a colour claimed by more than one group makes it
  // ambiguous which group a shared column belongs to), AND every group
  // carries the exact same number of rows (so "position N of every
  // group" is well-defined). Rows are then zipped by that position --
  // the SAME "trust position when the shape matches" the primary pass
  // (Pass 2) already relies on, just applied one level up to whole rows
  // instead of raw entries. Deliberately narrow: groups covering 3+
  // colours are left untouched (not this pattern), and ANY failed check
  // backs out to leaving every group's rows separate rather than risking
  // a wrong pairing -- this is strictly an opt-in consolidation, never a
  // requirement for correctness (see _reconstructPerColorRows Pass 1).
  //
  // Takes/returns arrays of cell-arrays (not yet wrapped into rows) so
  // the caller can apply its own row-building (with its own firstIndex
  // etc.) uniformly to whatever comes back, merged or not.
  _pairTwoColorSharedRowGroups(sharedRowCellGroups) {
    const byColorPair = new Map();
    const untouched = [];
    (sharedRowCellGroups || []).forEach(cells => {
      const colorsInRow = Array.from(new Set(cells.map(c => c.colorKey)));
      if (colorsInRow.length !== 2) { untouched.push(cells); return; }
      const key = colorsInRow.slice().sort().join(' ');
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
    // Position is a guess here exactly as in Pass 2, and is checked the same
    // way before it is trusted. Each pair's rows come in the order its recipe
    // rows list them, and two pairs need not list them alike: LOT-PKG009-0013
    // has RED-BLUE as Backrest, Chain Cover, Rim Paper and PINK-PURPLE as
    // Chain Cover, Backrest, Rim Paper. The zip put each Backrest beside the
    // other pair's Chain Cover under one Size box, and saving gave each the
    // other's size (LOT-PKG004-0008, corrected by hand on 2026-11-24). Left
    // apart, Pass 4 joins the rows whose names agree.
    if (!this._positionalRowsAgreeWithNames(merged.map(cells => ({ cells })))) {
      return [...untouched, ...pairGroups.flatMap(g => g.rows)];
    }
    return [...untouched, ...merged];
  },

  // The pre-position-alignment fallback: groups entries whose item name
  // (with THIS entry's own colour word stripped out, unless the raw name
  // is already shared verbatim across more than one colour -- see
  // _sharedItemSlotKeys' reasoning, reimplemented here against `entries`
  // rather than raw components) lands on the same name+size+narration.
  // Used whenever _reconstructPerColorRows can't trust position (uneven
  // per-colour counts, or only one colour in play).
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
      // Item name + size only. Narration is a DERIVED projection of Items
      // Master, not something an operator types per row, so it cannot
      // identify anything -- and using it as identity actively broke this:
      // serializeColorMatrix writes ONE narration per row across all its
      // colour cells, so a cell that had been misfiled inherited the host
      // row's narration and then could never be grouped back with its own
      // siblings. Two components of the same item+size differing only in
      // narration are the same component; the server has always agreed
      // (_consolidate_duplicate_components keys on item+size+colour and
      // has never looked at narration).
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

  // A reconstructed row's own best-effort generic label (see
  // _reconstructPerColorRows). Three shapes, most specific first:
  //
  // 1. EVERY cell is the literal same item (a genuinely shared item, e.g.
  //    a fixed two-tone sticker printed once and used under several
  //    colour groups, "CURVY-STICKER-Side Flap---Red-BLUE") -- the RAW
  //    name, unstripped. Stripping the FIRST cell's own colour word out
  //    of a shared name is actively harmful here: "Blue" legitimately
  //    appears inside "Red-BLUE" as part of the item's own fixed
  //    two-tone description, not as this row's colour tag, so stripping
  //    it would mislabel the row AND make _cellItemTag think "Blue" is
  //    the one thing left to disambiguate on EVERY cell, including ones
  //    that were never tagged Blue at all.
  //
  // 2. More than one distinct literal name, but fewer distinct names than
  //    cells (a _pairTwoColorSharedRowGroups merge of two or more
  //    exact-shared-name clusters, e.g. a "Red-BLUE" print variant AND a
  //    "PINK-SeaGreen" print variant of the same physical sticker) --
  //    stripping any ONE cluster's own colour word would randomly eat
  //    into another cluster's own tag the same way as case 1, so instead
  //    take the longest run of tokens every distinct name starts with,
  //    which is exactly the part before the print variants start to
  //    differ ("CURVY-STICKER-Side Flap" out of both example names).
  //
  // 3. One distinct literal name per cell (a genuinely different item per
  //    colour, e.g. Teddy Basket) -- best-effort strip the first cell's
  //    own colour word out of its name, same as before.
  _rowDisplayName(row) {
    // 0. A Pass 4 merge already computed the exact shared part of every
    //    name it merged (the colour-stripped residue) -- that is a better
    //    label than any of the three guesses below, all of which assume
    //    the row's names differ only by their own colour tag.
    if (row.label) return row.label;
    const primary = row.cells[0];
    const distinctNames = Array.from(new Set(row.cells.map(c => (c.itemName || '').trim().toLowerCase())));
    if (distinctNames.length === 1) return (primary.itemName || '').trim();
    if (distinctNames.length < row.cells.length) {
      return this._longestCommonTokenPrefix(row.cells.map(c => c.itemName)) || (primary.itemName || '').trim();
    }
    return this._stripRowOwnColorSubstring(primary.itemName || '', row.cells.map(c => c.colorKey));
  },

  // Strips whichever colour word actually appears in `itemName`, tried in
  // this row's own cell order (primary's own axis colour first, same as
  // before -- the common case where an item's colour word matches the lot
  // colour it's filed under). Falls through to the row's OTHER cells'
  // colours because a physical item can be deliberately paired with a lot
  // colour other than its own (e.g. a Red-coloured accessory used under
  // the lot's Blue column for contrast, see LOT-PF2IIS-0002 in
  // groupComponentsForSheet) -- stripping only primary.colorKey then finds
  // nothing, and the raw name (still carrying its own colour word) leaks
  // through as the row label instead of being cleaned up like every other
  // colour's _cellItemTag already is.
  _stripRowOwnColorSubstring(itemName, colorKeys) {
    for (const color of colorKeys) {
      const stripped = this._stripColorSubstring(itemName, color);
      if (stripped !== itemName) return stripped;
    }
    return itemName;
  },

  // The longest leading run of tokens (delimiters included, so "CURVY",
  // "-", "STICKER" rejoins as "CURVY-STICKER") every one of `names`
  // starts with, stopping at the first token where they diverge. Used by
  // _rowDisplayName case 2 above to label a row merged from more than one
  // exact-shared-name cluster without guessing at what's shared past the
  // point the names actually start to differ.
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

  // The short "(Pink)"-style label rendered under a per-colour cell's Qty
  // on the Sheet and its print/PDF export -- so a merged row's own
  // generic label (necessarily a best-effort guess; see
  // _reconstructPerColorRows) never has to be trusted blindly. Shows
  // whatever token(s) survive in the cell's own literal item name after
  // removing every word it shares with the row's label, so the operator
  // can always see exactly which physical item a colour's quantity came
  // from. Empty when the cell's name IS the row's label with nothing left
  // to disambiguate (e.g. a shared/pool item using the literal same name
  // in every colour).
  _cellItemTag(rowLabel, cellItemName) {
    const labelTokens = new Set(
      String(rowLabel || '').split(/[^a-z0-9]+/i).map(t => t.trim().toLowerCase()).filter(Boolean)
    );

    // Split into alternating [token, delimiter, token, delimiter, ...],
    // keeping each ORIGINAL delimiter rather than tokenizing straight to
    // a flat word list -- a two-tone colour like "Red-Blue" must stay
    // "Red-Blue" in the tag, not flatten to "Red Blue" and read as two
    // unrelated leftover words. Consecutive surviving tokens rejoin with
    // their own single hyphen/underscore; a wider field separator
    // ("---") or a dropped token in between starts a new, space-joined
    // segment instead.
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

  // Detects components that are genuinely ONE shared physical item
  // referenced under more than one colorGroup (e.g. a sticker sheet
  // printed with two colors, consumed by both those colors' recipes) --
  // as opposed to the "same generic component, different literal item per
  // color" case _stripColorSubstring/_matchedColorToken exist for (e.g.
  // "Frame---Red" / "Frame---Blue"). Stripping THIS color's token out of
  // an already-shared item's name is actively harmful: if the color word
  // happens to appear inside the item's own name (e.g. "Backrest Sticker
  // Pink/SeaGreen" under colorGroup "SeaGreen"), stripping leaves a
  // mangled leftover ("...Pink") that no longer matches the OTHER
  // colorGroup's row -- which, having found nothing of ITS OWN color to
  // strip, kept the full raw name -- producing two rows for what is
  // really one item. Shared items are instead matched on their raw,
  // unstripped name, which is already identical across every colorGroup
  // that references them.
  _sharedItemSlotKeys(components) {
    const groupsByKey = new Map();
    (components || []).forEach(c => {
      if (!c.colorGroup || App.Utils.isCommonColorGroup(c.colorGroup) || c.sourceType === 'POOL') return;
      const key = this._itemSlotKey(c.itemName, c.size);
      if (!groupsByKey.has(key)) groupsByKey.set(key, new Set());
      groupsByKey.get(key).add(String(c.colorGroup).trim().toLowerCase());
    });
    const shared = new Set();
    groupsByKey.forEach((groups, key) => { if (groups.size > 1) shared.add(key); });
    return shared;
  },

  // Renders one small table per distinct "color signature" among
  // pool-color-aware components -- items that come from the same
  // upstream process/output item and carry the exact same set of pool
  // colors share one table (e.g. Painted Frame's 11 colors); an item
  // with a different color set gets its own table instead of forcing
  // every item onto one shared, mostly-blank column set. Only the
  // colors actually CHECKED right now in the checklist are rendered as
  // columns -- addMatrixColorColumn/syncPoolColorGroupColumns keep
  // these columns live as the operator checks/unchecks colors.
  renderPoolColorSplitGroups(poolColorSplit, poolColorMap) {
    this._renderPoolColorGroups(poolColorSplit, poolColorMap, 'create');
  },

  // The shared body of both Per-Process Pool Components render paths. They
  // were two copies of the same thirty lines, differing only in `mode` and
  // in what each called its row objects -- and each carried half the
  // reasoning (the Create path documented the grouping rule, the Edit path
  // the checked-only column rule), so a fix landing in one and not the
  // other was a standing hazard.
  //
  // `rows` are objects carrying at least { itemName, size, sourceType }:
  // recipe components in 'create' mode, or the saved-lot accumulator
  // entries (which additionally carry colorsQty/colorsQtyPerUnit) in
  // 'edit'. `mode` is read only by _buildPoolColorGroupTable /
  // _poolGroupCellValue, to decide whether a cell shows this lot's own
  // recorded quantity or a recipe-scaled suggestion.
  _renderPoolColorGroups(rows, poolColorMap, mode) {
    const wrapper = document.getElementById('productionPoolColorGroupsWrapper');
    const container = document.getElementById('productionPoolColorGroupsContainer');
    if (!container) return;

    container.querySelectorAll('tr').forEach(row => this.destroyComponentItemSelect2(row));
    container.innerHTML = '';
    this._poolColorGroupDefs = [];
    this._ensureManualQtyTracking();

    if (!rows || rows.length === 0) {
      if (wrapper) wrapper.style.display = 'none';
      return;
    }
    if (wrapper) wrapper.style.display = '';

    // One table per distinct "color signature": items coming from the same
    // upstream process/output item and carrying the exact same set of pool
    // colors share a table (e.g. Painted Frame's 11 colors); an item with a
    // different color set gets its own, rather than forcing every item onto
    // one shared, mostly-blank column set.
    const groups = new Map();
    rows.forEach(row => {
      const colors = poolColorMap.get((row.itemName || '').trim().toLowerCase()) || [];
      const signature = colors.slice().sort((a, b) => a.localeCompare(b)).join('|').toLowerCase();
      if (!groups.has(signature)) groups.set(signature, { colors, groupRows: [] });
      groups.get(signature).groupRows.push(row);
    });

    let groupIdx = 0;
    groups.forEach(({ colors: poolColors, groupRows }) => {
      groupIdx++;
      const tableId = `productionPoolColorGroup_${groupIdx}`;
      const axisKey = this._axisKeyForPoolItemNames(groupRows.map(r => r.itemName));
      const colors = this._withSectionColors(poolColors, axisKey);
      this._poolColorGroupDefs.push({ tableId, colors, rows: groupRows, mode, axisKey });
      // Strictly checked-only in BOTH modes: on the Edit path this is what
      // stops a previously-saved-but-now-unchecked color from keeping its
      // column on reopen.
      const visibleColors = this._checkedPoolGroupColors(colors, axisKey);
      container.insertAdjacentHTML('beforeend', this._buildPoolColorGroupTable(tableId, colors, visibleColors, groupRows, mode, axisKey));
      document.querySelectorAll(`#${tableId} tbody tr`).forEach(row => this.initComponentItemSelect2(row));
      // Fresh <tbody> element on every render (the container is emptied
      // above), so this gets its own Sortable instance rather than reusing
      // one -- see _initRowSorting.
      this._initRowSorting(document.querySelector(`#${tableId} tbody`));
    });
    // Freshly built markup -- fit its columns and give it resize handles.
    this._layoutPoolTables();
  },

  // Is this checklist group backed by real Warehouse Pool item(s), so a
  // Per-Process Pool Components table can be scoped to it? 'merged' counts
  // alongside 'pool': Process Color Links pair a pool axis with another
  // axis into ONE 'merged' axis whose label is its constituents' labels
  // joined by ', ' (see process_service._merge_linked_axes), and a pool
  // axis's own label is already its item names -- so the pool item names
  // are still in there to match on. getPoolColorAwareItemNames has always
  // read 'merged' this way; the two readers below had not, so a merged
  // pool axis resolved to NO axis key at all and every pool table it fed
  // fell back to the unscoped `_axisScopedCheckedColorQtys('')` -- which
  // returns EVERY checked color in the lot. On a process pairing a merged
  // pool axis with a second axis, that other axis's colors then decided
  // which columns this table showed and what quantity landed in them.
  _isPoolBackedGroupSource(source) {
    return source === 'pool' || source === 'merged';
  },

  _axisKeyForPoolItemNames(itemNames) {
    const namesLower = (itemNames || []).map(n => String(n || '').trim().toLowerCase()).filter(Boolean);
    if (namesLower.length === 0) return '';
    const opt = (this._customColorGroupOptions || []).find(o => this._isPoolBackedGroupSource(o.source) &&
      o.label.split(',').map(s => s.trim().toLowerCase()).some(l => namesLower.includes(l)));
    return opt ? opt.key : '';
  },

  // The colours a pool table can show: the pool's own, and any other its
  // checklist section lists that no column stands for -- a colour a saved
  // lot counted there, which the pool now stores under a fuller name. One
  // the pool holds a part of ("Blue-White / BCP" over plain "Blue-White")
  // has that column already.
  _withSectionColors(colors, axisKey) {
    if (!axisKey) return colors;
    const known = new Set(colors.map(c => c.trim().toLowerCase()));
    const added = [];
    $$('#productionColorChecklist .production-color-row')
      .filter(r => r.dataset.group === axisKey)
      .forEach(r => {
        const name = r.dataset.color.trim().toLowerCase();
        if (known.has(name) || name.split(' / ').some(part => known.has(part.trim()))) return;
        known.add(name);
        added.push(r.dataset.color);
      });
    return added.length === 0 ? colors : [...colors, ...added].sort((a, b) => a.localeCompare(b));
  },

  _axisScopedCheckedColorQtys(axisKey) {
    const all = this.getCheckedColorQtys();
    return axisKey ? all.filter(cc => cc.axisKey === axisKey) : all;
  },

  _checkedColorTokensLower(axisKey) {
    const tokens = new Set();
    this._axisScopedCheckedColorQtys(axisKey).filter(cc => cc.qty > 0).forEach(cc => {
      (cc.color || '').split(' / ').forEach(t => {
        const trimmed = t.trim().toLowerCase();
        if (trimmed) tokens.add(trimmed);
      });
    });
    return tokens;
  },

  // Every checked color of this axis, verbatim and lowercased -- the
  // "exact" half of the exact-wins-then-tokens rule below.
  _exactCheckedColorsLower(axisKey) {
    return new Set(this._axisScopedCheckedColorQtys(axisKey)
      .filter(cc => cc.qty > 0)
      .map(cc => String(cc.color || '').trim().toLowerCase()));
  },

  // Which of this table's own colors are live right now. Exact wins when
  // it matches anything at all; tokens are the fallback.
  //
  // A pool item's colors are whatever its upstream process credited, and
  // under composite crediting those are themselves composites ("Blue-White
  // / BCP"), identical to the checked color. Token matching must not be
  // used then: it would light up a legacy plain "Blue-White" column
  // instead of the real "Blue-White / BCP" one, and the qty would be saved
  // against a color the lot never produced -- a phantom negative bucket on
  // the plain name. Token matching is still right for the ORIGINAL shape,
  // where a pool item carries plain colors and the OUTPUT color is a
  // composite built by pairing two such axes ("Blue-White" from the frame
  // table, "BCP" from the rim table).
  //
  // Same rule, same order, as _checkedQtyForPoolColor's own choice of which
  // checked quantities feed a cell -- a column that is visible under one
  // rule and filled under another is exactly the drift these two must not
  // have, which is why the decision now lives in only these two places.
  _checkedPoolGroupColors(colors, axisKey) {
    const exact = this._exactCheckedColorsLower(axisKey);
    const matchedExactly = colors.filter(c => exact.has(String(c).trim().toLowerCase()));
    if (matchedExactly.length > 0) return matchedExactly;
    const tokensLower = this._checkedColorTokensLower(axisKey);
    return colors.filter(c => tokensLower.has(c.toLowerCase()));
  },

  // "How much of this pool color is this lot producing?" -- the quantity
  // half of the same exact-wins-then-tokens rule. Shared by the two places
  // that need the number: a cell's value at render/column-insert time
  // (_poolGroupCellValue) and its live recompute as the checklist changes
  // (refreshPoolColorGroupCells), which each carried their own copy of it.
  _checkedQtyForPoolColor(colorLower, checked) {
    const exactTotal = checked.reduce(
      (sum, cc) => (String(cc.color || '').trim().toLowerCase() === colorLower ? sum + cc.qty : sum), 0);
    if (exactTotal > 0) return exactTotal;
    return checked.reduce((sum, cc) => {
      const tokens = (cc.color || '').split(' / ').map(t => t.trim().toLowerCase()).filter(Boolean);
      return tokens.includes(colorLower) ? sum + cc.qty : sum;
    }, 0);
  },

  // The qty-per-unit basis to stamp on one Per-Process Pool Components
  // CELL (both the initial render in _buildPoolColorGroupTable and a
  // later-inserted column in syncPoolColorGroupColumns) so
  // refreshPoolColorGroupCells can keep recomputing that one cell as the
  // checklist's Qty changes. Edit mode rows (see
  // populateComponentsConsumedDirect) carry a PER-COLOR ratio in
  // colorsQtyPerUnit -- this item may have been consumed at a genuinely
  // different rate for one color than another (rounding, wastage, partial
  // batches), and using this color's own derived ratio (rather than
  // whichever color's ratio happened to populate the row's shared
  // `qtyPerUnit` first) keeps a later edit to THIS color's qty scaling
  // correctly instead of borrowing a different color's rate. Falls back to
  // the row's own shared `qtyPerUnit` (a create-mode row's recipe ratio, or
  // an edit-mode row's recipe-seeded default for a color this lot never
  // previously recorded any qty for at all -- see the "seed a table for
  // EVERY pool-color-aware recipe item" block) when no color-specific
  // ratio exists yet.
  _poolCellQtyPerUnit(row, color) {
    if (!row) return undefined;
    const perColor = row.colorsQtyPerUnit ? row.colorsQtyPerUnit[String(color || '').toLowerCase()] : undefined;
    // null: this colour HAS a saved figure but no rate it could be rescaled
    // by (see populateComponentsConsumedDirect) -- so no rate at all, and the
    // saved figure stays as it is. Borrowing the row's rate here would
    // rescale it by another colour's.
    if (perColor === null) return undefined;
    return perColor !== undefined ? perColor : row.qtyPerUnit;
  },

  // A saved cell drawn from another pool row than its column names
  // ("B/T GREEN" frames taken from "B/T GREEN / Black") says so, and
  // serializePoolColorGroups sends that row back.
  _poolCellDrawnFromAttr(row, color) {
    const from = row && row.colorsPool ? row.colorsPool[String(color || '').toLowerCase()] : '';
    return from ? ` data-pool-color="${escapeHtml(from)}" title="Taken from ${escapeHtml(from)} in the Warehouse Pool"` : '';
  },

  _poolGroupCellValue(mode, row, color, axisKey) {
    if (mode === 'edit') {
      return row.colorsQty ? row.colorsQty[color.toLowerCase()] : undefined;
    }
    const total = this._checkedQtyForPoolColor(
      String(color || '').trim().toLowerCase(), this._axisScopedCheckedColorQtys(axisKey));
    return total > 0 ? total * row.qtyPerUnit : undefined;
  },

  _buildPoolColorGroupTable(tableId, colors, visibleColors, rows, mode, axisKey) {
    const headHtml = visibleColors.map(col => `<th scope="col" class="text-end" data-color="${escapeHtml(col)}">${escapeHtml(col)}</th>`).join('');
    const rowsHtml = rows.map((r, rowIdx) => {
      const rowId = this._nextRowId('prod_pool_group_row_');
      const preSelectedOption = this._buildItemPreselectOption(r.itemName, r.size || '', r.sourceType);
      const cellsHtml = visibleColors.map(col => {
        const qty = this._poolGroupCellValue(mode, r, col, axisKey);
        const display = (qty !== undefined && qty !== null) ? this.formatQty(qty) : '';
        const cellQtyPerUnit = this._poolCellQtyPerUnit(r, col);
        const qtyPerUnitAttr = (cellQtyPerUnit !== undefined) ? ` data-qty-per-unit="${cellQtyPerUnit}"` : '';
        return `<td><input type="number" class="form-control text-end matrix-qty pool-group-qty" data-color="${escapeHtml(col)}"${this._poolCellDrawnFromAttr(r, col)}${qtyPerUnitAttr} min="0" step="any" value="${display}"></td>`;
      }).join('');
      const unitAttr = r.unit ? ` data-unit="${escapeHtml(r.unit)}"` : '';
      return `
        <tr id="${rowId}" data-row-idx="${rowIdx}"${unitAttr}>
          ${this._dragCellHtml()}
          <td>
            <select class="form-select prod-comp-item-select" required>
              <option value=""></option>
              ${preSelectedOption}
            </select>
          </td>
          <td><input type="text" class="form-control prod-comp-size" value="${escapeHtml(r.size || '')}" placeholder="-" readonly></td>
          <!-- Editable, like the Narration on every other component table in
               this form. It was read-only on the grounds that a Warehouse
               Pool output item has no Items Master entry to derive a
               narration from -- but that is precisely why it needs to be
               typed here: nothing else can supply one, so the field could
               only ever show whatever the Process recipe happened to store
               and the operator had no way to describe a pool component on
               this lot. serializePoolColorGroups already reads this input,
               so what is typed is saved; and _with_master_narration only
               overwrites a component whose name+size Items Master actually
               knows, which by definition is not a pool output item -- so an
               edit here survives the save rather than being stamped over. -->
          <td><input type="text" class="form-control prod-comp-narration" value="${escapeHtml(r.narration || '')}" placeholder="-" title="Describe this pool component for the printed sheet — pre-filled from the Process recipe"></td>
          <td>
            <select class="form-select prod-comp-source" disabled>
              <option value="POOL" selected>Pool (Warehouse)</option>
            </select>
          </td>
          ${cellsHtml}
          <td class="text-center"><button type="button" class="btn btn-outline-danger btn-sm" onclick="App.Production.removePoolColorGroupRow('${rowId}')">✕</button></td>
        </tr>`;
    }).join('');

    const minWidthPx = this.PROD_COLOR_TABLE_FIXED_RESERVE_PX + visibleColors.length * this.PROD_COLOR_TABLE_COLOR_COL_PX;
    const hidden = visibleColors.length === 0;

    return `
      <div class="mb-3" id="${tableId}_wrapper"${hidden ? ' style="display:none;"' : ''}>
        <div class="table-responsive">
          <table class="table table-bordered bg-white shadow-sm mb-0 prod-color-table" id="${tableId}" data-axis-key="${escapeHtml(axisKey || '')}" data-width-scope="pool:${escapeHtml(axisKey || tableId)}" style="min-width: ${minWidthPx}px;">
            <thead class="table-light">
              <tr>
                <!-- Reorder grip column -- FIRST, and mirrored by
                     _dragCellHtml() in every body row above, because
                     syncPoolColorGroupColumns addresses this table's color
                     cells by their position among these header children. -->
                <th scope="col"><span class="visually-hidden">Reorder rows</span></th>
                <th>Item / Pool Name</th>
                <th>Size</th>
                <th>Narration</th>
                <th>Source</th>
                ${headHtml}
                <th class="text-center">✕</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>`;
  },

  syncPoolColorGroupColumns() {
    (this._poolColorGroupDefs || []).forEach(def => {
      const table = document.getElementById(def.tableId);
      if (!table) return;
      const headerRow = table.querySelector('thead tr');
      if (!headerRow) return;

      // Must use the SAME exact-wins-then-tokens rule the first render used
      // (_checkedPoolGroupColors), not raw token matching. Token matching
      // alone is wrong whenever this pool item's own colors are already
      // composites ("Blue-White / BCP") -- the checked color IS the column
      // name, but splitting it yields {"blue-white", "bcp"}, neither of
      // which equals the full column string, so every real composite
      // column was dropped here and only a legacy plain column that
      // happened to equal one token survived. Since this resync runs after
      // every checkbox toggle, it overwrote the correct initial render.
      const wantLower = new Set(
        this._checkedPoolGroupColors(def.colors, def.axisKey).map(c => c.toLowerCase()));

      Array.from(headerRow.querySelectorAll('th[data-color]')).forEach(th => {
        if (wantLower.has(th.dataset.color.toLowerCase())) return;
        const idx = Array.from(headerRow.children).indexOf(th);
        th.remove();
        table.querySelectorAll('tbody tr').forEach(tr => {
          const td = tr.children[idx];
          if (td) td.remove();
        });
      });

      def.colors.forEach(matchColor => {
        const colorLower = matchColor.toLowerCase();
        if (!wantLower.has(colorLower)) return;
        if (Array.from(headerRow.querySelectorAll('th[data-color]')).some(th => th.dataset.color.toLowerCase() === colorLower)) return;

        const fullIdx = def.colors.indexOf(matchColor);
        const colorThs = Array.from(headerRow.querySelectorAll('th[data-color]'));
        let insertBeforeEl = colorThs.find(th => def.colors.indexOf(th.dataset.color) > fullIdx) || null;
        if (!insertBeforeEl) insertBeforeEl = headerRow.lastElementChild;

        const insertIdx = Array.from(headerRow.children).indexOf(insertBeforeEl);

        const th = document.createElement('th');
        th.scope = 'col';
        th.className = 'text-end';
        th.dataset.color = matchColor;
        th.textContent = matchColor;
        headerRow.insertBefore(th, insertBeforeEl);

        table.querySelectorAll('tbody tr').forEach(tr => {
          const rowObj = def.rows[Number(tr.dataset.rowIdx)];
          const qty = rowObj ? this._poolGroupCellValue(def.mode, rowObj, matchColor, def.axisKey) : undefined;
          const display = (qty !== undefined && qty !== null) ? this.formatQty(qty) : '';
          // Stamped for BOTH modes (see _poolCellQtyPerUnit) -- an edit-mode
          // row's own per-color ratio (or its recipe-seeded fallback) lets
          // refreshPoolColorGroupCells keep recomputing this newly-added
          // column as the checklist's Qty changes, same as every column
          // already visible when the table first rendered. Previously gated
          // to 'create' only, which left a color newly checked mid-edit
          // permanently stuck blank no matter what qty the operator typed
          // into the checklist.
          const cellQtyPerUnit = rowObj ? this._poolCellQtyPerUnit(rowObj, matchColor) : undefined;
          const qtyPerUnitAttr = (cellQtyPerUnit !== undefined) ? ` data-qty-per-unit="${cellQtyPerUnit}"` : '';
          const td = document.createElement('td');
          td.innerHTML = `<input type="number" class="form-control text-end matrix-qty pool-group-qty" data-color="${escapeHtml(matchColor)}"${this._poolCellDrawnFromAttr(rowObj, matchColor)}${qtyPerUnitAttr} min="0" step="any" value="${display}">`;
          tr.insertBefore(td, tr.children[insertIdx] || null);
        });
      });

      this._syncPoolGroupTableMinWidth(table);
      // Columns just changed under it -- refit, and re-hang the handles.
      this._applyColorTableLayout(table);
    });
  },

  _syncPoolGroupTableMinWidth(table) {
    const colorCount = table.querySelectorAll('thead th[data-color]').length;
    table.style.minWidth = (this.PROD_COLOR_TABLE_FIXED_RESERVE_PX + colorCount * this.PROD_COLOR_TABLE_COLOR_COL_PX) + 'px';
    const wrapper = document.getElementById(table.id + '_wrapper');
    if (wrapper) wrapper.style.display = colorCount === 0 ? 'none' : '';
  },

  removePoolColorGroupRow(rowId) {
    const row = document.getElementById(rowId);
    if (!row) return;
    const table = row.closest('table');
    this.destroyComponentItemSelect2(row);
    row.remove();
    if (table && !table.querySelector('tbody tr')) {
      table.closest('.mb-3')?.remove();
    }
  },

  refreshCommonSuggestedQty() {
    this._applyQtyPerUnit('#productionComponentsBody tr', this._currentLotTotalQty());
    this._updateColorCombinationPreview();
  },

  _applyQtyPerUnit(rowSelector, multiplier) {
    document.querySelectorAll(rowSelector).forEach(row => {
      const qtyPerUnit = row.dataset.qtyPerUnit;
      if (qtyPerUnit === undefined || qtyPerUnit === '') return;
      const qtyInput = row.querySelector('.prod-comp-qty');
      if (qtyInput && !this._isManualQty(qtyInput)) qtyInput.value = this.formatQty(multiplier * toNumber(qtyPerUnit));
    });
  },

  // ── Hand-typed component quantities ───────────────────────────────────
  // Every component quantity in this form starts out derived -- the recipe's
  // qty-per-unit times the lot's quantity -- and is re-derived whenever the
  // checklist changes: _applyQtyPerUnit for Common rows, onColorQtyChanged
  // for Per-Color cells, refreshPoolColorGroupCells for Pool cells. A figure
  // the operator TYPES is not derived; it is what was actually used. The next
  // checklist edit used to put the recipe figure straight back over it,
  // silently. A typed quantity is now marked and left alone by every one of
  // those paths -- the rule the checklist's own secondary rows already follow
  // (autoSynced), and the one the phone's Log Lot form keeps for a typed
  // line. Emptying the box hands it back to the recipe.
  _ensureManualQtyTracking() {
    [
      ['productionComponentsBody', '.prod-comp-qty'],
      ['productionColorMatrixBody', '.matrix-qty'],
      ['productionPoolColorGroupsContainer', '.pool-group-qty'],
    ].forEach(([hostId, selector]) => {
      const host = document.getElementById(hostId);
      if (!host || host.dataset.manualQtyBound === 'true') return;
      host.dataset.manualQtyBound = 'true';
      host.addEventListener('input', e => {
        if (e.target?.matches?.(selector)) this._markManualQty(e.target);
      });
      // Emptied and left: the recipe figure comes back straight away rather
      // than on some later, unrelated edit -- a blank Common row would
      // otherwise block the save as a required field in the meantime.
      host.addEventListener('change', e => {
        if (e.target?.matches?.(selector) && String(e.target.value).trim() === '') {
          this._refillDerivedQty(e.target);
        }
      });
    });
  },

  _markManualQty(input) {
    if (String(input.value).trim() === '') {
      delete input.dataset.manualQty;
      input.classList.remove('prod-qty-manual');
      input.removeAttribute('title');
      return;
    }
    input.dataset.manualQty = 'true';
    input.classList.add('prod-qty-manual');
    input.title = 'Typed by hand — kept as entered when the lot\'s colours or quantities change. Empty it to go back to the recipe quantity.';
  },

  _isManualQty(input) {
    return !!input && input.dataset.manualQty === 'true';
  },

  // Puts the recipe-derived figure back into one emptied quantity box, by the
  // same path that keeps that kind of box up to date.
  _refillDerivedQty(input) {
    if (input.classList.contains('pool-group-qty')) {
      this.refreshPoolColorGroupCells(input.closest('table')?.dataset.axisKey || '');
      return;
    }
    if (input.classList.contains('prod-comp-qty')) {
      this._applyQtyPerUnit('#productionComponentsBody tr', this._currentComponentQtyMultiplier());
      return;
    }
    const cell = input.closest('td');
    const row = cell?.parentElement;
    const qtyPerUnit = input.dataset.qtyPerUnit;
    if (!row || qtyPerUnit === undefined || qtyPerUnit === '') return;
    const color = document.getElementById('productionColorMatrixHeaderRow')
      ?.children[Array.from(row.children).indexOf(cell)]?.dataset.color;
    if (!color) return;
    input.value = this.formatQty(this._totalQtyForColorName(color) * toNumber(qtyPerUnit));
  },

  // Live preview of this lot's own combined output identity, mirroring the
  // same unambiguous-pairing rule the backend's Warehouse Pool crediting
  // uses to decide the actual saved/credited bucket color -- shown here so
  // the operator sees "Blue-White / Black / BCP" while still filling in
  // the form, not just after saving. A redundant axis (one naming a
  // partner for every primary, e.g. Mudguard "Red" against Frame
  // "Red-White") is excluded from the combination the same way the
  // backend excludes it (see _mirrorAxisKeys). Any number of independent
  // axes combine as long as each contributes exactly one checked color; if
  // some axis has 2+
  // (no way to tell which pairs with which), this shows each axis's own
  // colors instead of guessing at one combined string.
  _updateColorCombinationPreview() {
    const el = document.getElementById('productionColorCombinationPreview');
    if (!el) return;

    const checked = this.getCheckedColorQtys().filter(c => c.qty > 0 && c.color);
    const primaryEntries = checked.filter(c => c.countsTowardTotal !== false);
    const otherEntries = checked.filter(c => c.countsTowardTotal === false);

    if (primaryEntries.length === 0) {
      el.style.display = 'none';
      el.innerText = '';
      return;
    }

    const primaryColors = primaryEntries.map(e => e.color);
    // An entry that exactly equals one segment of a COMPOSITE primary is
    // an inherited-segment collision, not a mirror -- it belongs to a
    // different axis that merely shares the name. Otherwise an entry is
    // folded only when its whole AXIS restates the primary, as Pass 1
    // reads it: one "Black" rim among six frame colours used to drop out
    // here because it name-matched a "Red-Black" frame, while the pool
    // credited every colour "/ Black".
    const inheritedSegments = new Set();
    primaryColors.forEach(pc => {
      const segs = String(pc || '').split(' / ').map(s => s.trim()).filter(Boolean);
      if (segs.length < 2) return;
      segs.forEach(s => inheritedSegments.add(s.toLowerCase()));
    });
    const mirrorAxes = this._mirrorAxisKeys(primaryColors, otherEntries);
    const independent = otherEntries.filter(e => {
      if (inheritedSegments.has(String(e.color || '').trim().toLowerCase())) return true;
      return !mirrorAxes.has(String(e.axisKey || '').trim().toLowerCase());
    });

    const axisCounts = new Map();
    independent.forEach(e => {
      const key = String(e.axisKey || '').trim().toLowerCase() || '__no_axis_key__';
      axisCounts.set(key, (axisCounts.get(key) || 0) + 1);
    });
    const ambiguous = Array.from(axisCounts.values()).some(c => c > 1);

    el.style.display = '';
    if (ambiguous) {
      el.innerText = `Now producing: ${primaryColors.join(', ')} — plus ${independent.length} other color(s) tracked separately (can't combine unambiguously)`;
    } else {
      // One combined identity per primary color, each listing its axes in
      // the order this process's recipe declares them -- the checklist
      // renders axes in that same order, so reading the checked rows top
      // to bottom reproduces exactly what the backend will credit.
      const axisPos = new Map();
      $$('#productionColorChecklist .production-color-row').forEach((row, i) => {
        const k = String(row.dataset.group || '').trim().toLowerCase();
        if (k && !axisPos.has(k)) axisPos.set(k, i);
      });
      const posOf = (e) => {
        const k = String(e.axisKey || '').trim().toLowerCase();
        return axisPos.has(k) ? axisPos.get(k) : Number.MAX_SAFE_INTEGER;
      };
      const named = independent.filter(e => !this._isKitName(e.color));
      const combos = primaryEntries.map(pe =>
        [pe].concat(named).sort((a, b) => posOf(a) - posOf(b))
          .map(e => e.color).join(' / '));
      el.innerText = `Now producing: ${combos.join(', ')}`;
    }
  },

  // ── Per-Color Components matrix ───────────────────────────────────────
  // Auto-populated by populateColorMatrixForColors (recipe rows tagged
  // with a real colorGroup, or a Common item merged with an explicit
  // per-color sibling elsewhere in the recipe -- see
  // _getCommonItemsWithColorOverride), and extendable by hand via
  // "+ Add Per-Color Component" for a one-off case the recipe doesn't
  // define.

  showColorMatrix() {
    const el = document.getElementById('productionColorMatrixWrapper');
    if (el) el.style.display = '';
    // The section can be revealed before anything has populated it (a
    // process whose recipe turns out to have no per-color part at all),
    // so the empty state has to be settled here too and not only from
    // _refreshMatrixColumns.
    this._syncMatrixEmptyState();
    // First moment the table has a container width to be fitted to -- until
    // the form is displayed, clientWidth is 0 and the fit is skipped.
    this._layoutColorTables();
  },

  hideColorMatrix() {
    const el = document.getElementById('productionColorMatrixWrapper');
    if (el) el.style.display = 'none';
    const groupsEl = document.getElementById('productionPoolColorGroupsWrapper');
    if (groupsEl) groupsEl.style.display = 'none';
    this.clearColorMatrix();
  },

  clearColorMatrix() {
    const tbody = document.getElementById('productionColorMatrixBody');
    if (tbody) {
      tbody.querySelectorAll('tr').forEach(row => this.destroyComponentItemSelect2(row));
      tbody.innerHTML = '';
    }
    const groupsContainer = document.getElementById('productionPoolColorGroupsContainer');
    if (groupsContainer) {
      groupsContainer.querySelectorAll('tr').forEach(row => this.destroyComponentItemSelect2(row));
      groupsContainer.innerHTML = '';
    }
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (headerRow) {
      Array.from(headerRow.querySelectorAll('th[data-color]')).forEach(th => th.remove());
    }
    this._expandedMatrixColumns = null;
    this._syncMatrixTableMinWidth();
    this._syncMatrixEmptyState();
  },

  // ── Column widths, and the handles that override them ─────────────────
  // Everything below works on ANY .prod-color-table -- the Per-Color
  // Components matrix and each Per-Process Pool Components table -- keyed
  // by the table's data-width-scope, so a width dragged on one does not
  // move the other.
  //
  // Widths are applied to header cells only. Every per-color cell in these
  // tables is addressed by its POSITION among the header's children
  // (getMatrixColumnIndex -> row.children[idx] -> serializeColorMatrix), so
  // nothing here may add, remove or reorder a cell: the resize handle is
  // appended INSIDE an existing <th>, never as a column of its own.

  _colScopeOf(table) {
    return table?.dataset.widthScope || '';
  },

  // Which column this is, by role rather than by index, so a stored width
  // survives the header being rebuilt and follows a color column around as
  // other colors are checked and unchecked.
  _colKeyAt(th, index, lastIndex) {
    if (th.dataset.color) return `c:${th.dataset.color}`;
    if (index === 0) return 'grip';
    if (index === lastIndex) return 'close';
    return ['item', 'size', 'narration', 'source'][index - 1] || `col${index}`;
  },

  _colSpecFor(th, key) {
    if (!key.startsWith('c:')) return this.PROD_COL_SPECS[key] || this.PROD_COL_SPECS.item;
    if (th.classList.contains('prod-col-collapsed')) return this.PROD_COL_SPECS.colorCollapsed;
    return th.closest('table')?.querySelector('tbody tr[data-merged="true"]')
      ? this.PROD_COL_SPECS.colorMerged
      : this.PROD_COL_SPECS.color;
  },

  // A column that can only ever be one width (the reorder grip, ✕, and a
  // collapsed color strip) is not resizable, and -- just as important --
  // never remembers a width: a strip frozen at 30px while collapsed would
  // otherwise stay 30px wide after the operator expanded it.
  _colIsFixedWidth(spec) {
    return spec.min === spec.max;
  },

  _colWidthStore() {
    if (this._colWidths) return this._colWidths;
    let parsed = null;
    try { parsed = JSON.parse(localStorage.getItem(this.PROD_COL_WIDTH_STORE_KEY) || '{}'); }
    catch (e) { parsed = null; }
    this._colWidths = (parsed && typeof parsed === 'object') ? parsed : {};
    return this._colWidths;
  },

  _colWidthBucket(scope, create = false) {
    const store = this._colWidthStore();
    if (!scope) return {};
    if (!store[scope] && create) store[scope] = {};
    return store[scope] || {};
  },

  _saveColWidths() {
    try { localStorage.setItem(this.PROD_COL_WIDTH_STORE_KEY, JSON.stringify(this._colWidthStore())); }
    catch (e) { /* storage inaccessible -- widths just stop persisting */ }
  },

  _colModel(table) {
    const ths = Array.from(table.querySelectorAll('thead th'));
    const bucket = this._colWidthBucket(this._colScopeOf(table));
    return ths.map((th, i) => {
      const key = this._colKeyAt(th, i, ths.length - 1);
      const spec = this._colSpecFor(th, key);
      const stored = this._colIsFixedWidth(spec) ? undefined : bucket[key];
      const pinned = typeof stored === 'number' && stored > 0;
      return { th, key, spec, pinned, width: pinned ? stored : spec.pref };
    });
  },

  // Grows or shrinks the flexible columns toward `available`, in proportion
  // to what each already asks for and each stopping at its own min/max. A
  // column the operator sized by hand is pinned and never moves -- their
  // width is an instruction, not a suggestion.
  _fitColorTableColumns(cols, available) {
    this._growColorTableColumns(cols, available);
    this._fillColorTableWidth(cols, available);
  },

  _growColorTableColumns(cols, available) {
    for (let pass = 0; pass < 4; pass++) {
      const total = cols.reduce((sum, c) => sum + c.width, 0);
      const slack = available - total;
      if (Math.abs(slack) < 1) return;
      const movable = cols.filter(c => !c.pinned && !this._colIsFixedWidth(c.spec)
        && (slack > 0 ? c.width < c.spec.max : c.width > c.spec.min));
      const basis = movable.reduce((sum, c) => sum + c.width, 0);
      if (!movable.length || basis <= 0) return;
      movable.forEach(c => {
        const want = c.width + slack * (c.width / basis);
        c.width = Math.min(c.spec.max, Math.max(c.spec.min, want));
      });
    }
  },

  // Whatever is still unclaimed once every column has reached its max goes
  // out by `grow` weight, max ignored: a one-color lot otherwise left ~650px
  // of dead space to the right of its last column. Only a table whose
  // flexible columns are ALL pinned by hand can still come up short -- that
  // width is the operator's own instruction, so it is left as they set it.
  _fillColorTableWidth(cols, available) {
    const total = cols.reduce((sum, c) => sum + c.width, 0);
    const slack = available - total;
    if (slack < 1) return;
    const growable = cols.filter(c => !c.pinned && !this._colIsFixedWidth(c.spec) && c.spec.grow > 0);
    const weight = growable.reduce((sum, c) => sum + c.spec.grow, 0);
    if (!weight) return;
    growable.forEach(c => { c.width += slack * (c.spec.grow / weight); });
  },

  _applyColorTableLayout(table) {
    if (!table) return;
    const cols = this._colModel(table);
    if (!cols.length) return;
    this._ensureColorTableResizeListener();
    this._observeColorTableWidth(table);

    // 0 while the modal is still hidden -- there is no width to fit to yet,
    // so leave what is there rather than collapsing every column to its
    // minimum. showColorMatrix runs this again once the form is visible.
    const wrapWidth = table.parentElement?.clientWidth || 0;
    const available = wrapWidth > 0 ? Math.max(0, wrapWidth - this.PROD_COL_TABLE_EDGE_PX) : 0;
    if (available > 0) this._fitColorTableColumns(cols, available);

    const fitted = cols.reduce((sum, c) => sum + c.width, 0);
    const rounded = cols.map(c => Math.round(c.width));
    let total = rounded.reduce((sum, px) => sum + px, 0);
    // Rounding a dozen columns leaves the total a pixel or two either side
    // of the width they were fitted to: over, and a table meant to fit
    // exactly raises a scrollbar; under, and it leaves a hairline of dead
    // space. The difference goes on (or comes off) the widest column that
    // can take it.
    //
    // Only when the fit actually LANDED on `available`, though. A lot with
    // more columns than the form can hold is meant to overflow and scroll,
    // and "correcting" that difference here would crush one column to its
    // minimum to pay for all the others.
    if (available > 0 && Math.abs(fitted - available) < 1 && total !== available) {
      let widest = -1;
      cols.forEach((c, i) => {
        if (c.pinned || this._colIsFixedWidth(c.spec)) return;
        if (widest === -1 || rounded[i] > rounded[widest]) widest = i;
      });
      if (widest !== -1) {
        const room = Math.max(available - total, cols[widest].spec.min - rounded[widest]);
        rounded[widest] += room;
        total += room;
      }
    }
    cols.forEach((c, i) => { c.th.style.width = `${rounded[i]}px`; });
    if (available > 0) {
      // Both, and to the same number: min-width alone would let the table
      // stretch past the sum of its columns and hand the difference back
      // out to whichever column the browser felt like -- which is the
      // stretching this layout exists to stop.
      table.style.width = `${total}px`;
      table.style.minWidth = `${total}px`;
    }
    this._initColorTableResizers(table, cols);
  },

  _layoutMatrixTable() {
    this._applyColorTableLayout(
      document.getElementById('productionColorMatrixHeaderRow')?.closest('table'));
  },

  _layoutPoolTables() {
    document.querySelectorAll('#productionPoolColorGroupsContainer table.prod-color-table')
      .forEach(table => this._applyColorTableLayout(table));
  },

  _layoutColorTables() {
    this._layoutMatrixTable();
    this._layoutPoolTables();
  },

  // Rebuilt from scratch on every layout: _refreshMatrixColumnLabels and
  // _refreshMatrixColumnCollapse both rewrite a <th>'s textContent, which
  // takes any handle inside it with them.
  _initColorTableResizers(table, cols) {
    cols.forEach((c, i) => {
      const existing = c.th.querySelector('.prod-col-resizer');
      // Nothing to drag on a fixed-width column, and nothing useful on the
      // last one -- its right edge is the edge of the table.
      if (this._colIsFixedWidth(c.spec) || i === cols.length - 1) {
        existing?.remove();
        return;
      }
      // Reused rather than rebuilt wherever it survived. A relayout runs at
      // the end of every resize, and replacing the very element being
      // operated took the focus with it -- the second arrow-key press of a
      // nudge landed on a detached node and did nothing.
      const handle = existing || document.createElement('button');
      handle.type = 'button';
      handle.className = 'prod-col-resizer';
      handle.dataset.colKey = c.key;
      // Deliberately OUT of the tab order. These tables are where an
      // operator tabs through a quantity per color per row, and a tabbable
      // handle on every column would put 6-13 stops in front of the first
      // input on every single row. The handle still takes focus when it is
      // grabbed (see _startColumnResize), which is what makes the arrow-key
      // nudge below reachable; and the automatic fit is what keeps the
      // table readable for anyone who never touches a handle at all.
      handle.tabIndex = -1;
      const label = c.th.textContent.trim() || c.key.replace(/^c:/, '');
      handle.setAttribute('aria-label',
        `Resize the ${label} column. Arrow keys adjust it, double-click restores the automatic width.`);
      handle.title = 'Drag to resize — double-click to restore';
      if (!existing) c.th.appendChild(handle);
    });

    if (table.dataset.colResizeBound === 'true') return;
    table.dataset.colResizeBound = 'true';
    table.addEventListener('pointerdown', e => this._startColumnResize(e));
    table.addEventListener('keydown', e => this._nudgeColumnWidth(e));
    table.addEventListener('dblclick', e => {
      const handle = e.target.closest?.('.prod-col-resizer');
      if (handle) this._clearColumnWidth(table, handle.dataset.colKey);
    });
  },

  // Pins every column at what it is showing right now, so a drag moves ONE
  // edge instead of re-flowing the whole table under the pointer.
  _freezeColorTableWidths(table) {
    const scope = this._colScopeOf(table);
    if (!scope) return;
    const bucket = this._colWidthBucket(scope, true);
    // Which keys this freeze INVENTED, as opposed to widths the operator
    // had already dragged. Only the invented ones are given back when the
    // drag ends -- see _releaseFrozenColumnWidths.
    const added = [];
    this._colModel(table).forEach(c => {
      if (this._colIsFixedWidth(c.spec) || bucket[c.key] !== undefined) return;
      bucket[c.key] = Math.round(c.th.getBoundingClientRect().width
        || parseFloat(c.th.style.width) || c.spec.pref);
      added.push(c.key);
    });
    this._frozenColumnKeys = { scope, added };
  },

  // The freeze exists to make ONE edge move during a drag. Holding every
  // column at that width afterwards would mean shrinking a column left a
  // gap on the right, and widening one left the table overflowing -- the
  // two things the fit is there to prevent. So when the drag ends,
  // everything except the column actually dragged is handed back to the
  // fit, which spreads the difference and lands the table on the form's
  // width again. Widths dragged in earlier sessions are untouched.
  _releaseFrozenColumnWidths(table, keptKey) {
    const frozen = this._frozenColumnKeys;
    this._frozenColumnKeys = null;
    if (frozen && frozen.scope === this._colScopeOf(table)) {
      const bucket = this._colWidthBucket(frozen.scope);
      frozen.added.forEach(key => { if (key !== keptKey) delete bucket[key]; });
    }
    this._saveColWidths();
    this._applyColorTableLayout(table);
  },

  _setColumnWidth(table, key, px) {
    const scope = this._colScopeOf(table);
    if (!scope) return;
    const cols = this._colModel(table);
    const col = cols.find(c => c.key === key);
    if (!col || this._colIsFixedWidth(col.spec)) return;
    // Clamped to the column's own minimum and a generous ceiling, NOT to
    // spec.max: overruling the automatic fit is the whole point of the
    // handle, so a name that needs 600px can have 600px.
    const width = Math.round(Math.min(this.PROD_COL_DRAG_MAX_PX, Math.max(col.spec.min, px)));
    this._colWidthBucket(scope, true)[key] = width;

    let total = 0;
    cols.forEach(c => {
      const w = c.key === key ? width : Math.round(c.width);
      c.th.style.width = `${w}px`;
      total += w;
    });
    table.style.width = `${total}px`;
    table.style.minWidth = `${total}px`;
  },

  _clearColumnWidth(table, key) {
    const bucket = this._colWidthBucket(this._colScopeOf(table));
    if (!(key in bucket)) return;
    delete bucket[key];
    this._saveColWidths();
    this._applyColorTableLayout(table);
  },

  _startColumnResize(e) {
    const handle = e.target.closest?.('.prod-col-resizer');
    if (!handle) return;
    // Without this the browser starts selecting the header text instead of
    // dragging, and the pointer leaves the column behind.
    e.preventDefault();
    const th = handle.closest('th');
    const table = th?.closest('table');
    if (!table) return;

    handle.focus?.();
    this._freezeColorTableWidths(table);
    const key = handle.dataset.colKey;
    const startX = e.clientX;
    const startWidth = th.getBoundingClientRect().width || parseFloat(th.style.width) || 0;

    const onMove = ev => this._setColumnWidth(table, key, startWidth + (ev.clientX - startX));
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.classList.remove('prod-col-resizing');
      this._releaseFrozenColumnWidths(table, key);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    // Holds the col-resize cursor for the whole drag, even once the pointer
    // has left the 6px handle -- which it does immediately.
    document.body.classList.add('prod-col-resizing');
  },

  _nudgeColumnWidth(e) {
    const handle = e.target.closest?.('.prod-col-resizer');
    if (!handle || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    const th = handle.closest('th');
    const table = th?.closest('table');
    if (!table) return;
    e.preventDefault();
    this._freezeColorTableWidths(table);
    const step = this.PROD_COL_KEYBOARD_STEP_PX * (e.shiftKey ? 3 : 1) * (e.key === 'ArrowLeft' ? -1 : 1);
    const current = th.getBoundingClientRect().width || parseFloat(th.style.width) || 0;
    this._setColumnWidth(table, handle.dataset.colKey, current + step);
    this._releaseFrozenColumnWidths(table, handle.dataset.colKey);
  },

  // "Reset column widths" -- drops every width dragged on this table (or,
  // for the pool section, on any of its tables) and hands them back to the
  // automatic fit.
  resetMatrixColumnWidths() {
    delete this._colWidthStore().matrix;
    this._saveColWidths();
    this._layoutMatrixTable();
  },

  resetPoolColumnWidths() {
    const store = this._colWidthStore();
    Object.keys(store).forEach(scope => { if (scope.startsWith('pool:')) delete store[scope]; });
    this._saveColWidths();
    this._layoutPoolTables();
  },

  // A table is laid out long before it is visible: the edit path fills the
  // matrix while the modal is still hidden, where clientWidth is 0 and the
  // fit has nothing to fit to. Nothing re-ran it when the modal opened, so
  // an edited lot rendered every column at its preferred width -- 1945px of
  // columns in a 1708px modal, overflowing the form and slicing the last
  // column in half.
  //
  // Watching the scroll wrapper catches that moment, and every later one
  // (a resized window, a collapsed sidebar), without each caller having to
  // know whether it is on screen yet. The observed box is the WRAPPER and
  // what the refit changes is the TABLE inside it, so this cannot feed
  // itself; the width guard makes that certain and keeps a scrollbar
  // appearing from triggering a second pass.
  _observeColorTableWidth(table) {
    const wrap = table.parentElement;
    if (!wrap || wrap.dataset.fitObserved === 'true' || typeof ResizeObserver === 'undefined') return;
    wrap.dataset.fitObserved = 'true';
    new ResizeObserver(() => {
      const width = wrap.clientWidth;
      if (!width || String(width) === table.dataset.fitWidth) return;
      table.dataset.fitWidth = String(width);
      this._applyColorTableLayout(table);
    }).observe(wrap);
  },

  // The fit depends on the width on offer, so it has to be redone when that
  // changes. Bound once, and harmless when neither table is on screen.
  _ensureColorTableResizeListener() {
    if (this._colResizeListenerBound) return;
    this._colResizeListenerBound = true;
    window.addEventListener('resize', () => {
      clearTimeout(this._colResizeTimer);
      this._colResizeTimer = setTimeout(() => this._layoutColorTables(), 120);
    });
  },

  // A matrix with no rows used to render its header anyway: one column per
  // checked color, every one of them collapsed to a rotated 30px strip
  // (a column with no quantity in it is empty by definition when there are
  // no rows at all), stranded beside Item/Narration columns stretched to
  // fill a modal that has nothing to put in them. That reads as a broken
  // table rather than an empty one, and a header caption means nothing
  // until there is a row under it to caption.
  //
  // So the table is HIDDEN, never emptied: addMatrixColorColumn /
  // _removeMatrixColumnAt go on maintaining the header's columns while it
  // is out of view -- every per-color cell is addressed by its position
  // among the header's children, so a row added later still lands on the
  // right color. The heading and "+ Add Per-Color Component" stay put,
  // because tagging a one-off component by hand is exactly what an
  // operator does from this state.
  _syncMatrixEmptyState() {
    const tableWrap = document.getElementById('productionColorMatrixTableWrap');
    const emptyNote = document.getElementById('productionColorMatrixEmpty');
    if (!tableWrap || !emptyNote) return;
    const hasRows = !!document.querySelector('#productionColorMatrixBody tr');
    tableWrap.style.display = hasRows ? '' : 'none';
    emptyNote.style.display = hasRows ? 'none' : '';
  },

  // Runs AFTER _refreshMatrixColumnCollapse has applied its classes: a
  // collapsed column reserves only its narrow strip, so the table (and
  // with it the .table-responsive scrollbar) actually shrinks instead of
  // staying as wide as if nothing had been collapsed.
  _syncMatrixTableMinWidth() {
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    const table = headerRow?.closest('table');
    if (!table) return;
    const colorWidth = Array.from(headerRow.querySelectorAll('th[data-color]'))
      .reduce((sum, th) => sum + (th.classList.contains('prod-col-collapsed')
        ? this.PROD_COLOR_TABLE_COLLAPSED_COL_PX
        : this.PROD_COLOR_TABLE_COLOR_COL_PX), 0);
    table.style.minWidth = (this.PROD_COLOR_TABLE_FIXED_RESERVE_PX + colorWidth) + 'px';
  },

  getMatrixColors() {
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (!headerRow) return [];
    return Array.from(headerRow.children)
      .map((th, index) => ({ color: th.dataset.color, index }))
      .filter(c => c.color);
  },

  getMatrixColumnIndex(color) {
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (!headerRow) return -1;
    return Array.from(headerRow.children).findIndex(th => App.Utils.sameColor(th.dataset.color, color));
  },

  // The markup for ONE per-color cell of the Per-Color Components matrix.
  // A merged row's cell carries its own item picker (each color of such a
  // row is secretly a different literal item -- see addMergedMatrixRow); a
  // plain item row's cell is just the quantity.
  //
  // Single source of truth for both entry points: a cell built together
  // with its row (addMergedMatrixRow / addMatrixItemRow, as HTML) and one
  // inserted into an existing row when a color is checked later
  // (addMatrixColorColumn, as an element). Each used to carry its own copy
  // and they had already drifted -- the later-inserted plain cell was built
  // with step="0.0001" while the row-built one used step="any", so whether
  // the same column accepted a given quantity depended on nothing but when
  // that column happened to be created.
  // Narration is DERIVED from Items Master and refreshed live, so on an
  // ITEM row there is nothing for an operator to type: anything they did
  // type was overwritten by the next resolve, and while it survived it
  // acted as row identity and split the row away from its own siblings.
  //
  // A POOL row is the deliberate exception. Its "item" is an upstream
  // process's output, which has no Items Master entry to derive from, so
  // the hand-written description is the only one there will ever be.
  // Source can be flipped after the row exists, so the readonly state has
  // to follow it rather than being fixed at build time.
  _syncNarrationEditability(row) {
    if (!row) return;
    const isPool = row.querySelector('.prod-comp-source')?.value === 'POOL';
    const input = row.querySelector('.prod-comp-narration');
    if (!input) return;
    input.readOnly = !isPool;
    input.title = isPool
      ? 'Describe this pool component for the printed sheet — it has no Items Master entry to inherit from'
      : 'Comes from Items Master and refreshes automatically — edit it on the Item, not here';
    if (!isPool) input.value = '';
  },

  _narrationInputAttrs(sourceType) {
    if (sourceType === 'POOL') {
      return ' title="Describe this pool component for the printed sheet — it has no Items Master entry to inherit from"';
    }
    return ' readonly title="Comes from Items Master and refreshes automatically — edit it on the Item, not here"';
  },

  _matrixColorCellHtml(isMerged) {
    if (isMerged) {
      return '<td><select class="form-select form-select-sm prod-comp-item-select mb-1"><option value=""></option></select>'
        + '<input type="number" class="form-control form-control-sm text-end matrix-qty" min="0" step="any" value=""></td>';
    }
    return '<td><input type="number" class="form-control text-end matrix-qty" min="0" step="any" value=""></td>';
  },

  _buildMatrixColorCell(isMerged) {
    const tpl = document.createElement('template');
    tpl.innerHTML = this._matrixColorCellHtml(isMerged);
    return tpl.content.firstElementChild;
  },

  addMatrixColorColumn(color) {
    if (this.getMatrixColumnIndex(color) !== -1) return;
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (!headerRow) return;
    this._ensureManualQtyTracking();

    const th = document.createElement('th');
    // Matches the scope the partial's own static headers carry -- without
    // it a screen reader has nothing to caption this column's cells with,
    // and a color column is the one header a per-color quantity most needs.
    th.scope = 'col';
    th.dataset.color = color;
    th.style.textAlign = 'right';
    th.textContent = color;
    headerRow.insertBefore(th, headerRow.lastElementChild);

    document.querySelectorAll('#productionColorMatrixBody tr').forEach(row => {
      const isMerged = row.dataset.merged === 'true';
      const td = this._buildMatrixColorCell(isMerged);
      row.insertBefore(td, row.lastElementChild);
      if (isMerged) this.initMergedCellItemSelect2(td.querySelector('.prod-comp-item-select'));
    });
    this._refreshMatrixColumns();
  },

  removeMatrixColorColumn(color) {
    // Another axis's own same-named color may still be checked (two
    // independent axes can legitimately share a literal color name, e.g.
    // a Rim axis and a Frame axis both having "Purple") -- this matrix's
    // column is shared (keyed by color string only, see
    // getMatrixColumnIndex), so removing it here whenever THIS axis's row
    // gets unchecked would wipe cells still in use by that other, still-
    // checked axis. By the time this fires, the row that was just
    // unchecked no longer shows up in getCheckedColorQtys(), so "still
    // checked" here can only mean a different row/axis needs it.
    const colorLower = String(color || '').toLowerCase();
    const stillCheckedElsewhere = this.getCheckedColorQtys().some(cc => (cc.color || '').toLowerCase() === colorLower);
    if (stillCheckedElsewhere) return;

    this._removeMatrixColumnAt(this.getMatrixColumnIndex(color));
  },

  // Raw "drop column N" -- no still-checked-elsewhere guard, so callers
  // that have already decided a column must go (removeMatrixColorColumn
  // above, _pruneRedundantMatrixColumns below) share one implementation.
  _removeMatrixColumnAt(idx) {
    if (idx === -1) return;
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (headerRow?.children[idx]) headerRow.children[idx].remove();
    document.querySelectorAll('#productionColorMatrixBody tr').forEach(row => {
      const cell = row.children[idx];
      if (!cell) return;
      const selectEl = cell.querySelector('.prod-comp-item-select');
      if (selectEl && window.jQuery?.fn?.select2 && window.jQuery(selectEl).data('select2')) {
        window.jQuery(selectEl).select2('destroy');
      }
      cell.remove();
    });
    this._refreshMatrixColumns();
  },

  // A colour that only non-counting rows carry: a secondary axis's colour
  // (a "Red" mudguard beside a "Red-White" frame) or a sub-group's. Its
  // units are already counted under the Primary colours, so its column
  // holds only what is genuinely its own -- see populateColorMatrixForColors.
  _isSecondaryOnlyColor(color) {
    const rows = $$('#productionColorChecklist .production-color-row')
      .filter(r => r.querySelector('.production-color-check')?.checked && App.Utils.sameColor(r.dataset.color, color));
    return rows.length > 0 && rows.every(r => r.dataset.primary === 'false');
  },

  // Is a recipe row tagged `colorGroup` already consumed under a checked
  // COUNTING colour? Same token match populateColorMatrixForColors fills a
  // column with, so "BCP" is recorded under a "Blue-White / BCP" frame
  // column -- and must not be recorded again under the "BCP" rim column.
  _recordedByCountingColor(colorGroup) {
    if (!colorGroup) return false;
    return $$('#productionColorChecklist .production-color-row')
      .filter(r => r.querySelector('.production-color-check')?.checked && r.dataset.primary !== 'false')
      .some(r => this._matchedColorToken(colorGroup, r.dataset.color));
  },

  // Empties one recipe-filled matrix cell (populateColorMatrixForColors
  // stamps the cells it fills with data-recipe-cell). A cell the operator
  // filled in by hand carries no stamp and is never touched here.
  _clearRecipeCell(cell) {
    // A quantity typed into the cell makes it the operator's, recipe stamp or
    // not -- see _markManualQty.
    if (this._isManualQty(cell.querySelector('.matrix-qty'))) return;
    const selectEl = cell.querySelector('.prod-comp-item-select');
    if (selectEl) {
      selectEl.innerHTML = '<option value=""></option>';
      if (window.jQuery?.fn?.select2 && window.jQuery(selectEl).data('select2')) {
        window.jQuery(selectEl).trigger('change.select2');
      }
    }
    const qtyInput = cell.querySelector('.matrix-qty');
    if (qtyInput) {
      qtyInput.value = '';
      delete qtyInput.dataset.qtyPerUnit;
    }
    delete cell.dataset.recipeCell;
    delete cell.dataset.recipeColorGroup;
    delete cell.dataset.unit;
  },

  // The checked secondary-only colours that share a colour token with any
  // of `colors` -- the ones whose parts a counting column of those colours
  // could have been recording (see _recordedByCountingColor).
  _secondaryColorsSharingToken(colors) {
    const tokens = c => {
      const whole = String(c || '').trim().toLowerCase();
      return new Set([whole, ...whole.split(' / ').map(t => t.trim()).filter(Boolean)]);
    };
    const wanted = (colors || []).map(tokens);
    const out = [];
    $$('#productionColorChecklist .production-color-row')
      .filter(r => r.querySelector('.production-color-check')?.checked)
      .forEach(r => {
        const color = r.dataset.color;
        if (out.some(c => App.Utils.sameColor(c, color)) || !this._isSecondaryOnlyColor(color)) return;
        const mine = tokens(color);
        if (wanted.some(set => [...set].some(t => mine.has(t)))) out.push(color);
      });
    return out;
  },

  // Re-derives the given colours' columns from the recipe: their recipe
  // cells are emptied and filled again for the checklist as it now stands.
  // Needed whenever which colours COUNT changes under a column that is
  // already there -- the Primary pick moved, or a counting colour went
  // that a secondary colour's parts had been recorded under.
  async _repopulateMatrixColumns(colors, seq) {
    const processId = document.getElementById('productionProcessId')?.value;
    if (!processId || !colors || colors.length === 0) return;
    const rows = $$('#productionColorMatrixBody tr');
    for (const color of colors) {
      this.addMatrixColorColumn(color);
      const idx = this.getMatrixColumnIndex(color);
      rows.forEach(row => {
        const cell = row.children[idx];
        if (cell && cell.dataset.recipeCell) this._clearRecipeCell(cell);
      });
    }
    for (const color of colors) {
      const groupRow = $$('#productionColorChecklist .production-color-row')
        .find(r => r.querySelector('.production-color-check')?.checked && App.Utils.sameColor(r.dataset.color, color));
      await this.populateColorMatrixForColors(processId, [color], seq, groupRow?.dataset.group);
      if (seq !== undefined && seq !== this._compLoadSeq) return;
    }
  },

  // A non-primary Color Axis row that segment-matches a checked primary
  // row (e.g. a "Blue" rim auto-checked by a "Blue-White / Blue" frame)
  // can describe the SAME physical units as its primary counterpart:
  // whatever the recipe tags "Blue" is already consumed under the
  // composite frame column, and a second copy under a "Blue" column would
  // debit stock twice. Such a duplicate column is removed.
  //
  // What is removed is the duplicate, never the consumption. This used to
  // take the whole column whenever the NAMES matched, on the grounds that a
  // secondary axis's real consumption lives in its own Per-Process Pool
  // Components table -- true of a pool item, not of recipe rows tagged to
  // that colour. A "Red" mudguard beside a "Red-White" frame is its own
  // part ("Mudguard Red"), which no frame column records; taking the "Red"
  // column took the only place it could go, and the lot saved with no
  // mudguard consumed at all. So a secondary colour's column first loses
  // only what a counting column already records (and any common part,
  // which belongs to counting colours alone -- see
  // populateColorMatrixForColors), and is removed only if that leaves it
  // empty. A quantity typed into it by hand is the operator's and stays.
  //
  // `emptyOnly` is for the load paths: the numbers in the form are the
  // numbers that were SAVED, so nothing is cleared, and only a column that
  // is already empty -- the vertical strips an edited lot opened covered in
  // -- is taken away.
  _pruneRedundantMatrixColumns({ emptyOnly = false } = {}) {
    const checked = $$('#productionColorChecklist .production-color-row')
      .filter(row => row.querySelector('.production-color-check')?.checked);

    if (!emptyOnly) {
      const rows = $$('#productionColorMatrixBody tr');
      const seen = new Set();
      checked.forEach(r => {
        const color = r.dataset.color;
        const key = String(color || '').trim().toLowerCase();
        if (seen.has(key) || !this._isSecondaryOnlyColor(color)) return;
        seen.add(key);
        const idx = this.getMatrixColumnIndex(color);
        if (idx === -1) return;
        rows.forEach(row => {
          const cell = row.children[idx];
          if (!cell || !cell.dataset.recipeCell) return;
          if (cell.dataset.recipeCell === 'common' || this._recordedByCountingColor(cell.dataset.recipeColorGroup)) {
            this._clearRecipeCell(cell);
          }
        });
      });
    }

    checked
      .filter(row => row.dataset.primary === 'false')
      .map(row => row.dataset.color)
      // A primary row -- or a flat/legacy row, which carries no
      // data-primary at all -- owning this same column name means the
      // column is genuinely that row's, so it stays no matter what this
      // non-primary row is doing.
      .filter(color => !checked.some(r =>
        r.dataset.primary !== 'false' && App.Utils.sameColor(r.dataset.color, color)))
      // ...and only for a row that names a real COLOR. A genuine sub-group
      // bucket ('BLUE KIT BAG', 'BLACK RIM SET') is not a second name for
      // the primary color's own units, however much of that color's name it
      // happens to repeat -- it is its own line of consumption.
      .filter(color => this._isColorGroupName(color))
      .filter(color => this._matchingPrimaryColorQty(color) !== null)
      .forEach(color => {
        const idx = this.getMatrixColumnIndex(color);
        if (idx === -1) return;
        if (!this._isMatrixColumnEmpty(idx, $$('#productionColorMatrixBody tr'))) return;
        this._removeMatrixColumnAt(idx);
      });
  },

  // Per-Color Components matrix column headers are shown with whatever
  // segments differ from the OTHER checked columns, not the full
  // composite -- e.g. with Blue-White / BCP, Pink-White / BCP, Purple-
  // White / BCP and Red-White / BCP all checked, "BCP" is shared context,
  // not identity: the columns read Blue-White, Pink-White, Purple-White,
  // Red-White, and the full composite stays available on hover. Nothing
  // is dropped from the data, only from the label. Recomputed on every
  // add/remove because which segments are shared depends on the whole
  // checked set. A single column has nothing to differentiate against, so
  // it keeps its full composite.
  _refreshMatrixColumnLabels() {
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (!headerRow) return;
    const ths = Array.from(headerRow.querySelectorAll('th[data-color]'));
    const segLists = ths.map(th => String(th.dataset.color || '')
      .split(' / ').map(x => x.trim()).filter(Boolean));
    const commonLower = new Set();
    if (segLists.length > 1) {
      segLists[0].forEach(seg => {
        const segLower = seg.toLowerCase();
        if (segLists.every(list => list.some(x => x.toLowerCase() === segLower))) commonLower.add(segLower);
      });
    }
    ths.forEach((th, i) => {
      const kept = segLists[i].filter(x => !commonLower.has(x.toLowerCase()));
      th.textContent = kept.length > 0 ? kept.join(' / ') : String(th.dataset.color || '');
      th.title = String(th.dataset.color || '');
    });
  },

  // The whole per-color reflow, in the order the three steps depend on
  // each other: labels first (which segments are shared depends on the
  // whole checked set), then collapse (its header strip renders that
  // label), then the table's min-width (which counts a collapsed column
  // at its narrow width). Every structural change to the matrix -- a
  // column added or removed, a row added or removed, a populate finishing
  // -- ends here, so no path can leave the three out of step.
  _refreshMatrixColumns() {
    this._refreshMatrixColumnLabels();
    this._refreshMatrixColumnCollapse();
    this._syncMatrixTableMinWidth();
    this._syncMatrixEmptyState();
    // Last: it reads the collapsed classes the two refreshes above apply,
    // and it rebuilds the resize handles they just wiped out of the <th>s.
    this._layoutMatrixTable();
  },

  // ── Collapsing empty color columns ────────────────────────────────────
  // A column is added for EVERY checked color (addMatrixColorColumn),
  // whether or not the process recipe has anything to put in it: a color
  // whose parts are all Common-tagged gets a full column of blank cells,
  // because populateColorMatrixForColors only fills a cell whose
  // component colorGroup token-matches the column (_matchedColorToken).
  // With a wide checklist that is most of the table, and the operator
  // scrolls sideways past nothing to reach the columns that matter.
  //
  // Such a column is NARROWED TO ITS HEADER, never removed and never
  // display:none'd on the column as a whole: every per-color cell in this
  // table is addressed by its POSITION among the header row's children
  // (getMatrixColors / getMatrixColumnIndex / serializeColorMatrix), so
  // dropping one cell would silently shift every column after it and land
  // quantities on the wrong color. Only the cell CONTENTS are hidden, by
  // a class; the <td> itself stays exactly where it was.
  //
  // It stays clickable because an empty cell is not dead space -- it is
  // the manual entry point for a per-color override the recipe doesn't
  // define, which is the whole reason the blank cells were rendered in
  // the first place.

  // Empty means "nothing to lose by hiding it": no quantity anywhere in
  // the column, and no item picked in a merged cell either (a picked item
  // with the qty still blank is an operator mid-entry, not an empty
  // column).
  _isMatrixColumnEmpty(colIndex, rows) {
    return (rows || $$('#productionColorMatrixBody tr')).every(row => {
      const cell = row.children[colIndex];
      if (!cell) return true;
      if (toNumber(cell.querySelector('.matrix-qty')?.value) > 0) return false;
      return !cell.querySelector('.prod-comp-item-select')?.value;
    });
  },

  _isMatrixColumnExpanded(color) {
    return !!this._expandedMatrixColumns
      && this._expandedMatrixColumns.has(String(color || '').trim().toLowerCase());
  },

  // Sticky for the rest of this form. Called both when the operator opens
  // a collapsed column by hand and when they type into any color cell --
  // without the latter, clearing a value to retype it would let the next
  // populate collapse the column out from under the cursor.
  _expandMatrixColumn(color) {
    if (!this._expandedMatrixColumns) this._expandedMatrixColumns = new Set();
    this._expandedMatrixColumns.add(String(color || '').trim().toLowerCase());
  },

  toggleMatrixColumn(color) {
    const key = String(color || '').trim().toLowerCase();
    if (this._isMatrixColumnExpanded(color)) this._expandedMatrixColumns.delete(key);
    else this._expandMatrixColumn(color);
    this._refreshMatrixColumns();
    // The refresh rebuilt the button that was just activated, so a
    // keyboard user would otherwise be dropped back to the top of the
    // form mid-way through opening columns.
    const idx = this.getMatrixColumnIndex(color);
    document.getElementById('productionColorMatrixHeaderRow')
      ?.children[idx]?.querySelector('.prod-col-expand')?.focus();
  },

  _refreshMatrixColumnCollapse() {
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (!headerRow) return;
    this._ensureMatrixCollapseHandlers();

    const rows = $$('#productionColorMatrixBody tr');
    const colorCols = Array.from(headerRow.children)
      .map((th, index) => ({ th, index }))
      .filter(({ th }) => th.dataset.color);

    // Collapsing exists to give the columns that ARE in use the room the
    // empty ones were wasting. When every colour column is empty there is
    // nothing to give that room TO: the table collapses to a stub, the
    // freed width becomes dead space, and the operator is left reading a
    // row of angled labels to find the column to open -- for a matrix where
    // every column is equally openable. So this case collapses nothing and
    // renders plain headers (no toggle either: with the collapse suppressed,
    // the button would be a control that visibly does nothing).
    const allEmpty = colorCols.length > 0
      && colorCols.every(({ index }) => this._isMatrixColumnEmpty(index, rows));

    colorCols.forEach(({ th, index }) => {
      const color = th.dataset.color;
      const empty = !allEmpty && this._isMatrixColumnEmpty(index, rows);
      const collapsed = empty && !this._isMatrixColumnExpanded(color);
      th.classList.toggle('prod-col-collapsed', collapsed);
      rows.forEach(row => row.children[index]?.classList.toggle('prod-col-collapsed', collapsed));

      // Only an empty column is toggleable -- collapsing one that holds
      // quantities would hide real data. A real <button> rather than a
      // click handler on the <th> so the control is reachable by keyboard
      // and announced as a control, without overriding the columnheader
      // role a screen reader needs to caption the cells below it.
      // _refreshMatrixColumnLabels has just written the visible label into
      // th.textContent, and it runs before this, so re-wrapping it here is
      // always working from the current label.
      if (!empty) return;
      const label = th.textContent;
      th.textContent = '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'prod-col-expand';
      btn.textContent = label;
      btn.title = collapsed
        ? `${color} — no quantities in this column; click to expand and enter one`
        : `${color} — still empty; click to collapse`;
      th.appendChild(btn);
    });
  },

  // Both listeners are delegated onto elements that live in the partial
  // and outlive every clearColorMatrix (which only empties the tbody), so
  // they are installed once and never rebound. Delegation rather than an
  // inline onclick because a color name can contain a double quote -- a
  // size-suffixed sub-group like `KIT BAG 24"` would break the attribute.
  _ensureMatrixCollapseHandlers() {
    const headerRow = document.getElementById('productionColorMatrixHeaderRow');
    if (headerRow && headerRow.dataset.collapseBound !== 'true') {
      headerRow.dataset.collapseBound = 'true';
      headerRow.addEventListener('click', e => {
        const th = e.target.closest?.('.prod-col-expand')?.closest('th[data-color]');
        if (th) this.toggleMatrixColumn(th.dataset.color);
      });
    }

    const tbody = document.getElementById('productionColorMatrixBody');
    if (tbody && tbody.dataset.collapseBound !== 'true') {
      tbody.dataset.collapseBound = 'true';
      const mark = e => this._markMatrixColumnTouched(e.target);
      tbody.addEventListener('input', mark);
      tbody.addEventListener('change', mark);
    }
  },

  _markMatrixColumnTouched(target) {
    const cell = target?.closest?.('td');
    const row = cell?.parentElement;
    if (!row) return;
    const index = Array.from(row.children).indexOf(cell);
    const color = document.getElementById('productionColorMatrixHeaderRow')?.children[index]?.dataset.color;
    if (color) this._expandMatrixColumn(color);
  },

  findMatrixRowByDisplayName(displayName, size) {
    const key = `${displayName}|${size || ''}`.toLowerCase();
    return $$('#productionColorMatrixBody tr').find(row => {
      if (row.dataset.merged !== 'true') return false;
      const rowName = row.querySelector('.prod-comp-display-name')?.value.trim() || '';
      const rowSize = row.querySelector('.prod-comp-size')?.value.trim() || '';
      return `${rowName}|${rowSize}`.toLowerCase() === key;
    });
  },

  addMergedMatrixRow(comp = null) {
    const tbody = document.getElementById('productionColorMatrixBody');
    if (!tbody) return null;

    const rowId = this._nextRowId('prod_matrix_row_');
    const itemName = (comp && comp.itemName) || '';
    const size = (comp && comp.size) || '';
    const narration = (comp && comp.narration) || '';
    const sourceType = (comp && comp.sourceType === 'POOL') ? 'POOL' : 'ITEM';
    const colors = this.getMatrixColors();

    const colorCellsHtml = colors.map(() => this._matrixColorCellHtml(true)).join('');

    const rowHtml = `
      <tr id="${rowId}" data-merged="true">
        ${this._dragCellHtml()}
        <td><input type="text" class="form-control prod-comp-display-name" value="${escapeHtml(itemName)}" readonly title="Merged across colors — each color cell below has its own item picker"></td>
        <td><input type="text" class="form-control prod-comp-size" value="${escapeHtml(size)}" placeholder="-"></td>
        <td><input type="text" class="form-control prod-comp-narration" value="${escapeHtml(narration)}" placeholder="-"${this._narrationInputAttrs(sourceType)}></td>
        <td>
          <select class="form-select prod-comp-source" onchange="App.Production.handleMergedSourceChange(this)">
            <option value="ITEM" ${sourceType === 'ITEM' ? 'selected' : ''}>Item (Stock)</option>
            <option value="POOL" ${sourceType === 'POOL' ? 'selected' : ''}>Pool (Warehouse)</option>
          </select>
        </td>
        ${colorCellsHtml}
        <td class="text-center"><button type="button" class="btn btn-outline-danger btn-sm" onclick="App.Production.removeMatrixRow('${rowId}')">✕</button></td>
      </tr>
    `;
    tbody.insertAdjacentHTML('beforeend', rowHtml);
    const rowEl = document.getElementById(rowId);
    colors.forEach(({ index }) => {
      this.initMergedCellItemSelect2(rowEl.children[index]?.querySelector('.prod-comp-item-select'));
    });
    this._initRowSorting(tbody);
    this._refreshMatrixColumns();
    return rowEl;
  },

  // Returns whether the cell was written: a cell whose quantity the operator
  // typed is theirs (see _markManualQty), so a recipe re-fill leaves its item
  // and quantity exactly as they are -- and the caller must not stamp it as a
  // recipe cell either, or a later prune could clear it.
  _setMergedCellItem(cell, itemComp, qty, qtyPerUnit) {
    if (!cell) return false;
    const selectEl = cell.querySelector('.prod-comp-item-select');
    const qtyInput = cell.querySelector('.matrix-qty');
    if (this._isManualQty(qtyInput)) return false;

    if (selectEl) {
      const sourceType = (itemComp.sourceType === 'POOL') ? 'POOL' : 'ITEM';
      const option = this._buildItemPreselectOption(itemComp.itemName || '', itemComp.size || '', sourceType, itemComp.poolColor);
      selectEl.innerHTML = `<option value=""></option>${option}`;
      if (window.jQuery?.fn?.select2 && window.jQuery(selectEl).data('select2')) {
        window.jQuery(selectEl).trigger('change.select2');
      }
    }
    if (qtyInput) {
      // No rate means this figure must not be rescaled (see
      // populateComponentsConsumedDirect): an earlier fill's rate is removed
      // rather than left to multiply a quantity it never described.
      if (qtyPerUnit !== undefined) qtyInput.dataset.qtyPerUnit = qtyPerUnit;
      else delete qtyInput.dataset.qtyPerUnit;
      qtyInput.value = qty !== undefined ? this.formatQty(qty) : '';
    }
    // The recipe row's (or the saved line's) unit, carried to
    // serializeColorMatrix. The quantity above is in THAT unit -- a recipe of
    // 2 Dozen per unit fills 20 for 10 units, meaning 20 Dozen -- and a line
    // sent without it is read by the server as the item's base unit, so a
    // Dozen part was debited twelve times short. The phone has always sent it.
    if (itemComp.unit) cell.dataset.unit = itemComp.unit;
    else delete cell.dataset.unit;
    return true;
  },

  handleMergedSourceChange(selectEl) {
    const row = selectEl.closest('tr');
    this._syncNarrationEditability(row);
    row?.querySelectorAll('.prod-comp-item-select').forEach(sel => {
      if (window.jQuery?.fn?.select2) window.jQuery(sel).val(null).trigger('change');
    });
    const sizeInput = row?.querySelector('.prod-comp-size');
    if (sizeInput) sizeInput.value = '';
  },

  addColorMatrixRow() {
    this.addMatrixItemRow();
  },

  addMatrixItemRow(comp = null) {
    const tbody = document.getElementById('productionColorMatrixBody');
    if (!tbody) return null;

    const rowId = this._nextRowId('prod_matrix_row_');
    const itemName = (comp && comp.itemName) || '';
    const size = (comp && comp.size) || '';
    const narration = (comp && comp.narration) || '';
    const sourceType = (comp && comp.sourceType === 'POOL') ? 'POOL' : 'ITEM';
    const preSelectedOption = this._buildItemPreselectOption(itemName, size, sourceType, comp && comp.poolColor);

    const colorCellsHtml = this.getMatrixColors().map(() => this._matrixColorCellHtml(false)).join('');

    const rowHtml = `
      <tr id="${rowId}">
        ${this._dragCellHtml()}
        <td>
          <select class="form-select prod-comp-item-select" required>
            <option value=""></option>
            ${preSelectedOption}
          </select>
        </td>
        <td><input type="text" class="form-control prod-comp-size" value="${escapeHtml(size)}" placeholder="-" onchange="App.Production.handleProdSizeChange(this)"></td>
        <td><input type="text" class="form-control prod-comp-narration" value="${escapeHtml(narration)}" placeholder="-"${this._narrationInputAttrs(sourceType)}></td>
        <td>
          <select class="form-select prod-comp-source" onchange="App.Production.handleMatrixSourceChange(this)">
            <option value="ITEM" ${sourceType === 'ITEM' ? 'selected' : ''}>Item (Stock)</option>
            <option value="POOL" ${sourceType === 'POOL' ? 'selected' : ''}>Pool (Warehouse)</option>
          </select>
        </td>
        ${colorCellsHtml}
        <td class="text-center"><button type="button" class="btn btn-outline-danger btn-sm" onclick="App.Production.removeMatrixRow('${rowId}')">✕</button></td>
      </tr>
    `;
    tbody.insertAdjacentHTML('beforeend', rowHtml);
    const rowEl = document.getElementById(rowId);
    this.initComponentItemSelect2(rowEl);
    this._initRowSorting(tbody);
    this._refreshMatrixColumns();
    return rowEl;
  },

  removeMatrixRow(rowId) {
    const row = document.getElementById(rowId);
    if (row) {
      this.destroyComponentItemSelect2(row);
      row.remove();
    }
    // Dropping the only row that held a column's quantity empties that
    // column, so this is a collapse trigger like any other.
    this._refreshMatrixColumns();
    // Its quantities no longer count toward what the lot needs.
    this.refreshColorStock();
  },

  handleMatrixSourceChange(selectEl) {
    const row = selectEl.closest('tr');
    this._syncNarrationEditability(row);
    const itemSelect = row?.querySelector('.prod-comp-item-select');
    if (itemSelect && window.jQuery?.fn?.select2) {
      window.jQuery(itemSelect).val(null).trigger('change');
    }
    const sizeInput = row?.querySelector('.prod-comp-size');
    if (sizeInput) sizeInput.value = '';
  },

  async populateColorMatrixForColor(color, seq, axisKey) {
    const processId = document.getElementById('productionProcessId')?.value;
    if (!processId) return;
    await this.populateColorMatrixForColors(processId, [color], seq, axisKey);
    if (seq !== undefined && seq !== this._compLoadSeq) return;
    await this.refreshPoolAvailability();
  },

  // The parts a saved lot already records in one colour's column.
  //
  // Rows put back from a saved lot carry their parts' common name ("Maharaja
  // SEAT", see _rowDisplayName), a recipe row the item's own ("Maharaja-SEAT
  // ---BLUE-WHITE"). Looked up by name, the saved row was never found and the
  // part was added a second time: LOT-PC1IDM-0001's Blue-White took two seats
  // a cycle once it was moved from "Other" to the frames, and a lot's coloured
  // megwheels doubled when its Primary was changed and changed back
  // (2026-12-23). Cells the recipe filled are stamped, and still found by name.
  _recordedPartsInColumn(colIndex) {
    const parts = new Set();
    $$('#productionColorMatrixBody tr').forEach(row => {
      const cell = row.children[colIndex];
      if (!cell || cell.dataset.recipeCell || !(toNumber(cell.querySelector('.matrix-qty')?.value) > 0)) return;
      const holder = row.dataset.merged === 'true' ? cell : row;
      const picked = this._pickedItemOf(holder.querySelector('.prod-comp-item-select'));
      if (picked) parts.add(this._itemSlotKey(picked.name, picked.size));
    });
    return parts;
  },

  // `movedColors` are those of `colors` the lot already had, noted under
  // "Other". They keep the parts it recorded: a part the recipe has gained
  // since, or one the operator took out, is not put in -- the phone's rule
  // (MApp.LotModel.baseLines). Only the common parts, which a noted colour
  // does not take, are added.
  async populateColorMatrixForColors(processId, colors, seq, axisKey, movedColors = []) {
    if (!processId || !colors || colors.length === 0) return;

    try {
      const res = await this._fetchProcessComponents(processId);
      if (seq !== undefined && seq !== this._compLoadSeq) return;
      const all = res.success ? (res.data || []) : [];
      const commonOverrideComps = this._getCommonItemsWithColorOverride(all);
      const sharedItemKeys = this._sharedItemSlotKeys(all);

      colors.forEach(color => {
        const colIndex = this.getMatrixColumnIndex(color);
        // Summed across every axis sharing this literal color name, not just
        // `axisKey` -- see _totalQtyForColorName. Toggling one axis's color
        // must not stomp another axis's already-recorded contribution to
        // the same shared matrix column.
        const thisColorQty = this._totalQtyForColorName(color);

        if (colIndex !== -1) {
          // A colour only secondary rows carry names units already counted
          // under the Primary colours. Its column takes the parts tagged to
          // it that no counting column already takes (a "Blue-White / BCP"
          // frame column records what the recipe tags "BCP"; a "Red-White"
          // one does not record "Mudguard Red"), and none of the common
          // parts below -- those are consumed once per unit, under the
          // colour that counts it.
          const secondaryOnly = this._isSecondaryOnlyColor(color);
          // Token match, not whole-string: a recipe row scoped to
          // "Blue-White" is genuinely consumed by a lot producing the
          // composite "Blue-White / BCP". See _matchedColorToken.
          const colorComps = all
            .map(c => ({ comp: c, token: this._matchedColorToken(c.colorGroup, color) }))
            .filter(x => x.token)
            .filter(x => !(secondaryOnly && this._recordedByCountingColor(x.comp.colorGroup)))
            .map(({ comp, token }) => ({
              ...comp,
              displayName: sharedItemKeys.has(this._itemSlotKey(comp.itemName, comp.size))
                ? (comp.itemName || '').trim()
                : this._stripColorSubstring(comp.itemName || '', token)
            }));

          const recorded = this._recordedPartsInColumn(colIndex);
          const hasItsParts = movedColors.some(m => App.Utils.sameColor(m, color));
          colorComps.forEach(c => {
            if (recorded.has(this._itemSlotKey(c.itemName, c.size))) return;
            let row = this.findMatrixRowByDisplayName(c.displayName, c.size || '');
            if (hasItsParts && !row?.children[colIndex]?.dataset.recipeCell) return;
            // Live from Items Master, looked up against the LITERAL item
            // name/size (c.itemName), not the color-stripped c.displayName
            // used as the row's own key -- see _resolveDisplayNarration.
            if (!row) row = this.addMergedMatrixRow({ itemName: c.displayName, size: c.size, sourceType: c.sourceType, narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration) });
            const cell = row.children[colIndex];
            const qty = thisColorQty > 0 ? thisColorQty * c.qtyPerUnit : c.qtyPerUnit;
            const filled = this._setMergedCellItem(cell, { itemName: c.itemName, size: c.size, sourceType: c.sourceType, poolColor: c.poolColor, unit: c.unit }, qty, c.qtyPerUnit);
            // Filled from the recipe, not by hand -- see _clearRecipeCell.
            if (filled) {
              cell.dataset.recipeCell = 'color';
              cell.dataset.recipeColorGroup = c.colorGroup || '';
            }
          });

          const overriddenKeys = new Set(colorComps.map(c => this._itemSlotKey(c.displayName, c.size)));
          (secondaryOnly ? [] : commonOverrideComps).forEach(c => {
            const slot = this._itemSlotKey(c.itemName, c.size);
            if (overriddenKeys.has(slot) || recorded.has(slot)) return;
            let row = this.findMatrixRowByDisplayName(c.itemName, c.size || '');
            // Live from Items Master -- see _resolveDisplayNarration.
            if (!row) row = this.addMergedMatrixRow({ itemName: c.itemName, size: c.size, sourceType: c.sourceType, narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration) });
            const cell = row.children[colIndex];
            const qty = thisColorQty > 0 ? thisColorQty * c.qtyPerUnit : c.qtyPerUnit;
            const filled = this._setMergedCellItem(cell, { itemName: c.itemName, size: c.size, sourceType: c.sourceType, poolColor: c.poolColor, unit: c.unit }, qty, c.qtyPerUnit);
            if (filled) {
              cell.dataset.recipeCell = 'common';
              delete cell.dataset.recipeColorGroup;
            }
          });
        }

        this.refreshPoolColorGroupCells(axisKey);
      });
      // After the loop, never inside it: each addMergedMatrixRow above
      // reflows against a row whose cells are still blank, so only this
      // final pass sees which columns actually ended up with quantities.
      this._refreshMatrixColumns();
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to load process recipe', true);
    }
  },

  // Recomputes every recipe-scaled cell of the Per-Process Pool Components
  // tables from the checklist's current quantities.
  //
  // `axisKey` is the axis whose checklist row just changed. Tables belonging
  // to a DIFFERENT axis are skipped rather than recomputed: each table
  // derives its own value from its own axis's checked colors, so recomputing
  // one would be a no-op arithmetically -- but it would also overwrite a
  // quantity the operator had typed into that table by hand, for an axis
  // they did not touch. Pass nothing to refresh every table (no axis
  // context, e.g. a bulk re-render).
  //
  // Takes no color argument on purpose: every cell of every table in scope
  // is re-derived from the whole checked set, so which single color moved
  // makes no difference to the result. It used to accept `color` and
  // `colorQty` too and read neither.
  refreshPoolColorGroupCells(axisKey) {
    const container = document.getElementById('productionPoolColorGroupsContainer');
    if (!container) return;
    container.querySelectorAll('table.prod-color-table').forEach(table => {
      const tableAxisKey = table.dataset.axisKey || '';
      if (axisKey && tableAxisKey && axisKey !== tableAxisKey) return;
      const checkedColorQtys = this._axisScopedCheckedColorQtys(tableAxisKey);
      table.querySelectorAll('.pool-group-qty').forEach(input => {
        const inputColorLower = String(input.dataset.color || '').trim().toLowerCase();
        if (!inputColorLower || this._isManualQty(input)) return;
        const qtyPerUnit = input.dataset.qtyPerUnit;
        if (qtyPerUnit === undefined || qtyPerUnit === '') return;
        const total = this._checkedQtyForPoolColor(inputColorLower, checkedColorQtys);
        input.value = total > 0 ? this.formatQty(total * toNumber(qtyPerUnit)) : '';
      });
    });
  },

  serializeColorMatrix() {
    const components = [];
    const headerColors = this.getMatrixColors();
    document.querySelectorAll('#productionColorMatrixBody tr').forEach(row => {
      const isMerged = row.dataset.merged === 'true';
      const size = row.querySelector('.prod-comp-size')?.value.trim() || '';
      // One shared Narration per row, even for a merged row whose color
      // cells are secretly different literal items -- same simplification
      // as the row's own read-only display name (see addMergedMatrixRow).
      const narration = row.querySelector('.prod-comp-narration')?.value.trim() || '';
      const sourceType = row.querySelector('.prod-comp-source')?.value === 'POOL' ? 'POOL' : 'ITEM';

      let rowItemName = '';
      let rowPoolColor = '';
      if (!isMerged) {
        const itemSelect = row.querySelector('.prod-comp-item-select');
        if (!itemSelect || itemSelect.value === '') return;
        const itemOpt = itemSelect.options[itemSelect.selectedIndex];
        rowItemName = (itemOpt.dataset.name || itemOpt.textContent || '').trim();
        rowPoolColor = itemOpt.dataset.poolColor || '';
        if (!rowItemName) return;
      }

      headerColors.forEach(({ color, index }) => {
        const cell = row.children[index];
        const qty = toNumber(cell?.querySelector('.matrix-qty')?.value);
        if (qty <= 0) return;

        let itemName = rowItemName;
        let poolColor = rowPoolColor;
        if (isMerged) {
          const cellSelect = cell?.querySelector('.prod-comp-item-select');
          if (!cellSelect || cellSelect.value === '') return;
          const cellOpt = cellSelect.options[cellSelect.selectedIndex];
          itemName = (cellOpt.dataset.name || cellOpt.textContent || '').trim();
          poolColor = cellOpt.dataset.poolColor || '';
        }
        if (!itemName) return;
        // colorGroup stays the COLUMN -- which of this lot's output colors
        // consumed this. poolColor is the separate question of which pool
        // bucket it came out of, and is only ever set when the operator
        // picked a specific one; blank means "the same color", which is
        // how every component written before this behaved and still does.
        //
        // unit: what the quantity is measured in, as the recipe row (or the
        // saved line) had it -- see _setMergedCellItem. Blank means "the
        // item's base unit", exactly as before.
        const unit = (isMerged ? cell?.dataset.unit : row.dataset.unit) || '';
        components.push({ itemName, size, narration, color: '', sourceType, qty, colorGroup: color, poolColor: sourceType === 'POOL' ? poolColor : '', unit });
      });
    });
    return components;
  },

  serializePoolColorGroups() {
    const components = [];
    document.querySelectorAll('#productionPoolColorGroupsContainer tbody tr').forEach(row => {
      const itemSelect = row.querySelector('.prod-comp-item-select');
      if (!itemSelect || itemSelect.value === '') return;
      const itemOpt = itemSelect.options[itemSelect.selectedIndex];
      const itemName = (itemOpt.dataset.name || itemOpt.textContent || '').trim();
      if (!itemName) return;
      const size = row.querySelector('.prod-comp-size')?.value.trim() || '';
      const narration = row.querySelector('.prod-comp-narration')?.value.trim() || '';
      // The recipe row's unit, as serializeColorMatrix sends one -- see there.
      const unit = row.dataset.unit || '';

      row.querySelectorAll('.pool-group-qty').forEach(input => {
        const qty = toNumber(input.value);
        if (qty <= 0) return;
        const color = input.dataset.color || '';
        if (!color) return;
        const poolColor = input.dataset.poolColor || '';
        components.push({ itemName, size, narration, color: '', sourceType: 'POOL', qty, colorGroup: color, unit, ...(poolColor ? { poolColor } : {}) });
      });
    });
    return components;
  },

  // The quantity a saved per-colour line was scaled from: its colour's own
  // breakdown quantity. Exact name first -- and when a name sits on two axes
  // (a Purple frame and a Purple rim), the COUNTING entry, the same rule
  // _totalQtyForColorName scales these lines by afterwards; a bare find()
  // took whichever came first, so a Purple rim of 20 halved the frame
  // parts' rate. Failing an exact name, every entry the line's colour is one
  // part of (a line saved under "Blue-White" on a "Blue-White / BCP" lot).
  // 0 when nothing matches.
  //
  // sameColor rather than a raw toLowerCase() compare, and entries with no
  // colour skipped: a malformed entry once crashed the whole Edit-Lot reopen
  // here, and colour equality is decided in one place only.
  _breakdownQtyForColorGroup(breakdown, colorGroup) {
    const entries = (breakdown || []).filter(e => e && e.color);
    const sumOf = list => {
      const counting = list.filter(e => e.countsTowardTotal !== false);
      return (counting.length > 0 ? counting : list).reduce((sum, e) => sum + (Number(e.qty) || 0), 0);
    };
    const exact = entries.filter(e => App.Utils.sameColor(e.color, colorGroup));
    if (exact.length > 0) return sumOf(exact);
    const partOf = entries.filter(e => this._matchedColorToken(colorGroup, e.color));
    return partOf.length > 0 ? sumOf(partOf) : 0;
  },

  // col -> the part of `qty` that column carries: all of it for one column;
  // across several, in proportion to each column's own quantity (evenly when
  // none has one). Rounded like every other quantity in this form, with the
  // last column taking the remainder, so the parts always add back up to the
  // saved figure exactly. `cols` must name each column once.
  _shareAcrossColumns(qty, cols, breakdown) {
    if (cols.length <= 1) return () => qty;
    const weights = cols.map(col => Math.max(0, this._breakdownQtyForColorGroup(breakdown, col)));
    const weightTotal = weights.reduce((sum, w) => sum + w, 0);
    const shares = cols.map((_, i) => Number(this.formatQty(
      weightTotal > 0 ? qty * weights[i] / weightTotal : qty / cols.length)));
    const allButLast = shares.slice(0, -1).reduce((sum, s) => sum + s, 0);
    shares[shares.length - 1] = Number(this.formatQty(qty - allButLast));
    return col => shares[cols.indexOf(col)];
  },

  // ── Edit-mode restoration for a lot whose saved Components Consumed
  // used the Matrix/Pool Color Group tables ─────────────────────────────
  // Populates the Common table + Per-Color matrix + Per-Process Pool
  // tables directly from a saved lot's actual recorded Components
  // Consumed (not recipe defaults) -- used when editing an existing
  // multi-color batch. Item/qty/color come from that saved snapshot, but
  // Narration is still re-resolved live against Items Master (see
  // _resolveDisplayNarration) rather than the snapshot's own possibly
  // stale value -- otherwise reopening an old lot for edit kept showing
  // whatever Narration Items Master had back when the lot was first
  // logged, even after it was corrected there since. A legacy lot saved
  // before this item was recognized as pool-color-aware (one combined
  // Common-tagged row) is upgraded on the fly: its quantity is split
  // across this lot's colors, by how many of each it made, as a starting
  // point, with a toast telling the operator to adjust and re-save.
  //
  // Whatever a line says is put back, whole. Opening a lot and saving it
  // untouched used to drop frames from 35 of 1,497 lots, because a pool
  // line was stored under its colour and only the colours ticked for its
  // table were drawn (2026-12-23). A line no column can hold goes into
  // the Common table instead, where it can be seen and removed.

  async populateComponentsConsumedDirect(components, breakdown) {
    // `breakdown` is a colorBreakdown array -- {color, qty} objects, NOT
    // color-name strings. filter(Boolean) because an entry can legitimately
    // reach here with no color name (the same guard the caller applies when
    // it builds breakdownColors): such an entry can't be matched by any
    // component's colorGroup and can't be rendered as a column, so it must
    // not become an `undefined` matrix column. lotTotalQty deliberately
    // still counts every entry -- it is the lot's total quantity, and
    // dropping a malformed entry's qty from it would silently change the
    // COMMON ratios of an already-suspect lot rather than surface it.
    const colors = (breakdown || []).map(b => b.color).filter(Boolean);
    const lotTotalQty = (breakdown || []).reduce((sum, b) => sum + (b.countsTowardTotal !== false ? (b.qty || 0) : 0), 0);

    this.clearComponentsTable();
    this.clearColorMatrix();
    colors.forEach(c => this.addMatrixColorColumn(c));

    const processId = document.getElementById('productionProcessId')?.value;
    const poolColorMap = processId ? await this.getPoolColorAwareItemNames(processId) : new Map();
    let upgradedAny = false;
    let upgradedCommonOverride = false;
    const poolGroupAccum = new Map();

    // The columns each pool item's table will show, from the checklist just
    // restored -- the same reading _renderPoolColorGroups makes below.
    const poolColumns = new Map();
    const poolColumnsOf = itemName => {
      const key = (itemName || '').trim().toLowerCase();
      if (!poolColumns.has(key)) {
        const axisKey = this._axisKeyForPoolItemNames([itemName]);
        poolColumns.set(key, this._checkedPoolGroupColors(
          this._withSectionColors(poolColorMap.get(key) || [], axisKey), axisKey));
      }
      return poolColumns.get(key);
    };
    const itemSizeKey = c => `${(c.itemName || '').toLowerCase()}|${(c.size || '').toLowerCase()}`;
    // Pool items with a line that already names a colour. A combined line
    // beside those is a draw of its own, not one waiting to be divided.
    const itemsWithColorLines = new Set((components || [])
      .filter(c => c.sourceType === 'POOL' && (c.poolColor || !App.Utils.isCommonColorGroup(c.colorGroup || 'COMMON')))
      .map(itemSizeKey));

    // One saved line as a row of the Common Components table.
    const addCommonRow = (c, colorGroup, qtyPerUnit) => {
      const isLockedPoolColor = c.sourceType === 'POOL' && !App.Utils.isCommonColorGroup(colorGroup);
      this.addComponentRow({
        itemName: c.itemName,
        size: c.size,
        narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration),
        sourceType: c.sourceType,
        qty: c.qty,
        qtyPerUnit,
        color: isLockedPoolColor ? colorGroup : c.color,
        colorScope: isLockedPoolColor ? colorGroup : undefined,
        // The bucket this row drew from has to survive the round trip --
        // without it, reopening a lot and pressing Save with no edits
        // rebuilds the item <option> with no data-pool-color and silently
        // re-attributes the debit (see _buildItemPreselectOption). Every
        // component written before poolColor existed has none, and is
        // unaffected. isLockedPoolColor above is the LEGACY shape, where
        // the bucket was (wrongly) stored as colorGroup; it keeps reading
        // exactly as it did, so no already-saved lot is re-attributed.
        poolColor: c.poolColor,
        poolScope: (!isLockedPoolColor && c.sourceType === 'POOL' && c.poolColor) ? c.poolColor : undefined,
        unit: c.unit
      });
    };

    const commonOverrideComps = this._getCommonItemsWithColorOverride(components || []);
    // Per-color, non-pool-aware, non-override components are collected
    // here rather than placed on a matrix row immediately -- which row
    // each one belongs to is decided AFTER every one has been seen, by
    // _reconstructPerColorRows (see below).
    const mergedRowEntries = [];

    (components || []).forEach(c => {
      const colorGroup = c.colorGroup || 'COMMON';

      // The rate this saved line is rescaled by when a checklist quantity
      // changes later in the edit: its saved qty per unit of the quantity it
      // was scaled from. Left undefined when that quantity is unknown or not
      // positive, so the line keeps its saved figure. It used to be 0 there --
      // and the next checklist edit multiplied the saved figure by 0, which
      // the serializers then dropped as "nothing consumed": the lot lost the
      // line on its next save, silently.
      let derivedQtyPerUnit;
      if (App.Utils.isCommonColorGroup(colorGroup)) {
        if (lotTotalQty > 0) derivedQtyPerUnit = c.qty / lotTotalQty;
      } else {
        const colorQty = this._breakdownQtyForColorGroup(breakdown, colorGroup);
        if (colorQty > 0) derivedQtyPerUnit = c.qty / colorQty;
      }

      const isPoolColorAware = c.sourceType === 'POOL'
        && (poolColorMap.get((c.itemName || '').trim().toLowerCase()) || []).length > 1;

      if (isPoolColorAware) {
        const isCommon = App.Utils.isCommonColorGroup(colorGroup);
        const columns = poolColumnsOf(c.itemName);
        const drawnFrom = String(c.poolColor || '').trim() || (isCommon ? '' : colorGroup);
        const isUndivided = isCommon && !drawnFrom && !itemsWithColorLines.has(itemSizeKey(c));
        // Its own colour's column, else the one named for the row it was
        // drawn from, else every column its colour is part of ("Blue-White"
        // frames under "Blue-White / BCP").
        const named = name => (name ? columns.filter(col => App.Utils.sameColor(col, name)) : []);
        let into = isUndivided ? columns : named(isCommon ? '' : colorGroup);
        if (into.length === 0) into = named(drawnFrom);
        if (into.length === 0 && drawnFrom) into = columns.filter(col => this._matchedColorToken(drawnFrom, col));
        const held = poolGroupAccum.get(itemSizeKey(c));
        const fromFor = col => (drawnFrom && !App.Utils.sameColor(col, drawnFrom) ? drawnFrom : '');
        const taken = held && into.some(col => held.colorsQty[col.toLowerCase()] !== undefined
          && (held.colorsPool[col.toLowerCase()] || '') !== fromFor(col));
        if (into.length === 0 || taken) {
          addCommonRow(c, colorGroup, lotTotalQty > 0 ? c.qty / lotTotalQty : undefined);
          return;
        }

        const key = itemSizeKey(c);
        let entry = held;
        if (!entry) {
          // colorsQtyPerUnit holds each color's OWN derived ratio (see
          // _poolCellQtyPerUnit) -- the shared `qtyPerUnit` alongside it is
          // only ever a fallback for a color this lot has no history for yet
          // (a brand-new column checked mid-edit), not the value actually
          // used to redisplay/recompute any color that DOES have its own
          // entry below.
          // `unit` is the saved line's own, carried back out unchanged by
          // serializePoolColorGroups -- reopening and re-saving a lot must not
          // rewrite what its recorded quantities are measured in.
          entry = { itemName: c.itemName, size: c.size, narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration), sourceType: c.sourceType, colorsQty: {}, colorsPool: {}, colorsQtyPerUnit: {}, qtyPerUnit: derivedQtyPerUnit, unit: c.unit || '' };
          poolGroupAccum.set(key, entry);
        } else if (entry.qtyPerUnit === undefined) {
          entry.qtyPerUnit = derivedQtyPerUnit;
        }
        if (isUndivided) {
          upgradedAny = true;
          entry.qtyPerUnit = derivedQtyPerUnit;
        }
        const shareOf = this._shareAcrossColumns(c.qty, into, breakdown);
        into.forEach(col => {
          const colKey = col.toLowerCase();
          const qty = (entry.colorsQty[colKey] || 0) + shareOf(col);
          entry.colorsQty[colKey] = qty;
          entry.colorsPool[colKey] = fromFor(col);
          // This color's OWN ratio (its qty / this color's own breakdown qty),
          // not whichever color happened to create `entry` first -- two
          // colors of the same pool item can legitimately have been
          // consumed at different rates (rounding, partial batches), and a
          // shared row-level ratio previously made editing one color's
          // checklist Qty silently recompute using a DIFFERENT color's rate.
          //
          // null, not undefined, for a colour whose rate cannot be derived: it
          // tells _poolCellQtyPerUnit "keep this figure as saved" rather than
          // "no history, fall back to the row's rate".
          const made = this._breakdownQtyForColorGroup(breakdown, col);
          entry.colorsQtyPerUnit[colKey] = made > 0 ? qty / made : null;
        });
        return;
      }

      if (commonOverrideComps.includes(c)) {
        upgradedCommonOverride = true;
        const overriddenColors = new Set(
          (components || [])
            .filter(o => o.colorGroup && !App.Utils.isCommonColorGroup(o.colorGroup) &&
              this._itemSlotKey(this._stripColorSubstring(o.itemName || '', o.colorGroup), o.size) === this._itemSlotKey(c.itemName, c.size))
            .map(o => o.colorGroup)
        );
        const fallbackColors = colors.filter(col => !overriddenColors.has(col));
        const perColorQty = fallbackColors.length > 0 ? c.qty / fallbackColors.length : c.qty;
        let row = this.findMatrixRowByDisplayName(c.itemName, c.size || '');
        if (!row) row = this.addMergedMatrixRow({ itemName: c.itemName, size: c.size, narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration), sourceType: c.sourceType });
        fallbackColors.forEach(col => {
          const colIndex = this.getMatrixColumnIndex(col);
          if (colIndex === -1) return;
          const cell = row.children[colIndex];
          this._setMergedCellItem(cell, { itemName: c.itemName, size: c.size, sourceType: c.sourceType, poolColor: c.poolColor, unit: c.unit }, perColorQty, derivedQtyPerUnit);
        });
        return;
      }

      // Which of this lot's own (possibly composite) breakdown colors this
      // component's colorGroup belongs to -- same token-vs-composite
      // matching populateColorMatrixForColors already uses (see
      // _matchedColorToken): a lot's checked color is often a COMPOSITE of
      // the axes it combines ("Blue-White / BCP"), while a saved component
      // is tagged with just ONE axis's own color ("Blue-White"). Matching
      // the whole composite string verbatim (colors.includes(colorGroup))
      // never hits for a composite-color lot, so every one of its per-color
      // components would silently fall through to the addComponentRow
      // branch below instead -- reopening such a lot for Edit made the
      // Per-Color Components table look like it never loaded at all, even
      // though the same lot's fresh-create path
      // (populateColorMatrixForColors) rendered it correctly.
      //
      // A column of the line's own name takes it whole, ahead of any it is
      // only part of: a "B/T GREEN" mudguard belongs to the lot's own
      // "B/T GREEN", not half to its "B/T GREEN / Black" frames.
      const ownColumn = colors.filter(col => App.Utils.sameColor(col, colorGroup));
      const matchedColors = ownColumn.length > 0
        ? ownColumn : colors.filter(col => this._matchedColorToken(colorGroup, col));

      if (App.Utils.isCommonColorGroup(colorGroup) || matchedColors.length === 0) {
        addCommonRow(c, colorGroup, derivedQtyPerUnit);
        return;
      }
      // Explicitly color-tagged, not pool-color-aware: a genuinely
      // different literal item per color (e.g. "Frame---Red" /
      // "Frame---Blue") -- belongs on a merged row, one real item picker
      // per color cell. Which entries share a row is worked out below,
      // once every per-color component has been seen.
      mergedRowEntries.push({ colorGroup, comp: c, matchedColors, derivedQtyPerUnit });
    });

    // Reconstruct rows from every collected per-color component (position
    // across each colour's own list, not just name-stripping -- see
    // _reconstructPerColorRows for why: a "Teddy Basket" can be a literal
    // RED item under colour Blue and a literal BLUE item under colour Red,
    // and name-stripping alone never catches that), then materialize each
    // as one merged matrix <tr>. Every matched composite colour of a cell
    // is filled, not just the first -- both tokens of a composite legitimately
    // apply at once (mirrors populateColorMatrixForColors and
    // save_production's own server-side rule).
    const mergedEntries = mergedRowEntries.map(e => ({
      colorKey: e.colorGroup, itemName: e.comp.itemName || '', size: e.comp.size || '',
      narration: e.comp.narration || '', unit: e.comp.unit || '', qty: e.comp.qty, __src: e
    }));
    this._reconstructPerColorRows(mergedEntries).forEach(rowData => {
      const primary = rowData.cells[0];
      const displayName = this._rowDisplayName(rowData);
      let row = this.findMatrixRowByDisplayName(displayName, rowData.size || '');
      if (!row) row = this.addMergedMatrixRow({ itemName: displayName, size: rowData.size, narration: this._resolveDisplayNarration(primary.itemName, rowData.size, rowData.narration), sourceType: primary.__src.comp.sourceType });
      rowData.cells.forEach(cell => {
        const src = cell.__src;
        // A line saved under one PART of a composite colour ("BCP" on a lot
        // of "Blue-White / BCP" and "Pink-White / BCP" frames) belongs to
        // every column carrying that part -- but it recorded ONE quantity for
        // all of them. Writing that full figure into each column counted it
        // once per column when the lot was saved again, untouched. It is
        // shared out in proportion to each column's own quantity instead,
        // which is what the line's rate gives each column anyway the first
        // time a quantity changes. A line that lands in one column -- every
        // line desktop and the phone save today -- is written as saved.
        // One entry per COLUMN: a colour name on two axes (a Purple frame and
        // a Purple rim) appears twice in the breakdown but is one shared
        // column, and must not be counted as two columns to share across.
        const seenColumns = new Set();
        const cols = src.matchedColors.filter(col => {
          const index = this.getMatrixColumnIndex(col);
          if (index === -1 || seenColumns.has(index)) return false;
          seenColumns.add(index);
          return true;
        });
        const shareOf = this._shareAcrossColumns(src.comp.qty, cols, breakdown);
        cols.forEach(col => {
          const cellEl = row.children[this.getMatrixColumnIndex(col)];
          this._setMergedCellItem(cellEl, { itemName: src.comp.itemName, size: src.comp.size, sourceType: src.comp.sourceType, poolColor: src.comp.poolColor, unit: src.comp.unit }, shareOf(col), src.derivedQtyPerUnit);
        });
      });
    });

    // Seed a table for EVERY pool-color-aware recipe item, not just ones
    // this saved lot happened to use before -- otherwise checking a
    // color belonging to an axis/item this lot never used previously
    // has no table to land in at all.
    if (processId) {
      const recipeRes = await this._fetchProcessComponents(processId);
      const recipeComps = recipeRes.success ? (recipeRes.data || []) : [];
      recipeComps
        .filter(c => c.sourceType === 'POOL' && (!c.colorGroup || App.Utils.isCommonColorGroup(c.colorGroup)))
        .forEach(c => {
          const itemColors = poolColorMap.get((c.itemName || '').trim().toLowerCase()) || [];
          if (itemColors.length <= 1) return;
          const key = `${(c.itemName || '').toLowerCase()}|${(c.size || '').toLowerCase()}`;
          if (!poolGroupAccum.has(key)) {
            // No qty history at all for this item on this lot yet -- fall
            // back to the recipe's own qtyPerUnit (same basis Create mode
            // suggests) so a color checked mid-edit still gets a useful
            // starting estimate via _poolCellQtyPerUnit's row-level
            // fallback, instead of staying permanently blank until the
            // operator types directly into the pool cell.
            poolGroupAccum.set(key, { itemName: c.itemName, size: c.size, narration: this._resolveDisplayNarration(c.itemName, c.size, c.narration), sourceType: c.sourceType, colorsQty: {}, colorsPool: {}, colorsQtyPerUnit: {}, qtyPerUnit: c.qtyPerUnit, unit: c.unit || '' });
          } else {
            // A saved item whose own lines gave no usable rate still needs
            // one for a colour ticked mid-edit -- the recipe's, as above.
            const existing = poolGroupAccum.get(key);
            if (existing.qtyPerUnit === undefined) existing.qtyPerUnit = c.qtyPerUnit;
          }
        });
    }

    this.renderPoolColorGroupsFromAccum(Array.from(poolGroupAccum.values()), poolColorMap);
    this._refreshMatrixColumns();

    if (upgradedAny && upgradedCommonOverride) {
      App.Utils.showToast('This lot had a pool item and a Common item now tracked per-color, both split across its colors as a starting point — adjust each color\'s quantity to match what was actually used, then save.', false);
    } else if (upgradedAny) {
      App.Utils.showToast('This lot had a pool item now tracked per-color, split across its colors as a starting point — adjust each color\'s quantity to match what was actually used, then save.', false);
    } else if (upgradedCommonOverride) {
      App.Utils.showToast('This lot had a Common item that\'s really the same part as one of its per-color siblings — merged into one row, split evenly across colors as a starting point; adjust each color\'s quantity to match what was actually used, then save.', false);
    }
  },

  // Same grouping/rendering as renderPoolColorSplitGroups, but for the
  // Edit Lot path: cells show this lot's actual saved qty per
  // (item, color) instead of a recipe-suggested estimate. `entries` is
  // [{ itemName, size, sourceType, colorsQty: { colorLower: qty } }],
  // built by populateComponentsConsumedDirect from the saved
  // Components Consumed array.
  renderPoolColorGroupsFromAccum(entries, poolColorMap) {
    this._renderPoolColorGroups(entries, poolColorMap, 'edit');
  },

  // Single-quantity mode's rescale of the Common Components table. Same
  // walk as refreshCommonSuggestedQty's, differing only in the multiplier
  // (the plain Qty field rather than the checklist's running total), so
  // both go through _applyQtyPerUnit rather than keeping a second copy of
  // the loop.
  refreshSuggestedComponentQty() {
    this._applyQtyPerUnit('#productionComponentsBody tr',
      toNumber(document.getElementById('productionQty')?.value) || 0);
  },

  clearComponentsTable() {
    const tbody = document.getElementById('productionComponentsBody');
    if (!tbody) return;
    tbody.querySelectorAll('tr').forEach(row => this.destroyComponentItemSelect2(row));
    tbody.innerHTML = '';
  },

  // `poolColor` is the bucket a POOL row draws from (see _pool_bucket_color
  // server-side). It has to survive into the rebuilt <option>, or reopening
  // a saved lot and pressing Save with no edits would drop it and silently
  // re-attribute that lot's consumption to the lot's own color.
  _buildItemPreselectOption(itemName, size, sourceType, poolColor) {
    if (!itemName) return '';
    if (sourceType === 'POOL') {
      const bucket = String(poolColor || '').trim();
      const attr = bucket ? ` data-pool-color="${escapeHtml(bucket)}"` : '';
      const label = bucket ? `${itemName} · ${bucket}` : itemName;
      return `<option value="pool:${escapeHtml(itemName)}" selected data-name="${escapeHtml(itemName)}"${attr}>${escapeHtml(label)}</option>`;
    }
    const items = App.State.globalItems || [];
    const matchIdx = items.findIndex(item =>
      App.Utils.sameText(item.name, itemName) && (App.Utils.sameText(size || '', item.size || '') || (!size && !item.size))
    );
    if (matchIdx >= 0) {
      const item = items[matchIdx];
      const label = `${item.name}${item.size ? ` [${item.size}]` : ''}`;
      return `<option value="${matchIdx}" selected data-name="${escapeHtml(item.name)}">${escapeHtml(label)}</option>`;
    }
    const label = `${itemName}${size ? ` [${size}]` : ''}`;
    return `<option value="custom:${escapeHtml(itemName)}" selected data-name="${escapeHtml(itemName)}">${escapeHtml(label)}</option>`;
  },

  // `comp.colorScope`, when set, locks this row's Color field AND becomes
  // this row's colorGroup on save (see _readProdComponentRow, which reads
  // it via dataset.colorScope) -- i.e. it declares which of the LOT's own
  // output colors this consumption belongs to. Only a caller that means
  // that may set it; populateComponentsConsumedDirect does, reconstructing
  // a saved lot's stored colorGroup.
  //
  // `comp.poolScope` locks the same field for DISPLAY only, and says
  // nothing about the lot's output colors: it marks a POOL row whose
  // Warehouse Pool bucket is fixed because the item exists in exactly one
  // color. The bucket itself rides on `comp.poolColor` into the item
  // <option> (_buildItemPreselectOption) and is read back from there. The
  // two must not be conflated -- doing so is what silently dropped every
  // such component; see populateCommonComponentsFromProcess.
  addComponentRow(comp = null) {
    const tbody = document.getElementById('productionComponentsBody');
    if (!tbody) return;

    const rowId = this._nextRowId('prod_comp_row_');
    const itemName = (comp && comp.itemName) || '';
    const size = (comp && comp.size) || '';
    const narration = (comp && comp.narration) || '';
    const sourceType = (comp && comp.sourceType === 'POOL') ? 'POOL' : 'ITEM';
    const color = (comp && comp.color) || '';
    const colorScope = (comp && comp.colorScope) || '';
    const poolScope = (comp && comp.poolScope) || '';
    // comp === null means a brand-new row from "+ Add Component" -- no
    // recipe or saved data behind it. Assume it consumes 1 unit of itself
    // per unit of lot output (same shape as a qtyPerUnit=1 recipe row) so
    // it starts pre-filled at the current lot qty/color total instead of
    // blank, and keeps auto-tracking that total afterward via
    // _applyQtyPerUnit -- same as every recipe-derived row. Any other
    // caller passing a comp object (even with qtyPerUnit undefined, e.g. a
    // saved lot's recorded consumption) keeps its exact prior blank/fixed-
    // qty behavior; that data is real and must not be silently overwritten
    // by a recompute.
    const qtyPerUnit = comp === null ? 1 : (comp && comp.qtyPerUnit);
    const manualMultiplier = comp === null ? this._currentComponentQtyMultiplier() : 0;
    const qty = comp === null
      ? this.formatQty(manualMultiplier > 0 ? manualMultiplier * qtyPerUnit : qtyPerUnit)
      : (comp && comp.qty !== undefined ? this.formatQty(comp.qty) : '');
    const qtyPerUnitAttr = (qtyPerUnit !== undefined) ? `data-qty-per-unit="${qtyPerUnit}"` : '';
    const unitAttr = (comp && comp.unit) ? ` data-unit="${escapeHtml(comp.unit)}"` : '';
    const colorScopeAttr = colorScope ? ` data-color-scope="${escapeHtml(colorScope)}"` : '';
    const preSelectedOption = this._buildItemPreselectOption(itemName, size, sourceType, comp && comp.poolColor);
    const colorReadonlyAttrs = (colorScope || poolScope)
      ? ' readonly title="This item only exists in this one Warehouse Pool color — fixed automatically"'
      : '';

    const rowHtml = `
      <tr id="${rowId}" ${qtyPerUnitAttr}${unitAttr}${colorScopeAttr}>
        ${this._dragCellHtml()}
        <td>
          <select class="form-select prod-comp-item-select" required>
            <option value=""></option>
            ${preSelectedOption}
          </select>
        </td>
        <td><input type="text" class="form-control prod-comp-size" value="${escapeHtml(size)}" placeholder="-" onchange="App.Production.handleProdSizeChange(this)"></td>
        <td><input type="text" class="form-control prod-comp-narration" value="${escapeHtml(narration)}" placeholder="-"${this._narrationInputAttrs(sourceType)}></td>
        <td><input type="text" class="form-control prod-comp-color" list="colorList" value="${escapeHtml(color)}" placeholder="All colors"${colorReadonlyAttrs}></td>
        <td>
          <select class="form-select prod-comp-source" onchange="App.Production.handleSourceChange(this)">
            <option value="ITEM" ${sourceType === 'ITEM' ? 'selected' : ''}>Item (Stock)</option>
            <option value="POOL" ${sourceType === 'POOL' ? 'selected' : ''}>Pool (Warehouse)</option>
          </select>
        </td>
        <td><input type="number" class="form-control text-end prod-comp-qty" min="0" step="any" value="${qty}" required></td>
        <td class="prod-comp-available text-muted small">-</td>
        <td class="text-center"><button type="button" class="btn btn-outline-danger btn-sm" onclick="App.Production.removeComponentRow('${rowId}')">✕</button></td>
      </tr>
    `;
    tbody.insertAdjacentHTML('beforeend', rowHtml);
    this.initComponentItemSelect2(document.getElementById(rowId));
    this._initRowSorting(tbody);
    this._ensureManualQtyTracking();
  },

  removeComponentRow(rowId) {
    const row = document.getElementById(rowId);
    if (row) {
      this.destroyComponentItemSelect2(row);
      row.remove();
    }
  },

  handleSourceChange(selectEl) {
    const row = selectEl.closest('tr');
    this._syncNarrationEditability(row);
    const itemSelect = row?.querySelector('.prod-comp-item-select');
    if (itemSelect && window.jQuery?.fn?.select2) window.jQuery(itemSelect).val(null).trigger('change');
    const sizeInput = row?.querySelector('.prod-comp-size');
    if (sizeInput) sizeInput.value = '';
    this.refreshPoolAvailability();
  },

  initComponentItemSelect2(rowEl) {
    this._wireItemSelect2(rowEl?.querySelector('.prod-comp-item-select'));
  },

  // Searchable Select2 for ONE color cell's item picker inside a merged
  // matrix row (see addMergedMatrixRow) -- every color column gets its own
  // picker since each color secretly uses a different real item.
  initMergedCellItemSelect2(selectEl) {
    this._wireItemSelect2(selectEl);
  },

  // The item a component picker holds and the size its row gives it, or
  // null for an empty picker.
  _pickedItemOf(selectEl) {
    const opt = selectEl ? selectEl.options[selectEl.selectedIndex] : null;
    if (!opt || !opt.value) return null;
    return {
      name: (opt.dataset.name || opt.textContent || '').trim(),
      size: selectEl.closest('tr')?.querySelector('.prod-comp-size')?.value.trim() || ''
    };
  },

  _itemHasSize(name, size) {
    return (App.State.globalItems || []).some(it =>
      App.Utils.sameText(it.name, name) && App.Utils.sameText(it.size || '', size || ''));
  },

  // What a pick in a component row does to the row's Size and Unit.
  //
  // Size: an item picked from the list IS that item in that size -- the
  // list shows Items Master as "Name [size]", one option per size -- so the
  // row takes the picked size, as the phone's Change does (mobile.js
  // changeMaterial). The box used to be filled only when empty, so swapping
  // a recipe row's item kept the size of the item it replaced:
  // "PEDAL-BLACK---STEEL BALL-20"" was saved as size GENERAL, a pair Items
  // Master does not have, and Stock took those pedals off no row at all
  // (5 lots, 17-21/11/2026). A merged row shares one size box among its
  // colour cells, so there the box changes only when the picked item does
  // not exist in it. A name typed in full names no size: the box stays
  // when the item has that size, and otherwise takes the item's. A Pool
  // row (a bucket has no size) and a name Items Master does not know only
  // fill an empty box, as before.
  //
  // Unit: the recipe's unit stays with the quantity while the new item is
  // kept in the same base unit as the one it replaced, and is dropped
  // otherwise, so the number is read in the new item's own base unit -- the
  // phone's rule (_unitAfterChange). Carried over, 2 Gross of spokes became
  // 2 Gross of an item kept in Pcs.
  _sizeAndUnitAfterPick(row, selectEl, sizeInput, data, replaced) {
    const isPoolRow = row?.querySelector('.prod-comp-source')?.value === 'POOL';
    const name = String(data._itemName || data.text || '').trim();
    const picked = String(data._size || '');
    const listed = /^item:\d+$/.test(String(data.id || ''));
    const known = !isPoolRow && !data.newTag && String(data.id || '').startsWith('item:');
    if (sizeInput) {
      const current = sizeInput.value.trim();
      if (!current) {
        sizeInput.value = picked;
      } else if (known && !App.Utils.sameText(current, picked)) {
        const keep = (listed && row?.dataset.merged !== 'true')
          ? false
          : this._itemHasSize(name, current);
        if (!keep) sizeInput.value = picked;
      }
    }
    const holder = row?.dataset.merged === 'true' ? selectEl.closest('td') : row;
    if (isPoolRow || !replaced || !holder || !holder.dataset.unit) return;
    const unitOf = (n, s) => String(this._resolveDisplayUnit(n, s) || '').trim().toLowerCase();
    const before = unitOf(replaced.name, replaced.size);
    const after = unitOf(name, sizeInput ? sizeInput.value.trim() : '');
    if (!before || before !== after) delete holder.dataset.unit;
  },

  _wireItemSelect2(selectEl) {
    if (!selectEl || !window.jQuery?.fn?.select2) return;

    const $select = window.jQuery(selectEl);
    const PAGE_SIZE = 40;
    const $parentModal = $select.closest('.modal');

    $select.select2({
      placeholder: 'Search or type an item/pool name...',
      width: '100%',
      tags: true,
      dropdownParent: $parentModal.length ? $parentModal : window.jQuery(document.body),
      ajax: {
        delay: 150,
        data(params) { return { q: params.term || '', page: params.page || 1 }; },
        transport(params, success) {
          const q = (params.data.q || '').trim();
          const page = params.data.page || 1;
          const isPool = selectEl.closest('tr')?.querySelector('.prod-comp-source')?.value === 'POOL';
          // A POOL row picks a BUCKET, not just an item: the same physical
          // Mudguard exists in the pool once per color, and which of those
          // a lot draws from is what the debit lands on. Listing bare item
          // names (the old behavior, kept as the fallback below) left the
          // operator no way to say -- and no way to see that a color they
          // wanted has nothing in it. Falls back when the cache has not
          // been filled yet, so the picker is never empty.
          const buckets = App.Production._poolBuckets || [];
          const items = isPool
            ? (buckets.length > 0
              ? buckets
              : App.Process.getDistinctOutputItemNames().map(name => ({ name, size: '' })))
            : (App.State.globalItems || []);
          const start = (page - 1) * PAGE_SIZE;

          // Searched against the SAME string the row displays, not just the
          // raw fields. _poolBucketLabel renders "Name [14 inch] · Black", while
          // this used to match on "Name 14 inch Black" -- so an operator typing
          // (or pasting) an item exactly as the list shows it produced tokens
          // "[14" and "inch]" that appear nowhere in the haystack, and
          // matchesKeywords requires EVERY token. The picker answered "No
          // results found" for an item sitting in the list right above it.
          const searchText = item => `${item.name} ${item.size || ''} ${item.color || ''} ${App.Production._poolBucketLabel(item)}`;
          const pool = q
            ? items.map((item, idx) => ({ idx, item })).filter(({ item }) => App.Utils.matchesKeywords(searchText(item), q))
            : items.map((item, idx) => ({ idx, item }));

          const pageItems = pool.slice(start, start + PAGE_SIZE);
          success({
            results: pageItems.map(({ idx, item }) => ({
              id: (isPool ? 'pool:' : 'item:') + idx,
              // Color is appended with a separator rather than a second
              // bracket: brackets already mean SIZE everywhere in this
              // form, and two of them side by side read as two sizes.
              text: App.Production._poolBucketLabel(item),
              _itemName: item.name, _size: item.size || '', _poolColor: item.color || ''
            })),
            pagination: { more: (start + PAGE_SIZE) < pool.length }
          });
        },
        processResults(data) { return data; }
      },
      createTag(params) {
        const term = (params.term || '').trim();
        if (!term) return null;
        const isPool = selectEl.closest('tr')?.querySelector('.prod-comp-source')?.value === 'POOL';
        const items = isPool
          ? App.Process.getDistinctOutputItemNames().map(name => ({ name, size: '' }))
          : (App.State.globalItems || []);
        const existing = items.find(it => App.Utils.sameText(it.name, term));
        if (existing) {
          return { id: (isPool ? 'pool:' : 'item:') + existing.name, text: `${existing.name}${existing.size ? ` [${existing.size}]` : ''}`, _itemName: existing.name, _size: existing.size || '' };
        }
        return { id: 'custom:' + term, text: term, newTag: true, _itemName: term, _size: '' };
      }
    });

    // The item this picker held before a pick replaces it, read while it is
    // still selected: the row's unit was written for that item.
    $select.on('select2:selecting', function () {
      selectEl._replacedItem = App.Production._pickedItemOf(selectEl);
    });

    $select.on('select2:select', function (e) {
      const data = e.params.data;
      const opt = selectEl.options[selectEl.selectedIndex];
      if (opt) {
        opt.dataset.name = data._itemName || data.text;
        // Which pool bucket this row draws from, when the operator picked
        // one. Read straight back out by serializeColorMatrix -- see
        // production_service._pool_bucket_color for what the server does
        // with it. Blank for an ITEM row and for a free-typed pool name.
        if (data._poolColor) opt.dataset.poolColor = data._poolColor;
        else delete opt.dataset.poolColor;
      }

      const row = selectEl.closest('tr');
      const sizeInput = row?.querySelector('.prod-comp-size');
      const replaced = selectEl._replacedItem || null;
      selectEl._replacedItem = null;
      App.Production._sizeAndUnitAfterPick(row, selectEl, sizeInput, data, replaced);
      // Narration is shown/autofilled from Item Master for this exact
      // item+size, matching what a recipe's own component rows already
      // get -- see _refillNarrationForRow. No-ops for a Pool row (no Item
      // Master entry to look up). selectEl (not just the row) is passed
      // explicitly since a merged row's color cells each have their own
      // item-select sharing one row-level Narration field.
      App.Production._refillNarrationForRow(row, selectEl);
      App.Production.refreshPoolAvailability();
    });
  },

  destroyComponentItemSelect2(rowEl) {
    if (!rowEl || !window.jQuery?.fn?.select2) return;
    rowEl.querySelectorAll('.prod-comp-item-select').forEach(selectEl => {
      const $select = window.jQuery(selectEl);
      if ($select.data('select2')) $select.select2('destroy');
    });
  },

  async refreshPoolAvailability() {
    const processId = document.getElementById('productionProcessId')?.value;

    try {
      const [wipRes, stockRes, poolRes] = await Promise.all([
        processId ? Api.call('getProcessWipData', processId) : Promise.resolve({ success: true, data: [] }),
        Api.call('getStockData'),
        // The colour buckets the per-colour tables' stock line reads (see
        // refreshColorStock). Cached for this form load, so no second fetch;
        // its failure costs that line only, not the hints above it.
        this._fetchWarehousePoolData().catch(() => null)
      ]);
      const wip = wipRes.success ? (wipRes.data || []) : [];
      const stock = stockRes.success ? (stockRes.data || []) : [];
      if (stockRes.success) {
        App.State.globalStock = stock;
        // filteredStock is the STOCK TAB's own view, and it has to be
        // re-pointed at this freshly loaded array (its old entries are
        // objects from the array just replaced). Re-derived through Stock's
        // own predicate rather than reset to "everything": this fires
        // whenever the operator touches a component row in the Production
        // Lot form, and blanket-resetting it wiped an active Stock search
        // out from under a tab they were not even looking at.
        if (typeof App.Stock !== 'undefined' && typeof App.Stock.recomputeFiltered === 'function') {
          App.Stock.recomputeFiltered();
        } else {
          App.State.filteredStock = [...stock];
        }
      }

      document.querySelectorAll('#productionComponentsBody tr').forEach(row => {
        const sourceSel = row.querySelector('.prod-comp-source');
        const availEl = row.querySelector('.prod-comp-available');
        if (!sourceSel || !availEl) return;

        const itemSelect = row.querySelector('.prod-comp-item-select');
        const itemOpt = itemSelect ? itemSelect.options[itemSelect.selectedIndex] : null;
        const itemName = (itemOpt?.dataset.name || itemOpt?.textContent || '').trim().toLowerCase();
        const size = row.querySelector('.prod-comp-size')?.value.trim().toLowerCase();

        if (sourceSel.value === 'POOL') {
          const entry = wip.find(w => w.outputItemName.toLowerCase() === itemName);
          availEl.innerText = entry ? `${this.formatQty(entry.availableQty)} avail. (Pool)` : '0 avail. (Pool)';
        } else {
          const entry = stock.find(s => s.name.toLowerCase() === itemName && (!size || (s.size || '').toLowerCase() === size));
          availEl.innerText = entry ? `${this.formatQty(entry.currentStock)} avail.` : '0 avail.';
        }
      });

      this._colorStockData = {
        stock: stockRes.success ? stock : null,
        poolAvail: (poolRes && poolRes.success) ? this._poolAvailByItemColor(poolRes.data || []) : null
      };
      this._bindColorStockRefresh();
      this.refreshColorStock();
    } catch (err) {
      // Ignored -- availability hints are advisory, not blocking.
    }

    // Same advisory hint, one level up: the Colors to Produce checklist's
    // own per-color availability. Kept here (rather than only at render
    // time) so it stays in step with the component rows' hints, and so a
    // checklist row backed by a plain ITEM input picks up the Stock this
    // call just loaded. Never throws -- see its own catch.
    await this.refreshColorChecklistAvailability(processId);
  },

  // ── Stock in the per-colour tables ─────────────────────────────────────
  // Under every quantity of the Per-Color Components table and of the
  // Per-Process Pool tables: what the source that cell draws on holds now.
  // For an Item row that is the Stock page's figure. For a Pool row it is
  // the Warehouse Pool bucket the save draws from: its picked bucket, else
  // its column (production_service._pool_bucket_color). The line turns red
  // below zero, or when the source can't cover what the whole lot needs
  // from it: every colour of both tables and the Common table together, as
  // the save sends them. It only warns, like this form's other hints: a lot
  // short of stock still saves.
  //
  // A lot takes its materials out of Stock and the Pool only once it is
  // Completed (stock_service._PRODUCTION_CONSUMED_SQL,
  // _validate_pool_availability). For a new lot or an open one, the figure
  // is all there is to draw on. For a Completed lot being edited, it is
  // what is left AFTER this lot, so only a need above what the lot already
  // used can be short. A lot received in part has used a share of its
  // materials colour by colour (lot_receipts), which this form can't know,
  // so there only a figure below zero is flagged.
  //
  // Reads only what refreshPoolAvailability last loaded, so it is cheap
  // enough to run on every keystroke in the tables.
  _colorStockData: null,

  // Which source one component line draws on, keyed as the save groups its
  // needs: an Item by name and size, a Pool line by name and bucket ('' for
  // COMMON or blank, which draws on the item's total).
  _stockSourceOf(line) {
    const name = String((line && line.itemName) || '').trim();
    if (!name) return null;
    if (String(line.sourceType || '').trim().toUpperCase() === 'POOL') {
      const bucket = String(line.poolColor || line.colorGroup || '').trim();
      const scoped = bucket !== '' && bucket.toUpperCase() !== 'COMMON';
      return {
        pool: true,
        name,
        bucket: scoped ? bucket : '',
        key: `pool|${name.toLowerCase()}|${scoped ? bucket.toLowerCase() : ''}`
      };
    }
    const size = String(line.size || '').trim();
    return { pool: false, name, size, key: `item|${name.toLowerCase()}|${size.toLowerCase()}` };
  },

  // A line's quantity in the unit its source counts in: the item's Base
  // Unit, by the save's own rule (App.Utils.baseUnitsPer), or pieces for a
  // Pool line, as warehouse_service.pool_component_qty has it. A unit that
  // can't be converted is taken as entered, as there.
  _qtyInStockUnit(line) {
    const qty = toNumber(line.qty);
    const unit = String(line.unit || '').trim();
    if (!unit || !qty || typeof App.Utils.baseUnitsPer !== 'function') return qty;
    const isPool = String(line.sourceType || '').trim().toUpperCase() === 'POOL';
    const item = typeof App.Utils.findItemRecord === 'function'
      ? App.Utils.findItemRecord(line.itemName, isPool ? '' : line.size)
      : null;
    const per = App.Utils.baseUnitsPer(unit, isPool ? App.Utils.poolUnitItem(item) : item);
    return (per === null || !Number.isFinite(per)) ? qty : qty * per;
  },

  // What the lot being edited has already taken from each source, and
  // whether a shortfall can be judged at all (see the block above).
  _editedLotDraw() {
    const drawn = new Map();
    const rowIdx = document.getElementById('productionRowIdx')?.value;
    if (!rowIdx) return { judged: true, completed: false, partReceived: false, drawn };
    const lot = (App.State.globalProduction || []).find(p => String(p.rowIdx) === String(rowIdx));
    if (!lot) return { judged: false, completed: false, partReceived: false, drawn };
    // The SAVED status, which is what Stock and the Pool reflect now,
    // whatever the form's Status box has been changed to since.
    const completed = String(lot.status || '').trim().toLowerCase() === 'completed';
    if (!completed) {
      const partReceived = (Number(lot.receivedQty) || 0) > 0;
      return { judged: !partReceived, completed: false, partReceived, drawn };
    }
    // Its materials from the lot the form was opened with, if the list has
    // been read again since: a listed lot carries none.
    const opened = this._formLot;
    const whole = lot.brief && opened && String(opened.rowIdx) === String(rowIdx) ? opened : lot;
    (whole.componentsConsumed || []).forEach(c => {
      const src = this._stockSourceOf(c);
      if (src) drawn.set(src.key, (drawn.get(src.key) || 0) + this._qtyInStockUnit(c));
    });
    return { judged: true, completed: true, partReceived: false, drawn };
  },

  // { qty } held by one source, or { missing } when that can't be said:
  // 'unloaded' when its list failed to load, 'unlisted' for an Item with no
  // row on the Stock page (which shows no figure for it either).
  _onHandFor(src, data) {
    if (src.pool) {
      if (!data.poolAvail) return { missing: 'unloaded' };
      const colorMap = data.poolAvail.get(src.name.toLowerCase());
      // No bucket of it anywhere means nothing to draw on, which is what the
      // save reads too.
      if (!colorMap) return { qty: 0 };
      if (!src.bucket) return { qty: colorMap.inStock };
      return { qty: this._poolAvailForColor(colorMap, src.bucket) || 0, coming: this._poolComingForColor(colorMap, src.bucket) };
    }
    if (!data.stock) return { missing: 'unloaded' };
    const entry = data.stock.find(s =>
      App.Utils.sameText(s.name, src.name) && App.Utils.sameText(s.size || '', src.size));
    return entry ? { qty: Number(entry.currentStock) || 0 } : { missing: 'unlisted' };
  },

  _selectedItemOption(selectEl) {
    if (!selectEl || selectEl.value === '') return null;
    return selectEl.options[selectEl.selectedIndex] || null;
  },

  // Every quantity cell of the two per-colour tables, with the line it saves
  // as: the reads serializeColorMatrix and serializePoolColorGroups make,
  // cell by cell and blank cells included, so a cell shows what it can draw
  // on before a quantity is typed. `line` is null where no item is picked.
  _colorStockCells() {
    const cells = [];
    const nameOf = opt => (opt ? (opt.dataset.name || opt.textContent || '').trim() : '');
    const headerColors = this.getMatrixColors();
    $$('#productionColorMatrixBody tr').forEach(row => {
      const isMerged = row.dataset.merged === 'true';
      const size = row.querySelector('.prod-comp-size')?.value.trim() || '';
      const sourceType = row.querySelector('.prod-comp-source')?.value === 'POOL' ? 'POOL' : 'ITEM';
      const rowOpt = isMerged ? null : this._selectedItemOption(row.querySelector('.prod-comp-item-select'));
      headerColors.forEach(({ color, index }) => {
        const td = row.children[index];
        const input = td?.querySelector('.matrix-qty');
        if (!input) return;
        const opt = isMerged ? this._selectedItemOption(td.querySelector('.prod-comp-item-select')) : rowOpt;
        const itemName = nameOf(opt);
        cells.push({
          td,
          input,
          line: itemName ? {
            itemName,
            size,
            sourceType,
            colorGroup: color,
            poolColor: sourceType === 'POOL' ? (opt.dataset.poolColor || '') : ''
          } : null
        });
      });
    });
    $$('#productionPoolColorGroupsContainer tbody tr').forEach(row => {
      const itemName = nameOf(this._selectedItemOption(row.querySelector('.prod-comp-item-select')));
      const size = row.querySelector('.prod-comp-size')?.value.trim() || '';
      row.querySelectorAll('.pool-group-qty').forEach(input => {
        const td = input.closest('td');
        if (!td) return;
        cells.push({
          td,
          input,
          // No picked bucket: these tables draw on their column's own colour.
          line: itemName ? { itemName, size, sourceType: 'POOL', colorGroup: input.dataset.color || '', poolColor: '' } : null
        });
      });
    });
    return cells;
  },

  refreshColorStock() {
    const data = this._colorStockData;
    if (!data) return;
    const cells = this._colorStockCells();
    if (cells.length === 0) return;

    const need = new Map();
    [
      ...this.serializeComponentsConsumed(),
      ...this.serializeColorMatrix(),
      ...this.serializePoolColorGroups()
    ].forEach(line => {
      const src = this._stockSourceOf(line);
      if (src) need.set(src.key, (need.get(src.key) || 0) + this._qtyInStockUnit(line));
    });
    const lot = this._editedLotDraw();

    cells.forEach(({ td, input, line }) => {
      let el = td.querySelector('.matrix-stock');
      const src = this._stockSourceOf(line);
      const onHand = src ? this._onHandFor(src, data) : { missing: 'unloaded' };
      if (onHand.missing === 'unloaded') {
        if (el) el.remove();
        return;
      }
      if (!el) {
        el = document.createElement('div');
        el.className = 'matrix-stock';
        input.insertAdjacentElement('afterend', el);
      }
      const label = src.pool ? 'Pool' : 'Stock';
      if (onHand.missing === 'unlisted') {
        el.textContent = `${label} –`;
        el.title = `${src.name}${src.size ? ` ${src.size}` : ''} has no row on the Stock page, so there is no figure to show.`;
        this._toneColorStock(el, '');
        return;
      }
      const qty = onHand.qty;
      const coming = onHand.coming ? onHand.coming.qty : 0;
      const needed = need.get(src.key) || 0;
      const used = lot.drawn.get(src.key) || 0;
      const shortBy = lot.judged ? needed - used - qty : 0;
      // "Pool 0 +50": 50 more in lots still being made. The cell is too
      // narrow for _availText's words; the tooltip names the lots.
      el.textContent = `${label} ${this.formatQty(qty)}${coming > 0 ? ` +${this.formatQty(coming)}` : ''}`;
      el.title = this._colorStockTitle(src, qty, { needed, used, shortBy, lot });
      if (coming > 0) el.title += ` ${this._comingLotsText(onHand.coming.lots)}.`;
      const missing = Math.max(-qty, shortBy);
      this._toneColorStock(el, missing <= 0.0001 ? '' : (missing <= coming + 0.0001 ? 'waiting' : 'short'));
    });
  },

  _colorStockTitle(src, qty, { needed, used, shortBy, lot }) {
    const fmt = v => this.formatQty(v);
    const parts = [];
    if (src.pool) {
      parts.push(`Warehouse Pool, ${src.name} — ${src.bucket || 'all colours'}: ${fmt(qty)} available.`);
    } else {
      const record = typeof App.Utils.findItemRecord === 'function' ? App.Utils.findItemRecord(src.name, src.size) : null;
      parts.push(`${src.name}${src.size ? ` ${src.size}` : ''}: ${fmt(qty)} ${(record && record.baseUnit) || 'Pcs'} in stock.`);
    }
    if (qty < -0.0001) parts.push('Below zero.');
    if (lot.partReceived) {
      parts.push('Part of this lot is received, so some of what it uses is already out of this figure.');
    } else if (lot.judged) {
      if (needed > 0) parts.push(`This lot uses ${fmt(needed)} of it in all.`);
      if (used > 0) parts.push(`This lot is Completed: the ${fmt(used)} it had used is already out of this figure.`);
      if (shortBy > 0.0001) parts.push(`Short by ${fmt(shortBy)}.`);
    }
    return parts.join(' ');
  },

  // 'short' in red; 'waiting', when lots still being made cover it, in amber.
  _toneColorStock(el, tone) {
    el.classList.toggle('text-danger', tone === 'short');
    el.classList.toggle('is-coming', tone === 'waiting');
    el.classList.toggle('fw-bold', tone !== '');
    el.classList.toggle('text-muted', tone === '');
  },

  // Once per form element, delegated, so rows and columns built later are
  // covered. It runs after the target's own handler, and a colour's Qty
  // refills its column's cells synchronously (onColorQtyChanged), so the
  // need read here is the new one. Only edits that can change a need or a
  // source count: the colour checklist and the three component tables, not
  // every keystroke in Remarks.
  _bindColorStockRefresh() {
    const form = document.getElementById('productionForm');
    if (!form || form._colorStockBound) return;
    form._colorStockBound = true;
    const refresh = e => {
      if (!e.target?.closest?.('#productionColorChecklist, #productionComponentsBody, #productionColorMatrixBody, #productionPoolColorGroupsContainer')) return;
      this.refreshColorStock();
    };
    form.addEventListener('input', refresh);
    form.addEventListener('change', refresh);
  },

  // Fired when a component row's Size is typed/changed by hand (the Item
  // picker itself only carries a name, so Size is this row's own
  // free-text field, not a per-item dropdown). Re-syncs Narration to Item
  // Master for this exact item+size, same as picking the item fresh
  // would, then refreshes the availability hint as before.
  handleProdSizeChange(input) {
    this._refillNarrationForRow(input?.closest('tr'));
    this.refreshPoolAvailability();
  },

  // Looks up this row's current item+size in Item Master and syncs its
  // Narration field to match. No-ops for a Pool-sourced row (Warehouse
  // Pool output items have no Item Master entry/narration of their own)
  // and for a row with no narration input at all (e.g. a Per-Process Pool
  // Components row). `itemSelect`, if given, is used instead of the row's
  // own (first) item-select -- required for a merged matrix row, where
  // every color cell has its OWN item-select but they all share this one
  // row-level Narration field; without it, picking the 2nd+ color cell's
  // item would always re-derive Narration from the 1st cell instead of
  // the one actually just changed.
  _refillNarrationForRow(row, itemSelect) {
    if (!row) return;
    const narrationInput = row.querySelector('.prod-comp-narration');
    if (!narrationInput) return;
    const sourceSel = row.querySelector('.prod-comp-source');
    if (sourceSel && sourceSel.value === 'POOL') return;

    const selectEl = itemSelect || row.querySelector('.prod-comp-item-select');
    const itemOpt = selectEl ? selectEl.options[selectEl.selectedIndex] : null;
    const itemName = (itemOpt?.dataset.name || itemOpt?.textContent || '').trim();
    if (!itemName) return;

    const size = row.querySelector('.prod-comp-size')?.value.trim() || '';
    const match = (App.State.globalItems || []).find(it =>
      App.Utils.sameText(it.name, itemName) && App.Utils.sameText(it.size || '', size));
    narrationInput.value = (match && match.narration) || '';
  },

  _readProdComponentRow(row) {
    const itemSelect = row.querySelector('.prod-comp-item-select');
    if (!itemSelect || itemSelect.value === '') return null;
    const itemOpt = itemSelect.options[itemSelect.selectedIndex];
    const itemName = (itemOpt.dataset.name || itemOpt.textContent || '').trim();
    if (!itemName) return null;

    return {
      itemName,
      size: row.querySelector('.prod-comp-size')?.value.trim() || '',
      narration: row.querySelector('.prod-comp-narration')?.value.trim() || '',
      color: row.querySelector('.prod-comp-color')?.value.trim() || '',
      sourceType: row.querySelector('.prod-comp-source')?.value === 'POOL' ? 'POOL' : 'ITEM',
      qty: toNumber(row.querySelector('.prod-comp-qty')?.value),
      // Same picker as the matrix, so a Common row can name its bucket
      // too. This is what makes an off-recipe pool item debit the color it
      // actually came from: colorGroup here is COMMON, which the server
      // reads as "draw against the item's total" and settles by a greedy
      // drain across arbitrary buckets. The free-text Color field beside
      // it is NOT this -- it stays the descriptive value it has always
      // been, so no existing lot is re-attributed.
      poolColor: itemOpt.dataset.poolColor || '',
      colorGroup: row.dataset.colorScope || 'COMMON',
      unit: row.dataset.unit || ''
    };
  },

  serializeComponentsConsumed() {
    const components = [];
    document.querySelectorAll('#productionComponentsBody tr').forEach(row => {
      const comp = this._readProdComponentRow(row);
      if (comp) components.push(comp);
    });
    return components;
  },

  // Adaptation: reads c.contractorName, not source's c.name -- see this
  // file's module header / contractor.js's own header for the full story.
  initContractorSelect2(currentValue) {
    const selectEl = document.getElementById('productionAssignedTo');
    if (!selectEl || !window.jQuery?.fn?.select2) return;

    const $select = window.jQuery(selectEl);
    if ($select.data('select2')) $select.select2('destroy');
    // The blank choice comes first: without one the browser picks the first
    // contractor in the list, and a form left alone saves that one.
    selectEl.innerHTML = '<option value=""></option>';

    if (currentValue) selectEl.add(new Option(App.Utils.formatNameCase(currentValue), currentValue, true, true));

    const $parentModal = $select.closest('.modal');

    $select.select2({
      placeholder: 'Search or type a contractor/staff name...',
      width: '100%',
      tags: true,
      allowClear: true,
      matcher: App.Utils.select2Matcher,
      dropdownParent: $parentModal.length ? $parentModal : window.jQuery(document.body),
      data: (App.State.globalContractors || []).map(c => ({ id: c.contractorName, text: App.Utils.formatNameCase(c.contractorName) })),
      createTag(params) {
        const term = (params.term || '').trim();
        if (!term) return null;
        const existing = (App.State.globalContractors || []).find(c => App.Utils.sameText(c.contractorName, term));
        if (existing) return { id: existing.contractorName, text: App.Utils.formatNameCase(existing.contractorName) };
        return { id: term, text: term, newTag: true };
      }
    });

    let handlingChange = false;
    $select.off('change.prodAssignedTo').on('change.prodAssignedTo', async () => {
      if (handlingChange) return;
      handlingChange = true;
      Promise.resolve().then(() => { handlingChange = false; });
      // A fresh contractor pick means whatever Extra Charge was showing
      // belonged to the PREVIOUS contractor -- reset to that contractor's
      // own list (no preselect) before refreshing the Payable preview,
      // so it never briefly reads a stale/foreign radio's amount.
      await this.refreshExtraChargeOptions(document.getElementById('productionAssignedTo')?.value);
      this.refreshPayableHint();
    });
  },

  // Populates the per-lot Extra Charge radio group (Layer 2) with
  // whichever service types/charges THIS contractor's own rate card
  // lists -- every contractor can offer a different set, so this refetches
  // on every contractor change rather than showing one shared list.
  // preselectServiceType/preselectAmount restore a saved lot's own choice
  // on edit.
  async refreshExtraChargeOptions(contractorName, preselectServiceType, preselectAmount) {
    const wrapper = document.getElementById('productionExtraChargeWrapper');
    const optionsEl = document.getElementById('productionExtraChargeOptions');
    if (!wrapper || !optionsEl) return;
    const seq = this._extraChargeSeq = (this._extraChargeSeq || 0) + 1;

    if (!contractorName) {
      wrapper.style.display = 'none';
      optionsEl.innerHTML = '';
      return;
    }

    let charges = [];
    try {
      const res = await Api.call('getContractorServiceChargesForContractor', contractorName);
      charges = res.success ? (res.data || []) : [];
    } catch (err) {
      charges = [];
    }
    // Another lot was opened, or another contractor picked, in the meantime.
    if (seq !== this._extraChargeSeq) return;

    // The charge a lot was saved with stays on offer, at its own amount,
    // when the contractor's list no longer has it (renamed or removed since)
    // or didn't load. Left out, "None" is ticked in its place, and the next
    // save takes the charge off what the contractor is owed.
    const preselect = String(preselectServiceType || '').trim();
    if (preselect && !charges.some(c => App.Utils.sameText(c.serviceType, preselect)))
      charges = [...charges, { serviceType: preselect, chargeAmount: preselectAmount }];

    if (!charges.length) {
      wrapper.style.display = 'none';
      optionsEl.innerHTML = '';
      return;
    }

    let html = `<div class="form-check form-check-inline">
      <input class="form-check-input" type="radio" name="extraChargeType" id="prodExtraChargeNone" value="" data-charge-amount="0" ${!preselect ? 'checked' : ''} onchange="App.Production.refreshPayableHint()">
      <label class="form-check-label" for="prodExtraChargeNone">None</label>
    </div>`;
    charges.forEach((c, i) => {
      const id = `prodExtraCharge_${i}`;
      const checked = App.Utils.sameText(c.serviceType, preselect) ? 'checked' : '';
      html += `<div class="form-check form-check-inline">
      <input class="form-check-input" type="radio" name="extraChargeType" id="${id}" value="${escapeHtml(c.serviceType)}" data-charge-amount="${c.chargeAmount}" ${checked} onchange="App.Production.refreshPayableHint()">
      <label class="form-check-label" for="${id}">${escapeHtml(c.serviceType)} (+${formatRate(c.chargeAmount)}/unit)</label>
    </div>`;
    });
    optionsEl.innerHTML = html;
    wrapper.style.display = '';
  },

  refreshPayableHint() {
    clearTimeout(this._payableHintDebounceTimer);
    this._payableHintDebounceTimer = setTimeout(() => this._refreshPayableHintNow(), 300);
  },

  async _refreshPayableHintNow() {
    const hintEl = document.getElementById('productionPayableHint');
    if (!hintEl) return;

    const contractorName = document.getElementById('productionAssignedTo')?.value;
    const processId = document.getElementById('productionProcessId')?.value;
    // The lot's REAL total, not the plain Qty field. populateColorChecklist
    // both hides and BLANKS that field whenever this process has color
    // sub-groups, so reading it directly meant the Payable hint was
    // permanently empty for every color-driven lot -- even though
    // toggleColorGroup / handleColorCheckToggle / onColorQtyChanged /
    // setPrimaryColorAxisChoice all faithfully call refreshPayableHint() on
    // every checklist edit. _currentComponentQtyMultiplier resolves the
    // same total save_production actually bills the contractor on (the
    // primary axis's summed quantities), and still degrades to the plain
    // Qty field in single-quantity mode.
    const qty = this._currentComponentQtyMultiplier();
    const process = (App.State.globalProcesses || []).find(p => p.processId === processId);

    // Read directly off the checked radio's own data-charge-amount rather
    // than re-fetching -- refreshExtraChargeOptions already populated it
    // for the current contractor, and this runs on a 300ms debounce that
    // can fire many times per keystroke/toggle.
    const extraChargeRadio = document.querySelector('#productionExtraChargeOptions input[name="extraChargeType"]:checked');
    const extraChargeType = extraChargeRadio ? extraChargeRadio.value : '';
    const extraChargeAmount = extraChargeRadio ? toNumber(extraChargeRadio.dataset.chargeAmount) : 0;

    if (!contractorName || !process || !qty) {
      hintEl.innerText = '';
      return;
    }

    const size = App.Utils.getSizeFromOutputItemName(process.outputItemName);

    const editing = document.getElementById('productionRowIdx')?.value;
    const lot = editing ? (App.State.globalProduction || []).find(l => String(l.rowIdx) === editing) : null;
    const kept = lot ? App.Utils.keptRate(lot.assignedTo, lot.contractorRate, contractorName) : 0;
    const keptExtra = lot && App.Utils.sameText(lot.extraChargeType, extraChargeType)
      ? App.Utils.keptRate(lot.assignedTo, lot.extraChargeAmount, contractorName)
      : 0;
    const extra = keptExtra || extraChargeAmount;

    try {
      const res = await Api.call('getContractorRateForProcessType', contractorName, process.processType, size);
      const cardRate = res.success ? toNumber(res.data?.ratePerUnit) : 0;
      const rate = kept || cardRate;
      if (!rate && !extra) {
        hintEl.innerText = `No rate card entry for "${App.Utils.formatNameCase(contractorName)}" / ${process.processType || 'General'} / ${size} — Payable will be 0.`;
        return;
      }
      let text = `Payable: ${formatCurrency(qty * (rate + extra))} (${this.formatQty(qty)} x ${rate}/unit`;
      if (extraChargeType) text += ` + ${extraChargeType} ${formatRate(extra)}/unit`;
      text += ')';
      if (kept && kept !== cardRate) text += ` Saved rate kept; the rate card says ${cardRate}.`;
      hintEl.innerText = text;
    } catch (err) {
      hintEl.innerText = '';
    }
  },

  // Opens the generic Issue Stock modal from inside the Production form,
  // pre-filling Reference with the current lot's number (falling back to
  // its Output Item Name for a still-unsaved lot). Purely informational
  // -- never touches this lot's own Components Consumed.
  openIssueStockForLot() {
    const lotNumber = document.getElementById('productionLotNumber')?.value?.trim();
    const outputItem = document.getElementById('productionOutputItemName')?.value?.trim();
    App.Issue.openIssueModal(lotNumber || outputItem || '');
  },

  // Every list the Create/Edit Lot form reads from another page, loaded by
  // the form itself and not only by this tab's loadData: the Dashboard's
  // "Log Production" tile opens it on a session that may never have visited
  // the Production tab. Without Items Master every component's item picker
  // answered "No results found" and narrations and units fell back to what
  // was stored (reported 2026-11-13); without the product list the Product
  // dropdown offered only "Untagged". The same gap Issue and Return/Wastage
  // close for their own Dashboard tiles (App.Return.ensureFormData). Each
  // load is a no-op once its list is in, and retries one that failed.
  _ensureFormLookups() {
    return Promise.all([
      App.Process.ensureLoaded(),
      App.Contractor.ensureLoaded(),
      App.ProcessType.ensureLoaded(),
      App.Model.ensureLoaded(),
      App.Color ? App.Color.ensureLoaded() : Promise.resolve(),
      App.Item ? App.Item.ensureLoaded() : Promise.resolve(),
      // Never rejects (see its own comment); fills the dropdown itself.
      App.BOM ? App.BOM.ensureProductListLoaded() : Promise.resolve()
    ]);
  },

  async resetCreateForm() {
    const seq = ++this._compLoadSeq;
    this._resetProcDataCache();
    App.LotRef?.reset();
    this.clearComponentsTable();
    this.hideColorMatrix();
    const checklistEl = document.getElementById('productionColorChecklist');
    if (checklistEl) checklistEl.innerHTML = '';
    const colorWrapper = document.getElementById('productionColorWrapper');
    if (colorWrapper) colorWrapper.style.display = 'none';
    const revertColorsBtn = document.getElementById('productionRevertColorsBtn');
    if (revertColorsBtn) revertColorsBtn.style.display = 'none';
    const comboPreview = document.getElementById('productionColorCombinationPreview');
    if (comboPreview) { comboPreview.style.display = 'none'; comboPreview.innerText = ''; }

    const form = document.getElementById('productionForm');
    if (form) form.reset();

    await this._ensureFormLookups();
    // Same superseded-load guard openEditModal takes: this is the other
    // writer of the same fields, so an Edit Lot opened while this is
    // awaiting must not have its record blanked back out to a fresh form
    // half a beat later.
    if (seq !== this._compLoadSeq) return;

    document.getElementById('productionRowIdx').value = '';
    App.Utils.keepVersion('productionForm', null);
    document.getElementById('productionDate').value = todayIso();

    this.populateProductSelect();
    document.getElementById('productionProductTagWrapper').style.display = 'none';
    document.getElementById('productionProductIdHidden').value = '';
    document.getElementById('productionProductNameHidden').value = '';

    this.initContractorSelect2('');
    document.getElementById('productionPayableHint').innerText = '';
    await this.refreshExtraChargeOptions('');

    this.populateSizeSelect(false);
    const sizeSelect = document.getElementById('productionSize');
    await this.handleSizeChange(sizeSelect ? sizeSelect.value : '');
    document.getElementById('productionLotNumber').value = '';

    document.getElementById('productionFormTitle').innerText = 'Log Production Lot';
    document.getElementById('productionSubmitBtn').innerText = 'Record Production Run';

    App.Utils.setFormButtonsForMode('productionCancelBtn', 'productionExitBtn', 'productionSubmitBtn', false, 'Record Production Run');
    App.Nav.clear('editProductionModal');
  },

  async openCreateModal() {
    await this.resetCreateForm();

    const modalEl = document.getElementById('editProductionModal');
    if (modalEl && typeof bootstrap !== 'undefined') {
      bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }
  },

  async openEditModal(idx) {
    const p = App.State.globalProduction[idx];
    if (!p) return;

    const seq = ++this._compLoadSeq;
    if (p.brief) {
      const whole = await this.withWholeLots([p]);
      if (seq !== this._compLoadSeq) return;
      // Closed, not left as it was: moving on from the lot before this one
      // may have stopped that one halfway through filling the form.
      if (!whole) { safeModalHide('editProductionModal'); return; }
    }
    this._formLot = p;
    this._resetProcDataCache();
    App.LotRef?.reset();

    const form = document.getElementById('productionForm');
    if (form) form.reset();

    await this._ensureFormLookups();
    // Every later await in this method already bails on a superseded load,
    // but this FIRST one did not -- and the whole block of field writes that
    // follows sits after it. Two overlapping opens (holding Nav's next
    // arrow down, or a click landing while the submit handler is re-opening
    // the record it just saved) therefore let the loser resume and paint
    // ITS lot's date, contractor, status and remarks over a form whose
    // hidden rowIdx the winner had already repointed at a different lot.
    // Saving from that state writes one lot's data onto another lot's row.
    if (seq !== this._compLoadSeq) return;

    document.getElementById('productionRowIdx').value = p.rowIdx;
    App.Utils.keepVersion('productionForm', p);

    // Normalize date string to local YYYY-MM-DD input value
    let inputDateStr = todayIso();
    if (p.dateRaw) {
      const d = new Date(p.dateRaw);
      if (!isNaN(d)) {
        const localY = d.getFullYear();
        const localM = String(d.getMonth() + 1).padStart(2, '0');
        const localD = String(d.getDate()).padStart(2, '0');
        inputDateStr = `${localY}-${localM}-${localD}`;
      }
    } else if (p.date && p.date.includes('/')) {
      const [day, month, year] = p.date.split('/');
      inputDateStr = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    }
    document.getElementById('productionDate').value = inputDateStr;
    document.getElementById('productionDate').disabled = false;

    document.getElementById('productionAssignedBy').value = p.assignedBy;
    this.initContractorSelect2(p.assignedTo);
    document.getElementById('productionStatus').value = p.status;
    document.getElementById('productionRemarks').value = p.remarks;

    const editProcess = (App.State.globalProcesses || []).find(pr => pr.processId === p.processId);
    const editSize = App.Utils.getSizeFromOutputItemName(editProcess ? editProcess.outputItemName : '');
    const editModel = App.Utils.getModelFromOutputItemName(editProcess ? editProcess.outputItemName : '');
    const editType = editProcess ? (editProcess.processType || 'General') : '';

    this._suppressCascade = true;
    try {
      this.populateSizeSelect(true, editSize);
      this.populateModelSelect(editSize, true, editModel);
      this.populateProcessTypeSelect(editSize, editModel, true, editType);
      this.populateProcessSelect(editSize, editType, editModel, true, p.processId);
    } finally {
      this._suppressCascade = false;
    }

    document.getElementById('productionLotNumber').value = p.lotNumber || '';

    this.populateProductSelect();
    document.getElementById('productionProductId').value = p.productId || '';
    document.getElementById('productionProductIdHidden').value = p.productId || '';
    document.getElementById('productionProductNameHidden').value = p.productName || '';

    // This lot's own saved Output Item Name (which may have been
    // customized away from the process default) -- not the process's
    // current default, which would silently discard that customization
    // every time the lot is reopened for edit.
    document.getElementById('productionOutputItemName').value = p.outputItemName || (editProcess ? (editProcess.outputItemName || '') : '');
    const tagWrapper = document.getElementById('productionProductTagWrapper');
    if (tagWrapper) tagWrapper.style.display = (p.productId || (editProcess && editProcess.isFinalStage)) ? '' : 'none';

    let colors = await this.populateColorChecklist(p.processId, seq);
    if (seq !== this._compLoadSeq) return;
    if (this._colorLoadError) {
      // Not opened: without its process's color groups the lot's own colors
      // come back as ones added by hand, in no group, and Update would
      // store them so.
      App.Utils.showToast(`Could not load this lot: ${this._colorLoadError}`, true);
      safeModalHide('editProductionModal');
      return;
    }

    const addColorsBtn = document.getElementById('productionAddColorsBtn');
    if (addColorsBtn) addColorsBtn.style.display = 'none';
    const revertColorsBtn = document.getElementById('productionRevertColorsBtn');
    if (revertColorsBtn) revertColorsBtn.style.display = 'none';

    // This process has no auto-detected color sub-groups, but the saved
    // lot still carries a colorBreakdown -- it must have been recorded
    // via "Add Colors to this Lot" (enableManualColors). Rebuild the
    // checklist from the full Color Master list so those saved colors
    // have a row to check/restore against.
    if (colors.length === 0 && p.colorBreakdown && p.colorBreakdown.length > 0) {
      await App.Color.ensureLoaded();
      const breakdownColors = p.colorBreakdown.map(c => c.color).filter(Boolean);
      const allColors = Array.from(new Set([
        ...(App.State.globalColors || []).map(c => c.name),
        ...breakdownColors
      ]));

      const wrapper = document.getElementById('productionColorWrapper');
      const checklistEl = document.getElementById('productionColorChecklist');
      checklistEl.innerHTML = '';
      // isCustom=true here for the same reason as enableManualColors --
      // this process has zero configured color groups, so these rows'
      // colorBreakdown entries need isCustom to survive a re-save.
      this.renderColorChecklistRows(allColors, undefined, true);

      document.getElementById('productionQtyWrapper').style.display = 'none';
      document.getElementById('productionQty').required = false;
      wrapper.style.display = '';
      document.getElementById('productionComponentsSectionLabel').innerText = 'Common Components';
      this.showColorMatrix();
      // This lot is in exactly the state revertToSingleQty exists to undo
      // -- colors added by hand to a process that has none configured --
      // yet the button was blanket-hidden for every edit above, so a lot
      // logged that way could never be put back on a single quantity
      // without deleting and re-logging it. The Create path shows it here
      // (enableManualColors), and revertToSingleQty is edit-safe: it
      // reloads the process's own non-color recipe and the lot then saves
      // with a plain qty and no colorBreakdown.
      if (revertColorsBtn) revertColorsBtn.style.display = '';

      colors = allColors;
    }

    if (colors.length > 0) {
      // A saved multi-color batch (colorBreakdown) drives the checklist;
      // a legacy single-color lot (just p.color/p.qty, no breakdown) is
      // treated as a one-color breakdown so it upgrades to the new model
      // as soon as it's saved again.
      const breakdown = (p.colorBreakdown && p.colorBreakdown.length > 0)
        ? p.colorBreakdown
        : (p.color ? [{ color: p.color, qty: p.qty }] : []);

      // Before any row is restored, so rows re-created below for a saved
      // entry with no live row land with the right role too.
      this._restoreLotPrimaryAxis(breakdown);

      const claimedRows = new Set();
      breakdown.forEach(entry => {
        if (!entry || !entry.color) return;
        const free = $$('#productionColorChecklist .production-color-row').filter(r => !claimedRows.has(r));
        const colorRow = this._rowForSavedColor(entry, free);
        if (!colorRow) return;
        claimedRows.add(colorRow);
        const chk = colorRow.querySelector('.production-color-check');
        const qtyInput = colorRow.querySelector('.production-color-qty');
        if (chk) chk.checked = true;
        if (qtyInput) { qtyInput.disabled = false; qtyInput.value = entry.qty; }
      });
      new Set(Array.from(claimedRows, r => r.dataset.group || ''))
        .forEach(groupKey => this._syncColorGroupMasterCheckbox(groupKey));
      // A secondary row (a mudguard, a rim) saved at exactly what it would
      // have followed was following the lot, and goes on following it; one
      // saved at anything else was typed, and stays as typed. The rows above
      // never went through handleColorCheckToggle, so none carried the
      // flag, and a frame quantity changed while editing reached neither
      // these rows nor their Warehouse Pool tables (2026-11-13). The same
      // rule as the phone's MApp.LotModel.restore.
      $$('#productionColorChecklist .production-color-row[data-primary="false"]')
        .filter(r => claimedRows.has(r))
        .forEach(r => {
          const fill = this._nonPrimaryFillQty(r);
          const saved = toNumber(r.querySelector('.production-color-qty')?.value);
          if (fill > 0 && Math.abs(saved - toNumber(this.formatQty(fill))) < 0.0001) r.dataset.autoSynced = 'true';
          else delete r.dataset.autoSynced;
        });
      this._savedSections = this._sectionFigures();
      // The rows above were checked/quantified by setting checkbox.checked
      // and qtyInput.value directly (not via handleColorCheckToggle/
      // onColorQtyChanged), so refreshCommonSuggestedQty's own preview
      // update never fires on this initial load path -- call it directly
      // so a reopened multi-axis lot shows its combination immediately
      // instead of only after the operator's first checklist edit.
      this._updateColorCombinationPreview();

      if (p.componentsConsumed && p.componentsConsumed.length > 0) {
        await this.populateComponentsConsumedDirect(p.componentsConsumed, breakdown);
      } else {
        // No saved consumption recorded (shouldn't normally happen) --
        // fall back to recipe defaults for the saved colors.
        this.clearComponentsTable();
        this.clearColorMatrix();
        for (const { color, axisKey } of breakdown) {
          this.addMatrixColorColumn(color);
          await this.populateColorMatrixForColor(color, seq, axisKey);
        }
        await this.populateCommonComponentsFromProcess(p.processId, seq);
      }
      // Reopening a lot rebuilds its columns from what was saved, which is
      // the one path that never went through handleColorCheckToggle -- so
      // nothing had ever pruned the non-primary columns duplicating a
      // composite (a "Blue" column beside "BLUE-WHITE / BLACK"). They came
      // back empty on every edit, one collapsed vertical strip each.
      this._pruneRedundantMatrixColumns({ emptyOnly: true });
      // After the checklist has settled, for the same reason the create
      // path defers it: the grid's rows and columns ARE the checklist.
      this.loadAllocationValues(breakdown);
      this.refreshAllocationGrid();
      await this.refreshPoolAvailability();
    } else {
      // Plain single-quantity lot on a process with no configured color
      // sub-groups -- the same state handleProcessChange offers "+ Add
      // Colors to this Lot" in on the Create path. Hiding it for every
      // edit meant a colour breakdown could only ever be added to a lot at
      // the moment it was first logged.
      if (addColorsBtn) addColorsBtn.style.display = p.processId ? '' : 'none';
      document.getElementById('productionQty').value = p.qty;
      if (p.componentsConsumed && p.componentsConsumed.length > 0) {
        this.clearComponentsTable();
        p.componentsConsumed.forEach(c => this.addComponentRow(c));
        await this.refreshPoolAvailability();
      } else {
        await this.populateComponentsFromProcess(p.processId, p.color || '', seq);
      }
    }
    if (seq !== this._compLoadSeq) return;

    // handleProcessChange -- which is what normally ends a Process
    // selection by refreshing this hint -- is deliberately suppressed on
    // this path (_suppressCascade), so nothing else fires it here: a
    // reopened lot showed a blank Payable until the operator happened to
    // touch the contractor or a quantity. Runs last, once the checklist
    // and component tables have settled, so it reads this lot's real total.
    await this.refreshExtraChargeOptions(p.assignedTo, p.extraChargeType, p.extraChargeAmount);
    this.refreshPayableHint();

    await App.LotRef?.load(p.processId, p.rowIdx);
    if (seq !== this._compLoadSeq) return;

    document.getElementById('productionFormTitle').innerText = `Edit Production Lot: Row #${p.rowIdx}`;
    document.getElementById('productionSubmitBtn').innerText = 'Update Production Lot';

    App.Utils.setFormButtonsForMode('productionCancelBtn', 'productionExitBtn', 'productionSubmitBtn', true, 'Update Production Lot');
    App.Nav.register(
      'editProductionModal',
      (App.State.filteredProduction || []).map(x => x.rowIdx),
      p.rowIdx,
      (rowIdx) => {
        const targetIdx = App.State.globalProduction.findIndex(x => String(x.rowIdx) === String(rowIdx));
        if (targetIdx !== -1) this.openEditModal(targetIdx);
      }
    );

    const modalEl = document.getElementById('editProductionModal');
    if (modalEl && typeof bootstrap !== 'undefined') {
      bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }
  },

  // ── Production Sheet (lot-completion) modal ──────────────────────────
  // A fully editable, printable customization of a lot's already-recorded
  // Components Consumed -- lets the operator hand-tailor item names,
  // sizes, narrations, and quantities to match a customer's actual
  // requirement (e.g. a substitution), without touching the lot's real
  // saved consumption record.

  async viewProductionSheet(idx) {
    const p = App.State.globalProduction[idx];
    if (!p) return;

    // Only the last sheet asked for opens.
    const seq = this._sheetSeq = (this._sheetSeq || 0) + 1;
    if (!(await this.withWholeLots([p]))) return;
    if (seq !== this._sheetSeq) return;

    this._populateProductionSheetData(p);

    const modalEl = document.getElementById('productionSheetModal');
    if (modalEl && typeof bootstrap !== 'undefined') {
      bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }
  },

  // Populates the Production Sheet dialog's DOM (title/date/Common
  // table/Per-Color matrix/Remarks) for one lot, WITHOUT opening the
  // modal -- split out of viewProductionSheet so the bulk print path can
  // reuse the exact same rich rendering (Common table + Per-Color matrix,
  // including Pool-sourced per-color components -- see
  // groupComponentsForSheet) for every selected lot in turn, without
  // flashing the modal open/closed once per lot. `p` is a whole lot
  // (withWholeLots).
  _populateProductionSheetData(p) {
    // This lot's own recorded consumption (set when it was logged) is
    // the source of truth -- production lots are tied to a Process
    // recipe, not a Product BOM, so there is no BOM to fall back to.
    const defaultComponents = p.componentsConsumed || [];
    const components = (p.customComponents && p.customComponents.length > 0)
      ? p.customComponents
      : defaultComponents;

    // p.colorBreakdown is this lot's authoritative color list -- a color
    // with no component explicitly tagged to it (entirely covered by a
    // Common fallback, see _getCommonItemsWithColorOverride) still needs
    // to be known here, or that fallback item's qty has nowhere to be
    // split into for that color.
    const knownColors = (p.colorBreakdown || []).map(c => c.color).filter(Boolean);
    const { common, matrixSlots, colors } = this.groupComponentsForSheet(components, knownColors);

    // Size/Model aren't stored on the lot itself -- they're derived from its
    // Process's Output Item Name the same way the Production form's
    // Size/Model dropdowns are. Remembered (with date/processName) so
    // printProductionSheet can name the file after this lot.
    const process = (App.State.globalProcesses || []).find(pr => pr.processId === p.processId);
    const processName = process ? process.processName : (p.processId || 'Process');
    const requirementSheetTitle = this._requirementSheetTitle(p.processId);
    const size = App.Utils.getSizeFromOutputItemName(p.outputItemName);
    const model = App.Utils.getModelFromOutputItemName(p.outputItemName);

    // `colors` deliberately stays the FULL group list -- every consumer that
    // must not lose data (serializeProductionSheet, addProductionSheetColor,
    // the save path) reads it, and dropping sub-groups from it would drop
    // their quantities on save. The split below is derived alongside it for
    // PRESENTATION only: which of those groups are real colors, and which
    // are packing/variant sub-groups. See _isColorGroupName.
    App.State.currentProductionSheet = {
      rowKey: String(p.rowIdx), lotQty: p.qty, defaultComponents, colors,
      lotColor: p.color || '', lotNumber: p.lotNumber,
      // The operator's own Output Item Name -- this is what the exported
      // PDF is named after, so it has to travel with the sheet.
      outputItemName: p.outputItemName,
      date: p.date, size, model, processName, requirementSheetTitle
    };
    this._refreshSheetGroupSplit(App.State.currentProductionSheet);
    this.renderProductionSheetPrintOptions();

    const label = p.productName || p.outputItemName || p.processId;
    const tag = p.productId || p.lotNumber;
    document.getElementById('productionSheetTitle').innerText = `Production Sheet: ${label} (${tag})`;
    document.getElementById('prodSheetDate').innerText = p.date;
    document.getElementById('prodSheetProductId').innerText = tag;
    document.getElementById('prodSheetProductName').innerText = label;
    document.getElementById('prodSheetLotQty').innerText = this.formatQty(p.qty);

    this.renderProductionSheetTable(common, matrixSlots, colors);

    document.getElementById('productionSheetRemarks').value = p.sheetRemarks || '';
  },

  // Which color bucket a Production Sheet component belongs to: its
  // structured colorGroup (set on every lot created by the Create/Edit Lot
  // form -- 'COMMON' or a specific Color Master name) if present, else its
  // legacy free-text Color field (older customized sheets, predating
  // colorGroup). '' means Common.
  _resolveSheetColorKey(comp) {
    const colorGroup = String(comp.colorGroup || '').trim();
    if (colorGroup && !App.Utils.isCommonColorGroup(colorGroup)) return colorGroup;
    return String(comp.color || '').trim();
  },

  // True when `name` is composed entirely of Color Master color names (so it
  // belongs on the Per-Color matrix), false when it's a packing/variant
  // bucket like 'KIT BAG 20"' that travels with the lot's colors but isn't
  // one (so it belongs on the Sub-Group Components table instead). The test
  // is compositional, not a lookup: "Blue-White" and "B/T Green-Orange"
  // classify as colors (every segment resolves against Color Master), while
  // 'SMALL KIT 20"' does not (nothing resolves). Longest match wins, so a
  // short color can't consume the head of a longer one and strand the
  // remainder ("Sea Green" losing to "Sea").
  _isColorGroupName(name) {
    let rest = String(name || '').trim().toLowerCase();
    if (!rest) return false;
    if (App.Utils.isCommonColorGroup(rest)) return false;

    const master = (App.State.globalColors || [])
      .map(c => String(c.name || '').trim().toLowerCase())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    // With no Color Master loaded there is nothing to judge against; treat
    // every group as a color so the sheet keeps its old shape rather than
    // dumping every column into the sub-group table.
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

  // Items Master lookup by exact name+size, case/whitespace-insensitive.
  // Returns null for a blank name (caller-distinguishable from undefined --
  // "named, but Items Master doesn't know it") so _resolveDisplayUnit can
  // keep rendering nothing at all for a still-empty row rather than
  // labelling it "Pcs".
  _lookupSheetItem(itemName, size) {
    const name = String(itemName || '').trim();
    if (!name) return null;
    return (App.State.globalItems || []).find(i =>
      App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size || ''));
  },

  // The physical unit to print alongside a component's Qty (e.g. "Pcs",
  // "Kg", "Dozen") -- looked up fresh from Items Master by name+size at
  // export time rather than carried through from componentsConsumed/
  // customComponents, since a customized-and-resaved sheet's own
  // serializeProductionSheet schema never retains sourceType or the
  // recipe's own Unit field in the first place. 'Pcs' is the fallback for a
  // Warehouse Pool WIP item (no Items Master entry of its own) or any name
  // Items Master doesn't recognize.
  _resolveDisplayUnit(itemName, size) {
    const match = this._lookupSheetItem(itemName, size);
    if (match === null) return '';
    return (match && match.baseUnit) || 'Pcs';
  },

  // The unit to print for one rendered sheet row, read back off the INPUT the
  // dialog already shows so the export can never disagree with what the
  // operator just looked at -- and so an operator's manual override (see
  // renderCommonSheetRow/renderMatrixSheetRow) makes it into the printed
  // sheet. That input is also the only place the unit resolved from a merged
  // row's LITERAL item name survives -- the rendered Item Name is
  // colour-stripped and would re-resolve to the 'Pcs' fallback (see
  // groupComponentsForSheet). A blank input is a deliberate "no unit" and is
  // returned as-is; only a row whose DOM was built WITHOUT the input at all
  // (a caller that skipped the template) falls back to resolving fresh from
  // the rendered name.
  _sheetRowUnitFromDom(row) {
    const unitInput = row?.querySelector('.prod-sheet-unit');
    if (unitInput) return unitInput.value.trim();
    return this._resolveDisplayUnit(
      row?.querySelector('.prod-sheet-item-name')?.value.trim() || '',
      row?.querySelector('.prod-sheet-size')?.value.trim() || ''
    );
  },

  // The Base Unit to render for one Common row / matrix slot. Prefers the
  // unit groupComponentsForSheet already resolved from the component's
  // LITERAL item name, and only falls back to resolving from the rendered
  // name for rows that never went through it (a blank row from
  // addCommonSheetRow/addMatrixSheetRow, filled in on change instead).
  _sheetRowUnit(row) {
    if (row && row.unit) return row.unit;
    return this._resolveDisplayUnit(row?.itemName, row?.size);
  },

  // Re-resolves a sheet row's Narration and Base Unit after its Item Name or
  // Size was edited, so both keep matching whatever item the row now names.
  // Narration is only overwritten when Items Master actually has one for the
  // new item (see _resolveDisplayNarration), so a hand-typed note on a row
  // Items Master doesn't know is left alone.
  handleSheetRowItemChange(input) {
    const row = input?.closest('tr');
    if (!row) return;

    const itemName = row.querySelector('.prod-sheet-item-name')?.value.trim() || '';
    const size = row.querySelector('.prod-sheet-size')?.value.trim() || '';

    const narrationInput = row.querySelector('.prod-sheet-narration');
    if (narrationInput) {
      narrationInput.value = this._resolveDisplayNarration(itemName, size, narrationInput.value);
    }

    const unitInput = row.querySelector('.prod-sheet-unit');
    if (unitInput) unitInput.value = this._resolveDisplayUnit(itemName, size);
  },

  // The Narration to show alongside a component, resolved LIVE from Items
  // Master by name+size rather than read off the value the lot snapshotted
  // into componentsConsumed when it was logged -- an Items Master correction
  // then shows up on every lot's Production Sheet, not just ones logged
  // after the correction. `fallback` (the stored value) is kept when there's
  // no Items Master entry at all (a Warehouse Pool WIP item, or an ad-hoc
  // row typed straight into the sheet), or when the matched entry's own
  // Narration is blank, so nothing is ever silently blanked.
  _resolveDisplayNarration(itemName, size, fallback) {
    const stored = String(fallback || '').trim();
    const match = this._lookupSheetItem(itemName, size);
    // No Items Master entry -- a Warehouse Pool WIP item, or an ad-hoc row
    // typed straight into the sheet. There is nothing to derive from, so
    // the hand-written value stands. This is the ONLY case that keeps it.
    if (!match) return stored;
    // Items Master knows this item, so its narration is the answer --
    // including when it is blank. Falling back to the stored value there
    // is what kept components displaying text Items Master no longer
    // holds, long after it had been deliberately cleared.
    return String(match.narration || '').trim();
  },

  // Splits a lot's components into the Common table (no color, shown
  // once) and the Per-Color matrix (one row per reconstructed item, one
  // quantity column per color) -- mirroring the Create/Edit Lot form's
  // layout. Which entries belong to the same matrix row is decided by
  // _reconstructPerColorRows (position across each colour's own ordered
  // sub-list, falling back to _stripColorSubstring-based name matching
  // when position can't be trusted) -- not by name-stripping alone, which
  // silently fragments a row like "Teddy Basket" into one row per colour
  // whenever the literal item's own colour word doesn't match the
  // colorGroup it's tagged under (see LOT-PF2IIS-0002).
  groupComponentsForSheet(components, knownColors) {
    const common = [];
    const colors = new Set(knownColors || []);

    const commonOverrideComps = this._getCommonItemsWithColorOverride(components || []);
    const pendingCommonOverrides = [];
    const perColorEntries = [];

    (components || []).forEach(comp => {
      const colorKey = this._resolveSheetColorKey(comp);
      const qty = comp.requiredQty !== undefined ? toNumber(comp.requiredQty) : toNumber(comp.qty);
      // Resolved against this component's OWN literal item name (not the
      // color-stripped display name used as the matrix row's label) --
      // that literal name is what Items Master is keyed by.
      const narration = this._resolveDisplayNarration(comp.itemName, comp.size, comp.narration);
      // Same reason the unit must be resolved HERE and carried on the row
      // rather than re-derived later from the rendered Item Name: a merged
      // per-colour row displays a colour-STRIPPED name ("Frame Sticker" for
      // the literal "Frame Sticker---Blue"), and that stripped name matches
      // nothing in Items Master -- resolving from it later would silently
      // fall through to the 'Pcs' fallback and mislabel every by-weight/
      // by-set item's quantity on both the dialog and the printed sheet.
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
      // poolColor rides along so the sheet can name the Warehouse Pool
      // bucket this cell was drawn from -- see renderMatrixSheetRow's tag.
      perColorEntries.push({ colorKey, itemName: comp.itemName || '', size: comp.size || '', narration, unit, qty, poolColor: (comp.poolColor || '').trim() });
    });

    // The row's own displayed label is still best-effort (first cell's
    // colour word stripped out where possible) -- it no longer decides
    // which entries merged together, only what the row is CALLED, so a
    // less-than-clean label here is cosmetic. _cellItemTag (rendered by
    // the caller under each colour's Qty) is what actually tells the
    // operator which literal item that colour uses, so a rough label is
    // never the only source of truth.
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
    // Same reasoning as the row key above -- item name + size identify a
    // slot; narration only describes it.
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

  // Renders the Common table + the Per-Color matrix for the given
  // grouped data. The matrix is split into one table per distinct set
  // of colors its rows actually carry a value for (see
  // _groupMatrixSlotsForSheet), instead of one shared table with every
  // color in the lot as a column. A perpetual "manual" table (full color
  // list) is always rendered too, as the target for "+ Add Per-Color
  // Component" / "+ Add Color Column". Hides the matrix card entirely
  // when this lot has no color-specific components at all.
  renderProductionSheetTable(common, matrixSlots, colors) {
    const commonBody = document.getElementById('productionSheetCommonBody');
    if (commonBody) {
      commonBody.innerHTML = (common && common.length > 0)
        ? common.map(row => this.renderCommonSheetRow(row)).join('')
        : `<tr><td colspan="5" class="text-center text-muted p-3">No common components recorded.</td></tr>`;
    }

    const matrixCard = document.getElementById('productionSheetMatrixCard');
    if (matrixCard) matrixCard.style.display = colors.length > 0 ? '' : 'none';

    const tablesContainer = document.getElementById('productionSheetMatrixTables');
    if (!tablesContainer) return;
    tablesContainer.innerHTML = '';

    const { autoGroups, manualSlots } = this._groupMatrixSlotsForSheet(matrixSlots);
    autoGroups.forEach((group, idx) => {
      // A signature group is a sub-group table when none of the columns it
      // was built from is a real color -- the on-screen counterpart of the
      // print sheet's "Sub-Group Components" split, so a kit/packing bucket
      // reads as what it is instead of masquerading as a color.
      const isSub = group.colors.every(c => !this._isColorGroupName(c));
      tablesContainer.insertAdjacentHTML('beforeend',
        this._buildSheetMatrixTable(`group_${idx}`, group.colors, group.slots, isSub));
    });

    // The catch-all for ad-hoc additions is split the same way, so a new row
    // added under a color is not also handed a set of packing columns (and
    // vice versa). Only render each when that kind of column actually exists.
    const colorGroups = App.State.currentProductionSheet?.colorGroups
      || colors.filter(c => this._isColorGroupName(c));
    const subGroups = App.State.currentProductionSheet?.subGroups
      || colors.filter(c => !this._isColorGroupName(c));
    if (colorGroups.length > 0) {
      tablesContainer.insertAdjacentHTML('beforeend', this._buildSheetMatrixTable('manual', colorGroups, manualSlots));
    }
    if (subGroups.length > 0) {
      tablesContainer.insertAdjacentHTML('beforeend', this._buildSheetMatrixTable('manual-subgroup', subGroups, [], true));
    }
  },

  // Splits matrixSlots into signature-based auto groups (rows that
  // already carry real saved/customized values, grouped by exactly
  // which colors those are) plus a `manualSlots` leftover list. The
  // manual/catch-all table rendered alongside these always shows the
  // FULL color list regardless of this grouping, since it's the
  // perpetual target for ad-hoc additions.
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

  // Builds one Per-Color table block: a header with this group's own
  // colors, and a tbody tagged with data-matrix-group so
  // addMatrixSheetRow/addProductionSheetColor/serializeProductionSheet
  // can target the right table (or read across all of them). `isSubGroup`
  // only changes the caption -- the table itself is identical, and every
  // tbody keeps the same .prod-sheet-matrix-tbody hook so
  // serializeProductionSheet still reads colour and sub-group rows together
  // and nothing is lost on save.
  _buildSheetMatrixTable(groupKey, colors, slots, isSubGroup = false) {
    const headHtml = colors.map(c => `<th class="text-end" style="min-width:70px;" data-color="${escapeHtml(c)}">${escapeHtml(c)}</th>`).join('');
    const bodyHtml = slots.map(slot => this.renderMatrixSheetRow(slot, colors)).join('');
    const caption = isSubGroup
      ? `<div class="small fw-semibold text-secondary mb-1">Sub-Group Components</div>`
      : '';
    return `
      <div class="table-responsive mb-3" data-matrix-group="${escapeHtml(groupKey)}">
        ${caption}
        <table class="table table-sm table-hover table-striped align-middle mb-0">
          <thead class="table-light">
            <tr>
              <th style="width:18%;">Item Name</th><th style="width:8%;">Size</th><th style="width:14%;">Narration</th>
              <th class="text-center" style="width:52px;">Unit</th>
              ${headHtml}
              <th class="text-center" style="width:30px;">✕</th>
            </tr>
          </thead>
          <tbody class="prod-sheet-matrix-tbody" data-matrix-group="${escapeHtml(groupKey)}">${bodyHtml}</tbody>
        </table>
      </div>`;
  },

  // Shared by both row renderers -- editing either one re-keys the row's
  // Items Master lookup, so both re-resolve Narration + Unit for that row
  // (see handleSheetRowItemChange) -- the sheet is fully editable, and a row
  // retyped onto a different item would otherwise keep the previous item's
  // narration and unit label.
  _SHEET_IDENTITY_HOOK: 'onchange="App.Production.handleSheetRowItemChange(this)"',

  // Builds one editable Common-table <tr>: item/size/narration + a single
  // Required Qty input, suffixed with an editable Unit box pre-filled from
  // the item's Base Unit in Items Master so a quantity is never read as a
  // bare number ("2" for a by-weight item means 2 Kg, not 2 pieces). The
  // override is print-only: serializeProductionSheet never reads
  // .prod-sheet-unit, so it's never saved back to the lot or to Items
  // Master -- re-opening this sheet later re-resolves the Base Unit fresh
  // (see _resolveDisplayUnit), same as before this field became editable.
  renderCommonSheetRow(row) {
    const display = row.qty !== undefined ? this.formatQty(row.qty) : '';
    return `<tr>
      <td><input type="text" class="form-control form-control-sm prod-sheet-item-name" value="${escapeHtml(row.itemName || '')}" placeholder="Item name" ${this._SHEET_IDENTITY_HOOK}></td>
      <td><input type="text" class="form-control form-control-sm prod-sheet-size" value="${escapeHtml(row.size || '')}" placeholder="-" ${this._SHEET_IDENTITY_HOOK}></td>
      <td><input type="text" class="form-control form-control-sm prod-sheet-narration" value="${escapeHtml(row.narration || '')}" placeholder="-"></td>
      <td>
        <div class="input-group input-group-sm flex-nowrap">
          <input type="number" class="form-control form-control-sm text-end prod-sheet-qty" value="${display}" step="any" min="0" placeholder="-">
          <input type="text" class="form-control form-control-sm text-center prod-sheet-unit" style="max-width:56px;" value="${escapeHtml(this._sheetRowUnit(row) || '')}" placeholder="Unit" title="Base Unit -- edit to override for this printed sheet only, Items Master is unaffected">
        </div>
      </td>
      <td class="text-center"><button type="button" class="btn btn-outline-danger btn-sm" onclick="this.closest('tr').remove()">✕</button></td>
    </tr>`;
  },

  // Builds one editable matrix <tr>: item/size/narration text inputs, an
  // editable Base Unit cell, plus one Required Qty number input per color
  // column (blank = not applicable to that color, rather than a misleading
  // 0). The unit sits in its own cell just ahead of the quantity columns,
  // and applies to every one of them -- suffixing each colour cell
  // individually (as the printed sheet does, where width is fixed) would
  // add an addon per colour and push this already-wide table into
  // horizontal scroll. Like renderCommonSheetRow's unit input, an edit here
  // is print-only -- see _sheetRowUnitFromDom.
  renderMatrixSheetRow(slot, colors) {
    const qtyCell = (color) => {
      const val = slot.colors ? slot.colors[color] : undefined;
      const display = (val === undefined) ? '' : this.formatQty(val);
      // Which literal item that colour's quantity actually refers to --
      // the row's own Item Name is necessarily a best-effort generic label
      // (see _reconstructPerColorRows), so this is what tells the operator
      // apart, e.g., a "Teddy Basket" row's Blue column really uses the RED
      // one. Blank when the cell's literal item IS the row's label (a
      // shared/pool item using the same name in every colour -- nothing to
      // disambiguate).
      const cellItemName = slot.cellItems ? slot.cellItems[color] : '';
      // A POOL cell's bucket wins over the derived tag. _cellItemTag works
      // by subtracting the row label's words from the cell's literal item
      // name, and a pool item carries the SAME literal name in every
      // colour -- nothing survives, so the one row on the sheet whose
      // colour is not evident from its name was the only one printing no
      // tag at all. The bucket is that missing information, and it is the
      // only place it appears: an off-colour draw (Blue mudguards fitted
      // to the Purple-Wine units) is invisible on the sheet otherwise.
      const cellPoolColor = slot.cellPoolColors ? (slot.cellPoolColors[color] || '') : '';
      const tag = cellPoolColor || (cellItemName ? this._cellItemTag(slot.itemName, cellItemName) : '');
      const tagTitle = cellPoolColor
        ? `${cellItemName || slot.itemName || ''} — Warehouse Pool colour: ${cellPoolColor}`
        : cellItemName;
      const tagHtml = tag
        ? `<div class="small fw-semibold text-muted text-end prod-sheet-color-tag" data-color="${escapeHtml(color)}" title="${escapeHtml(tagTitle)}">(${escapeHtml(tag)})</div>`
        : '';
      // data-item: the literal item, which serializeProductionSheet saves
      // for this colour in place of the row's label.
      return `<td><input type="number" class="form-control form-control-sm text-end prod-sheet-color-qty" data-color="${escapeHtml(color)}" data-item="${escapeHtml(cellItemName || '')}" value="${display}" step="any" min="0" placeholder="-">${tagHtml}</td>`;
    };

    let html = `<tr>
      <td><input type="text" class="form-control form-control-sm prod-sheet-item-name" value="${escapeHtml(slot.itemName || '')}" placeholder="Item name" ${this._SHEET_IDENTITY_HOOK}></td>
      <td><input type="text" class="form-control form-control-sm prod-sheet-size" value="${escapeHtml(slot.size || '')}" placeholder="-" ${this._SHEET_IDENTITY_HOOK}></td>
      <td><input type="text" class="form-control form-control-sm prod-sheet-narration" value="${escapeHtml(slot.narration || '')}" placeholder="-"></td>
      <td><input type="text" class="form-control form-control-sm text-center prod-sheet-unit" value="${escapeHtml(this._sheetRowUnit(slot) || '')}" placeholder="Unit" title="Base Unit -- edit to override for this printed sheet only, applies to every quantity in this row"></td>`;
    (colors || []).forEach(c => { html += qtyCell(c); });
    html += `<td class="text-center"><button type="button" class="btn btn-outline-danger btn-sm" onclick="this.closest('tr').remove()">✕</button></td>
    </tr>`;
    return html;
  },

  addCommonSheetRow() {
    const tbody = document.getElementById('productionSheetCommonBody');
    if (!tbody) return;
    if (tbody.querySelector('td[colspan]')) tbody.innerHTML = '';
    tbody.insertAdjacentHTML('beforeend', this.renderCommonSheetRow({ itemName: '', size: '', narration: '', qty: undefined }));
  },

  // Appends a blank editable matrix row, with one empty Required Qty
  // cell per color column currently shown -- always lands in the
  // perpetual "manual" table (full color list), never one of the
  // narrower auto-derived groups, since a brand-new row has no colors
  // of its own yet for the grouping to key off.
  addMatrixSheetRow() {
    const tbody = document.querySelector('#productionSheetMatrixTables tbody[data-matrix-group="manual"]');
    if (!tbody) return;
    const colors = App.State.currentProductionSheet?.colors || [];
    tbody.insertAdjacentHTML('beforeend', this.renderMatrixSheetRow({ itemName: '', size: '', narration: '', colors: {} }, colors));
  },

  // Adds a new color column to the perpetual "manual" table only
  // (preserving whatever has already been typed into it) -- the
  // auto-derived tables reflect real saved/customized data signatures,
  // so a brand-new, still-empty column has no natural home there.
  addProductionSheetColor() {
    const name = (prompt('New color name (e.g. Red, Blue):') || '').trim();
    if (!name) return;

    const state = App.State.currentProductionSheet;
    if (!state) return;

    state.colors = state.colors || [];
    if (state.colors.some(c => c.toLowerCase() === name.toLowerCase())) {
      App.Utils.showToast('That color column already exists.', true);
      return;
    }
    state.colors.push(name);
    state.colors.sort((a, b) => a.localeCompare(b));
    this._refreshSheetGroupSplit(state);

    // A typed-in name that is not a real color belongs in the sub-group
    // catch-all, not among the color columns.
    const targetGroup = this._isColorGroupName(name) ? 'manual' : 'manual-subgroup';
    const manualTable = document.querySelector(`#productionSheetMatrixTables [data-matrix-group="${targetGroup}"]`)
      || document.querySelector('#productionSheetMatrixTables [data-matrix-group="manual"]');
    if (manualTable) {
      const headerRow = manualTable.querySelector('thead tr');
      if (headerRow) {
        const th = document.createElement('th');
        th.className = 'text-end';
        th.style.minWidth = '70px';
        th.dataset.color = name;
        th.textContent = name;
        headerRow.insertBefore(th, headerRow.lastElementChild);
      }
      manualTable.querySelectorAll('tbody tr').forEach(row => {
        const td = document.createElement('td');
        td.innerHTML = `<input type="number" class="form-control form-control-sm text-end prod-sheet-color-qty" data-color="${escapeHtml(name)}" step="any" min="0" placeholder="-">`;
        row.insertBefore(td, row.lastElementChild);
      });
    }

    const matrixCard = document.getElementById('productionSheetMatrixCard');
    if (matrixCard) matrixCard.style.display = '';
  },

  // Discards customizations and re-renders both tables from this lot's originally recorded components.
  resetProductionSheetQuantities() {
    const state = App.State.currentProductionSheet;
    if (!state) return;

    const { common, matrixSlots, colors } = this.groupComponentsForSheet(state.defaultComponents || []);
    state.colors = colors;
    this._refreshSheetGroupSplit(state);
    this.renderProductionSheetTable(common, matrixSlots, colors);
  },

  // Recomputes the presentation-only split of state.colors into real color
  // groups vs sub-groups. Must be called after ANY mutation of state.colors
  // (populate / add-column / reset), or the dialog and the print sheet would
  // keep rendering a stale set of columns.
  _refreshSheetGroupSplit(state) {
    if (!state) return;
    const all = state.colors || [];
    state.colorGroups = all.filter(c => this._isColorGroupName(c));
    state.subGroups = all.filter(c => !this._isColorGroupName(c));
  },

  // ── Print options ────────────────────────────────────────────────
  // Reads the "Print options" panel. Absent panel / unopened dialog falls
  // back to "print everything, portrait", so every existing caller
  // (bulk print included) behaves exactly as it did before.
  _printOptions() {
    const boxes = $$('#productionSheetPrintColumns input[type="checkbox"]');
    const excluded = boxes.filter(b => !b.checked).map(b => b.dataset.group);
    const landscape = !!document.getElementById('prodSheetOrientLandscape')?.checked;
    return { excluded, landscape };
  },

  // Rebuilds the column tick-list for the lot now in the dialog. Colours and
  // sub-groups are labelled distinctly so it is obvious which is which.
  renderProductionSheetPrintOptions() {
    const dest = document.getElementById('productionSheetPrintColumns');
    if (!dest) return;
    const state = App.State.currentProductionSheet || {};
    const colorGroups = state.colorGroups || [];
    const subGroups = state.subGroups || [];

    const box = (group, kind) => `
          <div class="form-check">
            <input class="form-check-input prod-sheet-print-col" type="checkbox"
                   id="prodPrintCol_${escapeHtml(group).replace(/[^a-zA-Z0-9]/g, '_')}"
                   data-group="${escapeHtml(group)}" checked>
            <label class="form-check-label" for="prodPrintCol_${escapeHtml(group).replace(/[^a-zA-Z0-9]/g, '_')}">
              ${escapeHtml(group)} <span class="badge bg-${kind === 'color' ? 'success' : 'secondary'}-subtle text-${kind === 'color' ? 'success' : 'secondary'} border">${kind === 'color' ? 'colour' : 'sub-group'}</span>
            </label>
          </div>`;

    const html = [
      ...colorGroups.map(c => box(c, 'color')),
      ...subGroups.map(c => box(c, 'sub'))
    ].join('');
    dest.innerHTML = html || '<div class="text-muted small">This lot has no per-colour columns.</div>';
  },

  // Reads the Common table + Per-Color matrix + remarks into a plain
  // object -- components are tagged with `color` (blank for Common, a
  // real color name for a matrix cell) so a re-opened sheet can group
  // them back into the same two tables via _resolveSheetColorKey.
  //
  // Adaptation from source (a confirmed field-name mismatch, verified
  // empirically against the real saveProductionSheet RPC): source's own
  // serializeProductionSheet tags every component with `colorGroup`, but
  // this backend's save_production_sheet only ever reads `comp.color` --
  // every saved customization's color silently came back blank. Sending
  // `color` here instead (blank for Common, matching _resolveSheetColorKey's
  // own read-side fallback for a customComponents row, which never carries
  // a colorGroup key at all) is the fix.
  serializeProductionSheet() {
    const components = [];

    $$('#productionSheetCommonBody tr').forEach(row => {
      const nameInput = row.querySelector('.prod-sheet-item-name');
      if (!nameInput) return;
      const itemName = nameInput.value.trim();
      if (!itemName) return;

      const qty = toNumber(row.querySelector('.prod-sheet-qty')?.value);
      if (qty <= 0) return;

      components.push({
        itemName,
        size: row.querySelector('.prod-sheet-size')?.value.trim() || '',
        narration: row.querySelector('.prod-sheet-narration')?.value.trim() || '',
        color: '',
        requiredQty: qty
      });
    });

    $$('#productionSheetMatrixTables .prod-sheet-matrix-tbody tr').forEach(row => {
      const nameInput = row.querySelector('.prod-sheet-item-name');
      if (!nameInput) return;
      const itemName = nameInput.value.trim();
      if (!itemName) return;

      const size = row.querySelector('.prod-sheet-size')?.value.trim() || '';
      const narration = row.querySelector('.prod-sheet-narration')?.value.trim() || '';
      // Each colour saves the item it really uses (its input's data-item),
      // not the row's label. A row folds "Maharaja-SEAT---PINK-WHITE" and
      // "Maharaja-SEAT---SeaGreen-WHITE" under one label no Items Master
      // item has, and saving the label left the lot's sheet -- its
      // inspection checklist and its Materials List -- with neither seat:
      // both fell under "Other Items" with no unit. A name typed over the
      // label is the item for every colour, as before.
      const renamed = nameInput.value.trim() !== nameInput.defaultValue.trim();

      row.querySelectorAll('.prod-sheet-color-qty').forEach(input => {
        if (input.value === '') return;
        components.push({
          itemName: (!renamed && String(input.dataset.item || '').trim()) || itemName,
          size,
          narration,
          color: input.dataset.color || '',
          requiredQty: toNumber(input.value)
        });
      });
    });

    const remarks = document.getElementById('productionSheetRemarks')?.value.trim() || '';
    return { components, remarks };
  },

  // Persists the customized component list + remarks with this production lot.
  async saveProductionSheet() {
    const p = this._lotOfSheet(App.State.currentProductionSheet);
    if (!p) {
      App.Utils.showToast('This lot is not in the list any more, so its sheet was not saved.', true);
      return;
    }

    const { components, remarks } = this.serializeProductionSheet();

    const btn = document.getElementById('prodSheetSaveBtn');
    if (btn) btn.disabled = true;

    try {
      const res = await Api.mutate('saveProductionSheet', p.rowIdx, p.productId, p.qty, JSON.stringify(components), remarks);
      App.Utils.showToast(res.message, !res.success);
      if (res.success) {
        p.customComponents = components;
        p.sheetRemarks = remarks;
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to save production sheet', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  // The Print options panel's Landscape checkbox is forwarded here as a
  // per-job @page override. It used to reach only the PDF exporter, so
  // ticking Landscape and pressing Print silently produced a portrait page
  // -- the option looked ignored because, on this path, it was.
  //
  // The title doubles as the suggested "Save as PDF" filename, so this uses
  // the same rich lot/size/model/process name the old Download PDF button
  // built rather than the bare product id.
  // The filename for whichever sheet is currently built into the print
  // container: the Output Item Name the operator typed, the lot's date and
  // the lot's own number.
  //
  //     20 inch Rider D-Gaddi Steel Rim S-Kid Type_210826_LOT-PKG014-0003
  //
  // The number is what keeps two lots of one item on one day apart -- 41 of
  // 908 lots shared a name with another, so a Download PDFs of them gave
  // "..._210826.pdf" and "..._210826_2.pdf" and no way to tell which was
  // which without opening them.
  //
  // Shared by Print Sheet, Download PDF and Download PDFs, so all three
  // produce the identical name for the identical lot. Reading it from
  // currentProductionSheet rather than from arguments is what guarantees
  // that: every path populates that state first, so there is one input.
  //
  // Falls back through the fields that still identify the sheet when no
  // output item was recorded, rather than emitting a bare date that several
  // lots would share.
  _productionSheetDocName() {
    const state = App.State.currentProductionSheet;
    const label = state?.outputItemName
      || state?.model
      || document.getElementById('prodSheetProductName')?.innerText
      || document.getElementById('prodSheetProductId')?.innerText;

    return App.Print.docNameFromLabel(label, state?.date, 'Production Sheet', state?.lotNumber);
  },

  printProductionSheet() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    this._buildProductionSheetForExport();

    App.Print.trigger(
      'print-production-sheet-container',
      this._productionSheetDocName(),
      { landscape: this._printOptions().landscape }
    );
  },

  // The printed sheet's title: "<Process Type> Requirement Sheet" (e.g.
  // "Packing Requirement Sheet"), falling back to the original generic
  // "Production Material Requirement Sheet" when the lot's process has no
  // Process Type set, or the process itself can no longer be found
  // (deleted/renamed since the lot was logged). Shared by the rich
  // single-lot template (_buildProductionSheetForExport) and the bulk
  // print builder (buildProductionSheetPrintPageHtml) so both agree.
  _requirementSheetTitle(processId) {
    const process = (App.State.globalProcesses || []).find(pr => pr.processId === processId);
    const type = String(process?.processType || '').trim();
    return type ? `${type} Requirement Sheet` : 'Production Material Requirement Sheet';
  },

  // Populates #print-production-sheet-container's DOM from the currently
  // open Production Sheet dialog's state -- split out so the single-sheet
  // and bulk print paths render an identical sheet, single source of truth
  // for the single-page auto-fit layout below.
  // Gathers what the open sheet dialog is showing and hands it to the
  // shared renderer. The rendering itself lives in print-templates.js now,
  // which MApp loads too -- the sheet is what goes to the floor with a lot,
  // and one printed from a phone must not be a different document from one
  // printed from a desk.
  //
  // Reading the dialog's own DOM (rather than recomputing from state) is
  // deliberate and unchanged: the printed sheet can then never disagree
  // with what the operator just looked at, including the "(Pink)"-style
  // colour tags renderMatrixSheetRow put under each Qty cell.
  _buildProductionSheetForExport() {
    const get = (row, sel) => escapeHtml(row.querySelector(sel)?.value.trim() || '');

    // Narration is appended inline as "ItemName(Narration)" rather than
    // taking its own column -- compact, but still on the sheet.
    const nameWithNarration = (row) => {
      const name = get(row, '.prod-sheet-item-name');
      const narr = escapeHtml(row.querySelector('.prod-sheet-narration')?.value.trim() || '');
      return narr ? `${name}(${narr})` : name;
    };

    const commonRows = $$('#productionSheetCommonBody tr').filter(row => row.querySelector('.prod-sheet-item-name'));
    const matrixRows = $$('#productionSheetMatrixTables .prod-sheet-matrix-tbody tr').filter(row => row.querySelector('.prod-sheet-item-name'));

    const byGroup = (row, selector) => {
      const out = {};
      $$(selector, row).forEach(el => {
        out[el.dataset.color] = selector === '.prod-sheet-color-tag'
          ? el.textContent.trim()
          : el.value;
      });
      return out;
    };

    const sheet = App.State.currentProductionSheet || {};
    const allGroups = sheet.colors || [];

    PrintTemplates.productionSheet({
      title: sheet.requirementSheetTitle || 'Production Material Requirement Sheet',
      date: document.getElementById('prodSheetDate')?.innerText || '',
      productId: document.getElementById('prodSheetProductId')?.innerText || '',
      productName: document.getElementById('prodSheetProductName')?.innerText || '',
      qty: document.getElementById('prodSheetLotQty')?.innerText || '',
      lotColor: sheet.lotColor || '',
      remarks: document.getElementById('productionSheetRemarks')?.value || '',
      landscape: this._printOptions().landscape,
      excluded: this._printOptions().excluded,
      colors: sheet.colorGroups || allGroups.filter(c => this._isColorGroupName(c)),
      subGroups: sheet.subGroups || allGroups.filter(c => !this._isColorGroupName(c)),
      common: commonRows.map(row => ({
        name: nameWithNarration(row),
        qty: row.querySelector('.prod-sheet-qty')?.value || '',
        unit: this._sheetRowUnitFromDom(row)
      })),
      matrix: matrixRows.map(row => ({
        name: nameWithNarration(row),
        unit: this._sheetRowUnitFromDom(row),
        qtyByGroup: byGroup(row, '.prod-sheet-color-qty'),
        tagByGroup: byGroup(row, '.prod-sheet-color-tag')
      }))
    }, {
      formatQty: v => this.formatQty(v),
      sameColor: (a, b) => App.Utils.sameColor(a, b),
      palette: this.PRINT_PALETTE,
      pageHeightPx: App.Print.PAGE_HEIGHT_PX,
      pageWidthPx: App.Print.PAGE_WIDTH_PX
    });
  },

  // Filename: ddmmyy_Size_Model_ProcessName, e.g. 290726_26inch_Eagle_FramePainting
  _sanitizeFilenamePart(text, fallback) {
    return String(text || '').replace(/[^a-zA-Z0-9]/g, '') || fallback;
  },

  _productionSheetFilenameBase(dateStr, size, model, processName) {
    const [dd = '', mm = '', yyyy = ''] = String(dateStr || '').split('/');
    const ddmmyy = `${dd}${mm}${yyyy.slice(-2)}` || 'date';
    return [
      ddmmyy,
      this._sanitizeFilenamePart(size, 'Size'),
      this._sanitizeFilenamePart(model, 'Model'),
      this._sanitizeFilenamePart(processName, 'Process')
    ].join('_');
  },
  // Backs the Production Sheet dialog's "Download PDF" button, beside "Print
  // Sheet": the same sheet, rendered to a file by the server, under the same
  // name and with the same Landscape option.
  //
  // The button says "Preparing…" and stays disabled while it renders, as
  // Share beside it always has. Without that the press showed nothing for
  // the length of the render, and a second press saved a second file.
  //
  // onePage: the sheet is fitted to one page in this browser's fonts; the
  // server has none of them, so it may shrink the sheet slightly to keep it
  // there (pdf_render_service.ONE_PAGE_ZOOMS).
  async downloadProductionSheetPDF() {
    const state = App.State.currentProductionSheet;
    if (!state) return;

    this._buildProductionSheetForExport();

    await App.Print.downloadContainer(
      'print-production-sheet-container',
      this._productionSheetDocName(),
      { landscape: this._printOptions().landscape, buttonId: 'prodSheetDownloadBtn', onePage: true }
    );
  },

  // "Share", beside it: the same sheet, the same name and print options,
  // handed to the share sheet instead of saved.
  async shareProductionSheetPDF() {
    const state = App.State.currentProductionSheet;
    if (!state) return;

    this._buildProductionSheetForExport();

    await App.Print.shareContainer(
      'print-production-sheet-container',
      this._productionSheetDocName(),
      { landscape: this._printOptions().landscape, buttonId: 'prodSheetShareBtn', onePage: true }
    );
  }
};

// Wire up Production form submission -- mirrors source's own
// DOMContentLoaded-bound prodForm.onsubmit. componentsConsumed combines
// the flat Common table with the (Round 13: always-empty for a
// guard-passing process) Per-Color Matrix and Pool Color Group tables,
// same shape source submits.
// A save anywhere in the app makes a list still on its way out of date
// (App.Production._loadList). Api.mutate says when one has been answered.
document.addEventListener('app:mutation', () => { App.Production._writes += 1; });

document.addEventListener('DOMContentLoaded', function () {
  const prodForm = document.getElementById('productionForm');
  if (!prodForm) return;

  // `agreed`: the operator has answered sectionQuestion below.
  prodForm.onsubmit = async function (e, agreed) {
    e.preventDefault();

    const colorWrapper = document.getElementById('productionColorWrapper');
    const isMultiColor = !!colorWrapper && colorWrapper.style.display !== 'none';

    if (isMultiColor) {
      const colorQtys = App.Production.getCheckedColorQtys();
      if (colorQtys.length === 0) {
        App.Utils.showToast('Check at least one Color and enter its quantity.', true);
        return;
      }
      if (colorQtys.some(c => c.qty === 0)) {
        App.Utils.showToast('Every checked Color needs a non-zero quantity.', true);
        return;
      }
      if (document.querySelector('#productionColorChecklist input[name="productionPrimaryAxisPick"]') &&
        !document.querySelector('#productionColorChecklist input[name="productionPrimaryAxisPick"]:checked')) {
        App.Utils.showToast('Pick which group is Primary (its quantities become this lot\'s total) before saving.', true);
        return;
      }
      // Stopped here, with the grid still on screen and the numbers still
      // editable, rather than by the equivalent server-side check in
      // production_service._validate_color_splits. Redrawn first, from the
      // checklist exactly as it is about to be saved, so a grid the last
      // edit made necessary is on screen when the check below asks for it.
      App.Production.refreshAllocationGrid();
      const allocationError = App.Production.allocationBlockingError();
      if (allocationError) {
        App.Utils.showToast(allocationError, true);
        return;
      }
      const question = agreed === true ? '' : App.Production.sectionQuestion();
      if (question) {
        App.Utils.confirmAction(question, () => prodForm.onsubmit(e, true));
        return;
      }
    }

    const processSelect = document.getElementById('productionProcessId');
    const processWasDisabled = processSelect?.disabled ?? false;
    if (processWasDisabled && processSelect) processSelect.disabled = false;

    const form = document.getElementById('productionForm');
    const formData = Object.fromEntries(new FormData(form));

    if (processWasDisabled && processSelect) processSelect.disabled = true;

    if (isMultiColor) {
      formData.colorBreakdown = JSON.stringify(App.Production.getCheckedColorQtys());
      delete formData.qty;
      const primaryAxisRadio = document.querySelector('#productionColorChecklist input[name="productionPrimaryAxisPick"]:checked');
      if (primaryAxisRadio) {
        formData.primaryColorAxis = primaryAxisRadio.dataset.axisLabel || '';
        // The key is what identifies the group: two groups can share a label,
        // and the own-output group has no server-side axis at all. The label
        // still goes too -- it is what the process stores as its default.
        formData.primaryColorAxisKey = primaryAxisRadio.value || '';
      }
      formData.componentsConsumed = JSON.stringify([
        ...App.Production.serializeComponentsConsumed(),
        ...App.Production.serializeColorMatrix(),
        ...App.Production.serializePoolColorGroups()
      ]);
    } else {
      formData.componentsConsumed = JSON.stringify(App.Production.serializeComponentsConsumed());
    }

    const submitBtn = document.getElementById('productionSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;

    const isNewLot = !document.getElementById('productionRowIdx')?.value;
    const savedRowIdx = document.getElementById('productionRowIdx')?.value || '';

    try {
      const response = await Api.mutate('saveProduction', formData);
      if (response.success) {
        if (isNewLot) {
          // A brand-new lot's sorted/paginated position can't be
          // determined cheaply on the client, so still do a full reload
          // here (an edit doesn't need to, see App.Production.patchRowInPlace).
          await App.Production.loadData();

          // Stay open and re-arm for the next lot instead of closing --
          // operators log many lots back-to-back.
          // NOTE: resetCreateForm must run AFTER the fieldset is re-enabled,
          // not inside a disabled fieldset — Select2 reads .prop('disabled')
          // at init time and caches the disabled state. If initialized while
          // the parent <fieldset> is disabled, Select2 renders disabled and
          // never recovers when the fieldset is later re-enabled.
          const fieldset = document.getElementById('productionFormFieldset');
          if (fieldset) fieldset.disabled = false;
          await App.Production.resetCreateForm();
          document.getElementById('productionSize')?.focus();
        } else {
          // Edit mode "Save": patch just this one row's data + <tr> in
          // place (see patchRowInPlace) instead of a full loadData()
          // reload -- falls back to a full reload if the row can't be
          // patched.
          const patched = response.data && response.data.row
            ? App.Production.patchRowInPlace(response.data.row)
            : false;
          if (!patched) await App.Production.loadData();

          // Stay open (Exit -- App.Nav.exit -- is the only way to close
          // from here now) and re-run this SAME record through
          // openEditModal instead of just leaving the form as-is, so
          // every derived/computed bit of state (Lot Number, color
          // matrix, Nav's dirty-snapshot and N-of-M position) reflects
          // what was just saved. Re-derived by rowIdx (stable) rather
          // than reusing the old positional idx.
          const freshIdx = App.State.globalProduction.findIndex(r => String(r.rowIdx) === savedRowIdx);
          if (freshIdx !== -1) {
            await App.Production.openEditModal(freshIdx);
          } else {
            const modalEl = document.getElementById('editProductionModal');
            if (modalEl) bootstrap.Modal.getOrCreateInstance(modalEl).hide();
          }
        }
      } else if (response.data?.recordChanged) {
        await App.Production.loadData();
      }
      App.Utils.showToast(response.message, !response.success, response.success
        ? { type: 'production', value: response.data?.row?.rowIdx || savedRowIdx }
        : null);
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to save production log', true);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  };

  document.getElementById('workOrderForm')?.addEventListener('submit', e => App.Production.generateWorkOrderPreview(e));
});
