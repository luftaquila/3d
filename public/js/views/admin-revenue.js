import { api, toast } from '../api.js';

// 매출 통계: 확정한 견적의 실제 매출(접수월 기준)과 월별 사이트 외 매출을 합산해 보여준다.
let months = [];   // [{ month: 'YYYY-MM', orders, site, offsite }]
let year = null;   // 선택한 연도

// 쌓는 순서(아래부터)와 색. 색은 app.css의 .rev-c-*.
const SERIES = [['site', '사이트'], ['offsite', '사이트 외']];
const PLOT_H = 180; // .rev-plot 높이(px)

const won = (n) => `${n.toLocaleString('ko-KR')}원`;
// 축·막대 라벨용: 1만 이상은 만 단위로 줄인다.
const compact = (n) => (n >= 10000 ? `${(n / 10000).toLocaleString('ko-KR', { maximumFractionDigits: 1 })}만` : n.toLocaleString('ko-KR'));
const kstMonth = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7);

export async function renderRevenue() {
  document.getElementById('revenue-panel').innerHTML = `
    <details class="collapse-card">
      <summary>매출 통계</summary>
      <div class="collapse-body" id="revenue-body"><p class="muted small">불러오는 중…</p></div>
    </details>
  `;
  await loadRevenue();
}

export async function loadRevenue() {
  const body = document.getElementById('revenue-body');
  if (!body) return;
  try {
    ({ months } = await api('/api/admin/revenue'));
    draw(body);
  } catch (err) {
    body.innerHTML = '<p class="error small"></p>';
    body.firstChild.textContent = `불러오기 실패: ${err.message || err}`;
  }
}

