/**
 * PURCHASE REQUEST SYSTEM — maintenance tools (sheet menu > Inventory Tools).
 *
 *   backupSpreadsheet()   full copy of this spreadsheet in Drive
 *   mergePreview()        shows what the merge WOULD do; changes nothing
 *   mergeRun()            backup, confirm, then merge the tabs into 7
 *   refreshLookupCache()  (Db.gs) re-reads Users, Employee and Client Master now
 *   enableFastLists()     turns on the shared page-list cache (installs the "on change" trigger)
 *   disableFastLists()    turns it off again (removes the trigger)
 *
 * After the merge the spreadsheet has 7 tabs:
 *   Requests, Inventory, New Vendor Requests, Vendor Purchase Requests 2,
 *   Goods Receipt     unchanged
 *   Records           Return & Damage, Tool Transactions, Vendor Ratings,
 *                     Stock Batches, Inventory History, Order Status History
 *                     (each in its own section; column A says which)
 *   Lists & Settings  Users, Employee Master, Client Master, Tools, Vendors,
 *                     Vendor Master, Material Details, Vendor Purchase
 *                     Client Mapping (side by side)
 * and these unused tabs are deleted: Sheet6, Sheet1 (1),
 * Material Receiving & QC, Vendor Purchase Request (old WhatsApp copy).
 * The empty grid far below the last request on "Requests" is trimmed,
 * keeping 500 spare rows.
 *
 * Every old tab is copied with copyTo (values, formats, text formats and
 * formulas), then read back through the same code the app uses and
 * compared with the original cell by cell. Old tabs are deleted only
 * after every comparison matches. Otherwise nothing old is touched and
 * the new tabs are removed again.
 */

var RETIRED_TABS_ = ['Sheet6', 'Sheet1 (1)', 'Material Receiving & QC', 'Vendor Purchase Request'];
var RETIRED_ALWAYS_ = ['Vendor Purchase Request']; // deleted even though it has data (agreed: old WhatsApp copy)
var TRIM_TABS_ = ['Requests'];
var SPARE_ROWS_ = 500;
var MERGE_DONE_KEY_ = 'PRS_MERGE_DONE';

/** Menu: copies the whole spreadsheet next to the original. Returns the copy's link. */
function backupSpreadsheet() {
  const url = backupSpreadsheet_();
  notify_('Backup created:\n' + url);
  return url;
}

function backupSpreadsheet_(label) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH-mm');
  const copy = DriveApp.getFileById(ss.getId()).makeCopy(ss.getName() + ' — BACKUP ' + (label ? label + ' ' : '') + stamp);
  console.log('Backup created: ' + copy.getUrl());
  return copy.getUrl();
}

/** Menu: what the merge would do. Changes nothing. */
function mergePreview() {
  const plan = mergePlan_();
  const text = describeMergePlan_(plan);
  console.log(text);
  notify_(text);
  return plan;
}

/** Menu: backup, confirm, merge. */
function mergeRun() {
  const plan = mergePlan_();
  if (plan.blocked) { notify_(plan.blocked); return plan; }
  if (!plan.actions.length) { notify_('Nothing to do.\n\n' + describeMergePlan_(plan)); return plan; }
  const ui = uiOrNull_();
  if (ui) {
    const answer = ui.alert('Merge the tabs?', describeMergePlan_(plan) +
      '\n\nA full backup copy is made first. Continue?', ui.ButtonSet.YES_NO);
    if (answer !== ui.Button.YES) return plan;
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    plan.backupUrl = backupSpreadsheet_('before merge');
    try { PropertiesService.getScriptProperties().setProperty('MERGE_BACKUP_URL', plan.backupUrl); } catch (err) {}
    plan.report = mergeTabs_(plan);
  } finally {
    DB_ = null;
    lock.releaseLock();
  }
  try { lookupCacheClear_(); } catch (err) {}
  try { CacheService.getScriptCache().put(RESULT_STAMP_KEY_, newStampValue_(), 21600); } catch (err) {}
  let fast = '';
  try { enableFastLists_(); fast = '\nFast page lists: ON.'; } catch (err) { fast = '\nFast page lists could not be turned on (' + err.message + '). Use Inventory Tools → Turn on fast page lists.'; }
  notify_('Merge done.' + fast + '\nBackup: ' + plan.backupUrl + '\n\n' + plan.report.join('\n'));
  return plan;
}

