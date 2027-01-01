'use strict';
// po.js -- App.PO, ported from Apps_Script/Script_PO.html.
//
// Adaptations from source (documented, not silent):
// - App.Production.formatQty -> plain formatQty (renderPendingPOsTable):
//   Production isn't ported yet; formatQty is the same pure numeric
//   formatter, already promoted to api.js in Round 1 for exactly this
//   reason (see dashboard.js).
// - autoFillRate's App.Bill.getLatestRate(...) call is guarded against
//   App.Bill not existing yet (Bill Ledger is a later round) -- it just
//   no-ops instead of throwing, same "guard now, activate later" shape
//   used throughout this port.
// - print/printCurrent/downloadPDF/bulkPrint are guarded against
//   App.Print not existing yet (print pages are their own later round).
//   Every one of them, single or bulk, draws the PO the same way:
//   PrintTemplates.poDocument into #print-po-container (_fillPrintContainer).
// - openVendorCatalog() is genuinely portable as-is: read-only, built
//   purely from App.State.globalPOs/globalItems, no RPC and no App.Print
//   dependency.

App.PO = {
  // Mirrors App.Item.ensureLoaded -- lets a caller outside the PO Ledger
  // tab (e.g. the Vendor Profile modal's Ledger tab, Bill's PO-match
  // lookup, Item Master's Pending Order column) guarantee globalPOs is
  // populated without re-fetching if PO Ledger already loaded it.
  //
  // _loaded, because a list with nothing in it has been loaded too. Loading
  // the POs asks for the vendors, and loading the vendors asks for the POs:
  // judged by its length alone, an empty list had each asking the other
  // again without end, and the page locked up. The same goes for Returns.
  _loaded: false,

  async ensureLoaded() {
    if (this._loaded || App.State.globalPOs?.length) return;
    await this.loadData();
  },

  async loadData() {
    const tbody = document.getElementById('poTableBody');
    if (tbody)
      App.Utils.tableLoading(tbody, 9, 'Loading Database…');

    try {
      const res = await Api.call('getPOData');
      if (!res?.success) {
        App.Utils.showToast(
          res?.message || 'Failed to load purchase orders.',
          true
        );
        return;
      }

      App.State.globalPOs = Array.isArray(res.data) ? res.data : [];
      this._loaded = true;
      App.State.poSortBy = App.State.poSortBy || 'poNumberDesc';
      App.State.selectedPOs = [];
      // Re-applies the search, status tile and date window the toolbar is
      // showing, so a reload after a save never lists more than they say.
      this.applyFilters();
      this.updateStatusBar();
      // Vendor Master may not have loaded yet this session -- ensure it has
      // before building the vendor dropdown, so it's never missing
      // Vendor-Master-only entries (see App.Vendor.ensureLoaded).
      if (App.Vendor) await App.Vendor.ensureLoaded();
      this.populateVendorSelects();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      App.Utils.showToast(
        err.message || 'Failed to load purchase orders.',
        true
      );
    }
  },

  renderTable() {
    const tbody = document.getElementById('poTableBody');
    if (!tbody) return;

    const emptyState = document.getElementById('poEmptyState');
    if (!App.State.filteredPOs.length) {
      tbody.innerHTML = '';
      if (emptyState) emptyState.style.display = 'block';
      App.Utils.renderPagination('poPagination', 0, 1, App.State.poRowsPerPage, 'po-page', 'Purchase Orders');
      this.updateBulkButtons();
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    const { filteredPOs, poCurrentPage: cur, poRowsPerPage: rpp } = App.State;
    const start = (cur - 1) * rpp;
    const pageItems = filteredPOs.slice(start, start + rpp);

    const selectAllChk = document.getElementById('selectAllPOs');
    if (selectAllChk) {
      selectAllChk.checked = pageItems.length > 0 &&
        pageItems.every(po => App.Selection.isSelected(App.State.selectedPOs, String(po.poNumber)));
    }

    tbody.innerHTML = pageItems.map(po => this.rowHtml(po)).join('');

    App.Utils.renderPagination('poPagination', filteredPOs.length, cur, rpp, 'po-page', 'Purchase Orders');
    this.updateBulkButtons();
  },

  // Renders one <tr> for a PO. Shared by renderTable's full rebuild and
  // patchRowInPlace's single-row swap below.
  rowHtml(po) {
    const index = App.State.globalPOs.indexOf(po);
    const key = String(po.poNumber);
    const checkedAttr = App.Selection.isSelected(App.State.selectedPOs, key) ? 'checked' : '';

    return `
      <tr data-po-key="${escapeHtml(key)}">
        <td class="text-center">
          <input type="checkbox" class="form-check-input po-select-chk" data-key="${escapeHtml(key)}" ${checkedAttr} onchange="App.PO.onRowSelectChange()">
        </td>
        <td><span class="badge bg-dark fs-6 shadow-sm">PO-${escapeHtml(po.poNumber)}</span></td>
        <td>${escapeHtml(po.poDate || '')}</td>
        <td><strong class="text-primary">${escapeHtml(App.Utils.formatNameCase(po.vendor))}</strong></td>
        <td><small class="text-muted">${this.itemsSummaryHtml(po)}</small></td>
        <td class="text-center fw-bold">${this.qtyCellHtml(po)}</td>
        <td class="text-success fw-bold">${formatCurrency(po.grandTotal)}</td>
        <td class="text-center">${this.statusControlHtml(po)}</td>
        <td>
          <button class="btn btn-sm btn-outline-dark    btn-action w-100 mb-1" data-action="po-print"  data-index="${index}">Print Document</button>
          <button class="btn btn-sm btn-outline-primary  btn-action w-100 mb-1" data-action="po-edit"   data-index="${index}">Edit Order</button>
          <button class="btn btn-sm btn-outline-success  btn-action w-100 mb-1" data-action="po-pdf"    data-index="${index}">Download PDF</button>
          <button class="btn btn-sm btn-outline-secondary btn-action w-100 mb-1" data-action="po-share" data-index="${index}">Share</button>
          <button class="btn btn-sm btn-danger           btn-action w-100"      data-action="po-delete" data-ponumber="${escapeHtml(po.poNumber)}">Delete</button>
        </td>
      </tr>`;
  },

  // Patches one already-loaded PO's data + its rendered <tr> after an edit
  // save, instead of a full loadData() reload. Mutates the SAME PO object
  // already in globalPOs (and therefore filteredPOs too, since it's built
  // via [...globalPOs]/.filter() -- same object references, not copies).
  // Returns false -- caller should fall back to loadData() -- if the PO
  // isn't currently loaded or isn't on the displayed page.
  patchRowInPlace(freshPo) {
    const key = String(freshPo.poNumber);
    const existing = App.State.globalPOs.find(p => String(p.poNumber) === key);
    if (!existing) return false;

    Object.assign(existing, freshPo);
    // status is server-derived from billing and can shift on an edit
    // (date/qty changes affect which bills match it) -- keep the
    // status-count bar in sync the same way loadData() does.
    this.updateStatusBar();

    const tr = document.querySelector(`#poTableBody tr[data-po-key="${key}"]`);
    if (!tr) return false;

    tr.outerHTML = this.rowHtml(existing);
    return true;
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedPOs, 'po-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedPOs, 'po-select-chk', 'selectAllPOs');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    const count = App.State.selectedPOs.length;
    App.Selection.updateButton('btnBulkDeletePOs', count, '<i class="bi bi-trash"></i> Delete Selected');
    App.Selection.updateButton('btnBulkPrintPOs', count, '<i class="bi bi-printer"></i> Print Selected');
    App.Selection.updateButton('btnBulkDownloadPdfPOs', count, '<i class="bi bi-file-earmark-pdf"></i> Download PDFs');
    App.Selection.updateButton('btnBulkSharePOs', count, '<i class="bi bi-share"></i> Share Selected');
  },

  async bulkDelete() {
    const selected = App.State.selectedPOs;
    if (!selected.length) return;

    App.Utils.confirmAction(
      `Are you sure you want to delete ${selected.length} selected PO(s)? Bills already linked to them will keep their PO reference and are not affected.`,
      async () => {
        try {
          const res = await Api.mutate('deletePOsBulk', selected);
          App.Utils.showToast(res?.message || 'Delete completed.', !res?.success);
          if (res?.success) {
            const deletedIds = new Set(res.data?.deletedIds || []);
            App.State.globalPOs = App.State.globalPOs.filter(po => !deletedIds.has(String(po.poNumber)));
            App.State.filteredPOs = App.State.filteredPOs.filter(po => !deletedIds.has(String(po.poNumber)));
            App.State.selectedPOs = [];
            this.renderTable();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete POs.', true);
        }
      }
    );
  },

  bulkPrint() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const selected = App.State.selectedPOs;
    if (!selected.length) {
      App.Utils.showToast('No purchase orders selected.', true);
      return;
    }

    const pos = App.State.globalPOs.filter(po => App.Selection.isSelected(selected, String(po.poNumber)));
    if (!pos.length) return;

    // Each page is the PO as its own Print draws it, lifted out of the
    // container (as the phone's stack of POs is). cellsOwn: a PO draws its
    // own cells (its container carries print-cells-own), and Print Selected
    // repainted them at 11px with grey borders.
    App.Print.triggerBulk(
      pos,
      po => {
        this._fillPrintContainer(po);
        return App.Print.liftPage('print-po-container');
      },
      'Purchase_Orders_Selected',
      { cellsOwn: true }
    );
  },

  // "Download PDFs" -- one separately-named PDF per selected purchase order,
  // honouring the same rates/total toggles bulkPrint reads.
  async bulkDownloadPDF() {
    const documents = this._selectedDocuments();
    if (!documents.length) return;
    await App.Print.downloadMany(documents, App.Print.bulkZipName('PO'),
      { buttonId: 'btnBulkDownloadPdfPOs' });
  },

  // "Share Selected" -- the same files, handed to the share sheet.
  async bulkShare() {
    const documents = this._selectedDocuments();
    if (!documents.length) return;
    await App.Print.shareMany(documents, App.Print.bulkZipName('PO'),
      { buttonId: 'btnBulkSharePOs' });
  },

  // The selected POs as separately-named documents, [] when none are selected.
  //
  // Each is the document the PO's own Download PDF sends: filled into the
  // one container and captured from it, frame and all. Sequential on purpose
  // -- every PO reuses that container.
  _selectedDocuments() {
    const selected = App.State.selectedPOs;
    if (!selected.length) {
      App.Utils.showToast('No purchase orders selected.', true);
      return [];
    }

    const container = document.getElementById('print-po-container');
    if (!container) {
      console.warn('[PDF] PO print container not found');
      return [];
    }

    return App.State.globalPOs
      .filter(po => App.Selection.isSelected(selected, String(po.poNumber)))
      .map(po => {
        this._fillPrintContainer(po);
        return {
          filename: App.Print.docFilename({ type: 'PO', key: po.poNumber, party: po.vendor }),
          html: App.Print.documentHtml(container)
        };
      });
  },
  filterData(searchTerm) {
    App.State.poSearchTerm = String(searchTerm || '');
    this.applyFilters();
  },

  // The date window, set from the toolbar's date button (App.ListControls).
  filterByDateRange() {
    App.Utils.readDateRange('po', 'poDateFrom', 'poDateTo');
    this.applyFilters();
  },

  clearDateRange() {
    App.Utils.clearDateRange('po', 'poDateFrom', 'poDateTo');
    this.applyFilters();
  },

  // Backs the status-bar tiles above the ledger table (View_POLedger.html
  // #poStatusBar). 'all' clears the filter; any other value must match
  // po.status exactly (as computed server-side by getPOData/_attachPoStatus).
  filterByStatus(status) {
    App.State.poStatusFilter = String(status || 'all');

    $$('#poStatusBar .po-status-filter-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.status === App.State.poStatusFilter);
    });

    this.applyFilters();
  },

  applyFilters() {
    const term = App.State.poSearchTerm.toLowerCase().trim();
    const range = App.Utils.dateRange('po');
    const statusFilter = App.State.poStatusFilter || 'all';

    App.State.filteredPOs = App.State.globalPOs.filter(po => {
      if (!App.Utils.inDateRange(po.poDateRaw, po.poDate, range.from, range.to)) return false;
      if (statusFilter !== 'all' && po.status !== statusFilter) return false;

      if (term) {
        const itemsText = (po.items || []).map(it => `${it.name || ''} ${it.size || ''} ${it.narration || ''}`).join(' ');
        const haystack = `${po.vendor || ''} ${po.poNumber || ''} ${itemsText}`;
        if (!App.Utils.matchesKeywords(haystack, term)) return false;
      }
      return true;
    });

    this.sortFiltered();
    App.State.poCurrentPage = 1;
    this.renderTable();
  },

  // Status -> badge color/icon. Keyed off the shared PO_STATUS constant
  // (api.js) so this can never drift from the values the server emits.
  STATUS_BADGES: {
    [PO_STATUS.ISSUED]: { badgeClass: 'bg-primary', icon: 'bi-file-earmark-text' },
    [PO_STATUS.PARTIAL]: { badgeClass: 'bg-info', icon: 'bi-truck' },
    [PO_STATUS.COMPLETED]: { badgeClass: 'bg-success', icon: 'bi-check-circle' },
    [PO_STATUS.CANCELLED]: { badgeClass: 'bg-danger', icon: 'bi-x-circle' }
  },

  getStatusBadge(status) {
    return this.STATUS_BADGES[status] || { badgeClass: 'bg-secondary', icon: 'bi-question-circle' };
  },

  // Items Summary: each line as ordered, then what is still to come in --
  // "400 Pcs pending" -- in the line's own unit (getPOData's pendingQty).
  // A PO completed or cancelled by hand names what it never got instead,
  // a line billed past its order says by how much, and on a partly
  // received PO a line that is all in says so.
  itemsSummaryHtml(po) {
    const verb = po.closedAs === PO_STATUS.CANCELLED ? 'cancelled' : 'short';
    return (po.items || []).map(item => {
      const unit = escapeHtml(item.unit || 'Pcs');
      const pending = Number(item.pendingQty) || 0;
      const short = Number(item.shortQty) || 0;
      let note = '';
      if (pending > 0.0001) {
        note = `<span class="text-danger fw-semibold text-nowrap">${formatQty(pending)} ${unit} pending</span>`;
      } else if (short > 0.0001) {
        note = `<span class="text-secondary fw-semibold text-nowrap">${formatQty(short)} ${unit} ${verb}</span>`;
      } else if (pending < -0.0001) {
        note = `<span class="text-info fw-semibold text-nowrap">${formatQty(-pending)} ${unit} extra</span>`;
      } else if (po.status === PO_STATUS.PARTIAL && (Number(item.receivedQty) || 0) > 0.0001) {
        note = '<span class="text-success fw-semibold text-nowrap">received</span>';
      }
      const narration = this.distinguishingNarration(po, item);
      return `<div class="mb-1">${escapeHtml(item.name)}${item.size ? ` [${escapeHtml(item.size)}]` : ''}` +
        `${narration ? ` <span class="fst-italic">“${escapeHtml(narration)}”</span>` : ''}` +
        ` (${escapeHtml(String(item.qty))} ${unit})${note ? ` · ${note}` : ''}</div>`;
    }).join('');
  },

  // The narration to show beside a line's item: only when the PO orders the
  // same item and size on another line too, where it is all that tells the
  // two apart (PO 1289's 16T and 18T freewheels).
  distinguishingNarration(po, item) {
    const part = v => String(v == null ? '' : v).trim().toLowerCase();
    const twins = (po.items || []).filter(i => part(i.name) === part(item.name) && part(i.size) === part(item.size));
    return twins.length > 1 ? String(item.narration || '').trim() : '';
  },

  // The Qty cell: the PO's total, then how much of it is still to come or
  // never came. A PO ordering in more than one unit totals each unit on its
  // own line -- 1000 Pair and 1000 Set are not "2000".
  qtyCellHtml(po) {
    const byUnit = field => {
      const sums = new Map();
      (po.items || []).forEach(i => {
        const unit = String(i.unit || 'Pcs').trim();
        const entry = sums.get(unit.toLowerCase()) || { unit, qty: 0 };
        entry.qty += Math.max(Number(i[field]) || 0, 0);
        sums.set(unit.toLowerCase(), entry);
      });
      return [...sums.values()];
    };
    const mixed = byUnit('qty').length > 1;
    const text = list => list.filter(e => e.qty > 0.0001)
      .map(e => (mixed ? `${formatQty(e.qty)} ${escapeHtml(e.unit)}` : formatQty(e.qty)))
      .join(' + ');
    const total = mixed
      ? byUnit('qty').map(e => `<div>${formatQty(e.qty)} ${escapeHtml(e.unit)}</div>`).join('')
      : formatQty(po.totalQty);
    const pending = text(byUnit('pendingQty'));
    if (pending) return `${total}<div class="small text-danger fw-semibold">${pending} pending</div>`;
    const short = text(byUnit('shortQty'));
    if (short) {
      const verb = po.closedAs === PO_STATUS.CANCELLED ? 'cancelled' : 'short';
      return `${total}<div class="small text-secondary fw-semibold">${short} ${verb}</div>`;
    }
    return total;
  },

  // ── Status set by hand: Completed / Cancelled (closePO, reopenPO) ──
  // A PO's status comes from its bills. Its Status cell is a dropdown of
  // what a person may set instead (poStatusChoices, api.js); a fully
  // received PO has nothing to offer, so it keeps a plain badge. The
  // dropdown is the Production Log's status pill, in the PO's colours: a
  // select that reads as a badge (native arrow suppressed).
  STATUS_SELECT_BASE_STYLE: 'font-size:0.75rem;appearance:none;-webkit-appearance:none;-moz-appearance:none;background-image:none;padding-right:0.5rem;',
  STATUS_COLORS: {
    [PO_STATUS.ISSUED]: 'background-color:#0d6efd;color:#fff;',
    [PO_STATUS.PARTIAL]: 'background-color:#0dcaf0;color:#fff;',
    [PO_STATUS.COMPLETED]: 'background-color:#198754;color:#fff;',
    [PO_STATUS.CANCELLED]: 'background-color:#dc3545;color:#fff;'
  },

  statusControlHtml(po) {
    const status = po.status || PO_STATUS.ISSUED;
    const choices = poStatusChoices(po);
    const detail = this.closedDetailHtml(po);
    if (!choices.length) {
      const info = this.getStatusBadge(status);
      return `<span class="badge ${info.badgeClass} shadow-sm"><i class="bi ${info.icon} me-1"></i>${escapeHtml(status)}</span>${detail}`;
    }
    const style = this.STATUS_SELECT_BASE_STYLE + (this.STATUS_COLORS[status] || 'background-color:#6c757d;color:#fff;');
    const options = [{ value: status, label: status }, ...choices]
      .map((c, i) => `<option value="${escapeHtml(c.value)}"${i === 0 ? ' selected' : ''}>${escapeHtml(c.label)}</option>`)
      .join('');
    return `<select class="form-select form-select-sm fw-bold border-0 shadow-sm po-status-select" style="${style}"` +
      ` data-ponumber="${escapeHtml(po.poNumber)}" data-shown="${escapeHtml(status)}" onchange="App.PO.onStatusSelect(this)"` +
      ` aria-label="Status of PO ${escapeHtml(po.poNumber)}" title="Change this PO's status">${options}</select>${detail}`;
  },

  // Who set the status by hand, when, and why -- under the dropdown.
  closedDetailHtml(po) {
    if (!po.closedAs) return '';
    const verb = po.closedAs === PO_STATUS.CANCELLED ? 'Cancelled' : 'Marked complete';
    const by = po.closedBy ? ` by ${escapeHtml(po.closedBy)}` : '';
    const at = po.closedAt ? `, ${escapeHtml(po.closedAt)}` : '';
    const note = po.closeNote
      ? `<div class="small text-muted fst-italic text-break">“${escapeHtml(po.closeNote)}”</div>`
      : '';
    return `<div class="small text-muted mt-1">${verb}${by}${at}</div>${note}`;
  },

  _findPo(poNumber) {
    return (App.State.globalPOs || []).find(p => String(p.poNumber) === String(poNumber));
  },

  // The dropdown only asks: nothing changes until the dialog is confirmed,
  // so it goes straight back to what the PO is.
  onStatusSelect(selectEl) {
    const choice = selectEl.value;
    const shown = selectEl.dataset.shown;
    selectEl.value = shown;
    if (choice === shown) return;
    if (choice === 'reopen') this.reopen(selectEl.dataset.ponumber);
    else this.openCloseModal(selectEl.dataset.ponumber, choice);
  },

  openCloseModal(poNumber, closedAs) {
    const po = this._findPo(poNumber);
    if (!po) {
      App.Utils.showToast('Purchase order not found.', true);
      return;
    }
    const cancelling = closedAs === PO_STATUS.CANCELLED;
    this._closing = { poNumber: String(po.poNumber), closedAs };

    const vendor = escapeHtml(App.Utils.formatNameCase(po.vendor));
    const label = `<strong>PO-${escapeHtml(po.poNumber)}</strong>`;
    const title = document.getElementById('poCloseTitle');
    if (title) title.textContent = cancelling ? `Cancel PO-${po.poNumber}` : `Mark PO-${po.poNumber} complete`;
    const intro = document.getElementById('poCloseIntro');
    if (intro) {
      intro.innerHTML = po.status === PO_STATUS.ISSUED
        ? `Nothing has been received against ${label} from ${vendor} yet. Cancel it if the order is off.`
        : `${vendor} has sent part of ${label}. ` +
          (cancelling ? 'Cancel it if the rest of the order is off.' : 'Mark it complete if the rest is not coming.');
    }

    const lines = document.getElementById('poCloseLines');
    if (lines) {
      lines.innerHTML = (po.items || [])
        .filter(item => (Number(item.pendingQty) || 0) > 0.0001)
        .map(item => {
          const unit = escapeHtml(item.unit || 'Pcs');
          const narration = this.distinguishingNarration(po, item);
          return `<tr>
            <td>${escapeHtml(item.name)}${item.size ? ` <span class="text-muted">(${escapeHtml(item.size)})</span>` : ''}${narration ? ` <span class="fst-italic text-muted">“${escapeHtml(narration)}”</span>` : ''}</td>
            <td class="text-center">${formatQty(item.qty)} ${unit}</td>
            <td class="text-center">${formatQty(item.receivedQty || 0)} ${unit}</td>
            <td class="text-center fw-bold text-danger">${formatQty(item.pendingQty)} ${unit}</td>
          </tr>`;
        }).join('');
    }

    const effect = document.getElementById('poCloseEffect');
    if (effect) {
      effect.textContent = `It will read ${closedAs}. These quantities stop counting as pending — ` +
        'in Pending Orders, Item Master and the vendor\'s pending list — and new bills are no longer ' +
        'matched to it. What was received stays received. You can reopen it from the same dropdown.';
    }

    const note = document.getElementById('poCloseNote');
    if (note) note.value = '';
    const confirmBtn = document.getElementById('poCloseConfirmBtn');
    if (confirmBtn) {
      confirmBtn.textContent = cancelling ? 'Cancel PO' : 'Mark complete';
      confirmBtn.classList.toggle('btn-danger', cancelling);
      confirmBtn.classList.toggle('btn-success', !cancelling);
    }
    safeModalShow('poCloseModal');
  },

  async confirmClose() {
    const target = this._closing;
    if (!target) return;
    const note = (document.getElementById('poCloseNote')?.value || '').trim();
    setDisabled('poCloseConfirmBtn', true);
    try {
      const res = await Api.mutate('closePO', target.poNumber, target.closedAs, note);
      App.Utils.showToast(res?.message || 'PO status updated.', !res?.success);
      if (res?.success) {
        this._closing = null;
        safeModalHide('poCloseModal');
        this._applyStatusChange(res.data);
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to update the PO status.', true);
    } finally {
      setDisabled('poCloseConfirmBtn', false);
    }
  },

  reopen(poNumber) {
    const po = this._findPo(poNumber);
    if (!po) {
      App.Utils.showToast('Purchase order not found.', true);
      return;
    }
    App.Utils.confirmAction(
      `Reopen PO #${po.poNumber}? It goes back to ${po.statusFromBills || PO_STATUS.ISSUED}, ` +
      'and whatever it is still owed counts as pending again.',
      async () => {
        try {
          const res = await Api.mutate('reopenPO', po.poNumber);
          App.Utils.showToast(res?.message || 'PO reopened.', !res?.success);
          if (res?.success) this._applyStatusChange(res.data);
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to reopen the PO.', true);
        }
      }
    );
  },

  // After a status is set or a PO reopened: its row is redrawn where it
  // stands -- search, filter, page and scroll kept -- and an open Pending
  // Orders list is worked out again. A PO this list has never loaded
  // means the list is stale, so that alone reloads.
  _applyStatusChange(data) {
    const fresh = data && data.po;
    if (fresh && this._findPo(fresh.poNumber)) this.patchRowInPlace(fresh);
    else this.loadData();

    if (document.getElementById('pendingPOsModal')?.classList.contains('show')) {
      App.State.allPendingPOs = this.calculatePendingPOLines();
      this.filterPendingPOs(document.getElementById('searchPendingPOs')?.value || '');
    }
  },

  // Refreshes the status-bar tile counts from the full (unfiltered) PO
  // list, so counts stay meaningful no matter what's currently filtered.
  updateStatusBar() {
    const counts = {
      [PO_STATUS.ISSUED]: 0, [PO_STATUS.PARTIAL]: 0, [PO_STATUS.COMPLETED]: 0, [PO_STATUS.CANCELLED]: 0
    };
    App.State.globalPOs.forEach(po => {
      if (counts[po.status] !== undefined) counts[po.status]++;
    });

    const setCount = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    setCount('poStatusCountAll', App.State.globalPOs.length);
    setCount('poStatusCountIssued', counts[PO_STATUS.ISSUED]);
    setCount('poStatusCountPartial', counts[PO_STATUS.PARTIAL]);
    setCount('poStatusCountCompleted', counts[PO_STATUS.COMPLETED]);
    setCount('poStatusCountCancelled', counts[PO_STATUS.CANCELLED]);
    setCount('poStatusCountPending', counts[PO_STATUS.ISSUED] + counts[PO_STATUS.PARTIAL]);
  },

  // Field/direction combos picked from the toolbar's ⇅ menu or a sortable
  // column header (po_ledger.html). Applied to filteredPOs after every
  // filter/search pass, before the pagination slice in renderTable.
  SORT_COMPARATORS: {
    poNumberDesc: (a, b) => (parseInt(String(b.poNumber).replace(/\D/g, ''), 10) || 0) - (parseInt(String(a.poNumber).replace(/\D/g, ''), 10) || 0),
    poNumberAsc: (a, b) => (parseInt(String(a.poNumber).replace(/\D/g, ''), 10) || 0) - (parseInt(String(b.poNumber).replace(/\D/g, ''), 10) || 0),
    dateDesc: (a, b) => parseRecordDate(b.poDateRaw, b.poDate) - parseRecordDate(a.poDateRaw, a.poDate),
    dateAsc: (a, b) => parseRecordDate(a.poDateRaw, a.poDate) - parseRecordDate(b.poDateRaw, b.poDate),
    vendorAsc: (a, b) => String(a.vendor || '').localeCompare(String(b.vendor || '')),
    vendorDesc: (a, b) => String(b.vendor || '').localeCompare(String(a.vendor || '')),
    valueDesc: (a, b) => (b.grandTotal || 0) - (a.grandTotal || 0),
    valueAsc: (a, b) => (a.grandTotal || 0) - (b.grandTotal || 0)
  },

  sortFiltered() {
    const cmp = this.SORT_COMPARATORS[App.State.poSortBy];
    if (cmp) App.State.filteredPOs.sort(cmp);
  },

  sortBy(value) {
    App.State.poSortBy = value;
    this.sortFiltered();
    App.State.poCurrentPage = 1;
    this.renderTable();
  },

  changePage(page) {
    App.State.poCurrentPage = App.Utils.clampPage(page, App.State.filteredPOs.length, App.State.poRowsPerPage);
    this.renderTable();
  },

  // ── Pending Purchase Orders (all vendors) ──────────────────────────
  // Returns one row per PO line that still has qty pending receipt.
  // receivedQty/pendingQty come straight from getPOData (computed
  // server-side by _attachPoStatus), so this needs no Bill data of its
  // own client-side. A PO completed or cancelled by hand has nothing
  // pending (its leftover is shortQty).
  calculatePendingPOLines() {
    const result = [];

    (App.State.globalPOs || []).forEach(po => {
      if (po.status === PO_STATUS.COMPLETED || po.status === PO_STATUS.CANCELLED) return;

      (po.items || []).forEach(item => {
        const pendingQty = Number(item.pendingQty) || 0;
        if (pendingQty <= 0.0001) return;

        result.push({
          po,
          poNumber: po.poNumber,
          poDate: po.poDate,
          vendor: po.vendor,
          itemName: item.name,
          size: item.size,
          unit: item.unit,
          narration: this.distinguishingNarration(po, item),
          orderedQty: item.qty,
          receivedQty: item.receivedQty || 0,
          pendingQty
        });
      });
    });

    return result;
  },

  openPendingPOsModal() {
    App.State.allPendingPOs = this.calculatePendingPOLines();
    App.State.filteredPendingPOs = App.State.allPendingPOs;

    const searchEl = document.getElementById('searchPendingPOs');
    if (searchEl) searchEl.value = '';

    this.renderPendingPOsTable();
    safeModalShow('pendingPOsModal');
  },

  filterPendingPOs(searchTerm) {
    const term = String(searchTerm || '').toLowerCase().trim();
    App.State.filteredPendingPOs = term
      ? (App.State.allPendingPOs || []).filter(p =>
        App.Utils.matchesKeywords(`${p.poNumber} ${p.vendor} ${p.itemName}`, term))
      : (App.State.allPendingPOs || []);

    this.renderPendingPOsTable();
  },

  renderPendingPOsTable() {
    const tbody = document.getElementById('pendingPOsTableBody');
    if (!tbody) return;

    const items = App.State.filteredPendingPOs || [];
    const emptyState = document.getElementById('pendingPOsEmptyState');

    if (items.length === 0) {
      tbody.innerHTML = '';
      if (emptyState) emptyState.style.display = 'block';
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    tbody.innerHTML = items.map(p => `<tr>
      <td><span class="badge bg-dark shadow-sm">PO-${escapeHtml(p.poNumber)}</span></td>
      <td>${escapeHtml(p.poDate)}</td>
      <td><strong>${escapeHtml(App.Utils.formatNameCase(p.vendor))}</strong></td>
      <td>${escapeHtml(p.itemName)} ${p.size ? `<span class="text-muted">(${escapeHtml(p.size)})</span>` : ''}${p.narration ? ` <span class="fst-italic text-muted">“${escapeHtml(p.narration)}”</span>` : ''}</td>
      <td class="text-center">${formatQty(p.orderedQty)} ${escapeHtml(p.unit || '')}</td>
      <td class="text-center">${formatQty(p.receivedQty)} ${escapeHtml(p.unit || '')}</td>
      <td class="text-center fw-bold text-danger">${formatQty(p.pendingQty)} ${escapeHtml(p.unit || '')}</td>
      <td class="text-center">${this.statusControlHtml(p.po)}</td>
    </tr>`).join('');
  },

  populateVendorSelects() {
    const vendors = [
      ...new Set([
        ...(App.State.globalPOs || []).map(po => po.vendor).filter(Boolean),
        ...(App.State.globalVendors || []).map(v => v.name).filter(Boolean)
      ])
    ].sort((a, b) => a.localeCompare(b));
    const optionsHtml =
      '<option value="">Select or type new vendor…</option>' +
      vendors
        .map(v => `<option value="${escapeHtml(v)}">${escapeHtml(App.Utils.formatNameCase(v))}</option>`)
        .join('');

    $$('select.select2-vendor').forEach(el => {
      // billVendor is re-sourced from Contractors (not Vendor Master) while
      // the Bill form is in Labor Job mode -- see
      // App.Bill.updateVendorFieldForBillType. Skip it here so a vendor/PO
      // list refresh elsewhere doesn't silently overwrite that contractor
      // list back to the vendor one underneath the user.
      if (el.id === 'billVendor' && App.Bill.isLaborMode && App.Bill.isLaborMode()) return;

      const currentValue = el.value;
      el.innerHTML = optionsHtml;
      el.value = currentValue;

      if (window.jQuery?.fn?.select2) {
        const $el = window.jQuery(el);
        if ($el.data('select2')) {
          $el.select2('destroy');
        }
        const parentModal = $el.closest('.modal');
        const select2Options = {
          tags: true,
          placeholder: 'Select or type new vendor…',
          width: '100%'
        };
        if (parentModal.length) {
          select2Options.dropdownParent = parentModal;
        }
        $el.select2(select2Options)
          .off('change.vendorSelect')
          .on('change.vendorSelect', function () {
            App.Utils.updateVendorContact(this.value);
          });

        if (currentValue) {
          $el.val(currentValue).trigger('change');
        }
      }
    });

    let dl = document.getElementById('vendorDatalist');
    if (!dl) {
      dl = document.createElement('datalist');
      dl.id = 'vendorDatalist';
      document.body.appendChild(dl);
    }
    dl.innerHTML = vendors
      .map(v => `<option value="${escapeHtml(v)}">`)
      .join('');
  },

  getNextPoNumber() {
    if (!App.State.globalPOs.length) return 1001;
    const max = App.State.globalPOs.reduce((acc, po) => {
      const n = parseInt(String(po.poNumber).replace(/\D/g, ''), 10);
      return Number.isFinite(n) && n > acc ? n : acc;
    }, 0);
    return max > 0 ? max + 1 : 1001;
  },

  // Item Master and Bill Ledger may not have loaded yet this session --
  // ensured here (not just inside refreshNarrationList/applyDependentSizeList
  // themselves, which read the shared state synchronously) so the row's
  // Size/Narration suggestions are correct on the very first render instead
  // of silently empty until those tabs happen to be visited later. The POs
  // too, with the vendors they bring: the Dashboard's tile opens this form on
  // a session that may never have visited this tab.
  async _ensureRowSuggestionData() {
    await Promise.all([
      this.ensureLoaded(),
      App.Item ? App.Item.ensureLoaded() : Promise.resolve(),
      App.Bill ? App.Bill.ensureLoaded() : Promise.resolve()
    ]);
  },

  async openCreateModal() {
    document.getElementById('poForm')?.reset();

    const existingPoNumber = document.getElementById('existingPoNumber');
    if (existingPoNumber) existingPoNumber.value = '';
    App.Utils.keepVersion('poForm', null);

    const formTitle = document.getElementById('formTitle');
    if (formTitle)
      formTitle.innerText = `Create New Purchase Order (Draft #${this.getNextPoNumber()})`;

    const submitBtn = document.getElementById('poSubmitBtn');
    if (submitBtn) submitBtn.innerText = 'Generate Purchase Order';

    const poDateInput = document.querySelector(
      'input[type="date"][name="poDate"]'
    );
    if (poDateInput) poDateInput.value = todayIso();

    const formVendor = document.getElementById('formVendor');
    if (formVendor) {
      if (
        window.jQuery?.fn?.select2 &&
        window.jQuery(formVendor).data('select2')
      ) {
        window.jQuery(formVendor).val(null).trigger('change');
      } else {
        formVendor.value = '';
      }
    }

    const itemsBody = document.getElementById('itemsBody');
    if (itemsBody) itemsBody.innerHTML = this.getRowHtml();

    const rateBox = document.getElementById('rateComparison');
    if (rateBox) rateBox.style.display = 'none';

    const printBtn = document.getElementById('poModalPrintBtn');
    if (printBtn) printBtn.style.display = 'none';

    await this._ensureRowSuggestionData();
    this.refreshRowSizeLists();
    this.refreshRowNarrationLists();
    App.Utils.setFormButtonsForMode('poCancelBtn', 'poExitBtn', 'poSubmitBtn', false, 'Generate Purchase Order');
    App.Nav.clear('editPoModal');
    safeModalShow('editPoModal');
  },

  // Re-filters every row's size <datalist> to match its currently entered item
  // name. Needed after bulk-rendering rows (create/edit) since getRowHtml()
  // only wires up the empty datalist shell, not its filtered contents.
  refreshRowSizeLists() {
    $$('#itemsBody .item-name').forEach(nameInput => {
      if (nameInput.value.trim()) App.Utils.applyDependentSizeList(nameInput, '.item-size');
    });
  },

  // Populates a row's Narration <datalist> from PO/Bill history. Item
  // identity is name + size (narration is just descriptive text for
  // that same physical item, and can vary by vendor/entry) — so
  // suggestions are scoped to this row's name + size: vendor-matched
  // history first, falling back to any vendor's history for that name
  // + size, then to the Item Master's own narration. With `fill` -- the
  // operator has just changed the item or the vendor, not merely opened
  // the PO -- it also suggests the narration when there is only one.
  refreshNarrationList(row, { fill = false } = {}) {
    if (!row) return;
    const datalist = $('datalist.row-narration-list', row);
    const narrationInput = $('.item-narration', row);
    if (!datalist || !narrationInput) return;

    const name = $('.item-name', row)?.value?.trim();
    const size = $('.item-size', row)?.value?.trim() || '';
    const vendor = (document.getElementById('formVendor')?.value || '').trim();
    if (!name) {
      datalist.innerHTML = '';
      if (fill) App.Utils.suggest(narrationInput, '');
      return;
    }

    const nameLower = name.toLowerCase();
    const sizeLower = size.toLowerCase();
    const vendorLower = vendor.toLowerCase();

    const collect = requireVendorMatch => {
      const narrations = new Set();
      const scan = records => (records || []).forEach(rec => {
        if (requireVendorMatch && String(rec.vendor || '').trim().toLowerCase() !== vendorLower) return;
        (rec.items || []).forEach(it => {
          if (String(it.name || '').trim().toLowerCase() === nameLower &&
              String(it.size || '').trim().toLowerCase() === sizeLower &&
              it.narration) narrations.add(it.narration);
        });
      });
      scan(App.State.globalPOs);
      scan(App.State.globalBills);
      return narrations;
    };

    let narrations = vendorLower ? collect(true) : new Set();
    if (narrations.size === 0) narrations = collect(false);

    if (narrations.size === 0) {
      const masterItem = (App.State.globalItems || []).find(i =>
        String(i.name || '').trim().toLowerCase() === nameLower &&
        String(i.size || '').trim().toLowerCase() === sizeLower
      );
      if (masterItem?.narration) narrations.add(masterItem.narration);
    }

    datalist.innerHTML = [...narrations].map(n => `<option value="${escapeHtml(n)}">`).join('');
    if (!fill) return;
    const only = narrations.size === 1 ? [...narrations][0] : '';
    const asSaved = App.Utils.onSavedItem($('.item-name', row), $('.item-size', row));
    App.Utils.suggest(narrationInput, asSaved ? narrationInput.defaultValue : only);
  },

  refreshRowNarrationLists() {
    $$('#itemsBody tr').forEach(row => this.refreshNarrationList(row));
  },

  async openEditModal(index) {
    const po = App.State.globalPOs[index];
    if (!po) {
      App.Utils.showToast('Purchase order not found.', true);
      return;
    }

    document.getElementById('poForm')?.reset();

    const existingPoNumber = document.getElementById('existingPoNumber');
    if (existingPoNumber) existingPoNumber.value = po.poNumber || '';
    App.Utils.keepVersion('poForm', po);

    const formTitle = document.getElementById('formTitle');
    if (formTitle)
      formTitle.innerText = `Edit Purchase Order #${po.poNumber}`;

    const submitBtn = document.getElementById('poSubmitBtn');
    if (submitBtn) submitBtn.innerText = 'Update Database';

    const poDateInput = document.querySelector(
      'input[type="date"][name="poDate"]'
    );
    if (poDateInput) poDateInput.value = normalizeDateForInput(po);

    const vendorSelect = document.getElementById('formVendor');
    if (vendorSelect) {
      if (
        vendorSelect.tagName === 'SELECT' &&
        po.vendor &&
        !Array.from(vendorSelect.options).some(o => App.Utils.sameText(o.value, po.vendor))
      ) {
        vendorSelect.add(new Option(App.Utils.formatNameCase(po.vendor), po.vendor, true, true));
      }
      if (
        window.jQuery?.fn?.select2 &&
        window.jQuery(vendorSelect).data('select2')
      ) {
        window.jQuery(vendorSelect).val(po.vendor || '').trigger('change');
      } else {
        vendorSelect.value = po.vendor || '';
      }
    }

    App.Utils.setFieldValues({
      formContact: po.contact || '',
      formDesc: po.poDescription || '',
      formRemarks: po.poRemarks || '',
      formSuppRem: po.supplierRemarks || ''
    });

    const tbody = document.getElementById('itemsBody');
    if (tbody)
      tbody.innerHTML =
        (po.items || []).map(item => this.getRowHtml(item)).join('') ||
        this.getRowHtml();

    const rateBox = document.getElementById('rateComparison');
    if (rateBox) rateBox.style.display = 'none';

    const printBtn = document.getElementById('poModalPrintBtn');
    if (printBtn) printBtn.style.display = '';

    await this._ensureRowSuggestionData();
    this.refreshRowSizeLists();
    this.refreshRowNarrationLists();
    App.Utils.setFormButtonsForMode('poCancelBtn', 'poExitBtn', 'poSubmitBtn', true, 'Update Database');
    App.Nav.register(
      'editPoModal',
      (App.State.filteredPOs || []).map(p => p.poNumber),
      po.poNumber,
      (poNumber) => {
        const idx = App.State.globalPOs.findIndex(p => String(p.poNumber) === String(poNumber));
        if (idx !== -1) this.openEditModal(idx);
      }
    );
    safeModalShow('editPoModal');
  },

  // Print button inside editPoModal itself (edit mode only). Resolves
  // the array index from the hidden existingPoNumber field since the
  // form only tracks the PO number, not the App.State.globalPOs index.
  printCurrent() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }
    const poNumber = document.getElementById('existingPoNumber')?.value;
    if (!poNumber) return;
    const index = App.State.globalPOs.findIndex(po => String(po.poNumber) === String(poNumber));
    if (index === -1) return;
    this.print(index);
  },

  async delete(poNumber) {
    App.Utils.confirmAction(
      `Are you sure you want to delete PO #${poNumber}? Bills already linked to it will keep their PO reference and are not affected.`,
      async () => {
        try {
          const res = await Api.mutate('deletePO', poNumber);
          App.Utils.showToast(
            res?.message || 'Delete completed.',
            !res?.success
          );
          if (res?.success) await this.loadData();
        } catch (err) {
          App.Utils.showToast(
            err.message || 'Failed to delete PO.',
            true
          );
        }
      }
    );
  },

  addRow() {
    document
      .getElementById('itemsBody')
      ?.insertAdjacentHTML('beforeend', this.getRowHtml());
  },

  getRowHtml(item = {}) {
    const rowUid = `po-${++App.State.rowSeq}`;
    // A saved line keeps the unit it was raised in (see
    // App.Utils.applyDefaultBaseUnit), and shows what it comes to.
    const unitItem = item.name ? App.Utils.itemUnitKey(item.name, item.size) : '';
    const unitHint = item.name
      ? App.Utils.unitHintText(App.Utils.findItemRecord(item.name, item.size), item.qty, item.unit || 'Pcs')
      : '';
    return `
    <tr${unitItem ? ` data-unit-item="${escapeHtml(unitItem)}"` : ''}>
      <td><input type="text"   class="form-control item-name"      list="itemList" value="${escapeHtml(item.name || '')}" required></td>
      <td><input type="text"   class="form-control item-narration" list="narrationList-${rowUid}" value="${escapeHtml(item.narration || '')}">
          <datalist class="row-narration-list" id="narrationList-${rowUid}"></datalist></td>
      <td><input type="text"   class="form-control item-size"      list="sizeList-${rowUid}" value="${escapeHtml(item.size || '')}">
          <datalist class="row-size-list" id="sizeList-${rowUid}"></datalist></td>
      <td><input type="number" class="form-control item-qty"   min="0" step="any"   value="${escapeHtml(String(item.qty ?? ''))}" required>
          <div class="form-text unit-conv-hint" data-role="unit-conv-hint">${escapeHtml(unitHint)}</div></td>
      <td><input type="text"   class="form-control item-unit"      list="unitList" value="${escapeHtml(item.unit || 'Pcs')}"></td>
      <td><input type="number" class="form-control item-price" min="0" step="any"    value="${escapeHtml(String(item.price ?? ''))}" required></td>
      <td><button type="button" class="btn btn-outline-danger btn-sm" data-action="remove-row">✕</button></td>
    </tr>`;
  },

  checkRate(input) {
    const box = document.getElementById('rateComparison');
    if (!box) return;

    const row = input?.closest('tr');
    const vendorName = (document.getElementById('formVendor')?.value || '').trim().toLowerCase();
    const itemName = (row ? ($('.item-name', row)?.value || '') : (input?.value || '')).trim().toLowerCase();
    const itemSize = (row ? ($('.item-size', row)?.value || '') : '').trim().toLowerCase();

    if (!itemName) {
      box.style.display = 'none';
      return;
    }

    const item = App.State.globalItems.find(
      i => (i.name || '').trim().toLowerCase() === itemName &&
           (i.size || '').trim().toLowerCase() === itemSize
    );

    if (!item || !(item.vendors || []).length) {
      box.style.display = 'none';
      return;
    }

    // Each vendor's rate is held per the item's Purchase Unit.
    const perUnit = item.purchaseUnit || item.baseUnit || 'Pcs';
    const parts = item.vendors.map(v => {
      const isCurrent = vendorName && (v.vendor || '').trim().toLowerCase() === vendorName;
      const label = `${escapeHtml(App.Utils.formatNameCase(v.vendor))}: <strong>${formatRate(v.rate)}</strong>/${escapeHtml(perUnit)}`;
      return isCurrent ? `<span class="text-primary">${label}</span>` : label;
    });

    box.style.display = 'block';
    box.innerHTML = `<strong>System Info:</strong> ${parts.join(' &nbsp;|&nbsp; ')}`;
  },

  // Auto-fills a PO row's Unit Price from the last known rate (master
  // negotiated rate, or latest PO/Bill rate) for the entered item +
  // vendor. Never overwrites a price the user already typed, and takes its
  // own out again when the row's item, vendor and unit have none on file:
  // the rate left there is saved as this vendor's for this item. Guarded
  // against App.Bill not existing yet (Bill Ledger is a later round) --
  // just no-ops instead of throwing.
  autoFillRate(row) {
    if (typeof App.Bill === 'undefined') return;

    const name = $('.item-name', row)?.value?.trim();
    const size = $('.item-size', row)?.value?.trim() || '';
    const narration = $('.item-narration', row)?.value?.trim() || '';
    const vendor = document.getElementById('formVendor')?.value || '';
    const priceInput = $('.item-price', row);
    const unit = $('.item-unit', row)?.value?.trim() || 'Pcs';

    if (!priceInput) return;
    const rate = name ? App.Bill.getLatestRate(name, size, narration, vendor, '', unit) : null;
    App.Utils.suggest(priceInput, rate !== null && rate > 0 ? String(rate) : '');
  },

  serializeForm() {
    const form = document.getElementById('poForm');
    const formData = Object.fromEntries(new FormData(form));
    let totalQty = 0;
    const items = [];

    $$('#itemsBody tr').forEach(row => {
      const name = $('.item-name', row)?.value?.trim();
      if (!name) return;
      const qty = toNumber($('.item-qty', row)?.value);
      totalQty += qty;
      items.push({
        name,
        narration: $('.item-narration', row)?.value?.trim() || '',
        size: $('.item-size', row)?.value?.trim() || '',
        qty,
        unit: $('.item-unit', row)?.value?.trim() || 'Pcs',
        price: toNumber($('.item-price', row)?.value)
      });
    });

    const poDateInput = document.querySelector(
      'input[type="date"][name="poDate"]'
    );
    if (poDateInput?.value) formData.poDate = poDateInput.value;

    formData.items = JSON.stringify(items);
    formData.totalQty = totalQty;

    return { formData, items };
  },

  // ── Print / PDF (dead code until App.Print exists) ─────────────────

  // See bill.js -- the builder is shared with MApp so both shells print
  // one PO. The two Print Options checkboxes stay here: they are desktop
  // UI, and the builder takes their answer rather than reading the DOM.
  populatePrintData(index) {
    const po = App.State.globalPOs[index];
    if (!po) return null;
    return this._fillPrintContainer(po);
  },

  // The one way a PO is drawn on this shell: into #print-po-container, by
  // the builder the phone uses too. Print, Download PDF and Share for a row,
  // and every page of Print Selected, Download PDFs and Share Selected.
  //
  // The bulk paths used to draw their own copy (buildPOPrintPageHtml), the
  // same layout written out a second time. It matched today, which is
  // exactly how the two Production Sheet layouts started: every change to
  // the PO had to be made twice, or a stack of POs and a single PO drifted.
  _fillPrintContainer(po) {
    return PrintTemplates.poDocument(po, App.Print.templateDeps(), {
      includeRates: document.getElementById('printWithRates')?.checked ?? true,
      includeTotal: document.getElementById('printWithTotal')?.checked ?? true
    });
  },

  print(index) {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const po = this.populatePrintData(index);
    if (!po) return;

    // Same name the Download button produces, so Print -> Save as PDF and
    // Download PDF put the identical filename in front of the user.
    App.Print.trigger('print-po-container',
      App.Print.docName({ type: 'PO', key: po.poNumber, party: po.vendor }));
  },

  // Backs the row's "Download PDF" button. With one renderer, downloading a
  // PDF is what the print dialog's "Save as PDF" does, so this reaches the
  // same place as "Print Document" -- same container, same filename. Kept as
  // its own method so the button and its data-action are unchanged.
  //
  // `button` is the row's button, as Share's is: it says "Preparing…" and
  // stays disabled while the PDF renders. Without it the press showed nothing
  // for the length of the render, and a second press saved a second file.
  async downloadPDF(index, button) {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('PDF export');
      return;
    }

    const po = this.populatePrintData(index);
    if (!po) {
      console.warn('[PDF] No PO data available');
      return;
    }

    const filename = App.Print.docFilename({ type: 'PO', key: po.poNumber, party: po.vendor });

    // populatePrintData has just filled the static template, so this sends
    // exactly the markup App.PO.print would have printed.
    await App.Print.downloadContainer('print-po-container', filename, { buttonId: button });
  },

  // The row's "Share": the PDF Download PDF saves, under the same name,
  // handed to the share sheet instead. `button` is the row's button, which
  // shows it is working while the PDF renders.
  async share(index, button) {
    const po = this.populatePrintData(index);
    if (!po) return;
    await App.Print.shareContainer('print-po-container',
      App.Print.docName({ type: 'PO', key: po.poNumber, party: po.vendor }), { buttonId: button });
  },

  // Item x vendor rate/last-purchase-date catalog, built purely from
  // App.State.globalPOs/globalItems -- no RPC, no App.Print dependency,
  // so this is genuinely portable in full this round. Item Master may not
  // have loaded yet this session, so ensureLoaded it first (globalPOs is
  // already guaranteed -- this is only reachable from the PO tab itself).
  async openVendorCatalog() {
    const tbody = document.getElementById('vendorCatalogBody');
    if (!tbody) return;
    if (App.Item) await App.Item.ensureLoaded();

    const sortedPOs = [...(App.State.globalPOs || [])].sort((a, b) =>
      parseRecordDate(b.poDateRaw, b.poDate) - parseRecordDate(a.poDateRaw, a.poDate)
    );

    const lastPurchaseByKey = new Map();
    sortedPOs.forEach(po => {
      const vLower = (po.vendor || '').trim().toLowerCase();
      (po.items || []).forEach(i => {
        const key = [
          vLower,
          (i.name || '').trim().toLowerCase(),
          (i.size || '').trim().toLowerCase(),
          (i.narration || '').trim().toLowerCase()
        ].join('|');
        if (!lastPurchaseByKey.has(key)) lastPurchaseByKey.set(key, po.poDate || '');
      });
    });

    const rows = [];
    for (const item of (App.State.globalItems || [])) {
      for (const v of (item.vendors || [])) {
        const vLower = (v.vendor || '').trim().toLowerCase();
        const nameLower = (item.name || '').trim().toLowerCase();
        const sizeLower = (item.size || '').trim().toLowerCase();
        const narrationLower = (item.narration || '').trim().toLowerCase();
        const lastDate = lastPurchaseByKey.get([vLower, nameLower, sizeLower, narrationLower].join('|')) || '';
        rows.push({ name: item.name, size: item.size || '', narration: item.narration || '', vendor: v.vendor, rate: v.rate, lastDate });
      }
    }

    rows.sort((a, b) => (a.name + a.size).localeCompare(b.name + b.size));

    tbody.innerHTML = rows.map(r => `
      <tr>
        <td>${escapeHtml(r.name)}</td>
        <td>${escapeHtml(r.size)}</td>
        <td>${escapeHtml(r.narration)}</td>
        <td>${escapeHtml(App.Utils.formatNameCase(r.vendor))}</td>
        <td class="text-end">${formatRate(r.rate)}</td>
        <td>${escapeHtml(r.lastDate)}</td>
      </tr>`).join('');

    const searchInput = document.getElementById('vendorCatalogSearch');
    if (searchInput) {
      searchInput.value = '';
      searchInput.oninput = () => {
        const q = searchInput.value.trim().toLowerCase();
        $$('#vendorCatalogBody tr').forEach(tr => {
          tr.style.display = !q || tr.textContent.toLowerCase().includes(q) ? '' : 'none';
        });
      };
    }

    safeModalShow('vendorCatalogModal');
  }
};

