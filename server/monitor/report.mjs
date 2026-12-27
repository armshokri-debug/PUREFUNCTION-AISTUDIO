/* Aggregates only validated retained records; no user identifier or client clock.
 * Counts are reported deltas, not unique errors, people, or verified incidents.
 * Unauthenticated browser ingest is best-effort and may be forged or dropped.
 */
const REPORT_VERSION = 1;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function count(items) {
  return { records: items.length, occurrences: items.reduce((n, item) => n + item.event.count, 0) };
}

function group(items, dimensions) {
  const groups = new Map();
  for (const { event } of items) {
    const values = dimensions.map((key) => event[key]);
    const key = JSON.stringify(values);
    let row = groups.get(key);
    if (!row) {
      row = { ...Object.fromEntries(dimensions.map((name, index) => [name, values[index]])), records: 0, occurrences: 0 };
      groups.set(key, row);
    }
    row.records += 1;
    row.occurrences += event.count;
  }
  return [...groups.values()].sort((a, b) => b.occurrences - a.occurrences ||
    (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0));
}

export function summarizeMonitor(items, counters, limits, asOf) {
  const issues = group(items, ['category', 'code', 'release', 'role', 'build']);
  return {
    reportVersion: REPORT_VERSION,
    asOf,
    retention: { maxRecords: limits.retentionMax, maxAgeMs: limits.retentionMs, memoryOnly: true },
    counters: { ...counters, retained: items.length },
    retained: count(items),
    windows: [15 * MINUTE, HOUR, 24 * HOUR].map((durationMs) => ({
      durationMs,
      ...count(items.filter(({ receivedAt }) => receivedAt > asOf - durationMs && receivedAt <= asOf))
    })),
    categories: group(items, ['category']),
    roles: group(items, ['role']),
    topIssues: issues.slice(0, 20),
    omittedIssueGroups: Math.max(0, issues.length - 20)
  };
}

const escape = (value) => String(value).replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[ch]));

function table(title, headers, rows) {
  return '<section><h2>' + escape(title) + '</h2><div class="scroll"><table><thead><tr>' +
    headers.map((name) => '<th scope="col">' + escape(name) + '</th>').join('') + '</tr></thead><tbody>' +
    (rows.length ? rows.map((row) => '<tr>' + row.map((value) => '<td>' + escape(value) + '</td>').join('') + '</tr>').join('') :
      '<tr><td colspan="' + headers.length + '">No retained reports</td></tr>') + '</tbody></table></div></section>';
}

/** Standalone, static snapshot. No script, fetch, storage, or external assets. */
export function renderMonitorReport(summary) {
  const stamp = new Date(summary.asOf).toISOString();
  const cards = [
    ['Retained reports', summary.retained.records],
    ['Reported occurrences', summary.retained.occurrences],
    ['Rejected requests', summary.counters.rejected],
    ['Rate limited', summary.counters.rateLimited],
    ['Evicted reports', summary.counters.dropped]
  ];
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Pure Function — Monitoring report</title>' +
    '<style>:root{color-scheme:light;font-family:system-ui,sans-serif;color:#202925;background:#f4f6f5}body{max-width:1160px;margin:auto;padding:clamp(16px,4vw,48px)}h1{font-size:clamp(26px,4vw,40px);margin:8px 0}h2{font-size:19px;margin:0 0 18px}p{line-height:1.6}.brand{color:#36745a;font-weight:700;letter-spacing:.08em}.muted{color:#596962}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:26px 0}.card,section{background:white;border:1px solid #dce6e0;border-radius:12px;padding:20px}.card strong{display:block;font-size:30px;margin-top:10px;font-variant-numeric:tabular-nums}.card span{font-size:13px;color:#596962}section{margin:16px 0}.scroll{overflow-x:auto}table{text-align:left;border-collapse:collapse;width:100%;font-size:14px}th,td{padding:12px;border-bottom:1px solid #e6ece8;white-space:nowrap}th{color:#596962;font-weight:600}tr:last-child td{border-bottom:0}.notice{background:#fdf8e8;border:1px solid #e9dfbd;border-radius:10px;padding:14px 18px}</style></head><body>' +
    '<header><div class="brand">PURE FUNCTION</div><h1>Monitoring report</h1><p class="muted">Snapshot · ' + escape(stamp) + '</p></header>' +
    '<p class="notice">Best-effort browser telemetry, not verified incidents or user counts. Zero reports does not prove a healthy application. Records expire, may be dropped, and disappear on receiver restart.</p>' +
    '<div class="cards">' + cards.map(([label, value]) => '<div class="card"><span>' + escape(label) + '</span><strong>' + escape(value) + '</strong></div>').join('') + '</div>' +
    table('Recent activity (retained only)', ['Received within', 'Reports', 'Occurrences'], summary.windows.map((row, i) => [['15 minutes', '1 hour', '24 hours'][i], row.records, row.occurrences])) +
    table('Error categories', ['Category', 'Reports', 'Occurrences'], summary.categories.map((row) => [row.category, row.records, row.occurrences])) +
    table('Application roles', ['Role', 'Reports', 'Occurrences'], summary.roles.map((row) => [row.role, row.records, row.occurrences])) +
    table('Top reported issues', ['Category', 'Code', 'Release', 'Role', 'Build', 'Reports', 'Occurrences'], summary.topIssues.map((row) => [row.category, row.code, row.release, row.role, row.build, row.records, row.occurrences])) +
    '<p class="muted">Additional groups omitted: ' + escape(summary.omittedIssueGroups) + '. Retention cap: ' + escape(summary.retention.maxRecords) + ' reports / ' + escape(Math.round(summary.retention.maxAgeMs / MINUTE)) + ' minutes. Rejection, rate-limit and eviction counters cover this receiver process lifetime.</p></body></html>';
}
