/**
 * PURCHASE REQUEST SYSTEM — data layer (performance).
 *
 * getSS_() now returns a CachedSpreadsheet_ instead of the raw
 * Spreadsheet. It behaves like the real one for everything this app
 * uses, but:
 *
 *   1. The sheet list is read ONCE per request (was: one getSheetByName
 *      call per sheet access, 10-20 per page load).
 *   2. Each sheet is read ONCE per request (one getDataRange().getValues());
 *      every later getLastRow / getLastColumn / getRange().getValues() /
 *      getValue() is answered from memory.
 *   3. Writes go straight to the real sheet. The rows they touch are
 *      marked "dirty", and the next read of those rows fetches just those
 *      rows again from the sheet, so a read after a write always sees
 *      what the sheet really holds (including any value Sheets converts,
 *      e.g. "2026-11-05" -> a date). Because most reads no longer reach
 *      the server, Apps Script can batch consecutive writes into one call
 *      instead of flushing before every read.
 *   4. A few read-only lookup sheets (Client Master, Employee Master,
 *      Users) are also kept in CacheService for 10 minutes. Sheets the
 *      app updates by row number (Inventory, Vendors, Tools, ...) are
 *      never kept between requests, so a row deleted by hand can never
 *      make a save land on the wrong row.
 *
 * Nothing in this file decides a quantity, a rate, a status or a total.
 */

/* Per-request state. Apps Script starts every request with fresh globals. */
var DB_ = null;

function db_() {
  if (!DB_) DB_ = { ss: null, byName: null, sheets: {}, masters: null, written: {} };
  return DB_;
}

var LOOKUP_CACHE_TTL_SECONDS_ = 600;
var LOOKUP_CACHE_PREFIX_ = 'PRSM1|';
var LOOKUP_CACHE_CHUNK_ = 24000;     // characters per cache entry (limit is 100 KB)
var LOOKUP_CACHE_PRELOAD_CHUNKS_ = 4;
var SMALL_SHEET_ROWS_ = 2000;        // a big sheet below this size is still read whole on first touch
var DIRTY_FULL_RELOAD_ = 400;        // more dirty rows than this: re-read the whole sheet

/** Read-only lookup sheets that may be cached between requests. */
function lookupSheetNames_() {
  return [CLIENT_MASTER_SHEET_NAME, EMPLOYEE_MASTER_SHEET_NAME, USERS_SHEET_NAME];
}

function isLookupSheet_(name) {
  return lookupSheetNames_().indexOf(name) !== -1;
}

/**
 * Sheets with thousands of rows that are often only appended to (a new
 * request, a status log line). Their size is asked first, so appending
 * a row never reads the whole sheet. Every other sheet is small and is
 * read whole on first touch, which costs fewer calls.
 */
function bigSheetNames_() {
  return [REQUESTS_SHEET_NAME, ORDER_STATUS_HISTORY_SHEET_NAME];
}

function isBigSheet_(name) {
  return bigSheetNames_().indexOf(name) !== -1;
}

/** The bound spreadsheet, wrapped (null if there is none). */
function getSS_() {
  const d = db_();
  if (!d.ss) {
    const raw = SpreadsheetApp.getActiveSpreadsheet();
    if (!raw) return null;
    d.ss = new CachedSpreadsheet_(raw);
  }
  return d.ss;
}

/* ------------------------------------------------------------------ */
/* CachedSpreadsheet_                                                   */
/* ------------------------------------------------------------------ */

function CachedSpreadsheet_(raw) {
  this.raw = raw;
}

CachedSpreadsheet_.prototype.index_ = function () {
  const d = db_();
  if (!d.byName) {
    d.byName = {};
    this.raw.getSheets().forEach(function (sh) { d.byName[sh.getName()] = sh; });
  }
  return d.byName;
};

CachedSpreadsheet_.prototype.wrap_ = function (name, rawSheet) {
  const d = db_();
  if (!d.sheets[name]) d.sheets[name] = new CachedSheet_(rawSheet, name);
  return d.sheets[name];
};

CachedSpreadsheet_.prototype.getSheetByName = function (name) {
  const raw = this.index_()[name];
  if (raw) return this.wrap_(name, raw);
  // v9: after the merge, old tab names live inside "Records" / "Lists & Settings".
  const v = virtualSheet_(name);
  return v ? this.wrap_(name, v) : null;
};

CachedSpreadsheet_.prototype.insertSheet = function () {
  const wanted = arguments[0];
  if (typeof wanted === 'string' && !this.index_()[wanted] && mergedHome_(wanted)) {
    // A section/table is added to the merged tab instead of creating a new tab.
    if (isRecordType_(wanted)) recordsStore_().addSection(wanted); else listsStore_().addBlock(wanted);
    delete db_().sheets[wanted];
    return this.wrap_(wanted, virtualSheet_(wanted));
  }
  const raw = this.raw.insertSheet.apply(this.raw, arguments);
  const name = raw.getName();
  this.index_()[name] = raw;
  delete db_().sheets[name];
  return this.wrap_(name, raw);
};

CachedSpreadsheet_.prototype.getSheets = function () {
  const self = this;
  const idx = this.index_();
  return this.raw.getSheets().map(function (sh) { const n = sh.getName(); idx[n] = sh; return self.wrap_(n, sh); });
};

CachedSpreadsheet_.prototype.deleteSheet = function (sheet) {
  const raw = sheet && sheet.raw ? sheet.raw : sheet;
  const name = raw.getName();
  this.raw.deleteSheet(raw);
  delete this.index_()[name];
  delete db_().sheets[name];
};

['getId', 'getUrl', 'getName', 'toast', 'getSpreadsheetTimeZone', 'getActiveSheet', 'getOwner']
  .forEach(function (m) {
    CachedSpreadsheet_.prototype[m] = function () { return this.raw[m].apply(this.raw, arguments); };
  });

/* ------------------------------------------------------------------ */
/* CachedSheet_ / CachedRange_                                          */
/* ------------------------------------------------------------------ */

function CachedSheet_(raw, name) {
  this.raw = raw;
  this.name = name;
  this.vals = null;    // full values (rows x cols), or null when not loaded
  this.dirty = {};     // row numbers written since the last read (only while vals is loaded)
  this.dirtyCount = 0;
  this.lr = null;      // last row, when known without loading
  this.lc = null;      // last column, when known without loading
  this.head = null;    // header row, when read without loading the sheet
}

/** Forget everything (after a structural change). */
CachedSheet_.prototype.reset_ = function () {
  this.vals = null; this.dirty = {}; this.dirtyCount = 0;
  this.lr = null; this.lc = null; this.head = null;
};

/** Called on every write: keeps the copy honest and the lookup cache out of the way. */
CachedSheet_.prototype.wrote_ = function (row, numRows, lastCol) {
  const d = db_();
  if (isLookupSheet_(this.name) && !d.written[this.name]) lookupCacheClear_([this.name]);
  d.written[this.name] = true;
  dataStamp_();
  if (this.vals === null) { this.lr = null; this.lc = null; this.head = null; return; }
  for (let r = row; r < row + numRows; r++) {
    if (!this.dirty[r]) { this.dirty[r] = true; this.dirtyCount++; }
  }
  this.writeWidth = Math.max(this.writeWidth || 0, lastCol);
};

/** Full values, read once per request; re-fetches only rows written since. */
CachedSheet_.prototype.values_ = function () {
  if (this.vals === null) {
    const cached = lookupCacheGet_(this.name);
    if (cached) {
      this.vals = cached;
    } else {
      let v = this.raw.getDataRange().getValues();
      if (v.length === 1 && v[0].length === 1 && v[0][0] === '') v = [];
      this.vals = v;
      lookupCachePut_(this.name, v);
    }
    this.dirty = {}; this.dirtyCount = 0; this.writeWidth = 0;
    return this.vals;
  }
  if (this.dirtyCount) this.refresh_();
  return this.vals;
};

