export const SKIP_PATHS = ['docs/**.md', 'changelog.d/**', 'website/**'];

const WILDCARD = '\u0001';
const SUPPORTED = /^[\w.@/*-]+$/;

function globToRegExp(glob) {
  if (!SUPPORTED.test(glob) || glob.includes('***')) {
    throw new Error(`skip path "${glob}" holds a glob operator other than ** and *, which GitHub reads its own way`);
  }
  const body = glob
    .replaceAll('**', WILDCARD)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '[^/]*')
    .replaceAll(WILDCARD, '.*');
  return new RegExp(`^${body}$`);
}

SKIP_PATHS.forEach(globToRegExp);

export const ignoredBy = (globs, file) => globs.some((glob) => globToRegExp(glob).test(file));

export const isSkipped = (file) => ignoredBy(SKIP_PATHS, file);

export const firstUnskipped = (files) => files.find((file) => !isSkipped(file));
