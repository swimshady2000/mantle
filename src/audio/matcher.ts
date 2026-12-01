import blasphemyChristian from './dictionaries/blasphemy_christian.json';
import blasphemyGeneral from './dictionaries/blasphemy_general.json';
import profanityHard from './dictionaries/profanity_hard.json';
import profanityMild from './dictionaries/profanity_mild.json';
import type { MuteCategory, Settings } from '../shared/types';

export interface Dictionary {
  id: string;
  category: MuteCategory;
  entries: string[];
  strictWords?: string[];
}

export interface TextMatch {
  /** UTF-16 offsets into the input string, [start, end). */
  start: number;
  end: number;
  category: MuteCategory;
  text: string;
}

export interface Matcher {
  readonly empty: boolean;
  findAll(text: string): TextMatch[];
  redact(text: string, mask?: string): string;
}

export const BUILTIN_DICTIONARIES = {
  profanity_mild: profanityMild as Dictionary,
  profanity_hard: profanityHard as Dictionary,
  blasphemy_christian: blasphemyChristian as Dictionary,
  blasphemy_general: blasphemyGeneral as Dictionary,
};

/** Inflections allowed after an entry ending in `*`. Deliberately closed: `ass*` must not reach "assassin". */
const SUFFIXES = "(?:s|es|ed|d|er|ers|ing|in|in'|y|ies|ier|iest|head|heads|face|faces|wit|wits)?";
/** Separators allowed between words of a phrase: whitespace, punctuation, line breaks, music notes. */
const GAP = "[\\s,.!?;:'\"\\-–—…♪]+";
const BOUNDARY_START = '(?<![\\p{L}\\p{N}_])';
const BOUNDARY_END = '(?![\\p{L}\\p{N}_])';

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Turns one dictionary entry into a regex source fragment. */
export function entryToPattern(entry: string): string {
  const e = entry.trim();
  if (!e) return '';
  if (e.startsWith('re:')) return `(?:${e.slice(3)})`;
  const inflect = e.endsWith('*');
  const words = (inflect ? e.slice(0, -1) : e).toLowerCase().split(/\s+/).filter(Boolean);
  const parts = words.map((w) => escapeRe(w).replace(/'/g, "['’]?"));
  return `(?:${parts.join(GAP)}${inflect ? SUFFIXES : ''})`;
}

/** Sort longest first so "god damn it" wins over "damn" at the same position. */
function group(entries: string[]): string | null {
  const pats = [...new Set(entries.map(entryToPattern).filter(Boolean))].sort((a, b) => b.length - a.length);
  return pats.length ? pats.join('|') : null;
}

export interface MatcherOptions {
  profanityMild: boolean;
  profanityHard: boolean;
  blasphemy: boolean;
  blasphemyStrict: boolean;
  customWords: string[];
}

export function optionsFromSettings(s: Settings): MatcherOptions {
  return {
    profanityMild: s.filters.profanityMild,
    profanityHard: s.filters.profanityHard,
    blasphemy: s.filters.blasphemy,
    blasphemyStrict: s.blasphemyMode === 'strict',
    customWords: s.filters.customWords ? s.customWords : [],
  };
}

/**
 * Compiles the active dictionaries into ONE sticky-free, Unicode-aware regex
 * with a named group per category. A single linear pass over a full movie
 * transcript runs in a few ms (see tests/matcher.bench.ts).
 */
export function compileMatcher(opts: MatcherOptions, dicts = BUILTIN_DICTIONARIES): Matcher {
  const blasphemy: string[] = [];
  const profanity: string[] = [];
  if (opts.blasphemy) {
    blasphemy.push(...dicts.blasphemy_christian.entries, ...dicts.blasphemy_general.entries);
    if (opts.blasphemyStrict) blasphemy.push(...(dicts.blasphemy_christian.strictWords ?? []));
  }
  if (opts.profanityHard) profanity.push(...dicts.profanity_hard.entries);
  if (opts.profanityMild) profanity.push(...dicts.profanity_mild.entries);
  const custom = opts.customWords.map((w) => w.trim()).filter((w) => w && !w.startsWith('re:'));

  // Order matters: blasphemy phrases contain profanity ("god damn"), so they go first.
  const groups: Array<[MuteCategory, string | null]> = [
    ['blasphemy', group(blasphemy)],
    ['custom', group(custom)],
    ['profanity', group(profanity)],
  ];
  const active = groups.filter((g): g is [MuteCategory, string] => g[1] !== null);
  if (!active.length) {
    return { empty: true, findAll: () => [], redact: (t) => t };
  }
  const source = `${BOUNDARY_START}(?:${active.map(([cat, p]) => `(?<${cat}>${p})`).join('|')})${BOUNDARY_END}`;
  const re = new RegExp(source, 'giu');

  const findAll = (text: string): TextMatch[] => {
    const out: TextMatch[] = [];
    // Normalise curly apostrophes 1:1 so offsets stay valid.
    const norm = text.replace(/[’‘`]/g, "'");
    re.lastIndex = 0;
    for (let m = re.exec(norm); m; m = re.exec(norm)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      const g = m.groups ?? {};
      const category: MuteCategory = g.blasphemy ? 'blasphemy' : g.custom ? 'custom' : 'profanity';
      out.push({ start: m.index, end: m.index + m[0].length, category, text: text.slice(m.index, m.index + m[0].length) });
    }
    return out;
  };

  return {
    empty: false,
    findAll,
    redact(text: string, mask = '••••') {
      const matches = findAll(text);
      if (!matches.length) return text;
      let out = '';
      let last = 0;
      for (const m of matches) {
        out += text.slice(last, m.start) + mask;
        last = m.end;
      }
      return out + text.slice(last);
    },
  };
}
