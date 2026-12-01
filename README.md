# Mantle Shield

Local-first content shield for desktop Chrome and Edge (Manifest V3). It mutes profanity and blasphemy in web video, blacks out explicit images and video scenes before they are painted, turns explicit songs into radio edits, and (opt-in) mutes and covers commercials. All inspection runs on the device: no browsing URLs, images or audio leave the browser.

This is the Phase 1 MVP from [`SPEC.md`](SPEC.md) (Milestones 1–4), plus Module J from [`SPEC_MUSIC.md`](SPEC_MUSIC.md) and Module K from [`SPEC_ADS.md`](SPEC_ADS.md). [`SPEC_PART2.md`](SPEC_PART2.md) is not built yet, but the interfaces it needs (`MuteInterval`, `TimelineEvent`, pluggable model config) are in place.

**What does go over the network, and only when enabled:** the song's artist, title and length to [LRCLIB](https://lrclib.net) for synced lyrics (on by default, popup toggle), and, if you turn on the SponsorBlock option, a 4-character SHA-256 prefix of the YouTube video ID. Nothing else.

## Quick start

```bash
npm install
npm run model:download   # real NSFW classifier from Hugging Face (see "Models")
npm run build            # -> dist/
```

Then open `chrome://extensions` (or `edge://extensions`), turn on Developer mode, choose **Load unpacked** and pick `dist/`.

No model yet? `pip install onnx && npm run model:test` writes a tiny synthetic colour classifier (green = safe, red = explicit) so you can see the pipeline work. Without any model the extension is fail-closed: every image stays black and the popup says why.

## How it works

```
page MAIN world        content-main.js   fetch/XHR caption sniffer, shadow-DOM CSS shim
page ISOLATED world    content.js        blackout CSS at document_start, image/video/audio shields
service worker         background.js     routing, PIN, stats, declarativeNetRequest, tab capture
offscreen document     offscreen.html    the ONLY place a model runs (ONNX Runtime Web, WebGPU → WASM)
```

| Spec module | Where |
|---|---|
| A. Network pre-blocker | `rules/blocked-domains.txt` → compiled to a static DNR ruleset at build time |
| B. Image shield | `src/content/blackout.css`, `src/content/image-shield.ts`, `src/offscreen/*` |
| C. Video frame shield | `src/content/video-shield.ts`, `src/content/luma.ts`, DRM hook in `src/content/timeline.ts` |
| D. Audio shield | `src/content/sniffer.ts`, `src/audio/*`, `src/content/audio-shield.ts`, `src/content/mute-controller.ts` |
| E. Popup & PIN | `src/popup/*`, `src/shared/pin.ts`, PIN checks in `src/background/index.ts` |
| J. Music radio-edit | `src/music/*`, `src/content/music-shield.ts`, beat-keep graph in `src/content/mute-controller.ts`, `src/background/lyrics.ts` |
| K. Commercial Shield | `src/ads/*`, `src/content/commercial-shield.ts`, `src/content/overlay.ts`, `src/background/sponsorblock.ts` |

Key behaviours:

- **Zero flash.** Every `img`, `picture`, CSS background and `video` is under `filter: brightness(0)` from the first paint and is revealed only after a verdict. Scanning starts synchronously at `document_start`.
- **One model for the whole browser.** The background keeps a single offscreen document alive; tabs talk to it through the service worker over long-lived ports. Images are fetched by the extension (host permission), so page CORS never taints anything.
- **Viewport first.** IntersectionObserver with a 300 px margin; at most 16 jobs queued and 2 in flight; jobs are cancelled when you scroll past.
- **Captions → mute windows.** Word-timed captions (YouTube json3, YouTube VTT/srv3 word stamps) mute `[word − 90 ms, word + 90 ms]`. Cue-timed captions mute an estimated ±450 ms window (Smooth/Strict) or the whole cue ±50 ms (Vault). A `requestAnimationFrame` loop binary-searches the current time and ducks audio with a 15 ms Web Audio ramp, falling back to `video.muted` for cross-origin or DRM media without ever unmuting a video the user muted.
- **Video.** A 16×16 luma diff every 250 ms gates model scans (scene cut, or 1 s heartbeat). Flagged scenes get a black overlay plus mute and stay covered until two safe frames at least 1.5 s apart.

### Music radio-edit (Module J)

- **When.** Auto on `music.youtube.com`, `open.spotify.com` and YouTube videos whose category is Music (or `- Topic` channels, or Media Session with an album). The popup can force it on for all media or turn it off.
- **Lyrics waterfall.** Platform timed lyrics (Spotify `color-lyrics`, YouTube Music `timedLyricsData`) win. Otherwise LRCLIB synced lyrics, looked up from the service worker with a cleaned-up artist/title (`src/music/title.ts`) and cached for 7 days. LRCLIB lines are shifted onto the video by intro-offset alignment against YouTube captions (median of the first 5 long words, at least 3 within ±600 ms); with no captions to anchor on, they're used only if the duration matches within ±4 s. Captions are the last resort. Vault takes the union of every source.
- **Beat-keep.** The spec's Web Audio graph: dry path crossfades (18 ms in, 25 ms out, linear) to a wet path of sub-220 Hz bass plus L−R side signal, which cancels centre vocals. Vault always uses a clean drop-out. Spotify (Widevine) and cross-origin media use the `muted` fallback.
- **Vault + unindexed tracks.** No lyrics and no captions: muted after 4 s. The popup pill shows synced / captions-only / unindexed.

### Commercial Shield (Module K, opt-in, off by default)

