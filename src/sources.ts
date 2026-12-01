import type { Source } from './api';
import { sameRepository } from './remotes';

export type SourceChoice =
  | { kind: 'chosen'; source: Source; from: 'setting' | 'remembered' | 'repository' | 'only' }
  /** `tailcove.source` names something the token can't see. */
  | { kind: 'settingNotFound'; setting: string }
  | { kind: 'none' }
  | { kind: 'needsChoice' };

/**
 * Which source to show. The `tailcove.source` setting (an id or a name) wins; then the choice remembered for the
 * workspace folder; then the one source whose repository is this folder's git remote; then, when the team has just
 * one source, that one. Several sources for the same repository (staging and production) still need a choice.
 */
export function resolveSource(setting: string, rememberedId: string | null, sources: readonly Source[], remotes: readonly string[] = []): SourceChoice {
  const wanted = setting.trim();

  if (wanted !== '') {
    const match = findSource(wanted, sources);

    return match === null ? { kind: 'settingNotFound', setting: wanted } : { kind: 'chosen', source: match, from: 'setting' };
  }

  if (rememberedId !== null) {
    const remembered = sources.find((source) => source.id === rememberedId);

    if (remembered !== undefined) {
      return { kind: 'chosen', source: remembered, from: 'remembered' };
    }
  }

  if (sources.length === 0) {
    return { kind: 'none' };
  }

  const matches = sourcesForRemotes(sources, remotes);
  const [match] = matches;

  if (matches.length === 1 && match !== undefined) {
    return { kind: 'chosen', source: match, from: 'repository' };
  }

  const [only] = sources;

  return sources.length === 1 && only !== undefined ? { kind: 'chosen', source: only, from: 'only' } : { kind: 'needsChoice' };
}

/** The sources whose repository is one of the folder's remotes, in the order the team lists them. */
export function sourcesForRemotes(sources: readonly Source[], remotes: readonly string[]): Source[] {
  if (remotes.length === 0) {
    return [];
  }

  return sources.filter((source) => source.repository !== null && remotes.some((remote) => sameRepository(remote, source.repository ?? '')));
}

/** Sources for the picker: the ones matching this repository first, each flagged, then the rest as listed. */
export function orderForPicker(sources: readonly Source[], remotes: readonly string[]): Array<{ source: Source; matchesRepository: boolean }> {
  const matching = new Set(sourcesForRemotes(sources, remotes).map((source) => source.id));

  return [
    ...sources.filter((source) => matching.has(source.id)).map((source) => ({ source, matchesRepository: true })),
    ...sources.filter((source) => !matching.has(source.id)).map((source) => ({ source, matchesRepository: false })),
  ];
}

/** By exact id first, then by name without regard to case. */
export function findSource(wanted: string, sources: readonly Source[]): Source | null {
  const byId = sources.find((source) => source.id === wanted);

  if (byId !== undefined) {
    return byId;
  }

  const lower = wanted.toLowerCase();

  return sources.find((source) => source.name.toLowerCase() === lower) ?? null;
}
