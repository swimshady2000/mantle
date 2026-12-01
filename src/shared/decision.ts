import type { ClassScores, ScanErrorCode, Settings, Verdict } from './types';

/**
 * Fail-closed reveal logic (SPEC.md Module B.5).
 *
 * Categories the user switched off are folded into `safe`, so turning off e.g.
 * gore filtering can never make an image *more* likely to be hidden.
 */
export function decide(scores: ClassScores, settings: Pick<Settings, 'mode' | 'filters'>): Verdict {
  const f = settings.filters;
  const nudity = f.nudity ? scores.explicit_nudity : 0;
  const suggestive = f.suggestive ? scores.suggestive : 0;
  const gore = f.gore ? scores.gore : 0;
  const effSafe =
    scores.safe +
    (f.nudity ? 0 : scores.explicit_nudity) +
    (f.suggestive ? 0 : scores.suggestive) +
    (f.gore ? 0 : scores.gore);

  switch (settings.mode) {
    case 'smooth':
      return nudity > 0.45 || gore > 0.5 || suggestive > 0.75 ? 'blocked' : 'safe';
    case 'strict':
      return effSafe > 0.85 && nudity < 0.15 && suggestive < 0.4 && gore < 0.5 ? 'safe' : 'blocked';
    case 'vault':
      return effSafe > 0.95 ? 'safe' : 'blocked';
  }
}

/**
 * What to do when an image could not be scored. Vault and Strict stay black.
 * Smooth reveals on network/decode errors (the image is not inspectable by us
 * either), but never when the model itself is missing.
 */
export function decideOnError(error: ScanErrorCode, mode: Settings['mode']): Verdict {
  if (error === 'cancelled' || error === 'queue_full') return 'blocked'; // re-queued later
  if (error === 'model_unavailable' || error === 'inference_failed') return 'blocked';
  return mode === 'smooth' ? 'safe' : 'blocked';
}

/** Softmax that tolerates outputs that are already probabilities. */
export function toProbabilities(values: ArrayLike<number>): number[] {
  const arr = Array.from(values);
  const sum = arr.reduce((a, b) => a + b, 0);
  const looksLikeProbs = arr.every((v) => v >= 0 && v <= 1) && Math.abs(sum - 1) < 1e-3;
  if (looksLikeProbs) return arr;
  const max = Math.max(...arr);
  const exps = arr.map((v) => Math.exp(v - max));
  const total = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / total);
}

const LABEL_MAP: Array<[RegExp, keyof ClassScores]> = [
  [/^(sfw|safe|neutral|normal|drawings?|clean|benign)$/i, 'safe'],
  [/^(nsfw|porn|hentai|explicit|explicit_nudity|nud(e|ity)|sexual|unsafe)$/i, 'explicit_nudity'],
  [/^(sexy|suggestive|racy|provocative)$/i, 'suggestive'],
  [/^(gore|violence|violent|blood|graphic)$/i, 'gore'],
];

export function canonicalLabel(label: string): keyof ClassScores | null {
  for (const [re, cls] of LABEL_MAP) if (re.test(label.trim())) return cls;
  return null;
}

/** Collapse a model's own label distribution onto the 4 canonical classes. */
export function mapToCanonical(probs: number[], labels: ReadonlyArray<keyof ClassScores>): ClassScores {
  const out: ClassScores = { safe: 0, explicit_nudity: 0, suggestive: 0, gore: 0 };
  probs.forEach((p, i) => {
    const cls = labels[i];
    if (cls) out[cls] += p;
  });
  return out;
}
