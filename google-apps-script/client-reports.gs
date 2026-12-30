/**
 * MyKohi client lead reports backend (Google Apps Script)
 *
 * Powers mykohi.com/reports/?c=<code>. Each client has an ads lead spreadsheet and a website
 * lead spreadsheet. This script reads every lead tab in them, drops test leads, and lets the
 * client leave comments on a lead and set its status. Clients, comments and status changes live in
 * a private "registry" sheet, so no access codes are stored in this file (this repo is publicly served).
 *
 * Status changes: when the lead's tab has a "Lead Status" column, the new status is written straight
 * into it. Otherwise (no such column, or the cell rejects the value) it is kept in the "Statuses" tab
 * and applied on top of the sheet. Every change is logged in "Statuses" either way.
 *
 * Setup (one time):
 *  1. Create a new Google Sheet, e.g. "MyKohi Client Reports". Extensions > Apps Script.
 *     Paste this file in as Code.gs and save. Reload the sheet: a "Client Reports" menu appears.
 *  2. Client Reports > Set up tabs. This creates the "Clients", "Comments" and "Statuses" tabs.
 *  3. Add one row per client in "Clients": Client name, Ads sheet URL, Website sheet URL.
 *     A cell can hold several sheets, one per line, each optionally labelled:
 *       Meta Ads: https://docs.google.com/spreadsheets/d/...
 *       Google Ads: https://docs.google.com/spreadsheets/d/...
 *     Leave Code blank and run Client Reports > Fill missing codes. Logo URL is optional; for a white
 *     logo, set Logo Background to a dark color such as #0f172a.
 *     Set Active to FALSE to switch a client's link off. Extra Statuses (optional) adds statuses that
 *     client can pick, comma-separated (e.g. "Attempted").
 *  4. Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone.
 *     Approve access to your spreadsheets when asked.
 *  5. Copy the Web app URL into SCRIPT_URL in reports/index.html.
 *  6. The client's link is https://mykohi.com/reports/?c=<their code>
 *
 * Lead tabs are found automatically: any tab with a header row containing "Email" (or "Email Address") plus "ID",
 * "Lead Status", "Submitted at", "Submission date" or "First seen" is a form-lead tab (so is one with "Phone" and "Lead date"), and any tab with "Caller phone number" is a call tab. The
 * header row can sit below a summary block; when a tab has more than one (an old header left at
 * the top), the lowest one wins. A pasted Google Ads call export with no header row is also
 * recognised (see CALL_EXPORT_COLUMNS). New campaign tabs show up without changes here.
 *
 * After editing this file: Deploy > Manage deployments > Edit > Version: New version.
 */

const CLIENTS_TAB = 'Clients';
const COMMENTS_TAB = 'Comments';
const CLIENT_HEADERS = ['Code', 'Client', 'Ads Sheet', 'Website Sheet', 'Logo URL', 'Logo Background', 'Active', 'Extra Statuses'];
const COMMENT_HEADERS = ['Timestamp', 'Client Code', 'Client', 'Lead Key', 'Lead', 'Author', 'Comment'];
const STATUSES_TAB = 'Statuses';
const STATUS_HEADERS = ['Timestamp', 'Client Code', 'Client', 'Lead Key', 'Lead', 'Status', 'Changed By', 'Written To Sheet'];
// Statuses a client can pick, and how each is written into a sheet's Lead Status column.
const SHEET_STATUS_LABELS = {
  'Not reviewed': '', 'Client contacted': 'Client Contacted', 'Valid': 'Valid',
  'Invalid': 'Invalid', 'Existing patient': 'Existing Patient',
};
const SECTIONS = [{ key: 'ads', column: 'Ads Sheet' }, { key: 'website', column: 'Website Sheet' }];
// Normalized header names never sent to the client.
const HIDDEN_COLUMNS = ['id', 'ipaddress', 'leadsource', 'leadform', 'xtwitter', 'company', 'submit', 'recaptchav3token',
  'hipaa', 'consent', 'adid', 'adname', 'adsetid', 'adsetname', 'campaignid', 'formid', 'formname', 'isorganic',
  'quizanswersjson', 'neutralcount', 'negativecount', 'positivecount', 'question1answer', 'question2answer',
  'question3answer', 'question4answer', 'question5answer', 'question6answer',
  // LeadConnector / GoHighLevel tracking columns.
  'timezone', 'documenturl', 'fbeventid', 'medium', 'mediumid', 'gadsource', 'gadcampaignid', 'gbraid', 'gclid', 'wbraid'];
