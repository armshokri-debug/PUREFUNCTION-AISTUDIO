// Working-app checks and synthetic screenshots. Run against a local (demo) production build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium, webkit, devices } = require('playwright');

const root = path.resolve(process.argv[2] || 'dist');
const screenshots = process.argv[3];
const engines = (process.argv[4] || 'chromium,webkit').split(',');
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml' };

async function seek(slider, fraction) {
  await slider.evaluate((node, next) => {
    const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    native.call(node, next);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  }, String(fraction));
}

async function currentAngle(panel, degrees) {
  await panel.locator('svg[data-anatomy-model] text').filter({ hasText: new RegExp(`^${degrees}°$`) }).waitFor();
}

async function openAssessment(page) {
  const tile = page.locator('[data-client-workspace-action="assessment"]:visible');
  const tab = page.locator('[data-client-section-tab="assessment"]:visible');
  const navigation = tile.or(tab);
  const row = page.locator('section[aria-label="Client list"]').getByText('Alex Carter', { exact: true });
  await row.or(navigation).first().waitFor();
  // Opening the roster lands on workspace tiles or directly in the client
  // workspace according to the actual viewport. Both expose Assessment.
  if (!await navigation.count()) await row.click();
  await navigation.first().click();
  await page.locator('.pf-body-lab').waitFor();
}

