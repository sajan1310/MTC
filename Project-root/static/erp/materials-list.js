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
      box.innerHTML = `<div class="shadow-sm mx-auto" style="max-width:748px;border:1px solid #dee2e6;">${this.buildHtml(this._data)}</div>`;
    }
  },

  // ── The page ───────────────────────────────────────────────────────
  // Standard A4, the Work Order's look. Every text-bearing element sets its
  // own colour: the preview sits in the page's own DOM, and in the dark
  // theme it would otherwise inherit near-white text onto this white paper.

  _section(title, lines, columns, note) {
    const INK = '#1a1a1a';
    const BRAND = '#198754';
    const cell = 'padding:3px 6px;border:1px solid #ccc;color:' + INK + ';';
    const head = `${cell}background:#f1f3f5;font-weight:700;font-size:9.5px;text-transform:uppercase;letter-spacing:0.3px;-webkit-print-color-adjust:exact;print-color-adjust:exact;`;
    const shown = columns.filter(c => c.always || lines.some(l => String(l[c.key] || '').trim()));
    const heading = `<div style="background:${BRAND};color:#fff;padding:3px 8px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.3px;-webkit-print-color-adjust:exact;print-color-adjust:exact;">${escapeHtml(title)} <span style="font-weight:400;">(${lines.length})</span></div>`;
    if (!lines.length) {
      return `<div style="margin-bottom:10px;page-break-inside:avoid;">${heading}<div style="${cell}font-style:italic;color:#555;">None.</div></div>`;
    }
    const rows = lines.map((line, i) => `<tr style="page-break-inside:avoid;">
        <td style="${cell}text-align:right;width:28px;">${i + 1}</td>
        ${shown.map(c => `<td style="${cell}${c.width ? `width:${c.width};` : ''}${c.right ? 'text-align:right;white-space:nowrap;' : ''}${c.bold ? 'font-weight:700;' : ''}">${escapeHtml(c.value ? c.value(line) : line[c.key])}</td>`).join('')}
      </tr>`).join('');
    return `<div style="margin-bottom:10px;">
      ${heading}
      ${note ? `<div style="${cell}border-top:none;font-size:9.5px;color:#555;">${escapeHtml(note)}</div>` : ''}
      <table style="width:100%;border-collapse:collapse;font-size:10.5px;">
        <thead><tr><th style="${head}text-align:right;width:28px;">#</th>${shown.map(c => `<th style="${head}${c.right ? 'text-align:right;' : 'text-align:left;'}">${escapeHtml(c.label)}</th>`).join('')}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  },

  buildHtml(d) {
    const INK = '#1a1a1a';
    const BRAND = '#198754';
    const label = 'font-size:8px;color:#666;text-transform:uppercase;letter-spacing:0.4px;';
    const value = `font-size:11px;font-weight:700;color:${INK};`;
    const lots = d.lots || [];
    // Fixed widths, or in a table of two or three columns the figures drift
    // away from the names they belong to.
    const qty = { key: 'qty', label: 'Qty', right: true, bold: true, always: true, width: '72px', value: l => formatQty(l.qty) };
    const unit = { key: 'unit', label: 'Unit', width: '64px' };
    const item = { key: 'itemName', label: 'Item', always: true };
    const size = { key: 'size', label: 'Size' };
    const spec = { key: 'narration', label: 'Specification' };
    const color = { key: 'color', label: 'Colour' };

    const cell = `padding:2px 6px;border:1px solid #ddd;color:${INK};`;
    const lotRows = lots.map(l => `<tr>
        <td style="${cell}font-weight:700;">${escapeHtml(l.lotNumber)}</td>
        <td style="${cell}">${escapeHtml(l.outputItemName)}</td>
        <td style="${cell}">${escapeHtml(l.processName)}</td>
        <td style="${cell}text-align:right;">${escapeHtml(formatQty(l.qty))}</td>
        <td style="${cell}">${escapeHtml(l.status)}</td>
      </tr>`).join('');
    const lotHead = `${cell}background:#f8f9fa;font-size:9px;font-weight:700;text-transform:uppercase;-webkit-print-color-adjust:exact;print-color-adjust:exact;`;

    return `
<div style="background:#fff;color:${INK};font-family:'Segoe UI',Arial,sans-serif;font-size:11px;line-height:1.45;padding:10px 16px;margin:0;box-sizing:border-box;width:100%;border-top:4px solid ${BRAND};border-bottom:2px solid ${BRAND};-webkit-print-color-adjust:exact;print-color-adjust:exact;">
  <div style="text-align:center;padding:2px 0 4px 0;">
    ${App.Print.brandHeaderHtml(BRAND)}
    <div style="font-size:8px;color:#555;margin-top:2px;letter-spacing:0.2px;">
      6-B, SHIV SHAKTI ESTATE, VERKA CHOWK, DEHLON ROAD, BHAGWANPURA, 141114 LUDHIANA
    </div>
    <div style="font-size:9.5px;color:${BRAND};font-weight:700;margin-top:2px;letter-spacing:0.8px;text-transform:uppercase;">Materials List</div>
  </div>
  <div style="height:1.5px;background:${BRAND};margin:0 0 6px 0;-webkit-print-color-adjust:exact;print-color-adjust:exact;"></div>

  <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid #ccc;">
    <div><span style="${label}">Date</span><div style="${value}">${escapeHtml(d.dateDisplay || d.date)}</div></div>
    <div><span style="${label}">Contractor</span><div style="${value}">${escapeHtml(App.Utils.formatNameCase(d.contractor))}</div></div>
    <div><span style="${label}">Lots</span><div style="${value}">${lots.length}</div></div>
  </div>

  <table style="width:100%;border-collapse:collapse;font-size:9.5px;margin-bottom:10px;">
    <thead><tr>
      <th style="${lotHead}text-align:left;">Lot #</th><th style="${lotHead}text-align:left;">Output Item</th>
      <th style="${lotHead}text-align:left;">Process</th><th style="${lotHead}text-align:right;">Lot Qty</th>
      <th style="${lotHead}text-align:left;">Status</th>
    </tr></thead>
    <tbody>${lotRows}</tbody>
  </table>

  ${this._section('Stock Items', d.stock || [], [item, size, spec, qty, unit])}
  ${this._section('Warehouse Pool Items', d.pool || [], [item, size, color, spec, qty, unit])}
  ${(d.other || []).length ? this._section('Other Items', d.other, [item, size, spec, qty, unit],
    'On the Production Sheet, but neither in Items Master nor in the Warehouse Pool.') : ''}
</div>`;
  },

  // ── Print, PDF, Share ──────────────────────────────────────────────
  _docName() {
    const d = this._data;
    return App.Print.docName({ type: 'MAT', party: d.contractor, date: d.date });
  },

  print() {
    if (!this._hasLots()) return;
    App.Print.triggerBulk([this._data], d => this.buildHtml(d), this._docName());
  },

  async downloadPdf() {
    if (!this._hasLots()) return;
    await App.Print.downloadOne(this.buildHtml(this._data), this._docName(), { buttonId: 'materialsListDownloadBtn' });
  },

  async sharePdf() {
    if (!this._hasLots()) return;
    await App.Print.shareOne(this.buildHtml(this._data), this._docName(), { buttonId: 'materialsListShareBtn' });
  }
};
