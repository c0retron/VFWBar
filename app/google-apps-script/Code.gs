// VFW Bar POS -- Google Sheets sync endpoint.
// Deploy this as a Web App bound to the target spreadsheet. See SETUP.md.
//
// The app POSTs one JSON payload per closed day: { secret, type: 'day', summary }.
// summary.salesRows and summary.bookRows are already resolved to readable
// names by the app (see closeDay() in ../src/store.js) -- this script just
// appends rows, creating each tab with headers on first use.
//
// It also handles { type: 'products' } (full snapshot, replaces the Products
// tab each time -- see enqueueProductsSync() in ../src/sync.js) and
// { type: 'pull' } (reads everything back for the app's one-time "Restore
// from Google Sheet" -- the only path where data flows sheet -> app; every
// other sync is one-way app -> sheet).

var SHARED_SECRET = 'CHANGE_ME'; // Must match the secret entered in the app's Admin > Google Sheets sync.

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    if (body.secret !== SHARED_SECRET) {
      return json_({ ok: false, error: 'bad secret' });
    }
    if (body.type === 'day') {
      writeDay_(body.summary);
      // The day is already saved at this point -- a report failure must not
      // fail the request, or the app would retry and duplicate the day's rows.
      var report = null;
      try { report = autoReport_(body.summary, body.reportTo); } catch (err) { report = { error: String(err) }; }
      return json_({ ok: true, report: report });
    }
    if (body.type === 'report') {
      if (!/^\d{4}-\d{2}$/.test(String(body.month || ''))) return json_({ ok: false, error: 'bad month: ' + body.month });
      var sentTo = sendReport_(body.month, body.reportTo);
      return json_({ ok: true, sentTo: sentTo, month: body.month });
    }
    if (body.type === 'products') {
      writeProducts_(body.products);
      return json_({ ok: true });
    }
    if (body.type === 'shoppingList') {
      writeShoppingList_(body.list);
      return json_({ ok: true });
    }
    if (body.type === 'pull') {
      return json_({
        ok: true,
        products: readSheet_('Products'),
        book: readSheet_('Book'),
        sales: readSheet_('Sales'),
        closeouts: readSheet_('Close-out'),
        shopping: readSheet_('Shopping'),
      });
    }
    return json_({ ok: false, error: 'unknown type: ' + body.type });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
  } else if (sh.getLastRow() === 0) {
    sh.appendRow(headers);
  } else if (sh.getLastColumn() < headers.length) {
    // New columns only ever get appended, so the existing header row is a
    // prefix of `headers` -- fill in the labels for the new trailing ones.
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sh;
}

// Reads a sheet back as an array of {Header: value} objects, keyed by
// whatever's in row 1 -- used only by the 'pull' restore path.
function readSheet_(name) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return [];
  var values = sh.getDataRange().getValues();
  var headers = values[0];
  return values.slice(1).map(function (row) {
    var obj = {};
    headers.forEach(function (h, i) { obj[h] = row[i]; });
    return obj;
  });
}

function writeDay_(summary) {
  // Appending 'Card tips' at the end rather than inserting it earlier in the
  // list -- safe for a sheet that already has rows from before this column
  // existed (new rows just get one more trailing value; nothing shifts).
  var co = sheet_('Close-out', ['Day', 'Date', 'DateISO', 'Cash sales', 'Card sales', 'Book sales', 'Comps', 'Book pay-downs (cash)', 'Book pay-downs (card)', 'Counted', 'Over/short', 'Deposit', 'Till kept', 'Card batch total', 'Card tips paid out', 'Till at start', 'Tips paid (bills)', 'Book credit used']);
  co.appendRow([summary.d, summary.dateLabel, summary.dayIso, summary.cash, summary.card, summary.book, summary.comps, summary.bookPayCash, summary.bookPayCard, summary.counted, summary.over, summary.deposit, summary.till, summary.cardBatch, summary.cardTips || 0,
    summary.openingTill != null ? summary.openingTill : '', summary.tipPaid != null ? summary.tipPaid : '', summary.creditUsed || 0]);

  // DateISO is per-row so the monthly report never has to guess a sale's date
  // from its day number (day numbers restart after a restore-from-sheet).
  var sales = sheet_('Sales', ['Day', 'Hour', 'Product', 'Category', 'Customer', 'Qty', 'Price', 'Payment', 'DateISO']);
  (summary.salesRows || []).forEach(function (r) {
    sales.appendRow([summary.d, r.hour, r.product, r.category, r.customer, r.qty, r.price, r.pay, summary.dayIso || '']);
  });

  var book = sheet_('Book', ['Day', 'Timestamp', 'Customer', 'Kind', 'Amount', 'Method', 'Note']);
  (summary.bookRows || []).forEach(function (r) {
    book.appendRow([summary.d, new Date(r.ts), r.customer, r.kind, r.amount, r.method, r.note]);
  });
}

