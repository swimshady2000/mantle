# PROJECT SPECIFICATION: "AEGIS" — Local-First Real-Time Content Shield (Desktop Chrome/Edge Extension)

## 1. Mission & Non-Negotiable Engineering Constraints
Build a desktop-only Chrome/Edge (Manifest V3) browser extension that:
1. **Mutes profanity & blasphemy** in streaming/web audio & video with zero perceptible lag.
2. **Blacks out inappropriate images and video** (nudity, suggestive/immodest content, graphic gore) *before* they are visible to the user.
3. **Runs 100% locally on consumer laptops** (Target baseline: **Surface Laptop 5 — Intel 12th-Gen i5/i7, Intel Iris Xe integrated GPU, 8GB RAM**).

### Hard Guardrails
- **Zero-Flash (Fail-Closed):** Unsafe images must NEVER flash on screen before being hidden. Hide first, inspect fast, reveal only when cleared.
- **Strict Memory Ceiling:** Total extension RAM footprint across all open tabs MUST stay **< 250 MB**. Never instantiate an AI model inside a content script or per-tab worker. Use ONE global `chrome.offscreen` singleton document for all ML inference.
- **Privacy First:** Zero browsing URLs, images, or audio may ever leave the user's device.
- **Precision vs. Recall Bias:** Err on the side of safety (high recall). Missing explicit content is a critical bug; occasional false positives in Strict/Vault modes are acceptable.

---

## 2. Tech Stack & Architecture
- **Extension Format:** Chrome Manifest V3 (TypeScript, Vite + CRXJS or esbuild).
- **UI Framework:** Preact or vanilla TypeScript + Tailwind CSS (keep bundle tiny).
- **Local ML Runtime:** `onnxruntime-web` (WebGPU execution provider with automatic WASM SIMD fallback).
- **Vision Model (Pluggable ONNX):** Quantized INT8 lightweight image classifier (e.g., MobileNetV3/V4 or TinyViT fine-tuned ONNX outputting probabilities for: `safe`, `explicit_nudity`, `suggestive`, `gore`). Input: `224x224` RGB normalized Float32 tensor.
- **Storage:** `chrome.storage.local` for settings, dictionaries, and hashed PIN; in-memory LRU Cache in Offscreen Document for image verdict hashes.

### Process Topology (CRITICAL)
```text
[Webpage MAIN World] (tiny sniffer script, document_start)
   │  intercepts fetch/XHR caption files (YouTube/Netflix/Prime/VTT/TTML)
   ▼ (window.postMessage)
[Content Script - ISOLATED World] (document_start)
   │  - Injects fail-closed blackout CSS immediately
   │  - Observes DOM images & <video> elements (IntersectionObserver + MutationObserver)
   │  - Runs 60fps requestAnimationFrame mute loop against caption timeline
   │  - Runs ultra-cheap CPU scene-cut diff on non-DRM <video>
   ▼ (chrome.runtime.sendMessage / long-lived Port)
[Background Service Worker]
   │  - Manages declarativeNetRequest domain pre-blocking
   │  - Ensures Offscreen Document singleton is alive
   │  - Routes image URLs / raw frame buffers to Offscreen Document
   ▼
[Offscreen Document Singleton] (Persistent WebGPU/WASM Host)
   │  - Fetches cross-origin images cleanly (bypasses webpage CORS tainted canvas!)
   │  - Decodes via createImageBitmap -> OffscreenCanvas (224x224)
   │  - Runs batched ONNX WebGPU inference queue (max concurrency: 2)
   │  - LRU Cache (max 5,000 URL hashes) to skip re-scanning repeated assets
   │  - Strictly calls bitmap.close() and tensor.dispose() after every call
```

---

## 3. Module Specifications

### Module A: Network Pre-Blocker (`declarativeNetRequest`)
- Bundle a compiled `declarativeNetRequest` static ruleset blocking top known explicit adult/gore domains and NSFW URL patterns before a single byte downloads.
- Zero CPU cost, 100% accuracy on blocked domains.

### Module B: Visual Shield — Static Images & Thumbnails
1. **Pre-Paint Blackout (`document_start`):**
   - Inject CSS immediately at `document_start`:
     ```css
     img:not([data-aegis="safe"]),
     picture:not([data-aegis="safe"]),
     [data-aegis="pending"],
     [data-aegis="blocked"] {
       filter: brightness(0) !important;
       background-color: #000 !important;
       transition: filter 60ms ease-out;
     }
     ```
   - Also inspect elements with CSS `background-image: url(...)` (critical for modern SPAs, news sites, and social feeds).
2. **Viewport Prioritization:**
   - Use `IntersectionObserver` with `rootMargin: "300px"` so images are scanned *just before* scrolling into view—never waste GPU scanning 500 off-screen images at the bottom of a page.
