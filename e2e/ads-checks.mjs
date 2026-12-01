/** SPEC_ADS §5 verification: SCTE-35 sync, platform DOM, scorebug replay test, fullscreen. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setSettings } from './media-checks.mjs';

/** Play from `from` and record shield state every animation frame until `until`. */
function record(page, from, until, rate = 1) {
  return page.evaluate(
    async ([from, until, rate]) => {
      const v = document.getElementById('v');
      v.currentTime = from;
      v.playbackRate = rate;
      await v.play();
      const out = [];
      await new Promise((resolve) => {
        const step = () => {
          const ov = document.querySelector('.aegis-ad-overlay');
          out.push({
            t: v.currentTime,
            on: v.hasAttribute('data-aegis-commercial'),
            covered: !!ov && ov.style.display !== 'none',
            ducked: v.hasAttribute('data-aegis-ducked'),
          });
          if (v.currentTime >= until || v.ended) resolve();
          else requestAnimationFrame(step);
        };
        step();
      });
      v.pause();
      return out;
    },
    [from, until, rate],
  );
}

const firstOn = (s, after = 0) => s.find((x) => x.t >= after && x.on)?.t;
const firstOff = (s, after) => s.find((x) => x.t >= after && !x.on)?.t;

export async function runAdsChecks(context, base, fixtures, check) {
  // Opt-in: nothing happens while it's off.
  let page = await context.newPage();
  await page.goto(`${base}/ads-scte.html`);
  await page.waitForFunction(() => window.__manifestLoaded && document.getElementById('v').readyState >= 3, null, { timeout: 10_000 });
  await page.waitForTimeout(300);
  let s = await record(page, 1.5, 4.5);
  check('commercial shield is off by default', !s.some((x) => x.on));
  await page.close();

  await setSettings(context, { commercialShield: true, commercialStyle: 'gameday' });

  // ---- Layer 2: SCTE-35 cue-out 2.0 s / cue-in 4.0 s ----
  page = await context.newPage();
  await page.goto(`${base}/ads-scte.html`);
  await page.waitForFunction(() => window.__manifestLoaded && document.getElementById('v').readyState >= 3, null, { timeout: 10_000 });
  await page.waitForTimeout(300);
  s = await record(page, 1.0, 4.8);
  const on = firstOn(s);
  const off = on != null ? firstOff(s, on) : undefined;
  check('SCTE-35: engages within 200 ms of CUE-OUT', on != null && on >= 1.95 && on <= 2.2, `engaged at t=${on?.toFixed(3)}s`);
  check('SCTE-35: lifts within 200 ms of CUE-IN', off != null && off >= 3.95 && off <= 4.2, `lifted at t=${off?.toFixed(3)}s`);
  const during = s.filter((x) => x.t > 2.25 && x.t < 3.9);
  check('SCTE-35: muted and covered for the whole break', during.length > 5 && during.every((x) => x.covered && x.ducked), `${during.filter((x) => x.covered && x.ducked).length}/${during.length} frames`);
  const panel = await page.evaluate(() => document.querySelector('.aegis-ad-title')?.textContent);
  check('game-day panel shows "Commercial Shield Active"', panel === 'Commercial Shield Active', panel ?? 'missing');

  // ---- Fullscreen transitions during a break ----
  await page.evaluate(async () => {
    const v = document.getElementById('v');
    v.currentTime = 2.3;
    await v.play();
  });
  await page.waitForFunction(() => document.getElementById('v').hasAttribute('data-aegis-commercial'), null, { timeout: 3000 });
  await page.evaluate(() => document.getElementById('v').pause());
  await page.click('#fs');
  await page.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(200);
  const fs = await page.evaluate(() => {
    const ov = document.querySelector('.aegis-ad-overlay');
    const r = ov.getBoundingClientRect();
    const vr = document.getElementById('v').getBoundingClientRect();
    // Player controls stay usable: the overlay itself never takes the mouse.
    return { inFs: ov.parentNode === document.fullscreenElement, fit: Math.abs(r.width - vr.width) < 2 && Math.abs(r.height - vr.height) < 2, pe: getComputedStyle(ov).pointerEvents };
  });
  check('fullscreen: overlay moves into the fullscreen element and stays anchored', fs.inFs && fs.fit, JSON.stringify(fs));
  check('fullscreen: overlay never traps the mouse', fs.pe === 'none');
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForTimeout(200);
  const back = await page.evaluate(() => document.querySelector('.aegis-ad-overlay').parentNode === document.documentElement);
  check('fullscreen exit: overlay returns to the page', back);

  // ---- "End Shield Now" lifts for the rest of the break ----
  await page.click('.aegis-ad-actions button[data-action="end"]');
  await page.waitForTimeout(250);
  const ended = await page.evaluate(() => !document.getElementById('v').hasAttribute('data-aegis-commercial'));
  check('"End Shield Now" lifts mute and cover', ended);
  await page.close();

  // ---- Layer 1: YouTube player state (served as www.youtube.com) ----
  await context.route('https://www.youtube.com/**', (route) => {
    const u = new URL(route.request().url());
    const file = u.pathname === '/watch' ? 'ads-youtube.html' : u.pathname.slice(1);
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.webm') ? 'video/webm' : 'application/octet-stream';
    try {
      route.fulfill({ status: 200, contentType: type, body: readFileSync(join(fixtures, file)) });
    } catch {
      route.fulfill({ status: 404, body: '' });
    }
  });
  page = await context.newPage();
  await page.goto('https://www.youtube.com/watch?v=adtest01');
  await page.waitForFunction(() => document.getElementById('v').readyState >= 3, null, { timeout: 10_000 });
  await page.evaluate(() => document.getElementById('v').play());
  await page.waitForTimeout(400);
  const lat = await page.evaluate(async () => {
    const v = document.getElementById('v');
    const p = document.getElementById('movie_player');
    const t0 = performance.now();
    p.classList.add('ad-showing');
    while (!v.hasAttribute('data-aegis-commercial') && performance.now() - t0 < 1000) await new Promise((r) => requestAnimationFrame(r));
    const engage = performance.now() - t0;
    const t1 = performance.now();
    p.classList.remove('ad-showing');
    while (v.hasAttribute('data-aegis-commercial') && performance.now() - t1 < 1000) await new Promise((r) => requestAnimationFrame(r));
    return { engage, lift: performance.now() - t1, playing: !v.paused };
  });
  check('YouTube .ad-showing: shield engages in < 100 ms', lat.engage < 100, `${lat.engage.toFixed(0)} ms`);
  check('YouTube ad ends: shield lifts in < 100 ms', lat.lift < 100, `${lat.lift.toFixed(0)} ms`);
  check('the ad keeps playing underneath (nothing blocked or paused)', lat.playing);
  await page.close();
  await context.unroute('https://www.youtube.com/**');

  // ---- Layer 4: Scorebug replay test ----
  page = await context.newPage();
  await page.goto(`${base}/ads-scorebug.html`);
  await page.waitForFunction(() => document.getElementById('v').readyState >= 3, null, { timeout: 10_000 });
  await page.evaluate(() => document.getElementById('v').play());
  await page.hover('#v');
  await page.waitForTimeout(300);
  await page.click('.aegis-ad-hud button');
  await page.waitForFunction(() => document.querySelector('.aegis-ad-hud')?.dataset.state === 'locked', null, { timeout: 8000 }).catch(() => undefined);
  const hudState = await page.evaluate(() => document.querySelector('.aegis-ad-hud')?.dataset.state);
  check('scorebug: one click locks the scoreboard', hudState === 'locked', hudState ?? 'no HUD');
  s = await record(page, 4.5, 23.5);
  const replay = s.filter((x) => x.t >= 6 && x.t < 8.5);
  check('scorebug: 2 s replay wipe does not trigger', replay.length > 5 && !replay.some((x) => x.on));
  const sOn = firstOn(s, 10);
  check('scorebug: commercial triggers ~3 s after the scoreboard disappears', sOn != null && sOn >= 14.4 && sOn <= 16.0, `engaged at t=${sOn?.toFixed(2)}s (break starts 12.0)`);
  const sOff = sOn != null ? firstOff(s, sOn) : undefined;
  check('scorebug: lifts right after the 1 s confirmation hold', sOff != null && sOff >= 20.9 && sOff <= 21.3, `lifted at t=${sOff?.toFixed(2)}s (game back at 20.0)`);
  await page.close();

  await setSettings(context, { commercialShield: false });
}