/** Re-reads the dirty rows (or the whole sheet if many), then trims to the real last row/column. */
CachedSheet_.prototype.refresh_ = function () {
  const rows = Object.keys(this.dirty).map(Number).sort(function (a, b) { return a - b; });
  this.dirty = {}; this.dirtyCount = 0;
  const width = Math.max(this.vals.length ? this.vals[0].length : 0, this.writeWidth || 0);
  this.writeWidth = 0;
  if (rows.length > DIRTY_FULL_RELOAD_ || !width) {
    let v = this.raw.getDataRange().getValues();
    if (v.length === 1 && v[0].length === 1 && v[0][0] === '') v = [];
    this.vals = v;
    return;
  }
  const vals = this.vals;
  const oldLen = vals.length;
  const oldWidth = oldLen ? vals[0].length : 0;
  let maybeShrinkCols = width > oldWidth;
  runsOf_(rows).forEach(function (run) {
    const fresh = this.raw.getRange(run.start, 1, run.count, width).getValues();
    fresh.forEach(function (r, i) {
      const old = vals[run.start - 1 + i];
      if (old && oldWidth && old[oldWidth - 1] !== '' && r[oldWidth - 1] === '') maybeShrinkCols = true;
      vals[run.start - 1 + i] = r;
    });
  }, this);
  // Rows between the old end and a newly written row are empty in the sheet.
  for (let i = 0; i < vals.length; i++) if (!vals[i]) vals[i] = [];
  const isBlank = function (v) { return v === '' || v === null || v === undefined; };

  // Real last column = right-most column with content anywhere.
  let lastCol = Math.min(width, Math.max(oldWidth, width));
  if (maybeShrinkCols) {
    lastCol = 0;
    for (let i = 0; i < vals.length; i++) {
      const r = vals[i];
      for (let j = r.length - 1; j >= lastCol; j--) { if (!isBlank(r[j])) { lastCol = j + 1; break; } }
    }
  }
  // Real last row = bottom-most row with content.
  let lastRow = vals.length;
  while (lastRow > 0 && vals[lastRow - 1].slice(0, lastCol).every(isBlank)) lastRow--;
  vals.length = lastRow;
  for (let i = 0; i < vals.length; i++) {
    const r = vals[i];
    if (r.length > lastCol) r.length = lastCol;
    while (r.length < lastCol) r.push('');
  }
};

CachedSheet_.prototype.getLastRow = function () {
  if (this.vals !== null) return this.values_().length;
  if (!isBigSheet_(this.name)) return this.values_().length;
  if (this.lr === null) {
    this.lr = this.raw.getLastRow();
    // Most sheets are small: read it whole now, every later read is then free.
    if (this.lr <= SMALL_SHEET_ROWS_) return this.values_().length;
  }
  return this.lr;
};

CachedSheet_.prototype.getLastColumn = function () {
  if (this.vals !== null || !isBigSheet_(this.name)) {
    const v = this.values_();
    return v.length ? v[0].length : 0;
  }
  if (this.lc === null) this.lc = this.raw.getLastColumn();
  return this.lc;
};

CachedSheet_.prototype.getRange = function (row, column, numRows, numColumns) {
  if (typeof row === 'string') throw new Error('A1 ranges are not supported by the data layer: ' + row);
  return new CachedRange_(this, row, column, numRows === undefined ? 1 : numRows, numColumns === undefined ? 1 : numColumns);
};

CachedSheet_.prototype.getDataRange = function () {
  const lr = Math.max(1, this.getLastRow()), lc = Math.max(1, this.getLastColumn());
  return this.getRange(1, 1, lr, lc);
};

CachedSheet_.prototype.appendRow = function (values) {
  const next = this.vals !== null ? this.values_().length + 1 : null;
  this.raw.appendRow(values);
  if (next === null) { this.wrote_(1, 0, values.length); return this; }
  this.wrote_(next, 1, values.length);
  return this;
};

CachedSheet_.prototype.deleteRows = function (row, howMany) {
  // Settle rows written earlier BEFORE the sheet shifts them.
  if (this.vals !== null) this.values_();
  this.raw.deleteRows(row, howMany);
  db_().written[this.name] = true;
  dataStamp_();
  if (isLookupSheet_(this.name)) lookupCacheClear_([this.name]);
  if (this.vals === null) { this.reset_(); return this; }
  const gone = this.vals.splice(row - 1, howMany);
  // The deleted rows may have held the only content in the last column.
  const width = this.vals.length ? this.vals[0].length : 0;
  if (width && gone.some(function (r) { return r[width - 1] !== '' && r[width - 1] !== null && r[width - 1] !== undefined; })) {
    let lastCol = 0;
    this.vals.forEach(function (r) {
      for (let j = r.length - 1; j >= lastCol; j--) { if (r[j] !== '' && r[j] !== null && r[j] !== undefined) { lastCol = j + 1; break; } }
    });
    this.vals.forEach(function (r) { r.length = lastCol; });
    while (this.vals.length && this.vals[this.vals.length - 1].every(function (v) { return v === ''; })) this.vals.pop();
  }
  return this;
};
CachedSheet_.prototype.deleteRow = function (row) { return this.deleteRows(row, 1); };

// Other structural changes: pass through, then forget the copy.
['insertRowAfter', 'insertRowsAfter', 'insertRowBefore', 'insertRowsBefore', 'insertColumnAfter',
 'insertColumnsAfter', 'insertColumnBefore', 'deleteColumn', 'deleteColumns', 'sort', 'clear', 'clearContents']
  .forEach(function (method) {
    CachedSheet_.prototype[method] = function () {
      this.raw[method].apply(this.raw, arguments);
      db_().written[this.name] = true;
      dataStamp_();
      if (isLookupSheet_(this.name)) lookupCacheClear_([this.name]);
      this.reset_();
      return this;
    };
  });

// Plain pass-through.
['getName', 'getSheetName', 'getSheetId', 'getMaxRows', 'getMaxColumns', 'getParent', 'setFrozenRows',
 'getFrozenRows', 'setColumnWidth', 'setColumnWidths', 'hideSheet', 'showSheet', 'activate', 'setTabColor', 'isSheetHidden']
  .forEach(function (method) {
    CachedSheet_.prototype[method] = function () {
      const out = this.raw[method].apply(this.raw, arguments);
      return out === this.raw ? this : out;
    };
  });

function CachedRange_(sheet, row, column, numRows, numColumns) {
  this.sheet = sheet;
  this.row = row;
  this.column = column;
  this.numRows = numRows;
  this.numColumns = numColumns;
}

CachedRange_.prototype.raw_ = function () {
  return this.sheet.raw.getRange(this.row, this.column, this.numRows, this.numColumns);
};

CachedRange_.prototype.getValues = function () {
  const s = this.sheet;
  // Header-only read on a big, not-yet-loaded sheet: don't load the whole sheet.
  if (s.vals === null && this.row === 1 && this.numRows === 1 && isBigSheet_(s.name) && s.lr !== null && s.lr > SMALL_SHEET_ROWS_) {
    if (s.head === null) {
      const lc = s.getLastColumn();
      s.head = lc ? s.raw.getRange(1, 1, 1, lc).getValues()[0] : [];
    }
    const h = [];
    for (let j = 0; j < this.numColumns; j++) {
      const v = s.head[this.column - 1 + j];
      h.push(v === undefined || v === null ? '' : v);
    }
    return [h];
  }
  // v10: a small part of a big, not-yet-loaded sheet (a few columns, or a few rows) is read
  // straight from the sheet instead of loading all of it. Nothing is cached yet, so this is
  // exactly what the sheet holds (writes in this request went straight to the sheet).
  if (s.vals === null && isBigSheet_(s.name)) {
    const lr = s.getLastRow(), lc = Math.max(1, s.getLastColumn());
    if (lr > SMALL_SHEET_ROWS_ && this.numRows * this.numColumns < lr * lc * 0.6) {
      return this.raw_().getValues().map(function (row) {
        return row.map(function (v) { return v === undefined || v === null ? '' : v; });
      });
    }
  }
  const all = s.values_();
  const out = [];
  for (let i = 0; i < this.numRows; i++) {
    const src = all[this.row - 1 + i] || [];
    const row = [];
    for (let j = 0; j < this.numColumns; j++) {
      let v = src[this.column - 1 + j];
      if (v === undefined || v === null) v = '';
      row.push(v instanceof Date ? new Date(v.getTime()) : v);
    }
    out.push(row);
  }
  return out;
};

CachedRange_.prototype.getValue = function () { return this.getValues()[0][0]; };
CachedRange_.prototype.getRow = function () { return this.row; };
CachedRange_.prototype.getColumn = function () { return this.column; };
CachedRange_.prototype.getNumRows = function () { return this.numRows; };
CachedRange_.prototype.getNumColumns = function () { return this.numColumns; };
CachedRange_.prototype.getLastRow = function () { return this.row + this.numRows - 1; };
CachedRange_.prototype.getLastColumn = function () { return this.column + this.numColumns - 1; };
CachedRange_.prototype.getSheet = function () { return this.sheet; };