function draw(body) {
  const now = kstMonth();
  const years = [...new Set([...months.map((m) => m.month.slice(0, 4)), now.slice(0, 4)])].sort().reverse();
  if (!years.includes(year)) year = now.slice(0, 4);
  const rows = Array.from({ length: 12 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, '0')}`;
    const m = months.find((x) => x.month === month) ?? { month, orders: 0, site: 0, offsite: 0 };
    return { ...m, label: `${i + 1}월`, total: m.site + m.offsite };
  });
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const total = { orders: sum('orders'), site: sum('site'), offsite: sum('offsite'), total: sum('total') };
  const current = rows.find((r) => r.month === now);
  const tiles = [
    [`${year}년 매출`, won(total.total)],
    ...(current ? [['이번 달 매출', won(current.total)]] : []),
    ['사이트 주문', `${total.orders.toLocaleString('ko-KR')}건`],
    ['사이트 주문 평균', total.orders ? won(Math.round(total.site / total.orders)) : '-'],
  ];
  const focusedMonth = body.contains(document.activeElement) ? document.activeElement.dataset.month : null;

  body.innerHTML = `
    <div class="rev-filter"><select aria-label="연도">
      ${years.map((y) => `<option value="${y}" ${y === year ? 'selected' : ''}>${y}년</option>`).join('')}
    </select></div>
    <div class="rev-tiles">
      ${tiles.map(([k, v]) => `<div><div class="rev-tile-k">${k}</div><div class="rev-tile-v">${v}</div></div>`).join('')}
    </div>
    ${chartHtml(rows)}
    <div style="overflow-x:auto;">
      <table class="admin-table rev-table">
        <thead><tr><th>월</th><th>주문</th><th>사이트</th><th>사이트 외</th><th>합계</th></tr></thead>
        <tbody>${rows.map((r) => `
          <tr>
            <td>${r.label}</td>
            <td>${r.orders}건</td>
            <td>${won(r.site)}</td>
            <td><input type="number" min="0" step="1" data-month="${r.month}" value="${r.offsite || ''}" placeholder="0" aria-label="${r.label} 사이트 외 매출"></td>
            <td>${won(r.total)}</td>
          </tr>`).join('')}
        </tbody>
        <tfoot><tr><td>합계</td><td>${total.orders}건</td><td>${won(total.site)}</td><td>${won(total.offsite)}</td><td>${won(total.total)}</td></tr></tfoot>
      </table>
    </div>
    <p class="muted small">매출을 확정한 견적만 접수월 기준으로 집계합니다. 사이트를 거치지 않은 주문은 월별 합계를 직접 입력하세요.</p>
  `;

  body.querySelector('.rev-filter select').addEventListener('change', (e) => { year = e.target.value; draw(body); });
  body.querySelectorAll('.rev-table input').forEach((el) => el.addEventListener('change', () => saveOffsite(el)));
  wireTooltip(body.querySelector('.rev-chart'), rows);
  if (focusedMonth) body.querySelector(`.rev-table input[data-month="${focusedMonth}"]`)?.focus();
}

async function saveOffsite(el) {
  try {
    await api(`/api/admin/revenue/offsite/${el.dataset.month}`, { method: 'PUT', body: { amount: Number(el.value) } });
    toast('사이트 외 매출이 저장되었습니다.', 'success');
    await loadRevenue();
  } catch (err) {
    toast(`저장 실패: ${err.message}`, 'error');
  }
}

// 0부터 max를 덮는 1·2·5 계열 눈금.
function ticksFor(max) {
  const raw = Math.max(max, 1000) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].find((s) => s * mag >= raw) * mag;
  const ticks = [0, step];
  while (ticks.at(-1) < max) ticks.push(ticks.length * step);
  return ticks;
}

function chartHtml(rows) {
  const max = Math.max(...rows.map((r) => r.total));
  const ticks = ticksFor(max);
  const pct = (v) => (v / ticks.at(-1)) * 100;
  const peak = max > 0 ? rows.find((r) => r.total === max) : null;
  // 위에서 아래 순으로 그린다. 조각이 너무 얇으면 조각 사이 틈(2px)이 조각을 가리므로 뺀다.
  const bar = (r) => {
    const parts = SERIES.filter(([k]) => r[k] > 0).reverse();
    const gap = parts.length > 1 && parts.every(([k]) => (r[k] / ticks.at(-1)) * PLOT_H >= 4);
    return `<div class="rev-bar${gap ? ' rev-bar-gap' : ''}" style="height:${pct(r.total)}%">${parts.map(([k]) => `<i class="rev-c-${k}" style="flex-grow:${r[k]}"></i>`).join('')}</div>`;
  };
  return `
    <div class="rev-legend">${SERIES.map(([k, name]) => `<span><i class="rev-c-${k}"></i>${name}</span>`).join('')}</div>
    <div class="rev-chart" role="group" aria-label="${year}년 월별 매출">
      <div class="rev-axis" aria-hidden="true">${ticks.map((t) => `<span style="bottom:${pct(t)}%">${compact(t)}</span>`).join('')}</div>
      <div class="rev-plot">
        ${ticks.map((t) => `<div class="rev-grid" style="bottom:${pct(t)}%"></div>`).join('')}
        <div class="rev-cols">
          ${rows.map((r) => `
            <div class="rev-col" tabindex="0" role="img" aria-label="${r.label} ${won(r.total)}, 사이트 ${won(r.site)}, 사이트 외 ${won(r.offsite)}">
              ${r.total ? bar(r) : ''}
              ${r === peak ? `<span class="rev-cap" style="bottom:${pct(r.total)}%">${compact(r.total)}</span>` : ''}
            </div>`).join('')}
        </div>
        <div class="rev-tip" hidden></div>
      </div>
      <div class="rev-months" aria-hidden="true">${rows.map((_, i) => `<span>${i + 1}<span class="rev-mo">월</span></span>`).join('')}</div>
    </div>
  `;
}

function wireTooltip(chart, rows) {
  const tip = chart.querySelector('.rev-tip');
  const plot = chart.querySelector('.rev-plot');
  chart.querySelectorAll('.rev-col').forEach((col, i) => {
    const r = rows[i];
    const show = () => {
      tip.innerHTML = `<strong>${won(r.total)}</strong>${r.label} · 사이트 주문 ${r.orders}건${[...SERIES].reverse().map(([k, name]) => `<br><i class="rev-key rev-c-${k}"></i>${name} ${won(r[k])}`).join('')}`;
      tip.hidden = false;
      // 가리킨 막대를 덮지 않게 오른쪽에, 자리가 없으면 왼쪽에 둔다.
      const right = col.offsetLeft + col.offsetWidth;
      const fits = right + tip.offsetWidth <= plot.clientWidth;
      tip.style.left = `${fits ? right : Math.max(0, col.offsetLeft - tip.offsetWidth)}px`;
    };
    const hide = () => { tip.hidden = true; };
    col.addEventListener('pointerenter', show);
    col.addEventListener('pointerleave', hide);
    col.addEventListener('focus', show);
    col.addEventListener('blur', hide);
  });
}