function mergeDone_() {
  try { return !!PropertiesService.getScriptProperties().getProperty(MERGE_DONE_KEY_); } catch (err) { return false; }
}

function mergePlan_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const plan = { lists: [], records: [], retire: [], trim: [], notes: [], actions: [], rebuild: false, blocked: '' };
  const hasMerged = !!(ss.getSheetByName(RECORDS_TAB_) || ss.getSheetByName(LISTS_TAB_));
  listNames_().forEach(function (n) {
    const sh = ss.getSheetByName(n);
    if (sh) plan.lists.push({ name: n, rows: Math.max(0, sh.getLastRow() - 1) });
  });
  recordTypeNames_().forEach(function (n) {
    const sh = ss.getSheetByName(n);
    if (sh) plan.records.push({ name: n, rows: Math.max(0, sh.getLastRow() - 1) });
  });
  const oldCount = plan.lists.length + plan.records.length;
  if (hasMerged && oldCount) {
    if (mergeDone_()) {
      plan.blocked = 'The tabs were already merged, but these old tabs exist again: ' +
        plan.lists.concat(plan.records).map(function (x) { return '"' + x.name + '"'; }).join(', ') +
        '.\nRename or delete them (their data is not used any more), then run the merge again.';
      return plan;
    }
    // A previous merge stopped half-way: the old tabs still hold everything, so rebuild.
    plan.rebuild = true;
    plan.actions.push('Remove the half-finished "' + RECORDS_TAB_ + '" / "' + LISTS_TAB_ + '" tabs from an earlier attempt and build them again');
  }
  if (plan.lists.length) {
    plan.actions.push('Build "' + LISTS_TAB_ + '" from ' + plan.lists.length + ' tabs: ' +
      plan.lists.map(function (x) { return x.name + ' (' + x.rows + ')'; }).join(', '));
  }
  if (plan.records.length) {
    plan.actions.push('Build "' + RECORDS_TAB_ + '" from ' + plan.records.length + ' tabs: ' +
      plan.records.map(function (x) { return x.name + ' (' + x.rows + ')'; }).join(', '));
  }
  RETIRED_TABS_.forEach(function (name) {
    const sh = ss.getSheetByName(name);
    if (!sh) return;
    if (RETIRED_ALWAYS_.indexOf(name) !== -1 || sh.getLastRow() <= 1) {
      plan.retire.push(name);
      plan.actions.push('Delete unused tab "' + name + '"' + (RETIRED_ALWAYS_.indexOf(name) !== -1 ? ' (old WhatsApp copy of New Vendor Requests; it stays in the backup)' : ' (empty / headers only)'));
    } else {
      plan.notes.push('Kept "' + name + '": it has ' + (sh.getLastRow() - 1) + ' data row(s).');
    }
  });
  TRIM_TABS_.forEach(function (name) {
    const sh = ss.getSheetByName(name);
    if (!sh) return;
    const extra = sh.getMaxRows() - (sh.getLastRow() + SPARE_ROWS_);
    if (extra > 0) {
      plan.trim.push({ sheet: name, rows: extra });
      plan.actions.push('Remove ' + extra + ' empty rows at the bottom of "' + name + '" (keeps ' + SPARE_ROWS_ + ' spare rows)');
    }
  });
  return plan;
}

function describeMergePlan_(plan) {
  if (plan.blocked) return plan.blocked;
  const parts = [];
  parts.push(plan.actions.length ? 'Will do:\n- ' + plan.actions.join('\n- ') : 'Nothing to change.');
  if (plan.notes.length) parts.push('Left as is:\n- ' + plan.notes.join('\n- '));
  return parts.join('\n\n');
}