// A lead is a test if its name or email has a word starting with "test" (test@, Testm, test2 — but
// not "greatest" or "contest"), or its status is "Test".
const TEST_PATTERN = /(^|[^a-z])test|@(mailinator|example)\./i;
// Contact-form spam: bot names where the last name is the first name plus two capitals
// ("AndrewMom" / "AndrewMomCX"), or a link alongside crypto / lottery bait. Hidden like test leads.
const SPAM_TEXT = /\b(btc|bitcoin|crypto|jackpot|promo code|withdraw|casino)\b/i;
const HEADER_SCAN_ROWS = 40;
// Column order of a Google Ads "call details" export, for call tabs pasted without their header row.
const CALL_EXPORT_COLUMNS = ['Start time', 'Duration (seconds)', 'Caller country code', 'Caller area code',
  'Caller phone number', 'Status', 'Call source', 'Call type', 'Campaign'];

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Client Reports')
    .addItem('Set up tabs', 'setupTabs')
    .addItem('Fill missing codes', 'fillMissingCodes')
    .addToUi();
}

function setupTabs() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  [[CLIENTS_TAB, CLIENT_HEADERS], [COMMENTS_TAB, COMMENT_HEADERS], [STATUSES_TAB, STATUS_HEADERS]].forEach(([name, headers]) => {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    if (sh.getLastRow() === 0) sh.appendRow(headers);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    sh.setFrozenRows(1);
  });
}

function fillMissingCodes() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CLIENTS_TAB);
  if (!sh || sh.getLastRow() < 2) return;
  const range = sh.getRange(2, 1, sh.getLastRow() - 1, 2);
  const values = range.getValues();
  values.forEach(row => {
    if (!row[0] && row[1]) {
      const slug = String(row[1]).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
      row[0] = slug + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    }
  });
  range.setValues(values);
}

function doPost(e) {
  try {
    const body = JSON.parse((e.postData && e.postData.contents) || '{}');
    const client = clientFor_(body.code);
    switch (body.action) {
      case 'load': return json(load_(client));
      case 'comment': return json(addComment_(client, body));
      case 'status': return json(setStatus_(client, body));
      default: return json({ ok: false, error: 'Unknown action' });
    }
  } catch (err) {
    return json({ ok: false, error: String(err.message || err) });
  }
}

// Bump with each change, so opening the web app URL shows which version is live.
const SCRIPT_VERSION = '2026-12-31b';

function doGet() {
  return json({ ok: true, service: 'mykohi-client-reports', version: SCRIPT_VERSION });
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- Clients ----------

function clientFor_(code) {
  code = String(code || '').trim();
  if (code.length < 8) throw new Error('Invalid link');
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CLIENTS_TAB);
  if (!sh) throw new Error('Reports are not set up yet');
  const values = sh.getDataRange().getValues();
  const headers = values.shift().map(String);
  const col = name => headers.indexOf(name);
  const row = values.find(r => String(r[col('Code')]).trim() === code);
  const active = row && (col('Active') === -1 || !/^(false|no|0)$/i.test(String(row[col('Active')]).trim()));
  if (!active) throw new Error('Invalid link');
  return {
    code: code,
    name: String(row[col('Client')] || ''),
    logo: col('Logo URL') === -1 ? '' : String(row[col('Logo URL')] || ''),
    logoBg: col('Logo Background') === -1 ? '' : String(row[col('Logo Background')] || '').trim(),
    statuses: statusesFor_(col('Extra Statuses') === -1 ? '' : row[col('Extra Statuses')]),
    sheets: SECTIONS.reduce((acc, s) => {
      acc[s.key] = col(s.column) === -1 ? '' : String(row[col(s.column)] || '');
      return acc;
    }, {}),
  };
}

// Statuses this client can pick: the standard ones, with the client's extras after "Not reviewed".
function statusesFor_(cell) {
  const base = Object.keys(SHEET_STATUS_LABELS);
  const extra = String(cell || '').split(/[,\n]+/).map(v => v.trim().slice(0, 30)).filter(v => v && base.indexOf(v) === -1);
  return [base[0]].concat(extra, base.slice(1));
}

// Every sheet listed in a cell, one per line: "Meta Ads: https://docs.google.com/..." or a bare link/ID.
function sources_(cell) {
  return String(cell || '').split(/[\n\r]+/).map(line => {
    const id = spreadsheetId_(line.replace(/^[^:]*:\s*(?=https?:)/, ''));
    const m = line.match(/^\s*(.*?)\s*[:|\-–]?\s*https?:/);
    return id ? { id: id, label: m ? m[1].trim() : '' } : null;
  }).filter(Boolean);
}

