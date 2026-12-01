/** Milestone 4: popup, PIN lock, domain pre-blocker and debug overlay. */
export async function runPopupChecks(context, base, check, extId, screenshotDir) {
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 340, height: 900 });
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForFunction(() => document.querySelector('[data-mode="strict"]')?.getAttribute('aria-checked') === 'true', null, { timeout: 5000 });
  check('popup renders current settings', true);
  if (screenshotDir) await popup.screenshot({ path: `${screenshotDir}/popup.png`, fullPage: true });

  const msg = (m) => popup.evaluate((x) => chrome.runtime.sendMessage(x), m);
  check('PIN can be set', (await msg({ t: 'setPin', pin: '2468' })).ok);
  check('loosening without PIN is refused', (await msg({ t: 'updateSettings', patch: { mode: 'smooth' } })).error === 'pin_required');
  check('loosening with a wrong PIN is refused', (await msg({ t: 'updateSettings', patch: { mode: 'smooth' }, pin: '1111' })).error === 'pin_required');
  check('tightening needs no PIN', (await msg({ t: 'updateSettings', patch: { mode: 'vault' } })).ok);
  check('loosening with the right PIN works', (await msg({ t: 'updateSettings', patch: { mode: 'strict' }, pin: '2468' })).ok);
  check('peek is disallowed while locked', (await msg({ t: 'peekAllowed' })).data === false);
  const stored = await popup.evaluate(() => chrome.storage.local.get('pin'));
  check('PIN stored only as salted hash', !!stored.pin?.salt && !JSON.stringify(stored).includes('2468'));
  check('PIN can be removed with the PIN', (await msg({ t: 'clearPin', pin: '2468' })).ok);

  // Domain pre-blocker: the redirect happens before any request leaves the browser.
  const blocked = await context.newPage();
  await blocked.goto('https://www.pornhub.com/').catch(() => undefined);
  await blocked.waitForLoadState('domcontentloaded').catch(() => undefined);
  check('known adult domain redirected to the blocked page', blocked.url().startsWith(`chrome-extension://${extId}/blocked.html`), blocked.url());
  await blocked.close();

  // Debug overlay
  await msg({ t: 'updateSettings', patch: { debugOverlay: true } });
  const page = await context.newPage();
  await page.goto(`${base}/images.html`);
  const overlay = await page
    .waitForFunction(() => [...document.querySelectorAll('div[data-aegis="safe"]')].some((d) => d.style.position === 'fixed'), null, { timeout: 5000 })
    .then(() => true, () => false);
  check('debug overlay appears when enabled', overlay);
  if (screenshotDir) {
    await page.waitForTimeout(2500);
    await page.screenshot({ path: `${screenshotDir}/debug-overlay.png` });
  }
  await msg({ t: 'updateSettings', patch: { debugOverlay: false } });
  await page.close();
  await popup.close();
}
