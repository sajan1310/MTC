'use strict';
// materials-list.js -- App.MaterialsList, Production > Materials List.
//
// Pick a date and a contractor; the list adds up everything that
// contractor's lots on that day need -- one line per distinct Stock item and
// one per distinct Warehouse Pool item -- to print, save as a PDF or share
// with the store (asked 2026-12-12). The server builds it from each lot's
// live Production Sheet (materials_list_service.getMaterialsList); this
// screen asks for it and lays it out. Nothing here moves stock.

App.MaterialsList = {
  _data: null,
  _seq: 0,

  async open() {
    const dateInput = document.getElementById('materialsListDate');
    if (dateInput && !dateInput.value) dateInput.value = todayIso();
    if (App.Contractor && typeof App.Contractor.ensureLoaded === 'function') {
      try {
        await App.Contractor.ensureLoaded();
      } catch {
        // The lots' own contractors still fill the list below.
      }
    }
    this._fillContractors();
    this._paint();
    safeModalShow('materialsListModal');
  },

  // Every contractor in Contractors, and anyone a loaded lot is assigned to
  // who is not there (a lot can be given a name typed on the spot), once
  // each whatever the case. The one picked last stays picked.
  _contractorNames() {
    const byKey = new Map();
    const add = name => {
      const text = String(name || '').trim();
      if (text && !byKey.has(text.toLowerCase())) byKey.set(text.toLowerCase(), text);
    };
    (App.State.globalContractors || []).forEach(c => add(c.contractorName));
    (App.State.globalProduction || []).forEach(p => add(p.assignedTo));
    return [...byKey.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  },

  _fillContractors() {
    const selectEl = document.getElementById('materialsListContractor');
    if (!selectEl) return;
    const picked = selectEl.value;
    const $ = window.jQuery;
    const select2 = !!($ && $.fn && $.fn.select2);
    if (select2 && $(selectEl).data('select2')) $(selectEl).select2('destroy');
    const nameCase = n => (App.Utils.formatNameCase ? App.Utils.formatNameCase(n) : n);
    selectEl.innerHTML = '<option value=""></option>' + this._contractorNames()
      .map(n => `<option value="${escapeHtml(n)}">${escapeHtml(nameCase(n))}</option>`).join('');
    if (picked && [...selectEl.options].some(o => o.value === picked)) selectEl.value = picked;
    if (!select2) return;
    const $parent = $(selectEl).closest('.modal');
    $(selectEl).select2({
      placeholder: 'Select a contractor...',
      width: '100%',
      allowClear: true,
      matcher: App.Utils.select2Matcher,
      dropdownParent: $parent.length ? $parent : $(document.body)
    });
  },

  async generate(e) {
    if (e) e.preventDefault();
    const date = document.getElementById('materialsListDate')?.value || '';
    const contractor = String(document.getElementById('materialsListContractor')?.value || '').trim();
    if (!date || !contractor) {
      App.Utils.showToast('Pick both a Date and a Contractor.', true);
      return;
    }
    const seq = ++this._seq;
    const btn = document.getElementById('materialsListShowBtn');
    if (btn) btn.disabled = true;
    this._data = null;
    this._paint('Adding up the materials…');
    try {
      // Fresh: a lot edited a moment ago must be in the list.
      const res = await Api.callFresh('getMaterialsList', date, contractor);
      if (seq !== this._seq) return;
      if (!res || !res.success) {
        this._paint();
        App.Utils.showToast((res && res.message) || 'Could not make the materials list.', true);
        return;
      }
      this._data = res.data;
      this._paint();
    } catch (err) {
      if (seq !== this._seq) return;
      this._paint();
      App.Utils.showToast((err && err.message) || 'Could not make the materials list.', true);
    } finally {
      if (btn && seq === this._seq) btn.disabled = false;
    }
  },

  _hasLots() {
    return !!(this._data && (this._data.lots || []).length);
  },

  // The preview and the three buttons, from what is held.
  _paint(waiting) {
    const box = document.getElementById('materialsListPreview');
    const ready = this._hasLots();
    ['materialsListPrintBtn', 'materialsListDownloadBtn', 'materialsListShareBtn'].forEach(id => {
      const b = document.getElementById(id);
      if (b) b.disabled = !ready;
    });
    if (!box) return;
    if (waiting) {
      box.innerHTML = `<div class="text-center text-muted p-4">${escapeHtml(waiting)}</div>`;
    } else if (!this._data) {
      box.innerHTML = '<div class="text-center text-muted p-4">Pick a date and a contractor, then press Show List.</div>';
    } else if (!ready) {
      box.innerHTML = `<div class="text-center text-muted p-4">No production lots for ${escapeHtml(App.Utils.formatNameCase(this._data.contractor))} on ${escapeHtml(this._data.dateDisplay || this._data.date)}. Cancelled lots are left out.</div>`;
    } else {
      // The page itself, fitted: what this shows is what prints.
      box.innerHTML = `<div class="shadow-sm mx-auto" style="max-width:${App.Print.PAGE_WIDTH_PX}px;border:1px solid #dee2e6;">${this.buildHtml(this._data)}</div>`;
    }
  },

  // ── The page ───────────────────────────────────────────────────────
  // Built by PrintTemplates.materialsList, which the tablet prints with
  // too, so the store gets one document whichever device it came from. It
  // is fitted to one A4 page, as the Production Sheet is. Kept per list:
  // fitting lays the page out several times, and the preview, Print,
  // Download and Share all want the same page.
  buildHtml(d) {
    if (this._built && this._built.data === d) return this._built.html;
    const html = PrintTemplates.materialsList(d, {
      ...App.Print.templateDeps(),
      formatQty,
      logo: App.companyLogo || '',
      pageWidthPx: App.Print.PAGE_WIDTH_PX,
      pageHeightPx: App.Print.PAGE_HEIGHT_PX
    });
    this._built = { data: d, html };
    return html;
  },

  // ── Print, PDF, Share ──────────────────────────────────────────────
  _docName() {
    const d = this._data;
    return App.Print.docName({ type: 'MAT', party: d.contractor, date: d.date });
  },

  // cellsOwn: the page draws its own cells at the sizes it was fitted to
  // one page with, which the print rules' baseline cell styling would
  // otherwise repaint (App.Print.trigger).
  print() {
    if (!this._hasLots()) return;
    App.Print.triggerBulk([this._data], d => this.buildHtml(d), this._docName(), { cellsOwn: true });
  },

  // onePage: fitted to one page here, so the server shrinks it slightly
  // rather than let a last row spill onto a second (pdf_render_service).
  async downloadPdf() {
    if (!this._hasLots()) return;
    await App.Print.downloadOne(this.buildHtml(this._data), this._docName(),
      { buttonId: 'materialsListDownloadBtn', onePage: true });
  },

  async sharePdf() {
    if (!this._hasLots()) return;
    await App.Print.shareOne(this.buildHtml(this._data), this._docName(),
      { buttonId: 'materialsListShareBtn', onePage: true });
  }
};
