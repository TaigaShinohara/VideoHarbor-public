// First run: nothing reads the page until the person agrees. Isolated Chrome, local page.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {launchTestExtension} from './chrome-runtime.mjs';
import {copyExtension} from './blocked-site.mjs';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const scratch = await mkdtemp(join(tmpdir(), 'videoharbor-consent-'));
const server = createServer((request, response) => {
  response.writeHead(200, {'content-type':'text/html; charset=utf-8'});
  response.end('<!doctype html><title>consent fixture</title><video src="/clip.webm" title="clip"></video>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let context;
try {
  const extension = await copyExtension(scratch, ['http://127.0.0.1/*']);
  const runtime = await launchTestExtension(chromium, join(scratch, 'profile'), extension, {consent:false, ignoreDefaultArgs:['--disable-extensions'], args:['--no-first-run']});
  context = runtime.context;
  const source = await context.newPage();
  await source.goto(origin);
  const tab = await runtime.worker.evaluate(async url => (await chrome.tabs.query({})).find(item => item.url?.startsWith(url)), origin);
  await runtime.worker.evaluate(() => globalThis.__armCounters());
  const open = async () => {
    const [page] = await Promise.all([context.waitForEvent('page'), runtime.worker.evaluate(value => globalThis.__openWorkspace(value), tab)]);
    await page.waitForLoadState();
    return page;
  };
  const scripts = () => runtime.worker.evaluate(() => globalThis.__scriptCalls);

  const declined = await open();
  await declined.locator('#consent').waitFor();
  for (const width of [1280, 320]) {
    await declined.setViewportSize({width, height:700});
    assert.ok(await declined.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no overflow at ${width}px`);
    if (process.env.CONSENT_SHOTS) await declined.screenshot({path:join(process.env.CONSENT_SHOTS, `consent-${width}.png`)});
  }
  assert.equal(await declined.evaluate(() => document.querySelector('.shell').inert), true);
  await declined.keyboard.press('Escape');
  assert.equal(await declined.locator('#consent').isVisible(), true, 'Escape does not agree or dismiss');
  assert.equal(await scripts(), 0, 'no page inspection before agreement');
  await Promise.all([declined.waitForEvent('close'), declined.locator('#consent-decline').click()]);

  const accepted = await open();
  await accepted.locator('#consent-accept').click();
  await accepted.locator('.direct-save').first().waitFor();
  assert.ok(await scripts() > 0);
  assert.equal(await accepted.locator('#consent').isVisible(), false);
  assert.deepEqual(await runtime.worker.evaluate(() => chrome.storage.local.get('dataConsent')), {dataConsent:1});

  await accepted.close();
  const again = await open();
  await again.locator('.direct-save').first().waitFor();
  assert.equal(await again.locator('#consent').isVisible(), false, 'agreed once');
  console.log('VideoHarbor consent browser check PASS');
} finally {
  if (context) await context.close();
  await new Promise(resolve => server.close(resolve));
  await rm(scratch, {recursive:true, force:true});
}
