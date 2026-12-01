export const SKIP_PATHS = ['docs/**.md', 'changelog.d/**', '*.md', 'website/**'];

const WILDCARD = '\u0001';

function globToRegExp(glob) {
  const body = glob
    .replaceAll('**', WILDCARD)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
    .replaceAll(WILDCARD, '.*');
  return new RegExp(`^${body}$`);
}

export const ignoredBy = (globs, file) => globs.some((glob) => globToRegExp(glob).test(file));

export const isSkipped = (file) => ignoredBy(SKIP_PATHS, file);

export const firstUnskipped = (files) => files.find((file) => !isSkipped(file));