function spreadsheetId_(urlOrId) {
  const s = String(urlOrId || '').trim();
  const m = s.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  return m ? m[1] : (/^[a-zA-Z0-9_-]{20,}$/.test(s) ? s : '');
}

// ---------- Load ----------

function load_(client) {
  const sections = {};
  const overrides = statusOverrides_(client.code);
  const comments = commentsFor_(client.code);
  SECTIONS.forEach(s => {
    const list = sources_(client.sheets[s.key]);
    sections[s.key] = list.length ? readSources_(list, client.name) : { connected: false, tabs: [] };
    sections[s.key].tabs.forEach(t => t.rows.forEach(r => {
      (r.aliases || []).forEach(alias => {
        comments.forEach(c => { if (c.leadKey === alias) c.leadKey = r.key; });
        if (overrides[alias] && !overrides[r.key]) overrides[r.key] = overrides[alias];
      });
      delete r.aliases;
      // A client's own statuses ("Contact 2") are kept as written in the sheet, digits and all.
      const own = r.sheetStatus && client.statuses.find(st => normKey_(st) === normKey_(r.sheetStatus));
      if (own) r.status = own;
      delete r.sheetStatus;
      if (overrides[r.key]) r.status = overrides[r.key];
    }));
  });
  return {
    ok: true,
    client: {
      name: client.name, logo: client.logo, statuses: client.statuses,
      logoBg: /^#[0-9a-f]{3,8}$/i.test(client.logoBg) ? client.logoBg : '',
    },
    sections: sections,
    comments: comments,
    updatedAt: new Date().toISOString(),
  };
}

// Reads every lead tab across the section's sheets. Tab names are made unique across files (a
// second "Sheet1" becomes "Sheet1 (2)"), and a label written in front of a link in the Clients tab
// replaces the label made from the tab name.
function readSources_(list, clientName) {
  const found = [];
  list.forEach(src => {
    const ss = SpreadsheetApp.openById(src.id);
    const sheets = ss.getSheets().filter(sh => !sh.isSheetHidden());
    sheets.forEach(sh => found.push({ sh: sh, src: src }));
  });
  const used = {};
  const tabs = [];
  found.forEach(f => {
    let name = f.sh.getName();
    for (let n = 2; used[name]; n++) name = f.sh.getName() + ' (' + n + ')';
    const tab = readTab_(f.sh, name);
    if (!tab) return;
    used[name] = true;
    tab.src = f.src;
    tab.autoName = f.sh.getName();
    tabs.push(tab);
  });
  const labels = tabLabels_(tabs.map(t => t.autoName), clientName);
  tabs.forEach(t => {
    const auto = labels[t.autoName];
    const siblings = tabs.filter(o => o.src === t.src).length;
    t.label = t.src.label ? (siblings > 1 ? t.src.label + ' · ' + auto : t.src.label) : auto;
    delete t.src;
    delete t.autoName;
  });
  return { connected: true, tabs: tabs };
}

function readTab_(sh, tabName) {
  if (sh.isSheetHidden()) return null;
  const range = sh.getDataRange();
  const values = range.getValues();
  const display = range.getDisplayValues();
  let header = null;
  for (let i = 0; i < Math.min(values.length, HEADER_SCAN_ROWS); i++) {
    const keys = values[i].map(normKey_);
    // A data row holding header text (Meta rows shifted by a broken append) is not a header.
    if (display[i].some(v => /@/.test(v))) continue;
    const hasEmail = keys.indexOf('email') !== -1 || keys.indexOf('emailaddress') !== -1;
    // Form plugins without an ID column still stamp each entry with "Submitted at", and contact-list
    // exports with "First seen".
    // Lead lists shared by hand (e.g. Meta call leads) may have only a phone and a "Lead date".
    const phoneList = keys.indexOf('phone') !== -1 && keys.indexOf('leaddate') !== -1;
    if (phoneList || hasEmail && (keys.indexOf('id') !== -1 || keys.indexOf('leadstatus') !== -1 || timeColumn_(keys) !== -1)) {
      header = { row: i, kind: 'form', hasStatus: keys.indexOf('leadstatus') !== -1 };
    } else if (keys.indexOf('callerphonenumber') !== -1) {
      header = { row: i, kind: 'call', hasStatus: false };
    }
  }
  if (!header) header = headerlessCallExport_(values, display);
  if (!header) return null;
  return {
    name: tabName || sh.getName(),
    kind: header.kind,
    hasStatus: header.hasStatus,
    rows: parseRows_(tabName || sh.getName(), header.kind, values, display, header.row),
  };
}

