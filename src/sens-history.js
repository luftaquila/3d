import { config } from './config.js';
import { ncpGet } from './alimtalk.js';

// Sent message bodies are not stored here: SENS keeps them, and this reads them
// back. It only keeps 90 days; a query reaching further back is a 404.
export const SENS_RETENTION_MS = 90 * 24 * 3600 * 1000;

// KST without an offset. The SMS API wants a space between date and time, the
// AlimTalk API a 'T' (its docs say otherwise).
const kst = (ms, sep) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 19).replace('T', sep);
const query = (o) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

// Body and delivery result of one sms_log row, or null when SENS has no match.
// status: 'success' | 'processing' | 'fail'; failover is the SMS that Biz
// Message sent in place of a failed AlimTalk.
export async function lookupMessage(log, { msgType, requestId, phone, createdAt }) {
  const alimtalk = msgType === '알림톡';
  const base = alimtalk
    ? `/alimtalk/v2/services/${config.bizMessage.serviceId}/messages`
    : `/sms/v2/services/${config.sens.serviceId}/messages`;
  const sep = alimtalk ? 'T' : ' ';
  // Rows logged before request_id existed are found by number and time: the
  // row was written right after the send returned.
  const list = await ncpGet(log, `${base}?${query(requestId ? { requestId } : {
    ...(alimtalk ? { plusFriendId: config.bizMessage.plusFriendId } : {}),
    to: String(phone ?? '').replace(/\D/g, ''),
    requestStartTime: kst(createdAt - 60_000, sep),
    requestEndTime: kst(createdAt + 1000, sep),
  })}`);
  // Another message may have gone to the same number within that minute.
  const gap = (m) => Math.abs(Date.parse(`${m.requestTime.replace(' ', 'T')}+09:00`) - createdAt);
  const found = (list?.messages ?? []).sort((a, b) => gap(a) - gap(b))[0];
  if (!found) return null;

  if (alimtalk) {
    const rejected = found.requestStatusName === 'fail';
    return {
      content: found.content ?? '',
      status: rejected ? 'fail' : (found.messageStatusName ?? 'processing'),
      detail: (rejected ? found.requestStatusDesc : found.messageStatusDesc) ?? '',
      failover: found.failover ? {
        status: found.failover.messageStatusName ?? found.failover.requestStatusName ?? 'processing',
        detail: found.failover.messageStatusDesc ?? found.failover.requestStatusDesc ?? '',
      } : null,
    };
  }
  // The SMS list has no body; only the single-message lookup does.
  const one = (await ncpGet(log, `${base}/${found.messageId}`))?.messages?.[0];
  return {
    content: one?.content ?? '',
    status: found.status === 'COMPLETED' ? found.statusName : 'processing',
    detail: found.statusMessage ?? '',
    failover: null,
  };
}
