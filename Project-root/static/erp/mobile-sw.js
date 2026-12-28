// Service worker for the mobile ERP shell. Served at /erp/mobile/sw.js
// (see app/erp/pages.py's mobile_service_worker route) so its default
// scope covers /erp/mobile/*.
//
// A separate script from sw.js (the desktop shell's own worker) --
// precaches only the mobile-specific static assets (mobile.js/
// mobile_styles.css/icons + api.js, shared with desktop), never
// desktop's module bundle (po.js/bill.js/stock.js/...), which the
// mobile shell never loads.
//
// Phase 6 Item 4 (Background Sync): also imports offline-cache.js and
// api.js (both already precached above, and both plain classic scripts
// with no `document` dependency at load time -- api.js only touches
// `document` lazily, inside _csrfToken(), guarded for exactly this
// context) so a 'sync' event can replay the outbox without any page
// open. This does NOT import mobile.js itself -- that file is full of
// DOM/UI code that assumes a live page and would throw immediately in
// a worker.
// v54: two fixes the floor will notice immediately.
//
// Picking any option in any picker closed the form underneath it. Sheet
// .close() calls history.back() to consume the entry it pushed, and that
// is asynchronous -- the popstate landed after the picker was off the
// stack and was read as a Back press against the form. Choosing a vendor
// in New Bill therefore threw the half-entered bill away. Every picker
// over a form did this, not just that one.
//
// And the PO, bill and challan now render through print-templates.js, the
// same builder desktop uses, instead of this shell's own drifted copies.
// LOAD-BEARING both ways: one decides whether a bill can be entered at
// all, the other what a client receives with their goods.
// v55: the phone prints the documents, not just the lists. The Stock
// Issue Receipt, the Goods Return Note and the Wastage Report are the
// same builders desktop uses, rendered one page per record through the
// shared bulk container; the toolbar button now asks which of the two
// documents you want, because a phone toolbar has room for one button and
// both the log and the notes are real.
//
// The contractor statement gains the date window it never had, and prints
// with the opening balance and period line desktop has always carried --
// without them a statement handed over at the gate disagreed with the one
// printed in the office about the same account.
// v56: the phone prints the Item Ledger & Comparison. The data was
// always reachable here -- the document joins SIX collections and
// nothing on this shell did that joining, which is the real reason it
// was missing. Print ledger sits beside Adjust stock on an expanded item.
// v57: the last three documents. BOM Cost Sheet from the recipe list,
// and the Vendor and Client ledgers straight from the directory -- there
// is no detail screen here, so these print the self-contained page in one
// tap instead of two. Every desktop print template is now reachable from
// this shell.
// v58: a form that is overtaken while it loads no longer repaints from
// the load it no longer belongs to. Tap Edit on one lot, tap Edit on
// another before the first lands, and the first response used to repaint
// the form the second one was showing -- markup from lot A, editingLot
// set to B, and saving wrote A's numbers onto B with nothing looking
// wrong. Fourteen form openers were exposed; MApp.Bill was the only one
// that had solved it, privately. MApp.Util.openGuard is that idiom once.
//
// Also: three numeric fields that accepted negatives they have no meaning
// for, one that still opened a full keyboard instead of a keypad, and
// card action rows that now wrap rather than clip a third button.
// v59: the same two ledger fixes, plus the PO Print Options this shell
// never had -- Rates and Total can be hidden from the action sheet, and
// the choice is remembered, because whoever sends a PO out for a quote
// sends every PO out for a quote. MApp.Prefs is the one place those
// remembered choices now live.
// v60: same opening-balance fix -- this shell prints that statement too.
// v61: same pending fix -- this shell prints the vendor ledger too.
// v62: same PO-line fallback -- print-templates.js is precached here and
// the phone's vendor ledger resolves bills to orders through it.
// v63: the Stock Groups checklist searches each word through MApp.Search
// instead of matching the whole query as one string. mobile.js is
// precached at ?v=<n>, so without this the phone keeps the old search.
// v64: documents print as desktop's do. mobile_styles.css carries
// desktop's document rules for print (and no longer squeezes a document
// into one page's height); mobile.js prints the vendor and client ledgers
// into desktop's own templates and the Wastage Report as desktop's single
// page, turns the page for a landscape job, and sends the renderer the
// document together with its print rules.
// v65: the Production Sheet is desktop's. mobile.js groups a lot's
// components with desktop's own code (one row per item, a quantity under
// each colour, sub-groups apart), titles and names the sheet as desktop
// does, prints its remarks, and offers desktop's Print options; the
// document rules desktop applies on screen are now live on screen here
// too, inside print containers, so the sheet measures itself as desktop's
// does.
// v66: logging a lot records what desktop records. mobile.js carries
// desktop's lot model (MApp.LotModel): the colour checklist grouped and
// counted as desktop groups it, secondary colours that follow the lot,
// the allocation grid, and the components consumed built by desktop's own
// rules. The Log Lot sheet finds a process in one search, takes typed
// colour quantities, shows and lets the operator correct what the lot
// consumes, shows the payable, and stays on the process after logging.
// v67: the lot model follows desktop's fix to secondary colours -- their
// own tagged parts are recorded, never a part a counting colour already
// records, and never a common part.
// v68: Production can produce more than one document, and the Log Lot form
// is reusable. mobile.js prints, downloads or shares the production log and
// the lots' own sheets as one job -- over the list as filtered, or over a
// long-press selection -- and the size/model/type cascade went back to
// being only the operator's filter, so the process picker no longer comes
// back holding just the process the last lot was logged under.
// v69: the lot model follows desktop's checklist repairs. A secondary colour
// pairs with every primary it names, unticking a primary leaves a secondary
// another primary still needs (or one typed by hand), an edited lot opens on
// the Primary it was saved with even after the process default moved, a
// negative allocation cell is refused, and the save names the Primary group
// by its key as well as its label.
// v70: the Log Lot sheet fills in a picked process's size, model and type
// again (shown, never filtered on, so the process list stays whole), clears
// after each lot while staying open (date and "Assigned by" carry over),
// keeps working offline by rebuilding a process already loaded, and its
// Add material list says how much of each Stock item is on hand.
// v71: a low-stock quantity on a Stock card is red, as its mb-alert class
// always asked (only the Home stat tile had the rule, so only the chip was
// red), and text buttons lose the browser's default border. Both are
// mobile_styles.css, which rides on this version's ?v= like mobile.js.
// v72: the New PO and Bill forms get a Narration field and fill a line's
// rate (a bill's from the PO it is billed against, first); editing a PO
// keeps its narrations, and editing a bill keeps each untouched line on
// the PO it was saved against.
// v73: several production sheets or POs download and share as one PDF
// each, under desktop's names, and the PO list's selection prints them.
// v74: an issue record's card prints, downloads or shares its Stock Issue
// Receipt, and a selection of them goes out as one PDF each. The item form
// keeps a vendor saved without a rate -- it came back missing, so the next
// save deleted it.
// v75: a wastage record can write a processed item off the Warehouse Pool --
// the form adds "+ Add from Warehouse Pool" lines (item, then colour), the
// list and log name each line's colour, and the save shows the server's
// warning when the write-off takes more than the pool holds.
// v76: Download and Share. A web page that arrives where the PDF should be
// (the login screen, after a session lapsed) is no longer saved or shared;
// a render gets a time limit; one failed request no longer switches PDFs off
// until the app is reloaded; a single Share whose tap lapsed offers a Share
// button instead of failing; a Production Sheet asks the server to keep it
// on one page, and a stack of sheets prints with their own cell sizes. A
// refusal shows the server's own reason, and a sheet's file name ends in its
// lot number. The PO and Production Sheet keep their top rule and lose the
// bottom one.
// v77: a manual line in the pool ledger -- opening stock, a correction, a
// recount -- can be deleted from the ledger, and every delete (there or in
// Opening balances) first says what the bucket will read afterwards. Both
// redraw in place instead of re-opening their sheet, which left a stale
// history entry for Back to step over.
// v78: a stock count is where an item's stock starts from. An expanded
// stock card shows a count as "counted N" and a movement a later count
// already holds as "inside count"; the printed Item Ledger shows the last
// count instead of Initial Stock.
// v79: a rate suggested for a PO or bill line is per the item's Base Unit,
// the unit the line is in -- a vendor quoting Rs 100 a Gross fills a line of
// pieces at Rs 0.6944, not Rs 100 a piece.
// v80: in light mode on a screen 640px or wider -- a tablet, or a phone
// turned sideways -- screen titles were dark on the dark frame colour. The
// app now paints its own background.
// v81: Inspection -- a lot's materials checked against its live Production
// Sheet, flagged for an admin or cleared, from the drawer's Production
// group. mobile.js and mobile_styles.css carry the screens.
// v82: the desktop-only handoff screen lists the Audit report. mobile.js is
// precached, so without the bump an installed phone keeps the old list.
// v83: Inspection is a checklist -- one box per item instead of Pass / Fail
// -- with a "Needs admin review" box on the lot, a stage on every lot
// (Partially checked, All checked, Needs review...), and an admin clearing
// a partly ticked lot. On a tablet its screens fill the screen instead of
// the 480px phone frame. mobile.js and mobile_styles.css carry all of it.
// v84: on a tablet the whole app fills the screen instead of a 480px phone
// frame, card lists take columns, and sheets fill it with forms at a
// readable width. Inspection is a table from 46rem: the lot list one row
// per lot, the checklist one row per item with size, colour, specification
// and quantity in columns, and "Needs admin review" a panel of its own
// v85: production lot status change uses an inline dropdown select on
// tablet and mobile instead of opening the full-screen sheet picker.
// v86: the evening review of v84-v85. The inspection lot table fits a
// portrait tablet (no Ticked column; it scrolls rather than clips), the
// status dropdown does nothing during long-press selection and shows an
// unrecognised status as stored, a list's empty message spans the tablet
// grid, and the checklist's page order matches the screen. mobile.js and
// mobile_styles.css carry all of it.
// v87: item photos. The item form gets a Take photo button that opens the
// camera (Chrome on Android 14+ offered only the gallery) beside Gallery
// and Remove photo; the Items list shows each item's photo; a tap on a
// photo opens it full screen. mobile.js and mobile_styles.css carry it.
// v88: a change no longer starts a list over. After a save, a delete, a
// lot's status or a sync, a list refreshes in place -- search, filter,
// pages and scroll kept -- instead of reloading as if just opened, and the
// screen is no longer redrawn on every start and reconnect when nothing
// was waiting to sync (this worker now only says so when something was).
// And toasts are readable on a tablet: from 640px wide every toast sat
// 224px off the left edge. mobile.js, mobile_styles.css and this file.
// v89: a PO card's status is a dropdown, as on desktop -- Completed for a
// partly received PO whose rest is never coming, Cancelled, and Reopen --
// and a PO set by hand says what it never got and who set it. Pending lines
// name the size, a PO in two units totals each, and the vendor's pending
// list is in each PO's own unit, labelled. Editing a bill on the phone no
// longer turns its PO-linked lines Direct. mobile.js, api.js and
// print-templates.js carry it.
// v90: a production lot can be received in parts. A lot card shows what
// has come back and the balance, and its Receive button records a
// delivery colour by colour; Completed or Cancelled on a partly received
// lot asks first. mobile.js and mobile_styles.css carry it.
// v91: the inspection checklist shows each item's Items Master photo; a tap
// shows it full screen, and the inspector can take or pick a new one from
// the checklist ("Change photo" in the viewer, a camera where there is
// none). mobile.js and mobile_styles.css carry it.
// v92: editing a lot keeps the rate it was saved with, so the rate hint shows
// that rate, and says so when the rate card differs. mobile.js carries it.
// v93: a bill line that added to the Warehouse Pool says so, and a pool entry
// that came from a bill can only be changed on the bill. mobile.js and api.js
// carry it.
// v94: Log Lot has an optional Lot Reference: a searchable list of the related
// lots at the sequence before, and a read-only sheet to view one. mobile.js,
// mobile_styles.css and the template carry it.
// v95: a lot's connections show as tags on its card, and a tap opens the lot.
// On Log Lot for Packing, Fitting lots that look used up wait for a search
// instead of showing first. mobile.js and mobile_styles.css carry it.
// v96: a custom role sees only its own pages in the tab bar, drawer, More,
// Home and search, and rates, costs and money are for Admin and Super Admin.
// api.js, mobile.js and the template carry it.
// v97: Prices & amounts is a grant in the role editor, so a custom role can
// see amounts or also enter bills and POs. api.js, mobile.js and the template
// carry it.
// v98: the inspection checklist shows what is on hand for each item, under
// its quantity or in an In stock column. mobile.js and mobile_styles.css
// carry it.
// v99: Share past ten files offers one joined PDF or ten at a time, and a
// file already made is shared without rendering it again. mobile.js carries
// it.
// v100: every Warehouse Pool row of an inspection checklist can take a
// photo, and the Warehouse Pool shows and sets the same photo. mobile.js and
// mobile_styles.css carry it.
// v101: the item list carries each photo's address, not the photo, and the
// Items list loads its photos as they come into view. mobile.js carries it.
// v102: the inspection list keeps the server's order instead of re-sorting by
// stage, and a started inspection stays on "To inspect" until it is cleared
// even if Production completes the lot. mobile.js carries it.
// v103: the Stock list shows fifty at a time and searches without rebuilding
// its index; the fuzzy fallback works each word out once. mobile.js carries
// it.
// v104: the Item Ledger's Master Rate is per base unit, like the PO rate
// beside it, and a stock count saved offline carries when it was made, so
// it takes effect then and not when it syncs. print-templates.js and
// mobile.js carry it.
// v105: Home shows its last figures at once while the live ones load; a
// session that lapsed overnight is renewed in place instead of every call
// failing until a reload; the offline copy of a list is stored once, when
// the phone is idle, as JSON text, so opening Production no longer holds up
// a tap. mobile.js, mobile_styles.css, api.js and offline-cache.js carry it.
// v106: the printed Item Ledger says "completed after the count" on a lot
// marked Completed after a count taken on its own date, the lot that now
// comes off that count. print-templates.js carries it.
// v107: a production lot's material line can be changed to another item in
// its place, and the arrows set the order of the lines, as desktop's row
// picker and drag handles do. mobile.js and mobile_styles.css carry it.
// v108: "Now producing" and the allocation grid read a lot's colours the way
// the Warehouse Pool credits them: a Black rim stays on a Red-Black frame,
// in a lot of one frame colour or several. mobile.js carries it.
// v109: Home keeps the room its figures and dashboard took last time, so
// "Recent activity" no longer jumps down a tablet's screen when they arrive,
// and asks for both together; a search box waits for a longer pause on a
// device where redrawing its list is slow, so typing is not held up by it;
// Api.call takes the answers to the requests the page sent before its
// scripts loaded. mobile.js and api.js carry it. (The page itself, never
// cached, sends Home's two requests straight after its top bar.)
// v110: every item on an inspection checklist takes a remark, written from
// the speech-bubble button at the end of its row, for the admin reviewing
// the lot. mobile.js and mobile_styles.css carry it.
// v111: each colour of a Warehouse Pool item has its own photo: every
// bucket card shows its colour's, or a camera, and an inspection checklist
// row shows the photo of the colour it draws on. mobile.js carries it.
// v112: the backup card on the status sheet no longer has a "Mirror" line;
// the Apps Script mirror is retired. mobile.js carries it.
// v113: the Items, inspection and Warehouse Pool cards show a 192 px copy of
// each photo instead of the whole one; the viewer still opens the whole
// photo. A camera photo is shrunk without decoding it at full size on the
// main thread; the inspection checklist takes one photo at a time and, when
// Android closes the app for the camera, reopens on that lot. mobile.js and
// mobile_styles.css carry it.
// v114: a long output or product name on a Production card wraps inside the
// card instead of running off its edge and scrolling the whole screen
// sideways, on the phone and in the tablet's card grid. mobile_styles.css
// carries it.
// v115: editing a process resends its saved Primary Axis and Dispatch
// Differentiator instead of blanking them, and says when only the desktop
// can set a missing Primary Axis. mobile.js carries it.
// v116: a photo taken on an inspection checklist shows on its row the
// moment it is shrunk, with a turning ring while it is sent, instead of
// after the upload and the server's copy. mobile.js and mobile_styles.css
// carry it.
// v117: a Rates screen for Admin and Super Admin under More > Lookup --
// search an item, size or vendor, and compare an item's vendors by their
// latest bill or PO, with every purchase's date. mobile.js,
// mobile_styles.css and mobile_views.html carry it.
// v118: an inspection photo that never reaches the server is said, and
// stays said -- the camera coming back with none, a failed upload (with
// Try again, sending the same photo), the app closed by the camera -- and
// noted on the server; the other cameras wait while one photo is saved; a
// thumbnail that will not load is tried again, then shows a reload sign,
// not a grey square; a tick no longer puts back a row's old photo.
// mobile.js and mobile_styles.css carry it.
// v119: Inspections has an "All" chip, every lot together whatever its
// stage, beside "To inspect", which it still opens on. mobile.js and
// mobile_views.html carry it.
// v120: a Materials List on the phone and tablet -- a contractor's lots on
// one day, every item added up -- from Production's Download / print, the
// More tab and search, printing desktop's one-page list. mobile.js,
// mobile_views.html, mobile_styles.css and print-templates.js carry it.
// v121: every Production card shows where the lot's inspection stands,
// as a tag under its status, kept current by the Inspections sheet.
// mobile.js and mobile_styles.css carry it.
// v122: the Materials List prints coloured items as matrices (a column per
// lot colour, a total per row), and the sheet lists each such item with its
// total and a line per colour. print-templates.js, mobile.js and
// mobile_styles.css carry it.
// v123: the Materials List prints 35% larger, takes the fewest pages at the
// largest type when one page is not enough, and is no longer shrunk by the
// wide-table density tiers (MApp.Print.columnCount skips a page marked
// data-fits-itself). print-templates.js and mobile.js carry it.
// v124: on a tablet the inspection checklist is tiles, one per item, with
// its photo, its name and a tick line per colour (getInspection's row and
// tag); the Production list filters by inspection tag. mobile.js,
// mobile_styles.css and mobile_views.html carry it.
// v125: the inspection tiles are one per row, grouped by item -- name,
// colour as subtitle, stock as caption -- and a Tiles | List switch over
// the checklist keeps the inspector's choice on the device. mobile.js and
// mobile_styles.css carry it.
// v126: a Production Sheet groups two colour pairs' sticker sets part by
// part (Backrest with Backrest), not by the order each pair's lines were
// saved in, and no row joins two sizes. mobile.js carries it.
// v127: a saved lot's colours open where the lot counted them, a frame
// colour under "Other" can be put in the frame section, kits are never a
// lot's quantity, and the Vendor Ledger's running balance follows the order
// of its rows. mobile.js and print-templates.js carry it.
// v128: an edit keeps what its form doesn't show, could not load or no longer
// offers (a Labor Job bill stays one, a dispatch keeps its rates), and a save
// over a record someone else has changed since is refused. A save sent again
// after a lost reply is stored once. A filled-in size goes with the item it
// was filled in for. mobile.js, api.js and offline-cache.js carry it.
// v129: an item's "Used in Processes" sends back only what was changed, with
// the unit and the remarks it has. The Users list shows no button for what only
// a Super Admin may do, and changing the password says what happens to the
// person's other devices. mobile.js carries it.
// v130: a shared phone sends waiting entries only in the name of who made them.
// Offline returns, lots and dispatches count from when they were made. What
// the server warns about is shown until it is read, a half-filled line is
// named, a dispatch lists the client's orders, goods can be returned from the
// Warehouse Pool, and a pool count that agrees can be recorded. mobile.js,
// offline-cache.js and print-templates.js carry it.
// v131: the Vendor Ledger lists wastage logged against the vendor. mobile.js
// and print-templates.js carry it.
// v132: saving a process whose output item name was changed asks first, and
// says which lots, stock and recipes would be renamed with it. mobile.js
// carries it.
// v133: a frame that two mudguard colours name (Purple-Wine) ticks the one
// earlier lots kept and says so under it; a mudguard changed, left out or
// added by hand leaves the other frames' own alone; and the form asks before
// saving a lot whose mudguards or rims are missing or do not add up to it.
// mobile.js carries it.
// v134: the colours of Pending and In Progress lots are offered to the next
// stage's lot, with how many are pending beside what is available. mobile.js
// and mobile_styles.css carry it.
// v135: the Materials List puts each item in one place, from its own pool
// bucket, with a box to tick at every quantity and a Checked by line.
// mobile.js and print-templates.js carry it.
// v136: Production opens on the list this phone already has and swaps in the
// new one when it lands; the list comes without every lot's materials
// (getProductionList), and the phone keeps those of open and recent lots.
// mobile.js and offline-cache.js carry it.
// v137: a stack of PDFs too long for one request is made over several. A list
// that has not changed since it was read is not sent again. mobile.js and
// api.js carry it.
// v138: the company's name, address and GSTIN come from its settings and no
// longer from the scripts. print-templates.js and mobile.js carry it.
// v139: tidying up. print-templates.js carries it.
const CACHE_NAME = 'erp-mobile-shell-v139';

