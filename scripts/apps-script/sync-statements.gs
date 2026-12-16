// Global Configuration
const BREVO_API_KEY = 'PASTE_BREVO_V3_API_KEY'; // 👈 Brevo v3 API key
const RECIPIENT_EMAIL = 'sumanj631@gmail.com'; // 👈 Alert receiver
const JOB_TOKEN = 'job-token-string'; // 👈 Same as backend IMPORT_JOB_TOKEN
const TENANT_ID = '115927321611847073730';
const BASE_URL = 'https://pft-backend-railway.skjlabs.fyi/api/v1/import-jobs/cc-statements-import';
const MAX_WAIT_MS = 5 * 60 * 1000; // stop polling after 5 min

function apiCall_(method, url, payload) {
  const options = {
    method: method,
    headers: {
      accept: '*/*',
      'x-job-token': JOB_TOKEN,
      'x-tenant-id': TENANT_ID,
      'Content-Type': 'application/json',
    },
    muteHttpExceptions: true,
  };
  if (payload) options.payload = JSON.stringify(payload);
  const response = UrlFetchApp.fetch(url, options);
  const body = response.getContentText();
  Logger.log(method + ' ' + url + ' -> ' + response.getResponseCode() + ' ' + body);
  return JSON.parse(body);
}

// Same call the app's "Sync" button makes: start the run, then poll until it finishes.
function runStatementSync() {
  try {
    const start = apiCall_('post', BASE_URL, { dryRun: false, cardKeys: [] });
    if (!start || start.success !== true) {
      sendBrevoEmail('Statement Sync Failed!', '<h3>Statement Sync Request Failed</h3><p>The start call returned success=false.</p>');
      return;
    }

    const runUrl = BASE_URL + '/runs/' + encodeURIComponent(start.data.jobRunId);
    const deadline = Date.now() + MAX_WAIT_MS;
    let run = apiCall_('get', runUrl);
    while (run.success && run.data.status === 'RUNNING' && Date.now() < deadline) {
      Utilities.sleep(3000);
      run = apiCall_('get', runUrl);
    }

    checkStatementFailuresAndEmail(run);
  } catch (error) {
    Logger.log('Network/Script Error: ' + error.toString());
    sendBrevoEmail('Statement Sync Failed!', '<h3>Statement Sync Script Failure</h3><p>' + error.toString() + '</p>');
  }
}

