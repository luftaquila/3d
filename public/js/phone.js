// Shared by the quote form and the server (src/routes/admin.js).

// Digits of a Korean mobile number. Contact autofill and copy-paste on phones
// often give the international form (+82 10-1234-5678, or 82-010-...), which
// is turned back into 010...; the country code is only stripped once the rest
// looks like a mobile number, so typing 010... digit by digit is unaffected.
export function phoneDigits(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (/^820?1\d{8,9}$/.test(d)) d = `0${d.replace(/^820?/, '')}`;
  return d.slice(0, 11);
}
export function formatPhone(raw) {
  const d = phoneDigits(raw);
  if (d.length < 4) return d;
  if (d.length < 8) return `${d.slice(0, 3)}-${d.slice(3)}`;
  return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
}
export function validPhone(raw) {
  return /^(010\d{8}|01[16789]\d{7,8})$/.test(phoneDigits(raw)); // 010 numbers are always 11 digits
}
