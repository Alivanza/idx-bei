/*
 * IDX Daily Screener receiver.
 *
 * SETUP:
 * 1. In your Google Sheet: Extensions > Apps Script.
 * 2. Delete whatever is in Code.gs and paste this whole file in.
 * 3. Set your shared secret as a SCRIPT PROPERTY, not in this source file: Project Settings
 *    (gear icon, left sidebar) > Script Properties > Add script property > name it
 *    SHARED_SECRET, value = the SAME string you put in config.json's "shared_secret" on
 *    your PC. This keeps the actual secret out of this file (which is tracked in your git
 *    repo) -- only the code that reads it lives here.
 * 4. Click Deploy > New deployment > select type "Web app".
 *    - Execute as: Me
 *    - Who has access: Anyone
 *    - Click Deploy, authorize when prompted, then copy the "Web app URL" it gives you.
 * 5. Paste that URL into config.json's "webapp_url" field on your PC.
 * 6. Re-run run_daily.ps1 once by hand to test -- check the Sheet updates.
 *
 * UPDATING THIS SCRIPT LATER: editing and Saving Code.gs does NOT push new code to an
 * already-deployed Web App -- Apps Script freezes whatever code was live at the last
 * "Deploy". After pasting an update in, go to Deploy > Manage deployments > pencil icon
 * on the existing deployment > set Version to "New version" > Deploy. That keeps the same
 * URL (no secret to update) but actually serves the new code to doPost callers.
 *
 * ONE-TIME EXTRA STEP (styling / guide tab):
 * The formatting below (colors, number formats, frozen headers) and the Guide tab are
 * applied by code, not by hand -- because every automated run calls .clear() on the data
 * tabs, any formatting you added manually in the Sheet UI would be wiped on the next run.
 * To see the Guide tab and the new formatting immediately (without waiting for tomorrow's
 * run), open Extensions > Apps Script, pick "buildGuideTab" from the function dropdown
 * (top toolbar, next to the bug icon), and click Run once. Everything else (the data
 * tabs) will pick up the new formatting automatically the next time doPost fires.
 *
 * LIVE_WATCH TAB: pulls a live(ish) price for each ticker currently in Shortlist via
 * the Sheets-native GOOGLEFINANCE() function -- NOT part of the Python/parquet pipeline,
 * purely spreadsheet formulas that recalculate on their own while the Sheet is open.
 * ~20 min delayed and not all smaller IDX tickers have data (GOOGLEFINANCE limitation,
 * not this script's) -- see the note written into the tab itself. Rebuilt every run
 * (buildLiveWatchTab), same as Guide; run it manually from the function dropdown too if
 * you want to see it without waiting for the next scheduled run.
 */

// The secret itself lives in this script's Script Properties (see SETUP step 3 above), not
// here in source -- this file is tracked in a git repo, and a hardcoded secret would end up
// in that repo's history the moment it's committed. getSharedSecret() returns null if the
// property was never set, which doPost() below treats as "reject everything" rather than
// silently comparing against undefined.
function getSharedSecret() {
  return PropertiesService.getScriptProperties().getProperty("SHARED_SECRET");
}

// Renamed from "Latest_Top8": row count hasn't been a fixed 8 since the per-sector cap was
// added (see Guide tab section 3) -- "Shortlist" describes what the tab actually holds.
// LEGACY_SHORTLIST_TAB_NAME exists only so getShortlistSheet() (below) can rename the
// existing tab in place on the first run after this update, instead of abandoning it and
// creating an empty new one.
var SHORTLIST_TAB_NAME = "Shortlist";
var LEGACY_SHORTLIST_TAB_NAME = "Latest_Top8";

// High20 sits between ATR14_pct and DistToHigh20 in every header list below: it's the raw
// 20-day-high price (IDR) that DistToHigh20 and ATRsBelowHigh are both computed FROM
// ((High20 - LastPrice)/High20 and (High20 - LastPrice)/ATR14 respectively) -- having the
// input next to its two derived/normalized outputs is what you'd want to rebuild either by
// hand. Inserting it shifts every column index after it by one in TOP_HEADERS,
// ALLPASSERS_HEADERS and ALLTICKERS_HEADERS -- see the updated setNumberFormat column
// indices in formatTop8Rows/writeAllPassers/writeAllTickers below, all changed to match.
// MEASURE_HEADERS (added 03/11/2026): measurement-only context columns computed by
// daily_screen.py. They feed NO filter, cap or ranking -- they are there to be read. Appended at
// the END of every tab that carries them (never inserted), so no existing column index moves:
// Live_Watch* reference Shortlist/All_Passers/All_Tickers by column letter (C/D/F), and
// Screen_Log has thousands of older rows under the narrower schema.
//   EntryDayExcess      stock return on the screen date minus ^JKSE's, a fraction (0.0375 = +3.75pp)
//   ATR14_capped_pct    ATR14 / price with each session's True Range capped at k x the 14-session median
//   ATR_SpikeShare      1 - capped ATR / ATR: the fraction of ATR14 that comes from outsized sessions
//   ATR_SpikeDays       sessions (of 14) whose True Range exceeded the cap
//   ATR_ticks           ATR14 in IDR / tick size at LastPrice; < 10 ticks = ATR is mostly tick rounding
//   ATR_LowConfidence   ATR_ticks < 10
//   ARA_price           the day's ARA ceiling: previous close +35%/+25%/+20% by band, rounded down to tick
//   ClosedAtARA         Close equals that ceiling (price fact only)
//   BookLockedAtARA     ...AND no offers left and a bid sitting at the ceiling (end-of-day book)
//   ARA_days_last5      sessions among the last 5 that closed at ARA
//   ATRsBelowHigh_capped (added 19/11/2026) (High20 - LastPrice) / capped ATR14 in IDR -- ATRsBelowHigh with the spike-capped ATR as
//                       the divisor. Diagnostic only: the F3 gate and the Shortlist ranking still use ATRsBelowHigh. Last in the block so no column moves.
var MEASURE_HEADERS = ["EntryDayExcess", "ATR14_capped_pct", "ATR_SpikeShare", "ATR_SpikeDays", "ATR_ticks",
                        "ATR_LowConfidence", "ARA_price", "ClosedAtARA", "BookLockedAtARA", "ARA_days_last5",
                        "ATRsBelowHigh_capped"];

var TOP_HEADERS = ["RunDate", "LastTradingDate", "Ticker", "Name", "Sector", "LastPrice", "LotCost",
                    "ADTV20", "ATR14_pct", "High20", "DistToHigh20", "ATRsBelowHigh", "BreakoutLast3", "Source"
                   ].concat(MEASURE_HEADERS);

// Screen_Log uses a DIFFERENT column order from TOP_HEADERS above: High20 is appended as the
// LAST column here instead of inserted between ATR14_pct and DistToHigh20. Reason: Shortlist
// (writeLatestTop8) calls sh.clear() and rewrites every cell on every run, so inserting
// High20 wherever reads best costs nothing there. Screen_Log is append-only history that
// already had thousands of rows written under the OLD 13-column schema before High20
// existed -- inserting a 14th field in the MIDDLE of that would silently shift every later
// field (DistToHigh20, ATRsBelowHigh, BreakoutLast3, Source) one column out from under its
// header for every pre-High20 row. Appending at the end instead means old rows just read
// blank for High20 (an honest "not computed for this row"), and nothing that was already
// correct moves. See getOrCreateScreenLogSheet() below for the one-time header migration
// this required on an existing Screen_Log tab.
// Screen_Log carries only EntryDayExcess from MEASURE_HEADERS (column 15, after High20): older rows
// were back-filled once from the price data; the other measurement columns live on the three
// "right now" tabs only.
var SCREENLOG_HEADERS = ["RunDate", "LastTradingDate", "Ticker", "Name", "Sector", "LastPrice", "LotCost",
                          "ADTV20", "ATR14_pct", "DistToHigh20", "ATRsBelowHigh", "BreakoutLast3", "Source",
                          "High20", "EntryDayExcess"];
var ALLPASSERS_HEADERS = ["RunDate", "LastTradingDate", "Ticker", "Name", "Sector", "LastPrice",
                           "ADTV20", "ATR14_pct", "High20", "DistToHigh20", "ATRsBelowHigh", "BreakoutLast3",
                           "IncludedInShortlist"].concat(MEASURE_HEADERS);
var ALLTICKERS_HEADERS = ["RunDate", "LastTradingDate", "Ticker", "Name", "Sector", "LastPrice",
                           "ADTV20", "ATR14_pct", "High20", "DistToHigh20", "ATRsBelowHigh", "BreakoutLast3",
                           "F1_Liquidity", "F2_PriceRange", "F3_VolMomentum", "F4_NotZeroTradeFlag",
                           "F5_NoPendingCA", "PassesAll", "IncludedInShortlist"].concat(MEASURE_HEADERS);
var SECTOR_HEADERS = ["RunDate", "Sector", "Universe", "Passed", "Shortlisted", "PassRate"];
// MissDistance (added 03/11/2026): relative shortfall against the ONE filter the ticker failed, so
// the tab is ordered closest-to-passing first. Blank for binary filters (F4/F5), which sort last.
var NEARMISS_HEADERS = ["RunDate", "Ticker", "Name", "ADTV20", "FailedFilters", "MissDistance", "MissDetail"];

// The MEASURE_HEADERS values for one record, in header order (null -> blank cell).
function measureValues(r) {
  return [r.EntryDayExcess, r.ATR14_capped_pct, r.ATR_SpikeShare, r.ATR_SpikeDays, r.ATR_ticks,
          r.ATR_LowConfidence, r.ARA_price, r.ClosedAtARA, r.BookLockedAtARA, r.ARA_days_last5,
          r.ATRsBelowHigh_capped];
}

// Number formats for the MEASURE_HEADERS block starting at column `firstCol`.
function formatMeasureColumns(sh, startRow, numRows, firstCol) {
  if (numRows <= 0) return;
  sh.getRange(startRow, firstCol + 0, numRows, 1).setNumberFormat("0.00%");   // EntryDayExcess
  sh.getRange(startRow, firstCol + 1, numRows, 1).setNumberFormat("0.00%");   // ATR14_capped_pct
  sh.getRange(startRow, firstCol + 2, numRows, 1).setNumberFormat("0%");      // ATR_SpikeShare
  sh.getRange(startRow, firstCol + 3, numRows, 1).setNumberFormat("0");       // ATR_SpikeDays
  sh.getRange(startRow, firstCol + 4, numRows, 1).setNumberFormat("0.0");     // ATR_ticks
  sh.getRange(startRow, firstCol + 6, numRows, 1).setNumberFormat("#,##0");   // ARA_price
  sh.getRange(startRow, firstCol + 9, numRows, 1).setNumberFormat("0");       // ARA_days_last5
  sh.getRange(startRow, firstCol + 10, numRows, 1).setNumberFormat("0.00");   // ATRsBelowHigh_capped
}

// Column colors used consistently across tabs.
var HEADER_BG = "#1f3864";
var HEADER_FONT = "#ffffff";
var SECTION_BG = "#d9e2f3";
var BORDER_COLOR = "#cccccc";

