// Service worker for the desktop ERP shell. Served at /erp/sw.js (see
// app/erp/pages.py's service_worker route) so its default scope covers
// /erp/*.
//
// Deliberately narrow scope for this round (Phase 5: PWA installability),
// per the project roadmap -- this is NOT the offline-with-sync system
// (that's Phase 6: IndexedDB read model, outbox/replay, conflict
// resolution). All this does is:
//   1. Make the app installable (a fetch handler + a manifest are both
//      required for Chrome/Lighthouse's installability criteria).
//   2. Precache the static shell assets (JS/CSS/icons) so they load
//      instantly on repeat visits.
//   3. Show a friendly offline.html instead of the browser's default
//      offline error page when a navigation fails with no network.
// RPC calls and any other dynamic/authenticated request are always
// network-only and never touched by this worker -- ERP data must never
// be served stale from a cache.

// v21: the 946 KB html2pdf bundle is gone, along with the post-activate
// warm step that existed solely to have it available offline. PDF export is
// now the browser's own print engine, which needs nothing cached. Installed
// workers must re-fetch so the stale bundle is evicted with the old cache.
//
// v22: styles.css and production.js changed (Per-Color Components table).
// Both are precached and served cache-first, so an already-installed worker
// would go on serving the old copies indefinitely -- a shell asset edit is
// only actually deployed once this name changes.
//
// v23: both changed again -- the per-color tables now compute their column
// widths and carry resize handles.
//
// v24: the fit now re-runs when the form becomes visible, which is the
// only moment an edited lot's table has a width to be fitted to.
//
// v25: the fit fills the form exactly instead of stopping at each
// column's max and leaving a band of dead space.
//
// v26: jQuery, Bootstrap, Bootstrap Icons, Select2, htm/preact, SortableJS,
// Chart.js and the webfonts moved out of the CDNs into static/erp/vendor/
// and joined the precache. Installed workers must re-fetch so the old shell,
// which points at cdn.jsdelivr.net and code.jquery.com, is evicted.
//
// v27: production.js changed twice -- the printed production sheet drops its
// Size and Narration columns, and item names now render on one line. Both
// are print-only changes with no visible effect in the app, which is exactly
// the kind of edit it is easy to ship without bumping this name and then
// wonder why the tablets still print the old layout.
//
// v28: production.js gained Pass 4 of the Per-Color Components row
// reconstruction -- rows for one physical part named once per colour variant
// now consolidate against the Color Master. This changes what the Lot form
// and the printed sheet look like, so an installed worker serving the old
// production.js would keep showing the fragmented tables. production.js and
// styles.css changed again in the same round: a matrix whose colour columns
// are ALL empty no longer collapses them, and a collapsed strip's label is
// angled rather than stacked vertically. Then two quantity fixes on the
// colour checklist (a sole non-primary colour takes the lot total; a colour
// on both a counting and a non-counting axis is no longer double-counted)
// and the Color Group / Sub-Group suffix on each axis heading.
// v29: the Work Order PDF's colour columns declared percentage widths that
// were CONTENT widths, so each column added its own padding and border on top
// of its share and five columns ran off the right edge of the page. A
// print-only fix with no visible effect in the app -- precisely the kind this
// name exists to get onto the tablets.
// v30: a sequence-1 process (one that consumes a pool item and produces
// colours of its own) now renders BOTH groups as pickable Primary axes
// instead of defaulting the consumed item's axis to primary and dumping the
// output's own colours into the non-counting bucket.
// v31: Production Sheet print header rebuilt (output item under the title at
// title size, Date/Lot #/Lot Qty stacked top-right, colours full width under
// the brand) and the table typography changed -- Required Qty up ~10%, item
// names bold. Print-only, so nothing looks different in the app: exactly the
// case this name exists for.
//
// v32: core.js gained App.OfflinePassword -- the standing banner shown to an
// account created by Google sign-in that has never set a password. Without
// the bump an installed client keeps the old core.js and the banner never
// appears, which is the one warning those users get before an internet
// outage, or the move to the factory LAN, locks them out entirely.
// v33: the offline-password banner gained a dismiss button, and the profile
// modal now hides the Current Password field for an account that has none
// (App.Profile.applyPasswordMode). Both live in core.js, which is precached
// cache-first, so an installed client would otherwise keep a banner it
// cannot close and a field it cannot fill in.
// v34: that banner is now pinned to the top rather than sitting in the
// document above a sticky header, where the app scrolling itself down to the
// restored tab carried it off the screen on every single load -- it was only
// ever visible if you happened to scroll back to the very top. styles.css is
// precached too, and the fix needs both files.
// v36: core.js gained the Activity Log tab's load branch and its four
// delegated actions (AUDIT-001). core.js is precached and served
// cache-first, so without the bump an installed admin client keeps the old
// copy: the sidebar entry renders from the server-side template and is
// therefore present, but showTab has no branch for it and the four
// data-action handlers do not exist -- the tab opens empty and its buttons
// do nothing. activity.js itself is deliberately NOT precached, for the same
// reason users.js is not: it is admin-only, and the fetch handler caches it
// on demand on the first admin visit.
// v37: production.js fixes the Create/Edit Production Lot form's Color
// Sub-Group columns (every cell scaled to 0, the column pruned away when its
// name repeated a checked color's, and the bucket's own words deleted out of
// its items' names), and core.js stops the record-nav shortcut throwing on a
// synthetic keydown that carries no `key`. Both are precached and served
// cache-first, so without the bump an installed client keeps running the old
// copy no matter how many times the server restarts or the page is reloaded
// -- which is exactly how the sub-group fixes first appeared to have had no
// effect at all.
// v38: production.js's POOL item pickers now list live Warehouse Pool
// BUCKETS (item + color + available qty) instead of bare item names, and
// carry the picked bucket through to the saved component as poolColor.
// Precached and cache-first, so without the bump an installed client keeps
// picking bare item names and silently attributes every off-color pool
// draw to the lot's own color.
// v39: the Production Sheet's per-colour cells now print the Warehouse
// Pool bucket a POOL component was drawn from, which is the one row on the
// sheet whose colour was never evident from its own name.
// v40: the WIP pipeline splits Pending from In Progress and gains a
// per-stage stacked column chart. dashboard.js and styles.css are both
// precached, and v39 has already shipped, so they need their own bump.
// v41: narration is a derived, read-only projection of Items Master --
// production.js and process.js stop treating it as identity or as an input
// on an ITEM row, and resolve it live instead of falling back to a stale
// stored copy. Both are precached.
// v42: the WIP pipeline's ranked lists became card grids. dashboard.js and
// styles.css are both precached, and v41 has already been committed.
// v43: the Users tab gained Super Admin-only bulk deactivation. This is the
// v36 failure mode exactly, and it was reported as "there's no deactivate
// bulk button when multiple selections are done": navigations are
// network-first, so the SERVER-rendered half of the feature arrives fresh --
// the header select-all checkbox and the Deactivate Selected button are both
// in the DOM -- while /static/erp/* is cache-first and never revalidated, so
// users.js is still the old copy with no per-row checkbox cell and no
// toggleSelectAll/onRowSelectChange/bulkDeactivate at all. The two halves of
// this feature come from two different renderers, and only the cached half
// went stale. core.js also changed (App.State.selectedUsers) and IS
// precached.
// v44: five Warehouse Pool fixes, all in stock.js. The ledger now resolves
// each lot's bucket through its Process (a per-lot output item name no
// longer hides the lot), matches COMPOSITE bucket colours by segment on
// both the credit and the debit leg, credits a lot to its composite bucket
// OR its bare-colour one but never both, and stops counting every manual
// correction twice (it was read from warehouse_pool_opening AND from the
// warehouse_pool_adjustments audit row that records the same event). The
// pool table also surfaces buckets stranded on a deleted process, which it
// previously rendered nowhere at all, and flags debit-only buckets apart
// from genuine shortfalls.
//
// The ledger itself then moved SERVER-side (getWarehousePoolLedger), which
// is what makes those five fixes the last of their kind: the browser no
// longer reimplements the pool's arithmetic, it renders the events the
// rebuild emits, so the closing balance equals Available Qty by
// construction rather than by two implementations agreeing. Verified
// against live data -- 1327 of 1327 buckets reconcile, where the best the
// client-side version reached was 700 of 758. stock.js is precached and
// cache-first, so without the bump an installed client keeps its own copy
// of the old ledger and calls none of this -- which would read as the
// fixes having had no effect.
// v45: the ledger modal rendered a REFUSED request as "No transaction
// history found for this bucket" -- {success:false} was folded into an
// empty list -- so a bucket with 19 real movements looked empty and the
// actual cause (a server predating getWarehousePoolLedger) stayed hidden.
// A refused call now surfaces its message with a retry.
// v46: /static/erp/ is stale-while-revalidate rather than cache-first with
// no revalidation, so a cached asset is refreshed by the next load instead
// of persisting until a CACHE_NAME bump wipes it. Four entries in this log
// (v32, v36, v37, v43) are the same incident -- a fix that shipped and had
// no effect because installed clients never refetched the file -- and the
// v44/v45 round hit it a fifth time. Bumps still matter for same-load
// delivery; this bounds a missed one to a single stale load.
// v47: the ledger modal called Api.call with its three arguments packed into
// one array. Api.call is variadic -- call(method, ...args) -- so the server
// received a single argument that happened to be a list, stringified it into
// an output item name no bucket has, and answered honestly with an empty
// ledger: HTTP 200, success true, zero rows, over a bucket holding 19 real
// movements. Its error path was also mis-called (tableError takes no colspan),
// so a genuine failure would have displayed "7" instead of a message.
// v48: the stranded-bucket banner only carries buckets that still hold a
// balance. A stranded bucket netting to zero has no stock to account for and
// nothing to correct, so listing it trains people to ignore the banner.
// v49: the WIP stage load is one chart of stacked columns, banded by
// Process Type. dashboard.js and styles.css are both precached, and the
// markup half arrives fresh (navigations are network-first) while the
// cached half is a load behind -- for this change that window renders the
// chart container with code that does not know it. Since v46 that heals
// itself on the following load rather than persisting, so this is not
// load-bearing the way v32/v36/v37/v43 were.
//
// v50: production.js -- a pool item with exactly one colour is now carried
// as a fixed input `poolColor` with colorGroup left COMMON, rather than
// having its colorGroup locked to that colour. The lot consumes it whatever
// it produces, so the lot's own colours must not gate it.
//
// The bump is late. That change rode into commit 2499f73e, whose subject
// says "apply ruff format across the tree": it was uncommitted work picked
// up by a `git add -A`, and that commit's own AST verification only walked
// .py files, so a .js logic change passed through it unexamined.
// scripts/check_sw_cache_bump.py caught it in CI, which is exactly the
// reason that check exists.
// v51: api.js and dashboard.js -- the dashboard no longer waits out its
// polling interval to show a change. Api.mutate dispatches an `app:mutation`
// event and the dashboard refreshes ~2 s later. The polling interval STAYS
// at 5 min: with the event in place it only has to catch other users'
// changes, and getDashboardData is on EXPENSIVE_RPC_METHODS, so shortening
// it would multiply full-table scans across every open tablet for data
// nobody asked for.
//
// Load-bearing, and in the plainest way: both halves are precached, so
// without this bump an installed tablet keeps the old api.js that dispatches
// no event and the old dashboard.js that listens for none. The change would
// reach nobody, which is the entire point of it.
//
// The two files always turn over together -- one cache, one bump -- so there
// is no window where a dispatcher meets a listener that predates it.
// v52: api.js, production.js, items.js, bom.js.
//
// api.js -- an expired session used to come back as the login PAGE at
// HTTP 200 (fetch follows Flask-Login's redirect silently), so res.json()
// threw `SyntaxError: Unexpected token '<'` and every caller reported a
// parse error instead of "you are signed out". api.js now treats a 401 as
// an auth error and refuses to parse any 200 that is not JSON.
//
// Load-bearing. api.js is precached and is the seam EVERY module's RPCs go
// through, so without this bump an installed tablet keeps the copy that
// parses the login page. The server half (create_app's unauthorized
// handler) ships regardless, which makes the mismatch harmless but also
// pointless: the tablet would show the old parse error against a server
// that is now answering it correctly.
//
// production.js / items.js / bom.js -- the item pickers searched the raw
// fields while DISPLAYING a formatted label ("Name [14 inch] · Black"), so
// typing an item exactly as the list showed it matched nothing and Select2's
// `tags: true` silently offered the typed text as a NEW item instead. The
// row then looked correct -- character-identical label -- while carrying a
// custom: name with the brackets inside it, and the lot saved a component
// naming an item that does not exist. Load-bearing for the same reason: a
// tablet on the old file keeps inventing those components.
// v53: the Production Lot Status chart is a pie rather than a doughnut.
// Cosmetic, and dashboard.js is precached, so a tablet on the old file
// simply keeps drawing the hole until the next load. Not load-bearing.
// v54: the Process WIP Pipeline is a doughnut of Process Type share
// rather than stacked columns per process. dashboard.js and styles.css are
// both precached and the markup half arrives fresh, so a tablet on the old
// pair renders the old chart until the next load -- cosmetic, and it heals
// itself. Not load-bearing.
// v55: the Production Sheet print template appends Narration in brackets
// after the Item Name, e.g. "SPOKE NIPPLE(Chrome Nipple)". production.js
// is precached, so without the bump an installed tablet keeps the old copy
// that omits narration from print. Cosmetic for the print output.
// v56: the Process WIP Pipeline is small multiples -- one doughnut per
// Process Type, its own processes as slices -- rather than stacked columns,
// and its slices carry the stage drill-down the columns used to. dashboard.js
// and styles.css are both precached and the markup half arrives fresh, so a
// tablet on the old pair renders the old chart until the next load.
// Cosmetic, and it heals itself. Not load-bearing.
// v57: a hand-entered Warehouse Pool correction now holds -- the server
// widens it until the typed figure is what the bucket has, instead of
// letting the colour-agnostic settlement drain part of it straight back
// out. stock.js patches the Produced column from the delta the server
// actually applied, which can exceed the difference on screen; the old
// copy patches it from the on-screen difference and gets it wrong until
// the next load. LOAD-BEARING: it misreports stock on screen.
// v58: the contractor ledger is paginated and gains a specific-dates
// window, and every other dated list gains one beside its existing
// exact-date filter. core.js, contractor.js, bill.js, po.js, issue.js,
// return.js, dispatch.js and production.js all changed and all are
// precached, so an installed client would render the new markup -- which
// comes from the server -- against old scripts with no filterByDateRange
// on them: two date inputs that do nothing. LOAD-BEARING.
// v59: the contractor ledger's Record a Payment form moves above the
// table, directly under the totals it changes -- below it, the operator
// scrolled past every lot on the account to reach it. Markup-only, but the
// ledger tab's partial is server-rendered while contractor.js is precached,
// so the pair has to move together.
// v60: the printed contractor ledger honours the date window the screen is
// filtered to, carries the opening balance in with it, and states its
// period. It printed the whole account regardless, so filtering to a month
// and pressing Print produced a document that did not match the screen --
// undetectably, since every row in it was real. contractor.js is
// precached. LOAD-BEARING: it misstates what a printed ledger covers.
// v61: the Production Sheet and the stock/pool pivot move into a new
// shared print-templates.js that BOTH shells load, so a document printed
// from a phone is the same document as one printed from a desk -- MApp
// was rendering a plain generic table where desktop rendered the designed
// sheet. stock.js and production.js now delegate, and the new file joins
// the precache list.
// v62: the date-range inputs are grouped and fixed-width. Dropped into
// the flex toolbars as bare .form-control elements they were width:100%
// each, so every one claimed a line and the Issued Stock toolbar rendered
// as a four-high stack with its action button stranded beside it. Markup
// only, but the partials are server-rendered while the scripts are
// precached, so the pair moves together.
// v63: the Production Sheet's real renderer moves into the shared
// print-templates.js, so the phone prints the same document a desk does --
// the per-colour matrix, the clustering and the one-page fit, not a
// simplified table. The second, abandoned builder is deleted so it cannot
// be reached for again. production.js keeps only the step that gathers
// what the sheet dialog is showing. LOAD-BEARING: it decides what the
// floor receives on paper.
// v64: the PO, the vendor bill and the delivery challan move into the
// shared print-templates.js, so both shells build one document each. The
// phone's own copies had drifted: it printed a vendor raw where this shell
// title-cases it, and it printed a GST delivery challan with no consignee
// address, no GSTIN and no HSN on any line. Desktop's output is byte-for-
// byte what it was -- the builders were moved, not rewritten -- but the
// bundles that call them changed, so the cache moves with them.
// v65: the Stock Issue Receipt, the Goods Return Note, the wastage entry
// and the contractor statement's body move into the shared
// print-templates.js, and inDateRange moves into api.js so both shells
// answer "is this row in the period" the same way. Desktop's output is
// unchanged -- the builders were moved, not rewritten.
// v66: the Item Ledger's assembler, and the billed/pending helpers it
// needs, move into print-templates.js. partials/print.html now defines
// the Bootstrap utilities the ledger templates use, scoped to
// .print-container -- a no-op here, where Bootstrap already says the
// same, and the only definition on a shell that does not load it.
// v67: the BOM cost sheet, the vendor ledger (both the assembler and the
// self-contained page) and the client ledger's three sections move into
// print-templates.js. Desktop's output is unchanged -- moved, not
// rewritten -- except the client sheet, which desktop never had as a page
// at all and still prints by copying its modal.
// v68: two arithmetic bugs in documents both shells print. The Item
// Ledger's rate comparison read `price` (per ENTERED unit) against the
// Item Master rate (per piece), showing a 144x price rise on anything
// bought by the Gross -- baseRate was on the wire all along and no client
// had read it. And the Vendor Ledger's pending figures were as-entered
// where the Item Ledger and every server calculation use base units.
// Both tables now say which unit they are in.
// v69: the opening balance on a date-filtered contractor statement was
// the account's FIRST transaction instead of what was carried in. The
// ledger comes back newest-first; the code walked it letting the last
// match win, on a comment that claimed chronological order. 2,500 where
// the real figure was 93,698, on every one of the four live accounts.
// v70: the Vendor Ledger and the PO ledger disagreed about what is
// pending on 148 rows. The vendor table aggregated a whole vendor's
// orders against their bills and subtracted once; the PO ledger and the
// server work per PO LINE. Now both work per line, and over-receipt is
// its own figure instead of a negative that cancelled a real shortfall.
// v72: a bill fulfils its order even when the narration drifted. Bill
// lines were matched to PO lines on PO + item + size + NARRATION, and
// narration is free text -- the PO says "", the bill says "SAREE GUARD"
// -- so 170 bill lines on the live data were attached to no order and 37
// POs sat in the wrong status. Where the exact line is missing, a bill now
// counts against the PO's ONLY line for that item + size. bill.js and
// print-templates.js mirror the server, identical on all 392 PO lines.
// (v71 is taken by the Stock Groups search fix being made alongside this.)
// v73: that Stock Groups fix -- it landed after v72, so v71 was never
// used. The Manage Items picker and the Low Stock preview matched the
// whole query as one string, so "jungle king 16" found nothing: name and
// size are separate fields. Each word now has to appear somewhere, in any
// order, like every other search in the app.
// v74: the Warehouse Pool breakdown dialog sizes to its table, up to 95% of
// the screen, instead of stopping at modal-lg's 800px and scrolling
// sideways. styles.css is precached; the markup half arrives fresh.
// v75: a secondary colour keeps the parts only it consumes. A "Red"
// mudguard auto-checked beside a "Red-White" frame lost its Per-Color
// column on the names alone, and with it "Mudguard Red" -- the lot saved
// with no mudguard consumed. Now such a column gives up only what a
// counting column already records (and any common part) and goes only if
// that leaves it empty; a quantity typed into it stays.
// v76: editing a bill no longer wipes its Ledger Remarks. openEditModal
// filled its fields with page-wide name= lookups, and the Vendor form --
// included ahead of the Bill partial -- has its own name="remarks", so a
// bill's remarks went there and Update Bill saved a blank over them.
// bill.js is precached; without the bump an installed client runs the old
// lookup for one more load, and one edit in it is enough to wipe a bill.
// v77: the Colors to Produce checklist saves what it shows. production.js
// sends the Primary group's key (the server counted a different group when
// two shared a label, and double-counted a sequence-1 lot), reopens a lot on
// the Primary it was saved with, redraws the allocation grid after "Select
// all" and a Primary change (and refuses a negative cell), pairs a secondary
// colour with every primary it names, keeps a typed component quantity, and
// sends each per-colour line's unit. styles.css marks a typed quantity. Both
// are precached; without the bump an installed tablet keeps the old form for
// one more load, and one save in it is enough to record the old totals.
// v78: the Process editor offers "merged" colour axes (pool axes paired by a
// Process Color Link) as Primary Axis choices. process.js dropped them, so a
// process with 2+ axes hid the picker while saveProcess still demanded a
// choice. process.js is precached; 8a33e2f7 shipped it without a bump.
// v79: the Stock, PO Ledger and Bill Ledger column titles are readable in
// the light theme again -- the sticky-header rule painted --bg-light (#fff)
// under .table-dark's white text -- and low-stock rows are a red tint with
// a red edge instead of near-black (which was all but invisible in dark).
// styles.css is precached; without the bump an installed client shows the
// blank header for one more load.
// v80: the UI audit's quick fixes. styles.css makes outline-warning/-info
// buttons readable (Bootstrap's were 1.6:1 and 1.9:1 on white), lays the
// dashboard's Quick Actions out as two sets with no empty slot, and gives
// the dark theme readable placeholders, dropdowns, input-group labels and
// .table-warning headers. dispatch.js spans Ready to Dispatch's loading row
// across all seven columns. Both are precached, and the matching markup is
// network-first, so without the bump an installed client pairs the new
// dashboard sets with the old grid rule for one load.
// v81: desktop documents can be shared, not only downloaded. print.js grows
// the share path (desktop had none); Issued Stock rows gain Download PDF and
// Share, PO rows Share (core.js routes the button), and Issued Stock, PO and
// Production lots a toolbar Share Selected; production.js adds Share to the
// Production Sheet and Work Order dialogs. items.js stops requiring a vendor
// name in the item dialog and keeps a vendor saved without a rate. All are
// precached and their markup is network-first, so without the bump an
// installed client renders the new buttons over scripts with no handler.
// v82: every list toolbar is one row -- search, a date button with quick
// picks, a ⇅ sort menu -- and column headers sort. core.js builds the date
// button (App.ListControls), styles.css draws it, and bill/po/return/issue/
// production/dispatch/client.js drop the "on this date" filter; Returns,
// Wastage, Issued Stock and PI / Estimates gain sorting, PI / Estimates a
// date filter. The markup is network-first, so without the bump an
// installed client pairs the new placeholders with a core.js that never
// fills them in.
// v83: the Return, Wastage and Issue Stock forms load Items Master before
// they open. Their item lists read it, and nothing on the Return tab or the
// Dashboard's Quick Actions loaded it, so the list came up empty. return.js
// and issue.js are precached, so without the bump an installed client keeps
// the empty list.
// v84: Download PDF and Share stop waiting. print.js gave a render no time
// limit, so a reply that never reached the page left the button spinning and
// disabled until the tab was reloaded; it now gives up, says the file did not
// arrive, and hands the button back. print.js is precached, so without the
// bump an installed client keeps the button that waits for ever.
// v85: Returns and Wastage are two sub-tabs of the Return tab, and wastage
// can be written off the Warehouse Pool -- the form gains a second table
// for processed items, the wastage note prints where a line came from, and
// Ready to Dispatch shows finished goods written off. return.js, core.js,
// dispatch.js and print-templates.js are precached, so without the bump an
// installed client pairs the new tab markup with a return.js that has no
// switchSubTab.
// v86: the dashboard's WIP cards sit under one heading per lot date, oldest
// first, instead of one card per stage merging every date. dashboard.js and
// styles.css are precached, so without the bump an installed client keeps
// drawing the merged cards from the new payload.
// v87: Download PDF and Share. A web page that arrives where the file should
// be (the login screen, after a session lapsed) is no longer saved or shared
// as the PDF; one failed request no longer switches Download and Share off
// for the tab; a single PO or Production Sheet keeps its frame; the
// Production Sheet asks the server to keep it on one page and prints with
// its own cell sizes; and Download PDF says "Preparing…" like Share. A
// refusal shows the server's own reason; a stack of POs is drawn by the one
// PO template; a Production Sheet's file name ends in its lot number. The PO
// and Production Sheet lose their bottom rule (the top one stays), and the
// Wastage popup gets the app's 6 mm page margins, so Chrome stops printing
// its own date, link and page number on it.
// print.js, po.js, production.js, return.js, core.js and styles.css are
// precached, so without the bump an installed client keeps the old behaviour.
// v88: a Warehouse Pool ledger's manual lines -- opening stock, corrections,
// recounts -- carry a delete button, and every delete (here or in the Add
// Opening Stock window) first says what the bucket will read afterwards,
// instead of claiming it falls by the entry's quantity, which a recount
// does not do. stock.js is precached, so without the bump an installed
// client keeps a ledger with no delete column.
// v89: a stock count is where an item's stock starts from. The Item Ledger
// shows each count as what was counted against the book, mutes every row a
// later count already holds ("inside the count"), and its stock table shows
// the last count instead of Initial Stock. print-templates.js is precached,
// so without the bump an installed client renders the new rows the old way.
// v90: a PO, bill, return, wastage or issue line starts in its item's Base
// Unit and changes unit only when the operator picks one; a line in another
// unit shows what it comes to ("= 28800 Pcs"), and a suggested rate is
// quoted in the line's unit. core.js, po.js, bill.js, return.js and issue.js
// are precached, so without the bump an installed client keeps defaulting
// to the Purchase Unit.
// v91: the header wraps instead of running off the right edge between 800
// and 1240px, where it hid the bell and the account menu, and its button
// labels appear from 1200px. styles.css is precached, so without the bump an
// installed client keeps the header that overflows. (planning-board.js is not
// precached; its ?v= in index.html moved to 6 for the touch-drag fix.)
// v92: Production > Inspections, where an admin reviews what floor
// inspectors checked, flagged and cleared, and sends a flagged lot back.
// inspection.js is new and precached; production.js opens the sub-tab.
// v93: the Dashboard's Audit button and report (audit_service.py). The
// button is in the server-rendered page, but what it calls lives in
// dashboard.js, which is precached -- without the bump an installed client
// shows the button and has nothing behind it.
// v94: Production > Inspections opens on "All" instead of "Needs attention",
// which stays empty until an inspector starts a lot -- on the first day an
// admin read that as the module missing. The filter's default lives in
// inspection.js, which is precached.
// v95: a lot is inspected on the desktop too, with the phone's checklist --
// a box per item, "Needs admin review" with remarks, Clear with the
// Production Sheet reconciliation, an admin clearing a partly ticked lot --
// and the list filters by stage (Partially checked, All checked, Needs
// review...). All of it is in inspection.js, which is precached; the
// dialog is full screen below 1400px, a tablet in either orientation.
// v96: the inspection dialog lays out in three parts -- the lot's details,
// the checklist, and "Needs admin review" in a panel of its own -- side by
// side from 1200px. inspection.js and styles.css are both precached.
// v97: a PO's status is a dropdown in the PO Ledger and Pending Orders --
// Completed for a partly received PO whose rest is never coming, Cancelled,
// and Reopen -- and each row shows what every item still has pending. A
// PO set by hand leaves Item Master's and the vendor's pending figures and
// the overdue-PO alert. With the PO audit: identical lines on one PO share
// their bills in order, a PO in two units totals each, and the vendor's
// pending list is in each PO's own unit, labelled. Editing a bill no longer
// loses its PO link: the match leaves the bill's own lines out (bill.js).
// po.js, api.js, core.js, vendors.js, bill.js and print-templates.js are
// precached.
// v98: a production lot can be received in parts. The Production Log shows
// each open lot's received and balance quantities, and a Receive button
// records what came back, colour by colour; marking a partly received lot
// Completed or Cancelled asks first. production.js is precached.
// v99: the inspection checklist shows each item's Items Master photo; a
// click shows it large (App.PhotoViewer, core.js), and an inspector can add
// or change the photo from the checklist. inspection.js, core.js and
// styles.css are precached.
// v100: the Audit report checks every module, each a chip that filters the
// findings to it; traces every ledger to where its entries must land; and
// lists the calculations and logic it found missing. dashboard.js is
// precached.
// v101: editing a lot or a dispatch keeps the rate it was saved with, so the
// Payable and Logistics Cost hints show that rate, and say so when the rate
// card differs. core.js, production.js and dispatch.js are precached.
// v102: a Labor Job bill asks whether to add its goods to the Warehouse Pool
// or keep it Ledger only, and the ledger shows which. bill.js, api.js and
// stock.js are precached.
// v103: Log Production Lot has an optional Lot Reference: a searchable
// dropdown of the related lots at the sequence before, with a side window to
// view one. Every dropdown takes typing as soon as it opens, and Escape in
// one closes the list, not the form around it. lot-reference.js, core.js,
// production.js and styles.css are precached.
// v104: a lot's connections show as tags on the Production Log, and a click
// opens the lot. On the Packing form, Fitting lots that look used up wait for
// a search instead of showing first. lot-reference.js, production.js and
// styles.css are precached.
// v105: a custom role sees only its own pages and no Dashboard, and rates,
// costs and money are for Admin and Super Admin: everyone else sees a dash and
// no way to start an entry that carries prices. api.js, core.js, dashboard.js,
// items.js and styles.css are precached.
// v106: Prices & amounts is a grant in the role editor, so a custom role can
// see amounts (Viewer) or also enter bills and POs (Editor). api.js, users.js
// and styles.css are precached.
// v107: the inspection checklist shows what is on hand for each item, in an
// In stock column. inspection.js is precached.
// v108: printing no longer sends Windows a page-sized picture per page (the
// body's faint background gradients, cleared in print), so a bulk print
// spools in moments; Share past ten files offers one joined PDF, and a file
// already made is shared without rendering it again. styles.css and print.js
// are precached.
// v109: every Warehouse Pool row of an inspection checklist can take a photo,
// and the Warehouse Pool shows and sets the same photo. inspection.js,
// stock.js and styles.css are precached.
// v110: the item list carries each photo's address, not the photo, and the
// Items list loads its thumbnails as they come into view. items.js is
// precached.
// v111: the Inspections list keeps the server's order (newest lot first)
// instead of re-sorting by stage, so a lot no longer jumps up the table the
// moment it is ticked. inspection.js is precached.
// v112: taps answer sooner -- the Items tab's orphan check is one pass, the
// hidden All Activity table is drawn only when opened, the dashboard paints
// before start-up work and keeps room for its stage chart. core.js, items.js,
// production.js and styles.css are precached.
// v113: the Item Ledger's Master Rate is per base unit, like the PO rate
// beside it (a spoke bought by the Gross read 144x cheaper), and Refresh from
// Items Master says it keeps a unit a component was recorded in.
// print-templates.js and production.js are precached; so is stock.js, whose
// inline count note now says a figure matching the book is recorded.
// v114: a session that lapsed under an open tab is renewed in place, instead
// of every call failing with "Your session has expired" until a reload; the
// smart alerts wait until the first screen has settled. api.js and core.js
// are precached.
// v115: a lot marked Completed after a stock count taken on its own date now
// comes off that count, and the Item Ledger says "completed after the
// count" on its row. print-templates.js is precached.
// v116: the Item boxes on Return Goods and Log Wastage (Items Stock and
// Warehouse Pool) search by keyword: every word typed, in any order, so
// "26 rim" finds Rim in size 26. core.js, return.js and styles.css are
// precached.
// v117: the Log Production Lot form loads Items Master and the product list
// itself, so its component pickers are no longer empty when it is opened
// from the Dashboard tile. production.js is precached.
// v118: "Now producing" and the allocation grid read a lot's colours the way
// the Warehouse Pool credits them: a Black rim stays on a Red-Black frame,
// in a lot of one frame colour or several. production.js is precached.
// v119: a rim (any pool colour) ticked while editing a lot is drawn from the
// Warehouse Pool at once, as on a new lot and on the phone, instead of only
// once its quantity was typed. production.js is precached.
// v120: in a lot opened for editing, a frame quantity changed in Colors to
// Produce moves the mudguard and rim rows that follow it, and their
// Warehouse Pool lines, as on a new lot and on the phone. production.js is
// precached.
// v121: a click on the sidebar shows the tab at once and fills it straight
// after, instead of holding the screen until it was filled; the Stock tab no
// longer lays out every Low Stock tile to show nine; Api.call takes the
// answer to a request the page sent before its scripts loaded. core.js,
// stock.js, styles.css and api.js are precached. (The page itself, which is
// never cached, now sends the Dashboard's request from its <head> and shows
// without a fade.)
// v122: every item on an inspection checklist has a Remarks box -- what is
// wrong with it, or what should change -- for the admin reviewing the lot,
// and the dialog before clearing shows each item's remark. inspection.js
// and styles.css are precached.
// v123: each colour of a Warehouse Pool item has its own photo -- every
// combination in a Process's breakdown shows its own, or a camera -- and an
// inspection checklist row shows the photo of the colour it draws on.
// stock.js, inspection.js and styles.css are precached.
// v124: the Dashboard's backup button is "Back up now": a checked database
// snapshot, with no Google Sheets export and no "Open Google Sheet" button
// after it. dashboard.js is precached.
// v125: changing the item on a Production lot's material line takes the
// picked item's own size, and keeps the recipe's unit only when the new item
// is kept in the same base unit, as the phone's Change does. production.js is
// precached.
// v126: lists show a 192 px copy of each photo (Items, the inspection
// checklist, the Warehouse Pool) instead of the whole one; the viewer still
// opens the whole photo. A photo is shrunk without decoding it at full size
// on the main thread, and the inspection checklist takes one photo at a
// time. core.js, items.js, inspection.js and stock.js are precached.
// v127: the inspection checklist reads in the dark theme -- a ticked row's
// item name was near-white on a pale green fill -- and its empty boxes, the
// progress track and helper text are visible. styles.css is precached.
// v128: an item's photo opens filling the window on the desktop too, from
// the Items list's thumbnail and from the item dialog's preview, as on the
// phone. items.js and styles.css are precached.
// v129: the Process form's Primary Axis picker follows the recipe on the
// form (previewProcessColorAxes), so it appears on a new process and after
// an edit adds a Pool row, whenever a save would ask for it. process.js is
// precached.
// v130: Production > Inspections comes in pages, and Production has a
// Materials List: a date and a contractor give everything that day's lots
// need, added up per Stock and per Warehouse Pool item, to print, save or
// share. materials-list.js is new and precached; inspection.js, core.js and
// print.js are precached.
// v131: the Materials List prints on one page, as the Production Sheet does:
// one header band (no address, no separate Date / Contractor row) and
// tables fitted to the page, two columns side by side when it is long.
// print-templates.js and materials-list.js are precached.
// v132: every lot on the Production Log shows where its inspection stands,
// as a tag under its status (Inspection Pending / partially complete /
// Needs admin review / Inspected), kept current by Production >
// Inspections. production.js and inspection.js are precached.
// v133: the Materials List prints coloured items as matrices, as the
// Production Sheet's Per-Color Components: a column per lot colour, the
// item's colour or pool bucket under each quantity, a total per row; small
// matrices and short lists pair up when the page needs the room.
// print-templates.js is precached.
// v134: the Materials List prints 35% larger (18px down to 11px, not 13 to
// 8), a list too long for one page takes the fewest pages at the largest
// type, and Print / Download no longer shrink it to 10px when a colour
// matrix is wide (the page is marked data-fits-itself, which
// App.Print.columnCount skips). print-templates.js and print.js are
// precached.
// v135: the Production Log's Status filter also filters by inspection tag
// (Inspection Pending, partially complete, Needs admin review, Inspected),
// in a group of its own. production.js and styles.css are precached.
// v136: a reopened lot's Per-Color Components table no longer pairs one
// colour pair's sticker with another part of the other pair's set (a
// RED-BLUE Backrest beside a PINK-PURPLE Chain Cover, under one Size), and
// no row joins two sizes. production.js is precached.
// v137: the Create/Edit Lot form's Per-Color Components and Per-Process
// Pool tables show under every quantity what its source holds (the Stock
// figure, or the colour's Warehouse Pool bucket), red when the lot needs
// more than that. production.js and styles.css are precached.
// v138: a saved lot's colours open where the lot counted them, a frame
// colour under "Other" can be put in the frame section, kits are never a
// lot's quantity, and every saved pool line is put back. The Vendor Ledger's
// running balance follows the order of its rows, and its bulk print and the
// stock list print the right totals. production.js and print-templates.js
// are precached.
// v139: an edit keeps what its form could not load or no longer offers, and a
// save over a record someone else has changed since is refused. A save sent
// again after a lost reply is stored once. A filled-in size, rate, unit or
// narration goes when its item or vendor does. The Warehouse Pool counts
// pieces, and Merge Duplicates merges only the pairs that are ticked.
// api.js, core.js and most of the tab scripts are precached.
// v140: the desktop no longer locks up while there are no POs or returns on
// file. Vendor bill, return and Correct Stock take part quantities, and PO and
// vendor bill save the rate the app fills in. Buttons work for a name with an
// apostrophe or quotes in it. core.js, stock.js, bill.js and most of the tab
// scripts are precached.
// v141: goods can be returned to a vendor from the Warehouse Pool, and a
// return, wastage or issue names a real item. The Vendor Ledger adds up in one
// unit and is read fresh. The stock import needs a Size column and lists the
// rows it can't read; Import Process converts units. A pool count that agrees
// can be recorded, and a new goods line on a bill starts at 18 % GST.
// return.js, print-templates.js and most of the tab scripts are precached.
// v142: the Vendor Ledger lists wastage logged against the vendor. A saved
// recipe opens with the rates and narrations it was saved with, today's rate
// beside them. vendors.js, bom.js and print-templates.js are precached.
// v143: saving a process whose Output Item Name was changed asks first, and
// says which lots, stock and recipes would be renamed with it. process.js is
// precached.
// v144: a frame that two mudguard colours name (Purple-Wine) ticks the one
// earlier lots kept and says so beside it; a mudguard changed, left out or
// added by hand leaves the other frames' own alone; and the form asks before
// saving a lot whose mudguards or rims are missing or do not add up to it.
// production.js is precached.
// v145: the colours of Pending and In Progress lots are offered to the next
// stage's lot, with how many are pending beside what is available.
// production.js and styles.css are precached.
// v146: the Materials List puts each item in one place, from its own pool
// bucket, with a box to tick at every quantity and a Checked by line; the
// Production Sheet's save keeps each colour's own item. print-templates.js
// and production.js are precached.
// v147: the Production tab opens on the list it already has and swaps in the
// new one when it lands, and reads a list without every lot's materials
// (getProductionList); a lot's own are read when it is opened or printed.
// production.js, core.js, dashboard.js and styles.css are precached.
// v148: a batch of PDFs too long for one request is made over several, with the
// count on the button. A list that has not changed since it was read is not
// sent again. api.js and print.js are precached.
// v149: the company's name, address and GSTIN come from its settings and no
// longer from the scripts. print-templates.js, print.js, core.js and the
// modules that print carry it.
// v150: tidying up. print-templates.js, process.js and stock.js are precached.
// v151: a stock issue, wastage or return dated more than a month back, or in
// the future, is asked about before it is saved. core.js, issue.js and
// return.js are precached.
// v152: the Production Log's action buttons stand on one line, as tall as the
// search box. styles.css is precached.
// v153: the Production tab shows its list without waiting for the items, the
// stock and every PO, vendor, bill and return. production.js, items.js and
// po.js are precached.
const CACHE_NAME = 'erp-shell-v153';

