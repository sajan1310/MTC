'use strict';
// stock.js -- App.Unit, App.Color, App.Model, App.ProcessType, App.Stock,
// ported from Apps_Script/Script_Stock.html.
//
// Round 7 scope (shipped): the 4 small header-shortcut masters (Unit/
// Color/Model/Process Type) plus App.Stock's Items Stock sub-tab (the
// raw-material stock ledger). Warehouse Pool was deferred: it's
// fundamentally tied to App.Process/BOM data (Process picker, product-
// tag/color grouping, opening-stock entry against a Process) that
// didn't exist yet at the time.
//
// Round 17 scope (this round): App.Stock's Warehouse Pool sub-tab, now
// that App.Process/BOM/Production all exist. Grouped by Process using
// the SAME 3-tier Size/Process Type/Model picker as the Processes
// sub-tab (App.Process.GROUP_DIMENSIONS/buildRankMaps, reused not
// duplicated); one row per Process summing every Color/Product-Tag
// bucket's totals, with a per-Process breakdown modal for editing each
// combination's Available Qty inline, opening-stock seeding, and a
// per-bucket transaction ledger (Production credits/consumption,
// Dispatch debits, Opening Stock, manual corrections).
//
// Adaptations from source (documented, not silent):
// - All mutating RPCs (saveUnit/deleteUnit/saveColor/deleteColor/
//   saveModel/deleteModel/saveProcessType/deleteProcessType/
//   updateThreshold/updateDeadStock/adjustStockManually/importStockData/
//   adjustWarehousePoolManually/saveWarehousePoolOpening/
//   deleteWarehousePoolOpening) use Api.mutate (not Api.call): every one
//   is mutation=True on the backend, so rpc.py requires a fresh
//   X-Mutation-Id per call.
// - extractColorsFromItemMaster (App.Color.autoExtract) and
//   importProcessTypesFromProcessNames (App.ProcessType.importFromProcessNames)
//   are left wired to their real (backend-missing) RPC calls -- confirmed
//   absent from tags_service.py, whose own module docstring says they're
//   "deferred to the phases that add them" (Process Master, in this case)
//   -- each already has its own try/catch showing an error toast, so a
//   404 degrades the same honest way as any other missing endpoint.
// - printLowStockReport/printFullStockList/bulkPrint/bulkPrintWarehousePool
//   are guarded behind App.Print not existing yet; printStockPivot
//   (their shared builder, which writes into a static
//   #print-low-stock-container this round's partial doesn't include)
//   stays as ported dead code, unreachable until both App.Print and that
//   container exist.
// - The Warehouse Pool Ledger's Dispatch-debit rows read
//   App.State.globalDispatch, forward-declared empty in core.js -- a
//   plain data cache filled by the real (already-existing server-side)
//   getDispatchData RPC, not a dependency on an App.Dispatch module, so
//   this needed no guard at all, just the forward declaration.

// ==========================================
// UNIT MASTER NAMESPACE
// ==========================================
App.Unit = {
  _loaded: false,

  // Fetches the Unit Master once and caches it -- called on every tab
  // switch (cheap no-op once loaded) so the unitList datalist and the
  // Item modal's Base/Purchase Unit fields always have data.
  async ensureLoaded() {
    if (this._loaded) return;
    await this.loadData();
  },

  async loadData() {
    const tbody = document.getElementById('unitTableBody');
    if (tbody) App.Utils.tableLoading(tbody, 5, 'Loading units...');

    try {
      const response = await Api.call('getUnitsData');
      if (!response.success) {
        App.Utils.showToast(response.message, true);
        App.Utils.tableError(tbody, response.message);
        return;
      }
      App.State.globalUnits = response.data || [];
      this._loaded = true;
      this.populateDatalists();
      this.renderTable();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      App.Utils.showToast(err.message || 'Failed to load units', true);
    }
  },

  populateDatalists() {
    const unitNames = new Set();
    const families = new Set();
    App.State.globalUnits.forEach(u => {
      if (u.unitName) unitNames.add(u.unitName);
      if (u.family) families.add(u.family);
    });

    const fill = (id, values) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = [...values].map(v => `<option value="${escapeHtml(v)}">`).join('');
    };

    fill('unitList', unitNames);
    fill('unitFamilyList', families);
  },

  renderTable() {
    const tbody = document.getElementById('unitTableBody');
    if (!tbody) return;

    const searchEl = document.getElementById('unitMasterSearch');
    const term = (searchEl?.value || '').toLowerCase().trim();
    const units = [...App.State.globalUnits].sort((a, b) => a.unitName.localeCompare(b.unitName));
    const rows = term
      ? units.filter(u => App.Utils.matchesKeywords(`${u.unitName} ${u.family} ${u.remarks || ''}`, term))
      : units;

    const selectAllChk = document.getElementById('selectAllUnits');
    if (selectAllChk) {
      selectAllChk.checked = rows.length > 0 && rows.every(u => App.Selection.isSelected(App.State.selectedUnits, u.unitName));
    }

    let html = '';
    rows.forEach(u => {
      const checkedAttr = App.Selection.isSelected(App.State.selectedUnits, u.unitName) ? 'checked' : '';
      html += `<tr data-unit-name="${escapeHtml(u.unitName)}">
        <td class="text-center">
          <input type="checkbox" class="form-check-input unit-select-chk" data-key="${escapeHtml(u.unitName)}" ${checkedAttr} onchange="App.Unit.onRowSelectChange()">
        </td>
        <td><strong>${escapeHtml(u.unitName)}</strong></td>
        <td>${escapeHtml(u.family)}</td>
        <td>${escapeHtml(String(u.factorToBase))}</td>
        <td>${escapeHtml(u.remarks || '')}</td>
        <td>
          <button type="button" class="btn btn-sm btn-outline-dark" onclick="App.Unit.edit(this.closest('tr').dataset.unitName)"><i class="bi bi-pencil"></i></button>
          <button type="button" class="btn btn-sm btn-outline-danger" onclick="App.Unit.delete(this.closest('tr').dataset.unitName)"><i class="bi bi-trash"></i></button>
        </td>
      </tr>`;
    });
    tbody.innerHTML = html || `<tr><td colspan="6" class="text-center text-muted p-3">${term ? 'No units match your search.' : 'No units defined yet.'}</td></tr>`;
    this.updateBulkButtons();
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedUnits, 'unit-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedUnits, 'unit-select-chk', 'selectAllUnits');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    App.Selection.updateButton('btnBulkDeleteUnits', App.State.selectedUnits.length, '<i class="bi bi-trash"></i> Delete Selected');
  },

  async bulkDelete() {
    const selected = App.State.selectedUnits;
    if (!selected.length) return;

    App.Utils.confirmAction(
      `Delete ${selected.length} selected unit(s)? Items already using one keep the text, but it will no longer appear in suggestions.`,
      async () => {
        try {
          const res = await Api.mutate('deleteUnitsBulk', selected);
          App.Utils.showToast(res?.message || 'Delete completed.', !res?.success);
          if (res?.success) {
            App.State.selectedUnits = [];
            await this.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete units.', true);
        }
      }
    );
  },

  openModal() {
    this.resetForm();
    const searchEl = document.getElementById('unitMasterSearch');
    if (searchEl) searchEl.value = '';
    App.State.selectedUnits = [];
    this.ensureLoaded().then(() => this.renderTable());
    safeModalShow('unitModal');
  },

  resetForm() {
    const form = document.getElementById('unitForm');
    if (form) form.reset();
    document.getElementById('originalUnitName').value = '';
    document.getElementById('unitFormTitle').textContent = 'Add Unit';
  },

  edit(unitName) {
    const u = App.State.globalUnits.find(x => x.unitName === unitName);
    if (!u) return;
    document.getElementById('originalUnitName').value = u.unitName;
    document.getElementById('formUnitName').value = u.unitName;
    document.getElementById('formUnitFamily').value = u.family;
    document.getElementById('formUnitFactor').value = u.factorToBase;
    document.getElementById('formUnitRemarks').value = u.remarks || '';
    document.getElementById('unitFormTitle').textContent = `Edit Unit: ${u.unitName}`;
  },

  async delete(unitName) {
    App.Utils.confirmAction(`Delete unit "${unitName}"? Items already using it as a Base/Purchase Unit will keep the text, but it will no longer appear in suggestions.`, async () => {
      try {
        const res = await Api.mutate('deleteUnit', unitName);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) this.loadData();
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to delete unit', true);
      }
    });
  }
};

document.addEventListener('DOMContentLoaded', function () {
  const unitForm = document.getElementById('unitForm');
  if (unitForm) {
    unitForm.onsubmit = async function (e) {
      e.preventDefault();
      const formData = Object.fromEntries(new FormData(this));
      const submitBtn = document.getElementById('unitSubmitBtn');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await Api.mutate('saveUnit', formData);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) {
          App.Unit.resetForm();
          App.Unit.loadData();
        }
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to save unit', true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    };
  }
});

// ==========================================
// COLOR MASTER NAMESPACE
// ==========================================
App.Color = {
  _loaded: false,

  async ensureLoaded() {
    if (this._loaded) return;
    await this.loadData();
  },

  async loadData() {
    const tbody = document.getElementById('colorMasterTableBody');
    if (tbody) App.Utils.tableLoading(tbody, 4, 'Loading colors...');

    try {
      const response = await Api.call('getColors');
      if (!response.success) {
        App.Utils.showToast(response.message, true);
        App.Utils.tableError(tbody, response.message);
        return;
      }
      App.State.globalColors = response.data || [];
      this._loaded = true;
      this.populateDatalist();
      this.renderTable();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      App.Utils.showToast(err.message || 'Failed to load colors', true);
    }
  },

  populateDatalist() {
    const el = document.getElementById('colorList');
    if (el) el.innerHTML = App.State.globalColors.map(c => `<option value="${escapeHtml(c.name)}">`).join('');
  },

  renderTable() {
    const tbody = document.getElementById('colorMasterTableBody');
    if (!tbody) return;

    const searchEl = document.getElementById('colorMasterSearch');
    const term = (searchEl?.value || '').toLowerCase().trim();
    const rows = term
      ? App.State.globalColors.filter(c => App.Utils.matchesKeywords(`${c.name} ${c.remarks || ''}`, term))
      : App.State.globalColors;

    const selectAllChk = document.getElementById('selectAllColors');
    if (selectAllChk) {
      selectAllChk.checked = rows.length > 0 && rows.every(c => App.Selection.isSelected(App.State.selectedColors, c.name));
    }

    let html = '';
    rows.forEach((c, i) => {
      const checkedAttr = App.Selection.isSelected(App.State.selectedColors, c.name) ? 'checked' : '';
      html += `<tr data-color-name="${escapeHtml(c.name)}">
        <td class="text-center">
          <input type="checkbox" class="form-check-input color-select-chk" data-key="${escapeHtml(c.name)}" ${checkedAttr} onchange="App.Color.onRowSelectChange()">
        </td>
        <td class="text-muted">${i + 1}</td>
        <td><strong>${escapeHtml(c.name)}</strong></td>
        <td>${escapeHtml(c.remarks || '')}</td>
        <td>
          <button type="button" class="btn btn-sm btn-outline-dark" onclick="App.Color.edit(this.closest('tr').dataset.colorName)"><i class="bi bi-pencil"></i></button>
          <button type="button" class="btn btn-sm btn-outline-danger" onclick="App.Color.delete(this.closest('tr').dataset.colorName)"><i class="bi bi-trash"></i></button>
        </td>
      </tr>`;
    });
    tbody.innerHTML = html || `<tr><td colspan="5" class="text-center text-muted p-3">${term ? 'No colors match your search.' : 'No colors defined yet.'}</td></tr>`;
    this.updateBulkButtons();
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedColors, 'color-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedColors, 'color-select-chk', 'selectAllColors');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    App.Selection.updateButton('btnBulkDeleteColors', App.State.selectedColors.length, '<i class="bi bi-trash"></i> Delete Selected');
  },

  async bulkDelete() {
    const selected = App.State.selectedColors;
    if (!selected.length) return;

    App.Utils.confirmAction(
      `Delete ${selected.length} selected color(s)? Components already tagged with one keep the text, but it will no longer appear in suggestions.`,
      async () => {
        try {
          const res = await Api.mutate('deleteColorsBulk', selected);
          App.Utils.showToast(res?.message || 'Delete completed.', !res?.success);
          if (res?.success) {
            App.State.selectedColors = [];
            await this.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete colors.', true);
        }
      }
    );
  },

  openModal() {
    this.resetForm();
    const searchEl = document.getElementById('colorMasterSearch');
    if (searchEl) searchEl.value = '';
    App.State.selectedColors = [];
    this.ensureLoaded().then(() => this.renderTable());
    safeModalShow('colorMasterModal');
  },

  resetForm() {
    const form = document.getElementById('colorMasterForm');
    if (form) form.reset();
    document.getElementById('originalColorName').value = '';
    document.getElementById('colorMasterFormTitle').textContent = 'Add Color';
  },

  edit(name) {
    const c = App.State.globalColors.find(x => App.Utils.sameText(x.name, name));
    if (!c) return;
    document.getElementById('originalColorName').value = c.name;
    document.getElementById('formColorName').value = c.name;
    document.getElementById('formColorRemarks').value = c.remarks || '';
    document.getElementById('colorMasterFormTitle').textContent = `Edit Color: ${c.name}`;
  },

  async delete(name) {
    App.Utils.confirmAction(`Delete color "${name}"? Components already tagged with it keep the text, but it will no longer appear in suggestions.`, async () => {
      try {
        const res = await Api.mutate('deleteColor', name);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) this.loadData();
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to delete color', true);
      }
    });
  },

  // Scans Item Name/Narration/Specification on Items Master (via
  // tags_service.extract_colors_from_item_master) for hyphen-joined
  // combinations of existing Color Master colors (e.g. "Red-White") not
  // yet in Color Master, then asks before adding them.
  async autoExtract() {
    try {
      const res = await Api.call('extractColorsFromItemMaster');
      if (!res.success) {
        App.Utils.showToast(res.message, true);
        return;
      }

      const { newColors, scannedCount } = res.data;
      if (!newColors.length) {
        App.Utils.showToast(res.message || `Scanned ${scannedCount} item(s) — no new color combinations found.`);
        return;
      }

      App.Utils.confirmAction(
        `Found ${newColors.length} new color combination(s) in Item Master not yet in Color Master: ${newColors.join(', ')}. Add them now?`,
        async () => {
          try {
            for (const name of newColors) {
              await Api.mutate('saveColor', { name });
            }
            App.Utils.showToast(`Added ${newColors.length} new color(s).`);
            this.loadData();
          } catch (err) {
            App.Utils.showToast(err.message || 'Failed to add extracted colors', true);
          }
        }
      );
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to scan Item Master for colors', true);
    }
  }
};

document.addEventListener('DOMContentLoaded', function () {
  const colorForm = document.getElementById('colorMasterForm');
  if (colorForm) {
    colorForm.onsubmit = async function (e) {
      e.preventDefault();
      const formData = Object.fromEntries(new FormData(this));
      const submitBtn = document.getElementById('colorMasterSubmitBtn');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await Api.mutate('saveColor', formData);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) {
          App.Color.resetForm();
          App.Color.loadData();
        }
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to save color', true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    };
  }
});

// ==========================================
// MODEL MASTER NAMESPACE
// ==========================================
App.Model = {
  _loaded: false,

  async ensureLoaded() {
    if (this._loaded) return;
    await this.loadData();
  },

  async loadData() {
    const tbody = document.getElementById('modelMasterTableBody');
    if (tbody) App.Utils.tableLoading(tbody, 3, 'Loading models...');

    try {
      const response = await Api.call('getModels');
      if (!response.success) {
        App.Utils.showToast(response.message, true);
        App.Utils.tableError(tbody, response.message);
        return;
      }
      App.State.globalModels = response.data || [];
      this._loaded = true;
      this.populateDatalist();
      this.renderTable();
      // Process table grouping keys off the live model list -- if Process
      // finished loading first (a later round), its rows were grouped
      // under 'General' for models; re-render now that real model names
      // are available. App.Process doesn't exist yet, so this is a no-op
      // until that round lands.
      if (App.Process && App.Process.renderTable) App.Process.renderTable();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      App.Utils.showToast(err.message || 'Failed to load models', true);
    }
  },

  populateDatalist() {
    const el = document.getElementById('modelList');
    if (el) el.innerHTML = App.State.globalModels.map(m => `<option value="${escapeHtml(m.name)}">`).join('');
  },

  renderTable() {
    const tbody = document.getElementById('modelMasterTableBody');
    if (!tbody) return;

    const searchEl = document.getElementById('modelMasterSearch');
    const term = (searchEl?.value || '').toLowerCase().trim();
    const rows = term
      ? App.State.globalModels.filter(m => App.Utils.matchesKeywords(`${m.name} ${m.remarks || ''}`, term))
      : App.State.globalModels;

    const selectAllChk = document.getElementById('selectAllModels');
    if (selectAllChk) {
      selectAllChk.checked = rows.length > 0 && rows.every(m => App.Selection.isSelected(App.State.selectedModels, m.name));
    }

    let html = '';
    rows.forEach(m => {
      const checkedAttr = App.Selection.isSelected(App.State.selectedModels, m.name) ? 'checked' : '';
      html += `<tr data-model-name="${escapeHtml(m.name)}">
        <td class="text-center">
          <input type="checkbox" class="form-check-input model-select-chk" data-key="${escapeHtml(m.name)}" ${checkedAttr} onchange="App.Model.onRowSelectChange()">
        </td>
        <td><strong>${escapeHtml(m.name)}</strong></td>
        <td>${escapeHtml(m.remarks || '')}</td>
        <td>
          <button type="button" class="btn btn-sm btn-outline-dark" onclick="App.Model.edit(this.closest('tr').dataset.modelName)"><i class="bi bi-pencil"></i></button>
          <button type="button" class="btn btn-sm btn-outline-danger" onclick="App.Model.delete(this.closest('tr').dataset.modelName)"><i class="bi bi-trash"></i></button>
        </td>
      </tr>`;
    });
    tbody.innerHTML = html || `<tr><td colspan="4" class="text-center text-muted p-3">${term ? 'No models match your search.' : 'No models defined yet.'}</td></tr>`;
    this.updateBulkButtons();
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedModels, 'model-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedModels, 'model-select-chk', 'selectAllModels');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    App.Selection.updateButton('btnBulkDeleteModels', App.State.selectedModels.length, '<i class="bi bi-trash"></i> Delete Selected');
  },

  async bulkDelete() {
    const selected = App.State.selectedModels;
    if (!selected.length) return;

    App.Utils.confirmAction(
      `Delete ${selected.length} selected model(s)? Products already using one keep the text, but it will no longer appear in suggestions.`,
      async () => {
        try {
          const res = await Api.mutate('deleteModelsBulk', selected);
          App.Utils.showToast(res?.message || 'Delete completed.', !res?.success);
          if (res?.success) {
            App.State.selectedModels = [];
            await this.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete models.', true);
        }
      }
    );
  },

  openModal() {
    this.resetForm();
    const searchEl = document.getElementById('modelMasterSearch');
    if (searchEl) searchEl.value = '';
    App.State.selectedModels = [];
    this.ensureLoaded().then(() => this.renderTable());
    safeModalShow('modelMasterModal');
  },

  resetForm() {
    const form = document.getElementById('modelMasterForm');
    if (form) form.reset();
    document.getElementById('originalModelName').value = '';
    document.getElementById('modelMasterFormTitle').textContent = 'Add Model';
  },

  edit(name) {
    const m = App.State.globalModels.find(x => App.Utils.sameText(x.name, name));
    if (!m) return;
    document.getElementById('originalModelName').value = m.name;
    document.getElementById('formModelName').value = m.name;
    document.getElementById('formModelRemarks').value = m.remarks || '';
    document.getElementById('modelMasterFormTitle').textContent = `Edit Model: ${m.name}`;
  },

  async delete(name) {
    App.Utils.confirmAction(`Delete model "${name}"? Products already using it keep the text, but it will no longer appear in suggestions.`, async () => {
      try {
        const res = await Api.mutate('deleteModel', name);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) this.loadData();
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to delete model', true);
      }
    });
  }
};

