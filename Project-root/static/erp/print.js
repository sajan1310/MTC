'use strict';
// print.js -- App.Print.
//
// Every print and PDF export in this app goes through one route: the
// browser's own print engine, via window.print(). There is no second
// renderer. That is what makes output consistent -- a document looks the
// same whether it is sent to a printer, saved as a PDF, or previewed --
// and it is what makes every PDF a real document: selectable text,
// searchable, copyable, readable by a screen reader.
//
// How a document gets printed
// ───────────────────────────────────────────────────────────────────────
// There are exactly two shapes, and every module uses one of them:
//
//   trigger(containerId, title)          one already-populated container
//   triggerBulk(records, build, title)   N records, one page each
//
// Both reveal exactly one container (`.active-print`), set document.title,
// call window.print(), and put everything back afterwards. Chrome and Edge
// use document.title as the default "Save as PDF" filename, which is why
// the title argument is the filename argument -- there is no separate
// download path that could name a file differently.
//
// What used to be here
// ───────────────────────────────────────────────────────────────────────
// A client-side raster exporter (html2pdf.js -> html2canvas + jsPDF) and a
// server-side vector renderer (POST /erp/render-pdf -> headless Chromium),
// with the raster path as the offline fallback. The raster path produced a
// flat JPEG: measured on a 15-line purchase order, 361 KB with ZERO
// extractable characters against 48 KB and 1,184 characters through a real
// print engine. Both are gone -- see docs/audit/PDF_GENERATION_REVIEW.md.
//
// The one capability that went with them is bulk export as separate named
// files (and its ZIP/folder delivery modes). window.print() produces one
// document per dialog, so a bulk export is one multi-page document with a
// page break between records. Every Print and Download PDF button in the app
// still exists and still sits where it did; what changed is what happens
// underneath, not what the user reaches for.