// A call export pasted without its header: first column is a date, a later one says "click-to-call"
// or holds a ###-###-#### number. The row above the first such row becomes the header, using the
// export's column names and keeping any titles the team added past them (e.g. "Notes from Sandra").
function headerlessCallExport_(values, display) {
  const first = display.findIndex(row => DATE_TEXT.test(cleanText_(row[0])) &&
    row.some(v => /click-to-call|^\d{3}-\d{3}-\d{4}$/i.test(cleanText_(v))));
  if (first === -1 || first > HEADER_SCAN_ROWS) return null;
  const above = first > 0 ? values[first - 1] : [];
  const width = values[first].length;
  const names = [];
  for (let c = 0; c < width; c++) names.push(CALL_EXPORT_COLUMNS[c] || String(above[c] || '').trim());
  if (first > 0) {
    values[first - 1] = names;
    display[first - 1] = names;
  } else {
    values.unshift(names);
    display.unshift(names);
  }
  return { row: first > 0 ? first - 1 : 0, kind: 'call', hasStatus: false };
}

function parseRows_(tabName, kind, values, display, headerRow) {
  const headers = values[headerRow].map(h => String(h).trim());
  const keys = headers.map(normKey_);
  const idx = name => keys.indexOf(name);
  const timeCol = kind === 'call' ? idx('starttime') : timeColumn_(keys);
  // Every column that holds the time (HubSpot has a raw "Submission Date" and a readable "Submission Date (IST)").
  const timeCols = kind === 'call' ? [timeCol] : timeColumns_(keys);
  // "Lead name (as shared)" and similar.
  const leadNameCol = keys.findIndex(k => k.indexOf('leadname') === 0);
  // Contact lists track the lead in a plain "Status" column ("new") instead of "Lead Status".
  const statusCol = kind === 'form' ? (idx('leadstatus') !== -1 ? idx('leadstatus') : idx('status')) : -1;
  const out = [];
  const submitted = {}; // signature -> rows kept, for dropping repeat submissions
  const keysUsed = {};

  for (let r = headerRow + 1; r < values.length; r++) {
    const raw = values[r];
    if (!raw.some(v => v !== '' && v !== null)) continue;
    // A number column formatted as scientific ("1.44E+10" for a phone) is read from its real value.
    const text = c => (c === -1 ? '' : typeof raw[c] === 'number' && /E\+\d+$/i.test(display[r][c])
      ? String(Math.round(raw[c])) : cleanText_(display[r][c]));
    // Some rows have the date in another column (older form versions) or none in the date column;
    // fall back to the first other cell that looks like a date.
    let dateCol = timeCol;
    let when = timeCol === -1 ? null : toDate_(raw[timeCol]);
    // Show the date as written: a readable time column wins over a raw timestamp.
    const written = timeCols.find(c => c !== -1 && toDate_(raw[c]) && !/^\d+$/.test(text(c)));
    if (written !== undefined) { dateCol = written; when = when || toDate_(raw[written]); }
    for (let c = 0; !when && c < raw.length; c++) {
      if (c === timeCol || !(raw[c] instanceof Date || DATE_TEXT.test(text(c)))) continue;
      when = toDate_(raw[c]);
      if (when) dateCol = c;
    }

    const row = {
      kind: kind,
      ts: when ? when.getTime() : null,
      // Dates show as they appear in the sheet; only bare serial numbers get formatted.
      when: !when ? '' : typeof raw[dateCol] === 'number' || /^\d+$/.test(text(dateCol)) ? Utilities.formatDate(when, 'UTC', 'MMM dd, yyyy, HH:mm') : isoAsWritten_(text(dateCol)),
      details: [],
    };

    if (kind === 'form') {
      const first = text(idx('firstname'));
      const last = text(idx('lastname'));
      // Pediatric forms ask for the parent (the contact) and the child; the child shows as a detail.
      row.name = [first, last].filter(Boolean).join(' ') || text(idx('name')) || text(idx('fullname')) ||
        text(idx('parentname')) || text(idx('childname')) || text(leadNameCol);
      if (/^(not provided|n\/?a|unknown)$/i.test(row.name)) row.name = '';
      row.email = text(idx('email') !== -1 ? idx('email') : idx('emailaddress'));
      row.phone = prettyValue_('phone', text(idx('phone') !== -1 ? idx('phone') : idx('phonenumber')));
      if (!row.name) row.name = row.phone;
      row.sheetStatus = text(statusCol);
      row.status = normStatus_(row.sheetStatus);
      if (row.status === 'Test' || TEST_PATTERN.test(row.name + ' ' + row.email)) continue;
      if (!row.name && !row.email && !row.phone) continue;
      if (isSpam_(first, last, text(idx('message')) + ' ' + text(idx('comments')))) continue;
      // Real IDs are long codes ("l:2216829422490878", "QHOxgBGLLbGaSYnPBs8p2"); a short word like
      // "CREATED" is a value shifted into the column by a misaligned append, and is ignored.
      let id = text(idx('id'));
      if (/^[a-z_]{1,14}$/i.test(id)) id = '';
      // Sheets with no email column are told apart by phone instead.
      const contact = idx('email') === -1 && idx('emailaddress') === -1 ? row.phone : row.email;
      const base = tabName + '|' + (id || row.ts + '|' + contact);
      keysUsed[base] = (keysUsed[base] || 0) + 1;
      row.key = keysUsed[base] > 1 ? base + '|' + keysUsed[base] : base;
    } else {
      // Google Ads shows "--" when the caller's number is withheld.
      const caller = text(idx('callerphonenumber'));
      row.phone = /\d/.test(caller) ? caller : '';
      row.name = row.phone || 'Unknown caller';
      row.status = 'Not reviewed';
      row.duration = Number(String(raw[idx('durationseconds')]).replace(/,/g, '')) || 0;
      row.campaign = text(idx('campaign'));
      // Exports round times to the hour, so one caller can have several calls at the same time:
      // later ones get a counter so comments and statuses stay with the right call.
      const base = tabName + '|' + row.ts + '|' + caller;
      keysUsed[base] = (keysUsed[base] || 0) + 1;
      row.key = keysUsed[base] > 1 ? base + '|' + keysUsed[base] : base;
    }

    const shown = ['firstname', 'lastname', 'name', 'fullname', 'parentname', 'email', 'emailaddress', 'phone', 'phonenumber', 'leadstatus',
      'createdat', 'createdtime', 'submittedat', 'submissiondate', 'firstseen', 'leaddate', 'starttime', 'callerphonenumber', 'callercountrycode', 'callerareacode', 'durationseconds'];
    // Forms that changed over time leave duplicate columns (Reason_for_inquiry / Reason_for_Inquiry);
    // the first non-empty one wins.
    const seen = {};
    headers.forEach((h, c) => {
      if (!h || seen[keys[c]] || timeCols.indexOf(c) !== -1 || c === statusCol || c === leadNameCol || shown.indexOf(keys[c]) !== -1 || HIDDEN_COLUMNS.indexOf(keys[c]) !== -1) return;
      // Form-plugin exports repeat every field ("First Name (2)", "Insurance Provider_value"), split the
      // phone into parts ("Phone Number(E.164)") and use consent text as headers; none of it is shown.
      if (/\(\d+\)$|_value$|^phone number\s*\(/i.test(h) || h.length > 80 || /referrer$|^url$/i.test(h)) return;
      const v = prettyValue_(keys[c], text(c));
      if (!v) return;
      seen[keys[c]] = true;
      row.details.push([prettyHeader_(h), v]);
    });
    // Forms often fire several times for one person (double clicks, retries): an identical
    // submission within an hour of another counts once. Every row of a call export is a real call.
    if (kind === 'call') { out.push(row); continue; }
    const signature = [row.name, row.email, row.phone, JSON.stringify(row.details)].join('|').toLowerCase();
    const kept = submitted[signature] || (submitted[signature] = []);
    const twin = row.ts !== null && kept.find(k => Math.abs(k.ts - row.ts) < 3600000);
    if (twin) {
      // Comments or a status left on the hidden copy follow the lead that is shown.
      (twin.aliases = twin.aliases || []).push(row.key);
      continue;
    }
    if (row.ts !== null) kept.push(row);
    out.push(row);
  }
  return out;
}

// The column holding when the lead came in. A time zone note after the name ("Submission Date (IST)")
// is allowed.
const TIME_COLUMNS = ['createdat', 'createdtime', 'submittedat', 'submissiondate', 'firstseen', 'leaddate'];
function timeColumns_(keys) {
  const out = [];
  TIME_COLUMNS.forEach(name => keys.forEach((k, c) => {
    if ((k === name || (k.indexOf(name) === 0 && /^(ist|utc|gmt|est|edt|cst|cdt|pst|pdt|et|ct|pt)$/.test(k.slice(name.length)))) &&
      out.indexOf(c) === -1) out.push(c);
  }));
  return out;
}
function timeColumn_(keys) {
  const cols = timeColumns_(keys);
  return cols.length ? cols[0] : -1;
}

// Meta exports dates as "2026-08-28T00:51:39+05:30"; show them as written ("Aug 28, 2026, 00:51").
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function isoAsWritten_(s) {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (m) return MONTHS[Number(m[2]) - 1] + ' ' + m[3] + ', ' + m[1] + ', ' + m[4] + ':' + m[5];
  const day = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (day) return MONTHS[Number(day[2]) - 1] + ' ' + day[3] + ', ' + day[1];
  // HubSpot writes "30 Dec 2026 20:23:10".
  const dmy = s.match(/^(\d{1,2}) ([A-Z][a-z]{2})[a-z]* (\d{4})(?:,? (\d{1,2}):(\d{2}))?/);
  if (dmy) return dmy[2] + ' ' + ('0' + dmy[1]).slice(-2) + ', ' + dmy[3] + (dmy[4] ? ', ' + ('0' + dmy[4]).slice(-2) + ':' + dmy[5] : '');
  // Form plugins write "11/23/2026 12:35:58 (IST Asia/Calcutta (UTC+05:30))".
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})/);
  if (us) return MONTHS[Number(us[1]) - 1] + ' ' + ('0' + us[2]).slice(-2) + ', ' + us[3] + ', ' + ('0' + us[4]).slice(-2) + ':' + us[5];
  return s;
}