async function run(browser, options, mode, base) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(base);
    await openAssessment(page);
    const lab = page.locator('.pf-body-lab');
    const posture = lab.locator('.pf-body-panel').first();
    const motion = lab.locator('.pf-body-panel').last();
    const figure = motion.locator('svg[data-anatomy-model]');
    const photos = figure.locator(':scope > [data-photo-anatomy]');
    const scrub = motion.getByRole('slider', { name: 'Scrub movement' });
    await page.getByLabel('Straight leg raise left degrees').fill('70');
    await page.getByLabel('Shoulder IR left degrees').fill('37');
    await page.getByLabel('Shoulder flexion right degrees').fill('115');
    await posture.getByLabel('Head tilt in degrees', { exact: true }).fill('23');
    await posture.getByLabel('Shoulder height in degrees', { exact: true }).fill('-0.5');
    await posture.getByLabel('Pelvis level in degrees', { exact: true }).fill('-3.5');
    await posture.getByLabel('Left knee alignment in degrees', { exact: true }).fill('2');
    await posture.getByLabel('Right knee alignment in degrees', { exact: true }).fill('5');
    await motion.getByRole('button', { name: 'Straight leg raise', exact: true }).click();
    await motion.getByRole('button', { name: 'Pause', exact: true }).click();
    const pausedAt = await scrub.inputValue();
    await page.waitForTimeout(120);
    assert.equal(await scrub.inputValue(), pausedAt);
    await motion.getByRole('button', { name: 'Reset to start' }).click();
    await currentAngle(motion, 0);
    const loadedPhotos = await photos.evaluate(async plate => {
      const urls = new Set([...plate.querySelectorAll('image')].map(image => image.getAttribute('href')));
      await Promise.all([...urls].map(async url => {
        const image = new Image();
        image.src = url;
        await image.decode();
      }));
      return urls.size;
    });
    assert.equal(loadedPhotos, 1);
    await seek(scrub, 0.43);
    await currentAngle(motion, 30);
    await motion.getByRole('button', { name: 'Show end of range' }).click();
    await currentAngle(motion, 70);
    assert.equal(await figure.locator('[data-reference-limb]').count(), 1);
    assert.equal(await figure.locator('[data-range-guide] line').count(), 11);
    const calf = photos.locator('[data-surface-part="calf"]').last();
    const thigh = photos.locator('[data-surface-part="thigh"]').last();
    const hip = (await thigh.getAttribute('data-attach')).split(',').map(Number);
    const ankle = (await calf.getAttribute('data-end')).split(',').map(Number);
    const angle = Math.atan2(ankle[0] - hip[0], ankle[1] - hip[1]) * 180 / Math.PI;
    assert.ok(Math.abs(angle - 70) < 1e-8, `Visible limb was ${angle}°`);
    const controlsHaveRoom = await lab.locator('.pf-anatomy-stage').evaluateAll(nodes => nodes.every(node => {
      const buttons = [...node.querySelectorAll('button')].map(button => button.getBoundingClientRect());
      return buttons.every((a, i) => a.height >= 44 && buttons.every((b, j) =>
        i === j || Math.min(a.right, b.right) <= Math.max(a.left, b.left)));
    }));
    assert.ok(controlsHaveRoom);
    if (mode.endsWith('desktop')) {
      const [left, right] = await lab.locator('.pf-anatomy-stage').evaluateAll(nodes =>
        nodes.map(node => ({ top: node.getBoundingClientRect().top, height: node.getBoundingClientRect().height })));
      assert.ok(Math.abs(left.top - right.top) < 1 && Math.abs(left.height - right.height) < 1, 'Assessment viewports align');
    }
    if (screenshots && mode === 'chromium-desktop') {
      await lab.screenshot({path: path.join(screenshots, 'assessment-male.png')});
    }
    await posture.getByRole('button', { name: 'Female', exact: true }).click();
    assert.equal(await figure.getAttribute('data-anatomy-model'), 'female');
    assert.equal(await calf.getAttribute('data-end'), ankle.join(','));
    if (screenshots && mode === 'chromium-desktop') {
      await lab.screenshot({path: path.join(screenshots, 'assessment-female.png')});
      if (process.env.PF_ANATOMY_CAPTURE === '1') {
        await motion.locator('.pf-anatomy-stage').scrollIntoViewIfNeeded();
        const stage = motion.locator('.pf-anatomy-stage');
        for (let frame = 0; frame <= 60; frame++) {
          await seek(scrub, (1 - Math.cos(frame * Math.PI / 30)) / 2);
          await stage.screenshot({path: path.join(screenshots, `motion-${String(frame).padStart(3, '0')}.png`),
            scale: 'css'});
        }
        await seek(scrub, 1);
      }
    }
    await motion.getByRole('button', { name: 'Front', exact: true }).click();
    assert.equal(await figure.getAttribute('data-anatomy-view'), 'front');
    await posture.getByRole('button', { name: 'Side', exact: true }).click();
    assert.equal(await posture.locator('svg[data-anatomy-view="side"]').count(), 1);
    await motion.getByRole('button', { name: 'Play', exact: true }).click();
    await page.waitForFunction(() => Number(document.querySelector('[aria-label="Scrub movement"]').value) < .99,
      undefined, {timeout: 5500});
    for (const model of ['Male', 'Female']) {
      await posture.getByRole('button', { name: model, exact: true }).click();
      for (const move of [
        'Shoulder internal rotation', 'Shoulder external rotation', 'Shoulder abduction',
        'Shoulder flexion', 'Hip abduction', 'Hip flexion', 'Straight leg raise',
        'Hip internal rotation', 'Hip external rotation', 'Ankle dorsiflexion',
      ]) {
        await motion.getByRole('button', { name: move, exact: true }).click();
        for (const view of ['Front', 'Side']) {
          await motion.getByRole('button', { name: view, exact: true }).click();
          await motion.getByRole('button', { name: 'Show end of range' }).click();
          const issues = await photos.evaluate(plate => {
            const root = plate.ownerSVGElement;
            const box = root.viewBox.baseVal;
            const layers = [...plate.querySelectorAll('[data-photo-layer]')];
            const points = (layer, attr) => layer.getAttribute(attr).split(',').map(Number);
            const invalid = layers.filter(layer => {
              const matrix = layer.transform.baseVal.getItem(0).matrix;
              const source = points(layer, 'data-source-anchor');
              const pivot = points(layer, 'data-attach');
              const end = points(layer, 'data-end');
              const actual = new DOMPoint(...source).matrixTransform(matrix);
              const tip = new DOMPoint(...points(layer, 'data-source-end')).matrixTransform(matrix);
              const rigid = layer.hasAttribute('data-rigid');
              const endError = !rigid && Math.hypot(tip.x - end[0], tip.y - end[1]) > 0.2;
              const faceError = layer.dataset.photoLayer === 'head' &&
                (Math.abs(matrix.a * matrix.c + matrix.b * matrix.d) > 1e-5 ||
                 Math.abs(Math.hypot(matrix.a, matrix.b) - Math.hypot(matrix.c, matrix.d)) > 1e-5);
              const crop = layer.querySelector('svg');
              const w = crop.width.baseVal.value, h = crop.height.baseVal.value;
              const cropClipped = [[0, 0], [w, 0], [0, h], [w, h]].some(point => {
                const { x, y } = new DOMPoint(...point).matrixTransform(matrix);
                return x < box.x || y < box.y || x > box.x + box.width || y > box.y + box.height;
              });
              return Math.hypot(actual.x - pivot[0], actual.y - pivot[1]) > 1e-3 || endError || faceError || cropClipped;
            });
            return { count: layers.length, invalid: invalid.map(layer => layer.dataset.photoLayer) };
          });
          assert.ok(issues.count >= 12, `${move} ${view} must show articulated photo layers`);
          assert.deepEqual(issues.invalid, [], `${move} ${view} must pivot at its solver anchors`);
        }
      }
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(overflow, false);
    await page.getByRole('button', {name:'Library', exact:true}).first().click();
    const search = page.getByRole('searchbox', {name:'Search exercises'});
    await search.waitFor();
    await search.fill('hip airplane');
    await page.locator('.pf-group-cover[data-muscle-group="Hips & Adductors"]').first().waitFor();
    await search.fill('');
    await page.locator('.pf-exercise-card').nth(8).waitFor();
    if (screenshots && mode === 'chromium-desktop') {
      await page.locator('.pf-library-grid').scrollIntoViewIfNeeded();
      await page.screenshot({path: path.join(screenshots, 'exercise-library.png')});
    }
    assert.deepEqual(errors, []);
    console.log(`PASS ${mode}: posture, model parity, visible 70° SLR, full-range comparison, timeline, library and layout`);
  } finally {
    await context.close();
  }
}

async function main() {
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const requested = path.resolve(root, '.' + pathname);
    if (requested !== root && !requested.startsWith(root + path.sep)) return response.writeHead(400).end();
    const file = fs.existsSync(requested) && fs.statSync(requested).isFile() ? requested : path.join(root, 'index.html');
    response.setHeader('content-type', mime[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  if (screenshots) fs.mkdirSync(screenshots, {recursive:true});
  try {
    for (const engine of engines) {
      const browser = await (engine === 'webkit' ? webkit : chromium).launch(
        engine === 'chromium' && process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
          ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH} : {});
      try {
        await run(browser, {viewport:{width:1440,height:1000}, deviceScaleFactor:2}, engine + '-desktop', base);
        await run(browser, engine === 'webkit' ? devices['iPad (gen 7)'] :
          {viewport:{width:375,height:812}, isMobile:true, hasTouch:true}, engine + '-touch', base);
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