/** Does the merge. Old tabs are deleted only after every copied tab reads back identical. */
function mergeTabs_(plan) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const report = [];
  if (plan.rebuild) {
    [RECORDS_TAB_, LISTS_TAB_].forEach(function (n) { const sh = ss.getSheetByName(n); if (sh) ss.deleteSheet(sh); });
  }
  const listSrc = plan.lists.map(function (x) { return ss.getSheetByName(x.name); });
  const recSrc = plan.records.map(function (x) { return ss.getSheetByName(x.name); });
  const made = [];
  try {
    const checks = [];
    if (listSrc.length) {
      const lists = ss.getSheetByName(LISTS_TAB_) || ss.insertSheet(LISTS_TAB_);
      made.push(lists);
      buildLists_(lists, listSrc, checks);
    }
    if (recSrc.length) {
      const rec = ss.getSheetByName(RECORDS_TAB_) || ss.insertSheet(RECORDS_TAB_);
      made.push(rec);
      buildRecords_(rec, recSrc, checks);
    }
    SpreadsheetApp.flush();
    // Read every table back through the app's own data layer and compare.
    DB_ = null;
    const lstore = ss.getSheetByName(LISTS_TAB_) ? new ListsStore_(ss.getSheetByName(LISTS_TAB_)) : null;
    const rstore = ss.getSheetByName(RECORDS_TAB_) ? new RecordsStore_(ss.getSheetByName(RECORDS_TAB_)) : null;
    checks.forEach(function (c) {
      const store = c.kind === 'list' ? lstore : rstore;
      let got = store.dataValues(c.name);
      let want = c.expected;
      if (c.formulaRow) { // live formula area (e.g. IMPORTRANGE): compare the plain rows above it
        got = got.slice(0, c.formulaRow - 1);
        want = want.slice(0, c.formulaRow - 1);
      }
      const a = valuesKey_(want), b = valuesKey_(got);
      if (a !== b) throw new Error('Check failed for "' + c.name + '": the copy does not match the original (' +
        want.length + ' vs ' + got.length + ' rows). Nothing old was deleted.');
      report.push((c.kind === 'list' ? LISTS_TAB_ : RECORDS_TAB_) + ' ← ' + c.name + ': ' +
        Math.max(0, c.expected.length - 1) + ' rows, identical' + (c.formulaRow ? ' (formulas copied from row ' + c.formulaRow + ')' : ''));
    });
  } catch (err) {
    made.forEach(function (sh) { try { ss.deleteSheet(sh); } catch (e) {} });
    throw err;
  }
  // Everything matched: remove the old tabs.
  listSrc.concat(recSrc).forEach(function (sh) { ss.deleteSheet(sh); });
  plan.retire.forEach(function (name) {
    const sh = ss.getSheetByName(name);
    if (sh && (RETIRED_ALWAYS_.indexOf(name) !== -1 || sh.getLastRow() <= 1)) { ss.deleteSheet(sh); report.push('Deleted unused tab "' + name + '"'); }
  });
  plan.trim.forEach(function (t) {
    const sh = ss.getSheetByName(t.sheet);
    if (!sh) return;
    const keep = sh.getLastRow() + SPARE_ROWS_;
    const extra = sh.getMaxRows() - keep;
    if (extra > 0) { sh.deleteRows(keep + 1, extra); report.push('Removed ' + extra + ' empty rows from "' + t.sheet + '"'); }
  });
  try { PropertiesService.getScriptProperties().setProperty(MERGE_DONE_KEY_, new Date().toISOString()); } catch (err) {}
  report.push('Tabs now: ' + ss.getSheets().map(function (s) { return s.getName(); }).join(', '));
  return report;
}