// The shell's own scripts and stylesheet carry ?v=<n>, matching what
// pages.py renders into mobile.html (it reads this same CACHE_NAME, so
// there is one number to bump, and CI already gates on bumping it).
//
// This is what stops a deploy serving NEW HTML against OLD JavaScript. The
// two halves are cached differently: navigations are network-first, so the
// markup updates the instant it deploys, while /static/erp/* is cache-first
// with no revalidation, so the script does not. An installed phone would
// then run new markup through a script that had never heard of it -- which
// is exactly how one good deploy presented as four separate bugs (a dead
// add-bill form, missing charts, a missing threshold editor, "modules not
// up to date"), for as long as the operator left the reload prompt
// unanswered.
//
// With the query string, new HTML asks for a URL the old cache cannot
// satisfy: it misses, goes to the network, and HTML and script are in step
// on the very first load. Precached here under the SAME versioned URLs so
// offline keeps working -- a bare '/static/erp/mobile.js' would never be
// requested again, and caching it would just fill the cache with a file
// nothing asks for.
const ASSET_V = (CACHE_NAME.match(/-v(\d+)$/) || ['', '0'])[1];

// Imported AFTER the version is known, and under it, so a background-sync
// replay runs the same api.js the page does. These are ordinary HTTP
// requests and can sit in the browser's own cache -- a worker quietly
// replaying the outbox through a stale api.js is the same class of bug as
// the stale mobile.js, and harder to notice because no page is open.
importScripts(
  `/static/erp/offline-cache.js?v=${ASSET_V}`,
  `/static/erp/api.js?v=${ASSET_V}`
);

