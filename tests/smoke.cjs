// Run with Node and playwright-core. No HTTP server or remote requests.
const { chromium } = require('playwright-core');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const assert = require('node:assert/strict');

async function run(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(path.resolve(__dirname, '../index.html')).href);
  await page.evaluate(() => document.fonts.ready);
  const el = selector => page.locator(selector);
  const click = selector => el(selector).click({ timeout: 3500 });
  const close = async () => {
    assert(await el('#drawer').isVisible());
    assert(await el('#content .sourceLink').count() > 0);
    await page.keyboard.press('Escape');
    await el('#drawer').waitFor({ state: 'hidden' });
  };

  const components = await el('#map [data-id]').evaluateAll(nodes => nodes.map(n => n.dataset.id));
  assert.equal(components.length, 19);
  for (const id of components) {
    await el('[data-id="' + id + '"]').focus();
    await page.keyboard.press('Enter');
    assert(await el('#drawerTitle').innerText());
    await close();
  }
  await click('[data-id="app"]');
  await click('#drawer [data-related="vpn"]');
  assert.equal(await el('#drawerTitle').innerText(), 'VPN service');
  await close();

  await click('.top [data-sources]');
  const urls = await el('#content .sourceLink').evaluateAll(as => as.map(a => a.href));
  assert(urls.length > 90);
  for (const url of urls) {
    assert.match(url, /^https:\/\/github\.com\/golemfactory\/[a-z-]+\/blob\/[0-9a-f]{40}\/.+#L\d+-L\d+$/);
  }
  await close();

  let total = 0;
  for (const route of ['direct', 'relay']) {
    await click('.intro [data-route="' + route + '"]');
    assert((await el('#map').textContent()).includes(route === 'direct' ? 'Direct UDP' : 'Relayed UDP'));
    assert.match(await el('#tcpPath').innerText(), route === 'direct' ? /Direct peer UDP/ : /Two UDP hops via relay/);
    for (const flow of ['session', 'activity', 'vpn', 'return']) {
      await click('[data-flow="' + flow + '"]');
      const count = await el('[data-step]').count();
      assert(count > 5);
      for (let i = 0; i < count; i++) {
        assert.equal(await el('[aria-current="step"]').getAttribute('data-step'), String(i));
        assert(await el('#map .active').count() > 0);
        assert.equal(await el('animateMotion').count(), 0);
        assert(await el('.guideText p').innerText());
        if (flow === 'return' || (flow === 'vpn' && i > 0)) {
          assert.match(await el('[data-id="rc"]').textContent(), /bypasses relay smoltcp/);
          assert.match(await el('[data-id="pc"]').textContent(), /bypasses relay smoltcp/);
        }
        await click('.guideText [data-refs]');
        await close();
        await click('#next');
        total++;
      }
      assert(await el('#foot').isVisible());
    }
  }

  for (const wire of ['vpn', 'rpc', 'transfer']) {
    await click('[data-wire="' + wire + '"]');
    const endpoints = wire === 'vpn' ? ['app', 'ry', 'vpn', 'guest'] : ['app', 'ry', 'rc', 'pc'];
    assert.deepEqual(await el('.tcpEnd').evaluateAll(nodes => nodes.map(n => n.dataset.related)), endpoints);
    const stacks = await el('.tcpEnd').allTextContents();
    assert(stacks[0].includes('Host kernel TCP') && stacks[1].includes('Host kernel TCP'));
    if (wire === 'vpn') {
      assert.match(stacks[2], /ya-smoltcp/);
      assert.match(stacks[3], /Guest kernel TCP/);
    } else {
      assert(stacks.slice(2).every(t => t.includes('smoltcp · userspace')));
      assert.match(await el('#tcpPath').innerText(), wire === 'rpc' ? /TCP port 1/ : /TCP port 2/);
    }
    assert.equal(await el('[data-layer][aria-pressed=true]').getAttribute('data-layer'), wire === 'vpn' ? '5' : '3');
    for (const id of endpoints) {
      await click('#tcpPath [data-related="' + id + '"]');
      assert.match(await el('#content').innerText(), /kernel TCP|smoltcp/i);
      await close();
    }
    await click('#tcpPath [data-refs]');
    await close();
    for (let i = 0; i < 6; i++) {
      await click('[data-layer="' + i + '"]');
      assert(await el('.layerInfo p').innerText());
      await click('.layerInfo [data-refs]');
      await close();
    }
  }
  for (let i = 0; i < 6; i++) {
    await click('[data-lib="' + i + '"]');
    await click('#libInfo [data-refs]');
    await close();
  }

  await click('#expand');
  await click('.extraRoutes [data-route="direct"]');
  await click('[data-flow="vpn"]');
  await page.keyboard.press('ArrowRight');
  assert.equal(await el('[aria-current="step"]').getAttribute('data-step'), '1');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await el('[aria-current="step"]').getAttribute('data-step'), '0');
  await click('#play');
  await page.waitForSelector('[data-step="1"][aria-current="step"]', { timeout: 9000 });
  await click('#play');
  assert.equal(await el('#play').getAttribute('aria-label'), 'Play trace');
  await page.keyboard.press('Escape');
  assert.equal(await el('.focused').count(), 0);
  await page.keyboard.press('Escape');

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await click('[data-flow="vpn"]');
  assert(await el('animateMotion').count() > 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await click('[data-flow="map"]');
  for (const width of [1600, 1280, 1024, 910, 768, 728, 600, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const problems = await page.evaluate(() => {
      const bad = [];
      if (document.documentElement.scrollWidth > innerWidth) bad.push('page overflow');
      for (const id of ['app','vpn','rc','pc','provider','guest']) {
        const node = document.querySelector('[data-id="' + id + '"]');
        const meta = node.querySelector('.meta');
        if (!/smoltcp|kernel TCP/.test(meta.textContent)) bad.push(id + ' missing stack');
        if (meta.getBoundingClientRect().right > node.querySelector('.box').getBoundingClientRect().right)
          bad.push(id + ' stack label overflow');
      }
      const map = document.querySelector('#map').getBoundingClientRect();
      document.querySelectorAll('#map text').forEach(t => {
        const r = t.getBoundingClientRect();
        if (r.left < map.left || r.right > map.right || r.top < map.top || r.bottom > map.bottom)
          bad.push(t.textContent + ' outside SVG');
      });
      return bad;
    });
    assert.deepEqual(problems, [], 'Layout at ' + width + 'px: ' + problems.join(', '));
    for (const wire of ['rpc', 'transfer', 'vpn']) {
      await el('[data-wire="' + wire + '"]').evaluate(button => button.click());
      assert(await el('#tcpPath').evaluate(root => root.scrollWidth <= root.clientWidth &&
        [...root.querySelectorAll('button')].every(b => b.scrollWidth <= b.clientWidth)), wire + ' endpoints at ' + width);
    }
    if (width === 390 || width === 728) {
      await click('[data-flow="return"]');
      await page.waitForTimeout(80);
      const bounds = await el('#guide').boundingBox();
      assert(bounds.y >= 0 && bounds.y + bounds.height <= 845);
      await click('#next');
      await click('[data-flow="map"]');
    }
  }
  assert.deepEqual(errors, []);
  console.log(components.length + ' components, ' + urls.length + ' links, ' + total + ' trace steps, 3 TCP paths, 18 layer states, 6 crates, 9 viewport sizes. Offline checks passed.');
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  try { await run(browser); } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
