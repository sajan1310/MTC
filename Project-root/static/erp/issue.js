'use strict';
// issue.js -- App.Issue, ported from Apps_Script/Script_Return.html (App.Issue
// lives there alongside App.Return/App.Wastage, despite its own UI living in
// Production's "Issued Stock" sub-tab -- see View_Production.html).
//
// Records ad-hoc issuance of Stock items -- components a contractor needs
// beyond what a Process's own recipe (BOM) calls for. Separate from
// Production's Components Consumed list: issuing an item here never touches
// a lot's BOM/costing, it only debits Stock directly. Create-only in the
// source (module_issue.js has no edit path); openEditModal/saveIssueStock's
// existingIssueId are a deliberate PWA-only addition -- issueId itself
// never changes on edit, matching how it has no override field on create
// either. No singular delete -- only bulk delete (which a single row's own
// Delete button also calls, with a one-element array).
//
// Adaptations from source (documented, not silent):
// - saveIssueStock/deleteIssueBulk use Api.mutate (not Api.call): both are
//   mutation=True on the backend.
// - deleteSingle/bulkDelete build the deletedIds comparison Set
//   case-insensitively (`.map(id => String(id).toLowerCase())` on both
//   sides) to match deleteIssueBulk's own lowercasing of every ID before
//   returning it -- the exact same bug class already found and fixed for
//   Return/Wastage in Round 6 (deletePOsBulk/deleteReturnsBulk/
//   deleteWastageBulk all do this too), and issueId's own shape
//   (`ISS-YYYYMMDD-HHMMSS`) means lowercasing DOES change it (the "ISS"
//   prefix), so this isn't a no-op here either.
// - bulkPrint/print are guarded behind App.Print not existing yet; their
//   builder (buildIssuePrintPageHtml) stays as ported dead code.
// - "Issue Stock" buttons in Production's own partial (main toolbar +
//   Issued Stock sub-tab), previously data-action="not-ported-yet"
//   placeholders, now call the real App.Issue.openIssueModal() directly.

