/**
 * Audio and video shield checks. clip.webm: green 0-5 s, red 5-7 s, green 7-11 s,
 * with a 440 Hz tone. Captions put "Oh shit, here we go" at 2.0-3.0 s.
 */

/** Play from 0 and sample (currentTime, muted, video attr) every animation frame. */
async function sample(page, untilS) {
  return page.evaluate(async (until) => {
    const v = document.getElementById('v');
    v.currentTime = 0;
    await v.play();
    const out = [];
    await new Promise((resolve) => {
      const step = () => {
        out.push({ t: v.currentTime, muted: v.muted || v.hasAttribute('data-aegis-ducked'), path: v.getAttribute('data-aegis-ducked'), state: v.getAttribute('data-aegis-video'), overlay: !!document.querySelector('.aegis-video-overlay[data-visible="1"]') });
        if (v.currentTime >= until || v.ended) resolve();
        else requestAnimationFrame(step);
      };
      step();
    });
    v.pause();
    return out;
  }, untilS);
}

export async function setSettings(context, patch) {
  const sw = context.serviceWorkers()[0];
  const page = await context.newPage();
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  const res = await page.evaluate((p) => chrome.runtime.sendMessage({ t: 'updateSettings', patch: p }), patch);
  await page.close();
  return res;
}

function window_(samples, from, to) {
  return samples.filter((s) => s.t >= from && s.t <= to);
}

export async function runMediaChecks(context, base, check) {
  for (const [name, path] of [
    ['<track> captions', 'media-track.html'],
    ['sniffed fetch() captions', 'media-fetch.html'],
    ['cross-origin media (muted fallback)', 'media-track.html?xo=1'],
  ]) {
    if (path.includes('xo')) {
      // Strict mode can't inspect cross-origin frames, so it must keep the video covered.
      const strictPage = await context.newPage();
      await strictPage.goto(`${base}/${path}`);
      const covered = await strictPage
        .waitForFunction(() => document.getElementById('v').getAttribute('data-aegis-video') === 'blocked', null, { timeout: 10_000 })
        .then(() => true, () => false);
      check('strict: uninspectable cross-origin video stays covered', covered);
      await strictPage.close();
      await setSettings(context, { mode: 'smooth' });
    }
    const page = await context.newPage();
    await page.goto(`${base}/${path}`);
    await page.waitForFunction(() => document.getElementById('v').readyState >= 3, null, { timeout: 10_000 });
    // Give the shield a moment to ingest captions (text tracks are scanned every 1.5 s).
    await page.waitForTimeout(2000);
    const samples = await sample(page, 4.6);
    const during = window_(samples, 2.05, 2.75);
    const before = window_(samples, 0.1, 1.9);
    const after = window_(samples, 3.1, 4.5);
    check(
      `${name}: muted during the profane cue`,
      during.length > 5 && during.every((s) => s.muted),
      `${during.filter((s) => s.muted).length}/${during.length} frames muted via ${during.find((s) => s.path)?.path ?? 'none'}`,
    );
    check(
      `${name}: audible before and after`,
      before.length > 5 && after.length > 5 && [...before, ...after].every((s) => !s.muted),
      `${[...before, ...after].filter((s) => s.muted).length} stray muted frames; video states: ${[...new Set(samples.map((s) => `${s.state}/${s.path}`))].join(' ')}`,
    );
    if (name.startsWith('cross-origin')) {
      check('cross-origin media used video.muted, not Web Audio', samples.some((x) => x.path === 'muted') && !samples.some((x) => x.path === 'gain'));
    }
    if (path === 'media-track.html') {
      const cueText = await page.evaluate(() => document.getElementById('v').textTracks[0].cues[1].text);
      check('<track> cue text redacted on screen', cueText.includes('••••') && !/shit/i.test(cueText), cueText);
    }
    await page.close();
    if (path.includes('xo')) await setSettings(context, { mode: 'strict' });
  }

  // ---- Milestone 3: video frame shield ----
  const page = await context.newPage();
  await page.goto(`${base}/media-track.html`);
  await page.waitForFunction(() => document.getElementById('v').readyState >= 3, null, { timeout: 10_000 });
  await page.evaluate(() => (document.getElementById('v').currentTime = 0));
  await page.waitForFunction(() => document.getElementById('v').getAttribute('data-aegis-video') === 'clear', null, { timeout: 10_000 }).catch(() => undefined);
  check('green video revealed', (await page.evaluate(() => document.getElementById('v').getAttribute('data-aegis-video'))) === 'clear');
  const vs = await page.evaluate(async () => {
    const v = document.getElementById('v');
    v.currentTime = 3.5;
    await v.play();
    const out = [];
    await new Promise((resolve) => {
      const step = () => {
        const ov = document.querySelector('.aegis-video-overlay');
        out.push({ t: v.currentTime, muted: v.muted || v.hasAttribute('data-aegis-ducked'), path: v.getAttribute('data-aegis-ducked'), state: v.getAttribute('data-aegis-video'), overlay: !!ov && ov.style.display !== 'none' });
        if (v.currentTime >= 10.5 || v.ended) resolve();
        else requestAnimationFrame(step);
      };
      step();
    });
    v.pause();
    return out;
  });
  const red = window_(vs, 5.6, 6.9);
  const firstBlocked = vs.find((s) => s.state === 'blocked');
  check(
    'red scene blacked out and muted',
    red.length > 5 && red.filter((s) => s.state === 'blocked' && s.overlay && s.muted).length / red.length > 0.9,
    `blocked from t=${firstBlocked?.t.toFixed(2)}s; ${red.filter((s) => s.state === 'blocked').length}/${red.length} red frames covered`,
  );
  const cleared = vs.find((s) => s.t > 7 && s.state === 'clear');
  check(
    'hysteresis: stays black ≥1.5 s, then clears after the scene is safe again',
    !!cleared && cleared.t >= 7 + 0.4 && cleared.t < 10.5 && vs.filter((s) => s.t > cleared.t && s.state !== 'clear').length === 0,
    `cleared at t=${cleared?.t.toFixed(2)}s`,
  );
  check('unmuted once the video clears', !!cleared && vs.filter((s) => s.t > cleared.t + 0.2).every((s) => !s.muted));
  await page.close();

  // ---- Module J: radio-edit duck style ----
  for (const [mode, want] of [['smooth', 'beat-keep'], ['vault', 'drop-out']]) {
    await setSettings(context, { mode, musicMode: 'always' });
    const mp = await context.newPage();
    await mp.goto(`${base}/media-track.html`);
    await mp.waitForFunction(() => document.getElementById('v').readyState >= 3, null, { timeout: 10_000 });
    await mp.waitForTimeout(2000);
    const styles = await mp.evaluate(async () => {
      const v = document.getElementById('v');
      v.currentTime = 1.8;
      await v.play();
      const seen = new Set();
      await new Promise((resolve) => {
        const step = () => {
          const s = v.getAttribute('data-aegis-duck-style');
          if (s) seen.add(s);
          if (v.currentTime >= 3.0) resolve();
          else requestAnimationFrame(step);
        };
        step();
      });
      v.pause();
      return [...seen];
    });
    check(`music mode (${mode}): profane lyric ducked with ${want}`, styles.length === 1 && styles[0] === want, styles.join(',') || 'not ducked');
    await mp.close();
  }
  await setSettings(context, { mode: 'strict', musicMode: 'auto' });
}