function doPost(e) {
  // Diagnostic breadcrumb (01/12/2026): proves the request reached the script, before any parsing.
  try { PropertiesService.getScriptProperties().setProperty("DIAG_DOPOST_ENTRY", new Date().toISOString() + " len=" + (e && e.postData ? e.postData.length : "n/a")); } catch (e0) {}
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return ContentService.createTextOutput("Bad JSON: " + err).setMimeType(ContentService.MimeType.TEXT);
  }

  var expectedSecret = getSharedSecret();
  if (!expectedSecret || body.secret !== expectedSecret) {
    return ContentService.createTextOutput("Forbidden: bad secret").setMimeType(ContentService.MimeType.TEXT);
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // One-time historical pull (backfill_screen_log.py): a batch of past-day results, each
  // shaped exactly like a normal daily body. Only Screen_Log is historical -- Shortlist /
  // All_Passers / Sector_Breakdown / Run_Info describe "right now" and are intentionally
  // left untouched here; the next real (Source="Live") doPost will populate those normally.
  if (body.mode === "backfill") {
    var runs = body.runs || [];
    var skippedLive = appendToLogBulk(ss, runs);
    return ContentService.createTextOutput(
      "OK backfill: " + (runs.length - skippedLive.length) + " day(s) written to Screen_Log" +
      (skippedLive.length ? "; SKIPPED " + skippedLive.length + " day(s) that already have Source=Live rows: " + skippedLive.join(", ") : "")
    ).setMimeType(ContentService.MimeType.TEXT);
  }

  // One-off (backfill_entry_day_excess.py): write EntryDayExcess into EXISTING Screen_Log rows only.
  // Matches on (LastTradingDate, Ticker); appends, deletes and re-sorts nothing; touches no other column.
  if (body.mode === "screenlog_ede") {
    var filled = fillScreenLogEntryDayExcess(ss, body.ede || {});
    return ContentService.createTextOutput("OK screenlog_ede: " + filled + " Screen_Log row(s) filled")
      .setMimeType(ContentService.MimeType.TEXT);
  }

  // One-time historical pull for Daily All Tickers (backfill_daily_prices.py): a chunk of
  // full-universe OHLCV rows for one or more trading days. Mirrors the "backfill" branch
  // above -- deliberately does not touch Shortlist/Screen_Log/All_Passers/etc.
  if (body.mode === "prices_init") {
    var priceRows = body.rows || [];
    appendDailyPricesInit(ss, priceRows);
    return ContentService.createTextOutput(
      "OK prices_init: " + priceRows.length + " row(s) appended to " + DAILY_PRICES_TAB_NAME
    ).setMimeType(ContentService.MimeType.TEXT);
  }

  // Ongoing daily update for Daily All Tickers (daily_screen.py's post_daily_prices()): one
  // trading day's full-universe OHLCV, posted alongside (not instead of) the normal screen
  // payload below.
  if (body.mode === "prices_daily") {
    var dailyRows = body.rows || [];
    var dailyPath = appendDailyPrices(ss, dailyRows, body.date);
    return ContentService.createTextOutput(
      "OK prices_daily (" + body.date + "): " + dailyRows.length + " row(s) written to " + DAILY_PRICES_TAB_NAME +
      " [" + dailyPath + "]"
    ).setMimeType(ContentService.MimeType.TEXT);
  }

  // First-write-wins for Live posts (26/11/2026). A Live post whose last_trading_date is not
  // strictly later than the latest date already posted as Live is refused: nothing is written
  // to ANY tab (Shortlist, Screen_Log, All_Passers, Run_Info... all describe "the latest Live
  // run"). This stops a stale re-run (e.g. the Action on old data, run #70 of 25/11) from
  // deleting and re-appending an earlier day's rows. To deliberately re-run a date, lower the
  // marker first from the editor: resetLastLiveDate("YYYY-MM-DD") with the day BEFORE it.
  var lastLive = getLastLiveDate(ss);
  if (lastLive && String(body.last_trading_date) <= lastLive) {
    return ContentService.createTextOutput(
      "SKIPPED live post: last_trading_date " + body.last_trading_date + " <= latest Live date " + lastLive +
      " (first-write-wins). Nothing written."
    ).setMimeType(ContentService.MimeType.TEXT);
  }

  // Diagnostic (01/12/2026): same steps, same order, same marker rule as before; each step is
  // recorded in Script Property DIAG_LIVE_PROGRESS before it runs, and an exception is caught,
  // stored in DIAG_LIVE_ERROR and returned as text (HTTP 200, starts with "ERROR") instead of
  // a bare failure. A failed step still does NOT advance the marker.
  var step = "start";
  var props = PropertiesService.getScriptProperties();
  var steps = [
    ["writeLatestTop8", function () { writeLatestTop8(ss, body); }],
    ["appendToLog", function () { appendToLog(ss, body); }],
    ["writeAllPassers", function () { writeAllPassers(ss, body); }],
    ["writeAllTickers", function () { writeAllTickers(ss, body); }], // full universe, pass+fail -- see its own comment; live-run only
    ["writeSectorBreakdown", function () { writeSectorBreakdown(ss, body); }],
    ["writeNearMisses", function () { writeNearMisses(ss, body); }],
    ["writeMeta", function () { writeMeta(ss, body); }],
    ["buildGuideTab", function () { buildGuideTab(ss); }], // static content, cheap to rebuild -- keeps it in sync with this script
    ["buildLiveWatchTab", function () { buildLiveWatchTab(ss); }], // formulas only, re-pointed at today's Shortlist rows each run
    ["buildLiveWatchPassersTab", function () { buildLiveWatchPassersTab(ss); }], // same idea, sourced from All_Passers instead
    ["buildLiveWatchAllTickersTab", function () { buildLiveWatchAllTickersTab(ss); }] // same idea again, capped to the top-100-by-ADTV20 of All_Tickers
  ];
  var t0 = new Date().getTime();
  try {
    for (var si = 0; si < steps.length; si++) {
      step = steps[si][0];
      try { props.setProperty("DIAG_LIVE_PROGRESS", body.last_trading_date + " reached " + step + " at +" + (new Date().getTime() - t0) + "ms"); } catch (e1) {}
      steps[si][1]();
    }
    step = "setLastLiveDate";
    // Marker is set only after every write above succeeded, so a run that died half-way (timeout)
    // can be retried: the marker still points at the previous day and the retry is accepted.
    setLastLiveDate(body.last_trading_date);
    try { props.setProperty("DIAG_LIVE_PROGRESS", body.last_trading_date + " COMPLETED in " + (new Date().getTime() - t0) + "ms"); } catch (e2) {}
  } catch (err) {
    var emsg = "ERROR in live post at step '" + step + "' (last_trading_date " + body.last_trading_date + ", +" +
      (new Date().getTime() - t0) + "ms): " + err + (err && err.stack ? "\n" + err.stack : "");
    try { props.setProperty("DIAG_LIVE_ERROR", new Date().toISOString() + " " + emsg.slice(0, 8000)); } catch (e3) {}
    return ContentService.createTextOutput(emsg).setMimeType(ContentService.MimeType.TEXT);
  }

  return ContentService.createTextOutput("OK").setMimeType(ContentService.MimeType.TEXT);
}

function getOrCreateSheet(ss, name) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  return sh;
}

// One-time migration for the Latest_Top8 -> Shortlist rename: if "Shortlist" doesn't exist
// yet but the pre-rename "Latest_Top8" tab does, rename that tab in place rather than
// creating a fresh "Shortlist" tab and leaving "Latest_Top8" behind as an orphaned, stale
// duplicate -- this preserves the tab's position among the others and anything (a pinned
// color, a link, a filter view) pointed at that same sheet object. After the first run
// following this update, LEGACY_SHORTLIST_TAB_NAME no longer exists, so this is a no-op on
// every later call.
function getShortlistSheet(ss) {
  var sh = ss.getSheetByName(SHORTLIST_TAB_NAME);
  if (sh) return sh;
  var legacy = ss.getSheetByName(LEGACY_SHORTLIST_TAB_NAME);
  if (legacy) {
    legacy.setName(SHORTLIST_TAB_NAME);
    return legacy;
  }
  return ss.insertSheet(SHORTLIST_TAB_NAME);
}

// ---- Shared formatting helpers -------------------------------------------------

function styleHeaderRow(sh, numCols) {
  sh.getRange(1, 1, 1, numCols)
    .setFontWeight("bold")
    .setBackground(HEADER_BG)
    .setFontColor(HEADER_FONT)
    .setVerticalAlignment("middle");
  sh.setFrozenRows(1);
}

function borderRange(range) {
  range.setBorder(true, true, true, true, true, true, BORDER_COLOR, SpreadsheetApp.BorderStyle.SOLID);
}

// Forces a column to Plain Text ("@") BEFORE values are written into it. Must run before
// setValues(), not after: Sheets decides whether a string like "TRUE" is text or a boolean
// at WRITE time, from the target cell's format. Applying "@" afterwards (as the
// format*Rows() helpers below do for dates/numbers) is too late -- the cell has already
// been coerced. Root cause of the Triniti Dinamik Tbk. bug: its real IDX ticker is the
// literal string "TRUE", which Sheets stored as the boolean TRUE in every tab that wrote
// r.Ticker through a General-format cell (Screen_Log had 14 such rows as of 2026-10-10).
function forceTextColumn(sh, startRow, numRows, col) {
  if (numRows <= 0) return;
  sh.getRange(startRow, col, numRows, 1).setNumberFormat("@");
}

// Column formats for the Top-8-style header layout:
// RunDate, LastTradingDate, Ticker, Name, Sector, LastPrice, LotCost, ADTV20,
// ATR14_pct, High20, DistToHigh20, ATRsBelowHigh, BreakoutLast3
function formatTop8Rows(sh, startRow, numRows) {
  if (numRows <= 0) return;
  sh.getRange(startRow, 1, numRows, 1).setNumberFormat("yyyy-mm-dd");      // RunDate
  sh.getRange(startRow, 2, numRows, 1).setNumberFormat("yyyy-mm-dd");      // LastTradingDate
  sh.getRange(startRow, 6, numRows, 1).setNumberFormat("#,##0");           // LastPrice (IDR)
  sh.getRange(startRow, 7, numRows, 1).setNumberFormat("#,##0");           // LotCost (IDR)
  sh.getRange(startRow, 8, numRows, 1).setNumberFormat("#,##0");           // ADTV20 (IDR)
  sh.getRange(startRow, 9, numRows, 1).setNumberFormat("0.00%");           // ATR14_pct
  sh.getRange(startRow, 10, numRows, 1).setNumberFormat("#,##0");          // High20 (IDR)
  sh.getRange(startRow, 11, numRows, 1).setNumberFormat("0.00%");          // DistToHigh20
  sh.getRange(startRow, 12, numRows, 1).setNumberFormat("0.00");           // ATRsBelowHigh (in ATRs, not %)
  formatMeasureColumns(sh, startRow, numRows, 15);                          // MEASURE_HEADERS start at column 15
  borderRange(sh.getRange(startRow, 1, numRows, TOP_HEADERS.length));
}

// Column formats for Screen_Log's layout (see SCREENLOG_HEADERS comment for why it differs
// from formatTop8Rows above): High20 is column 14, not column 10.
function formatScreenLogRows(sh, startRow, numRows) {
  if (numRows <= 0) return;
  sh.getRange(startRow, 1, numRows, 1).setNumberFormat("yyyy-mm-dd");      // RunDate
  sh.getRange(startRow, 2, numRows, 1).setNumberFormat("yyyy-mm-dd");      // LastTradingDate
  sh.getRange(startRow, 6, numRows, 1).setNumberFormat("#,##0");           // LastPrice (IDR)
  sh.getRange(startRow, 7, numRows, 1).setNumberFormat("#,##0");           // LotCost (IDR)
  sh.getRange(startRow, 8, numRows, 1).setNumberFormat("#,##0");           // ADTV20 (IDR)
  sh.getRange(startRow, 9, numRows, 1).setNumberFormat("0.00%");           // ATR14_pct
  sh.getRange(startRow, 10, numRows, 1).setNumberFormat("0.00%");          // DistToHigh20
  sh.getRange(startRow, 11, numRows, 1).setNumberFormat("0.00");           // ATRsBelowHigh
  sh.getRange(startRow, 14, numRows, 1).setNumberFormat("#,##0");          // High20 (IDR)
  sh.getRange(startRow, 15, numRows, 1).setNumberFormat("0.00%");          // EntryDayExcess
  borderRange(sh.getRange(startRow, 1, numRows, SCREENLOG_HEADERS.length));
}

// One-time migration for an existing Screen_Log tab written before High20 existed: its
// header row (row 1) is never rewritten by appendToLog/appendToLogBulk once the sheet has
// data (they only write headers on a brand-new, empty sheet -- see isNew in both), so a
// pre-High20 Screen_Log is stuck showing the old 13-column header even after this update
// ships. If "High20" isn't in the current header, patch just row 1 to SCREENLOG_HEADERS;
// every already-written data row is left exactly as it was -- its new High20 cell (column
// 14, past its own last real value) simply reads blank, which is accurate: that value was
// never computed for it.
function getOrCreateScreenLogSheet(ss) {
  var sh = getOrCreateSheet(ss, "Screen_Log");
  if (sh.getLastRow() > 0) {
    var currentHeader = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
    // Same migration again for EntryDayExcess (03/11/2026): the header row is rewritten once, every
    // existing data row is left as it was (its new cell reads blank until the one-off back-fill).
    if (currentHeader.indexOf("High20") === -1 || currentHeader.indexOf("EntryDayExcess") === -1) {
      sh.getRange(1, 1, 1, SCREENLOG_HEADERS.length).setValues([SCREENLOG_HEADERS]);
      styleHeaderRow(sh, SCREENLOG_HEADERS.length);
    }
  }
  return sh;
}

// Fills the EntryDayExcess column of rows that ALREADY exist in Screen_Log. `ede` is
// { "YYYY-MM-DD": { "TICKER": value, ... }, ... }. Reads LastTradingDate+Ticker (columns B:C) and the
// current EntryDayExcess column once, changes only cells whose key has a value in `ede`, and writes
// that single column back. Row count and order never change. Returns the number of cells set.
function fillScreenLogEntryDayExcess(ss, ede) {
  var sh = getOrCreateScreenLogSheet(ss); // also migrates the header row to include EntryDayExcess
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return 0;
  var col = SCREENLOG_HEADERS.indexOf("EntryDayExcess") + 1;
  var tz = Session.getScriptTimeZone();
  var keys = sh.getRange(2, 2, lastRow - 1, 2).getValues();   // B = LastTradingDate, C = Ticker
  var cur = sh.getRange(2, col, lastRow - 1, 1).getValues();
  var filled = 0;
  for (var i = 0; i < keys.length; i++) {
    var d = keys[i][0];
    var dStr = (d instanceof Date) ? Utilities.formatDate(d, tz, "yyyy-MM-dd") : String(d);
    var t = keys[i][1];
    var tStr = (typeof t === "boolean") ? String(t).toUpperCase() : String(t); // ticker "TRUE" can be coerced to a boolean
    var day = ede[dStr];
    if (day && Object.prototype.hasOwnProperty.call(day, tStr) && cur[i][0] !== day[tStr]) {
      cur[i][0] = day[tStr];
      filled++;
    }
  }
  if (filled) {
    var rg = sh.getRange(2, col, lastRow - 1, 1);
    rg.setValues(cur);
    rg.setNumberFormat("0.00%");
  }
  return filled;
}

// ---- Data tabs -------------------------------------------------------------------

function writeLatestTop8(ss, body) {
  var sh = getShortlistSheet(ss);
  sh.clear();
  sh.getRange(1, 1, 1, TOP_HEADERS.length).setValues([TOP_HEADERS]);
  styleHeaderRow(sh, TOP_HEADERS.length);

  var rows = (body.top || []).map(function (r) {
    return [body.run_date, body.last_trading_date, r.Ticker, r.Name, r.Sector, r.LastPrice, r.LotCost,
            r.ADTV20, r.ATR14_pct, r.High20, r.DistToHigh20, r.ATRsBelowHigh, r.BreakoutLast3, r.Source || "Live"
           ].concat(measureValues(r));
  });
  if (rows.length) {
    forceTextColumn(sh, 2, rows.length, 3); // Ticker -- see forceTextColumn()
    sh.getRange(2, 1, rows.length, TOP_HEADERS.length).setValues(rows);
    formatTop8Rows(sh, 2, rows.length);
  }
  sh.setColumnWidths(1, TOP_HEADERS.length, 110);
  sh.setColumnWidth(4, 200); // Name needs more room
}