document.addEventListener('DOMContentLoaded', function () {
  const modelForm = document.getElementById('modelMasterForm');
  if (modelForm) {
    modelForm.onsubmit = async function (e) {
      e.preventDefault();
      const formData = Object.fromEntries(new FormData(this));
      const submitBtn = document.getElementById('modelMasterSubmitBtn');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await Api.mutate('saveModel', formData);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) {
          App.Model.resetForm();
          App.Model.loadData();
        }
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to save model', true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    };
  }
});

// ==========================================
// PROCESS TYPE MASTER NAMESPACE
// ==========================================
App.ProcessType = {
  _loaded: false,

  async ensureLoaded() {
    if (this._loaded) return;
    await this.loadData();
  },

  async loadData() {
    const tbody = document.getElementById('processTypeMasterTableBody');
    if (tbody) App.Utils.tableLoading(tbody, 3, 'Loading process types...');

    try {
      const response = await Api.call('getProcessTypes');
      if (!response.success) {
        App.Utils.showToast(response.message, true);
        App.Utils.tableError(tbody, response.message);
        return;
      }
      App.State.globalProcessTypes = response.data || [];
      this._loaded = true;
      this.populateSelect();
      this.renderTable();
      if (App.Process && App.Process.renderTable) App.Process.renderTable();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      App.Utils.showToast(err.message || 'Failed to load process types', true);
    }
  },

  // Populates the Process form's Process Type <select> -- that form
  // doesn't exist yet (Products & Processes round), so this is a
  // guarded no-op until then.
  populateSelect() {
    const el = document.getElementById('processFormProcessType');
    if (!el) return;
    const current = el.value;
    el.innerHTML = '<option value="">General (none)</option>' +
      App.State.globalProcessTypes.map(t => `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)}</option>`).join('');
    App.Utils.setSavedChoice(el, current, current);
    if (window.jQuery?.fn?.select2) {
      const $el = window.jQuery(el);
      if ($el.data('select2')) $el.select2('destroy');
      const $modal = $el.closest('.modal');
      $el.select2({
        placeholder: 'General (none)',
        width: '100%',
        allowClear: true,
        matcher: App.Utils.select2Matcher,
        dropdownParent: $modal.length ? $modal : window.jQuery(document.body)
      });
    }
  },

  renderTable() {
    const tbody = document.getElementById('processTypeMasterTableBody');
    if (!tbody) return;

    const searchEl = document.getElementById('processTypeMasterSearch');
    const term = (searchEl?.value || '').toLowerCase().trim();
    const rows = term
      ? App.State.globalProcessTypes.filter(t => App.Utils.matchesKeywords(`${t.name} ${t.remarks || ''}`, term))
      : App.State.globalProcessTypes;

    const selectAllChk = document.getElementById('selectAllProcessTypes');
    if (selectAllChk) {
      selectAllChk.checked = rows.length > 0 && rows.every(t => App.Selection.isSelected(App.State.selectedProcessTypes, t.name));
    }

    let html = '';
    rows.forEach(t => {
      const checkedAttr = App.Selection.isSelected(App.State.selectedProcessTypes, t.name) ? 'checked' : '';
      html += `<tr data-type-name="${escapeHtml(t.name)}">
        <td class="text-center">
          <input type="checkbox" class="form-check-input process-type-select-chk" data-key="${escapeHtml(t.name)}" ${checkedAttr} onchange="App.ProcessType.onRowSelectChange()">
        </td>
        <td><strong>${escapeHtml(t.name)}</strong></td>
        <td>${escapeHtml(t.remarks || '')}</td>
        <td>
          <button type="button" class="btn btn-sm btn-outline-dark" onclick="App.ProcessType.edit(this.closest('tr').dataset.typeName)"><i class="bi bi-pencil"></i></button>
          <button type="button" class="btn btn-sm btn-outline-danger" onclick="App.ProcessType.delete(this.closest('tr').dataset.typeName)"><i class="bi bi-trash"></i></button>
        </td>
      </tr>`;
    });
    tbody.innerHTML = html || `<tr><td colspan="4" class="text-center text-muted p-3">${term ? 'No process types match your search.' : 'No process types defined yet.'}</td></tr>`;
    this.updateBulkButtons();
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedProcessTypes, 'process-type-select-chk', masterChk);
    this.updateBulkButtons();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedProcessTypes, 'process-type-select-chk', 'selectAllProcessTypes');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    App.Selection.updateButton('btnBulkDeleteProcessTypes', App.State.selectedProcessTypes.length, '<i class="bi bi-trash"></i> Delete Selected');
  },

  async bulkDelete() {
    const selected = App.State.selectedProcessTypes;
    if (!selected.length) return;

    App.Utils.confirmAction(
      `Delete ${selected.length} selected process type(s)? Processes already using one keep the text, but it will no longer appear in suggestions.`,
      async () => {
        try {
          const res = await Api.mutate('deleteProcessTypesBulk', selected);
          App.Utils.showToast(res?.message || 'Delete completed.', !res?.success);
          if (res?.success) {
            App.State.selectedProcessTypes = [];
            await this.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to delete process types.', true);
        }
      }
    );
  },

  openModal() {
    this.resetForm();
    const searchEl = document.getElementById('processTypeMasterSearch');
    if (searchEl) searchEl.value = '';
    App.State.selectedProcessTypes = [];
    this.ensureLoaded().then(() => this.renderTable());
    safeModalShow('processTypeMasterModal');
  },

  resetForm() {
    const form = document.getElementById('processTypeMasterForm');
    if (form) form.reset();
    document.getElementById('originalProcessTypeName').value = '';
    document.getElementById('processTypeMasterFormTitle').textContent = 'Add Process Type';
  },

  edit(name) {
    const t = App.State.globalProcessTypes.find(x => App.Utils.sameText(x.name, name));
    if (!t) return;
    document.getElementById('originalProcessTypeName').value = t.name;
    document.getElementById('formProcessTypeName').value = t.name;
    document.getElementById('formProcessTypeRemarks').value = t.remarks || '';
    document.getElementById('processTypeMasterFormTitle').textContent = `Edit Process Type: ${t.name}`;
  },

  async delete(name) {
    App.Utils.confirmAction(`Delete process type "${name}"? Processes already using it keep the text, but it will no longer appear in suggestions.`, async () => {
      try {
        const res = await Api.mutate('deleteProcessType', name);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) this.loadData();
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to delete process type', true);
      }
    });
  },

  // Re-matches every Process Master row's Process Type against this
  // master's names (tags_service.import_process_types_from_process_names).
  importFromProcessNames() {
    App.Utils.confirmAction(
      'This re-matches every Process\'s Process Type against the names defined here (whichever is a substring of its Process Name), overwriting the current value — including clearing it to "General" if nothing matches. No new types are created. Continue?',
      async () => {
        try {
          const res = await Api.mutate('importProcessTypesFromProcessNames');
          App.Utils.showToast(res.message, !res.success);
          if (res.success) {
            this.loadData();
            if (App.Process && App.Process.loadData) App.Process.loadData();
          }
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to import process types', true);
        }
      }
    );
  }
};

