import type { Source } from './api';

export type SourceChoice =
  | { kind: 'chosen'; source: Source; from: 'setting' | 'remembered' | 'only' }
  /** `tailcove.source` names something the token can't see. */
  | { kind: 'settingNotFound'; setting: string }
  | { kind: 'none' }
  | { kind: 'needsChoice' };

/**
 * Which source to show. The `tailcove.source` setting (an id or a name) wins; then the choice remembered for the
 * workspace folder; then, when the team has just one source, that one.
 */
export function resolveSource(setting: string, rememberedId: string | null, sources: readonly Source[]): SourceChoice {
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

  const [only] = sources;

  return sources.length === 1 && only !== undefined ? { kind: 'chosen', source: only, from: 'only' } : { kind: 'needsChoice' };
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