const PRECACHE_URLS = [
  '/erp/offline.html',
  '/static/erp/styles.css',
  '/static/erp/api.js',
  '/static/erp/print-templates.js',
  '/static/erp/core.js',
  '/static/erp/print.js',
  '/static/erp/dashboard.js',
  '/static/erp/vendors.js',
  '/static/erp/items.js',
  '/static/erp/po.js',
  '/static/erp/bill.js',
  '/static/erp/return.js',
  '/static/erp/stock.js',
  '/static/erp/process.js',
  '/static/erp/bom.js',
  '/static/erp/contractor.js',
  '/static/erp/inspection.js',
  '/static/erp/materials-list.js',
  '/static/erp/production.js',
  '/static/erp/lot-reference.js',
  '/static/erp/issue.js',
  '/static/erp/client.js',
  '/static/erp/dispatch.js',
  '/static/erp/icons/icon-192.png',
  '/static/erp/icons/icon-512.png',

  // Third-party libraries, self-hosted under /static/erp/vendor/ so they are
  // precacheable at all. While these were loaded from cdn.jsdelivr.net and
  // code.jquery.com the fetch handler below skipped them (it only caches
  // same-origin /static/erp/ URLs), so they were never in the offline shell:
  // an offline or LAN-without-internet device fetched no jQuery, and with no
  // jQuery none of the app's JavaScript ran at all. The page was blank, and
  // only on the devices whose HTTP cache had gone cold.
  '/static/erp/vendor/bootstrap-5.3.0.min.css',
  '/static/erp/vendor/bootstrap-5.3.0.bundle.min.js',
  '/static/erp/vendor/bootstrap-icons-1.11.3.min.css',
  '/static/erp/vendor/select2-4.1.0.min.css',
  '/static/erp/vendor/select2-4.1.0.min.js',
  '/static/erp/vendor/select2-bootstrap-5-theme-1.3.0.min.css',
  '/static/erp/vendor/jquery-3.6.0.min.js',
  '/static/erp/vendor/htm-preact-3.1.1.standalone.umd.js',
  '/static/erp/vendor/sortable-1.15.7.complete.esm.js',
  '/static/erp/vendor/google-fonts.css',
  // Chart.js is lazy-loaded by dashboard.js, but the dashboard is the landing
  // tab, so it is wanted on essentially every session. xlsx (880 KB) is
  // deliberately absent -- see the note at its loadScript() call in stock.js.
  '/static/erp/vendor/chart-4.4.0.umd.min.js',

  // Font files the two CSS files above reference. woff2 only: every browser
  // that can run a service worker supports it, so precaching the .woff
  // fallback as well would add 176 KB to every install for nothing. The
  // .woff is still on disk and the fetch handler would cache it on demand.
  '/static/erp/vendor/fonts/bootstrap-icons.woff2',
  '/static/erp/vendor/fonts/inter-latin-1.woff2',
  '/static/erp/vendor/fonts/inter-latin-ext-0.woff2',
  '/static/erp/vendor/fonts/oswald-latin-3.woff2',
  '/static/erp/vendor/fonts/oswald-latin-ext-2.woff2',
  '/static/erp/vendor/fonts/outfit-latin-5.woff2',
  '/static/erp/vendor/fonts/outfit-latin-ext-4.woff2'
];