const PRECACHE_URLS = [
  '/erp/mobile/offline.html',
  `/static/erp/api.js?v=${ASSET_V}`,
  `/static/erp/offline-cache.js?v=${ASSET_V}`,
  `/static/erp/print-templates.js?v=${ASSET_V}`,
  `/static/erp/mobile.js?v=${ASSET_V}`,
  `/static/erp/mobile_styles.css?v=${ASSET_V}`,
  '/static/erp/icons/icon-192.png',
  '/static/erp/icons/icon-512.png'
];

// The offline shell is useless without these two: the page the fetch handler
// falls back to, and the stylesheet that makes it legible. Everything else in
// PRECACHE_URLS is an optimisation -- absent from the cache, the fetch handler
// simply fetches it on demand and caches it then.
//
// Must name the SAME versioned URL that PRECACHE_URLS uses. The check below
// is an exact-string membership test against the list of failures, so an
// unversioned entry here would silently never match -- turning the critical
// guard into a no-op and letting a worker activate with no stylesheet.
const CRITICAL_URLS = [
  '/erp/mobile/offline.html',
  `/static/erp/mobile_styles.css?v=${ASSET_V}`
];

// One request per URL instead of cache.addAll (REL-002).
//
// addAll is atomic: a single 404, a single dropped connection, and the whole
// promise rejects, install fails, and the service worker never activates --
// so the app has NO offline support at all. Silently, because nothing
// surfaces a failed install to the user, and intermittently, because it
// depends on the network at the moment of install. With ~45 URLs in the list
// the chance of one failing is not small, and the failure mode is total.
//
// allSettled instead, so one missing font costs that font rather than the
// entire offline shell. The critical few are then checked explicitly: if
// THOSE failed there is nothing worth activating, and rejecting lets the
// browser retry the install later rather than leaving a worker in place that
// cannot do its job.
function precache(cache) {
  return Promise.allSettled(
    PRECACHE_URLS.map(url => cache.add(url).catch(error => {
      console.warn('[mobile-sw] precache failed:', url, error && error.message);
      throw error;
    }))
  ).then(results => {
    const failed = PRECACHE_URLS.filter((_url, i) => results[i].status === 'rejected');
    if (failed.length) {
      console.warn(`[mobile-sw] ${failed.length}/${PRECACHE_URLS.length} assets not precached`);
    }
    const missingCritical = failed.filter(url => CRITICAL_URLS.includes(url));
    if (missingCritical.length) {
      throw new Error('critical assets missing from precache: ' + missingCritical.join(', '));
    }
    return failed;
  });
}