// Full replace, not append -- Products is current-state, not history, so a
// stale/deleted product shouldn't linger.
function writeProducts_(products) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('Products');
  if (sh) ss.deleteSheet(sh);
  sh = ss.insertSheet('Products');
  sh.appendRow(['Name', 'Category', 'Price', 'Active', 'Qty', 'UnitsPerSale', 'RestockUnit']);
  (products || []).forEach(function (p) {
    sh.appendRow([p.name, p.cat, p.price, p.active ? 'Yes' : 'No', p.qty, p.unitsPerSale, p.restockUnit]);
  });
}

// Append-only history, one row per item ordered on a confirmed shopping list.
function writeShoppingList_(list) {
  var sh = sheet_('Shopping', ['List date', 'Product', 'Category', 'Units ordered', 'Restock unit size', 'Drinks added']);
  (list.items || []).forEach(function (it) {
    sh.appendRow([new Date(list.confirmedAt), it.name, it.cat, it.units, it.restockUnit, it.unitsAdded]);
  });
}

// Run this once manually from the Apps Script editor (select doGet from the
// function dropdown, click Run) to sanity-check the script has spreadsheet
// access before deploying -- it just confirms which sheet it's bound to.
function doGet() {
  return json_({ ok: true, boundTo: SpreadsheetApp.getActiveSpreadsheet().getName() });
}

// ---------------------------------------------------------------------------
// Monthly sales report (Excel, emailed). Built in a throwaway spreadsheet so
// the attachment only holds report tabs -- no customer names, no Book tab --
// then exported as .xlsx and trashed. Charts use the Sheets advanced service
// (Services → Google Sheets API must be added in the editor; see SETUP.md)
// because that's the reliable way to get value labels on the bars.
// ---------------------------------------------------------------------------

var MONTHS_ = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
var DOW_ = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var CAT_ORDER_ = ['Beer', 'Liquor', 'Wine', 'Soda', 'Food'];
var MONEY_FMT_ = '$#,##0'; // whole dollars everywhere; chart labels inherit this
var CHART_ROWS_ = 18;      // rows reserved under a table for one 340px-tall chart
var BLUE_ = '#4285F4';
var CASH_COLOR_ = '#34A853', CARD_COLOR_ = '#9AA0A6';
// Category colors are Google's default chart palette in table order. The pie
// chart can't be recolored per slice through the API, so the category line
// chart uses the same order to match it.
var PALETTE_ = ['#4285F4', '#EA4335', '#FBBC04', '#34A853', '#FF6D01', '#46BDC6', '#7BAAF7', '#F07B72'];

// Run this once from the editor after pasting in the new code, so Google asks
// for the extra permissions the report needs (send email, create/export a
// spreadsheet). Sends nothing.
function authorizeReport() {
  Logger.log('Emails left today: ' + MailApp.getRemainingDailyQuota());
  Logger.log('Drive OK: ' + DriveApp.getRootFolder().getName());
  Logger.log('Sheets API service: ' + (typeof Sheets !== 'undefined' ? 'enabled' : 'NOT ENABLED -- add it under Services'));
  UrlFetchApp.getRequest('https://docs.google.com');
}

