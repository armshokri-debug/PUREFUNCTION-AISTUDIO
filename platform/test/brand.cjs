const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const id = '10000000-0000-4000-8000-000000000001';
const baseUrl = process.argv[2];
if (!baseUrl || new URL(baseUrl).hostname !== '127.0.0.1') {
  throw new Error('Provide the URL of the commercial test build on loopback.');
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined
  });
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  let response = { id, name: 'Example Training Club', accent: '#229966' };
  let failNetwork = false;
  await page.route('https://mock.supabase.co/rest/v1/rpc/pf_tenant_brand', route =>
    failNetwork ? route.abort('internetdisconnected') : route.fulfill({ json: response }));
  try {
    await page.goto(baseUrl);
    const wordmark = page.getByText('Example Training Club', { exact: true }).first();
    await wordmark.waitFor();
    assert.equal(await page.title(), response.name);
    assert.equal(await wordmark.evaluate(node => getComputedStyle(node).borderLeftColor), 'rgb(34, 153, 102)');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

    failNetwork = true;
    await page.reload();
    await wordmark.waitFor();
    failNetwork = false;

    response = { ...response, id: '10000000-0000-4000-8000-000000000002', name: 'Other Organization' };
    await page.reload();
    await page.getByRole('alert').getByText('This workspace is unavailable.').waitFor();
    assert.equal(await wordmark.count(), 0);
    assert.equal(await page.getByText('Other Organization').count(), 0);
    response = { ...response, id, name: 'Example Training Club' };
    await page.getByRole('button', { name: 'Retry' }).click();
    await wordmark.waitFor();
    console.log('PASS tenant branding, mobile width, offline brand cache and wrong-tenant fail closed');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
