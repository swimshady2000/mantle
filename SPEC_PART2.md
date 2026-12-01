# PROJECT SPECIFICATION (PART 2): Live Audio, DRM Scene Index, Billing & Accuracy Pipeline

## 6. Module F (Phase 2): Live Uncaptioned Audio Shield (Twitch, Podcasts, Random Clips)
Used automatically ONLY when a playing `<video>` or `<audio>` element has no intercepted captions or pre-indexed timestamps.

### Architecture (Surface Laptop 5 Safe)
Running full Whisper continuously will overheat a thin laptop. Use a **Two-Stage Audio Cascade** inside the Offscreen Document:
1. **Capture:** Use `chrome.tabCapture.getMediaStreamId()` (triggered on user activation/active media tab) to capture the tab's audio stream into an `AudioContext` inside the Offscreen Document.
2. **Audio Lookahead Buffer:**
   - Route playback through an `AudioContext` `DelayNode` set to **`450ms`**.
   - **Video Sync Options (User-Configurable):**
     - *Eco Mode (Default on 8GB/iGPU laptops):* Delay audio by `300ms` without buffering video frames (barely noticeable on podcasts/commentary, uses 0 extra GPU).
     - *Lip-Sync Mode:* Capture non-DRM `<video>` frames into a lightweight ring buffer (`12–15` `ImageBitmap` slots at 30fps, strictly `.close()`'d as they expire) rendered onto an overlay `<canvas>` delayed by `450ms` to match audio perfectly.
3. **Stage 1 — Silero VAD (ONNX INT8, ~1.8 MB):**
   - Processes `32ms` audio chunks on CPU (<1% CPU).
   - If no human speech is detected (silence, music, sound effects), do NOT run Stage 2.
4. **Stage 2 — Ultra-Fast Streaming ASR / Phonetic Trigger:**
   - Feed active speech chunks (`16kHz mono PCM`) into a quantized streaming speech model (`Moonshine-Tiny INT8` or `Whisper-Tiny.en INT8` via `onnxruntime-web`).
   - Run the same compiled Profanity + Blasphemy dictionary matcher against partial streaming hypotheses every `150ms`.
   - **Zero-Miss Trigger:** If a partial phoneme/word matches (or fuzzy-matches via Double Metaphone / Levenshtein distance ≤ 1 in Vault Mode), immediately slam the `GainNode` to `0.0001` on the delayed output stream for `[triggerTime - 100ms, triggerTime + 350ms]`.

---

## 7. Module G: DRM Timestamp Index Backend (Netflix, Disney+, Hulu, Prime)
Solves the Widevine DRM pixel-capture block AND delivers **99.9%+ accuracy** with **0% local GPU usage**.

### Ultra-Low-Cost Backend Stack (< $0.05 / user / month)
- **API:** Cloudflare Workers (TypeScript).
- **Database / Cache:** Cloudflare D1 (SQLite) + Cloudflare KV / CDN Edge Caching (timestamp JSON files are tiny ~3–15 KB and highly cacheable).

### API Contract
`GET https://api.aegis-shield.app/v1/index?platform=netflix&contentId=81234567`
- Returns `200 OK` with `Cache-Control: public, max-age=86400`:
```json
{
  "platform": "netflix",
  "contentId": "81234567",
  "version": 3,
  "verified": true,
  "events": [
    { "startMs": 142100, "endMs": 142900, "type": "audio", "category": "blasphemy_christian", "action": "mute" },
    { "startMs": 891000, "endMs": 924500, "type": "visual", "category": "explicit_nudity", "action": "blackout_and_mute" },
    { "startMs": 1540200, "endMs": 1546000, "type": "visual", "category": "gore", "action": "skip_or_blackout" }
  ]
}
```
- **Extension Execution:**
  - Content script detects platform + `contentId` from URL/DOM metadata.
  - Fetches JSON index once on video load.
  - Executes exact-millisecond black `<div>` overlays (works cleanly over Widevine DRM!) and mutes (or `video.currentTime = event.endMs / 1000` if user enabled **Auto-Skip**).
  - Includes a one-click **"Report Missed Moment"** button in the player corner that submits `{ platform, contentId, timestampMs, category }` to a moderation/AI-verification queue—turning early users into a self-improving moat.

---

## 8. Module H: Licensing, Stripe Auth & Accountability Hooks
Keep auth frictionless so users convert in under 60 seconds:
1. **Checkout Flow:** Landing page -> Stripe Checkout (Monthly / Annual / Family Plan) -> generates license key / magic-link login.
2. **Offline-Resilient JWT:**
   - Extension exchanges login token for a signed **RS256 JWT** containing `{ userId, tier, expiresAt, maxDevices }`.
   - Verified locally using an embedded public key; refreshes silently every 24h, with a 7-day offline grace period so filtering never breaks on flights/weak Wi-Fi.
3. **Accountability / Parental Tamper Alerts (Family Plan Upsell):**
   - Set `chrome.runtime.setUninstallURL("https://api.aegis-shield.app/v1/tamper?token=...")` so if a kid or accountability user uninstalls the extension, the parent/partner receives an instant email/SMS alert.
   - Periodic lightweight heartbeat ping (no browsing data—just `"shield_active": true` every 30 min while Chrome is open) to detect if the extension was disabled in `chrome://extensions`.

---

## 9. Module I: Accuracy Engineering & Automated Benchmark Harness
Do not guess accuracy—measure it programmatically before shipping any update.

### 1. Golden Evaluation Suite (`/benchmarks/`)
Build a local Node/Playwright test runner that feeds the extension:
- **Image Benchmark (500+ labeled images):**
  - 150 clear explicit nudity / gore (Target: **≥ 99.5% recall** in Vault Mode).
  - 150 suggestive / modest-boundary (bikinis, clickbait YouTube thumbnails, stylized anime/art).
  - 200 "Hard Negatives" (sand dunes, close-up faces/hands, hot dogs, shirtless medical/fitness diagrams, dark shadows) to measure False Positive Rate.
- **Audio/Subtitle Benchmark (25 real transcripts):**
  - Mix of YouTube `json3`, Netflix `.ttml`, overlapping dialogue, false-friend words (`hello`, `classic`, `assassin`, `sheet`, `gosh`), and contextual blasphemy phrases.
- **Hardware Telemetry Output (Playwright + CDP `Performance.getMetrics`):**
  - Log **p50 / p95 inference ms**, **Peak JS Heap + GPU RAM**, and **Zero-Flash Verification** (assert no blocked image is ever painted with `brightness > 0` for even 1 frame).

### 2. Upgrading From Starter Model to Production 99.5%+ Vision Model
- **Phase 1 (Weeks 1–3):** Use an off-the-shelf quantized INT8 ONNX classifier (e.g., `OpenNSFW2` or `NudeNet-cls`) to ship fast and validate sales.
- **Phase 2 (Month 2):** Fine-tune a modern lightweight backbone (**MobileNetV4-Conv-Small** or **FastViT-T8**) on a clean 4-class dataset (`safe`, `explicit`, `suggestive`, `gore`), export to ONNX, apply **Static INT8 Quantization** with calibration data, and push the ~8MB updated weights via CDN—instantly upgrading accuracy for all subscribers without changing a line of extension code.

---

## 10. Immediate Execution Order
1. Complete **Milestones 1–4** from `SPEC.md` (Phase 1 MVP) and ship to first paying beta users.
2. Once first 50–100 paying subscribers are active, implement **Module H (Stripe + Tamper Alerts)** and **Module G (Cloudflare DRM Timestamp API)**.
3. Roll out **Module F (Live Uncaptioned Audio)** and custom fine-tuned **MobileNetV4 INT8** weights as the v2.0 upgrade to justify moving pricing to $9.99/mo individual & $14.99/mo family.
