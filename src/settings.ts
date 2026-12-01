import { clampDays, normalizeApiUrl } from './api';

export interface Settings {
  apiUrl: string;
  source: string;
  days: number;
  refreshMinutes: number;
  showInlineText: boolean;
  minOccurrences: number;
  showProblems: boolean;
  showCodeLens: boolean;
  liveUpdates: boolean;
}

export const DEFAULT_API_URL = 'https://tailcove.dev/api/v1';

/** Reads the `tailcove.*` settings through a getter and fixes any value outside its range. */
export function readSettings(get: (key: string) => unknown): Settings {
  const apiUrl = get('apiUrl');
  const source = get('source');
  const days = get('days');
  const refreshMinutes = get('refreshMinutes');
  const showInlineText = get('showInlineText');
  const minOccurrences = get('minOccurrences');
  const showProblems = get('showProblems');
  const showCodeLens = get('showCodeLens');
  const liveUpdates = get('liveUpdates');

  return {
    apiUrl: typeof apiUrl === 'string' && isHttpUrl(apiUrl) ? normalizeApiUrl(apiUrl) : DEFAULT_API_URL,
    source: typeof source === 'string' ? source.trim() : '',
    days: typeof days === 'number' ? clampDays(days) : 7,
    refreshMinutes: typeof refreshMinutes === 'number' && Number.isFinite(refreshMinutes) ? Math.max(1, refreshMinutes) : 5,
    showInlineText: typeof showInlineText === 'boolean' ? showInlineText : true,
    minOccurrences: typeof minOccurrences === 'number' && Number.isFinite(minOccurrences) ? Math.max(1, Math.floor(minOccurrences)) : 1,
    showProblems: typeof showProblems === 'boolean' ? showProblems : true,
    showCodeLens: typeof showCodeLens === 'boolean' ? showCodeLens : true,
    liveUpdates: typeof liveUpdates === 'boolean' ? liveUpdates : true,
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());

    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}
