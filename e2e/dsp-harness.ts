/**
 * Browser-side harness for the SPEC_MUSIC §6 DSP checks: renders the real
 * beat-keep graph (src/content/mute-controller.ts) in an OfflineAudioContext.
 */
import { buildDuckGraph, scheduleDuck, type DuckState } from '../src/content/mute-controller';

const SR = 48_000;

type Signal = (t: number) => [number, number];

function bufferFrom(ctx: BaseAudioContext, seconds: number, sig: Signal): AudioBuffer {
  const buf = ctx.createBuffer(2, Math.round(seconds * SR), SR);
  const l = buf.getChannelData(0);
  const r = buf.getChannelData(1);
  for (let i = 0; i < l.length; i++) {
    const [a, b] = sig(i / SR);
    l[i] = a;
    r[i] = b;
  }
  return buf;
}

/** Renders `sig` through the graph, applying `events` at their render times. */
async function render(sig: Signal, seconds: number, events: Array<[number, DuckState]>): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, Math.round(seconds * SR), SR);
  const src = ctx.createBufferSource();
  src.buffer = bufferFrom(ctx, seconds, sig);
  const g = buildDuckGraph(ctx, src, ctx.destination);
  for (const [t, state] of events) {
    // suspend() runs the callback at that exact render time, like a live page.
    void ctx.suspend(t).then(() => {
      scheduleDuck(g, state, ctx.currentTime);
      void ctx.resume();
    });
  }
  src.start(0);
  return ctx.startRendering();
}

function rms(buf: AudioBuffer, from: number, to: number): number {
  let sum = 0;
  let n = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = Math.round(from * SR); i < Math.round(to * SR); i++) {
      sum += d[i]! * d[i]!;
      n++;
    }
  }
  return Math.sqrt(sum / n);
}

const db = (a: number, b: number) => 20 * Math.log10(Math.max(a, 1e-9) / Math.max(b, 1e-9));
const sine = (f: number, a = 0.5) => (t: number) => a * Math.sin(2 * Math.PI * f * t);

/** Attenuation (dB) of `sig` in `state`, steady state, vs. normal playback. */
async function attenuation(sig: Signal, state: DuckState): Promise<number> {
  const buf = await render(sig, 1.0, [[0.5, state]]);
  return db(rms(buf, 0.6, 0.95), rms(buf, 0.1, 0.45));
}

function maxStep(buf: AudioBuffer): number {
  let m = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 1; i < d.length; i++) m = Math.max(m, Math.abs(d[i]! - d[i - 1]!));
  }
  return m;
}

export async function runDsp() {
  const vocal = sine(1500);
  const centreVocal: Signal = (t) => [vocal(t), vocal(t)];
  const bass = sine(60);
  const centreBass: Signal = (t) => [bass(t), bass(t)];
  const guitar = sine(660, 0.4);
  // Stereo instrument: wide, out-of-phase-ish spread (panned hard left + reverb-ish right).
  const stereoGuitar: Signal = (t) => [guitar(t), -0.3 * guitar(t)];

  const res = {
    vocalBeatKeepDb: await attenuation(centreVocal, 'beat-keep'),
    bassBeatKeepDb: await attenuation(centreBass, 'beat-keep'),
    guitarBeatKeepDb: await attenuation(stereoGuitar, 'beat-keep'),
    vocalDropOutDb: await attenuation(centreVocal, 'drop-out'),
    clickMaxStep: 0,
    sineOwnStep: 0,
    clickDropOutMaxStep: 0,
  };

  // Zero-click: 440 Hz sine, ten rapid 300 ms dips (beat-keep and drop-out).
  const tone = sine(440);
  const toneSig: Signal = (t) => [tone(t), tone(t)];
  const dips = (style: DuckState) => {
    const ev: Array<[number, DuckState]> = [];
    for (let k = 0; k < 10; k++) {
      ev.push([0.2 + k * 0.5, style], [0.5 + k * 0.5, 'normal']);
    }
    return ev;
  };
  res.clickMaxStep = maxStep(await render(toneSig, 5.5, dips('beat-keep')));
  res.clickDropOutMaxStep = maxStep(await render(toneSig, 5.5, dips('drop-out')));
  res.sineOwnStep = 0.5 * 2 * Math.PI * 440 / SR;
  return res;
}

(window as unknown as { runDsp: typeof runDsp }).runDsp = runDsp;
