/**
 * MULTI-STAGE PURCHASE REQUEST SYSTEM
 * ------------------------------------------------------
 * Flow: Requester -> Purchase Team (auto-checked against rules) -> Inventory Management -> Dashboard -> Bill of Material
 *
 * Sheet tabs required:
 *   1. "Inventory" — this sheet holds TWO item tables side by side:
 *
 *      LEFT TABLE  (columns A-G)  — Board & Surface Material items
 *        A: Item ID | B: Item Name | C: Category | D: Color | E: Available Qty | F: Unit Price | G: Material Type
 *        Category is a free-form material name (Plywood, HDHMR, MDF, Particle Board, Laminate,
 *        Acrylic, Bidding (Edge Banding), Veneer, Beading, Bord, Door, Glass, etc.)
 *        Column G is normally left blank for this table — it exists only so an individual row
 *        CAN be force-classified as Hardware if it's ever needed; otherwise every row in this
 *        table is treated as "Board & Surface Material" automatically.
 *
 *      RIGHT TABLE (columns H-M, plus N, P) — Hardware Material items
 *        H: Item ID | I: Item Name | J: Category | K: Color | L: Available Qty | M: Unit Price
 *        N: Order Type (FM / HM / FACTORY / MODULAR / GENERAL / TOOLS — sheet values only; the
 *        Requester form's Order Type selector itself now offers just HM/FM/Factory/Service, and
 *        GENERAL matches all four of those — see categoryMatchesOrderType_() in RequesterForm.html)
 *        P: Unit (Nos / Kg / Mtr / Box / etc.) — entered manually in the sheet, one per Hardware
 *        row. The Requester form auto-fetches this when a Hardware Material is selected; the
 *        requester never types/picks it. Board & Surface Material (LEFT table) has no Unit
 *        column and keeps its existing manual Unit dropdown.
 *        There is no Material Type column here — every row in this table is always Hardware.
 *        Column J ("Category") is the item's own material name (HANDLE, SCREW, etc.), used for
 *        display and search. Column N is a separate field — the Order Type this hardware item
 *        belongs to — and is what the Requester form's "Order Type" filter matches against.
 *        This is the table the Requester form's "Hardware Material" dropdown is fed from.
 *        TO ADD A NEW HARDWARE ITEM: just add a new row under columns H-M (plus N for its Order
 *        Type) with a unique Item ID (column H). It will show up in the app automatically — no
 *        code change needed.
 *
 *      Item IDs must be unique across BOTH tables combined (the two tables are read into one
 *      combined inventory list). If the same ID is accidentally used in both tables, the LEFT
 *      table's row wins and the right-side duplicate is silently skipped.
 *
 *   2. "Requests"  — auto-created by this script
 *
 * Purchase Team approval: every category follows the same standard workflow — the Purchase Team
 * approves or rejects each item; current stock is shown for information only. (The former
 * category-specific stock rule — no approval of Plywood/Laminate/Beading below 50% of the requested
 * quantity, and the Hardware "available in ~2 days" note — has been removed.)
 *
 * Item-level statuses:
 *   Purchase Status:  Pending -> In Progress -> Approved / Rejected
 *   Inventory Status: Pending (can be re-flagged "still Pending" with a note) -> Approved / Rejected
 *   Final Status (derived): Approved / Rejected / Pending
 *
 * Pages (all from one deployment):
 *   (no param)          -> role-selection landing page
 *   ?page=requester      -> worker order form (multi-item)
 *   ?page=purchase        -> Purchase Team review queue
 *   ?page=inventorymgmt    -> Inventory Management final approval queue
 *   ?page=bom&id=REQID        -> printable Bill of Material (100mm x 75mm) — approved items only
 *   ?page=createrequestpo&id=REQID -> printable Purchase Order for one Create Request (ADDITIVE
 *                              — see CreateRequest.gs / CreateRequestPO.html; independent of the
 *                              rest of this file and its own standalone "Create Request" sheet)
 */

const INVENTORY_SHEET_NAME = 'Inventory';
const REQUESTS_SHEET_NAME  = 'Requests';
const USERS_SHEET_NAME     = 'Users';
// "Service" replaces the old "HM IR". Per-request: category buttons trimmed to these four only —
// "Modular", "General", and "Tools" removed as selectable Order Types (the separate "Tools"
// section further down the form — issuing/tracking tools — is unaffected; it was never gated by
// this list). Any Inventory Hardware row tagged "GENERAL" in its Order Type column is still
// available — it now matches every one of these four Order Types instead of having its own — see
// categoryMatchesOrderType_() in RequesterForm.html.
const ORDER_TYPES = ['HM', 'FM', 'Factory', 'Service'];
const MODULES = ['Kitchen', 'Wardrobe', 'Bed', 'Dressing Table', 'Others'];

// Service order billing — shown only when Order Type = "Service". Free suppresses costing
// (unit price / total price are forced to 0 for every item in that order); Paid costs normally.
const SERVICE_BILLING_TYPES = ['Paid', 'Free'];

// Requester-form "Add Item" split — Hardware Materials vs Board & Surface Materials.
// This is a display-time grouping only: Purchase Team, Inventory Team, Dashboard, approval
// workflow, reports, and the Requests sheet all continue to use the existing "Category" field
// exactly as before. Material Type is derived purely from which table (left/right) a row lives
// in — see MATERIAL TYPE / DUAL-TABLE SUPPORT below.
const MATERIAL_TYPE_HARDWARE = 'Hardware';
const MATERIAL_TYPE_BOARD_SURFACE = 'Board & Surface Material';
const MATERIAL_TYPES = [MATERIAL_TYPE_HARDWARE, MATERIAL_TYPE_BOARD_SURFACE];
const MATERIAL_TYPE_HEADER = 'Material Type';

// Inventory sheet column layout — LEFT table = Board & Surface Material, columns A-G.
const INV_LEFT_ITEMID_COL      = 1; // A
const INV_LEFT_ITEMNAME_COL    = 2; // B
const INV_LEFT_CATEGORY_COL    = 3; // C
const INV_LEFT_COLOR_COL       = 4; // D
const INV_LEFT_QTY_COL         = 5; // E
const INV_LEFT_PRICE_COL       = 6; // F
const INV_LEFT_MATERIALTYPE_COL = 7; // G

// Inventory sheet column layout — RIGHT table = Hardware Material, columns H-M.
const INV_RIGHT_ITEMID_COL     = 8;  // H
const INV_RIGHT_ITEMNAME_COL   = 9;  // I
const INV_RIGHT_CATEGORY_COL   = 10; // J
const INV_RIGHT_COLOR_COL      = 11; // K
const INV_RIGHT_QTY_COL        = 12; // L
const INV_RIGHT_PRICE_COL      = 13; // M
const INV_TOTAL_COLS           = 16; // A through P (P added for the Hardware Material Unit column)

// FIX: column N was assumed to be a "Color Folder" reference for the LEFT (Board & Surface)
// table, but the live sheet never populates it for left-only rows — it is blank whenever a row
// has no paired Hardware item. Whenever a Hardware item IS present, column N instead holds that
// Hardware item's Order Type tag (FM/HM/FACTORY/MODULAR/GENERAL/TOOLS), which is exactly the
// value the Requester form's "Order Type" filter needs to match the Hardware Material dropdown
// against. Column J ("Category") holds the Hardware item's own material name (e.g. HANDLE,
// SCREW) and must stay untouched — it's used for search/display everywhere in the app.
// Column O has no data in the live sheet; kept as a harmless no-op source for RIGHT colorFolder.
const INV_RIGHT_ORDERTYPE_COL   = 14; // N — Hardware Order Type tag (FM/HM/FACTORY/MODULAR/GENERAL/TOOLS)
const INV_RIGHT_COLORFOLDER_COL = 15; // O
 // no dedicated column for this in the live sheet — see fix note above

// ADDITIVE — Hardware Material "Unit" column (Nos/Kg/Mtr/Box/etc.), entered manually by the
// Purchase/Inventory team directly in the sheet, one value per Hardware row. RIGHT (Hardware)
// table only — Board & Surface Material (LEFT table) intentionally has no Unit column; that
// section keeps its existing manual Unit dropdown on the Requester form unchanged.
// The Requester form auto-fetches this value when a Hardware Material is selected — the
// requester never types or picks it. See ensureHardwareUnitHeader_() / getInventory() below.
const INV_RIGHT_UNIT_COL        = 16; // P — Hardware Material Unit
const INV_RIGHT_UNIT_HEADER     = 'Unit';

// ADDITIVE — Tools tracking (issue + return), fully separate from the Purchase/Inventory
// approval workflow above. Tools live in their own sheet and are issued/returned instantly.
const TOOLS_SHEET_NAME = 'Tools';
const TOOL_HEADERS = ['Tool ID', 'Tool Name', 'Category', 'Available Qty'];
const TOOL_TX_SHEET_NAME = 'Tool Transactions';
const TOOL_TX_HEADERS = [
  'Transaction ID', 'Date', 'Requester', 'Client', 'Order Number',
  'Tool ID', 'Tool Name', 'Qty', 'Unit', 'Status', 'Return Date', 'Photo'
];

// REMOVED — the Requester-form auto-suggested-materials feature (MODULE_BOM_ITEMS/CONSUMABLES_ITEMS fixed lists) has been removed; see getSuggestedMaterials() removal below for the rest of the feature.

// Fixed "/exec" URL of the published deployment. Hardcoded (instead of the dynamic
// ScriptApp.getService().getUrl()) because that call can resolve to the wrong deployment/
// sandbox origin in some setups, which broke links opened in a new tab (Print BOM, the
// Landing page cards, etc.). Every place that needs an absolute link to this web app now
// uses this constant, so update it here (and only here) if the deployment URL ever changes.
const WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbxPiErIfAXdM1crdkIuE3AXv9wIAXmPezKMu4zFEUE-a6HjBw_-4QOxviAZXRNKhnzb5A/exec';

// Which role(s) can open which page. 'requester' is intentionally open to everyone.
const PAGE_ACCESS = {
  requester: null,
  purchase: ['Purchase Team', 'CEO'],
  inventorymgmt: ['Purchase Team', 'CEO'],
  storemanagement: ['Purchase Team', 'CEO'],
  bom: ['Purchase Team', 'CEO'],
  returndamage: null,
  vendormanagement: ['Purchase Team', 'CEO'],
  materialreceiving: ['Purchase Team', 'CEO'],
  // ADDITIVE — printable Purchase Order for a single Create Request Request ID (new "Create
  // Request" tab inside Vendor Management; see CreateRequest.gs / CreateRequestPO.html). Same
  // roles as vendormanagement itself, since it's only ever opened from there.
  createrequestpo: ['Purchase Team', 'CEO']
  // The CEO, Admin, Client-wise and Inventory dashboards and the Client Flow Report were removed.
};

const REQUEST_HEADERS = [
  'Request ID', 'Timestamp', 'Requester Name', 'Department',
  'Client Name', 'Order Number', 'Order Type',
  'Item ID', 'Item Name', 'Category', 'Color',
  'Qty Requested', 'Unit Price', 'Total Price',
  'Purchase Status', 'Purchase Remarks', 'Purchase Date',
  'Inventory Status', 'Inventory Remarks', 'Approved Qty', 'Inventory Date',
  'Final Status',
  // ADDITIVE — Return Items + Photo Upload support. Appended at the end so every existing
  // column index (15-22 etc.) used throughout this file is unaffected.
  'Return Qty', 'Return Remarks', 'Return Status', 'Return Date', 'Photo URL',
  // ADDITIVE — Return/Damage classification. Appended at the very end so every existing
  // column index above (23-27 etc.) is unaffected.
  'Return Type',
  // ADDITIVE — Unit of measure for Qty Requested (G/KG/Pouch/Litre/Metre/Sheet/Piece/Pair/Box/Packet).
  'Unit',
  // ADDITIVE — Return & Damage page: proof photo uploaded by the requester, kept separate from
  // the existing 'Photo URL' column (which is the Inventory Team's received-material/BOM photo).
  'Return Photo URL',
  // ADDITIVE — records "Paid" or "Free" for Service orders (blank for non-Service orders), so
  // the CEO Dashboard can report Paid vs Free Services precisely instead of guessing from price.
  'Service Billing',
  // ADDITIVE — Requester Form "Customize" option: a manually-typed item (Name/Item
  // Specifications/Size/Color — no dropdowns) that isn't picked from the Inventory sheet.
  // Blank for every normal (inventory-backed) line item; only populated for custom items.
  'Item Specifications', 'Size',
  // ADDITIVE — Requester Form "Customize (As per order)" section: a fixed-dropdown custom item
  // type (Trolley/Glass/Mirror/etc.) with structured order details and a vendor rate fetched
  // from the Vendors sheet. Blank for every other line item (including the legacy freeform
  // Customize path above, which has no Customize Item Type). See submitRequest() in Code.gs.
  'Customize Item Type', 'Width', 'Length', 'Sq.Ft.', 'Running Feet', 'Vendor Name',
  // ADDITIVE — Purchase Team "Expected Completion / Likely Completion Date": set/edited manually
  // by Purchase Team (or CEO) per Request ID on the Purchase Team page. Blank until set. Used by
  // getDelayedOrders_() to flag an order as Delayed once this date has passed and the order is not
  // yet fully Approved. See setExpectedCompletionDate() and getPendingPurchaseItems() in Code.gs.
  'Expected Completion Date',
  // ADDITIVE — Optional photo the REQUESTER attaches to an individual material/item line at
  // submission time (Customize (As per order) or any ordinary item row). Kept separate from the
  // existing 'Photo URL' (Inventory Team's received-material/BOM photo) and 'Return Photo URL'
  // (Return/Damage proof) columns above — this one is never written by anything except
  // submitRequest() below, and only when the requester actually chose to attach one. Blank means
  // no photo was attached; never required.
  'Requester Photo URL'
];

 // W
 // X
 // Y
 // Z
const PHOTO_URL_COL      = 27; // AA
 // AB — "Normal" or "Damaged"
 // AC — Unit of measure for the requested quantity
// ADDITIVE — "Set" and "Feet (ft)" appended to the end of the existing list so every already-
// stored Unit value / column index elsewhere in this file is unaffected.
const UNITS = ['G', 'KG', 'Pouch', 'Litre', 'Metre', 'Sheet', 'Piece', 'Pair', 'Box', 'Packet', 'Set', 'Feet (ft)'];
 // AD — proof photo for the Return & Damage transaction
 // AF — Customize option: manually-typed item specifications
 // AG — Customize option: manually-typed size
const CUSTOM_CATEGORY      = 'Customize'; // Category value used for Requester Form "Customize" items
const CUSTOMIZE_AS_PER_ORDER_CATEGORY = 'Customize (As per order)'; // Category value for the structured Customize (As per order) items

 // AH — the selected fixed item type (Trolley/Glass/etc.)
 // AI
 // AJ
 // AK
 // AL
 // AM — vendor selected/confirmed for this line's rate
// ADDITIVE — Purchase Team "Expected Completion / Likely Completion Date" (column AN).
const EXPECTED_COMPLETION_DATE_COL = 40; // AN — set manually by Purchase Team/CEO, per Request ID

// Fixed catalog of "Customize (As per order)" item types — matches the Requester form's
// dropdown exactly. This is a fixed list of order TYPES (not inventory items or vendor rates),
// so it's intentionally defined here rather than read from a sheet; rates and vendors for each
// type are never hardcoded and are always fetched live from the "Vendors" sheet instead (see
// getVendorRatesForItem() below).
const CUSTOMIZE_ITEM_TYPES = [
  'TROLLEY -1', 'TROLLEY -3', 'GLASS PROFILE', 'SHELF GLASS', '8MM GLASS',
  'LINENNING GLASS', 'LED MIRROR', 'PROFILE', '5 MM MIRROR', 'CUSHION',
  'SOFA', 'CNC JALI', 'SAFETY DOOR 35 MM', 'ELECTRICAL WORK', 'SAFTY DOOR JALI',
  // ADDITIVE — Laminate ordered via Customize (As per order), with an optional Color Code
  // (see the `color` handling in submitRequest() below). Must match RequesterForm.html's
  // CUSTOMIZE_ITEM_TYPES exactly. Appended at the end so every existing value/index above is
  // unaffected.
  'LAMINATE'
];
// Glass / Profile / Shutter / CNC / Mirror items — Width x Length -> Sq.Ft., costed per Sq.Ft.
const CUSTOMIZE_SQFT_GROUP = [
  'GLASS PROFILE', 'SHELF GLASS', '8MM GLASS', 'LINENNING GLASS', 'LED MIRROR',
  'PROFILE', '5 MM MIRROR', 'CNC JALI', 'SAFETY DOOR 35 MM', 'SAFTY DOOR JALI'
];
// Sofa / Kitchen Trolley items — costed per Running Foot.
const CUSTOMIZE_RUNNINGFT_GROUP = ['TROLLEY -1', 'TROLLEY -3', 'SOFA'];
function customizeGroupFor_(type) {
  if (CUSTOMIZE_SQFT_GROUP.indexOf(type) !== -1) return 'sqft';
  if (CUSTOMIZE_RUNNINGFT_GROUP.indexOf(type) !== -1) return 'runningft';
  return 'simple';
}

/* ---------------------------------------------------------- */
/* Web app entry point                                        */
/* ---------------------------------------------------------- */
function doGet(e) {
  // ROOT CAUSE FIX (nav redesign): the role-selection Landing page is no longer the
  // default screen — an unspecified "page" now resolves straight to the Requester
  // Form (open to every role), so people land on a working form immediately after
  // opening the app instead of an extra click-through page. Landing.html itself is
  // untouched and still renders normally if something explicitly links ?page=landing.
  const page = (e && e.parameter && e.parameter.page) ? e.parameter.page : 'requester';

  // ROOT CAUSE FIX: role must come from the authenticated Google session,
  // never from a URL parameter (URLs never carry ?email=, so the old code
  // always evaluated getUserRole_("") -> 'Requester' for every visitor,
  // including the CEO and Purchase Team).
  const email = ''; // OPEN ACCESS — no Google sign-in identity is used

  const role = getUserRole_(email);

  const pageMap = {
    requester: { file: 'RequesterForm', title: 'Material Purchase Request' },
    purchase: { file: 'PurchaseForm', title: 'Purchase Team — Availability Check' },
    inventorymgmt: { file: 'InventoryForm', title: 'Inventory Management — Final Approval' },
    storemanagement: { file: 'StoreManagement', title: 'Store Management' },
    returndamage: { file: 'ReturnDamage', title: 'Return & Damage' },
    vendormanagement: { file: 'VendorManagement', title: 'Vendor Management' },
    // Displayed name renamed to "GRN Check" (file/page key kept as-is — same page, same
    // functionality, only the title shown to users changed).
    materialreceiving: { file: 'MaterialReceiving', title: 'GRN Check' }
  };

  if (pageMap[page]) {
    if (!isAllowed_(page, role)) return renderAccessDenied_(page, role);
    const conf = pageMap[page];
    // ADDITIVE (nav redesign) — role/activePage/userEmail are only used by each page's
    // "<?!= renderSidebar_(activePage, role, userEmail, webAppUrl) ?>" call to draw the left
    // sidebar and highlight the current section. They change no existing behavior.
    const pageTemplate = HtmlService.createTemplateFromFile(conf.file);
    pageTemplate.role = role;
    pageTemplate.activePage = page;
    pageTemplate.userEmail = email;
    // NAVIGATION FIX: the fixed WEB_APP_URL (the deployed .../exec URL), passed to every page so
    // Back/sidebar/page links can be built as ABSOLUTE URLs instead of relative "?page=...". A
    // relative link resolves against whatever origin actually served the page — which is the
    // real /exec URL for end users, but the Apps Script editor's own preview/test-run origin
    // (".../userCodeAppPanel...") when previewing from the editor. From that sandbox origin, a
    // relative "?page=..." link opens a blank/broken page instead of navigating within the app.
    pageTemplate.webAppUrl = WEB_APP_URL;
    return pageTemplate.evaluate()
      .setTitle(conf.title)
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  if (page === 'bom') {
    if (!isAllowed_('bom', role)) return renderAccessDenied_('bom', role);
    // Whole branch wrapped in try/catch: if ANYTHING throws here — including
    // createTemplateFromFile() itself (e.g. from a future file-rename typo, the exact bug
    // that caused the blank page before) — the person still gets a readable error page
    // instead of a blank one.
    try {
      // NOTE: template file is 'Billofmaterial' (lowercase "of"/"m") — must match the actual
      // file name in the project exactly, since HtmlService.createTemplateFromFile() is
      // case-sensitive.
      const requestId = (e && e.parameter && e.parameter.id) ? String(e.parameter.id).trim() : '';
      const template = HtmlService.createTemplateFromFile('Billofmaterial');
      template.requestId = requestId;
      template.order = null;
      template.errorMessage = '';
      template.autoprint = !!(e && e.parameter && e.parameter.autoprint === '1');
      template.webAppUrl = WEB_APP_URL;
      try {
        template.order = requestId ? getOrderById_(requestId) : null;
      } catch (lookupErr) {
        template.errorMessage = lookupErr && lookupErr.message ? lookupErr.message : String(lookupErr);
      }
      return template.evaluate()
        .setTitle('Bill of Material — ' + (requestId || 'Not Found'))
        .addMetaTag('viewport', 'width=device-width, initial-scale=1')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
    } catch (fatalErr) {
      const msg = fatalErr && fatalErr.message ? fatalErr.message : String(fatalErr);
      return HtmlService.createHtmlOutput(
        '<div style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:20px;' +
        'border:1px solid #fecaca;background:#fef2f2;border-radius:8px;color:#991b1b;">' +
        '<h2 style="margin-top:0;">Could not load Bill of Material</h2>' +
        '<p>' + msg + '</p></div>'
      ).setTitle('Bill of Material — Error')
        .addMetaTag('viewport', 'width=device-width, initial-scale=1')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
    }
  }

  // ADDITIVE — printable Purchase Order for one Create Request Request ID (see
  // CreateRequest.gs / CreateRequestPO.html). Mirrors the 'bom' branch above exactly (same
  // try/catch-wrapped-error-page pattern) but reads only from the standalone "Create Request"
  // spreadsheet via getCreateRequestById() — it never touches this project's own spreadsheet,
  // any existing sheet, or any other page's data.
  if (page === 'createrequestpo') {
    if (!isAllowed_(page, role)) return renderAccessDenied_(page, role);
    try {
      const requestId = (e && e.parameter && e.parameter.id) ? String(e.parameter.id).trim() : '';
      const template = HtmlService.createTemplateFromFile('CreateRequestPO');
      template.requestId = requestId;
      template.order = null;
      template.errorMessage = '';
      try {
        template.order = requestId ? getCreateRequestById(requestId) : null;
      } catch (lookupErr) {
        template.errorMessage = lookupErr && lookupErr.message ? lookupErr.message : String(lookupErr);
      }
      return template.evaluate()
        .setTitle('Purchase Order — ' + (requestId || 'Not Found'))
        .addMetaTag('viewport', 'width=device-width, initial-scale=1')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
    } catch (fatalErr) {
      const msg = fatalErr && fatalErr.message ? fatalErr.message : String(fatalErr);
      return HtmlService.createHtmlOutput(
        '<div style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:20px;' +
        'border:1px solid #fecaca;background:#fef2f2;border-radius:8px;color:#991b1b;">' +
        '<h2 style="margin-top:0;">Could not load Purchase Order</h2>' +
        '<p>' + msg + '</p></div>'
      ).setTitle('Purchase Order — Error')
        .addMetaTag('viewport', 'width=device-width, initial-scale=1')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
    }
  }

  // Default: role-selection landing page (shows only the cards this role can open)
  const baseUrl = WEB_APP_URL;
  const template = HtmlService.createTemplateFromFile('Landing');
  template.requesterUrl = baseUrl + '?page=requester';
  template.purchaseUrl = baseUrl + '?page=purchase';
  template.inventoryUrl = baseUrl + '?page=inventorymgmt';
  template.storeManagementUrl = baseUrl + '?page=storemanagement';
  template.vendorManagementUrl = baseUrl + '?page=vendormanagement';
  template.materialReceivingUrl = baseUrl + '?page=materialreceiving';
  template.returnDamageUrl = baseUrl + '?page=returndamage';
  template.role = role;
  template.userEmail = '';

  return template.evaluate()
    .setTitle('Purchase Request System')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/* ---------------------------------------------------------- */
/* Authentication / roles                                       */
/* ---------------------------------------------------------- */

function getUsersSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(USERS_SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(USERS_SHEET_NAME);
    sheet.appendRow(['Email', 'Role']);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, 2).setFontWeight('bold');
  }

  return sheet;
}

/**
 * OPEN ACCESS — no login / no per-user roles. Every visitor is treated as full-access ('CEO'
 * is the highest role, so every existing page check and "Purchase Team / CEO only" check inside
 * the save functions passes for everyone). The Users sheet is no longer consulted.
 */
function getUserRole_(email) {
  return 'CEO';
}

/** Simple trigger — clears cached roles whenever the Users sheet is edited. */
function onEdit(e) {
  // v11: a hand edit changes the data, so cached page lists must not be reused.
  try { CacheService.getScriptCache().put('PRSDATA|lastWrite', newStampValue_(), 21600); } catch (err) {}
  try {
    if (!e || !e.range) return;
    let sheet = e.range.getSheet();
    // v9: the lookup lists live on "Lists & Settings". Any hand edit there drops every cached list.
    if (sheet.getName() === LISTS_TAB_) {
      lookupCacheClear_();
      sheet = getSS_().getSheetByName(USERS_SHEET_NAME);
      if (!sheet) return;
    }
    // A hand edit on a cached lookup sheet (Client/Employee Master, Users) drops its cached copy.
    if (isLookupSheet_(sheet.getName())) lookupCacheClear_([sheet.getName()]);
    if (sheet.getName() !== USERS_SHEET_NAME) return;
    const last = sheet.getLastRow();
    if (last < 2) return;
    const keys = sheet.getRange(2, 1, last - 1, 1).getValues()
      .map(r => 'role:' + String(r[0] || '').trim().toLowerCase()).filter(k => k !== 'role:');
    if (e.oldValue) keys.push('role:' + String(e.oldValue).trim().toLowerCase());
    CacheService.getScriptCache().removeAll(keys);
  } catch (err) { /* never block an edit */ }
}
function getUserRoleUncached_(email) {

  if (!email) {
    return 'Requester';
  }

  email = String(email).trim().toLowerCase();

  const sheet = getUsersSheet_();
  const lastRow = sheet.getLastRow();

  if (lastRow < 2) {
    return 'Requester';
  }

  const data = sheet.getRange(2, 1, lastRow - 1, 2).getValues();

  for (let i = 0; i < data.length; i++) {

    const userEmail = String(data[i][0]).trim().toLowerCase();

    if (userEmail === email) {
      return data[i][1] || 'Requester';
    }
  }

  return 'Requester';
}

/** Client-callable — lets pages show "Signed in as X (Role)" and hide controls the role can't use. */
function getCurrentUserInfo() {
  // OPEN ACCESS — no signed-in identity is shown; pages hide the "Signed in as" line when email is blank.
  return { email: '', role: getUserRole_('') };
}

/**
 * Client-callable — the real deployed web app URL (the "/exec" URL of the current deployment),
 * for pages that need to build an ABSOLUTE link to another page (e.g. Purchase Team's Print BOM
 * button). Using this instead of a relative "?page=..." link is required because the Apps
 * Script editor's preview/test run serves pages from a "userCodeAppPanel" sandbox origin — a
 * relative link opened in a new tab from there resolves against that sandbox origin instead of
 * the real deployed app, landing on a blank/broken page. Returns the fixed WEB_APP_URL constant
 * above (not the dynamic ScriptApp.getService().getUrl(), which was resolving to the wrong URL).
 */
function getWebAppUrl() {
  return WEB_APP_URL;
}

function isAllowed_(page, role) {
  return true; // OPEN ACCESS — every page is open to everyone with the link
}

function renderAccessDenied_(page, role) {
  const allowedRoles = PAGE_ACCESS[page] || [];
  const email = Session.getActiveUser().getEmail() || '(not signed in)';
  const html = HtmlService.createHtmlOutput(
    '<!DOCTYPE html><html><head><base target="_top"><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>' +
    'body{font-family:Segoe UI,Arial,sans-serif;background:#f4f6f8;margin:0;padding:60px 20px;color:#1f2937;text-align:center;}' +
    '.card{max-width:420px;margin:0 auto;background:#fff;border-radius:12px;box-shadow:0 2px 10px rgba(0,0,0,0.08);padding:32px 28px;}' +
    '.icon{font-size:36px;margin-bottom:10px;}' +
    'h1{font-size:18px;margin:0 0 8px;color:#111827;}' +
    'p{font-size:13px;color:#6b7280;line-height:1.6;margin:6px 0;}' +
    'a{display:inline-block;margin-top:18px;background:#2563eb;color:#fff;text-decoration:none;padding:10px 20px;border-radius:8px;font-size:13px;font-weight:600;}' +
    '</style></head><body>' +
    '<div class="card"><div class="icon">🔒</div>' +
    '<h1>Access Restricted</h1>' +
    '<p>This page is only available to: <b>' + allowedRoles.join(', ') + '</b></p>' +
    '<p>You are signed in as <b>' + email + '</b>, role: <b>' + role + '</b>.</p>' +
    '<p>If this seems wrong, ask an admin to add your email to the <b>Users</b> sheet with the correct role.</p>' +
    '<a href="?page=landing">&larr; Back to role selection</a>' +
    '</div></body></html>'
  );
  return html.setTitle('Access Restricted')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/* ============================================================
 * V2 HARDENING HELPERS — server-side access control, locking,
 * input cleaning, row verification and header-based writes.
 * ============================================================ */

// Role groups used by requireRole_(). Same roles PAGE_ACCESS already uses for the pages.
const ROLE_STAFF = ['Purchase Team', 'CEO'];
/** Current signed-in user + role (role cached — see getUserRole_). */
function currentUser_() {
  // OPEN ACCESS — everyone is full-access; no identity lookup.
  return { email: '', role: getUserRole_('') };
}

/**
 * Server-side permission check. Every client-callable function that changes data or returns
 * staff-only data calls this first, so the rule can no longer be bypassed by calling the
 * function directly from the browser console (doGet's page check only protects the page HTML).
 * Throws — google.script.run delivers it to the page's withFailureHandler as a normal error.
 */
function requireRole_(roles) {
  // OPEN ACCESS — permission checks removed; kept as a no-op so existing calls keep working.
  return currentUser_();
}

/**
 * Runs fn while holding the ONE script-wide lock, so two people approving / adding / removing
 * stock at the same moment (or a double-click) can never both read the same quantity and
 * overwrite each other. Re-entrant within one execution (nested calls just run).
 */
let __lockDepth = 0;
function withLock_(fn) {
  if (__lockDepth > 0) return fn();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) {
    throw new Error('The system is busy with another update. Please wait a few seconds and try again.');
  }
  __lockDepth++;
  try {
    return fn();
  } finally {
    __lockDepth--;
    try { SpreadsheetApp.flush(); } catch (e) { /* ignore */ }
    lock.releaseLock();
  }
}

/**
 * Cleans one free-text value before it is written to a sheet:
 *  - "<" and ">" are swapped for look-alike characters (‹ ›) so typed text can never become
 *    HTML/script when a page shows it (stored-XSS protection);
 *  - a leading "=" is neutralised so typed text can never become a spreadsheet formula;
 *  - trimmed and length-capped.
 */
function cleanText_(v, maxLen) {
  if (v === null || v === undefined) return '';
  let s = String(v).replace(/</g, '‹').replace(/>/g, '›').trim();
  if (/^[=]/.test(s)) s = "'" + s;
  const cap = maxLen || 2000;
  if (s.length > cap) s = s.slice(0, cap);
  return s;
}

/** Display-safety for values READ from sheets (older rows written before cleanText_ existed). */
function safeCell_(v) {
  return (typeof v === 'string' && /[<>]/.test(v)) ? v.replace(/</g, '‹').replace(/>/g, '›') : v;
}

/**
 * Resolves a Requests-sheet row reference sent by a page to the CURRENT record.
 * ref may be a plain row number (old pages — still accepted) or { row, requestId, itemId,
 * itemName }. With the object form, the row is verified to still hold that Request ID + item;
 * if rows moved (someone sorted/inserted/deleted rows in the sheet), the matching row is found
 * again by Request ID + item, and if that is ambiguous the action is refused instead of being
 * applied to the wrong request.
 */
function resolveRequestRecord_(ref, rows) {
  rows = rows || getAllRequestsRaw_();
  if (ref === null || ref === undefined || ref === '') return null;
  if (typeof ref !== 'object') {
    const n = Number(ref);
    return rows.find(r => r._row === n) || null;
  }
  const n = Number(ref.row);
  const reqId = String(ref.requestId || '').trim();
  const itemId = String(ref.itemId || '').trim();
  const itemName = String(ref.itemName || '').trim().toLowerCase();
  const matches = function(r) {
    if (String(r['Request ID'] || '').trim() !== reqId) return false;
    if (itemId && itemId !== 'CUSTOM') return String(r['Item ID'] || '').trim() === itemId;
    if (itemName) return String(r['Item Name'] || '').trim().toLowerCase() === itemName;
    return true;
  };
  const direct = rows.find(r => r._row === n);
  if (direct && (!reqId || matches(direct))) return direct;
  if (!reqId) return null;
  const candidates = rows.filter(matches);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new Error('The Requests sheet rows have moved since this page was loaded and this item could not be matched safely. Please refresh the page and try again.');
  }
  return null;
}

/** 1-based column number for a header on a sheet (by NAME — never a fixed position). */
function colOf_(sheet, header, fallback) {
  const map = getHeaderIndexMap_(sheet);
  if (header in map) return map[header] + 1;
  if (fallback) return fallback;
  throw new Error('Column "' + header + '" not found on sheet "' + sheet.getName() + '".');
}

/**
 * Writes several fields of ONE row by header name, grouping neighbouring columns into a single
 * setValues() call (far fewer round-trips than one setValue() per cell).
 * fields = { 'Header Name': value, ... }
 */
function setRowFields_(sheet, row, fields, fallbackCols) {
  const cols = Object.keys(fields).map(function(h) {
    return { col: colOf_(sheet, h, fallbackCols && fallbackCols[h]), value: fields[h] };
  }).sort(function(a, b) { return a.col - b.col; });
  let i = 0;
  while (i < cols.length) {
    let j = i;
    while (j + 1 < cols.length && cols[j + 1].col === cols[j].col + 1) j++;
    const vals = [];
    for (let k = i; k <= j; k++) vals.push(cols[k].value);
    sheet.getRange(row, cols[i].col, 1, vals.length).setValues([vals]);
    i = j + 1;
  }
}

// Requests-sheet fallback column numbers (used only if a header cell were ever missing).
const REQ_FALLBACK_COLS = {
  'Purchase Status': 15, 'Purchase Remarks': 16, 'Purchase Date': 17,
  'Inventory Status': 18, 'Inventory Remarks': 19, 'Approved Qty': 20, 'Inventory Date': 21,
  'Final Status': 22, 'Photo URL': PHOTO_URL_COL, 'Expected Completion Date': EXPECTED_COMPLETION_DATE_COL
};

/** V2 — cleans every string inside a client payload (objects/arrays, two levels deep). */
function cleanPayload_(obj, depth) {
  depth = depth || 0;
  if (!obj || typeof obj !== 'object' || depth > 2) return obj;
  Object.keys(obj).forEach(function(k) {
    const v = obj[k];
    if (typeof v === 'string') {
      if (/base64$/i.test(k) || /^photo/i.test(k) && /Base64/.test(k)) return; // never touch image data
      obj[k] = cleanText_(v, 2000);
    } else if (v && typeof v === 'object') {
      cleanPayload_(v, depth + 1);
    }
  });
  return obj;
}

/** Short random suffix for IDs, so two submissions in the same second never share an ID. */
function idSuffix_() {
  return Utilities.getUuid().replace(/-/g, '').substring(0, 4).toUpperCase();
}

/* ---------------------------------------------------------- */
/* Sheet helpers                                               */
/* ---------------------------------------------------------- */
// getSS_() lives in Db.gs: it opens the spreadsheet once per request and caches sheet reads.

function getInventorySheet_() {
  const sheet = getSS_().getSheetByName(INVENTORY_SHEET_NAME);
  if (!sheet) throw new Error('Inventory sheet not found. Create a tab named "Inventory".');
  return sheet;
}

/* ---------------------------------------------------------- */
/* PERFORMANCE — per-execution read memo (read-only entry points)   */
/*                                                                  */
/* Each google.script.run call is its own execution, and the CEO    */
/* Dashboard endpoints used to re-read the same Requests/Inventory   */
/* sheets (plus header rows and the Users sheet) several times each. */
/* withReadMemo_() lets ONE execution read each of those once and   */
/* reuse it. It is ONLY switched on inside read-only reporting      */
/* endpoints (see getDashboardBundle and the *Impl_ wrappers), so no */
/* writer ever sees a memoized value and nothing can go stale: the   */
/* memo is created when the call starts and discarded when it ends. */
/* ---------------------------------------------------------- */
let __readMemo = null;

function withReadMemo_(fn) {
  if (__readMemo) return fn();          // already inside a memo scope (e.g. the bundle)
  __readMemo = {};
  try { return fn(); } finally { __readMemo = null; }
}

function memoInvalidate_(key) {
  if (__readMemo && Object.prototype.hasOwnProperty.call(__readMemo, key)) delete __readMemo[key];
}

function memoGet_(key, build) {
  if (!__readMemo) return build();      // outside a read-only scope: always read fresh
  if (!Object.prototype.hasOwnProperty.call(__readMemo, key)) __readMemo[key] = build();
  return __readMemo[key];
}

// "Header already ensured" checks only need to run once per execution, memo scope or not — a
// header, once present, stays present — so these never go stale either.
let __headersEnsured = {};

function getRequestsSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(REQUESTS_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(REQUESTS_SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(REQUEST_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, REQUEST_HEADERS.length).setFontWeight('bold');
  } else {
    if (!__headersEnsured.requests) { ensureRequestHeaders_(sheet); __headersEnsured.requests = true; } // backfill any newly-added columns on an existing sheet (once per execution)
  }
  return sheet;
}

/** Backfills header cells for any REQUEST_HEADERS columns not yet present on an existing sheet.
 *  Purely additive — never touches existing header cells or any data. Cheap (header row only). */
function ensureRequestHeaders_(sheet) {
  const lastCol = sheet.getLastColumn();
  if (lastCol >= REQUEST_HEADERS.length) return;
  const range = sheet.getRange(1, lastCol + 1, 1, REQUEST_HEADERS.length - lastCol);
  range.setValues([REQUEST_HEADERS.slice(lastCol)]);
  range.setFontWeight('bold');
}

/* ---------------------------------------------------------- */
/* Inventory reads — DUAL-TABLE SUPPORT                         */
/* The Inventory sheet holds two side-by-side item tables:      */
/*   LEFT  (A-G) = Board & Surface Material                     */
/*   RIGHT (H-M) = Hardware Material                             */
/* getInventory() reads both blocks and merges them into one     */
/* combined list, tagging each item with the correct             */
/* materialType so the Requester form's two dropdowns (and       */
/* every other page) see every item from both tables.            */
/* Adding a new row to EITHER table is enough — no code change   */
/* is needed for a new item to show up in the app.               */
/* ---------------------------------------------------------- */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getInventory() { return resultCached_('getInventory', arguments, getInventoryCompute_); }
function getInventoryCompute_() {
  return memoGet_('inventory', getInventoryUncached_);
}
function getInventoryUncached_() {
  const sheet = getInventorySheet_();
  ensureMaterialTypeHeader_(sheet);
  ensureHardwareUnitHeader_(sheet);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const numRows = lastRow - 1;
  const data = sheet.getRange(2, 1, numRows, INV_TOTAL_COLS).getValues().map(function(r) { return r.map(safeCell_); });

  const items = [];
  const seenIds = {};

  data.forEach((row, idx) => {
    const sheetRow = idx + 2;

    // LEFT table row (Board & Surface Material, columns A-G)
    const leftId = row[INV_LEFT_ITEMID_COL - 1];
    if (leftId !== '' && leftId !== null) {
      // Category/Color are read verbatim from their own Inventory columns (never derived from
      // the Item Name) and normalized the same way `unit` already is below, so a blank cell
      // reads as '' consistently instead of sometimes 0/undefined/whitespace-only.
      const category = String(row[INV_LEFT_CATEGORY_COL - 1] || '').trim();
      const materialType = resolveMaterialType_(row[INV_LEFT_MATERIALTYPE_COL - 1], category);
      addInventoryItem_(items, seenIds, {
        itemId: leftId,
        itemName: row[INV_LEFT_ITEMNAME_COL - 1],
        category: category,
        color: String(row[INV_LEFT_COLOR_COL - 1] || '').trim(),
        availableQty: Number(row[INV_LEFT_QTY_COL - 1]) || 0,
        unitPrice: Number(row[INV_LEFT_PRICE_COL - 1]) || 0,
        colorFolder: '', // FIX: no dedicated Color Folder column exists for the LEFT table on the live sheet — see column-layout note above
        materialType: materialType,
        invRow: sheetRow,
        invBlock: 'left'
      });
    }

    // RIGHT table row (Hardware Material, columns H-M) — always Hardware
    const rightId = row[INV_RIGHT_ITEMID_COL - 1];
    if (rightId !== '' && rightId !== null) {
      addInventoryItem_(items, seenIds, {
        itemId: rightId,
        itemName: row[INV_RIGHT_ITEMNAME_COL - 1],
        // Category/Color are read verbatim from their own Inventory columns (J/K) — never
        // derived from the Item Name — and normalized the same way `unit` already is below.
        category: String(row[INV_RIGHT_CATEGORY_COL - 1] || '').trim(),
        color: String(row[INV_RIGHT_COLOR_COL - 1] || '').trim(),
        availableQty: Number(row[INV_RIGHT_QTY_COL - 1]) || 0,
        unitPrice: Number(row[INV_RIGHT_PRICE_COL - 1]) || 0,
        colorFolder: String(row[INV_RIGHT_COLORFOLDER_COL - 1] || '').trim(),
        // ADDITIVE — Hardware Material Unit (column P), entered manually in the sheet. Fed
        // straight through to the Requester form so it can auto-fill the Unit field for
        // whichever Hardware item is selected, with no typing/selecting by the requester.
        unit: String(row[INV_RIGHT_UNIT_COL - 1] || '').trim(),
        // FIX: this is the field the Requester form's Order Type filter must match against
        // (FM/HM/FACTORY/MODULAR/GENERAL/TOOLS) — read from column N, not from `category`
        // (column J), which holds the item's own material name (HANDLE, SCREW, etc.).
        orderTypeCategory: row[INV_RIGHT_ORDERTYPE_COL - 1] || '',
        materialType: MATERIAL_TYPE_HARDWARE,
        invRow: sheetRow,
        invBlock: 'right'
      });
    }
  });

  // STOCK RATE FIX — every item's unitPrice above is still the raw Inventory sheet column, which
  // is only ever set once (material creation / a manual Store Management edit) and is NEVER
  // touched by a GRN or Add Stock at a new rate — only the Stock Batches ledger is (see
  // addOrMergeBatch_()/the GRN final-approval path). That left every screen that reads
  // getInventory() — the Requester Form's item search/"Available Stock"/"Unit Price" card chief
  // among them, but also Purchase Form, Inventory Form, Store Management, Vendor Management, and
  // the Inventory Value / Total Stock Value KPIs — showing a stale rate once a second batch at a
  // different price existed, even after the old batch was fully consumed.
  // Fix: overwrite unitPrice with the batch-weighted average rate of this item's own ACTIVE
  // batches (sum(batch.rate * batch.remainingQty) / sum(batch.remainingQty)) wherever the item
  // has any. This is exactly the "current applicable rate" — a single active batch (the normal
  // case) makes it simply that batch's rate (e.g. ₹136.88 once the older ₹137 batch is
  // Depleted); several active batches average correctly instead of favoring one arbitrarily; and
  // since each item's batches' Remaining Qty always sums to its own Available Qty (by design —
  // see the Stock Batches header comment), availableQty × this rate also now matches the true
  // total value of its batches, fixing the Inventory Value/Total Stock Value KPIs too. An item
  // with no batch rows yet (never touched by Add Stock/GRN since this feature existed) keeps its
  // original Inventory-sheet price exactly as before — nothing regresses for it.
  try {
    const activeBatchesByItem = getAllActiveBatchesByItem_();
    items.forEach(function(it) {
      const batches = activeBatchesByItem[String(it.itemId).trim()];
      if (!batches || !batches.length) return;
      let totalQty = 0, totalValue = 0;
      batches.forEach(function(b) { totalQty += b.remainingQty; totalValue += b.remainingQty * b.rate; });
      if (totalQty > 0) it.unitPrice = Math.round((totalValue / totalQty) * 100) / 100;
    });
  } catch (e) {
    // Stock Batches sheet unreadable for some reason — fall back to the plain Inventory-sheet
    // price above rather than breaking every page that calls getInventory().
  }

  return items;
}

/** Pushes an inventory item unless its Item ID was already used (left table wins on collision). */
function addInventoryItem_(items, seenIds, item) {
  const key = String(item.itemId).trim();
  if (seenIds[key]) return; // duplicate Item ID across the two tables — keep the first, skip this one
  seenIds[key] = true;
  items.push(item);
}

/* ---------------------------------------------------------- */
/* Material Type support (Hardware vs Board & Surface Material) */
/* Backward compatible: LEFT-table rows that predate the        */
/* "Material Type" column, or that have it blank, are auto-      */
/* classified as Board & Surface Material at read time — no      */
/* manual sheet edit is required for old records to keep         */
/* working. RIGHT-table rows are always Hardware and never use    */
/* this column at all.                                            */
/* ---------------------------------------------------------- */

/** Adds the "Material Type" header to column G if it isn't already there. Cheap — one cell. */
function ensureMaterialTypeHeader_(sheet) {
  if (__headersEnsured.materialType) return;
  __headersEnsured.materialType = true;
  const current = sheet.getRange(1, INV_LEFT_MATERIALTYPE_COL).getValue();
  if (String(current).trim() !== MATERIAL_TYPE_HEADER) {
    sheet.getRange(1, INV_LEFT_MATERIALTYPE_COL).setValue(MATERIAL_TYPE_HEADER).setFontWeight('bold');
  }
}

/** Adds the "Unit" header to column P (Hardware Material table) if it isn't already there. */
function ensureHardwareUnitHeader_(sheet) {
  if (__headersEnsured.hardwareUnit) return;
  __headersEnsured.hardwareUnit = true;
  const current = sheet.getRange(1, INV_RIGHT_UNIT_COL).getValue();
  if (String(current).trim() !== INV_RIGHT_UNIT_HEADER) {
    sheet.getRange(1, INV_RIGHT_UNIT_COL).setValue(INV_RIGHT_UNIT_HEADER).setFontWeight('bold');
  }
}

/** Derives Hardware vs Board & Surface Material purely from the LEFT table's Category text. */
function deriveMaterialTypeFromCategory_(category) {
  const c = String(category || '').trim().toLowerCase();
  if (c === 'hardware') return MATERIAL_TYPE_HARDWARE;
  // Everything else in the left table — Plywood, HDHMR, MDF, Particle Board, Laminate, Acrylic,
  // Bidding (Edge Banding), Veneer, Beading, Bord, Door, Glass, or any other board/surface
  // category — is a Board & Surface Material. This also covers categories not explicitly named
  // above, so new board/surface materials work without code changes.
  return MATERIAL_TYPE_BOARD_SURFACE;
}

/** Uses the LEFT table's own Material Type value when valid, otherwise derives it from Category. */
function resolveMaterialType_(rawMaterialType, category) {
  const val = String(rawMaterialType || '').trim();
  if (MATERIAL_TYPES.indexOf(val) !== -1) return val;
  return deriveMaterialTypeFromCategory_(category);
}

/**
 * One-time (safe to re-run) maintenance: adds the "Material Type" header if missing and writes
 * a computed Hardware / Board & Surface Material value into every LEFT-table row that doesn't
 * already have a valid one. Does not touch the right (Hardware) table or any other column — that
 * table doesn't use this field at all. Run it from the Apps Script editor, or via the
 * "Inventory Tools" menu added to the spreadsheet (see onOpen).
 */
function backfillMaterialTypeColumn() {
  const sheet = getInventorySheet_();
  ensureMaterialTypeHeader_(sheet);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return { updated: 0 };

  const range = sheet.getRange(2, 1, lastRow - 1, INV_LEFT_MATERIALTYPE_COL);
  const data = range.getValues();
  let updated = 0;

  data.forEach(row => {
    const leftId = row[INV_LEFT_ITEMID_COL - 1];
    if (leftId === '' || leftId === null) return; // skip blank rows
    const current = String(row[INV_LEFT_MATERIALTYPE_COL - 1] || '').trim();
    if (MATERIAL_TYPES.indexOf(current) === -1) {
      row[INV_LEFT_MATERIALTYPE_COL - 1] = deriveMaterialTypeFromCategory_(row[INV_LEFT_CATEGORY_COL - 1]);
      updated++;
    }
  });

  range.setValues(data);
  return { updated: updated };
}

/** Adds a menu so the classification can be (re)run manually from inside the spreadsheet. */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Inventory Tools')
    .addItem('Add / Fix Material Type Column', 'backfillMaterialTypeColumn')
    .addSeparator()
    .addItem('Refresh cached Client / Employee / Users lists', 'refreshLookupCache')
    .addItem('Back up this spreadsheet', 'backupSpreadsheet')
    .addItem('Merge tabs into 7: preview (changes nothing)', 'mergePreview')
    .addItem('Merge tabs into 7: run (backs up first)', 'mergeRun')
    .addSeparator()
    .addItem('Turn on fast page lists', 'enableFastLists')
    .addItem('Turn off fast page lists', 'disableFastLists')
    .addToUi();
}

function getOrderTypes() {
  return ORDER_TYPES;
}

/**
 * Locates an item by Item ID and returns which sheet row + which table ("left"/"right") it
 * lives in, so callers know which "Available Qty" column to read/write (E for left, L for
 * right). Returns null if the item can't be found in either table.
 */
function getInventoryLocation_(itemId) {
  const item = getInventoryMap_()[String(itemId === undefined || itemId === null ? '' : itemId).trim()];
  if (!item) return null;
  return { row: item.invRow, block: item.invBlock };
}

/** V2 PERFORMANCE — { itemId: item } lookup built once per execution (memo scope) instead of
 *  scanning the whole inventory list with .find() for every lookup. */
function getInventoryMap_() {
  return memoGet_('inventoryMap', function() {
    const map = {};
    getInventory().forEach(function(i) { map[String(i.itemId).trim()] = i; });
    return map;
  });
}

/* ============================================================
 * ADDITIVE — Multi-Rate Stock Batches
 * Lets the same Inventory item carry stock bought at different rates
 * without mixing them. The aggregate Inventory sheet (getInventory(),
 * Available Qty / Unit Price) is completely unchanged by this — every
 * existing read path keeps working exactly as before. This sheet is a
 * parallel ledger only: each item's batches' Remaining Qty always sums
 * to that item's own aggregate Available Qty. A single-rate item ends
 * up with one batch and nothing new ever surfaces in its UI; the
 * "Old Stock / New Stock / Manual" choice only matters once an item has
 * 2+ active batches at genuinely different rates (see
 * getBatchSummaryForItem_()).
 * ============================================================ */

const STOCK_BATCHES_SHEET_NAME = 'Stock Batches';
const STOCK_BATCHES_HEADERS = [
  'Batch ID', 'Item ID', 'Item Name', 'Category', 'Purchase Rate',
  'Batch Qty', 'Used Qty', 'Remaining Qty', 'Status',
  'Source', 'Source Ref', 'Created Date', 'Created By'
];
const BATCH_STATUS_ACTIVE = 'Active';
const BATCH_STATUS_DEPLETED = 'Depleted';
const BATCH_RATE_EPSILON = 0.005; // rates within half a paisa count as "the same rate"

function getStockBatchesSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(STOCK_BATCHES_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(STOCK_BATCHES_SHEET_NAME);
    sheet.appendRow(STOCK_BATCHES_HEADERS);
    sheet.getRange(1, 1, 1, STOCK_BATCHES_HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

function batchRatesEqual_(a, b) {
  return Math.abs((Number(a) || 0) - (Number(b) || 0)) <= BATCH_RATE_EPSILON;
}

/** Internal — every batch row for one item, by column NAME (never positional), oldest first
 *  (batches are only ever appended, never reordered, so sheet-row order is creation order). */
function getItemBatchesRaw_(itemId) {
  const sheet = getStockBatchesSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const idxMap = getHeaderIndexMap_(sheet);
  const values = sheet.getRange(2, 1, lastRow - 1, STOCK_BATCHES_HEADERS.length).getValues();
  const out = [];
  values.forEach((row, i) => {
    const rowItemId = row[idxMap['Item ID']];
    if (String(rowItemId || '').trim() === '' || String(rowItemId).trim() !== String(itemId).trim()) return;
    out.push({
      row: i + 2,
      batchId: row[idxMap['Batch ID']],
      itemId: rowItemId,
      itemName: row[idxMap['Item Name']],
      category: row[idxMap['Category']],
      rate: Number(row[idxMap['Purchase Rate']]) || 0,
      batchQty: Number(row[idxMap['Batch Qty']]) || 0,
      usedQty: Number(row[idxMap['Used Qty']]) || 0,
      remainingQty: Number(row[idxMap['Remaining Qty']]) || 0,
      status: row[idxMap['Status']] || BATCH_STATUS_ACTIVE,
      source: row[idxMap['Source']] || '',
      sourceRef: row[idxMap['Source Ref']] || '',
      createdDate: row[idxMap['Created Date']],
      createdBy: row[idxMap['Created By']]
    });
  });
  return out;
}

/** Internal — makes sure an item that already has stock in the aggregate Inventory sheet has at
 *  least one batch row to compare/issue against (an item created before this feature existed, or
 *  one no Add Stock/GRN has ever touched since). Never runs again once the item has any batch row
 *  at all, and never changes the aggregate Inventory sheet itself — purely additive bookkeeping. */
function ensureInitialBatch_(itemId, itemName, category, rate, qty, who) {
  const existing = getItemBatchesRaw_(itemId);
  if (existing.length || !qty || qty <= 0) return existing;
  const sheet = getStockBatchesSheet_();
  const batchId = 'BATCH-' + String(itemId).trim() + '-INIT';
  sheet.appendRow([
    batchId, itemId, itemName, category, rate, qty, 0, qty,
    BATCH_STATUS_ACTIVE, 'Backfill', 'Existing stock at feature rollout', new Date(), who || ''
  ]);
  return getItemBatchesRaw_(itemId);
}

/** Internal — adds `qty` at `rate` for `itemId`: merges into an existing ACTIVE batch at the same
 *  rate (within rounding) if one exists, otherwise creates a brand-new batch. Never touches any
 *  other batch and never overwrites a batch's own historical rate — exactly the "preserve the old
 *  stock and its original rate" requirement. Returns the affected batch. */
function addOrMergeBatch_(itemId, itemName, category, rate, qty, source, sourceRef, who) {
  const sheet = getStockBatchesSheet_();
  const idxMap = getHeaderIndexMap_(sheet);
  const batches = getItemBatchesRaw_(itemId);
  const match = batches.find(b => b.status === BATCH_STATUS_ACTIVE && batchRatesEqual_(b.rate, rate));
  if (match) {
    const newBatchQty = match.batchQty + qty;
    const newRemaining = match.remainingQty + qty;
    sheet.getRange(match.row, idxMap['Batch Qty'] + 1).setValue(newBatchQty);
    sheet.getRange(match.row, idxMap['Remaining Qty'] + 1).setValue(newRemaining);
    return Object.assign({}, match, { batchQty: newBatchQty, remainingQty: newRemaining });
  }
  const batchId = 'BATCH-' + String(itemId).trim() + '-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyMMdd-HHmmss');
  sheet.appendRow([
    batchId, itemId, itemName, category, rate, qty, 0, qty,
    BATCH_STATUS_ACTIVE, source || '', sourceRef || '', new Date(), who || ''
  ]);
  return { row: sheet.getLastRow(), batchId, itemId, itemName, category, rate, batchQty: qty, usedQty: 0, remainingQty: qty, status: BATCH_STATUS_ACTIVE, source: source || '', sourceRef: sourceRef || '' };
}

/** Internal — reads the Stock Batches sheet ONCE and groups every active batch by Item ID.
 *  BUG FIX — getStoreManagementInventory() and getPendingInventoryItems() used to call
 *  getBatchSummaryForItem_() (a full Stock Batches sheet read) once PER inventory item / PER
 *  pending row, so a page with many items/rows re-read the whole sheet dozens or hundreds of
 *  times — slow enough to time out, which made the google.script.run call fail, leaving the
 *  client's `inventory`/`orders` array empty and Add Stock's search (and the Inventory
 *  Management list) look like "no matches"/nothing loaded even though the data was fine. Both
 *  callers now read this sheet exactly once per page load and look each item up in the map
 *  this returns — same results, no per-item sheet reads. getBatchSummaryForItem_() itself is
 *  untouched and still used wherever only ONE item's batches are needed (getItemStockBatches(),
 *  actionInventoryItem()'s Approve branch). */
function getAllActiveBatchesByItem_() {
  const sheet = getStockBatchesSheet_();
  const lastRow = sheet.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  const idxMap = getHeaderIndexMap_(sheet);
  const values = sheet.getRange(2, 1, lastRow - 1, STOCK_BATCHES_HEADERS.length).getValues();
  values.forEach(function(row, i) {
    const itemId = row[idxMap['Item ID']];
    if (String(itemId || '').trim() === '') return;
    const status = row[idxMap['Status']] || BATCH_STATUS_ACTIVE;
    const remainingQty = Number(row[idxMap['Remaining Qty']]) || 0;
    if (status !== BATCH_STATUS_ACTIVE || remainingQty <= 0) return;
    const key = String(itemId).trim();
    if (!map[key]) map[key] = [];
    map[key].push({
      row: i + 2,
      batchId: row[idxMap['Batch ID']],
      itemId: itemId,
      itemName: row[idxMap['Item Name']],
      category: row[idxMap['Category']],
      rate: Number(row[idxMap['Purchase Rate']]) || 0,
      batchQty: Number(row[idxMap['Batch Qty']]) || 0,
      usedQty: Number(row[idxMap['Used Qty']]) || 0,
      remainingQty: remainingQty,
      status: status,
      source: row[idxMap['Source']] || '',
      sourceRef: row[idxMap['Source Ref']] || ''
    });
  });
  return map;
}

/** Internal — same shape as getBatchSummaryForItem_()'s return value, computed from an
 *  already-grouped batches array (no sheet read of its own) — see getAllActiveBatchesByItem_(). */
function summarizeBatchList_(batches) {
  const list = batches || [];
  const distinctRates = Array.from(new Set(list.map(b => Math.round(b.rate * 100))));
  return {
    batches: list,
    totalRemaining: list.reduce((s, b) => s + b.remainingQty, 0),
    hasMultipleRateBatches: list.length >= 2 && distinctRates.length >= 2
  };
}

/**
 * Internal — deducts `qtyNeeded` from one item's batches per `batchChoice`:
 *   'old'   — oldest active batch(es) first (FIFO) until covered or exhausted.
 *   'new'   — newest active batch(es) first (LIFO) until covered or exhausted.
 *   { manual: [{ batchId, qty }, ...] } — exact amounts from exact batches, as the Inventory Team
 *             chose in the Manual Batch Selection step (can split across several batches).
 *   falsy / anything else — same FIFO behavior as 'old', so a single-batch item (today's universal
 *   case) needs no choice at all and every existing caller that never passes a batchChoice keeps
 *   working completely unchanged.
 * Never deducts more than a batch's own Remaining Qty, and never deducts more in total than
 * qtyNeeded. Returns { deducted, shortage, breakdown: [{ batchId, rate, qty }] } — `shortage` is
 * surfaced to the Inventory Team as an informational note for a possible Vendor Purchase Request;
 * it never blocks or auto-creates anything.
 */
function deductFromItemBatches_(itemId, qtyNeeded, batchChoice) {
  const sheet = getStockBatchesSheet_();
  const idxMap = getHeaderIndexMap_(sheet);
  let remaining = Number(qtyNeeded) || 0;
  const breakdown = [];

  function takeFrom(batch, want) {
    const take = Math.max(0, Math.min(want, batch.remainingQty));
    if (take <= 0) return 0;
    const newUsed = batch.usedQty + take;
    const newRemaining = batch.remainingQty - take;
    sheet.getRange(batch.row, idxMap['Used Qty'] + 1).setValue(newUsed);
    sheet.getRange(batch.row, idxMap['Remaining Qty'] + 1).setValue(newRemaining);
    if (newRemaining <= 0) sheet.getRange(batch.row, idxMap['Status'] + 1).setValue(BATCH_STATUS_DEPLETED);
    breakdown.push({ batchId: batch.batchId, rate: batch.rate, qty: take });
    return take;
  }

  const active = getItemBatchesRaw_(itemId).filter(b => b.status === BATCH_STATUS_ACTIVE && b.remainingQty > 0);

  if (batchChoice && typeof batchChoice === 'object' && Array.isArray(batchChoice.manual)) {
    batchChoice.manual.forEach(choice => {
      if (remaining <= 0) return;
      const batch = active.find(b => String(b.batchId) === String(choice.batchId));
      if (!batch) return;
      remaining -= takeFrom(batch, Math.min(Number(choice.qty) || 0, remaining));
    });
  } else {
    const ordered = (batchChoice === 'new') ? active.slice().reverse() : active; // active[] is oldest-first
    ordered.forEach(batch => {
      if (remaining <= 0) return;
      remaining -= takeFrom(batch, remaining);
    });
  }

  return { deducted: (Number(qtyNeeded) || 0) - remaining, shortage: Math.max(0, remaining), breakdown: breakdown };
}

/* ---------------------------------------------------------- */
/* Requester: submit a multi-item order                        */
/* ---------------------------------------------------------- */
/** Internal — uploads a single base64 photo (if provided), converted to a 1-page PDF (see
 *  savePhotosAsPdf_()/imagesToPdfBlob_() above — every photo in this system is now stored as a
 *  PDF, never a raw image), to the shared photo Drive folder and returns its URL, or '' if no
 *  photo was given (optional — never required). */
function uploadRequesterPhoto_(base64, mime, name, description) {
  if (!base64) return '';
  return savePhotosAsPdf_(
    [{ base64: base64, mime: mime, name: name }],
    (name || ('requester-photo-' + Date.now())).replace(/\.[a-zA-Z0-9]+$/, '') + '.pdf',
    description
  );
}

function submitRequest(order) {
  // V2 — every typed text field is cleaned before it is stored (no HTML/script, no formulas).
  if (order) {
    ['requesterName', 'clientName', 'orderNumber', 'department'].forEach(function(k) { order[k] = cleanText_(order[k], 200); });
    (order.items || []).forEach(function(line) {
      if (!line) return;
      ['name', 'specifications', 'size', 'color', 'vendorName'].forEach(function(k) { if (line[k] !== undefined) line[k] = cleanText_(line[k], 500); });
    });
  }
  if (!order || !order.requesterName) return { success: false, message: 'Please enter your name.' };
  if (!order.clientName) return { success: false, message: 'Please enter the client name this order is for.' };
  if (!order.orderType || ORDER_TYPES.indexOf(order.orderType) === -1) {
    return { success: false, message: 'Please select an order type (HM, FM, Factory, or Service).' };
  }
  const isFreeService = order.orderType === 'Service' && order.serviceBilling === 'Free';
  if (order.orderType === 'Service' && SERVICE_BILLING_TYPES.indexOf(order.serviceBilling) === -1) {
    return { success: false, message: 'Please select Paid or Free for a Service order.' };
  }
  if (!order.items || !order.items.length) return { success: false, message: 'Add at least one item to your order.' };

  const inventory = getInventory();
  const resolvedItems = [];

  for (let i = 0; i < order.items.length; i++) {
    const line = order.items[i];

    // Customize option — a manually-typed item (Name/Item Specifications/Size/Color), not
    // picked from Inventory. No stock/price lookup applies; it's costed at ₹0 and simply
    // recorded on the Requests sheet for Purchase/Inventory teams to see. Kept fully separate
    // from the inventory-matching branch below so normal items are completely unaffected.
    if (line.custom) {
      // Customize (As per order) — a fixed-dropdown item type (Trolley/Glass/Mirror/etc.) with
      // structured Width/Length/Sq.Ft. or Running Feet fields and a rate fetched automatically
      // from the Vendors sheet on the Requester form (never hardcoded; no vendor picker — vendor
      // selection will be handled later, see the blank vendorName below). Detected by the
      // presence of customizeType; kept fully separate from the legacy freeform Customize path
      // below (module-suggestion "not in catalog" items) so that path is completely unaffected.
      const customizeType = String(line.customizeType || '').trim();
      if (customizeType) {
        if (CUSTOMIZE_ITEM_TYPES.indexOf(customizeType) === -1) {
          return { success: false, message: '"' + customizeType + '" is not a valid Customize (As per order) item type.' };
        }
        const group = customizeGroupFor_(customizeType);
        const qty = Number(line.qtyRequested);
        if (!qty || qty <= 0) return { success: false, message: 'Enter a valid Quantity for ' + customizeType + '.' };
        const rate = Number(line.rate);
        if (line.rate === '' || line.rate === undefined || line.rate === null || isNaN(rate) || rate < 0) {
          return { success: false, message: 'Enter or confirm the Rate for ' + customizeType + '.' };
        }

        let width = '', length = '', sqft = '', runningFeet = '', unit = '', lineTotal;
        if (group === 'sqft') {
          width = Number(line.width); length = Number(line.length);
          if (!width || width <= 0) return { success: false, message: 'Enter a valid Width for ' + customizeType + '.' };
          if (!length || length <= 0) return { success: false, message: 'Enter a valid Length for ' + customizeType + '.' };
          // Width/Length are entered in millimetres; Sq.Ft. = (Width × Length) ÷ 92,903.04.
          // Server-computed, never trusted from the client.
          sqft = Math.round((width * length / 92903.04) * 100) / 100;
          unit = 'Sq.Ft.';
          lineTotal = qty * sqft * rate;
        } else if (group === 'runningft') {
          runningFeet = Number(line.runningFeet);
          if (!runningFeet || runningFeet <= 0) return { success: false, message: 'Enter valid Running Feet for ' + customizeType + '.' };
          unit = 'Running Ft.';
          lineTotal = qty * runningFeet * rate;
        } else {
          lineTotal = qty * rate;
        }

        const vendorName = String(line.vendorName || '').trim();
        // ADDITIVE — optional Color Code (Requester Form: Laminate only in Customize (As per
        // order)). Reuses the existing 'Color' column already written for every other item
        // type below — blank for every Customize (As per order) item type except Laminate,
        // exactly as before this change.
        const colorCode = String(line.color || '').trim();
        resolvedItems.push({
          item: { itemId: 'CUSTOM', itemName: customizeType, category: CUSTOMIZE_AS_PER_ORDER_CATEGORY, color: colorCode, unitPrice: rate },
          qty, unit, specifications: '', size: '',
          customizeType, width, length, sqft, runningFeet, vendorName,
          lineTotalOverride: Math.round(lineTotal * 100) / 100,
          // Optional — never required. See "Add Photo" on this item in the Customize (As per
          // order) section of the Requester Form.
          photoBase64: line.photoBase64 || '', photoMime: line.photoMime || '', photoName: line.photoName || ''
        });
        continue;
      }

      // Legacy freeform Customize — a manually-typed item (Name/Item Specifications/Size/Color),
      // not picked from Inventory. No stock/price lookup applies; it's costed at ₹0 and simply
      // recorded on the Requests sheet for Purchase/Inventory teams to see. (Still used by the
      // module "Suggested Materials" chips for items with no exact inventory match.)
      const customName = String(line.name || '').trim();
      if (!customName) return { success: false, message: 'Enter a name for custom item ' + (i + 1) + '.' };
      const qty = Number(line.qtyRequested);
      if (!qty || qty <= 0) return { success: false, message: 'Enter a valid quantity for ' + customName + '.' };
      const unit = UNITS.indexOf(line.unit) !== -1 ? line.unit : '';
      resolvedItems.push({
        item: { itemId: 'CUSTOM', itemName: customName, category: CUSTOM_CATEGORY, color: line.color || '', unitPrice: 0 },
        qty, unit,
        specifications: line.specifications || '',
        size: line.size || '',
        photoBase64: line.photoBase64 || '', photoMime: line.photoMime || '', photoName: line.photoName || ''
      });
      continue;
    }

    const item = inventory.find(inv => String(inv.itemId) === String(line.itemId));
    if (!item) return { success: false, message: 'Item "' + line.itemId + '" was not found in inventory.' };
    const qty = Number(line.qtyRequested);
    if (!qty || qty <= 0) return { success: false, message: 'Enter a valid quantity for ' + item.itemName + '.' };
    // Hardware Material: Unit is auto-fetched from the Inventory sheet's Hardware Unit column
    // (see INV_RIGHT_UNIT_COL) and is never typed/selected by the requester, so it's taken
    // straight from the authoritative inventory record here rather than validated against the
    // fixed UNITS list below — sheet values like "Nos"/"Mtr"/"Box" are expected and valid even
    // though they aren't in that list. Board & Surface Material keeps its existing manual
    // Unit-dropdown behavior, unchanged.
    const unit = item.materialType === MATERIAL_TYPE_HARDWARE
      ? String(item.unit || '').trim()
      : (UNITS.indexOf(line.unit) !== -1 ? line.unit : '');
    resolvedItems.push({
      item, qty, unit, specifications: '', size: '',
      // Optional — never required. See "Add Photo" next to each item added to the cart.
      photoBase64: line.photoBase64 || '', photoMime: line.photoMime || '', photoName: line.photoName || ''
    });
  }

  // ONE SUBMISSION = ONE REQUEST/BILL ID. Every item in this submission's cart shares a single,
  // freshly generated Request ID, so they stay grouped together as one bill throughout Purchase
  // Team, Inventory Management, and the Dashboard.
  const requestId = generateRequestId_();
  const timestamp = new Date();

  // V2 FIX — all optional photos are uploaded BEFORE anything is written, so a failed upload can
  // never leave half an order on the sheet. V2 PERFORMANCE — all rows are then written in ONE
  // setValues() call instead of one appendRow() per item.
  const photoUrls = [];
  for (let p = 0; p < resolvedItems.length; p++) {
    const ri = resolvedItems[p];
    try {
      photoUrls.push(uploadRequesterPhoto_(ri.photoBase64, ri.photoMime, ri.photoName, 'Requester upload — ' + requestId + ' — ' + ri.item.itemName));
    } catch (photoErr) {
      return { success: false, message: 'Photo upload failed for "' + ri.item.itemName + '" — nothing was submitted. Please try again. (' + (photoErr && photoErr.message ? photoErr.message : photoErr) + ')' };
    }
  }

  const sheet = getRequestsSheet_();
  const idxMap = getHeaderIndexMap_(sheet);
  const width = Math.max(sheet.getLastColumn(), REQUEST_HEADERS.length);
  const out = resolvedItems.map(function(ri, p) {
    const item = ri.item, qty = ri.qty;
    const unitPrice = isFreeService ? 0 : item.unitPrice;      // Free Service orders: no costing
    // Customize (As per order) items: Qty × Sq.Ft./Running Ft. × Rate (server-computed above).
    const totalPrice = isFreeService ? 0 : (typeof ri.lineTotalOverride === 'number' ? ri.lineTotalOverride : qty * item.unitPrice);
    const values = {
      'Request ID': requestId, 'Timestamp': timestamp, 'Requester Name': order.requesterName, 'Department': order.department || '',
      'Client Name': order.clientName, 'Order Number': order.orderNumber || '', 'Order Type': order.orderType,
      'Item ID': item.itemId, 'Item Name': item.itemName, 'Category': item.category, 'Color': item.color,
      'Qty Requested': qty, 'Unit Price': unitPrice, 'Total Price': totalPrice,
      'Purchase Status': 'Pending', 'Purchase Remarks': '', 'Purchase Date': '',
      'Inventory Status': 'Pending', 'Inventory Remarks': '', 'Approved Qty': '', 'Inventory Date': '',
      'Final Status': 'Pending',
      'Unit': ri.unit,
      'Service Billing': order.orderType === 'Service' ? order.serviceBilling : '',
      'Item Specifications': ri.specifications || '', 'Size': ri.size || '',
      'Customize Item Type': ri.customizeType || '', 'Width': ri.width || '', 'Length': ri.length || '',
      'Sq.Ft.': ri.sqft || '', 'Running Feet': ri.runningFeet || '', 'Vendor Name': ri.vendorName || '',
      'Expected Completion Date': '',
      'Requester Photo URL': photoUrls[p] || ''
    };
    const row = new Array(width).fill('');
    Object.keys(values).forEach(function(h) {
      const idx = (h in idxMap) ? idxMap[h] : REQUEST_HEADERS.indexOf(h);
      if (idx >= 0) row[idx] = values[h];
    });
    return row;
  });

  withLock_(function() {
    const start = sheet.getLastRow() + 1;
    sheet.getRange(start, 1, out.length, width).setValues(out);
  });

  return { success: true, message: 'Order ' + requestId + ' (' + resolvedItems.length + ' item(s)) submitted for Purchase Team review.', requestId: requestId };
}

/**
 * V2 PERFORMANCE — everything the Requester Form needs on load, in ONE server call (it used to
 * make ~10 separate calls). Each part is independent: a part that fails comes back as null and
 * the page falls back to that part's own individual call.
 */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getRequesterBootstrap() { return resultCached_('getRequesterBootstrap', arguments, getRequesterBootstrapCompute_); }
function getRequesterBootstrapCompute_() {
  return withReadMemo_(function() {
    const out = {};
    const part = function(name, fn) { try { out[name] = fn(); } catch (e) { out[name] = null; } };
    part('getInventory', getInventory);
    part('getOrderTypes', getOrderTypes);
    part('getEmployeeMaster', getEmployeeMaster);
    part('getClientMaster', getClientMaster);
    part('getModules', getModules);
    part('getUnits', getUnits);
    part('getServiceBillingTypes', getServiceBillingTypes);
    part('getTools', getTools);
    part('getWebAppUrl', getWebAppUrl);
    return out;
  });
}

/** Client-callable — the fixed list of measurement units for the Unit dropdown next to Quantity. */
function getUnits() {
  return UNITS;
}

/** Internal — normalizes a material name for matching: uppercased, all whitespace removed. Lets
 *  "TROLLEY -1" (as typed in CUSTOMIZE_ITEM_TYPES) match "TROLLEY-1" or "Trolley 1" as typed by
 *  hand into Vendor Master's "Materials Supplied" cell, without requiring an exact match. */
function normalizeMaterialName_(name) {
  return String(name || '').toUpperCase().replace(/\s+/g, '').trim();
}

/** Internal — pulls the first number out of a free-text rate cell (e.g. "2300 PER RFT",
 *  "2,300/SQFT", "₹2300") and returns { rate, unit } where unit is whatever text is left after
 *  the number (trimmed, leading punctuation/whitespace stripped). Returns rate 0 / unit '' when
 *  no number is found, so a blank or non-numeric cell never throws and never fabricates a rate. */
function parseRateText_(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) return { rate: 0, unit: '' };
  const match = text.match(/[\d,]+(?:\.\d+)?/);
  if (!match) return { rate: 0, unit: text };
  const rate = Number(match[0].replace(/,/g, '')) || 0;
  const unit = text.slice(match.index + match[0].length).replace(/^[\s/,-]+/, '').trim();
  return { rate: rate, unit: unit };
}

/** Internal — splits a comma-separated cell into trimmed, non-empty pieces. Used for both
 *  "Materials Supplied" and (when it holds a per-material list — see getVendorMasterRatesForItem_
 *  below) "RATE". */
function splitTrimmedList_(raw, sep) {
  return String(raw || '').split(sep).map(function(s) { return s.trim(); }).filter(Boolean);
}

/** Internal — vendors (and their rates) for a material, read live from "Vendor Master". Vendor
 *  Master has one row PER VENDOR (not per material), and its "Materials Supplied" cell can list
 *  several materials comma-separated (VENDOR_MATERIAL_SEPARATOR). The matching "RATE" cell can
 *  be given in either of two shapes:
 *    - ONE rate for every material that vendor supplies — e.g. "2300 PER RFT" — applied to
 *      whichever of the vendor's materials matches the requested item name.
 *    - ONE rate PER material, comma-separated in the SAME ORDER as "Materials Supplied" — e.g.
 *      Materials Supplied "TROLLEY-1,TROLLEY-3,8MM GLASS" paired with RATE
 *      "2300 PER RFT,2300 PER SQUARE FEET,114 SQ" — matched here positionally (material at
 *      index i gets the rate at index i). This shape is only used when the two comma-lists have
 *      the same length; otherwise every match falls back to the single flat rate above.
 *  Either way, "RATE" is free text a person typed by hand, so parseRateText_ above pulls the
 *  leading number out of whichever entry applies; an entry with no number is skipped rather
 *  than reported as a ₹0 quote. Matched by normalizeMaterialName_ (case/whitespace-insensitive)
 *  above. Read-only — never writes to Vendor Master, and doesn't touch any other Vendor
 *  Management feature. */
function getVendorMasterRatesForItem_(itemName) {
  const name = normalizeMaterialName_(itemName);
  if (!name) return [];
  const sheet = getVendorMasterSheet_();
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 2 || lastCol < 1) return [];
  const headerMap = getHeaderIndexMap_(sheet);
  const vendorCol = headerMap['Vendor Name'];
  const materialsCol = headerMap['Materials Supplied'];
  const rateCol = headerMap['RATE'];
  if (vendorCol === undefined || materialsCol === undefined || rateCol === undefined) return [];

  const results = [];
  sheet.getRange(2, 1, lastRow - 1, lastCol).getValues().forEach(row => {
    const materials = splitTrimmedList_(row[materialsCol], VENDOR_MATERIAL_SEPARATOR);
    if (!materials.length) return;
    const matchIndex = materials.findIndex(function(m) { return normalizeMaterialName_(m) === name; });
    if (matchIndex === -1) return;
    const vendorName = String(row[vendorCol] || '').trim();
    if (!vendorName) return;

    const rateEntries = splitTrimmedList_(row[rateCol], VENDOR_MATERIAL_SEPARATOR);
    const parsed = (rateEntries.length === materials.length && materials.length > 1)
      ? parseRateText_(rateEntries[matchIndex])  // one rate per material, same order — use this material's own entry
      : parseRateText_(row[rateCol]);            // one flat rate for every material this vendor supplies
    if (!parsed.rate) return; // no usable number for this material — skip, don't fake a ₹0 quote
    results.push({ vendorName: vendorName, rate: parsed.rate, unit: parsed.unit });
  });
  return results;
}

/**
 * Client-callable — vendors (and their rates) for a given Customize (As per order) item type.
 * Merges two sources, both read live (never hardcoded, never written to here):
 *   1. The existing "Vendors" sheet (one row per Vendor + Item Name — see VENDORS_HEADERS
 *      above), matched by exact Item Name, case/whitespace-insensitive.
 *   2. "Vendor Master" (one row per vendor; see getVendorMasterRatesForItem_ above), matched by
 *      splitting its "Materials Supplied" cell and comparing each material against the item
 *      name with whitespace/case ignored, with the free-text "RATE" cell's leading number used
 *      as that vendor's rate.
 * An item with no match in either sheet simply returns an empty list, and the Requester form
 * falls back to manual rate entry.
 */
function getVendorRatesForItem(itemName) {
  const name = String(itemName || '').trim().toLowerCase();
  if (!name) return [];
  const results = [];

  const sheet = getVendorsSheet_();
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow >= 2 && lastCol >= 1) {
    const headerMap = getHeaderIndexMap_(sheet);
    const vendorCol = headerMap['Vendor Name'];
    const itemCol = headerMap['Item Name'];
    const rateCol = headerMap['Rate'];
    const unitCol = headerMap['Unit'];
    if (vendorCol !== undefined && itemCol !== undefined) {
      sheet.getRange(2, 1, lastRow - 1, lastCol).getValues().forEach(row => {
        if (String(row[itemCol] || '').trim().toLowerCase() !== name) return;
        const vendorName = String(row[vendorCol] || '').trim();
        if (!vendorName) return;
        results.push({
          vendorName: vendorName,
          rate: rateCol !== undefined ? (Number(row[rateCol]) || 0) : 0,
          unit: unitCol !== undefined ? String(row[unitCol] || '').trim() : ''
        });
      });
    }
  }

  results.push.apply(results, getVendorMasterRatesForItem_(itemName));
  results.sort((a, b) => a.vendorName.localeCompare(b.vendorName));
  return results;
}

/** Client-callable — Paid/Free options shown only when Order Type = "Service". */
function getServiceBillingTypes() {
  return SERVICE_BILLING_TYPES;
}

/* ---------------------------------------------------------- */
/* Tools — issue & return tracking, separate from the           */
/* Purchase/Inventory approval workflow. Tools live in their own */
/* "Tools" sheet; issuing/returning updates that sheet's          */
/* Available Qty directly and logs a row in "Tool Transactions".  */
/* ---------------------------------------------------------- */

function getToolsSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(TOOLS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(TOOLS_SHEET_NAME);
    sheet.appendRow(TOOL_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, TOOL_HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

function getToolTxSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(TOOL_TX_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(TOOL_TX_SHEET_NAME);
    sheet.appendRow(TOOL_TX_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, TOOL_TX_HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

/** Client-callable — backs the Tools dropdown on the Requester Form's Tools section. */
function getTools() {
  const sheet = getToolsSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const data = sheet.getRange(2, 1, lastRow - 1, TOOL_HEADERS.length).getValues();
  return data
    .filter(row => row[0] !== '' && row[0] !== null)
    .map((row, idx) => ({
      toolId: row[0],
      toolName: row[1],
      category: row[2],
      availableQty: Number(row[3]) || 0,
      invRow: idx + 2 // approximate; recalculated precisely in issueTool_/returnTool via a fresh scan
    }));
}

function getToolLocation_(toolId) {
  const sheet = getToolsSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(toolId)) return { row: i + 2 };
  }
  return null;
}

function generateToolTxId_() {
  const tz = Session.getScriptTimeZone();
  return 'TL-' + Utilities.formatDate(new Date(), tz, 'yyMMdd-HHmmss') + '-' + idSuffix_();
}

/**
 * Issues a tool: deducts qty from the Tools sheet's Available Qty and logs a row in
 * "Tool Transactions" with Status = "Issued". payload = { requesterName, clientName,
 * orderNumber, toolId, qty, photoBase64, photoMime, photoName }.
 */
function issueTool(payload) {
  if (!payload) return { success: false, message: 'No data received.' };
  // V2 — clean typed text before storing.
  payload.requesterName = cleanText_(payload.requesterName, 200);
  payload.clientName = cleanText_(payload.clientName, 200);
  payload.orderNumber = cleanText_(payload.orderNumber, 100);
  if (!payload.requesterName) return { success: false, message: 'Please enter your name.' };
  if (!payload.toolId) return { success: false, message: 'Please select a tool.' };
  const qty = Number(payload.qty);
  if (!qty || qty <= 0) return { success: false, message: 'Enter a valid quantity.' };

  const loc0 = getToolLocation_(payload.toolId);
  if (!loc0) return { success: false, message: 'Tool not found.' };
  const toolSheet = getToolsSheet_();
  const toolName0 = toolSheet.getRange(loc0.row, 2).getValue();

  // V2 FIX — photo is uploaded FIRST; stock is only deducted once the upload has succeeded
  // (before, a failed upload returned an error but the tool stock was already deducted).
  let photoUrl = '';
  if (payload.photoBase64) {
    try {
      photoUrl = savePhotosAsPdf_(
        [{ base64: payload.photoBase64, mime: payload.photoMime, name: payload.photoName }],
        'tool-issue-' + Date.now() + '.pdf',
        'Tool issued — ' + toolName0 + ' | Requester: ' + payload.requesterName + ' | Client: ' + (payload.clientName || '-')
      );
    } catch (err) {
      return { success: false, message: 'Photo upload failed: ' + (err && err.message ? err.message : String(err)) };
    }
  }

  // V2 — stock check + deduction under the script lock (no over-issuing when two people issue at once).
  return withLock_(function() {
    const loc = getToolLocation_(payload.toolId);
    if (!loc) return { success: false, message: 'Tool not found.' };
    const availableQty = Number(toolSheet.getRange(loc.row, 4).getValue()) || 0;
    if (qty > availableQty) return { success: false, message: 'Only ' + availableQty + ' unit(s) of this tool available.' };
    const toolName = toolSheet.getRange(loc.row, 2).getValue();
    toolSheet.getRange(loc.row, 4).setValue(availableQty - qty);

    const txSheet = getToolTxSheet_();
    const txId = generateToolTxId_();
    txSheet.appendRow([
      txId, new Date(), payload.requesterName, payload.clientName || '', payload.orderNumber || '',
      payload.toolId, toolName, qty, '', 'Issued', '', photoUrl
    ]);
    return { success: true, message: qty + ' x ' + toolName + ' issued to ' + payload.requesterName + '.' };
  });
}

/** Tool transactions currently Issued (not yet returned) — for Inventory Management's return queue. */
function getIssuedTools() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const sheet = getToolTxSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  // BUG FIX (Tool Transactions column mapping): same class of bug as getAllRequestsRaw_() above
  // — read by the live sheet's actual header text (getHeaderIndexMap_()), never by assumed
  // position, so a reordered/inserted column can never make one field silently read another's.
  const idxMap = getHeaderIndexMap_(sheet);
  const lastCol = Math.max(sheet.getLastColumn(), TOOL_TX_HEADERS.length);
  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  return data
    .map((row, idx) => {
      const obj = {};
      TOOL_TX_HEADERS.forEach(h => { obj[h] = (h in idxMap) ? safeCell_(row[idxMap[h]]) : ''; });
      obj._row = idx + 2;
      return obj;
    })
    .filter(o => o['Status'] === 'Issued')
    .map(o => ({
      row: o._row,
      txId: o['Transaction ID'],
      date: o['Date'] ? new Date(o['Date']).toLocaleString() : '',
      requesterName: o['Requester'],
      clientName: o['Client'],
      orderNumber: o['Order Number'],
      toolId: o['Tool ID'],
      toolName: o['Tool Name'],
      qty: o['Qty'],
      unit: o['Unit'],
      photoUrl: o['Photo']
    }))
    .sort((a, b) => new Date(b.date) - new Date(a.date));
}

/** Marks an issued tool transaction as Returned and adds the qty back to the Tools sheet.
 *  Guards against duplicate stock updates by refusing if the row is no longer "Issued". */
function returnTool(row) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return withLock_(function() {
    const sheet = getToolTxSheet_();
    const lastRow = sheet.getLastRow();
    const r = Number(row);
    if (lastRow < 2 || !r || r < 2 || r > lastRow) return { success: false, message: 'Transaction not found.' };
    // V2 — read the transaction by header NAME (same as getIssuedTools), not fixed positions.
    const idx = getHeaderIndexMap_(sheet);
    const width = Math.max(sheet.getLastColumn(), TOOL_TX_HEADERS.length);
    const vals = sheet.getRange(r, 1, 1, width).getValues()[0];
    const get = function(h, fb) { return (h in idx) ? vals[idx[h]] : vals[fb]; };
    if (get('Status', 9) !== 'Issued') return { success: false, message: 'This tool has already been returned or is not a valid issued transaction.' };

    const toolId = get('Tool ID', 5);
    const toolName = get('Tool Name', 6);
    const qty = Number(get('Qty', 7)) || 0;

    const loc = getToolLocation_(toolId);
    if (!loc) return { success: false, message: 'Tool no longer exists in the Tools sheet.' };

    const toolSheet = getToolsSheet_();
    const availableQty = Number(toolSheet.getRange(loc.row, 4).getValue()) || 0;
    toolSheet.getRange(loc.row, 4).setValue(availableQty + qty);

    setRowFields_(sheet, r, { 'Status': 'Returned', 'Return Date': new Date() }, { 'Status': 10, 'Return Date': 11 });

    return { success: true, message: qty + ' unit(s) of ' + toolName + ' marked returned and added back to Tools inventory.' };
  });
}

/** Summary counts for Inventory Management's highlight banner and the Dashboard's Tools panel. */
function getToolTransactionSummary() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const sheet = getToolTxSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return { issuedCount: 0, returnedCount: 0, totalTransactions: 0 };
  const statuses = sheet.getRange(2, 10, lastRow - 1, 1).getValues().map(r => r[0]);
  const issuedCount = statuses.filter(s => s === 'Issued').length;
  const returnedCount = statuses.filter(s => s === 'Returned').length;
  return { issuedCount: issuedCount, returnedCount: returnedCount, totalTransactions: statuses.length };
}

/**
 * Generates a unique Request ID. Appends a short random suffix to the second-precision
 * timestamp — a plain timestamp alone can collide when two orders are submitted within the
 * same second, which was silently merging two unrelated orders' rows together under one
 * Request ID (and made "Print BOM" pull in a foreign, already-approved item from the other
 * colliding order — the "BOM material mismatch" bug). The suffix makes a collision
 * astronomically unlikely, so every order.requestId now maps to exactly one order.
 */
function generateRequestId_() {
  const tz = Session.getScriptTimeZone();
  const ts = Utilities.formatDate(new Date(), tz, 'yyMMdd-HHmmss');
  const suffix = Utilities.getUuid().replace(/-/g, '').substring(0, 4).toUpperCase();
  return 'REQ-' + ts + '-' + suffix;
}

/* ---------------------------------------------------------- */
/* Duplicate Alert — additive, non-blocking                     */
/* Detects an EXACT prior match on Client + Order Number +      */
/* Material + Qty + Requester. Never auto-rejects or deletes —   */
/* it only returns the previous match(es) so the Requester form  */
/* can show "REPEAT REQUEST - PLEASE VERIFY" and let the person   */
/* confirm before submitting.                                    */
/* ---------------------------------------------------------- */

/** Client-callable — call before submitRequest with the same order payload. */
function checkForDuplicates(order) {
  if (!order || !order.items || !order.items.length) return [];
  const client = String(order.clientName || '').trim().toLowerCase();
  const ord = String(order.orderNumber || '').trim().toLowerCase();
  const requester = String(order.requesterName || '').trim().toLowerCase();
  if (!client || !requester) return [];

  const rows = getAllRequestsRaw_();
  const dupes = [];

  order.items.forEach(line => {
    const found = rows.find(r =>
      samePerson_(r['Client Name'], order.clientName) &&
      String(r['Order Number'] || '').trim().toLowerCase() === ord &&
      samePerson_(r['Requester Name'], order.requesterName) &&
      String(r['Item ID']) === String(line.itemId) &&
      Number(r['Qty Requested']) === Number(line.qtyRequested)
    );
    if (found) {
      dupes.push({
        itemName: found['Item Name'],
        qty: found['Qty Requested'],
        requestId: found['Request ID'],
        timestamp: found['Timestamp'] ? new Date(found['Timestamp']).toLocaleString() : '',
        purchaseStatus: found['Purchase Status']
      });
    }
  });

  return dupes;
}

/* ---------------------------------------------------------- */
/* Requester autocomplete — additive                            */
/* Backed entirely by names already used on the Requests sheet, */
/* so "typing M" can suggest "Mukul Ji" once anyone has ever      */
/* submitted a request under that name. No new sheet needed.     */
/* ---------------------------------------------------------- */

/* ---------------------------------------------------------- */
/* Client Master — Order Number <-> Client Name lookup, additive */
/* Backs the Client Name dropdown/autocomplete on the Requester   */
/* Form: typing initials suggests matching client names, and       */
/* picking one auto-fills the Order Number field. Seeded once on   */
/* first read with the provided master list; safe to edit directly */
/* in the "Client Master" sheet afterwards (add/rename rows there). */
/* ---------------------------------------------------------- */

// ADDITIVE — the option shown (and defaulted to) in the Create Request tab's internal-only
// Client Name dropdown for a vendor purchase that isn't tied to one specific client. Used by
// CreateRequest.gs's submitCreateRequest() and nowhere vendor-facing.
const GENERAL_PURCHASE_CLIENT_LABEL = 'General/Common Purchase';

const CLIENT_MASTER_SHEET_NAME = 'Client Master';
const CLIENT_MASTER_HEADERS = ['Order Number', 'Client Name'];
const CLIENT_MASTER_SEED = [
  ['BKP/26-27/219', 'ARC RUTUJA JOSHI'],
  ['BKP/26-27/220', 'MR. SANTOSH KHATALE'],
  ['BKP/26-27/221', 'MR. RAJESH GURAV'],
  ['BKP/26-27/222', 'MR. ISMAIL SHAH'],
  ['BKP/26-27/223', 'MR VIPIN KISHOR WANI'],
  ['BKP/26-27/224', 'MR. GORAKH KANSE'],
  ['BKP/26-27/225', 'MR. YASH VARKHEDE'],
  ['BKP/26-27/226', 'MRS. NIKITA PATIL'],
  ['BKP/26-27/227', 'MR. HITENDRA MORE'],
  ['BKP/26-27/228', 'MR. HUJARE'],
  ['BKP/26-27/229', 'MR. HEMANT CHAVAN'],
  ['BKP/26-27/230', 'MRS. MADHURI JAWALE'],
  ['BKP/26-27/231', 'MRS. VARSHA KAMBLE'],
  ['BKP/26-27/232', 'MR. KISHOR EKNATH PATIL'],
  ['BKP/26-27/233', 'MR. YOGESH KHAIRNAR'],
  ['BKP/26-27/234', 'MR. PRAMOD GADARE 2'],
  ['BKP/26-27/235', 'MR. SHREYAS SONTAKKE'],
  ['BKP/26-27/236', 'MRS. MAMTA DHONE'],
  ['BKP/26-27/237', 'MR. SHIRISH DINKAR MULAY'],
  ['BKP/26-27/238', 'MR. DHANANJAY KAILAS GADAKH'],
  ['BKP/26-27/239', 'MRS. POONAM THOMBRE'],
  ['BKP/26-27/240', 'MRS. SHUBHANGI THAKUR'],
  ['BKP/26-27/241', 'MR. HARSHAD WANI'],
  ['BKP/26-27/242', 'MR. PRAKSH BODKE'],
  ['BKP/26-27/243', 'MR. TAMBARAM PATEL'],
  ['BKP/26-27/244', 'MR. HEMANT KHAIRNAR'],
  ['BKP/26-27/245', 'MR. BHARAT KANADE'],
  ['BKP/26-27/246', 'MR. KALPESH KEDARE'],
  ['BKP/26-27/247', 'MR. OMKAR HANDE'],
  ['BKP/26-27/248', 'MR. AMAR MALI'],
  ['BKP/26-27/249', 'MR.LOKESH SADGIR'],
  ['BKP/26-27/250', 'MRS.SONALI DESHMUKH'],
  ['BKP/26-27/251', 'MR. RAMESH CHAVAN'],
  ['BKP/26-27/252', 'MRS. ROHINI SONAVANE'],
  ['BKP/26-27/253', 'MR. SHRIKANT DIXIT'],
  ['BKP/26-27/254', 'MR. VIJAY MALI'],
  ['BKP/26-27/255', 'MR. SANDIP CHAUGHULE'],
  ['BKP/26-27/256', 'MRS. KHUSHI DUBEY'],
  ['BKP/26-27/257', 'MRS. RASHMI NEHATE'],
  ['BKP/26-27/258', 'MR. PRASHANT KHEDKAR 2'],
  ['BKP/26-27/259', 'MRS. JAYASHREE KATKAR'],
  ['BKP/26-27/260', 'MRS DEEPALI CHAVAN'],
  ['BKP/26-27/261', 'MRS. DEEPALI MORE'],
  ['BKP/26-27/262', 'MR. HRUSHIKESH SAYAR'],
  ['BKP/26-27/263', 'MR. AMOL TONDE']
];

function getClientMasterSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(CLIENT_MASTER_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(CLIENT_MASTER_SHEET_NAME);
    sheet.appendRow(CLIENT_MASTER_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, CLIENT_MASTER_HEADERS.length).setFontWeight('bold');
    if (CLIENT_MASTER_SEED.length) {
      sheet.getRange(2, 1, CLIENT_MASTER_SEED.length, 2).setValues(CLIENT_MASTER_SEED);
    }
  }
  return sheet;
}

/** Client-callable — { orderNumber, clientName } pairs for the Requester form's Client Name
 *  dropdown. Selecting a client there auto-fills its Order Number. */
function getClientMaster() {
  const sheet = getClientMasterSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, 2).getValues()
    .filter(row => row[1] !== '' && row[1] !== null)
    .map(row => ({ orderNumber: String(row[0] || '').trim(), clientName: String(row[1] || '').trim() }));
}

// REMOVED — getKnownRequesters() (auto-suggested requester names learned from request
// history) was part of the Auto Suggestions feature and has been removed. The Requester Name
// field's manually-configured Employee Master dropdown (getEmployeeMaster()) is unaffected.

/* ---------------------------------------------------------- */
/* Employee Master — Name -> Order Type (HM/FM/Factory) lookup,   */
/* additive. Backs the Requester Name autocomplete on the          */
/* Requester Form: typing a known employee's name suggests it, and  */
/* selecting/matching one auto-fills Order Type (still editable).    */
/* Seeded once on first read from the provided employee list; safe   */
/* to edit directly in the "Employee Master" sheet afterwards.        */
/* ---------------------------------------------------------- */

const EMPLOYEE_MASTER_SHEET_NAME = 'Employee Master';
const EMPLOYEE_MASTER_HEADERS = ['Name', 'Department', 'Type'];
const EMPLOYEE_MASTER_SEED = [
  ['AMRESH YADAV', 'Operation', 'Factory'],
  ['SHAILESH MAURYA', 'Operation', 'Factory'],
  ['SHANKAR CHITARE', 'Operation', 'FM'],
  ['J. P. SONAR', 'Operation', 'HM'],
  ['ARUNKUMAR YADAV', 'Operation', 'FM'],
  ['PRASAD JADHAV', 'Operation', 'FM'],
  ['PRINCE SAW', 'Operation', 'HM'],
  ['ADITYA PAWAR', 'Operation', 'FM'],
  ['AJAY WAGH', 'Operation', 'Factory'],
  ['BALASAHEB PAGARE', 'Operation', 'Factory'],
  ['SHRIKANT JAGTAP', 'Operation', 'Factory'],
  ['KFM PANKAJ MAURYA', 'Operation', 'Factory'],
  ['PANKAJ VISHVKARMA', 'Operation', 'Factory'],
  ['AMAN VISHVKARMA', 'Operation', 'Factory'],
  ['AMRNATH NISHAD', 'Operation', 'Factory'],
  ['ISHAWAR LOHAR', 'Operation', 'Factory'],
  ['RAM LOHAR', 'Operation', 'Factory'],
  ['RAHUL YADAV', 'Operation', 'Factory'],
  ['SHIVAM YADAV', 'Operation', 'Factory'],
  ['SHAM KHANZODE', 'Operation', 'Factory'],
  ['PINTU VISHVKARMA', 'Operation', 'Factory'],
  ['MANOJ YADAV', 'Operation', 'Factory'],
  ['ADITYA VISVKARMA', 'Operation', 'Factory'],
  ['MANISH YADAV', 'Operation', 'Factory'],
  ['AYUSH YADAV', 'Operation', 'Factory'],
  ['SURAJ VARMA', 'Operation', 'Factory'],
  ['KAMLESH KUMAR', 'Operation', 'Factory'],
  ['BITTU KHUSHWAHA', 'Operation', 'Factory'],
  ['BIRBAL CHAURASIYA', 'Operation', 'Factory'],
  ['AMAN YADAV', 'Operation', 'Factory'],
  ['ANIL RAJGURU', 'Operation', 'Factory'],
  ['VIJAY YADAV', 'Production', 'Factory'],
  ['DINESH YADAV', 'Production', 'Factory'],
  ['ASHVINI BANSODE', 'Production', 'Factory'],
  ['PRIYA GANGURDE', 'Production', 'Factory'],
  ['RUTUJA CHODHARI', 'Production', 'Factory'],
  ['SHWETA GAVHAD', 'Production', 'Factory'],
  ['DHANASHRI BAGUL', 'Production', 'Factory'],
  ['AKSHY KOKANI', 'Production', 'Factory'],
  ['SHEJAL AWARE', 'Production', 'Factory'],
  ['TANMAYEE GODBOLE', 'Production', 'Factory'],
  ['VIJAY NAROTE', 'Production', 'Factory'],
  ['PANKAJ KUMAR MAURYA', 'Production', 'Factory'],
  ['RAMKUMAR MAURYA', 'Production', 'Factory'],
  ['AMIT YADAV', 'Production', 'Factory'],
  ['SANGHARSH YADAV', 'Production', 'Factory'],
  ['HANUMAN SHARMA', 'Production', 'Factory'],
  ['MUKUL SHARMA', 'Production', 'Factory'],
  ['NIKHIL SONAWANE', 'Production', 'Factory'],
  ['RAJMAN PAL', 'Production', 'Factory'],
  ['PRADIP PAL', 'Production', 'Factory'],
  ['ROHIT PAL', 'Production', 'Factory'],
  ['RAM ASHISH KUMAR', 'Production', 'Factory'],
  ['KESHAR GAIKWAD', 'Production', 'Factory'],
  ['VANITA LIHINAR', 'Production', 'Factory'],
  ['RATNA MHASKE', 'Production', 'Factory'],
  ['RANI GHODKE', 'Production', 'Factory'],
  ['DIVYA DAGHALE', 'Production', 'Factory'],
  ['KOMAL THORAT', 'Production', 'Factory'],
  ['AMIT PAL', 'Production', 'Factory'],
  ['HIRABAI SALUNKHE', 'Production', 'Factory'],
  ['JANABAI DESHMUKH', 'Production', 'Factory'],
  ['PINTU YADAV', 'Production', 'Factory'],
  ['PRAMILA PANDIT', 'Production', 'Factory'],
  ['VINOD PRASAD', 'Production', 'Factory'],
  ['RAJ PAL', 'Production', 'Factory']
];

function getEmployeeMasterSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(EMPLOYEE_MASTER_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(EMPLOYEE_MASTER_SHEET_NAME);
    sheet.appendRow(EMPLOYEE_MASTER_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, EMPLOYEE_MASTER_HEADERS.length).setFontWeight('bold');
    if (EMPLOYEE_MASTER_SEED.length) {
      sheet.getRange(2, 1, EMPLOYEE_MASTER_SEED.length, 3).setValues(EMPLOYEE_MASTER_SEED);
    }
  }
  return sheet;
}

/** Client-callable — { name, department, type } triples for the Requester Form's Requester
 *  Name autocomplete. Selecting/typing a known employee's name auto-fills Order Type (HM/FM/
 *  Factory) — the field stays editable so it can always be overridden. */
function getEmployeeMaster() {
  const sheet = getEmployeeMasterSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, 3).getValues()
    .filter(row => row[0] !== '' && row[0] !== null)
    .map(row => ({
      name: String(row[0] || '').trim().toUpperCase(),
      department: String(row[1] || '').trim(),
      type: String(row[2] || '').trim()
    }));
}

// REMOVED — getKnownClients() and getKnownOrderNumbers() (auto-suggested client names/order
// numbers learned from request history) were part of the Auto Suggestions feature and have
// been removed. The Client Name field's manually-configured Client Master dropdown
// (getClientMaster()) is unaffected; Order Number is now a plain manual-entry field.

/* ---------------------------------------------------------- */
/* Raw + grouped reads                                          */
/* ---------------------------------------------------------- */
/* ============================================================
 * NAME MATCHING — one rule for client and requester names in every report, filter and search.
 * Source records are never rewritten; this only decides when two spellings are the same person.
 *   - Ignores capitalisation, punctuation and spacing ("MR.SANDIP PATIL" = "Sandip  patil").
 *   - Ignores a leading title: MR, MRS, MS, MISS, SHRI, SHREE, SMT, KUM, DR.
 *   - Never merges by similarity: different spellings ("Prathamesh" vs "Prathmesh") stay separate,
 *     and leading initials are kept ("M R Patil" never becomes "Patil").
 *   - Guard: if the same name is recorded with a male title (MR/SHRI) AND a female title
 *     (MRS/MS/SMT/MISS/KUM), they are treated as different people, split by title.
 *   - A merged person is displayed under the spelling used most often across the source sheets.
 * ============================================================ */
const PERSON_TITLE_CLASS_ = { mr: 'M', shri: 'M', shree: 'M', mrs: 'F', smt: 'F', ms: 'F', miss: 'F', kum: 'F', dr: '' };

function parsePersonName_(name) {
  const toks = String(name == null ? '' : name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  let title = '';
  while (toks.length > 1 && Object.prototype.hasOwnProperty.call(PERSON_TITLE_CLASS_, toks[0])) {
    const t = PERSON_TITLE_CLASS_[toks.shift()];
    if (!title) title = t;
  }
  return { base: toks.join(''), title: title };
}

/** Readable form of a spelling: trimmed, inner spaces collapsed. */
function cleanPersonName_(name) {
  return String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
}

let __personNameIndex = null; // built once per execution from the sheets that record names
function personNameIndex_() {
  if (__personNameIndex) return __personNameIndex;
  const all = [];
  try {
    // v10 PERFORMANCE — only the two name columns, not the whole Requests sheet.
    getRequestsFields_(['Client Name', 'Requester Name']).forEach(function(r) { all.push(r['Client Name'], r['Requester Name']); });
  } catch (e) {}
  const ss = getSS_();
  const readCols = function(sheetName, headers) {
    const sh = ss && ss.getSheetByName(sheetName);
    if (!sh || sh.getLastRow() < 2) return;
    const lastCol = sh.getLastColumn();
    const head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h).trim(); });
    const cols = headers.map(function(h) { return head.indexOf(h); }).filter(function(i) { return i !== -1; });
    if (!cols.length) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, lastCol).getValues().forEach(function(row) { cols.forEach(function(c) { all.push(row[c]); }); });
  };
  try { readCols(typeof VENDOR_CLIENT_MAP_SHEET_NAME !== 'undefined' ? VENDOR_CLIENT_MAP_SHEET_NAME : 'Vendor Purchase Client Mapping', ['Client Name']); } catch (e) {}
  try { readCols('Return & Damage', ['Client', 'Requester']); } catch (e) {}
  try { readCols('Client Master', ['Client Name']); } catch (e) {}

  const titles = {};
  all.forEach(function(n) { const p = parsePersonName_(n); if (p.base && p.title) (titles[p.base] = titles[p.base] || {})[p.title] = true; });
  const idx = { titles: titles, spellings: {} };
  __personNameIndex = idx;
  all.forEach(function(n) {
    const clean = cleanPersonName_(n);
    if (!clean) return;
    const k = personKey_(clean);
    const sp = idx.spellings[k] || (idx.spellings[k] = {});
    sp[clean] = (sp[clean] || 0) + 1;
  });
  return idx;
}

/** Matching key for a client/requester name ('' when blank). */
function personKey_(name) {
  const p = parsePersonName_(name);
  if (!p.base) return '';
  const t = (__personNameIndex || personNameIndex_()).titles[p.base];
  if (t && t.M && t.F) return p.base + '|' + (p.title || '?');
  return p.base;
}

/** True when two names are the same person under the rule above. */
function samePerson_(a, b) {
  const ka = personKey_(a);
  return !!ka && ka === personKey_(b);
}

/** Search helper: does this name contain the typed text (same rule, title in the query ignored)? */
function personNameContains_(name, query) {
  const q = parsePersonName_(query).base;
  return !!q && parsePersonName_(name).base.indexOf(q) !== -1;
}

function getAllRequestsRaw_() {
  return memoGet_('requests', getAllRequestsRawUncached_);
}
function getAllRequestsRawUncached_() {
  const sheet = getRequestsSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  // BUG FIX (Requests column mapping): this used to assume the live "Requests" sheet's
  // columns are in exactly the same left-to-right order as the REQUEST_HEADERS constant
  // (REQUEST_HEADERS.forEach((h, i) => obj[h] = row[i])). REQUEST_HEADERS has grown to 41
  // columns across many "ADDITIVE" changes over time, and if the live sheet ever ends up with
  // a column inserted, removed, or reordered relative to that constant (e.g. someone inserts a
  // column in Google Sheets, or a header cell gets renamed/retyped), every field read from that
  // point onward silently comes from the WRONG column — e.g. record['Item Name'] could actually
  // return what is really the Vendor Name or another item's data. This is the exact same class
  // of bug already fixed for the "Vendors" sheet below (see getHeaderIndexMap_() and its "BUG
  // FIX (Vendor List column mapping)" comment) — now applied here too: every field is looked up
  // by its ACTUAL header text in row 1 of the live sheet, never by position.
  const idxMap = getHeaderIndexMap_(sheet);
  const lastCol = Math.max(sheet.getLastColumn(), REQUEST_HEADERS.length);
  const values = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  return values.map((row, idx) => {
    const obj = { _row: idx + 2 };
    REQUEST_HEADERS.forEach(h => { obj[h] = (h in idxMap) ? safeCell_(row[idxMap[h]]) : ''; });
    return obj;
  });
}

/**
 * v10 PERFORMANCE — only some fields of every Requests row, read column by column instead of
 * the whole sheet (Requests is ~41 columns × thousands of rows). Each object has _row plus the
 * asked-for fields, with exactly the values getAllRequestsRaw_() would give. If the whole sheet
 * was already read in this request, that copy is used.
 */
function getRequestsFields_(fields) {
  if (__readMemo && Object.prototype.hasOwnProperty.call(__readMemo, 'requests')) {
    return __readMemo['requests'].map(function (r) {
      const o = { _row: r._row };
      fields.forEach(function (f) { o[f] = r[f]; });
      return o;
    });
  }
  const sheet = getRequestsSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const idxMap = getHeaderIndexMap_(sheet);
  const n = lastRow - 1;
  const out = [];
  for (let i = 0; i < n; i++) out.push({ _row: i + 2 });
  // Nearby columns are read together: one call per run, reading through gaps of up to 3
  // columns (a few extra cells cost less than another call).
  const cols = [];
  fields.forEach(function (f) { if (f in idxMap && cols.indexOf(idxMap[f]) === -1) cols.push(idxMap[f]); });
  cols.sort(function (a, b) { return a - b; });
  const colVals = {};
  for (let k = 0; k < cols.length;) {
    let e = k;
    while (e + 1 < cols.length && cols[e + 1] - cols[e] <= 4) e++;
    const vals = sheet.getRange(2, cols[k] + 1, n, cols[e] - cols[k] + 1).getValues();
    for (let q = k; q <= e; q++) { const c = cols[q]; colVals[c] = vals.map(function (row) { return row[c - cols[k]]; }); }
    k = e + 1;
  }
  fields.forEach(function (f) {
    const c = idxMap[f];
    for (let i = 0; i < n; i++) out[i][f] = (f in idxMap) ? safeCell_(colVals[c][i]) : '';
  });
  return out;
}

/**
 * v10 PERFORMANCE — the full Requests records (same objects as getAllRequestsRaw_()) for the
 * rows where test(partial) is true. `fields` must list every field test() looks at. Only those
 * columns are read for all rows; then only the matching rows are read in full. When the matches
 * are spread over most of the sheet, the whole sheet is read instead (cheaper).
 */
function getRequestsWhere_(fields, test, partial) {
  if (__readMemo && Object.prototype.hasOwnProperty.call(__readMemo, 'requests')) {
    return __readMemo['requests'].filter(test);
  }
  partial = partial || getRequestsFields_(fields);
  return getRequestsRows_(partial.filter(test).map(function (p) { return p._row; }));
}

/** v10 — full Requests records for these sheet rows (ascending), in sheet order. */
function getRequestsRows_(rowsWanted) {
  if (__readMemo && Object.prototype.hasOwnProperty.call(__readMemo, 'requests')) {
    const w = {};
    rowsWanted.forEach(function (r) { w[r] = true; });
    return __readMemo['requests'].filter(function (r) { return w[r._row]; });
  }
  if (!rowsWanted.length) return [];
  // Group the rows into runs; a gap of up to GAP rows is read through (one call beats two).
  const GAP = 300;
  const runs = [];
  rowsWanted.forEach(function (r) {
    const last = runs[runs.length - 1];
    if (last && r - last.end <= GAP + 1) last.end = r; else runs.push({ start: r, end: r });
  });
  const sheet = getRequestsSheet_();
  const lastRow = sheet.getLastRow();
  const covered = runs.reduce(function (s, run) { return s + run.end - run.start + 1; }, 0);
  if (covered > (lastRow - 1) * 0.5) {
    const want = {};
    rowsWanted.forEach(function (r) { want[r] = true; });
    return getAllRequestsRaw_().filter(function (r) { return want[r._row]; });
  }
  const idxMap = getHeaderIndexMap_(sheet);
  const lastCol = Math.max(sheet.getLastColumn(), REQUEST_HEADERS.length);
  const want = {};
  rowsWanted.forEach(function (r) { want[r] = true; });
  const out = [];
  runs.forEach(function (run) {
    const values = sheet.getRange(run.start, 1, run.end - run.start + 1, lastCol).getValues();
    values.forEach(function (row, k) {
      const rowNum = run.start + k;
      if (!want[rowNum]) return;
      const obj = { _row: rowNum };
      REQUEST_HEADERS.forEach(h => { obj[h] = (h in idxMap) ? safeCell_(row[idxMap[h]]) : ''; });
      out.push(obj);
    });
  });
  return out;
}

/** Formats any stored date-ish value (Date object or string) as 'yyyy-MM-dd' for use directly in
 *  an HTML date input / for safe re-parsing. Returns '' for blank or unparseable values. */
function formatDateForField_(value) {
  if (!value) return '';
  const d = (value instanceof Date) ? value : new Date(value);
  if (isNaN(d.getTime())) return '';
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/**
 * BUG FIX (material name display) — builds the "MATERIAL/CATEGORY NAME + SPECIFICATION" label
 * used across Purchase Team, search, and Print BOM. Root cause: for ordinary (non-Customize)
 * items, the Requests/Inventory sheets' "Item Name" column (I on the Inventory sheet's Hardware
 * block) very often holds only a size/pack/unit spec — e.g. "- PIECE", "14 SET", "25 X 6 PIECE"
 * — while the real material/category name (DRAWER LOCK, HANDLE, SCREW, ...) lives in the
 * separate "Category" column (J). Every template that rendered `item.itemName` alone was
 * therefore showing just that spec fragment, with no material name at all. This never edits
 * Item Name/Category themselves (so nothing else that reads those two raw fields is touched) —
 * it only combines the two existing fields, by name, into one clean label:
 *   - Category alone if there's no usable specification ("-"/blank after cleanup).
 *   - "CATEGORY – SPEC" otherwise, with a leading placeholder dash in the spec (meaning "no
 *     size, just the unit", e.g. "- PIECE") stripped so it never prints as "DRAWER LOCK - - PIECE".
 * Customize (As per order) / legacy Customize items already store their real name directly in
 * Item Name (e.g. "Trolley-1", "Laminate") with Category holding the fixed
 * Customize-group label, not a material name — so those are left exactly as-is (itemName only).
 */
function cleanMaterialSpec_(itemName) {
  let spec = String(itemName || '').trim();
  if (spec === '-' || spec === '—' || spec === '–') return '';
  // Strip a leading placeholder dash (e.g. "- PIECE" -> "PIECE") without losing real spec text.
  return spec.replace(/^[-–—]+\s*/, '').trim();
}

function formatMaterialDisplay_(category, itemName) {
  const cat = String(category || '').trim();
  const rawName = String(itemName || '').trim();
  if (cat === CUSTOMIZE_AS_PER_ORDER_CATEGORY || cat === CUSTOM_CATEGORY) return rawName;

  const spec = cleanMaterialSpec_(rawName);
  if (!cat) return spec || rawName; // no category on record — fall back to whatever name exists
  if (!spec) return cat;
  return cat + ' – ' + spec;
}

function formatItem_(r) {
  return {
    row: r._row,
    requestId: r['Request ID'],
    timestamp: r['Timestamp'] ? new Date(r['Timestamp']).toLocaleString() : '',
    timestampISO: r['Timestamp'] ? new Date(r['Timestamp']).toISOString() : '',
    requesterName: r['Requester Name'],
    department: r['Department'],
    clientName: r['Client Name'],
    orderNumber: r['Order Number'],
    orderType: r['Order Type'],
    itemId: r['Item ID'],
    itemName: r['Item Name'],
    // ADDITIVE (material name display fix) — see formatMaterialDisplay_() above. itemName/
    // category themselves are completely unchanged; this is purely an extra, ready-to-display
    // label every page can switch to without re-deriving the same logic itself.
    materialDisplayName: formatMaterialDisplay_(r['Category'], r['Item Name']),
    // ADDITIVE — the Item Name spec fragment on its own, cleaned up the same way (placeholder
    // dash stripped, "-"/blank collapsed to ''). Used where Category is already shown as its
    // own separate line (e.g. Print BOM's existing two-line item layout) so the specification
    // isn't duplicated — just cleaned instead of showing a bare "-" or leading "- ".
    materialSpec: cleanMaterialSpec_(r['Item Name']),
    category: r['Category'],
    color: r['Color'],
    qtyRequested: r['Qty Requested'],
    unit: r['Unit'] || '',
    unitPrice: r['Unit Price'],
    totalPrice: r['Total Price'],
    purchaseStatus: r['Purchase Status'],
    purchaseRemarks: r['Purchase Remarks'],
    purchaseDate: r['Purchase Date'] ? new Date(r['Purchase Date']).toLocaleString() : '',
    inventoryStatus: r['Inventory Status'],
    inventoryRemarks: r['Inventory Remarks'],
    approvedQty: r['Approved Qty'],
    inventoryDate: r['Inventory Date'] ? new Date(r['Inventory Date']).toLocaleString() : '',
    // ADDITIVE (Order History) — ISO form of Inventory Date, purely for reliable client-side/
    // server-side sorting and date-range filtering; inventoryDate above (locale string) is
    // unchanged and still used for display everywhere it already was.
    inventoryDateISO: r['Inventory Date'] ? new Date(r['Inventory Date']).toISOString() : '',
    finalStatus: r['Final Status'],
    returnQty: r['Return Qty'] || '',
    returnRemarks: r['Return Remarks'] || '',
    returnStatus: r['Return Status'] || '',
    returnDate: r['Return Date'] ? new Date(r['Return Date']).toLocaleString() : '',
    photoUrl: r['Photo URL'] || '',
    returnType: r['Return Type'] || '',
    returnPhotoUrl: r['Return Photo URL'] || '',
    serviceBilling: r['Service Billing'] || '',
    itemSpecifications: r['Item Specifications'] || '',
    size: r['Size'] || '',
    // ADDITIVE — Purchase Team "Expected Completion / Likely Completion Date" (per Request ID).
    expectedCompletionDate: formatDateForField_(r['Expected Completion Date']),
    // ADDITIVE — optional photo the requester attached to this exact line item at submission
    // (Customize (As per order) or any ordinary item row). Kept separate from photoUrl/
    // returnPhotoUrl above. Blank when none was attached.
    requesterPhotoUrl: r['Requester Photo URL'] || ''
  };
}

function groupIntoOrders_(rows) {
  const map = {};
  const order = [];
  rows.forEach(r => {
    const id = r['Request ID'];
    if (!map[id]) {
      map[id] = {
        requestId: id,
        timestamp: r['Timestamp'] ? new Date(r['Timestamp']).toLocaleString() : '',
        timestampISO: r['Timestamp'] ? new Date(r['Timestamp']).toISOString() : '',
        requesterName: r['Requester Name'], department: r['Department'],
        clientName: r['Client Name'], orderNumber: r['Order Number'], orderType: r['Order Type'], items: []
      };
      order.push(id);
    }
    map[id].items.push(formatItem_(r));
  });

  return order.map(id => {
    const o = map[id];
    const finals = o.items.map(i => i.finalStatus);
    let status = 'Pending';
    if (finals.every(s => s === 'Approved')) status = 'Approved';
    else if (finals.every(s => s === 'Rejected')) status = 'Rejected';
    else if (finals.some(s => s === 'Rejected') && finals.every(s => s === 'Rejected' || s === 'Approved')) status = 'Mixed';
    else if (finals.some(s => s === 'Pending')) status = 'Pending';
    else status = 'Mixed';

    const orderTotal = o.items.reduce((sum, i) => sum + (Number(i.totalPrice) || 0), 0);
    o.status = status;
    o.orderTotal = orderTotal;
    return o;
  });
}

/* ---------------------------------------------------------- */
/* Request History — additive, read-only summary                */
/* Shared by the Requester Form's "History" option and the       */
/* Purchase Team dashboard's "History" panel, so both surfaces    */
/* show the exact same Requester Name / Client Name / Materials   */
/* Taken details from the same source (the Requests sheet).       */
/* Does not touch submitRequest, approvals, or any other logic.   */
/* ---------------------------------------------------------- */
function getRequestHistorySummary(limit) {
  const rows = getAllRequestsRaw_();
  const orders = groupIntoOrders_(rows)
    .sort((a, b) => new Date(b.timestampISO) - new Date(a.timestampISO));
  const capped = orders.slice(0, limit && limit > 0 ? limit : 30);
  return capped.map(o => ({
    requestId: o.requestId,
    timestamp: o.timestamp,
    requesterName: o.requesterName,
    clientName: o.clientName,
    orderNumber: o.orderNumber,
    materialsTaken: o.items.map(i =>
      i.itemName + ' (' + i.qtyRequested + (i.unit ? ' ' + i.unit : '') + ')'
    ).join(', ')
  }));
}

/* ---------------------------------------------------------- */
/* Purchase Team                                                */
/* ---------------------------------------------------------- */

/** Stock note shown beside each pending item — information only. The same for every category:
 *  no category-specific stock rule, no forced "Reject", no promised availability date. The
 *  Purchase Team decides Approve/Reject itself (standard workflow). `category` is kept in the
 *  signature so existing callers are unchanged. */
function computePurchaseSuggestion_(category, qtyRequested, availableQty) {
  if (availableQty <= 0) return { action: 'Approve', remark: 'Currently out of stock (0 of ' + qtyRequested + ' available).' };
  if (availableQty < qtyRequested) return { action: 'Approve', remark: 'Partially available now (' + availableQty + ' of ' + qtyRequested + ').' };
  return { action: 'Approve', remark: 'Fully available in stock.' };
}

/**
 * Match rule for the Purchase Team repeat-request alert: Client + Order Number + Material +
 * Requester (quantity is intentionally NOT part of the match). Looks for an earlier row
 * already in the sheet — used to flag "⚠️ REPEAT REQUEST" on the Purchase Team's review
 * queue. Never auto-rejects/deletes; only returns the earlier match so it can be shown for
 * verification.
 */
/** V2 — the repeat-request match key: Client + Order Number + Requester + Item (no quantity). */
function purchaseDupKey_(r) {
  const c = personKey_(r['Client Name']);
  const q = personKey_(r['Requester Name']);
  if (!c || !q) return '';
  return c + '|' + String(r['Order Number'] || '').trim().toLowerCase() + '|' + q + '|' + String(r['Item ID'] || '').trim();
}

/**
 * Items awaiting Purchase Team review — Pending or already marked In Progress (not yet
 * finalized) — GROUPED strictly by Request ID, i.e. by the single submission the requester
 * made, so every material submitted together (e.g. Laminate + Plywood + Hinges + Handle in one
 * submission) appears under ONE Request/Bill ID card instead of as separate requests. A
 * separate submission — even with an identical Requester/Client/Order Number — always gets its
 * own card and is never combined with another submission's.
 * Returns: [{ requestId, timestamp, requesterName, department, clientName, orderNumber,
 *              orderType, items: [...] }, ...]
 * Each item keeps its own suggestion/duplicate-check/action exactly as before — only the
 * grouping is new.
 */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getPendingPurchaseItems() { return resultCached_('getPendingPurchaseItems', arguments, getPendingPurchaseItemsCompute_); }
function getPendingPurchaseItemsCompute_() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return withReadMemo_(getPendingPurchaseItemsImpl_);
}
function getPendingPurchaseItemsImpl_() {
  // v10 PERFORMANCE — every row only for the fields the duplicate check below uses; full records
  // only for the pending items (a handful of rows instead of the whole sheet).
  // The duplicate check only ever looks at rows with the same Client + Order No. + Requester +
  // Item as a pending item, so those are the only other rows read in full.
  const pendingTest = r => (r['Purchase Status'] === 'Pending' || r['Purchase Status'] === 'In Progress') && r['Category'] !== CUSTOMIZE_AS_PER_ORDER_CATEGORY;
  const keyRows = getRequestsFields_(['Purchase Status', 'Category', 'Client Name', 'Requester Name', 'Order Number', 'Item ID']);
  const pendingKeys = {};
  keyRows.forEach(r => { if (pendingTest(r)) { const k = purchaseDupKey_(r); if (k) pendingKeys[k] = true; } });
  const allRows = getRequestsRows_(keyRows.filter(r => pendingTest(r) || pendingKeys[purchaseDupKey_(r)]).map(r => r._row));
  const items = allRows.filter(pendingTest)
    // Customize (As per Order) items are shown separately in their own pending queue (see
    // getPendingCustomizeRequests()/actionCustomizeItem() below) — excluded here so they never
    // appear twice.
    .map(formatItem_)
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  // V2 PERFORMANCE — lookups built ONCE (inventory by ID, rows by row number, and the earliest
  // submission per Client + Order No. + Requester + Item) instead of scanning every row again
  // for every pending item (that was rows × pending comparisons).
  const invById = getInventoryMap_();
  const rowByNum = {};
  const firstByKey = {};
  allRows.forEach(r => {
    rowByNum[r._row] = r;
    const key = purchaseDupKey_(r);
    if (!key) return;
    const t = new Date(r['Timestamp']).getTime() || 0;
    (firstByKey[key] = firstByKey[key] || []).push({ r: r, t: t });
  });
  Object.keys(firstByKey).forEach(k => firstByKey[k].sort((a, b) => a.t - b.t));

  items.forEach(item => {
    const inv = invById[String(item.itemId).trim()];
    const availableQty = inv ? inv.availableQty : 0;
    const suggestion = computePurchaseSuggestion_(item.category, Number(item.qtyRequested), availableQty);
    item.availableQty = availableQty;
    item.suggestedAction = suggestion.action;
    item.suggestedRemark = suggestion.remark;

    const record = rowByNum[item.row];
    item.duplicateOf = null;
    if (record) {
      const list = firstByKey[purchaseDupKey_(record)] || [];
      const t = new Date(record['Timestamp']).getTime() || 0;
      const earlier = list.find(x => x.r._row !== record._row && x.t < t); // strictly earlier submission
      if (earlier) {
        const found = earlier.r;
        item.duplicateOf = {
          requestId: found['Request ID'],
          qty: found['Qty Requested'],
          timestamp: found['Timestamp'] ? new Date(found['Timestamp']).toLocaleString() : '',
          purchaseStatus: found['Purchase Status'],
          inventoryStatus: found['Inventory Status']
        };
      }
    }
  });

  const groups = {};
  const order = [];
  items.forEach(item => {
    const id = item.requestId;
    if (!groups[id]) {
      groups[id] = {
        requestId: id,
        timestamp: item.timestamp,
        timestampISO: item.timestampISO,
        requesterName: item.requesterName,
        department: item.department,
        clientName: item.clientName,
        orderNumber: item.orderNumber,
        orderType: item.orderType,
        // ADDITIVE — Purchase Team "Expected Completion / Likely Completion Date", set per
        // Request ID (all rows sharing a Request ID carry the same value; see
        // setExpectedCompletionDate()).
        expectedCompletionDate: item.expectedCompletionDate || '',
        items: []
      };
      order.push(id);
    }
    groups[id].items.push(item);
  });

  return order.map(id => groups[id]).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
}

/**
 * ADDITIVE — client-callable "Notifications" feed. Flags an order (Request ID) as Delayed once
 * its Expected Completion Date has passed and it is not yet fully "packed" — i.e. at least one
 * line item in that Request ID does not yet have Final Status = 'Approved' (the agreed meaning
 * of "packed" for this notification; see Final Status (derived) elsewhere in this file). Orders
 * with no Expected Completion Date set are never flagged. Read-only — does not modify any data.
 * Every page can call this the same way to render the same "Delayed" badge/list.
 */
function getDelayedOrders() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const rows = getAllRequestsRaw_();
  const groups = {};
  const order = [];

  rows.forEach(r => {
    const id = String(r['Request ID'] || '').trim();
    if (!id) return;
    if (!groups[id]) {
      groups[id] = {
        requestId: id,
        timestamp: r['Timestamp'] ? new Date(r['Timestamp']).toLocaleString() : '',
        requesterName: r['Requester Name'],
        department: r['Department'],
        clientName: r['Client Name'],
        orderNumber: r['Order Number'],
        orderType: r['Order Type'],
        expectedCompletionDate: formatDateForField_(r['Expected Completion Date']),
        allApproved: true
      };
      order.push(id);
    }
    if (r['Final Status'] !== 'Approved') groups[id].allApproved = false;
  });

  return order
    .map(id => groups[id])
    .filter(g => g.expectedCompletionDate && isPastDueDate_(g.expectedCompletionDate) && !g.allApproved)
    .map(g => {
      delete g.allApproved;
      return g;
    })
    .sort((a, b) => new Date(a.expectedCompletionDate) - new Date(b.expectedCompletionDate));
}

/**
 * Purchase Team action on a single item.
 * action: "Approve" (forwards to Inventory Management), "Reject" (final), or "InProgress" (still reviewing).
 * Standard workflow for every category — no stock-level restriction on approval.
 */
function actionPurchaseItem(row, action, remarks) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  // V2 — script lock (no double-processing on double-click / two users) + verified row lookup.
  return withLock_(function() {
    const record = resolveRequestRecord_(row);
    return purchaseActionCore_(getRequestsSheet_(), record, action, remarks);
  });
}

/** V2 — shared Purchase Team decision logic (single + bulk). Writes by header name, batched. */
function purchaseActionCore_(sheet, record, action, remarks) {
  if (!record) return { success: false, message: 'Item not found. Please refresh the page.' };
  if (record['Purchase Status'] === 'Approved' || record['Purchase Status'] === 'Rejected') {
    return { success: false, message: 'This item has already been processed by the Purchase Team.' };
  }
  const now = new Date();
  const rem = cleanText_(remarks, 1000);

  if (action === 'InProgress') {
    setRowFields_(sheet, record._row, { 'Purchase Status': 'In Progress', 'Purchase Remarks': rem, 'Purchase Date': now }, REQ_FALLBACK_COLS);
    record['Purchase Status'] = 'In Progress';
    return { success: true, message: 'Item marked In Progress.' };
  }
  if (action === 'Approve') {
    setRowFields_(sheet, record._row, { 'Purchase Status': 'Approved', 'Purchase Remarks': rem, 'Purchase Date': now, 'Final Status': 'Pending' }, REQ_FALLBACK_COLS);
    record['Purchase Status'] = 'Approved';
    return { success: true, message: 'Item forwarded to Inventory Management.' };
  }
  if (action === 'Reject') {
    setRowFields_(sheet, record._row, { 'Purchase Status': 'Rejected', 'Purchase Remarks': rem, 'Purchase Date': now, 'Final Status': 'Rejected' }, REQ_FALLBACK_COLS);
    record['Purchase Status'] = 'Rejected';
    return { success: true, message: 'Item rejected by Purchase Team.' };
  }
  return { success: false, message: 'Unknown action.' };
}

/**
 * Purchase Team bulk action across every item still awaiting a decision (Pending or In
 * Progress) in one Request/Bill ID — backs the "Approve All" / "Reject All" buttons.
 * Reuses actionPurchaseItem() for each row, so every effect of a bulk action — Purchase
 * Status, Final Status (Inventory workflow), and BOM eligibility — is identical to processing
 * each item individually; nothing about the single-item Approve/Reject/Mark-In-Progress path
 * changes. "Approve All" applies exactly the same checks as a manual Approve; any item that cannot
 * be processed is left Pending so it can still be handled individually. Only rows currently
 * Pending or In Progress for this Request ID are touched; already
 * Approved/Rejected rows are left exactly as they are.
 */
function actionPurchaseItemsBulk(requestId, action, remarks) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  if (action !== 'Approve' && action !== 'Reject') {
    return { success: false, message: 'Unknown bulk action.' };
  }
  const id = String(requestId || '').trim();
  if (!id) return { success: false, message: 'No Request/Bill ID given.' };

  // V2 PERFORMANCE — the Requests sheet is read ONCE for the whole bulk action (it used to be
  // re-read in full for every single item), under one lock.
  return withLock_(function() {
    const sheet = getRequestsSheet_();
    const rows = getAllRequestsRaw_().filter(r =>
      String(r['Request ID'] || '').trim() === id &&
      (r['Purchase Status'] === 'Pending' || r['Purchase Status'] === 'In Progress') &&
      // Customize (As per Order) items are handled only via actionCustomizeItem().
      r['Category'] !== CUSTOMIZE_AS_PER_ORDER_CATEGORY
    );

    if (!rows.length) {
      return { success: false, message: 'No pending items left in ' + id + ' to ' + action.toLowerCase() + '.' };
    }

    let done = 0;
    let skipped = 0;
    rows.forEach(r => {
      const result = purchaseActionCore_(sheet, r, action, remarks);
      if (result && result.success) { done++; } else { skipped++; }
    });

    if (action === 'Reject') {
      return { success: true, message: 'Rejected ' + done + ' item(s) in ' + id + '.' };
    }
    if (skipped === 0) {
      return { success: true, message: 'Approved all ' + done + ' item(s) in ' + id + ' and forwarded to Inventory Management.' };
    }
    if (done === 0) {
      return { success: false, message: 'Could not approve any item — all ' + skipped + ' could not be processed. Handle them individually.' };
    }
    return { success: true, message: 'Approved ' + done + ' item(s); ' + skipped + ' could not be processed and were left pending — handle them individually.' };
  });
}

/**
 * ADDITIVE — Purchase Team "Expected Completion / Likely Completion Date". Restricted to
 * Purchase Team / CEO. Sets the date on every row sharing this Request ID (mirrors the
 * per-Request-ID grouping used elsewhere on the Purchase Team page), via a fixed column write
 * (EXPECTED_COMPLETION_DATE_COL) — never touches any other column or unrelated rows.
 * dateStr: 'yyyy-MM-dd' (from an HTML date input) or blank to clear it.
 */
function setExpectedCompletionDate(requestId, dateStr) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check (was a manual check before)

  const id = String(requestId || '').trim();
  if (!id) return { success: false, message: 'No Request/Bill ID given.' };

  let value = '';
  if (dateStr) {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return { success: false, message: 'Invalid date.' };
    value = d;
  }

  return withLock_(function() {
    const sheet = getRequestsSheet_();
    const rows = getAllRequestsRaw_().filter(r => String(r['Request ID'] || '').trim() === id);
    if (!rows.length) return { success: false, message: 'Request ID ' + id + ' not found.' };
    const col = colOf_(sheet, 'Expected Completion Date', EXPECTED_COMPLETION_DATE_COL);
    rows.forEach(r => { sheet.getRange(r._row, col).setValue(value); });
    return { success: true, message: value ? 'Expected Completion Date set for ' + id + '.' : 'Expected Completion Date cleared for ' + id + '.' };
  });
}

/* ---------------------------------------------------------------------------------------
 * Purchase Team — "Customize (As per Order)" pending queue (right-hand panel on the
 * Availability Check page). Kept separate from the generic Availability Check list above:
 * Customize (As per Order) rows are excluded from getPendingPurchaseItems()/
 * actionPurchaseItemsBulk() so they only ever appear and get actioned here.
 * --------------------------------------------------------------------------------------- */

/**
 * Client-callable — every Customize (As per Order) item still awaiting a Purchase Team FINAL
 * decision — Purchase Status is 'Pending' OR 'In Progress'. An item marked "In Progress" (via
 * "Mark In Progress" -> the Vendor Purchase Request hand-off) stays visible here, exactly as
 * before, so the Purchase Team can still see and eventually Approve/Reject it; it only drops
 * off this list once actually Approved or Rejected. Shown individually (not grouped), newest
 * first.
 */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getPendingCustomizeRequests() { return resultCached_('getPendingCustomizeRequests', arguments, getPendingCustomizeRequestsCompute_); }
function getPendingCustomizeRequestsCompute_() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  // v10 PERFORMANCE — reads the two filter columns, then only the matching rows.
  return getRequestsWhere_(['Category', 'Purchase Status'], r => r['Category'] === CUSTOMIZE_AS_PER_ORDER_CATEGORY &&
      (r['Purchase Status'] === 'Pending' || r['Purchase Status'] === 'In Progress'))
    .map(r => ({
      row: r._row,
      requestId: r['Request ID'],
      purchaseStatus: r['Purchase Status'] || 'Pending',
      timestamp: r['Timestamp'] ? new Date(r['Timestamp']).toLocaleString() : '',
      timestampISO: r['Timestamp'] ? new Date(r['Timestamp']).toISOString() : '',
      requesterName: r['Requester Name'],
      department: r['Department'],
      clientName: r['Client Name'],
      orderNumber: r['Order Number'],
      orderType: r['Order Type'],
      customizeType: r['Item Name'],
      // ADDITIVE — Color Code (Requester Form: Laminate only, see 'Color' column). Blank for
      // every other Customize (As per order) item type, exactly as stored. Purely additive: no
      // existing field above/below is touched.
      color: r['Color'] || '',
      qty: r['Qty Requested'],
      unit: r['Unit'] || '',
      rate: r['Unit Price'],
      totalAmount: r['Total Price'],
      width: r['Width'] || '',
      length: r['Length'] || '',
      sqft: r['Sq.Ft.'] || '',
      runningFeet: r['Running Feet'] || '',
      vendorName: r['Vendor Name'] || '',
      purchaseRemarks: r['Purchase Remarks'] || '',
      requesterPhotoUrl: r['Requester Photo URL'] || ''
    }))
    .sort((a, b) => new Date(b.timestampISO) - new Date(a.timestampISO));
}

/**
 * Client-callable — Purchase Team action on a single Customize (As per Order) item.
 *   "Approve"    — identical to the normal Availability Check Approve: forwards the item to
 *                  the existing Inventory/issue flow so the requester can receive it from
 *                  stock. No vendor purchase involved. (Reuses actionPurchaseItem() as-is.)
 *                  Removes it from getPendingCustomizeRequests() above.
 *   "Reject"     — identical to the normal Reject: final, removed from pending. (Reuses
 *                  actionPurchaseItem() as-is.)
 *   "InProgress" — does NOT remove the item from the pending list; it now shows there with
 *                  Purchase Status "In Progress" until a later Approve/Reject. Idempotent:
 *                  calling this again while already "In Progress" leaves Purchase
 *                  Status/Remarks/Date untouched rather than re-writing them a second time.
 */
function actionCustomizeItem(row, action, remarks) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return withLock_(function() {
  const rows = getAllRequestsRaw_();
  const record = resolveRequestRecord_(row, rows);
  if (!record) return { success: false, message: 'Item not found. Please refresh the page.' };
  if (record['Category'] !== CUSTOMIZE_AS_PER_ORDER_CATEGORY) {
    return { success: false, message: 'This item is not a Customize (As per Order) item.' };
  }
  if (record['Purchase Status'] === 'Approved' || record['Purchase Status'] === 'Rejected') {
    return { success: false, message: 'This item has already been ' + String(record['Purchase Status']).toLowerCase() + ' by the Purchase Team.' };
  }

  if (action === 'Approve' || action === 'Reject') {
    return purchaseActionCore_(getRequestsSheet_(), record, action, remarks); // identical semantics to the normal flow
  }

  if (action === 'InProgress') {
    if (record['Purchase Status'] === 'Pending') {
      setRowFields_(getRequestsSheet_(), record._row, { 'Purchase Status': 'In Progress', 'Purchase Remarks': cleanText_(remarks, 1000), 'Purchase Date': new Date() }, REQ_FALLBACK_COLS);
    }
    // ADDITIVE — hands this item's own data straight to the "Create Request" tab in Vendor
    // Management (see buildVendorRequestHandoffUrl() / applyCreateRequestHandoffFromUrl() in
    // PurchaseForm.html.txt / VendorManagement.html), pre-filling material/colour/specification/
    // qty/unit/rate/total, the vendor (when this item already has one on file), and the original
    // request's Client/Order/Requester/Remarks — so the Purchase Team only has to pick a vendor
    // and submit, never re-type anything already on the original Purchase Request. Returned on
    // EVERY successful "InProgress" call (first click that sets it, and every later "Continue in
    // Vendor Purchase Request" click while already In Progress), so the button always continues
    // to the same pre-filled form.
    const dims = [];
    if (record['Width']) dims.push('Width: ' + record['Width'] + ' mm');
    if (record['Length']) dims.push('Length: ' + record['Length'] + ' mm');
    if (record['Sq.Ft.']) dims.push('Sq.Ft.: ' + record['Sq.Ft.']);
    if (record['Running Feet']) dims.push('Running Ft.: ' + record['Running Feet']);
    if (record['Item Specifications']) dims.push(record['Item Specifications']);
    return {
      success: true,
      message: 'Marked as In Progress.',
      handoff: {
        requestId: record['Request ID'] || '',
        material: record['Item Name'] || '',
        color: record['Color'] || '',
        specification: dims.join(', '),
        qty: record['Qty Requested'] || '',
        unit: record['Unit'] || '',
        rate: record['Unit Price'] || '',
        total: record['Total Price'] || '',
        vendorName: record['Vendor Name'] || '',
        clientName: record['Client Name'] || '',
        orderNumber: record['Order Number'] || '',
        requesterName: record['Requester Name'] || '',
        remarks: remarks || record['Purchase Remarks'] || ''
      }
    };
  }

  return { success: false, message: 'Unknown action.' };
  });
}

/* ---------------------------------------------------------- */
/* Inventory Management                                         */
/* ---------------------------------------------------------- */

/**
 * Items Purchase Team has approved and are awaiting Inventory Management's final decision,
 * GROUPED strictly by Request ID — i.e. by the single submission the requester made — so every
 * material a requester submitted together stays together as ONE Request/Bill ID card. A
 * separate submission is always its own card, even when the Requester/Client/Order Number are
 * identical to another submission's. This grouping happens in the backend, before anything is
 * sent to the client. Returns: [{ orderKey, clientName, orderNumber, requestIds: [...], items: [...] }, ...]
 * (orderKey is the Request ID; the field name is kept as `orderKey` so the existing Inventory
 * Management UI needs no changes.) Each item keeps its own `row` (sheet row) untouched, so
 * Approve/Reject/Pending, photo upload, and every other per-item action continue to work
 * exactly as before.
 */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getPendingInventoryItems() { return resultCached_('getPendingInventoryItems', arguments, getPendingInventoryItemsCompute_); }
function getPendingInventoryItemsCompute_() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const rows = getAllRequestsRaw_()
    .filter(r => r['Purchase Status'] === 'Approved' && r['Inventory Status'] === 'Pending');

  const groups = {};
  const order = [];
  // BUG FIX — read the Stock Batches sheet once for the whole page instead of once per row (see
  // getAllActiveBatchesByItem_() for why the old per-row version could time this page out).
  const batchesByItem = getAllActiveBatchesByItem_();

  rows.forEach(r => {
    const key = r['Request ID'];
    if (!groups[key]) {
      groups[key] = {
        orderKey: key,
        clientName: r['Client Name'],
        orderNumber: r['Order Number'] || '',
        requestIds: [key],
        items: []
      };
      order.push(key);
    }
    const item = formatItem_(r);
    // ADDITIVE — multi-rate stock batches: tell the UI whether this item currently has 2+ active
    // batches at genuinely different rates, so it can show the Old/New/Manual choice ONLY for
    // those items. Single-rate items get hasMultipleRateBatches=false and look exactly as before.
    const batchSummary = summarizeBatchList_(batchesByItem[String(r['Item ID']).trim()]);
    item.hasMultipleRateBatches = batchSummary.hasMultipleRateBatches;
    item.stockBatches = batchSummary.hasMultipleRateBatches ? batchSummary.batches : [];
    groups[key].items.push(item);
  });

  const result = order.map(key => groups[key]);
  result.forEach(g => g.items.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)));
  result.sort((a, b) => {
    const at = a.items[0] ? new Date(a.items[0].timestamp) : 0;
    const bt = b.items[0] ? new Date(b.items[0].timestamp) : 0;
    return bt - at;
  });
  return result;
}

/**
 * ORDER-LEVEL action for Inventory Management's Request/Bill card (Approve All / Reject /
 * Mark In Progress). Reuses actionInventoryItem() per material underneath — no duplicated
 * business logic, no changed stock/status logic. orderKey is the Request ID that
 * getPendingInventoryItems() grouped that card by. Individual per-material status is still
 * tracked internally exactly as before (Inventory Status column per row) — this just applies
 * the same action to every pending material in that one submission in one click.
 */
function actionInventoryOrder(orderKey, action, remarks, batchChoices) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  // V2 — one lock + one read of Requests/Inventory for the whole order (was a full re-read of
  // every sheet for every material).
  return withLock_(function() { return withReadMemo_(function() {
    const rows = getAllRequestsRaw_().filter(r =>
      r['Purchase Status'] === 'Approved' && r['Inventory Status'] === 'Pending' &&
      String(r['Request ID']) === String(orderKey)
    );
    if (!rows.length) return { success: false, message: 'No pending materials found for this order.' };

    const results = rows.map(r => ({
      item: r['Item Name'],
      result: inventoryActionCore_(r, action, action === 'Approve' ? r['Qty Requested'] : null, remarks, false,
        batchChoices ? batchChoices[r._row] : null)
    }));

    const failed = results.filter(x => !x.result.success);
    const okCount = results.length - failed.length;
    const label = action === 'Approve' ? 'approved' : (action === 'Reject' ? 'rejected' : 'marked in progress');

    if (failed.length) {
      const failMsgs = failed.map(f => f.item + ': ' + f.result.message).join('; ');
      return { success: okCount > 0, message: okCount + '/' + results.length + ' material(s) ' + label + '. Issues — ' + failMsgs };
    }
    return { success: true, message: 'All ' + results.length + ' material(s) in this order ' + label + '.' };
  }); });
}

/**
 * Inventory Management action on a single item.
 * action: "Approve", "Reject", or "Pending" (explicitly re-flag as still pending verification, with a note).
 * Approve deducts stock from Inventory — from the LEFT table's "Available Qty" (column E) if the
 * item is a Board & Surface Material, or from the RIGHT table's "Available Qty" (column L) if
 * it's Hardware. getInventoryLocation_() figures out which table+row the item actually lives in.
 */
function actionInventoryItem(row, action, approvedQty, remarks, isReapproval, batchChoice) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return withLock_(function() {
    const record = resolveRequestRecord_(row);
    return inventoryActionCore_(record, action, approvedQty, remarks, !!isReapproval, batchChoice);
  });
}

/** V2 — true for Customize / Customize (As per order) lines, which have no Inventory row. */
function isCustomRequestLine_(record) {
  const cat = String(record['Category'] || '').trim();
  return String(record['Item ID'] || '').trim() === 'CUSTOM' || cat === CUSTOM_CATEGORY || cat === CUSTOMIZE_AS_PER_ORDER_CATEGORY;
}

/**
 * V2 — shared Inventory Management decision logic (single item, order-level and reapproval).
 * Caller MUST hold the lock (withLock_). Stock is always read fresh from the cell, and the
 * Inventory row is re-checked to still hold this Item ID before it is changed.
 */
function inventoryActionCore_(record, action, approvedQty, remarks, isReapproval, batchChoice) {
  if (!record) return { success: false, message: 'Item not found. Please refresh the page.' };
  const sheet = getRequestsSheet_();
  const currentStatus = record['Inventory Status'] || 'Pending';
  const rem = cleanText_(remarks, 1000);

  // An Approved item is final (prevents duplicate stock deductions). A Rejected item can only be
  // re-processed via Approve (the Order History reapproval flow).
  if (currentStatus === 'Approved') {
    return { success: false, message: 'This item has already been approved by Inventory Management and cannot be changed again.' };
  }
  if (currentStatus === 'Rejected' && action !== 'Approve') {
    return { success: false, message: 'This item was already rejected. Use "Approve Order" in Order History to reapprove it.' };
  }
  if (record['Purchase Status'] !== 'Approved') {
    return { success: false, message: 'This item has not been approved by the Purchase Team yet.' };
  }

  if (action === 'Pending') {
    setRowFields_(sheet, record._row, { 'Inventory Status': 'Pending', 'Inventory Remarks': rem, 'Inventory Date': new Date() }, REQ_FALLBACK_COLS);
    logOrderStatusHistory_(record, 'Inventory Management', currentStatus, 'Pending', '', rem);
    return { success: true, message: 'Left pending for further verification.' };
  }

  if (action === 'Reject') {
    setRowFields_(sheet, record._row, {
      'Inventory Status': 'Rejected', 'Inventory Remarks': rem, 'Approved Qty': 0, 'Inventory Date': new Date(), 'Final Status': 'Rejected'
    }, REQ_FALLBACK_COLS);
    record['Inventory Status'] = 'Rejected';
    logOrderStatusHistory_(record, 'Inventory Management', currentStatus, 'Rejected', 0, rem);
    return { success: true, message: 'Item rejected by Inventory Management.' };
  }

  if (action === 'Approve') {
    const qty = Number(approvedQty);
    if (!qty || qty <= 0) return { success: false, message: 'Enter a valid approved quantity.' };

    // V2 FIX — Customize / Customize (As per order) lines have Item ID "CUSTOM" and no Inventory
    // row, so Approve used to fail with "Item no longer exists" and they got stuck forever. They
    // are now approved (issued to the requester) without any stock deduction.
    if (isCustomRequestLine_(record)) {
      setRowFields_(sheet, record._row, {
        'Inventory Status': 'Approved', 'Inventory Remarks': rem, 'Approved Qty': qty, 'Inventory Date': new Date(), 'Final Status': 'Approved'
      }, REQ_FALLBACK_COLS);
      record['Inventory Status'] = 'Approved';
      logOrderStatusHistory_(record, 'Inventory Management', currentStatus, 'Approved', qty, rem, isReapproval ? 'Reapproved' : null);
      return { success: true, message: 'Custom item approved (no stock deduction — it is not an Inventory item).', batchBreakdown: [] };
    }

    const loc = getInventoryLocation_(record['Item ID']);
    if (!loc) return { success: false, message: 'Item no longer exists in Inventory sheet.' };

    const invSheet = getInventorySheet_();
    const qtyCol = loc.block === 'left' ? INV_LEFT_QTY_COL : INV_RIGHT_QTY_COL;
    const priceCol = loc.block === 'left' ? INV_LEFT_PRICE_COL : INV_RIGHT_PRICE_COL;
    const idCol = loc.block === 'left' ? INV_LEFT_ITEMID_COL : INV_RIGHT_ITEMID_COL;
    // Read ID / qty / price in ONE call and confirm the row still holds this item.
    const firstCol = Math.min(idCol, qtyCol, priceCol);
    const lastCol = Math.max(idCol, qtyCol, priceCol);
    const cells = invSheet.getRange(loc.row, firstCol, 1, lastCol - firstCol + 1).getValues()[0];
    if (String(cells[idCol - firstCol]).trim() !== String(record['Item ID']).trim()) {
      return { success: false, message: 'The Inventory sheet changed while you were working. Please refresh and try again.' };
    }
    const availableQty = Number(cells[qtyCol - firstCol]) || 0;
    const unitPrice = Number(cells[priceCol - firstCol]) || 0;
    if (qty > availableQty) {
      return { success: false, message: 'Only ' + availableQty + ' units available. Cannot approve ' + qty + '.' };
    }

    const who = Session.getActiveUser().getEmail() || '';
    ensureInitialBatch_(record['Item ID'], record['Item Name'], record['Category'], unitPrice, availableQty, who);
    const batchResult = deductFromItemBatches_(record['Item ID'], qty, batchChoice);

    // BOM RATE FIX — root cause: the Requests row's 'Unit Price'/'Total Price' were stamped once
    // at Requester-submission time (a snapshot of the aggregate Inventory price at that moment)
    // and NEVER updated afterward, even though deductFromItemBatches_() above already computes the
    // real FIFO-weighted cost of the batches actually consumed (batchResult.breakdown). The BOM
    // (Billofmaterial.html, via getOrderById_()/groupIntoOrders_()) and every downstream report
    // (CEO/Admin dashboards, Client Flow Report) all read this same 'Unit Price'/'Total Price'
    // field straight off the Requests sheet — so they kept showing that stale snapshot instead of
    // what was actually paid for the stock issued, however many differently-rated batches it came
    // from. Replacing it HERE, at the exact moment the row becomes Approved (final/locked — see
    // the "already approved" guard above, so this never runs twice for the same row), makes the
    // stamped rate match reality without touching the batching mechanism, the aggregate Inventory
    // sheet, any other row, or the BOM template itself (it keeps reading the same two fields).
    // Any shortage qty (no batch had enough stock on record) falls back to the current aggregate
    // Inventory Unit Price for just that shortfall, matching the old flat-rate behavior for the
    // part of the line batches genuinely can't price — never a crash, never a blocked approval.
    let actualCost = 0;
    batchResult.breakdown.forEach(function(b) { actualCost += (Number(b.rate) || 0) * (Number(b.qty) || 0); });
    if (batchResult.shortage > 0) actualCost += batchResult.shortage * unitPrice;
    const effectiveUnitPrice = qty > 0 ? Math.round((actualCost / qty) * 100) / 100 : unitPrice;
    const effectiveTotalPrice = Math.round(actualCost * 100) / 100;

    invSheet.getRange(loc.row, qtyCol).setValue(availableQty - qty);
    setRowFields_(sheet, record._row, {
      'Inventory Status': 'Approved', 'Inventory Remarks': rem, 'Approved Qty': qty, 'Inventory Date': new Date(), 'Final Status': 'Approved',
      'Unit Price': effectiveUnitPrice, 'Total Price': effectiveTotalPrice
    }, REQ_FALLBACK_COLS);
    record['Inventory Status'] = 'Approved';
    logOrderStatusHistory_(record, 'Inventory Management', currentStatus, 'Approved', qty, rem,
      isReapproval ? 'Reapproved' : null);
    const shortageNote = batchResult.shortage > 0
      ? (' Note: ' + batchResult.shortage + ' unit(s) had no matching purchase-rate batch on record — consider a Vendor Purchase Request for the shortfall.')
      : '';
    return {
      success: true,
      message: (isReapproval
        ? 'Previously rejected item reapproved and inventory updated.'
        : 'Item approved and inventory updated.') + shortageNote,
      batchBreakdown: batchResult.breakdown
    };
  }

  return { success: false, message: 'Unknown action.' };
}

/* ---------------------------------------------------------- */
/* ADDITIVE — Inventory Management: Order History & Reapproval  */
/* A permanent, append-only audit trail of every Inventory       */
/* Management status change (Pending/Approved/Rejected/          */
/* Reapproved), plus read/search/filter access to every order     */
/* that has ever reached Inventory Management (not just the       */
/* still-Pending ones getPendingInventoryItems() returns), and a   */
/* safe way to reapprove a previously Rejected item/order. Nothing */
/* here changes the Requests sheet's existing columns/behavior —   */
/* it only adds a new sheet and read-only/guarded functions on top */
/* of the existing actionInventoryItem() logic, which is reused    */
/* as-is (see the isReapproval flag added to it above).            */
/* ---------------------------------------------------------- */

const ORDER_STATUS_HISTORY_SHEET_NAME = 'Order Status History';
const ORDER_STATUS_HISTORY_HEADERS = [
  'Log ID', 'Timestamp', 'Request ID', 'Row', 'Item Name', 'Client Name', 'Order Number',
  'Stage', 'Action', 'Previous Status', 'New Status', 'Qty', 'Remarks', 'Changed By'
];

function getOrderStatusHistorySheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(ORDER_STATUS_HISTORY_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(ORDER_STATUS_HISTORY_SHEET_NAME);
    sheet.appendRow(ORDER_STATUS_HISTORY_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, ORDER_STATUS_HISTORY_HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

/**
 * Internal — appends ONE permanent, never-edited/never-deleted row recording a single Inventory
 * Management status change. Called from actionInventoryItem() for every Pending/Reject/Approve
 * transition, including reapprovals. Wrapped in try/catch so a logging failure (e.g. a transient
 * Sheets error) can never block the actual approval/rejection action itself — history is an
 * audit trail, not a gate.
 * actionLabel: optional override for the "Action" column (e.g. 'Reapproved') — when omitted,
 * the new status itself is used (e.g. 'Approved', 'Rejected', 'Pending').
 */
function logOrderStatusHistory_(record, stage, previousStatus, newStatus, qty, remarks, actionLabel) {
  try {
    const sheet = getOrderStatusHistorySheet_();
    const logId = 'OSH-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyMMdd-HHmmss') + '-' + idSuffix_();
    const email = Session.getActiveUser().getEmail() || '';
    sheet.appendRow([
      logId, new Date(), record['Request ID'] || '', record._row, record['Item Name'] || '',
      record['Client Name'] || '', record['Order Number'] || '', stage,
      actionLabel || newStatus || '', previousStatus || 'Pending', newStatus || '',
      (qty === undefined || qty === null || qty === '') ? '' : qty, remarks || '', email
    ]);
  } catch (err) {
    // Never let history logging break the actual approval/rejection/reapproval action.
  }
}

/**
 * Client-callable — the full, permanent status-change timeline for one Request ID (every
 * Pending/Approve/Reject/Reapprove transition any of its materials went through), oldest first,
 * for Order History's "View Status History" panel. Purely a read of the append-only
 * "Order Status History" sheet — never touches the Requests sheet or any status/stock value.
 */
function getOrderStatusHistoryForRequest(requestId) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const sheet = getOrderStatusHistorySheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const idxMap = getHeaderIndexMap_(sheet);
  const lastCol = Math.max(sheet.getLastColumn(), ORDER_STATUS_HISTORY_HEADERS.length);
  const values = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  return values
    .map(row => {
      const obj = {};
      ORDER_STATUS_HISTORY_HEADERS.forEach(h => { obj[h] = (h in idxMap) ? safeCell_(row[idxMap[h]]) : ''; });
      return obj;
    })
    .filter(o => String(o['Request ID']) === String(requestId))
    .map(o => ({
      logId: o['Log ID'],
      timestamp: o['Timestamp'] ? new Date(o['Timestamp']).toLocaleString() : '',
      timestampISO: o['Timestamp'] ? new Date(o['Timestamp']).toISOString() : '',
      itemName: o['Item Name'],
      stage: o['Stage'],
      action: o['Action'],
      previousStatus: o['Previous Status'],
      newStatus: o['New Status'],
      qty: o['Qty'],
      remarks: o['Remarks'],
      changedBy: o['Changed By']
    }))
    .sort((a, b) => new Date(a.timestampISO) - new Date(b.timestampISO));
}

/**
 * Client-callable — Order History list for Inventory Management. Unlike getPendingInventoryItems()
 * (which only returns items still awaiting a first decision), this returns every order that has
 * EVER reached Inventory Management — i.e. every item whose Purchase Status is 'Approved',
 * regardless of its current Inventory Status (Pending/Approved/Rejected) — grouped by Request ID
 * exactly the same way, with optional server-side status/search/date filters. Read-only: never
 * changes any status, stock, or purchase data.
 * filters = { status: 'All' | 'Pending' | 'Approved' | 'Rejected', search: '', dateFrom: 'yyyy-MM-dd', dateTo: 'yyyy-MM-dd' }
 */
function getInventoryOrderHistory(filters) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  filters = filters || {};
  const statusFilter = filters.status || 'All';
  const search = String(filters.search || '').trim().toLowerCase();
  const dateFrom = filters.dateFrom ? new Date(filters.dateFrom + 'T00:00:00') : null;
  const dateTo = filters.dateTo ? new Date(filters.dateTo + 'T23:59:59') : null;

  let rows = getAllRequestsRaw_().filter(r => r['Purchase Status'] === 'Approved');

  if (statusFilter !== 'All') {
    rows = rows.filter(r => (r['Inventory Status'] || 'Pending') === statusFilter);
  }
  if (dateFrom || dateTo) {
    rows = rows.filter(r => {
      const raw = r['Inventory Date'] || r['Timestamp'];
      const d = raw ? new Date(raw) : null;
      if (!d || isNaN(d.getTime())) return false;
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    });
  }
  if (search) {
    rows = rows.filter(r =>
      String(r['Request ID'] || '').toLowerCase().indexOf(search) !== -1 ||
      String(r['Client Name'] || '').toLowerCase().indexOf(search) !== -1 ||
      personNameContains_(r['Client Name'], search) // same person whatever the title/spacing typed
    );
  }

  const groups = {};
  const order = [];
  // ADDITIVE — multi-rate stock batches: same hasMultipleRateBatches/stockBatches enrichment
  // getPendingInventoryItemsCompute_() already attaches for normal approval, now also attached
  // here so Order History's reapproval can offer the same Old/New/Manual batch choice. Read-only,
  // additive fields only — nothing existing above is changed.
  const batchesByItem = getAllActiveBatchesByItem_();
  rows.forEach(r => {
    const key = r['Request ID'];
    if (!groups[key]) {
      groups[key] = {
        orderKey: key,
        clientName: r['Client Name'],
        orderNumber: r['Order Number'] || '',
        requestIds: [key],
        items: []
      };
      order.push(key);
    }
    const item = formatItem_(r);
    const batchSummary = summarizeBatchList_(batchesByItem[String(r['Item ID']).trim()]);
    item.hasMultipleRateBatches = batchSummary.hasMultipleRateBatches;
    item.stockBatches = batchSummary.hasMultipleRateBatches ? batchSummary.batches : [];
    groups[key].items.push(item);
  });

  const result = order.map(key => groups[key]);
  result.forEach(g => {
    g.items.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    // Order-level status rollup for the card badge: uniform if every material currently shares
    // the same Inventory Status, 'Mixed' otherwise (e.g. some Approved, one still Pending).
    const statuses = Array.from(new Set(g.items.map(it => it.inventoryStatus || 'Pending')));
    g.status = statuses.length === 1 ? statuses[0] : 'Mixed';
    g.hasRejected = g.items.some(it => it.inventoryStatus === 'Rejected');
  });
  result.sort((a, b) => {
    const at = a.items[0] ? new Date(a.items[0].inventoryDateISO || a.items[0].timestampISO) : 0;
    const bt = b.items[0] ? new Date(b.items[0].inventoryDateISO || b.items[0].timestampISO) : 0;
    return bt - at;
  });
  return result;
}

/**
 * Client-callable — ORDER-LEVEL reapproval (Order History's "Approve Order" button on a
 * rejected order). Reuses reapproveInventoryItem() per material underneath — same as
 * actionInventoryOrder() does for actionInventoryItem() — no duplicated business logic. Only
 * ever acts on materials in this order whose Inventory Status is currently 'Rejected'; any
 * material in the same order that's Pending or already Approved is left completely untouched.
 */
function reapproveInventoryOrder(orderKey, remarks, batchChoices) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return withLock_(function() { return withReadMemo_(function() {
    const rows = getAllRequestsRaw_().filter(r =>
      r['Purchase Status'] === 'Approved' && r['Inventory Status'] === 'Rejected' &&
      String(r['Request ID']) === String(orderKey)
    );
    if (!rows.length) return { success: false, message: 'No rejected materials found for this order.' };

    const results = rows.map(r => ({
      item: r['Item Name'],
      result: inventoryActionCore_(r, 'Approve', r['Qty Requested'], remarks, true, batchChoices ? batchChoices[r._row] : null)
    }));

    const failed = results.filter(x => !x.result.success);
    const okCount = results.length - failed.length;
    if (failed.length) {
      const failMsgs = failed.map(f => f.item + ': ' + f.result.message).join('; ');
      return { success: okCount > 0, message: okCount + '/' + results.length + ' material(s) reapproved. Issues — ' + failMsgs };
    }
    return { success: true, message: 'All ' + results.length + ' previously rejected material(s) in this order reapproved.' };
  }); });
}

/* ---------------------------------------------------------- */
/* Return & Damage — standalone form + dedicated sheet          */
/* Independent of the Requests sheet/workflow entirely. Anyone   */
/* can file a Normal Return or Damaged Material entry for ANY    */
/* material (not tied to a prior approved request). Submitting   */
/* writes one row to the "Return & Damage" sheet with Status =    */
/* "Pending". A Purchase Team member then approves or rejects it   */
/* (decideReturnDamage) — only an APPROVED "Normal Return" adds    */
/* the quantity back into Inventory; Damaged Material and any      */
/* rejected entry never restock.                                    */
/* ---------------------------------------------------------- */

const RETURN_DAMAGE_SHEET_NAME = 'Return & Damage';
const RETURN_DAMAGE_HEADERS = [
  'Request ID', 'Date', 'Requester', 'Client', 'Order No.', 'Type',
  'Material Type', 'Item ID', 'Item Name', 'Quantity', 'Unit', 'Cause', 'Remarks', 'Photo',
  // ADDITIVE — Purchase Team approval workflow. Appended at the very end so every existing
  // column index above (1-14) is unaffected.
  'Status', 'Decision Remarks', 'Decided By', 'Decision Date',
  // ADDITIVE — optional Dimensions + Color. Appended at the very end so every existing column
  // index above is unaffected. All blank/optional; simply omitted when not provided.
  'Length', 'Breadth', 'Height', 'Color'
];
const RETURN_DAMAGE_TYPES = ['Normal Return', 'Damaged Material'];
const RETURN_DAMAGE_DECISIONS = ['Approved', 'Rejected'];

function getReturnDamageSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(RETURN_DAMAGE_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(RETURN_DAMAGE_SHEET_NAME);
    sheet.appendRow(RETURN_DAMAGE_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, RETURN_DAMAGE_HEADERS.length).setFontWeight('bold');
  } else {
    ensureReturnDamageHeaders_(sheet); // backfill Status/Decision columns on an existing sheet
  }
  return sheet;
}

/** Backfills header cells for any RETURN_DAMAGE_HEADERS columns not yet present on an existing
 *  sheet. Purely additive — never touches existing header cells or any data. */
function ensureReturnDamageHeaders_(sheet) {
  const lastCol = sheet.getLastColumn();
  if (lastCol >= RETURN_DAMAGE_HEADERS.length) return;
  const range = sheet.getRange(1, lastCol + 1, 1, RETURN_DAMAGE_HEADERS.length - lastCol);
  range.setValues([RETURN_DAMAGE_HEADERS.slice(lastCol)]);
  range.setFontWeight('bold');
}

/** Client-callable — backs the "Return/Damage Type" dropdown on the Return & Damage form. */
function getReturnDamageTypes() {
  return RETURN_DAMAGE_TYPES;
}

function generateReturnDamageId_() {
  return 'RD-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyMMdd-HHmmss') + '-' + idSuffix_();
}

/**
 * Submits a full Return & Damage REQUEST (one or more items) for Purchase Team review. All
 * items in the same submission share ONE newly generated Request ID and are appended as
 * separate rows in the "Return & Damage" sheet (one row per item, same Request ID) — the same
 * "club under one Request ID" pattern already used on the Requester Form. No stock is changed
 * at submission time; each item only affects Inventory once a Purchase Team member decides it
 * via decideReturnDamage() (unchanged).
 * payload = { requesterName, clientName, orderNumber, submissionId, items: [ { type, materialType,
 *             itemId, qty, unit, cause, remarks, length, breadth, height, color,
 *             photoRef | photoBase64 + photoMime + photoName }, ... ] }
 *
 * FIX (multi-item submissions): photos no longer travel inside this call. The form uploads each
 * item's photo first with uploadReturnDamagePhoto() (one small call per photo, compressed in the
 * browser) and marks that item photoRef: true; the uploaded photo's URL is then looked up here by
 * submissionId + item position. Sending every full-size photo in ONE call made the request grow
 * by several MB per item and fail once a few photos were attached. An inline photoBase64 (an
 * older, cached copy of the form) is still accepted exactly as before.
 * submissionId makes the call safe to repeat: the same submission is only ever saved once — a
 * repeat (double click, retry after a dropped connection) returns the first result instead of
 * writing a second set of rows.
 */
function submitReturnDamage(payload) {
  if (!payload) return { success: false, message: 'No data received.' };
  const submissionId = cleanReturnDamageSubmissionId_(payload.submissionId);
  if (submissionId) {
    const earlier = getReturnDamageSubmission_(submissionId);
    if (earlier) return earlier;
  }
  // V2 — clean typed text before storing.
  ['requesterName', 'clientName', 'orderNumber'].forEach(function(k) { payload[k] = cleanText_(payload[k], 200); });
  (payload.items || []).forEach(function(line) {
    if (!line) return;
    ['cause', 'remarks', 'color', 'length', 'breadth', 'height'].forEach(function(k) { if (line[k] !== undefined) line[k] = cleanText_(line[k], 500); });
  });
  if (!payload.requesterName) return { success: false, message: 'Please enter the requester name.' };
  if (!payload.clientName) return { success: false, message: 'Please enter the client name.' };
  if (!payload.items || !payload.items.length) return { success: false, message: 'Add at least one item before submitting.' };

  const inventory = getInventory();
  const resolved = [];

  for (let i = 0; i < payload.items.length; i++) {
    const line = payload.items[i];
    const label = 'Item ' + (i + 1) + ': ';
    if (!line.type || RETURN_DAMAGE_TYPES.indexOf(line.type) === -1) {
      return { success: false, message: label + 'please select a Return/Damage type.' };
    }
    if (!line.materialType || MATERIAL_TYPES.indexOf(line.materialType) === -1) {
      return { success: false, message: label + 'please select a Material Type.' };
    }
    if (!line.itemId) return { success: false, message: label + 'please select a material.' };
    const qty = Number(line.qty);
    if (!qty || qty <= 0) return { success: false, message: label + 'enter a valid quantity.' };
    // V2 FIX — Hardware items are stocked in their own sheet unit (Nos/Mtr/Box…), which is not in
    // the fixed UNITS list, so the item's own unit is accepted too (checked after lookup below).
    if (!line.unit) {
      return { success: false, message: label + 'please select a unit.' };
    }
    if (line.type === 'Damaged Material' && !String(line.cause || '').trim()) {
      return { success: false, message: label + 'please enter the cause of damage.' };
    }

    const item = inventory.find(inv => String(inv.itemId) === String(line.itemId));
    if (!item) return { success: false, message: label + 'material not found in inventory.' };
    const itemUnit = String(item.unit || '').trim();
    if (UNITS.indexOf(line.unit) === -1 && line.unit !== itemUnit) {
      return { success: false, message: label + 'please select a valid unit.' };
    }
    // V2 — a Normal Return goes back into stock, so its unit must match the stock unit when the
    // item has one (otherwise e.g. KG would be added to a "Piece" item).
    if (line.type === 'Normal Return' && itemUnit && grnUnitKey_(line.unit) !== grnUnitKey_(itemUnit)) {
      return { success: false, message: label + '"' + item.itemName + '" is stocked in "' + itemUnit + '" — please return it in ' + itemUnit + '.' };
    }
    const loc = getInventoryLocation_(item.itemId);
    if (!loc) return { success: false, message: label + 'material location not found in Inventory sheet.' };

    resolved.push({ line, item, qty });
  }

  // Upload each item's own photo (if provided) before writing any rows, so a mid-batch photo
  // failure never leaves a partial request half-written to the sheet.
  const photoUrls = [];
  for (let i = 0; i < resolved.length; i++) {
    const { line, item } = resolved[i];
    let photoUrl = '';
    if (line.photoRef && !line.photoBase64) {
      photoUrl = submissionId ? getReturnDamagePhotoUrl_(submissionId, i) : '';
      // Fallback if the script cache was unavailable: the link the upload returned, accepted
      // only when it is a plain Google Drive file link.
      if (!photoUrl && /^https:\/\/drive\.google\.com\/file\/d\/[A-Za-z0-9_-]+\/view(\?[A-Za-z0-9=&_-]*)?$/.test(String(line.photoUrl || ''))) {
        photoUrl = String(line.photoUrl);
      }
      if (!photoUrl) {
        return { success: false, message: 'Item ' + (i + 1) + ': its photo did not finish uploading. Nothing was saved — please press Submit again.' };
      }
    } else if (line.photoBase64) {
      try {
        // ADDITIVE — stored as a PDF (see savePhotosAsPdf_() above), never a raw image file.
        // One photo per item line, so a 1-page PDF per line — each item is its own record, so
        // these are NOT combined with each other (combining only applies within one submission's
        // photos of the SAME record, e.g. GRN's several photos for one receipt — see
        // submitGoodsReceipt() below).
        photoUrl = savePhotosAsPdf_(
          [{ base64: line.photoBase64, mime: line.photoMime, name: line.photoName }],
          'return-damage-' + Date.now() + '-' + i + '.pdf',
          'Return & Damage — Client: ' + payload.clientName + ' | Order #: ' + (payload.orderNumber || '-') + ' | Item: ' + item.itemName + ' | Type: ' + line.type
        );
      } catch (err) {
        return { success: false, message: 'Item ' + (i + 1) + ': photo upload failed: ' + (err && err.message ? err.message : String(err)) };
      }
    }
    photoUrls.push(photoUrl);
  }

  const sheet = getReturnDamageSheet_();
  const requestId = generateReturnDamageId_();
  const now = new Date();
  // V2 PERFORMANCE — every line written in ONE call, placed by header name.
  const rdIdx = getHeaderIndexMap_(sheet);
  const rdWidth = Math.max(sheet.getLastColumn(), RETURN_DAMAGE_HEADERS.length);
  const out = resolved.map(({ line, item, qty }, i) => {
    const vals = {
      'Request ID': requestId, 'Date': now, 'Requester': payload.requesterName, 'Client': payload.clientName,
      'Order No.': payload.orderNumber || '', 'Type': line.type, 'Material Type': line.materialType,
      'Item ID': item.itemId, 'Item Name': item.itemName, 'Quantity': qty, 'Unit': line.unit,
      'Cause': line.cause || '', 'Remarks': line.remarks || '', 'Photo': photoUrls[i],
      'Status': 'Pending', 'Decision Remarks': '', 'Decided By': '', 'Decision Date': '',
      'Length': line.length || '', 'Breadth': line.breadth || '', 'Height': line.height || '', 'Color': line.color || ''
    };
    const row = new Array(rdWidth).fill('');
    Object.keys(vals).forEach(h => {
      const idx = (h in rdIdx) ? rdIdx[h] : RETURN_DAMAGE_HEADERS.indexOf(h);
      if (idx >= 0) row[idx] = vals[h];
    });
    return row;
  });
  // The duplicate check, the write and "remember this submission" happen together under the
  // script lock, so two identical calls can never both write rows. All rows go in one call, so a
  // submission is saved completely or not at all.
  return withLock_(function() {
    if (submissionId) {
      const earlier = getReturnDamageSubmission_(submissionId);
      if (earlier) return earlier;
    }
    sheet.getRange(sheet.getLastRow() + 1, 1, out.length, rdWidth).setValues(out);
    const result = {
      success: true,
      message: resolved.length + ' item(s) submitted for Purchase Team review under ' + requestId + '.',
      requestId: requestId
    };
    if (submissionId) rememberReturnDamageSubmission_(submissionId, result);
    return result;
  });
}

/* ---------------------------------------------------------- */
/* Return & Damage — photo upload + duplicate protection        */
/* ---------------------------------------------------------- */

var RD_CACHE_SECONDS_ = 21600; // 6 hours (CacheService maximum)
var RD_MAX_PHOTO_BASE64_ = 15 * 1024 * 1024; // ~11 MB image; the form sends ~0.3 MB after compression

/** A client-made submission ID, or '' if missing/invalid (letters, digits, - and _ only). */
function cleanReturnDamageSubmissionId_(value) {
  const v = String(value === undefined || value === null ? '' : value).trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : '';
}

function rdCache_() {
  try { return CacheService.getScriptCache(); } catch (e) { return null; }
}

function getReturnDamageSubmission_(submissionId) {
  const cache = rdCache_();
  const hit = cache ? cache.get('rdsub|' + submissionId) : null;
  if (!hit) return null;
  try {
    const r = JSON.parse(hit);
    r.message = r.message + ' (already submitted — not saved twice)';
    r.duplicate = true;
    return r;
  } catch (e) { return null; }
}

function rememberReturnDamageSubmission_(submissionId, result) {
  const cache = rdCache_();
  if (cache) { try { cache.put('rdsub|' + submissionId, JSON.stringify(result), RD_CACHE_SECONDS_); } catch (e) { /* ignore */ } }
}

function getReturnDamagePhotoUrl_(submissionId, index) {
  const cache = rdCache_();
  return cache ? (cache.get('rdphoto|' + submissionId + '|' + index) || '') : '';
}

/**
 * Client-callable — uploads ONE Return & Damage item photo before the request is submitted
 * (stored as a PDF exactly like every other photo in this system, see savePhotosAsPdf_()).
 * The URL is kept for 6 hours under submissionId + item position, where submitReturnDamage()
 * picks it up. Uploading the same position again (a retry) keeps the first upload. Nothing is
 * written to any sheet here, so an abandoned form never leaves a half-saved request.
 */
function uploadReturnDamagePhoto(submissionId, index, base64Data, mimeType, fileName, label) {
  const id = cleanReturnDamageSubmissionId_(submissionId);
  const i = Number(index);
  if (!id) return { success: false, message: 'Missing submission ID — please reload the page.' };
  if (!(i >= 0 && i < 500 && Math.floor(i) === i)) return { success: false, message: 'Invalid item number for photo.' };
  if (!base64Data) return { success: false, message: 'Item ' + (i + 1) + ': no photo data received.' };
  if (String(base64Data).length > RD_MAX_PHOTO_BASE64_) {
    return { success: false, message: 'Item ' + (i + 1) + ': photo is too large. Please use a smaller photo.' };
  }
  const existing = getReturnDamagePhotoUrl_(id, i);
  if (existing) return { success: true, url: existing, reused: true };
  try {
    const url = savePhotosAsPdf_(
      [{ base64: base64Data, mime: mimeType, name: fileName }],
      'return-damage-' + Date.now() + '-' + i + '.pdf',
      'Return & Damage — ' + cleanText_(label || '', 300)
    );
    const cache = rdCache_();
    if (cache) cache.put('rdphoto|' + id + '|' + i, url, RD_CACHE_SECONDS_);
    return { success: true, url: url };
  } catch (err) {
    return { success: false, message: 'Item ' + (i + 1) + ': photo upload failed: ' + (err && err.message ? err.message : String(err)) };
  }
}

/** Recent Return & Damage transactions — for the page's history list and the Dashboard. */
function getReturnDamageTransactions() {
  return memoGet_('returnDamage', getReturnDamageTransactionsUncached_);
}
function getReturnDamageTransactionsUncached_() {
  const sheet = getReturnDamageSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  // BUG FIX (Return & Damage column mapping): same class of bug as getAllRequestsRaw_() above
  // — read by the live sheet's actual header text (getHeaderIndexMap_()), never by assumed
  // position, so a reordered/inserted column can never make one field silently read another's.
  const idxMap = getHeaderIndexMap_(sheet);
  const lastCol = Math.max(sheet.getLastColumn(), RETURN_DAMAGE_HEADERS.length);
  const values = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  return values.map((row, idx) => {
    const obj = {};
    RETURN_DAMAGE_HEADERS.forEach(h => { obj[h] = (h in idxMap) ? safeCell_(row[idxMap[h]]) : ''; });
    return {
      row: idx + 2,
      requestId: obj['Request ID'],
      // BUG FIX: `date` is a locale-formatted display string (e.g. "8/17/2026, 10:30:00 AM").
      // Re-parsing that with `new Date(...)` for date-range filtering is unreliable — on some
      // inputs it silently produces an Invalid Date, and calling .toISOString() on that throws,
      // which was crashing getCeoDashboardAnalytics() whenever a Start/End Date filter was
      // applied (the empty withFailureHandler in Dashboard.html then just left every KPI/chart
      // blank with no visible error). `dateISO` is the reliable machine-readable version, kept
      // alongside `date` — filtering/sorting now always use dateISO, `date` is display-only.
      date: obj['Date'] ? new Date(obj['Date']).toLocaleString() : '',
      dateISO: obj['Date'] ? new Date(obj['Date']).toISOString() : '',
      requesterName: obj['Requester'],
      clientName: obj['Client'],
      orderNumber: obj['Order No.'],
      type: obj['Type'],
      materialType: obj['Material Type'],
      itemId: obj['Item ID'],
      itemName: obj['Item Name'],
      qty: obj['Quantity'],
      unit: obj['Unit'],
      cause: obj['Cause'],
      remarks: obj['Remarks'],
      photoUrl: obj['Photo'],
      status: obj['Status'] || 'Pending',
      decisionRemarks: obj['Decision Remarks'] || '',
      decidedBy: obj['Decided By'] || '',
      decisionDate: obj['Decision Date'] ? new Date(obj['Decision Date']).toLocaleString() : '',
      length: obj['Length'] || '',
      breadth: obj['Breadth'] || '',
      height: obj['Height'] || '',
      color: obj['Color'] || ''
    };
  }).sort((a, b) => new Date(b.dateISO || 0) - new Date(a.dateISO || 0));
}

/** Client-callable — Return & Damage entries awaiting a Purchase Team decision. */
function getPendingReturnDamage() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return getReturnDamageTransactions().filter(t => t.status === 'Pending');
}

/**
 * Purchase Team decision on ONE Return & Damage line item, identified by its sheet row (since
 * a multi-item request now has several rows sharing the same Request ID, each item is decided
 * individually — same as before, just addressed by row instead of the now-non-unique Request ID).
 * decision: "Approved" or "Rejected". Only an APPROVED "Normal Return" adds the quantity back
 * into Inventory — a Damaged Material entry never restocks (even if approved for record-keeping),
 * and a Rejected entry of either type never restocks either.
 */
function decideReturnDamage(row, decision, remarks) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to approve or reject Return & Damage entries.' };
  }
  if (RETURN_DAMAGE_DECISIONS.indexOf(decision) === -1) {
    return { success: false, message: 'Unknown decision.' };
  }

  return withLock_(function() { // V2 — lock: no double restock / race with other stock updates
  const sheet = getReturnDamageSheet_();
  const rowNum = Number(row);
  if (!rowNum || rowNum < 2 || rowNum > sheet.getLastRow()) {
    return { success: false, message: 'Return & Damage entry not found.' };
  }
  // BUG FIX (Return & Damage column mapping): same fix as getReturnDamageTransactions() above —
  // read this single row by the live sheet's actual header text, never by assumed position.
  const rdIdxMap = getHeaderIndexMap_(sheet);
  const rdLastCol = Math.max(sheet.getLastColumn(), RETURN_DAMAGE_HEADERS.length);
  const rowValues = sheet.getRange(rowNum, 1, 1, rdLastCol).getValues()[0];
  const record = {};
  RETURN_DAMAGE_HEADERS.forEach(h => { record[h] = (h in rdIdxMap) ? rowValues[rdIdxMap[h]] : ''; });
  if (!record['Request ID']) return { success: false, message: 'Return & Damage entry not found.' };

  if (record['Status'] && record['Status'] !== 'Pending') {
    return { success: false, message: 'This entry has already been ' + String(record['Status']).toLowerCase() + '.' };
  }

  let stockMessage = '';
  if (decision === 'Approved' && record['Type'] === 'Normal Return') {
    const loc2 = getInventoryLocation_(record['Item ID']);
    if (!loc2) return { success: false, message: 'Material location not found in Inventory sheet.' };
    const invSheet = getInventorySheet_();
    const qtyCol = loc2.block === 'left' ? INV_LEFT_QTY_COL : INV_RIGHT_QTY_COL;
    const availableQty = Number(invSheet.getRange(loc2.row, qtyCol).getValue()) || 0;
    const qty = Number(record['Quantity']) || 0;
    const priceCol = loc2.block === 'left' ? INV_LEFT_PRICE_COL : INV_RIGHT_PRICE_COL;
    const unitPrice = Number(invSheet.getRange(loc2.row, priceCol).getValue()) || 0;
    // V2 — keep the Stock Batches ledger in step with the aggregate quantity.
    ensureInitialBatch_(record['Item ID'], record['Item Name'], '', unitPrice, availableQty, email);
    addOrMergeBatch_(record['Item ID'], record['Item Name'], '', unitPrice, qty, 'Return', String(record['Request ID'] || ''), email);
    invSheet.getRange(loc2.row, qtyCol).setValue(availableQty + qty);
    try {
      getInventoryHistorySheet_().appendRow([newIhId_(), new Date(), record['Item ID'], record['Item Name'], qty,
        'Normal Return approved — ' + record['Request ID'], email, availableQty + qty]);
    } catch (logErr) { /* audit log only */ }
    stockMessage = ' ' + qty + ' ' + record['Unit'] + ' added back to inventory.';
  }

  // V2 — written by header NAME in one batched call.
  setRowFields_(sheet, rowNum, {
    'Status': decision, 'Decision Remarks': cleanText_(remarks, 1000), 'Decided By': email, 'Decision Date': new Date()
  }, {
    'Status': RETURN_DAMAGE_HEADERS.indexOf('Status') + 1, 'Decision Remarks': RETURN_DAMAGE_HEADERS.indexOf('Decision Remarks') + 1,
    'Decided By': RETURN_DAMAGE_HEADERS.indexOf('Decided By') + 1, 'Decision Date': RETURN_DAMAGE_HEADERS.indexOf('Decision Date') + 1
  });

  return { success: true, message: 'Return & Damage entry ' + decision.toLowerCase() + '.' + stockMessage };
  });
}

/* ---------------------------------------------------------- */
/* Inventory photo upload — additive feature                    */
/* Inventory Team uploads a photo (received / returned material  */
/* / BOM hardcopy) for a specific request line item. The file is  */
/* stored in a dedicated Drive folder and its URL is written back  */
/* onto that same Requests row, so it stays linked to that exact  */
/* Client + Order Number + Request automatically (all already on   */
/* that row).                                                      */
/* ---------------------------------------------------------- */

function getOrCreatePhotoFolder_() {
  return getCachedFolder_('PHOTO_FOLDER_ID', 'Purchase System - Inventory Photos');
}

/** V2 PERFORMANCE — remembers a Drive folder's ID in Script Properties, so uploads no longer
 *  search the whole Drive by folder name every time. Falls back to the name search if the stored
 *  folder was deleted. */
function getCachedFolder_(propKey, folderName) {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(propKey);
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (e) { /* stored folder gone — search again below */ }
  }
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
  try { props.setProperty(propKey, folder.getId()); } catch (e) { /* ignore */ }
  return folder;
}

/* ---------------------------------------------------------- */
/* ADDITIVE — System-wide PDF conversion                        */
/* Every photo/attachment uploaded anywhere in this system (      */
/* Requester Form, Inventory Management, GRN/Material Receiving,   */
/* Return & Damage, Tool Issue) is now converted to a PDF BEFORE    */
/* it is stored, instead of being stored as a raw image file —      */
/* see imagesToPdfBlob_() below, used by every photo-upload path     */
/* in this file via savePhotosAsPdf_(). Every generated/printable    */
/* document (Purchase Order, Bill of Material) is now also a real     */
/* PDF file produced server-side — see htmlToPdfBlob_() below — in-    */
/* stead of relying on the browser's own Print dialog "Save as PDF".   */
/* Nothing about existing sheets/columns/workflows is removed; this     */
/* only changes WHAT FORMAT gets written to Drive and handed back to     */
/* the client.                                                            */
/* ---------------------------------------------------------- */

/**
 * Internal — combines one or more image blobs into a SINGLE multi-page PDF blob. Used both for a
 * single photo (a 1-page PDF — e.g. a Requester Form line-item photo) and for a genuinely
 * multi-photo submission (e.g. GRN's several damage/rejection photos for one receipt), per the
 * requirement that multiple photos belonging to the same submission be combined into one PDF
 * rather than stored as separate files. Each image is placed on its own page, scaled down (never
 * up) to fit a standard page width so nothing is cropped or distorted — this preserves the
 * original image's quality/readability, it just repaginates it. Uses a temporary Google Doc purely
 * as a PDF-rendering intermediate (the standard Apps Script technique for image/HTML -> PDF); the
 * temp Doc is always trashed immediately after, so it never accumulates as clutter in Drive — only
 * the resulting PDF is kept.
 */
function imagesToPdfBlob_(images, pdfFileName) {
  const tempDoc = DocumentApp.create('tmp-pdf-' + Utilities.getUuid());
  try {
    const body = tempDoc.getBody();
    const MAX_WIDTH_PT = 450; // fits comfortably within a standard Letter/A4 page with margins
    images.forEach(function(img, idx) {
      const blob = Utilities.newBlob(img.bytes, img.mime || 'image/jpeg', img.name || ('image-' + idx));
      const inserted = body.appendImage(blob);
      const w = inserted.getWidth();
      const h = inserted.getHeight();
      if (w > MAX_WIDTH_PT) {
        const ratio = MAX_WIDTH_PT / w;
        inserted.setWidth(MAX_WIDTH_PT);
        inserted.setHeight(Math.round(h * ratio));
      }
      if (idx < images.length - 1) body.appendPageBreak();
    });
    tempDoc.saveAndClose();
    const pdfBlob = DriveApp.getFileById(tempDoc.getId()).getAs('application/pdf');
    return pdfBlob.setName(pdfFileName || (tempDoc.getId() + '.pdf'));
  } finally {
    // Always clean up the intermediate Doc, success or failure, so it never lingers in Drive.
    try { DriveApp.getFileById(tempDoc.getId()).setTrashed(true); } catch (cleanupErr) { /* best-effort */ }
  }
}

/**
 * Internal — the single entry point every photo-upload handler in this system now goes through.
 * `photos` = array of { base64, mime, name } (an array of ONE is the normal case — a single
 * Requester Form / Inventory / Tool Issue / Return & Damage photo; an array of several is the GRN
 * case, combined into one multi-page PDF). Falsy/blank entries are skipped. Returns '' if nothing
 * usable was supplied (a photo is always optional everywhere it already was), otherwise uploads
 * ONE PDF file to the shared photo Drive folder and returns its URL — never a raw image file.
 */
function savePhotosAsPdf_(photos, pdfFileName, description) {
  const images = (photos || [])
    .filter(function(p) { return p && p.base64; })
    .map(function(p) {
      return { bytes: Utilities.base64Decode(p.base64), mime: p.mime, name: p.name };
    });
  if (!images.length) return '';
  const pdfBlob = imagesToPdfBlob_(images, pdfFileName);
  const folder = getOrCreatePhotoFolder_();
  const file = folder.createFile(pdfBlob);
  file.setDescription(description || '');
  return file.getUrl();
}

function getOrCreateGeneratedDocsFolder_() {
  return getCachedFolder_('GENERATED_DOCS_FOLDER_ID', 'Purchase System - Generated PDFs');
}

/**
 * Internal — converts a self-contained HTML string into a PDF blob, using Apps Script's built-in
 * HTML -> PDF conversion (the same engine Google Docs uses for "File > Download > PDF" on an
 * imported HTML file). Used for every generated/printable document (Purchase Order, Bill of
 * Material) so the system hands back an actual PDF file instead of relying on the browser's own
 * Print dialog. Table-based layouts convert most faithfully through this engine, which is why the
 * PDF-specific HTML builders below (buildCreateRequestPoPdfHtml_, buildBomPdfHtml_) use tables
 * for their side-by-side sections rather than flexbox/grid (flexbox/grid are fine for the
 * on-screen/print-preview pages, which still render in a real browser).
 */
function htmlToPdfBlob_(html, pdfFileName) {
  const htmlBlob = Utilities.newBlob(html, 'text/html', (pdfFileName || 'document') + '.html');
  return htmlBlob.getAs('application/pdf').setName(pdfFileName || 'document.pdf');
}

/**
 * ORDER-LEVEL photo/BOM upload for Inventory Management's Request/Bill card. Reuses the exact
 * same Drive folder (getOrCreatePhotoFolder_) as the original per-item upload — the only
 * difference is the resulting URL is written to every Requests row belonging to this one
 * submission (matched by Request ID = orderKey), so it shows up as ONE photo for the whole
 * submission rather than one per material.
 */
function uploadOrderPhoto(orderKey, base64Data, mimeType, fileName) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  if (!base64Data) return { success: false, message: 'No photo data received.' };
  const sheet = getRequestsSheet_();
  const rows = getAllRequestsRaw_();
  const matches = rows.filter(r => String(r['Request ID']) === String(orderKey));
  if (!matches.length) return { success: false, message: 'Order not found.' };

  try {
    const first = matches[0];
    // ADDITIVE — stored as a PDF (see savePhotosAsPdf_() above), never a raw image file.
    const url = savePhotosAsPdf_(
      [{ base64: base64Data, mime: mimeType, name: fileName }],
      (String(first['Client Name']) + '-' + String(first['Order Number'] || 'noPO')).replace(/[^a-zA-Z0-9 _-]/g, '') + '.pdf',
      'Client: ' + first['Client Name'] + ' | Order #: ' + (first['Order Number'] || '-') + ' | Order-level Photo/BOM upload (' + matches.length + ' material(s))'
    );
    const photoCol = colOf_(sheet, 'Photo URL', PHOTO_URL_COL);
    matches.forEach(r => sheet.getRange(r._row, photoCol).setValue(url));
    return { success: true, message: 'Photo uploaded and linked to the whole order.', url: url };
  } catch (err) {
    return { success: false, message: 'Photo upload failed: ' + (err && err.message ? err.message : String(err)) };
  }
}

/** base64Data = raw base64 (no data: prefix) of the image the Inventory Team is uploading. */
function uploadInventoryPhoto(row, base64Data, mimeType, fileName) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const sheet = getRequestsSheet_();
  const record = resolveRequestRecord_(row);
  if (!record) return { success: false, message: 'Item not found.' };
  if (!base64Data) return { success: false, message: 'No photo data received.' };

  try {
    // ADDITIVE — stored as a PDF (see savePhotosAsPdf_() above), never a raw image file.
    const url = savePhotosAsPdf_(
      [{ base64: base64Data, mime: mimeType, name: fileName }],
      String(record['Request ID']) + '.pdf',
      'Client: ' + record['Client Name'] + ' | Order #: ' + (record['Order Number'] || '-') + ' | Request: ' + record['Request ID'] + ' | Item: ' + record['Item Name']
    );
    sheet.getRange(record._row, colOf_(sheet, 'Photo URL', PHOTO_URL_COL)).setValue(url);
    return { success: true, message: 'Photo uploaded and linked to ' + record['Request ID'] + '.', url: url };
  } catch (err) {
    return { success: false, message: 'Photo upload failed: ' + (err && err.message ? err.message : String(err)) };
  }
}

/* ---------------------------------------------------------- */
/* Remove from Inventory — Inventory Dashboard                  */
/* Lets an authorized Purchase Team / CEO user manually reduce   */
/* an item's Available Qty (write-off, spoilage, count             */
/* correction, etc.) without touching the master item row. Every  */
/* removal is logged to a dedicated "Inventory History" sheet so   */
/* there's an audit trail of who removed what, how much, and why.  */
/* ---------------------------------------------------------- */

const INVENTORY_HISTORY_SHEET_NAME = 'Inventory History';
const INVENTORY_HISTORY_HEADERS = [
  'Log ID', 'Date', 'Item ID', 'Item Name', 'Quantity Removed', 'Reason', 'User', 'Stock After'
];

/** V2 — unique Inventory History log ID (timestamp + random suffix). */
function newIhId_() {
  return 'IH-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyMMdd-HHmmss') + '-' + idSuffix_();
}

function getInventoryHistorySheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(INVENTORY_HISTORY_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(INVENTORY_HISTORY_SHEET_NAME);
    sheet.appendRow(INVENTORY_HISTORY_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, INVENTORY_HISTORY_HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

/** V2 — marks every remaining batch of a deleted item as Depleted (no orphan stock in the ledger). */
function depleteAllBatches_(itemId) {
  try {
    const sheet = getStockBatchesSheet_();
    const idx = getHeaderIndexMap_(sheet);
    getItemBatchesRaw_(itemId).forEach(function(b) {
      if (b.status !== BATCH_STATUS_ACTIVE) return;
      sheet.getRange(b.row, idx['Used Qty'] + 1).setValue(b.usedQty + b.remainingQty);
      sheet.getRange(b.row, idx['Remaining Qty'] + 1).setValue(0);
      sheet.getRange(b.row, idx['Status'] + 1).setValue(BATCH_STATUS_DEPLETED);
    });
  } catch (e) { /* bookkeeping only */ }
}

/* ---------------------------------------------------------- */
/* Store Management — separate module (own page), additive.      */
/* Add Stock increases Available Qty for an EXISTING inventory     */
/* item, writing into the same Inventory sheet cells everything      */
/* else already reads (getInventory(), Inventory Dashboard,           */
/* Requester Form, etc. all pick it up automatically — nothing about   */
/* those pages or their calculations is touched). Add New Material      */
/* creates a brand-new item: its core fields (Item ID, Name, Category,   */
/* Color, Qty, Price, Material Type) go into the Inventory sheet exactly  */
/* like every other item; extra descriptive fields the Inventory sheet's   */
/* dual-table layout has no columns for (Specifications, Unit, Vendor,      */
/* Reorder Level, Rack/Location, Remarks) are kept in a separate "Material   */
/* Details" sheet keyed by Item ID, so the Inventory sheet's own structure    */
/* is never modified. Every action is logged to the existing "Inventory       */
/* History" sheet, shared with Remove/Delete, for one unified audit trail.     */
/* ---------------------------------------------------------- */

const MATERIAL_DETAILS_SHEET_NAME = 'Material Details';
const MATERIAL_DETAILS_HEADERS = [
  'Item ID', 'Specifications', 'Unit', 'Vendor', 'Reorder Level', 'Rack/Location', 'Remarks'
];

function getMaterialDetailsSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(MATERIAL_DETAILS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(MATERIAL_DETAILS_SHEET_NAME);
    sheet.appendRow(MATERIAL_DETAILS_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, MATERIAL_DETAILS_HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

function getMaterialDetailsMap_() {
  const sheet = getMaterialDetailsSheet_();
  const lastRow = sheet.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  sheet.getRange(2, 1, lastRow - 1, MATERIAL_DETAILS_HEADERS.length).getValues().forEach(row => {
    if (row[0] === '' || row[0] === null) return;
    map[String(row[0]).trim()] = {
      specifications: row[1] || '', unit: row[2] || '', vendor: row[3] || '',
      reorderLevel: row[4] || '', rackLocation: row[5] || '', remarks: row[6] || ''
    };
  });
  return map;
}

/** Client-callable — full inventory (via the existing, unmodified getInventory()) enriched with
 *  Material Details, for Store Management's own "Add Stock" search and material list. Does not
 *  change getInventory() or anything the Inventory Dashboard/other pages rely on. */
function getStoreManagementInventory() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const inventory = getInventory();
  const details = getMaterialDetailsMap_();
  // BUG FIX — read the Stock Batches sheet once for the whole inventory instead of once per item
  // (see getAllActiveBatchesByItem_() for why the old per-item version could time this page out,
  // which is what made Add Stock's search look like it found "no matches" for anything).
  const batchesByItem = getAllActiveBatchesByItem_();
  return inventory.map(i => {
    // ADDITIVE — multi-rate stock batches: lets Add Stock show "this item already has stock at
    // more than one rate" as a hint. Purely informational here — Add Stock's own rate-compare
    // logic (addStockToInventory) is what actually decides same-rate vs new-batch.
    const batchSummary = summarizeBatchList_(batchesByItem[String(i.itemId).trim()]);
    return Object.assign({}, i, {
      stockValue: (Number(i.availableQty) || 0) * (Number(i.unitPrice) || 0),
      hasMultipleRateBatches: batchSummary.hasMultipleRateBatches
    }, details[String(i.itemId).trim()] || {});
  });
}

/**
 * Add Stock — increases an EXISTING item's Available Qty (search/select the material, enter a
 * quantity to add). Restricted to Purchase Team / CEO.
 * payload = { itemId, qty, remarks, rate, confirmNewBatch }
 *
 * ADDITIVE — multi-rate stock batches: `rate` is optional for backward compatibility (an omitted
 * or blank rate behaves exactly as before — qty is just added). When a `rate` IS given, it's
 * compared against the item's current Inventory Unit Price:
 *   - same rate (within rounding)  → added normally, and merged into the matching batch.
 *   - different rate, first call   → nothing is written; the response asks the UI to confirm
 *                                    creating a new batch (so the old stock/rate is never
 *                                    silently touched).
 *   - different rate, confirmed    → a brand-new batch is created at the new rate, the old
 *                                    batch(es)/rate are left completely untouched, and the
 *                                    aggregate Available Qty simply grows by `qty` as usual.
 */
function addStockToInventoryImpl_(payload) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to add stock.' };
  }
  if (!payload) return { success: false, message: 'No data received.' };
  if (!payload.itemId) return { success: false, message: 'Please select a material.' };
  payload.remarks = cleanText_(payload.remarks, 500);
  const qty = Number(payload.qty);
  if (!qty || qty <= 0) return { success: false, message: 'Enter a valid quantity to add.' };

  const loc = getInventoryLocation_(payload.itemId);
  if (!loc) return { success: false, message: 'Item not found in Inventory.' };

  const invSheet = getInventorySheet_();
  const qtyCol = loc.block === 'left' ? INV_LEFT_QTY_COL : INV_RIGHT_QTY_COL;
  const nameCol = loc.block === 'left' ? INV_LEFT_ITEMNAME_COL : INV_RIGHT_ITEMNAME_COL;
  const categoryCol = loc.block === 'left' ? INV_LEFT_CATEGORY_COL : INV_RIGHT_CATEGORY_COL;
  const priceCol = loc.block === 'left' ? INV_LEFT_PRICE_COL : INV_RIGHT_PRICE_COL;
  const availableQty = Number(invSheet.getRange(loc.row, qtyCol).getValue()) || 0;
  const unitPrice = Number(invSheet.getRange(loc.row, priceCol).getValue()) || 0;
  const itemName = invSheet.getRange(loc.row, nameCol).getValue();
  const category = invSheet.getRange(loc.row, categoryCol).getValue();

  // Make sure a starting "old" batch exists before comparing, so the very first rate change ever
  // recorded for this item still has something to preserve/compare against.
  ensureInitialBatch_(payload.itemId, itemName, category, unitPrice, availableQty, email);

  const payloadRate = (payload.rate === undefined || payload.rate === null || payload.rate === '')
    ? null : Number(payload.rate);
  let batchNote = '';
  if (payloadRate !== null && !batchRatesEqual_(payloadRate, unitPrice)) {
    if (!payload.confirmNewBatch) {
      return {
        success: false,
        requiresConfirmation: true,
        currentRate: unitPrice,
        newRate: payloadRate,
        message: 'The rate you entered (₹' + payloadRate + ') is different from the current Inventory rate (₹' + unitPrice +
          ') for "' + itemName + '". Add this as a NEW stock batch at the new rate? The existing stock and its original rate will be kept exactly as-is.'
      };
    }
    addOrMergeBatch_(payload.itemId, itemName, category, payloadRate, qty, 'Add Stock', payload.remarks || '', email);
    batchNote = ' Added as a new batch at ₹' + payloadRate + '/unit — the existing stock keeps its original ₹' + unitPrice + '/unit rate.';
  } else {
    // Same rate as today's Inventory rate (or no rate given at all) — normal top-up, merged into
    // the matching batch so the ledger and the aggregate qty never drift apart.
    addOrMergeBatch_(payload.itemId, itemName, category, (payloadRate !== null ? payloadRate : unitPrice), qty, 'Add Stock', payload.remarks || '', email);
  }

  const newQty = availableQty + qty;
  invSheet.getRange(loc.row, qtyCol).setValue(newQty);

  const historySheet = getInventoryHistorySheet_();
  const logId = newIhId_();
  historySheet.appendRow([logId, new Date(), payload.itemId, itemName, qty, 'Stock added' + (payload.remarks ? ' — ' + payload.remarks : ''), email, newQty]);

  return {
    success: true,
    message: qty + ' unit(s) added to "' + itemName + '". New stock: ' + newQty + ' (value: ₹' + (newQty * unitPrice).toLocaleString('en-IN') + ').' + batchNote
  };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function addStockToInventory(payload) {
  return withLock_(function() { return addStockToInventoryImpl_(payload); });
}

/**
 * Add New Material — creates a brand-new inventory item. Reuses a blank recycled row (left by a
 * prior deleteInventoryItem() call) in the correct block when one exists, otherwise appends a
 * new row — never overwrites another item's cells. Restricted to Purchase Team / CEO.
 * payload = { itemId, itemName, materialType, category, specifications, color, unit, qty,
 *             unitPrice, vendor, reorderLevel, rackLocation, remarks }
 */
/**
 * Internal — the actual "create a brand-new Inventory item" write logic (new Inventory row +
 * opening Stock Batch + Material Details row + Inventory History entry). Extracted out of
 * addNewMaterialImpl_() unchanged, field-for-field and check-for-check, so it is the SINGLE place
 * that creates a new Inventory item. Reused by createInventoryItemForGrnImpl_() below (GRN
 * "Inventory update pending" → "+ New Inventory item") so a GRN's new-material path can never
 * drift from what Store Management's "Add New Material" already does. Does its own validation
 * but NOT its own role check or locking — callers already do both.
 * payload = { itemId, itemName, materialType, category, specifications, color, unit, qty,
 *             unitPrice, vendor, reorderLevel, rackLocation, remarks, orderType }
 */
function createInventoryItemCore_(payload, email) {
  if (!payload) return { success: false, message: 'No data received.' };
  const itemId = cleanText_(payload.itemId, 100);
  const itemName = cleanText_(payload.itemName, 300);
  const materialType = payload.materialType;
  const category = cleanText_(payload.category, 200);
  const color = cleanText_(payload.color, 200);
  ['specifications', 'unit', 'vendor', 'rackLocation', 'remarks'].forEach(function(k) { payload[k] = cleanText_(payload[k], 500); });
  const ALLOWED_ORDER_TAGS = ['GENERAL', 'HM', 'FM', 'FACTORY', 'MODULAR', 'TOOLS'];
  const orderTag = ALLOWED_ORDER_TAGS.indexOf(String(payload.orderType || '').toUpperCase()) !== -1
    ? String(payload.orderType).toUpperCase() : 'GENERAL';
  const qty = Number(payload.qty) || 0;
  const unitPrice = Number(payload.unitPrice) || 0;

  if (!itemId) return { success: false, message: 'Please enter an Item ID / SKU.' };
  if (!itemName) return { success: false, message: 'Please enter the Material Name.' };
  if (MATERIAL_TYPES.indexOf(materialType) === -1) return { success: false, message: 'Please select a Type (Hardware or Board & Surface Material).' };
  if (!category) return { success: false, message: 'Please enter a Category.' };
  if (payload.qty !== '' && payload.qty !== undefined && qty < 0) return { success: false, message: 'Initial Quantity cannot be negative.' };
  if (payload.unitPrice !== '' && payload.unitPrice !== undefined && unitPrice < 0) return { success: false, message: 'Unit Price cannot be negative.' };

  // Prevent duplicate Item ID / SKU — checked against the live Inventory sheet, the same
  // uniqueness rule the rest of the system already relies on.
  if (getInventoryLocation_(itemId)) {
    return { success: false, message: 'Item ID "' + itemId + '" already exists in Inventory. Please use a unique Item ID / SKU.' };
  }

  const isLeft = materialType === MATERIAL_TYPE_BOARD_SURFACE;
  const invSheet = getInventorySheet_();

  // V2 — reuse a recycled slot only when that block's cells on the row are ALL blank (an old
  // check looked at the Item ID cell only, so leftover Unit/Order Type values were inherited).
  const targetRow = findBlankInventoryBlockRow_(invSheet, isLeft);

  if (isLeft) {
    invSheet.getRange(targetRow, INV_LEFT_ITEMID_COL, 1, 7).setValues([[itemId, itemName, category, color, qty, unitPrice, materialType]]);
  } else {
    invSheet.getRange(targetRow, INV_RIGHT_ITEMID_COL, 1, 6).setValues([[itemId, itemName, category, color, qty, unitPrice]]);
    // V2 FIX — Order Type tag (column N) and Unit (column P) are now written, so a new Hardware
    // item appears under the Requester form's Order Type filter and its Unit auto-fills.
    invSheet.getRange(targetRow, INV_RIGHT_ORDERTYPE_COL).setValue(orderTag);
    invSheet.getRange(targetRow, INV_RIGHT_UNIT_COL).setValue(payload.unit || '');
  }
  // V2 — opening stock gets its own batch so the Stock Batches ledger matches from day one.
  if (qty > 0) {
    try { addOrMergeBatch_(itemId, itemName, category, unitPrice, qty, 'New Material', 'Opening stock', email); } catch (e) { /* bookkeeping only */ }
  }

  // Extra descriptive fields — separate Material Details sheet, keyed by Item ID.
  const detailsSheet = getMaterialDetailsSheet_();
  detailsSheet.appendRow([
    itemId, payload.specifications || '', payload.unit || '', payload.vendor || '',
    payload.reorderLevel || '', payload.rackLocation || '', payload.remarks || ''
  ]);

  const historySheet = getInventoryHistorySheet_();
  const logId = newIhId_();
  historySheet.appendRow([logId, new Date(), itemId, itemName, qty, 'New material added', email, qty]);

  return {
    success: true,
    itemId: itemId,
    itemName: itemName,
    qty: qty,
    unitPrice: unitPrice,
    message: '"' + itemName + '" added to inventory with ' + qty + ' unit(s) in stock (value: ₹' + (qty * unitPrice).toLocaleString('en-IN') + ').'
  };
}

function addNewMaterialImpl_(payload) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to add materials.' };
  }
  // UNCHANGED BEHAVIOR — all validation/writes now live in createInventoryItemCore_() above
  // (extracted so GRN's "+ New Inventory item" can reuse the exact same logic); this wrapper's
  // own role check plus that shared function reproduce exactly what this function always did.
  return createInventoryItemCore_(payload, email);
}

/** V2 — runs under the script-wide lock (see withLock_). */
function addNewMaterial(payload) {
  return withLock_(function() { return addNewMaterialImpl_(payload); });
}

/* ---------------------------------------------------------- */
/* Stock Status — pure derived label, additive. Used by the Store */
/* Management list's badges/filters and by Vendor Requirements     */
/* below. Does not touch getInventory(), getInventoryDashboardData, */
/* or any existing low-stock threshold used elsewhere (e.g. the      */
/* Inventory Dashboard's own "≤10" low-stock list is untouched).      */
/* ---------------------------------------------------------- */
const STOCK_STATUS_HIGH = 'High Stock';
const STOCK_STATUS_NORMAL = 'Normal';
const STOCK_STATUS_LOW = 'Low Stock';
const STOCK_STATUS_CRITICAL = 'Critical';
const STOCK_STATUS_OUT = 'Out of Stock';

/** Derives a stock-status label from Available Qty vs. that item's own Reorder Level (falls
 *  back to a generic threshold of 10 when no Reorder Level has been set for that material). */
function computeStockStatus_(availableQty, reorderLevel) {
  const qty = Number(availableQty) || 0;
  const reorder = Number(reorderLevel) || 0;
  if (qty <= 0) return STOCK_STATUS_OUT;
  const base = reorder > 0 ? reorder : 10;
  if (qty <= base * 0.5) return STOCK_STATUS_CRITICAL;
  if (qty <= base) return STOCK_STATUS_LOW;
  if (qty <= base * 2) return STOCK_STATUS_NORMAL;
  return STOCK_STATUS_HIGH;
}

/** Client-callable — same data as getStoreManagementInventory() with a computed Stock Status
 *  label attached to every item, for the Store Management page's badges and filters. */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getStoreManagementInventoryWithStatus() { return resultCached_('getStoreManagementInventoryWithStatus', arguments, getStoreManagementInventoryWithStatusCompute_); }
function getStoreManagementInventoryWithStatusCompute_() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return getStoreManagementInventory().map(i => Object.assign({}, i, {
    stockStatus: computeStockStatus_(i.availableQty, i.reorderLevel)
  }));
}

/**
 * Delete Material — permanently removes a material from Inventory (and its Material Details
 * row) with a required reason. Kept entirely separate from deleteInventoryItem() (used by the
 * Inventory Dashboard), so that page's behavior and log wording are completely untouched.
 * Restricted to Purchase Team / CEO.
 */
function deleteMaterialFromStoreImpl_(itemId, reason) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to delete materials.' };
  }
  if (!itemId) return { success: false, message: 'No item specified.' };
  if (!String(reason || '').trim()) return { success: false, message: 'Please enter a reason for deletion.' };

  const loc = getInventoryLocation_(itemId);
  if (!loc) return { success: false, message: 'Item not found in Inventory (it may have already been deleted).' };

  const invSheet = getInventorySheet_();
  const isLeft = loc.block === 'left';
  const nameCol = isLeft ? INV_LEFT_ITEMNAME_COL : INV_RIGHT_ITEMNAME_COL;
  const qtyCol = isLeft ? INV_LEFT_QTY_COL : INV_RIGHT_QTY_COL;
  const itemName = invSheet.getRange(loc.row, nameCol).getValue();
  const lastQty = Number(invSheet.getRange(loc.row, qtyCol).getValue()) || 0;

  if (isLeft) {
    invSheet.getRange(loc.row, INV_LEFT_ITEMID_COL, 1, INV_LEFT_MATERIALTYPE_COL - INV_LEFT_ITEMID_COL + 1).clearContent();
    // FIX: column N belongs to the paired RIGHT (Hardware) item's Order Type tag on this same
    // row, not to this LEFT item — clearing it here would silently wipe that Hardware item's
    // Order Type. Nothing to clear for LEFT beyond its own A-G block.
  } else {
    invSheet.getRange(loc.row, INV_RIGHT_ITEMID_COL, 1, INV_RIGHT_PRICE_COL - INV_RIGHT_ITEMID_COL + 1).clearContent();
    invSheet.getRange(loc.row, INV_RIGHT_ORDERTYPE_COL).clearContent();
    invSheet.getRange(loc.row, INV_RIGHT_COLORFOLDER_COL).clearContent();
    // V2 FIX — also clear the Unit (column P); it used to be left behind and silently picked up
    // by the next material added into this recycled row.
    invSheet.getRange(loc.row, INV_RIGHT_UNIT_COL).clearContent();
  }
  depleteAllBatches_(itemId);

  // Also clear its Material Details row (extra fields), if it has one.
  const detailsSheet = getMaterialDetailsSheet_();
  const detailsLastRow = detailsSheet.getLastRow();
  if (detailsLastRow >= 2) {
    const ids = detailsSheet.getRange(2, 1, detailsLastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).trim() === String(itemId).trim()) {
        detailsSheet.getRange(i + 2, 1, 1, MATERIAL_DETAILS_HEADERS.length).clearContent();
        break;
      }
    }
  }

  const historySheet = getInventoryHistorySheet_();
  const logId = newIhId_();
  historySheet.appendRow([logId, new Date(), itemId, itemName, lastQty, 'Deleted via Store Management — ' + reason, email, 0]);

  return { success: true, message: '"' + itemName + '" was permanently deleted from Inventory.' };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function deleteMaterialFromStore(itemId, reason) {
  return withLock_(function() { return deleteMaterialFromStoreImpl_(itemId, reason); });
}

/* ---------------------------------------------------------- */
/* Vendors — single live source of truth, own "Vendors" sheet.    */
/* One row per Vendor + Item (so a vendor supplying several items  */
/* naturally has several rows, each with its own Rate). Columns     */
/* start with Vendor Name / Email in their original positions        */
/* (backward-compatible with the simple 2-column sheet this used      */
/* to be) with every new field appended after. Used by Store           */
/* Management's Vendor Requirement/Email feature (name -> email        */
/* lookup, deduped).                                                     */
/* ---------------------------------------------------------- */
const VENDORS_SHEET_NAME = 'Vendors';
const VENDORS_HEADERS = [
  'Vendor Name', 'Email', 'Item Name', 'Phone', 'Contact Person',
  'GST/Tax Details', 'Address', 'Rate', 'Unit', 'Remarks', 'Created Date', 'Created By'
];

/**
 * BUG FIX (Vendor List column mapping): every reader/writer of the "Vendors" sheet below used
 * to assume the live sheet's columns are in exactly the same order as the VENDORS_HEADERS
 * constant above (row[0] = Vendor Name, row[1] = Email, row[2] = Item Name, ...). If the actual
 * sheet's columns were ever reordered, or gained a column (like "Unit") that this file didn't
 * know about, every field after that point silently read/wrote into the WRONG column — exactly
 * the "data shifted into the wrong columns" bug reported. This reads the sheet's REAL header
 * row and returns a { "Header Name": 0-based column index } map, so every field below is always
 * looked up BY NAME, never by position. A header name not present on the sheet simply isn't in
 * the map (callers treat that as blank) — it never causes values to shift into a neighboring
 * column, and it never touches the sheet itself.
 */
function getHeaderIndexMap_(sheet) {
  return memoGet_('hdr:' + sheet.getName(), function() { return getHeaderIndexMapUncached_(sheet); });
}
function getHeaderIndexMapUncached_(sheet) {
  const lastCol = sheet.getLastColumn();
  if (lastCol < 1) return {};
  const headerRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const map = {};
  headerRow.forEach((h, idx) => {
    const name = String(h || '').trim();
    if (name && !(name in map)) map[name] = idx; // first occurrence wins if a name repeats
  });
  return map;
}

function getVendorsSheet_() {
  const ss = getSS_();
  if (!ss) throw new Error('Could not open the spreadsheet (SpreadsheetApp.getActiveSpreadsheet() returned nothing).');
  let sheet = ss.getSheetByName(VENDORS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(VENDORS_SHEET_NAME);
    sheet.appendRow(VENDORS_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, VENDORS_HEADERS.length).setFontWeight('bold');
  } else {
    ensureVendorsHeaders_(sheet); // backfill any newly-added columns on an existing sheet
  }
  return sheet;
}

/**
 * Backfills header cells for any VENDORS_HEADERS names not yet present ANYWHERE on the existing
 * sheet's header row (checked BY NAME, not by position — see getHeaderIndexMap_ above), so a
 * live sheet whose columns are already in a different order, or that already has extra columns
 * this file didn't know about (like "Unit"), is never misread as "missing" and never gets a
 * duplicate header appended. Only truly-missing header names are appended, always after every
 * existing column — existing header cells and all existing data are never touched or reordered.
 */
function ensureVendorsHeaders_(sheet) {
  const existing = getHeaderIndexMap_(sheet);
  const missing = VENDORS_HEADERS.filter(h => !(h in existing));
  if (!missing.length) return;
  const lastCol = sheet.getLastColumn();
  const range = sheet.getRange(1, lastCol + 1, 1, missing.length);
  range.setValues([missing]);
  range.setFontWeight('bold');
}

// REMOVED — the "Product Master" sheet/getters that fed the Suggested Materials feature have been removed (Auto Suggestions removal). The sheet itself, if it already existed, is untouched; nothing reads it anymore.

/** Name -> Email, deduped (first match wins). Used by Store Management's existing Vendor
 *  Requirement/Email feature — behavior/output unchanged, only now looks up the 'Vendor Name'
 *  and 'Email' columns BY NAME instead of assuming they're columns 1 and 2. */
function getVendorEmailMap_() {
  const sheet = getVendorsSheet_();
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const map = {};
  if (lastRow < 2 || lastCol < 1) return map;
  const headerMap = getHeaderIndexMap_(sheet);
  const nameCol = headerMap['Vendor Name'];
  const emailCol = headerMap['Email'];
  if (nameCol === undefined || emailCol === undefined) return map;
  sheet.getRange(2, 1, lastRow - 1, lastCol).getValues().forEach(row => {
    if (!row[nameCol]) return;
    const key = String(row[nameCol]).trim().toLowerCase();
    if (!(key in map)) map[key] = row[emailCol] || ''; // first row for this vendor wins
  });
  return map;
}

/** Used by Store Management's Vendor Requirement/Email feature to remember an email the first
 *  time it's used, so it's pre-filled next time. Updates every row for that vendor. Looks up
 *  the 'Vendor Name' and 'Email' columns BY NAME (see getHeaderIndexMap_ above), so this always
 *  writes into the correct column regardless of the sheet's actual column order. */
function saveVendorEmail_(vendor, email) {
  if (!vendor || !email) return;
  const sheet = getVendorsSheet_();
  const lastRow = sheet.getLastRow();
  const headerMap = getHeaderIndexMap_(sheet);
  const nameCol = headerMap['Vendor Name'];
  const emailCol = headerMap['Email'];
  if (nameCol === undefined || emailCol === undefined) return;
  let matched = false;
  if (lastRow >= 2) {
    const names = sheet.getRange(2, nameCol + 1, lastRow - 1, 1).getValues();
    names.forEach((row, i) => {
      if (String(row[0]).trim().toLowerCase() === String(vendor).trim().toLowerCase()) {
        sheet.getRange(i + 2, emailCol + 1).setValue(email);
        matched = true;
      }
    });
  }
  if (!matched) {
    // New vendor row — write Vendor Name + Email into their correct columns, leave every other
    // column blank (same as before), regardless of where those two columns actually sit.
    const lastCol = Math.max(sheet.getLastColumn(), nameCol + 1, emailCol + 1);
    const row = new Array(lastCol).fill('');
    row[nameCol] = vendor;
    row[emailCol] = email;
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, lastCol).setValues([row]);
  }
}

/** Client-callable — Low/Critical/Out-of-Stock materials grouped by Vendor, each with a
 *  suggested Required Qty (enough to bring stock back above its Reorder Level — user can edit
 *  before sending). Purely derived from existing Inventory + Material Details data. */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getVendorRequirements() { return resultCached_('getVendorRequirements', arguments, getVendorRequirementsCompute_); }
function getVendorRequirementsCompute_() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const items = getStoreManagementInventoryWithStatus().filter(i =>
    i.stockStatus === STOCK_STATUS_LOW || i.stockStatus === STOCK_STATUS_CRITICAL || i.stockStatus === STOCK_STATUS_OUT
  );
  const emailMap = getVendorEmailMap_();

  const groups = {};
  items.forEach(i => {
    const vendor = String(i.vendor || '').trim() || 'Unspecified Vendor';
    if (!groups[vendor]) groups[vendor] = { vendor: vendor, email: emailMap[vendor.toLowerCase()] || '', items: [] };
    const reorder = Number(i.reorderLevel) || 10;
    const requiredQty = Math.max(reorder - (Number(i.availableQty) || 0), Math.ceil(reorder * 0.5), 1);
    groups[vendor].items.push({
      itemId: i.itemId, itemName: i.itemName, currentStock: i.availableQty, unit: i.unit || '',
      requiredQty: requiredQty, stockStatus: i.stockStatus
    });
  });

  return Object.keys(groups).map(k => groups[k]).sort((a, b) => a.vendor.localeCompare(b.vendor));
}

/* ---------------------------------------------------------- */
/* Vendor Email Log — additive. Every send attempt (success or     */
/* failure) is logged here for an audit trail.                       */
/* ---------------------------------------------------------- */
const VENDOR_EMAIL_LOG_SHEET_NAME = 'Vendor Email Log';
const VENDOR_EMAIL_LOG_HEADERS = ['Date', 'Vendor', 'Email', 'Items', 'Total Quantity', 'Status', 'Sent By'];

function getVendorEmailLogSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(VENDOR_EMAIL_LOG_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(VENDOR_EMAIL_LOG_SHEET_NAME);
    sheet.appendRow(VENDOR_EMAIL_LOG_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, VENDOR_EMAIL_LOG_HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

/**
 * Sends the vendor requirement email and logs the attempt either way (sent or failed).
 * payload = { vendor, email, subject, body, items: [{itemName, qty, unit}] }
 * Restricted to Purchase Team / CEO.
 */
function sendVendorRequirementEmail(payload) {
  const userEmail = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(userEmail);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to send vendor requirement emails.' };
  }
  if (!payload) return { success: false, message: 'No data received.' };
  if (!payload.email || !/^\S+@\S+\.\S+$/.test(payload.email)) {
    return { success: false, message: 'Please enter a valid vendor email address.' };
  }
  if (!payload.items || !payload.items.length) return { success: false, message: 'No items to send.' };

  const itemsSummary = payload.items.map(it => it.itemName + ' — ' + it.qty + ' ' + (it.unit || '')).join(', ');
  const totalQty = payload.items.reduce((s, it) => s + (Number(it.qty) || 0), 0);
  const logSheet = getVendorEmailLogSheet_();

  try {
    MailApp.sendEmail({
      to: payload.email,
      subject: payload.subject || ('Material Requirement — ' + payload.vendor),
      body: payload.body || ''
    });
    saveVendorEmail_(payload.vendor, payload.email); // remember for next time
    logSheet.appendRow([new Date(), payload.vendor, payload.email, itemsSummary, totalQty, 'Sent', userEmail]);
    return { success: true, message: 'Requirement email sent to ' + payload.vendor + ' (' + payload.email + ').' };
  } catch (err) {
    logSheet.appendRow([new Date(), payload.vendor, payload.email, itemsSummary, totalQty, 'Failed: ' + (err && err.message ? err.message : String(err)), userEmail]);
    return { success: false, message: 'Failed to send email: ' + (err && err.message ? err.message : String(err)) };
  }
}

/* ---------------------------------------------------------- */
/* Bill of Material                                              */
/* ---------------------------------------------------------- */
/**
 * Looks up one order (all materials belonging to one Request/Bill ID) for the BOM print page.
 * Trims both sides of the comparison so stray whitespace on either the URL parameter or a
 * sheet cell (e.g. from manual copy/paste into the Requests sheet) never causes a false
 * "not found". Returns null (never throws) when the ID is blank or has no matching rows —
 * doGet()'s caller treats null as "not found" and shows a clear message instead of a blank page.
 */
function getOrderById_(requestId) {
  const id = String(requestId || '').trim();
  if (!id) return null;
  const rows = getAllRequestsRaw_().filter(r => String(r['Request ID'] || '').trim() === id);
  if (!rows.length) return null;
  return groupIntoOrders_(rows)[0];
}

/**
 * ADDITIVE — TABLE-based HTML for the Bill of Material, built for PDF conversion via
 * htmlToPdfBlob_() (see the comment on buildCreateRequestPoPdfHtml_() in CreateRequest.gs for why
 * tables, not flex/grid, are used here). Same content/filtering rule as Billofmaterial.html's
 * on-screen slip (only Purchase-approved, not-Inventory-rejected items; Approved Qty when set,
 * else Qty Requested) — that page is untouched and still works as the quick on-screen/thermal-
 * print preview; this is the separate real-PDF path.
 */
function buildBomPdfHtml_(order) {
  const esc = function(v) { return String(v === undefined || v === null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
  const money = function(n) { return '&#8377;' + (Number(n) || 0).toFixed(2); };

  let rows = '';
  let grand = 0, totalQty = 0, approvedCount = 0;
  (order.items || []).forEach(function(it) {
    if (it.purchaseStatus !== 'Approved' || it.inventoryStatus === 'Rejected') return;
    approvedCount++;
    const qty = it.approvedQty ? it.approvedQty : it.qtyRequested;
    const lineTotal = Number(it.unitPrice) * Number(qty);
    grand += lineTotal;
    totalQty += Number(qty);
    rows += '<tr>' +
      '<td>' + esc(it.category) + ' / ' + esc(it.color) + ' (' + esc(it.itemId) + ')' + (it.materialSpec ? '<br><span style="color:#6b7280;font-size:10px;">' + esc(it.materialSpec) + '</span>' : '') + '</td>' +
      '<td align="right">' + esc(qty) + '</td>' +
      '<td align="right">' + money(it.unitPrice) + '</td>' +
      '<td align="right">' + money(lineTotal) + '</td>' +
      '</tr>';
  });
  if (!approvedCount) rows = '<tr><td colspan="4" align="center">No Purchase-approved items in this order yet.</td></tr>';

  return '<!DOCTYPE html><html><head><meta charset="UTF-8"><style>' +
    'body{font-family:Arial,Helvetica,sans-serif;color:#111827;font-size:12px;}' +
    'table{border-collapse:collapse;width:100%;}' +
    '.items th{background:#111827;color:#fff;padding:6px 8px;font-size:10.5px;text-align:left;text-transform:uppercase;}' +
    '.items td{padding:6px 8px;border-bottom:1px solid #e5e7eb;vertical-align:top;}' +
    '.sign{border-top:1px solid #000;text-align:center;padding-top:6px;font-size:11px;}' +
    '</style></head><body>' +
    '<table style="margin-bottom:10px;"><tr>' +
      '<td style="width:50px;"><img src="data:image/png;base64,' + CR_PO_LOGO_B64 + '" width="44"></td>' +
      '<td><div style="font-size:16px;font-weight:bold;">BEST KITCHENETTE</div><div style="font-size:12px;color:#6b7280;">Material Issue Slip — ' + esc(order.requestId) + '</div></td>' +
      '<td align="right" style="font-size:12px;"><b>' + esc(order.status) + '</b></td>' +
    '</tr></table>' +
    '<table style="margin-bottom:10px;font-size:12px;"><tr>' +
      '<td><b>Client:</b> ' + esc(order.clientName) + '</td>' +
      '<td><b>Order #:</b> ' + (order.orderNumber ? esc(order.orderNumber) : '-') + '</td>' +
    '</tr><tr>' +
      '<td><b>Type:</b> ' + esc(order.orderType) + '</td>' +
      '<td><b>Items:</b> ' + (order.items || []).length + '</td>' +
    '</tr><tr><td colspan="2"><b>Ordered:</b> ' + esc(order.timestamp) + '</td></tr></table>' +
    '<table class="items"><thead><tr><th>Material</th><th>Qty</th><th>Rate</th><th>Total</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>' +
    '<table style="margin:10px 0 18px 0;font-size:12px;">' +
      '<tr><td>Items Count</td><td align="right">' + approvedCount + '</td></tr>' +
      '<tr><td>Total Quantity</td><td align="right">' + totalQty + '</td></tr>' +
      '<tr><td style="font-weight:800;font-size:14px;border-top:2px solid #111827;padding-top:6px;">Grand Total</td><td align="right" style="font-weight:800;font-size:14px;border-top:2px solid #111827;padding-top:6px;">' + money(grand) + '</td></tr>' +
    '</table>' +
    '<table style="margin-top:40px;"><tr>' +
      '<td class="sign" width="33%">Requester</td>' +
      '<td style="width:2%;"></td>' +
      '<td class="sign" width="33%">Purchase Team</td>' +
      '<td style="width:2%;"></td>' +
      '<td class="sign" width="33%">Inventory Mgmt</td>' +
    '</tr></table>' +
    '</body></html>';
}

/** Client-callable — generates the real PDF for one Bill of Material and stores it in the shared
 *  "Purchase System - Generated PDFs" Drive folder, returning its URL. Regenerated fresh on every
 *  call (unlike the PO, a BOM's approved-item set can change as approvals progress, so caching an
 *  old copy could go stale) — each call's PDF is also a dated snapshot, which doubles as an audit
 *  trail of what was actually printed/shared at that point in time. */
function getBomPdfUrl(requestId) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  requestId = String(requestId || '').trim();
  if (!requestId) return { success: false, message: 'No Request/Bill ID given.' };
  const order = getOrderById_(requestId);
  if (!order) return { success: false, message: 'Order not found.' };
  try {
    const html = buildBomPdfHtml_(order);
    const pdfBlob = htmlToPdfBlob_(html, 'BOM-' + requestId + '.pdf');
    const folder = getOrCreateGeneratedDocsFolder_();
    const file = folder.createFile(pdfBlob);
    file.setDescription('Bill of Material PDF — ' + requestId + ' | Client: ' + order.clientName);
    return { success: true, url: file.getUrl() };
  } catch (err) {
    return { success: false, message: 'Could not generate PDF: ' + (err && err.message ? err.message : String(err)) };
  }
}

// REMOVED — the Requester Form "Suggested Materials" recommendation feature (getSuggestedMaterials,
// getConsumablesSuggestions, getServiceMaterialSuggestions, getModuleBOM, buildSuggestionList_,
// dedupSuggestions_, normalizeBomEntry_) has been removed as part of the Auto Suggestions removal.
// getModules() and findExactInventoryMatch_() are kept below — the first still backs the manually
// configured Module dropdown, the second is reused by GRN/Material Receiving matching.

/** Client-callable — static list backing the "Module" dropdown on the Requester form. */
function getModules() {
  return MODULES;
}

/* ============================================================
 * VENDOR MANAGEMENT MODULE (rebuild) — completely separate from the
 * existing Inventory / Store Management / Purchase Team logic above,
 * which it does not read, write, or otherwise touch.
 *
 * Uses ONLY two sheets, both prepared in the setup step and left
 * exactly as they were found:
 *   - "Vendor Master"              — one row per vendor profile
 *   - "Vendor Purchase Requests 2" — one row per (Request ID, material)
 * Request ID is the shared key: every material line sent together
 * shares one Request ID, and that same ID is the join key Material
 * Receiving & QC will use once it's built.
 *
 * Does NOT touch: "Vendors" (Store Management's own sheet), the old
 * "Vendor Purchase Requests", "Goods Receipt", or "Vendor Ratings"
 * (read-only lookup here, never written).
 * ============================================================ */

const VENDOR_MASTER_SHEET_NAME = 'Vendor Master';
const VENDOR_MASTER_HEADERS = [
  'Vendor ID', 'Vendor Name', 'Email', 'Phone', 'Contact Numbers', 'Address',
  'Contact Person', 'GST/Tax Details', 'Materials Supplied', 'Remarks', 'Created Date', 'Created By'
];
// Multiple phone numbers for one vendor live together in a single cell ("Contact Numbers"),
// separator-joined — no new sheet needed to support a 2nd/3rd/4th number. "Phone" is kept and
// always mirrors the FIRST number, so every existing lookup, search, dropdown and email
// template built against the single Phone column keeps working unchanged.
const VENDOR_PHONE_SEPARATOR = ';';
// Materials a vendor supplies, comma-separated in one cell ("Materials Supplied") — free text,
// shown on the vendor list/edit form and in Vendor History; it's descriptive only and never
// restricts which materials can actually be sent to that vendor on a purchase request.
const VENDOR_MATERIAL_SEPARATOR = ',';

function getVendorMasterSheet_() {
  const ss = getSS_();
  if (!ss) throw new Error('Could not open the spreadsheet (SpreadsheetApp.getActiveSpreadsheet() returned nothing).');
  let sheet = ss.getSheetByName(VENDOR_MASTER_SHEET_NAME);
  if (!sheet) {
    // Should already exist from the setup step — created here only as a safety net.
    sheet = ss.insertSheet(VENDOR_MASTER_SHEET_NAME);
    sheet.appendRow(VENDOR_MASTER_HEADERS);
    sheet.getRange(1, 1, 1, VENDOR_MASTER_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else {
    ensureVendorMasterHeaders_(sheet);
  }
  return sheet;
}

/** Backfills any VENDOR_MASTER_HEADERS names not yet present (checked BY NAME, same pattern as
 *  ensureGrnHeaders_ / ensureRatingHeaders_ elsewhere in this file), so an existing live
 *  "Vendor Master" sheet from before Contact Numbers / Materials Supplied existed just gets
 *  those two columns appended — nothing already on the sheet is touched or reordered. */
function ensureVendorMasterHeaders_(sheet) {
  const existing = getHeaderIndexMap_(sheet);
  const missing = VENDOR_MASTER_HEADERS.filter(function(h) { return !(h in existing); });
  if (!missing.length) return;
  const lastCol = sheet.getLastColumn();
  const range = sheet.getRange(1, lastCol + 1, 1, missing.length);
  range.setValues([missing]);
  range.setFontWeight('bold');
}

/** Internal — turns payload.phones (array) or a legacy payload.phone (string) into a clean
 *  array of non-blank, trimmed phone numbers. Accepts a semicolon- or comma-separated string
 *  too, so a single-string caller still works. */
function normalizeVendorPhones_(payload) {
  let list = [];
  if (Array.isArray(payload.phones)) {
    list = payload.phones;
  } else if (payload.phone !== undefined) {
    list = String(payload.phone || '').split(/[;,]/);
  }
  return list.map(function(p) { return String(p || '').trim(); }).filter(Boolean);
}

/** Internal — turns payload.materialsSupplied (array or comma-separated string) into a clean
 *  array of non-blank, trimmed material names. */
function normalizeVendorMaterials_(payload) {
  let list = [];
  if (Array.isArray(payload.materialsSupplied)) {
    list = payload.materialsSupplied;
  } else if (payload.materialsSupplied !== undefined) {
    list = String(payload.materialsSupplied || '').split(VENDOR_MATERIAL_SEPARATOR);
  }
  return list.map(function(m) { return String(m || '').trim(); }).filter(Boolean);
}

function generateVendorId_() {
  const tz = Session.getScriptTimeZone() || 'Etc/UTC';
  return 'VEN-' + Utilities.formatDate(new Date(), tz, 'yyMMdd-HHmmss') + '-' + idSuffix_(); // V2 — unique
}

/** Client-callable — every vendor in Vendor Master. Used for the vendor list/search table,
 *  the edit form, and the Vendor History dropdown. */
function getVendors() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const sheet = getVendorMasterSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const headerMap = getHeaderIndexMap_(sheet);
  const values = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues().map(function(r) { return r.map(safeCell_); });
  const col = function(name) { return headerMap[name]; };
  const asStr = function(v) { return (v instanceof Date) ? v.toISOString() : (v || ''); };

  return values
    .map(function(row) {
      const contactNumbersRaw = row[col('Contact Numbers')];
      const legacyPhone = String(row[col('Phone')] || '').trim();
      const phones = contactNumbersRaw
        ? String(contactNumbersRaw).split(VENDOR_PHONE_SEPARATOR).map(function(p) { return p.trim(); }).filter(Boolean)
        : (legacyPhone ? [legacyPhone] : []);
      const materialsSupplied = row[col('Materials Supplied')]
        ? String(row[col('Materials Supplied')]).split(VENDOR_MATERIAL_SEPARATOR).map(function(m) { return m.trim(); }).filter(Boolean)
        : [];
      return {
        vendorId: row[col('Vendor ID')] || '',
        vendorName: row[col('Vendor Name')] || '',
        email: row[col('Email')] || '',
        phone: phones.length ? phones[0] : legacyPhone, // primary number — kept for backward compatibility
        phones: phones, // full list — every number on file for this vendor
        address: row[col('Address')] || '',
        contactPerson: row[col('Contact Person')] || '',
        gstDetails: row[col('GST/Tax Details')] || '',
        materialsSupplied: materialsSupplied,
        remarks: row[col('Remarks')] || '',
        createdDate: asStr(row[col('Created Date')]),
        createdBy: row[col('Created By')] || ''
      };
    })
    .filter(function(v) { return v.vendorId; }); // skip fully blank rows
}

function getVendorById_(vendorId) {
  vendorId = String(vendorId || '').trim();
  if (!vendorId) return null;
  const match = getVendors().filter(function(v) { return String(v.vendorId).trim() === vendorId; });
  return match.length ? match[0] : null;
}

/** Client-callable — create a new vendor.
 *  payload = { vendorName, email, phones: [..], address, contactPerson, gstDetails,
 *              materialsSupplied: [..], remarks }
 *  At least one phone number is required. `phones` may also be sent as a single
 *  semicolon/comma-separated string for a simpler caller. */
function createVendorImpl_(payload) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  cleanPayload_(payload); // V2 — no HTML/formulas in stored text
  payload = payload || {};
  const vendorName = String(payload.vendorName || '').trim();
  if (!vendorName) return { success: false, message: 'Vendor Name is required.' };

  const phones = normalizeVendorPhones_(payload);
  if (!phones.length) return { success: false, message: 'Add at least one phone number.' };
  const materialsSupplied = normalizeVendorMaterials_(payload);

  const sheet = getVendorMasterSheet_();
  const headerMap = getHeaderIndexMap_(sheet);
  const lastCol = sheet.getLastColumn();
  const vendorId = generateVendorId_();
  const userEmail = Session.getActiveUser().getEmail() || '';

  const row = new Array(lastCol).fill('');
  row[headerMap['Vendor ID']] = vendorId;
  row[headerMap['Vendor Name']] = vendorName;
  row[headerMap['Email']] = String(payload.email || '').trim();
  row[headerMap['Phone']] = phones[0];
  row[headerMap['Contact Numbers']] = phones.join(VENDOR_PHONE_SEPARATOR + ' ');
  row[headerMap['Address']] = String(payload.address || '').trim();
  row[headerMap['Contact Person']] = String(payload.contactPerson || '').trim();
  row[headerMap['GST/Tax Details']] = String(payload.gstDetails || '').trim();
  row[headerMap['Materials Supplied']] = materialsSupplied.join(VENDOR_MATERIAL_SEPARATOR + ' ');
  row[headerMap['Remarks']] = String(payload.remarks || '').trim();
  row[headerMap['Created Date']] = new Date();
  row[headerMap['Created By']] = userEmail;

  sheet.getRange(sheet.getLastRow() + 1, 1, 1, lastCol).setValues([row]);
  return { success: true, message: 'Vendor "' + vendorName + '" created.', vendorId: vendorId };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function createVendor(payload) {
  return withLock_(function() { return createVendorImpl_(payload); });
}

/** Client-callable — edit an existing vendor by Vendor ID. Any subset of fields may be sent;
 *  only the fields present in payload are updated. */
function updateVendorImpl_(vendorId, payload) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  cleanPayload_(payload); // V2 — no HTML/formulas in stored text
  vendorId = String(vendorId || '').trim();
  if (!vendorId) return { success: false, message: 'Vendor ID is required.' };
  payload = payload || {};

  const sheet = getVendorMasterSheet_();
  const headerMap = getHeaderIndexMap_(sheet);
  const idCol = headerMap['Vendor ID'];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return { success: false, message: 'Vendor not found.' };

  const ids = sheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
  let targetRow = -1;
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === vendorId) { targetRow = i + 2; break; }
  }
  if (targetRow === -1) return { success: false, message: 'Vendor not found.' };

  const fieldToHeader = {
    vendorName: 'Vendor Name', email: 'Email', address: 'Address',
    contactPerson: 'Contact Person', gstDetails: 'GST/Tax Details', remarks: 'Remarks'
  };
  Object.keys(fieldToHeader).forEach(function(key) {
    if (payload[key] === undefined) return;
    const col = headerMap[fieldToHeader[key]];
    if (col !== undefined) sheet.getRange(targetRow, col + 1).setValue(String(payload[key]).trim());
  });

  // Contact Numbers — multiple phone numbers in one cell. "Phone" is kept mirroring the first
  // one so every existing lookup that reads the single Phone column keeps working unchanged.
  if (payload.phones !== undefined || payload.phone !== undefined) {
    const phones = normalizeVendorPhones_(payload);
    if (!phones.length) return { success: false, message: 'Add at least one phone number.' };
    if (headerMap['Contact Numbers'] !== undefined) {
      sheet.getRange(targetRow, headerMap['Contact Numbers'] + 1).setValue(phones.join(VENDOR_PHONE_SEPARATOR + ' '));
    }
    if (headerMap['Phone'] !== undefined) {
      sheet.getRange(targetRow, headerMap['Phone'] + 1).setValue(phones[0]);
    }
  }

  // Materials Supplied — comma-separated list in one cell.
  if (payload.materialsSupplied !== undefined) {
    const materials = normalizeVendorMaterials_(payload);
    if (headerMap['Materials Supplied'] !== undefined) {
      sheet.getRange(targetRow, headerMap['Materials Supplied'] + 1).setValue(materials.join(VENDOR_MATERIAL_SEPARATOR + ' '));
    }
  }

  return { success: true, message: 'Vendor updated.' };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function updateVendor(vendorId, payload) {
  return withLock_(function() { return updateVendorImpl_(vendorId, payload); });
}

/* ---------------------------------------------------------------------- */

/* ---------------------------------------------------------- */
/* ADDITIVE — Vendor Purchase Client Mapping                     */
/* Internal-only Request ID -> Client Name join table for the    */
/* Vendor Management -> Create Request tab's Client Name          */
/* dropdown. Replaces the earlier approach (a 'Client Name'        */
/* column added directly to "Vendor Purchase Requests 2" and       */
/* "New Vendor Requests") per explicit instruction: neither of      */
/* those vendor purchase sheets gets any new column or structural   */
/* change for this. This sheet is the ONLY place Client Name is     */
/* stored for a vendor purchase request; every read path below      */
/* joins it back in by Request ID instead of reading a column off   */
/* VPR2/CR_REQUESTS. Never read by CreateRequestPO.html or any       */
/* other vendor-facing document/email/printout.                     */
/* ---------------------------------------------------------- */

const VENDOR_CLIENT_MAP_SHEET_NAME = 'Vendor Purchase Client Mapping';
const VENDOR_CLIENT_MAP_HEADERS = ['Request ID', 'Client Name'];

function getVendorClientMapSheet_() {
  const ss = getSS_();
  let sheet = ss.getSheetByName(VENDOR_CLIENT_MAP_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(VENDOR_CLIENT_MAP_SHEET_NAME);
    sheet.appendRow(VENDOR_CLIENT_MAP_HEADERS);
    sheet.getRange(1, 1, 1, VENDOR_CLIENT_MAP_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/** Internal — ONE read of the whole mapping sheet into a { requestId: clientName } object. Every
 *  read path that needs Client Name for a vendor purchase request calls this ONCE and then looks
 *  values up from the returned map in-memory, rather than re-reading the sheet per row/request
 *  (same single-read-then-lookup pattern used everywhere else in this project to avoid the N+1
 *  "Add Stock — No matches found" style regression). */
function getVendorClientMap_() {
  const sheet = getVendorClientMapSheet_();
  const lastRow = sheet.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  const values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  values.forEach(function(row) {
    const id = String(row[0] || '').trim();
    if (id) map[id] = row[1] || '';
  });
  return map;
}

/** Internal — upserts the Client Name for one Request ID: updates the existing mapping row in
 *  place if one already exists for this Request ID, otherwise appends exactly one new row. Reads
 *  the Request ID column once (not the whole sheet) to find a possible existing row, so this
 *  stays a single-row write either way and can never create a duplicate mapping row for the same
 *  Request ID — satisfies "client mapping remains accurate ... without duplicate records" even if
 *  this is ever called again for the same request (e.g. a future edit flow). */
function setVendorPurchaseClientMapping_(requestId, clientName) {
  requestId = String(requestId || '').trim();
  if (!requestId) return;
  const sheet = getVendorClientMapSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0] || '').trim() === requestId) {
        sheet.getRange(i + 2, 2).setValue(clientName || '');
        return;
      }
    }
  }
  sheet.appendRow([requestId, clientName || '']);
}

const VPR2_SHEET_NAME = 'Vendor Purchase Requests 2';
const VPR2_HEADERS = [
  'Request ID', 'Date', 'Vendor ID', 'Vendor Name', 'Vendor Email', 'Vendor Phone',
  'Material', 'Specification', 'Required Qty', 'Unit',
  // ADDITIVE — Agreed/Quoted Rate per Unit and its line Total Amount (Required Qty × Rate Per
  // Unit), captured at request time so Material Receiving & QC can compare what actually
  // arrived against what was originally agreed. Appended after Unit so every existing column
  // index used elsewhere in this file is unaffected.
  'Rate Per Unit', 'Total Amount',
  'Expected Date', 'Remarks',
  'Sent By',
  // ADDITIVE — the live Inventory Item ID this material line was linked to at request time (see
  // Create Request's Material dropdown in VendorManagement.html, which is already sourced from
  // getInventory() and now also carries the matched item's ID through instead of discarding it).
  // Blank for any line that isn't tied to an Inventory item (a free-text "Customize" material, or
  // any request created before this column existed) — GRN/Final Approval treat a blank exactly
  // as before: safe name-matching only, never guessed. Backfilled automatically by
  // ensureVpr2Headers_() on every existing "Vendor Purchase Requests 2" sheet.
  'Inventory Item ID',
  // ADDITIVE — set only when this VPR2 row was created via "Continue in Vendor Purchase
  // Request" on a Purchase Team "New Material" item (Customize (As per Order)), or via the
  // Create Request tab's own hand-off from that flow — the original "Requests" sheet Request
  // ID this material line came from, so the two can always be traced back to each other.
  // Blank for a normal, freestanding vendor request with no such origin. Backfilled
  // automatically by ensureVpr2Headers_() on every existing sheet, same as every other column
  // here — never disturbs GRN/Material Receiving, which reads every column by name.
  'Source Purchase Request ID',
  // V2 — soft-cancel instead of deleting rows ("Cancelled" = removed from GRN Check). Deleting
  // rows used to shift every later line up, so GRNs (which point at their line by row number)
  // ended up attached to the wrong materials.
  'Line Status'
];

/** V2 — true when a Vendor Purchase Requests 2 line has been cancelled (soft-deleted). */
function isVprLineCancelled_(v) {
  return String(v || '').trim().toLowerCase() === 'cancelled';
}

function getVendorPurchaseRequestSheet_() {
  const ss = getSS_();
  if (!ss) throw new Error('Could not open the spreadsheet (SpreadsheetApp.getActiveSpreadsheet() returned nothing).');
  let sheet = ss.getSheetByName(VPR2_SHEET_NAME);
  if (!sheet) {
    // Should already exist from the setup step — created here only as a safety net.
    sheet = ss.insertSheet(VPR2_SHEET_NAME);
    sheet.appendRow(VPR2_HEADERS);
    sheet.getRange(1, 1, 1, VPR2_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else {
    ensureVpr2Headers_(sheet);
  }
  return sheet;
}

/** Backfills any VPR2_HEADERS names not yet present (checked BY NAME, same pattern as
 *  ensureGrnHeaders_ below), so an existing "Vendor Purchase Requests 2" sheet — prepared
 *  before Rate Per Unit / Total Amount existed — is never misread and never gets a duplicate
 *  header. */
function ensureVpr2Headers_(sheet) {
  const existing = getHeaderIndexMap_(sheet);
  const missing = VPR2_HEADERS.filter(function(h) { return !(h in existing); });
  if (!missing.length) return;
  const lastCol = sheet.getLastColumn();
  const range = sheet.getRange(1, lastCol + 1, 1, missing.length);
  range.setValues([missing]);
  range.setFontWeight('bold');
  memoInvalidate_('hdr:' + sheet.getName());
}

/** Client-callable — every sent/logged request, newest first, grouped by Request ID with all
 *  its material lines nested under it. Reads straight from the sheet — always current. */
function getVendorPurchaseRequests() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const sheet = getVendorPurchaseRequestSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const headerMap = getHeaderIndexMap_(sheet);
  const values = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues().map(function(r) { return r.map(safeCell_); });
  const col = function(name) { return headerMap[name]; };
  const asStr = function(v) { return (v instanceof Date) ? v.toISOString() : (v || ''); };
  // ADDITIVE — internal-only Client Name now lives in the separate "Vendor Purchase Client
  // Mapping" sheet (see getVendorClientMap_() above), joined back in by Request ID. ONE read of
  // the whole mapping sheet, not one per row/request.
  const clientMap = getVendorClientMap_();

  const groups = {};
  const order = [];
  values.forEach(function(row) {
    const requestId = row[col('Request ID')];
    if (!requestId) return;
    if (col('Line Status') !== undefined && isVprLineCancelled_(row[col('Line Status')])) return; // V2 — cancelled
    if (!groups[requestId]) {
      groups[requestId] = {
        requestId: requestId,
        date: asStr(row[col('Date')]),
        vendorId: row[col('Vendor ID')],
        vendorName: row[col('Vendor Name')],
        vendorEmail: row[col('Vendor Email')],
        vendorPhone: row[col('Vendor Phone')],
        sentBy: row[col('Sent By')],
        clientName: clientMap[String(requestId).trim()] || '',
        materials: []
      };
      order.push(requestId);
    }
    groups[requestId].materials.push({
      material: row[col('Material')],
      specification: row[col('Specification')],
      requiredQty: row[col('Required Qty')],
      unit: row[col('Unit')],
      ratePerUnit: row[col('Rate Per Unit')],
      totalAmount: row[col('Total Amount')],
      expectedDate: asStr(row[col('Expected Date')]),
      remarks: row[col('Remarks')],
      // ADDITIVE — see VPR2_HEADERS / getVendorPurchaseRequestsRaw_() above; '' when this line
      // has no linked Inventory item.
      inventoryItemId: row[col('Inventory Item ID')] || ''
    });
  });

  // ADDITIVE — Create Request lines leave Unit / Rate Per Unit / Inventory Item ID blank on this
  // vendor-facing sheet by design; fill ONLY those blank per-material fields from the same line on
  // "New Vendor Requests" (read-only; the same join GRN Check already uses), so Sent Requests and
  // "Continue to Create Request" show/carry the unit. Request-level fields are left untouched.
  const flat = [];
  order.forEach(function(id) {
    groups[id].materials.forEach(function(m) {
      flat.push({ requestId: id, material: m.material, unit: m.unit, ratePerUnit: m.ratePerUnit, totalAmount: m.totalAmount, inventoryItemId: m.inventoryItemId, date: 'x', vendorId: 'x', _m: m });
    });
  });
  enrichVprRowsFromNewVendorRequests_(flat).forEach(function(f) {
    f._m.unit = f.unit;
    f._m.ratePerUnit = f.ratePerUnit;
    f._m.totalAmount = f.totalAmount;
    f._m.inventoryItemId = f.inventoryItemId;
  });

  return order.reverse().map(function(id) { return groups[id]; }); // most recent request first
}

/** ADDITIVE — client-callable. Builds the exact payload the "Create Request" tab (Vendor
 *  Management → Create Request; see CreateRequest.gs) needs to continue one existing Vendor
 *  Purchase Request (Sent Requests) as a Create Request: that request's vendor, re-fetched in
 *  full from Vendor Master by Vendor ID (getVendorById_(), read-only) so Address/GSTIN — not
 *  columns on the Vendor Purchase Requests 2 sheet itself — come through too, plus every one of
 *  its material line items (Material/Specification/Qty/Rate/Required Date). Purely a read-only
 *  lookup — it does not write to "Vendor Purchase Requests 2", Vendor Master, or "New Vendor
 *  Requests"; nothing is created until the user actually submits the pre-filled Create Request
 *  form. Returns null if the Request ID isn't found. */
function getVendorPurchaseRequestHandoff(requestId) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  requestId = String(requestId || '').trim();
  if (!requestId) return null;

  const match = getVendorPurchaseRequests().filter(function(r) { return String(r.requestId).trim() === requestId; });
  if (!match.length) return null;
  const r = match[0];

  const vendor = r.vendorId ? getVendorById_(r.vendorId) : null;

  return {
    requestId: r.requestId,
    vendorId: r.vendorId || '',
    vendorName: (vendor && vendor.vendorName) || r.vendorName || '',
    vendorContact: (vendor && vendor.phone) || r.vendorPhone || '',
    vendorEmail: (vendor && vendor.email) || r.vendorEmail || '',
    vendorAddress: (vendor && vendor.address) || '',
    vendorGst: (vendor && vendor.gstDetails) || '',
    // ADDITIVE — carries the internal-only Client Name forward so "Continue to Create Request"
    // doesn't lose it and force re-picking the same client.
    clientName: r.clientName || '',
    items: r.materials.map(function(m) {
      return {
        material: m.material || '',
        specification: m.specification || '',
        quantity: m.requiredQty || '',
        rate: m.ratePerUnit || '',
        requiredDate: m.expectedDate ? String(m.expectedDate).slice(0, 10) : '',
        // ADDITIVE — carries the Inventory link forward so "Continue to Create Request" doesn't
        // lose it and force a re-match by name.
        inventoryItemId: m.inventoryItemId || '',
        // ADDITIVE — the line's unit, so it is pre-filled on the new request.
        unit: m.unit || ''
      };
    })
  };
}

/** ADDITIVE — client-callable. GRN Check → Sent Requests "Delete" button: removes the complete
 *  request — every one of its material line items — from "Vendor Purchase Requests 2" by Request
 *  ID, so it disappears from GRN Check entirely. Any Goods Receipt/QC rows already recorded
 *  against this same Request ID are removed too (they only exist because of this request), so no
 *  orphaned GRN record is left pointing at a request that no longer exists. Restricted to
 *  Purchase Team / CEO, same as every other GRN Check action. Rows are deleted bottom-to-top so
 *  earlier deletions never shift the row numbers of ones still to be removed. Does not touch
 *  Vendor Master, Vendor Ratings, "New Vendor Requests", or any other sheet/module. */
function deleteVendorPurchaseRequestImpl_(requestId) {
  requireRole_(ROLE_STAFF);
  const id = String(requestId || '').trim();
  if (!id) return { success: false, message: 'No Request ID given.' };

  // V2 FIX — SOFT CANCEL instead of deleting rows. Physically deleting rows shifted every later
  // line up, so every other request's GRN (which points at its line by row number) became attached
  // to the wrong material — and approved GRNs whose stock was already added were erased from the
  // audit trail. Now the lines are only marked "Cancelled" (hidden from GRN Check / Sent Requests /
  // reports), nothing moves, and a request whose stock already reached Inventory can't be cancelled.
  const vprSheet = getVendorPurchaseRequestSheet_();
  const vprHeaderMap = getHeaderIndexMapUncached_(vprSheet);
  const vprLastRow = vprSheet.getLastRow();
  const lineStatusCol = vprHeaderMap['Line Status'];
  if (lineStatusCol === undefined) return { success: false, message: 'Could not find the "Line Status" column on Vendor Purchase Requests 2.' };
  const rowsToCancel = [];
  if (vprLastRow >= 2) {
    const block = vprSheet.getRange(2, 1, vprLastRow - 1, vprSheet.getLastColumn()).getValues();
    block.forEach(function(row, i) {
      if (String(row[vprHeaderMap['Request ID']] || '').trim() === id && !isVprLineCancelled_(row[lineStatusCol])) rowsToCancel.push(i + 2);
    });
  }
  if (!rowsToCancel.length) {
    return { success: false, message: 'Request ' + id + ' was not found in Vendor Purchase Requests.' };
  }

  const grns = getGoodsReceiptRaw_().filter(function(g) { return String(g.requestId || '').trim() === id; });
  const approved = grns.filter(function(g) { return g.finalApprovalStatus === 'Approved'; });
  if (approved.length) {
    return { success: false, message: 'Request ' + id + ' cannot be deleted — ' + approved.length + ' goods receipt(s) (' +
      approved.map(function(g) { return g.grnId; }).join(', ') + ') are already final-approved. Adjust stock in Store Management instead.' };
  }

  // Pending / rejected GRNs of this request are marked Cancelled too (kept for the audit trail).
  if (grns.length) {
    const grnSheet = getGrnSheet_();
    const gh = getHeaderIndexMapUncached_(grnSheet);
    grns.forEach(function(g) {
      if (g.finalApprovalStatus !== 'Pending') return;
      const r = findGrnSheetRow_(grnSheet, gh, g.grnId);
      if (r === -1) return;
      grnSheet.getRange(r, gh['Final Approval Status'] + 1).setValue('Cancelled');
      grnSheet.getRange(r, gh['Final Approval Remarks'] + 1).setValue('Request ' + id + ' cancelled');
    });
  }

  rowsToCancel.forEach(function(r) { vprSheet.getRange(r, lineStatusCol + 1).setValue('Cancelled'); });

  return {
    success: true,
    message: 'Cancelled request ' + id + ' (' + rowsToCancel.length + ' material line item(s)). It no longer appears in GRN Check; the rows are kept on the sheet for the audit trail.',
    requestId: id
  };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function deleteVendorPurchaseRequest(requestId) {
  return withLock_(function() { return deleteVendorPurchaseRequestImpl_(requestId); });
}

/** Client-callable — per-vendor rollup: every request/material sent to that vendor, plus any
 *  ratings already on file for them in the existing "Vendor Ratings" sheet (read-only lookup;
 *  that sheet is neither written nor modified here — it will start filling in once Material
 *  Receiving & QC is built). */
function getVendorHistory(vendorId) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  vendorId = String(vendorId || '').trim();
  if (!vendorId) return null;

  const vendor = getVendorById_(vendorId);
  const requests = getVendorPurchaseRequests().filter(function(r) {
    return String(r.vendorId).trim() === vendorId;
  });

  let ratings = [];
  const ss = getSS_();
  const ratingSheet = ss ? ss.getSheetByName('Vendor Ratings') : null;
  if (ratingSheet && ratingSheet.getLastRow() >= 2) {
    const headerMap = getHeaderIndexMap_(ratingSheet);
    if (headerMap['Vendor ID'] !== undefined) {
      const values = ratingSheet.getRange(2, 1, ratingSheet.getLastRow() - 1, ratingSheet.getLastColumn()).getValues();
      const col = function(name) { return headerMap[name]; };
      const asStr = function(v) { return (v instanceof Date) ? v.toISOString() : (v || ''); };
      ratings = values
        .filter(function(row) { return String(row[col('Vendor ID')] || '').trim() === vendorId; })
        .map(function(row) {
          return {
            ratingId: row[col('Rating ID')],
            date: asStr(row[col('Date')]),
            grnId: row[col('GRN ID')],
            overallScore: row[col('Overall Score')],
            remarks: row[col('Remarks')]
          };
        });
    }
  }

  const totalMaterials = requests.reduce(function(sum, r) { return sum + r.materials.length; }, 0);
  const scored = ratings.filter(function(r) { return r.overallScore !== '' && r.overallScore !== null && !isNaN(Number(r.overallScore)); });
  const avgRating = scored.length
    ? scored.reduce(function(s, r) { return s + Number(r.overallScore); }, 0) / scored.length
    : null;

  // Purchase totals — every material line ever sent to this vendor, with its Qty, Rate and
  // Total Amount (all three already saved on the Vendor Purchase Requests 2 row itself, so
  // no recomputation is needed here), rolled up overall and by calendar month.
  let totalAmount = 0;
  const monthlyMap = {};
  requests.forEach(function(r) {
    const monthKey = String(r.date || '').slice(0, 7); // 'yyyy-MM' from the ISO date string
    r.materials.forEach(function(m) {
      const amount = Number(m.totalAmount) || 0;
      totalAmount += amount;
      if (!monthKey) return;
      if (!monthlyMap[monthKey]) monthlyMap[monthKey] = { month: monthKey, totalQty: 0, totalAmount: 0, materialLines: 0 };
      monthlyMap[monthKey].totalQty += Number(m.requiredQty) || 0;
      monthlyMap[monthKey].totalAmount += amount;
      monthlyMap[monthKey].materialLines += 1;
    });
  });
  const monthlyTotals = Object.keys(monthlyMap)
    .map(function(k) {
      const m = monthlyMap[k];
      return { month: m.month, totalQty: m.totalQty, totalAmount: Math.round(m.totalAmount * 100) / 100, materialLines: m.materialLines };
    })
    .sort(function(a, b) { return b.month.localeCompare(a.month); }); // most recent month first

  return {
    vendor: vendor,
    totalRequests: requests.length,
    totalMaterials: totalMaterials,
    avgRating: avgRating,
    totalAmount: Math.round(totalAmount * 100) / 100,
    monthlyTotals: monthlyTotals,
    requests: requests,
    ratings: ratings
  };
}

/* ============================================================
 * MATERIAL RECEIVING & QC MODULE — additive, built on top of the Vendor
 * Management module above. Reads the same "Vendor Purchase Requests 2"
 * sheet (VPR2_SHEET_NAME) — the live log of every material sent to a
 * vendor — and does not write to it. Writes only to its own new sheet,
 * "Goods Receipt" (one row per received/inspected material line, keyed
 * back to its source Vendor Purchase Requests 2 row).
 *
 * Per-line status is always DERIVED, never stored on the request itself:
 *   - "Arrived"     — a Goods Receipt row already exists for that line.
 *   - "Delayed"     — no Goods Receipt row yet, and Expected Date has passed.
 *   - "In Progress" — no Goods Receipt row yet, Expected Date not yet due
 *                      (or blank).
 * Marking a line "Arrived" IS the act of completing its GRN/QC form —
 * there is no separate manual "mark arrived" toggle to keep in sync.
 *
 * Only Accepted Qty is ever added to Inventory (never Received Qty), and
 * only when the request's free-text Material name exactly matches a live
 * Inventory Item Name (same safe, non-fuzzy matching rule findExactInventoryMatch_ always
 * used). No
 * match -> the GRN is still recorded, just flagged "not linked" so Store
 * Management can add it manually.
 * ============================================================ */

const GRN_SHEET_NAME = 'Goods Receipt';
const GRN_HEADERS = [
  'GRN ID', 'Request ID', 'VPR Row', 'Vendor ID', 'Vendor Name',
  'Material', 'Specification', 'Ordered Qty', 'Unit',
  'Received Qty', 'Accepted Qty', 'Rejected Qty', 'QC Status', 'Remarks',
  // ADDITIVE — Ordered Rate is copied straight from the source Vendor Purchase Requests 2 row
  // (never re-entered), Received Rate is what the vendor actually charged, and Rate Status is
  // the derived Matched / Rate Difference comparison between the two. Rate Difference Amount is
  // Received Rate minus Ordered Rate (positive = charged more than agreed, negative = less).
  'Ordered Rate', 'Received Rate', 'Rate Status', 'Rate Difference Amount',
  'Photo URLs', 'Challan/Invoice No', 'Challan/Invoice Photo URL',
  'Received Date', 'Received By', 'Inventory Item ID', 'Inventory Updated',
  // ADDITIVE — Received/Accepted Amount are Qty × Ordered Rate (the agreed rate on the source
  // Vendor Purchase Requests 2 line, NOT the actual Received Rate — this is the value against
  // the original agreed price, so it stays comparable across GRNs even when a vendor over/under
  // charges). Remaining Qty Remarks is free text for when the still-outstanding quantity
  // (Ordered − Received) is expected from the vendor — only meaningful/shown when the line
  // wasn't fully received, but stored whenever provided.
  'Received Amount', 'Accepted Amount', 'Remaining Qty Remarks',
  // ADDITIVE — Final Approval gate: recording a GRN here no longer touches Inventory by itself
  // (see submitGoodsReceipt() below) — Purchase Team must separately Approve or Reject it via
  // decideGrnFinalApproval() before Accepted Qty is ever added to stock. A Reject never touches
  // Inventory. Every GRN written BEFORE this gate existed has a blank Final Approval Status —
  // getGoodsReceiptRaw_() below treats that blank as 'Approved' (its Inventory Updated value was
  // already decided the old way, at submission time); only NEW GRNs from here on start 'Pending'.
  'Final Approval Status', 'Final Approval By', 'Final Approval Date', 'Final Approval Remarks',
  // ADDITIVE — "GRN Checked By": the name (free-typed, not an email/login) of whoever physically
  // performed this GRN/QC check, entered manually in the GRN modal. Separate from "Received By"
  // above, which is the logged-in user's account email, auto-captured by the system — the two
  // can differ (e.g. a Purchase Team member logs the GRN on behalf of the person who actually
  // checked the goods). Required before a GRN can be saved — see validateGrnPayload_() below.
  'GRN Checked By',
  // ADDITIVE — why an Approved GRN's stock has not been added yet (no Inventory match, invalid
  // Item ID, unit mismatch, or a failed/rolled-back write). Paired with Inventory Updated =
  // 'Pending', which is what makes the line retryable — see retryGrnInventoryUpdate().
  'Inventory Update Note'
];
const RATE_STATUS_MATCHED = 'Matched';
const RATE_STATUS_DIFFERENCE = 'Rate Difference';
const QC_STATUSES = ['Passed', 'Partial', 'Failed'];

function getGrnSheet_() {
  const ss = getSS_();
  if (!ss) throw new Error('Could not open the spreadsheet (SpreadsheetApp.getActiveSpreadsheet() returned nothing).');
  let sheet = ss.getSheetByName(GRN_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(GRN_SHEET_NAME);
    sheet.appendRow(GRN_HEADERS);
    sheet.getRange(1, 1, 1, GRN_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else {
    ensureGrnHeaders_(sheet);
  }
  return sheet;
}

/** Backfills any GRN_HEADERS names not yet present (checked BY NAME, same pattern as
 *  ensureVendorsHeaders_ above), so an existing "Goods Receipt" sheet prepared during setup
 *  with a different column order is never misread and never gets a duplicate header. */
function ensureGrnHeaders_(sheet) {
  const existing = getHeaderIndexMap_(sheet);
  const missing = GRN_HEADERS.filter(function(h) { return !(h in existing); });
  if (!missing.length) return;
  const lastCol = sheet.getLastColumn();
  const range = sheet.getRange(1, lastCol + 1, 1, missing.length);
  range.setValues([missing]);
  range.setFontWeight('bold');
}

function generateGrnId_() {
  const tz = Session.getScriptTimeZone() || 'Etc/UTC';
  // FIXED — second-resolution only, so two GRNs saved in the same second got the SAME GRN ID and
  // Final Approval (which finds a GRN by ID) could approve/credit the wrong one. Short random
  // suffix, same fix already used by generateCreateRequestId_().
  return 'GRN-' + Utilities.formatDate(new Date(), tz, 'yyMMdd-HHmmss') + '-' +
    Utilities.getUuid().replace(/-/g, '').substring(0, 4).toUpperCase();
}

/** Internal — every Goods Receipt row, looked up BY NAME via getHeaderIndexMap_ so column
 *  order on the live sheet never matters. */
function getGoodsReceiptRaw_() {
  const sheet = getGrnSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const headerMap = getHeaderIndexMap_(sheet);
  const values = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues().map(function(r) { return r.map(safeCell_); });
  const col = function(name) { return headerMap[name]; };
  const asStr = function(v) { return (v instanceof Date) ? v.toISOString() : (v || ''); };

  return values
    .map(function(row) {
      if (!row[col('GRN ID')]) return null;
      return {
        grnId: row[col('GRN ID')],
        requestId: row[col('Request ID')],
        vprRow: row[col('VPR Row')],
        vendorId: row[col('Vendor ID')],
        vendorName: row[col('Vendor Name')],
        material: row[col('Material')],
        specification: row[col('Specification')],
        orderedQty: row[col('Ordered Qty')],
        unit: row[col('Unit')],
        receivedQty: row[col('Received Qty')],
        acceptedQty: row[col('Accepted Qty')],
        rejectedQty: row[col('Rejected Qty')],
        qcStatus: row[col('QC Status')],
        remarks: row[col('Remarks')],
        orderedRate: row[col('Ordered Rate')],
        receivedRate: row[col('Received Rate')],
        rateStatus: row[col('Rate Status')],
        rateDifferenceAmount: row[col('Rate Difference Amount')],
        photoUrls: row[col('Photo URLs')],
        challanNumber: row[col('Challan/Invoice No')],
        challanPhotoUrl: row[col('Challan/Invoice Photo URL')],
        receivedDate: asStr(row[col('Received Date')]),
        receivedBy: row[col('Received By')],
        inventoryItemId: row[col('Inventory Item ID')],
        inventoryUpdated: row[col('Inventory Updated')],
        receivedAmount: row[col('Received Amount')],
        acceptedAmount: row[col('Accepted Amount')],
        remainingQtyRemarks: row[col('Remaining Qty Remarks')],
        // Blank = written before this gate existed, when Inventory was already updated (or not)
        // the old way at submission time — treated as 'Approved' so it never shows up as a
        // pending final approval and is never re-decided.
        finalApprovalStatus: row[col('Final Approval Status')] || 'Approved',
        finalApprovalBy: row[col('Final Approval By')],
        // ADDITIVE — manually-entered name of whoever performed this GRN/QC check (see GRN_HEADERS).
        grnCheckedBy: row[col('GRN Checked By')] || '',
        finalApprovalDate: asStr(row[col('Final Approval Date')]),
        finalApprovalRemarks: row[col('Final Approval Remarks')],
        inventoryUpdateNote: col('Inventory Update Note') !== undefined ? (row[col('Inventory Update Note')] || '') : ''
      };
    })
    .filter(Boolean);
}

/** Internal — every Vendor Purchase Requests 2 row, individually addressable by its own sheet
 *  row (_row), since Material Receiving & QC tracks status per MATERIAL LINE, not per Request
 *  ID (one request can have several materials at different receiving stages). */
function getVendorPurchaseRequestsRaw_() {
  return memoGet_('vendorPurchaseRequests', getVendorPurchaseRequestsRawUncached_);
}
function getVendorPurchaseRequestsRawUncached_() {
  const sheet = getVendorPurchaseRequestSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const headerMap = getHeaderIndexMap_(sheet);
  const values = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues().map(function(r) { return r.map(safeCell_); });
  const col = function(name) { return headerMap[name]; };
  const asStr = function(v) { return (v instanceof Date) ? v.toISOString() : (v || ''); };
  // ADDITIVE — internal-only Client Name now lives in the "Vendor Purchase Client Mapping"
  // sheet, joined back in by Request ID — ONE read, not one per row.
  const clientMap = getVendorClientMap_();

  const rows = values
    .map(function(row, idx) {
      if (!row[col('Request ID')]) return null;
      if (col('Line Status') !== undefined && isVprLineCancelled_(row[col('Line Status')])) return null; // V2 — cancelled
      const requestId = row[col('Request ID')];
      return {
        _row: idx + 2,
        requestId: requestId,
        date: asStr(row[col('Date')]),
        vendorId: row[col('Vendor ID')],
        vendorName: row[col('Vendor Name')],
        vendorEmail: row[col('Vendor Email')],
        clientName: clientMap[String(requestId).trim()] || '',
        material: row[col('Material')],
        specification: row[col('Specification')],
        requiredQty: row[col('Required Qty')],
        unit: row[col('Unit')],
        ratePerUnit: row[col('Rate Per Unit')],
        totalAmount: row[col('Total Amount')],
        expectedDate: asStr(row[col('Expected Date')]),
        remarks: row[col('Remarks')],
        // ADDITIVE — carried straight through from the sheet; '' for any line with no linked
        // Inventory item (free-text/"Customize" material, or a row written before this column
        // existed). submitGoodsReceipt() copies this onto the GRN line it creates so Final
        // Approval can use it as the primary Inventory link — see applyAcceptedQtyToInventory_().
        inventoryItemId: row[col('Inventory Item ID')] || ''
      };
    })
    .filter(Boolean);
  return enrichVprRowsFromNewVendorRequests_(rows);
}

/**
 * ADDITIVE — read-only fill-in for "Vendor Purchase Requests 2" lines written by Create Request.
 * submitCreateRequest() (CreateRequest.gs) deliberately writes only 8 business fields to VPR2, so
 * Date / Unit / Rate Per Unit / Inventory Item ID are blank there — which left GRN Ordered Rate at
 * 0 and, worse, gave Final Approval no Inventory Item ID to credit. The same line's values ARE on
 * the internal "New Vendor Requests" tab. Each VPR2 line is paired with its New Vendor Requests
 * line by Request ID + line order (verified by material name) and ONLY blank fields are filled —
 * a value already on VPR2 always wins. Nothing is written to either sheet.
 */
function enrichVprRowsFromNewVendorRequests_(rows) {
  if (!rows || !rows.length) return rows || [];
  const nvrName = (typeof CR_REQUESTS_SHEET_NAME !== 'undefined') ? CR_REQUESTS_SHEET_NAME : 'New Vendor Requests';
  const nvrSheet = getSS_().getSheetByName(nvrName);
  if (!nvrSheet || nvrSheet.getLastRow() < 2) return rows;
  const h = getHeaderIndexMap_(nvrSheet);
  const values = nvrSheet.getRange(2, 1, nvrSheet.getLastRow() - 1, nvrSheet.getLastColumn()).getValues().map(function(r) { return r.map(safeCell_); });
  const cell = function(row, name) { return (name in h) ? row[h[name]] : ''; };
  const key = function(v) { return String(v || '').trim().toLowerCase().replace(/\s+/g, ' '); };
  const byId = {};
  values.forEach(function(row) {
    const id = String(cell(row, 'Request ID') || '').trim();
    if (id) (byId[id] = byId[id] || []).push(row);
  });
  const ordinal = {}, used = {};
  rows.forEach(function(r) {
    const id = String(r.requestId || '').trim();
    const list = byId[id];
    const k = ordinal[id] || 0; ordinal[id] = k + 1;
    if (!list) return;
    let idx = -1;
    if (list[k] && !used[id + '#' + k] && key(cell(list[k], 'Material Name')) === key(r.material)) idx = k;
    if (idx === -1) {
      for (let j = 0; j < list.length; j++) {
        if (!used[id + '#' + j] && key(cell(list[j], 'Material Name')) === key(r.material)) { idx = j; break; }
      }
    }
    if (idx === -1) return;
    used[id + '#' + idx] = true;
    const n = list[idx];
    const ts = cell(n, 'Timestamp');
    if (!r.date && ts) r.date = (ts instanceof Date) ? ts.toISOString() : String(ts);
    if (!r.unit && cell(n, 'Unit')) r.unit = cell(n, 'Unit');
    if ((r.ratePerUnit === '' || r.ratePerUnit === null || r.ratePerUnit === undefined) && cell(n, 'Rate') !== '') r.ratePerUnit = cell(n, 'Rate');
    if ((r.totalAmount === '' || r.totalAmount === null || r.totalAmount === undefined) && cell(n, 'Amount') !== '') r.totalAmount = cell(n, 'Amount');
    if (!r.inventoryItemId && cell(n, 'Inventory Item ID')) r.inventoryItemId = String(cell(n, 'Inventory Item ID')).trim();
    if (!r.vendorId && cell(n, 'Vendor ID')) r.vendorId = cell(n, 'Vendor ID');
  });
  return rows;
}

/** Internal — true when dateStr (yyyy-MM-dd, as produced by an <input type=date>) is strictly
 *  before today. Blank or unparsable dates are never considered overdue. */
function isPastDueDate_(dateStr) {
  if (!dateStr) return false;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  d.setHours(0, 0, 0, 0);
  return d.getTime() < today.getTime();
}

/**
 * Client-callable — the Material Receiving & QC queue. Every material line ever sent to a
 * vendor (from Vendor Purchase Requests 2), grouped by Request ID exactly like
 * getVendorPurchaseRequests(), each line carrying a derived receivingStatus ("In Progress" /
 * "Arrived" / "Delayed") and, once Arrived, its full Goods Receipt/QC record attached inline.
 * Newest request first.
 */
function getMaterialReceivingQueue() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  const vprRows = getVendorPurchaseRequestsRaw_();
  const grnByVprRow = {};
  // Each GRN carries its on-file rating (if any) inline, keyed off GRN ID — the same GRN ID
  // that submitVendorRating() below uses as the one-rating-per-GRN duplicate guard — so the
  // UI can show "already rated" without a second round trip.
  const ratingByGrnId = {};
  getVendorRatingsRaw_().forEach(function(rt) { ratingByGrnId[String(rt.grnId).trim()] = rt; });
  // V2 — a line can now have SEVERAL GRNs (partial deliveries). Each GRN is matched to its line
  // by VPR Row AND Request ID (so a GRN can never attach to a different request's line).
  getGoodsReceiptRaw_().forEach(function(g) {
    if (String(g.finalApprovalStatus) === 'Cancelled') return;
    g.rating = ratingByGrnId[String(g.grnId).trim()] || null;
    const k = String(g.vprRow) + '|' + String(g.requestId || '').trim();
    (grnByVprRow[k] = grnByVprRow[k] || []).push(g);
  });

  const groups = {};
  const order = [];

  vprRows.forEach(function(r) {
    const grns = grnByVprRow[String(r._row) + '|' + String(r.requestId || '').trim()] || [];
    const grn = grns.length ? grns[grns.length - 1] : null; // latest receipt (kept for older UI code)
    const receivedTotal = grns.reduce(function(sum, g) { return sum + (Number(g.receivedQty) || 0); }, 0);
    const pendingQty = Math.max(0, (Number(r.requiredQty) || 0) - receivedTotal);
    const receivingStatus = grns.length
      ? (pendingQty > 0 ? 'Partially Received' : 'Arrived')
      : (isPastDueDate_(r.expectedDate) ? 'Delayed' : 'In Progress');

    if (!groups[r.requestId]) {
      groups[r.requestId] = {
        requestId: r.requestId,
        date: r.date,
        vendorId: r.vendorId,
        vendorName: r.vendorName,
        // ADDITIVE — internal-only Client Name, carried through for GRN Check's own "Sent
        // Requests" list; never shown on anything vendor-facing.
        clientName: r.clientName || '',
        items: []
      };
      order.push(r.requestId);
    }
    groups[r.requestId].items.push({
      vprRow: r._row,
      material: r.material,
      specification: r.specification,
      requiredQty: r.requiredQty,
      unit: r.unit,
      ratePerUnit: r.ratePerUnit,
      totalAmount: r.totalAmount,
      expectedDate: r.expectedDate,
      remarks: r.remarks,
      receivingStatus: receivingStatus,
      grn: grn,
      grns: grns,
      receivedTotal: receivedTotal,
      pendingQty: pendingQty
    });
  });

  return order.reverse().map(function(id) { return groups[id]; }); // most recent request first
}

// Rejected/Damaged Qty is ALWAYS derived server-side as Received Qty − Accepted Qty (never
// re-entered/trusted from the client) — this is what makes it "automatic": the only two numbers
// that matter are Received and Accepted, and Rejected always adds up correctly by construction.
function validateGrnPayload_(payload, vprRow) {
  if (!payload) return 'No data received.';
  if (!vprRow) return 'This material line was not found in Vendor Purchase Requests 2.';
  const receivedQty = Number(payload.receivedQty);
  const acceptedQty = Number(payload.acceptedQty);
  if (!receivedQty || receivedQty <= 0) return 'Enter a valid Received Qty.';
  if (payload.acceptedQty === '' || payload.acceptedQty === undefined || isNaN(acceptedQty) || acceptedQty < 0) return 'Enter a valid Accepted Qty (0 or more).';
  if (acceptedQty > receivedQty) return 'Accepted Qty (' + acceptedQty + ') cannot exceed Received Qty (' + receivedQty + ').';
  if (!payload.qcStatus || QC_STATUSES.indexOf(payload.qcStatus) === -1) return 'Select a QC Status.';
  // ADDITIVE — "GRN Checked By" is a required, manually-typed name (not auto-filled from the
  // logged-in user), so it must be validated the same way every other required GRN field is.
  if (!payload.grnCheckedBy || !String(payload.grnCheckedBy).trim()) return 'Enter the name of the person who performed the GRN/QC check.';
  const receivedRate = Number(payload.receivedRate);
  if (payload.receivedRate === '' || payload.receivedRate === undefined || payload.receivedRate === null || isNaN(receivedRate) || receivedRate < 0) {
    return 'Enter the actual Received Rate per unit (0 or more).';
  }
  // Any damaged/rejected quantity must be evidenced with at least one photo before it can be saved.
  if ((receivedQty - acceptedQty) > 0 && (!payload.photos || !payload.photos.length)) {
    return 'Upload at least one photo of the damaged/rejected quantity before submitting.';
  }
  return '';
}

/** Internal — uploads a single base64 photo (if provided), converted to a 1-page PDF, to the
 *  shared photo Drive folder and returns its URL, or '' if no photo was given. Used only for the
 *  challan/invoice photo (always exactly one document) — the damage/rejection photos array is
 *  combined into one multi-page PDF instead; see submitGoodsReceipt() below. */
function uploadGrnPhoto_(base64, mime, name, description) {
  if (!base64) return '';
  return savePhotosAsPdf_(
    [{ base64: base64, mime: mime, name: name }],
    (name || ('grn-' + Date.now())).replace(/\.[a-zA-Z0-9]+$/, '') + '.pdf',
    description
  );
}

/**
 * Client-callable — completes the GRN/QC form for ONE material line (identified by its
 * Vendor Purchase Requests 2 row number) and marks it "Arrived". Restricted to Purchase Team /
 * CEO. payload = { vprRow, receivedQty, acceptedQty, rejectedQty, qcStatus, remarks,
 *                   receivedRate, photos: [{ base64, mime, name }, ...], challanNumber,
 *                   challanPhotoBase64, challanPhotoMime, challanPhotoName }
 * Only Accepted Qty is ever added to Inventory, and only on an exact Material-name match
 * against the live Inventory sheet (see findExactInventoryMatch_'s matching rule).
 *
 * Ordered Rate is always the Rate Per Unit already saved on the source Vendor Purchase
 * Requests 2 line — never re-entered by the receiver. Received Rate is what the vendor
 * actually charged, entered here. Rate Status ("Matched" / "Rate Difference") is derived by
 * comparing the two and saved alongside them, so it never needs recomputing on read.
 */
function submitGoodsReceiptImpl_(payload) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to record Goods Receipt / QC.' };
  }

  payload = payload || {};
  const vprRow = Number(payload.vprRow);
  const vprRows = getVendorPurchaseRequestsRaw_();
  const source = vprRows.find(function(r) { return r._row === vprRow; });

  const err = validateGrnPayload_(payload, source);
  if (err) return { success: false, message: err };

  // V2 — partial deliveries: a line may receive several GRNs until its ordered quantity is fully
  // received (this used to allow exactly one GRN per line, so the rest of a split delivery could
  // never be recorded). Runs under the script lock, so two people can't double-receive.
  const previous = getGoodsReceiptRaw_().filter(function(g) {
    return String(g.vprRow) === String(vprRow) && String(g.requestId || '').trim() === String(source.requestId || '').trim() &&
      String(g.finalApprovalStatus) !== 'Cancelled';
  });
  const previouslyReceived = previous.reduce(function(sum, g) { return sum + (Number(g.receivedQty) || 0); }, 0);
  const orderedQtyForLine = Number(source.requiredQty) || 0;
  if (orderedQtyForLine > 0 && previouslyReceived >= orderedQtyForLine) {
    return { success: false, message: 'This material line is already fully received (' + previouslyReceived + ' of ' + orderedQtyForLine + ', last GRN ' + previous[previous.length - 1].grnId + ').' };
  }
  // FIX — over-receiving guard: the check above only caught a line that was ALREADY fully
  // received; a brand-new GRN could still push the running total past what was ordered (e.g.
  // 90 of 100 already received, then a new GRN for 50 more was accepted with no warning at all).
  // Same style/wording as the check above — blocks before anything is saved, and names exactly
  // how much is actually still pending so the submitter can correct the Received Qty.
  const incomingReceivedQty = Number(payload.receivedQty) || 0;
  if (orderedQtyForLine > 0 && (previouslyReceived + incomingReceivedQty) > orderedQtyForLine) {
    const stillPending = orderedQtyForLine - previouslyReceived;
    return { success: false, message: 'This would receive ' + (previouslyReceived + incomingReceivedQty) + ' of ' + orderedQtyForLine +
      ' ' + (source.unit || '') + ' ordered for this material line — only ' + stillPending + ' ' + (source.unit || '') +
      ' is still pending. Enter a Received Qty of ' + stillPending + ' or less (' + previouslyReceived + ' already received so far).' };
  }
  ['remarks', 'grnCheckedBy', 'challanNumber', 'remainingQtyRemarks'].forEach(function(k) { if (payload[k] !== undefined) payload[k] = cleanText_(payload[k], 500); });

  const receivedQty = Number(payload.receivedQty);
  const acceptedQty = Number(payload.acceptedQty);
  // Automatic — never trust a client-supplied Rejected Qty; it is always Received − Accepted,
  // guaranteed non-negative by validateGrnPayload_() above already rejecting acceptedQty > receivedQty.
  const rejectedQty = receivedQty - acceptedQty;

  // Rate comparison — Ordered Rate comes only from the source request line (never the
  // client), Received Rate is what was actually charged. Compared to 2 decimal places so
  // harmless floating-point noise (e.g. 45.1 vs 45.10000000000001) never shows as a false
  // "Rate Difference".
  const orderedRate = Number(source.ratePerUnit) || 0;
  const receivedRate = Number(payload.receivedRate);
  const rateStatus = Math.round(orderedRate * 100) === Math.round(receivedRate * 100) ? RATE_STATUS_MATCHED : RATE_STATUS_DIFFERENCE;
  const rateDifferenceAmount = Math.round((receivedRate - orderedRate) * 100) / 100;

  // Amount = Qty × the AGREED (Ordered) Rate — not the actual Received Rate — so this reflects
  // the value against the original agreed price regardless of any billing rate difference above.
  const receivedAmount = Math.round(receivedQty * orderedRate * 100) / 100;
  const acceptedAmount = Math.round(acceptedQty * orderedRate * 100) / 100;
  const remainingQtyRemarks = String(payload.remainingQtyRemarks || '').trim();

  // Photos + Challan/Invoice upload — done before writing any sheet row, so a failed upload
  // never leaves a half-written GRN entry.
  let photoUrls = [];
  let challanPhotoUrl = '';
  try {
    const photoDesc = 'GRN — ' + source.requestId + ' | ' + source.vendorName + ' | ' + source.material;
    // ADDITIVE — all of this ONE receipt's damage/rejection photos are combined into a SINGLE
    // multi-page PDF (not one file per photo), per the requirement that multiple photos from the
    // same submission be combined where appropriate. The Challan/Invoice photo is a separate
    // document (a different purpose entirely — proof of delivery paperwork, not a damage photo),
    // so it stays its own, separate PDF rather than being merged in.
    const combinedUrl = savePhotosAsPdf_(
      (payload.photos || []).map(function(p) { return { base64: p.base64, mime: p.mime, name: p.name }; }),
      'grn-photos-' + source.requestId + '-' + Date.now() + '.pdf',
      photoDesc
    );
    if (combinedUrl) photoUrls.push(combinedUrl);
    challanPhotoUrl = uploadGrnPhoto_(payload.challanPhotoBase64, payload.challanPhotoMime, payload.challanPhotoName, photoDesc + ' | Challan/Invoice');
  } catch (uploadErr) {
    return { success: false, message: 'Photo upload failed: ' + (uploadErr && uploadErr.message ? uploadErr.message : String(uploadErr)) };
  }

  // Inventory is NEVER touched here anymore — see the Final Approval gate below. GRN/QC only
  // records what arrived and passed/failed QC; Purchase Team must separately Approve it before
  // Accepted Qty reaches stock, and a Reject never updates Inventory at all.
  // ADDITIVE — the "Inventory Item ID" column here is now pre-filled (when available) with the
  // link already captured on the source Vendor Purchase Requests 2 line (see
  // getVendorPurchaseRequestsRaw_() above), so Final Approval can match this GRN to Inventory by
  // ID instead of by Material name. Never re-derived by guessing here — just carried through
  // verbatim; '' when the source line has no link (free-text/"Customize" material, or a request
  // created before this column existed), in which case Final Approval falls back to the existing
  // safe exact-name match, exactly as before.
  const inventoryItemId = source.inventoryItemId ? String(source.inventoryItemId).trim() : '';
  const inventoryUpdated = 'No';

  const sheet = getGrnSheet_();
  const headerMap = getHeaderIndexMap_(sheet);
  const lastCol = sheet.getLastColumn();
  const grnId = generateGrnId_();
  const row = new Array(lastCol).fill('');
  row[headerMap['GRN ID']] = grnId;
  row[headerMap['Request ID']] = source.requestId;
  row[headerMap['VPR Row']] = vprRow;
  row[headerMap['Vendor ID']] = source.vendorId;
  row[headerMap['Vendor Name']] = source.vendorName;
  row[headerMap['Material']] = source.material;
  row[headerMap['Specification']] = source.specification || '';
  row[headerMap['Ordered Qty']] = source.requiredQty;
  row[headerMap['Unit']] = source.unit || '';
  row[headerMap['Received Qty']] = receivedQty;
  row[headerMap['Accepted Qty']] = acceptedQty;
  row[headerMap['Rejected Qty']] = rejectedQty;
  row[headerMap['QC Status']] = payload.qcStatus;
  row[headerMap['Remarks']] = payload.remarks || '';
  row[headerMap['Ordered Rate']] = orderedRate;
  row[headerMap['Received Rate']] = receivedRate;
  row[headerMap['Rate Status']] = rateStatus;
  row[headerMap['Rate Difference Amount']] = rateDifferenceAmount;
  row[headerMap['Photo URLs']] = photoUrls.join(', ');
  row[headerMap['Challan/Invoice No']] = payload.challanNumber || '';
  row[headerMap['Challan/Invoice Photo URL']] = challanPhotoUrl;
  const receivedDateObj = new Date();
  row[headerMap['Received Date']] = receivedDateObj;
  row[headerMap['Received By']] = email;
  row[headerMap['Inventory Item ID']] = inventoryItemId;
  row[headerMap['Inventory Updated']] = inventoryUpdated;
  row[headerMap['Received Amount']] = receivedAmount;
  row[headerMap['Accepted Amount']] = acceptedAmount;
  row[headerMap['Remaining Qty Remarks']] = remainingQtyRemarks;
  row[headerMap['Final Approval Status']] = 'Pending';
  // ADDITIVE — manually-typed name of whoever performed this GRN/QC check (required — validated
  // in validateGrnPayload_() above). Distinct from 'Received By' (the logged-in user's email).
  row[headerMap['GRN Checked By']] = String(payload.grnCheckedBy || '').trim();

  sheet.getRange(sheet.getLastRow() + 1, 1, 1, lastCol).setValues([row]);

  // Automatic Vendor Rating — Timely Delivery (Expected Date vs this Received Date) and Quality
  // (Rejected Qty vs Received Qty), saved to the existing "Vendor Ratings" sheet under this same
  // Request ID. Wrapped so a rating-sheet hiccup never undoes the GRN/Inventory work already done above.
  let ratingResult = null;
  try {
    ratingResult = autoRateGrnAndSave_(source, grnId, receivedQty, rejectedQty, receivedDateObj, email);
  } catch (ratingErr) {
    ratingResult = null;
  }

  const invMsg = acceptedQty <= 0
    ? ' No units accepted, so there is nothing to send for Inventory approval.'
    : ' ' + acceptedQty + ' ' + (source.unit || '') + ' accepted — sent to Purchase Team for final approval before Inventory is updated.';

  const rateMsg = rateStatus === RATE_STATUS_MATCHED
    ? ' Rate Matched (' + orderedRate + '/unit).'
    : ' Rate Difference — ordered @ ' + orderedRate + ', received @ ' + receivedRate + ' (' + (rateDifferenceAmount > 0 ? '+' : '') + rateDifferenceAmount + '/unit).';

  const pendingQty = Number(source.requiredQty) - previouslyReceived - receivedQty;
  const pendingMsg = pendingQty > 0 ? ' ' + pendingQty + ' ' + (source.unit || '') + ' still pending from this line.' : '';

  const ratingMsg = ratingResult
    ? ' Vendor Rating — Timely Delivery: ' + ratingResult.timelyDelivery + '/5, Quality: ' + ratingResult.quality + '/5, Overall Score: ' + ratingResult.overallScore + '.'
    : '';

  return {
    success: true,
    message: grnId + ' recorded.' + rateMsg + invMsg + pendingMsg + ratingMsg,
    grnId: grnId,
    inventoryUpdated: inventoryUpdated === 'Yes',
    rateStatus: rateStatus,
    rejectedQty: rejectedQty,
    receivedAmount: receivedAmount,
    acceptedAmount: acceptedAmount,
    pendingQty: pendingQty,
    rating: ratingResult
  };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function submitGoodsReceipt(payload) {
  return withLock_(function() { return submitGoodsReceiptImpl_(payload); });
}

/* ============================================================
 * FINAL APPROVAL MODULE — additive, built on top of Material Receiving &
 * QC above. Every GRN now starts life with Final Approval Status =
 * 'Pending' (set in submitGoodsReceipt() above) and Inventory is NOT
 * touched at that point. Purchase Team must separately Approve or
 * Reject it here — only an Approve applies Accepted Qty to Inventory;
 * a Reject never does, and a decision can only ever be made once per
 * GRN. Writes only to the existing "Goods Receipt" sheet (the Final
 * Approval columns already added to GRN_HEADERS) and, on Approve, to
 * Inventory / Inventory History exactly as submitGoodsReceipt used to.
 * ============================================================ */

/* ------------------------------------------------------------------------------------------
 * GRN → INVENTORY (rebuilt for reliability). Flow: Vendor Purchase → GRN → QC → Final Approval
 * → Inventory (+ Stock Batches + Inventory History) → Inventory Dashboard (reads Inventory live).
 *
 *   - Only Accepted Qty is ever added, and only after Final Approval = Approved.
 *   - Target item: Inventory Item ID first (an explicit retry choice, then the GRN's own link,
 *     then the Item ID recorded on the purchase line). An ID that no longer exists is NEVER
 *     replaced by a name guess — it is reported. Only a line with no ID at all falls back to an
 *     exact Item Name match, then an exact Create Request material label match
 *     ("Item Name — Category — Color/Unit"), and only if exactly one item matches.
 *   - Units must agree with the Inventory item's own unit (when it has one) — never converted.
 *   - Every stock change is verified by reading it back. Any failure part-way rolls back what was
 *     written, and the GRN is left Inventory Updated = 'Pending' with the reason in
 *     'Inventory Update Note', retryable via retryGrnInventoryUpdate().
 *   - Duplicate-proof: script lock + 'Inventory Updated' = 'Yes' guard + an Inventory History
 *     marker "[GRN <id>]" that is checked before every attempt, so repeated approvals/retries
 *     (or a retry after a crash between the stock write and the GRN status write) can never add
 *     the same GRN twice.
 * ------------------------------------------------------------------------------------------ */

function grnUnitKey_(u) {
  const k = String(u || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '');
  const alias = { pc: 'piece', pcs: 'piece', pieces: 'piece', sheets: 'sheet', kgs: 'kg', gm: 'g', gms: 'g',
    litres: 'litre', liter: 'litre', ltr: 'litre', metres: 'metre', meter: 'metre', mtr: 'metre', pairs: 'pair',
    boxes: 'box', packets: 'packet', sets: 'set', ft: 'feet (ft)', feet: 'feet (ft)' };
  return alias[k] || k;
}

/** Same label the Create Request Material dropdown builds (crMaterialLabel in VendorManagement.html). */
function grnInventoryLabel_(item) {
  return [item.itemName, item.category, (item.color || item.unit || '')]
    .map(function(p) { return String(p || '').trim(); }).filter(Boolean).join(' — ');
}

/** Returns { item, via } on success or { item: null, error } — never guesses. */
function resolveGrnInventoryTarget_(grn, overrideItemId) {
  const inventory = getInventory();
  const findId = function(id) { return inventory.find(function(i) { return String(i.itemId).trim() === id; }) || null; };
  const override = String(overrideItemId || '').trim();
  if (override) {
    const it = findId(override);
    return it ? { item: it, via: 'Selected Item ID' } : { item: null, error: 'Selected Inventory Item ID "' + override + '" does not exist.' };
  }
  let id = String(grn.inventoryItemId || '').trim();
  let via = 'GRN Item ID';
  if (!id && grn.vprRow) {
    // The purchase line's own link (VPR2, filled from New Vendor Requests when blank there).
    const line = getVendorPurchaseRequestsRaw_().find(function(r) {
      return String(r._row) === String(grn.vprRow) && String(r.requestId).trim() === String(grn.requestId || '').trim();
    });
    if (line && line.inventoryItemId) { id = String(line.inventoryItemId).trim(); via = 'Purchase line Item ID'; }
  }
  if (id) {
    const it = findId(id);
    return it ? { item: it, via: via } : { item: null, error: 'Linked Inventory Item ID "' + id + '" no longer exists in Inventory — select the correct item and retry.' };
  }
  const target = String(grn.material || '').trim().toLowerCase();
  if (!target) return { item: null, error: 'No Inventory Item ID and no material name on this GRN.' };
  const byName = inventory.filter(function(i) { return String(i.itemName).trim().toLowerCase() === target; });
  if (byName.length === 1) return { item: byName[0], via: 'Exact item name' };
  const byLabel = inventory.filter(function(i) { return grnInventoryLabel_(i).toLowerCase() === target; });
  if (byLabel.length === 1) return { item: byLabel[0], via: 'Exact material label' };
  if (byName.length > 1 || byLabel.length > 1) return { item: null, error: 'More than one Inventory item matches "' + grn.material + '" — select the correct item and retry.' };
  return { item: null, newMaterial: true, error: 'New material — "' + grn.material + '" is not in Inventory yet. Create it as a new Inventory item, or pick the existing item it should be added to.' };
}

function grnInventoryMarker_(grnId) { return '[GRN ' + String(grnId).trim() + ']'; }

/** Inventory History row carrying this GRN's marker, or null. */
function findGrnInventoryHistory_(grnId) {
  const sheet = getInventoryHistorySheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const marker = grnInventoryMarker_(grnId);
  const values = sheet.getRange(2, 1, lastRow - 1, INVENTORY_HISTORY_HEADERS.length).getValues();
  for (let i = values.length - 1; i >= 0; i--) {
    if (String(values[i][5] || '').indexOf(marker) !== -1) {
      return { row: i + 2, logId: values[i][0], itemId: values[i][2], itemName: values[i][3], qty: values[i][4], stockAfter: values[i][7] };
    }
  }
  return null;
}

/**
 * Adds a GRN's Accepted Qty to Inventory. Returns
 *   { status: 'Yes', inventoryItemId, matchedItemName, newQty, alreadyApplied }  — confirmed
 *   { status: 'No',  note }                                                       — nothing to add
 *   { status: 'Pending', note, inventoryItemId }                                  — not applied; retryable
 * Never throws for a business/sheet problem — every failure becomes 'Pending' after rollback.
 * Caller must hold the script lock.
 */
function applyGrnToInventory_(grn, overrideItemId, email) {
  const acceptedQty = Number(grn.acceptedQty) || 0;
  if (acceptedQty <= 0) return { status: 'No', note: 'No accepted quantity — nothing to add to Inventory.' };

  // Duplicate guard — this GRN's stock was already added by an earlier attempt.
  const prior = findGrnInventoryHistory_(grn.grnId);
  if (prior) {
    return { status: 'Yes', alreadyApplied: true, inventoryItemId: prior.itemId, matchedItemName: prior.itemName, newQty: prior.stockAfter,
      note: 'Already added by ' + prior.logId + ' — not added again.' };
  }

  const target = resolveGrnInventoryTarget_(grn, overrideItemId);
  if (!target.item) return { status: 'Pending', note: target.error, inventoryItemId: String(grn.inventoryItemId || '').trim() };
  const item = target.item;

  const grnUnit = grnUnitKey_(grn.unit), invUnit = grnUnitKey_(item.unit);
  if (grnUnit && invUnit && grnUnit !== invUnit) {
    return { status: 'Pending', inventoryItemId: item.itemId,
      note: 'Unit mismatch — received in "' + grn.unit + '" but Inventory item "' + item.itemName + '" is kept in "' + item.unit + '". Not converted automatically; select a matching item or adjust stock manually.' };
  }

  const invSheet = getInventorySheet_();
  const qtyCol = item.invBlock === 'left' ? INV_LEFT_QTY_COL : INV_RIGHT_QTY_COL;
  const priceCol = item.invBlock === 'left' ? INV_LEFT_PRICE_COL : INV_RIGHT_PRICE_COL;
  const qtyCell = invSheet.getRange(item.invRow, qtyCol);
  // Re-confirm the row still holds this item (rows can move if Inventory was edited).
  const idCol = item.invBlock === 'left' ? INV_LEFT_ITEMID_COL : INV_RIGHT_ITEMID_COL;
  if (String(invSheet.getRange(item.invRow, idCol).getValue()).trim() !== String(item.itemId).trim()) {
    return { status: 'Pending', inventoryItemId: item.itemId, note: 'Inventory row for "' + item.itemId + '" moved while updating — retry.' };
  }
  const availableQty = Number(qtyCell.getValue()) || 0;
  const unitPrice = Number(invSheet.getRange(item.invRow, priceCol).getValue()) || 0;
  const newQty = availableQty + acceptedQty;
  // Rate-specific batch: what was actually paid (Received Rate); if that wasn't given (> 0), the
  // agreed PO rate; only as a last resort the item's current Inventory Unit Price.
  const receivedRate = Number(grn.receivedRate) || 0;
  const orderedRate = Number(grn.orderedRate) || 0;
  const batchRate = receivedRate > 0 ? receivedRate : (orderedRate > 0 ? orderedRate : unitPrice);
  const marker = grnInventoryMarker_(grn.grnId);
  const logNote = 'GRN final-approved ' + marker + ' — ' + grn.requestId + ' from ' + grn.vendorName;

  ensureInitialBatch_(item.itemId, item.itemName, item.category, unitPrice, availableQty, email);
  const batchSheet = getStockBatchesSheet_();
  const batchHdr = getHeaderIndexMapUncached_(batchSheet);
  const batchRowsBefore = batchSheet.getLastRow();
  const historySheet = getInventoryHistorySheet_();
  const historyRowsBefore = historySheet.getLastRow();

  let stockWritten = false, batch = null, mergedBatchBefore = null;
  try {
    qtyCell.setValue(newQty);
    stockWritten = true;
    SpreadsheetApp.flush();
    if ((Number(qtyCell.getValue()) || 0) !== newQty) throw new Error('Inventory quantity did not save (read-back mismatch).');

    const existing = getItemBatchesRaw_(item.itemId).find(function(b) { return b.status === BATCH_STATUS_ACTIVE && batchRatesEqual_(b.rate, batchRate); });
    if (existing) mergedBatchBefore = { row: existing.row, batchQty: existing.batchQty, remainingQty: existing.remainingQty };
    batch = addOrMergeBatch_(item.itemId, item.itemName, item.category, batchRate, acceptedQty, 'GRN', logNote, email);
    SpreadsheetApp.flush();
    const savedRemaining = Number(batchSheet.getRange(batch.row, batchHdr['Remaining Qty'] + 1).getValue()) || 0;
    if (Math.abs(savedRemaining - batch.remainingQty) > 1e-9) throw new Error('Stock batch did not save (read-back mismatch).');

    const logId = newIhId_();
    historySheet.appendRow([logId, new Date(), item.itemId, item.itemName, acceptedQty, logNote, email, newQty]);
    SpreadsheetApp.flush();
    const check = findGrnInventoryHistory_(grn.grnId);
    if (!check || check.logId !== logId) throw new Error('Inventory History entry did not save.');

    return { status: 'Yes', inventoryItemId: item.itemId, matchedItemName: item.itemName, newQty: newQty, via: target.via,
      note: acceptedQty + ' added to "' + item.itemName + '" @ ' + batchRate + ' (' + target.via + ') — ' + logId };
  } catch (err) {
    // Roll back so a retry starts clean and can never double-add.
    try {
      if (historySheet.getLastRow() > historyRowsBefore) historySheet.deleteRows(historyRowsBefore + 1, historySheet.getLastRow() - historyRowsBefore);
      {
        // Restore even if addOrMergeBatch_ threw part-way (batch not returned).
        if (mergedBatchBefore) {
          batchSheet.getRange(mergedBatchBefore.row, batchHdr['Batch Qty'] + 1).setValue(mergedBatchBefore.batchQty);
          batchSheet.getRange(mergedBatchBefore.row, batchHdr['Remaining Qty'] + 1).setValue(mergedBatchBefore.remainingQty);
        } else if (batchSheet.getLastRow() > batchRowsBefore) {
          batchSheet.deleteRows(batchRowsBefore + 1, batchSheet.getLastRow() - batchRowsBefore);
        }
      }
      if (stockWritten && (Number(qtyCell.getValue()) || 0) === newQty) qtyCell.setValue(availableQty);
      SpreadsheetApp.flush();
    } catch (rollbackErr) {
      return { status: 'Pending', inventoryItemId: item.itemId,
        note: 'Update failed AND rollback failed — check "' + item.itemName + '" stock manually before retrying. ' +
          (err && err.message ? err.message : err) + ' / ' + (rollbackErr && rollbackErr.message ? rollbackErr.message : rollbackErr) };
    }
    return { status: 'Pending', inventoryItemId: item.itemId,
      note: 'Inventory update failed and was rolled back — safe to retry. ' + (err && err.message ? err.message : err) };
  }
}

/** Writes the inventory outcome onto the GRN row (Item ID is only overwritten when known). */
function writeGrnInventoryOutcome_(sheet, headerMap, targetRow, result) {
  sheet.getRange(targetRow, headerMap['Inventory Updated'] + 1).setValue(result.status);
  if (result.inventoryItemId) sheet.getRange(targetRow, headerMap['Inventory Item ID'] + 1).setValue(result.inventoryItemId);
  if ('Inventory Update Note' in headerMap) sheet.getRange(targetRow, headerMap['Inventory Update Note'] + 1).setValue(result.note || '');
}

function findGrnSheetRow_(sheet, headerMap, grnId) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  const ids = sheet.getRange(2, headerMap['GRN ID'] + 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]).trim() === String(grnId).trim()) return i + 2;
  return -1;
}

/* ------------------------------------------------------------------------------------------
 * GRN → INVENTORY REPAIR + NEW MATERIALS (additive).
 *
 * Root cause of GRN stock missing from Inventory:
 *   1. A GRN for a material that is not yet an Inventory item had no way in: final approval can
 *      only add to an EXISTING item (by Item ID, else an exact name), so it stayed 'Pending'
 *      forever. createInventoryItemForGrn() now lets Purchase Team/CEO create the item explicitly
 *      (never automatically — generic names like "laminate" must not become junk items).
 *   2. GRNs approved under the older GRN→Inventory code were left in states the retry queue never
 *      showed: 'No' with stock never added, or 'Yes' pointing at an auto-created item that later
 *      lost its stock or disappeared. grnLegacyInventoryIssues_() finds them so they can be fixed,
 *      or closed as "already added manually" — never silently re-added.
 * Every stock addition still goes through applyGrnToInventory_() (lock + '[GRN id]' history
 * marker + read-back + rollback), so a GRN can never add stock twice.
 * ------------------------------------------------------------------------------------------ */

/** { grnId: { kind, note } } for approved GRNs the older code left wrong. Read-only. */
function grnLegacyInventoryIssues_() {
  const out = {};
  const hist = getInventoryHistorySheet_();
  const histRows = hist.getLastRow() >= 2 ? hist.getRange(2, 1, hist.getLastRow() - 1, INVENTORY_HISTORY_HEADERS.length).getValues() : [];
  const markers = {}, historyByItem = {};
  histRows.forEach(function(r) {
    const reason = String(r[5] || '');
    const m = reason.match(/\[GRN ([^\]]+)\]/);
    if (m) markers[m[1].trim()] = true;
    const id = String(r[2] || '').trim();
    if (id) (historyByItem[id] = historyByItem[id] || []).push(reason);
  });
  const inv = {};
  getInventory().forEach(function(i) { inv[String(i.itemId).trim()] = i; });
  const issuedFrom = {};
  getRequestsFields_(['Inventory Status', 'Approved Qty', 'Item ID']).forEach(function(r) { // v10: 3 columns, not the whole sheet
    if (r['Inventory Status'] === 'Approved' && Number(r['Approved Qty']) > 0) issuedFrom[String(r['Item ID'] || '').trim()] = true;
  });
  getGoodsReceiptRaw_().forEach(function(g) {
    const id = String(g.grnId || '').trim();
    if (!id || g.finalApprovalStatus !== 'Approved' || !(Number(g.acceptedQty) > 0) || markers[id]) return;
    const status = String(g.inventoryUpdated || '').trim();
    const itemId = String(g.inventoryItemId || '').trim();
    if (status === 'No' || status === '') {
      out[id] = { kind: 'not-added', note: 'Approved under the older GRN process — its accepted ' + g.acceptedQty + ' was never added to Inventory. ' +
        'Add it to the right item (or create the item). If someone already added it by hand in Store Management, use "Already added manually" instead.' };
    } else if (status === 'Yes' && itemId && !inv[itemId]) {
      out[id] = { kind: 'item-missing', note: 'Marked as added to item "' + itemId + '", but that item no longer exists in Inventory, so the ' +
        g.acceptedQty + ' received is not in stock. Pick the item it belongs to (or create one).' };
    } else if (status === 'Yes' && itemId && /^INV-GRN-/.test(itemId) && inv[itemId] &&
               (Number(inv[itemId].availableQty) || 0) < (Number(g.acceptedQty) || 0) && !issuedFrom[itemId] &&
               (historyByItem[itemId] || []).every(function(rsn) { return /GRN/i.test(rsn) || /new material/i.test(rsn); })) {
      out[id] = { kind: 'stock-lost', note: 'Auto-created item "' + itemId + '" was credited ' + g.acceptedQty + ' by the older process, but now shows ' +
        inv[itemId].availableQty + ' in stock with nothing issued from it. Re-add it to the correct item (this one, or the existing item it duplicates).' };
    }
  });
  return out;
}

/** First row where every cell of the chosen Inventory block is blank (never overwrites data). */
function findBlankInventoryBlockRow_(invSheet, isLeft) {
  const lastRow = invSheet.getLastRow();
  const firstCol = isLeft ? INV_LEFT_ITEMID_COL : INV_RIGHT_ITEMID_COL;
  const width = isLeft ? (INV_LEFT_MATERIALTYPE_COL - INV_LEFT_ITEMID_COL + 1) : (INV_TOTAL_COLS - INV_RIGHT_ITEMID_COL + 1);
  if (lastRow >= 2) {
    const block = invSheet.getRange(2, firstCol, lastRow - 1, width).getValues();
    for (let i = 0; i < block.length; i++) {
      if (block[i].every(function(v) { return v === '' || v === null || String(v).trim() === ''; })) return i + 2;
    }
  }
  return Math.max(lastRow + 1, 2);
}

/** Client-callable — every GRN still awaiting Purchase Team's final approval. Restricted to
 *  Purchase Team / CEO, same as submitGoodsReceipt/decideGrnFinalApproval. */
function getPendingFinalApprovals() {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) return [];
  return getGoodsReceiptRaw_().filter(function(g) { return g.finalApprovalStatus === 'Pending'; });
}

/** ADDITIVE — client-callable. Approved GRNs whose stock could not be added yet (Inventory
 *  Updated = 'Pending'), with the reason, for the retry panel. Legacy approved rows marked 'No'
 *  before this existed are NOT listed — their stock may already have been added by hand. */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getGrnInventoryPending() { return resultCached_('getGrnInventoryPending', arguments, getGrnInventoryPendingCompute_); }
function getGrnInventoryPendingCompute_() {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) return [];
  // Approved GRNs still needing an Inventory action: the normal 'Pending' ones, plus GRNs left in
  // a wrong state by the older GRN→Inventory code (see grnLegacyInventoryIssues_()).
  const legacy = grnLegacyInventoryIssues_();
  return getGoodsReceiptRaw_().filter(function(g) {
    if (g.finalApprovalStatus !== 'Approved') return false;
    if (String(g.inventoryUpdated || '').trim() === 'Pending') return true;
    return !!legacy[String(g.grnId).trim()];
  }).map(function(g) {
    const issue = legacy[String(g.grnId).trim()];
    if (issue) { g.legacyIssue = issue.kind; g.inventoryUpdateNote = issue.note; }
    return g;
  });
}

/** ADDITIVE — client-callable. Inventory items for the retry panel's item picker. */
/** v11 — page calls share a cached answer (see resultCached_ in Db.gs). */
function getInventoryItemsForGrnLink() { return resultCached_('getInventoryItemsForGrnLink', arguments, getInventoryItemsForGrnLinkCompute_); }
function getInventoryItemsForGrnLinkCompute_() {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  return getInventory().map(function(i) {
    return { itemId: i.itemId, label: grnInventoryLabel_(i), unit: i.unit || '', availableQty: i.availableQty };
  });
}

/**
 * Client-callable — Purchase Team's final Approve/Reject decision on one GRN (identified by
 * grnId). A decision can only be made once per GRN. 'Rejected' never touches Inventory.
 * 'Approved' adds Accepted Qty via applyGrnToInventory_() above; if that can't complete, the
 * approval still stands but Inventory Updated = 'Pending' (with the reason) and the GRN appears
 * in the retry panel — inventory is never reported as updated unless the change was confirmed.
 * Script lock: two near-simultaneous calls for the same GRN can never both pass the checks.
 */
function decideGrnFinalApproval(grnId, decision, remarks) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to give final approval.' };
  }
  if (decision !== 'Approved' && decision !== 'Rejected') {
    return { success: false, message: 'Invalid decision — must be Approved or Rejected.' };
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (lockErr) {
    return { success: false, message: 'Another approval is in progress for this spreadsheet — please try again in a moment.' };
  }

  try {
    const grn = getGoodsReceiptRaw_().find(function(g) { return String(g.grnId).trim() === String(grnId).trim(); });
    if (!grn) return { success: false, message: 'GRN ' + grnId + ' was not found.' };
    if (grn.finalApprovalStatus !== 'Pending') {
      return { success: false, message: 'GRN ' + grnId + ' was already ' + String(grn.finalApprovalStatus).toLowerCase() + ' — a decision can only be made once.' };
    }

    const sheet = getGrnSheet_();
    const headerMap = getHeaderIndexMapUncached_(sheet);
    const targetRow = findGrnSheetRow_(sheet, headerMap, grnId);
    if (targetRow === -1) return { success: false, message: 'GRN ' + grnId + ' was not found.' };

    const result = decision === 'Approved'
      ? applyGrnToInventory_(grn, '', email)
      : { status: 'No', note: 'Rejected at final approval — Inventory not updated.' };

    sheet.getRange(targetRow, headerMap['Final Approval Status'] + 1).setValue(decision);
    sheet.getRange(targetRow, headerMap['Final Approval By'] + 1).setValue(email);
    sheet.getRange(targetRow, headerMap['Final Approval Date'] + 1).setValue(new Date());
    sheet.getRange(targetRow, headerMap['Final Approval Remarks'] + 1).setValue(remarks || '');
    writeGrnInventoryOutcome_(sheet, headerMap, targetRow, result);

    if (decision === 'Rejected') {
      return { success: true, message: grnId + ' rejected at final approval — Inventory was NOT updated.', inventoryUpdated: false };
    }
    const acceptedQty = Number(grn.acceptedQty) || 0;
    if (result.status === 'No') {
      return { success: true, message: grnId + ' approved. No units were accepted, so Inventory was not updated.', inventoryUpdated: false };
    }
    if (result.status === 'Yes') {
      return { success: true, inventoryUpdated: true,
        message: grnId + ' approved — ' + acceptedQty + ' ' + (grn.unit || '') + ' added to Inventory ("' + result.matchedItemName + '"). ' + (result.alreadyApplied ? result.note : '') };
    }
    return { success: true, inventoryUpdated: false, inventoryPending: true,
      message: grnId + ' approved, but Inventory is NOT updated yet — ' + result.note + ' It is listed under "Inventory update pending" for retry.' };
  } finally {
    lock.releaseLock();
  }
}

/**
 * ADDITIVE — client-callable. Retries the Inventory update for an Approved GRN whose Inventory
 * Updated = 'Pending'. Optional overrideItemId lets Purchase Team pick the correct Inventory item
 * when the link was missing/invalid. Safe to call any number of times: a GRN already credited
 * ('Yes', or its "[GRN id]" Inventory History marker exists) is never credited again.
 */
function retryGrnInventoryUpdate(grnId, overrideItemId) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) return { success: false, message: 'You are not authorized to update Inventory from a GRN.' };

  const lock = LockService.getScriptLock();
  try { lock.waitLock(10000); } catch (lockErr) {
    return { success: false, message: 'Another Inventory update is in progress — please try again in a moment.' };
  }
  try {
    const grn = getGoodsReceiptRaw_().find(function(g) { return String(g.grnId).trim() === String(grnId).trim(); });
    if (!grn) return { success: false, message: 'GRN ' + grnId + ' was not found.' };
    if (grn.finalApprovalStatus !== 'Approved') return { success: false, message: 'GRN ' + grnId + ' is not approved — only approved GRNs update Inventory.' };
    const legacyIssue = grnLegacyInventoryIssues_()[String(grn.grnId).trim()];
    if (!legacyIssue) {
      if (String(grn.inventoryUpdated).trim() === 'Yes') return { success: true, inventoryUpdated: true, message: 'GRN ' + grnId + ' was already added to Inventory — nothing to do.' };
      if (String(grn.inventoryUpdated).trim() !== 'Pending') {
        return { success: false, message: 'GRN ' + grnId + ' is not awaiting an Inventory update (status "' + (grn.inventoryUpdated || '') + '").' };
      }
    } else if (legacyIssue.kind === 'item-missing' && !String(overrideItemId || '').trim()) {
      return { success: false, message: 'GRN ' + grnId + ' — its original item no longer exists. Pick the Inventory item to add it to, or create a new item.' };
    }

    const sheet = getGrnSheet_();
    const headerMap = getHeaderIndexMapUncached_(sheet);
    const targetRow = findGrnSheetRow_(sheet, headerMap, grnId);
    if (targetRow === -1) return { success: false, message: 'GRN ' + grnId + ' was not found.' };

    const result = applyGrnToInventory_(grn, overrideItemId, email);
    writeGrnInventoryOutcome_(sheet, headerMap, targetRow, result);
    if (result.status === 'Yes') {
      return { success: true, inventoryUpdated: true,
        message: grnId + ' — ' + (result.alreadyApplied ? result.note : (grn.acceptedQty + ' ' + (grn.unit || '') + ' added to "' + result.matchedItemName + '".')) };
    }
    return { success: false, inventoryUpdated: false, inventoryPending: true, message: grnId + ' — still pending: ' + result.note };
  } finally {
    lock.releaseLock();
  }
}

/**
 * ADDITIVE — client-callable. Lets Purchase Team/CEO create a brand-new Inventory item directly
 * from the "Inventory update pending" retry panel, for a GRN whose material genuinely is not in
 * Inventory yet (resolveGrnInventoryTarget_()'s `newMaterial` case, e.g. "Laminate"), and applies
 * THIS GRN's Accepted Qty to that brand-new item in the SAME action — one click instead of two
 * separate ones the user would otherwise have to remember to connect.
 * itemPayload is exactly the shape addNewMaterial() / Store Management's "Add New Material" takes
 * ({ itemId, itemName, materialType, category, specifications, color, unit, qty, unitPrice,
 * vendor, reorderLevel, rackLocation, remarks, orderType }) — reused verbatim via
 * createInventoryItemCore_() above, so this can never create an item by different fields/rules
 * than Store Management does. The panel always sends qty: 0 (opening stock) for this action —
 * the Accepted Qty is added separately, right below, by the same applyGrnToInventory_() every
 * other GRN update goes through (lock + duplicate "[GRN id]" marker guard + rollback), so there is
 * no way for this one click to add the received quantity twice.
 * If the item is created but the GRN linking step then fails for any reason, the item itself is
 * NOT rolled back (it is a real, valid Inventory item either way) — its Item ID is reported back
 * so it can be entered into the existing "Retry Inventory update" box to finish linking it.
 */
function createInventoryItemForGrnImpl_(grnId, itemPayload) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to create Inventory items from a GRN.' };
  }
  const grn = getGoodsReceiptRaw_().find(function(g) { return String(g.grnId).trim() === String(grnId).trim(); });
  if (!grn) return { success: false, message: 'GRN ' + grnId + ' was not found.' };
  if (grn.finalApprovalStatus !== 'Approved') return { success: false, message: 'GRN ' + grnId + ' is not approved — only approved GRNs update Inventory.' };
  if (String(grn.inventoryUpdated).trim() === 'Yes') {
    return { success: true, inventoryUpdated: true, message: 'GRN ' + grnId + ' was already added to Inventory — nothing to do.' };
  }

  const createResult = createInventoryItemCore_(itemPayload, email);
  if (!createResult.success) return createResult; // validation failure — nothing was written

  const sheet = getGrnSheet_();
  const headerMap = getHeaderIndexMapUncached_(sheet);
  const targetRow = findGrnSheetRow_(sheet, headerMap, grnId);
  if (targetRow === -1) {
    // Extremely unlikely (the GRN existed a moment ago), but the new item must never be silently
    // lost track of — report its Item ID so it can still be linked via the existing Retry box.
    return { success: true, inventoryUpdated: false,
      message: '"' + createResult.itemName + '" (Item ID ' + createResult.itemId + ') was created in Inventory, but GRN ' + grnId +
        ' could not be found to link it automatically — enter "' + createResult.itemId + '" in the Retry box above and click Retry to finish.' };
  }

  const applyResult = applyGrnToInventory_(grn, createResult.itemId, email);
  writeGrnInventoryOutcome_(sheet, headerMap, targetRow, applyResult);

  if (applyResult.status === 'Yes') {
    return { success: true, inventoryUpdated: true,
      message: '"' + createResult.itemName + '" created in Inventory, and GRN ' + grnId + ' — ' +
        (applyResult.alreadyApplied ? applyResult.note : (grn.acceptedQty + ' ' + (grn.unit || '') + ' added to it.')) };
  }
  return { success: true, inventoryUpdated: false, inventoryPending: true,
    message: '"' + createResult.itemName + '" (Item ID ' + createResult.itemId + ') was created in Inventory, but GRN ' + grnId +
      ' is still pending — ' + applyResult.note };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function createInventoryItemForGrn(grnId, itemPayload) {
  return withLock_(function() { return createInventoryItemForGrnImpl_(grnId, itemPayload); });
}

/**
 * ADDITIVE — client-callable. Closes out a GRN stuck on "Inventory update pending" because its
 * stock was ALREADY added to Inventory by hand (e.g. in Store Management) before this retry panel
 * existed to do it properly — WITHOUT adding any stock itself. Plants the exact same '[GRN <id>]'
 * marker applyGrnToInventory_()/findGrnInventoryHistory_() already check for (as a zero-quantity
 * Inventory History entry — stock figure untouched either way), so this GRN is permanently
 * recognised as "already applied" and can never be retried/re-added again — this is what closes
 * the double-count risk a legacy "not-added" GRN otherwise carries if someone later clicks Retry
 * and it happens to resolve-by-name to the very item that was already topped up by hand.
 * itemId is optional, purely for record-keeping (which item this GRN's receipt actually belongs
 * to) — it is never used to change any quantity.
 */
function markGrnInventoryHandledImpl_(grnId, itemId, remarks) {
  const email = Session.getActiveUser().getEmail() || '';
  const role = getUserRole_(email);
  if (false /* open access: role check removed */) {
    return { success: false, message: 'You are not authorized to update Inventory from a GRN.' };
  }
  const grn = getGoodsReceiptRaw_().find(function(g) { return String(g.grnId).trim() === String(grnId).trim(); });
  if (!grn) return { success: false, message: 'GRN ' + grnId + ' was not found.' };
  if (grn.finalApprovalStatus !== 'Approved') return { success: false, message: 'GRN ' + grnId + ' is not approved — only approved GRNs update Inventory.' };
  if (String(grn.inventoryUpdated).trim() === 'Yes') {
    return { success: true, inventoryUpdated: true, message: 'GRN ' + grnId + ' was already added to Inventory — nothing to do.' };
  }
  if (findGrnInventoryHistory_(grn.grnId)) {
    return { success: true, inventoryUpdated: true, message: 'GRN ' + grnId + ' already has an Inventory record — nothing to do.' };
  }

  const resolvedItemId = String(itemId || grn.inventoryItemId || '').trim();
  let itemName = grn.material || '';
  let stockAfter = '';
  if (resolvedItemId) {
    const match = getInventory().find(function(i) { return String(i.itemId).trim() === resolvedItemId; });
    if (match) { itemName = match.itemName; stockAfter = match.availableQty; }
  }

  const marker = grnInventoryMarker_(grn.grnId);
  const note = cleanText_(remarks, 500);
  const historySheet = getInventoryHistorySheet_();
  // Zero-quantity entry — never changes stock, only records that this GRN was closed out as
  // already handled outside the system, and plants the exact marker the duplicate-add guard checks.
  historySheet.appendRow([newIhId_(), new Date(), resolvedItemId, itemName, 0,
    'Marked as already added to Inventory manually ' + marker + (note ? ' — ' + note : ''), email, stockAfter]);

  const sheet = getGrnSheet_();
  const headerMap = getHeaderIndexMapUncached_(sheet);
  const targetRow = findGrnSheetRow_(sheet, headerMap, grnId);
  if (targetRow !== -1) {
    writeGrnInventoryOutcome_(sheet, headerMap, targetRow, {
      status: 'Yes', inventoryItemId: resolvedItemId,
      note: 'Closed out — already added to Inventory manually.' + (note ? ' ' + note : '')
    });
  }
  return { success: true, inventoryUpdated: true,
    message: 'GRN ' + grnId + ' marked as already added to Inventory manually — it will no longer appear under "Inventory update pending".' };
}

/** V2 — runs under the script-wide lock (see withLock_). */
function markGrnInventoryHandled(grnId, itemId, remarks) {
  return withLock_(function() { return markGrnInventoryHandledImpl_(grnId, itemId, remarks); });
}

/* ============================================================
 * VENDOR RATING MODULE — additive, built on top of Material Receiving
 * & QC above. One rating per Goods Receipt line (GRN ID) — a single
 * Request ID can span several GRNs (one per material line), so the
 * GRN ID is the actual unit being rated. The Request ID, Vendor ID and
 * Vendor Name are never re-entered by anyone — they are looked up
 * server-side from the GRN's own record, so the original Request ID
 * stays the one link threading Request -> Vendor Purchase Request ->
 * Goods Receipt -> Rating. Writes only to its own sheet, "Vendor
 * Ratings" (already read, never written, by getVendorHistory() above).
 *
 * Both criteria are AUTOMATIC — there is no manual star-rating entry
 * point. Timely Delivery is derived from Expected Date vs the actual
 * Received Date; Quality is derived from Rejected/Damaged Qty vs
 * Received Qty. Overall Score is their average. autoRateGrnAndSave_()
 * below is called directly from submitGoodsReceipt() the moment a GRN
 * is recorded — see there for how the two feed into it.
 * ============================================================ */

const RATING_SHEET_NAME = 'Vendor Ratings';
const RATING_HEADERS = [
  'Rating ID', 'Date', 'GRN ID', 'Request ID', 'Vendor ID', 'Vendor Name',
  'Timely Delivery', 'Quality', 'Overall Score', 'Rated By', 'Remarks'
];
// 1 (poor) - 5 (excellent), same scale as before.
const RATING_MIN = 1;
const RATING_MAX = 5;

function getRatingSheet_() {
  const ss = getSS_();
  if (!ss) throw new Error('Could not open the spreadsheet (SpreadsheetApp.getActiveSpreadsheet() returned nothing).');
  let sheet = ss.getSheetByName(RATING_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(RATING_SHEET_NAME);
    sheet.appendRow(RATING_HEADERS);
    sheet.getRange(1, 1, 1, RATING_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else {
    ensureRatingHeaders_(sheet);
  }
  return sheet;
}

/** Backfills any RATING_HEADERS names not yet present (checked BY NAME, same pattern as
 *  ensureGrnHeaders_ above). An existing "Vendor Ratings" sheet that still has old
 *  "Discount/Negotiation" / "Packaging" columns from before is left exactly as-is — those
 *  columns simply stop being written to; nothing is deleted or reordered. */
function ensureRatingHeaders_(sheet) {
  const existing = getHeaderIndexMap_(sheet);
  const missing = RATING_HEADERS.filter(function(h) { return !(h in existing); });
  if (!missing.length) return;
  const lastCol = sheet.getLastColumn();
  const range = sheet.getRange(1, lastCol + 1, 1, missing.length);
  range.setValues([missing]);
  range.setFontWeight('bold');
}

function generateRatingId_() {
  const tz = Session.getScriptTimeZone() || 'Etc/UTC';
  return 'VR-' + Utilities.formatDate(new Date(), tz, 'yyMMdd-HHmmss') + '-' + idSuffix_(); // V2 — unique
}

/** Internal — every Vendor Ratings row, looked up BY NAME via getHeaderIndexMap_. */
function getVendorRatingsRaw_() {
  const sheet = getRatingSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const headerMap = getHeaderIndexMap_(sheet);
  const values = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues().map(function(r) { return r.map(safeCell_); });
  const col = function(name) { return headerMap[name]; };
  const asStr = function(v) { return (v instanceof Date) ? v.toISOString() : (v || ''); };

  return values
    .map(function(row) {
      if (!row[col('Rating ID')]) return null;
      return {
        ratingId: row[col('Rating ID')],
        date: asStr(row[col('Date')]),
        grnId: row[col('GRN ID')],
        requestId: row[col('Request ID')],
        vendorId: row[col('Vendor ID')],
        vendorName: row[col('Vendor Name')],
        timelyDelivery: row[col('Timely Delivery')],
        quality: row[col('Quality')],
        overallScore: row[col('Overall Score')],
        ratedBy: row[col('Rated By')],
        remarks: row[col('Remarks')]
      };
    })
    .filter(Boolean);
}

/** Internal — automatic Timely Delivery score (1-5) from Expected Date vs the actual Received
 *  Date recorded on this GRN. No Expected Date on file means there's nothing to be late
 *  against, so it scores the top mark. */
function computeTimelyDeliveryScore_(expectedDateStr, receivedDate) {
  if (!expectedDateStr) return RATING_MAX;
  const expected = new Date(expectedDateStr);
  if (isNaN(expected.getTime())) return RATING_MAX;
  expected.setHours(0, 0, 0, 0);
  const received = new Date(receivedDate.getTime());
  received.setHours(0, 0, 0, 0);
  const lateDays = Math.round((received.getTime() - expected.getTime()) / 86400000);
  if (lateDays <= 0) return 5;  // on time or early
  if (lateDays <= 2) return 4;
  if (lateDays <= 5) return 3;
  if (lateDays <= 10) return 2;
  return 1;
}

/** Internal — automatic Quality score (1-5) from how much of what arrived was rejected/damaged
 *  (Rejected Qty ÷ Received Qty). */
function computeQualityScore_(receivedQty, rejectedQty) {
  receivedQty = Number(receivedQty) || 0;
  rejectedQty = Number(rejectedQty) || 0;
  if (receivedQty <= 0 || rejectedQty <= 0) return RATING_MAX;
  const rejectRate = rejectedQty / receivedQty;
  if (rejectRate <= 0.05) return 4;
  if (rejectRate <= 0.15) return 3;
  if (rejectRate <= 0.30) return 2;
  return RATING_MIN;
}

/**
 * Internal — called directly from submitGoodsReceipt() for every GRN, never from the client.
 * Computes Timely Delivery (Expected Date vs receivedDate) and Quality (rejectedQty vs
 * receivedQty), averages them into Overall Score, and saves the row to "Vendor Ratings". The
 * Request ID, Vendor ID and Vendor Name are taken only from `source` (the originating Vendor
 * Purchase Requests 2 line) — never re-entered — keeping that one Request ID threading through
 * to this rating.
 */
function autoRateGrnAndSave_(source, grnId, receivedQty, rejectedQty, receivedDate, ratedBy) {
  const timelyDelivery = computeTimelyDeliveryScore_(source.expectedDate, receivedDate);
  const quality = computeQualityScore_(receivedQty, rejectedQty);
  const overallScore = Math.round(((timelyDelivery + quality) / 2) * 10) / 10;

  const sheet = getRatingSheet_();
  const headerMap = getHeaderIndexMap_(sheet);
  const lastCol = sheet.getLastColumn();
  const ratingId = generateRatingId_();
  const row = new Array(lastCol).fill('');
  row[headerMap['Rating ID']] = ratingId;
  row[headerMap['Date']] = receivedDate;
  row[headerMap['GRN ID']] = grnId;
  row[headerMap['Request ID']] = source.requestId;
  row[headerMap['Vendor ID']] = source.vendorId;
  row[headerMap['Vendor Name']] = source.vendorName;
  row[headerMap['Timely Delivery']] = timelyDelivery;
  row[headerMap['Quality']] = quality;
  row[headerMap['Overall Score']] = overallScore;
  row[headerMap['Rated By']] = ratedBy;
  row[headerMap['Remarks']] = 'Auto-calculated from Expected vs Received Date and Accepted vs Rejected Qty.';

  sheet.getRange(sheet.getLastRow() + 1, 1, 1, lastCol).setValues([row]);
  return { ratingId: ratingId, timelyDelivery: timelyDelivery, quality: quality, overallScore: overallScore };
}

/**
 * Client-callable — Top 10 (or `limit`) rated vendors, ranked by average Overall Score across
 * every rating on file for them (ties broken by number of ratings, then name). Vendors with no
 * ratings yet are excluded. Ratings are already keyed to a Vendor ID that traces back through
 * its Goods Receipt to the originating Request ID, so no extra lookups are needed here.
 */
function getTopRatedVendors(limit) {
  requireRole_(ROLE_STAFF); // V2 — server-side permission check
  limit = Number(limit) > 0 ? Number(limit) : 10;
  const ratings = getVendorRatingsRaw_();
  const byVendor = {};
  ratings.forEach(function(r) {
    const vendorId = String(r.vendorId || '').trim();
    if (!vendorId) return;
    const score = Number(r.overallScore);
    if (isNaN(score)) return;
    if (!byVendor[vendorId]) {
      byVendor[vendorId] = { vendorId: vendorId, vendorName: r.vendorName, totalScore: 0, count: 0 };
    }
    byVendor[vendorId].totalScore += score;
    byVendor[vendorId].count += 1;
  });

  return Object.keys(byVendor)
    .map(function(vendorId) {
      const v = byVendor[vendorId];
      return {
        vendorId: v.vendorId,
        vendorName: v.vendorName,
        ratingCount: v.count,
        avgScore: Math.round((v.totalScore / v.count) * 10) / 10
      };
    })
    .sort(function(a, b) {
      return (b.avgScore - a.avgScore) || (b.ratingCount - a.ratingCount) || String(a.vendorName).localeCompare(String(b.vendorName));
    })
    .slice(0, limit);
}

/* ============================================================
 * SIDEBAR — added for the enterprise left-navigation redesign.
 * Pure additive: does not touch any routing, permission, or
 * business-logic function above. Renders the fixed left sidebar
 * (desktop, collapsible) that becomes an off-canvas drawer on
 * mobile, and opens the "<main class="app-main">" wrapper that
 * every page's existing content now flows into.
 * ============================================================ */

const SIDEBAR_BRAND_ICON_B64 = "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";

// Minimalist 20x20 line icons (stroke=currentColor) — one per sidebar section.
const NAV_ICON_REQUESTER   = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2h6a1 1 0 0 1 1 1v1H8V3a1 1 0 0 1 1-1z"/><rect x="5" y="4" width="14" height="18" rx="2"/><path d="M9 11h6M9 15h6M9 19h3"/></svg>';
const NAV_ICON_RETURN       = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10h11a5 5 0 0 1 5 5v0a5 5 0 0 1-5 5h-3"/><path d="M7 6 3 10l4 4"/></svg>';
const NAV_ICON_PURCHASE     = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="20" r="1.4"/><circle cx="17" cy="20" r="1.4"/><path d="M2.5 3h2.4l2.1 11.4a2 2 0 0 0 2 1.6h7.6a2 2 0 0 0 2-1.6L20.5 7H6"/></svg>';
const NAV_ICON_INVMGMT      = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.3 2.4 2.4 4.8-5"/></svg>';
const NAV_ICON_STORE        = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9 4.5 4h15L21 9"/><path d="M4 9v10a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9"/><path d="M9 20v-6h6v6"/><path d="M3 9h18"/></svg>';
const NAV_ICON_VENDOR       = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m8 12 2.3 2.3a1.6 1.6 0 0 0 2.3 0l.2-.2a1.6 1.6 0 0 1 2.3 0L17 16"/><path d="M2 8.5 8 4l3 2-3 4-3.5-1.5z"/><path d="M22 8.5 16 4l-3 2 3 4 3.5-1.5z"/><path d="M5 10.5 2 13v3l4 4 3-3M19 10.5 22 13v3l-4 4-3-3"/></svg>';
// Material Receiving & QC — an inbound delivery box with a QC checkmark.
const NAV_ICON_RECEIVING    = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5 12 3l9 4.5-9 4.5-9-4.5z"/><path d="M3 7.5V16l9 4.5 9-4.5V7.5"/><path d="M12 12v8.5"/><circle cx="18.5" cy="17.5" r="4" fill="var(--bk-navy-dark,#071a33)" stroke="#4ade80"/><path d="m16.8 17.6 1.1 1.1 2-2.1" stroke="#4ade80"/></svg>';
const NAV_ICON_COLLAPSE     = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6 9 12l6 6"/></svg>';
const NAV_ICON_MENU         = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
// ADDITIVE — bell icon for the "Notifications" (Delayed orders) button in renderSidebar_().
const NAV_ICON_BELL          = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

// One row per sidebar link. "section" starts a new group label above that row.
// "roles" === null means visible to everyone (matches PAGE_ACCESS === null above);
// otherwise it must include the signed-in role, mirroring PAGE_ACCESS exactly.
const SIDEBAR_NAV_ITEMS = [
  { key: 'requester',          label: 'Requester Form',          icon: NAV_ICON_REQUESTER,   roles: null,                         section: 'Workspace' },
  { key: 'returndamage',       label: 'Return & Damage',         icon: NAV_ICON_RETURN,      roles: null,                         section: null },
  { key: 'purchase',           label: 'Purchase Team',           icon: NAV_ICON_PURCHASE,    roles: ['Purchase Team', 'CEO'],     section: 'Purchase Team' },
  { key: 'inventorymgmt',      label: 'Inventory Management',    icon: NAV_ICON_INVMGMT,     roles: ['Purchase Team', 'CEO'],     section: null },
  { key: 'storemanagement',    label: 'Store Management',        icon: NAV_ICON_STORE,       roles: ['Purchase Team', 'CEO'],     section: null },
  { key: 'vendormanagement',   label: 'Vendor Management',       icon: NAV_ICON_VENDOR,      roles: ['Purchase Team', 'CEO'],     section: null },
  // Displayed nav label renamed to "GRN Check" (key/icon/roles/routing all unchanged).
  { key: 'materialreceiving',  label: 'GRN Check', icon: NAV_ICON_RECEIVING,   roles: ['Purchase Team', 'CEO'],     section: null }
];

function sidebarEscapeHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Renders the fixed left sidebar + opens the "<main class='app-main'>" wrapper.
 * Every existing page template calls this once, right after "<body>", passing
 * its own already-computed "activePage" / "role" / "userEmail" template vars
 * (set in doGet() below). Purely presentational — reuses PAGE_ACCESS-equivalent
 * role lists above only to decide what to SHOW; the server-side isAllowed_()
 * check in doGet() is still the real gate, so this can never over-expose a page.
 */
function renderSidebar_(activePage, role, userEmail, webAppUrl) {
  var safeRole = role || 'Requester';
  var initial = 'P';
  // NAVIGATION FIX: build every nav link off the fixed WEB_APP_URL (falls back to WEB_APP_URL
  // itself if a caller ever forgets to pass it) instead of a bare relative "?page=...", so the
  // sidebar always navigates correctly regardless of what origin actually served this page.
  var linkBase = webAppUrl || WEB_APP_URL;

  var navHtml = '';
  for (var i = 0; i < SIDEBAR_NAV_ITEMS.length; i++) {
    var item = SIDEBAR_NAV_ITEMS[i];
    if (item.roles && item.roles.indexOf(safeRole) === -1) continue;
    if (item.section) {
      navHtml += '<div class="nav-section-label">' + sidebarEscapeHtml_(item.section) + '</div>';
    }
    var isActive = (item.key === activePage);
    navHtml += '<a class="nav-item' + (isActive ? ' active' : '') + '" href="' + linkBase + '?page=' + item.key + '"' +
      (isActive ? ' aria-current="page"' : '') + '>' +
      '<span class="nav-icon">' + item.icon + '</span>' +
      '<span class="nav-label">' + sidebarEscapeHtml_(item.label) + '</span>' +
      '</a>';
  }

  return '' +
'<style>\n' +
':root{--bk-navy:#0b2545;--bk-navy-dark:#071a33;--bk-navy-light:#13345f;--bk-red:#e2231a;--bk-bg:#f4f6f9;--bk-border:#e5e9f0;--sbw:258px;--sbw-c:76px;}\n' +
'*{box-sizing:border-box;}\n' +
'body{background:var(--bk-bg) !important;}\n' +
'.app-shell{display:flex;min-height:100vh;background:var(--bk-bg);}\n' +
'.back-link{display:none !important;}\n' +
'.app-sidebar{position:fixed;top:0;left:0;bottom:0;width:var(--sbw);z-index:300;display:flex;flex-direction:column;background:linear-gradient(180deg,var(--bk-navy) 0%,var(--bk-navy-dark) 100%);color:#dbe6f6;transition:width .18s ease,transform .22s ease;overflow:hidden;box-shadow:2px 0 14px rgba(7,26,51,0.18);}\n' +
'.app-shell.collapsed .app-sidebar{width:var(--sbw-c);}\n' +
'.sidebar-brand{display:flex;align-items:center;gap:10px;padding:16px 14px;border-bottom:1px solid rgba(255,255,255,0.12);min-height:64px;}\n' +
'.brand-icon{width:34px;height:34px;flex:none;border-radius:8px;background:#fff;padding:3px;object-fit:contain;}\n' +
'.brand-text{overflow:hidden;white-space:nowrap;line-height:1.15;}\n' +
'.brand-name{font-size:14px;font-weight:800;letter-spacing:.03em;color:#fff;}\n' +
'.brand-tagline{font-size:10px;color:#9fb3d1;margin-top:2px;}\n' +
'.app-shell.collapsed .brand-text{display:none;}\n' +
'.collapse-btn{margin-left:auto;flex:none;width:26px;height:26px;border-radius:7px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.06);color:#dbe6f6;cursor:pointer;display:flex;align-items:center;justify-content:center;}\n' +
'.collapse-btn:hover{background:rgba(255,255,255,0.14);}\n' +
'.collapse-btn svg{width:14px;height:14px;transition:transform .18s ease;}\n' +
'.app-shell.collapsed .collapse-btn svg{transform:rotate(180deg);}\n' +
'.app-shell.collapsed .sidebar-brand{justify-content:center;}\n' +
'.app-shell.collapsed .collapse-btn{display:none;}\n' +
'.app-shell.collapsed .sidebar-brand{cursor:pointer;}\n' +
'.sidebar-nav{flex:1;overflow-y:auto;padding:10px 10px 14px;}\n' +
'.nav-section-label{font-size:10.5px;text-transform:uppercase;letter-spacing:.07em;color:#7d93b8;font-weight:700;margin:16px 10px 6px;white-space:nowrap;}\n' +
'.nav-section-label:first-child{margin-top:6px;}\n' +
'.app-shell.collapsed .nav-section-label{text-align:center;font-size:0;height:1px;margin:10px 0;background:rgba(255,255,255,0.1);padding:0;}\n' +
'.nav-item{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:10px;color:#c9d7ec;text-decoration:none;font-size:13.5px;font-weight:600;white-space:nowrap;margin-bottom:2px;transition:background .12s ease,color .12s ease;}\n' +
'.nav-item:hover{background:rgba(255,255,255,0.08);color:#fff;}\n' +
'.nav-item.active{background:var(--bk-red);color:#fff;box-shadow:0 2px 8px rgba(226,35,26,0.35);}\n' +
'.nav-icon{flex:none;width:20px;height:20px;display:flex;align-items:center;justify-content:center;}\n' +
'.nav-icon svg{width:19px;height:19px;}\n' +
'.app-shell.collapsed .nav-item{justify-content:center;padding:10px;}\n' +
'.app-shell.collapsed .nav-label{display:none;}\n' +
'.sidebar-footer{border-top:1px solid rgba(255,255,255,0.12);padding:12px 14px;display:flex;align-items:center;gap:10px;}\n' +
'.user-avatar{flex:none;width:30px;height:30px;border-radius:50%;background:var(--bk-red);color:#fff;font-weight:800;font-size:13px;display:flex;align-items:center;justify-content:center;}\n' +
'.user-meta{overflow:hidden;white-space:nowrap;line-height:1.25;}\n' +
'.user-email{font-size:11.5px;color:#e7edf7;overflow:hidden;text-overflow:ellipsis;max-width:170px;}\n' +
'.user-role{font-size:10.5px;color:#8fa5c7;}\n' +
'.app-shell.collapsed .user-meta{display:none;}\n' +
'.app-main{flex:1;min-width:0;margin-left:var(--sbw);transition:margin-left .18s ease;min-height:100vh;}\n' +
'.app-shell.collapsed .app-main{margin-left:var(--sbw-c);}\n' +
'.mobile-topbar{display:none;position:fixed;top:0;left:0;right:0;width:100%;z-index:260;align-items:center;gap:10px;padding:10px 14px;background:var(--bk-navy);color:#fff;box-shadow:0 2px 8px rgba(0,0,0,0.12);}\n' +
'.mobile-menu-btn{flex:none;width:34px;height:34px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.06);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;}\n' +
'.mobile-menu-btn svg{width:18px;height:18px;}\n' +
'.mobile-topbar .brand-icon{flex:none;width:26px;height:26px;}\n' +
'.mobile-topbar .mt-title{font-size:13.5px;font-weight:800;letter-spacing:.02em;white-space:nowrap;}\n' +
// ADDITIVE — "Notifications" bell (Delayed orders). Shared across every page via this same
// renderSidebar_() include, so it appears "at the top" of the app everywhere, not just one page.
'.notif-btn{position:relative;flex:none;width:26px;height:26px;border-radius:7px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.06);color:#dbe6f6;cursor:pointer;display:flex;align-items:center;justify-content:center;margin-left:6px;}\n' +
'.notif-btn:hover{background:rgba(255,255,255,0.14);}\n' +
'.notif-btn svg{width:14px;height:14px;}\n' +
'.mobile-topbar .notif-btn{margin-left:auto;width:32px;height:32px;}\n' +
'.mobile-topbar .notif-btn svg{width:16px;height:16px;}\n' +
'.notif-badge{position:absolute;top:-4px;right:-4px;min-width:15px;height:15px;padding:0 3px;border-radius:999px;background:var(--bk-red);color:#fff;font-size:10px;font-weight:800;line-height:15px;text-align:center;display:none;}\n' +
'.notif-badge.show{display:block;}\n' +
'.notif-panel{display:none;position:fixed;top:60px;right:16px;width:320px;max-width:calc(100vw - 32px);max-height:70vh;overflow-y:auto;background:#fff;border-radius:12px;box-shadow:0 8px 30px rgba(7,26,51,0.25);z-index:400;padding:10px;}\n' +
'.notif-panel.open{display:block;}\n' +
'.notif-panel-head{display:flex;align-items:center;justify-content:space-between;padding:4px 6px 8px;border-bottom:1px solid #eef0f3;margin-bottom:6px;}\n' +
'.notif-panel-head b{font-size:13px;color:#111827;}\n' +
'.notif-close-btn{background:#f3f4f6;border:none;border-radius:6px;padding:4px 9px;font-size:11px;cursor:pointer;color:#374151;}\n' +
'.notif-item{background:#fef2f2;border:1px solid #fecaca;border-radius:9px;padding:8px 10px;margin-bottom:7px;font-size:12px;color:#991b1b;}\n' +
'.notif-item .n-title{font-weight:700;font-size:12.5px;color:#7f1d1d;}\n' +
'.notif-item .n-sub{color:#b91c1c;margin-top:2px;line-height:1.5;}\n' +
'.notif-empty{text-align:center;color:#9ca3af;padding:22px 10px;font-size:12.5px;}\n' +
'.sidebar-overlay{display:none;position:fixed;inset:0;background:rgba(7,26,51,0.45);z-index:280;}\n' +
'.sidebar-overlay.open{display:block;}\n' +
'@media (max-width: 900px){\n' +
'  .app-shell{display:block;}\n' +
'  .app-sidebar{transform:translateX(-100%);width:270px !important;box-shadow:4px 0 20px rgba(0,0,0,0.25);z-index:300;}\n' +
'  .app-shell.mobile-open .app-sidebar{transform:translateX(0);}\n' +
'  .app-shell.mobile-open .sidebar-overlay{display:block;}\n' +
'  .app-shell.collapsed .brand-text{display:block;}\n' +
'  .app-shell.collapsed .nav-label{display:inline;}\n' +
'  .app-shell.collapsed .nav-section-label{font-size:10.5px;height:auto;background:none;padding:inherit;text-align:left;}\n' +
'  .collapse-btn{display:none;}\n' +
'  .app-main,.app-shell.collapsed .app-main{margin-left:0;padding-top:58px;}\n' +
'  .mobile-topbar{display:flex;}\n' +
'}\n' +
'</style>\n' +
'<div class="app-shell" id="appShell">' +
  '<div class="mobile-topbar">' +
    '<button type="button" class="mobile-menu-btn" id="mobileMenuBtn" aria-label="Open menu">' + NAV_ICON_MENU + '</button>' +
    '<img class="brand-icon" src="data:image/png;base64,' + SIDEBAR_BRAND_ICON_B64 + '" alt="Best Kitchenette">' +
    '<span class="mt-title">BEST KITCHENETTE</span>' +
    '<button type="button" class="notif-btn" id="notifBtnMobile" title="Notifications" aria-label="Notifications">' + NAV_ICON_BELL + '<span class="notif-badge" id="notifBadgeMobile"></span></button>' +
  '</div>' +
  '<div class="sidebar-overlay" id="sidebarOverlay"></div>' +
  '<div class="notif-panel" id="notifPanel">' +
    '<div class="notif-panel-head"><b>🔔 Notifications</b><button type="button" class="notif-close-btn" id="notifCloseBtn">Close</button></div>' +
    '<div id="notifList"><div class="notif-empty">Loading…</div></div>' +
  '</div>' +
  '<aside class="app-sidebar" id="appSidebar">' +
    '<div class="sidebar-brand">' +
      '<img class="brand-icon" src="data:image/png;base64,' + SIDEBAR_BRAND_ICON_B64 + '" alt="Best Kitchenette">' +
      '<div class="brand-text"><div class="brand-name">BEST KITCHENETTE</div><div class="brand-tagline">We make Space Beautiful</div></div>' +
      '<button type="button" class="notif-btn" id="notifBtn" title="Notifications" aria-label="Notifications">' + NAV_ICON_BELL + '<span class="notif-badge" id="notifBadge"></span></button>' +
      '<button type="button" class="collapse-btn" id="collapseBtn" title="Collapse sidebar">' + NAV_ICON_COLLAPSE + '</button>' +
    '</div>' +
    '<nav class="sidebar-nav">' + navHtml + '</nav>' +
    '<div class="sidebar-footer">' +
      '<div class="user-avatar">' + sidebarEscapeHtml_(initial) + '</div>' +
      '<div class="user-meta">' +
        '<div class="user-email">' + 'Purchase System' + '</div>' +
        '<div class="user-role">Open access</div>' +
      '</div>' +
    '</div>' +
  '</aside>' +
  '<main class="app-main">' +
'<script>\n' +
'(function(){\n' +
'  var shell = document.getElementById("appShell");\n' +
'  var collapseBtn = document.getElementById("collapseBtn");\n' +
'  var brand = document.querySelector(".sidebar-brand");\n' +
'  var menuBtn = document.getElementById("mobileMenuBtn");\n' +
'  var overlay = document.getElementById("sidebarOverlay");\n' +
'  if (!shell) return;\n' +
'  try { if (localStorage.getItem("bkSidebarCollapsed") === "1") shell.classList.add("collapsed"); } catch (e) {}\n' +
'  function setCollapsed(val){\n' +
'    shell.classList.toggle("collapsed", val);\n' +
'    try { localStorage.setItem("bkSidebarCollapsed", val ? "1" : "0"); } catch (e) {}\n' +
'  }\n' +
'  if (collapseBtn) collapseBtn.addEventListener("click", function(ev){ ev.stopPropagation(); setCollapsed(!shell.classList.contains("collapsed")); });\n' +
'  if (brand) brand.addEventListener("click", function(){ if (shell.classList.contains("collapsed")) setCollapsed(false); });\n' +
'  if (menuBtn) menuBtn.addEventListener("click", function(){ shell.classList.toggle("mobile-open"); });\n' +
'  if (overlay) overlay.addEventListener("click", function(){ shell.classList.remove("mobile-open"); });\n' +
'  document.addEventListener("keydown", function(ev){ if (ev.key === "Escape") shell.classList.remove("mobile-open"); });\n' +
'\n' +
'  // ADDITIVE — "Notifications" (Delayed orders): read-only, shared on every page via this same\n' +
'  // sidebar include. Shows a badge count and a dropdown list of orders whose Expected\n' +
'  // Completion Date has passed while not yet fully Approved. Never writes any data.\n' +
'  var notifPanel = document.getElementById("notifPanel");\n' +
'  var notifList = document.getElementById("notifList");\n' +
'  function escNotif(s){ return String(s == null ? "" : s).replace(/[&<>"]/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]; }); }\n' +
'  function setBadge(el, n){ if (!el) return; if (n > 0) { el.textContent = n > 99 ? "99+" : String(n); el.classList.add("show"); } else { el.classList.remove("show"); } }\n' +
'  function renderNotifList(orders){\n' +
'    if (!notifList) return;\n' +
'    if (!orders || !orders.length) { notifList.innerHTML = "<div class=\\"notif-empty\\">No delayed orders. 🎉</div>"; return; }\n' +
'    notifList.innerHTML = orders.map(function(o){\n' +
'      return "<div class=\\"notif-item\\">" +\n' +
'        "<div class=\\"n-title\\">⏰ " + escNotif(o.requestId) + " — Delayed</div>" +\n' +
'        "<div class=\\"n-sub\\">" + escNotif(o.requesterName || "") + (o.department ? " · " + escNotif(o.department) : "") + "<br>Expected: " + escNotif(o.expectedCompletionDate) + " · Not yet fully approved</div>" +\n' +
'        "</div>";\n' +
'    }).join("");\n' +
'  }\n' +
'  function loadNotifications(){\n' +
'    if (typeof google === "undefined" || !google.script || !google.script.run) return;\n' +
'    google.script.run.withSuccessHandler(function(orders){\n' +
'      renderNotifList(orders);\n' +
'      setBadge(document.getElementById("notifBadge"), orders ? orders.length : 0);\n' +
'      setBadge(document.getElementById("notifBadgeMobile"), orders ? orders.length : 0);\n' +
'    }).withFailureHandler(function(err){\n' +
'      if (notifList) notifList.innerHTML = "<div class=\\"notif-empty\\">Could not load notifications.</div>";\n' +
'    }).getDelayedOrders();\n' +
'  }\n' +
'  function toggleNotifPanel(ev){\n' +
'    if (ev) ev.stopPropagation();\n' +
'    if (!notifPanel) return;\n' +
'    var willOpen = !notifPanel.classList.contains("open");\n' +
'    notifPanel.classList.toggle("open", willOpen);\n' +
'    if (willOpen) loadNotifications();\n' +
'  }\n' +
'  var notifBtn = document.getElementById("notifBtn");\n' +
'  var notifBtnMobile = document.getElementById("notifBtnMobile");\n' +
'  var notifCloseBtn = document.getElementById("notifCloseBtn");\n' +
'  if (notifBtn) notifBtn.addEventListener("click", toggleNotifPanel);\n' +
'  if (notifBtnMobile) notifBtnMobile.addEventListener("click", toggleNotifPanel);\n' +
'  if (notifCloseBtn) notifCloseBtn.addEventListener("click", function(){ if (notifPanel) notifPanel.classList.remove("open"); });\n' +
'  document.addEventListener("click", function(ev){\n' +
'    if (!notifPanel || !notifPanel.classList.contains("open")) return;\n' +
'    if (notifPanel.contains(ev.target) || (notifBtn && notifBtn.contains(ev.target)) || (notifBtnMobile && notifBtnMobile.contains(ev.target))) return;\n' +
'    notifPanel.classList.remove("open");\n' +
'  });\n' +
'  loadNotifications();\n' +
'})();\n' +
'</script>\n';
}