// Form submit handler -- ported from Script_Core.html's poForm listener.
// Adapted to Api.mutate (not Api.call): po_service.py's savePO is
// mutation=True, so rpc.py requires a fresh X-Mutation-Id per call --
// google.script.run needed no such header, so source used a plain
// Api.call here.
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('poForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const { formData, items } = App.PO.serializeForm();

    // Select2 hides the native <select>, so the browser's "required"
    // validation never fires on the vendor field -- check it explicitly.
    if (!String(formData.vendor || '').trim()) {
      App.Utils.showToast('Please select a vendor.', true);
      return;
    }
    if (!items.length) {
      App.Utils.showToast('Please add at least one item to the PO.', true);
      return;
    }

    const isEdit = !!formData.existingPoNumber;
    setDisabled('poSubmitBtn', true);
    try {
      const res = await Api.mutate('savePO', formData);
      if (res?.success && !isEdit) {
        // A brand-new PO's sorted/paginated position can't be determined
        // cheaply on the client -- full reload here (an edit doesn't need
        // to, see App.PO.patchRowInPlace).
        await App.PO.loadData();
        App.PO.openCreateModal();
      } else if (res?.success && isEdit) {
        // Save (edit mode): patch just this one PO's data + <tr> in place
        // instead of a full loadData() reload -- falls back to a full
        // reload if the PO can't be patched.
        const patched = res.data && res.data.po
          ? App.PO.patchRowInPlace(res.data.po)
          : false;
        if (!patched) await App.PO.loadData();

        // Stay open on the SAME PO instead of closing -- Exit (App.Nav.exit)
        // is the only way to close from here now. poNumber is server-
        // assigned and never user-editable, so it's a safe stable key to
        // re-find this record by.
        const freshIndex = App.State.globalPOs.findIndex(p => String(p.poNumber) === String(formData.existingPoNumber));
        if (freshIndex !== -1) {
          App.PO.openEditModal(freshIndex);
        } else {
          safeModalHide('editPoModal');
        }
      } else if (res?.data?.recordChanged) {
        await App.PO.loadData();
      }
      App.Utils.showToast(res?.message || 'PO saved.', !res?.success, res?.success
        ? { type: 'po', value: res.data?.po?.poNumber || formData.existingPoNumber || formData.poNumber }
        : null);
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to save PO.', true);
    } finally {
      setDisabled('poSubmitBtn', false);
    }
  });

  // Live rate comparison + narration/rate autofill as item fields change
  // (ported from Script_Core.html's bindGlobalEvents 'input' delegate).
  document.addEventListener('input', e => {
    if (e.target.matches('#itemsBody .item-name')) {
      App.Utils.applyDependentSizeList(e.target, '.item-size');
    }
    // The size first: the unit, narration and rate are the item's, and the
    // item is its name and size together.
    if (e.target.matches('#itemsBody .item-name, #itemsBody .item-size')) {
      App.Utils.followItemSize(e.target, '.item-name', '.item-size');
      App.Utils.applyDefaultBaseUnit(e.target, '.item-name', '.item-size', '.item-unit');
      App.PO.refreshNarrationList(e.target.closest('tr'), { fill: true });
      App.PO.autoFillRate(e.target.closest('tr'));
    }
    // The operator picked a unit: a suggested rate is re-quoted in it.
    if (e.target.matches('#itemsBody .item-unit')) {
      App.Utils.applyDefaultBaseUnit(e.target, '.item-name', '.item-size', '.item-unit');
      App.PO.autoFillRate(e.target.closest('tr'));
    }
    if (e.target.matches('#itemsBody .item-price, #itemsBody .item-narration')) {
      delete e.target.dataset.suggested;
    }
    if (e.target.matches('#itemsBody .item-name, #itemsBody .item-size, #itemsBody .item-qty, #itemsBody .item-unit')) {
      App.Utils.refreshUnitHint(e.target.closest('tr'), '.item-name', '.item-size', '.item-qty');
    }
    if (e.target.matches('#itemsBody .item-narration')) {
      App.PO.autoFillRate(e.target.closest('tr'));
    }
  });

  // Rate comparison on item-name or item-size blur (capture phase).
  document.addEventListener(
    'blur',
    e => {
      if (e.target.matches('.item-name') || e.target.matches('.item-size'))
        App.PO.checkRate(e.target);
    },
    true
  );

  App.Utils.onPick('formVendor', () => $$('#itemsBody tr').forEach(row => {
    App.PO.refreshNarrationList(row, { fill: true });
    App.PO.autoFillRate(row);
  }));
});