// No skipWaiting() here any more. It used to activate a new worker the
// moment it finished installing, which swapped the cached assets out from
// under a page that was already running -- while an operator had a
// half-filled Log Lot form open, with no signal that anything had changed.
// The new worker now waits, the page offers a reload when the operator is
// between tasks, and skipWaiting only happens when they accept.
self.addEventListener('install', event => {
  // The trailing `-> undefined` matters: precache() resolves to the LIST
  // of assets that failed, which is useful to its callers but must not
  // become what waitUntil settles with. skipWaiting() used to swallow it
  // here by accident; now that it is gone, this does it on purpose.
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(precache)
      .then(() => undefined)
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;

  // Never intercept mutations or RPC calls -- ERP data is always live.
  if (req.method !== 'GET') return;

  // Full-page navigations: network-first, fall back to the cached
  // offline page only when the network is genuinely unreachable.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('/erp/mobile/offline.html'))
    );
    return;
  }

  // Same-origin static shell assets: cache-first, filling in anything
  // not already precached.
  const url = new URL(req.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/static/erp/')) {
    event.respondWith(
      caches.match(req).then(cached => {
        if (cached) return cached;
        return fetch(req).then(res => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
          }
          return res;
        });
      })
    );
    return;
  }

  // Everything else (RPC endpoints, third-party CDN assets, other app
  // routes) -- let the browser handle it normally, untouched.
});

