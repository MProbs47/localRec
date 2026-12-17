/**
 * The shortening the crash report and the Diagnostics Journal share
 * (`docs/specs/diagnostics-journal.md`, criterion 14).
 */

/** `Boom.tsx?v=1:19:17`, `/a/b/Boom.tsx:19:17` and `https://h/a.js:1:2` all become `Boom.tsx:19:17`; anything else stays as it was. */
export function fileAndPosition(location: string): string {
  const match = /([^/\\?#:]+)(?:[?#][^:]*)?(:\d+:\d+)$/.exec(location);
  return match ? `${match[1]}${match[2]}` : location;
}

const PATH_LEFT = /[/\\]/;

/** True when the text still shows a directory or URL. */
export function showsPathOrUrl(text: string): boolean {
  return PATH_LEFT.test(text);
}

const BARE_FILE_NAME = /^.+\.[A-Za-z0-9]{1,5}$/;
const HAS_LETTER = /[A-Za-z]/;

/** True for a token that is a file name with an extension (`talk.webm`); a decimal number (`12.5`) or a `file:line:column` location is not one. */
export function isBareFileName(token: string): boolean {
  if (!BARE_FILE_NAME.test(token)) return false;
  return HAS_LETTER.test(token.slice(token.lastIndexOf(".") + 1));
}
