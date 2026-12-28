import type { ActorType, PostKind, PostLink, SpaceRole } from './types';

export const POST_KINDS: readonly PostKind[] = [
  'update',
  'blocker',
  'question',
  'decision',
  'handoff',
  'note',
] as const;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const HANDLE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,31}$/;

export function validateSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SLUG_RE.test(trimmed) ? trimmed : null;
}

export function validateHandle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return HANDLE_RE.test(trimmed) ? trimmed : null;
}

export function validateActorType(value: unknown, fallback: ActorType): ActorType | null {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'human' || value === 'agent') return value;
  return null;
}

export function validateRole(value: unknown, fallback: SpaceRole): SpaceRole | null {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'member' || value === 'admin') return value;
  return null;
}

export function validatePostKind(value: unknown, fallback: PostKind = 'update'): PostKind | null {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (POST_KINDS as readonly string[]).includes(value)) {
    return value as PostKind;
  }
  return null;
}

export function validateNonEmptyString(
  value: unknown,
  minLen: number,
  maxLen: number
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) return null;
  return trimmed;
}

export function validateOptionalString(value: unknown, maxLen: number): string | null {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length > maxLen) return null;
  return trimmed;
}

export function validateLinks(value: unknown): PostLink[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10) return null;
  const result: PostLink[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const parsed = validateHttpUrl(item);
      if (!parsed) return null;
      result.push({ label: parsed, url: parsed });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const parsed = validateHttpUrl(obj.url);
      if (!parsed) return null;
      const label =
        typeof obj.label === 'string' && obj.label.trim().length > 0
          ? obj.label.trim().slice(0, 120)
          : parsed;
      result.push({ label, url: parsed });
    } else {
      return null;
    }
  }
  return result;
}

export function validateHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function validateIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}