// ---- First-write-wins marker for Live posts ----------------------------------------
var LAST_LIVE_DATE_PROP = "LAST_LIVE_DATE";

// Latest LastTradingDate that already has Source="Live" rows. Cached in Script Properties;
// when the property is absent (first call after deploying this) it is derived once from
// Screen_Log (column B = LastTradingDate, column M = Source) and then maintained by
// setLastLiveDate(). Returns "" when there is no Live row at all.
function getLastLiveDate(ss) {
  var cached = PropertiesService.getScriptProperties().getProperty(LAST_LIVE_DATE_PROP);
  if (cached) return cached;
  var sh = ss.getSheetByName("Screen_Log");
  if (!sh || sh.getLastRow() < 2) return "";
  var n = sh.getLastRow() - 1;
  var tz = Session.getScriptTimeZone();
  var dates = sh.getRange(2, 2, n, 1).getValues();
  var srcs = sh.getRange(2, 13, n, 1).getValues();
  var best = "";
  for (var i = 0; i < n; i++) {
    if (String(srcs[i][0]) !== "Live") continue;
    var c = dates[i][0];
    var s = (c instanceof Date) ? Utilities.formatDate(c, tz, "yyyy-MM-dd") : String(c);
    if (s > best) best = s;
  }
  return best;
}

function setLastLiveDate(dateStr) {
  var cur = PropertiesService.getScriptProperties().getProperty(LAST_LIVE_DATE_PROP) || "";
  var d = String(dateStr);
  if (d > cur) PropertiesService.getScriptProperties().setProperty(LAST_LIVE_DATE_PROP, d);
}

// Editor-run helper for a DELIBERATE re-run of an already-posted Live date: pass the day before
// it (or "" to clear the marker so it is re-derived from Screen_Log on the next post).
// Re-posting still deletes that date's existing rows (removeExistingLogRows), so only use it
// when the old rows are known-bad.
function resetLastLiveDate(dateStr) {
  var props = PropertiesService.getScriptProperties();
  if (dateStr) props.setProperty(LAST_LIVE_DATE_PROP, String(dateStr));
  else props.deleteProperty(LAST_LIVE_DATE_PROP);
  Logger.log("LAST_LIVE_DATE is now: " + (dateStr || "(cleared)"));
}