// ── Background Sync (Phase 6 Item 4) ──────────────────────────────────
// The page hands over its CSRF token (it has a `document` to read the
// meta tag from; this worker doesn't) right after registering/activating
// this worker -- see mobile.js's MApp.Outbox._sendCsrfToken(). Stored via
// Api.setCsrfToken so _request() in the imported api.js picks it up on
// every call this worker makes.
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'csrf-token') {
    Api.setCsrfToken(event.data.token);
  }
  // Sent by MApp.Update when the operator accepts the reload prompt. This
  // is the only route to activation now that install() no longer calls it.
  if (event.data && event.data.type === 'skip-waiting') {
    self.skipWaiting();
  }
});

// Fires once connectivity is back, possibly long after the page that
// queued the outbox entry has closed (mobile.js's
// MApp.Outbox.requestSync() arms this tag every time something is
// enqueued). Mirrors MApp.Outbox.flush()'s own loop -- same
// network-vs-HTTP error classification, same "one bad entry doesn't
// block the rest" behavior -- but reimplemented here rather than shared,
// since flush() also does DOM/toast work (MApp.Toast, MApp.Shell.current)
// that has no meaning in a worker with no page open.
self.addEventListener('sync', event => {
  if (event.tag === 'outbox-flush') {
    event.waitUntil(flushOutboxInBackground());
  }
});

