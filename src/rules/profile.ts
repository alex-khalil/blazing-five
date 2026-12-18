import { RuleError } from './types';

const MAX_NAME = 40;

/**
 * A display name: plain text, 1-40 characters. Characters that only make sense
 * as markup (< > " ` and control characters) are refused, so a name can never
 * carry HTML even where a page forgets to escape it.
 */
export function cleanName(v: unknown): string {
  const name = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new RuleError('Name is required.');
  if (name.length > MAX_NAME) throw new RuleError(`Name must be ${MAX_NAME} characters or fewer.`);
  if (/[<>"`\\\u0000-\u001f\u007f]/.test(name)) throw new RuleError('Name can only contain letters, numbers, spaces and simple punctuation.');
  return name;
}

/** An avatar: empty, or an https image URL with no quotes or spaces. */
export function cleanAvatar(v: unknown): string {
  const raw = String(v ?? '').trim();
  if (!raw) return '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RuleError('Avatar must be an https:// link to an image.');
  }
  if (url.protocol !== 'https:' || /["'<>`\s\\]/.test(raw) || raw.length > 500) throw new RuleError('Avatar must be an https:// link to an image.');
  return url.href;
}
