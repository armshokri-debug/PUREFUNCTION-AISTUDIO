// Responsive check: node e2e/responsive-check.cjs <demo dist dir> [shots dir]
// Build demo first: npx vite build --outDir /tmp/dist-local --base /  (no VITE_SUPABASE_URL)
// Crawl the local demo build at several widths and report horizontal overflow.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const root = process.argv[2], shots = process.argv[3];
const PORT = 4201;
if (shots) fs.mkdirSync(shots, { recursive: true });
http.createServer((q, r) => {
  let f = path.join(root, decodeURIComponent(q.url.split('?')[0]));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, 'index.html');
  const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' }[path.extname(f)] || 'application/octet-stream';
  r.writeHead(200, { 'content-type': type }); r.end(fs.readFileSync(f));
}).listen(PORT);

const VP = { desktop: { width: 1440, height: 900 }, laptop: { width: 1280, height: 800 }, mobile: { width: 375, height: 812 }, tablet: { width: 768, height: 1024 }, tabletL: { width: 1024, height: 768 } };

async function measure(p) {
  return p.evaluate(() => {
    const W = window.innerWidth;
    const page = document.documentElement.scrollWidth - W;
    const scrollers = [], offRight = [];
    const label = (el) => {
      const t = (el.getAttribute('aria-label') || el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 50);
      return `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ').slice(0, 3).join('.') : ''} "${t}"`;
    };
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (/(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0) {
        // The seven-day coach calendar is deliberately swipe-scrollable on mobile.
        // Do not hide other accidental overflow: permit this single named region
        // only when all seven day columns actually exist.
        const weeklyCalendar = el.getAttribute('aria-label') === 'Scroll the full seven-day workout calendar' &&
          el.querySelectorAll('article[aria-label$=" workout"]').length === 7;
        if (!weeklyCalendar) scrollers.push(`${label(el)} (${el.scrollWidth}>${el.clientWidth})`);
      }
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > W + 2 && !el.closest('[class*="overflow-x"],[class*="overflow-auto"],[class*="overflow-hidden"]'))
        offRight.push(`${label(el)} right=${Math.round(r.right)}`);
    }
    return { page, scrollers: [...new Set(scrollers)].slice(0, 8), offRight: offRight.slice(0, 5) };
  });
}