// The offline shell is useless without these two: the page the fetch handler
// falls back to, and the stylesheet that makes it legible. Everything else in
// PRECACHE_URLS is an optimisation -- absent from the cache, the fetch handler
// simply fetches it on demand and caches it then.
const CRITICAL_URLS = ['/erp/offline.html', '/static/erp/styles.css'];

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
      console.warn('[sw] precache failed:', url, error && error.message);
      throw error;
    }))
  ).then(results => {
    const failed = PRECACHE_URLS.filter((_url, i) => results[i].status === 'rejected');
    if (failed.length) {
      console.warn(`[sw] ${failed.length}/${PRECACHE_URLS.length} assets not precached`);
    }
    const missingCritical = failed.filter(url => CRITICAL_URLS.includes(url));
    if (missingCritical.length) {
      throw new Error('critical assets missing from precache: ' + missingCritical.join(', '));
    }
    return failed;
  });
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(precache)
      .then(() => self.skipWaiting())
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
      fetch(req).catch(() => caches.match('/erp/offline.html'))
    );
    return;
  }

  // Same-origin static shell assets: STALE-WHILE-REVALIDATE. Serve the
  // cached copy immediately (so the shell still opens instantly and still
  // works offline), and refetch in the background every time so the cache
  // holds the current file by the next load.
  //
  // This was cache-first with NO revalidation, which meant an installed
  // client kept its copy of every /static/erp/ file indefinitely -- the only
  // thing that could dislodge it was a CACHE_NAME bump wiping the old cache.
  // A bump that was forgotten, or that landed in the same commit as the code
  // it was meant to ship, therefore stranded users on old JavaScript with no
  // way back short of unregistering the worker by hand. That is not a
  // hypothetical: v32, v36, v37 and v43 in the log below are all the same
  // incident, and the v44/v45 round hit it again -- a Warehouse Pool ledger
  // that had been fixed and verified server-side still rendered empty in the
  // browser, because the browser was running neither the old file nor the
  // new one but a cached copy from in between.
  //
  // Revalidating does NOT make the bump optional: the current load is still
  // served from cache, so a bump is what makes a fix land in the same load
  // rather than the one after. What it does is bound the damage -- a missed
  // bump now costs one stale load instead of stranding an installed client
  // indefinitely.
  const url = new URL(req.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/static/erp/')) {
    event.respondWith(
      caches.match(req).then(cached => {
        const revalidated = fetch(req).then(res => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
          }
          return res;
        });

        if (!cached) return revalidated;

        // Hold the worker alive until the refetch settles. Without this the
        // browser may terminate the SW as soon as the cached response is
        // returned, and the update it was the whole point of never lands.
        // The catch keeps a failed revalidation (offline, server down) from
        // rejecting waitUntil -- serving the cached copy is the correct
        // outcome there, not an error.
        event.waitUntil(revalidated.catch(() => {}));
        return cached;
      })
    );
    return;
  }

  // Everything else (RPC endpoints, third-party CDN assets, other app
  // routes) -- let the browser handle it normally, untouched.
});
