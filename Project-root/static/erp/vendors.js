'use strict';
// vendors.js -- App.Vendor, ported from Apps_Script/Script_Vendors.html.
// Talks to already-shipped RPCs (app/erp/services/vendors_service.py):
// getVendorsData/saveVendor/deleteVendor/deleteVendorsBulk -- no backend
// changes needed, form field names match saveVendor's expected keys
// exactly (vendorName/contact/address/gstin/remarks/originalVendorName).
//
// syncFromPOHistory calls syncVendorsFromPOHistory (vendors_service.py),
// now real -- backfills Vendor Master + item-vendor rates from PO history.
//
// The vendor table's own "Pending" badge and the Ledger/Pending Orders/
// Rates tabs inside the profile modal all read App.State.globalPOs/
// globalBills/globalReturns (via calculateLedgerAndPending) -- loadData
// ensureLoads all three alongside Vendor's own data (see below) so this
// always reflects real history, not whatever tabs happened to be visited
// earlier this session. A visit to the tab, a profile and a print read them
// again: a bill entered on another computer belongs in all three.
// bulkPrint/printLedger are guarded against App.Print not existing yet
// (print pages are their own later round).

App.State.globalVendors = [];
App.State.filteredVendors = [];
App.State.vendorCurrentPage = 1;
App.State.vendorRowsPerPage = 10;
App.State.selectedVendors = [];