['setValues', 'setValue', 'clearContent', 'clear', 'setFormula', 'setFormulas']
  .forEach(function (method) {
    CachedRange_.prototype[method] = function () {
      const r = this.raw_();
      r[method].apply(r, arguments);
      this.sheet.wrote_(this.row, this.numRows, this.column + this.numColumns - 1);
      return this;
    };
  });

// Formatting only: values unchanged, the copy stays valid.
['setFontWeight', 'setNumberFormat', 'setNumberFormats', 'setBackground', 'setFontColor', 'setHorizontalAlignment',
 'setVerticalAlignment', 'setWrap', 'setNote', 'setFontSize', 'setBorder', 'setDataValidation']
  .forEach(function (method) {
    CachedRange_.prototype[method] = function () {
      const r = this.raw_();
      r[method].apply(r, arguments);
      return this;
    };
  });

/** [5,6,7,10] -> [{start:5,count:3},{start:10,count:1}] */
function runsOf_(rowNumbers) {
  const runs = [];
  rowNumbers.forEach(function (n) {
    const last = runs[runs.length - 1];
    if (last && n === last.start + last.count) last.count++;
    else runs.push({ start: n, count: 1 });
  });
  return runs;
}

/* ------------------------------------------------------------------ */
/* Lookup cache (CacheService) — read-only lookup sheets only           */
/* ------------------------------------------------------------------ */

function lookupCache_() {
  try { return CacheService.getScriptCache(); } catch (err) { return null; }
}

function lookupKey_(name, part) {
  return LOOKUP_CACHE_PREFIX_ + name + '|' + part;
}

function lookupCacheLoad_() {
  const d = db_();
  d.masters = {};
  const cache = lookupCache_();
  if (!cache) return;
  const names = lookupSheetNames_();
  const keys = [];
  names.forEach(function (name) {
    keys.push(lookupKey_(name, 'n'));
    for (let i = 0; i < LOOKUP_CACHE_PRELOAD_CHUNKS_; i++) keys.push(lookupKey_(name, i));
  });
  let got;
  try { got = cache.getAll(keys) || {}; } catch (err) { return; }
  names.forEach(function (name) {
    const n = parseInt(got[lookupKey_(name, 'n')], 10);
    if (!(n > 0)) return;
    const parts = [];
    for (let i = 0; i < n; i++) {
      let part = got[lookupKey_(name, i)];
      if (part === undefined && i >= LOOKUP_CACHE_PRELOAD_CHUNKS_) {
        try { part = cache.get(lookupKey_(name, i)); } catch (err) { part = null; }
      }
      if (part === undefined || part === null) return;
      parts.push(part);
    }
    try {
      d.masters[name] = JSON.parse(parts.join(''), function (k, v) {
        return (v && typeof v === 'object' && v.hasOwnProperty('__d')) ? new Date(v.__d) : v;
      });
    } catch (err) { /* corrupt entry -> read the sheet */ }
  });
}

function lookupCacheGet_(name) {
  if (!isLookupSheet_(name)) return null;
  const d = db_();
  if (d.written[name]) return null;
  if (!d.masters) lookupCacheLoad_();
  return d.masters[name] || null;
}

function lookupCachePut_(name, values) {
  if (!isLookupSheet_(name) || db_().written[name]) return;
  const cache = lookupCache_();
  if (!cache) return;
  try {
    const text = JSON.stringify(values, function (k, v) {
      const raw = this[k];
      return raw instanceof Date ? { __d: raw.getTime() } : v;
    });
    const entries = {};
    let n = 0;
    for (let i = 0; i < text.length; i += LOOKUP_CACHE_CHUNK_) {
      entries[lookupKey_(name, n)] = text.slice(i, i + LOOKUP_CACHE_CHUNK_);
      n++;
    }
    entries[lookupKey_(name, 'n')] = String(n);
    cache.putAll(entries, LOOKUP_CACHE_TTL_SECONDS_);
  } catch (err) { /* cache is an optimisation only */ }
}

/** Forgets the cached copy of the given lookup sheets (all if omitted). */
function lookupCacheClear_(names) {
  const list = names || lookupSheetNames_();
  const d = db_();
  if (d.masters) list.forEach(function (n) { delete d.masters[n]; });
  const cache = lookupCache_();
  if (!cache) return;
  const keys = [];
  list.forEach(function (name) {
    keys.push(lookupKey_(name, 'n'));
    for (let i = 0; i < 40; i++) keys.push(lookupKey_(name, i));
  });
  try { cache.removeAll(keys); } catch (err) { /* ignore */ }
}

/** Menu / editor: drop every cached lookup sheet so the next request reads the sheets. */
function refreshLookupCache() {
  lookupCacheClear_();
  return 'Lookup cache cleared.';
}
/* ================================================================== */
/* Merged tabs (v9)                                                     */
/*                                                                      */
/* "Records" holds six kinds of records stacked in sections, one row    */
/* per record. Column A says which kind. Each section starts with its   */
/* own header row, "== Return & Damage ==" in column A and that         */
/* section's column names from column B. The sections are Return &     */
/* Damage, Tool Transactions, Vendor Ratings, Stock Batches, Inventory  */
/* History and Order Status History. Vendor Email Log is added the      */
/* first time an email is logged.                                       */
/*                                                                      */
/* "Lists & Settings" holds the small lists side by side. Row 1 has the */
/* table name and row 2 its headers. Rows start at row 3, with one      */
/* empty column between tables. The tables are Users, Employee Master,  */
/* Client Master, Tools, Vendors, Vendor Master, Material Details and   */
/* Vendor Purchase Client Mapping.                                      */
/*                                                                      */
/* The rest of the code still asks for the old tab names. Each name     */
/* becomes a "virtual sheet" here that behaves like the old tab: row 1  */
/* is the header, row 2 the first record, and so on. CachedSheet_ sits  */
/* on top of it unchanged.                                              */
/*                                                                      */
/* If an old tab still exists under its own name, it is used instead,   */
/* so this code also works on a spreadsheet that hasn't been merged.    */
/*                                                                      */
/* Writes take the document lock and re-read where things are first,   */
/* so two people saving at once can never write to the wrong row.      */
/* Reads check column A of every row they return.                       */
/* ================================================================== */

var RECORDS_TAB_ = 'Records';
var LISTS_TAB_ = 'Lists & Settings';

function recordTypeNames_() {
  return [RETURN_DAMAGE_SHEET_NAME, TOOL_TX_SHEET_NAME, RATING_SHEET_NAME, STOCK_BATCHES_SHEET_NAME,
    INVENTORY_HISTORY_SHEET_NAME, VENDOR_EMAIL_LOG_SHEET_NAME, ORDER_STATUS_HISTORY_SHEET_NAME];
}

function listNames_() {
  return [USERS_SHEET_NAME, EMPLOYEE_MASTER_SHEET_NAME, CLIENT_MASTER_SHEET_NAME, TOOLS_SHEET_NAME,
    VENDORS_SHEET_NAME, VENDOR_MASTER_SHEET_NAME, MATERIAL_DETAILS_SHEET_NAME, VENDOR_CLIENT_MAP_SHEET_NAME];
}

function isRecordType_(name) { return recordTypeNames_().indexOf(name) !== -1; }
function isListName_(name) { return listNames_().indexOf(name) !== -1; }
function recordHeaderLabel_(type) { return '== ' + type + ' =='; }

function isBlank_(v) { return v === '' || v === null || v === undefined; }

/** Runs fn under the document lock (once per execution; nested calls just run). */
function mergedLock_(fn) {
  const d = db_();
  if (d.mergedLock) return fn();
  let lock = null;
  try { lock = LockService.getDocumentLock(); } catch (err) { lock = null; }
  if (!lock) return fn();
  lock.waitLock(30000);
  d.mergedLock = true;
  try { return fn(); } finally { d.mergedLock = false; lock.releaseLock(); }
}

/** Makes sure the sheet has at least `rows` rows and `cols` columns. */
function ensureGrid_(raw, rows, cols) {
  const maxR = raw.getMaxRows();
  if (rows > maxR) raw.insertRowsAfter(maxR, rows - maxR);
  const maxC = raw.getMaxColumns();
  if (cols > maxC) raw.insertColumnsAfter(maxC, cols - maxC);
}

function checkGrid_(grid, nr, nc) {
  if (!grid || grid.length !== nr) throw new Error('The number of rows in the data does not match the number of rows in the range. The data has ' + (grid ? grid.length : 0) + ' but the range has ' + nr + '.');
  grid.forEach(function (row) {
    if (row.length !== nc) throw new Error('The number of columns in the data does not match the number of columns in the range. The data has ' + row.length + ' but the range has ' + nc + '.');
  });
}


