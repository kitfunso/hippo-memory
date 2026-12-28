// SQLite's Node driver reads a text only up to its first zero byte (U+0000), so what follows one in
// a note, or a `:private:` in its scope, would be there and never be seen.

export const hasZeroByte = (text: string): boolean => text.includes('\0');

/** `text` with the usual sign for an unreadable character in place of each zero byte: a program's
 * output, or a file, that nobody can be asked to send again. */
export const markZeroBytes = (text: string): string => text.replaceAll('\0', '\uFFFD');