function esc_(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Status of the CURRENT calendar month's statement for one card.
// A statement for any other month (e.g. last month's) does not count as synced.
function cardState_(c, runMonth) {
  const text = String(c.summary || '');
  if (c.failed > 0) return { label: 'Failed', color: '#d93a3a' };
  if (/cycle day/i.test(text)) return { label: 'Not configured', color: '#8a8f98' };
  if (c.statementMonth === runMonth) {
    if (c.inserted > 0) return { label: 'Synced just now', color: '#13a06b' };
    if (c.updated > 0) return { label: 'Updated just now', color: '#2f7fe0' };
    if (/already exists/i.test(text)) return { label: 'Synced', color: '#13a06b' };
  }
  return { label: 'Pending', color: '#f29a1f' };
}

var MONTHS_ = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function monthName_(ym) {
  const m = parseInt(String(ym).split('-')[1], 10);
  return MONTHS_[m - 1] || ym;
}

// Total due of the latest statement; if it's not the current month, tag it with that month.
function dueCell_(c, runMonth) {
  const l = c.latestStatement;
  if (!l) return '<span style="color:#8a8f98;">—</span>';
  const amount = '₹' + Math.round(l.totalAmountDue).toLocaleString('en-IN');
  if (l.statementMonth === runMonth) return '<b>' + amount + '</b>';
  return amount + ' <span style="color:#8a8f98;font-size:12px;">(' + monthName_(l.statementMonth) + ')</span>';
}

function checkStatementFailuresAndEmail(responseObj) {
  if (!responseObj || responseObj.success !== true) {
    sendBrevoEmail('Statement Sync Failed', '<h3>Statement Sync Failed</h3><p>Run lookup returned success=false.</p>');
    return;
  }

  const data = responseObj.data;
  const payload = data.payload || {};
  const aggregate = payload.aggregate || {};
  const cards = payload.cards || [];
  const runMonth = payload.runMonth || '';

  const problems = [];
  if (data.status === 'RUNNING') {
    problems.push('Run was still RUNNING after ' + MAX_WAIT_MS / 60000 + ' min.');
  } else if (data.status !== 'OK' && data.status !== 'PARTIAL' && data.status !== 'SKIPPED_LOCKED') {
    problems.push('Job status: ' + data.status);
  }
  if (aggregate.failed > 0) problems.push(aggregate.failed + ' statement(s) failed.');

  // Cards where something actually synced (new or updated).
  const synced = cards.filter(function (c) { return c.inserted > 0 || c.updated > 0; });

  if (problems.length === 0 && synced.length === 0) {
    Logger.log('Nothing synced and no failures. Email skipped.');
    return;
  }

  // 1) Per-statement details for anything that synced or failed.
  const detailRows = cards
    .filter(function (c) { return c.inserted > 0 || c.updated > 0 || c.failed > 0; })
    .map(function (c) {
      return '<li><b>' + esc_(c.cardKey) + '</b> (' + esc_(c.statementMonth || 'n/a') + '): ' +
        esc_(c.summary || '') +
        (c.error ? ' — <span style="color:#cc0000">' + esc_(c.error) + '</span>' : '') + '</li>';
    }).join('');

  // 2) Minimal table: this month's statement status per card.
  const th = 'style="text-align:left;padding:6px 10px;border-bottom:2px solid #e5e7eb;font-size:12px;color:#6b7280;"';
  const td = 'style="padding:7px 10px;border-bottom:1px solid #f0f0f0;"';
  const tableRows = cards.map(function (c) {
    const st = cardState_(c, runMonth);
    return '<tr>' +
      '<td ' + td + '>' + esc_(c.cardKey) + '</td>' +
      '<td ' + td + '><b style="color:' + st.color + ';">● ' + st.label + '</b></td>' +
      '<td ' + td + '>' + dueCell_(c, runMonth) + '</td>' +
      '</tr>';
  }).join('');

  const hasProblems = problems.length > 0;
  const emailBody =
    '<div style="font-family:Arial,sans-serif;color:#333;max-width:720px;padding:20px;border:1px solid ' + (hasProblems ? '#ecc' : '#cfe8dc') + ';border-radius:6px;">' +
    '<h2 style="margin-top:0;color:' + (hasProblems ? '#cc0000' : '#13a06b') + ';">' +
      (hasProblems ? '⚠️ Statement sync finished with issues' : '✅ Statement sync: new statements synced') + '</h2>' +
    '<p style="color:#555;">Status: <b>' + esc_(data.status) + '</b> · Inserted ' + (aggregate.inserted || 0) +
      ' · Updated ' + (aggregate.updated || 0) + ' · Skipped ' + (aggregate.skipped || 0) + ' · Failed ' + (aggregate.failed || 0) + '</p>' +
    (hasProblems ? '<ul style="color:#990000;">' + problems.map(function (m) { return '<li>' + esc_(m) + '</li>'; }).join('') + '</ul>' : '') +
    '<h3>Synced / failed statements</h3><ul style="line-height:1.6;">' + (detailRows || '<li>None</li>') + '</ul>' +
    '<h3>This month — ' + esc_(runMonth) + '</h3>' +
    '<table style="border-collapse:collapse;width:100%;font-size:14px;">' +
      '<tr><th ' + th + '>Card</th><th ' + th + '>Statement status</th><th ' + th + '>Total due</th></tr>' +
      tableRows + '</table>' +
    '<p style="font-size:12px;color:#777;margin-top:16px;">Completed: ' + esc_(payload.completedAt || '') + '</p>' +
    '</div>';

  const subject = hasProblems
    ? 'Statement Sync Failed!'
    : 'Statement synced: ' + synced.map(function (c) { return c.cardKey; }).join(', ');
  sendBrevoEmail(subject, emailBody);
}

function sendBrevoEmail(subject, htmlBody) {
  const brevoUrl = 'https://api.brevo.com/v3/smtp/email';
  const emailPayload = {
    sender: { name: 'PFT Service Alerts', email: 'pft-service@skjlabs.fyi' },
    to: [{ email: RECIPIENT_EMAIL }],
    subject: subject,
    htmlContent: htmlBody,
  };
  const response = UrlFetchApp.fetch(brevoUrl, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'api-key': BREVO_API_KEY, accept: 'application/json' },
    payload: JSON.stringify(emailPayload),
    muteHttpExceptions: true,
  });
  Logger.log('Brevo API Response: ' + response.getContentText());
}