/* ------------------------------------------------------------------ */
/* RecordsStore_: the "Records" tab                                     */
/* ------------------------------------------------------------------ */
/*                                                                      */
/* Where each section sits (its header row and how many records) is    */
/* kept in CacheService, so a read is normally ONE call: the header     */
/* row, the records, and one row below. That read checks itself:       */
/* column A must say the section's name on every row, and the row below */
/* must not. If someone inserted or deleted rows meanwhile, the check   */
/* fails, column A is read again, and the read is repeated.             */
/* ------------------------------------------------------------------ */

var RECORDS_INDEX_KEY_ = 'PRSREC1|index';
var RECORDS_VERSION_KEY_ = 'PRSREC1|ver';   // changes whenever the code inserts or deletes rows on Records
var RECORDS_SPARE_ROWS_ = 500;
var RECORDS_GAP_ROWS_ = 20;      // empty rows kept under each section, so most new records need no row insert
var INDEX_CACHE_SECONDS_ = 21600;

function RecordsStore_(raw) {
  this.raw = raw;
  this.idx = null;
}

function mergedCache_() {
  try { return CacheService.getScriptCache(); } catch (err) { return null; }
}

/** Where every section is. Uses the cached copy (checked on use) or reads column A. */
RecordsStore_.prototype.index_ = function () {
  if (this.idx) return this.idx;
  const cache = mergedCache_();
  let c = null;
  try { c = cache ? JSON.parse(cache.get(RECORDS_INDEX_KEY_) || 'null') : null; } catch (err) { c = null; }
  if (c && c.s) {
    const idx = { all: false, verified: {}, head: {}, rows: {}, headBlank: {}, below: {}, hw: {}, width: c.w || null, last: c.l || 0, ver: c.v || null };
    Object.keys(c.s).forEach(function (t) {
      const h = c.s[t][0], n = c.s[t][1];
      idx.head[t] = h;
      if (c.s[t][2]) idx.hw[t] = c.s[t][2];
      const rows = [];
      for (let k = 1; k <= n; k++) rows.push(h + k);
      if (n) idx.rows[t] = rows;
    });
    this.idx = idx;
    return idx;
  }
  return this.rebuild_();
};

/** Reads column A and rebuilds the index (and the cached copy). */
RecordsStore_.prototype.rebuild_ = function () {
  const last = this.raw.getLastRow();
  const colA = last ? this.raw.getRange(1, 1, last, 1).getValues() : [];
  const idx = { all: true, verified: {}, head: {}, rows: {}, headBlank: {}, below: {}, hw: (this.idx && this.idx.hw) || {}, width: null, last: last, ver: this.version_() };
  for (let i = 0; i < colA.length; i++) {
    const a = String(colA[i][0]);
    if (a === '') continue;
    const m = /^== (.*) ==$/.exec(a);
    if (m) { if (!idx.head[m[1]]) idx.head[m[1]] = i + 1; continue; }
    (idx.rows[a] = idx.rows[a] || []).push(i + 1);
  }
  idx.width = Math.max(1, this.raw.getLastColumn());
  this.idx = idx;
  this.save_();
  return idx;
};

/** Caches the index when every section is one block right under its header. */
RecordsStore_.prototype.save_ = function () {
  const idx = this.idx;
  const cache = mergedCache_();
  if (!idx || !cache) return;
  const s = {};
  let ok = true;
  Object.keys(idx.head).forEach(function (t) {
    const h = idx.head[t], rows = idx.rows[t] || [];
    for (let k = 0; k < rows.length; k++) if (rows[k] !== h + 1 + k) { ok = false; break; }
    s[t] = idx.hw[t] ? [h, rows.length, idx.hw[t]] : [h, rows.length];
  });
  Object.keys(idx.rows).forEach(function (t) { if (!idx.head[t]) ok = false; });
  try {
    if (ok) cache.put(RECORDS_INDEX_KEY_, JSON.stringify({ w: idx.width, l: idx.last, v: idx.ver, s: s }), INDEX_CACHE_SECONDS_);
    else cache.remove(RECORDS_INDEX_KEY_);
  } catch (err) { /* cache is an optimisation only */ }
};

RecordsStore_.prototype.width_ = function () {
  const idx = this.index_();
  if (!idx.width) idx.width = Math.max(1, this.raw.getLastColumn());
  return idx.width;
};

/** Current structure version (null when the cache doesn't have one). */
RecordsStore_.prototype.version_ = function () {
  const cache = mergedCache_();
  try { return cache ? cache.get(RECORDS_VERSION_KEY_) : null; } catch (err) { return null; }
};

/** Called after this code inserted or deleted rows (under the lock). */
RecordsStore_.prototype.bump_ = function () {
  const v = String(Date.now()) + '-' + Math.floor(Math.random() * 1e6);
  const cache = mergedCache_();
  try { if (cache) cache.put(RECORDS_VERSION_KEY_, v, INDEX_CACHE_SECONDS_); } catch (err) {}
  if (this.idx) this.idx.ver = v;
};

/**
 * Under the lock, before a write: is the index we hold still right? Yes when nobody changed the
 * structure since (same version) and this section was checked earlier in this request. Otherwise
 * take the latest index and check this section (one read of its column A).
 */
RecordsStore_.prototype.ready_ = function (type) {
  const v = this.version_();
  if (!(this.idx && v && this.idx.ver === v)) {
    this.idx = null;
    this.index_();
    if (!v || this.idx.ver !== v) this.idx.verified = {};
  }
  if (!this.has(type)) throw new Error('"' + type + '" is missing from the "' + RECORDS_TAB_ + '" tab.');
  this.verify_(type);
  if (v) this.idx.ver = v;
};

RecordsStore_.prototype.has = function (type) {
  if (this.index_().head[type]) return true;
  if (!this.idx.all) this.rebuild_(); // the cached copy may be older than a new section
  return !!this.idx.head[type];
};

RecordsStore_.prototype.sheet = function (type) {
  this.sheets_ = this.sheets_ || {};
  if (!this.sheets_[type]) this.sheets_[type] = new VirtualSheet_(this, type);
  return this.sheets_[type];
};

/**
 * Makes sure the index is right for this section: one read of column A from its header to
 * one row below its last record. Also used before every write (under the lock).
 */
RecordsStore_.prototype.verify_ = function (type) {
  const idx = this.index_();
  if (idx.all || idx.verified[type]) return;
  const h = idx.head[type];
  const n = (idx.rows[type] || []).length;
  let vals = null;
  if (h) vals = this.readChecked_(type, h, n, 1);
  if (vals) { idx.verified[type] = true; return; }
  this.rebuild_();
};

/**
 * Reads header row + n records + the row below, `width` columns from column A, and checks
 * column A. Returns the rows (header first, without the row below) or null if the check fails.
 */
RecordsStore_.prototype.readChecked_ = function (type, h, n, width) {
  let vals;
  try {
    vals = this.raw.getRange(h, 1, n + 2, width).getValues();
  } catch (err) {
    // The row below is past the end of the grid: read without it.
    try { vals = this.raw.getRange(h, 1, n + 1, width).getValues(); vals.push(['']); } catch (e) { return null; }
  }
  if (String(vals[0][0]) !== recordHeaderLabel_(type)) return null;
  for (let k = 1; k <= n; k++) if (String(vals[k][0]) !== type) return null;
  if (String(vals[n + 1][0]) === type) return null;
  const below = vals.pop();
  // What's under the section's last row (checked just now): '' means a free row.
  this.index_().below[type] = String(below[0]);
  return vals;
};

/** True when the section has no header names and no records (a just-created section). */
RecordsStore_.prototype.isEmpty_ = function (type) {
  const idx = this.index_();
  if ((idx.rows[type] || []).length) return false;
  if (!(type in idx.headBlank)) {
    const w = this.width_();
    const h = idx.head[type] && w > 1 ? this.raw.getRange(idx.head[type], 2, 1, w - 1).getValues()[0] : [];
    idx.headBlank[type] = h.every(isBlank_);
  }
  return idx.headBlank[type];
};

RecordsStore_.prototype.lastRow = function (type) {
  if (!this.has(type)) return 0;
  this.verify_(type);
  if (this.isEmpty_(type)) return 0;
  return 1 + (this.idx.rows[type] || []).length;
};

