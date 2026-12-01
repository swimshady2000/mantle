# MODULE J SPECIFICATION: Real-Time Clean Music & "Radio-Edit" Engine

## 1. Objective & Supported Platforms
Turn explicit songs into live, seamless "clean radio edits" inside desktop Chrome/Edge without downloading audio or using heavy AI.
- **Target Platforms:**
  1. `music.youtube.com` (YouTube Music — Primary, non-DRM audio stream)
  2. `youtube.com/watch` (Standard YouTube music videos & lyric videos — non-DRM)
  3. `open.spotify.com` (Spotify Web Player — Widevine EME audio; requires `tabCapture` for DSP or mute fallback)
- **Resource Budget:** **< 0.5% CPU**, **< 5 MB RAM**, **0% GPU** (pure Web Audio API DSP + tiny JSON lyric fetches).

---

## 2. Music Detection & Metadata Extraction
Automatically activate Music Mode when:
- Domain is `music.youtube.com` or `open.spotify.com`, OR
- On `youtube.com`, video metadata indicates Music (`navigator.mediaSession.metadata` contains artist/album, channel ends with ` - Topic`, or YouTube player JSON `category === "Music"`), OR
- User manually toggles **"Music Radio-Edit Mode"** in the popup.

### Track Title Sanitizer (CRITICAL for Lyric Matching)
YouTube video titles are messy (e.g., `"Artist - Song Name (Official Music Video) [4K Remaster] ft. Guest"`). Before querying external lyrics:
1. Extract `rawTitle`, `channelName`, and `durationSec` (`mediaEl.duration`).
2. Strip bracketed/parenthetical noise via regex:
   - Remove `(Official ... Video|Audio|Lyric|HD|4K|Explicit|Visualizer|Remaster...)`, `[...]`, `| ...`, and trailing `ft. / feat. ...`.
3. Split on ` - ` or ` – ` to extract `{ artist, track }`. If no delimiter exists, use cleaned `channelName` (stripping `" - Topic"` and `"VEVO"`) as `artist`.

---

## 3. Hybrid Synced-Lyrics Waterfall (High-Recall Timing)
Reuse the compiled Profanity + Blasphemy dictionary matcher from `SPEC.md` Module D. To solve YouTube auto-caption lyric errors, resolve timestamps via this priority waterfall:

### Source 1: Native Platform Timed Lyrics / Captions
- **YouTube (`youtube.com`):** Intercept `/api/timedtext` (`json3` word-level timestamps).
- **Spotify Web (`open.spotify.com`):** Sniff Spotify's internal synced-lyrics JSON response (`color-lyrics/v2/track/...`) via the existing `MAIN` world fetch sniffer.
- **YouTube Music (`music.youtube.com`):** Inspect timed lyric DOM / browse API responses if available.

### Source 2: Open Synced Lyrics (`LRCLIB`)
Query `https://lrclib.net/api/get?artist_name=...&track_name=...&duration=...` from the Background Service Worker (zero API key required, fast JSON, cached locally in `chrome.storage.local` / LRU cache for 7 days).
- If `/api/get` returns 404, fall back to `https://lrclib.net/api/search?q={artist} {track}` and select the synced LRC result whose `duration` is within **`±4 seconds`** of `mediaEl.duration` (skip if no duration match and no intro-alignment anchor exists).

### Source 3: Auto Intro-Offset Alignment (Solves Music Videos With Cinematic Intros!)
Music videos often have a 10–40 second skit before the music starts, shifting `LRCLIB` timestamps early.
- When BOTH YouTube `json3` captions AND `LRCLIB` synced lyrics exist:
  1. Match the first 5 distinctive content words (>4 chars) between `json3` and `LRCLIB`.
  2. Compute the median timestamp delta: `introOffsetMs = median(ytTimeMs - lrcTimeMs)`.
  3. If at least 3 words agree within `±600ms`, shift all `LRCLIB` lines by `introOffsetMs`.
- **Vault Mode Union:** Merge mute intervals from *both* YouTube `json3` and aligned `LRCLIB` (union of intervals) so a misheard auto-caption word is still caught by official lyrics, and an un-synced ad-lib is still caught by `json3`.

### Word-Level Interval Resolution
- **Enhanced LRC (`<mm:ss.xx> word`) or YouTube `json3`:** Exact word window `[wordStart - 90ms, wordEnd + 90ms]`.
- **Line-Level LRC (`[mm:ss.xx] full line`):**
  - Compute `lineDuration = Math.min(nextLineStart - lineStart, 6000)`.
  - **Smooth / Strict Mode:** Estimate word onset via character-position ratio inside the line, padded generously by **`±400ms`** (clamped to `[lineStart - 100ms, lineStart + lineDuration]`).
  - **Vault Mode (Zero-Miss):** Flag the entire offending line `[lineStart - 80ms, lineStart + lineDuration + 80ms]` so fast rap or tight rhythms never slip through.
