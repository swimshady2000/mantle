# Mantle Shield

Local-first content shield for desktop Chrome and Edge (Manifest V3). It mutes profanity and blasphemy in web video, and blacks out explicit images and video scenes before they are painted. All inspection runs on the device: no URLs, images or audio leave the browser.

This is the Phase 1 MVP from [`SPEC.md`](SPEC.md) (Milestones 1–4). [`SPEC_PART2.md`](SPEC_PART2.md) is not built yet, but the interfaces it needs (`MuteInterval`, `TimelineEvent`, pluggable model config) are in place.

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

Key behaviours:

- **Zero flash.** Every `img`, `picture`, CSS background and `video` is under `filter: brightness(0)` from the first paint and is revealed only after a verdict. Scanning starts synchronously at `document_start`.
- **One model for the whole browser.** The background keeps a single offscreen document alive; tabs talk to it through the service worker over long-lived ports. Images are fetched by the extension (host permission), so page CORS never taints anything.
- **Viewport first.** IntersectionObserver with a 300 px margin; at most 16 jobs queued and 2 in flight; jobs are cancelled when you scroll past.
- **Captions → mute windows.** Word-timed captions (YouTube json3, YouTube VTT/srv3 word stamps) mute `[word − 90 ms, word + 90 ms]`. Cue-timed captions mute an estimated ±450 ms window (Smooth/Strict) or the whole cue ±50 ms (Vault). A `requestAnimationFrame` loop binary-searches the current time and ducks audio with a 15 ms Web Audio ramp, falling back to `video.muted` for cross-origin or DRM media without ever unmuting a video the user muted.
- **Video.** A 16×16 luma diff every 250 ms gates model scans (scene cut, or 1 s heartbeat). Flagged scenes get a black overlay plus mute and stay covered until two safe frames at least 1.5 s apart.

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
npm test              # unit tests (decision logic, queue, LRU, matcher, parsers, resolver, timeline)
npm run bench         # dictionary matcher benchmark (2-hour transcript; spec budget < 10 ms)
npm run model:test    # synthetic model, needed by the browser tests
npm run test:e2e      # builds and drives the real extension in Chromium
npm run bench:e2e     # image-feed benchmark: time-to-clear, inference p50/p95, heap
```

The e2e suite checks reveal/block for `img`, `picture`, CSS backgrounds and late-inserted images, a per-frame zero-flash probe, a pixel check on a strict-CSP page, one offscreen document across tabs, caption muting via `<track>`, sniffed `fetch()` and the cross-origin `muted` fallback, on-screen redaction, video scene blackout and hysteresis, PIN rules, the domain pre-blocker and the debug overlay.

Real-device budgets (Surface Laptop 5, Iris Xe) still need measuring on that hardware: open the debug overlay from the popup's Developer section and Chrome's Task Manager (Shift+Esc).

## Known limits (Phase 1)

- YouTube only downloads captions when CC is on. The extension tries to fetch the json3 track itself; if YouTube refuses (proof-of-origin token), turn CC on for muting to work. Netflix and other players likewise need a subtitle track selected.
- DRM video frames can't be read. Smooth/Strict leave DRM video visible (the timeline hook is ready for the Part 2 index); Vault keeps it covered.
- Cross-origin video without CORS can't be read either: Strict/Vault keep it covered, Smooth inspects screenshots of the active tab.
- CSS backgrounds set by stylesheets that arrive after the element can paint briefly before they are caught. `<img>`, `<picture>` and inline styles are covered from the first paint.
- Closed shadow roots and canvas-drawn images are not inspected. Animated GIFs are judged on their first frame.
- Blocked images are plain black. A shield icon via CSS `content:` was dropped because strict-CSP sites block it and Chrome then paints the original image.