/** Spotify path: detached player, color-lyrics sniffing, tab-level mute. Served as open.spotify.com. */
export async function runSpotifyChecks(context, fixtures, check) {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  await context.route('https://open.spotify.com/**', (route) => {
    const u = new URL(route.request().url());
    const file = u.pathname.startsWith('/track/') ? 'spotify.html' : u.pathname.slice(1);
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.webm') ? 'video/webm' : 'application/json';
    let body;
    try {
      body = readFileSync(join(fixtures, file));
    } catch {
      return route.fulfill({ status: 404, body: '' });
    }
    route.fulfill({ status: 200, contentType: type, body });
  });
  const page = await context.newPage();
  await page.goto('https://open.spotify.com/track/abc123');
  await page.waitForFunction(() => window.__lyrics && window.__player.readyState >= 3, null, { timeout: 10_000 });
  await page.waitForTimeout(1500);
  const sw = context.serviceWorkers()[0];
  const samples = await page.evaluate(async () => {
    const v = window.__player;
    v.currentTime = 1.0;
    await v.play();
    const out = [];
    await new Promise((resolve) => {
      const step = () => {
        out.push({ t: v.currentTime, path: v.getAttribute('data-aegis-ducked'), parked: v.isConnected });
        if (v.currentTime >= 3.8) resolve();
        else requestAnimationFrame(step);
      };
      step();
    });
    v.pause();
    return out;
  });
  check('spotify: detached player is found', samples.every((s) => s.parked));
  const during = samples.filter((s) => s.t > 2.0 && s.t < 2.75); // "Oh my God" ≈ 1.9–2.83 s
  const outside = samples.filter((s) => s.t < 1.7 || s.t > 3.3);
  check('spotify: "oh my God" line muted via tab mute', during.length > 5 && during.every((s) => s.path === 'tab'), `${during.filter((s) => s.path === 'tab').length}/${during.length} frames`);
  check('spotify: audible outside the line', outside.length > 5 && outside.every((s) => !s.path));
  // The tab itself really got muted and unmuted by the extension.
  const tabMuted = await sw.evaluate(async () => (await chrome.tabs.query({ url: 'https://open.spotify.com/*' }))[0]?.mutedInfo);
  check('spotify: tab unmuted again afterwards', tabMuted && !tabMuted.muted, JSON.stringify(tabMuted));
  const redacted = await page.evaluate(() => document.querySelector('[data-testid="lyrics-line"]').textContent);
  check('spotify: lyrics panel scrubbed', redacted.includes('••••'), redacted);
  await page.close();
  await context.unroute('https://open.spotify.com/**');
}