3. **Smart Heuristics (Save Compute):**
   - Skip tiny UI icons (`renderedWidth < 40 && renderedHeight < 40`) unless they are part of an avatar/media grid.
   - Skip inline data-URI SVGs under 2KB unless flagged.
4. **CORS-Safe Fetching & Inference Pipeline:**
   - Content script sends `{ url, elementId, priority }` over a persistent `chrome.runtime.Port`.
   - Offscreen Document checks LRU cache first. If miss: fetches image using extension `host_permissions` (`<all_urls>`), converts via `createImageBitmap`, draws to a single reused `224x224` `OffscreenCanvas`, extracts RGB tensor, runs ONNX inference, immediately calls `bitmap.close()` and `tensor.dispose()`.
5. **Fail-Closed Decision Logic (Mode-Dependent):**
   - **Smooth Mode:** Reveal unless `explicit_nudity > 0.45` OR `gore > 0.50` OR (`suggestive > 0.75` if enabled).
   - **Strict Mode:** Reveal only if `safe > 0.85` AND `explicit_nudity < 0.15` AND `suggestive < 0.40`.
   - **Vault Mode (Zero-Miss):** Reveal ONLY if `safe > 0.95`. Any fetch error, timeout, or ambiguous score stays solid black.
6. **Blocked State UX:**
   - Blocked images receive `data-aegis="blocked"` (solid matte black overlay with subtle shield icon).
   - Optional "Hold to Peek" only if PIN-lock is disabled.

### Module C: Visual Shield — Real-Time Non-DRM Video (YouTube, X, Reddit, General Web)
*(Note: DRM streams like Netflix/Disney+ return blank frames on canvas capture; for Phase 1, support real-time frame scanning on non-DRM `<video>` and architect a clean JSON timestamp-overlay hook for DRM platforms.)*
1. **Zero-Waste Scene-Cut Detector (CPU):**
   - Attach to active playing `<video>` elements.
   - Every `250ms` (4 Hz), draw the video frame to a tiny **`16x16` offscreen canvas** and compute mean absolute luma difference against the previous frame (~0.05ms CPU cost).
   - **Trigger Vision AI ONLY IF:**
     - Luma diff exceeds scene-cut threshold (instant scan), OR
     - `1000ms` has elapsed since last scan (heartbeat scan).
2. **Blackout Execution:**
   - If the Offscreen Vision model flags a frame, immediately mount a solid black `<div>` overlay positioned identically over the `<video>` bounding rect (supporting fullscreen via `document.fullscreenElement`) AND mute the video.
   - Keep blacked out until **2 consecutive safe frames** (at least 1.5 seconds) are confirmed, preventing rapid strobe flickering.

### Module D: Audio Shield — Zero-Latency Profanity & Blasphemy Muting
1. **Caption Network Sniffer (`MAIN` world at `document_start`):**
   - Monkey-patch `window.fetch` and `XMLHttpRequest.prototype.open/send` without altering responses.
   - Detect & clone caption payloads for:
     - **YouTube:** `/api/timedtext` (parse `json3` format which provides exact per-word `tOffsetMs` timestamps! Fall back to XML/VTT).
     - **Netflix / Prime / Hulu / Generic HTML5:** `.vtt`, `.srt`, `.dfxp`, `.ttml`, `.xml` timed-text tracks, plus `video.textTracks` API listener.
   - Normalize all parsed tracks into a unified sorted array of mute intervals:
     `Array<{ startMs: number, endMs: number, category: 'profanity' | 'blasphemy' | 'custom', matchedText: string }>`.
2. **Handling Sentence-Level vs. Word-Level Timestamps (CRITICAL):**
   - **Word-level available (e.g., YouTube `json3`):** Mute `[wordStart - 90ms, wordEnd + 90ms]`.
   - **Sentence-level only (e.g., Netflix/VTT cues):**
     - In **Vault Mode:** Mute the entire cue `[cueStart - 50ms, cueEnd + 50ms]` (guarantees zero misses).
     - In **Smooth/Strict Mode:** Estimate word position via character-offset ratio within the cue duration, padded generously by `±450ms` (clamped to cue bounds). Merge overlapping mute windows.
3. **Granular Dictionary & Matching Engine:**
   - Preload modular JSON dictionaries (stored locally, editable):
     - `profanity_mild` (e.g., damn, hell, crap, ass — with word-boundary protection so "hello", "classic", "grass" NEVER match).
     - `profanity_hard` (F-bombs, S-words, slurs, including morphological variants like `-ing`, `-ed`, `-er`, `-s`, and censored subtitle variants like `f***`, `s**t`).
     - `blasphemy_christian` (multi-word phrases like "oh my god", "god damn", "jesus christ", "for god's sake", plus configurable strict single-word toggle for "god"/"jesus"/"lord").
     - `blasphemy_general` / `custom_user_words`.
   - Pre-compile active dictionaries into optimized regex / Aho-Corasick trie whenever settings change (matching a full 2-hour movie transcript must take **< 10ms**).
