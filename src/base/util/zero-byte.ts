// LIKE stops at the first zero byte (U+0000) of a text, and so does each read on some Node versions
// hippo supports, so what follows one in a note, or a `:private:` in its scope, can go unseen.

export const hasZeroByte = (text: string): boolean => text.includes('\0');

/** Whether a text has a zero byte or the sign that stands for one, which may have cut `:private:` in two. */
export const hadZeroByte = (text: string): boolean => /[\0\uFFFD]/.test(text);

/** `text` with the usual sign for an unreadable character in place of each zero byte: a program's
 * output, or a file, that nobody can be asked to send again. */
export const markZeroBytes = (text: string): string => text.replaceAll('\0', '\uFFFD');
