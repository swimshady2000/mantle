# MODULE K SPECIFICATION: "Commercial Shield" — Auto-Mute & Blackout for Ads & Live Sports

## 1. Objective & Core Principle
Automatically mute audio and black out (or cleanly cover) the video player whenever an ad or commercial break plays—across both **player-injected ads** (YouTube, Hulu, Peacock, Twitch, Paramount+, Prime) AND **baked-in live broadcast commercials** (NFL/College Football, NBA, Live TV on YouTube TV, ESPN+, Fubo, Fox/CBS).

### Non-Negotiable Principles
- **Zero Anti-Adblock Breakage:** NEVER block or abort ad network requests. Allow ad video/tracking streams to play normally in the background while muting output and mounting an overlay. This guarantees 100% playback compatibility on strict streaming platforms.
- **Zero Heavy AI Required:** Runs at **< 1% CPU** and **0% GPU** using DOM observers, broadcast manifest cue tags (`SCTE-35`), live caption heuristics, and lightweight pixel math.
- **Anti-Flicker Hysteresis:** Never falsely trigger during 1–2 second instant-replay wipes or quick camera cuts.

---

## 2. The 4-Layer Commercial Detection Engine
Run applicable layers in priority order; any high-confidence trigger activates Commercial Shield immediately.

### Layer 1: Platform DOM & Player-State Observers (0% CPU, <100ms Latency)
Attach lightweight `MutationObserver` rulesets per platform (modular JSON/TS adapters so site updates are 5-minute fixes):
- **YouTube (`youtube.com`):** Trigger when `#movie_player` has class `.ad-showing` or `.ad-interrupting`, or `.ytp-ad-player-overlay` is mounted.
- **YouTube TV (`tv.youtube.com`):** Trigger on active ad-badge / `"Sponsored"` / `"Ad Info"` DOM indicators (`ytlr-ad-badge`, `.ad-info-badge`, yellow ad-pod indicator).
- **Peacock / Hulu / Paramount+ / Prime / Twitch / Tubi:** Watch platform-specific ad-countdown containers (`[data-testid*="ad-countdown"]`, `.AdCountdown`, `.atvwebplayersdk-adtimeindicator-text`, Twitch `[data-a-target="video-ad-label"]`, etc.).
- **Optional Toggle — YouTube Creator Sponsor Reads:** Query the free open **SponsorBlock API** (`GET https://sponsor.ajay.app/api/skipSegments?videoID={id}&categories=["sponsor","selfpromo"]`) to also mute/blackout (or auto-skip) baked-in creator sponsor reads.

### Layer 2: Live Broadcast `SCTE-35` Manifest Sniffer (Works Over Widevine DRM!)
Live sports streams (HLS `.m3u8` and MPEG-DASH `.mpd` on YouTube TV, ESPN+, Fox Sports, Fubo, CBS, Hulu Live) embed industry-standard broadcast splice markers signaling commercial breaks.
- Extend the existing `MAIN` world `fetch` / `XMLHttpRequest` sniffer (`SPEC.md` Module D) to inspect `.m3u8` and `.mpd` playlist text responses (read-only clone):
  - **HLS Markers:** Detect `#EXT-X-CUE-OUT`, `#EXT-X-CUE-IN`, `#EXT-X-SPLICEPOINT-SCTE35`, or `#EXT-X-DATERANGE` with `SCTE35-OUT` / `CLASS="com.apple.hls.interstitial"` / `DURATION`.
  - **DASH Markers:** Detect `<EventStream schemeIdUri="urn:scte:scte35:...">` or `<Period>` IDs containing `ad`, `dai`, `commercial`, or `interstitial`.
- Map detected ad-pod `startTime` + `duration` onto the player's media timeline and trigger Commercial Shield cleanly at break start, lifting automatically at `CUE-IN` / `startTime + duration`.

### Layer 3: Live Caption Commercial Heuristics (DRM-Safe Backup for Baked-In Ads)
When live sports broadcasts have baked-in local commercials without `SCTE-35` tags, monitor the stream's live closed captions (`video.textTracks` + caption DOM nodes):
- Maintain a sliding **8-second rolling caption window** and compute a lightweight `adScore`:
  - **Commercial Triggers (+score):**
    - Legal/CTA phrases: `"ask your doctor"`, `"side effects"`, `"call now"`, `"1-800"`, `".com"`, `"visit "`, `"terms apply"`, `"void where prohibited"`, `"gambling problem"`, `"starting at $"`, `"offer ends"`, `"brought to you by"`.
    - Broadcast handoff phrases: `"we'll be right back"`, `"after these messages"`, `"stay tuned"`, `"word from our sponsors"`.
    - Music-only captions (`"♪"`) lasting > 3 seconds during a sports broadcast.
  - **Game-Return Triggers (Instant Reset to `0`):**
    - Broadcast return cues: `"welcome back"`, `"back here at"`, `"first down"`, `"second down"`, `"third down"`, `"fourth down"`, `"yard line"`, `"touchdown"`, `"kickoff"`, `"snaps the ball"`, `"timeout"`, `"foul"`, `"free throw"`, `"pitch"`, `"inning"`, `"power play"`.