4. **High-Precision Mute Execution:**
   - Do NOT rely on `<video>` `timeupdate` (fires only ~4x/sec — too slow!).
   - Run a lightweight `requestAnimationFrame` loop while a `<video>` is playing (`!video.paused`).
   - Binary-search `video.currentTime * 1000` against the sorted mute intervals.
   - **Audio Ducking:** Prefer Web Audio API `GainNode` with a `15ms` exponential ramp to `0.0001` (prevents harsh speaker "clicks/pops"). If CORS/DRM blocks `createMediaElementSource`, gracefully fall back to setting `video.muted = true` (tracking user's own manual mute state so we never unmute a video the user intentionally muted!).
   - **Subtitle Scrubbing:** Simultaneously replace matched words inside visible on-screen caption DOM elements (e.g., `.ytp-caption-segment`, `.player-timedtext`) with `••••` so the user doesn't *read* the profanity either.

### Module E: Controls, Profiles & Tamper Protection
- **Extension Popup UI:**
  - Master Shield Toggle.
  - 3-Step Sensitivity Dial: **Smooth | Strict | Vault**.
  - Modular Checkboxes: Mild Profanity, Hard Profanity, Blasphemy (Phrase-only vs. Strict), Nudity, Suggestive/Modesty, Graphic Gore, Custom Words.
  - Live session stats counter ("14 words muted, 3 images shielded today" — reinforces value!).
  - **Parental / Accountability PIN Lock:** SHA-256 salted hash in `chrome.storage.local`. When locked, changing sensitivity down, toggling filters off, or peeking at blocked images requires the PIN.

---

## 4. Performance & Resource Budgets (Surface Laptop 5 Verification)
- **Idle CPU:** 0.0% when no media is loading or playing.
- **Image Inference Latency:** Target < 25ms/image on Intel Iris Xe WebGPU; queue depth capped at 16 visible images (cancel pending jobs if user scrolls past them!).
- **Memory Leak Prevention:**
  - Offscreen Document must explicitly call `.close()` on all `ImageBitmap` instances and `.dispose()` on all ONNX `Tensor` objects inside `try/finally` blocks.
  - Clear per-tab mute maps on tab navigation/close.
- **Graceful Degradation:** If WebGPU is unavailable or context is lost, silently fall back to ONNX WASM (2 threads max, SIMD enabled) and throttle video frame checks to 1 Hz to prevent fan spin-up.

---

## 5. Phased Build Instructions (Execute Sequentially)
Do NOT generate the entire project blindly in one shot. Build, verify, and test cleanly in these exact milestones:

1. **Milestone 1 — Skeleton & Fail-Closed Image Shield:**
   - Set up Manifest V3 + TypeScript + Vite build, Background SW, Content Script (`document_start`), and Offscreen Document singleton with `onnxruntime-web`.
   - Implement CORS-safe image fetching, LRU cache, blackout CSS, `IntersectionObserver`, and wire up a real quantized ONNX vision classifier (provide a clean model-loader abstraction + download script for an open-source ONNX NSFW/classifier model for immediate testing).
2. **Milestone 2 — Zero-Latency Audio & Subtitle Shield:**
   - Build the `MAIN` world fetch/XHR sniffer for YouTube (`json3` + VTT) and generic HTML5/Netflix VTT/TTML tracks.
   - Implement the compiled Profanity + Blasphemy dictionary matcher, sentence-vs-word timestamp resolver, `requestAnimationFrame` muter (GainNode + fallback), and on-screen caption text redaction.
3. **Milestone 3 — Non-DRM Video Frame Shield & Scene-Cut Detector:**
   - Implement the `16x16` CPU luma scene-cut detector, frame handoff to Offscreen Document, and fullscreen-safe black `<div>` overlay with hysteresis (2 consecutive safe frames to un-blackout).
4. **Milestone 4 — Popup UI, PIN Lock, `declarativeNetRequest` & Benchmark Harness:**
   - Build the clean Popup UI, SHA-256 PIN lock, domain pre-blocker ruleset, and a developer debug overlay (toggleable) showing real-time ms/inference, RAM usage, cache hit rate, and mute timeline sync accuracy.

Start with **Milestone 1**: outline the exact folder structure and `manifest.json` first, then implement the core files cleanly with strict TypeScript types.
