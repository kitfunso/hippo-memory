// The email rule is the sign-up Worker's EMAIL_SHAPE, so a prefilled value passes the same check.
const EMAIL = /^[^\s@]+@[^\s@]+$/;
const SEATS = /^[1-9]\d?$/;

/**
 * Reads the /teams fragment into form values; a field that fails its check is null.
 * @param {string} hash location.hash, with or without the leading '#'
 * @returns {{ email: string | null, company: string | null, seats: string | null }}
 */
export function parsePrefill(hash) {
  // HTML-to-text tools copy the separator as &amp;; a value's own & is always %26, so a raw &amp; is only ever a separator.
  const q = new URLSearchParams(hash.replace(/^#/, '').replaceAll('&amp;', '&'));
  const email = q.get('email') ?? '';
  const company = (q.get('company') ?? '').trim();
  const seats = q.get('seats') ?? '';
  return {
    email: email.length <= 254 && EMAIL.test(email) ? email : null,
    company: company !== '' && company.length <= 256 ? company : null,
    seats: SEATS.test(seats) && Number(seats) <= 50 ? seats : null,
  };
}
