import { api, fmtDate } from '../api.js';

// 보낸 메시지 한 건의 본문과 전달 결과. 본문은 서버에 저장하지 않고 SENS에서 그때그때 조회한다.

const STATUS = {
  success: ['전달됨', 'tag-approved'],
  processing: ['처리 중', 'tag-unconfirmed'],
  fail: ['전달 실패', 'tag-deleted'],
};

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

// host를 조회 결과로 채운다.
export async function showMessage(host, logId) {
  host.replaceChildren(el('span', 'muted small', '조회 중…'));
  let m;
  try {
    m = await api(`/api/admin/sms-log/${logId}`);
  } catch (err) {
    host.replaceChildren(el('span', 'error small', `조회 실패: ${err.message}`));
    return;
  }
  const out = [];
  if (m.status) {
    const [label, cls] = STATUS[m.status] ?? STATUS.processing;
    const line = el('div', 'msg-status');
    line.append(el('span', `tag ${cls}`, label));
    if (m.status === 'fail' && m.detail) line.append(el('span', 'muted', m.detail));
    if (m.failover) {
      const ok = m.failover.status === 'success';
      line.append(el('span', 'muted', `문자 대체 발송 ${ok ? '성공' : `실패${m.failover.detail ? ` (${m.failover.detail})` : ''}`}`));
    }
    out.push(line);
  }
  if (m.content) out.push(el('div', 'msg-body', m.content));
  else out.push(el('span', 'muted small', m.expired ? 'SENS 보관 기간(90일)이 지나 내용을 볼 수 없습니다.' : 'SENS에서 내용을 찾지 못했습니다.'));
  host.replaceChildren(...out);
}

// 견적 한 건에 보낸 메시지 목록. 열 때마다 새로 조회한다.
export async function showQuoteMessages(host, quoteId, currentPhone) {
  host.replaceChildren(el('p', 'muted small', '불러오는 중…'));
  let entries;
  try {
    ({ entries } = await api(`/api/admin/sms-log?quoteId=${quoteId}`));
  } catch (err) {
    host.replaceChildren(el('p', 'error small', `불러오기 실패: ${err.message}`));
    return;
  }
  if (!entries.length) { host.replaceChildren(el('p', 'muted small', '보낸 메시지가 없습니다.')); return; }
  host.replaceChildren(...entries.map((e) => {
    const item = el('div', 'msg-item');
    const head = [fmtDate(e.createdAt), e.msgType, e.kind];
    if (e.phone !== currentPhone) head.push(e.phone);
    item.append(el('div', 'muted small', head.filter(Boolean).join(' · ')));
    const body = el('div');
    item.append(body);
    if (e.ok) showMessage(body, e.id);
    else body.append(el('span', 'error small', `발송 요청 실패 (${e.statusCode || 'network'})`));
    return item;
  }));
}
