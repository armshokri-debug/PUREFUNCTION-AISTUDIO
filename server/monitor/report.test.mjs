import { afterEach, describe, expect, it } from 'vitest';
import { createMonitorReceiver } from './receiver.mjs';
import { renderMonitorReport, summarizeMonitor } from './report.mjs';

const ADMIN = 'synthetic-admin-token-012345';
const INGEST = 'synthetic-ingest-token-012345';
const ORIGIN = 'https://app.pure-function.com';
const running = [];
afterEach(async () => {
  while (running.length) await running.pop().close();
});
const event = (overrides = {}) => ({
  release: 'abcdef1', build: 'cloud', role: 'coach', category: 'sync', code: '42501',
  kind: 'Error', count: 2, total: 9, firstSeen: 1, lastSeen: 2, online: true, ...overrides
});
async function start(options = {}) {
  const receiver = createMonitorReceiver({ adminToken: ADMIN, allowedOrigins: [ORIGIN], ...options });
  running.push(receiver);
  return (await receiver.listen()).url;
}
const push = (url, events) => fetch(url + '/events', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + INGEST }, body: JSON.stringify({ version: 3, events }) });
const get = (url, path, token = ADMIN) => fetch(url + path, { headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), origin: ORIGIN } });

describe('private monitoring report', () => {
  it('protects both routes, including from a configured ingest token, and never enables CORS', async () => {
    const url = await start({ ingestToken: INGEST });
    for (const path of ['/admin/summary', '/admin/report']) {
      for (const token of ['', INGEST, 'wrong']) {
        const r = await get(url, path, token);
        expect(r.status).toBe(401);
        expect(r.headers.get('access-control-allow-origin')).toBeNull();
        expect(await r.json()).toEqual({ error: 'unauthorized' });
      }
      const r = await get(url, path);
      expect(r.status).toBe(200);
      expect(r.headers.get('access-control-allow-origin')).toBeNull();
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('sums per-report count, not cumulative totals; uses server receipt time and bounded retention', async () => {
    let clock = 2_000_000_000;
    const url = await start({ now: () => clock, retentionMs: 3_600_000, retentionMax: 3 });
    expect((await push(url, [event(), event({ category: 'save', count: 3 })])).status).toBe(204);
    clock += 16 * 60_000;
    expect((await push(url, [event({ role: 'client', count: 4, total: 99 })])).status).toBe(204);
    let summary = await (await get(url, '/admin/summary')).json();
    expect(summary.retained).toEqual({ records: 3, occurrences: 9 });
    expect(summary.windows.map(w => w.occurrences)).toEqual([4, 9, 9]);
    expect(summary.categories[0]).toMatchObject({ category: 'sync', records: 2, occurrences: 6 });
    expect(summary.topIssues[0]).toMatchObject({ category: 'sync', role: 'client', occurrences: 4 });
    expect(JSON.stringify(summary)).not.toMatch(/firstSeen|lastSeen|"total"|"online"|"kind"/);
    clock += 45 * 60_000;
    summary = await (await get(url, '/admin/summary')).json();
    expect(summary.retained).toEqual({ records: 1, occurrences: 4 });
    expect(summary.counters).toMatchObject({ dropped: 2, accepted: 3 });
  });

  it('returns a static downloadable report without raw events, secrets, or external assets', async () => {
    const url = await start();
    expect((await push(url, [event()])).status).toBe(204);
    expect((await push(url, [{ ...event(), email: 'synthetic@example.invalid' }])).status).toBe(400);
    const r = await get(url, '/admin/report');
    expect(r.headers.get('content-disposition')).toContain('attachment;');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await r.text();
    expect(html).toContain('Monitoring report');
    expect(html).toContain('42501');
    expect(html).toContain('Zero reports does not prove');
    for (const forbidden of [ADMIN, INGEST, 'synthetic@example.invalid', '<script', 'https://', 'firstSeen', 'lastSeen']) {
      expect(html).not.toContain(forbidden);
    }
  });

  it('limits grouped results, uses deterministic sorting and escapes render values', () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ receivedAt: 1000, event: event({ release: i.toString(16).padStart(7, '0') }) }));
    const summary = summarizeMonitor(items, { accepted: 25, rejected: 0, rateLimited: 0, dropped: 0 }, { retentionMax: 100, retentionMs: 60000 }, 1000);
    expect(summary.topIssues).toHaveLength(20);
    expect(summary.omittedIssueGroups).toBe(5);
    expect(summary.topIssues[0].release).toBe('0000000');
    summary.topIssues[0].code = '<script>alert(1)</script>';
    expect(renderMonitorReport(summary)).not.toContain('<script>');
    expect(renderMonitorReport(summary)).toContain('&lt;script&gt;');
  });
});
