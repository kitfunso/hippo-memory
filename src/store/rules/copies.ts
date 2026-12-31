/** The code points JavaScript's \s matches, which duplicateKey folds; the SQL twin removes the
 * same list. */
export const SPACE_CODES: readonly number[] = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
  0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];

const SPACES = new RegExp(
  `[${SPACE_CODES.map((code) => `\\u{${code.toString(16)}}`).join('')}]`,
  'gu',
);

/** `text` with every space removed, as the SQL twin leaves a stored text: both keep each accent as
 * it was spelled. */
export const bareText = (text: string): string => text.replace(SPACES, '');