Ads are never blocked: they play underneath while the player is muted and covered, so sites don't detect an ad blocker. Detection layers:

1. **Player state:** per-site adapters in `src/ads/platforms.ts` (YouTube, YouTube TV, Hulu, Peacock, Paramount+, Prime Video, Twitch, Tubi), watched with a coalesced MutationObserver.
2. **SCTE-35:** the MAIN-world sniffer also reads `.m3u8`/`.mpd` manifests (never segments). HLS `CUE-OUT`/`CUE-IN`, `SPLICEPOINT-SCTE35` and `DATERANGE` markers, and DASH `scte35` EventStreams or ad Periods, are mapped onto the media timeline.
3. **Live captions:** an 8 s rolling ad score from call-to-action and "we'll be right back" phrases; game-return phrases reset it. Live streams only.
4. **Scorebug Lock:** hover the video and click **Lock Scoreboard** (live streams also try auto-detect for 12 s). A 64×24 colour-and-edge fingerprint of the bar is compared at 2 Hz: below 0.45 for 3 s means commercial, above 0.65 for 1 s means the game is back.

Styles: game-day panel (timer, **Show Video (Keep Muted)**, **End Shield Now**), blackout, or mute only. **Alt+Shift+A** engages or ends it; a manual engage still lifts on its own when any layer sees the game return. The commercial mute is one more reason in the shared mute controller, so it never lifts a profanity or safety mute, and the safety blackout overlay always sits on top of the commercial one.

## Models

`npm run model:download` downloads ONNX weights and writes `public/models/vision.json` (labels, input size, normalisation) from the repo's own config files, then runs a smoke-test inference. Weights are git-ignored.

```bash
npm run model:download                          # AdamCodd/vit-base-nsfw-detector (default)
npm run model:download -- --preset falconsai    # Falconsai/nsfw_image_detection
npm run model:download -- --repo owner/name [--file onnx/model_quantized.onnx]
```

Labels are mapped onto the four canonical classes (`safe`, `explicit_nudity`, `suggestive`, `gore`); unknown labels are treated as explicit (fail-closed). The starter models are ViT-Base (≈90 MB INT8): accurate, but heavier than the spec's 250 MB budget wants. Swapping in a fine-tuned MobileNetV4/FastViT 4-class model (SPEC_PART2 §9.2) is a file drop: new `vision.onnx` + `vision.json`, no code changes.

## Testing

```bash
npm test              # unit tests (decision logic, queue, LRU, matcher, parsers, resolver, timeline, music, ads)
npm run bench         # dictionary matcher benchmark (2-hour transcript; spec budget < 10 ms)
npm run model:test    # synthetic model, needed by the browser tests
npm run test:e2e      # builds and drives the real extension in Chromium
npm run bench:e2e     # image-feed benchmark: time-to-clear, inference p50/p95, heap
```

The e2e suite checks reveal/block for `img`, `picture`, CSS backgrounds and late-inserted images, a per-frame zero-flash probe, a pixel check on a strict-CSP page, one offscreen document across tabs, caption muting via `<track>`, sniffed `fetch()` and the cross-origin `muted` fallback, on-screen redaction, video scene blackout and hysteresis, PIN rules, the domain pre-blocker and the debug overlay. It also covers the SPEC_MUSIC and SPEC_ADS verification lists where they can run offline: beat-keep separation and zero-click crossfades rendered through the real graph, SCTE-35 cue-out/cue-in timing, YouTube `.ad-showing` latency, the scorebug replay test, and fullscreen transitions during a break. Run `node e2e/dsp-checks.mjs` for the DSP checks alone.

Real-device budgets (Surface Laptop 5, Iris Xe) still need measuring on that hardware: open the debug overlay from the popup's Developer section and Chrome's Task Manager (Shift+Esc).

## Known limits (Phase 1)

- YouTube only downloads captions when CC is on. The extension tries to fetch the json3 track itself; if YouTube refuses (proof-of-origin token), turn CC on for muting to work. Netflix and other players likewise need a subtitle track selected.
- DRM video frames can't be read. Smooth/Strict leave DRM video visible (the timeline hook is ready for the Part 2 index); Vault keeps it covered.
- Cross-origin video without CORS can't be read either: Strict/Vault keep it covered, Smooth inspects screenshots of the active tab.
- CSS backgrounds set by stylesheets that arrive after the element can paint briefly before they are caught. `<img>`, `<picture>` and inline styles are covered from the first paint.
- Closed shadow roots and canvas-drawn images are not inspected. Animated GIFs are judged on their first frame.
- Blocked images are plain black. A shield icon via CSS `content:` was dropped because strict-CSP sites block it and Chrome then paints the original image.
- Module J was tested against fixtures, not live Spotify, YouTube Music or LRCLIB (the build container can't reach them). Their endpoints and DOM change often; parsers and selectors live in `src/music/lyrics-parsers.ts` and `src/content/audio-shield.ts`.
- Spotify always uses the `muted` drop-out (no beat-keep) until Phase 2 adds `tabCapture`. Spotify may only fetch its synced lyrics once the lyrics view has been opened; until then LRCLIB is the source.
- Commercial Shield's site adapters are from the spec and public selectors; they haven't been run against live Hulu, Peacock, Paramount+, Prime or Twitch ad breaks. SCTE-35 timing assumes the player puts the first loaded segment at t=0 (hls.js, shaka, dash.js do). Scorebug Lock needs readable pixels, so it doesn't work on DRM or cross-origin video yet.