/** Lists side by side: name in row 1, the old tab (headers + rows) from row 2, one empty column between. */
function buildLists_(lists, sources, checks) {
  let rows = 2, cols = 0;
  sources.forEach(function (src) { rows = Math.max(rows, src.getLastRow() + 1); cols += Math.max(1, src.getLastColumn()) + 1; });
  ensureGrid_(lists, rows + 50, cols + 3);
  let col = 1;
  sources.forEach(function (src) {
    const name = src.getName();
    const lr = Math.max(1, src.getLastRow()), lc = Math.max(1, src.getLastColumn());
    lists.getRange(1, col).setValue(name);
    lists.getRange(1, col, 1, lc).setFontWeight('bold').setBackground('#d9ead3');
    const range = src.getRange(1, 1, lr, lc);
    const formulas = typeof range.getFormulas === 'function' ? range.getFormulas() : null;
    let formulaRow = 0;
    if (formulas) {
      for (let i = 0; i < formulas.length && !formulaRow; i++) if (formulas[i].some(function (f) { return f; })) formulaRow = i + 1;
    }
    const expected = src.getDataRange().getValues();
    if (!formulaRow) {
      range.copyTo(lists.getRange(2, col));
    } else {
      // Rows above the first formula are plain: copy them. From there on copy only the formula
      // cells; the rest is their live result (IMPORTRANGE spills down) and must stay empty.
      if (formulaRow > 1) src.getRange(1, 1, formulaRow - 1, lc).copyTo(lists.getRange(2, col));
      const spillFrom = {};
      for (let i = formulaRow - 1; i < formulas.length; i++) {
        for (let j = 0; j < lc; j++) {
          if (formulas[i][j]) {
            src.getRange(i + 1, j + 1).copyTo(lists.getRange(i + 2, col + j));
            if (!(j in spillFrom)) spillFrom[j] = i;
          } else if (!(j in spillFrom) && !isBlank_(expected[i] ? expected[i][j] : '')) {
            src.getRange(i + 1, j + 1).copyTo(lists.getRange(i + 2, col + j));
          }
        }
      }
    }
    checks.push({ kind: 'list', name: name, expected: expected, formulaRow: formulaRow });
    col += lc + 1;
  });
  lists.setFrozenRows(2);
}

/** Records stacked: "== Name ==" + the old header row, then every record with its name in column A,
 *  then 20 empty rows (new records go there first, without inserting rows). */
function buildRecords_(rec, sources, checks) {
  let rows = 0, width = 1;
  sources.forEach(function (src) { rows += Math.max(1, src.getLastRow()) + RECORDS_GAP_ROWS_; width = Math.max(width, src.getLastColumn() + 1); });
  ensureGrid_(rec, rows + 50, width + 3);
  let row = 1;
  sources.forEach(function (src) {
    const name = src.getName();
    const lr = Math.max(1, src.getLastRow()), lc = Math.max(1, src.getLastColumn());
    src.getRange(1, 1, lr, lc).copyTo(rec.getRange(row, 2));
    const colA = [[recordHeaderLabel_(name)]];
    for (let i = 1; i < lr; i++) colA.push([name]);
    rec.getRange(row, 1, lr, 1).setValues(colA);
    rec.getRange(row, 1, 1, width).setFontWeight('bold').setBackground('#e8eaed');
    checks.push({ kind: 'record', name: name, expected: src.getDataRange().getValues(), formulaRow: 0 });
    row += lr + RECORDS_GAP_ROWS_;   // empty rows under each section for new records
  });
  rec.setFrozenColumns && rec.setFrozenColumns(1);
}

/** Exact comparison key for a values grid (dates by time). */
function valuesKey_(grid) {
  return JSON.stringify(grid, function (k, v) {
    const raw = this[k];
    return raw instanceof Date ? 'D:' + raw.getTime() : v;
  });
}

function uiOrNull_() {
  try { return SpreadsheetApp.getUi(); } catch (err) { return null; }
}

function notify_(text) {
  const ui = uiOrNull_();
  if (ui) ui.alert('Inventory Tools', text, ui.ButtonSet.OK);
}

/** Menu: turn on the shared page-list cache (see resultCached_ in Db.gs). */
function enableFastLists() {
  enableFastLists_();
  notify_('Fast page lists are ON.\n\nPage lists are shared between users and refreshed automatically after any change ' +
    '(saves in the app, hand edits, rows inserted or deleted), and at least every 5 minutes.');
}

function enableFastLists_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'onSpreadsheetChange'; });
  if (!has) ScriptApp.newTrigger('onSpreadsheetChange').forSpreadsheet(ss).onChange().create();
  PropertiesService.getScriptProperties().setProperty(FAST_LISTS_PROP_, '1');
  try { CacheService.getScriptCache().put(RESULT_STAMP_KEY_, newStampValue_(), 21600); } catch (err) {}
}

/** Menu: turn the shared page-list cache off (every page list is worked out fresh, as before). */
function disableFastLists() {
  PropertiesService.getScriptProperties().deleteProperty(FAST_LISTS_PROP_);
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'onSpreadsheetChange') ScriptApp.deleteTrigger(t); });
  notify_('Fast page lists are OFF.');
}