App.Vendor = {
  // Mirrors App.Item.ensureLoaded/App.Process.ensureLoaded -- lets a caller
  // outside the Vendor Master tab (e.g. a Bill/Return vendor picker, the
  // Vendor Profile modal's own Ledger tab) guarantee globalVendors is
  // populated without re-fetching if Vendor Master already loaded it, also
  // when there are no vendors (see App.PO._loaded).
  _loaded: false,

  async ensureLoaded() {
    if (this._loaded || App.State.globalVendors?.length) return;
    await this.loadData();
  },

  // `fresh` is a visit to the tab: the documents are read again rather than
  // only made sure of. Not for ensureLoaded, which PO.loadData calls.
  async loadData({ fresh = false } = {}) {
    const documents = page => (page ? (fresh ? page.loadData() : page.ensureLoaded()) : null);
    const vTbody = document.getElementById('vendorTableBody');
    if (vTbody) App.Utils.tableLoading(vTbody, 6, 'Loading Vendor Database...');

    try {
      // renderTable's own per-row "Pending" badge (see calculateLedgerAndPending)
      // reads globalPOs/globalBills/globalReturns -- fetched alongside Vendor's
      // own data (not just inside openProfileModal) so the table itself is
      // never showing "All Clear" for a vendor that actually has pending
      // history, just because PO/Bill/Return hadn't been visited yet.
      const [response] = await Promise.all([
        Api.call('getVendorsData'),
        documents(App.PO),
        documents(App.Bill),
        documents(App.Return)
      ]);
      if (!response.success) {
        App.Utils.showToast(response.message, true);
        App.Utils.tableError(vTbody, response.message);
        return;
      }
      App.State.globalVendors = response.data;
      this._loaded = true;
      App.State.filteredVendors = response.data;
      App.State.vendorCurrentPage = 1;
      App.State.selectedVendors = [];
      this.renderTable();
      if (App.PO && App.PO.populateVendorSelects) {
        App.PO.populateVendorSelects();
      }
    } catch (err) {
      App.Utils.tableError(vTbody, err && err.message);
      App.Utils.showToast(err.message || 'Failed to load vendors', true);
    }
  },

  // Everything a ledger is made of, as it is now. Read again within seconds,
  // the lists come from api.js's own memory.
  loadDocuments() {
    return Promise.all([App.PO, App.Bill, App.Return, App.Issue, App.Wastage].map(page => page && page.loadData()));
  },

  filterData(searchTerm) {
    const term = String(searchTerm || '').toLowerCase().trim();
    App.State.filteredVendors = term
      ? App.State.globalVendors.filter(v =>
        App.Utils.matchesKeywords(`${v.name} ${v.contact} ${v.gstin}`, term)
      )
      : App.State.globalVendors;
    App.State.vendorCurrentPage = 1;
    this.renderTable();
  },

  changePage(page) {
    App.State.vendorCurrentPage = App.Utils.clampPage(page, App.State.filteredVendors.length, App.State.vendorRowsPerPage);
    this.renderTable();
  },

  renderTable() {
    const tbody = document.getElementById('vendorTableBody');
    if (!tbody) return;

    const { filteredVendors, vendorCurrentPage: cur, vendorRowsPerPage: rpp } = App.State;
    const start = (cur - 1) * rpp;
    const pageItems = filteredVendors.slice(start, start + rpp);

    const selectAllChk = document.getElementById('selectAllVendors');
    if (selectAllChk) {
      selectAllChk.checked = pageItems.length > 0 &&
        pageItems.every(v => App.Selection.isSelected(App.State.selectedVendors, v.name));
    }

    let html = '';
    pageItems.forEach(v => {
      const { pendingList } = this.calculateLedgerAndPending(v.name);
      // Items, not units: adding pieces, pairs and Gross of spokes together
      // gave one number that meant nothing.
      const pendingCount = pendingList.filter(p => p.pending > 0.0001).length;
      const pendingBadge = pendingCount > 0
        ? `<span class="badge bg-warning text-dark">${pendingCount} ${pendingCount === 1 ? 'Item' : 'Items'} Pending</span>`
        : `<span class="badge bg-success">All Clear</span>`;

      const checkedAttr = App.Selection.isSelected(App.State.selectedVendors, v.name) ? 'checked' : '';
      html += `<tr>
        <td class="text-center">
          <input type="checkbox" class="form-check-input vendor-select-chk" data-key="${escapeHtml(v.name)}" ${checkedAttr} onchange="App.Vendor.onRowSelectChange()">
        </td>
        <td><strong class="text-dark fs-5">${escapeHtml(App.Utils.formatNameCase(v.name))}</strong></td>
        <td>
          <div><small class="text-muted">Ph:</small> ${escapeHtml(v.contact) || '-'}</div>
          <div><small class="text-muted">Add:</small> ${escapeHtml(v.address) || '-'}</div>
        </td>
        <td><span class="badge bg-light text-dark border">${escapeHtml(v.gstin) || 'No GSTIN'}</span></td>
        <td>${pendingBadge}</td>
        <td>
          <button class="btn btn-sm btn-outline-dark fw-bold btn-action w-100" data-vendor-name="${escapeHtml(v.name)}" onclick="App.Vendor.openProfileModal(this.dataset.vendorName)">View Profile / Ledger</button>
          <button class="btn btn-sm btn-outline-danger btn-action w-100 mt-1" data-vendor-name="${escapeHtml(v.name)}" onclick="App.Vendor.delete(this.dataset.vendorName)">Delete</button>
        </td>
      </tr>`;
    });

    tbody.innerHTML = html || ((App.State.globalVendors || []).length === 0
      ? '<tr><td colspan="6" class="text-center text-muted p-4">No vendors yet — register one with <strong>+ Register New Vendor</strong>.</td></tr>'
      : '<tr><td colspan="6" class="text-center text-muted p-4">No vendors match your search.</td></tr>');

    App.Utils.renderPagination('vendorPagination', filteredVendors.length, cur, rpp, 'vendor-page', 'Vendors');
    this.updateBulkButtons();
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedVendors, 'vendor-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedVendors, 'vendor-select-chk', 'selectAllVendors');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    const count = App.State.selectedVendors.length;
    App.Selection.updateButton('btnBulkDeleteVendors', count, '<i class="bi bi-trash"></i> Delete Selected');
    App.Selection.updateButton('btnBulkPrintVendors', count, '<i class="bi bi-printer"></i> Print Selected');
    App.Selection.updateButton('btnBulkDownloadPdfVendors', count, '<i class="bi bi-file-earmark-pdf"></i> Download PDFs');
  },

  async bulkDelete() {
    const selected = App.State.selectedVendors;
    if (!selected.length) return;

    App.Utils.confirmAction(
      `Are you sure you want to delete ${selected.length} selected vendor(s) from the Master list? (Historical POs/Bills will not be deleted).`,
      async () => {
        try {
          const res = await Api.mutate('deleteVendorsBulk', selected);
          App.Utils.showToast(res?.message || 'Delete completed.', !res?.success);
          if (res?.success) {
            App.State.selectedVendors = [];
            await this.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete vendors.', true);
        }
      }
    );
  },

  async bulkPrint() {
    const selected = App.State.selectedVendors;
    if (!selected.length) {
      App.Utils.showToast('No vendors selected.', true);
      return;
    }
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const vendors = App.State.globalVendors.filter(v => App.Selection.isSelected(selected, v.name));
    if (!vendors.length) return;

    await this.loadDocuments();
    App.Print.triggerBulk(
      vendors,
      vendor => this.buildVendorLedgerPrintPageHtml(vendor),
      'Vendor_Ledgers_Selected'
    );
  },

  // "Download PDFs" -- one separately-named ledger per selected vendor.
  async bulkDownloadPDF() {
    const selected = App.State.selectedVendors;
    if (!selected.length) {
      App.Utils.showToast('No vendors selected.', true);
      return;
    }

    const vendors = App.State.globalVendors.filter(v => App.Selection.isSelected(selected, v.name));
    if (!vendors.length) return;

    await this.loadDocuments();
    await App.Print.downloadMany(
      vendors.map(vendor => ({
        filename: App.Print.docFilename({ type: 'VLG', party: vendor.name, date: true }),
        html: this.buildVendorLedgerPrintPageHtml(vendor)
      })),
      App.Print.bulkZipName('VLG'),
      { buttonId: 'btnBulkDownloadPdfVendors' }
    );
  },
  switchTab(tabId) {
    document.querySelectorAll('.vendor-tab-content').forEach(t => t.style.display = 'none');
    document.getElementById(tabId).style.display = 'block';

    document.querySelectorAll('#vendorTabs .nav-link').forEach(btn => {
      btn.classList.remove('active', 'bg-warning');
    });
    const activeBtn = document.getElementById('btn-' + tabId);
    if (activeBtn) {
      activeBtn.classList.add('active', 'bg-warning');
    }
  },

  openCreateModal() {
    const vForm = document.getElementById('vendorForm');
    if (vForm) vForm.reset();
    document.getElementById('originalVendorName').value = '';
    App.Utils.keepVersion('vendorForm', null);
    document.getElementById('vendorProfileTitle').innerText = 'Register New Vendor';
    document.getElementById('vendorSubmitBtn').innerText = 'Register Vendor';

    this.switchTab('v-profile');

    document.getElementById('btn-v-ledger').parentElement.style.display = 'none';
    document.getElementById('btn-v-pending').parentElement.style.display = 'none';

    const ratesSec = document.getElementById('v-profile-rates-section');
    if (ratesSec) ratesSec.style.display = 'none';

    const printBtn = document.getElementById('btn-print-vendor-ledger');
    if (printBtn) printBtn.style.display = 'none';

    const modalEl = document.getElementById('vendorProfileModal');
    if (modalEl && typeof bootstrap !== 'undefined') new bootstrap.Modal(modalEl).show();
  },

  async openProfileModal(vendorName) {
    const vendor = App.State.globalVendors.find(v => App.Utils.sameText(v.name, vendorName));
    if (!vendor) return;

    const vForm = document.getElementById('vendorForm');
    if (vForm) vForm.reset();

    document.getElementById('originalVendorName').value = vendor.name;
    App.Utils.keepVersion('vendorForm', vendor);
    document.getElementById('vFormName').value = vendor.name;
    document.getElementById('vFormContact').value = vendor.contact;
    document.getElementById('vFormAddress').value = vendor.address;
    document.getElementById('vFormGstin').value = vendor.gstin;
    document.getElementById('vFormRemarks').value = vendor.remarks;

    document.getElementById('vendorProfileTitle').innerText = `Vendor Dashboard: ${App.Utils.formatNameCase(vendor.name)}`;
    document.getElementById('vendorSubmitBtn').innerText = 'Update Profile Info';

    document.getElementById('btn-v-ledger').parentElement.style.display = 'block';
    document.getElementById('btn-v-pending').parentElement.style.display = 'block';

    const ratesSec = document.getElementById('v-profile-rates-section');
    if (ratesSec) ratesSec.style.display = 'block';

    const printBtn = document.getElementById('btn-print-vendor-ledger');
    if (printBtn) printBtn.style.display = 'inline-block';

    this.switchTab('v-profile');
    this.populateLedgerAndPending(vendor.name);

    const modalEl = document.getElementById('vendorProfileModal');
    if (modalEl && typeof bootstrap !== 'undefined') new bootstrap.Modal(modalEl).show();

    // The window opens with the documents at hand, and Print, which copies
    // its tables, waits for the current ones.
    if (printBtn) printBtn.disabled = true;
    await this.loadDocuments();
    if (document.getElementById('originalVendorName').value !== vendor.name) return;
    this.populateLedgerAndPending(vendor.name);
    if (printBtn) printBtn.disabled = false;
  },

  // Shared with MApp (print-templates.js) -- five collections merged into
  // one dated run, and the phone has them all.
  calculateLedgerAndPending(vendorName) {
    return PrintTemplates.vendorLedger(vendorName, {
      pos: App.State.globalPOs,
      bills: App.State.globalBills,
      returns: App.State.globalReturns,
      issues: App.State.globalIssues,
      wastage: App.State.globalWastage
    }, App.Print ? App.Print.templateDeps() : {});
  },

  populateLedgerAndPending(vendorName) {
    const { ledger, pendingList } = this.calculateLedgerAndPending(vendorName);

    const lBody = document.getElementById('vendorLedgerBody');
    if (lBody) {
      // Zero is a real balance here (everything received has gone back),
      // so it prints "0" -- unlike the qty columns above, where "-" means
      // "this document had no quantity of that kind". Negative means more
      // was returned, issued or written off than ever came in, which is
      // worth seeing rather than clamping.
      const balanceCell = entry => {
        if (entry.balance === null || entry.balance === undefined) {
          return '<span class="text-muted">-</span>';
        }
        const n = Math.round(toNumber(entry.balance) * 10000) / 10000;
        return n < 0 ? `<span class="text-danger">${n}</span>` : String(n);
      };

      let lHtml = '';
      ledger.forEach(entry => {
        lHtml += `<tr>
          <td>${escapeHtml(entry.dateStr)}</td>
          <td><span class="badge ${entry.badgeClass}">${escapeHtml(entry.type)}</span></td>
          <td><strong class="text-dark">${escapeHtml(entry.ref)}</strong></td>
          <td><small class="text-muted">${escapeHtml(entry.items)}</small></td>
          <td class="text-center text-primary fw-bold">${entry.orderQty || '-'}</td>
          <td class="text-center text-success fw-bold">${entry.incomingQty || '-'}</td>
          <td class="text-center text-danger fw-bold">${entry.outgoingQty || '-'}</td>
          <td class="text-center fw-bold">${balanceCell(entry)}</td>
          <td class="fw-bold text-end">${entry.value === null ? '-' : formatCurrency(entry.value)}</td>
        </tr>`;
      });
      lBody.innerHTML = lHtml || '<tr><td colspan="9" class="text-center text-muted p-4">No transaction history found.</td></tr>';
    }

    const pBody = document.getElementById('vendorPendingBody');
    if (pBody) {
      let pHtml = '';
      // Over-receipt is its own figure now, not a negative pending -- a
      // negative let one over-billed order cancel another still short,
      // which is how this table came to disagree with the PO ledger on
      // 148 rows. See PrintTemplates.vendorLedger.
      pendingList.forEach(item => {
        const over = Number(item.over) || 0;
        // Each figure in the PO's own unit (PrintTemplates.vendorLedger).
        const unit = item.unit ? ` ${escapeHtml(item.unit)}` : '';
        pHtml += `<tr>
          <td><strong class="text-primary">${escapeHtml(item.name)}</strong></td>
          <td>${escapeHtml(item.size) || '-'}</td>
          <td class="text-center">${formatQty(item.ordered)}${unit}</td>
          <td class="text-center">${formatQty(item.received)}${unit}${over ? ` <small class="text-success fw-bold">+${formatQty(over)} over</small>` : ''}</td>
          <td class="${item.pending > 0 ? 'text-danger' : 'text-success'} fw-bold text-center">${formatQty(item.pending)}${unit}</td>
        </tr>`;
      });
      pBody.innerHTML = pHtml || '<tr><td colspan="5" class="text-center text-success fw-bold p-4">No pending orders. All caught up!</td></tr>';
    }

    const rBody = document.getElementById('vendorRatesBody');
    if (rBody) {
      const activeVendorLower = vendorName.toLowerCase();
      const itemMap = {};

      const getVKey = (name, size) => {
        return `${String(name || '').trim().toLowerCase()}|${String(size || '').trim().toLowerCase()}`;
      };

      const sortedPOs = [...(App.State.globalPOs || [])].sort((a, b) => {
        const ad = parseRecordDate(a.poDateRaw, a.poDate);
        const bd = parseRecordDate(b.poDateRaw, b.poDate);
        return ad - bd;
      });

      sortedPOs.forEach(po => {
        if ((po.vendor || '').toLowerCase() === activeVendorLower) {
          (po.items || []).forEach(item => {
            const key = getVKey(item.name, item.size);
            itemMap[key] = {
              name: item.name,
              size: item.size || '-',
              narration: item.narration || '-',
              masterRate: null,
              latestPoRate: item.price
            };
          });
        }
      });

      (App.State.globalItems || []).forEach(item => {
        const vMap = (item.vendors || []).find(v => (v.vendor || '').toLowerCase() === activeVendorLower);
        if (vMap) {
          const key = getVKey(item.name, item.size);
          if (itemMap[key]) {
            itemMap[key].masterRate = vMap.rate;
          } else {
            itemMap[key] = {
              name: item.name,
              size: item.size || '-',
              narration: item.narration || '-',
              masterRate: vMap.rate,
              latestPoRate: null
            };
          }
        }
      });

      let rHtml = '';
      const itemsList = Object.values(itemMap);
      itemsList.sort((a, b) => {
        const nc = a.name.localeCompare(b.name);
        if (nc !== 0) return nc;
        return a.size.localeCompare(b.size);
      });

      itemsList.forEach(entry => {
        const mRateText = entry.masterRate !== null ? formatRate(entry.masterRate) : '-';
        const pRateText = entry.latestPoRate !== null ? formatRate(entry.latestPoRate) : '-';
        rHtml += `<tr>
          <td><strong class="text-primary">${escapeHtml(entry.name)}</strong></td>
          <td><small class="text-muted">${escapeHtml(entry.narration)}</small></td>
          <td>${escapeHtml(entry.size)}</td>
          <td class="text-end fw-bold">${mRateText}</td>
          <td class="text-end fw-bold text-success">${pRateText}</td>
        </tr>`;
      });

      rBody.innerHTML = rHtml || '<tr><td colspan="5" class="text-center text-muted p-4">No items supplied by this vendor.</td></tr>';
    }
  },

  printLedger() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }
    const originalName = document.getElementById('originalVendorName')?.value;
    if (!originalName) return;

    const nameEl = document.getElementById('print-vendor-name');
    if (nameEl) nameEl.innerText = originalName;
    const gstinEl = document.getElementById('print-vendor-gstin');
    if (gstinEl) gstinEl.innerText = document.getElementById('vFormGstin')?.value || '-';
    const contactEl = document.getElementById('print-vendor-contact');
    if (contactEl) contactEl.innerText = document.getElementById('vFormContact')?.value || '-';
    const addressEl = document.getElementById('print-vendor-address');
    if (addressEl) addressEl.innerText = document.getElementById('vFormAddress')?.value || '-';
    const remarksEl = document.getElementById('print-vendor-remarks');
    if (remarksEl) remarksEl.innerText = document.getElementById('vFormRemarks')?.value || 'No remarks';

    const ledgerSource = document.getElementById('vendorLedgerBody');
    const ledgerDest = document.getElementById('print-vendor-ledger-body');
    if (ledgerSource && ledgerDest) ledgerDest.innerHTML = ledgerSource.innerHTML;

    const pendingSource = document.getElementById('vendorPendingBody');
    const pendingDest = document.getElementById('print-vendor-pending-body');
    if (pendingSource && pendingDest) pendingDest.innerHTML = pendingSource.innerHTML;

    App.Print.trigger('print-vendor-ledger-container', `Vendor_Ledger_${originalName.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
  },

  // Builds a fully self-contained "Vendor Profile & Transaction Ledger"
  // page for bulk printing -- only reachable once App.Print exists
  // (bulkPrint guards this), left as an unmodified port for that round.
  // Shared with MApp -- the phone has no vendor-detail screen, so a
  // self-contained page is the only way it can print this document.
  buildVendorLedgerPrintPageHtml(vendor) {
    return PrintTemplates.vendorLedgerSheet(vendor, {
      pos: App.State.globalPOs,
      bills: App.State.globalBills,
      returns: App.State.globalReturns,
      issues: App.State.globalIssues,
      wastage: App.State.globalWastage
    }, {
      ...App.Print.templateDeps(),
      brandHeaderHtml: b => App.Print.brandHeaderHtml(b)
    });
  },

  delete(vendorName) {
    App.Utils.confirmAction(
      `Are you sure you want to delete vendor "${App.Utils.formatNameCase(vendorName)}" from the Master list? (Historical POs/Bills will not be deleted).`,
      async () => {
        try {
          const res = await Api.mutate('deleteVendor', vendorName);
          App.Utils.showToast(res.message, !res.success);
          if (res.success) App.Vendor.loadData();
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete vendor', true);
        }
      }
    );
  },

  async syncFromPOHistory() {
    const btn = document.getElementById('vendorSyncBtn');
    if (btn) btn.disabled = true;

    try {
      const res = await Api.mutate('syncVendorsFromPOHistory');
      App.Utils.showToast(res.message, !res.success);

      if (res.success) {
        await Promise.allSettled([
          App.Vendor.loadData(),
          App.Item && App.Item.loadData ? App.Item.loadData() : Promise.resolve()
        ]);
        if (App.PO && App.PO.populateVendorSelects) {
          App.PO.populateVendorSelects();
        }
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to sync from PO history', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
};

document.addEventListener('DOMContentLoaded', function () {
  const vendorForm = document.getElementById('vendorForm');
  if (vendorForm) {
    vendorForm.onsubmit = async function (e) {
      e.preventDefault();
      const formData = Object.fromEntries(new FormData(this));
      const isEdit = !!formData.originalVendorName;
      const btn = document.getElementById('vendorSubmitBtn');
      if (btn) btn.disabled = true;

      try {
        const res = await Api.mutate('saveVendor', formData);
        if (res.success) {
          App.Vendor.loadData();
          if (isEdit) {
            safeModalHide('vendorProfileModal');
          } else {
            App.Vendor.openCreateModal();
          }
        } else if (res.data?.recordChanged) {
          App.Vendor.loadData();
        }
        App.Utils.showToast(res.message, !res.success, res.success
          ? { type: 'vendor', value: formData.vendorName || formData.originalVendorName }
          : null);
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to save vendor', true);
      } finally {
        if (btn) btn.disabled = false;
      }
    };
  }
});
