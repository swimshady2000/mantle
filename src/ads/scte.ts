/**
 * SPEC_ADS Layer 2: SCTE-35 ad-break markers in HLS and DASH manifests.
 * Output is in media time (seconds on the player's timeline), so the content
 * script can compare it straight against video.currentTime.
 */
export interface AdBreak {
  startSec: number;
  /** Infinity while the break is open (CUE-OUT seen, no CUE-IN yet, no duration). */
  endSec: number;
  source: 'hls' | 'dash';
}

// ---------------------------------------------------------------------------
// HLS
// ---------------------------------------------------------------------------

interface HlsSegment {
  seq: number;
  durationSec: number;
}

/**
 * Per-playlist timeline anchoring. hls.js/shaka place the first segment of the
 * first playlist they load at t=0 and extend by media sequence number, so we
 * do the same: segment `seq` starts at anchorStart + sum(durations before it).
 */
export class HlsTimeline {
  private starts = new Map<number, number>();
  private breakList: AdBreak[] = [];

  get breaks(): readonly AdBreak[] {
    return this.breakList;
  }

  /** Ingest one media playlist; returns every break known so far (merged). */
  ingest(text: string): AdBreak[] {
    if (!/#EXTINF/.test(text)) return this.breakList; // master playlist
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    let seq = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0);
    const segs: HlsSegment[] = [];
    type Marker = { kind: 'out'; durationSec: number | null } | { kind: 'in' };
    const markers: Array<{ atSeg: number; m: Marker }> = [];
    let pendingDuration = 0;
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith('#EXTINF:')) {
        pendingDuration = parseFloat(line.slice(8));
        continue;
      }
      if (line.startsWith('#EXT-X-CUE-OUT-CONT')) continue;
      if (line.startsWith('#EXT-X-CUE-OUT')) {
        markers.push({ atSeg: segs.length, m: { kind: 'out', durationSec: attrDuration(line) } });
        continue;
      }
      if (line.startsWith('#EXT-X-CUE-IN')) {
        markers.push({ atSeg: segs.length, m: { kind: 'in' } });
        continue;
      }
      if (line.startsWith('#EXT-X-SPLICEPOINT-SCTE35') || line.startsWith('#EXT-X-SCTE35')) {
        // CUE="..." carries a binary splice_info_section; OUT/IN may be spelled in attributes.
        if (/CUE-IN|TYPE=0x23|SEGMENTATION-TYPE=0x23/i.test(line)) markers.push({ atSeg: segs.length, m: { kind: 'in' } });
        else markers.push({ atSeg: segs.length, m: { kind: 'out', durationSec: attrDuration(line) } });
        continue;
      }
      if (line.startsWith('#EXT-X-DATERANGE')) {
        const isAd = /SCTE35-OUT|com\.apple\.hls\.interstitial/i.test(line);
        if (/SCTE35-IN/i.test(line) && !isAd) markers.push({ atSeg: segs.length, m: { kind: 'in' } });
        else if (isAd) markers.push({ atSeg: segs.length, m: { kind: 'out', durationSec: attrDuration(line) } });
        continue;
      }
      if (line && !line.startsWith('#')) {
        segs.push({ seq: seq++, durationSec: pendingDuration || 0 });
        pendingDuration = 0;
      }
    }
    if (!segs.length) return this.breakList;

    // Anchor: reuse a known segment start, else this is the first playlist (t=0).
    let base: number | undefined;
    let baseIdx = 0;
    for (let i = 0; i < segs.length; i++) {
      const known = this.starts.get(segs[i]!.seq);
      if (known != null) {
        base = known;
        baseIdx = i;
        break;
      }
    }
    if (base == null) {
      base = this.starts.size ? Math.max(...this.starts.values()) : 0;
      baseIdx = 0;
    }
    const segStart: number[] = new Array(segs.length);
    segStart[baseIdx] = base;
    for (let i = baseIdx + 1; i < segs.length; i++) segStart[i] = segStart[i - 1]! + segs[i - 1]!.durationSec;
    for (let i = baseIdx - 1; i >= 0; i--) segStart[i] = segStart[i + 1]! - segs[i]!.durationSec;
    segs.forEach((s, i) => this.starts.set(s.seq, segStart[i]!));
    const endOfList = segStart[segs.length - 1]! + segs[segs.length - 1]!.durationSec;
    const at = (idx: number) => (idx < segs.length ? segStart[idx]! : endOfList);

    const found: AdBreak[] = [];
    let open: { start: number; duration: number | null } | null = null;
    for (const { atSeg, m } of markers) {
      if (m.kind === 'out') {
        if (!open) open = { start: at(atSeg), duration: m.durationSec };
      } else if (open) {
        found.push({ startSec: open.start, endSec: at(atSeg), source: 'hls' });
        open = null;
      } else {
        // CUE-IN for a break that started in an earlier playlist window.
        this.closeOpen(at(atSeg));
      }
    }
    if (open) found.push({ startSec: open.start, endSec: open.duration != null ? open.start + open.duration : Infinity, source: 'hls' });
    for (const b of found) this.add(b);
    return this.breakList;
  }

  private closeOpen(endSec: number): void {
    for (const b of this.breakList) if (b.endSec === Infinity && b.startSec < endSec) b.endSec = endSec;
  }

  private add(b: AdBreak): void {
    const same = this.breakList.find((x) => Math.abs(x.startSec - b.startSec) < 0.5);
    if (same) {
      // A later window may close an open break or refine its end.
      if (same.endSec === Infinity || b.endSec !== Infinity) same.endSec = b.endSec;
      return;
    }
    this.breakList.push(b);
    this.breakList.sort((a, z) => a.startSec - z.startSec);
  }
}