App.Print = {
  // The names print-templates.js asks for, spelled the way this shell
  // spells them. MApp has its own templateDeps() saying the same thing in
  // MApp.Util terms -- that one object is the entire shell-specific part
  // of a printed document.
  templateDeps() {
    return {
      escapeHtml,
      toNumber,
      formatCurrency,
      formatRate,
      formatNameCase: App.Utils.formatNameCase.bind(App.Utils),
      sameText: App.Utils.sameText.bind(App.Utils),
      brandColor: App.BRAND_COLOR,
      // The three per-record notes draw their own letterhead, which is a
      // logo when one is configured and the company name when it is not.
      brandHeaderHtml: b => App.Print.brandHeaderHtml(b)
    };
  },

  // ── Canonical A4 page geometry ───────────────────────────────
  // Must stay in step with the @page rule in styles.css AND its copy in
  // mobile_styles.css. PAGE_WIDTH_PX / PAGE_HEIGHT_PX are the printable box
  // in CSS pixels at 96dpi -- production.js measures its auto-fit Production
  // Sheet against them to decide whether the sheet fits one page.
  PAGE_MARGIN_MM: 6,
  get PAGE_WIDTH_PX() { return Math.floor((210 - 2 * this.PAGE_MARGIN_MM) * 96 / 25.4); },
  get PAGE_HEIGHT_PX() { return Math.floor((297 - 2 * this.PAGE_MARGIN_MM) * 96 / 25.4); },

  // Every print template carries class="print-container" (see
  // templates/erp/partials/print.html). Selecting on the class rather than
  // enumerating ids is deliberate: the id list used to be written out ten
  // times across print.js, styles.css and mobile_styles.css, and they had
  // drifted -- five containers were missing from the @media print block, so
  // its page-break and repeating-header rules silently never applied to them.
  // A twelfth print template now needs one class in the markup and no
  // changes here.
  CONTAINER_SELECTOR: '.print-container',

  containers() {
    return Array.from(document.querySelectorAll(this.CONTAINER_SELECTOR));
  },

  // Sweeps '.active-print' as well as '.print-container'. The former is a
  // class this module sets, so anything still carrying it is ours to clear
  // even when it lives in markup that predates '.print-container' -- a page
  // served from a stale template cache against a newer print.js would
  // otherwise match nothing here and leave the document stranded on screen,
  // covering the app, with no way back except a reload.
  hideAll() {
    const armed = new Set(this.containers());
    document.querySelectorAll('.active-print').forEach(el => armed.add(el));
    armed.forEach(el => {
      el.classList.remove('active-print');
      el.style.display = 'none';
    });
  },

  // Returns an inline logo <img> or the fallback brand-name div for use
  // in both static print templates (via injectLogo) and JS-built HTML strings.
  brandHeaderHtml(BRAND) {
    if (App.companyLogo) {
      return `<img src="${escapeHtml(App.companyLogo)}" style="max-height:60px;max-width:220px;object-fit:contain;display:block;margin:0 auto;-webkit-print-color-adjust:exact;print-color-adjust:exact;">`;
    }
    return `<div style="font-size:32px;font-weight:800;color:${BRAND};letter-spacing:2px;text-transform:uppercase;font-family:'Segoe UI',Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;">${PrintTemplates.companyName()}</div>`;
  },

  // Swaps .print-brand-text content with logo or fallback text in the
  // static print.html templates (single-record print path).
  injectLogo() {
    PrintTemplates.fillCompany();
    document.querySelectorAll('.print-brand-text').forEach(el => {
      if (App.companyLogo) {
        el.innerHTML = `<img src="${escapeHtml(App.companyLogo)}" style="max-height:60px;max-width:220px;object-fit:contain;-webkit-print-color-adjust:exact;print-color-adjust:exact;">`;
      } else {
        el.innerHTML = PrintTemplates.companyName();
      }
    });
  },

  // ── Page orientation ─────────────────────────────────────────
  //
  // styles.css declares `@page { size: a4 portrait }` for everything. The
  // Production Sheet is the one document with a user-facing Landscape
  // option, and orientation has to be a property of one print job rather
  // than global state -- otherwise printing a landscape sheet would leave
  // every subsequent purchase order sideways.
  //
  // A later @page rule wins, so this appends one and removes it in cleanup.
  // Deliberately not the CSS `page:` property with a named @page: named
  // pages are Chromium-only, and this has to behave the same everywhere,
  // which is the whole point of having one renderer.
  ORIENTATION_STYLE_ID: 'erp-print-orientation',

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

  // ── Filenames ────────────────────────────────────────────────
  //
  // Shared sanitizer for every module's document titles. Because the title
  // IS the suggested PDF filename, this is the only place filenames are
  // shaped.
  //
  // The 50-char cap and the 'Document' fallback both matter and must stay.
  // The pattern strips everything outside [a-zA-Z0-9_-], which means a name
  // written wholly in Gurmukhi or Devanagari -- ordinary for vendors and items
  // here -- sanitizes to the empty string, not to a short name. Without the
  // fallback that yields "Item_Ledger_".
  sanitizeFilename(text = '', allowSpaces = true) {
    const pattern = allowSpaces ? /[^a-zA-Z0-9\s_-]/g : /[^a-zA-Z0-9_-]/g;
    return (
      String(text)
        .replace(pattern, '')
        .trim()
        .replace(/\s+/g, '_')
        .slice(0, 50) || 'Document'
    );
  },

  // Last-resort guard applied to every title on its way to document.title.
  // Callers already sanitize the variable parts (vendor names, item names);
  // this only removes the characters Windows and macOS refuse in a filename,
  // so a title that reached here unsanitized cannot produce a save dialog
  // the user has to correct by hand. Spaces and dashes are kept -- they are
  // legal, and "Dispatch Plan - 2026-08-19" is a better filename than its
  // underscored form.
  titleToFilename(title) {
    return String(title == null ? '' : title)
      .replace(/[/\\:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'Document';
  },

  // ── Fitting a document to the page ───────────────────────────
  //
  // styles.css lets any cell wrap anywhere, so a table can no longer
  // overflow the page and get cut. What that alone cannot fix is
  // READABILITY: a 16-column stock pivot that fits only because every cell
  // wrapped to one character per line is technically on the page and
  // useless.
  //
  // So the widest row in the document picks a density tier, and the tier
  // trades type size for column room. Documents under the first threshold
  // get no class at all, so ordinary purchase orders and challans are
  // untouched.
  //
  // Column count, not measured width, is the input on purpose: this runs
  // before window.print(), when the container is laid out at SCREEN width,
  // and the page box is a different width entirely. Anything measured here
  // would be measuring the wrong box. Column count is the same in both.
  FIT_TIERS: [
    { maxColumns: 8, className: '' },
    { maxColumns: 12, className: 'print-fit-compact' },
    { maxColumns: 16, className: 'print-fit-dense' },
    { maxColumns: Infinity, className: 'print-fit-xdense' }
  ],

  // Beyond this many columns even the densest tier is cramped on A4
  // portrait, and rotating the page buys 40% more width than any font
  // change can. Callers opt in with `landscape: 'auto'`.
  AUTO_LANDSCAPE_COLUMNS: 12,

  fitClassNames() {
    return this.FIT_TIERS.map(t => t.className).filter(Boolean);
  },

  // The widest row anywhere in `root`, counting colSpan -- a header cell
  // spanning three columns commits the table to three columns of width.
  //
  // Rows inside a page marked data-fits-itself are not counted: that page
  // (the Materials List) picks its own type size by measuring itself on the
  // page, and a tier here would override it with smaller type -- a list
  // fitted at 13px printed at 10px because one colour matrix had nine
  // columns (2026-12-14: "the print out is very small to read").
  columnCount(root) {
    let widest = 0;
    root.querySelectorAll('tr').forEach(row => {
      if (row.closest('[data-fits-itself]')) return;
      let n = 0;
      for (const cell of row.cells || []) n += cell.colSpan || 1;
      if (n > widest) widest = n;
    });
    return widest;
  },

  // Applies the tier for `container`'s widest table and returns the column
  // count, so a caller can also decide on orientation.
  fitToPage(container) {
    if (!container) return 0;
    container.classList.remove(...this.fitClassNames());

    const columns = this.columnCount(container);
    const tier = this.FIT_TIERS.find(t => columns <= t.maxColumns);
    if (tier && tier.className) container.classList.add(tier.className);
    return columns;
  },

  // The tier a fragment of document HTML would print at.
  //
  // The download paths send HTML strings to the server, which has no DOM to
  // count columns with, so the counting happens here and the class name goes
  // in the payload. Parsed into a detached element: it is never inserted, so
  // nothing lays out and no styles apply -- only the table structure is read.
  fitDensityFor(html) {
    if (!html) return '';
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const columns = this.columnCount(holder);
    const tier = this.FIT_TIERS.find(t => columns <= t.maxColumns);
    return tier ? tier.className : '';
  },

  // ── Document names ───────────────────────────────────────────
  //
  // One convention, used by every Print title and every Download filename,
  // so the two always agree and a folder of exports sorts and searches
  // sensibly.
  //
  //     CODE_KEY_PARTY[_YYMMDD]
  //
  //     PO_1204_Mahadev          purchase order 1204, Mahadev Industries
  //     GRN_3391_Gupta           goods receipt
  //     DC_1041_Sharma           delivery challan
  //     ILG_RimBlack_260819      item ledger as at 19 Aug 2026
  //     STK_260819               stock report
  //
  // Three rules, and each earns its place:
  //
  //  1. **A short code first**, never a spelled-out phrase. Typing "DC_"
  //     finds every challan; "Delivery_Challan_" is 17 characters of prefix
  //     repeated on every file, which pushes the part that actually
  //     distinguishes them past the width of a file-manager column.
  //  2. **The document's own number next**, because that is what someone
  //     searches for when they are holding a paper copy.
  //  3. **A date ONLY where the date is the identity.** A purchase order is
  //     identified by its number, so stamping today's date on it is both
  //     noise and a small lie -- it is the day it was downloaded, not the
  //     day it was raised. Reports and ledgers have no number of their own,
  //     so for those the date is the whole identity.
  //
  // Every segment is capped, so a vendor named "Shri Balaji Cycle and
  // Rickshaw Parts Manufacturing Company Private Limited" cannot produce a
  // filename nobody can read.
  DOC_TYPES: {
    PO: 'Purchase Order',
    GRN: 'Goods Receipt',
    DC: 'Delivery Challan',
    ISS: 'Stock Issue Receipt',
    RET: 'Return Note',
    ILG: 'Item Ledger',
    VLG: 'Vendor Ledger',
    CLG: 'Client Ledger',
    KLG: 'Contractor Ledger',
    BOM: 'BOM Cost Sheet',
    PRC: 'Process Sheet',
    PRD: 'Production Sheet',
    WO: 'Work Order',
    MAT: 'Materials List',
    STK: 'Stock Report',
    WHP: 'Warehouse Pool Report',
    LOW: 'Low Stock Report'
  },

  DOC_KEY_MAX: 18,
  DOC_PARTY_MAX: 16,

  // A party name reduced to something recognisable: the first word, plus the
  // second only when both fit whole. "Mahadev industries" -> "Mahadev",
  // "Shri Balaji Cycle and Rickshaw Parts" -> "ShriBalaji".
  //
  // Never truncates mid-word to reach the cap. "Mahadevindustrie" reads like
  // a typo and is no more distinct than "Mahadev"; a name that is recognisably
  // one word beats a name that is 16 characters long.
  _docParty(text) {
    const raw = String(text || '').trim();
    const words = raw
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    if (!words.length) {
      // Names written wholly in Gurmukhi or Devanagari -- ordinary for
      // vendors and items here -- have no Latin characters at all. Dropping
      // the segment would make every such vendor's ledger share one filename,
      // so a short stable tag of the original keeps them distinct. Not
      // pretty, but a name nobody can tell apart is worse.
      return raw ? `x${this._docTag(raw)}` : '';
    }

    const first = words[0].slice(0, this.DOC_PARTY_MAX);
    if (words[1] && first.length + words[1].length <= this.DOC_PARTY_MAX) {
      return first + words[1];
    }
    return first;
  },

  // Four hex characters, stable for a given string. Only used to keep
  // otherwise-identical names apart.
  _docTag(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(16).slice(-4).padStart(4, '0');
  },

  // A date stamp for a filename. Accepts a Date, an ISO string, or the
  // dd/mm/yyyy the ledgers display; anything unparseable falls back to today
  // rather than emitting a wrong date.
  //
  // Two formats, and the choice is not cosmetic:
  //   'yymmdd'  sorts chronologically in a folder listing. Used by the
  //             reports, ledgers and ZIP archives, which have no number of
  //             their own and are found by date.
  //   'ddmmyy'  reads in the same order as the date on screen. Used where the
  //             filename already leads with something distinctive, so the
  //             date is being read rather than sorted on.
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

  // A document named after the thing it is about, in the operator's own
  // words: "20 inch Rider D-Gaddi Steel Rim S-Kid Type_210826".
  //
  // Deliberately NOT the CODE_KEY_PARTY scheme. That scheme suits documents
  // identified by a number somebody quotes back at you -- a PO number, a
  // challan number. A production sheet is recognised by what it makes, and
  // the operator already typed that name; abbreviating it into a code and a
  // model fragment would hide the one thing they search for.
  //
  // The label is kept whole and readable -- spaces intact, only the
  // characters Windows refuses replaced -- so it matches the Output Item
  // column on screen character for character.
  //
  // `key` is the record's own number -- a Production Sheet's lot -- and goes
  // last: "Rim_210826_LOT-PKG014-0003". Without it two lots of one item on
  // one day shared a name, and a stack of them came back as "Rim_210826.pdf"
  // and "Rim_210826_2.pdf" with nothing to say which lot was which (41 of
  // 908 lots, 2026-10-02). The label gives way to fit DOC_LABEL_NAME_MAX, so
  // the server's 120-character cap on a file name never cuts the number off.
  DOC_LABEL_NAME_MAX: 116,

  docNameFromLabel(label, date, fallback = 'Document', key = '') {
    const stamp = this._docDate(date, 'ddmmyy');
    const id = String(key || '').trim() ? this.titleToFilename(key).slice(0, 24) : '';
    const tail = `_${stamp}${id ? `_${id}` : ''}`;
    const name = this.titleToFilename(label);
    const head = name === 'Document' ? fallback : name;
    return `${head.slice(0, this.DOC_LABEL_NAME_MAX - tail.length).trim()}${tail}`;
  },

  // Builds a name from { type, key, party, date }. `date` is opt-in: pass
  // true for "today", a Date/string for a specific day, or omit it for
  // documents that carry their own number.
  //
  // Returns the stem WITHOUT ".pdf" -- it doubles as the print title, where
  // an extension would be wrong.
  docName({ type, key = '', party = '', date = null } = {}) {
    if (!this.DOC_TYPES[type]) {
      console.warn('[Print] Unknown document type code:', type);
    }

    const segments = [type || 'DOC'];

    // Drop a prefix the key already repeats: dispatch numbers arrive as
    // "DC-1041", which would otherwise name the file "DC_DC-1041".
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

  // The same name with the extension, for download filenames.
  docFilename(spec) {
    return `${this.docName(spec)}.pdf`;
  },

  // ── The one print path ───────────────────────────────────────
  //
  // Reveals `containerId`, names the job, prints, and restores. Everything
  // else in the app funnels through here.
  //
  // options.landscape - print this one job in landscape (Production Sheet).
  // options.cellsOwn  - the job's pages draw their own table cells, so the
  //   print rules' baseline cell styling (styles.css,
  //   `.print-container:not(.print-cells-own) td`) must leave them alone. The
  //   PO and Production Sheet templates carry print-cells-own in their own
  //   markup; their pages lifted into the shared bulk container do not, so a
  //   bulk print repainted every cell at 11px with grey borders -- for the
  //   Production Sheet, discarding the sizes it was fitted to one page with.
  //   Added for this job only and taken off in cleanup, because the Dispatch
  //   Plan prints through the same container and relies on that styling.
  trigger(containerId, documentTitle, options = {}) {
    // Ensure no other print template is left active from a
    // previous job before showing this one.
    this.hideAll();
    this.injectLogo();

    const container = document.getElementById(containerId);
    let ownsCellsForThisJob = false;
    if (container) {
      container.classList.add('active-print');
      container.style.display = 'block';
      if (options.cellsOwn && !container.classList.contains('print-cells-own')) {
        container.classList.add('print-cells-own');
        ownsCellsForThisJob = true;
      }
    } else {
      console.warn('[Print] Print container not found:', containerId);
    }

    // Size the document to the page before the dialog opens. Returns the
    // column count so `landscape: 'auto'` can act on it -- the widest
    // documents (the stock pivot grows one column per size) are better
    // rotated than shrunk.
    const columns = this.fitToPage(container);
    const landscape = options.landscape === 'auto'
      ? columns > this.AUTO_LANDSCAPE_COLUMNS
      : !!options.landscape;

    const originalTitle = document.title;
    document.title = this.titleToFilename(documentTitle);
    this.setPageOrientation(landscape);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      document.title = originalTitle;
      this.clearPageOrientation();
      // Put back exactly what this call revealed, by reference, before the
      // general sweep. Reveal and restore must be symmetric: hideAll() works
      // off selectors, so if the markup does not carry the expected class it
      // matches nothing and the container stays visible over the whole app.
      // Hiding the element we were handed cannot fail that way.
      if (container) {
        container.classList.remove('active-print');
        container.classList.remove(...this.fitClassNames());
        if (ownsCellsForThisJob) container.classList.remove('print-cells-own');
        container.style.display = 'none';
      }
      this.hideAll();
      window.removeEventListener('afterprint', cleanup);
    };

    window.addEventListener('afterprint', cleanup);
    window.print();
    // Fallback for browsers/sandboxes that never fire 'afterprint'
    setTimeout(cleanup, 1000);
  },

  // ── Downloading a file, rather than opening a dialog ─────────
  //
  // window.print() cannot hand back a file: one dialog produces one document,
  // which is why "export these 40 challans as 40 named PDFs" has no
  // expression in it. These two functions POST the SAME HTML the builders
  // already produce to a renderer that returns bytes, so there is still only
  // one definition of every document.
  //
  // Strictly an upgrade path. When the server cannot render -- offline, or
  // deployed without WeasyPrint's system libraries -- they fall back to the
  // print dialog, which still produces a searchable PDF with no network. The
  // output is never worse, only less convenient.
  SERVER_PDF_URL: '/erp/render-pdf',
  SERVER_PDF_BATCH_URL: '/erp/render-pdf-batch',

  // null = not tried yet; false = settled for this session. Only a 503 (this
  // deployment cannot render) or a 404 (this build has no endpoint) latches it
  // false. A per-document 4xx/5xx does not -- the next document may be fine --
  // and neither does a failed fetch: a VPN pauses and resumes, a Wi-Fi bridge
  // drops one request, and the next press can succeed. Latched, every later
  // press said "No connection" without trying, until the tab was reloaded.
  serverPdfAvailable: null,

  _csrfToken() {
    return typeof document?.querySelector === 'function'
      ? (document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '')
      : '';
  },

  // Why the last render attempt failed, so the toast can say something the
  // reader can act on. "Could not reach the PDF renderer" covers four quite
  // different situations, and telling them apart by hand meant checking which
  // virtualenv the server was running from -- which is not a thing anyone
  // should have to do from a toast.
  lastDownloadError: null,
  // ...and, when the server named its own reason, its words for it.
  lastDownloadMessage: null,

  // How long a render may go unanswered before the button stops waiting.
  //
  // fetch() has no time limit of its own, and "Preparing…" covers exactly
  // this one wait -- so a reply that never reaches the page leaves the button
  // spinning, and disabled, until the tab is reloaded. Reported 2026-09-30:
  // the server rendered three sheets in 2.5 s and answered 200 each time,
  // while the desk that asked "kept on loading".
  //
  // A render runs at under a second a document, one after another, so the
  // allowance grows with the batch. It stops just past the 120 s gunicorn and
  // nginx allow a request, so for an export that really takes that long the
  // server's own answer is the one that arrives.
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

  // `pending`, or TIMED_OUT once `ms` has passed. Giving up also aborts the
  // request, so the connection is released rather than left open behind a
  // page that has stopped waiting on it.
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
    // An aborted request rejects, and it can do so before `limit` is seen to
    // have resolved. That rejection is the limit being applied, not a failure
    // of its own -- read as one, it reports "no connection" and switches
    // downloads off for the session.
    const settled = pending.catch(err => {
      if (timedOut) return this.TIMED_OUT;
      throw err;
    });
    return Promise.race([settled, limit]).finally(() => clearTimeout(timer));
  },

  // ── A file made once is not made again ───────────────────────
  //
  // The same request is answered with the same file, so this tab keeps the
  // last few it was sent. It matters most to Share: a share sheet opens only
  // within about five seconds of a click, and the server takes longer than
  // that over a stack of sheets -- so the first Share of seven sheets has to
  // ask for a second click ("Ready to share"). Shared again, to another chat,
  // or after Download PDFs of the same selection, the files are already here
  // and the sheet opens on the first click.
  //
  // Keyed by the whole request, which carries the document's HTML: a record
  // edited since is a different request and is rendered fresh, so nothing
  // here can be stale. Only replies that were files are kept.
  RENDER_CACHE_MAX_ENTRIES: 8,
  RENDER_CACHE_MAX_BYTES: 24 * 1024 * 1024,
  _renderCache: new Map(),

  // UTF-16: the key string's own size counts against the cap too.
  _renderCacheBytes(key, blob) {
    return key.length * 2 + ((blob && blob.size) || 0);
  },

  _cachedRender(key) {
    const blob = this._renderCache.get(key);
    if (!blob) return null;
    // Most recently used goes last, so the oldest is what makes room.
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

  // POSTs `payload` and returns the reply with the controller that can cut it
  // short, or null (and lastDownloadError) when there was none to be had.
  async _postUntilDone(url, payload, waitMs, onPart) {
    let done = 0;
    for (;;) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let res;
      try {
        res = await this._within(waitMs, controller, fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRFToken': this._csrfToken() },
          credentials: 'same-origin',
          body: payload,
          signal: controller ? controller.signal : undefined
        }));
      } catch (err) {
        // Never completed: offline, or the server is unreachable. Not latched
        // (see serverPdfAvailable) -- the next press tries again.
        this.lastDownloadError = 'offline';
        return null;
      }

      if (res === this.TIMED_OUT) {
        // Not latched off: the server may have answered and the reply been lost
        // on the way, and the next attempt can succeed.
        this.lastDownloadError = 'no-reply';
        return null;
      }

      // 202: a batch too long for one request (body.inParts). The server has
      // kept what it finished, and the same request goes on from there.
      if (res.status !== 202) return { res, controller };
      const soFar = (await this._replyBody(res)) || {};
      if ((Number(soFar.done) || 0) <= done) {
        this.lastDownloadError = 'failed';
        return null;
      }
      done = soFar.done;
      if (onPart) onPart(done, soFar.total);
    }
  },

  // What each refusal is called in lastDownloadError.
  REFUSED: {
    // The endpoint is there; the renderer behind it is not installed.
    503: 'no-renderer',
    // The build being served predates this endpoint -- almost always a
    // server that has not been restarted since the code changed.
    404: 'no-endpoint',
    // Signed out: the session lapsed while the page stayed open.
    401: 'rejected',
    400: 'rejected',
    403: 'rejected',
    // The proxy's cap on a request body, before the app is asked.
    413: 'too-large',
    429: 'busy',
    // nginx stops waiting on a render after 120 s.
    504: 'slow'
  },

  // Why this reply holds no file, or null when it does.
  async _refusal(res, url) {
    if (res.status === 503 || res.status === 404) this.serverPdfAvailable = false;
    if (res.status === 400 || res.status === 403) {
      // The PDF endpoints' own refusals name their reason -- "Too many
      // documents in one export (limit 200).", an account still awaiting
      // approval -- and every one used to be reported as "the session
      // expired". A CSRF failure carries an `error` field of its own: that is
      // a stale page, which the generic advice (reload) does answer.
      const said = await this._replyBody(res);
      if (said && said.message && !said.error) this.lastDownloadMessage = String(said.message);
    }
    if (this.REFUSED[res.status]) return this.REFUSED[res.status];
    if (!res.ok) {
      console.warn('[PDF] server render failed:', res.status);
      return 'failed';
    }
    // A page where the file should be: the login screen, or the ERP shell a
    // remembered user is sent on to, reached through a redirect. The server
    // now answers an expired session with a 401 instead (app/__init__.py's
    // _client_wants_json), but this is what one looked like before: saved
    // under the document's name it was a ".pdf" that would not open, and
    // Share sent it to the vendor.
    return this._isFileReply(res, url) ? null : 'rejected';
  },

  // POSTs `body` and returns a Blob, or null when this server cannot render.
  // `onPart(done, total)` hears how far a batch that takes several requests is.
  async _postForBlob(url, body, onPart = null) {
    this.lastDownloadMessage = null;
    const payload = JSON.stringify(body);
    const cacheKey = `${url}\n${payload}`;
    const cached = this._cachedRender(cacheKey);
    if (cached) {
      this.lastDownloadError = null;
      return cached;
    }
    if (this.serverPdfAvailable === false) return null;

    const reply = await this._postUntilDone(url, payload, this._renderWaitMs(body), onPart);
    if (!reply) return null;
    const { res, controller } = reply;
    const refused = await this._refusal(res, url);
    if (refused) {
      this.lastDownloadError = refused;
      return null;
    }
    this.serverPdfAvailable = true;

    // The reply has started; the file itself can still stop part-way.
    let blob;
    try {
      blob = await this._within(this.RENDER_BODY_WAIT_MS, controller, res.blob());
    } catch {
      // Dropped mid-file rather than stalled. Same outcome: no file.
      blob = this.TIMED_OUT;
    }
    if (blob === this.TIMED_OUT) {
      this.lastDownloadError = 'cut-off';
      return null;
    }
    this.lastDownloadError = null;
    this._rememberRender(cacheKey, blob);
    return blob;
  },

  // The JSON envelope a refusal carried, or null. The PDF endpoints, the
  // session layer and the CSRF guard all answer in one; a proxy's own error
  // page (nginx's 413) does not, and is not read.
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

  // Whether a 2xx reply is the file that was asked for -- a PDF from the
  // single endpoint, an archive from the batch one. Judged by what the reply
  // says about itself, a redirect or a different type; silent when it says
  // nothing, as a stubbed reply does.
  _isFileReply(res, url) {
    if (res.redirected) return false;
    const type = res.headers && typeof res.headers.get === 'function'
      ? String(res.headers.get('Content-Type') || '').toLowerCase()
      : '';
    if (!type) return true;
    return type.startsWith(url === this.SERVER_PDF_BATCH_URL ? 'application/zip' : 'application/pdf');
  },

  // Hands a Blob to the browser as a download under `filename`.
  saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke on a later turn: revoking synchronously can cancel the download
    // in some browsers before they have read the blob.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },

  // The archive is named like the documents inside it: CODE_YYMMDD.zip,
  // e.g. "PO_260819.zip". It used to be <Long_Prefix>_<DDMMYY>.zip, which
  // disagreed with the files it contained on both counts -- and DDMMYY does
  // not sort, so a folder of exports came out in day-of-month order.
  bulkZipName(type) {
    return `${type}_${this._docDate()}.zip`;
  },

  // A Download button downloads. It does NOT quietly become a print dialog.
  //
  // Falling back to window.print() was the earlier behaviour and it was
  // wrong: the user asked for a file, and a print dialog is not a file -- it
  // is a different task with a different outcome, appearing without warning.
  // When the renderer is unreachable the honest answer is to say so and name
  // the alternative, leaving the choice with the person who pressed the
  // button.
  DOWNLOAD_ERRORS: {
    offline: 'No connection to the server, so nothing was downloaded. ' +
      'Use Print to save this document through the print dialog instead.',
    'no-renderer': 'The server has no PDF renderer installed, so nothing was ' +
      'downloaded. Install it with "pip install -r requirements.txt" on the ' +
      'server, then restart it. Print still works meanwhile.',
    'no-endpoint': 'This server does not have the PDF download endpoint — it ' +
      'is probably running an older build and needs restarting. ' +
      'Print still works meanwhile.',
    rejected: 'The server refused the request, which usually means the session ' +
      'expired. Reload the page and try again.',
    // Worded from this computer's side on purpose. The server may well have
    // rendered and sent the file -- "the server did not answer" would send
    // the reader to the wrong machine.
    'no-reply': 'No PDF reached this computer in time, so nothing was ' +
      'downloaded. Try once more. If it keeps failing here but works on ' +
      'another computer, the cause is on this one, not the server. ' +
      'Print still works meanwhile.',
    'cut-off': 'The PDF began to arrive and then stopped, so nothing was ' +
      'downloaded. That is the connection to the server, not the document. ' +
      'Try once more; Print still works meanwhile.',
    // These three used to read "could not render this document" -- singular
    // for a batch, and wrong about the cause.
    'too-large': 'This export is too large to send in one go, so nothing was ' +
      'downloaded. Select fewer records and try again.',
    busy: 'The server is turning requests away for a moment, so nothing was ' +
      'downloaded. Wait a minute and try again.',
    slow: 'The server took too long to make the PDFs, so nothing was ' +
      'downloaded. Select fewer records and try again.',
    failed: 'The server could not render the PDF. Nothing was downloaded.'
  },

  reportDownloadUnavailable() {
    const said = this.lastDownloadMessage;
    App.Utils.showToast(
      said
        ? `${said} Nothing was downloaded.`
        : (this.DOWNLOAD_ERRORS[this.lastDownloadError] || this.DOWNLOAD_ERRORS.failed),
      true
    );
  },

  // Relabels the button that started an export while it runs, then puts it
  // back. `work` is handed the same relabelling, to say how far it has got. Reuses the element the user is already looking at rather than
  // adding markup, and keeps progress out of showToast -- which also feeds
  // App.Notify and would leave a notification behind for every export.
  //
  // `buttonId` may be the button element itself: a table row's own buttons
  // have no id to look up.
  async _whileBusy(buttonId, label, work) {
    const btn = typeof buttonId === 'string' ? document.getElementById(buttonId) : (buttonId || null);
    const html = btn ? btn.innerHTML : null;
    const disabled = btn ? btn.disabled : false;
    const relabel = text => {
      if (btn) {
        btn.innerHTML =
          '<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>' + text;
      }
    };
    if (btn) btn.disabled = true;
    relabel(label);
    try {
      return await work(relabel);
    } finally {
      if (btn) {
        btn.innerHTML = html;
        btn.disabled = disabled;
      }
    }
  },

  // One document, downloaded as a file.
  //
  // options.onePage -- the document is laid out to fit one page (the
  // Production Sheet), so the server shrinks it slightly rather than let it
  // spill onto a second page. See pdf_render_service.ONE_PAGE_ZOOMS.
  async downloadOne(bodyHtml, filename, options = {}) {
    const { landscape = false, buttonId = null, onePage = false } = options;
    const name = filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;

    const density = this.fitDensityFor(bodyHtml);
    const blob = await this._whileBusy(buttonId, 'Preparing…', () =>
      this._postForBlob(this.SERVER_PDF_URL, {
        html: bodyHtml, landscape, density, filename: name, onePage
      })
    );

    if (blob) {
      this.saveBlob(blob, name);
      return true;
    }
    this.reportDownloadUnavailable();
    return false;
  },

  // A populated print container as the document the renderer is sent: the
  // container itself, revealed, rather than the markup inside it.
  //
  // Its own inline style is part of the document -- the frame. On the
  // Purchase Order that is the red rule top and bottom and the padding inside
  // them; on the Production Sheet the green top rule. Sent as innerHTML, a
  // downloaded or shared PO had none of it, while Print, Download PDFs and
  // the phone (MApp.Print.pdfDocumentHtml) all did.
  documentHtml(el) {
    const clone = el.cloneNode(true);
    clone.classList.add('active-print');
    clone.style.display = 'block';
    return clone.outerHTML;
  },

  // Downloads whatever is currently inside a print container.
  //
  // The single-record documents (Purchase Order, Low Stock, Production Sheet)
  // are populated into print.html's static templates rather than built as an
  // HTML string, so this reads back the document the print engine would have
  // printed. Same document, same source -- populate the container, then call
  // this instead of trigger().
  async downloadContainer(containerId, filename, options = {}) {
    const el = document.getElementById(containerId);
    if (!el) {
      console.warn('[PDF] Print container not found:', containerId);
      return false;
    }
    return this.downloadOne(this.documentHtml(el), filename, options);
  },

  // N documents, saved as N separately-named PDFs -- one file per record,
  // straight to the download folder. This is the whole reason a server
  // renderer exists here: a print dialog produces one document, and "these 40
  // challans as 40 files" has no expression in it.
  //
  // Rendered in ONE request (the server returns an archive) and then unpacked
  // client-side, rather than one request per record: the earlier design made
  // N round trips with a deliberate pause between them. A batch of more than
  // about 40 is that same request sent again until it is done (_postForBlob).
  //
  // Note for the caller: Chrome and Edge prompt once per origin for
  // "automatic downloads" the first time a batch saves more than one file. If
  // that prompt is dismissed the browser drops the rest silently, so the
  // count in the toast is what was handed over, not what landed.
  async downloadMany(documents, zipName, options = {}) {
    const { buttonId = null } = options;
    if (!documents || !documents.length) return false;

    const files = await this._renderMany(documents, zipName, buttonId);
    if (!files) return false;

    files.forEach(file => this.saveBlob(file.blob, file.name));
    App.Utils.showToast(
      `${files.length} PDF${files.length === 1 ? '' : 's'} downloaded.`, false);
    return true;
  },

  // The batch render behind downloadMany and shareMany: [{ name, blob }] per
  // document, or null once the reader has been told why not.
  //
  // `combineAs` also asks for every document joined into one PDF of that
  // name, which comes back as one entry more, last (render_batch).
  async _renderMany(documents, zipName, buttonId, combineAs = null) {
    // Per document, not per batch: a 40-challan export is uniform, but an
    // export mixing a 6-column challan with a 16-column pivot is not, and
    // shrinking the challan to match the pivot would be wrong.
    const sized = documents.map(doc => Object.assign({}, doc, {
      density: doc.density || this.fitDensityFor(doc.html)
    }));

    const body = { documents: sized, zipName, inParts: true };
    if (combineAs) body.combineAs = combineAs;
    const blob = await this._whileBusy(
      buttonId, `Preparing ${documents.length}…`, relabel =>
        this._postForBlob(this.SERVER_PDF_BATCH_URL, body,
          (done, total) => relabel(`${done} of ${total} ready…`))
    );

    if (!blob) {
      this.reportDownloadUnavailable();
      return null;
    }

    const files = await this.unzip(blob);
    if (!files.length) {
      App.Utils.showToast('The renderer returned nothing to download.', true);
      return null;
    }
    return files;
  },

  // ── Sharing a file ───────────────────────────────────────────
  //
  // The same PDF Download saves, handed to the operating system's share
  // sheet instead -- on Windows, the Share panel that sends it on to
  // WhatsApp, Outlook or a nearby phone. navigator.share() exists only on a
  // page loaded over https (or from localhost), and takes files only in
  // browsers that support it, so a Share button that cannot share says
  // which of the two stopped it rather than doing nothing.

  // Chrome refuses a share of more than ten files (on Windows and Android
  // alike), so a longer selection goes either as one joined PDF or in tens --
  // the reader picks.
  SHARE_MAX_FILES: 10,

  // The joined PDF's name: the batch's own, and how many it holds --
  // "PRD_261102_All_25.pdf".
  combinedShareName(title, count) {
    return `${title}_All_${count}.pdf`;
  },

  // Probed with a real File: canShare({ files }) is the only reliable test --
  // navigator.share exists in browsers that cannot take files at all.
  canShareFiles() {
    try {
      if (!navigator.share || !navigator.canShare) return false;
      const probe = new File([new Blob([''], { type: 'application/pdf' })], 'p.pdf',
        { type: 'application/pdf' });
      return navigator.canShare({ files: [probe] });
    } catch {
      return false;
    }
  },

  reportShareUnavailable() {
    App.Utils.showToast(
      window.isSecureContext === false
        ? 'Sharing needs the ERP opened at its https address — browsers do not ' +
          'allow it on a page loaded over http. Use Download PDF instead.'
        : 'This browser cannot share files. Use Download PDF instead, or open ' +
          'the ERP in Chrome or Edge.',
      true
    );
  },

  // One document, rendered as Download renders it and shared as one file.
  async shareOne(bodyHtml, filename, options = {}) {
    if (!this.canShareFiles()) {
      this.reportShareUnavailable();
      return false;
    }
    const { landscape = false, buttonId = null, onePage = false } = options;
    const name = filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;

    const blob = await this._whileBusy(buttonId, 'Preparing…', () =>
      this._postForBlob(this.SERVER_PDF_URL, {
        html: bodyHtml, landscape, density: this.fitDensityFor(bodyHtml), filename: name, onePage
      })
    );
    if (!blob) {
      this.reportDownloadUnavailable();
      return false;
    }

    const file = new File([blob], name, { type: 'application/pdf' });
    return (await this._shareFiles([file], name, false, 'Share PDF')) === 'shared';
  },

  // Shares whatever is currently inside a print container -- downloadContainer's
  // counterpart, for the documents populated into print.html's templates.
  async shareContainer(containerId, filename, options = {}) {
    const el = document.getElementById(containerId);
    if (!el) {
      console.warn('[PDF] Print container not found:', containerId);
      return false;
    }
    return this.shareOne(this.documentHtml(el), filename, options);
  },

  // N documents, shared as N separately-named PDFs -- the files Download
  // PDFs would save, in one batch render.
  async shareMany(documents, zipName, options = {}) {
    const { buttonId = null } = options;
    if (!documents || !documents.length) return false;
    if (!this.canShareFiles()) {
      this.reportShareUnavailable();
      return false;
    }

    const title = String(zipName || '').replace(/\.zip$/i, '') || 'Documents';
    // More than one share can carry: the server joins them into one PDF as
    // well, in the same render, so either way out is ready on one click.
    const overLimit = documents.length > this.SHARE_MAX_FILES;
    const rendered = await this._renderMany(documents, zipName, buttonId,
      overLimit ? this.combinedShareName(title, documents.length) : null);
    if (!rendered) return false;

    const asFile = f => new File([f.blob], f.name, { type: 'application/pdf' });
    // One entry more than was sent is the joined PDF. A server from before
    // it sends none, and the selection goes in tens as it always did.
    const combined = overLimit && rendered.length === documents.length + 1
      ? asFile(rendered.pop())
      : null;
    const files = rendered.map(asFile);

    if (combined) {
      // The choice is a fresh click, so whichever way is picked, the share
      // sheet opens on it -- no "Ready to share" after it.
      const rounds = Math.ceil(files.length / this.SHARE_MAX_FILES);
      const picked = await this._askShare({
        title: `${files.length} PDFs ready`,
        note: `A share can carry ${this.SHARE_MAX_FILES} files at most. Send all ` +
          `${files.length} as one PDF, or as separate files in ${rounds} shares.`,
        names: files.map(f => f.name),
        choices: [
          { value: 'one', label: 'Share as one PDF', icon: 'bi-file-earmark-pdf' },
          { value: 'tens', label: `Share ${this.SHARE_MAX_FILES} at a time`, icon: 'bi-files' }
        ]
      });
      if (!picked) return false;
      if (picked === 'one') {
        return (await this._shareFiles([combined], title, false, `Share ${combined.name}`)) === 'shared';
      }
    }
    return this._shareInTens(files, title);
  },

  // Ten files a share, each ten after the first on a click of its own: one
  // share sheet uses its click up.
  async _shareInTens(files, title) {
    for (let i = 0; i < files.length; i += this.SHARE_MAX_FILES) {
      const batch = files.slice(i, i + this.SHARE_MAX_FILES);
      const range = files.length > this.SHARE_MAX_FILES
        ? ` (${i + 1}–${i + batch.length} of ${files.length})`
        : '';
      const label = `Share ${batch.length} PDF${batch.length === 1 ? '' : 's'}${range}`;
      if ((await this._shareFiles(batch, title, i > 0, label)) !== 'shared') return false;
    }
    return true;
  },

  // A share sheet opens only within a few seconds of a click. A render that
  // outlasts that is refused (NotAllowedError), and so is every batch after
  // the first, whose click opened the one before -- so each is offered a
  // Share button of its own, and the share rides on that press.
  async _shareFiles(files, title, askFirst, label) {
    const ask = () => this._askToShare(label, files.map(f => f.name));
    if (askFirst && !(await ask())) return 'cancelled';

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (navigator.canShare && !navigator.canShare({ files })) {
          App.Utils.showToast(
            'This browser cannot share these files together. Use Download PDFs instead.', true);
          return 'failed';
        }
        await navigator.share({ files, title });
        return 'shared';
      } catch (err) {
        // Closing the share sheet is the commonest way out of it, not a
        // failure, and must not be reported as one.
        if (err && err.name === 'AbortError') return 'cancelled';
        if (err && err.name === 'NotAllowedError' && attempt === 0) {
          if (!(await ask())) return 'cancelled';
          continue;
        }
        App.Utils.showToast('Could not share. Use Download PDF instead.', true);
        return 'failed';
      }
    }
    return 'failed';
  },

  // The "Ready to share" dialog in index.html. Resolves true when its Share
  // button is pressed -- the fresh click the share sheet needs -- and false
  // when it is dismissed.
  async _askToShare(label, names) {
    return (await this._askShare({
      names, choices: [{ value: 'share', label, icon: 'bi-share' }]
    })) === 'share';
  },

  // The dialog itself. Resolves with the `value` of the choice pressed, or
  // null when it is dismissed. One choice is "share these"; two are a
  // decision -- more than ten documents: one PDF, or ten at a time -- the
  // first on the dark button. Either press is a fresh click.
  async _askShare({ title = 'Ready to share', note = '', names = [], choices = [] }) {
    const el = document.getElementById('shareReadyModal');
    if (!el || typeof bootstrap === 'undefined' || !choices.length) return null;

    // Still fading out after the previous batch: Bootstrap ignores show()
    // mid-transition, and the next hidden event would read as a dismissal.
    if (el.style.display === 'block') {
      await new Promise(done => el.addEventListener('hidden.bs.modal', done, { once: true }));
    }

    const heading = document.getElementById('shareReadyTitle');
    if (heading) heading.textContent = title;
    const noteEl = document.getElementById('shareReadyNote');
    if (noteEl) {
      noteEl.textContent = note;
      noteEl.classList.toggle('d-none', !note);
    }
    const list = document.getElementById('shareReadyFiles');
    if (list) list.innerHTML = names.map(n => `<li>${escapeHtml(n)}</li>`).join('');
    // Markup from before the second button offers the first choice alone.
    const buttons = [
      document.getElementById('shareReadyBtn'),
      document.getElementById('shareReadyAltBtn')
    ];

    return new Promise(resolve => {
      let answered = false;
      const answer = value => {
        if (answered) return;
        answered = true;
        resolve(value);
      };
      buttons.forEach((btn, i) => {
        if (!btn) return;
        const choice = choices[i];
        btn.classList.toggle('d-none', !choice);
        btn.onclick = null;
        if (!choice) return;
        btn.innerHTML = `<i class="bi ${choice.icon || 'bi-share'} me-1"></i>${escapeHtml(choice.label)}`;
        btn.onclick = () => {
          answer(choice.value);
          bootstrap.Modal.getInstance(el)?.hide();
        };
      });
      el.addEventListener('hidden.bs.modal', () => answer(null), { once: true });
      bootstrap.Modal.getOrCreateInstance(el).show();
    });
  },

  // Reads a store-only ZIP into [{ name, blob }].
  //
  // Only STOREd entries appear here -- the server writes the archive with
  // ZIP_STORED because a PDF's own streams are already compressed -- so this
  // needs no inflate, which is what keeps it to a few lines instead of a
  // vendored library. A DEFLATEd entry is skipped rather than silently
  // handed over as corrupt bytes.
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
      } else {
        console.warn('[PDF] skipping compressed archive entry; expected STORE');
      }
      i = dataAt + size;
    }
    return files;
  },

  // A populated print container lifted out as one page of a bulk print job,
  // as the phone's MApp.Print.liftPage does it. The container itself rather
  // than its inner markup, so the page keeps its frame -- the Production
  // Sheet's green top rule and padding, which Print Selected used to drop.
  // Minus its ids (every page would repeat them, and shadow the real
  // container on the next render), its .print-container class (@media print
  // hides every print container but the one printing, and this one sits
  // INSIDE the bulk container) and its display:none.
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

  // Renders one self-contained "page" per record (via buildPageHtml) into
  // the shared bulk container, separated by page breaks. Split out from
  // triggerBulk so a preview can reuse the same markup without also
  // firing window.print().
  renderBulkPages(records, buildPageHtml) {
    const body = document.getElementById('print-bulk-body');
    if (!body) return;

    body.innerHTML = records.map((record, idx) => {
      const pageStyle = idx < records.length - 1
        ? 'page-break-after:always;break-after:page;'
        : '';
      return `<div class="bulk-print-page" style="${pageStyle}">${buildPageHtml(record)}</div>`;
    }).join('');
  },

  // Renders one self-contained "page" per record (via buildPageHtml)
  // into the shared bulk container, separated by page breaks, then
  // prints them all as a single multi-page job.
  //
  // This is what both "Print Selected" and "Download PDFs" reach. The latter
  // used to produce one separately-named PDF per record, which window.print()
  // cannot do -- one dialog produces one document. The records still each get
  // their own page; they arrive in one file.
  //
  // options go to trigger(): `cellsOwn` for pages that draw their own cells.
  triggerBulk(records, buildPageHtml, documentTitle, options = {}) {
    this.renderBulkPages(records, buildPageHtml);
    this.trigger('print-bulk-container', documentTitle, options);
  }
};