// Form tools export choices as codes ("blue_cross_blue_shield", "tms-neurology", "— Select a service —")
// and Meta prefixes phone and zip values ("p:+1732…", "z:07726"). Turn those into readable text.
function prettyValue_(key, v) {
  // Meta multiple-choice answers come joined: "depression_or_low_mood|anxiety_or_stress".
  if (/^[^|\s]+(\|[^|\s]+)+$/.test(v)) return v.split('|').map(p => prettyValue_(key, p)).filter(Boolean).join(', ');
  v = v.replace(/^[pz]:(?=[+\d<])/, '').replace(/^\([A-Z]{2}\)\s*(?=\+)/, '').replace(/^_+|_+$/g, '');
  if (/^[—-]+\s*select\b/i.test(v)) return '';
  if (key === 'platform') return { fb: 'Facebook', ig: 'Instagram', an: 'Audience Network', msg: 'Messenger' }[v.toLowerCase()] || v;
  if (/^[a-z]+$/.test(v)) return ACRONYMS.indexOf(v) !== -1 ? v.toUpperCase() : v.charAt(0).toUpperCase() + v.slice(1);
  // Needs a letter, so phone numbers and zip+4 ("732-853-1725") stay as they are.
  if (/[a-z]/.test(v) && /^[a-z0-9–]+(?:[_-]+[a-z0-9–\/]+)+$/.test(v)) {
    const t = v.split(/[_-]+/).map(w => (ACRONYMS.indexOf(w) !== -1 ? w.toUpperCase() : w)).join(' ').replace(/\s*\/\s*/g, ' / ');
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  return v;
}

function isSpam_(first, last, message) {
  if (first && last && last.length === first.length + 2 && last.indexOf(first) === 0 && /^[A-Z]{2}$/.test(last.slice(-2))) return true;
  // Same made-up word as first and last name, with capitals mid-word ("JosephBEala JosephBEala").
  if (first && first === last && /[a-z][A-Z]/.test(first)) return true;
  // Forum-style link markup is never typed by a patient.
  if (/\[url=/i.test(message)) return true;
  return /https?:\/\//i.test(message) && SPAM_TEXT.test(message);
}

function normKey_(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function prettyHeader_(h) {
  // Meta lead forms use the question as the header: drop its "(e.g., ...)" hint and any trailing ":" or " -".
  const s = h.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, (m, a, b) => a + ' ' + b.toLowerCase()).replace(/\s+/g, ' ').replace(/\s*\(e\.g\.[^)]*\)?\s*$/i, '').replace(/\s*[:\-–]+$/, '').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function normStatus_(s) {
  const k = normKey_(s);
  if (!k) return 'Not reviewed';
  if (k === 'test') return 'Test';
  if (k.indexOf('contacted') !== -1) return 'Client contacted';
  if (k.indexOf('invalid') === 0) return 'Invalid';
  if (k.indexOf('valid') === 0) return 'Valid';
  if (k.indexOf('existing') === 0) return 'Existing patient';
  if (k.indexOf('outof') === 0) return 'Out of location';
  if (k === 'good') return 'Valid';
  if (k === 'created' || k === 'new') return 'Not reviewed';
  if (k === 'bad' || k === 'junk' || k === 'spam') return 'Invalid';
  // Anything long or with digits is a stray value (e.g. an address pasted into the column), and so
  // is a column name ("ad_id", "platform") left in it by a misaligned Meta append.
  if (s.length > 30 || /\d/.test(s)) return 'Not reviewed';
  if (/_/.test(s) || ['id', 'platform', 'phone', 'email', 'name'].indexOf(k) !== -1) return 'Not reviewed';
  return s;
}

// Sheet cells hold real dates, date serial numbers, or text like "Sep 01, 2026, 20:40".
// Text like "Sep 25, 2026, 1:00:00 PM".
const DATE_TEXT = /^[A-Z][a-z]{2,8}\.? \d{1,2}, \d{4}/;

// Exports can leave non-breaking spaces and mis-encoded punctuation ("â€¯", "â€“") inside values.
const MOJIBAKE = { 'â€¯': ' ', 'â€“': '–', 'â€”': '—', 'â€™': '’', 'â€˜': '‘', 'â€œ': '“', 'â€\u009d': '”' };
function cleanText_(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/â€[¯“”™˜œ\u009d]/g, m => MOJIBAKE[m] || m)
    .replace(/[\u202f\u00a0]/g, ' ')
    .trim();
}

function toDate_(v) {
  if (v instanceof Date && !isNaN(v)) return v;
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    return new Date(Math.round((v - 25569) * 86400000));
  }
  // A raw timestamp in milliseconds (HubSpot's "Submission Date": 1798642389701).
  if (/^\d{12,13}$/.test(String(v).trim())) return new Date(Number(v));
  const s = cleanText_(v).replace(/,(\s*\d{1,2}:\d{2})/, ' $1').replace(/\s*\(.*\)\s*$/, '');
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

// "interpsychaz-g-spravato" -> "Spravato · Google". Drops the prefix all tabs share, the client's
// own name ("Anew Era Google Ads Lead Sheet" -> "Google Ads") and a trailing "Lead Sheet".
const ACRONYMS = ['tms', 'ect', 'iv', 'lp', 'ocd', 'ptsd', 'adhd', 'ppc', 'seo', 'az', 'tx', 'nj', 'ny', 'bcbs', 'gad', 'mdd', 'lp'];
function tabLabels_(names, clientName) {
  const client = normKey_(clientName || '');
  const clientWords = String(clientName || '').split(/\s+/).map(normKey_);
  const hyphenated = names.filter(n => n.indexOf('-') !== -1);
  const firsts = hyphenated.map(n => n.split('-')[0].toLowerCase());
  const shared = hyphenated.length > 1 && firsts.every(f => f === firsts[0]) ? firsts[0] : '';
  const platforms = { g: 'Google', google: 'Google', meta: 'Meta', fb: 'Meta', facebook: 'Meta', bing: 'Bing' };
  const labels = {};
  names.forEach(n => {
    let parts = n.split(/[-_]/).map(p => p.trim()).filter(Boolean);
    if (shared && parts[0].toLowerCase() === shared && parts.length > 1) parts = parts.slice(1);
    let platform = '';
    parts = parts.filter(p => {
      const pl = platforms[p.toLowerCase()];
      if (pl) { platform = pl; return false; }
      return true;
    });
    let words = parts.join(' ').replace(/\s*\b(leads?\s+)?sheet$/i, '').split(/\s+/).filter(Boolean);
    // Drop leading words that are part of the client's name ("Anew Era ...", "Interpsychaz ...",
    // "ritesh website form" for Dr Ritesh Amin, "PA Quiz" for Options PA).
    while (client && words.length > 1 && (normKey_(words[0]).length >= 3 && client.indexOf(normKey_(words[0])) !== -1 ||
      clientWords.indexOf(normKey_(words[0])) !== -1)) {
      words = words.slice(1);
    }
    if (/^sheet\d*$/i.test(words.join(''))) words = ['Leads'];
    words = words.map(w => ACRONYMS.indexOf(w.toLowerCase()) !== -1 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1));
    labels[n] = (words.join(' ') || n) + (platform ? ' · ' + platform : '');
  });
  return labels;
}