(async () => {
  let failures = 0, unvisited = 0;
  const b = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
  for (const [vn, vp] of Object.entries(VP)) {
    const ctx = await b.newContext({ viewport: vp, hasTouch: vn !== 'tabletL' });
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(`http://localhost:${PORT}/`); await p.waitForTimeout(1500);
    // Menus must be checked while open: page scrollWidth alone misses left-edge clipping.
    const checkMenus = async (name) => {
      const triggers = p.locator('button[aria-haspopup="menu"]:visible');
      for (let i = 0; i < await triggers.count(); i++) {
        const trigger = triggers.nth(i);
        const title = await trigger.getAttribute('aria-label');
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click({ timeout: 3000 });
        const menu = p.getByRole('menu');
        await menu.waitFor({ state: 'visible' });
        const bounds = await menu.evaluate(el => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            width: document.documentElement.clientWidth, height: window.innerHeight };
        });
        const bad = bounds.left < -1 || bounds.right > bounds.width + 1 ||
          bounds.top < -1 || bounds.bottom > bounds.height + 1 || bounds.bottom <= bounds.top;
        if (bad) failures++;
        console.log(`${bad ? 'XX' : 'ok'} [${vn}] ${name} open menu: ${title} ${JSON.stringify(bounds)}`);
        await p.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
      }
    };
    const report = async (name) => {
      await p.waitForTimeout(400);
      const m = await measure(p);
      const bad = m.page > 0 || m.scrollers.length || m.offRight.length;
      if (bad) failures++;
      console.log(`${bad ? 'XX' : 'ok'} [${vn}] ${name}${m.page > 0 ? ` PAGE+${m.page}px` : ''}`);
      m.scrollers.forEach((s) => console.log('     scroll: ' + s));
      m.offRight.forEach((s) => console.log('     off:    ' + s));
      if (['client', 'tab-Exercises', 'tab-Exercises-Program', 'nav-Programs'].includes(name)) await checkMenus(name);
      if (shots) await p.screenshot({ path: `${shots}/${vn}-${name.replace(/[^\w]+/g, '_')}.png`, fullPage: true });
    };
    const click = async (loc) => { try { await loc.first().click({ timeout: 2500 }); return true; } catch { return false; } };
    await report('home');
    if (await p.getByRole('region',{name:'Clients summary',exact:true}).count()) { failures++; console.log('XX roster metrics occupy space'); }
    const details = p.getByText('Profile details',{exact:true});
    if(await details.count()) { failures++; console.log('XX old profile details visible'); }
    const alerts = p.getByRole('region',{name:'Needs attention',exact:true});
    if(await alerts.isVisible()){
      const toggle = alerts.getByRole('button',{name:'Toggle needs attention'});
      const collapsed = await toggle.getAttribute('aria-expanded') === 'false';
      if(!collapsed) failures++;
      await toggle.click();
      if(await toggle.getAttribute('aria-expanded')!=='true') failures++;
      await report('needs-attention-expanded');
      await toggle.click();
      if(await toggle.getAttribute('aria-expanded')!=='false') failures++;
      console.log(`${collapsed?'ok':'XX'} [${vn}] compact attention opens and closes`);
    }
    // Verify the approved premium theme without weakening existing layout checks.
    if (vp.width >= 768) {
      const sidebar = p.locator('[data-pf-premium-sidebar]');
      const styled = await sidebar.evaluate(el => {
        const style = getComputedStyle(el);
        return style.backgroundColor === 'rgb(17, 19, 24)' && style.backgroundImage.includes('gradient') &&
          !!el.querySelector('[aria-current="page"]');
      });
      if (!styled) failures++;
      console.log(`${styled?'ok':'XX'} [${vn}] premium black/gold sidebar`);
    }
    const overview = p.locator('[data-pf-client-overview]:visible');
    if (await overview.count()) {
      const hero = overview.getByRole('region',{name:'Client performance preview'});
      const styled = await hero.evaluate(el=>getComputedStyle(el).backgroundColor==='rgb(255, 255, 255)');
      if (!styled) failures++;
      console.log(`${styled?'ok':'XX'} [${vn}] white real-data performance card`);
      const overviewOK=await overview.evaluate(el=>{
        const regions=[...el.querySelectorAll(':scope > section')];
        const expected=['Client weekly workout preview','Client performance preview','Client nutrition targets preview'];
        return regions.map(r=>r.getAttribute('aria-label')).join('|')===expected.join('|') &&
          regions.every(r=>getComputedStyle(r).backgroundColor==='rgb(255, 255, 255)') &&
          el.querySelectorAll('.pf-home-day').length===7;
      });
      if(!overviewOK)failures++;
      console.log(`${overviewOK?'ok':'XX'} [${vn}] three white overview cards and seven-day plan`);
    }
    // open the nav (mobile may hide it behind a menu button)
    for (const nav of ['Library', 'Programs', 'Messages', 'Clients']) {
      if (!(await click(p.getByRole('button', { name: new RegExp('^' + nav, 'i') })))) {
        await click(p.getByRole('button', { name: /menu/i }));
        if (!(await click(p.getByRole('button', { name: new RegExp('^' + nav, 'i') })))) { console.log(`?? [${vn}] no nav ${nav}`); unvisited++; continue; }
      }
      await report('nav-' + nav);
    }
    const sectionIds = ['exercises','assessment','progression','goals','notes','nutrition'];
    const sectionNames = ['Exercises','Assessment','Progression','Goals','Notes','Nutrition'];
    const tileIcons = {};
    const rememberTiles = async (tiles) => {
      const actual = await tiles.evaluateAll(nodes => nodes.map(el => ({
        id: el.dataset.clientWorkspaceAction, icon: el.querySelector('svg')?.getAttribute('class')?.split(' ').find(c => c.startsWith('lucide-'))
      })));
      const ok = actual.map(x => x.id).join(',') === ['exercises','goals','assessment','notes','progression','nutrition'].join(',') && actual.every(x => x.icon);
      if (!ok) failures++;
      actual.forEach(x => { tileIcons[x.id] = x.icon; });
    };
    const checkWorkspace = async (activeId) => {
      const nav = p.getByRole('navigation', { name:'Client workspace sections' });
      await nav.waitFor({state:'visible'});
      // Inspect resting colors, not hover or an intermediate transition frame.
      await p.mouse.move(0,0);
      await p.waitForTimeout(250);
      const state = await nav.evaluate((el, args) => {
        const buttons = [...el.querySelectorAll('[data-client-section-tab]')];
        const rows = new Set(buttons.map(b => Math.round(b.getBoundingClientRect().top))).size;
        const bounds = el.getBoundingClientRect();
        const colors = buttons.every(b => {
          const current = b.dataset.clientSectionTab === args.activeId;
          const icon = b.querySelector('svg');
          const label = b.querySelector('div div');
          const r = b.getBoundingClientRect();
          return b.getAttribute('aria-current') === (current ? 'page' : null)
            && getComputedStyle(b).backgroundColor === (current ? 'rgb(255, 200, 9)' : 'rgb(17, 24, 39)')
            && !!icon && getComputedStyle(icon).color === (current ? 'rgb(17, 24, 39)' : 'rgb(255, 200, 9)')
            && icon.getAttribute('class')?.split(' ').find(c => c.startsWith('lucide-')) === args.tileIcons[b.dataset.clientSectionTab]
            && !!label && getComputedStyle(label).color === (current ? 'rgb(17, 24, 39)' : 'rgb(255, 255, 255)')
            && label.scrollWidth <= label.clientWidth + 1
            && r.height >= 44 && r.left >= bounds.left - 1 && r.right <= bounds.right + 1;
        });
        return { colors, rows, ids: buttons.map(b => b.dataset.clientSectionTab), panel: document.querySelector('[data-client-workspace-panel]')?.getAttribute('data-client-workspace-panel') };
      }, {activeId, tileIcons});
      const expectedRows = vp.width >= 1280 ? 1 : vp.width >= 640 ? 2 : 3;
      const ok = state.colors && state.rows === expectedRows && state.ids.join(',') === sectionIds.join(',') && state.panel === activeId;
      if (!ok) failures++;
      console.log(`${ok ? 'ok' : 'XX'} [${vn}] shared workspace navigation ${activeId}: ${JSON.stringify(state)}`);
    };
    // Desktop opens the workout workspace directly on roster click; verify the visible roster tiles before leaving.
    if (vp.width >= 768) {
      const tiles = p.locator('[data-client-workspace-action]:visible');
      await tiles.first().waitFor({state:'visible'});
      await tiles.evaluateAll(nodes=>Promise.all(nodes.map(el=>el.querySelector('img')?.decode())));
      const tileStyleOK = await tiles.evaluateAll(nodes => nodes.length === 6 && nodes.every(el => {
        const icon=el.querySelector('svg');
        const label=el.querySelector('div div');
        return getComputedStyle(el).backgroundColor === 'rgb(17, 24, 39)' && !!icon && getComputedStyle(icon).color === 'rgb(255, 200, 9)' && !!label && getComputedStyle(label).color === 'rgb(255, 255, 255)' && !!el.querySelector('img') && el.querySelector('img').complete && el.querySelector('img').naturalWidth>=672 && el.querySelector('img').naturalHeight>=288;
      }));
      if (!tileStyleOK) failures++;
      const gridOK=await tiles.evaluateAll(nodes=>{const a=nodes.map(n=>n.getBoundingClientRect());return a.length===6 && a.every(r=>Math.abs(r.width-a[0].width)<2&&Math.abs(r.height-a[0].height)<2) && (Math.abs(a[0].top-a[1].top)<2 ? a[0].left<a[1].left && a[2].top>a[0].top && Math.abs(a[2].top-a[3].top)<2 && a[4].top>a[2].top && Math.abs(a[4].top-a[5].top)<2 : a[0].width<261 && a[5].top>a[4].top);});
      if(!gridOK)failures++;
      console.log(`${gridOK?'ok':'XX'} [${vn}] six equal photo tiles in approved order`);
      console.log(`${tileStyleOK ? 'ok' : 'XX'} [${vn}] six charcoal client tiles, yellow icons, white labels`);
      await rememberTiles(tiles);
      await tiles.filter({hasText:'Assessment'}).click();
      await checkWorkspace('assessment');
      await p.getByRole('button',{name:'All clients',exact:true}).click();
    }
    // open first client
    const row = p.locator('section[aria-label="Client list"]').getByText('Alex Carter', { exact: true });
    if (!(await click(row))) { console.log(`?? [${vn}] no client row`); unvisited++; }
    await report('client');
    if (vp.width < 768) {
      const tiles = p.locator('[data-client-workspace-action]:visible');
      await tiles.first().waitFor({state:'visible'});
      await tiles.evaluateAll(nodes=>Promise.all(nodes.map(el=>el.querySelector('img')?.decode())));
      const tileStyleOK = await tiles.evaluateAll(nodes => nodes.length === 6 && nodes.every(el => {
        const icon=el.querySelector('svg');
        const label=el.querySelector('div div');
        return getComputedStyle(el).backgroundColor === 'rgb(17, 24, 39)' && !!icon && getComputedStyle(icon).color === 'rgb(255, 200, 9)' && !!label && getComputedStyle(label).color === 'rgb(255, 255, 255)' && !!el.querySelector('img') && el.querySelector('img').complete && el.querySelector('img').naturalWidth>=672 && el.querySelector('img').naturalHeight>=288;
      }));
      if (!tileStyleOK) failures++;
      const gridOK=await tiles.evaluateAll(nodes=>{const a=nodes.map(n=>n.getBoundingClientRect());return a.length===6 && a.every(r=>Math.abs(r.width-a[0].width)<2&&Math.abs(r.height-a[0].height)<2) && (Math.abs(a[0].top-a[1].top)<2 ? a[0].left<a[1].left && a[2].top>a[0].top && Math.abs(a[2].top-a[3].top)<2 && a[4].top>a[2].top && Math.abs(a[4].top-a[5].top)<2 : a[0].width<261 && a[5].top>a[4].top);});
      if(!gridOK)failures++;
      console.log(`${gridOK?'ok':'XX'} [${vn}] six equal photo tiles in approved order`);
      console.log(`${tileStyleOK ? 'ok' : 'XX'} [${vn}] six charcoal client tiles, yellow icons, white labels`);
      await rememberTiles(tiles);
      await tiles.filter({hasText:'Assessment'}).click();
      await checkWorkspace('assessment');
    }
    for (const [i, tab] of sectionNames.entries()) {
      const nav = p.getByRole('navigation', {name:'Client workspace sections'});
      if (!(await click(nav.getByRole('button', {name:tab,exact:true})))) { console.log(`?? [${vn}] no tab ${tab}`); unvisited++; continue; }
      await checkWorkspace(sectionIds[i]);
      await report('tab-' + tab);
      const subs = { Exercises: ['Program', 'Exercise library', 'History'], Assessment: ['Overview', 'New assessment', 'Reports'] }[tab] || [];
      for (const s of subs) {
        if (await click(p.getByRole('tab', { name: s })) || await click(p.getByRole('button', { name: new RegExp('^' + s + '$') }))) await report(`tab-${tab}-${s}`);
      }
      if (tab === 'Assessment') await click(p.getByRole('button', { name: /^Overview$/ }));
    }
    if (await click(p.getByRole('button', { name: /^Client$/ }))) {
      await report('clientapp-today');
      const clientNav = p.getByRole('navigation', {name:'Client navigation'});
      const assertClient = async (name, test) => {
        const pass = await test;
        if (!pass) failures++;
        console.log(`${pass ? 'ok' : 'XX'} [${vn}] client layout: ${name}`);
      };
      await assertClient('navigation changes from bottom to desktop sidebar',
        clientNav.evaluate(el=>getComputedStyle(el).position === (window.innerWidth < 768 ? 'fixed' : 'sticky')));
      await assertClient('premium navigation active gold',clientNav.evaluate(el=>getComputedStyle(el).backgroundImage.includes('gradient') && getComputedStyle(el.querySelector('[aria-current="page"]')).backgroundColor===(window.innerWidth<768?'rgb(255, 200, 9)':'rgb(41, 38, 30)')));
      if(vp.width>=768) await assertClient('sidebar sits left of content',clientNav.evaluate(el=>{const n=el.getBoundingClientRect(),m=document.querySelector('[data-client-workspace]').getBoundingClientRect();return n.left===0&&n.right<=m.left+1&&n.height>=window.innerHeight-1;}));
      const photoInputs=p.locator('input[type=file][accept^="image"]');
      await assertClient('single profile photo editor',photoInputs.count().then(n=>n===1));
      const todayLayout = p.locator('[data-client-today-layout]');
      await assertClient('Today uses two columns only at desktop widths',
        todayLayout.evaluate(el=>{
          const main = el.querySelector('[data-client-today-workout]').getBoundingClientRect();
          const side = el.querySelector('[data-client-today-support]').getBoundingClientRect();
          return window.innerWidth >= 1280 ? main.right < side.left + 1 && main.width > side.width && el.clientWidth > 850 : Math.abs(main.left-side.left)<2 && main.top < side.top;
        }));
      for (const t of ['Progress', 'Chat', 'Refer', 'Today']) {
        if (!(await click(clientNav.getByRole('button', { name:t, exact:true })))) { unvisited++; continue; }
        await report('clientapp-' + t);
        if (t === 'Progress' || t === 'Refer') {
          const layout = p.locator(t === 'Progress' ? '[data-client-progress-layout]' : '[data-client-refer-layout]');
          await assertClient(t+' has adaptive columns',layout.evaluate(el=>{
            const cols = getComputedStyle(el).gridTemplateColumns.split(' ').length;
            return cols === (window.innerWidth>=1280 ? 2 : 1) && (window.innerWidth<1280 || el.clientWidth>850);
          }));
        }
        if(t==='Chat') await assertClient('Chat is wider on desktop',
          p.locator('[data-client-chat-layout]').evaluate(el=>window.innerWidth<1280||el.clientWidth>800));
      }
      if (vp.width >= 768) {
        const preview=p.getByRole('button',{name:'Phone frame',exact:true});
        await preview.click();
        await assertClient('single profile photo editor in phone preview',photoInputs.count().then(n=>n===1));
        await assertClient('explicit phone preview stays narrow',todayLayout.evaluate(el=>el.clientWidth<450 && getComputedStyle(el).gridTemplateColumns.split(' ').length===1));
        await p.getByRole('button',{name:'Full width',exact:true}).click();
        await assertClient('single photo editor after restoring full width',photoInputs.count().then(n=>n===1));
        await report('clientapp-full-width');
      }
    } else { console.log(`?? [${vn}] no client switch`); unvisited++; }
    if (errs.length) { failures++; console.log(`!! [${vn}] page errors: ${[...new Set(errs)].slice(0, 3).join(' | ')}`); }
    await ctx.close();
  }
  await b.close();
  console.log(`Responsive check: ${failures} failures, ${unvisited} unvisited views`);
  process.exit(failures || unvisited ? 1 : 0);
})();