// A phone is shared: only the entries of whoever is signed in now are sent
// (Api.session), and the others wait for their owner. Asking also gives this
// worker a token. The one the page handed over is gone once the browser has
// stopped the worker, which it does within a minute of the app being closed.
async function flushOutboxInBackground() {
  if ((await OfflineCache.outbox.listPending()).length === 0) return;
  const session = await Api.session();
  if (!session) return;
  const pending = await OfflineCache.outbox.listPending(session.userId);
  // Entries the server answered, either way -- see the notice below.
  let settled = 0;
  for (const entry of pending) {
    let res;
    try {
      res = await Api.mutateWithId(entry.method, entry.mutationId, ...entry.args);
    } catch (err) {
      if (err && (err.isNetworkError || err.isAuthError)) {
        // Still offline, or signed out by now -- stop here, leave the rest
        // pending for the next sync event or the next start of the app.
        break;
      }
      // A real HTTP-level failure -- not safe to retry blindly. Marked
      // unanswered, so that a Retry carries the same mutation id.
      await OfflineCache.outbox.markFailed(entry.id, err.message, true);
      settled += 1;
      continue;
    }

    if (res && res.success) {
      await OfflineCache.outbox.markSaved(entry.id, res.message);
    } else {
      await OfflineCache.outbox.markFailed(entry.id, res && res.message);
    }
    settled += 1;
  }

  // Let any open page(s) know, so an on-screen badge/list reflects this
  // background replay immediately instead of only on next visit/reload.
  // Only when something was replayed: the page redraws its screen on this
  // notice, and every start of the app arms a sync -- which, with nothing
  // queued, redrew whatever the operator had just opened.
  if (settled === 0) return;
  const clientsList = await self.clients.matchAll({ type: 'window' });
  for (const client of clientsList) {
    client.postMessage({ type: 'outbox-flushed' });
  }
}