// ---------- Comments ----------

function commentsSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(COMMENTS_TAB);
  if (!sh) {
    sh = ss.insertSheet(COMMENTS_TAB);
    sh.appendRow(COMMENT_HEADERS);
  }
  return sh;
}

function commentsFor_(code) {
  const values = commentsSheet_().getDataRange().getValues();
  values.shift();
  return values
    .filter(r => String(r[1]) === code)
    .map(r => ({
      at: r[0] instanceof Date ? r[0].toISOString() : String(r[0]),
      leadKey: String(r[3]),
      author: String(r[5]),
      text: String(r[6]),
    }));
}

function addComment_(client, body) {
  const text = String(body.text || '').trim().slice(0, 2000);
  const author = String(body.author || '').trim().slice(0, 80) || 'Client';
  const leadKey = String(body.leadKey || '').slice(0, 300);
  if (!text || !leadKey) throw new Error('Comment is empty');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const now = new Date();
    // A leading = + - @ would make Sheets treat the text as a formula.
    const cell = s => (/^[=+\-@]/.test(s) ? "'" + s : s);
    commentsSheet_().appendRow([now, client.code, client.name, cell(leadKey), cell(String(body.leadName || '').slice(0, 120)), cell(author), cell(text)]);
    return { ok: true, comment: { at: now.toISOString(), leadKey: leadKey, author: author, text: text } };
  } finally {
    lock.releaseLock();
  }
}