// Deletes any existing Screen_Log rows for this LastTradingDate before appending fresh
// ones, so re-running the same trading day's screen (e.g. re-triggering the GitHub
// Actions workflow while debugging) replaces that day's block instead of duplicating it.
function removeExistingLogRows(sh, lastTradingDate) {
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  var tz = Session.getScriptTimeZone();
  var values = sh.getRange(2, 2, lastRow - 1, 1).getValues(); // column B = LastTradingDate
  var rowsToDelete = [];
  for (var i = 0; i < values.length; i++) {
    var cell = values[i][0];
    var cellStr = (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd") : String(cell);
    if (cellStr === lastTradingDate) rowsToDelete.push(2 + i);
  }
  deleteRowsBulk(sh, rowsToDelete);
}

function appendToLog(ss, body) {
  var sh = getOrCreateScreenLogSheet(ss);
  var isNew = sh.getLastRow() === 0;
  if (isNew) {
    sh.getRange(1, 1, 1, SCREENLOG_HEADERS.length).setValues([SCREENLOG_HEADERS]);
    styleHeaderRow(sh, SCREENLOG_HEADERS.length);
    sh.setColumnWidths(1, SCREENLOG_HEADERS.length, 110);
    sh.setColumnWidth(4, 200);
  } else {
    removeExistingLogRows(sh, body.last_trading_date);
  }
  var rows = (body.top || []).map(function (r) {
    return [body.run_date, body.last_trading_date, r.Ticker, r.Name, r.Sector, r.LastPrice, r.LotCost,
            r.ADTV20, r.ATR14_pct, r.DistToHigh20, r.ATRsBelowHigh, r.BreakoutLast3, r.Source || "Live", r.High20,
            r.EntryDayExcess];
  });
  if (rows.length) {
    var startRow = sh.getLastRow() + 1;
    forceTextColumn(sh, startRow, rows.length, 3); // Ticker -- see forceTextColumn()
    sh.getRange(startRow, 1, rows.length, SCREENLOG_HEADERS.length).setValues(rows);
    formatScreenLogRows(sh, startRow, rows.length);
  }
}

// Backfill-mode counterpart to appendToLog(): writes a whole POST batch (many days) in
// ONE pass instead of looping appendToLog() once per day. That loop was the root cause of
// the GitHub Actions batch-11 timeout -- appendToLog() -> removeExistingLogRows() does a
// full-column read + linear scan of the ENTIRE Screen_Log sheet on every call, and by
// batch 11 (day ~300) Screen_Log had grown to ~5,400+ rows, so 30 such full-sheet scans
// inside one doPost call pushed Apps Script's own processing time past the client's
// 180s urllib timeout (see backfill_screen_log.py's post_bulk()). This version reads the
// existing LastTradingDate column exactly ONCE per batch, deletes any rows that collide
// with a date in this batch (only relevant on a re-run of already-posted days -- a normal
// first pass has nothing to delete), then writes every new row for the batch with a
// single setValues() call. Cost per POST call is now O(sheet size) once, not O(30 x sheet
// size), independent of batch_size.
function appendToLogBulk(ss, runs) {
  // Returns the list of dates SKIPPED because they already have Source="Live" rows (a backfill
  // never deletes or overwrites a Live row set -- 26/11/2026). Existing non-Live rows of a
  // date in the batch are still replaced, as before.
  var sh = getOrCreateScreenLogSheet(ss);
  var isNew = sh.getLastRow() === 0;
  if (isNew) {
    sh.getRange(1, 1, 1, SCREENLOG_HEADERS.length).setValues([SCREENLOG_HEADERS]);
    styleHeaderRow(sh, SCREENLOG_HEADERS.length);
    sh.setColumnWidths(1, SCREENLOG_HEADERS.length, 110);
    sh.setColumnWidth(4, 200);
  }

  var batchDates = {};
  runs.forEach(function (body) { batchDates[body.last_trading_date] = true; });

  var liveDates = {};
  var lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    var tz = Session.getScriptTimeZone();
    var values = sh.getRange(2, 2, lastRow - 1, 1).getValues(); // column B = LastTradingDate, ONE read
    var srcVals = sh.getRange(2, 13, lastRow - 1, 1).getValues(); // column M = Source, ONE read
    for (var j = 0; j < values.length; j++) {
      if (String(srcVals[j][0]) !== "Live") continue;
      var lc = values[j][0];
      liveDates[(lc instanceof Date) ? Utilities.formatDate(lc, tz, "yyyy-MM-dd") : String(lc)] = true;
    }
    var rowsToDelete = [];
    for (var i = 0; i < values.length; i++) {
      var cell = values[i][0];
      var cellStr = (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd") : String(cell);
      if (batchDates[cellStr] && !liveDates[cellStr]) rowsToDelete.push(2 + i);
    }
    deleteRowsBulk(sh, rowsToDelete);
  }

  var skippedLive = [];
  runs = runs.filter(function (body) {
    if (liveDates[body.last_trading_date]) { skippedLive.push(body.last_trading_date); return false; }
    return true;
  });

  var allRows = [];
  runs.forEach(function (body) {
    (body.top || []).forEach(function (r) {
      allRows.push([body.run_date, body.last_trading_date, r.Ticker, r.Name, r.Sector, r.LastPrice, r.LotCost,
                    r.ADTV20, r.ATR14_pct, r.DistToHigh20, r.ATRsBelowHigh, r.BreakoutLast3, r.Source || "Live", r.High20,
                    r.EntryDayExcess]);
    });
  });
  if (allRows.length) {
    var startRow = sh.getLastRow() + 1;
    forceTextColumn(sh, startRow, allRows.length, 3); // Ticker -- see forceTextColumn()
    sh.getRange(startRow, 1, allRows.length, SCREENLOG_HEADERS.length).setValues(allRows);
    formatScreenLogRows(sh, startRow, allRows.length);
  }
  return skippedLive;
}

// Every ticker that passed all 5 filters today (not just the sector-capped shortlist) --
// answers "show me all 50" directly, with IncludedInShortlist marking which ones made
// the capped Shortlist / Screen_Log list.
function writeAllPassers(ss, body) {
  var sh = getOrCreateSheet(ss, "All_Passers");
  sh.clear();
  sh.getRange(1, 1, 1, ALLPASSERS_HEADERS.length).setValues([ALLPASSERS_HEADERS]);
  styleHeaderRow(sh, ALLPASSERS_HEADERS.length);

  var rows = (body.all_passers || []).map(function (r) {
    return [body.run_date, body.last_trading_date, r.Ticker, r.Name, r.Sector, r.LastPrice,
            r.ADTV20, r.ATR14_pct, r.High20, r.DistToHigh20, r.ATRsBelowHigh, r.BreakoutLast3, r.IncludedInShortlist
           ].concat(measureValues(r));
  });
  if (rows.length) {
    forceTextColumn(sh, 2, rows.length, 3); // Ticker -- see forceTextColumn()
    sh.getRange(2, 1, rows.length, ALLPASSERS_HEADERS.length).setValues(rows);
    sh.getRange(2, 1, rows.length, 1).setNumberFormat("yyyy-mm-dd");   // RunDate
    sh.getRange(2, 2, rows.length, 1).setNumberFormat("yyyy-mm-dd");   // LastTradingDate
    sh.getRange(2, 6, rows.length, 1).setNumberFormat("#,##0");        // LastPrice
    sh.getRange(2, 7, rows.length, 1).setNumberFormat("#,##0");        // ADTV20
    sh.getRange(2, 8, rows.length, 1).setNumberFormat("0.00%");        // ATR14_pct
    sh.getRange(2, 9, rows.length, 1).setNumberFormat("#,##0");        // High20
    sh.getRange(2, 10, rows.length, 1).setNumberFormat("0.00%");       // DistToHigh20
    sh.getRange(2, 11, rows.length, 1).setNumberFormat("0.00");        // ATRsBelowHigh
    formatMeasureColumns(sh, 2, rows.length, 14);                      // MEASURE_HEADERS start at column 14
    borderRange(sh.getRange(2, 1, rows.length, ALLPASSERS_HEADERS.length));
  }
  sh.setColumnWidths(1, ALLPASSERS_HEADERS.length, 105);
  sh.setColumnWidth(4, 200); // Name
  sh.setColumnWidth(5, 160); // Sector
}

// Every ticker in today's universe (~950-980), pass or fail, with each of the 5 filters'
// individual TRUE/FALSE outcome plus PassesAll -- lets you see WHY a specific ticker isn't
// in All_Passers or Shortlist, not just that it isn't. body.all_tickers is only set by
// daily_screen.py's LIVE path (build_payload only attaches it when source=="Live") --
// backfill_screen_log.py never sends this field, and backfill mode never calls this
// function at all (see doPost's mode==="backfill" branch), so this tab simply holds
// whatever the last live run wrote through a backfill, same as Shortlist/All_Passers.
function writeAllTickers(ss, body) {
  var sh = getOrCreateSheet(ss, "All_Tickers");
  sh.clear();
  sh.getRange(1, 1, 1, ALLTICKERS_HEADERS.length).setValues([ALLTICKERS_HEADERS]);
  styleHeaderRow(sh, ALLTICKERS_HEADERS.length);

  // Sorted by ADTV20 descending (most liquid first), not left in whatever order Python sent.
  // Two reasons: (1) it's a more useful default reading order for a ~950-980 row tab than an
  // arbitrary/alphabetical one, and (2) buildLiveWatchAllTickersTab() below reads the first
  // LIVE_WATCH_ALLTICKERS_MAX_ROWS rows of THIS tab to decide which tickers get a live
  // GOOGLEFINANCE price -- sorting here is what makes "first N rows" equivalent to "top N by
  // liquidity" without a second sort/lookup step in that function.
  var allTickers = (body.all_tickers || []).slice().sort(function (a, b) {
    return (b.ADTV20 || 0) - (a.ADTV20 || 0);
  });
  var rows = allTickers.map(function (r) {
    return [body.run_date, body.last_trading_date, r.Ticker, r.Name, r.Sector, r.LastPrice,
            r.ADTV20, r.ATR14_pct, r.High20, r.DistToHigh20, r.ATRsBelowHigh, r.BreakoutLast3,
            r.F1_Liquidity, r.F2_PriceRange, r.F3_VolMomentum, r.F4_NotZeroTradeFlag,
            r.F5_NoPendingCA, r.PassesAll, r.IncludedInShortlist].concat(measureValues(r));
  });
  if (rows.length) {
    forceTextColumn(sh, 2, rows.length, 3); // Ticker -- see forceTextColumn()
    sh.getRange(2, 1, rows.length, ALLTICKERS_HEADERS.length).setValues(rows);
    sh.getRange(2, 1, rows.length, 1).setNumberFormat("yyyy-mm-dd");   // RunDate
    sh.getRange(2, 2, rows.length, 1).setNumberFormat("yyyy-mm-dd");   // LastTradingDate
    sh.getRange(2, 6, rows.length, 1).setNumberFormat("#,##0");        // LastPrice
    sh.getRange(2, 7, rows.length, 1).setNumberFormat("#,##0");        // ADTV20
    sh.getRange(2, 8, rows.length, 1).setNumberFormat("0.00%");        // ATR14_pct
    sh.getRange(2, 9, rows.length, 1).setNumberFormat("#,##0");        // High20
    sh.getRange(2, 10, rows.length, 1).setNumberFormat("0.00%");       // DistToHigh20
    sh.getRange(2, 11, rows.length, 1).setNumberFormat("0.00");        // ATRsBelowHigh
    formatMeasureColumns(sh, 2, rows.length, 20);                      // MEASURE_HEADERS start at column 20
    borderRange(sh.getRange(2, 1, rows.length, ALLTICKERS_HEADERS.length));
  }
  sh.setColumnWidths(1, ALLTICKERS_HEADERS.length, 105);
  sh.setColumnWidth(4, 200); // Name
  sh.setColumnWidth(5, 160); // Sector
}

// Per-sector counts for the current run: how many tickers exist, how many passed all 5
// filters, and how many survived the 2-per-sector cap into the shortlist. Gives an
// at-a-glance view even on a day when 50 tickers pass and All_Passers is long.
function writeSectorBreakdown(ss, body) {
  var sh = getOrCreateSheet(ss, "Sector_Breakdown");
  sh.clear();
  sh.getRange(1, 1, 1, SECTOR_HEADERS.length).setValues([SECTOR_HEADERS]);
  styleHeaderRow(sh, SECTOR_HEADERS.length);

  var rows = (body.sector_breakdown || []).map(function (r) {
    var passRate = r.Universe ? r.Passed / r.Universe : 0;
    return [body.run_date, r.Sector, r.Universe, r.Passed, r.Shortlisted, passRate];
  });
  if (rows.length) {
    sh.getRange(2, 1, rows.length, SECTOR_HEADERS.length).setValues(rows);
    sh.getRange(2, 1, rows.length, 1).setNumberFormat("yyyy-mm-dd"); // RunDate
    sh.getRange(2, 6, rows.length, 1).setNumberFormat("0.0%");       // PassRate
    borderRange(sh.getRange(2, 1, rows.length, SECTOR_HEADERS.length));
  }
  sh.setColumnWidths(1, SECTOR_HEADERS.length, 110);
  sh.setColumnWidth(2, 190); // Sector
}

function writeNearMisses(ss, body) {
  var sh = getOrCreateSheet(ss, "Near_Misses");
  sh.clear();
  sh.getRange(1, 1, 1, NEARMISS_HEADERS.length).setValues([NEARMISS_HEADERS]);
  styleHeaderRow(sh, NEARMISS_HEADERS.length);

  var rows = (body.near_misses || []).map(function (r) {
    return [body.run_date, r.Ticker, r.Name, r.ADTV20, (r.FailedFilters || []).join(", "),
            r.MissDistance, r.MissDetail || ""];
  });
  if (rows.length) {
    forceTextColumn(sh, 2, rows.length, 2); // Ticker (col 2 here) -- see forceTextColumn()
    sh.getRange(2, 1, rows.length, NEARMISS_HEADERS.length).setValues(rows);
    sh.getRange(2, 1, rows.length, 1).setNumberFormat("yyyy-mm-dd"); // RunDate
    sh.getRange(2, 4, rows.length, 1).setNumberFormat("#,##0");      // ADTV20
    sh.getRange(2, 6, rows.length, 1).setNumberFormat("0.0%");       // MissDistance (relative shortfall)
    borderRange(sh.getRange(2, 1, rows.length, NEARMISS_HEADERS.length));
  }
  sh.setColumnWidths(1, 3, 110);
  sh.setColumnWidth(3, 200);
  sh.setColumnWidth(5, 260);
  sh.setColumnWidth(6, 110);
  sh.setColumnWidth(7, 300);
}

function writeMeta(ss, body) {
  var sh = getOrCreateSheet(ss, "Run_Info");
  sh.clear();
  sh.getRange(1, 1).setValue("Last run:");
  sh.getRange(1, 2).setValue(body.run_date + " (data as of " + body.last_trading_date + ")");
  sh.getRange(2, 1).setValue("Universe size:");
  sh.getRange(2, 2).setValue(body.universe_count);
  sh.getRange(3, 1).setValue("Passed all 5 filters:");
  sh.getRange(3, 2).setValue(body.pass_count + "  (see All_Passers for the full list, Sector_Breakdown for counts by sector)");
  sh.getRange(4, 1).setValue("In shortlist (Shortlist tab):");
  sh.getRange(4, 2).setValue((body.top || []).length + "  (max 2 per IDX-IC sector)");
  sh.getRange(5, 1).setValue("Caveats:");
  (body.caveats || []).forEach(function (c, i) {
    sh.getRange(6 + i, 1, 1, 2).merge().setValue(c).setWrap(true);
  });

  sh.getRange(1, 1, 5, 1).setFontWeight("bold").setBackground(SECTION_BG);
  sh.setColumnWidth(1, 200);
  sh.setColumnWidth(2, 480);
  borderRange(sh.getRange(1, 1, 4 + Math.max((body.caveats || []).length, 1), 2));
}

// ---- Guide tab ---------------------------------------------------------------------
// Static reference content -- does not depend on `body`, rebuilt every run so it always
// matches this version of the script. Safe to also trigger by hand from the Apps Script
// editor (function dropdown -> buildGuideTab -> Run) if you want to see it without
// waiting for the next scheduled run.

function writeSectionHeader(sh, row, text, span) {
  sh.getRange(row, 1, 1, span).merge().setValue(text)
    .setFontWeight("bold").setBackground(HEADER_BG).setFontColor(HEADER_FONT)
    .setFontSize(11);
}

function writeTableHeader(sh, row, headers) {
  sh.getRange(row, 1, 1, headers.length).setValues([headers])
    .setFontWeight("bold").setBackground(SECTION_BG);
}

function buildGuideTab(ss) {
  // ss is passed automatically by doPost. Running this manually from the Apps Script
  // editor's function dropdown calls it with zero arguments, so fall back to the
  // active spreadsheet -- without this, ss is undefined and getSheetByName throws.
  ss = ss || SpreadsheetApp.getActiveSpreadsheet();
  var sh = getOrCreateSheet(ss, "Guide");
  sh.clear();
  sh.setColumnWidth(1, 150);
  sh.setColumnWidth(2, 260);
  sh.setColumnWidth(3, 420);
  sh.setColumnWidth(4, 260);

  var row = 1;

  // Title
  sh.getRange(row, 1, 1, 4).merge().setValue("IDX Daily Screener — Guide")
    .setFontWeight("bold").setFontSize(14).setBackground(HEADER_BG).setFontColor(HEADER_FONT);
  row++;
  sh.getRange(row, 1, 1, 4).merge()
    .setValue("This tab explains every column, filter, ranking rule, and caveat used across this " +
              "workbook. It is rebuilt automatically on every run and does not depend on today's data " +
              "-- editing it by hand will be overwritten on the next run.")
    .setFontStyle("italic").setWrap(true);
  sh.setRowHeight(row, 40);
  row += 2;

  // 1. Column definitions
  writeSectionHeader(sh, row, "1. Column definitions", 4);
  row++;
  writeTableHeader(sh, row, ["Column", "Meaning", "Formula / definition", ""]);
  row++;
  var colDefStart = row;
  var colDefs = [
    ["RunDate", "Date this screen was executed (server clock, GitHub Actions runner = UTC).", "System timestamp at run time.", ""],
    ["LastTradingDate", "Most recent trading session reflected in the underlying data.", "MAX(Date) across stock_summary.parquet.", ""],
    ["Ticker", "IDX stock code.", "As published by IDX.", ""],
    ["Name", "Company name.", "As published by IDX.", ""],
    ["Sector", "IDX-IC (level 1) sector classification.", "From financial_ratios.parquet's company-profile snapshot -- a periodic dataset, not refreshed by every daily run. See caveats.", ""],
    ["LastPrice", "Closing price on LastTradingDate, in IDR.", "Close price, most recent session.", ""],
    ["LotCost", "Cost of one round lot (100 shares) at LastPrice, in IDR.", "LastPrice × 100.", ""],
    ["ADTV20", "Average Daily Traded Value over the last 20 sessions, in IDR. Used only to check the F1 liquidity gate -- not used to rank or sort the pass list.", "MEAN(Value) over the most recent 20 trading days.", ""],
    ["ATR14_pct", "14-day Average True Range, scaled to a % of LastPrice -- a volatility measure.",
      "TrueRange = MAX(High-Low, |High-PrevClose|, |Low-PrevClose|); ATR14 = MEAN(TrueRange) over 14 sessions; ATR14_pct = ATR14 / LastPrice.", ""],
    ["High20", "The 20-day-high price itself, in IDR -- the raw input DistToHigh20 and ATRsBelowHigh are both computed from. Shown so you can rebuild either by hand. Sits between ATR14_pct and DistToHigh20 in Shortlist/All_Passers/All_Tickers; on Screen_Log specifically it's the LAST column instead (added after that tab already had years of history under a 13-column schema -- inserting it in the middle there would've shifted every later field in every pre-High20 row). Blank on any Screen_Log row from before this field existed.", "MAX(High) over the last 20 trading sessions.", ""],
    ["DistToHigh20", "How far below the 20-day high LastPrice currently sits, as a %.", "(High20 − LastPrice) / High20.", ""],
    ["ATRsBelowHigh", "Same idea as DistToHigh20, but scaled by the stock's OWN volatility instead of price -- a quality measure for a breakout. 0 or negative = at/above the high; 1.0 = pulled back one full average day's range.", "(High20 − LastPrice) / ATR14 (ATR14 in IDR, i.e. ATR14_pct × LastPrice).", ""],
    ["BreakoutLast3", "TRUE if a new 20-day high was set within the last 3 sessions.", "MAX(High) over the last 3 days > MAX(High) over the prior days 4–20.", ""],
    ["IncludedInShortlist", "(All_Passers only) TRUE if this ticker survived the 2-per-sector cap into Shortlist / Screen_Log.", "See section 3 below.", ""],
    ["Source", "(Shortlist / Screen_Log only) 'Live' = a real daily run; 'Backfill' = a one-time historical replay. Weight backtest conclusions accordingly -- Backfill rows have hindsight bias on F5/Sector (see caveats), Live rows don't.", "Set by daily_screen.py / backfill_screen_log.py.", ""],
    // ---- Measurement-only columns (03/11/2026): appended at the END of Shortlist / All_Passers / All_Tickers; none feeds a filter, the sector cap or the ranking ----
    ["EntryDayExcess", "Context to READ, not a gate. The stock's return on the screen date minus ^JKSE's return that day, as a fraction (3.75% = +3.75pp over the index). A same-day move that is large relative to the market tends to be partly given back: across the backtest the within-date rank correlation with forward excess return was about -0.07 at 20d (t = -4.1), but gating on it did not improve the MEAN forward excess return (20d: 5.48 -> 5.76pp with an ede<10pp gate, well inside the confidence interval) -- it moves the median and hit rate, not the mean. Also the ONLY measurement column on Screen_Log (column 15); older Screen_Log rows were back-filled once from the price data. Blank when ^JKSE's return for that date is unavailable.", "(Close[D] / Close[D-1] − 1) − ^JKSE return on D. ^JKSE = IDX COMPOSITE (index_summary.parquet), or Yahoo ^JKSE from backtest_kit/idx_price_history.csv for days the parquet lacks.", ""],
    ["ATR14_capped_pct", "ATR14_pct recomputed with each session's True Range capped, so one outsized day (a gap, an ARA/ARB session) cannot carry the number. Compare with ATR14_pct. The cap multiple is ATR_SPIKE_CAP_MULT in daily_screen.py (currently 2.0).", "MEAN(MIN(TrueRange_i, k × MEDIAN(TrueRange over the same 14 sessions))) / LastPrice, k = ATR_SPIKE_CAP_MULT. Blank if fewer than 14 sessions or the median TR is 0.", ""],
    ["ATR_SpikeShare", "Fraction of ATR14 that comes from the part of sessions above the cap. 0% = no outsized sessions; 50% = half of ATR14 is spike.", "1 − (capped ATR14 / ATR14).", ""],
    ["ATR_SpikeDays", "How many of the 14 sessions had a True Range above the cap.", "COUNT(TrueRange_i > k × median TR).", ""],
    ["ATR_ticks", "ATR14 expressed in price ticks at LastPrice. Below 10 ticks the ATR is largely tick rounding (a Rp5-tick stock can only move in steps of 5), so ATR14_pct and ATRsBelowHigh are low-precision there.", "ATR14 (IDR) / tick size at LastPrice. Tick: Rp1 below 200, Rp2 from 200, Rp5 from 500, Rp10 from 2,000, Rp25 from 5,000.", ""],
    ["ATR_LowConfidence", "TRUE when ATR_ticks < 10. A flag only; nothing is filtered on it.", "ATR_ticks < ATR_LOW_CONFIDENCE_TICKS (10).", ""],
    ["ARA_price", "The day's upper price limit (ARA) for this ticker on LastTradingDate, in IDR, from the previous close and the rule in force on that date: 35% up to Rp200 inclusive, 25% up to Rp5,000 inclusive, 20% above; from 28/09/2026 a flat +Rp1 for previous closes of Rp10 or less. Does not model Special Monitoring Board / IPO-day limits.", "Previous close × (1 + band %), rounded DOWN to the tick of the result.", ""],
    ["ClosedAtARA", "TRUE when the stock CLOSED exactly at its ARA price (and above the previous close). A price fact only: it does not say whether sellers were still present.", "Close = ARA_price AND Close > Previous.", ""],
    ["BookLockedAtARA", "TRUE when it closed at ARA AND the end-of-day order book was locked: no offers left and a bid sitting at the ARA price. A stock can close at ARA without being locked (HATM, 20/10/2026: closed at 665 with 381,300 shares still offered at 665 and the best bid back at 660).", "ClosedAtARA AND Offer volume = 0 AND Bid = ARA_price AND Bid volume > 0.", ""],
    ["ARA_days_last5", "Number of the last 5 sessions (including LastTradingDate) that closed at ARA -- repeated limit-up closes.", "COUNT(ClosedAtARA) over the last 5 sessions.", ""],
    ["ATRsBelowHigh_capped", "Diagnostic column, added 19/11/2026. ATRsBelowHigh with the spike-capped ATR14 as the divisor, so one outsized session (a gap, an ARA/ARB day) cannot make a stock look closer to its high than it is. Compare with ATRsBelowHigh: a large gap between the two means the headline ATR is carried by a few sessions. It feeds NO filter and NO ranking -- F3 and the Shortlist order still use ATRsBelowHigh. Last column on the three tabs that carry it; blank when ATR14_capped_pct is blank.", "(High20 − LastPrice) / (ATR14_capped_pct × LastPrice) = DistToHigh20 / (ATR14_capped_pct × (1 − DistToHigh20)).", ""],
    ["MissDistance", "(Near_Misses only) How far the ticker is from passing the ONE filter it failed, as a relative shortfall against that filter's threshold (0.10 = 10% short). Near_Misses is ordered by this, smallest first; binary misses (F4, F5) have no distance, are left blank and sort last. One normalisation among several: shortfalls of different filters are not strictly comparable.", "F1: (5bn − ADTV20)/5bn. F2: distance outside 50–3,000 relative to the bound crossed. F3: the larger of the ATR14 shortfall vs 3% and the branch miss (ATRsBelowHigh vs 1.0 after a breakout, else DistToHigh20 vs 5%).", ""],
  ];
  sh.getRange(row, 1, colDefs.length, 4).setValues(colDefs).setWrap(true).setVerticalAlignment("top");
  borderRange(sh.getRange(colDefStart - 1, 1, colDefs.length + 1, 4));
  row += colDefs.length + 2;

  // 2. The 5 filters
  writeSectionHeader(sh, row, "2. The 5 filters (a ticker must pass ALL 5 to appear in All_Passers)", 4);
  row++;
  writeTableHeader(sh, row, ["Filter", "Threshold / definition", "", ""]);
  row++;
  var filterStart = row;
  var filters = [
    ["F1 — Liquidity", "ADTV20 ≥ Rp 5,000,000,000.", "", ""],
    ["F2 — Price range", "50 ≤ LastPrice ≤ 3,000 IDR (capital-constrained, 100-share lots).", "", ""],
    ["F3 — Volatility / momentum", "ATR14_pct ≥ 3% AND (\n" +
      "  • no breakout yet: DistToHigh20 ≤ 5% (consolidating near the old high), OR\n" +
      "  • breakout fired (BreakoutLast3 = TRUE): ATRsBelowHigh ≤ 1.0 (still holding near the fresh high, " +
      "not round-tripped back down -- excludes failed breakouts).\n" +
      "Each branch applies to a different setup; a ticker only needs the branch that matches its own BreakoutLast3 state.", "", ""],
    ["F4 — Not ARA/ARB-locked or under UMA notice",
      "Proxy only: excluded if BOTH Volume and Frequency were zero over the last 3 sessions. " +
      "This is NOT IDX's official suspension/UMA feed -- verify manually before acting.", "", ""],
    ["F5 — No pending corporate action", "No rights issue, split, delisting, etc. recorded in " +
      "corporate_actions.parquet with a record date (TanggalPencatatan) within the next 10 trading days.", "", ""],
  ];
  sh.getRange(row, 1, filters.length, 4).setValues(filters).setWrap(true).setVerticalAlignment("top");
  borderRange(sh.getRange(filterStart - 1, 1, filters.length + 1, 4));
  row += filters.length + 2;

  // 3. Ranking & shortlist construction
  writeSectionHeader(sh, row, "3. How the shortlist (Shortlist / Screen_Log) is built from All_Passers", 4);
  row++;
  var rankStart = row;
  var rankSteps = [
    "Step 1 -- rank every passer on the screen's OWN dimensions, not ADTV20 (ADTV20 only restates the F1 gate " +
      "and its wide range across the pass list would otherwise dominate the order): sort ascending by " +
      "ATRsBelowHigh (cleanest setups -- at/near their own high, scaled by volatility -- first), then " +
      "descending by ATR14_pct as a tiebreak (stronger move wins between two equally clean setups).",
    "Step 2 -- cap at 2 tickers per IDX-IC Sector, walking down the ranked list in order and skipping any " +
      "ticker once its sector already has 2 entries in the shortlist. This keeps the shortlist from being one " +
      "crowded sector on days when a single theme (e.g. commodities) dominates the passers.",
    "If Sector is unavailable for this run (financial_ratios.parquet missing, or every passer shows " +
      "'Unclassified'), the cap is skipped entirely and Run_Info / the caveats below will say so -- the " +
      "shortlist then falls back to the full ranked list with no sector cap applied.",
    "This ranking and the 2-per-sector cap are both modeling choices, not market facts -- e.g. ranking by " +
      "ATR14_pct first (raw momentum) instead of ATRsBelowHigh first (cleanliness) is an equally defensible " +
      "alternative ordering.",
  ];
  rankSteps.forEach(function (s, i) {
    sh.getRange(rankStart + i, 1, 1, 4).merge().setValue("• " + s).setWrap(true);
    sh.setRowHeight(rankStart + i, 55);
  });
  borderRange(sh.getRange(rankStart, 1, rankSteps.length, 4));
  row += rankSteps.length + 1;

  // 4. Where to look
  writeSectionHeader(sh, row, "4. Where to look", 4);
  row++;
  writeTableHeader(sh, row, ["Tab", "What's in it", "", ""]);
  row++;
  var tabStart = row;
  var tabs = [
    ["Shortlist", "Today's shortlist (renamed from Latest_Top8 -- row count is no longer fixed at 8): All_Passers ranked by ATRsBelowHigh/ATR14_pct and capped at 2 per sector (see section 3). Row count varies day to day. Overwritten every run.", "", ""],
    ["Screen_Log", "Running history: each day's Shortlist is appended here, keyed by LastTradingDate. Re-running the same trading day's screen replaces that day's block instead of duplicating it. Can include one-time historical rows from backfill_screen_log.py -- check the Source column ('Live' vs 'Backfill') before treating this as a clean backtest series.", "", ""],
    ["All_Passers", "EVERY ticker that passed all 5 filters today (e.g. all 50 on a high-pass day), with Sector and an IncludedInShortlist flag. Overwritten every run.", "", ""],
    ["All_Tickers", "The FULL universe (~950-980 tickers), pass or fail, with each of the 5 filters' individual TRUE/FALSE outcome plus PassesAll -- use this to see exactly why a specific ticker isn't in All_Passers or Shortlist. Live-run only, same as All_Passers -- untouched by backfill_screen_log.py. Overwritten every run.", "", ""],
    ["Sector_Breakdown", "Per-sector counts for today: universe size, how many passed, how many made the shortlist, and the pass rate. Overwritten every run.", "", ""],
    ["Near_Misses", "Tickers that failed exactly one filter, up to 10, ordered by MissDistance (how close each is to passing its one failed filter, smallest first; binary F4/F5 misses last, by ADTV20). Previously ordered by ADTV20. Always populated now, not just on low-pass days. A diagnostic tab: the ordering has no effect on the shortlist.", "", ""],
    ["Run_Info", "Last run timestamp, universe size, pass count, shortlist size, and this run's specific data-quality caveats.", "", ""],
    ["Live_Watch", "Today's Shortlist tickers with GOOGLEFINANCE's LAST TRADE price (Sheets-native, not the Python pipeline) -- ~20 min delayed, and not every smaller IDX ticker has data. Outside IDX trading hours or on a non-trading day that last trade is the previous close, so 'Change vs Screen' can read 0% and 'Last-session Change' is the change of the session in the 'Quote time' column, not necessarily today's: read 'Quote time' and 'Quote date vs screen date' before trusting a row. For gauging drift since the screen, not for order timing. Formulas only, no data of their own -- rebuilt every run.", "", ""],
    ["Live_Watch_Passers", "Same idea as Live_Watch, but sourced from All_Passers instead of Shortlist -- every ticker that passed all 5 filters today, not just the sector-capped shortlist. Provisioned for up to " + LIVE_WATCH_PASSERS_MAX_ROWS + " tickers.", "", ""],
    ["Live_Watch_AllTickers", "Same idea again, but sourced from All_Tickers (the full ~950-980 universe) -- capped to the top " + LIVE_WATCH_ALLTICKERS_MAX_ROWS + " tickers by ADTV20 (liquidity), not the whole universe. That cap is a deliberate choice, not a technical wall: GOOGLEFINANCE has no documented limit on concurrent formulas per sheet, and Live_Watch + Live_Watch_Passers + a full-universe version would run roughly 2,700 of them at once with no track record at that scale. Started at 250, lowered to " + LIVE_WATCH_ALLTICKERS_MAX_ROWS + " as a more conservative liquidity-weighted middle ground; raise LIVE_WATCH_ALLTICKERS_MAX_ROWS in the script if you want more coverage and are willing to test the sheet at that size.", "", ""],
  ];
  sh.getRange(row, 1, tabs.length, 4).setValues(tabs).setWrap(true).setVerticalAlignment("top");
  borderRange(sh.getRange(tabStart - 1, 1, tabs.length + 1, 4));
  row += tabs.length + 2;

  // 5. Caveats
  writeSectionHeader(sh, row, "5. Caveats — always check this run's Run_Info tab too", 4);
  row++;
  var caveatStart = row;
  var caveats = [
    "corporate_actions.parquet freshness varies run to run -- if Run_Info shows it's more than a few days stale, treat F5 as informational only, not a hard guarantee.",
    "F4 is a same-day zero-volume / zero-frequency proxy for suspension, not IDX's official ARA/ARB/UMA feed. A ticker can be genuinely illiquid (fails F4 for reasons unrelated to a halt) or, more rarely, halted without yet showing zero volume for 3 full sessions.",
    "Sector comes from financial_ratios.parquet, a periodic company-profile/financial-statement snapshot -- it is not refreshed by every daily run, only when `idx financial` + `idx parquet` are re-run. Newly listed tickers may show as 'Unclassified' until then; sector assignment itself changes rarely, so this is lower-risk than it would be for a ratio like ROE.",
    "This tool reports which tickers pass objective, mechanical filters, and how they're ranked. It does not give buy/sell recommendations, stop-losses, position sizes, or price targets -- those decisions and the risk are yours.",
  ];
  caveats.forEach(function (c, i) {
    sh.getRange(caveatStart + i, 1, 1, 4).merge().setValue("• " + c).setWrap(true);
    sh.setRowHeight(caveatStart + i, 40);
  });
  borderRange(sh.getRange(caveatStart, 1, caveats.length, 4));
  row += caveats.length + 1;

  sh.setFrozenRows(0); // guide is read top-to-bottom, no need to freeze anything
}

// ---- Live_Watch tabs -----------------------------------------------------------------
// Formulas only -- no data written by this script beyond the formula text itself. Each
// row's Ticker/Name/screen price are pulled from a source tab by cell reference, and the
// live price / today's change come from GOOGLEFINANCE, which recalculates on its own on a
// Sheets-managed cycle while the Sheet is open -- this function does not need to run again
// for those to update.
//
// Shared by two tabs because Shortlist and All_Passers both put Ticker/Name/LastPrice in
// columns C/D/F with data starting row 2 -- the exact layout this engine assumes. Sharing
// (instead of duplicating buildLiveWatchTab twice) means the semicolon-locale fix below
// has exactly one place to go out of sync if it's ever touched again, not two.
//
// NB: argument separator is ";" throughout, not ",". This Sheet's locale (Indonesia) uses
// a comma as the DECIMAL separator, so Sheets expects ";" between function arguments (same
// reason an Indonesian-locale sheet writes SUM(A1;A2) instead of SUM(A1,A2)). A
// comma-separated formula written by a script still parses as literal text against this
// locale's grammar and every cell shows #ERROR! -- this bit us once already (every column
// erroring uniformly, including ones with no GOOGLEFINANCE call, was the tell: a parse
// failure, not a data/coverage issue). Keep semicolons if you ever add formulas here.
function buildLiveWatchFromSource(ss, sourceTab, tabName, maxRows, capNote) {
  ss = ss || SpreadsheetApp.getActiveSpreadsheet(); // see buildGuideTab's comment on why
  var sh = getOrCreateSheet(ss, tabName);
  sh.clear();

  // Relabelled 03/11/2026. The old headers ("Live Price", "Today's Change (live)") claimed a vintage
  // the numbers don't have: GOOGLEFINANCE returns the LAST TRADE, which outside IDX trading hours
  // (or on a non-trading day) is the previous close, and "changepct" is the change of THAT session.
  // On such a day the old "Today's Change" column simply repeated a past session (BBCA showed
  // +7.8838%, the 20/10 session, long after). Columns A-F keep their positions; G and H are new:
  // G = when Google's quote was struck, H = how that date compares with the screen's date.
  var headers = ["Ticker", "Name", "Screen LastPrice (IDR)", "Last Trade Price (IDR; = last close when market closed)",
                 "Change vs Screen", "Last-session Change (session of Quote time)",
                 "Quote time (GOOGLEFINANCE tradetime)", "Quote date vs screen date"];
  sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  styleHeaderRow(sh, headers.length);
  sh.getRange(1, 1, 1, headers.length).setWrap(true);

  var tailNote = capNote ||
    ("Rows beyond today's actual " + sourceTab + " row count just show blank.");
  var screenAsOf = "";
  var srcSheet = ss.getSheetByName(sourceTab);
  if (srcSheet && srcSheet.getLastRow() >= 2) screenAsOf = String(srcSheet.getRange(2, 2).getDisplayValue());
  var builtAt = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm");
  sh.getRange(2, 1, 1, headers.length).merge()
    .setValue("AS OF: screen data " + (screenAsOf || "(no rows)") + " (LastTradingDate close); this tab was rebuilt " +
              builtAt + ". Prices are GOOGLEFINANCE (Sheets-native, not the Python pipeline) and recalculate " +
              "on their own while the Sheet is open, so read each row's 'Quote time': it is the moment of Google's " +
              "last trade for that ticker. Outside IDX trading hours, or on a non-trading day, that is the previous " +
              "close, so 'Change vs Screen' can read 0% and 'Last-session Change' is the change of the session in " +
              "'Quote time', NOT necessarily today's. Quotes are ~20 min delayed and not every smaller IDX ticker " +
              "has data (\"No data\"). For gauging drift since the screen, not as an order-timing or " +
              "execution-price reference. " + tailNote)
    .setFontStyle("italic").setWrap(true).setBackground(SECTION_BG);
  sh.setRowHeight(2, 90);

  var startRow = 3;
  var formulas = [];
  for (var i = 0; i < maxRows; i++) {
    var r = startRow + i;               // this Live_Watch* row
    var srcRow = 2 + i;                 // corresponding sourceTab row (its header is row 1 too)
    var ticker = sourceTab + "!C" + srcRow;
    var name = sourceTab + "!D" + srcRow;
    var screenPrice = sourceTab + "!F" + srcRow;
    formulas.push([
      "=IFERROR(IF(" + ticker + "=\"\";\"\";" + ticker + ");\"\")",
      "=IFERROR(IF(" + ticker + "=\"\";\"\";" + name + ");\"\")",
      "=IFERROR(IF(" + ticker + "=\"\";\"\";" + screenPrice + ");\"\")",
      "=IF(A" + r + "=\"\";\"\";IFERROR(GOOGLEFINANCE(\"IDX:\"&A" + r + ";\"price\");\"No data\"))",
      "=IF(OR(A" + r + "=\"\";NOT(ISNUMBER(D" + r + "));C" + r + "=0);\"\";(D" + r + "-C" + r + ")/C" + r + ")",
      "=IF(OR(A" + r + "=\"\";NOT(ISNUMBER(D" + r + ")));\"\";IFERROR(GOOGLEFINANCE(\"IDX:\"&A" + r + ";\"changepct\")/100;\"\"))",
      // G: when the quote was struck. Verified in the live Sheet on 03/11/2026 (returned 11:11 that day).
      "=IF(A" + r + "=\"\";\"\";IFERROR(GOOGLEFINANCE(\"IDX:\"&A" + r + ";\"tradetime\");\"No data\"))",
      // H: compare the quote's DATE with the screen's LastTradingDate (column B of the source tab).
      "=IF(OR(A" + r + "=\"\";NOT(ISNUMBER(G" + r + ")));\"\";IF(INT(G" + r + ")>" + sourceTab + "!$B$2;\"Newer than screen\";" +
        "IF(INT(G" + r + ")=" + sourceTab + "!$B$2;\"Same date as screen (no new session)\";\"OLDER than screen (stale quote)\")))",
    ]);
  }
  var range = sh.getRange(startRow, 1, maxRows, headers.length);
  range.setFormulas(formulas);
  range.setVerticalAlignment("middle");
  sh.getRange(startRow, 3, maxRows, 1).setNumberFormat("#,##0");      // Screen LastPrice
  sh.getRange(startRow, 4, maxRows, 1).setNumberFormat("#,##0");      // Live Price
  sh.getRange(startRow, 5, maxRows, 1).setNumberFormat("0.00%");      // Change vs Screen
  sh.getRange(startRow, 6, maxRows, 1).setNumberFormat("0.00%");      // Last-session Change
  sh.getRange(startRow, 7, maxRows, 1).setNumberFormat("dd/mm/yyyy hh:mm"); // Quote time
  borderRange(sh.getRange(1, 1, maxRows + startRow - 1, headers.length));

  sh.setColumnWidth(1, 90);
  sh.setColumnWidth(2, 220);
  sh.setColumnWidth(3, 150);
  sh.setColumnWidth(4, 200);
  sh.setColumnWidth(5, 120);
  sh.setColumnWidth(6, 190);
  sh.setColumnWidth(7, 170);
  sh.setColumnWidth(8, 250);
  sh.setFrozenRows(2);
}

// Provisions LIVE_WATCH_MAX_ROWS rows regardless of today's actual shortlist size (theoretical
// max is MAX_PER_SECTOR x number of IDX-IC sectors+Unclassified = 2 x 12 = 24 in daily_screen.py
// as of this version) so it never silently truncates a large shortlist; rows beyond today's
// shortlist size just show blank (IF(...="","",...) above).
var LIVE_WATCH_MAX_ROWS = 30;
// All_Passers isn't sector-capped, so its row count runs higher and more variably than the
// shortlist's -- observed pass_count has ranged from the teens to the 60s across live and
// backfilled days. 100 gives headroom above that observed range; raise it if a day ever
// actually fills all 100 rows (Run_Info's "Passed all 5 filters" count says whether it did).
var LIVE_WATCH_PASSERS_MAX_ROWS = 100;
// The full universe is ~950-980 tickers -- live-tracking all of them would add roughly 1,960
// more concurrent GOOGLEFINANCE formulas on top of the ~780 Live_Watch + Live_Watch_Passers
// already use, with no documented ceiling found on how many GOOGLEFINANCE calls a Sheet can
// run concurrently before slowing down or erroring. Capped middle ground instead: only the
// most-liquid 100 tickers by ADTV20 (writeAllTickers() sorts All_Tickers by ADTV20 descending
// specifically so its first 100 rows ARE that top-100 set -- no separate sort needed here).
// Started at 250, lowered to 100 after the first live run -- raise/lower
// LIVE_WATCH_ALLTICKERS_MAX_ROWS again if 100 turns out to be too many or too few.
var LIVE_WATCH_ALLTICKERS_MAX_ROWS = 100;

function buildLiveWatchTab(ss) {
  buildLiveWatchFromSource(ss, SHORTLIST_TAB_NAME, "Live_Watch", LIVE_WATCH_MAX_ROWS);
}

function buildLiveWatchPassersTab(ss) {
  buildLiveWatchFromSource(ss, "All_Passers", "Live_Watch_Passers", LIVE_WATCH_PASSERS_MAX_ROWS);
}

function buildLiveWatchAllTickersTab(ss) {
  buildLiveWatchFromSource(ss, "All_Tickers", "Live_Watch_AllTickers", LIVE_WATCH_ALLTICKERS_MAX_ROWS,
    "All_Tickers holds the full ~950-980 ticker universe, sorted by ADTV20 descending -- this tab " +
    "only live-tracks the top " + LIVE_WATCH_ALLTICKERS_MAX_ROWS + " by that liquidity ranking, not " +
    "every ticker (see Guide for why). A ticker missing here just isn't in the top " +
    LIVE_WATCH_ALLTICKERS_MAX_ROWS + " today -- check All_Tickers directly for its filter results.");
}

// ---- Daily All Tickers (full-universe OHLCV) --------------------------------------------
// Replaces the tab's previous content -- a Screen_Log self-join formula that only ever
// showed a ticker on days it happened to get shortlisted (~15/day out of ~950-980), so it
// was blank for the vast majority of ticker/date combinations by construction, not by
// failure. This version is posted data (Open/High/Low/Close/Volume per ticker per day),
// sourced from stock_summary.parquet via backfill_daily_prices.py (one-time historical
// load) and daily_screen.py (ongoing daily append) -- see those scripts' docstrings.
//
// Long format (one row per ticker per day), not a wide ticker-by-date grid like the old
// tab: a single grid cell can only hold one value, and OHLCV is 5 values per ticker/day.
// Use FILTER/QUERY formulas on top of this tab to pivot into a wide view for a specific
// field if you want one (e.g. Close only) -- that's a spreadsheet-formula job, not
// something this script needs to pre-build.

var DAILY_PRICES_TAB_NAME = "Daily All Tickers";
var DAILY_PRICES_HEADERS = ["Ticker", "Name", "Date", "Open", "High", "Low", "Close", "Volume"];

// Resets the tab (clears whatever was there -- the old self-join formula, or a stale
// schema from an earlier version of this script) only if its header doesn't already match
// DAILY_PRICES_HEADERS. Once the tab is on this schema, later calls (in either mode) never
// clear it again -- they only append/replace specific date-rows. This is what makes it
// safe to call appendDailyPricesInit() across many chunked POSTs without each one wiping
// the previous chunk's work.
//
// IMPORTANT: always reads exactly DAILY_PRICES_HEADERS.length columns (not
// sh.getLastColumn()) for this comparison. An earlier version used
// Math.max(sh.getLastColumn(), 1) as the read width, which means ANY stray content or
// formatting landing in column I or beyond -- e.g. a click/selection in the Sheet UI while
// a backfill run is in progress -- inflates getLastColumn() past 8, so currentHeader picks
// up extra trailing blank cells, currentHeader.join("|") no longer equals
// DAILY_PRICES_HEADERS.join("|"), and this function wipes the ENTIRE tab (sh.clear()) and
// starts over mid-backfill. That is what corrupted a real backfill run once already --
// batches from a stray-column event onward were kept, everything posted before it was
// silently lost even though the client-side script had already checkpointed those dates as
// successfully posted (Apps Script really did write them; something after that cleared the
// sheet). Fixed by reading a fixed-width range instead, so extra columns elsewhere on the
// row can never affect this check.
function getOrResetDailyPricesSheet(ss) {
  var sh = getOrCreateSheet(ss, DAILY_PRICES_TAB_NAME);
  var lastRow = sh.getLastRow();
  var needsReset = true;
  if (lastRow > 0) {
    var currentHeader = sh.getRange(1, 1, 1, DAILY_PRICES_HEADERS.length).getValues()[0];
    needsReset = currentHeader.join("|") !== DAILY_PRICES_HEADERS.join("|");
  }
  if (needsReset) {
    sh.clear();
    sh.getRange(1, 1, 1, DAILY_PRICES_HEADERS.length).setValues([DAILY_PRICES_HEADERS]);
    styleHeaderRow(sh, DAILY_PRICES_HEADERS.length);
    sh.setColumnWidths(1, DAILY_PRICES_HEADERS.length, 100);
    sh.setColumnWidth(2, 220); // Name
  }
  return sh;
}

// Deletes the given 1-based sheet rows using one deleteRows(start, count) call per contiguous
// run, instead of one deleteRow() per row. Each row-level delete shifts every row below it,
// so hundreds of single-row deletes on a 300k+ row sheet run into the execution time limit;
// a date's block was written contiguously, so it is normally one run -> one call.
// rowNumbers: array of 1-based row numbers, any order, no duplicates.
function deleteRowsBulk(sh, rowNumbers) {
  if (!rowNumbers || !rowNumbers.length) return;
  var rows = rowNumbers.slice().sort(function (a, b) { return a - b; });
  var runs = [];
  var runStart = rows[0];
  var runLen = 1;
  for (var i = 1; i < rows.length; i++) {
    if (rows[i] === rows[i - 1] + 1) {
      runLen++;
    } else {
      runs.push([runStart, runLen]);
      runStart = rows[i];
      runLen = 1;
    }
  }
  runs.push([runStart, runLen]);
  // Descending start row so earlier runs' row numbers stay valid.
  runs.sort(function (a, b) { return b[0] - a[0]; });
  for (var j = 0; j < runs.length; j++) {
    sh.deleteRows(runs[j][0], runs[j][1]);
  }
}

function formatDailyPricesRows(sh, startRow, numRows) {
  if (numRows <= 0) return;
  sh.getRange(startRow, 3, numRows, 1).setNumberFormat("yyyy-mm-dd"); // Date
  sh.getRange(startRow, 4, numRows, 1).setNumberFormat("#,##0");      // Open
  sh.getRange(startRow, 5, numRows, 1).setNumberFormat("#,##0");      // High
  sh.getRange(startRow, 6, numRows, 1).setNumberFormat("#,##0");      // Low
  sh.getRange(startRow, 7, numRows, 1).setNumberFormat("#,##0");      // Close
  sh.getRange(startRow, 8, numRows, 1).setNumberFormat("#,##0");      // Volume
}

// mode "prices_init" -- ONE-TIME historical load, called once per chunk by
// backfill_daily_prices.py. Deliberately does NOT scan for/delete pre-existing rows before
// appending: the caller guarantees each chunk covers dates that have never been posted
// before (a fresh tab, loaded date-range by date-range in order), so there is nothing to
// dedupe against. Skipping that scan matters at this data's scale -- the full historical
// load is ~339,000 rows, and reading/comparing a column that large on every one of dozens
// of chunk-POSTs would add real time for no benefit when nothing will ever collide. If you
// re-run backfill_daily_prices.py after an interrupted run, it resumes from the last
// checkpoint (see that script) rather than re-POSTing already-landed chunks, so this
// assumption holds even on a resume.
function appendDailyPricesInit(ss, rows) {
  var sh = getOrResetDailyPricesSheet(ss);
  if (!rows.length) return;
  var startRow = sh.getLastRow() + 1;
  forceTextColumn(sh, startRow, rows.length, 1); // Ticker (col 1 here) -- see forceTextColumn()
  sh.getRange(startRow, 1, rows.length, DAILY_PRICES_HEADERS.length).setValues(rows);
  formatDailyPricesRows(sh, startRow, rows.length);
}

// mode "prices_daily" -- ONGOING update, one call per trading day from daily_screen.py.
//
// Two paths (returned as a label that doPost echoes, so the run output shows which one ran):
//  - "fast append": `date` is strictly later than every date in the last DAILY_PRICES_TAIL_ROWS
//    rows of column C (and all of those cells are valid dates). Nothing for `date` can exist
//    higher up, because blocks are appended at the end, so no scan or delete is needed: read
//    ~5,000 cells, append. This is every normal trading day. The old path read the whole Date
//    column (377k rows on 05/11/2026, +963 per trading day) and timed out client-side at 330 s
//    on 02/11/2026 with nothing appended.
//  - "replace (scan)": anything else -- a re-post of a date already in the tail, an out-of-order
//    catch-up (a date older than something in the tail), an empty tail, or a cell that does not
//    parse as a date. Same behaviour as before: one bulk read of column C, bulk-delete every
//    row for `date`, then append, so a retried/re-run post replaces that day's block instead
//    of duplicating it. Idempotent re-posting is therefore preserved.
// Assumption behind the fast path: no block for a LATER date sits more than
// DAILY_PRICES_TAIL_ROWS rows above the end (true unless 5+ out-of-order blocks were appended
// after it). If that were ever violated the fast path could duplicate a block; the audit
// function below (auditDailyPricesCounts) would show it.
var DAILY_PRICES_TAIL_ROWS = 5000;

function dailyPricesDateIsNewerThanTail(sh, lastRow, date) {
  var iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(String(date))) return false;
  var tz = Session.getScriptTimeZone();
  var n = Math.min(DAILY_PRICES_TAIL_ROWS, lastRow - 1); // never include the header row
  if (n < 1) return false;
  var vals = sh.getRange(lastRow - n + 1, 3, n, 1).getValues(); // column C = Date
  for (var i = 0; i < vals.length; i++) {
    var cell = vals[i][0];
    var s = (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd") : String(cell);
    if (!iso.test(s)) return false;  // blank/odd cell in the tail: do not trust it, scan instead
    if (s >= date) return false;     // date already present (or older than something present)
  }
  return true;
}

function appendDailyPrices(ss, rows, date) {
  var sh = getOrResetDailyPricesSheet(ss);
  var lastRow = sh.getLastRow();
  var path = "fast append";
  if (lastRow >= 2 && !dailyPricesDateIsNewerThanTail(sh, lastRow, date)) {
    path = "replace (scan)";
    var tz = Session.getScriptTimeZone();
    var values = sh.getRange(2, 3, lastRow - 1, 1).getValues(); // column C = Date
    var rowsToDelete = [];
    for (var i = 0; i < values.length; i++) {
      var cell = values[i][0];
      var cellStr = (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd") : String(cell);
      if (cellStr === date) rowsToDelete.push(2 + i);
    }
    // First-write-wins (26/11/2026): if this date is already there with at least as many rows
    // as the incoming post, it is a re-post (e.g. a stale Action run, run #70 of 25/11, moved the
    // 18/11 block behind 24/11). Leave it untouched. A SHORTER existing block (the partial-day
    // case below) is still replaced, so a half-written day can be repaired by re-posting.
    if (rowsToDelete.length && rowsToDelete.length >= rows.length) {
      return "skipped (date " + date + " already has " + rowsToDelete.length + " row(s) >= incoming " + rows.length + ")";
    }
    // Bulk delete, NOT one deleteRow() per row. On 16/10/2026 the per-row loop (963 calls
    // for one date on a 358k-row sheet) hit the Apps Script time limit part-way, leaving
    // 2026-10-09 with 758 of 963 rows and no re-insert. See deleteRowsBulk().
    deleteRowsBulk(sh, rowsToDelete);
  }
  if (!rows.length) return path;
  var startRow = sh.getLastRow() + 1;
  forceTextColumn(sh, startRow, rows.length, 1); // Ticker (col 1 here) -- see forceTextColumn()
  sh.getRange(startRow, 1, rows.length, DAILY_PRICES_HEADERS.length).setValues(rows);
  formatDailyPricesRows(sh, startRow, rows.length);
  return path;
}

// ── Row-count audit for "Daily All Tickers" (stock_summary) ────────────────
// One-off diagnostic: =COUNTA(C2:C) on this tab read 339405 against an
// expected 339408 from the clean source parquet (0 duplicate (StockCode,Date)
// pairs, 0 null Dates/StockCodes, verified independently) -- a 3-row gap that
// appeared AFTER the getOrResetDailyPricesSheet reset-bug fix above was
// already confirmed exact (that fix's own backfill re-run posted exactly the
// predicted 105,476 rows across 22 batches, all HTTP 200). This function
// re-counts the live sheet's rows per trading date (column C) and compares
// against EXPECTED_STOCK_SUMMARY_COUNTS -- the per-date row count computed
// from the clean source -- to find which specific date(s) are short, which is
// a far narrower place to look for the missing 3 rows than the raw total.
// Also flags any date value present in column C that ISN'T one of the 354
// expected trading dates (2025-03-11..2026-09-11), which would point to a
// stray/garbage value rather than a simple undercount.
//
// Run: open this project in the Apps Script editor, select "auditDailyPricesCounts"
// in the function dropdown, click Run, then View > Logs (or View > Executions)
// for the output. Read-only -- makes no changes to the sheet.
var EXPECTED_STOCK_SUMMARY_COUNTS = [
  ["2025-03-11",957], ["2025-03-12",957], ["2025-03-13",957], ["2025-03-14",957], ["2025-03-17",957], ["2025-03-18",957], ["2025-03-19",957], ["2025-03-20",957], ["2025-03-21",957], ["2025-03-24",957], ["2025-03-25",958], ["2025-03-26",958], ["2025-03-27",958], ["2025-04-08",958], ["2025-04-09",958], ["2025-04-10",958], ["2025-04-11",958], ["2025-04-14",959], ["2025-04-15",960], ["2025-04-16",960], ["2025-04-17",959], ["2025-04-21",959], ["2025-04-22",959], ["2025-04-23",959], ["2025-04-24",959], ["2025-04-25",959], ["2025-04-28",959], ["2025-04-29",959], ["2025-04-30",959], ["2025-05-02",959], ["2025-05-05",959], ["2025-05-06",959], ["2025-05-07",959], ["2025-05-08",960], ["2025-05-09",960], ["2025-05-14",960], ["2025-05-15",960], ["2025-05-16",960], ["2025-05-19",960], ["2025-05-20",960], ["2025-05-21",960], ["2025-05-22",960], ["2025-05-23",960], ["2025-05-26",960], ["2025-05-27",960], ["2025-05-28",960], ["2025-06-02",960], ["2025-06-03",960], ["2025-06-04",960], ["2025-06-05",960], ["2025-06-10",960], ["2025-06-11",960], ["2025-06-12",960], ["2025-06-13",960], ["2025-06-16",960], ["2025-06-17",960], ["2025-06-18",960], ["2025-06-19",960], ["2025-06-20",960], ["2025-06-23",960], ["2025-06-24",960], ["2025-06-25",960], ["2025-06-26",960], ["2025-06-30",960], ["2025-07-01",960], ["2025-07-02",960], ["2025-07-03",960], ["2025-07-04",960], ["2025-07-07",960], ["2025-07-08",962], ["2025-07-09",964], ["2025-07-10",968], ["2025-07-11",968], ["2025-07-14",968], ["2025-07-15",968], ["2025-07-16",968], ["2025-07-17",968], ["2025-07-18",968], ["2025-07-21",956], ["2025-07-22",956], ["2025-07-23",956], ["2025-07-24",956], ["2025-07-25",956], ["2025-07-28",956], ["2025-07-29",956], ["2025-07-30",956], ["2025-07-31",956], ["2025-08-01",956], ["2025-08-04",956], ["2025-08-05",956], ["2025-08-06",956], ["2025-08-07",956], ["2025-08-08",956], ["2025-08-11",956], ["2025-08-12",956], ["2025-08-13",956], ["2025-08-14",956], ["2025-08-15",956], ["2025-08-19",956], ["2025-08-20",956], ["2025-08-21",956], ["2025-08-22",956], ["2025-08-25",956], ["2025-08-26",956], ["2025-08-27",956], ["2025-08-28",956], ["2025-08-29",956], ["2025-09-01",956], ["2025-09-02",956], ["2025-09-03",956], ["2025-09-04",956], ["2025-09-08",956], ["2025-09-09",956], ["2025-09-10",956], ["2025-09-11",956], ["2025-09-12",956], ["2025-09-15",956], ["2025-09-16",956], ["2025-09-17",956], ["2025-09-18",956], ["2025-09-19",956], ["2025-09-22",956], ["2025-09-23",957], ["2025-09-24",957], ["2025-09-25",957], ["2025-09-26",957], ["2025-09-29",957], ["2025-09-30",957], ["2025-10-01",957], ["2025-10-02",956], ["2025-10-03",956], ["2025-10-06",956], ["2025-10-07",956], ["2025-10-08",956], ["2025-10-09",956], ["2025-10-10",956], ["2025-10-13",956], ["2025-10-14",956], ["2025-10-15",956], ["2025-10-16",956], ["2025-10-17",956], ["2025-10-20",956], ["2025-10-21",956], ["2025-10-22",956], ["2025-10-23",956], ["2025-10-24",956], ["2025-10-27",956], ["2025-10-28",956], ["2025-10-29",956], ["2025-10-30",955], ["2025-10-31",955], ["2025-11-03",955], ["2025-11-04",955], ["2025-11-05",955], ["2025-11-06",956], ["2025-11-07",956], ["2025-11-10",956], ["2025-11-11",956], ["2025-11-12",956], ["2025-11-13",956], ["2025-11-14",956], ["2025-11-17",956], ["2025-11-18",956], ["2025-11-19",956], ["2025-11-20",956], ["2025-11-21",956], ["2025-11-24",956], ["2025-11-25",956], ["2025-11-26",956], ["2025-11-27",956], ["2025-11-28",956], ["2025-12-01",956], ["2025-12-02",956], ["2025-12-03",956], ["2025-12-04",956], ["2025-12-05",956], ["2025-12-08",957], ["2025-12-09",957], ["2025-12-10",957], ["2025-12-11",957], ["2025-12-12",957], ["2025-12-15",957], ["2025-12-16",957], ["2025-12-17",958], ["2025-12-18",958], ["2025-12-19",958], ["2025-12-22",958], ["2025-12-23",958], ["2025-12-24",958], ["2025-12-29",958], ["2025-12-30",958], ["2026-01-02",958], ["2026-01-05",958], ["2026-01-06",958], ["2026-01-07",958], ["2026-01-08",958], ["2026-01-09",958], ["2026-01-12",958], ["2026-01-13",958], ["2026-01-14",958], ["2026-01-15",958], ["2026-01-19",958], ["2026-01-20",958], ["2026-01-21",958], ["2026-01-22",958], ["2026-01-23",958], ["2026-01-26",958], ["2026-01-27",958], ["2026-01-28",958], ["2026-01-29",958], ["2026-01-30",958], ["2026-02-02",958], ["2026-02-03",958], ["2026-02-04",958], ["2026-02-05",958], ["2026-02-06",958], ["2026-02-09",958], ["2026-02-10",958], ["2026-02-11",958], ["2026-02-12",958], ["2026-02-13",958], ["2026-02-18",958], ["2026-02-19",958], ["2026-02-20",958], ["2026-02-23",958], ["2026-02-24",958], ["2026-02-25",958], ["2026-02-26",958], ["2026-02-27",958], ["2026-03-02",958], ["2026-03-03",958], ["2026-03-04",958], ["2026-03-05",958], ["2026-03-06",958], ["2026-03-09",958], ["2026-03-10",958], ["2026-03-11",958], ["2026-03-12",958], ["2026-03-13",958], ["2026-03-16",958], ["2026-03-17",958], ["2026-03-25",958], ["2026-03-26",958], ["2026-03-27",958], ["2026-03-30",958], ["2026-03-31",958], ["2026-04-01",958], ["2026-04-02",958], ["2026-04-06",958], ["2026-04-07",958], ["2026-04-08",958], ["2026-04-09",958], ["2026-04-10",959], ["2026-04-13",959], ["2026-04-14",959], ["2026-04-15",959], ["2026-04-16",959], ["2026-04-17",959], ["2026-04-20",959], ["2026-04-21",959], ["2026-04-22",959], ["2026-04-23",959], ["2026-04-24",959], ["2026-04-27",959], ["2026-04-28",959], ["2026-04-29",959], ["2026-04-30",959], ["2026-05-04",959], ["2026-05-05",959], ["2026-05-06",959], ["2026-05-07",959], ["2026-05-08",959], ["2026-05-11",959], ["2026-05-12",959], ["2026-05-13",959], ["2026-05-18",959], ["2026-05-19",959], ["2026-05-20",959], ["2026-05-21",959], ["2026-05-22",959], ["2026-05-25",959], ["2026-05-26",959], ["2026-05-29",959], ["2026-06-02",959], ["2026-06-03",959], ["2026-06-04",959], ["2026-06-05",959], ["2026-06-08",959], ["2026-06-09",959], ["2026-06-10",959], ["2026-06-11",959], ["2026-06-12",959], ["2026-06-15",959], ["2026-06-17",959], ["2026-06-18",959], ["2026-06-19",959], ["2026-06-22",959], ["2026-06-23",959], ["2026-06-24",959], ["2026-06-25",959], ["2026-06-26",959], ["2026-06-29",959], ["2026-06-30",959], ["2026-07-01",959], ["2026-07-02",959], ["2026-07-03",959], ["2026-07-06",959], ["2026-07-07",961], ["2026-07-08",963], ["2026-07-09",964], ["2026-07-10",965], ["2026-07-13",965], ["2026-07-14",965], ["2026-07-15",965], ["2026-07-16",965], ["2026-07-17",965], ["2026-07-20",965], ["2026-07-21",965], ["2026-07-22",965], ["2026-07-23",965], ["2026-07-24",965], ["2026-07-27",965], ["2026-07-28",965], ["2026-07-29",965], ["2026-07-30",963], ["2026-07-31",963], ["2026-08-03",963], ["2026-08-04",963], ["2026-08-05",963], ["2026-08-06",963], ["2026-08-07",963], ["2026-08-10",963], ["2026-08-11",963], ["2026-08-12",963], ["2026-08-13",963], ["2026-08-14",963], ["2026-08-18",963], ["2026-08-19",963], ["2026-08-20",963], ["2026-08-21",963], ["2026-08-24",963], ["2026-08-26",963], ["2026-08-27",963], ["2026-08-28",963], ["2026-08-31",963], ["2026-09-01",963], ["2026-09-02",963], ["2026-09-03",963], ["2026-09-04",963], ["2026-09-07",963], ["2026-09-08",963], ["2026-09-09",963], ["2026-09-10",963], ["2026-09-11",963]
];

function auditDailyPricesCounts() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(DAILY_PRICES_TAB_NAME);
  if (!sh) {
    Logger.log("Sheet '" + DAILY_PRICES_TAB_NAME + "' not found.");
    return;
  }
  var lastRow = sh.getLastRow();
  if (lastRow < 2) {
    Logger.log("No data rows found.");
    return;
  }
  // Column C = Date (3rd column -- see DAILY_PRICES_HEADERS / the row shape
  // appendDailyPricesInit and appendDailyPrices both write).
  var dateVals = sh.getRange(2, 3, lastRow - 1, 1).getValues();
  var tz = Session.getScriptTimeZone();
  var actualCounts = {};
  for (var i = 0; i < dateVals.length; i++) {
    var d = dateVals[i][0];
    var key = (d instanceof Date) ? Utilities.formatDate(d, tz, "yyyy-MM-dd") : String(d).trim();
    actualCounts[key] = (actualCounts[key] || 0) + 1;
  }

  var mismatches = [];
  var expectedTotal = 0;
  var expectedDatesSeen = {};
  for (var j = 0; j < EXPECTED_STOCK_SUMMARY_COUNTS.length; j++) {
    var date = EXPECTED_STOCK_SUMMARY_COUNTS[j][0];
    var expected = EXPECTED_STOCK_SUMMARY_COUNTS[j][1];
    expectedDatesSeen[date] = true;
    expectedTotal += expected;
    var actual = actualCounts[date] || 0;
    if (actual !== expected) {
      mismatches.push([date, expected, actual, actual - expected]);
    }
  }

  var unexpectedDates = [];
  for (var key2 in actualCounts) {
    if (!expectedDatesSeen[key2]) unexpectedDates.push([key2, actualCounts[key2]]);
  }

  Logger.log("=== Daily All Tickers row-count audit ===");
  Logger.log("Total rows in sheet (excl. header): " + dateVals.length);
  Logger.log("Expected total (source parquet):    " + expectedTotal);
  Logger.log("Difference: " + (dateVals.length - expectedTotal));
  Logger.log("");
  if (mismatches.length === 0) {
    Logger.log("No per-date mismatches found against the 354 expected trading dates.");
  } else {
    Logger.log(mismatches.length + " date(s) with a row-count mismatch:");
    for (var k = 0; k < mismatches.length; k++) {
      Logger.log("  " + mismatches[k][0] + ": expected " + mismatches[k][1] +
        ", actual " + mismatches[k][2] + " (diff " + mismatches[k][3] + ")");
    }
  }
  Logger.log("");
  if (unexpectedDates.length === 0) {
    Logger.log("No unexpected date values found in column C.");
  } else {
    Logger.log(unexpectedDates.length + " unexpected date value(s) in column C (not among the 354 expected trading dates):");
    for (var m = 0; m < unexpectedDates.length; m++) {
      Logger.log("  '" + unexpectedDates[m][0] + "': " + unexpectedDates[m][1] + " row(s)");
    }
  }
}
// ── One-time duplicate-row cleanup for "Daily All Tickers" ─────────────────
// Companion to auditDailyPricesCounts() above. That audit (run via the
// Audit!H1 QUERY/VLOOKUP sheet, not the Apps Script function -- see below)
// found the full explanation for the -3 row discrepancy: it isn't 3 missing
// rows, it's two separate incidents that nearly cancel out --
//   MISSING entirely (0 rows in the sheet): 2025-09-19, 09-22, 09-23, 09-24,
//     09-25 (4,783 rows that should be there and aren't)
//   DUPLICATED (2x expected rows): 2025-10-03, 10-06, 10-07, 10-08, 10-09
//     (4,780 extra rows from being posted twice)
// Net: -4,783 + 4,780 = -3, exactly matching the discrepancy. The missing
// dates are fixed separately by removing them from
// .backfill_daily_prices_checkpoint and re-running backfill_daily_prices.py
// (not an Apps Script concern, since the rows just need posting once).
// THIS function only handles the duplicate side, which does need a script --
// deleting specific rows isn't something a spreadsheet formula can do.
//
// Uses TextFinder (a native Sheets search, not getValues()+a JS loop) so it
// doesn't repeat auditDailyPricesCounts()'s mistake of pulling the whole
// 339k-row column into script memory -- that's what hit the 6-minute
// execution cap last time. TextFinder runs server-side and only returns the
// handful of matching cells, so this should finish in a few seconds.
//
// Run removeDuplicateDates_preview() FIRST (read-only -- logs what it would
// delete without touching anything). Only after reviewing that output, run
// removeDuplicateDates_apply() to actually delete. Both use the same safety
// rule: for a date to be touched at all, the number of matching rows found
// must be EXACTLY 2x the expected count below -- anything else is left
// alone and logged for manual review, never guessed at.
var DUPLICATE_DATES_TO_FIX = {
  "2025-10-03": 956,
  "2025-10-06": 956,
  "2025-10-07": 956,
  "2025-10-08": 956,
  "2025-10-09": 956
};

function removeDuplicateDates_preview() { removeDuplicateDates_(true); }
function removeDuplicateDates_apply() { removeDuplicateDates_(false); }

function removeDuplicateDates_(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(DAILY_PRICES_TAB_NAME);
  if (!sh) {
    Logger.log("Sheet '" + DAILY_PRICES_TAB_NAME + "' not found.");
    return;
  }
  var lastRow = sh.getLastRow();
  var colCRange = sh.getRange(1, 3, lastRow, 1); // whole column C, header included (harmless)

  var allRowsToDelete = [];
  var dates = Object.keys(DUPLICATE_DATES_TO_FIX);
  for (var i = 0; i < dates.length; i++) {
    var date = dates[i];
    var expected = DUPLICATE_DATES_TO_FIX[date];
    var tf = colCRange.createTextFinder(date).matchEntireCell(true).useRegularExpression(false);
    var matches = tf.findAll();
    var rowNums = matches.map(function (r) { return r.getRow(); }).sort(function (a, b) { return a - b; });

    Logger.log(date + ": found " + rowNums.length + " row(s) (expected " + expected +
      ", so 2x = " + (2 * expected) + " if truly duplicated).");

    if (rowNums.length !== 2 * expected) {
      Logger.log("  SKIPPING " + date + " -- count isn't exactly 2x expected. Not touching this date; investigate manually.");
      continue;
    }

    // Append-only sheet: the FIRST time a date's batch was posted, it was
    // written to whatever was then the end of the sheet; any LATER duplicate
    // repost necessarily lands at a higher row number, no matter what other
    // dates were interleaved in between. So lowest `expected` row numbers =
    // the original; the rest = the duplicate(s) to remove.
    var keep = rowNums.slice(0, expected);
    var toDelete = rowNums.slice(expected);
    Logger.log("  Keeping rows " + keep[0] + "-" + keep[keep.length - 1] +
      ", deleting rows " + toDelete[0] + "-" + toDelete[toDelete.length - 1] +
      " (" + toDelete.length + " row(s)).");
    allRowsToDelete = allRowsToDelete.concat(toDelete);
  }

  Logger.log("");
  if (allRowsToDelete.length === 0) {
    Logger.log("Nothing to delete (either no dates matched 2x expected, or all were skipped).");
    return;
  }

  Logger.log((dryRun ? "[PREVIEW -- no changes made] " : "[APPLYING] ") +
    "Total rows to delete: " + allRowsToDelete.length);

  if (dryRun) {
    Logger.log("This was a preview. Review the counts above, then run removeDuplicateDates_apply() to actually delete.");
    return;
  }

  // deleteRow() once per row is what timed out last time: on a 339k-row sheet, every
  // single-row delete shifts every row below it, so 4,780 individual calls compounds into
  // a multi-minute operation. Each duplicate block came from one contiguous setValues()
  // write in the first place, so collapse allRowsToDelete into contiguous runs and issue
  // one bulk deleteRows(start, count) per run instead -- normally just a handful of calls
  // total regardless of how many rows they cover.
  allRowsToDelete.sort(function (a, b) { return a - b; });
  var runs = [];
  var runStart = allRowsToDelete[0];
  var runLen = 1;
  for (var k = 1; k < allRowsToDelete.length; k++) {
    if (allRowsToDelete[k] === allRowsToDelete[k - 1] + 1) {
      runLen++;
    } else {
      runs.push([runStart, runLen]);
      runStart = allRowsToDelete[k];
      runLen = 1;
    }
  }
  runs.push([runStart, runLen]);

  Logger.log("Grouped into " + runs.length + " contiguous run(s):");
  for (var m = 0; m < runs.length; m++) {
    Logger.log("  rows " + runs[m][0] + "-" + (runs[m][0] + runs[m][1] - 1) + " (" + runs[m][1] + " row(s))");
  }

  // Delete runs in descending start-row order so earlier runs' row numbers stay valid.
  runs.sort(function (a, b) { return b[0] - a[0]; });
  for (var j = 0; j < runs.length; j++) {
    sh.deleteRows(runs[j][0], runs[j][1]);
  }
  Logger.log("Deleted " + allRowsToDelete.length + " duplicate row(s) in " + runs.length + " bulk operation(s). New last row: " + sh.getLastRow());
}
// ── Cell-usage diagnostic (all tabs) ────────────────────────────────────────
// Added after the Sep19-25 repost returned HTTP 200 but with an HTML error
// body: "Exception: This action would increase the number of cells in the
// workbook beyond the 20,000,000 cell limit." This is Google Sheets' hard,
// workbook-wide ceiling -- 20,000,000 cells summed across EVERY tab, counted
// by each sheet's ALLOCATED grid (getMaxRows() x getMaxColumns()), not by how
// much of it actually has data. A sheet that was ever .clear()'d or had its
// column count balloon (e.g. the old getLastColumn() instability bug this
// file's reset-fix addresses above) can stay oversized indefinitely --
// clearing content doesn't shrink the allocated grid, only deleteRows()/
// deleteColumns() does that.
// Run this first to see WHERE the 20M is being spent before trimming anything.
function reportCellUsage() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  var total = 0;
  Logger.log("=== Cell usage across all tabs (counts toward Sheets' 20,000,000 limit) ===");
  for (var i = 0; i < sheets.length; i++) {
    var sh = sheets[i];
    var maxRows = sh.getMaxRows();
    var maxCols = sh.getMaxColumns();
    var allocated = maxRows * maxCols;
    var usedRows = sh.getLastRow();
    var usedCols = sh.getLastColumn();
    total += allocated;
    Logger.log(sh.getName() + ": allocated " + maxRows + " x " + maxCols + " = " +
      allocated.toLocaleString() + " cells  |  actually used: " + usedRows + " x " + usedCols +
      " = " + (usedRows * usedCols).toLocaleString() + " cells" +
      (allocated > usedRows * usedCols * 2 ? "   <-- allocated is more than 2x what's used" : ""));
  }
  Logger.log("");
  Logger.log("TOTAL allocated: " + total.toLocaleString() + " / 20,000,000 (" +
    (100 * total / 20000000).toFixed(1) + "%)");
}
// ── Free up the 20M-cell ceiling: trim "Daily All Tickers"'s phantom columns ─
// reportCellUsage() above found the whole problem in one place: this tab is
// allocated 57 columns but only uses 10 -- 47 x 335,477 rows = 15,767,419
// wasted cells, 97.9% of the workbook's entire 19,537,698-cell total (20M
// limit). Clearing/resetting a sheet's CONTENT (what getOrResetDailyPricesSheet
// above does) never shrinks its ALLOCATED grid -- only deleteColumns()/
// deleteRows() do that, which is presumably how this tab ended up this wide in
// the first place (likely from whatever the sheet's size was before the
// historical-data backfill started writing into it).
// Computes the column count to keep from the sheet's OWN current
// getLastColumn() rather than hardcoding DAILY_PRICES_HEADERS.length, so this
// is correct even if they've ever drifted apart.
function trimDailyAllTickersColumns() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(DAILY_PRICES_TAB_NAME);
  if (!sh) {
    Logger.log("Sheet '" + DAILY_PRICES_TAB_NAME + "' not found.");
    return;
  }
  var maxCols = sh.getMaxColumns();
  var usedCols = sh.getLastColumn();
  var maxRows = sh.getMaxRows();

  Logger.log(DAILY_PRICES_TAB_NAME + ": currently allocated " + maxCols + " column(s), " +
    usedCols + " actually used.");

  if (maxCols <= usedCols) {
    Logger.log("Nothing to trim -- already at its used width.");
    return;
  }

  var toDelete = maxCols - usedCols;
  var freed = toDelete * maxRows;
  Logger.log("Deleting columns " + (usedCols + 1) + "-" + maxCols + " (" + toDelete +
    " column(s)) -- frees ~" + freed.toLocaleString() + " cells.");

  sh.deleteColumns(usedCols + 1, toDelete);

  Logger.log("Done. New allocated width: " + sh.getMaxColumns() + " column(s).");
  Logger.log("Re-run reportCellUsage() to see the new workbook-wide total.");
}