- Trigger Shield when `adScore >= threshold`; release immediately on any Game-Return cue or manual override.

### Layer 4: Live Sports "Scorebug Lock" (Visual Scoreboard Watcher — <1% CPU)
During live football/basketball/baseball/hockey, the broadcast **Scorebug** (bottom/corner scoreboard bar) stays pinned in the exact same screen region during gameplay and **disappears the instant a commercial starts** (and reappears the instant play resumes).
*(Works directly on non-DRM `<video>` streams; on DRM streams, available when `chrome.tabCapture` is active and hardware-protected path allows pixel capture).*

1. **Calibration (Auto or 1-Click):**
   - **Manual 1-Click (Fastest & 100% Reliable):** User clicks **"Lock Scoreboard"** in the mini HUD (or drags a quick box over the Scorebug—typically bottom 15% or top-left corner).
   - **Auto-Detect (Optional):** Over 12 seconds of playback, compute per-pixel temporal variance on a downscaled `160x90` grid; identify high-contrast, near-zero-variance rectangular blocks inside the bottom 20% or top-left/top-right 20% as the Scorebug ROI.
2. **Ultra-Cheap Monitoring Loop (2 Hz / every 500ms):**
   - Extract the Scorebug ROI onto a tiny `64x24` `OffscreenCanvas`.
   - Compute a **structural edge + dominant-background color fingerprint** (ignoring the small changing clock/score digits—focus on the Scorebug's outer frame/bar colors and horizontal border edges!).
   - Compare against the locked reference fingerprint (`similarity: 0.0 – 1.0`).
3. **Hysteresis State Machine (Prevents Instant-Replay False Alarms):**
   - **Gameplay -> Commercial:** Scorebug `similarity < 0.45` continuously for **`3.0 seconds`** (long enough to ignore a quick replay graphic, fast enough to catch the commercial right at the start!).
   - **Commercial -> Gameplay:** Scorebug `similarity > 0.65` continuously for **`1.0 second`** -> **Instantly unmute and remove blackout!**

---

## 3. User Experience & Shield Modes
Commercial Shield is **Opt-In** (separate master toggle in the popup so users can turn it on for game day or always-on):

### Display Styles (User-Selectable)
1. **Pure Blackout + Mute:** Solid matte black overlay + smooth `15ms` audio fade to zero (safest for families—blocks suggestive commercials/trailers completely).
2. **Calm Game-Day Shield + Mute (Default for Sports):** Clean dark-slate fullscreen-compatible overlay displaying:
   - `"Commercial Shield Active"`
   - Live break timer (`0:42`)
   - Subtle status line (`"Waiting for scoreboard / game return..."`)
   - One-click **"Show Video (Keep Muted)"** and **"End Shield Now"** buttons.
3. **Mute-Only Mode:** Keeps the video visible (great if watching silently from across the room) while automatically killing loud commercial audio.

### Instant Keyboard Shortcuts
- `Alt + Shift + A`: Manually engage/disengage Commercial Shield on the active video immediately (if manually engaged while Scorebug Lock or SCTE-35 is running, it STILL auto-lifts the second the game comes back!).

---

## 4. Architecture Integration Notes
- **Reuse Existing Primitives:**
  - Mount overlays using the exact same fullscreen-safe `<div>` overlay manager from `SPEC.md` Module C (`document.fullscreenElement` aware).
  - Control audio using the exact same smooth `15ms` `GainNode` / `video.muted` controller from `SPEC.md` Module D (strictly respecting manual user mute state and stacking safely with profanity/blasphemy mutes—never unmuting during an active profanity mute!).
- **State Priority Stack:**
  `Manual User Mute` > `Profanity/Visual Safety Block (Vault)` > `Commercial Shield` > `Normal Playback`.
  (Safety blocks ALWAYS take precedence over lifting a commercial shield.)

---

## 5. Verification Checklist
1. **Zero Anti-Adblock Test:** Run on YouTube, Peacock, and Hulu for 10 consecutive ad breaks; verify zero `"Please disable your ad blocker"` prompts and verify ad playback timer finishes normally underneath the overlay.
2. **SCTE-35 Sync Test:** Feed a recorded HLS `.m3u8` stream with `#EXT-X-CUE-OUT` / `#EXT-X-CUE-IN` tags; verify mute + blackout engages within `200ms` of cue-out and lifts within `200ms` of cue-in.
3. **Scorebug Replay Test:** Test on a sports clip containing a 2-second full-screen replay wipe followed by a 30-second commercial break; verify the 2-second replay does NOT trigger blackout, the commercial triggers at ~3.0s, and un-blackouts within 1.0s of scoreboard return.
4. **Fullscreen Transitions:** Toggle fullscreen on/off *during* an active commercial blackout; verify the overlay stays properly anchored and never traps the mouse or breaks player controls.