// ---------- Statuses ----------

function statusesSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(STATUSES_TAB);
  if (!sh) {
    sh = ss.insertSheet(STATUSES_TAB);
    sh.appendRow(STATUS_HEADERS);
  }
  return sh;
}

// Latest status per lead that could not be written into the lead's own sheet. Statuses that were
// written to the sheet are left to the sheet, so later edits by the team there still win.
function statusOverrides_(code) {
  const values = statusesSheet_().getDataRange().getValues();
  values.shift();
  const out = {};
  values.forEach(r => {
    if (String(r[1]) !== code) return;
    if (r[7] === true || String(r[7]).toUpperCase() === 'TRUE') delete out[String(r[3])];
    else out[String(r[3])] = String(r[5]);
  });
  return out;
}

function setStatus_(client, body) {
  const status = String(body.status || '');
  if (client.statuses.indexOf(status) === -1) throw new Error('Unknown status');
  const leadKey = String(body.leadKey || '').slice(0, 300);
  const section = SECTIONS.find(s => s.key === body.section);
  if (!leadKey || !section) throw new Error('Missing lead');
  const author = String(body.author || '').trim().slice(0, 80) || 'Client';

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const written = sources_(client.sheets[section.key])
      .some(src => writeStatusToSheet_(src.id, leadKey, status in SHEET_STATUS_LABELS ? SHEET_STATUS_LABELS[status] : status));
    const cell = s => (/^[=+\-@]/.test(s) ? "'" + s : s);
    statusesSheet_().appendRow([new Date(), client.code, client.name, cell(leadKey),
      cell(String(body.leadName || '').slice(0, 120)), status, cell(author), written]);
    return { ok: true, status: status, writtenToSheet: written };
  } finally {
    lock.releaseLock();
  }
}