/** Right-most header with a name (records never go wider than their header). */
RecordsStore_.prototype.lastColumn = function (type) {
  if (!this.has(type)) return 0;
  this.verify_(type);
  const w = this.width_();
  if (w < 2) return 0;
  const h = this.raw.getRange(this.idx.head[type], 2, 1, w - 1).getValues()[0];
  let lc = 0;
  for (let j = h.length - 1; j >= 0; j--) if (!isBlank_(h[j])) { lc = j + 1; break; }
  return lc;
};

/** Reads virtual rows r..r+nr-1, columns c..c+nc-1. */
RecordsStore_.prototype.read = function (type, r, c, nr, nc) {
  const out = [];
  for (let i = 0; i < nr; i++) { const row = []; for (let j = 0; j < nc; j++) row.push(''); out.push(row); }
  const idx = this.index_();
  if (!idx.head[type] && !this.has(type)) return out;
  // Not checked yet in this request: read the whole section (one call) and check it on the way.
  if (!this.idx.all && !this.idx.verified[type]) {
    const n = (this.idx.rows[type] || []).length;
    const vals = this.readChecked_(type, this.idx.head[type], n, c + nc);
    if (vals) {
      this.idx.verified[type] = true;
      for (let i = 0; i < nr; i++) {
        const src = vals[r - 1 + i];
        if (src) for (let j = 0; j < nc; j++) out[i][j] = src[c + j];
      }
      return out;
    }
    this.rebuild_();
  }
  return this.readIndexed_(type, r, c, nr, nc, out);
};

/** Read with a checked index; column A of every row read is still checked. */
RecordsStore_.prototype.readIndexed_ = function (type, r, c, nr, nc, out) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const idx = this.idx;
    const wanted = [];
    for (let i = 0; i < nr; i++) {
      const vr = r + i;
      const p = vr === 1 ? (idx.head[type] || 0) : ((idx.rows[type] || [])[vr - 2] || 0);
      if (p) wanted.push({ i: i, p: p });
    }
    const runs = [];
    wanted.forEach(function (w) {
      const last = runs[runs.length - 1];
      if (last && w.p === last.start + last.count && w.i === last.i + last.count) last.count++;
      else runs.push({ start: w.p, i: w.i, count: 1 });
    });
    const label = recordHeaderLabel_(type);
    let moved = false;
    for (let q = 0; q < runs.length && !moved; q++) {
      const run = runs[q];
      const vals = this.raw.getRange(run.start, 1, run.count, c + nc).getValues();
      for (let k = 0; k < vals.length; k++) {
        const vr = r + run.i + k;
        if (String(vals[k][0]) !== (vr === 1 ? label : type)) { moved = true; break; }
        for (let j = 0; j < nc; j++) out[run.i + k][j] = vals[k][c + j];
      }
    }
    if (!moved) return out;
    this.rebuild_(); // someone inserted or deleted rows meanwhile
  }
  throw new Error('The "' + RECORDS_TAB_ + '" tab keeps changing while reading "' + type + '". Please try again.');
};

/** The whole section as a grid, exactly as the old tab's getDataRange().getValues(). */
RecordsStore_.prototype.dataValues = function (type) {
  if (!this.has(type)) return [['']];
  for (let attempt = 0; attempt < 3; attempt++) {
    const idx = this.idx;
    const w = this.width_();
    const n = (idx.rows[type] || []).length;
    // Read this section's own columns + 1 (known from earlier reads), else the tab's width + 2.
    // If the extra column holds anything, the width we used is out of date: read wider.
    const own = idx.hw[type];
    const span = own && attempt === 0 ? own + 2 : w + 2;
    const vals = this.readChecked_(type, idx.head[type], n, span);
    if (!vals) { this.rebuild_(); continue; }
    idx.verified[type] = true;
    let lc = 0;
    vals.forEach(function (row) { for (let j = row.length - 1; j > lc; j--) if (!isBlank_(row[j])) { lc = j; break; } });
    if (lc > span - 2) { if (!idx.all || span < w + 2) { this.rebuild_(); continue; } }
    if (idx.hw[type] !== lc && lc) { idx.hw[type] = lc; this.save_(); }
    if (!n && !lc) { idx.headBlank[type] = true; return [['']]; }
    lc = Math.max(1, lc);
    return vals.map(function (row) { return row.slice(1, lc + 1); });
  }
  throw new Error('The "' + RECORDS_TAB_ + '" tab keeps changing while reading "' + type + '". Please try again.');
};

/** Locked write: fresh/checked index, then writeLocked_. */
RecordsStore_.prototype.write = function (type, r, c, grid) {
  const self = this;
  mergedLock_(function () {
    self.ready_(type);
    self.writeLocked_(type, r, c, grid);
  });
};

/** Writes a grid at virtual (r, c). Rows past the end become new records right under the section. */
RecordsStore_.prototype.writeLocked_ = function (type, r, c, grid) {
  const self = this;
  const idx = this.idx;
  const head = idx.head[type];
  const rows = idx.rows[type] || [];
  const nc = grid.length ? grid[0].length : 0;
  if (!nc) return;
  if (c + nc > this.width_()) {
    ensureGrid_(this.raw, 1, c + nc + 2); // + 2 spare columns: reads look one column past the data
    idx.width = c + nc;
  }
  const existing = [];
  const fresh = [];
  grid.forEach(function (vals, i) {
    const vr = r + i;
    const p = vr === 1 ? head : (rows[vr - 2] || 0);
    if (p) existing.push({ p: p, vals: vals }); else fresh.push({ vr: vr, vals: vals });
  });
  let run = null;
  const flush = function () { if (run) self.raw.getRange(run.start, c + 1, run.vals.length, nc).setValues(run.vals); run = null; };
  existing.forEach(function (e) {
    if (run && e.p === run.start + run.vals.length) run.vals.push(e.vals);
    else { flush(); run = { start: e.p, vals: [e.vals] }; }
  });
  flush();
  if (existing.some(function (e) { return e.p === head; })) delete idx.headBlank[type];
  if (!fresh.length) return;
  const firstNew = rows.length + 2;
  let lastNew = firstNew;
  fresh.forEach(function (f) { if (f.vr > lastNew) lastNew = f.vr; });
  const block = [];
  for (let k = firstNew; k <= lastNew; k++) {
    const row = [type];
    for (let j = 1; j < c + nc; j++) row.push('');
    block.push(row);
  }
  fresh.forEach(function (f) {
    const row = block[f.vr - firstNew];
    for (let j = 0; j < nc; j++) row[c + j] = f.vals[j];
  });
  this.insertAfter_(type, rows.length ? rows[rows.length - 1] : head, block, !rows.length);
};

/**
 * Puts full rows (column A included) right after physical row `point`, the section's last row.
 * Uses the empty rows under the section when there are enough (checked, never assumed);
 * otherwise inserts rows, plus a few spare empty ones for the next time.
 */
RecordsStore_.prototype.insertAfter_ = function (type, point, block, afterHeader) {
  const idx = this.idx;
  const n = block.length;
  const raw = this.raw;
  // Empty rows known (checked in this request) to be right under the section.
  let free = typeof idx.below[type] === 'number' ? idx.below[type] : (idx.below[type] === '' ? 1 : 0);
  if (n > free) {
    // Look at column A under the section (a few rows more, so the next records need no look).
    let colA = null;
    for (let want = n + 30; want >= n && !colA; want = want > n ? n : want - 1) {
      try { colA = raw.getRange(point + 1, 1, want, 1).getValues(); } catch (err) { colA = null; }
    }
    if (colA) { free = 0; while (free < colA.length && isBlank_(colA[free][0])) free++; }
    else free = point >= idx.last ? n : 0;      // past the end of the grid: nothing there
  }
  const inserted = free >= n ? 0 : n + RECORDS_GAP_ROWS_;
  if (inserted) raw.insertRowsAfter(point, inserted);
  let range;
  try {
    range = raw.getRange(point + 1, 1, n, block[0].length);
    range.setValues(block);
  } catch (err) {
    // Past the end of the grid: add spare rows, then write.
    raw.insertRowsAfter(raw.getMaxRows(), n + RECORDS_SPARE_ROWS_);
    range = raw.getRange(point + 1, 1, n, block[0].length);
    range.setValues(block);
  }
  if (afterHeader) range.setFontWeight('normal').setBackground(null);
  if (inserted) {
    const shift = function (p) { return p > point ? p + inserted : p; };
    Object.keys(idx.head).forEach(function (t) { idx.head[t] = shift(idx.head[t]); });
    Object.keys(idx.rows).forEach(function (t) { idx.rows[t] = idx.rows[t].map(shift); });
  }
  const mine = idx.rows[type] = idx.rows[type] || [];
  for (let k = 1; k <= n; k++) mine.push(point + k);
  idx.last = Math.max(idx.last + inserted, point + n);
  idx.below[type] = inserted ? RECORDS_GAP_ROWS_ : free - n;   // empty rows still under the section
  this.bump_();
  this.save_();
};

