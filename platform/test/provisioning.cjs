const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const execute = require('node:util').promisify(require('node:child_process').execFile);

async function serve(handle) {
  const server = createServer(async (req, res) => {
    try {
      let data = '';
      for await (const chunk of req) data += chunk;
      const result = await handle(req, data ? JSON.parse(data) : {});
      if (!res.destroyed) res.writeHead(result.status ?? 200, { 'content-type': 'application/json' })
        .end(JSON.stringify(result.data ?? null));
    } catch (error) {
      res.writeHead(500).end(JSON.stringify({ code: error.code ?? 'TEST1' }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: 'http://127.0.0.1:' + server.address().port, stop: () => new Promise(resolve => server.close(resolve)) };
}

async function query(db, role, sql, args) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE ' + role);
    const result = await db.query(sql, args);
    await db.query('COMMIT');
    return result.rows[0]?.data;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

// Loopback HTTP seam with real checked SQL grants. Native Supabase Auth,
// Storage and Realtime remain covered by the existing two-stack check.
exports.testProvisioning = async function(controlDb, tenantDb, desired) {
  const { fingerprint, signingIdentities } = await import('../bin/tenant-release.mjs');
  const temporary = await mkdtemp(join(tmpdir(), 'pf-provision-'));
  const file = join(temporary, 'plan.json');
  const legacy = { kty: 'EC', crv: 'P-256', x: 'fixture-one-x', y: 'fixture-one-y' };
  const distinct = { ...legacy, x: 'fixture-two-x' };
  let key = legacy;
  let ack = 'before';
  const control = await serve(async (req, body) => {
    assert.equal(req.headers.authorization, 'Bearer control-worker');
    if (req.url.endsWith('/pf_platform_desired')) {
      return { data: await query(controlDb, 'service_role', 'SELECT public.pf_platform_desired($1) AS data', [body.p_slug]) };
    }
    assert(req.url.endsWith('/pf_platform_record_applied'));
    if (ack === 'before') return { status: 503 };
    await query(controlDb, 'service_role', 'SELECT public.pf_platform_record_applied($1,$2,$3,$4)',
      [body.p_id, body.p_revision, body.p_clients, body.p_coaches]);
    return { status: ack === 'after' ? 503 : 200 };
  });
  const tenant = await serve(async (req, body) => {
    assert.equal(req.headers.apikey, 'sb_publishable_fixture_2');
    if (req.url.endsWith('/jwks.json')) return { data: { keys: [key] } };
    if (req.url.endsWith('/pf_tenant_brand')) {
      assert.equal(req.headers.authorization, undefined);
      return { data: await query(tenantDb, 'anon', 'SELECT public.pf_tenant_brand() AS data') };
    }
    assert(req.url.endsWith('/pf_tenant_apply'));
    assert.equal(req.headers.authorization, 'Bearer tenant-worker');
    return { data: await query(tenantDb, 'service_role', 'SELECT public.pf_tenant_apply($1,$2,$3,$4,$5,$6,$7,$8,$9) AS data',
      [body.p_tenant,body.p_revision,body.p_name,body.p_accent,body.p_owner_email,body.p_subscription,body.p_term_end,body.p_max_clients,body.p_max_coaches]) };
  });
  try {
    const plan = { slug: desired.slug, tenantId: desired.id, revision: desired.revision, appOrigin: 'http://127.0.0.1:18102',
      apiOrigin: tenant.origin, storageId: 'tenant-two-files', backupId: 'tenant-two-backup',
      existing: { tenantId: '30000000-0000-4000-8000-000000000001', appOrigin: 'http://127.0.0.1:18101',
        apiOrigin: 'http://127.0.0.1:18103', storageId: 'tenant-one-files', backupId: 'tenant-one-backup',
        publicKeySha: fingerprint('sb_publishable_fixture_1'), workerTokenSha: fingerprint('first-tenant-worker'),
        emailCredentialSha: fingerprint('mail-fixture-1'), signingKeyShas: signingIdentities({ keys: [legacy] }) },
      email: { appUrl: 'http://127.0.0.1:18102', authSiteUrl: 'http://127.0.0.1:18102', redirects: ['http://127.0.0.1:18102/'],
        brand: desired.name, sender: 'coach@example.test', credentialSha: fingerprint('mail-fixture-2'), transport: 'sink' },
    };
    const run = async (input = plan) => {
      const bytes = JSON.stringify(input);
      await writeFile(file, bytes);
      return execute(process.execPath, [resolve(__dirname, '../bin/admin.mjs'), 'provision', file], {
        timeout: 20000,
        env: { ...process.env, PF_PROVISION_PLAN_SHA: fingerprint(bytes), PF_EXPECTED_TENANT_ID: desired.id,
          PF_CONTROL_URL: control.origin, PF_CONTROL_API_KEY: 'sb_publishable_control', PF_CONTROL_WORKER_TOKEN: 'control-worker',
          PF_TENANT_URL: tenant.origin, PF_TENANT_API_KEY: 'sb_publishable_fixture_2', PF_TENANT_WORKER_TOKEN: 'tenant-worker' },
      });
    };
    await assert.rejects(run({ ...plan, email: { ...plan.email, appUrl: plan.existing.appOrigin } }), /email configuration/);
    await assert.rejects(run(), /shares an Auth signing key/);
    assert.equal((await tenantDb.query("SELECT public.pf_tenant_brand() AS brand")).rows[0].brand, null);
    key = distinct;
    await assert.rejects(run(), error => !error.stdout && /record_applied returned HTTP 503/.test(error.stderr));
    const applied = async () => (await controlDb.query("SELECT applied_revision FROM pf_platform.tenants WHERE slug='second-org'")).rows[0].applied_revision;
    assert.equal(await applied(), null);
    ack = 'after';
    await assert.rejects(run(), error => !error.stdout && /record_applied returned HTTP 503/.test(error.stderr));
    assert.equal(await applied(), desired.revision);
    ack = 'success';
    const { receipt, tenantConfig } = JSON.parse((await run()).stdout);
    assert.deepEqual(receipt, { id: desired.id, revision: desired.revision, clients_used: 0, coaches_used: 0 });
    assert.deepEqual(tenantConfig, { mode: 'cloud', tenantId: desired.id, supabaseUrl: tenant.origin,
      supabaseKey: 'sb_publishable_fixture_2', name: desired.name, accent: desired.accent, useBaselineMark: false });
    const audit = await controlDb.query("SELECT count(*)::int AS n FROM pf_platform.audit WHERE tenant_id=$1 AND action='applied'", [desired.id]);
    assert.equal(audit.rows[0].n, 1);
    console.log('PASS second-tenant CLI, independent signing and email config, retry before and after acknowledgement');
  } finally {
    await Promise.all([control.stop(), tenant.stop()]);
    await rm(temporary, { recursive: true, force: true });
  }
};