// Writes into the lead's "Lead Status" cell, found by tab name + ID. Returns false when the tab has
// no such column, the lead has no ID, or the cell refuses the value (e.g. strict data validation).
function writeStatusToSheet_(spreadsheetId, leadKey, label) {
  const sep = leadKey.indexOf('|');
  if (!spreadsheetId || sep === -1) return false;
  const tabName = leadKey.slice(0, sep);
  const leadId = leadKey.slice(sep + 1);
  try {
    const sh = SpreadsheetApp.openById(spreadsheetId).getSheetByName(tabName);
    if (!sh) return false;
    const values = sh.getDataRange().getDisplayValues();
    let header = -1;
    for (let i = 0; i < Math.min(values.length, HEADER_SCAN_ROWS); i++) {
      const keys = values[i].map(normKey_);
      if (keys.indexOf('leadstatus') !== -1 && keys.indexOf('id') !== -1) header = i;
    }
    if (header === -1) return false;
    const keys = values[header].map(normKey_);
    const idCol = keys.indexOf('id');
    const statusCol = keys.indexOf('leadstatus');
    for (let r = header + 1; r < values.length; r++) {
      if (String(values[r][idCol]).trim() === leadId) {
        sh.getRange(r + 1, statusCol + 1).setValue(label);
        SpreadsheetApp.flush();
        return true;
      }
    }
    return false;
  } catch (err) {
    return false;
  }
}