RecordsStore_.prototype.append = function (type, vals) {
  const self = this;
  mergedLock_(function () {
    self.ready_(type);
    const vr = self.isEmpty_(type) ? 1 : 2 + (self.idx.rows[type] || []).length;
    self.writeLocked_(type, vr, 1, [vals]);
  });
};

RecordsStore_.prototype.deleteRows = function (type, r, n) {
  const self = this;
  mergedLock_(function () {
    self.rebuild_();
    if (r < 2) throw new Error('The header row of "' + type + '" can\'t be deleted.');
    const rows = self.idx.rows[type] || [];
    const gone = rows.slice(r - 2, r - 2 + n);
    if (gone.length !== n) throw new Error('Those rows are outside the dimensions of "' + type + '".');
    const runs = [];
    gone.slice().sort(function (a, b) { return b - a; }).forEach(function (p) {
      const lastRun = runs[runs.length - 1];
      if (lastRun && p === lastRun.start - 1) { lastRun.start = p; lastRun.count++; } else runs.push({ start: p, count: 1 });
    });
    runs.forEach(function (run) { self.raw.deleteRows(run.start, run.count); });
    self.bump_();
    self.rebuild_();
  });
};

/** Creates an empty section (header row only). New sections go above Order Status History. */
RecordsStore_.prototype.addSection = function (type) {
  const self = this;
  mergedLock_(function () {
    const idx = self.rebuild_();
    if (idx.head[type]) return;
    const osh = idx.head[ORDER_STATUS_HISTORY_SHEET_NAME];
    const point = (osh && type !== ORDER_STATUS_HISTORY_SHEET_NAME) ? osh - 1 : idx.last;
    if (point < idx.last) self.raw.insertRowsAfter(point, 1);
    else ensureGrid_(self.raw, point + 2, 1);
    self.raw.getRange(point + 1, 1).setValue(recordHeaderLabel_(type));
    self.raw.getRange(point + 1, 1, 1, Math.max(1, self.width_())).setFontWeight('bold').setBackground('#e8eaed');
    self.bump_();
    self.rebuild_();
  });
};

/* ------------------------------------------------------------------ */
/* ListsStore_: the "Lists & Settings" tab                              */
/* ------------------------------------------------------------------ */
/*                                                                      */
/* Where each table starts is cached too. A table is read with ONE call */
/* (row 1 down to the bottom of the tab, plus the empty column after   */
/* it), and that read checks the table's name in row 1 and that the    */
/* separating column is still empty. If not, row 1 is read again.      */
/* ------------------------------------------------------------------ */

var LISTS_LAYOUT_KEY_ = 'PRSLST1|layout';

function ListsStore_(raw) {
  this.raw = raw;
  this.layout = null;   // { blocks: {name: {col, width, last}}, lastCol, fromCache }
  this.vals = {};       // name -> rows from row 1 (row 1 = name), whole height of the tab
  this.dirty = {};      // name -> { physical row: true } written since read; re-read before use
}

function columnLetter_(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

ListsStore_.prototype.layout_ = function () {
  if (this.layout) return this.layout;
  const cache = mergedCache_();
  let c = null;
  try { c = cache ? JSON.parse(cache.get(LISTS_LAYOUT_KEY_) || 'null') : null; } catch (err) { c = null; }
  if (c && c.b) { this.layout = { blocks: c.b, lastCol: c.c, fromCache: true }; return this.layout; }
  return this.rebuildLayout_();
};

ListsStore_.prototype.rebuildLayout_ = function () {
  const lastCol = Math.max(1, this.raw.getLastColumn());
  const head = this.raw.getRange(1, 1, 1, lastCol).getValues()[0];
  const starts = [];
  for (let j = 0; j < head.length; j++) { const name = String(head[j]).trim(); if (name) starts.push({ name: name, col: j + 1 }); }
  const blocks = {};
  starts.forEach(function (s, i) {
    if (blocks[s.name]) return;
    const isLast = i + 1 === starts.length;
    blocks[s.name] = { col: s.col, width: isLast ? Math.max(1, lastCol - s.col + 1) : Math.max(1, starts[i + 1].col - s.col - 1), last: isLast };
  });
  this.layout = { blocks: blocks, lastCol: lastCol, fromCache: false };
  this.vals = {};
  this.dirty = {};
  const cache = mergedCache_();
  try { if (cache) cache.put(LISTS_LAYOUT_KEY_, JSON.stringify({ b: blocks, c: lastCol }), INDEX_CACHE_SECONDS_); } catch (err) {}
  return this.layout;
};

ListsStore_.prototype.forget_ = function () {
  this.layout = null; this.vals = {}; this.dirty = {};
  const cache = mergedCache_();
  try { if (cache) cache.remove(LISTS_LAYOUT_KEY_); } catch (err) {}
};

ListsStore_.prototype.has = function (name) {
  if (this.layout_().blocks[name]) return true;
  if (this.layout.fromCache) this.rebuildLayout_();
  return !!this.layout.blocks[name];
};

ListsStore_.prototype.sheet = function (name) {
  this.sheets_ = this.sheets_ || {};
  if (!this.sheets_[name]) this.sheets_[name] = new VirtualSheet_(this, name);
  return this.sheets_[name];
};

/** One table's cells, read once per request (re-read after a write). Checked as described above. */
ListsStore_.prototype.block_ = function (name, noSettle) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const b = this.layout_().blocks[name];
    if (!b) { if (this.layout.fromCache) { this.rebuildLayout_(); continue; } throw new Error('"' + name + '" is missing from the "' + LISTS_TAB_ + '" tab.'); }
    if (this.vals[name]) { if (!noSettle) this.settle_(name, b); return { b: b, v: this.vals[name] }; }
    // Table columns + the empty column after it (for the last table: + 2, to notice it got wider).
    let v = null;
    for (let extra = b.last ? 2 : 1; extra >= 0 && !v; extra--) {
      try { v = this.raw.getRange(columnLetter_(b.col) + '1:' + columnLetter_(b.col + b.width - 1 + extra)).getValues(); } catch (err) { v = null; }
    }
    let ok = !!v && v.length && String(v[0][0]).trim() === name;
    if (ok) {
      for (let r = 0; r < v.length && ok; r++) {
        for (let j = b.width; j < v[r].length; j++) if (!isBlank_(v[r][j])) {
          if (b.last) { ok = false; break; }           // the last table got wider
          if (j === b.width + 1 && r === 0) continue;   // next table's name
          if (j === b.width) { ok = false; break; }     // the empty column isn't empty
        }
      }
    }
    if (ok) {
      const rows = v.map(function (row) { return row.slice(0, b.width); });
      this.vals[name] = rows;
      return { b: b, v: rows };
    }
    if (attempt === 0) { this.rebuildLayout_(); continue; }
    // Fresh layout and still not clean (something typed in the empty column): use it as found.
    if (v && v.length && String(v[0][0]).trim() === name) {
      const rows = v.map(function (row) { return row.slice(0, b.width); });
      this.vals[name] = rows;
      return { b: b, v: rows };
    }
  }
  throw new Error('"' + name + '" could not be read from the "' + LISTS_TAB_ + '" tab.');
};

/** Re-reads the rows written since this table was read (Sheets may have converted values). */
ListsStore_.prototype.settle_ = function (name, b) {
  const d = this.dirty[name];
  if (!d) return;
  delete this.dirty[name];
  const rows = Object.keys(d).map(Number).sort(function (x, y) { return x - y; });
  const v = this.vals[name];
  runsOf_(rows).forEach(function (run) {
    const fresh = this.raw.getRange(run.start, b.col, run.count, b.width).getValues();
    fresh.forEach(function (r, i) { v[run.start - 1 + i] = r; });
  }, this);
  for (let i = 0; i < v.length; i++) if (!v[i]) { v[i] = []; for (let j = 0; j < b.width; j++) v[i].push(''); }
};

ListsStore_.prototype.lastRow = function (name) {
  const v = this.block_(name).v;
  for (let r = v.length - 1; r >= 1; r--) for (let j = 0; j < v[r].length; j++) if (!isBlank_(v[r][j])) return r;
  return 0;
};