App.Issue = {
  async loadData() {
    const tbody = document.getElementById('issueTableBody');
    if (tbody) App.Utils.tableLoading(tbody, 8, 'Loading Issued Stock…');

    try {
      const res = await Api.call('getIssueData');
      if (!res?.success) {
        App.Utils.showToast(res?.message || 'Failed to load issued stock records.', true);
        return;
      }
      App.State.globalIssues = Array.isArray(res.data) ? res.data : [];
      App.State.selectedIssues = [];
      // Re-applies the search, date window and order the toolbar is
      // showing, so a reload after a save never lists more than it says.
      this.applyFilters();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      App.Utils.showToast(err.message || 'Failed to load issued stock records.', true);
    }
  },

  filterData(searchTerm) {
    App.State.issueSearchTerm = String(searchTerm || '');
    this.applyFilters();
  },

  // The date window, set from the toolbar's date button (App.ListControls).
  filterByDateRange() {
    App.Utils.readDateRange('issue', 'issueDateFrom', 'issueDateTo');
    this.applyFilters();
  },

  clearDateRange() {
    App.Utils.clearDateRange('issue', 'issueDateFrom', 'issueDateTo');
    this.applyFilters();
  },

  applyFilters() {
    const term = App.State.issueSearchTerm.toLowerCase().trim();
    const range = App.Utils.dateRange('issue');

    App.State.filteredIssues = App.State.globalIssues.filter(iss => {
      if (!App.Utils.inDateRange(iss.dateRaw, iss.date, range.from, range.to)) return false;
      if (term) {
        const itemsText = (iss.items || []).map(it => `${it.name || ''} ${it.size || ''}`).join(' ');
        const haystack = `${iss.issueId || ''} ${iss.issuedTo || ''} ${iss.reference || ''} ${itemsText} ${iss.remarks || ''}`;
        if (!App.Utils.matchesKeywords(haystack, term)) return false;
      }
      return true;
    });

    this.sortFiltered();
    App.State.issueCurrentPage = 1;
    this.renderTable();
  },

  // Orders picked from the toolbar's ⇅ menu or a sortable column header
  // (production.html, Issued Stock). dateDesc is getIssueData's own
  // order, and the sort is stable, so the default view is unchanged.
  SORT_COMPARATORS: {
    dateDesc: (a, b) => parseRecordDate(b.dateRaw, b.date) - parseRecordDate(a.dateRaw, a.date),
    dateAsc: (a, b) => parseRecordDate(a.dateRaw, a.date) - parseRecordDate(b.dateRaw, b.date),
    issuedToAsc: (a, b) => String(a.issuedTo || '').localeCompare(String(b.issuedTo || '')),
    issuedToDesc: (a, b) => String(b.issuedTo || '').localeCompare(String(a.issuedTo || '')),
    qtyDesc: (a, b) => (b.totalQty || 0) - (a.totalQty || 0),
    qtyAsc: (a, b) => (a.totalQty || 0) - (b.totalQty || 0)
  },

  sortFiltered() {
    const cmp = this.SORT_COMPARATORS[App.State.issueSortBy];
    if (cmp) App.State.filteredIssues.sort(cmp);
  },

  sortBy(value) {
    App.State.issueSortBy = value;
    this.sortFiltered();
    App.State.issueCurrentPage = 1;
    this.renderTable();
  },

  changePage(page) {
    App.State.issueCurrentPage = App.Utils.clampPage(
      page, App.State.filteredIssues.length, App.State.issueRowsPerPage
    );
    this.renderTable();
  },

  renderTable() {
    const tbody = document.getElementById('issueTableBody');
    if (!tbody) return;

    const emptyState = document.getElementById('issueEmptyState');
    if (!App.State.filteredIssues.length) {
      tbody.innerHTML = '';
      if (emptyState) emptyState.style.display = 'block';
      App.Utils.renderPagination('issuePagination', 0, 1, App.State.issueRowsPerPage, 'issue-page', 'Issue');
      this.updateBulkButtons();
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    const { filteredIssues, issueCurrentPage: cur, issueRowsPerPage: rpp } = App.State;
    const start = (cur - 1) * rpp;
    const pageItems = filteredIssues.slice(start, start + rpp);

    const selectAllChk = document.getElementById('selectAllIssue');
    if (selectAllChk) {
      selectAllChk.checked = pageItems.length > 0 &&
        pageItems.every(iss => App.Selection.isSelected(App.State.selectedIssues, String(iss.issueId)));
    }

    tbody.innerHTML = pageItems.map(iss => {
      const key = String(iss.issueId);
      const checkedAttr = App.Selection.isSelected(App.State.selectedIssues, key) ? 'checked' : '';

      const itemsPreview = (iss.items || []).slice(0, 3).map(it => {
        const namePart = escapeHtml(it.name || '—');
        const sizePart = it.size ? ` (${escapeHtml(it.size)})` : '';
        return `${namePart}${sizePart} ×${it.qty}`;
      }).join('<br>') + (iss.items.length > 3 ? `<br><em>+${iss.items.length - 3} more…</em>` : '');

      const refBadge = iss.reference
        ? `<span class="badge bg-secondary">${escapeHtml(iss.reference)}</span>`
        : '<span class="text-muted">—</span>';

      return `
      <tr data-issue-key="${escapeHtml(key)}">
        <td class="text-center">
          <input type="checkbox" class="form-check-input issue-select-chk" data-key="${escapeHtml(key)}" ${checkedAttr} onchange="App.Issue.onRowSelectChange()">
        </td>
        <td><strong class="text-dark">${escapeHtml(iss.issueId || '')}</strong></td>
        <td>${escapeHtml(iss.date || '')}</td>
        <td>${escapeHtml(App.Utils.formatNameCase(iss.issuedTo))}</td>
        <td>${refBadge}</td>
        <td><small class="text-muted">${itemsPreview}</small></td>
        <td class="text-center fw-bold">${escapeHtml(String(iss.totalQty ?? 0))}</td>
        <td class="text-center">
          <button class="btn btn-sm btn-outline-primary w-100 mb-1"
                  onclick="App.Issue.openEditModal(this.closest('tr').dataset.issueKey)">Edit</button>
          <button class="btn btn-sm btn-outline-dark w-100 mb-1"
                  onclick="App.Issue.print(this.closest('tr').dataset.issueKey)">Print</button>
          <button class="btn btn-sm btn-outline-success w-100 mb-1"
                  onclick="App.Issue.downloadPDF(this.closest('tr').dataset.issueKey, this)">Download PDF</button>
          <button class="btn btn-sm btn-outline-secondary w-100 mb-1"
                  onclick="App.Issue.share(this.closest('tr').dataset.issueKey, this)">Share</button>
          <button class="btn btn-sm btn-danger w-100"
                  onclick="App.Issue.deleteSingle(this.closest('tr').dataset.issueKey)">Delete</button>
        </td>
      </tr>`;
    }).join('');

    App.Utils.renderPagination('issuePagination', filteredIssues.length, cur, rpp, 'issue-page', 'Issue');
    this.updateBulkButtons();
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedIssues, 'issue-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedIssues, 'issue-select-chk', 'selectAllIssue');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    const count = App.State.selectedIssues.length;
    App.Selection.updateButton('btnBulkDeleteIssue', count, '<i class="bi bi-trash"></i> Delete Selected');
    App.Selection.updateButton('btnBulkPrintIssue', count, '<i class="bi bi-printer"></i> Print Selected');
    App.Selection.updateButton('btnBulkDownloadPdfIssue', count, '<i class="bi bi-file-earmark-pdf"></i> Download PDFs');
    App.Selection.updateButton('btnBulkShareIssue', count, '<i class="bi bi-share"></i> Share Selected');
  },

  bulkPrint() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const selected = App.State.selectedIssues;
    if (!selected.length) {
      App.Utils.showToast('No issue records selected to print.', true);
      return;
    }

    const issues = App.State.globalIssues.filter(iss => App.Selection.isSelected(selected, String(iss.issueId)));
    if (!issues.length) return;

    App.Print.triggerBulk(issues, iss => this.buildIssuePrintPageHtml(iss), 'Stock_Issue_Receipts_Selected');
  },

  // One name for a receipt, whichever button saves or sends it, and the name
  // the phone gives it too: "ISS_20260928-101530_RameshKumar". The person it
  // was issued to is in it because a receipt shared into a chat is picked
  // out by who it is for.
  docName(iss) {
    return App.Print.docName({ type: 'ISS', key: iss.issueId, party: iss.issuedTo });
  },

  // The selected receipts as separately-named documents -- what Download
  // PDFs saves and Share Selected sends.
  _selectedDocuments() {
    const selected = App.State.selectedIssues;
    if (!selected.length) {
      App.Utils.showToast('No issues selected.', true);
      return [];
    }
    return App.State.globalIssues
      .filter(iss => App.Selection.isSelected(selected, String(iss.issueId)))
      .map(iss => ({ filename: `${this.docName(iss)}.pdf`, html: this.buildIssuePrintPageHtml(iss) }));
  },

  // "Download PDFs" -- one separately-named receipt per selected stock issue.
  async bulkDownloadPDF() {
    const documents = this._selectedDocuments();
    if (!documents.length) return;
    await App.Print.downloadMany(documents, App.Print.bulkZipName('ISS'),
      { buttonId: 'btnBulkDownloadPdfIssue' });
  },

  // "Share Selected" -- the same files, handed to the share sheet.
  async bulkShare() {
    const documents = this._selectedDocuments();
    if (!documents.length) return;
    await App.Print.shareMany(documents, App.Print.bulkZipName('ISS'),
      { buttonId: 'btnBulkShareIssue' });
  },

  // A row's own Download PDF and Share. `button` is the row's button, which
  // shows it is working while the PDF renders.
  async downloadPDF(issueId, button) {
    const iss = App.State.globalIssues.find(i => String(i.issueId) === String(issueId));
    if (!iss) return;
    await App.Print.downloadOne(this.buildIssuePrintPageHtml(iss), this.docName(iss), { buttonId: button });
  },

  async share(issueId, button) {
    const iss = App.State.globalIssues.find(i => String(i.issueId) === String(issueId));
    if (!iss) return;
    await App.Print.shareOne(this.buildIssuePrintPageHtml(iss), this.docName(iss), { buttonId: button });
  },

  // Single-record print for the per-row "Print" button -- reuses the
  // shared bulk-print container with a one-element array, same approach
  // as App.Return.print (Issue has no dedicated static single-print
  // template, only this shared build*PrintPageHtml).
  print(issueId) {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const iss = App.State.globalIssues.find(i => String(i.issueId) === String(issueId));
    if (!iss) return;

    App.Print.triggerBulk([iss], i => this.buildIssuePrintPageHtml(i), `Stock_Issue_Receipt_${iss.issueId}`);
  },

  // Builds a fully self-contained "Stock Issue Receipt" page for bulk printing.
  // The receipt itself lives in print-templates.js, which MApp loads too,
  // so a receipt printed from the floor is the same paper as one printed
  // from this desk.
  buildIssuePrintPageHtml(iss) {
    return PrintTemplates.issueNote(iss, App.Print.templateDeps());
  },

  // Every row's Item/Size suggestions and the Issued To box read Items
  // Master (#itemList and #vendorList, App.Item.populateDatalists). The
  // Production tab loads it, but the Dashboard's "Issue Stock" tile opens
  // this form on a session that may never have visited Production -- see
  // App.Return.ensureFormData. (Edit is only reachable from Production.)
  async openIssueModal(prefillReference) {
    if (App.Item) await App.Item.ensureLoaded();

    document.getElementById('issueStockForm')?.reset();
    this.resetToCreateMode();
    const dateInput = document.getElementById('issueDateInput');
    if (dateInput) dateInput.value = todayIso();
    const refInput = document.getElementById('issueReferenceInput');
    if (refInput) refInput.value = prefillReference || '';
    const tbody = document.getElementById('issueItemsBody');
    if (tbody) tbody.innerHTML = this.getRowHtml();
    safeModalShow('issueStockModal');
  },

  // Editing is a PWA-only addition -- module_issue.js has no edit path
  // (create-only, same as Wastage). issueId itself never changes; only
  // the header fields and item lines can be updated.
  openEditModal(issueId) {
    const iss = App.State.globalIssues.find(i => String(i.issueId) === String(issueId));
    if (!iss) return;

    document.getElementById('issueStockForm')?.reset();
    this.resetToCreateMode();

    document.getElementById('issueExistingId').value = iss.issueId;
    App.Utils.keepVersion('issueStockForm', iss);
    document.getElementById('issueDateInput').value = dateToInputValue(iss.dateRaw, iss.date);
    document.getElementById('issueIssuedTo').value = iss.issuedTo || '';
    document.getElementById('issueReferenceInput').value = iss.reference || '';
    document.getElementById('issueRemarksInput').value = iss.remarks || '';

    const tbody = document.getElementById('issueItemsBody');
    if (tbody) {
      tbody.innerHTML = (iss.items || []).map(item => this.getRowHtml(item)).join('') || this.getRowHtml();
    }

    const title = document.getElementById('issueModalTitle');
    if (title) title.innerHTML = `<i class="bi bi-pencil-square me-2"></i>Edit Issue ${escapeHtml(iss.issueId)}`;
    const submitBtn = document.getElementById('issueStockSubmitBtn');
    if (submitBtn) submitBtn.innerHTML = '<i class="bi bi-check2 me-1"></i>Update Issue';

    safeModalShow('issueStockModal');
  },

  addRow() {
    const tbody = document.getElementById('issueItemsBody');
    if (!tbody) return;
    tbody.insertAdjacentHTML('beforeend', this.getRowHtml());
  },

  getRowHtml(item = {}) {
    const rowUid = `issue-${++App.State.rowSeq}`;
    // A saved line keeps the unit it was entered in until a different item
    // is chosen on it (App.Utils.applyDefaultBaseUnit).
    const unitItem = item.name ? App.Utils.itemUnitKey(item.name, item.size) : '';
    return `
    <tr data-row-uid="${rowUid}"${unitItem ? ` data-unit-item="${escapeHtml(unitItem)}"` : ''}>
      <td><input type="text" class="form-control i-item-name" list="itemList" value="${escapeHtml(item.name || '')}" required placeholder="Item name"></td>
      <td><input type="text" class="form-control i-item-size" list="sizeList-${rowUid}" value="${escapeHtml(item.size || '')}" placeholder="Size">
          <datalist class="row-size-list" id="sizeList-${rowUid}"></datalist></td>
      <td><input type="number" class="form-control i-item-qty" step="any" value="${escapeHtml(String(item.qty ?? ''))}" required min="0.0001" placeholder="Qty"></td>
      <td><input type="text" class="form-control item-unit" list="unitList" value="${escapeHtml(item.unit || 'Pcs')}"></td>
      <td><input type="number" class="form-control i-item-rate" min="0" step="any" value="${escapeHtml(String(item.rate ?? ''))}" placeholder="Optional"></td>
      <td><button type="button" class="btn btn-outline-danger btn-sm" data-action="remove-row">✕</button></td>
    </tr>`;
  },

  serializeForm() {
    const form = document.getElementById('issueStockForm');
    const formData = Object.fromEntries(new FormData(form));
    formData.existingIssueId = document.getElementById('issueExistingId')?.value || '';
    const items = [];
    $$('#issueItemsBody tr').forEach(row => {
      const name = $('.i-item-name', row)?.value?.trim();
      if (!name) return;
      const rateVal = $('.i-item-rate', row)?.value;
      items.push({
        name,
        size: $('.i-item-size', row)?.value?.trim() || '',
        qty: toNumber($('.i-item-qty', row)?.value),
        unit: $('.item-unit', row)?.value?.trim() || 'Pcs',
        rate: rateVal ? toNumber(rateVal) : 0
      });
    });
    formData.items = JSON.stringify(items);
    return { formData, items };
  },

  async submit(e) {
    e.preventDefault();
    const { formData, items } = this.serializeForm();

    if (!items.length) {
      App.Utils.showToast('Add at least one item to issue.', true);
      return;
    }

    const saved = App.State.globalIssues.find(i => String(i.issueId) === formData.existingIssueId);
    const question = App.Utils.farDateQuestion('issue', formData.date, dateToInputValue(saved?.dateRaw, saved?.date));
    if (question) {
      App.Utils.confirmAction(question, () => this.save(formData));
      return;
    }
    await this.save(formData);
  },

  async save(formData) {
    const isEdit = !!formData.existingIssueId;
    const submitBtn = document.getElementById('issueStockSubmitBtn');
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving…'; }

    try {
      const res = await Api.mutate('saveIssueStock', formData);
      App.Utils.showToast(res?.message || 'Stock issued.', !res?.success);
      if (res?.success) {
        await this.loadData();
        if (typeof App.Production !== 'undefined') App.Production.renderAllActivity();
        this.enterSavedMode(res.data.issueId);
      } else if (res?.data?.recordChanged) {
        await this.loadData();
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to issue stock.', true);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = isEdit
          ? '<i class="bi bi-check2 me-1"></i>Update Issue'
          : '<i class="bi bi-box-arrow-up me-1"></i>Issue Stock';
      }
    }
  },

  // Post-save state: form locks read-only, submit button swaps for
  // Print + Done so the just-created record can be printed without
  // leaving the modal (mirrors Bill's edit-mode print button).
  enterSavedMode(issueId) {
    document.getElementById('issueSavedId').value = issueId;
    this.setFormReadOnly(true);
    document.getElementById('issueStockSubmitBtn').style.display = 'none';
    document.getElementById('issueStockPrintBtn').style.display = '';
    document.getElementById('issueStockDoneBtn').style.display = '';
  },

  setFormReadOnly(disabled) {
    const form = document.getElementById('issueStockForm');
    if (!form) return;
    // Only disable the input fields, "+ Add Item", and per-row remove
    // buttons -- NOT the footer Cancel/Print/Done/Submit buttons, which
    // live inside this same <form> and must stay clickable.
    form.querySelectorAll('input, select, textarea').forEach(el => { el.disabled = disabled; });
    const addBtn = form.querySelector('button[onclick="App.Issue.addRow()"]');
    if (addBtn) addBtn.disabled = disabled;
    form.querySelectorAll('#issueItemsBody button[data-action="remove-row"]').forEach(el => {
      el.disabled = disabled;
    });
  },

  printCurrent() {
    const issueId = document.getElementById('issueSavedId')?.value;
    if (issueId) this.print(issueId);
  },

  done() {
    bootstrap.Modal.getInstance(document.getElementById('issueStockModal'))?.hide();
    this.resetToCreateMode();
  },

  resetToCreateMode() {
    const savedId = document.getElementById('issueSavedId');
    if (savedId) savedId.value = '';
    const existingId = document.getElementById('issueExistingId');
    if (existingId) existingId.value = '';
    App.Utils.keepVersion('issueStockForm', null);
    this.setFormReadOnly(false);
    const title = document.getElementById('issueModalTitle');
    if (title) title.innerHTML = '<i class="bi bi-box-arrow-up me-2"></i>Issue Stock';
    const submitBtn = document.getElementById('issueStockSubmitBtn');
    if (submitBtn) {
      submitBtn.style.display = '';
      submitBtn.innerHTML = '<i class="bi bi-box-arrow-up me-1"></i>Issue Stock';
    }
    const printBtn = document.getElementById('issueStockPrintBtn');
    if (printBtn) printBtn.style.display = 'none';
    const doneBtn = document.getElementById('issueStockDoneBtn');
    if (doneBtn) doneBtn.style.display = 'none';
  },

  async deleteSingle(issueId) {
    App.Utils.confirmAction(
      `Delete issue record ${issueId} and all its items?`,
      async () => {
        try {
          const res = await Api.mutate('deleteIssueBulk', [issueId]);
          App.Utils.showToast(res?.message || 'Deleted.', !res?.success);
          if (res?.success) {
            const deleted = new Set((res.data?.deletedIds || [issueId]).map(id => String(id).toLowerCase()));
            App.State.globalIssues = App.State.globalIssues.filter(iss => !deleted.has(String(iss.issueId).toLowerCase()));
            App.State.filteredIssues = App.State.filteredIssues.filter(iss => !deleted.has(String(iss.issueId).toLowerCase()));
            App.State.selectedIssues = [];
            this.renderTable();
            if (typeof App.Production !== 'undefined') App.Production.renderAllActivity();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete.', true);
        }
      }
    );
  },

  async bulkDelete() {
    const selected = App.State.selectedIssues;
    if (!selected.length) return;

    App.Utils.confirmAction(
      `Permanently delete ${selected.length} issued stock record(s)?`,
      async () => {
        try {
          const res = await Api.mutate('deleteIssueBulk', selected);
          App.Utils.showToast(res?.message || 'Delete completed.', !res?.success);
          if (res?.success) {
            const deletedIds = new Set((res.data?.deletedIds || []).map(id => String(id).toLowerCase()));
            App.State.globalIssues = App.State.globalIssues.filter(iss => !deletedIds.has(String(iss.issueId).toLowerCase()));
            App.State.filteredIssues = App.State.filteredIssues.filter(iss => !deletedIds.has(String(iss.issueId).toLowerCase()));
            App.State.selectedIssues = [];
            this.renderTable();
            if (typeof App.Production !== 'undefined') App.Production.renderAllActivity();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete issued stock.', true);
        }
      }
    );
  }
};

document.addEventListener('DOMContentLoaded', function () {
  document.getElementById('issueStockForm')?.addEventListener('submit', e => App.Issue.submit(e));

  // Populates each row's own per-row size datalist from Item Master as
  // the operator types an item name, same pattern already established
  // for Return/Wastage's item rows.
  document.addEventListener('input', e => {
    if (e.target.matches('#issueItemsBody .i-item-name')) {
      App.Utils.applyDependentSizeList(e.target, '.i-item-size');
    }
    // A line is in its item's Base Unit unless the operator picks another.
    if (e.target.matches('#issueItemsBody .i-item-name, #issueItemsBody .i-item-size, #issueItemsBody .item-unit')) {
      App.Utils.followItemSize(e.target, '.i-item-name', '.i-item-size');
      App.Utils.applyDefaultBaseUnit(e.target, '.i-item-name', '.i-item-size', '.item-unit');
    }
  });
});