- Merge overlapping intervals into a single sorted timeline.

---

## 4. Zero-AI "Keep the Beat Playing" Web Audio DSP Engine
Instead of harsh dead silence, implement a pure Web Audio API parallel crossfade graph that preserves the kick drum, bass, and stereo instruments while erasing dead-center lead vocals.

### Signal Chain Topology (Non-DRM `<video>` / `<audio>` on YouTube & YouTube Music)
```text
                         ┌──► dryGain (1.0 normal / 0.0 muted) ──────────────────────────┐
mediaSource (Stereo) ────┤                                                               ├──► ctx.destination
                         │   ┌──► lowpass (220Hz, Q=0.707) ─────────┐                    │
                         └───┤                                      ├──► wetBus ─► wetGain (0.0 normal / 1.0 muted)
                             └──► highpass (220Hz, Q=0.707) ─► splitter(2)
                                     ├── ch0 (L) ─► gain(+0.707) ──┐
                                     └── ch1 (R) ─► gain(-0.707) ──┴──► notch(1200Hz, -6dB) ──► wetBus
```

Exact DSP Rules

1.  Zero-Click Crossfade:
      - Mute Onset: Use cancelScheduledValues(now) + setValueAtTime(current,
        now) + linearRampToValueAtTime over 18ms: dryGain -> 0.0, wetGain
        -> 1.0.
      - Mute Release: Ramp over 25ms: dryGain -> 1.0, wetGain -> 0.0.
      - Never snap gains instantaneously (prevents audible speaker pops/clicks).
2.  Audio Style Selector (User Setting):
      - Beat-Keep (Radio Edit) [Default in Smooth/Strict]: Uses the L - R +
        220Hz sub-bass preservation graph above. Note: On mono tracks (L == R),
        L - R naturally produces clean silence above 220Hz while keeping bass
        thumping.
      - Clean Drop-Out [Default in Vault Mode]: Ramps dryGain -> 0.0 with
        wetGain kept at 0.0 (100% full silence). Mandatory for Vault Mode
        because stereo-panned vocals / hard-left hip-hop ad-libs are not removed
        by center cancellation.
3.  DRM / Spotify Web Player Compatibility (IMPORTANT):
      - Widevine EME streams (Spotify Web Player) block
        AudioContext.createMediaElementSource() (outputs silence in Chrome).
      - Fallback Strategy:
          - Detect EME (Boolean(mediaEl.mediaKeys) or hostname ===
            'open.spotify.com').
          - In Phase 1: Use clean mediaEl.volume / mediaEl.muted drop-out synced
            to Spotify's native lyrics timeline (preserving the user's original
            volume level on restore).
          - In Phase 2 (when tabCapture is active): Route chrome.tabCapture
            stream into the Offscreen Document's AudioContext to enable full
            Beat-Keep DSP even on Spotify Web Player.
4.  AudioContext Lifecycle:
      - Lazily initialize/resume AudioContext only after user gesture (play
        event) to comply with Chrome Autoplay Policy.
      - Maintain a WeakMap<HTMLMediaElement, AudioGraph> so
        createMediaElementSource is never called twice on the same element
        (calling twice throws InvalidStateError).

5. UX Polish & Lyric Redaction

  - On-Screen Lyric Scrubbing: Simultaneously replace matched words with •••• in
    visible lyric panels on YouTube Music
    (.description.ytmusic-description-shelf-renderer, timed lyrics DOM) and
    Spotify Web ([data-testid="lyrics-line"]).
  - Popup Status Pill: When active on a music track, display a subtle badge:
      - 🎵 Radio-Edit Active (Synced Lyrics) — green
      - 🎵 Radio-Edit Active (Captions Only) — amber
      - ⚠️ Unindexed Track (No Lyrics Found) — gray (prompts user in Vault Mode
        to auto-mute or wait for Phase 2 live audio).

6. Verification Checklist (Test Before Shipping)

1.  Zero-Click Test: Play a steady 440Hz sine wave or bass-heavy track and
    trigger 10 rapid 300ms Radio-Edit dips—verify zero audible pops/crackles.
2.  Beat-Keep Test: Play a stereo track with centered vocals + stereo
    guitars/drums; confirm kick/bass and stereo instrumentation remain audible
    during dip while centered vocal drops by >18dB.
3.  Intro-Offset Test: Test a YouTube music video with a 20-second intro before
    the song starts; verify introOffsetMs aligns LRCLIB timestamps within
    ±250ms.
4.  Spotify EME Safety Test: Verify Spotify Web Player never goes permanently
    silent from a broken createMediaElementSource call and cleanly restores
    original volume after every dip.
5.  Memory Hygiene: Switch across 15 consecutive YouTube Music songs in one tab;
    verify zero InvalidStateError exceptions and flat memory usage.