ListsStore_.prototype.lastColumn = function (name) {
  const v = this.block_(name).v;
  let lc = 0;
  for (let r = 1; r < v.length; r++) for (let j = v[r].length - 1; j >= lc; j--) if (!isBlank_(v[r][j])) { lc = j + 1; break; }
  return lc;
};

ListsStore_.prototype.read = function (name, r, c, nr, nc) {
  const v = this.block_(name).v;
  const out = [];
  for (let i = 0; i < nr; i++) {
    const src = v[r + i] || [];   // virtual row r = physical row r+1 = v[r]
    const row = [];
    for (let j = 0; j < nc; j++) {
      let x = src[c - 1 + j];
      if (x === undefined || x === null) x = '';
      row.push(x instanceof Date ? new Date(x.getTime()) : x);
    }
    out.push(row);
  }
  return out;
};

ListsStore_.prototype.dataValues = function (name) {
  const lr = this.lastRow(name), lc = this.lastColumn(name);
  if (!lr || !lc) return [['']];
  return this.read(name, 1, 1, lr, lc);
};

ListsStore_.prototype.write = function (name, r, c, grid) {
  const self = this;
  mergedLock_(function () {
    // Updating given rows: the table's position is known from this request's read (or is read now).
    self.writeLocked_(name, r, c, grid);
  });
};

ListsStore_.prototype.writeLocked_ = function (name, r, c, grid) {
  let got = this.block_(name, true); // only the table's position and height are needed here
  const nr = grid.length, nc = nr ? grid[0].length : 0;
  if (!nc) return;
  const need = c + nc - 1;
  if (need > got.b.width) {
    // A table only grows sideways by pushing the tables to its right along.
    if (!got.b.last) this.raw.insertColumnsAfter(got.b.col + got.b.width - 1, need - got.b.width);
    else ensureGrid_(this.raw, 1, got.b.col + need + 2);
    this.forget_();
    got = this.block_(name);
  }
  if (r + nr > got.v.length) ensureGrid_(this.raw, r + nr + 50, 1);
  this.raw.getRange(r + 1, got.b.col + c - 1, nr, nc).setValues(grid);
  const d = this.dirty[name] = this.dirty[name] || {};
  for (let i = 0; i < nr; i++) d[r + 1 + i] = true;
  if (need > got.b.width) this.forget_();
};

ListsStore_.prototype.append = function (name, vals) {
  const self = this;
  mergedLock_(function () {
    // Appending: someone else may have just appended too, so read the table fresh.
    delete self.vals[name];
    delete self.dirty[name];
    self.writeLocked_(name, self.lastRow(name) + 1, 1, [vals]);
  });
};

/** Deletes rows inside one table only: the rows below move up, other tables stay put. */
ListsStore_.prototype.deleteRows = function (name, r, n) {
  const self = this;
  mergedLock_(function () {
    delete self.vals[name];
    delete self.dirty[name];
    const b = self.block_(name).b;
    const last = self.lastRow(name);
    if (r < 2 || r + n - 1 > last) throw new Error('Those rows are outside the dimensions of "' + name + '".');
    const width = b.width;
    const below = last - (r + n - 1);
    if (below > 0) {
      const moved = self.raw.getRange(r + n + 1, b.col, below, width).getValues();
      self.raw.getRange(r + 1, b.col, below, width).setValues(moved);
    }
    self.raw.getRange(last - n + 2, b.col, n, width).clearContent();
    delete self.vals[name];
    delete self.dirty[name];
  });
};

/** New table at the right-hand end (name in row 1). */
ListsStore_.prototype.addBlock = function (name) {
  const self = this;
  mergedLock_(function () {
    self.forget_();
    if (self.layout_().blocks[name]) return;
    let lastUsed = 0;
    Object.keys(self.layout.blocks).forEach(function (n) {
      const got = self.block_(n);
      let w = 0;
      got.v.forEach(function (row) { for (let j = row.length - 1; j >= w; j--) if (!isBlank_(row[j])) { w = j + 1; break; } });
      lastUsed = Math.max(lastUsed, got.b.col + Math.max(w, 1) - 1);
    });
    const col = lastUsed ? lastUsed + 2 : 1;
    ensureGrid_(self.raw, 2, col + 1);
    self.raw.getRange(1, col).setValue(name);
    self.raw.getRange(1, col).setFontWeight('bold');
    self.forget_();
  });
};

/* ------------------------------------------------------------------ */
/* VirtualSheet_ / VirtualRange_: what CachedSheet_ talks to             */
/* ------------------------------------------------------------------ */

function VirtualSheet_(store, name) {
  this.store = store;
  this.name = name;
}

VirtualSheet_.prototype.getName = function () { return this.name; };
VirtualSheet_.prototype.getSheetName = function () { return this.name; };
VirtualSheet_.prototype.getLastRow = function () { return this.store.lastRow(this.name); };
VirtualSheet_.prototype.getLastColumn = function () { return this.store.lastColumn(this.name); };
VirtualSheet_.prototype.getMaxRows = function () { return this.store.lastRow(this.name) + 1000; };
VirtualSheet_.prototype.getMaxColumns = function () { return Math.max(26, this.store.lastColumn(this.name)); };
VirtualSheet_.prototype.getSheetId = function () { return this.store.raw.getSheetId(); };
VirtualSheet_.prototype.getParent = function () { return getSS_(); };
VirtualSheet_.prototype.getFrozenRows = function () { return 1; };
VirtualSheet_.prototype.isSheetHidden = function () { return false; };
['setFrozenRows', 'setColumnWidth', 'setColumnWidths', 'hideSheet', 'showSheet', 'activate', 'setTabColor']
  .forEach(function (m) { VirtualSheet_.prototype[m] = function () { return this; }; });
['insertRowAfter', 'insertRowsAfter', 'insertRowBefore', 'insertRowsBefore', 'insertColumnAfter',
 'insertColumnsAfter', 'insertColumnBefore', 'deleteColumn', 'deleteColumns', 'sort', 'clear', 'clearContents']
  .forEach(function (m) {
    VirtualSheet_.prototype[m] = function () {
      throw new Error('"' + this.name + '" is part of a merged tab; ' + m + ' is not supported on it.');
    };
  });

VirtualSheet_.prototype.getRange = function (row, column, numRows, numColumns) {
  if (typeof row === 'string') throw new Error('A1 ranges are not supported by the data layer: ' + row);
  return new VirtualRange_(this, row, column, numRows === undefined ? 1 : numRows, numColumns === undefined ? 1 : numColumns, null);
};

VirtualSheet_.prototype.getDataRange = function () {
  const v = this.store.dataValues(this.name);
  return new VirtualRange_(this, 1, 1, v.length, v[0].length, v);
};

VirtualSheet_.prototype.appendRow = function (values) { this.store.append(this.name, values); return this; };
VirtualSheet_.prototype.deleteRows = function (row, howMany) { this.store.deleteRows(this.name, row, howMany); return this; };
VirtualSheet_.prototype.deleteRow = function (row) { return this.deleteRows(row, 1); };

function VirtualRange_(sheet, row, column, numRows, numColumns, preset) {
  if (row < 1 || column < 1 || numRows < 1 || numColumns < 1) {
    throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
  }
  this.sheet = sheet; this.row = row; this.column = column;
  this.numRows = numRows; this.numColumns = numColumns; this.preset = preset;
}

VirtualRange_.prototype.getValues = function () {
  if (this.preset) return this.preset.map(function (r) { return r.slice(); });
  return this.sheet.store.read(this.sheet.name, this.row, this.column, this.numRows, this.numColumns);
};
VirtualRange_.prototype.getValue = function () { return this.getValues()[0][0]; };
VirtualRange_.prototype.getDisplayValues = function () {
  return this.getValues().map(function (r) { return r.map(function (x) { return x instanceof Date ? x.toString() : String(x); }); });
};
VirtualRange_.prototype.setValues = function (grid) {
  checkGrid_(grid, this.numRows, this.numColumns);
  this.sheet.store.write(this.sheet.name, this.row, this.column, grid);
  this.preset = null;
  return this;
};
VirtualRange_.prototype.fill_ = function (v) {
  const grid = [];
  for (let i = 0; i < this.numRows; i++) { const r = []; for (let j = 0; j < this.numColumns; j++) r.push(v); grid.push(r); }
  return grid;
};
VirtualRange_.prototype.setValue = function (v) { return this.setValues(this.fill_(v)); };
VirtualRange_.prototype.clearContent = function () {
  // Only rows that exist are cleared; nothing is created.
  const last = this.sheet.getLastRow();
  if (this.row > last) return this;
  const nr = Math.min(this.numRows, last - this.row + 1);
  const grid = [];
  for (let i = 0; i < nr; i++) { const r = []; for (let j = 0; j < this.numColumns; j++) r.push(''); grid.push(r); }
  this.sheet.store.write(this.sheet.name, this.row, this.column, grid);
  return this;
};
VirtualRange_.prototype.clear = function () { return this.clearContent(); };
VirtualRange_.prototype.getRow = function () { return this.row; };
VirtualRange_.prototype.getColumn = function () { return this.column; };
VirtualRange_.prototype.getNumRows = function () { return this.numRows; };
VirtualRange_.prototype.getNumColumns = function () { return this.numColumns; };
VirtualRange_.prototype.getLastRow = function () { return this.row + this.numRows - 1; };
VirtualRange_.prototype.getLastColumn = function () { return this.column + this.numColumns - 1; };
VirtualRange_.prototype.getSheet = function () { return this.sheet; };
// Formatting on a virtual range is skipped: the merged tabs keep their own look.
['setFontWeight', 'setNumberFormat', 'setNumberFormats', 'setBackground', 'setFontColor', 'setHorizontalAlignment',
 'setVerticalAlignment', 'setWrap', 'setNote', 'setFontSize', 'setBorder', 'setDataValidation', 'setFontStyle']
  .forEach(function (m) { VirtualRange_.prototype[m] = function () { return this; }; });