function num_(v) { var n = Number(v); return isNaN(n) ? 0 : n; }
function tz_() { return SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(); }

// Sheets turns '2026-11-25' into a Date on write, so cells come back as
// either Dates or strings depending on history -- normalize both.
function isoOf_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, tz_(), 'yyyy-MM-dd');
  var s = String(v || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  var d = new Date(s);
  return isNaN(d.getTime()) ? '' : Utilities.formatDate(d, tz_(), 'yyyy-MM-dd');
}

function monthKeys_(endKey, n) {
  var y = Number(endKey.slice(0, 4)), m = Number(endKey.slice(5, 7)), out = [];
  for (var i = n - 1; i >= 0; i--) {
    var mm = m - i, yy = y;
    while (mm < 1) { mm += 12; yy--; }
    out.push(yy + '-' + (mm < 10 ? '0' : '') + mm);
  }
  return out;
}
function monthName_(key) { return MONTHS_[Number(key.slice(5, 7)) - 1] + ' ' + key.slice(0, 4); }
function monthShort_(key) { return MONTHS_[Number(key.slice(5, 7)) - 1].slice(0, 3) + ' ' + key.slice(0, 4); }
function daysIn_(key) { return new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0).getDate(); }

function cleanEmails_(list) {
  return String(list || '').split(/[\s,;]+/).filter(function (e) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e); });
}

function closeoutDays_() {
  return readSheet_('Close-out').map(function (r) {
    return {
      day: r.Day, iso: isoOf_(r.DateISO) || isoOf_(r.Date),
      cash: num_(r['Cash sales']), card: num_(r['Card sales']), book: num_(r['Book sales']), comps: num_(r.Comps),
      payCash: num_(r['Book pay-downs (cash)']), payCard: num_(r['Book pay-downs (card)']),
    };
  }).filter(function (d) { return d.iso; });
}

// Customer column deliberately never read -- the report carries no names.
function salesRows_(days) {
  var dateOfDay = {};
  days.forEach(function (d) { dateOfDay[d.day] = d.iso; });
  return readSheet_('Sales').map(function (r) {
    return {
      iso: isoOf_(r.DateISO) || dateOfDay[r.Day] || '',
      product: String(r.Product || ''), cat: String(r.Category || '') || 'Other',
      qty: num_(r.Qty), price: num_(r.Price), comp: String(r.Payment) === 'comp',
    };
  });
}