document.addEventListener('DOMContentLoaded', function () {
  const processTypeForm = document.getElementById('processTypeMasterForm');
  if (processTypeForm) {
    processTypeForm.onsubmit = async function (e) {
      e.preventDefault();
      const formData = Object.fromEntries(new FormData(this));
      const submitBtn = document.getElementById('processTypeMasterSubmitBtn');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await Api.mutate('saveProcessType', formData);
        App.Utils.showToast(res.message, !res.success);
        if (res.success) {
          App.ProcessType.resetForm();
          App.ProcessType.loadData();
        }
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to save process type', true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    };
  }
});

// ==========================================
// STOCK MASTER NAMESPACE (Items Stock sub-tab only -- see module header)
// ==========================================
App.Stock = {
  async loadData() {
    const tbody = document.getElementById('stockTableBody');
    if (tbody) {
      App.Utils.tableLoading(tbody, 9, 'Loading Stock Database…');
    }

    try {
      const savedSort = localStorage.getItem('stockDeadSortMode');
      if (savedSort === 'default' || savedSort === 'last' || savedSort === 'first') {
        App.State.stockDeadSortMode = savedSort;
      }
      const sortSelect = document.getElementById('stockDeadSort');
      if (sortSelect) sortSelect.value = App.State.stockDeadSortMode;

      const res = await Api.call('getStockData');
      if (!res?.success) {
        App.Utils.showToast(res?.message || 'Failed to load stock data.', true);
        App.Utils.tableError(tbody, res?.message || 'Failed to load stock data.',
          () => this.loadData());
        return;
      }

      App.State.globalStock = Array.isArray(res.data) ? res.data : [];
      App.State.filteredStock = [...App.State.globalStock];
      App.State.stockCurrentPage = 1;
      App.State.selectedStock = [];

      this.renderAlerts();
      this.renderTable();

      // If the Warehouse Pool sub-tab is the one currently showing,
      // refresh it too -- otherwise returning to this tab after an
      // action elsewhere (e.g. completing a Production lot that
      // consumes/produces against a pool bucket) leaves its Available
      // Qty numbers stale, which then makes correct-to-0 edits fail as
      // "already this value" against the server's fresher truth.
      const poolTab = document.getElementById('warehousePoolSubTab');
      if (poolTab && poolTab.style.display !== 'none') {
        this.loadWarehousePoolData();
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to load stock data.', true);
      App.Utils.tableError(tbody, err && err.message, () => this.loadData());
    }
  },

  switchSubTab(id) {
    $$('.stock-sub-tab').forEach(t => t.style.display = 'none');
    const target = document.getElementById(id);
    if (target) target.style.display = 'block';

    $$('#stockSubTabs .nav-link').forEach(btn => btn.classList.remove('active'));
    document.getElementById('btn-' + id)?.classList.add('active');

    if (id === 'warehousePoolSubTab') {
      App.Process.ensureLoaded().then(() => this.loadWarehousePoolData());
    }
  },

  // ── Warehouse Pool (intermediate/finished process outputs) ─────────
  // Table is grouped by Process -- every Process the user has created,
  // even ones with zero stock yet -- using the same Size/Process Type/
  // Model "Group by" tiers as the Processes sub-tab (see
  // App.Process.GROUP_DIMENSIONS, reused here rather than duplicated).
  // Each Process is a single row showing its Total Available Qty summed
  // across every Warehouse Pool bucket (one per Color/Product-Tag
  // combination) it has; a Process with no bucket yet still gets a
  // single zero-qty placeholder so it shows up with a Total of 0.
  // Clicking a Process row opens openWarehousePoolProcessModal(), which
  // lists every one of those combinations with an editable Available Qty.
  initGroupDropdowns() {
    let saved = null;
    try {
      const raw = localStorage.getItem('warehousePoolGroupOrder');
      if (raw) saved = JSON.parse(raw);
    } catch (e) {
      // Ignored -- falls back to the default order below.
    }
    if (Array.isArray(saved) && saved.length === 3) App.State.warehousePoolGroupOrder = saved;

    const order = App.State.warehousePoolGroupOrder;
    for (let i = 0; i < 3; i++) {
      const select = document.getElementById(`warehousePoolGroupTier${i + 1}`);
      if (!select) continue;
      const usedElsewhere = order.filter((dim, idx) => idx !== i && dim);
      let optionsHtml = '<option value="">None</option>';
      Object.keys(App.Process.GROUP_DIMENSIONS).forEach(dim => {
        if (usedElsewhere.includes(dim)) return;
        optionsHtml += `<option value="${dim}">${escapeHtml(App.Process.GROUP_DIMENSIONS[dim].label)}</option>`;
      });
      select.innerHTML = optionsHtml;
      select.value = order[i] || '';
    }
  },

  onGroupOrderChange() {
    const order = [1, 2, 3].map(i => document.getElementById(`warehousePoolGroupTier${i}`).value);
    App.State.warehousePoolGroupOrder = order;
    try {
      localStorage.setItem('warehousePoolGroupOrder', JSON.stringify(order));
    } catch (e) {
      // Ignored -- the order just won't persist across reloads.
    }
    this.initGroupDropdowns();
    this.renderWarehousePoolTable();
  },

  async loadWarehousePoolData() {
    this.initGroupDropdowns();
    const tbody = document.getElementById('warehousePoolTableBody');
    if (tbody) App.Utils.tableLoading(tbody, 11, 'Loading Warehouse Pool...');

    try {
      const [poolRes, colorsRes, photosRes] = await Promise.all([
        Api.call('getWarehousePoolData'),
        Api.call('getAllProcessColorGroups'),
        // Photos are extras: the pool comes up without them.
        Api.call('getPoolItemPhotos').catch(() => null)
      ]);
      if (!poolRes?.success) {
        App.Utils.showToast(poolRes?.message || 'Failed to load Warehouse Pool data.', true);
        return;
      }
      App.State.globalWarehousePool = Array.isArray(poolRes.data) ? poolRes.data : [];
      App.State.warehousePoolColorsByProcess = colorsRes?.success ? (colorsRes.data || {}) : {};
      App.State.poolItemPhotos = this._poolPhotoMap(photosRes?.success ? photosRes.data : null);
      App.State.selectedWarehousePool = [];
      this.renderWarehousePoolTable();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      App.Utils.showToast(err.message || 'Failed to load Warehouse Pool data.', true);
    }
  },

  filterWarehousePool(searchTerm) {
    App.State.warehousePoolSearchTerm = (searchTerm || '').toLowerCase().trim();
    this.renderWarehousePoolTable();
  },

  toggleSelectAllWarehousePool(masterChk) {
    App.Selection.toggleAll(App.State.selectedWarehousePool, 'warehousepool-select-chk', masterChk);
    this.updateWarehousePoolBulkButtons();
  },

  // Selects (or, if every currently-filtered Process is already selected,
  // deselects) every Process matching the active search -- mirrors
  // selectAllFiltered() for the Items Stock table above.
  selectAllFilteredWarehousePool() {
    const term = App.State.warehousePoolSearchTerm || '';
    const keys = (App.State.globalProcesses || [])
      .filter(p => this.computeLeafRowsForProcess(p, term).length > 0)
      .map(p => p.processId);
    const allSelected = keys.length > 0 &&
      keys.every(key => App.Selection.isSelected(App.State.selectedWarehousePool, key));
    App.State.selectedWarehousePool = allSelected ? [] : keys;
    this.renderWarehousePoolTable();
    this.updateWarehousePoolBulkButtons();
  },

  onWarehousePoolRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedWarehousePool, 'warehousepool-select-chk', 'selectAllWarehousePool');
    this.updateWarehousePoolBulkButtons();
  },

  updateWarehousePoolBulkButtons() {
    const count = App.State.selectedWarehousePool.length;
    App.Selection.updateButton('btnBulkPrintWarehousePool', count, '<i class="bi bi-printer"></i> Print Selected');
    App.Selection.updateButton('btnBulkDownloadPdfWarehousePool', count, '<i class="bi bi-file-earmark-pdf"></i> Download PDFs');
  },

  // Prints every leaf bucket (Color/Product-Tag combination) belonging to
  // the checked Process rows, as the same pivot table (one row per item/
  // color/tag, one column per size) printFullStockList() uses -- but
  // scoped to just the selected Processes instead of the whole pool.
  bulkPrintWarehousePool() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const selected = App.State.selectedWarehousePool;
    if (selected.length === 0) return;

    const poolItems = (App.State.globalWarehousePool || [])
      .filter(r => App.Selection.isSelected(selected, r.processId));
    if (poolItems.length === 0) return;

    const term = App.State.warehousePoolSearchTerm;
    this.printStockPivot([], poolItems, {
      subtitle: 'Selected Warehouse Pool Register',
      reportType: term
        ? `Selected Warehouse Pool — Search: "${term}"`
        : 'Selected Warehouse Pool (Available Qty by Size)',
      docType: 'WHP',
      nameHint: term,
      emptyMessage: 'No Warehouse Pool buckets selected.'
    });
  },

  // "Download PDFs" for the warehouse pool. One pivot report rather than one
  // file per row, so this downloads a single PDF -- the same document
  // bulkPrintWarehousePool sends to the dialog.
  async bulkDownloadPdfWarehousePool() {
    const selected = App.State.selectedWarehousePool;
    if (selected.length === 0) return;

    const poolItems = (App.State.globalWarehousePool || [])
      .filter(r => App.Selection.isSelected(selected, r.processId));
    if (poolItems.length === 0) return;

    const term = App.State.warehousePoolSearchTerm;
    await this.printStockPivot([], poolItems, {
      subtitle: 'Selected Warehouse Pool Register',
      reportType: term
        ? `Selected Warehouse Pool — Search: "${term}"`
        : 'Selected Warehouse Pool (Available Qty by Size)',
      docType: 'WHP',
      nameHint: term,
      emptyMessage: 'No Warehouse Pool buckets selected.',
      asPdf: true
    });
  },
  // Returns the bucket rows to render under one Process: every existing
  // bucket, plus a zero-qty placeholder row for any color variant the
  // Process is known to produce (per getAllProcessColorGroups) that
  // doesn't have a bucket yet -- so every variant is visible and its
  // Available Qty can be set inline to seed initial stock. If the
  // Process has no buckets and no known color variants, falls back to
  // one untagged placeholder. A search term then filters this combined
  // list down (or passes it through whole if the Process itself
  // matches).
  computeLeafRowsForProcess(process, term) {
    const knownColorGroups = (App.State.warehousePoolColorsByProcess || {})[process.processId] || {};
    const knownColors = knownColorGroups.colors || [];
    const removableLower = new Set((knownColorGroups.removable || []).map(c => String(c || '').trim().toLowerCase()));
    // removable here only means "not configured on this process's own
    // recipe" -- renderWarehousePoolLeafCells still ORs it with each row's
    // own produced/consumed qty, since a bucket with real history is
    // blocked server-side regardless of this flag.
    const buckets = (App.State.globalWarehousePool || [])
      .filter(r => r.processId === process.processId)
      .map(r => ({ ...r, removable: removableLower.has(String(r.color || '').trim().toLowerCase()) }));
    // Case-insensitive: knownColors is derived server-side from recipe/
    // pool color strings that may have been typed with different casing
    // than an existing bucket's own `color` (e.g. "Red" bucket vs a
    // "red" entry in knownColors) -- a raw Set.has() would then show
    // BOTH the real bucket and a spurious zero-qty placeholder for what
    // is really the same color.
    const existingColors = new Set(buckets.map(r => String(r.color || '').trim().toLowerCase()));
    const missingColorRows = knownColors
      .filter(c => !existingColors.has(String(c || '').trim().toLowerCase()))
      .map(c => this._placeholderBucket(process, c, removableLower.has(String(c || '').trim().toLowerCase())));
    const rows = buckets.concat(missingColorRows)
      .sort((a, b) => a.color.localeCompare(b.color) || a.productTag.localeCompare(b.productTag));
    if (!rows.length) rows.push(this._placeholderBucket(process));

    if (!term) return rows;
    const processMatches = App.Utils.matchesKeywords([process.processName, process.outputItemName].join(' '), term);
    if (processMatches) return rows;
    return rows.filter(r => App.Utils.matchesKeywords([r.outputItemName, r.productTag, r.color].join(' '), term));
  },

  _placeholderBucket(process, color, removable) {
    return {
      outputItemName: process.outputItemName || '',
      processId: process.processId,
      productTag: '',
      color: color || '',
      producedQty: 0,
      consumedQty: 0,
      availableQty: 0,
      isPlaceholder: true,
      // Only a placeholder seeded from an override/logged-color signal
      // (not the process's own configured recipe/pool detection) is
      // safe to pass to excludeWarehousePoolColors -- see
      // getAllProcessColorGroups' `removable`.
      removable: !!removable
    };
  },

  // Pool buckets whose Process is not in globalProcesses -- deleted, or an
  // id that never matched one. The table is built by walking the LIVE
  // process list (see renderWarehousePoolTable), so these are rendered
  // nowhere at all, while getWarehousePoolData still returns them and every
  // total derived from it still counts them: a stranded balance no operator
  // can see, let alone correct. "14 inch Ford D/Gaddi Steel Rim" [Blue] sat
  // at -19 on deleted process PRC-1017 exactly this way.
  //
  // Surfaced as a banner rather than folded into a synthetic process row:
  // the row machinery below reads sequence/active/GROUP_DIMENSIONS off a
  // real Process record, and inventing one to satisfy a sort comparator
  // would be a worse lie than naming the problem outright.
  orphanedPoolBuckets() {
    const liveProcessIds = new Set((App.State.globalProcesses || []).map(p => p.processId));
    return (App.State.globalWarehousePool || []).filter(r =>
      // A stranded bucket only matters while it still holds a BALANCE. One
      // that nets to zero has nothing to correct and no stock to account
      // for, so flagging it is noise -- and the banner exists to be acted
      // on, which means everything in it has to be actionable.
      !liveProcessIds.has(r.processId) && Number(r.availableQty) !== 0);
  },

  renderOrphanedPoolBanner(colSpan) {
    const orphans = this.orphanedPoolBuckets();
    if (!orphans.length) return '';
    const items = orphans
      .slice()
      .sort((a, b) => (a.availableQty || 0) - (b.availableQty || 0))
      .map(r => `<li>${escapeHtml(r.outputItemName || '(no item name)')}`
        + (r.color ? ` <span class="badge bg-info text-dark">${escapeHtml(r.color)}</span>` : '')
        + ` &mdash; available <strong>${App.Production.formatQty(r.availableQty)}</strong>`
        + `, on missing process <code>${escapeHtml(r.processId || '(blank)')}</code></li>`)
      .join('');
    return `<tr><td colspan="${colSpan}" class="p-0">
      <div class="alert alert-warning border-0 rounded-0 mb-0">
        <strong><i class="bi bi-exclamation-octagon-fill me-2"></i>${orphans.length} pool bucket(s) are stranded on a process that no longer exists.</strong>
        <div class="small mt-1">These balances are still counted in the Warehouse Pool but cannot be reached from any process row below, so they can never be corrected from this table. Restore the process, or record the physical count against a live one.</div>
        <ul class="small mb-0 mt-2">${items}</ul>
      </div>
    </td></tr>`;
  },

  renderWarehousePoolTable() {
    const tbody = document.getElementById('warehousePoolTableBody');
    if (!tbody) return;
    const emptyState = document.getElementById('warehousePoolEmptyState');

    const term = App.State.warehousePoolSearchTerm || '';
    const entries = (App.State.globalProcesses || [])
      .map(p => ({ process: p, leafRows: this.computeLeafRowsForProcess(p, term) }))
      .filter(e => e.leafRows.length > 0);

    const tiersForSpan = (App.State.warehousePoolGroupOrder || []).filter(dim => dim && App.Process.GROUP_DIMENSIONS[dim]);
    const orphanBanner = this.renderOrphanedPoolBanner(tiersForSpan.length + 6);

    if (entries.length === 0) {
      // The banner still renders with no process rows -- a pool whose only
      // remaining content is stranded is exactly when it must be seen.
      tbody.innerHTML = orphanBanner;
      if (emptyState) emptyState.style.display = orphanBanner ? 'none' : 'block';
      this.updateWarehousePoolBulkButtons();
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    const tiers = (App.State.warehousePoolGroupOrder || []).filter(dim => dim && App.Process.GROUP_DIMENSIONS[dim]);
    this.renderWarehousePoolHeader(tiers);

    const selectAllChk = document.getElementById('selectAllWarehousePool');
    if (selectAllChk) {
      selectAllChk.checked = entries.length > 0 &&
        entries.every(e => App.Selection.isSelected(App.State.selectedWarehousePool, e.process.processId));
    }

    // See App.Process.renderTable -- rank lookups are precomputed once per
    // tier (Map) and once per row (Schwartzian transform) instead of the
    // rank() closure rebuilding its names array + indexOf() on every
    // pairwise comparison.
    const rankMaps = App.Process.buildRankMaps(tiers);
    const keyedEntries = entries.map(e => ({
      row: e,
      keys: tiers.map((dim, idx) => {
        const value = App.Process.GROUP_DIMENSIONS[dim].getValue(e.process);
        const rm = rankMaps[idx];
        return { value, rank: rm.map.has(value) ? rm.map.get(value) : rm.fallback };
      })
    }));
    keyedEntries.sort((a, b) => {
      for (let i = 0; i < tiers.length; i++) {
        const ka = a.keys[i], kb = b.keys[i];
        if (ka.value !== kb.value) {
          // See the matching comment in App.Process.renderTable -- two
          // different values can tie on rank, and returning "equal" here
          // would make the comparator non-transitive and scatter same-
          // value rows apart. Tie-break on the raw value.
          const rankDiff = ka.rank - kb.rank;
          if (rankDiff !== 0) return rankDiff;
          return ka.value < kb.value ? -1 : 1;
        }
      }
      return a.row.process.sequence - b.row.process.sequence;
    });
    const sorted = keyedEntries.map(k => k.row);

    // One row per Process: tier dimensions (Size/Process Type/Model, per
    // the Group-by pickers) plus the Process itself, with its Total
    // Produced/Consumed/Available summed across every leaf row (Color/
    // Product-Tag combination) computed above. The row opens
    // openWarehousePoolProcessModal() for the per-combination breakdown.
    let html = orphanBanner;
    sorted.forEach(entry => {
      const p = entry.process;
      const tierValues = tiers.map(dim => App.Process.GROUP_DIMENSIONS[dim].getValue(p));
      const outputBadge = p.outputItemName
        ? `<span class="badge bg-secondary ms-2">${escapeHtml(p.outputItemName)}</span>`
        : '<span class="badge bg-warning text-dark ms-2">No Output Item configured</span>';
      const statusBadge = p.active ? '' : ' <span class="badge bg-danger ms-2">Inactive</span>';
      const tierCells = tierValues.map(v => `<td class="align-middle fw-semibold text-secondary bg-light">${escapeHtml(v)}</td>`).join('');
      const processCell = `<td class="align-middle fw-bold"><div class="d-flex align-items-center gap-2">${this._poolProcessPhotoHtml(p, entry.leafRows)}<span>${escapeHtml(p.processName)}${outputBadge}${statusBadge}</span></div></td>`;

      // Sub-group buckets are listed as their own combination but are not
      // units -- 'Kit Bag 24"' is recorded per color on units the primary
      // axis has already counted, so adding it here counts the same goods
      // twice (a live Packing process read 80/40/40 where 30/10/20 was
      // real). countsTowardTotal is decided server-side at bucket-build
      // time, the only place the lot's colorBreakdown is still in view --
      // see migration 043. Absent (an older payload) means units, matching
      // the column default.
      const totals = entry.leafRows.reduce((acc, r) => {
        if (r.countsTowardTotal === false) return acc;
        acc.produced += r.producedQty || 0;
        acc.consumed += r.consumedQty || 0;
        acc.available += r.availableQty || 0;
        return acc;
      }, { produced: 0, consumed: 0, available: 0 });

      const encProcessId = encodeURIComponent(p.processId);
      const comboLabel = entry.leafRows.length === 1 ? '1 combination' : `${entry.leafRows.length} combinations`;
      const checked = App.Selection.isSelected(App.State.selectedWarehousePool, p.processId) ? 'checked' : '';

      html += `<tr class="pool-process-row" style="cursor:pointer;" data-enc-process="${encProcessId}" onclick="App.Stock.openWarehousePoolProcessModal(this.dataset.encProcess)">
        <td class="text-center" onclick="event.stopPropagation();">
          <input type="checkbox" class="form-check-input warehousepool-select-chk" data-key="${escapeHtml(p.processId)}" ${checked} onchange="App.Stock.onWarehousePoolRowSelectChange()">
        </td>
        ${tierCells}
        ${processCell}
        <td class="text-center">${App.Production.formatQty(totals.produced)}</td>
        <td class="text-center">${App.Production.formatQty(totals.consumed)}</td>
        <td class="text-center fw-bold">${App.Production.formatQty(totals.available)}</td>
        <td class="text-center">
          <button type="button" class="btn btn-outline-primary btn-sm" title="View / Edit Breakdown">
            <i class="bi bi-list-ul me-1"></i>${comboLabel}
          </button>
        </td>
      </tr>`;
    });

    tbody.innerHTML = html;
    this.updateWarehousePoolBulkButtons();
  },

  // ── A pool item's photos ─────────────────────────────────────────────
  // One per Output Item and colour (getPoolItemPhotos; migration 060): a
  // Red-White frame and a Black one each have their own, and product tags
  // share their colour's. Each combination in the breakdown shows its own
  // -- the one inspection checklist rows drawing on that bucket show -- and
  // a colour with none offers a camera, never another colour's photo. A
  // click shows it large, with "Change photo".
  _poolPhotoKey(name, color) {
    return `${String(name || '').trim().toLowerCase()}\n${String(color || '').trim().toLowerCase()}`;
  },

  // getPoolItemPhotos' [{outputItemName, color, photoUrl}] as a lookup.
  _poolPhotoMap(list) {
    const map = {};
    (Array.isArray(list) ? list : []).forEach(p => {
      if (p && p.outputItemName && p.photoUrl) map[this._poolPhotoKey(p.outputItemName, p.color)] = p.photoUrl;
    });
    return map;
  },

  _poolPhotoUrl(name, color) {
    return (App.State.poolItemPhotos || {})[this._poolPhotoKey(name, color)] || '';
  },

  _poolPhotoLabel(name, color) {
    return [name, color].map(s => String(s || '').trim()).filter(Boolean).join(' · ');
  },

  // A combination's photo, or a camera to add one. Inside a row with its
  // own click, so a click here must not reach the row.
  _poolPhotoHtml(name, color) {
    if (!name) return '';
    const which = `data-enc-name="${encodeURIComponent(name)}" data-enc-color="${encodeURIComponent(color || '')}"`;
    const label = escapeHtml(this._poolPhotoLabel(name, color));
    const url = this._poolPhotoUrl(name, color);
    if (url) {
      return `<button type="button" class="pool-photo-btn" ${which} onclick="event.stopPropagation(); App.Stock.viewPoolPhoto(this.dataset.encName, this.dataset.encColor)" aria-label="View photo of ${label}" title="View photo">
        <img src="${escapeHtml(App.Utils.photoThumbUrl(url))}" alt="" loading="lazy" decoding="async" onerror="this.remove()">
      </button>`;
    }
    return `<button type="button" class="pool-photo-btn pool-photo-add" ${which} onclick="event.stopPropagation(); App.Stock.choosePoolPhoto(this.dataset.encName, this.dataset.encColor)" aria-label="Add a photo of ${label}" title="Add photo"><i class="bi bi-camera"></i></button>`;
  },

  // The Process row stands for every colour, so it shows one of them to
  // know the item by: the item's no-colour photo, else the first
  // combination listed that has one. Adding a photo is per colour, in the
  // breakdown; with none to show, an empty slot keeps the names in line.
  _poolProcessPhotoHtml(process, leafRows) {
    const name = process.outputItemName;
    if (!name) return '';
    const candidates = [{ name, color: '' }]
      .concat((leafRows || []).map(r => ({ name: r.outputItemName || name, color: r.color || '' })));
    const shown = candidates.find(c => this._poolPhotoUrl(c.name, c.color));
    if (!shown) return '<span class="pool-photo-btn pool-photo-none" aria-hidden="true"></span>';
    return this._poolPhotoHtml(shown.name, shown.color);
  },

  viewPoolPhoto(encName, encColor) {
    const name = decodeURIComponent(encName || '');
    const color = decodeURIComponent(encColor || '');
    const url = this._poolPhotoUrl(name, color);
    if (!url) {
      this.choosePoolPhoto(encName, encColor);
      return;
    }
    App.PhotoViewer.open(url, this._poolPhotoLabel(name, color), { onChange: () => this.choosePoolPhoto(encName, encColor) });
  },

  // Pick a photo, shrink it as the phone does, and put it on that colour of
  // the pool item (setPoolItemPhoto).
  choosePoolPhoto(encName, encColor) {
    const name = decodeURIComponent(encName || '');
    const color = decodeURIComponent(encColor || '');
    if (!name) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.hidden = true;
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.remove();
      if (!file) return;
      try {
        await this.savePoolPhoto(name, color, await App.Utils.resizeImageFile(file, 800));
      } catch (err) {
        App.Utils.showToast((err && err.message) || 'Could not read that photo.', true);
      }
    });
    // Inside an open dialog, for the reason App.PhotoViewer is.
    (document.querySelector('.modal.show') || document.body).appendChild(input);
    input.click();
  },

  async savePoolPhoto(name, color, dataUrl) {
    const res = await Api.mutate('setPoolItemPhoto', name, dataUrl, color || '');
    if (!res || !res.success) {
      App.Utils.showToast((res && res.message) || 'The photo was not saved.', true);
      return;
    }
    App.State.poolItemPhotos = App.State.poolItemPhotos || {};
    App.State.poolItemPhotos[this._poolPhotoKey(res.data.outputItemName, res.data.color)] = res.data.photoUrl;
    this.renderWarehousePoolTable();
    const processId = App.State.warehousePoolModalProcessId;
    const process = processId && (App.State.globalProcesses || []).find(p => p.processId === processId);
    const modal = document.getElementById('warehousePoolProcessModal');
    if (process && modal && modal.classList.contains('show')) this.renderWarehousePoolProcessModalBody(process);
    App.Utils.showToast(res.message || 'Photo saved.');
  },

  // Builds the dynamic <thead> row: one column per active Group-by tier
  // (label from App.Process.GROUP_DIMENSIONS), then the fixed columns.
  renderWarehousePoolHeader(tiers) {
    const headerRow = document.getElementById('warehousePoolTableHeaderRow');
    if (!headerRow) return;
    const tierHeaders = tiers.map(dim => `<th>${escapeHtml(App.Process.GROUP_DIMENSIONS[dim].label)}</th>`).join('');
    headerRow.innerHTML = `
      <th class="text-center" style="width: 4%;"><input type="checkbox" id="selectAllWarehousePool" class="form-check-input" onclick="App.Stock.toggleSelectAllWarehousePool(this)"></th>
      ${tierHeaders}
      <th>Process</th>
      <th class="text-center">Total Produced</th>
      <th class="text-center">Total Consumed</th>
      <th class="text-center">Total Available</th>
      <th class="text-center">Actions</th>`;
  },

  // Opens the per-Process breakdown dialog: every known Color/Product-Tag
  // combination for this process (including zero-qty placeholders for
  // variants that haven't been stocked yet -- same rows
  // renderWarehousePoolTable() summed into the Total columns), each with
  // the same click-to-edit Available Qty cell the old flat table had.
  // Always computed with no search term so the full breakdown is visible
  // even if the main table is currently filtered.
  openWarehousePoolProcessModal(encProcessId) {
    const processId = decodeURIComponent(encProcessId || '');
    const process = (App.State.globalProcesses || []).find(p => p.processId === processId);
    if (!process) return;

    App.State.warehousePoolModalProcessId = processId;
    // Tracks its own selection state, independent of App.State.selectedWarehousePool
    // -- that array selects whole Processes on the OUTER table, a completely
    // different granularity from selecting individual Color combinations
    // inside one Process's breakdown here.
    this._poolComboSelected = new Set();
    this._poolComboSearchTerm = '';
    const searchInput = document.getElementById('searchWarehousePoolCombo');
    if (searchInput) searchInput.value = '';

    this.renderWarehousePoolProcessModalBody(process);
    safeModalShow('warehousePoolProcessModal');
  },

  // Filters the breakdown dialog's own rows by Color or Product Tag --
  // independent of, and narrower than, the outer table's own search: this
  // dialog is already scoped to one Process, so a search inside an
  // already-open breakdown should always narrow, never widen back out.
  filterWarehousePoolCombos(term) {
    this._poolComboSearchTerm = String(term || '').trim();
    const processId = App.State.warehousePoolModalProcessId;
    const process = (App.State.globalProcesses || []).find(p => p.processId === processId);
    if (process) this.renderWarehousePoolProcessModalBody(process);
  },

  renderWarehousePoolProcessModalBody(process) {
    let leafRows = this.computeLeafRowsForProcess(process, '');
    const term = this._poolComboSearchTerm || '';
    if (term) {
      leafRows = leafRows.filter(r => App.Utils.matchesKeywords([r.productTag, r.color].join(' '), term));
    }

    // When a process's buckets carry more than one distinct output item
    // name (edge case: per-lot overrides that survived backend
    // normalization), show it as a column so the operator can tell
    // which bucket is which instead of seeing unexplained duplicates.
    const distinctItems = new Set(leafRows.map(r => (r.outputItemName || '').trim().toLowerCase()));
    const showItemName = distinctItems.size > 1;
    this._poolComboShowItemName = showItemName;

    // Dynamically rebuild the modal's <thead> row to include / exclude
    // the Output Item column.  The static HTML has 7 columns; when
    // showItemName is true we insert one more after the checkbox.
    const headerRow = document.querySelector('#warehousePoolProcessModal thead tr');
    if (headerRow) {
      headerRow.innerHTML = `
        <th scope="col" class="text-center" style="width: 4%;"><input type="checkbox" id="selectAllWarehousePoolCombos" class="form-check-input" onclick="App.Stock.toggleSelectAllWarehousePoolCombos(this)"></th>
        ${showItemName ? '<th scope="col">Output Item</th>' : ''}
        <th scope="col">Product Tag</th>
        <th scope="col" class="text-center">Produced</th>
        <th scope="col" class="text-center">Consumed</th>
        <th scope="col">Color</th>
        <th scope="col" class="text-center">Available</th>
        <th scope="col" class="text-center">Actions</th>`;
    }

    const titleEl = document.getElementById('warehousePoolProcessModalTitle');
    if (titleEl) {
      const outputBadge = process.outputItemName
        ? ` <span class="badge bg-secondary ms-2">${escapeHtml(process.outputItemName)}</span>`
        : '';
      // Each combination below shows its own colour's photo.
      titleEl.innerHTML = `<i class="bi bi-boxes me-2"></i>Warehouse Pool: ${escapeHtml(process.processName)}${outputBadge}`;
    }

    const colCount = showItemName ? 8 : 7;
    const body = document.getElementById('warehousePoolProcessModalBody');
    if (body) {
      body.innerHTML = leafRows.length
        ? leafRows.map(r => `<tr>${this.renderWarehousePoolLeafCells(process, r, showItemName)}</tr>`).join('')
        : `<tr><td colspan="${colCount}" class="text-center text-muted p-4">${term ? 'No combinations match your search.' : 'No Warehouse Pool buckets found for this process.'}</td></tr>`;
    }
    this.updatePoolComboBulkButton();
  },

  toggleSelectAllWarehousePoolCombos(masterChk) {
    $$('#warehousePoolProcessModalBody .warehousepool-combo-chk').forEach(chk => {
      chk.checked = masterChk.checked;
      if (masterChk.checked) this._poolComboSelected.add(chk.dataset.color);
      else this._poolComboSelected.delete(chk.dataset.color);
    });
    this.updatePoolComboBulkButton();
  },

  onPoolComboCheckChange() {
    this._poolComboSelected = new Set(
      $$('#warehousePoolProcessModalBody .warehousepool-combo-chk:checked').map(chk => chk.dataset.color)
    );
    const selectAllChk = document.getElementById('selectAllWarehousePoolCombos');
    if (selectAllChk) {
      const all = $$('#warehousePoolProcessModalBody .warehousepool-combo-chk');
      selectAllChk.checked = all.length > 0 && all.every(chk => chk.checked);
    }
    this.updatePoolComboBulkButton();
  },

  updatePoolComboBulkButton() {
    const btn = document.getElementById('btnBulkDeleteWarehousePoolCombos');
    if (!btn) return;
    const count = this._poolComboSelected ? this._poolComboSelected.size : 0;
    btn.style.display = count > 0 ? '' : 'none';
    btn.innerHTML = `<i class="bi bi-trash"></i> Delete Selected (${count})`;
  },

  bulkDeleteWarehousePoolCombinations() {
    const colors = Array.from(this._poolComboSelected || []);
    if (colors.length === 0) return;
    this._runWarehousePoolCombinationDelete(colors);
  },

  // Shared by the single-row "X" button (removeWarehousePoolCombination)
  // and the bulk "Delete Selected" button -- both funnel through the same
  // confirm/API-call/refresh flow so a partial success (some removed, some
  // blocked by real history) is reported and repainted identically either way.
  _runWarehousePoolCombinationDelete(colors) {
    const processId = App.State.warehousePoolModalProcessId;
    if (!processId || colors.length === 0) return;
    const label = colors.length === 1 ? `"${colors[0]}"` : `these ${colors.length} combinations`;
    App.Utils.confirmAction(
      `Remove ${label} from this process's known Color/Product-Tag list? Any manually-entered Opening Stock / corrections for it will be cleared too. Anything with real Production or Dispatch history is protected automatically.`,
      async () => {
        try {
          const res = await Api.mutate('excludeWarehousePoolColors', processId, colors);
          App.Utils.showToast(res?.message || 'Combination(s) removed.', !res?.success);
          await this.loadWarehousePoolData();
          this._poolComboSelected = new Set();
          const process = (App.State.globalProcesses || []).find(p => p.processId === processId);
          if (process) this.renderWarehousePoolProcessModalBody(process);
        } catch (err) {
          App.Utils.showToast(err.message || 'Failed to remove combination(s).', true);
        }
      }
    );
  },

  // "+ Add Combination" -- force-adds one color as a known combination
  // for this process even though nothing else (recipe, pool history,
  // Color Master) would produce it. Also how a prior removal gets undone.
  async addWarehousePoolCombination() {
    const processId = App.State.warehousePoolModalProcessId;
    const input = document.getElementById('warehousePoolAddCombinationInput');
    const color = (input?.value || '').trim();
    if (!processId || !color) return;

    try {
      const res = await Api.mutate('includeWarehousePoolColor', processId, color);
      App.Utils.showToast(res?.message || 'Combination added.', !res?.success);
      if (res?.success) {
        if (input) input.value = '';
        await this.loadWarehousePoolData();
        const process = (App.State.globalProcesses || []).find(p => p.processId === processId);
        if (process) this.renderWarehousePoolProcessModalBody(process);
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to add combination.', true);
    }
  },

  // Removes a Color/Product-Tag combination -- a zero-data placeholder, or
  // a real bucket whose only activity is manual (Opening Stock / an inline
  // correction). A color actually configured on the process's own recipe,
  // or carrying real Production/Dispatch history, is rejected server-side
  // and reported back, never silently skipped. Single-row delete (the
  // per-row "X" button) -- thin wrapper around the same shared flow
  // bulkDeleteWarehousePoolCombinations uses.
  removeWarehousePoolCombination(color) {
    if (!color) return;
    this._runWarehousePoolCombinationDelete([color]);
  },

  // Declare a bucket stock or a sub-group. Args arrive URI-encoded from
  // the row markup (a colour can carry quotes -- 'Kit Bag 24"'), and are
  // decoded here rather than in the template so the same escaping rules as
  // every other row action apply.
  //
  // No confirm step: it is a display/accounting classification, instantly
  // visible in the totals and reversible by clicking again -- unlike
  // removeWarehousePoolCombination, which destroys manual entries. The
  // server recalculates the pool as part of the same call, so the reload
  // below repaints real numbers rather than optimistic ones.
  async toggleWarehousePoolBucketCounts(encName, encProcessId, encTag, encColor, currentlyExcluded) {
    const processId = App.State.warehousePoolModalProcessId;
    try {
      const res = await Api.mutate(
        'setWarehousePoolBucketCountsTowardTotal',
        decodeURIComponent(encName),
        decodeURIComponent(encProcessId),
        decodeURIComponent(encTag),
        decodeURIComponent(encColor),
        !!currentlyExcluded,
      );
      App.Utils.showToast(res?.message || 'Bucket updated.', !res?.success);
      await this.loadWarehousePoolData();
      const process = (App.State.globalProcesses || []).find(p => p.processId === processId);
      if (process) this.renderWarehousePoolProcessModalBody(process);
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to update bucket.', true);
    }
  },

  renderWarehousePoolLeafCells(process, r, showItemName) {
    const encName = encodeURIComponent(r.outputItemName || '');
    const encTag = encodeURIComponent(r.productTag || '');
    const encColor = encodeURIComponent(r.color || '');
    const encProcessId = encodeURIComponent(r.processId || process.processId || '');
    const availableCell = r.outputItemName
      ? this._poolStockSpan(r.availableQty, encName, encProcessId, encTag, encColor)
      : '<span class="text-muted">—</span>';

    // Negative bucket flagging: the total for this process can net to
    // zero/positive while an individual Color/Product-Tag bucket
    // underneath is itself negative (over-dispatched/over-consumed
    // beyond what was ever credited) -- flag it so that doesn't go
    // unnoticed just because the process-level summary looks fine.
    const negativeWarning = r.availableQty < 0
      ? ` <i class="bi bi-exclamation-triangle-fill text-danger" title="Negative available quantity"></i>`
      : '';

    // A bucket with nothing EVER produced but real consumption against it
    // was opened by the debit side alone -- consumption naming a colour no
    // credit ever used. That is an ATTRIBUTION problem (the units are
    // almost always sitting in a sibling bucket under a fuller composite
    // name) and not stock consumed but never entered. Both look identical
    // once they are just a red negative, so a genuine "a count is owed"
    // signal gets lost among misfiled ones -- 189 of the 241 negative units
    // in this pool are this shape. Flagged apart, naming the sibling
    // buckets whose colour contains this one, so the two can be told apart
    // at a glance without deleting or zeroing anything.
    const isUnattributed = r.producedQty === 0 && r.consumedQty > 0 && !!r.color;
    const siblingBuckets = isUnattributed
      ? (App.State.globalWarehousePool || [])
        .filter(x => String(x.outputItemName || '').trim().toLowerCase() === String(r.outputItemName || '').trim().toLowerCase()
          && x.producedQty > 0
          && this.poolColorSegments(x.color).some(s => s.toLowerCase() === String(r.color || '').trim().toLowerCase()))
        .map(x => x.color)
      : [];
    const unattributedWarning = isUnattributed
      ? ` <i class="bi bi-question-circle-fill text-warning" title="${escapeHtml(
        `Never produced in this colour, yet ${App.Production.formatQty(r.consumedQty)} consumed. `
        + (siblingBuckets.length
          ? `Likely belongs to: ${siblingBuckets.join(', ')}. Attribution issue, not a stock shortage.`
          : 'No sibling bucket carries this colour -- check the consuming recipe.')
      )}"></i>`
      : '';

    // `removable` (see getAllProcessColorGroups) already folds in BOTH of
    // excludeWarehousePoolColors' server-side rejection reasons -- configured
    // on this process's own recipe, or carrying real (non-manual)
    // Production/Dispatch history -- so a nonzero produced/consumed qty here
    // is no longer disqualifying by itself: a color whose only activity is a
    // manual Opening Stock / correction entry (produced/consumed still
    // nonzero) is deletable, and `removable` already reflects that.
    const isLocked = !r.removable;
    const deleteBtn = r.color
      ? `<button type="button" class="btn btn-outline-danger btn-sm" title="Remove combination"
                ${isLocked ? 'disabled' : ''} data-color="${escapeHtml(r.color)}"
                onclick="App.Stock.removeWarehousePoolCombination(this.dataset.color)">
          <i class="bi bi-x-lg"></i>
        </button>`
      : '';
    // Mirrors deleteBtn's own enabled/disabled state -- a row the server
    // would reject anyway isn't offered as a bulk-delete candidate either.
    const checkboxCell = r.color
      ? `<input type="checkbox" class="form-check-input warehousepool-combo-chk" data-color="${escapeHtml(r.color)}"
          ${isLocked ? 'disabled' : ''}
          ${this._poolComboSelected && this._poolComboSelected.has(r.color) ? 'checked' : ''}
          onchange="App.Stock.onPoolComboCheckChange()">`
      : '<input type="checkbox" class="form-check-input" disabled>';

    // Declare a bucket stock or sub-group. Only offered on a bucket that
    // HAS a colour: the colour-less bucket is the process's entire output,
    // and excluding it would zero the process rather than describe it (the
    // server refuses that too). Where a production lot credited the bucket
    // the server already knows the answer from the lot -- this is for the
    // buckets no lot ever touched (Opening Stock, an inline Available Qty
    // correction), which is the only case nothing can infer. See migration
    // 044.
    const countsBtn = r.color
      ? `<button type="button" class="btn btn-sm ${r.countsTowardTotal === false ? 'btn-outline-secondary' : 'btn-outline-success'}"
                title="${r.countsTowardTotal === false
                  ? 'Not counted as stock. Click to count it again.'
                  : 'Counted as stock. Click to mark it a sub-group (recorded per colour, not its own units).'}"
                data-enc-name="${encName}" data-enc-process="${encProcessId}" data-enc-tag="${encTag}" data-enc-color="${encColor}"
                onclick="App.Stock.toggleWarehousePoolBucketCounts(this.dataset.encName, this.dataset.encProcess, this.dataset.encTag, this.dataset.encColor, ${r.countsTowardTotal === false})">
          <i class="bi ${r.countsTowardTotal === false ? 'bi-dash-circle' : 'bi-check-circle'}"></i>
        </button>`
      : '';

    // A sub-group bucket is listed like any other combination but is NOT
    // units -- it was recorded per colour on units the primary axis already
    // counted -- so the process row's totals leave it out. Said on the row
    // itself, because six listed combinations summing to less than their
    // visible total is otherwise unexplainable from this dialog. The flag
    // is decided server-side at bucket-build time (migration 043); absent
    // means units, matching the column default.
    const subGroupMarker = r.countsTowardTotal === false
      ? ` <i class="bi bi-dash-circle text-muted" title="Sub-group: recorded per colour on units already counted under the primary axis, so it is not added to this process's totals or to Ready to Dispatch."></i>`
      : '';

    // When the process has buckets with multiple distinct output item
    // names (per-lot overrides that survived backend normalization),
    // show the item name so the operator can identify each bucket.
    const itemNameCell = showItemName
      ? `<td><span class="badge bg-secondary">${escapeHtml(r.outputItemName || '')}</span></td>`
      : '';

    return `
    <td class="text-center">${checkboxCell}</td>
    ${itemNameCell}
    <td>${r.productTag ? `<span class="badge bg-dark">${escapeHtml(r.productTag)}</span>` : '<span class="text-muted">—</span>'}</td>
    <td class="text-center" data-pool-field="produced">${App.Production.formatQty(r.producedQty)}</td>
    <td class="text-center">${App.Production.formatQty(r.consumedQty)}</td>
    <td><div class="d-flex align-items-center gap-2">${this._poolPhotoHtml(r.outputItemName || process.outputItemName, r.color)}<span>${r.color ? `<span class="badge bg-info text-dark">${escapeHtml(r.color)}</span>${subGroupMarker}` : '<span class="text-muted">—</span>'}</span></div></td>
    <td class="text-center fw-bold">${availableCell}${negativeWarning}${unattributedWarning}</td>
    <td class="text-center d-flex gap-1 justify-content-center">
      <button type="button" class="btn btn-outline-info btn-sm" title="View Ledger"
              data-enc-name="${encName}" data-enc-tag="${encTag}" data-enc-color="${encColor}"
              onclick="App.Stock.openPoolLedgerModal(this.dataset.encName, this.dataset.encTag, this.dataset.encColor)">
        <i class="bi bi-journal-text"></i>
      </button>
      ${countsBtn}
      ${deleteBtn}
    </td>`;
  },

  // A combination's Available Qty as it reads until it is clicked.
  _poolStockSpan(qty, encName, encProcessId, encTag, encColor) {
    return `<span class="pool-stock-display" data-qty="${qty}" style="cursor:text;border-bottom:1px dashed #999;" title="Click to edit"
      data-enc-name="${encName}" data-enc-process="${encProcessId}" data-enc-tag="${encTag}" data-enc-color="${encColor}"
      onclick="App.Stock.editPoolStockCell(this, this.dataset.encName, this.dataset.encProcess, this.dataset.encTag, this.dataset.encColor)">${App.Production.formatQty(qty)}</span>`;
  },

  // Click-to-edit Available Qty cell. Saves by SETTING the bucket's
  // Available Qty to the typed value (adjustWarehousePoolManually --
  // same overwrite semantics as the old per-row correction modal this
  // replaces), using a fixed reason since there's no separate field for
  // one in this inline flow; use "Add Opening Stock" instead when a
  // specific dated remark needs to be recorded.
  editPoolStockCell(spanEl, encName, encProcessId, encTag, encColor) {
    const td = spanEl.closest('td');
    if (!td) return;
    const tr = td.closest('tr');
    const oldQty = parseFloat(spanEl.dataset.qty) || 0;

    // This cell lives inside the per-Process breakdown modal (see
    // openWarehousePoolProcessModal), not the main table, so "revert"
    // and "commit" both act on this td directly rather than re-rendering
    // the whole Warehouse Pool table (which wouldn't touch the modal).
    const renderSpan = (qty) => this._poolStockSpan(qty, encName, encProcessId, encTag, encColor);
    const revert = () => { td.innerHTML = renderSpan(oldQty); };

    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'form-control form-control-sm text-center d-inline-block';
    input.style.width = '110px';
    input.step = 'any';
    input.value = oldQty;
    td.innerHTML = '';
    td.appendChild(input);
    input.focus();
    input.select();

    const outputItemName = decodeURIComponent(encName || '');
    const processId = decodeURIComponent(encProcessId || '');
    const productTag = decodeURIComponent(encTag || '');
    const color = decodeURIComponent(encColor || '');

    let settled = false;
    let entered = false;
    const finish = () => {
      if (settled) return;
      settled = true;

      const newQty = parseFloat(input.value);
      if (isNaN(newQty)) {
        App.Utils.showToast('Available Qty must be a valid number.', true);
        revert();
        return;
      }
      if (newQty !== oldQty) {
        save(newQty).catch(revert);
        return;
      }
      revert();
      // Left as it was: a look, unless Enter says it was counted. A shelf
      // that agrees is a count too, and the pool starts from it.
      if (entered && newQty >= 0) {
        const label = [outputItemName, color, productTag].filter(Boolean).join(' · ');
        App.Utils.confirmAction(
          `Record a count of ${App.Production.formatQty(newQty)} for ${label}? It agrees with the pool, which starts from this count.`,
          () => save(newQty).catch(revert)
        );
      }
    };

    const save = async (newQty) => {
      try {
        const res = await Api.mutate('adjustWarehousePoolManually', outputItemName, processId, productTag, color, newQty, 'Inline edit via Warehouse Pool table');
        if (!res?.success) {
          App.Utils.showToast(res?.message || 'Failed to update stock.', true);
          // A refusal that carries the server's own Available Qty means our
          // on-screen oldQty may be stale (e.g. another user's change
          // landed after this table last loaded). Reconcile the display
          // to that authoritative value instead of reverting to the
          // stale one, or the cell would keep showing a wrong number
          // and every retry of the same edit would fail the same way.
          const serverQty = res?.data?.oldAvailableQty;
          if (typeof serverQty === 'number' && !isNaN(serverQty) && serverQty !== oldQty) {
            if (!App.State.globalWarehousePool) App.State.globalWarehousePool = [];
            let staleBucket = App.State.globalWarehousePool.find(b =>
              App.Utils.sameText(b.outputItemName, outputItemName) && b.processId === processId &&
              App.Utils.sameText(b.productTag || '', productTag || '') && App.Utils.sameText(b.color || '', color || ''));
            if (staleBucket) staleBucket.availableQty = serverQty;
            td.innerHTML = renderSpan(serverQty);
          } else {
            revert();
          }
          return;
        }
        // Patch this one bucket locally instead of re-fetching, but from
        // what the SERVER reports, not from (newQty - oldQty).
        //
        // This used to assume "recalculateWarehousePool only ever touches
        // producedQty on the bucket we adjusted", which is no longer true:
        // the recalculation rebuilds the whole pool, and the colour-agnostic
        // (COMMON) settlement runs after the correction is credited, so a
        // bucket carrying an unattributed shortfall has part of the
        // correction drained back out. The server widens the correction
        // until the typed figure holds -- so availableQty is the typed
        // number, but producedQty moved by appliedDelta, which can be more
        // than the difference on screen. Patching produced by the on-screen
        // difference left the Produced column wrong until the next load.
        const settledQty = typeof res.data?.newAvailableQty === 'number'
          ? res.data.newAvailableQty
          : newQty;
        const appliedDelta = typeof res.data?.appliedDelta === 'number'
          ? res.data.appliedDelta
          : (newQty - oldQty);
        // The count is always recorded as the count, so appliedDelta no
        // longer diverges from the typed difference and cannot signal
        // anything. What CAN differ is where the bucket ended up: movement
        // dated after the count carries forward on top of it, which is
        // correct and worth saying out loud rather than leaving the operator
        // to wonder why the figure they typed is not the figure on screen.
        if (Math.abs(settledQty - newQty) > 0.0001 || newQty === oldQty) App.Utils.showToast(res.message);

        if (!App.State.globalWarehousePool) App.State.globalWarehousePool = [];
        let bucket = App.State.globalWarehousePool.find(b =>
          App.Utils.sameText(b.outputItemName, outputItemName) && b.processId === processId &&
          App.Utils.sameText(b.productTag || '', productTag || '') && App.Utils.sameText(b.color || '', color || ''));
        // Produced comes from the SERVER, not from (on-screen + delta). A
        // recount does not add to a bucket, it REPLACES it: Pass 0 seeds
        // produced with the counted figure and zeroes consumed (migration
        // 045). Adding the delta to what was on screen therefore overstated
        // produced by whatever had already been consumed -- a bucket showing
        // 100 produced / 90 consumed, recounted to 25, rendered 115/90 where
        // the row really holds 25/0, and renderWarehousePoolTable() below
        // folded that into the process totals.
        const producedQty = typeof res.data?.producedQty === 'number'
          ? res.data.producedQty
          : (bucket ? (bucket.producedQty || 0) + appliedDelta : appliedDelta);
        if (bucket) {
          bucket.producedQty = producedQty;
          // available is produced - consumed by definition, so whatever the
          // settlement drew shows up here as consumption.
          bucket.consumedQty = bucket.producedQty - settledQty;
          bucket.availableQty = settledQty;
        } else {
          bucket = { outputItemName, processId, productTag, color, producedQty, consumedQty: producedQty - settledQty, availableQty: settledQty };
          App.State.globalWarehousePool.push(bucket);
        }

        if (tr) {
          const producedCell = tr.querySelector('[data-pool-field="produced"]');
          if (producedCell) producedCell.textContent = App.Production.formatQty(bucket.producedQty);
        }
        td.innerHTML = renderSpan(bucket.availableQty);

        // Refresh the Process row's totals in the main table underneath
        // the modal so they stay in sync with this bucket's new qty.
        this.renderWarehousePoolTable();
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to update stock.', true);
        revert();
      }
    };

    input.addEventListener('blur', finish);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        entered = true;
        input.blur();
      } else if (e.key === 'Escape') {
        settled = true;
        revert();
      }
    });
  },

  // ── Warehouse Pool Opening Stock ────────────────────────────
  // Seeds stock that already existed before this app went live (or a
  // one-off correction) into a Warehouse Pool bucket, via the same
  // Process/Product-tag/Color shape a Production lot uses.
  async openWarehouseOpeningModal() {
    await App.Process.ensureLoaded();
    if (typeof App.BOM !== 'undefined') await App.BOM.ensureProductListLoaded();

    const form = document.getElementById('warehouseOpeningForm');
    if (form) form.reset();
    document.getElementById('woOutputItemName').value = '';
    document.getElementById('woProductTagWrapper').style.display = 'none';
    document.getElementById('woColorWrapper').style.display = 'none';
    document.getElementById('woDate').value = todayIso();

    this.populateWarehouseOpeningProcessSelect();
    const processSelect = document.getElementById('woProcessId');
    if (processSelect) App.Utils.autoSelectOnlyOption(processSelect);
    await this.handleWarehouseOpeningProcessChange(processSelect ? processSelect.value : '');
    await this.loadWarehouseOpeningData();

    safeModalShow('warehouseOpeningModal');
  },

  populateWarehouseOpeningProcessSelect() {
    const select = document.getElementById('woProcessId');
    if (!select) return;

    let html = '<option value="">Choose a Process...</option>';
    (App.State.globalProcesses || [])
      .filter(p => p.active)
      .forEach(p => {
        html += `<option value="${escapeHtml(p.processId)}">${escapeHtml(p.processName)} (Seq ${escapeHtml(String(p.sequence))})</option>`;
      });
    select.innerHTML = html;
  },

  // Mirrors App.Production.handleProcessChange's Product-tag and
  // multi-color handling, minus the components/quantity UI this form
  // doesn't need.
  async handleWarehouseOpeningProcessChange(processId) {
    const process = (App.State.globalProcesses || []).find(p => p.processId === processId);
    const outputEl = document.getElementById('woOutputItemName');
    const hintEl = document.getElementById('woOutputItemNameHint');
    outputEl.value = process ? (process.outputItemName || '') : '';
    // A per-entry name override only ever segregates a final-stage
    // process's own Ready to Dispatch row (see save_warehouse_pool_opening
    // / _build_warehouse_pool_buckets Pass 0) -- for a WIP process it would
    // just merge back into the process default on the next recalculation,
    // so keep it read-only there to avoid a misleading edit.
    const editable = !!(process && process.isFinalStage);
    outputEl.readOnly = !editable;
    outputEl.classList.toggle('bg-light', !editable);
    outputEl.placeholder = editable ? "Defaults to the Process's Output Item Name" : 'Auto-filled from Process';
    if (hintEl) hintEl.style.display = editable ? '' : 'none';

    const tagWrapper = document.getElementById('woProductTagWrapper');
    if (tagWrapper) tagWrapper.style.display = (process && process.isFinalStage) ? '' : 'none';
    if (process && process.isFinalStage) {
      this.populateWarehouseOpeningProductSelect();
    } else {
      const tagSelect = document.getElementById('woProductTag');
      if (tagSelect) tagSelect.value = '';
    }

    const colorWrapper = document.getElementById('woColorWrapper');
    const colorSelect = document.getElementById('woColor');
    let colors = [];
    if (processId) {
      try {
        const res = await Api.call('getProcessColorGroups', processId);
        colors = res.success ? (res.data || []) : [];
      } catch (err) {
        colors = [];
      }
    }
    if (colorSelect) {
      // A process with known colors tracks stock per-color -- an opening
      // balance logged without one would land in an untagged bucket a
      // color-aware Production/Dispatch lot never looks at (see
      // save_warehouse_pool_opening's matching server-side check), so once
      // real colors exist the blank option is just an unfilled placeholder,
      // same as "Choose a Process...". Only a genuinely colorless process
      // (colors.length === 0, wrapper hidden) has no Color to require.
      const hasColors = colors.length > 0;
      let html = hasColors ? '<option value="">Choose a Color...</option>' : '<option value="">— No Color —</option>';
      colors.forEach(c => { html += `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`; });
      colorSelect.innerHTML = html;
      colorSelect.required = hasColors;
      const colorLabel = document.getElementById('woColorLabel');
      if (colorLabel) colorLabel.textContent = hasColors ? 'Color *' : 'Color';
    }
    if (colorWrapper) colorWrapper.style.display = colors.length > 0 ? '' : 'none';
  },

  populateWarehouseOpeningProductSelect() {
    const select = document.getElementById('woProductTag');
    if (!select) return;

    const currentValue = select.value;
    let html = '<option value="">— Untagged (stays in Warehouse Pool only) —</option>';
    (App.State.globalBOMs || []).forEach(bom => {
      html += `<option value="${escapeHtml(bom.productId)}">${escapeHtml(bom.productId)} (${escapeHtml(bom.productName)})</option>`;
    });
    select.innerHTML = html;
    select.value = currentValue;
  },

  async handleWarehouseOpeningSubmit(e) {
    e.preventDefault();

    const processId = document.getElementById('woProcessId').value;
    if (!processId) {
      App.Utils.showToast('Please choose a Process.', true);
      return;
    }

    const colorSelect = document.getElementById('woColor');
    if (colorSelect?.required && !colorSelect.value) {
      App.Utils.showToast('This Process tracks stock per-color — please choose a Color for this opening balance.', true);
      return;
    }

    const formData = {
      processId: processId,
      outputItemName: document.getElementById('woOutputItemName')?.value || '',
      productTag: document.getElementById('woProductTag')?.value || '',
      color: colorSelect?.value || '',
      qty: document.getElementById('woQty').value,
      date: document.getElementById('woDate').value,
      remarks: document.getElementById('woRemarks').value
    };

    const submitBtn = document.getElementById('warehouseOpeningSubmitBtn');
    try {
      if (submitBtn) { submitBtn.disabled = true; submitBtn.innerText = 'Saving...'; }
      const res = await Api.mutate('saveWarehousePoolOpening', formData);
      App.Utils.showToast(res?.message, !res?.success);
      if (res?.success) {
        document.getElementById('warehouseOpeningForm').reset();
        // form.reset() doesn't fire the Process select's own onchange, so
        // Output Item's readonly/hint state (and Product Tag/Color) needs
        // re-syncing to "no process chosen" explicitly.
        await this.handleWarehouseOpeningProcessChange('');
        document.getElementById('woDate').value = todayIso();
        await this.loadWarehouseOpeningData();
        await this.loadWarehousePoolData();
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to record opening stock.', true);
    } finally {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = '+ Record Opening Stock'; }
    }
  },

  async loadWarehouseOpeningData() {
    const tbody = document.getElementById('warehouseOpeningTableBody');
    if (tbody) App.Utils.tableLoading(tbody, 8, 'Loading...');

    try {
      const res = await Api.call('getWarehousePoolOpeningData');
      App.State.globalWarehousePoolOpening = res?.success ? (res.data || []) : [];
      this.renderWarehouseOpeningTable();
    } catch (err) {
      App.Utils.tableError(tbody, err && err.message);
      if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="text-center p-3 text-danger">Failed to load opening stock.</td></tr>';
    }
  },

  renderWarehouseOpeningTable() {
    const tbody = document.getElementById('warehouseOpeningTableBody');
    if (!tbody) return;

    const rows = App.State.globalWarehousePoolOpening || [];
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="text-center text-muted p-3">No opening stock recorded yet.</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map(r => `<tr>
    <td>${escapeHtml(r.date)}</td>
    <td><strong>${escapeHtml(r.outputItemName)}</strong></td>
    <td>${escapeHtml(r.processName)}</td>
    <td>${r.productTag ? escapeHtml(r.productTag) : '<span class="text-muted">—</span>'}</td>
    <td>${r.color ? escapeHtml(r.color) : '<span class="text-muted">—</span>'}</td>
    <td class="text-end fw-bold">${App.Production.formatQty(r.qty)}</td>
    <td><small>${escapeHtml(r.remarks || '-')}</small></td>
    <td class="text-center">
      ${r.fromBill ? '<small class="text-muted">On the bill</small>' : `<button type="button" class="btn btn-sm btn-outline-danger" onclick="App.Stock.deleteWarehouseOpeningEntry(${r.rowIdx})"><i class="bi bi-trash"></i></button>`}
    </td>
  </tr>`).join('');
  },

  // Same flow as the ledger's delete. This used to promise "This will
  // reduce the Warehouse Pool bucket by that quantity", which a recount
  // does not do.
  deleteWarehouseOpeningEntry(rowIdx) {
    return this.confirmDeletePoolEntry(rowIdx, () => this.loadWarehouseOpeningData());
  },

  // ── Warehouse Pool Ledger ───────────────────────────────────
  // Builds a transaction history (Production credits/debits, Dispatch
  // debits, Opening Stock seeds, and manual corrections) for one
  // specific bucket (Output Item Name + Product Tag + Color), mirroring
  // the Item Ledger's "Transaction Ledger History" for raw-material Stock.
  // The individual axis values of a composite bucket color -- "Purple-Wine
  // / Black" -> ["Purple-Wine", "Black"]. Mirrors
  // warehouse_service.color_segments (COLOR_COMBO_DELIMITER = " / ").
  poolColorSegments(color) {
    return String(color || '').split(' / ').map(s => s.trim()).filter(Boolean);
  },

  // Badge per entry type. The server names the type; the colour is a
  // presentation choice and stays here.
  POOL_LEDGER_BADGES: {
    'Opening Stock': 'bg-info',
    Bill: 'bg-success',
    // A recount OPENS the ledger -- it states the shelf at a moment and
    // everything before it is already inside that figure (migration 045).
    // Read as a stocktake line, not as an adjustment inside the running
    // balance, which is why it is marked apart from a plain correction.
    Recount: 'bg-primary',
    'Manual Correction': 'bg-warning text-dark',
    'Production Credit': 'bg-success',
    'Production Consumption': 'bg-danger',
    'Colour-agnostic Consumption': 'bg-danger',
    Wastage: 'bg-danger',
    Return: 'bg-danger',
    Dispatch: 'bg-danger',
  },

  async openPoolLedgerModal(encName, encTag, encColor) {
    const outputItemName = decodeURIComponent(encName || '');
    const productTag = decodeURIComponent(encTag || '');
    const color = decodeURIComponent(encColor || '');

    const titleEl = document.getElementById('poolLedgerTitle');
    if (titleEl) {
      let label = outputItemName;
      if (productTag) label += ` (Tag: ${productTag})`;
      if (color) label += ` [${color}]`;
      titleEl.innerHTML = `<i class="bi bi-journal-text me-2"></i>Warehouse Pool Ledger: ${escapeHtml(label)}`;
    }

    App.Utils.tableLoading(document.getElementById('poolLedgerBody'), 8, 'Loading ledger…');
    safeModalShow('poolLedgerModal');
    await this.loadPoolLedger(encName, encTag, encColor);
  },

  // Fetches and draws the ledger that is open. Apart from
  // openPoolLedgerModal so a delete can redraw it in place: showing the
  // modal again while the confirm dialog is still closing reads as a
  // nested modal, and re-stacks it.
  async loadPoolLedger(encName, encTag, encColor) {
    this._poolLedgerArgs = [encName, encTag, encColor];
    const outputItemName = decodeURIComponent(encName || '');
    const productTag = decodeURIComponent(encTag || '');
    const color = decodeURIComponent(encColor || '');

    // getWarehousePoolLedger replays the pool's OWN passes and reports what
    // they did, so this closes on the bucket's real Available Qty by
    // construction. Assembling it here from getProductionData and friends
    // meant maintaining a second implementation of the pool arithmetic,
    // which had drifted from the real one in five separate ways.
    const body = document.getElementById('poolLedgerBody');

    let entries;
    try {
      // Api.call is variadic -- call(method, ...args) -- so the three
      // arguments go in as three arguments. Passing them as ONE array sent
      // the server a single argument that happened to be a list, which it
      // stringified into an output item name no bucket has, and answered
      // honestly with an empty ledger: HTTP 200, success true, zero rows,
      // over a bucket with 19 real movements.
      const res = await Api.call('getWarehousePoolLedger', outputItemName, productTag, color);
      // A refused call is NOT an empty ledger. Folding {success:false} into
      // [] rendered "No transaction history found for this bucket" over a
      // bucket with 19 real movements, which reads as data loss and hides
      // the actual cause (most often a server still running the code from
      // before getWarehousePoolLedger existed).
      if (!res?.success) throw new Error(res?.message || 'The server refused this ledger request.');
      entries = Array.isArray(res.data) ? res.data : [];
    } catch (err) {
      // tableError(tbody, message, retry) -- no colspan argument; it reads
      // the one tableLoading recorded on the element. Passing one shifted
      // every argument along, so the row displayed the colspan as its
      // message and the retry handler was dropped for not being a function.
      App.Utils.tableError(body, err.message || 'Could not load this ledger.',
        () => this.openPoolLedgerModal(encName, encTag, encColor));
      return;
    }

    if (body) {
      body.innerHTML = entries.length
        ? entries.map(e => {
          // A movement a later Recount absorbed. It is shown so the closing
          // balance can be traced back to where it came from, and greyed
          // because it no longer moves that balance -- everything dated at
          // or before a count is already inside the counted figure
          // (migration 045). This row is the audit trail for that, not a
          // second opinion on the number.
          const sup = e.superseded === true;
          const mute = sup ? 'text-muted' : '';
          // What the stocktake actually booked: the counted figure against
          // the balance the book had reached, and the difference between
          // them. That difference is the reason to take a count at all.
          const variance = typeof e.variance === 'number'
            ? `<div class="small text-muted mt-1">Counted <strong>${App.Production.formatQty(e.countedQty)}</strong>`
              + ` · book had <strong>${App.Production.formatQty(e.computedBalance)}</strong>`
              + ` · variance <strong>${e.variance > 0 ? '+' : ''}${App.Production.formatQty(e.variance)}</strong></div>`
            : '';
          return `<tr${sup ? ' class="table-light"' : ''}>
          <td class="${mute}">${escapeHtml(e.date || '-')}</td>
          <td><span class="badge ${sup ? 'bg-secondary' : (this.POOL_LEDGER_BADGES[e.type] || 'bg-secondary')}">${escapeHtml(e.type)}</span>${
            sup ? '<div class="small text-muted mt-1"><i class="bi bi-lock-fill me-1"></i>inside a later count</div>' : ''}</td>
          <td><strong class="${sup ? 'text-muted' : 'text-dark'}">${escapeHtml(e.ref || '-')}</strong></td>
          <td><small class="text-muted">${escapeHtml(e.remarks || '-')}</small>${variance}</td>
          <td class="text-center fw-bold ${sup ? 'text-muted' : 'text-success'}">${e.inQty ? App.Production.formatQty(e.inQty) : '-'}</td>
          <td class="text-center fw-bold ${sup ? 'text-muted' : 'text-danger'}">${e.outQty ? App.Production.formatQty(e.outQty) : '-'}</td>
          <td class="text-center fw-bold ${mute}">${App.Production.formatQty(e.balance)}</td>
          <td class="text-center">${this.poolLedgerDeleteButton(e)}</td>
        </tr>`;
        }).join('')
        : '<tr><td colspan="8" class="text-center text-muted p-4">No transaction history found for this bucket.</td></tr>';
    }

    // Say plainly why some rows are greyed, rather than leaving the operator
    // to infer it from a badge colour. Rows render newest-first, so the
    // absorbed history sits below the count that absorbed it.
    const note = document.getElementById('poolLedgerNote');
    if (note) {
      const absorbed = entries.filter(e => e.superseded === true).length;
      note.innerHTML = absorbed
        ? `<i class="bi bi-info-circle me-1"></i><strong>${absorbed}</strong> greyed movement${absorbed === 1 ? '' : 's'}`
          + ` below the Recount ${absorbed === 1 ? 'was' : 'were'} absorbed by it -- already inside the counted figure, so`
          + ` ${absorbed === 1 ? 'it does' : 'they do'} not move the balance again. They stay listed so this bucket's`
          + ` balance can be traced from its first movement to its last.`
        : '';
      note.classList.toggle('d-none', !absorbed);
    }
  },

  // Only a manual line carries an entryId -- opening stock, a correction or
  // a recount. A lot, a dispatch, a write-off or a bill is deleted where it
  // was entered, so its row has nothing here.
  poolLedgerDeleteButton(e) {
    if (e.entryId === null || e.entryId === undefined) return '';
    return `<button type="button" class="btn btn-sm btn-outline-danger" title="Delete this manual entry"
      aria-label="Delete this manual entry" onclick="App.Stock.deletePoolLedgerEntry(${Number(e.entryId)})"><i class="bi bi-trash"></i></button>`;
  },

  deletePoolLedgerEntry(entryId) {
    const args = this._poolLedgerArgs || [];
    return this.confirmDeletePoolEntry(entryId, () => this.loadPoolLedger(...args));
  },

  // The one delete flow for a manual pool entry, wherever it is listed: ask
  // the server what deleting it leaves the bucket at, say so, and delete
  // only on a yes. The entry's own quantity is the wrong number to quote --
  // removing a recount hands the bucket back to the count before it, and
  // removing an older count, already inside a newer one, moves nothing.
  async confirmDeletePoolEntry(entryId, afterDelete) {
    let entry;
    try {
      const res = await Api.call('previewDeleteWarehousePoolOpening', entryId);
      if (!res?.success) throw new Error(res?.message || 'Could not look up this entry.');
      entry = res.data;
    } catch (err) {
      App.Utils.showToast(err.message || 'Could not look up this entry.', true);
      return;
    }

    App.Utils.confirmAction(this.poolEntryDeleteMessage(entry), async () => {
      try {
        // Both expected values, so the server refuses an entry that changed
        // after the preview was read.
        const res = await Api.mutate('deleteWarehousePoolOpening', entry.rowIdx, entry.outputItemName, entry.qty);
        App.Utils.showToast(res?.message, !res?.success);
        if (!res?.success) return;
        await this.loadWarehousePoolData();
        // The breakdown dialog the ledger was opened from draws once, on
        // open; repaint it as the combination delete does, or it keeps the
        // old figure.
        const processId = App.State.warehousePoolModalProcessId;
        const process = (App.State.globalProcesses || []).find(p => p.processId === processId);
        if (process) this.renderWarehousePoolProcessModalBody(process);
        if (afterDelete) await afterDelete();
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to delete this entry.', true);
      }
    });
  },

  poolEntryDeleteMessage(entry) {
    const qty = q => App.Production.formatQty(q);
    let bucket = entry.bucketName || entry.outputItemName;
    if (entry.bucketColor) bucket += ` [${entry.bucketColor}]`;
    if (entry.bucketProductTag) bucket += ` (Tag: ${entry.bucketProductTag})`;

    const what = entry.type === 'Recount'
      ? `the Recount that counted ${qty(entry.countedQty)}`
      : `this ${entry.type} entry of ${entry.qty > 0 ? '+' : ''}${qty(entry.qty)}`;
    const lines = [`Delete ${what}, dated ${entry.date}?`];
    lines.push(Math.abs(entry.qtyAfter - entry.currentQty) < 0.0001
      ? `${bucket} stays at ${qty(entry.currentQty)}.`
      : `${bucket} will go from ${qty(entry.currentQty)} to ${qty(entry.qtyAfter)}.`);
    if (entry.type === 'Recount') {
      lines.push('A count cannot be put back with its original date: entered again, it is dated now.');
    }
    lines.push('The deletion is recorded in the adjustment history.');
    return lines.join('\n\n');
  },

  setDeadSortMode(mode) {
    if (mode !== 'default' && mode !== 'last' && mode !== 'first') return;
    App.State.stockDeadSortMode = mode;
    localStorage.setItem('stockDeadSortMode', mode);
    App.State.stockCurrentPage = 1;
    this.renderTable();
  },

  // Stable sort (ties keep their relative order) so dead-stock
  // repositioning never disturbs the underlying latest-first ordering
  // within the dead / non-dead groups themselves.
  applyDeadSort(list) {
    const mode = App.State.stockDeadSortMode;
    if (mode === 'last') return [...list].sort((a, b) => (a.deadStock ? 1 : 0) - (b.deadStock ? 1 : 0));
    if (mode === 'first') return [...list].sort((a, b) => (b.deadStock ? 1 : 0) - (a.deadStock ? 1 : 0));
    return list;
  },

  renderTable() {
    const tbody = document.getElementById('stockTableBody');
    if (!tbody) return;

    const emptyState = document.getElementById('stockEmptyState');
    if (!App.State.filteredStock.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="text-center text-muted p-4">No stock records found.</td></tr>';
      if (emptyState) emptyState.style.display = 'block';
      App.Utils.renderPagination('stockPagination', 0, 1, App.State.stockRowsPerPage, 'stock-page', 'Items');
      this.updateBulkButtons();
      return;
    }
    if (emptyState) emptyState.style.display = 'none';

    const { filteredStock, stockCurrentPage: cur, stockRowsPerPage: rpp } = App.State;
    const displayStock = this.applyDeadSort(filteredStock);
    const start = (cur - 1) * rpp;
    const pageItems = displayStock.slice(start, start + rpp);

    const selectAllChk = document.getElementById('selectAllStock');
    if (selectAllChk) {
      selectAllChk.checked = pageItems.length > 0 &&
        pageItems.every(item => App.Selection.isSelected(App.State.selectedStock, this.stockKey(item)));
    }

    tbody.innerHTML = pageItems.map(item => this._stockRowHtml(item)).join('');

    App.Utils.renderPagination('stockPagination', filteredStock.length, cur, rpp, 'stock-page', 'Items');
    this.updateBulkButtons();
  },

  // One <tr> of the main Stock table -- pulled out of renderTable() so
  // _patchStockRow can rebuild a single row in place (see editStockCell)
  // without touching any sibling row, which a full renderTable() would.
  _stockRowHtml(item) {
    const statusBadge = item.isLowStock
      ? '<span class="badge bg-danger px-2 py-1 shadow-sm">Low Stock</span>'
      : '<span class="badge bg-success px-2 py-1 shadow-sm">Well Stocked</span>';

    const rowClass = item.isLowStock ? 'low-stock-row' : '';
    const key = this.stockKey(item);
    const checked = App.Selection.isSelected(App.State.selectedStock, key) ? 'checked' : '';
    const encName = encodeURIComponent(item.name);
    const encSize = encodeURIComponent(item.size || '');
    const deadChecked = item.deadStock ? 'checked' : '';
    const deadRowStyle = item.deadStock ? 'opacity: 0.6;' : '';

    return `
  <tr class="${rowClass}" style="${deadRowStyle}">
    <td class="text-center"><input type="checkbox" class="form-check-input stock-select-chk" data-key="${escapeHtml(key)}" ${checked} onchange="App.Stock.onRowSelectChange()"></td>
    <td><strong class="text-dark">${escapeHtml(item.name)}</strong></td>
    <td><span class="badge bg-secondary">${escapeHtml(item.size || 'GENERAL')}</span></td>
    <td class="text-center fw-bold">${item.initialStock}</td>
    <td class="text-center fw-bold ${item.isLowStock ? 'text-danger' : 'text-success'}">
      <span class="stock-current-display" data-qty="${item.currentStock}" style="cursor:text;border-bottom:1px dashed #999;" title="Click to edit"
            data-enc-name="${encName}" data-enc-size="${encSize}"
            onclick="App.Stock.editStockCell(this, this.dataset.encName, this.dataset.encSize)">${item.currentStock}</span>
    </td>
    <td class="text-center">
      <input type="number"
             class="form-control form-control-sm mx-auto text-center threshold-input"
             data-name="${escapeHtml(item.name)}"
             data-size="${escapeHtml(item.size)}"
             value="${item.threshold}"
             min="0"
             step="any"
             onchange="App.Stock.saveThreshold(this)"
             style="width: 80px; font-weight: bold; border-color: #ced4da;">
    </td>
    <td class="text-center">${statusBadge}</td>
    <td class="text-center">
      <div class="form-check d-flex justify-content-center mb-0">
        <input type="checkbox" class="form-check-input dead-stock-chk" ${deadChecked}
               data-enc-name="${encName}" data-enc-size="${encSize}"
               onchange="App.Stock.toggleDeadStock(this)"
               title="${item.deadStock ? 'Unmark as dead stock' : 'Mark as dead stock'}">
      </div>
    </td>
    <td class="text-center">
      <button type="button" class="btn btn-outline-warning btn-sm" title="Correct stock manually"
              data-name="${escapeHtml(item.name)}" data-size="${escapeHtml(item.size || '')}"
              onclick="App.Stock.openAdjustModal(this.dataset.name, this.dataset.size, ${item.currentStock})">
        <i class="bi bi-pencil-square"></i>
      </button>
    </td>
  </tr>`;
  },

  // Rebuilds a single row in place (by the same stockKey() its checkbox is
  // tagged with) instead of the whole table -- used after an inline Stock
  // edit settles. A full renderTable() there used to nuke every other
  // row's DOM wholesale, including any input another row's own inline edit
  // had open, silently discarding whatever the operator was mid-typing in
  // it. Returns false (caller should fall back to renderTable()) if the
  // row isn't part of the currently rendered page -- e.g. sorting/paging
  // shifted underneath the edit.
  _patchStockRow(name, size) {
    const tbody = document.getElementById('stockTableBody');
    if (!tbody) return false;
    const item = App.State.filteredStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
    if (!item) return false;
    const key = this.stockKey(item);
    const existingRow = Array.from(tbody.querySelectorAll('input.stock-select-chk'))
      .find(chk => chk.dataset.key === key)?.closest('tr');
    if (!existingRow) return false;
    existingRow.outerHTML = this._stockRowHtml(item);
    return true;
  },

  // Click-to-edit Current Stock cell. Saves by SETTING Current Stock to
  // the typed value (adjustStockManually -- same overwrite semantics as
  // the "Correct stock manually" modal), using a fixed reason since
  // there's no separate field for one in this inline flow.
  editStockCell(spanEl, encName, encSize) {
    const td = spanEl.closest('td');
    if (!td) return;
    const oldQty = parseFloat(spanEl.dataset.qty) || 0;
    const originalHtml = td.innerHTML;
    const revert = () => { td.innerHTML = originalHtml; };

    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'form-control form-control-sm text-center d-inline-block';
    input.style.width = '100px';
    input.step = 'any';
    input.value = oldQty;
    td.innerHTML = '';
    td.appendChild(input);
    input.focus();
    input.select();

    const name = decodeURIComponent(encName || '');
    const size = decodeURIComponent(encSize || '');

    // Patches both state arrays and re-renders -- Current Stock drives
    // isLowStock, which in turn drives this row's color/badge and the
    // whole Alerts panel, so a full renderTable()/renderAlerts() is
    // simpler and safer than hand-patching every derived bit of UI.
    const applyLocally = (qty) => {
      const item = App.State.globalStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
      if (item) { item.currentStock = qty; item.isLowStock = qty < item.threshold; }
      const filteredItem = App.State.filteredStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
      if (filteredItem) { filteredItem.currentStock = qty; filteredItem.isLowStock = qty < filteredItem.threshold; }
      this.renderAlerts();
      // Patch just this row -- a full renderTable() here used to blow away
      // every other row's DOM, including any <input> a second, still-open
      // inline edit had going (e.g. blurring row A by clicking into row
      // B's cell), silently discarding whatever the operator was mid-
      // typing there. Falls back to a full render if this row isn't on
      // the currently displayed page (sorting/paging moved under it).
      if (!this._patchStockRow(name, size)) this.renderTable();
    };

    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;

      const newQty = parseFloat(input.value);
      if (isNaN(newQty)) {
        App.Utils.showToast('Current Stock must be a valid number.', true);
        revert();
        return;
      }
      if (newQty === oldQty) {
        revert();
        return;
      }

      try {
        const res = await Api.mutate('adjustStockManually', name, size, newQty, 'Inline edit via Stock table');
        if (!res?.success) {
          App.Utils.showToast(res?.message || 'Failed to update stock.', true);
          // A typed figure the server already holds (our on-screen oldQty
          // was stale) is no longer turned away: it is recorded as a count
          // like any other. Kept for a failure that still carries the
          // server's figure.
          const serverQty = res?.data?.oldCurrentStock;
          if (typeof serverQty === 'number' && !isNaN(serverQty) && serverQty !== oldQty) {
            applyLocally(serverQty);
          } else {
            revert();
          }
          return;
        }

        applyLocally(newQty);
        App.Utils.showToast(res?.message || 'Stock updated.');
      } catch (err) {
        App.Utils.showToast(err.message || 'Failed to update stock.', true);
        revert();
      }
    };

    input.addEventListener('blur', finish);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        settled = true;
        revert();
      }
    });
  },

  // Builds a stable string key for a stock row (Item Name + Size).
  stockKey(item) {
    return `${item.name}|${item.size || ''}`;
  },

  toggleSelectAll(masterChk) {
    App.Selection.toggleAll(App.State.selectedStock, 'stock-select-chk', masterChk);
    this.updateBulkButtons();
  },

  // Selects (or, if every currently-filtered/searched item is already
  // selected, deselects) every item matching the active search -- not
  // just the ones visible on the current page.
  selectAllFiltered() {
    const keys = App.State.filteredStock.map(item => this.stockKey(item));
    const allSelected = keys.length > 0 &&
      keys.every(key => App.Selection.isSelected(App.State.selectedStock, key));
    App.State.selectedStock = allSelected ? [] : keys;
    this.renderTable();
  },

  onRowSelectChange() {
    App.Selection.syncFromRows(App.State.selectedStock, 'stock-select-chk', 'selectAllStock');
    this.updateBulkButtons();
  },

  updateBulkButtons() {
    const count = App.State.selectedStock.length;
    App.Selection.updateButton('btnBulkPrintStock', count, '<i class="bi bi-printer"></i> Print Selected');
    App.Selection.updateButton('btnBulkDownloadPdfStock', count, '<i class="bi bi-file-earmark-pdf"></i> Download PDFs');
  },

  bulkPrint() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    const selected = App.State.selectedStock;
    if (selected.length === 0) return;

    const items = App.State.globalStock.filter(item => App.Selection.isSelected(selected, this.stockKey(item)));
    if (items.length === 0) return;

    const term = App.State.stockSearchTerm;
    this.printStockPivot(items, [], {
      subtitle: 'Selected Item & Stock Register',
      reportType: term
        ? `Selected Stock Items — Search: "${term}"`
        : 'Selected Stock Items (Current Stock by Size)',
      docType: 'STK',
      nameHint: term,
      emptyMessage: 'No stock items selected.'
    });
  },

  // "Download PDFs" for the stock register. One pivot report rather than one
  // file per row, so this downloads a single PDF.
  async bulkDownloadPDF() {
    const selected = App.State.selectedStock;
    if (selected.length === 0) return;

    const items = App.State.globalStock.filter(item => App.Selection.isSelected(selected, this.stockKey(item)));
    if (items.length === 0) return;

    const term = App.State.stockSearchTerm;
    await this.printStockPivot(items, [], {
      subtitle: 'Selected Item & Stock Register',
      reportType: term
        ? `Selected Stock Items — Search: "${term}"`
        : 'Selected Stock Items (Current Stock by Size)',
      docType: 'STK',
      nameHint: term,
      emptyMessage: 'No stock items selected.',
      asPdf: true
    });
  },
  changePage(page) {
    App.State.stockCurrentPage = App.Utils.clampPage(page, App.State.filteredStock.length, App.State.stockRowsPerPage);
    this.renderTable();
  },

  renderAlerts() {
    const alertSection = document.getElementById('lowStockAlertSection');
    if (!alertSection) return;

    const lowStockItems = App.State.globalStock.filter(item => item.isLowStock);

    if (lowStockItems.length > 0) {
      alertSection.innerHTML = `
  <div class="card border-danger shadow-sm mb-3">
    <div class="card-header bg-danger text-white py-2 fw-bold d-flex justify-content-between align-items-center">
      <span><i class="bi bi-exclamation-triangle-fill me-2"></i>Low Stock Warnings (${lowStockItems.length} Items)</span>
      <span class="badge bg-white text-danger font-monospace">${lowStockItems.length}</span>
    </div>
    <div class="card-body py-2 px-3 bg-white">
      <div class="row g-2" style="max-height: 180px; overflow-y: auto;">
        ${lowStockItems.map(item => `
          <div class="col-md-4 col-sm-6 low-stock-tile">
            <div class="p-2 border rounded bg-light d-flex justify-content-between align-items-center shadow-xs">
              <div style="min-width: 0;">
                <strong class="text-dark text-truncate d-block" style="font-size: 13px;" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</strong>
                <div class="text-muted" style="font-size: 11px;">Size: ${escapeHtml(item.size || 'GENERAL')}</div>
              </div>
              <div class="text-end ps-2 flex-shrink-0">
                <span class="badge bg-danger fs-6">${item.currentStock}</span>
                <div class="text-muted" style="font-size: 10px;">Min: ${item.threshold}</div>
              </div>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  </div>`;
    } else {
      alertSection.innerHTML = `
  <div class="alert alert-success border-0 shadow-sm d-flex align-items-center mb-0 py-3" role="alert">
    <i class="bi bi-check-circle-fill fs-4 text-success me-3"></i>
    <div>
      <h6 class="alert-heading mb-0 fw-bold">All items are well stocked!</h6>
      <p class="mb-0" style="font-size: 12px; opacity: 0.9;">No inventory items have fallen below their minimum threshold levels.</p>
    </div>
  </div>`;
    }
  },

  // Re-derives filteredStock from the CURRENT globalStock and the active
  // search term, without touching pagination or re-rendering.
  //
  // Split out of filterData so a background refresh of globalStock can keep
  // this tab's view pointing at the objects that were just loaded --
  // App.Production.refreshPoolAvailability reloads Stock to paint the
  // Production Lot form's availability hints, and used to assign
  // `filteredStock = [...stock]` directly, silently discarding whatever
  // search the operator had typed on the Stock tab.
  recomputeFiltered() {
    const cleanTerm = String(App.State.stockSearchTerm || '').trim().toLowerCase();
    App.State.filteredStock = cleanTerm
      ? App.State.globalStock.filter(item => App.Utils.matchesKeywords(`${item.name} ${item.size}`, cleanTerm))
      : [...App.State.globalStock];
  },

  filterData(term) {
    App.State.stockSearchTerm = String(term || '').trim();
    this.recomputeFiltered();
    App.State.stockCurrentPage = 1;
    this.renderTable();
  },

  async toggleDeadStock(chk) {
    const encName = chk.getAttribute('data-enc-name');
    const encSize = chk.getAttribute('data-enc-size');
    const name = decodeURIComponent(encName || '');
    const size = decodeURIComponent(encSize || '');
    const isDeadStock = chk.checked;

    chk.disabled = true;
    try {
      const res = await Api.mutate('updateDeadStock', name, size, isDeadStock);
      if (!res?.success) {
        App.Utils.showToast(res?.message || 'Failed to update dead stock status.', true);
        chk.checked = !isDeadStock;
        chk.disabled = false;
        return;
      }

      const item = App.State.globalStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
      if (item) item.deadStock = isDeadStock;
      const filteredItem = App.State.filteredStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
      if (filteredItem) filteredItem.deadStock = isDeadStock;

      const tr = chk.closest('tr');
      if (tr) tr.style.opacity = isDeadStock ? '0.6' : '';
      chk.title = isDeadStock ? 'Unmark as dead stock' : 'Mark as dead stock';
      App.Utils.showToast(isDeadStock ? `${name} marked as dead stock.` : `${name} removed from dead stock.`);
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to update dead stock status.', true);
      chk.checked = !isDeadStock;
    } finally {
      chk.disabled = false;
    }
  },

  openDeadStockDialog() {
    const deadItems = (App.State.globalStock || []).filter(i => i.deadStock);
    const tbody = document.getElementById('deadStockModalBody');
    if (tbody) {
      if (deadItems.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted p-4">No items are currently marked as dead stock.</td></tr>';
      } else {
        tbody.innerHTML = deadItems.map(item => {
          const encName = encodeURIComponent(item.name);
          const encSize = encodeURIComponent(item.size || '');
          return `<tr>
            <td><strong>${escapeHtml(item.name)}</strong></td>
            <td><span class="badge bg-secondary">${escapeHtml(item.size || 'GENERAL')}</span></td>
            <td class="text-center fw-bold">${item.currentStock}</td>
            <td class="text-center">
              <button type="button" class="btn btn-sm btn-outline-danger" data-enc-name="${encName}" data-enc-size="${encSize}"
                      onclick="App.Stock.unmarkDeadStockFromDialog(this.dataset.encName, this.dataset.encSize, this)"
                      title="Remove from dead stock">
                <i class="bi bi-x-circle me-1"></i>Remove
              </button>
            </td>
          </tr>`;
        }).join('');
      }
    }
    safeModalShow('deadStockModal');
  },

  async unmarkDeadStockFromDialog(encName, encSize, btn) {
    const name = decodeURIComponent(encName || '');
    const size = decodeURIComponent(encSize || '');
    if (btn) btn.disabled = true;
    try {
      const res = await Api.mutate('updateDeadStock', name, size, false);
      if (!res?.success) {
        App.Utils.showToast(res?.message || 'Failed to update dead stock status.', true);
        if (btn) btn.disabled = false;
        return;
      }
      const item = App.State.globalStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
      if (item) item.deadStock = false;
      const filteredItem = App.State.filteredStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
      if (filteredItem) filteredItem.deadStock = false;

      document.querySelectorAll('.dead-stock-chk').forEach(chk => {
        if (chk.getAttribute('data-enc-name') === encName && chk.getAttribute('data-enc-size') === encSize) {
          chk.checked = false;
          const tr = chk.closest('tr');
          if (tr) tr.style.opacity = '';
        }
      });

      App.Utils.showToast(`${name} removed from dead stock.`);
      this.openDeadStockDialog();
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to update dead stock status.', true);
      if (btn) btn.disabled = false;
    }
  },

  async saveThreshold(inputEl) {
    if (!inputEl) return;
    const name = inputEl.getAttribute('data-name');
    const size = inputEl.getAttribute('data-size');
    const thresholdVal = Number.parseFloat(inputEl.value);

    if (Number.isNaN(thresholdVal) || 0 > thresholdVal) {
      App.Utils.showToast('Threshold must be a non-negative number.', true);
      return;
    }

    try {
      inputEl.disabled = true;
      const res = await Api.mutate('updateThreshold', name, size, thresholdVal);
      if (res?.success) {
        App.Utils.showToast('Threshold updated successfully.');
        // Patch locally instead of a full loadData() reload -- which used
        // to wipe out every other row's DOM, including any inline Current
        // Stock/Threshold edit another row had open at the same time (see
        // _patchStockRow / editStockCell for the same fix there).
        const item = App.State.globalStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
        if (item) { item.threshold = thresholdVal; item.isLowStock = item.currentStock < thresholdVal; }
        const filteredItem = App.State.filteredStock.find(i => App.Utils.sameText(i.name, name) && App.Utils.sameText(i.size || '', size));
        if (filteredItem) { filteredItem.threshold = thresholdVal; filteredItem.isLowStock = filteredItem.currentStock < thresholdVal; }
        this.renderAlerts();
        if (!this._patchStockRow(name, size)) this.renderTable();
      } else {
        App.Utils.showToast(res?.message || 'Failed to update threshold.', true);
        inputEl.disabled = false;
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Error updating threshold.', true);
      inputEl.disabled = false;
    }
  },

  openImportModal() {
    const form = document.getElementById('stockImportForm');
    if (form) form.reset();
    safeModalShow('importStockModal');
  },

  openAdjustModal(name, size, currentStock) {
    const form = document.getElementById('adjustStockForm');
    if (form) form.reset();

    document.getElementById('adjustStockName').value = name;
    document.getElementById('adjustStockSize').value = size;
    document.getElementById('adjustStockItemLabel').value = `${name} (${size || 'GENERAL'})`;
    document.getElementById('adjustStockOldValue').value = currentStock;
    document.getElementById('adjustStockNewValue').value = currentStock;

    safeModalShow('adjustStockModal');
  },

  async handleAdjustSubmit(e) {
    e.preventDefault();

    const name = document.getElementById('adjustStockName').value;
    const size = document.getElementById('adjustStockSize').value;
    const newValue = parseFloat(document.getElementById('adjustStockNewValue').value);
    const reason = document.getElementById('adjustStockReason').value.trim();

    if (isNaN(newValue)) {
      App.Utils.showToast('Corrected stock must be a valid number.', true);
      return;
    }
    if (!reason) {
      App.Utils.showToast('Please provide a reason for this adjustment.', true);
      return;
    }

    const submitBtn = document.getElementById('adjustStockSubmitBtn');
    try {
      if (submitBtn) { submitBtn.disabled = true; submitBtn.innerText = 'Saving...'; }
      const res = await Api.mutate('adjustStockManually', name, size, newValue, reason);
      App.Utils.showToast(res?.message || 'Stock adjusted.', !res?.success);
      if (res?.success) {
        safeModalHide('adjustStockModal');
        await this.loadData();
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to adjust stock.', true);
    } finally {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = 'Save Correction'; }
    }
  },

  // What an import sheet's rows say: the figures that can be stored, and
  // every other row with the reason it can't, so that none is passed over in
  // silence. The headings are the first row that isn't blank; `firstRow` is
  // the sheet's own number of rows[0].
  readImportRows(rows, firstRow = 1) {
    const text = v => String(v ?? '').trim();
    const heading = rows.findIndex(row => (row || []).some(cell => text(cell)));
    if (heading === -1 || rows.length < heading + 2) {
      throw new Error('File does not contain enough data (missing header or content rows).');
    }
    const titles = Array.from(rows[heading], text);
    const headers = titles.map(h => h.toLowerCase());

    const nameIdx = headers.findIndex(h => h.includes('item name') || h === 'item' || h === 'name' || h === 'item_name');
    if (nameIdx === -1) {
      throw new Error('Could not find column for "Item Name" in headers.');
    }
    // Without it every row used to count for a size called GENERAL, an item
    // of its own beside the real one.
    const sizeIdx = headers.includes('size') ? headers.indexOf('size') : headers.findIndex(h => h.includes('size'));
    if (sizeIdx === -1) {
      throw new Error('Could not find column for "Size" in headers. Add one, and leave it empty for items without a size.');
    }

    // "Minimum Stock" is no count of what there is, and a sheet with both an
    // opening and a closing figure has to say which one is meant.
    const aCount = i => i !== nameIdx && i !== sizeIdx &&
      !/\b(min|minimum|max|maximum|low|reorder|re-order|threshold|alert|safety)\b/.test(headers[i]);
    const named = test => headers.map((h, i) => i).filter(i => aCount(i) && test(headers[i]));
    const found = [
      h => h === 'quantity' || h === 'qty',
      h => h.includes('quantity') || h.includes('qty'),
      h => h.includes('initial') || h.includes('stock')
    ].map(named).find(cols => cols.length > 0) || [];
    if (found.length === 0) {
      throw new Error('Could not find column for "Quantity" or "Qty" or "Initial Stock" in headers.');
    }
    if (found.length > 1) {
      throw new Error(`More than one column could be the quantity: ${found.map(i => `"${titles[i]}"`).join(', ')}. ` +
        'Name the right one "Quantity".');
    }
    const qtyIdx = found[0];

    const left = [];
    const byItem = new Map();
    for (let i = heading + 1; rows.length > i; i++) {
      const row = rows[i] || [];
      const name = text(row[nameIdx]);
      const figure = text(row[qtyIdx]);
      if (!name && !figure) continue;

      const at = firstRow + i;
      if (!name) {
        left.push({ row: at, why: `no item name (quantity ${figure})` });
        continue;
      }
      const size = this._importSize(name, text(row[sizeIdx]));
      const label = size ? `${name} [${size}]` : name;
      if (!figure) {
        left.push({ row: at, why: `${label} has no quantity` });
        continue;
      }
      const qty = Number(/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d+)?$/.test(figure) ? figure.replaceAll(',', '') : figure);
      if (!Number.isFinite(qty) || qty < 0) {
        left.push({ row: at, why: `${label}: "${figure}" is not a quantity` });
        continue;
      }

      const key = `${name}|${size}`.toLowerCase();
      if (byItem.has(key)) {
        left.push({ row: byItem.get(key).at, why: `${label} is in row ${at} again, and that figure counts` });
      }
      byItem.set(key, { at, item: { name, size, initialStock: qty } });
    }
    left.sort((a, b) => a.row - b.row);
    return { items: Array.from(byItem.values(), r => r.item), left };
  },

  // GENERAL is what this page and its printed list show for "no size", so a
  // sheet made from them says it too. It is a size only where one is on file.
  _importSize(name, size) {
    if (size.toLowerCase() !== 'general') return size;
    const onFile = (App.State.globalStock || []).some(r =>
      App.Utils.sameText(r.name, name) && App.Utils.sameText(r.size || '', size));
    return onFile ? size : '';
  },

  async _sendImport(items, leftOut) {
    const submitBtn = document.getElementById('stockImportSubmitBtn');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerText = 'Uploading to Server...';
    }
    try {
      const res = await Api.mutate('importStockData', items);
      if (!res?.success) {
        App.Utils.showToast(res?.message || 'Failed to import stock.', true);
        return;
      }
      safeModalHide('importStockModal');
      App.Utils.showToast((res.message || 'Stock imported successfully.') +
        (leftOut ? ` Rows left out: ${leftOut}.` : ''), false);
      await this.loadData();
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to import stock.', true);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerText = 'Start Import';
      }
    }
  },

  handleImport(e) {
    e.preventDefault();

    const fileInput = document.getElementById('stockFileInput');
    if (!fileInput || !fileInput.files.length) {
      App.Utils.showToast('Please select a CSV or Excel file to upload.', true);
      return;
    }

    const file = fileInput.files[0];
    const submitBtn = document.getElementById('stockImportSubmitBtn');

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerText = 'Parsing File...';
    }

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        if (typeof XLSX === 'undefined') {
          // Self-hosted -- see the note in dashboard.js ensureChartLib().
          // Deliberately NOT in the service worker's precache: at 880 KB it
          // is by far the largest asset, and it is only reachable from the
          // Excel import flow, which has to talk to the server anyway. If
          // the server is reachable so is this file; the fetch handler
          // caches it after first use.
          await loadScript('/static/erp/vendor/xlsx-0.18.5.full.min.js');
        }

        const data = new Uint8Array(event.target.result);
        const workbook = XLSX.read(data, { type: 'array' });

        if (!workbook.SheetNames.length) {
          throw new Error('Workbook contains no sheets.');
        }

        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];

        const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1 });
        const firstRow = XLSX.utils.decode_range(worksheet['!ref'] || 'A1').s.r + 1;
        const { items, left } = this.readImportRows(rows, firstRow);
        const why = left.slice(0, 10).map(l => `Row ${l.row}: ${l.why}`)
          .concat(left.length > 10 ? [`and ${left.length - 10} more`] : []).join('\n');

        if (items.length === 0) {
          throw new Error(`No row can be read.${why ? `\n${why}` : ''}`);
        }
        if (left.length === 0) {
          await this._sendImport(items, 0);
          return;
        }
        App.Utils.confirmAction(
          `${left.length} of ${items.length + left.length} rows will be left out:\n\n${why}\n\n` +
          `Import the other ${items.length}?`,
          () => this._sendImport(items, left.length)
        );
      } catch (err) {
        App.Utils.showToast('Failed to parse and import file: ' + err.message, true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerText = 'Start Import';
        }
      }
    };

    reader.onerror = () => {
      App.Utils.showToast('Failed to read file.', true);
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerText = 'Start Import';
      }
    };

    reader.readAsArrayBuffer(file);
  },

  // ── Print ─────────────────────────────────────────────────────────

  // ── Low Stock Report preview/customization ──────────────────────────
  // "Print Low Stock Report" no longer prints immediately -- it opens
  // lowStockPreviewModal pre-selected to every currently isLowStock
  // item/size (the old one-click behavior), but lets the user tick/untick
  // any row before committing: pull in every size of an item even when
  // only one size is low (context), or drop an item/section they don't
  // want on this particular printout. Selection state is keyed the same
  // way as bulkPrint's (stockKey = name|size) but kept separate from
  // App.State.selectedStock -- the two selections (main table's bulk-print
  // checkboxes vs. this modal's) are independent and shouldn't stomp on
  // each other.
  async openLowStockPreview() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }
    // Entry point is also the Dashboard's shortcut button, which never
    // visits the Stock tab (globalStock is otherwise loaded lazily on
    // tab-switch) -- load it here if this is the first time.
    if (!App.State.globalStock) {
      await this.loadData();
    }
    await App.StockGroup.ensureLoaded();
    this._populateLowStockPreviewGroupOptions();

    App.State.selectedLowStockPreview = (App.State.globalStock || [])
      .filter(item => item.isLowStock)
      .map(item => this.stockKey(item));
    App.State.lowStockPreviewSearch = '';
    App.State.lowStockPreviewFilter = 'all';
    const searchInput = document.getElementById('lowStockPreviewSearch');
    if (searchInput) searchInput.value = '';
    const filterSelect = document.getElementById('lowStockPreviewFilter');
    if (filterSelect) filterSelect.value = 'all';

    this.renderLowStockPreviewChecklist();
    this.renderLowStockPreviewTable();
    safeModalShow('lowStockPreviewModal');
  },

  // Fills the "Show" filter's "Stock Groups" optgroup with one option per
  // saved App.StockGroup group (value "group:<id>") so printing group-wise
  // is just: pick the group here, Select All, Print.
  _populateLowStockPreviewGroupOptions() {
    const optgroup = document.getElementById('lowStockPreviewGroupOptions');
    if (!optgroup) return;
    const groups = App.StockGroup.groups || [];
    optgroup.innerHTML = groups.length
      ? groups.map(g => `<option value="group:${g.id}">Group: ${escapeHtml(g.name)} (${g.items.length})</option>`).join('')
      : '<option value="" disabled>No stock groups yet -- create one from "Stock Groups"</option>';
  },

  filterLowStockPreview(term) {
    App.State.lowStockPreviewSearch = term || '';
    this.renderLowStockPreviewChecklist();
  },

  // "Show: All / Low Stock Only / Selected Only / Unselected Only" -- narrows
  // the checklist so Select All/None below only have to act on a manageable
  // subset instead of the entire item list, e.g. filter to "Low Stock Only"
  // then Select All to bulk-grab just those, or "Unselected Only" to sweep up
  // whatever's still missing without re-scanning everything already checked.
  setLowStockPreviewFilter(mode) {
    App.State.lowStockPreviewFilter = mode || 'all';
    this.renderLowStockPreviewChecklist();
  },

  // Every stock row matching the current search term + Show filter --
  // shared by the checklist renderer and Select All/None so both agree on
  // what's "currently visible". mode "group:<id>" narrows to one
  // App.StockGroup group's saved membership -- picking a group here then
  // Select All is what "print group-wise" actually means in this UI.
  _visibleLowStockPreviewItems() {
    const term = App.State.lowStockPreviewSearch || '';
    const mode = App.State.lowStockPreviewFilter || 'all';
    const selected = App.State.selectedLowStockPreview || [];

    let groupKeys = null;
    if (mode.startsWith('group:')) {
      const groupId = Number(mode.slice('group:'.length));
      const group = (App.StockGroup.groups || []).find(g => g.id === groupId);
      groupKeys = new Set((group ? group.items : []).map(it => this.stockKey(it)));
    }

    return (App.State.globalStock || []).filter(item => {
      if (term && !App.Utils.matchesKeywords(`${item.name} ${item.size || ''}`, term)) return false;
      if (mode === 'low' && !item.isLowStock) return false;
      if (groupKeys && !groupKeys.has(this.stockKey(item))) return false;
      const isSelected = App.Selection.isSelected(selected, this.stockKey(item));
      if (mode === 'selected' && !isSelected) return false;
      if (mode === 'unselected' && isSelected) return false;
      return true;
    });
  },

  // Selects/deselects only what the current search + Show filter has
  // narrowed the checklist down to -- not the entire item list -- so
  // filtering first is what makes bulk selection actually fast.
  selectAllLowStockPreview() {
    const selected = App.State.selectedLowStockPreview;
    this._visibleLowStockPreviewItems().forEach(item => App.Selection.toggle(selected, this.stockKey(item), true));
    this.renderLowStockPreviewChecklist();
    this.renderLowStockPreviewTable();
  },

  selectNoneLowStockPreview() {
    const selected = App.State.selectedLowStockPreview;
    this._visibleLowStockPreviewItems().forEach(item => App.Selection.toggle(selected, this.stockKey(item), false));
    this.renderLowStockPreviewChecklist();
    this.renderLowStockPreviewTable();
  },

  // Unlike Select All/None above, Reset ignores the current search/Show
  // filter on purpose -- it's a full reset back to the report's original
  // default (every currently low-stock item/size), not a filtered bulk
  // action.
  resetLowStockPreviewToDefault() {
    App.State.selectedLowStockPreview = (App.State.globalStock || [])
      .filter(item => item.isLowStock)
      .map(item => this.stockKey(item));
    // Also reset the "Show" filter -- otherwise a stale filter (e.g. a
    // group filter, or "Selected Only") can hide most of the just-reset
    // selection, making Reset look like it didn't work.
    App.State.lowStockPreviewFilter = 'all';
    const filterSelect = document.getElementById('lowStockPreviewFilter');
    if (filterSelect) filterSelect.value = 'all';
    this.renderLowStockPreviewChecklist();
    this.renderLowStockPreviewTable();
  },

  toggleLowStockPreviewRow(encKey, checked) {
    App.Selection.toggle(App.State.selectedLowStockPreview, decodeURIComponent(encKey), checked);
    this.renderLowStockPreviewChecklist();
    this.renderLowStockPreviewTable();
  },

  // Only touches sizes of this item currently visible under the active
  // search/Show filter -- e.g. with "Show: Low Stock Only" narrowing a
  // multi-size item down to just its low sizes, the group checkbox grabs
  // only what's actually shown, not the sizes the filter is hiding.
  toggleLowStockPreviewGroup(encName, checked) {
    const name = decodeURIComponent(encName);
    const selected = App.State.selectedLowStockPreview;
    this._visibleLowStockPreviewItems().filter(item => item.name === name).forEach(item => {
      App.Selection.toggle(selected, this.stockKey(item), checked);
    });
    this.renderLowStockPreviewChecklist();
    this.renderLowStockPreviewTable();
  },

  // Left panel: every item matching the current search/Show filter,
  // grouped by name, one checkbox per size plus a group checkbox
  // (checked/indeterminate/unchecked) to grab a whole item's visible
  // sizes at once.
  renderLowStockPreviewChecklist() {
    const container = document.getElementById('lowStockPreviewChecklist');
    if (!container) return;

    const selected = App.State.selectedLowStockPreview || [];

    const byName = new Map();
    this._visibleLowStockPreviewItems().forEach(item => {
      if (!byName.has(item.name)) byName.set(item.name, []);
      byName.get(item.name).push(item);
    });

    const names = [...byName.keys()].sort((a, b) => a.localeCompare(b));

    if (!names.length) {
      container.innerHTML = '<p class="text-muted text-center p-4 mb-0">No items match the current search/filter.</p>';
      return;
    }

    container.innerHTML = names.map(name => {
      const rows = byName.get(name).sort((a, b) => (a.size || '').localeCompare(b.size || ''));
      const encName = encodeURIComponent(name);
      const checkedCount = rows.filter(r => App.Selection.isSelected(selected, this.stockKey(r))).length;
      const allChecked = checkedCount === rows.length;
      const someChecked = checkedCount > 0 && !allChecked;

      return `
        <div class="lsp-item-card">
          <label class="lsp-item-card-header">
            <input type="checkbox" class="form-check-input flex-shrink-0 lsp-group-chk" ${allChecked ? 'checked' : ''} ${someChecked ? 'data-indeterminate="1"' : ''}
                   data-enc-name="${encName}" onchange="App.Stock.toggleLowStockPreviewGroup(this.dataset.encName, this.checked)">
            <strong class="small flex-grow-1">${escapeHtml(name)}</strong>
            <span class="badge bg-secondary">${checkedCount}/${rows.length}</span>
          </label>
          <div class="p-2 pt-1">
            ${rows.map(r => {
              const key = this.stockKey(r);
              const encKey = encodeURIComponent(key);
              const checked = App.Selection.isSelected(selected, key);
              return `
                <label class="lsp-size-row small">
                  <input type="checkbox" class="form-check-input" ${checked ? 'checked' : ''}
                         data-enc-key="${encKey}" onchange="App.Stock.toggleLowStockPreviewRow(this.dataset.encKey, this.checked)">
                  <span class="flex-grow-1">${escapeHtml(r.size || 'GENERAL')}</span>
                  <span class="lsp-size-stock">${r.currentStock}${r.isLowStock ? ' <span class="text-danger fw-bold">(LOW)</span>' : ''}</span>
                </label>`;
            }).join('')}
          </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.lsp-group-chk[data-indeterminate="1"]').forEach(chk => { chk.indeterminate = true; });
  },

  // Right panel: the exact pivot table that will print, built from
  // whatever's currently selected -- same builder printStockPivot itself
  // uses, so what's previewed here is what prints.
  renderLowStockPreviewTable() {
    const selected = App.State.selectedLowStockPreview || [];
    const items = (App.State.globalStock || []).filter(item => App.Selection.isSelected(selected, this.stockKey(item)));

    const { headerHtml, bodyHtml } = this._buildStockPivotPreviewMarkup(items, [], 'No items selected -- pick at least one item/size on the left.');

    const headerRow = document.getElementById('lowStockPreviewHeaderRow');
    if (headerRow) headerRow.innerHTML = headerHtml;
    const bodyEl = document.getElementById('lowStockPreviewBody');
    if (bodyEl) bodyEl.innerHTML = bodyHtml;

    const countEl = document.getElementById('lowStockPreviewCount');
    if (countEl) countEl.textContent = `${items.length} row${items.length === 1 ? '' : 's'} selected`;
  },

  // asPdf true -> the modal's "Download PDF" button: the report is rendered
  // server-side and downloaded as a file. false -> "Print Report", the print
  // dialog. Both produce the same document from the same populated container.
  async confirmLowStockPrint(asPdf) {
    const selected = App.State.selectedLowStockPreview || [];
    const items = (App.State.globalStock || []).filter(item => App.Selection.isSelected(selected, this.stockKey(item)));
    if (items.length === 0) {
      App.Utils.showToast('Select at least one item/size before printing.', true);
      return;
    }

    // When the "Show" filter is pinned to a Stock Group, label the
    // printout with that group's name -- this is what "print group-wise"
    // means in this UI: filter to a saved group, Select All, Print.
    const mode = App.State.lowStockPreviewFilter || 'all';
    let subtitle = 'Low Stock Alerts & Inventory Status Report';
    let reportType = 'Inventory Alert (Low Stock)';
    let docType = 'LOW';
    let nameHint = '';
    if (mode.startsWith('group:')) {
      const groupId = Number(mode.slice('group:'.length));
      const group = (App.StockGroup.groups || []).find(g => g.id === groupId);
      if (group) {
        subtitle = `Stock Group Report -- ${group.name}`;
        reportType = `Stock Group: ${group.name}`;
        nameHint = group.name;
      }
    }

    await this.printStockPivot(items, [], {
      subtitle,
      reportType,
      docType,
      nameHint,
      emptyMessage: 'No stock records found.',
      asPdf: !!asPdf
    });

    safeModalHide('lowStockPreviewModal');
  },

  // Prints every item currently on the Stock sheet (regardless of any
  // active search/filter on the table) as a pivot: one row per item
  // name, one column per size, cell = current stock for that size. Also
  // pulls in every Warehouse Pool bucket (WIP inventory not yet on the
  // Stock sheet) as its own "(Warehouse Pool)" row -- getWarehousePoolData
  // is a real, already-shipped RPC (warehouse_service.py), so this stays
  // fully correct even before the Warehouse Pool sub-tab itself is built.
  async printFullStockList() {
    if (typeof App.Print === 'undefined') {
      App.Utils.notPortedYet('Printing');
      return;
    }

    let poolItems = App.State.globalWarehousePool || [];
    try {
      const poolRes = await Api.call('getWarehousePoolData');
      if (poolRes?.success) {
        poolItems = Array.isArray(poolRes.data) ? poolRes.data : [];
        App.State.globalWarehousePool = poolItems;
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to load Warehouse Pool data; printing stock items only.', true);
    }

    this.printStockPivot(App.State.globalStock, poolItems, {
      subtitle: 'Complete Item & Stock Register',
      reportType: 'Full Inventory List (Current Stock by Size)',
      docType: 'STK',
      emptyMessage: 'No stock records found.'
    });
  },

  // Pure pivot computation shared by printStockPivot (via
  // _buildStockPivotPrintMarkup) and renderLowStockPreviewTable (via
  // _buildStockPivotPreviewMarkup) -- one row per item name, one column
  // per size, cell = current stock for that size. Kept as data only (no
  // HTML) since the print output and the in-app live preview need very
  // different markup: the print container is a fixed white physical page
  // (hardcoded dark-on-white inline colors, fine there), but the preview
  // renders inside the app's own themeable modal -- reusing the print
  // markup there put dark inline text on a dark theme background with no
  // inline fallback background, making the Item Name column unreadable.
  // Both now delegate to PrintTemplates, which MApp loads too -- the pivot
  // is a document, and a document printed from a phone must not be a
  // different document from the one printed from a desk. The size lookup
  // is passed in because it is desktop's own helper; the shared file knows
  // nothing about App.
  _computeStockPivot(items, poolItems) {
    return PrintTemplates.computeStockPivot(items, poolItems, {
      sizeFromOutputItemName: n => App.Utils.getSizeFromOutputItemName(n)
    });
  },

  _buildStockPivotPrintMarkup(items, poolItems, emptyMessage) {
    return PrintTemplates.stockPivotMarkup(items, poolItems, emptyMessage, {
      sizeFromOutputItemName: n => App.Utils.getSizeFromOutputItemName(n)
    });
  },

  // Print/PDF markup: hardcoded dark-on-white inline styles, matching
  // every other print template in print.html (self-contained on purpose --
  // window.print() must not inherit the app's own theme CSS, which would put
  // dark-mode text on this deliberately-white page).

  // Live-preview markup: no inline colors at all -- plain <th>/<td> that
  // inherit the app's own (already dark-mode-aware) .table styling, same
  // as every other table in the app. Low stock is called out with
  // .text-danger (themed) instead of the print version's inline grey
  // cell background, which would have the same dark-mode contrast problem.
  _buildStockPivotPreviewMarkup(items, poolItems, emptyMessage) {
    const { sizes, names, byName } = this._computeStockPivot(items, poolItems);

    const headerHtml = `
      <th scope="col">Item Name</th>
      ${sizes.map(s => `<th scope="col" class="text-center">${escapeHtml(s)}</th>`).join('')}
    `;

    let bodyHtml;
    if (!names.length) {
      bodyHtml = `<tr><td colspan="${sizes.length + 1}" class="text-center text-muted p-4">${escapeHtml(emptyMessage)}</td></tr>`;
    } else {
      bodyHtml = names.map(name => {
        const sizeMap = byName.get(name);
        const cells = sizes.map(size => {
          const entry = sizeMap.get(size);
          if (!entry) return `<td class="text-center text-muted">-</td>`;
          return `<td class="text-center${entry.isLowStock ? ' text-danger fw-bold' : ''}">${entry.currentStock}</td>`;
        }).join('');
        return `<tr><td><strong>${escapeHtml(name)}</strong></td>${cells}</tr>`;
      }).join('');
    }

    return { headerHtml, bodyHtml };
  },

  // Populates and prints #print-low-stock-container as a pivot. Shared
  // by printFullStockList, confirmLowStockPrint, and bulkPrint -- all
  // guard on App.Print before reaching here.
  printStockPivot(items, poolItems, {
    subtitle = 'Inventory Status Report',
    reportType = 'Stock Report',
    emptyMessage = 'No stock records found.',
    docType = 'STK',
    nameHint = '',
    asPdf = false
  } = {}) {
    const { headerHtml, bodyHtml } = this._buildStockPivotPrintMarkup(items, poolItems, emptyMessage);

    const headerRow = document.getElementById('print-low-stock-header-row');
    if (headerRow) headerRow.innerHTML = headerHtml;

    const subtitleEl = document.getElementById('print-low-stock-subtitle');
    if (subtitleEl) subtitleEl.innerText = subtitle;

    const titleEl = document.getElementById('print-low-stock-report-type');
    if (titleEl) titleEl.innerText = reportType;

    const dateEl = document.getElementById('print-low-stock-date');
    if (dateEl) dateEl.innerText = new Date().toLocaleDateString('en-GB');

    const bodyEl = document.getElementById('print-low-stock-body');
    if (bodyEl) bodyEl.innerHTML = bodyHtml;

    // These reports have no number of their own -- the date IS the identity,
    // so unlike a PO it belongs in the name. nameHint carries the stock group
    // or search term when one narrowed the report.
    const filenameBase = App.Print.docName({ type: docType, party: nameHint, date: true });
    if (asPdf) {
      // Downloads the markup that was just populated above -- the same
      // document window.print() would print, rendered server-side so it
      // arrives as a named file instead of a print dialog.
      return App.Print.downloadContainer('print-low-stock-container', filenameBase);
    }
    // The title is also the suggested "Save as PDF" filename.
    //
    // 'auto' orientation because this is the one document whose width is
    // unbounded: the pivot grows a column per size, so a warehouse with a
    // dozen sizes needs the long edge of the page more than it needs
    // smaller type. App.Print decides from the actual column count.
    App.Print.trigger('print-low-stock-container', filenameBase, { landscape: 'auto' });
  }
};

// ==========================================
// STOCK GROUPS -- named collections of item/size rows, so the Low Stock
// Report can be printed group-wise (App.Stock's "Show" filter offers
// every group as an option, see openLowStockPreview/_visibleLowStockPreviewItems)
// instead of the user re-picking the same set of items every time.
// ==========================================
App.StockGroup = {
  groups: [], // [{id, name, remarks, items: [{name, size}]}]
  _loaded: false,

  async ensureLoaded() {
    if (this._loaded) return;
    await this.loadData();
  },

  async loadData() {
    try {
      const res = await Api.call('getStockGroupsData');
      if (!res?.success) {
        App.Utils.showToast(res?.message || 'Failed to load stock groups.', true);
        return;
      }
      this.groups = Array.isArray(res.data) ? res.data : [];
      this._loaded = true;
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to load stock groups.', true);
    }
  },

  async openManageModal() {
    await this.loadData();
    this.renderGroupsTable();
    this.cancelEdit();
    safeModalShow('stockGroupModal');
  },

  renderGroupsTable() {
    const tbody = document.getElementById('stockGroupTableBody');
    if (!tbody) return;

    if (!this.groups.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted p-4">No stock groups yet. Create one above.</td></tr>';
      return;
    }

    tbody.innerHTML = this.groups.map(g => `
      <tr>
        <td><strong>${escapeHtml(g.name)}</strong></td>
        <td class="text-muted small">${escapeHtml(g.remarks || '')}</td>
        <td class="text-center"><span class="badge bg-secondary">${g.items.length}</span></td>
        <td class="text-center">
          <button type="button" class="btn btn-sm btn-outline-primary me-1" onclick="App.StockGroup.openItemsDialog(${g.id})" title="Manage Items">
            <i class="bi bi-ui-checks"></i>
          </button>
          <button type="button" class="btn btn-sm btn-outline-secondary me-1" onclick="App.StockGroup.editGroup(${g.id})" title="Rename">
            <i class="bi bi-pencil"></i>
          </button>
          <button type="button" class="btn btn-sm btn-outline-danger" onclick="App.StockGroup.deleteGroup(${g.id})" title="Delete">
            <i class="bi bi-trash"></i>
          </button>
        </td>
      </tr>
    `).join('');
  },

  editGroup(id) {
    const g = this.groups.find(x => x.id === id);
    if (!g) return;
    document.getElementById('originalStockGroupId').value = g.id;
    document.getElementById('formStockGroupName').value = g.name;
    document.getElementById('formStockGroupRemarks').value = g.remarks || '';
    document.getElementById('stockGroupFormTitle').textContent = `Rename "${g.name}"`;
    document.getElementById('stockGroupCancelEditBtn').classList.remove('d-none');
  },

  cancelEdit() {
    const form = document.getElementById('stockGroupForm');
    if (form) form.reset();
    document.getElementById('originalStockGroupId').value = '';
    document.getElementById('stockGroupFormTitle').textContent = 'Add Stock Group';
    document.getElementById('stockGroupCancelEditBtn').classList.add('d-none');
  },

  async handleFormSubmit(e) {
    e.preventDefault();

    const id = document.getElementById('originalStockGroupId').value;
    const name = document.getElementById('formStockGroupName').value.trim();
    const remarks = document.getElementById('formStockGroupRemarks').value.trim();
    if (!name) {
      App.Utils.showToast('Group name is required.', true);
      return;
    }

    const submitBtn = document.getElementById('stockGroupSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await Api.mutate('saveStockGroup', { id: id ? Number(id) : null, name, remarks });
      if (res?.success) {
        App.Utils.showToast(res.message || 'Stock group saved.');
        this.cancelEdit();
        await this.loadData();
        this.renderGroupsTable();
      } else {
        App.Utils.showToast(res?.message || 'Failed to save stock group.', true);
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to save stock group.', true);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  },

  async deleteGroup(id) {
    const g = this.groups.find(x => x.id === id);
    if (!g) return;
    if (!confirm(`Delete stock group "${g.name}"? This cannot be undone.`)) return;

    try {
      const res = await Api.mutate('deleteStockGroup', id);
      if (res?.success) {
        App.Utils.showToast(res.message || 'Stock group deleted.');
        await this.loadData();
        this.renderGroupsTable();
      } else {
        App.Utils.showToast(res?.message || 'Failed to delete stock group.', true);
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to delete stock group.', true);
    }
  },

  // ── "Manage Items" bulk-select dialog ────────────────────────────────
  // Same search + Show-filter + checkbox-grouped-by-item-name UX as the
  // Low Stock Report preview's item picker (App.Stock.renderLowStockPreviewChecklist),
  // but backed by the full stock list and saved as group membership
  // instead of a print selection.
  _itemsDialogGroupId: null,
  _itemsDialogSelected: [],
  _itemsDialogSearch: '',
  _itemsDialogFilter: 'all',

  async openItemsDialog(id) {
    const g = this.groups.find(x => x.id === id);
    if (!g) return;

    if (!App.State.globalStock) {
      await App.Stock.loadData();
    }

    this._itemsDialogGroupId = id;
    this._itemsDialogSelected = g.items.map(it => App.Stock.stockKey(it));
    this._itemsDialogSearch = '';
    this._itemsDialogFilter = 'all';

    document.getElementById('stockGroupItemsModalTitle').textContent = `Manage Items — ${g.name}`;
    const searchInput = document.getElementById('stockGroupItemsSearch');
    if (searchInput) searchInput.value = '';
    const filterSelect = document.getElementById('stockGroupItemsFilter');
    if (filterSelect) filterSelect.value = 'all';

    this.renderItemsChecklist();
    safeModalShow('stockGroupItemsModal');
  },

  filterItemsDialog(term) {
    this._itemsDialogSearch = term || '';
    this.renderItemsChecklist();
  },

  setItemsDialogFilter(mode) {
    this._itemsDialogFilter = mode || 'all';
    this.renderItemsChecklist();
  },

  _visibleItemsDialogItems() {
    const term = this._itemsDialogSearch || '';
    const mode = this._itemsDialogFilter || 'all';
    const selected = this._itemsDialogSelected;

    return (App.State.globalStock || []).filter(item => {
      if (term && !App.Utils.matchesKeywords(`${item.name} ${item.size || ''}`, term)) return false;
      const isSelected = App.Selection.isSelected(selected, App.Stock.stockKey(item));
      if (mode === 'selected' && !isSelected) return false;
      if (mode === 'unselected' && isSelected) return false;
      return true;
    });
  },

  selectAllItemsDialog() {
    this._visibleItemsDialogItems().forEach(item => App.Selection.toggle(this._itemsDialogSelected, App.Stock.stockKey(item), true));
    this.renderItemsChecklist();
  },

  selectNoneItemsDialog() {
    this._visibleItemsDialogItems().forEach(item => App.Selection.toggle(this._itemsDialogSelected, App.Stock.stockKey(item), false));
    this.renderItemsChecklist();
  },

  toggleItemsDialogRow(encKey, checked) {
    App.Selection.toggle(this._itemsDialogSelected, decodeURIComponent(encKey), checked);
    this.renderItemsChecklist();
  },

  toggleItemsDialogGroup(encName, checked) {
    const name = decodeURIComponent(encName);
    this._visibleItemsDialogItems().filter(item => item.name === name).forEach(item => {
      App.Selection.toggle(this._itemsDialogSelected, App.Stock.stockKey(item), checked);
    });
    this.renderItemsChecklist();
  },

  renderItemsChecklist() {
    const container = document.getElementById('stockGroupItemsChecklist');
    if (!container) return;

    const selected = this._itemsDialogSelected;
    const countEl = document.getElementById('stockGroupItemsCount');
    if (countEl) countEl.textContent = `${selected.length} item/size row(s) selected`;

    const byName = new Map();
    this._visibleItemsDialogItems().forEach(item => {
      if (!byName.has(item.name)) byName.set(item.name, []);
      byName.get(item.name).push(item);
    });

    const names = [...byName.keys()].sort((a, b) => a.localeCompare(b));

    if (!names.length) {
      container.innerHTML = '<p class="text-muted text-center p-4 mb-0">No items match the current search/filter.</p>';
      return;
    }

    container.innerHTML = names.map(name => {
      const rows = byName.get(name).sort((a, b) => (a.size || '').localeCompare(b.size || ''));
      const encName = encodeURIComponent(name);
      const checkedCount = rows.filter(r => App.Selection.isSelected(selected, App.Stock.stockKey(r))).length;
      const allChecked = checkedCount === rows.length;
      const someChecked = checkedCount > 0 && !allChecked;

      return `
        <div class="lsp-item-card">
          <label class="lsp-item-card-header">
            <input type="checkbox" class="form-check-input flex-shrink-0 lsp-group-chk" ${allChecked ? 'checked' : ''} ${someChecked ? 'data-indeterminate="1"' : ''}
                   data-enc-name="${encName}" onchange="App.StockGroup.toggleItemsDialogGroup(this.dataset.encName, this.checked)">
            <strong class="small flex-grow-1">${escapeHtml(name)}</strong>
            <span class="badge bg-secondary">${checkedCount}/${rows.length}</span>
          </label>
          <div class="p-2 pt-1">
            ${rows.map(r => {
              const key = App.Stock.stockKey(r);
              const encKey = encodeURIComponent(key);
              const checked = App.Selection.isSelected(selected, key);
              return `
                <label class="lsp-size-row small">
                  <input type="checkbox" class="form-check-input" ${checked ? 'checked' : ''}
                         data-enc-key="${encKey}" onchange="App.StockGroup.toggleItemsDialogRow(this.dataset.encKey, this.checked)">
                  <span class="flex-grow-1">${escapeHtml(r.size || 'GENERAL')}</span>
                  <span class="lsp-size-stock">${r.currentStock}${r.isLowStock ? ' <span class="text-danger fw-bold">(LOW)</span>' : ''}</span>
                </label>`;
            }).join('')}
          </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.lsp-group-chk[data-indeterminate="1"]').forEach(chk => { chk.indeterminate = true; });
  },

  async saveItemsDialog() {
    const groupId = this._itemsDialogGroupId;
    if (!groupId) return;

    const items = this._itemsDialogSelected.map(key => {
      // stockKey() joins as `${name}|${size}` -- split on the LAST '|' so an
      // item name that itself contains a pipe doesn't get sliced mid-name.
      const idx = key.lastIndexOf('|');
      return { name: key.slice(0, idx), size: key.slice(idx + 1) };
    });

    const btn = document.getElementById('stockGroupItemsSaveBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await Api.mutate('setStockGroupItems', { groupId, items });
      if (res?.success) {
        App.Utils.showToast(res.message || 'Group items saved.');
        await this.loadData();
        this.renderGroupsTable();
        safeModalHide('stockGroupItemsModal');
      } else {
        App.Utils.showToast(res?.message || 'Failed to save group items.', true);
      }
    } catch (err) {
      App.Utils.showToast(err.message || 'Failed to save group items.', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
};