['setFormula', 'setFormulas'].forEach(function (m) {
  VirtualRange_.prototype[m] = function () { throw new Error(m + ' is not supported on the merged tab "' + this.sheet.name + '".'); };
});

/* Per-request stores, made on first use. */
function recordsStore_() {
  const d = db_();
  if (!d.records) {
    const raw = getSS_().index_()[RECORDS_TAB_];
    d.records = raw ? new RecordsStore_(raw) : null;
  }
  return d.records;
}

function listsStore_() {
  const d = db_();
  if (!d.lists) {
    const raw = getSS_().index_()[LISTS_TAB_];
    d.lists = raw ? new ListsStore_(raw) : null;
  }
  return d.lists;
}

/** The virtual sheet for an old tab name, or null (not merged / not there yet). */
function virtualSheet_(name) {
  if (isRecordType_(name)) {
    const st = recordsStore_();
    return st && st.has(name) ? st.sheet(name) : null;
  }
  if (isListName_(name)) {
    const st = listsStore_();
    return st && st.has(name) ? st.sheet(name) : null;
  }
  return null;
}

/** True when the spreadsheet has the merged tab this old name belongs in. */
function mergedHome_(name) {
  const idx = getSS_().index_();
  if (isRecordType_(name)) return !!idx[RECORDS_TAB_];
  if (isListName_(name)) return !!idx[LISTS_TAB_];
  return false;
}

/* ================================================================== */
/* v11: shared result cache for the heavy page lists                    */
/*                                                                      */
/* When a page asks for one of the 9 heavy lists (pending purchase /    */
/* customize / inventory items, GRN pending, vendor requirements, store */
/* stock, requester form, inventory), the answer is kept in CacheService*/
/* for the next person with the same role. A kept answer is used only   */
/* when ALL of these hold:                                              */
/*   - nothing was written to the spreadsheet since it was worked out:  */
/*     every write by this app and every hand edit (onEdit) moves a     */
/*     "last write" stamp;                                              */
/*   - it was worked out at least 60 s after the last write (Google can */
/*     take a moment to make a save visible to other users);            */
/*   - it is less than 5 minutes old.                                   */
/* Only calls made by a page use it. When the app calls one of these    */
/* inside a save (stock, approvals, ...), it always reads fresh data.   */
/* A user without access never gets an answer: answers are kept per     */
/* role, and only after the real code (with its access check) ran OK.  */
/* ================================================================== */

var RESULT_STAMP_KEY_ = 'PRSDATA|lastWrite';
var RESULT_LAG_MS_ = 60000;
var RESULT_TTL_MS_ = 300000;
var RESULT_MAX_CHARS_ = 2000000;
var RESULT_CHUNK_ = 90000;

var FAST_LISTS_PROP_ = 'PRS_FAST_LISTS';

/** "time-random": the time says when, the random part makes every stamp different. */
function newStampValue_() { return Date.now() + '-' + Math.floor(Math.random() * 1e9); }

function fastListsOn_() {
  const d = db_();
  if (d.fastLists === undefined) {
    try { d.fastLists = PropertiesService.getScriptProperties().getProperty(FAST_LISTS_PROP_) === '1'; } catch (err) { d.fastLists = false; }
  }
  return d.fastLists;
}

/** Installable "on change" trigger: rows/columns inserted or deleted by hand, sorting, pasting... */
function onSpreadsheetChange(e) {
  try { CacheService.getScriptCache().put(RESULT_STAMP_KEY_, newStampValue_(), 21600); } catch (err) {}
}

/** Marks "the data changed now" (at most every 5 s per request; that is well inside the 60 s). */
function dataStamp_() {
  const d = db_();
  const now = Date.now();
  if (d.stampAt && now - d.stampAt < 5000) return;
  d.stampAt = now;
  try { CacheService.getScriptCache().put(RESULT_STAMP_KEY_, newStampValue_(), 21600); } catch (err) {}
}

/** True when `name` was called straight from a page (no function of this project above it). */
function isTopLevelCall_(name) {
  let stack;
  try { stack = String(new Error().stack || ''); } catch (err) { return false; }
  const frames = stack.split('\n').map(function (l) { const m = /^\s*at\s+([A-Za-z0-9_$.]+)\s/.exec(l); return m ? m[1] : null; });
  const i = frames.indexOf(name);
  if (i === -1) return false;                       // unexpected stack format: don't use the cache
  for (let k = i + 1; k < frames.length; k++) {
    const f = frames[k];
    if (f && !/^(Object|Array|eval|anonymous)/.test(f)) {
      try { if (typeof globalThis[f] === 'function') return false; } catch (err) { return false; }
    }
  }
  return true;
}

function resultCached_(name, args, compute) {
  args = Array.prototype.slice.call(args || []);
  // Inside a save (this request already wrote something), or not called by a page: fresh data.
  if (Object.keys(db_().written).length || !isTopLevelCall_(name)) return compute.apply(null, args);
  // Only when the "on change" trigger is installed (it notices rows inserted/deleted by hand).
  if (!fastListsOn_()) return compute.apply(null, args);
  let cache = null;
  try { cache = CacheService.getScriptCache(); } catch (err) { cache = null; }
  if (!cache) return compute.apply(null, args);
  let role;
  try { role = getUserRole_(Session.getActiveUser().getEmail() || ''); } catch (err) { return compute.apply(null, args); }
  let key = 'PRSRES1|' + name + '|' + role + '|' + JSON.stringify(args);
  if (key.length > 240) key = 'PRSRES1|' + name + '|' + role + '|h' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, key));
  let stampNow = '';
  try {
    const got = cache.getAll([RESULT_STAMP_KEY_, key]);
    stampNow = got[RESULT_STAMP_KEY_] || '';
    const meta = got[key] ? JSON.parse(got[key]) : null;
    if (meta && meta.w === stampNow && (parseInt(stampNow, 10) || 0) + RESULT_LAG_MS_ <= meta.t && Date.now() - meta.t < RESULT_TTL_MS_) {
      let text = meta.v;
      if (meta.n) {
        const keys = [];
        for (let i = 0; i < meta.n; i++) keys.push(key + '|' + i);
        const parts = cache.getAll(keys);
        text = keys.every(function (k) { return typeof parts[k] === 'string'; }) ? keys.map(function (k) { return parts[k]; }).join('') : null;
      }
      if (typeof text === 'string') return JSON.parse(text);
    }
  } catch (err) { /* fall through: compute */ }
  const started = Date.now();
  const result = compute.apply(null, args);
  try {
    const text = JSON.stringify(result === undefined ? null : result);
    if (text.length <= RESULT_MAX_CHARS_) {
      const meta = { t: started, w: stampNow };
      const puts = {};
      if (text.length <= RESULT_CHUNK_) meta.v = text;
      else {
        meta.n = Math.ceil(text.length / RESULT_CHUNK_);
        for (let i = 0; i < meta.n; i++) puts[key + '|' + i] = text.slice(i * RESULT_CHUNK_, (i + 1) * RESULT_CHUNK_);
      }
      puts[key] = JSON.stringify(meta);
      cache.putAll(puts, Math.ceil(RESULT_TTL_MS_ / 1000));
    }
  } catch (err) { /* cache is an optimisation only */ }
  return result;
}