// Sends the month's report automatically: when the close-out is the last
// calendar day of the month, or -- in case the bar was closed that day -- on
// the first close of the next month if that report never went out. Only for
// fresh closes, so "Re-send all closed days" can't trigger a pile of old reports.
function autoReport_(summary, recipients) {
  if (!cleanEmails_(recipients).length) return null;
  var iso = String((summary && summary.dayIso) || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  var ageDays = (Date.now() - new Date(iso + 'T12:00:00').getTime()) / 864e5;
  if (ageDays > 4 || ageDays < -2) return null;
  var key = iso.slice(0, 7);
  if (Number(iso.slice(8, 10)) === daysIn_(key)) { sendReport_(key, recipients); return { sent: key }; }
  var prev = monthKeys_(key, 2)[0];
  if (PropertiesService.getScriptProperties().getProperty('reportSent_' + prev)) return null;
  if (!closeoutDays_().some(function (d) { return d.iso.slice(0, 7) === prev; })) return null;
  sendReport_(prev, recipients);
  return { sent: prev };
}

function sendReport_(monthKey, recipients) {
  var to = cleanEmails_(recipients);
  if (!to.length) throw new Error('No report recipients set -- add them in the app under Admin → Monthly sales report.');
  var r = buildReport_(monthKey);
  var h = r.headline;
  var body = 'VFW Post 9624 Canteen — sales report for ' + monthName_(monthKey) + '\n\n' +
    'Total sales: ' + money_(h.sales) + '\n' +
    '  Cash: ' + money_(h.cash) + '\n' +
    '  Card: ' + money_(h.card) + '\n' +
    '  On the book: ' + money_(h.book) + '\n' +
    'Cash share of payments received: ' + (h.cashPct == null ? '—' : Math.round(h.cashPct * 100) + '%') + '\n' +
    'Days open: ' + h.daysOpen + '\n' +
    'Year to date sales: ' + money_(h.ytd) + '\n\n' +
    'Full report attached (Excel): monthly and daily sales, cash vs. card over the last 12 months, sales by category, and the top 25 products.\n';
  MailApp.sendEmail({ to: to.join(','), subject: 'VFW Canteen sales — ' + monthName_(monthKey), body: body, attachments: [r.blob], name: 'VFW Canteen POS' });
  PropertiesService.getScriptProperties().setProperty('reportSent_' + monthKey, new Date().toISOString());
  return to;
}

function money_(n) { return '$' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

function buildReport_(monthKey) {
  if (typeof Sheets === 'undefined') throw new Error('The Google Sheets API service is not enabled in Apps Script (Services → + → Google Sheets API). See SETUP.md.');
  var days = closeoutDays_();
  var sales = salesRows_(days);
  var months = monthKeys_(monthKey, 12);

  var ms = {};
  months.forEach(function (k) { ms[k] = { sales: 0, cash: 0, card: 0, book: 0, comps: 0, inCash: 0, inCard: 0, dates: {} }; });
  var daily = {};
  days.forEach(function (d) {
    var s = ms[d.iso.slice(0, 7)];
    if (!s) return;
    var total = d.cash + d.card + d.book;
    s.sales += total; s.cash += d.cash; s.card += d.card; s.book += d.book; s.comps += d.comps;
    s.inCash += d.cash + d.payCash; s.inCard += d.card + d.payCard;
    s.dates[d.iso] = true;
    if (d.iso.slice(0, 7) === monthKey) daily[d.iso] = (daily[d.iso] || 0) + total;
  });
  var cashPct = function (s) { return s.inCash + s.inCard > 0 ? s.inCash / (s.inCash + s.inCard) : null; };
  var cur = ms[monthKey];
  var daysOpen = Object.keys(cur.dates).length;
  var year = monthKey.slice(0, 4);
  var ytd = days.reduce(function (a, d) {
    return d.iso.slice(0, 4) === year && d.iso.slice(0, 7) <= monthKey ? a + d.cash + d.card + d.book : a;
  }, 0);

  var ss = SpreadsheetApp.create('VFW Canteen report ' + monthKey);
  var ssId = ss.getId();
  try {
    // ---- Summary tab ----
    var sum = ss.getSheets()[0];
    sum.setName('Summary');
    sum.getRange('A1').setValue('VFW Post 9624 Canteen — Sales report, ' + monthName_(monthKey)).setFontSize(14).setFontWeight('bold');
    sum.getRange('A2').setValue('Sales = cash + card + put on the book. Comps are not counted as sales. Cash share = cash ÷ (cash + card) of payments received, including book pay-downs.').setFontStyle('italic');
    var head = [ // [label, value, number format]
      ['Total sales', cur.sales, MONEY_FMT_], ['Cash sales', cur.cash, MONEY_FMT_], ['Card sales', cur.card, MONEY_FMT_],
      ['Put on the book', cur.book, MONEY_FMT_], ['Comps given (not in sales)', cur.comps, MONEY_FMT_],
      ['YTD sales (Jan–' + MONTHS_[Number(monthKey.slice(5, 7)) - 1].slice(0, 3) + ' ' + year + ')', ytd, MONEY_FMT_],
      ['Days open', daysOpen, '0'], ['Average per day open', daysOpen ? cur.sales / daysOpen : 0, MONEY_FMT_],
      ['Cash share of payments', cashPct(cur) == null ? '' : cashPct(cur), '0%'],
    ];
    sum.getRange(4, 1, head.length, 2).setValues(head.map(function (h) { return [h[0], h[1]]; }));
    sum.getRange(4, 1, head.length, 1).setFontWeight('bold');
    sum.getRange(4, 2, head.length, 1).setNumberFormats(head.map(function (h) { return [h[2]]; }));

    var mRow = 4 + head.length + 2; // header row (1-based) of the 12-month table
    // Months with no payments stay blank (not 0%) so the cash/card lines show a
    // gap instead of diving to zero.
    var mRows = [['Month', 'Sales', 'Cash', 'Card', 'On the book', 'Cash %', 'Card %']].concat(months.map(function (k) {
      var s = ms[k], p = cashPct(s);
      return [monthShort_(k), s.sales, s.cash, s.card, s.book, p == null ? '' : p, p == null ? '' : 1 - p];
    }));
    sum.getRange(mRow - 1, 1).setValue('Last 12 months').setFontWeight('bold');
    sum.getRange(mRow, 1, mRows.length, 7).setValues(mRows);
    sum.getRange(mRow, 1, 1, 7).setFontWeight('bold');
    sum.getRange(mRow + 1, 2, 12, 4).setNumberFormat(MONEY_FMT_);
    sum.getRange(mRow + 1, 6, 12, 2).setNumberFormat('0%');

    // Each chart sits directly under the table it's drawn from: the 12-month
    // table gets the sales chart and the cash/card chart, then the daily table
    // and its chart.
    // (Chart anchors are 0-based row indexes; table rows here are 1-based.)
    var mChartRow = mRow + mRows.length + 1;
    var cashChartRow = mChartRow + CHART_ROWS_;
    var dRow = cashChartRow + CHART_ROWS_ + 3;
    var nDays = daysIn_(monthKey), dRows = [['Day', 'Sales']];
    for (var i = 1; i <= nDays; i++) {
      var iso = monthKey + '-' + (i < 10 ? '0' : '') + i;
      var dow = DOW_[new Date(Number(monthKey.slice(0, 4)), Number(monthKey.slice(5, 7)) - 1, i).getDay()];
      dRows.push([dow + ' ' + Number(monthKey.slice(5, 7)) + '/' + i, daily[iso] || 0]);
    }
    sum.getRange(dRow - 1, 1).setValue('Daily sales — ' + monthName_(monthKey)).setFontWeight('bold');
    sum.getRange(dRow, 1, dRows.length, 2).setValues(dRows);
    sum.getRange(dRow, 1, 1, 2).setFontWeight('bold');
    sum.getRange(dRow + 1, 2, nDays, 1).setNumberFormat(MONEY_FMT_);
    sum.autoResizeColumns(1, 7);

    // ---- Products tab ----
    var prod = ss.insertSheet('Products');
    var inMonth = sales.filter(function (x) { return x.iso.slice(0, 7) === monthKey && !x.comp; });
    var byCat = {}, byProd = {}, totalRev = 0;
    inMonth.forEach(function (x) {
      var rev = x.qty * x.price;
      totalRev += rev;
      var c = byCat[x.cat] || (byCat[x.cat] = { qty: 0, rev: 0 });
      c.qty += x.qty; c.rev += rev;
      var p = byProd[x.product] || (byProd[x.product] = { name: x.product, cat: x.cat, qty: 0, rev: 0 });
      p.qty += x.qty; p.rev += rev;
    });
    // Category sales per month over the same 12 months as the Summary tab.
    var catMonth = {}, catSeen = {};
    sales.forEach(function (x) {
      var k = x.iso.slice(0, 7);
      if (x.comp || !ms[k]) return;
      catSeen[x.cat] = true;
      var m = catMonth[k] || (catMonth[k] = {});
      m[x.cat] = (m[x.cat] || 0) + x.qty * x.price;
    });
    // Every category from the 12 months, even if this month had none, so the
    // pie and the line chart list categories in the same order (same colors).
    var cats = Object.keys(catSeen).sort(function (a, b) {
      var ia = CAT_ORDER_.indexOf(a), ib = CAT_ORDER_.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });
    prod.getRange('A1').setValue('What sold — ' + monthName_(monthKey)).setFontSize(14).setFontWeight('bold');
    prod.getRange('A2').setValue('Paid items only (comps excluded).').setFontStyle('italic');
    var cRow = 4;
    var cRows = [['Category', 'Items sold', 'Sales', '% of sales']].concat(cats.map(function (k) {
      var c = byCat[k] || { qty: 0, rev: 0 };
      return [k, c.qty, c.rev, totalRev > 0 ? c.rev / totalRev : 0];
    }));
    cRows.push(['Total', inMonth.reduce(function (a, x) { return a + x.qty; }, 0), totalRev, totalRev > 0 ? 1 : 0]);
    prod.getRange(cRow, 1, cRows.length, 4).setValues(cRows);
    prod.getRange(cRow, 1, 1, 4).setFontWeight('bold');
    prod.getRange(cRow + cRows.length - 1, 1, 1, 4).setFontWeight('bold');
    prod.getRange(cRow + 1, 3, cRows.length - 1, 1).setNumberFormat(MONEY_FMT_);
    prod.getRange(cRow + 1, 4, cRows.length - 1, 1).setNumberFormat('0%');

    var trRow = cRow + cRows.length + 3; // 12-month category table header
    var trRows = [['Month'].concat(cats)].concat(months.map(function (k) {
      return [monthShort_(k)].concat(cats.map(function (c) { return (catMonth[k] && catMonth[k][c]) || 0; }));
    }));
    prod.getRange(trRow - 1, 1).setValue('Sales by category — last 12 months').setFontWeight('bold');
    if (cats.length) {
      prod.getRange(trRow, 1, trRows.length, cats.length + 1).setValues(trRows);
      prod.getRange(trRow, 1, 1, cats.length + 1).setFontWeight('bold');
      prod.getRange(trRow + 1, 2, 12, cats.length).setNumberFormat(MONEY_FMT_);
    }
    var trChartRow = trRow + trRows.length + 1; // 0-based anchor: one blank row under the table

    var tRow = trChartRow + CHART_ROWS_ + 3;
    var top = Object.keys(byProd).map(function (k) { return byProd[k]; })
      .sort(function (a, b) { return b.qty - a.qty || b.rev - a.rev; }).slice(0, 25);
    var tRows = [['Rank', 'Product', 'Category', 'Qty sold', 'Sales']].concat(top.map(function (p, i) { return [i + 1, p.name, p.cat, p.qty, p.rev]; }));
    prod.getRange(tRow - 1, 1).setValue('Top 25 products — ' + monthName_(monthKey)).setFontWeight('bold');
    prod.getRange(tRow, 1, tRows.length, 5).setValues(tRows);
    prod.getRange(tRow, 1, 1, 5).setFontWeight('bold');
    if (top.length) prod.getRange(tRow + 1, 5, top.length, 1).setNumberFormat(MONEY_FMT_);
    prod.autoResizeColumns(1, Math.max(5, cats.length + 1));
    SpreadsheetApp.flush();

    // ---- Charts ----
    var sId = sum.getSheetId(), pId = prod.getSheetId();
    var col = function (sheetId, r0, n, c) { return { sheetId: sheetId, startRowIndex: r0 - 1, endRowIndex: r0 - 1 + n, startColumnIndex: c - 1, endColumnIndex: c }; };
    var requests = [
      chart_(sId, { type: 'COLUMN', title: 'Monthly sales — last 12 months', domain: col(sId, mRow, 13, 1), anchorRow: mChartRow,
        series: [{ range: col(sId, mRow, 13, 2), color: BLUE_, label: 'OUTSIDE_END' }] }),
      chart_(sId, { type: 'LINE', title: 'Cash vs. card share of payments — last 12 months', domain: col(sId, mRow, 13, 1), anchorRow: cashChartRow,
        legend: 'BOTTOM_LEGEND', percentAxis: true,
        series: [{ range: col(sId, mRow, 13, 6), color: CASH_COLOR_, label: 'ABOVE' }, { range: col(sId, mRow, 13, 7), color: CARD_COLOR_, label: 'BELOW' }] }),
      chart_(sId, { type: 'COLUMN', title: 'Daily sales — ' + monthName_(monthKey), domain: col(sId, dRow, nDays + 1, 1), anchorRow: dRow + nDays + 1,
        series: [{ range: col(sId, dRow, nDays + 1, 2), color: BLUE_ }] }),
    ];
    if (cats.length) {
      // Pie sits to the right of the category table (column H), clear of the
      // 12-month table below it even with 6 categories.
      requests.push({ addChart: { chart: {
        spec: { title: 'Sales by category — ' + monthName_(monthKey), pieChart: { legendPosition: 'RIGHT_LEGEND', domain: { sourceRange: { sources: [col(pId, cRow + 1, cats.length, 1)] } }, series: { sourceRange: { sources: [col(pId, cRow + 1, cats.length, 3)] } } } },
        position: { overlayPosition: { anchorCell: { sheetId: pId, rowIndex: 2, columnIndex: 7 }, widthPixels: 520, heightPixels: 320 } },
      } } });
      requests.push(chart_(pId, { type: 'LINE', title: 'Sales by category — last 12 months', domain: col(pId, trRow, 13, 1), anchorRow: trChartRow,
        legend: 'RIGHT_LEGEND',
        series: cats.map(function (c, i) { return { range: col(pId, trRow, 13, i + 2), color: PALETTE_[i % PALETTE_.length] }; }) }));
    }
    Sheets.Spreadsheets.batchUpdate({ requests: requests }, ssId);
    SpreadsheetApp.flush();

    var resp = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + ssId + '/export?format=xlsx', {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true,
    });
    if (resp.getResponseCode() !== 200) throw new Error('Excel export failed (HTTP ' + resp.getResponseCode() + ')');
    return {
      blob: resp.getBlob().setName('VFW-Canteen-Sales-' + monthKey + '.xlsx'),
      headline: { sales: cur.sales, cash: cur.cash, card: cur.card, book: cur.book, cashPct: cashPct(cur), daysOpen: daysOpen, ytd: ytd },
    };
  } finally {
    DriveApp.getFileById(ssId).setTrashed(true);
  }
}

// Column or line chart. Ranges include their header row (headerCount: 1),
// which names the series; value labels take the source cells' number format.
// o: { type, title, domain, series: [{ range, color, label }], anchorRow,
//      anchorCol?, legend?, percentAxis? (fixes the axis at 0-100%), width? }
function chart_(sheetId, o) {
  var valueAxis = { position: 'LEFT_AXIS' };
  if (o.percentAxis) valueAxis.viewWindowOptions = { viewWindowMode: 'EXPLICIT', viewWindowMin: 0, viewWindowMax: 1 };
  return { addChart: { chart: {
    spec: {
      title: o.title,
      basicChart: {
        chartType: o.type, headerCount: 1,
        legendPosition: o.legend || 'NO_LEGEND',
        axis: [{ position: 'BOTTOM_AXIS' }, valueAxis],
        domains: [{ domain: { sourceRange: { sources: [o.domain] } } }],
        series: o.series.map(function (s) {
          var out = { series: { sourceRange: { sources: [s.range] } }, targetAxis: 'LEFT_AXIS' };
          if (s.color) out.colorStyle = { rgbColor: rgb_(s.color) };
          if (s.label) out.dataLabel = { type: 'DATA', placement: s.label };
          if (o.type === 'LINE') out.pointStyle = { shape: 'CIRCLE', size: 5 };
          return out;
        }),
      },
    },
    position: { overlayPosition: { anchorCell: { sheetId: sheetId, rowIndex: o.anchorRow, columnIndex: o.anchorCol || 0 }, widthPixels: o.width || 760, heightPixels: 340 } },
  } } };
}

function rgb_(hex) {
  return { red: parseInt(hex.slice(1, 3), 16) / 255, green: parseInt(hex.slice(3, 5), 16) / 255, blue: parseInt(hex.slice(5, 7), 16) / 255 };
}