function attrDuration(line: string): number | null {
  const m = /(?:PLANNED-)?DURATION=([\d.]+)/i.exec(line) ?? /#EXT-X-CUE-OUT:([\d.]+)/i.exec(line);
  const v = m ? parseFloat(m[1]!) : NaN;
  return Number.isFinite(v) && v > 0 ? v : null;
}

// ---------------------------------------------------------------------------
// DASH
// ---------------------------------------------------------------------------

/** ISO-8601 duration ("PT1M30.5S") -> seconds. */
export function isoDurationSec(s: string | null | undefined): number {
  if (!s) return NaN;
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m) return NaN;
  return (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + (+(m[3] ?? 0)) * 60 + +(m[4] ?? 0);
}

const AD_PERIOD_ID = /(?:^|[^a-z])(?:ad|ads|dai|commercial|interstitial)(?:[^a-z]|$)/i;

/** Regex-based so it runs in any context (no DOMParser needed). */
export function parseDashBreaks(xml: string): AdBreak[] {
  const out: AdBreak[] = [];
  const periodRe = /<Period\b([^>]*)>([\s\S]*?)<\/Period>/g;
  let prevEnd = 0;
  for (let m = periodRe.exec(xml); m; m = periodRe.exec(xml)) {
    const attrs = m[1]!;
    const body = m[2]!;
    const start = isoDurationSec(attr(attrs, 'start'));
    const dur = isoDurationSec(attr(attrs, 'duration'));
    const pStart = Number.isFinite(start) ? start : prevEnd;
    prevEnd = Number.isFinite(dur) ? pStart + dur : pStart;
    const id = attr(attrs, 'id') ?? '';
    if (AD_PERIOD_ID.test(id) && Number.isFinite(dur)) out.push({ startSec: pStart, endSec: pStart + dur, source: 'dash' });

    const esRe = /<EventStream\b([^>]*)>([\s\S]*?)<\/EventStream>/g;
    for (let e = esRe.exec(body); e; e = esRe.exec(body)) {
      const scheme = attr(e[1]!, 'schemeIdUri') ?? '';
      if (!/^urn:scte:scte35/i.test(scheme)) continue;
      const timescale = Number(attr(e[1]!, 'timescale') ?? 1) || 1;
      const pto = Number(attr(e[1]!, 'presentationTimeOffset') ?? 0) || 0;
      const evRe = /<Event\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Event>)/g;
      for (let ev = evRe.exec(e[2]!); ev; ev = evRe.exec(e[2]!)) {
        const pt = Number(attr(ev[1]!, 'presentationTime') ?? 0);
        const d = Number(attr(ev[1]!, 'duration') ?? NaN);
        if (!Number.isFinite(d) || d <= 0) continue;
        const s = pStart + (pt - pto) / timescale;
        out.push({ startSec: s, endSec: s + d / timescale, source: 'dash' });
      }
    }
  }
  return out.sort((a, b) => a.startSec - b.startSec);
}

function attr(attrs: string, name: string): string | null {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? null;
}

export function inBreak(breaks: readonly AdBreak[], tSec: number): AdBreak | null {
  for (const b of breaks) if (tSec >= b.startSec && tSec < b.endSec) return b;
  return null;
}
