// hkwallet 웹 화면. 빌드 없는 바닐라 JS. 화면 규칙은 hkaiservice v0.4.2를 따른다.
"use strict";

// ---------- 도우미 ----------
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const nf = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 0 });
const num = (v) => Number(v ?? 0);
const won = (v) => `${nf.format(num(v))}원`;
// 카드의 큰 숫자: 1억 7,944만 원. 정확한 금액은 아래 줄에 따로 보여 준다.
function wonShort(v) {
  const n = Math.round(num(v)), a = Math.abs(n), sign = n < 0 ? "-" : "";
  if (a < 100000) return won(n);
  const eok = Math.floor(a / 1e8), man = Math.floor((a % 1e8) / 1e4);
  return sign + ([eok ? `${nf.format(eok)}억` : "", man ? `${nf.format(man)}만` : ""].filter(Boolean).join(" ") || "0");
}
const statCard = (label, v, sub = "") => `<div class="hk-card"><p class="hk-card__meta">${esc(label)}</p><p class="hk-card__value">${esc(v)}</p><p class="hk-text-ui hk-text-muted">${esc(sub)}</p></div>`;
const keyCard = (label, v, sub = "") => {
  const cls = /^지난달 말보다 \+/.test(sub) ? "hk-text-success" : /^지난달 말보다 -/.test(sub) ? "hk-text-danger" : "hk-text-muted";
  return `<div class="hk-card"><p class="hk-card__meta">${esc(label)}</p><p class="hk-card__value hkw-amount" title="${esc(won(v))}">${esc(wonShort(v))}</p><p class="hk-text-ui ${cls}">${esc(sub || won(v))}</p></div>`;
};
function deltaText(history) {
  if (!history || history.length < 2) return "";
  const d = num(history.at(-1).net_worth) - num(history.at(-2).net_worth);
  return d ? `지난달 말보다 ${d > 0 ? "+" : "-"}${wonShort(Math.abs(d))}` : "지난달 말과 같습니다";
}
const signedWon = (v) => (num(v) > 0 ? "+" : "") + won(v);
const amountCell = (v) => `<span class="hkw-amount ${num(v) > 0 ? "hkw-pos" : num(v) < 0 ? "hkw-neg" : ""}">${esc(signedWon(v))}</span>`;
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);
const monthLabel = (m) => m ? `${m.slice(0, 4)}년 ${Number(m.slice(5, 7))}월` : "";
const icon = (name, cls = "hk-icon") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const KIND = { bank: "은행", cash: "현금", card: "카드", brokerage: "증권", crypto: "코인", pension: "연금", property: "부동산", loan: "대출", other: "기타" };
const VALUED = new Set(["brokerage", "crypto", "pension", "property", "other"]);

class ApiError extends Error {}

async function api(path, body) {
  const opts = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  let res;
  try {
    res = await fetch(`/api/v1/${path}`, { credentials: "same-origin", ...opts });
  } catch {
    throw new ApiError("서버에 연결하지 못했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.");
  }
  const data = await res.json().catch(() => ({}));
  // 로그인이 끝났거나(다른 기기에서 비밀번호를 바꾼 경우 등) 처음이면 로그인 화면으로 보낸다.
  if (res.status === 401 && data.login) { location.href = `/login?next=${encodeURIComponent(location.pathname + location.hash)}`; throw new ApiError(data.error); }
  if (!res.ok) throw new ApiError(data.error || `요청이 실패했습니다 (${res.status})`);
  return data;
}

const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== "" && v != null && v !== false)).toString();
const toast = (m) => window.HK?.toast(m);
// 처음 쓰는 기기는 글자를 「작게」로 시작한다(돈 숫자가 많은 화면이라). 사용자가 설정에서 바꾸면 그 값을 따른다.
document.addEventListener("DOMContentLoaded", () => {
  if (!localStorage.getItem("hkw-text-size-init") && window.HK?.textSize) {
    if (window.HK.textSize.get() === "md") window.HK.textSize.set("sm");
    localStorage.setItem("hkw-text-size-init", "1");
  }
});
const banner = (kind, title, text = "") =>
  `<div class="hk-banner hk-banner--${kind}" ${kind === "danger" ? 'role="alert"' : ""}>${icon(kind === "danger" ? "alert" : kind === "success" ? "check" : "info")}<div class="hk-banner__body">${title ? `<p class="hk-banner__title">${esc(title)}</p>` : ""}${text ? `<p>${esc(text)}</p>` : ""}</div></div>`;

let categoriesCache = null;
async function categories(force = false) {
  if (!categoriesCache || force) categoriesCache = await api("categories");
  return categoriesCache;
}
const KIND_GROUP = { expense: "지출", income: "수입", transfer: "이체" };
function categoryOptions(cats, selected, { blank = "미분류" } = {}) {
  let html = `<option value="">${esc(blank)}</option>`;
  for (const k of ["expense", "income", "transfer"]) {
    html += `<optgroup label="${KIND_GROUP[k]}">` + cats.filter((c) => c.kind === k)
      .map((c) => `<option value="${c.id}" ${String(c.id) === String(selected ?? "") ? "selected" : ""}>${esc(c.name)}</option>`).join("") + "</optgroup>";
  }
  return html;
}
const accountOptions = (accts, selected, blank) =>
  (blank ? `<option value="">${esc(blank)}</option>` : "") +
  accts.map((a) => `<option value="${a.id}" ${String(a.id) === String(selected ?? "") ? "selected" : ""}>${esc(a.name)}</option>`).join("");

// ---------- 대화상자 ----------
function dialog({ title, body, submit, danger = false, cancel = "취소", onSubmit }) {
  const d = document.createElement("dialog");
  d.className = "hk-dialog";
  const id = "dlg-" + Math.random().toString(36).slice(2);
  d.setAttribute("aria-labelledby", id + "-t");
  d.innerHTML = `<form method="dialog" novalidate>
    <div class="hk-dialog__header"><h2 class="hk-dialog__title" id="${id}-t">${esc(title)}</h2></div>
    <div class="hk-dialog__body"><div data-error></div>${body}</div>
    <div class="hk-dialog__footer">
      <button class="hk-btn" value="cancel" formnovalidate>${esc(cancel)}</button>
      <button class="hk-btn ${danger ? "hk-btn--danger" : "hk-btn--primary"}" value="ok" data-submit>${esc(submit)}</button>
    </div></form>`;
  document.body.append(d);
  const form = $("form", d);
  form.addEventListener("submit", async (e) => {
    if (e.submitter?.value !== "ok") return;
    e.preventDefault();
    if (!form.reportValidity()) return;
    const btn = $("[data-submit]", d);
    btn.disabled = true;
    try {
      await onSubmit(Object.fromEntries(new FormData(form)), form);
      d.close();
    } catch (err) {
      if (err.message !== "__keep") $("[data-error]", d).innerHTML = banner("danger", "저장하지 못했습니다", err.message);
    } finally {
      btn.disabled = false;
    }
  });
  d.addEventListener("close", () => d.remove());
  d.showModal();
  return d;
}
const confirmDialog = (title, text, action, run) =>
  dialog({ title, body: `<p>${esc(text)}</p>`, submit: action, danger: true, onSubmit: run });

const field = (id, label, input, help = "", attrs = "") =>
  `<div class="hk-field" ${attrs}><label class="hk-label" for="${id}">${esc(label)}</label>${input}${help ? `<p class="hk-help">${esc(help)}</p>` : ""}</div>`;
const input = (id, name, attrs = "") => `<input class="hk-input" id="${id}" name="${name}" ${attrs}>`;
const select = (id, name, options, attrs = "") => `<div class="hk-select"><select id="${id}" name="${name}" ${attrs}>${options}</select></div>`;

// ---------- 그림 ----------
function lineChart(points) {
  // 장부를 쓰기 전(값이 0인 앞쪽 달)은 빼고 그린다
  const first = points.findIndex((p) => num(p.value) !== 0);
  if (first > 0) points = points.slice(Math.min(first, points.length - 2));
  if (points.length < 2) return '<p class="hk-text-muted hk-text-ui">기록이 두 달 이상 쌓이면 추이가 보입니다.</p>';
  const W = 960, H = 200, P = 28; // 넓은 viewBox: 화면에 맞춰 늘어날 때 글자가 커지지 않게
  const vals = points.map((p) => num(p.value));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (lo === hi) { lo -= 1; hi += 1; }
  const x = (i) => P + ((W - 2 * P) * i) / (points.length - 1);
  const y = (v) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const path = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const labels = points.map((p, i) => (i === 0 || i === points.length - 1 || i === Math.floor(points.length / 2))
    ? `<text class="hkw-chart__label" x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(p.label)}</text>` : "").join("");
  const last = vals.length - 1;
  return `<svg class="hkw-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="순자산 추이: ${esc(points[0].label)} ${esc(won(vals[0]))}에서 ${esc(points[last].label)} ${esc(won(vals[last]))}">
    <line class="hkw-chart__grid" x1="${P}" x2="${W - P}" y1="${y(lo)}" y2="${y(lo)}"/>
    <line class="hkw-chart__grid" x1="${P}" x2="${W - P}" y1="${y(hi)}" y2="${y(hi)}"/>
    <path class="hkw-chart__line" d="${path}"/><circle class="hkw-chart__dot" cx="${x(last)}" cy="${y(vals[last])}" r="4"/>${labels}</svg>`;
}

function barChart(labels, series, { height = 180 } = {}) {
  // series: [{name, values, cls}] 묶음 막대
  const W = 960, H = height, P = 28, n = labels.length, k = series.length;
  const max = Math.max(1, ...series.flatMap((x) => x.values.map(num)));
  const slot = (W - 2 * P) / n, bw = Math.max(6, (slot * 0.7) / k);
  let bars = "";
  labels.forEach((l, i) => {
    series.forEach((sr, j) => {
      const v = num(sr.values[i]), h = (v / max) * (H - 2 * P);
      const x = P + i * slot + (slot - bw * k) / 2 + j * bw;
      bars += `<rect class="${sr.cls}" x="${x.toFixed(1)}" y="${(H - P - h).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="3"><title>${esc(l)} ${esc(sr.name)} ${esc(won(v))}</title></rect>`;
    });
    bars += `<text class="hkw-chart__label" x="${(P + i * slot + slot / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(l)}</text>`;
  });
  const legend = series.map((x) => `<span class="hkw-legend ${x.cls}">${esc(x.name)}</span>`).join(" ");
  return `<svg class="hkw-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map((x) => x.name).join(", "))} 월별 막대">${bars}</svg><div class="hk-cluster hk-text-ui">${legend}</div>`;
}
const pctCell = (v) => v == null ? '<span class="hk-text-muted">-</span>' : `<span class="hkw-amount ${num(v) > 0 ? "hkw-pos" : num(v) < 0 ? "hkw-neg" : ""}">${num(v) > 0 ? "+" : ""}${num(v).toFixed(2)}%</span>`;
const MARKET = { crypto: "코인", kr: "국내 주식", us: "해외 주식", fx: "환전 스프레드" };
const qtyText = (q) => { const n = Number(q); return Number.isInteger(n) ? nf.format(n) : String(q); };

// ---------- 화면 ----------
const routes = {};
const view = () => $("#view");
let currentRoute = "home";

function pageHeader(title, desc, actions = "") {
  return `<div class="hk-page-header"><div class="hk-page-header__text"><h1>${esc(title)}</h1>${desc ? `<p class="hk-page-header__desc">${esc(desc)}</p>` : ""}</div>${actions ? `<div class="hk-page-header__actions">${actions}</div>` : ""}</div>`;
}
const empty = (ic, title, desc, action = "") =>
  `<div class="hk-empty hk-panel">${icon(ic)}<h2 class="hk-empty__title">${esc(title)}</h2><p class="hk-empty__desc">${esc(desc)}</p>${action ? `<div class="hk-empty__actions">${action}</div>` : ""}</div>`;

function txTable(items, { editable = false, cats = [] } = {}) {
  if (!items.length) return '<p class="hk-text-muted hk-text-ui">거래가 없습니다.</p>';
  const rows = items.map((t) => {
    const cat = t.transfer_id ? `<span class="hk-badge">${esc(t.category || "이체")}</span>`
      : editable ? `<div class="hk-select hkw-inline-select"><select data-cat="${t.id}" aria-label="${esc(t.payee || "거래")} 분류">${categoryOptions(cats, t.category_id)}</select></div>`
      : t.category ? esc(t.category) : '<span class="hk-badge hk-badge--warning">미분류</span>';
    const del = editable ? `<td class="hkw-table-actions"><button class="hk-btn hk-btn--icon hk-btn--sm hk-btn--ghost" type="button" data-del="${t.id}" aria-label="${esc(t.date)} ${esc(t.payee)} 거래 지우기">${icon("trash")}</button></td>` : "";
    return `<tr><td>${esc(t.date)}</td><td>${esc(t.account)}</td><td>${esc(t.payee || "-")}${t.memo ? `<div class="hk-text-muted hk-text-caption">${esc(t.memo)}</div>` : ""}</td><td>${cat}</td><td class="hk-num">${amountCell(t.amount)}</td>${del}</tr>`;
  }).join("");
  return `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">날짜</th><th scope="col">계좌</th><th scope="col">거래처</th><th scope="col">분류</th><th scope="col" class="hk-num">금액</th>${editable ? '<th scope="col"><span class="hk-visually-hidden">작업</span></th>' : ""}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

routes.home = {
  title: "홈",
  async render() {
    const [s, real, paper, rec] = await Promise.all([api("summary?" + qs({ month: thisMonth() })), api("portfolio?mode=real").catch(() => null),
      api("portfolio?mode=paper").catch(() => null), api("recurring?months=6").catch(() => null)]);
    const nw = s.net_worth, cf = s.cashflow;
    const investPanel = `<section class="hk-panel" aria-labelledby="hm-inv"><div class="hk-panel__header"><h2 class="hk-panel__title" id="hm-inv">투자</h2><a class="hk-btn hk-btn--ghost hk-btn--sm" href="#/invest">투자 보기</a></div>
      <ul class="hk-list">
        <li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">내 투자</span><span class="hk-list__meta">${real ? `${real.items.length}종목 · 평가 손익 ${esc(signedWon(real.pnl))}${real.pnl_pct != null ? ` (${num(real.pnl_pct) > 0 ? "+" : ""}${real.pnl_pct}%)` : ""} · 오늘 ${esc(signedWon(real.day_change))}` : "불러오지 못했습니다"}</span></div><span class="hkw-amount"><b>${real ? esc(won(real.value)) : "-"}</b></span></li>
        <li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">모의투자</span><span class="hk-list__meta">${paper ? `가상 ${esc(won(paper.start))}로 시작 · 수익률 ${num(paper.total_return_pct) > 0 ? "+" : ""}${paper.total_return_pct}%` : "불러오지 못했습니다"}</span></div><span class="hkw-amount"><b>${paper ? esc(won(paper.total)) : "-"}</b></span></li>
      </ul></section>`;
    const recPanel = rec && rec.items.length ? `<section class="hk-panel" aria-labelledby="hm-rec"><div class="hk-panel__header"><h2 class="hk-panel__title" id="hm-rec">매달 나가는 돈 ${esc(won(rec.monthly_total))}</h2><a class="hk-btn hk-btn--ghost hk-btn--sm" href="#/recurring">전체 보기</a></div>
      <ul class="hk-list">${rec.items.slice(0, 4).map((i) => `<li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">${esc(i.payee)}</span><span class="hk-list__meta">${esc(i.kind)} · 다음 ${esc(i.next_date)}</span></div><span class="hkw-amount">${esc(won(i.monthly))}</span></li>`).join("")}</ul></section>` : "";
    if (!nw.accounts.length) {
      return pageHeader("홈", "재산, 소비, 투자를 한곳에서 봅니다.") +
        empty("wallet", "아직 계좌가 없습니다", "은행, 카드, 증권, 코인 계좌를 추가하면 순자산과 지출을 정리해 드립니다. 모의투자는 계좌 없이 바로 해 볼 수 있습니다.",
          `<button class="hk-btn" type="button" data-action="add-account">계좌 추가</button>`) + investPanel;
    }
    const spend = cf.categories.filter((c) => num(c.amount) < 0 || (c.budget != null && num(c.budget) < 0))
      .sort((a, b) => num(a.amount) - num(b.amount)).slice(0, 8);
    const maxSpend = Math.max(1, ...spend.map((c) => Math.abs(num(c.amount))));
    const catList = spend.length ? `<ul class="hk-list">${spend.map((c) => {
      const used = Math.abs(num(c.amount)), budget = c.budget != null ? Math.abs(num(c.budget)) : null;
      const over = budget != null && used > budget;
      const pct = Math.min(100, (used / (budget || maxSpend)) * 100);
      return `<li class="hk-list__item"><div class="hk-list__main hkw-cat"><span class="hk-list__title">${esc(c.category)}</span>
        <span class="hk-meter" style="--_v: ${pct.toFixed(0)}" ${budget != null ? `data-level="${over ? "bad" : pct >= 80 ? "warn" : ""}"` : ""} role="meter" aria-label="${esc(c.category)} ${budget != null ? "예산 사용" : "지출 비중"}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}"></span>
        <span class="hk-list__meta">${budget != null ? (over ? `예산보다 ${esc(won(used - budget))} 더 썼습니다` : `예산 ${esc(won(budget))} 중 ${esc(won(budget - used))} 남음`) : "예산 없음"}</span></div>
        <span class="hkw-amount">${esc(won(used))}</span></li>`;
    }).join("")}</ul>` : '<p class="hk-text-muted hk-text-ui">이번 달 지출이 아직 없습니다.</p>';
    return pageHeader("홈", `${nw.as_of} 기준`, "") +
      (s.uncategorized ? banner("warning", `분류하지 않은 거래가 ${s.uncategorized}건 있습니다`, "거래 화면에서 분류를 고르거나, 도우미에게 규칙을 만들어 달라고 해 보세요.") : "") +
      `<div class="hk-grid hkw-keys">
        ${keyCard("순자산", nw.net_worth, deltaText(s.history))}${keyCard("자산", nw.assets)}${keyCard("부채", Math.abs(num(nw.liabilities)))}
        ${keyCard(`${monthLabel(cf.month)} 지출`, Math.abs(num(cf.expense)), `수입 ${won(cf.income)}`)}
      </div>
      <section class="hk-panel" aria-labelledby="nw-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="nw-t">순자산 추이</h2><span class="hk-text-muted hk-text-ui">월말 기준</span></div>
        ${lineChart(s.history.map((h) => ({ label: h.month.slice(2).replace("-", "."), value: h.net_worth })))}</section>
      <section class="hk-panel" aria-labelledby="cat-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="cat-t">이번 달 지출</h2><a class="hk-btn hk-btn--ghost hk-btn--sm" href="#/budget">예산 보기</a></div>${catList}</section>
      ${investPanel}${recPanel}
      <section class="hk-panel" aria-labelledby="recent-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="recent-t">최근 거래</h2><a class="hk-btn hk-btn--ghost hk-btn--sm" href="#/transactions">전체 보기</a></div>${txTable(s.recent)}</section>`;
  },
};

routes.accounts = {
  title: "계좌",
  async render() {
    const accts = await api("accounts");
    if (!accts.length) {
      return pageHeader("계좌", "은행, 카드, 증권, 코인, 연금, 부동산, 대출을 넣습니다.") +
        empty("wallet", "아직 계좌가 없습니다", "첫 계좌를 추가해 주세요. 시작 잔액을 넣으면 그 뒤 거래부터 기록하면 됩니다.",
          `<button class="hk-btn" type="button" data-action="add-account">계좌 추가</button>`);
    }
    const groups = {};
    for (const a of accts) (groups[a.kind] ||= []).push(a);
    const order = ["bank", "cash", "card", "brokerage", "crypto", "pension", "property", "loan", "other"];
    return pageHeader("계좌", "카드·대출 잔액이 음수면 갚을 돈입니다.",
      `<button class="hk-btn" type="button" data-action="add-transfer">${icon("swap", "hk-icon hk-icon--sm")}이체 기록</button><button class="hk-btn" type="button" data-action="add-account">계좌 추가</button>`) +
      order.filter((k) => groups[k]).map((k) => {
        const total = groups[k].reduce((s, a) => s + num(a.balance), 0);
        return `<section class="hk-panel" aria-labelledby="g-${k}"><div class="hk-panel__header"><h2 class="hk-panel__title" id="g-${k}">${KIND[k]}</h2><span class="hkw-amount hk-text-ui">${esc(won(total))}</span></div>
          <ul class="hk-list">${groups[k].map((a) => `<li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">${esc(a.name)}</span>
            <span class="hk-list__meta">${esc([a.institution, a.last_activity ? `마지막 거래 ${a.last_activity}` : "거래 없음"].filter(Boolean).join(" · "))}</span></div>
            <span class="hkw-amount ${num(a.balance) < 0 ? "hkw-neg" : ""}">${esc(won(a.balance))}</span>
            <div class="hk-reveal hk-cluster">${VALUED.has(a.kind) ? `<button class="hk-btn hk-btn--sm" type="button" data-valuation="${a.id}" data-name="${esc(a.name)}">평가액 기록</button>` : ""}
            <a class="hk-btn hk-btn--sm hk-btn--ghost" href="#/transactions?account=${a.id}">거래 보기</a></div></li>`).join("")}</ul></section>`;
      }).join("");
  },
  bind(el) {
    $$("[data-valuation]", el).forEach((b) => b.addEventListener("click", () => valuationDialog(b.dataset.valuation, b.dataset.name)));
  },
};

routes.transactions = {
  title: "거래",
  state: { limit: 100 },
  async render(params) {
    const st = this.state;
    const f = { account: params.get("account") || "", month: params.get("month") ?? thisMonth(), q: params.get("q") || "", uncategorized: params.get("uncategorized") === "1" };
    st.filters = f;
    const [accts, cats] = await Promise.all([api("accounts"), categories()]);
    if (!accts.length) return pageHeader("거래", "") + empty("list", "먼저 계좌를 추가해 주세요", "거래는 계좌에 기록합니다.", `<button class="hk-btn" type="button" data-action="add-account">계좌 추가</button>`);
    const range = f.month ? { start: `${f.month}-01`, end: `${f.month}-31` } : {};
    const res = await api("transactions?" + qs({ account: f.account, ...range, q: f.q, uncategorized: f.uncategorized ? "1" : "", limit: st.limit }));
    const sum = res.items.reduce((s, t) => s + (t.transfer_id ? 0 : num(t.amount)), 0);
    return pageHeader("거래", "분류를 바꾸면 바로 저장됩니다.",
      `<a class="hk-btn hk-btn--sm" href="#/suggest">분류 제안</a><button class="hk-btn hk-btn--sm" type="button" data-action="add-transfer">${icon("swap", "hk-icon hk-icon--sm")}이체 기록</button>`) +
      `<form class="hk-toolbar" role="search" id="tx-filter">
        <label class="hk-visually-hidden" for="f-q">거래처나 메모로 찾기</label><input class="hk-input" id="f-q" name="q" type="search" value="${esc(f.q)}" placeholder="거래처, 메모로 찾기">
        <div class="hk-select"><select name="account" aria-label="계좌">${accountOptions(accts, f.account, "모든 계좌")}</select></div>
        <label class="hk-visually-hidden" for="f-month">월</label><input class="hk-input" id="f-month" name="month" type="month" value="${esc(f.month)}" style="flex-basis: 10rem">
        <label class="hk-check"><input type="checkbox" name="uncategorized" value="1" ${f.uncategorized ? "checked" : ""}>미분류만</label>
      </form>
      <section class="hk-panel" aria-labelledby="tx-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="tx-t">${f.month ? esc(monthLabel(f.month)) : "전체 기간"} 거래 ${res.items.length}${res.more ? "+" : ""}건</h2><span class="hk-text-ui hk-text-muted">이체 뺀 합계 ${esc(signedWon(sum))}</span></div>
        ${txTable(res.items, { editable: true, cats })}
        ${res.more ? `<div class="hk-actions"><button class="hk-btn" type="button" data-more>더 보기</button></div>` : ""}</section>`;
  },
  bind(el) {
    const form = $("#tx-filter", el);
    if (form) {
      const apply = () => {
        const d = Object.fromEntries(new FormData(form));
        this.state.limit = 100;
        location.hash = "#/transactions?" + qs({ ...d, month: d.month ?? "" }).replace(/(^|&)month=(&|$)/, "$1month=$2");
      };
      form.addEventListener("change", apply);
      form.addEventListener("submit", (e) => { e.preventDefault(); apply(); });
    }
    $("[data-more]", el)?.addEventListener("click", () => { this.state.limit += 100; refresh(); });
    $$("[data-cat]", el).forEach((s) => s.addEventListener("change", async () => {
      try {
        await api("tools/set_transaction_category", { transaction_id: Number(s.dataset.cat), category: s.value ? Number(s.value) : "" });
        toast("분류를 바꿨습니다.");
      } catch (e) { toast(e.message); refresh(); }
    }));
    $$("[data-del]", el).forEach((b) => b.addEventListener("click", () =>
      confirmDialog("거래를 지울까요?", "이체라면 짝 거래도 같이 지워집니다. 지운 기록은 변경 기록에 남습니다.", "삭제", async () => {
        await api("tools/delete_transaction", { transaction_id: Number(b.dataset.del) });
        toast("거래를 지웠습니다.");
        refresh();
      })));
  },
};

routes.import = {
  title: "가져오기",
  state: {},
  async render() {
    const [accts, presets] = await Promise.all([api("accounts"), api("csv-presets")]);
    if (!accts.length) return pageHeader("가져오기", "") + empty("upload", "먼저 계좌를 추가해 주세요", "CSV는 계좌 하나에 넣습니다.", `<button class="hk-btn" type="button" data-action="add-account">계좌 추가</button>`);
    const st = this.state;
    st.presets = presets;
    const cols = st.preview?.columns || [];
    const colOpts = (sel, blank = "없음") => `<option value="">${blank}</option>` + cols.map((c) => `<option ${c === sel ? "selected" : ""}>${esc(c)}</option>`).join("");
    const guess = (re) => cols.find((c) => re.test(c)) || "";
    const m = st.mapping ||= {};
    if (cols.length && !m.date) {
      m.date = guess(/일자|일시|날짜|거래일|이용일|date/i);
      m.payee = guess(/적요|가맹점|거래처|내용|상호|payee|description/i);
      m.outflow = guess(/출금|찾으신|지급/i); m.inflow = guess(/입금|맡기신/i);
      m.amount = m.outflow || m.inflow ? "" : guess(/금액|amount/i);
      m.memo = guess(/메모|비고|memo/i);
      m.mode = m.amount ? "single" : "split";
    }
    const previewTable = st.preview ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr>${cols.map((c) => `<th scope="col">${esc(c)}</th>`).join("")}</tr></thead><tbody>${st.preview.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : "";
    return pageHeader("가져오기", "은행·카드 사이트에서 내려받은 CSV를 넣습니다. 같은 파일을 다시 넣어도 겹치지 않습니다.") +
      `<section class="hk-panel" aria-labelledby="im1"><h2 class="hk-panel__title" id="im1">1. 파일 고르기</h2>
        <form id="im-file" class="hk-stack">
          ${presets.length ? field("im-preset", "저장한 양식", select("im-preset", "preset", `<option value="">양식 없이 직접 맞추기</option>` + presets.map((p) => `<option ${p.name === st.preset ? "selected" : ""}>${esc(p.name)}</option>`).join("")), "고르면 계좌, 건너뛸 줄, 열 맞춤이 채워집니다.") : ""}
          ${field("im-account", "넣을 계좌", select("im-account", "account", accountOptions(accts, st.account)))}
          ${field("im-csv", "CSV 파일", `<input class="hkw-file" id="im-csv" name="file" type="file" accept=".csv,text/csv" required>`, st.fileName ? `고른 파일: ${st.fileName}` : "엑셀 파일은 CSV로 저장한 뒤 올려 주세요.")}
          <div class="hkw-mapping">
            ${field("im-skip", "위에서 건너뛸 줄", input("im-skip", "skip_rows", `type="number" min="0" max="50" value="${esc(st.skip_rows || 0)}"`), "제목 줄 위에 안내 문구가 있으면 그 줄 수")}
            ${field("im-enc", "글자 인코딩", select("im-enc", "encoding", [["", "자동 (UTF-8 또는 CP949)"], ["utf-8-sig", "UTF-8"], ["cp949", "CP949 (한국 은행 기본)"]].map(([v, t]) => `<option value="${v}" ${v === (st.encoding || "") ? "selected" : ""}>${t}</option>`).join("")))}
          </div>
          <div class="hk-actions"><button class="hk-btn" type="submit">열 읽기</button></div>
        </form></section>
      ${st.preview ? `<section class="hk-panel" aria-labelledby="im2"><h2 class="hk-panel__title" id="im2">2. 열 맞추기</h2>
        <form id="im-map" class="hk-stack">
          <div class="hkw-mapping">
            ${field("m-date", "날짜", select("m-date", "date", colOpts(m.date, "골라 주세요"), "required"))}
            ${field("m-payee", "거래처", select("m-payee", "payee", colOpts(m.payee)))}
            ${field("m-memo", "메모", select("m-memo", "memo", colOpts(m.memo)))}
          </div>
          <div class="hk-field"><span class="hk-label">금액 열</span><fieldset class="hk-segmented" aria-label="금액 열">
            <label><input type="radio" name="mode" value="split" ${m.mode !== "single" ? "checked" : ""}>출금·입금 따로</label>
            <label><input type="radio" name="mode" value="single" ${m.mode === "single" ? "checked" : ""}>금액 한 열</label></fieldset></div>
          <div class="hkw-mapping">${m.mode === "single"
            ? field("m-amount", "금액", select("m-amount", "amount", colOpts(m.amount, "골라 주세요"))) +
              `<label class="hk-check"><input type="checkbox" name="negate" value="1" ${m.negate ? "checked" : ""}>사용액이 양수로 적혀 있음 (카드 명세서)</label>`
            : field("m-out", "출금", select("m-out", "outflow", colOpts(m.outflow))) + field("m-in", "입금", select("m-in", "inflow", colOpts(m.inflow)))}</div>
          ${previewTable}
          ${field("m-save", "이 맞춤을 양식으로 저장 (선택)", input("m-save", "save_as", `value="${esc(st.saveAs || "")}" placeholder="예: 국민은행 입출금"`), "이름을 넣고 가져오면 다음부터 양식만 고르면 됩니다.")}
          <div data-result>${st.result ? st.result : ""}</div>
          <div class="hk-actions"><button class="hk-btn" type="button" data-dry>미리 확인</button><button class="hk-btn hk-btn--primary" type="submit">가져오기</button></div>
        </form></section>` : ""}`;
  },
  bind(el) {
    const st = this.state;
    $("#im-preset", el)?.addEventListener("change", (e) => {
      const p = (st.presets || []).find((x) => x.name === e.target.value);
      st.preset = e.target.value;
      if (!p) return;
      if (p.account != null) { const opt = [...$("#im-account", el).options].find((o) => o.value === String(p.account) || o.textContent === String(p.account)); if (opt) $("#im-account", el).value = opt.value; }
      $("#im-skip", el).value = p.skip_rows || 0;
      $("#im-enc", el).value = p.encoding || "";
      st.mapping = { ...p.mapping, mode: p.mapping.amount ? "single" : "split" };
      st.saveAs = p.name;
    });
    $("#im-file", el)?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const file = fd.get("file");
      if (!file || !file.size) { toast("CSV 파일을 골라 주세요."); return; }
      if (file.size > 5 * 1024 * 1024) { toast("파일이 5MB보다 큽니다."); return; }
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      const keep = st.preset && st.mapping && st.mapping.date ? st.mapping : {};
      Object.assign(st, { data: btoa(bin), fileName: file.name, account: fd.get("account"), skip_rows: fd.get("skip_rows"), encoding: fd.get("encoding"), mapping: keep, result: "" });
      try {
        st.preview = await api("import/preview", { data: st.data, skip_rows: Number(st.skip_rows || 0), encoding: st.encoding });
      } catch (err) { st.preview = null; st.result = ""; toast(err.message); }
      refresh();
    });
    const map = $("#im-map", el);
    if (!map) return;
    const read = () => {
      const d = Object.fromEntries(new FormData(map));
      Object.assign(st.mapping, d, { negate: d.negate === "1" });
      if (d.mode === "single") { st.mapping.outflow = st.mapping.inflow = ""; } else { st.mapping.amount = ""; st.mapping.negate = false; }
      st.account = $("#im-account", el).value;
    };
    map.addEventListener("change", (e) => { if (e.target.name === "mode") { read(); refresh(); } else read(); });
    const run = async (dry) => {
      read();
      try {
        st.saveAs = $("#m-save", el)?.value.trim() || "";
        const r = await api("import", { account: Number(st.account), data: st.data, skip_rows: Number(st.skip_rows || 0), encoding: st.encoding, mapping: st.mapping, dry_run: dry, ...(st.saveAs && !dry ? { save_as: st.saveAs } : {}) });
        const errs = r.error_count ? `읽지 못한 줄 ${r.error_count}개: ${r.errors.slice(0, 3).join(", ")}` : "";
        st.result = dry
          ? banner("info", `${r.rows}줄 중 새 거래 ${r.new}건, 이미 있는 거래 ${r.duplicates}건입니다`, errs || "문제없으면 「가져오기」를 눌러 주세요.")
          : banner(r.error_count ? "warning" : "success", `새 거래 ${r.new}건을 넣었습니다`, `자동 분류 ${r.categorized}건, 이미 있던 거래 ${r.duplicates}건은 건너뛰었습니다. ${errs}`);
        if (!dry) { toast(`거래 ${r.new}건을 가져왔습니다.`); }
      } catch (err) { st.result = banner("danger", "가져오지 못했습니다", err.message); }
      $("[data-result]", el).innerHTML = st.result;
    };
    $("[data-dry]", map).addEventListener("click", () => run(true));
    map.addEventListener("submit", (e) => { e.preventDefault(); run(false); });
  },
};

routes.budget = {
  title: "예산",
  async render(params) {
    const month = params.get("month") || thisMonth();
    const [cf, cats] = await Promise.all([api("cashflow?" + qs({ month })), categories()]);
    const byName = Object.fromEntries(cf.categories.map((c) => [c.category, c]));
    const spent = (c) => Math.abs(num(byName[c.name]?.amount)) + (byName[c.name]?.budget != null ? 0.5 : 0);
    const exp = cats.filter((c) => c.kind === "expense").sort((a, b) => spent(b) - spent(a));
    const rows = exp.map((c) => {
      const r = byName[c.name] || {};
      const used = Math.abs(num(r.amount)), budget = r.budget != null ? Math.abs(num(r.budget)) : null;
      const left = budget != null ? budget - used : null;
      return `<tr><td>${esc(c.name)}</td><td class="hk-num"><span class="hkw-amount">${esc(won(used))}</span></td>
        <td class="hk-num"><label class="hk-visually-hidden" for="b-${c.id}">${esc(c.name)} 예산</label><input class="hk-input" id="b-${c.id}" data-budget="${c.id}" inputmode="numeric" value="${budget != null ? esc(nf.format(budget)) : ""}" placeholder="없음" style="max-inline-size: 9rem; text-align: end"></td>
        <td class="hk-num">${left == null ? '<span class="hk-text-muted">-</span>' : left < 0 ? `<span class="hk-badge hk-badge--danger">${esc(won(-left))} 초과</span>` : `<span class="hkw-amount">${esc(won(left))}</span>`}</td></tr>`;
    }).join("");
    const unc = byName["미분류 지출"];
    return pageHeader("예산", "예산 칸에 금액을 넣고 다른 칸으로 옮기면 저장됩니다.") +
      `<form class="hk-toolbar" id="b-month"><label class="hk-visually-hidden" for="bm">월</label><input class="hk-input" id="bm" name="month" type="month" value="${esc(month)}" style="flex-basis: 10rem"></form>
      <div class="hk-grid hkw-keys">${keyCard("수입", cf.income)}${keyCard("지출", Math.abs(num(cf.expense)))}${keyCard("남은 돈", cf.net)}</div>
      ${unc ? banner("warning", `분류하지 않은 지출 ${won(Math.abs(num(unc.amount)))}`, "거래 화면에서 분류해야 예산에 잡힙니다.") : ""}
      <section class="hk-panel" aria-labelledby="bt"><div class="hk-panel__header"><h2 class="hk-panel__title" id="bt">${esc(monthLabel(month))} 분류별 지출</h2></div>
        <div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">분류</th><th scope="col" class="hk-num">쓴 돈</th><th scope="col" class="hk-num">예산</th><th scope="col" class="hk-num">남음</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  },
  bind(el, params) {
    $("#b-month", el)?.addEventListener("change", (e) => { location.hash = "#/budget?month=" + e.target.value; });
    const month = params.get("month") || thisMonth();
    $$("[data-budget]", el).forEach((inp) => inp.addEventListener("change", async () => {
      const v = inp.value.replace(/[^\d]/g, "");
      if (!v) return;
      try {
        await api("tools/set_budget", { month, category: Number(inp.dataset.budget), amount: -Number(v) });
        toast("예산을 저장했습니다.");
        refresh();
      } catch (e) { toast(e.message); }
    }));
  },
};

const investMode = () => localStorage.getItem("hkw-invest-mode") || "real";
routes.invest = {
  title: "투자",
  async render(params) {
    const mode = params.get("mode") || investMode();
    localStorage.setItem("hkw-invest-mode", mode);
    const paper = mode === "paper";
    // 내 투자에서는 계좌(토스증권, 업비트…)를 골라 그 계좌만 볼 수 있다. 고른 계좌는 이 기기에 기억한다.
    if (params.has("account")) localStorage.setItem("hkw-invest-account", params.get("account"));
    const accountSel = paper ? "" : (params.get("account") ?? localStorage.getItem("hkw-invest-account") ?? "");
    // 모의투자는 프로필(가상 계좌 묶음)을 고른다. 고른 프로필은 이 기기에 기억한다.
    if (paper && params.has("account")) localStorage.setItem("hkw-paper-profile", params.get("account"));
    const profSel = paper ? (params.get("account") ?? localStorage.getItem("hkw-paper-profile") ?? "") : "";
    paperProfile = profSel;
    const aq = (paper ? profSel : accountSel) ? `&account=${encodeURIComponent(paper ? profSel : accountSel)}` : "";
    const [p, trades, hist, accts, fees, risk, reb, sigs, profs] = await Promise.all([api(`portfolio?mode=${mode}${aq}`), api(`invest/trades?mode=${mode}&limit=20${aq}`),
      api(`invest/history?mode=${mode}&days=180${aq}`), mode === "real" ? api("accounts") : Promise.resolve([]), api("fees"),
      paper ? Promise.resolve(null) : api(`risk?${aq.slice(1)}`).catch(() => null),
      paper ? Promise.resolve(null) : api(`rebalance?${aq.slice(1)}`).catch(() => null),
      paper ? Promise.resolve(null) : api("signals").catch(() => null),
      paper ? api("paper/profiles").catch(() => []) : Promise.resolve(null)]);
    const seg = `<fieldset class="hk-segmented" aria-label="투자 모드"><label><input type="radio" name="invmode" value="real" ${paper ? "" : "checked"}>내 투자</label><label><input type="radio" name="invmode" value="paper" ${paper ? "checked" : ""}>모의투자</label></fieldset>`;
    const invAccts = accts.filter((a) => ["brokerage", "crypto", "pension"].includes(a.kind));
    const acctSeg = paper || invAccts.length < 1 ? "" : `<fieldset class="hk-segmented" aria-label="계좌"><label><input type="radio" name="invacct" value="" ${accountSel ? "" : "checked"}>전체</label>${invAccts.map((a) => `<label><input type="radio" name="invacct" value="${a.id}" ${String(a.id) === String(accountSel) ? "checked" : ""}>${esc(a.name)}</label>`).join("")}</fieldset>`;
    invCtx = { reb, sigs, items: p.items };
    const profSeg = !paper || !profs || profs.length < 2 ? "" : `<fieldset class="hk-segmented" aria-label="모의투자 프로필">${profs.map((x) => `<label><input type="radio" name="paprof" value="${x.id}" ${String(x.id) === String(profSel || 0) ? "checked" : ""}>${esc(x.name)}</label>`).join("")}</fieldset>`;
    const actions = paper
      ? `<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-inv="order">모의 주문</button><button class="hk-btn hk-btn--sm" type="button" data-inv="profile">프로필 만들기</button>${profSel && profSel !== "0" ? '<button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-inv="profile-del">이 프로필 지우기</button>' : ""}<button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-inv="reset">다시 시작</button>`
      : `<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-inv="trade">거래 기록</button><button class="hk-btn hk-btn--sm" type="button" data-inv="holding">보유 맞추기</button><button class="hk-btn hk-btn--sm" type="button" data-inv="sync">잔고 가져오기</button>`;
    const cards = paper
      ? `${keyCard("총자산 (가상)", p.total, `시작 ${won(p.start)}`)}<div class="hk-card"><p class="hk-card__meta">수익률</p><p class="hk-card__value">${pctCell(p.total_return_pct)}</p><p class="hk-text-ui hk-text-muted">실현 손익 ${esc(signedWon(p.realized))}</p></div>${keyCard("현금", p.cash, "주문할 수 있는 가상 현금")}${keyCard("보유 평가", p.value, `평가 손익 ${signedWon(p.pnl)}`)}`
      : `${keyCard("평가금액", p.value, `원금 ${won(p.cost)}${num(p.cash_total) ? ` · 예수금 ${won(p.cash_total)}` : ""}`)}${keyCard("평가 손익", p.pnl, p.pnl_pct == null ? "" : `${num(p.pnl_pct) > 0 ? "+" : ""}${p.pnl_pct}%`)}${keyCard("오늘 등락", p.day_change, "")}${keyCard("실현 손익·배당", p.realized, "")}`;
    const rows = p.items.map((it) => `<tr><td class="hkw-name"><b>${esc(it.name)}</b><div class="hk-text-muted hk-text-caption">${esc(it.symbol)} · ${esc(MARKET[it.market])}${paper ? "" : ` · ${esc(it.account)}`}</div></td>
      <td class="hk-num">${esc(qtyText(it.qty))}</td><td class="hk-num">${esc(won(it.avg_cost))}</td>
      <td class="hk-num">${it.price == null ? '<span class="hk-badge" data-status="attention">시세 없음</span>' : `${esc(won(it.price))}<div>${pctCell(it.change_pct)}</div>`}</td>
      <td class="hk-num"><b>${esc(won(it.value))}</b><div class="hk-text-muted hk-text-caption">${it.weight}%</div></td>
      <td class="hk-num">${amountCell(it.pnl)}<div>${pctCell(it.pnl_pct)}</div></td>
      <td class="hkw-table-actions"><div class="hk-cluster"><button class="hk-btn hk-btn--sm" type="button" data-row="buy" data-sym="${esc(it.symbol)}" data-acc="${it.account_id}">매수</button><button class="hk-btn hk-btn--sm" type="button" data-row="sell" data-sym="${esc(it.symbol)}" data-acc="${it.account_id}" data-qty="${esc(it.qty)}">매도</button></div></td></tr>`).join("");
    const holdings = p.items.length ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">종목</th><th scope="col" class="hk-num">수량</th><th scope="col" class="hk-num">평균 단가</th><th scope="col" class="hk-num">현재가</th><th scope="col" class="hk-num">평가금액·비중</th><th scope="col" class="hk-num">손익</th><th scope="col"><span class="hk-visually-hidden">주문</span></th></tr></thead><tbody>${rows}</tbody></table></div>`
      : paper ? '<p class="hk-text-muted hk-text-ui">아직 산 종목이 없습니다. 「모의 주문」으로 KRW-BTC, 005930(삼성전자), AAPL처럼 사 보세요.</p>'
        : '<p class="hk-text-muted hk-text-ui">아직 등록한 종목이 없습니다. 「보유 맞추기」로 증권사 화면의 수량과 평균 단가를 적거나, 관리 → 연결에 키를 넣고 「잔고 가져오기」를 눌러 보세요.</p>';
    const SIDE = { buy: "매수", sell: "매도", dividend: "배당", snapshot: "보유 맞춤" };
    const trows = trades.map((t) => `<tr><td>${esc(t.date)}</td><td>${esc(SIDE[t.side] || t.side)}</td><td>${esc(t.symbol)}${paper ? "" : `<div class="hk-text-muted hk-text-caption">${esc(t.account || "")}</div>`}</td>
      <td class="hk-num">${t.side === "dividend" ? "-" : esc(qtyText(t.qty))}</td><td class="hk-num">${esc(won(t.price))}</td><td class="hk-num">${t.side === "snapshot" ? "-" : amountCell(t.amount)}</td>
      <td class="hk-num">${t.realized == null ? "-" : amountCell(t.realized)}</td>${paper ? "" : `<td class="hkw-table-actions"><button class="hk-btn hk-btn--icon hk-btn--sm hk-btn--ghost" type="button" data-deltrade="${esc(t.id)}" aria-label="${esc(t.date)} ${esc(t.symbol)} 거래 지우기">${icon("trash")}</button></td>`}</tr>`).join("");
    const mk = Object.entries(p.by_market || {}).map(([k, v]) => `<li class="hk-list__item"><div class="hk-list__main hkw-cat"><span class="hk-list__title">${esc(MARKET[k] || k)}</span>
      <span class="hk-meter" style="--_v: ${p.value ? (num(v) / num(p.value) * 100).toFixed(0) : 0}" role="meter" aria-label="${esc(MARKET[k])} 비중" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.value ? (num(v) / num(p.value) * 100).toFixed(0) : 0}"></span></div><span class="hkw-amount">${esc(won(v))}</span></li>`).join("");
    const rate = (r) => `${(num(r) * 100).toFixed(4).replace(/\.?0+$/, "")}%`;
    const SRC = (s) => s === "api" ? '<span class="hk-badge" data-status="success">내 계좌 API</span>' : s === "manual" ? '<span class="hk-badge" data-status="info">직접 고침</span>' : '<span class="hk-badge">회사 기본값</span>';
    const instOf = (k) => fees.institutions.find((i) => i.key === k);
    const feePanel = paper
      ? `<section class="hk-panel" aria-labelledby="iv-f"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-f">수수료 기준</h2></div>
        <p class="hk-panel__desc">모의 주문은 고른 회사의 기본 수수료와 매도 세금을 뺍니다.</p>
        <div class="hkw-mapping">${Object.entries(fees.paper).map(([m, v]) => field(`pf-${m}`, `${MARKET[m]} · ${rate(v.rate)}${num(v.tax) ? ` + 매도세 ${rate(v.tax)}` : ""}`,
          select(`pf-${m}`, m, fees.institutions.filter((i) => i.fees[m] != null && i.key !== "other").map((i) => `<option value="${i.key}" ${i.key === v.institution ? "selected" : ""}>${esc(i.label)} ${rate(i.fees[m])}</option>`).join(""), `data-paperfee="${m}"`))).join("")}</div></section>`
      : `<section class="hk-panel" aria-labelledby="iv-f"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-f">수수료·세금</h2><span class="hk-text-caption hk-text-muted">${esc(fees.as_of)} 확인</span></div>
        <p class="hk-panel__desc">거래 기록에서 수수료·세금을 비우면 아래 요율로 계산합니다. 연결한 곳은 내 계좌의 실제 요율을 API로 받아 맞춥니다. 이벤트·쿠폰으로 다르면 고쳐 주세요.</p>
        ${fees.accounts.length ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">계좌</th><th scope="col">시장</th><th scope="col" class="hk-num">매매 수수료</th><th scope="col" class="hk-num">매도 세금</th><th scope="col">출처</th><th scope="col"><span class="hk-visually-hidden">작업</span></th></tr></thead><tbody>
        ${fees.accounts.flatMap((a) => a.fees.map((f, i) => `<tr><td>${i === 0 ? `<b>${esc(a.name)}</b><div class="hk-text-muted hk-text-caption">${esc(a.institution_label || "회사 미지정")}</div>` : '<span class="hk-visually-hidden">' + esc(a.name) + "</span>"}</td>
          <td>${esc(f.label)}</td><td class="hk-num"><b>${rate(f.rate)}</b></td><td class="hk-num">${num(f.tax) ? rate(f.tax) : "-"}</td>
          <td>${SRC(f.source)}${f.note ? `<div class="hk-text-muted hk-text-caption">${esc(f.note)}</div>` : !a.institution ? '<div class="hk-text-muted hk-text-caption">계좌 회사를 정하면 그 회사 요율을 씁니다</div>' : ""}</td>
          <td class="hkw-table-actions"><div class="hk-cluster"><button class="hk-btn hk-btn--sm" type="button" data-fee="${a.account_id}" data-market="${f.market}" data-rate="${esc(f.rate)}" data-name="${esc(a.name)}">고치기</button>${f.source === "manual" ? `<button class="hk-btn hk-btn--sm hk-btn--ghost" type="button" data-feereset="${a.account_id}" data-market="${f.market}">되돌리기</button>` : ""}</div></td></tr>`)).join("")}
        </tbody></table></div>` : '<p class="hk-text-muted hk-text-ui">증권·코인 계좌를 추가하면 계좌별 수수료가 여기 나옵니다.</p>'}
        <details class="hkw-details"><summary>증권사·거래소 기본 수수료 보기</summary>
          <div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">회사</th><th scope="col" class="hk-num">국내</th><th scope="col" class="hk-num">미국</th><th scope="col" class="hk-num">코인</th><th scope="col">메모</th></tr></thead><tbody>
          ${fees.institutions.filter((i) => i.key !== "other").map((i) => `<tr><td><b>${esc(i.label)}</b>${i.api ? ' <span class="hk-badge">연결 가능</span>' : ""}</td>
            ${["kr", "us", "crypto"].map((m) => `<td class="hk-num">${i.fees[m] == null ? "-" : rate(i.fees[m])}</td>`).join("")}
            <td class="hk-text-caption hkw-wrap">${i.verified ? "" : '<span class="hk-badge" data-status="attention">확인 필요</span> '}${esc(i.note)}${i.source.startsWith("http") ? ` <a href="${esc(i.source)}" target="_blank" rel="noopener noreferrer">출처</a>` : i.source ? ` (${esc(i.source)})` : ""}</td></tr>`).join("")}
          </tbody></table></div>
          <p class="hk-help">매도 세금: ${fees.taxes.map((t) => `${esc(MARKET[t.market])} ${esc(t.label)} ${rate(t.rate)} — ${esc(t.note)}`).join(" / ")}. 환전 스프레드는 미국 주식을 사고팔 때 한 번 환전하는 비용입니다. 회사와 이벤트마다 달라서 기본은 0이니 앱의 환전 안내를 보고 「고치기」로 넣어 주세요.</p>
        </details></section>`;
    return pageHeader("투자", paper ? "가상 현금으로 지금 시세에 사고팝니다. 수수료와 세금을 빼고, 실제 돈은 움직이지 않습니다."
      : "내 증권·코인 계좌의 보유 종목입니다. 주문은 내지 않고 기록만 합니다. 평가액은 10분마다 계좌와 순자산에 반영됩니다.", actions) +
      `<div class="hk-cluster">${seg}${acctSeg}${profSeg}</div>` +
      (paper && profs && profs.length > 1 ? `<section class="hk-panel" aria-labelledby="iv-pf"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-pf">프로필 비교</h2><span class="hk-text-caption hk-text-muted">같은 가상 체결로 방식만 다르게 돌린 결과입니다</span><button class="hk-btn hk-btn--sm" type="button" data-inv="profile-bt">과거로 돌려 비교</button></div>
        <div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">프로필</th><th scope="col" class="hk-num">직접 거래 평가</th><th scope="col" class="hk-num">수익률</th><th scope="col">봇</th><th scope="col" class="hk-num">봇 수익률</th></tr></thead><tbody>${profs.map((x) => `<tr><td><a href="#/invest?mode=paper&account=${x.id}"><b>${esc(x.name)}</b></a><div class="hk-text-caption hk-text-muted">${x.strategy ? esc(x.strategy) + " " + esc(Object.entries(x.params).map(([k, v]) => `${k}=${v}`).join(",")) : "전략 없음"}</div></td>
          <td class="hk-num">${esc(won(x.manual.total))}</td><td class="hk-num">${pctCell(x.manual.return_pct)}</td>
          <td>${x.bots.count ? `${x.bots.count}개 · 보유 ${x.bots.holding} · 거래 ${x.bots.closed_trades}` : '<span class="hk-text-muted">없음</span>'}</td><td class="hk-num">${x.bots.krw_return_pct == null ? "-" : pctCell(x.bots.krw_return_pct)}</td></tr>`).join("")}</tbody></table></div></section>` : "") + (p.errors.length ? banner("warning", "일부 시세를 받지 못했습니다", p.errors.join(" / ")) : "") +
      `<div class="hk-grid hkw-keys">${cards}</div>` +
      (hist.length >= 2 ? `<section class="hk-panel" aria-labelledby="iv-h"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-h">평가액 추이</h2></div>${lineChart(hist.map((h) => ({ label: h.date.slice(5).replace("-", "."), value: h.value })))}</section>` : "") +
      (risk && risk.findings.length ? `<section class="hk-panel" aria-labelledby="iv-k"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-k">위험 점검</h2><span class="hk-text-caption hk-text-muted">판단을 돕는 규칙일 뿐 매매 권유가 아닙니다</span></div>
        <ul class="hk-list">${risk.findings.map((f) => `<li class="hk-list__item"><span class="hk-badge" data-status="${f.level === "danger" ? "error" : f.level === "warning" ? "attention" : "idle"}">${f.level === "danger" ? "위험" : f.level === "warning" ? "주의" : "참고"}</span>
          <div class="hk-list__main"><span class="hk-list__title">${esc(f.title)}</span><span class="hk-list__meta">${esc(f.text)}</span></div></li>`).join("")}</ul></section>` : "") +
      (sigs ? `<section class="hk-panel" aria-labelledby="iv-s"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-s">매매 신호</h2><span class="hk-text-caption hk-text-muted">참고용이고 주문은 나가지 않습니다. 새 신호는 알림으로도 갑니다</span><button class="hk-btn hk-btn--sm" type="button" data-inv="signal-cfg">신호 설정</button></div>
        ${sigs.items.length ? "" : '<p class="hk-text-muted hk-text-ui">보유 종목이 없습니다. 「신호 설정」에서 지켜볼 종목을 넣을 수 있습니다.</p>'}<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">종목</th><th scope="col">지금 상태</th><th scope="col">마지막 신호</th></tr></thead><tbody>${sigs.items.map((x) => `<tr><td><b>${esc(x.name)}</b><div class="hk-text-caption hk-text-muted">${esc(x.symbol)}${x.held ? "" : " · 지켜보는 중"}</div></td>
          <td>${x.error ? `<span class="hk-text-muted">${esc(x.error)}</span>` : `<span class="hk-badge" data-status="${x.in_position ? "success" : "idle"}">${x.in_position ? "진입 상태" : "청산 상태"}</span>`}</td>
          <td>${x.last_signal ? `${esc(x.last_signal.date)} ${x.last_signal.action === "ENTER" ? "진입" : "청산"} 신호 ${x.fresh ? '<span class="hk-badge" data-status="attention">새 신호</span>' : ""}<div class="hk-text-caption hk-text-muted">${esc(x.last_signal.reason)}</div>` : '<span class="hk-text-muted">-</span>'}</td></tr>`).join("")}</tbody></table></div></section>` : "") +
      (reb ? `<section class="hk-panel" aria-labelledby="iv-r"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-r">리밸런싱</h2><span class="hk-text-caption hk-text-muted">제안일 뿐 주문이 아닙니다</span><button class="hk-btn hk-btn--sm" type="button" data-inv="rebalance-cfg">목표 정하기</button></div>
        ${reb.plan.has_targets ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">종목</th><th scope="col" class="hk-num">지금</th><th scope="col" class="hk-num">목표</th><th scope="col" class="hk-num">벗어남</th><th scope="col">맞추려면</th></tr></thead><tbody>${reb.plan.items.map((r) => `<tr><td><b>${esc(r.name)}</b><div class="hk-text-caption hk-text-muted">${esc(r.symbol)}</div></td><td class="hk-num">${esc(r.current_pct)}%</td><td class="hk-num">${esc(r.target_pct)}%</td><td class="hk-num">${num(r.drift_pct) > 0 ? "+" : ""}${esc(r.drift_pct)}%p</td>
          <td>${r.action === "hold" ? `<span class="hk-text-muted">${esc(r.note || "그대로")}</span>` : `<b>${r.action === "buy" ? "매수" : "매도"} ${esc(r.qty)}</b> · ${esc(won(r.amount))}<div class="hk-text-caption hk-text-muted">수수료 ${esc(won(r.fee))}${num(r.tax) ? ` · 세금 ${esc(won(r.tax))}` : ""}</div>`}</td></tr>`).join("")}</tbody></table></div>
        ${num(reb.plan.cash_short) > 0 ? `<p class="hk-text-caption hk-text-muted">매수에 쓸 돈이 ${esc(won(reb.plan.cash_short))} 모자랍니다(매도 대금과 예수금을 합쳐도).</p>` : ""}
        ${reb.plan.unmanaged.length ? `<p class="hk-text-caption hk-text-muted">목표가 없는 종목: ${reb.plan.unmanaged.map((u) => `${esc(u.name)} ${esc(u.current_pct)}%`).join(", ")}</p>` : ""}`
        : '<p class="hk-text-muted hk-text-ui">목표 비중이 없습니다. 「목표 정하기」를 누르거나, 연결한 AI 앱에 「삼성전자 30%, AAPL 20%를 목표로 정해줘」라고 하면 됩니다.</p>'}</section>` : "") +
      (!paper && !accountSel && p.by_account && p.by_account.length > 1 ? `<section class="hk-panel" aria-labelledby="iv-a"><h2 class="hk-panel__title" id="iv-a">계좌별</h2><div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">계좌</th><th scope="col" class="hk-num">종목 평가</th><th scope="col" class="hk-num">예수금</th><th scope="col" class="hk-num">합계</th><th scope="col" class="hk-num">손익</th></tr></thead><tbody>${p.by_account.map((a) => `<tr><td><a href="#/invest?mode=real&account=${a.account_id}"><b>${esc(a.account)}</b></a><div class="hk-text-caption hk-text-muted">${a.count}종목</div></td><td class="hk-num">${esc(won(a.value))}</td><td class="hk-num">${esc(won(a.cash))}</td><td class="hk-num"><b>${esc(won(a.total))}</b></td><td class="hk-num">${amountCell(a.pnl)}<div>${pctCell(a.pnl_pct)}</div></td></tr>`).join("")}</tbody></table></div></section>` : "") +
      `<section class="hk-panel" aria-labelledby="iv-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-t">보유 종목 ${p.items.length}개</h2><button class="hk-btn hk-btn--ghost hk-btn--sm" type="button" data-inv="quote">시세 찾기</button></div>${holdings}</section>` +
      (mk ? `<section class="hk-panel" aria-labelledby="iv-m"><h2 class="hk-panel__title" id="iv-m">시장별 비중</h2><ul class="hk-list">${mk}</ul></section>` : "") +
      `<section class="hk-panel" aria-labelledby="iv-r"><div class="hk-panel__header"><h2 class="hk-panel__title" id="iv-r">최근 거래</h2></div>${trades.length ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">날짜</th><th scope="col">구분</th><th scope="col">종목</th><th scope="col" class="hk-num">수량</th><th scope="col" class="hk-num">가격</th><th scope="col" class="hk-num">금액</th><th scope="col" class="hk-num">실현 손익</th>${paper ? "" : '<th scope="col"><span class="hk-visually-hidden">작업</span></th>'}</tr></thead><tbody>${trows}</tbody></table></div>` : '<p class="hk-text-muted hk-text-ui">거래가 없습니다.</p>'}</section>` +
      feePanel +
      (paper ? "" : `<p class="hk-help">${accts.filter((a) => ["brokerage", "crypto", "pension"].includes(a.kind)).length ? "" : "먼저 「계좌」에서 증권이나 코인 계좌를 추가해 주세요. "}종목 표기: 코인 KRW-BTC, 국내 주식 005930, 해외 주식 AAPL. 해외 주식은 달러 시세에 환율을 곱해 원화로 봅니다.</p>`);
  },
  bind(el, params) {
    const mode = params.get("mode") || investMode();
    $$('input[name="invmode"]', el).forEach((r) => r.addEventListener("change", () => { location.hash = "#/invest?mode=" + r.value; }));
    $$('input[name="invacct"]', el).forEach((r) => r.addEventListener("change", () => { location.hash = `#/invest?mode=real&account=${r.value}`; }));
    const on = (sel, fn) => $$(sel, el).forEach((b) => b.addEventListener("click", () => fn(b)));
    on('[data-inv="order"]', () => tradeDialog("paper", "buy"));
    $$("[data-paperfee]", el).forEach((sel) => sel.addEventListener("change", async () => {
      try { await api("fees/paper", { market: sel.dataset.paperfee, institution: sel.value }); toast("모의투자 수수료 기준을 바꿨습니다."); refresh(); }
      catch (e) { toast(e.message); }
    }));
    on("[data-fee]", (b) => dialog({ title: `${b.dataset.name} 수수료율`, submit: "저장",
      body: `<p>${esc(MARKET[b.dataset.market])} 매매 수수료율을 적습니다. 증권사 앱의 '수수료' 화면이나 체결 내역에서 확인할 수 있습니다. 이렇게 고친 값은 API 동기화로 바뀌지 않습니다.</p>` +
        field("fe-rate", "수수료율 (%)", input("fe-rate", "rate", `required inputmode="decimal" value="${esc((num(b.dataset.rate) * 100).toFixed(4).replace(/\.?0+$/, ""))}"`), "예: 0.015 (0.015%), 0.04, 0"),
      async onSubmit(d) { await api("fees/set", { account: Number(b.dataset.fee), market: b.dataset.market, rate: `${d.rate.replace(/[^\d.]/g, "")}%` }); toast("수수료율을 저장했습니다."); refresh(); } }));
    on("[data-feereset]", async (b) => { await api("fees/reset", { account: Number(b.dataset.feereset), market: b.dataset.market }); toast("회사 기본값(또는 API 값)으로 되돌렸습니다."); refresh(); });
    on('[data-inv="trade"]', () => tradeDialog("real", "buy"));
    on('[data-inv="holding"]', () => holdingDialog());
    on('[data-inv="sync"]', async (b) => {
      const creds = (await api("credentials")).filter((c) => c.account_kind && c.configured && c.account_id);
      if (!creds.length) { toast("관리 → 연결에서 증권사·거래소 키와 맞출 계좌를 먼저 넣어 주세요."); location.hash = "#/connections"; return; }
      b.disabled = true;
      const msgs = [];
      for (const c of creds) {
        try { const r = await api("credentials/sync", { provider: c.provider }); msgs.push(`${c.label} ${r.symbols.length}종목`); }
        catch (err) { msgs.push(`${c.label} 실패: ${err.message}`); }
      }
      toast(msgs.join(" · ")); refresh();
    });
    on('[data-inv="quote"]', () => quoteDialog());
    on('[data-inv="profile"]', () => profileDialog());
    on('[data-inv="profile-bt"]', () => profileBacktestDialog());
    on('[data-inv="rebalance-cfg"]', () => rebalanceDialog(invCtx.reb.targets, invCtx.items));
    on('[data-inv="signal-cfg"]', () => signalDialog(invCtx.sigs.config));
    on('[data-inv="profile-del"]', () => confirmDialog("이 프로필을 지울까요?", "프로필의 모의 계좌(보유·거래·기록)와 봇이 모두 지워집니다.", "삭제", async () => {
      await api("tools/delete_paper_profile", { profile: paperProfile }); localStorage.setItem("hkw-paper-profile", ""); toast("프로필을 지웠습니다."); location.hash = "#/invest?mode=paper&account=0"; refresh(); }));
    $$('input[name="paprof"]', el).forEach((r) => r.addEventListener("change", () => { location.hash = `#/invest?mode=paper&account=${r.value}`; }));
    on('[data-inv="reset"]', () => dialog({ title: "모의투자를 다시 시작할까요?", danger: true, submit: "다시 시작",
      body: "<p>모의투자 보유 종목을 모두 비우고 가상 현금으로 다시 시작합니다. 거래 내역은 남습니다.</p>" + field("rs-cash", "시작 금액", input("rs-cash", "cash", 'inputmode="numeric" value="10,000,000"')),
      async onSubmit(d) { await api("tools/reset_paper_account", { cash: d.cash.replace(/[^\d]/g, ""), ...(paperProfile && paperProfile !== "0" ? { profile: Number(paperProfile) } : {}) }); toast("모의투자를 다시 시작했습니다."); refresh(); } }));
    on("[data-row]", (b) => tradeDialog(mode, b.dataset.row, { symbol: b.dataset.sym, account: b.dataset.acc, qty: b.dataset.row === "sell" ? b.dataset.qty : "" }));
    on("[data-deltrade]", (b) => confirmDialog("이 거래를 지울까요?", "보유 수량과 평균 단가를 다시 계산합니다.", "삭제", async () => {
      await api("tools/delete_investment_trade", { trade_id: b.dataset.deltrade }); toast("거래를 지웠습니다."); refresh(); }));
  },
};

async function investAccounts() {
  return (await api("accounts")).filter((a) => ["brokerage", "crypto", "pension", "other"].includes(a.kind));
}
function quotePreview(form) {
  const inp = $('[name="symbol"]', form), out = $("[data-quote]", form);
  if (!inp || !out) return;
  const show = async () => {
    const sym = inp.value.trim().toUpperCase();
    if (!sym) { out.textContent = ""; return; }
    out.textContent = "시세를 찾고 있습니다";
    try {
      const q = await api("quote?symbol=" + encodeURIComponent(sym));
      out.innerHTML = `<b>${esc(q.name || sym)}</b> 지금 ${esc(won(q.price))}${q.currency === "USD" ? ` ($${esc(q.native)})` : ""} ${q.change_pct != null ? pctCell(q.change_pct) : ""}`;
      out.dataset.price = q.price;
      const pr = $('[name="price"]', form);
      if (pr && !pr.value && pr.dataset.autofill === "1") pr.value = nf.format(num(q.price));
    } catch (e) { out.textContent = e.message; }
  };
  inp.addEventListener("change", show);
  if (inp.value) show();
}
async function tradeDialog(mode, side = "buy", pre = {}) {
  const paper = mode === "paper";
  const accts = paper ? [] : await investAccounts();
  if (!paper && !accts.length) { toast("먼저 계좌 화면에서 증권이나 코인 계좌를 추가해 주세요."); location.hash = "#/accounts"; return; }
  const sides = paper ? [["buy", "매수"], ["sell", "매도"]] : [["buy", "매수"], ["sell", "매도"], ["dividend", "배당"]];
  const d = dialog({
    title: paper ? "모의 주문" : "거래 기록", submit: paper ? "주문" : "기록 저장",
    body: (paper ? "<p>지금 시세로 바로 체결합니다. 가상 현금만 씁니다.</p>" : "<p>증권사에서 이미 체결된 거래를 적습니다. 주문은 나가지 않습니다.</p>") +
      `<div class="hk-field"><span class="hk-label">구분</span><fieldset class="hk-segmented" aria-label="구분">${sides.map(([v, t]) => `<label><input type="radio" name="side" value="${v}" ${v === side ? "checked" : ""}>${t}</label>`).join("")}</fieldset></div>` +
      (paper ? "" : field("tr-acc", "계좌", select("tr-acc", "account", accountOptions(accts, pre.account)))) +
      field("tr-sym", "종목", input("tr-sym", "symbol", `required value="${esc(pre.symbol || "")}" placeholder="KRW-BTC, 005930, AAPL" autocapitalize="characters"`), "") +
      `<p class="hk-help" data-quote></p>` +
      field("tr-qty", "수량", input("tr-qty", "qty", `inputmode="decimal" value="${esc(pre.qty || "")}" placeholder="코인은 0.001처럼 소수도 됩니다"`)) +
      (paper ? "" : field("tr-price", "체결 가격 (배당이면 받은 금액, 원)", input("tr-price", "price", 'required inputmode="numeric" data-autofill="1"')) +
        field("tr-date", "날짜", input("tr-date", "date", `type="date" value="${today()}"`)) +
        `<div class="hkw-mapping">${field("tr-fee", "수수료 (원)", input("tr-fee", "fee", 'inputmode="numeric" placeholder="비우면 계좌 요율"'))}${field("tr-tax", "세금 (원, 매도만)", input("tr-tax", "tax", 'inputmode="numeric" placeholder="비우면 0.20%·SEC fee"'))}</div>` +
        '<p class="hk-help">체결 내역에 찍힌 수수료·세금이 있으면 그대로 적어 주세요.</p>'),
    async onSubmit(v) {
      const qty = (v.qty || "").replace(/,/g, "");
      if (v.side !== "dividend" && !(Number(qty) > 0)) throw new Error("수량을 넣어 주세요.");
      const r = paper
        ? await api("tools/paper_order", { side: v.side, symbol: v.symbol.trim().toUpperCase(), qty, ...(paperProfile && paperProfile !== "0" ? { profile: Number(paperProfile) } : {}) })
        : await api("tools/record_investment_trade", { account: Number(v.account), side: v.side, symbol: v.symbol.trim().toUpperCase(),
          qty: v.side === "dividend" ? 0 : qty, price: (v.price || "").replace(/[^\d.]/g, ""), date: v.date, ...(v.fee ? { fee: v.fee.replace(/[^\d.]/g, "") } : {}), ...(v.tax && v.side === "sell" ? { tax: v.tax.replace(/[^\d.]/g, "") } : {}) });
      toast(`${r.symbol} ${{ buy: "매수", sell: "매도", dividend: "배당" }[r.side]} ${paper ? "체결" : "기록"}: ${won(r.amount)}${r.realized != null ? `, 실현 손익 ${signedWon(r.realized)}` : ""}${num(r.fee) || num(r.tax) ? ` (수수료 ${won(r.fee)}${num(r.tax) ? `, 세금 ${won(r.tax)}` : ""})` : ""}`);
      refresh();
    },
  });
  quotePreview($("form", d));
}
let paperProfile = "";
/** 작은 추이 선(수익률 %). 끝값이 0 이상이면 초록, 아래면 빨강. 점이 둘보다 적으면 비워 둔다. */
function spark(vals) {
  if (vals.length < 2) return '<span class="hk-text-caption hk-text-muted">쌓이는 중</span>';
  const W = 96, H = 24, lo = Math.min(0, ...vals), hi = Math.max(0, ...vals), span = hi - lo || 1;
  const pts = vals.map((v, i) => `${((i / (vals.length - 1)) * W).toFixed(1)},${(H - ((v - lo) / span) * H).toFixed(1)}`).join(" ");
  const zero = (H - ((0 - lo) / span) * H).toFixed(1);
  const color = vals[vals.length - 1] >= 0 ? "var(--hk-color-success-fg)" : "var(--hk-color-danger-fg)";
  return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="수익률 추이"><line x1="0" x2="${W}" y1="${zero}" y2="${zero}" style="stroke: var(--hk-color-border-default); stroke-dasharray: 2 2"/><polyline points="${pts}" style="fill: none; stroke: ${color}; stroke-width: 1.5; stroke-linejoin: round"/></svg>`;
}
/** 프로필마다 정해 둔 전략을 과거 2년 일봉에 돌려 견준다(새 프로필도 바로 비교할 수 있다) */
async function profileBacktestDialog() {
  toast("과거 일봉에 돌려 보는 중입니다. 잠시만요.");
  const r = await api("paper/profiles/backtest?days=730");
  const rows = r.profiles.filter((p) => p.summary).map((p) => `<tr><td><b>${esc(p.name)}</b><div class="hk-text-caption hk-text-muted">${esc(p.strategy)} ${esc(Object.entries(p.params).map(([k, v]) => `${k}=${v}`).join(","))}</div></td>
    <td class="hk-num">${pctCell(p.summary.avg_return_pct)}</td><td class="hk-num">${pctCell(p.summary.avg_hold_pct)}</td><td class="hk-num">${esc(p.summary.avg_drawdown_pct)}%</td><td class="hk-num">${p.summary.trades}</td></tr>`).join("");
  dialog({ title: "프로필 과거 비교 (최근 2년)", submit: "닫기", cancel: "",
    body: rows ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">프로필</th><th scope="col" class="hk-num">평균 수익률</th><th scope="col" class="hk-num">같은 기간 보유</th><th scope="col" class="hk-num">평균 최대 낙폭</th><th scope="col" class="hk-num">거래</th></tr></thead><tbody>${rows}</tbody></table></div><p class="hk-help">${esc(r.note)}</p>`
      : '<p class="hk-text-muted">전략과 봇 종목이 있는 프로필이 없습니다.</p>',
    async onSubmit() {} });
}
let invCtx = {};
/** 리밸런싱 목표 비중: 줄마다 `종목=비중` */
function rebalanceDialog(targets, items) {
  const cur = Object.entries(targets.weights).map(([k, v]) => `${k}=${v}`).join("\n");
  const hold = items.map((i) => `${i.name} ${i.symbol} ${i.weight}%`).join(" · ");
  dialog({ title: "목표 비중 정하기", submit: "저장",
    body: `<p class="hk-help">종목별로 목표 비중(%)을 줄마다 적습니다. 합은 100을 넘을 수 없고, 적지 않은 보유 종목은 건드리지 않습니다. 비우면 목표를 모두 지웁니다.</p>` +
      field("rb-w", "목표 (종목=비중)", `<textarea class="hk-textarea" id="rb-w" name="weights" rows="6" placeholder="005930=30&#10;AAPL=20&#10;KRW-BTC=10">${esc(cur)}</textarea>`, hold ? `지금 비중: ${hold}` : "") +
      field("rb-t", "허용폭 (%p)", input("rb-t", "threshold", `inputmode="decimal" value="${esc(targets.threshold)}"`), "목표에서 이만큼 벗어나면 알립니다"),
    async onSubmit(v) {
      const weights = {};
      for (const line of (v.weights || "").split(/[\n,]+/).map((x) => x.trim()).filter(Boolean)) {
        const [k, n] = line.split("=");
        if (!k || n === undefined || !Number.isFinite(Number(n))) throw new Error(`「${line}」는 종목=비중 모양이 아닙니다.`);
        weights[k.trim().toUpperCase()] = Number(n);
      }
      await api("tools/set_rebalance_targets", { weights, threshold_pct: Number(v.threshold) || 3 });
      toast("목표 비중을 저장했습니다."); refresh();
    } });
}
/** 신호 설정: 전략, 인자, 보유 종목 말고 지켜볼 종목 */
function signalDialog(cfg) {
  const opt = (v, t) => `<option value="${v}" ${cfg.strategy === v ? "selected" : ""}>${t}</option>`;
  dialog({ title: "신호 설정", submit: "저장",
    body: '<p class="hk-help">보유 종목은 자동으로 봅니다. 가장 최근에 마감된 일봉에서 새 신호가 나면 알림이 갑니다. 참고용이고 주문은 나가지 않습니다.</p>' +
      field("sg-st", "전략", select("sg-st", "strategy", opt("trend", "추세 (종가가 이동평균 위면 진입)") + opt("sma_cross", "이동평균 교차") + opt("rsi_reversion", "RSI 되돌림"))) +
      field("sg-par", "전략 인자", input("sg-par", "params", `value="${esc(Object.entries(cfg.params).map(([k, v]) => `${k}=${v}`).join(","))}" placeholder="예: period=100,band=0"`)) +
      field("sg-w", "더 지켜볼 종목", input("sg-w", "watch", `value="${esc(cfg.watch.join(", "))}" placeholder="예: KRW-BTC, AAPL"`)),
    async onSubmit(v) {
      const params = Object.fromEntries((v.params || "").split(",").map((x) => x.trim()).filter(Boolean).map((kv) => { const [k, n] = kv.split("="); return [k.trim(), Number(n)]; }));
      await api("tools/set_signal_watch", { strategy: v.strategy, ...(Object.keys(params).length ? { params } : {}), watch: (v.watch || "").split(/[,\s]+/).filter(Boolean) });
      toast("신호 설정을 저장했습니다."); refresh();
    } });
}
/** 모의투자 프로필 만들기: 가상 계좌와 봇을 한 묶음으로 */
function profileDialog() {
  dialog({ title: "모의투자 프로필 만들기", submit: "만들기",
    body: '<p class="hk-help">이름을 붙인 가상 계좌 묶음입니다. 직접 사고파는 모의 계좌와, 정한 전략으로 종목을 자동으로 사고파는 봇이 프로필마다 따로 돕니다. 방식이 다른 프로필을 나란히 돌려 성적을 견줄 수 있습니다. 실제 주문은 나가지 않습니다.</p>' +
      field("pf-name", "이름", input("pf-name", "name", 'required maxlength="30" placeholder="예: 공격형"')) +
      `<fieldset class="hk-segmented" aria-label="시장"><label><input type="radio" name="market" value="stock" checked>주식 (국내·미국)</label><label><input type="radio" name="market" value="crypto">코인</label></fieldset>` +
      field("pf-cash", "직접 거래 시작 금액 (원)", input("pf-cash", "cash", 'inputmode="numeric" value="10,000,000"')) +
      field("pf-st", "봇 전략 (비우면 봇 없음)", select("pf-st", "strategy", '<option value="">봇 없음</option><option value="trend">추세 (이동평균 위에서 보유)</option><option value="sma_cross">이동평균 교차</option><option value="rsi_reversion">RSI 되돌림</option>')) +
      field("pf-par", "전략 인자", input("pf-par", "params", 'placeholder="예: period=20,band=0 또는 fast=5,slow=20 (비우면 기본)"')) +
      field("pf-sym", "봇 종목", input("pf-sym", "symbols", 'placeholder="예: KRW-BTC, 005930, AAPL"')) +
      `<div class="hkw-mapping">${field("pf-sl", "손절 % (선택)", input("pf-sl", "stop", 'inputmode="decimal"'))}${field("pf-tp", "익절 % (선택)", input("pf-tp", "take", 'inputmode="decimal"'))}</div>`,
    async onSubmit(v) {
      const params = Object.fromEntries((v.params || "").split(",").map((x) => x.trim()).filter(Boolean).map((kv) => { const [k, n] = kv.split("="); return [k.trim(), Number(n)]; }));
      const symbols = (v.symbols || "").split(/[,\s]+/).filter(Boolean);
      const r = await api("tools/create_paper_profile", { name: v.name.trim(), market: v.market, cash: v.cash.replace(/[^\d]/g, "") || undefined, ...(v.strategy ? { strategy: v.strategy } : {}),
        ...(Object.keys(params).length ? { params } : {}), ...(symbols.length ? { symbols } : {}), ...(v.stop ? { stop_loss_pct: Number(v.stop) } : {}), ...(v.take ? { take_profit_pct: Number(v.take) } : {}) });
      toast(`${r.name} 프로필을 만들었습니다.`); location.hash = `#/invest?mode=paper&account=${r.id}`; refresh();
    } });
}
async function holdingDialog() {
  const accts = await investAccounts();
  if (!accts.length) { toast("먼저 계좌 화면에서 증권이나 코인 계좌를 추가해 주세요."); location.hash = "#/accounts"; return; }
  const d = dialog({
    title: "보유 맞추기", submit: "저장",
    body: "<p>증권사 앱에 보이는 수량과 평균 단가를 그대로 적습니다. 수량을 0으로 하면 목록에서 뺍니다.</p>" +
      field("hd-acc", "계좌", select("hd-acc", "account", accountOptions(accts))) +
      field("hd-sym", "종목", input("hd-sym", "symbol", 'required placeholder="KRW-BTC, 005930, AAPL"')) + `<p class="hk-help" data-quote></p>` +
      field("hd-qty", "수량", input("hd-qty", "qty", 'required inputmode="decimal"')) +
      field("hd-avg", "평균 단가 (원)", input("hd-avg", "avg_cost", 'required inputmode="numeric"')),
    async onSubmit(v) {
      await api("tools/set_holding", { account: Number(v.account), symbol: v.symbol.trim().toUpperCase(), qty: v.qty.replace(/,/g, ""), avg_cost: v.avg_cost.replace(/[^\d.]/g, "") });
      toast("보유 종목을 저장했습니다."); refresh();
    },
  });
  quotePreview($("form", d));
}
function quoteDialog() {
  const d = dialog({ title: "시세 찾기", submit: "찾기", cancel: "닫기",
    body: field("qt-sym", "종목", input("qt-sym", "symbol", 'required placeholder="KRW-BTC, 005930, AAPL"')) + `<p class="hk-help" data-quote></p>`,
    async onSubmit() { $('[name="symbol"]', d).dispatchEvent(new Event("change")); throw new Error("__keep"); } });
  quotePreview($("form", d));
}

async function subscriptionDialog(sub = null) {
  const [cats, accts] = await Promise.all([categories(), api("accounts")]);
  const payAccts = accts.filter((a) => ["card", "bank", "cash", "other"].includes(a.kind));
  const defCat = sub ? sub.category_id : (cats.find((c) => c.name === "구독") || {}).id;
  const dlg = dialog({
    title: sub ? `${sub.name} 고치기` : "구독 추가", submit: sub ? "저장" : "구독 추가",
    body: field("sb-name", "이름", input("sb-name", "name", `required maxlength="60" value="${esc(sub?.name || "")}" placeholder="예: 넷플릭스"`)) +
      `<div class="hkw-mapping">${field("sb-amt", "금액 (원)", input("sb-amt", "amount", `required inputmode="numeric" value="${sub ? esc(nf.format(num(sub.amount))) : ""}"`))}` +
      field("sb-cycle", "주기", select("sb-cycle", "cycle", [["monthly", "개월마다"], ["weekly", "주마다"], ["days", "일마다"], ["yearly", "년마다"]].map(([v, t]) =>
        `<option value="${v}" ${(sub?.cycle || "monthly") === v ? "selected" : ""}>${t}</option>`).join(""))) +
      field("sb-int", "간격", input("sb-int", "interval", `type="number" min="1" max="365" value="${esc(sub?.interval || 1)}"`), "1이면 매월·매주처럼 한 번씩, 3개월마다면 3") + "</div>" +
      `<div class="hkw-mapping">${field("sb-day", "결제일", input("sb-day", "day", `type="number" min="1" max="31" value="${esc(sub && !["days", "weekly"].includes(sub.cycle) ? sub.day : "")}"`), "", "data-for=\"monthly yearly\"")}` +
      field("sb-month", "결제 달", input("sb-month", "month", `type="number" min="1" max="12" value="${esc(sub?.month || (sub?.anchor ? Number(sub.anchor.slice(5, 7)) : ""))}"`), "매년 결제 달, 또는 몇 개월마다 결제하는 달 하나", "data-for=\"yearly monthly-n\"") +
      field("sb-anchor", "첫 결제일", input("sb-anchor", "anchor", `type="date" value="${esc(sub?.anchor || today())}"`), "이날부터 간격만큼 반복합니다. 매주는 이날의 요일로 결제합니다", "data-for=\"days weekly\"") + "</div>" +
      '<p class="hk-help" data-sb-preview></p>' +
      `<div class="hkw-mapping">${field("sb-cat", "분류", select("sb-cat", "category", categoryOptions(cats, defCat)))}` +
      field("sb-acc", "결제 계좌", select("sb-acc", "account", accountOptions(payAccts, sub?.account_id, "정하지 않음")), "카드나 통장을 정하면 결제일이 지난 뒤 가계부에 저절로 적습니다.") + "</div>",
    async onSubmit(d) {
      const n = Number(d.interval) || 1, wk = ["days", "weekly"].includes(d.cycle);
      const body = { name: d.name, amount: d.amount.replace(/[^\d]/g, ""), cycle: d.cycle, interval: n,
        ...(wk ? { anchor: d.anchor } : { day: Number(d.day) }),
        ...(d.cycle === "yearly" || (d.cycle === "monthly" && n > 1) ? { month: Number(d.month) } : {}),
        ...(!wk && n > 1 && d.month ? { anchor: `${today().slice(0, 4)}-${String(d.month).padStart(2, "0")}-01` } : {}),
        category: d.category ? Number(d.category) : null, account: d.account ? Number(d.account) : null };
      if (!wk && !(Number(d.day) >= 1)) throw new Error("결제일을 넣어 주세요.");
      await api(sub ? "tools/update_subscription" : "tools/add_subscription", sub ? { id: sub.id, ...body } : body);
      toast(sub ? "구독을 고쳤습니다." : `「${d.name}」 구독을 추가했습니다.`); refresh();
    },
  });
  const form = dlg;
  const WD = "일월화수목금토";
  const sync = () => {
    const c = $("#sb-cycle", form).value, n = Number($("#sb-int", form).value) || 1;
    const keys = new Set([c, c === "monthly" && n > 1 ? "monthly-n" : ""]);
    $$("[data-for]", form).forEach((f) => { f.hidden = !f.dataset.for.split(" ").some((k) => keys.has(k)); });
    const day = $("#sb-day", form).value, mon = $("#sb-month", form).value, anc = $("#sb-anchor", form).value;
    const unit = { days: "일", weekly: "주", monthly: "개월", yearly: "년" }[c];
    let t = n > 1 ? `${n}${unit}마다` : { days: "매일", weekly: "매주", monthly: "매월", yearly: "매년" }[c];
    if (c === "weekly" && anc) t += ` ${WD[new Date(anc + "T00:00").getDay()]}요일`;
    if (c === "monthly" && day) t += ` ${day}일${n > 1 && mon ? ` (${mon}월부터)` : ""}`;
    if (c === "yearly" && mon && day) t += ` ${mon}월 ${day}일`;
    if (c === "days" && anc) t += ` (${anc}부터)`;
    $("[data-sb-preview]", form).textContent = `결제: ${t}`;
  };
  $$("input, select", form).forEach((x) => x.addEventListener("input", sync));
  sync();
}

routes.recurring = {
  title: "고정비·구독",
  async render() {
    const [r, sb] = await Promise.all([api("recurring?months=6"), api("subscriptions")]);
    const subRows = sb.items.map((i) => `<li class="hk-list__item${i.active ? "" : " hkw-off"}"><span class="hk-avatar" aria-hidden="true">${esc([...i.name.replace(/\s|\(.*\)/g, "")].slice(0, 2).join(""))}</span>
      <div class="hk-list__main"><span class="hk-list__title">${esc(i.name)}</span>
      <span class="hk-list__meta">${esc(i.schedule)} 결제 · ${esc(i.category || "미분류")} · ${i.account ? `${esc(i.account)} 자동 기록` : "결제 계좌 없음"}</span></div>
      ${i.active ? `<span class="hk-badge" data-status="${i.d_day <= 3 ? "attention" : "idle"}">${i.d_day === 0 ? "오늘" : `D-${i.d_day}`}</span>` : '<span class="hk-badge">멈춤</span>'}
      <span class="hkw-amount"><b>${esc(won(i.amount))}</b>/${i.cycle === "monthly" && i.interval === 1 ? "월" : "회"}${i.cycle === "monthly" && i.interval === 1 ? "" : `<div class="hk-text-caption hk-text-muted">월 ${esc(won(i.monthly))}</div>`}</span>
      <div class="hk-cluster"><button class="hk-btn hk-btn--sm" type="button" data-sub-edit="${i.id}">수정</button><button class="hk-btn hk-btn--sm hk-btn--ghost" type="button" data-sub-toggle="${i.id}" data-active="${i.active ? 1 : 0}">${i.active ? "멈춤" : "다시 켜기"}</button><button class="hk-btn hk-btn--icon hk-btn--sm hk-btn--ghost" type="button" data-sub-del="${i.id}" data-name="${esc(i.name)}" aria-label="${esc(i.name)} 지우기">${icon("trash")}</button></div></li>`).join("");
    const rows = r.items.map((i) => `<li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">${esc(i.payee)}</span>
      <span class="hk-list__meta">매달 ${i.day_of_month}일쯤 · ${esc(i.account)} · ${esc(i.category || "미분류")} · 최근 6달 중 ${i.months}달 · 다음 예상 ${esc(i.next_date)}</span></div>
      <span class="hk-badge" data-status="${i.kind === "구독" ? "running" : "idle"}">${esc(i.kind)}</span><span class="hkw-amount"><b>${esc(won(i.monthly))}</b></span></li>`).join("");
    this._subs = sb.items;
    return pageHeader("고정비·구독", "정기 결제를 등록해 두면 결제일을 미리 보고, 결제일이 지나면 가계부에 저절로 적습니다.",
      '<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-sub-add>구독 추가</button>') +
      `<div class="hk-grid hkw-keys">${keyCard("구독 한 달", sb.monthly_total, `활성 ${sb.active}건`)}${keyCard("1년이면", sb.yearly_total, "")}${keyCard("거래에서 찾은 고정 지출", r.monthly_total, `${r.items.length}곳`)}</div>` +
      (sb.no_account.length ? banner("info", "결제 계좌를 정하면 가계부에 저절로 적습니다", `${sb.no_account.join(", ")}: 「수정」에서 결제 카드나 통장을 골라 주세요.`) : "") +
      `<section class="hk-panel" aria-labelledby="sb-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="sb-t">구독</h2><span class="hk-text-ui hk-text-muted">월 ${esc(won(sb.monthly_total))} · 활성 ${sb.active}건</span></div>
      ${sb.items.length ? `<ul class="hk-list hkw-subs">${subRows}</ul>` : '<p class="hk-text-muted hk-text-ui">등록한 구독이 없습니다. 「구독 추가」로 넷플릭스, 통신비처럼 정해진 날 나가는 돈을 넣어 보세요.</p>'}</section>` +
      `<section class="hk-panel" aria-labelledby="rc-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="rc-t">거래에서 찾은 고정 지출</h2></div>
      <p class="hk-panel__desc">최근 6달 동안 매달 비슷한 금액이 나간 곳입니다.</p>
      ${r.items.length ? `<ul class="hk-list">${rows}</ul>` : '<p class="hk-text-muted hk-text-ui">아직 찾은 곳이 없습니다. 석 달 이상 거래가 쌓이면 보입니다.</p>'}</section>`;
  },
  bind(el) {
    $("[data-sub-add]", el)?.addEventListener("click", () => subscriptionDialog());
    $$("[data-sub-edit]", el).forEach((b) => b.addEventListener("click", () => subscriptionDialog(this._subs.find((s) => String(s.id) === b.dataset.subEdit))));
    $$("[data-sub-toggle]", el).forEach((b) => b.addEventListener("click", async () => {
      await api("tools/update_subscription", { id: Number(b.dataset.subToggle), active: b.dataset.active !== "1" });
      toast(b.dataset.active === "1" ? "구독을 멈췄습니다. 자동 기록도 멈춥니다." : "구독을 다시 켰습니다."); refresh();
    }));
    $$("[data-sub-del]", el).forEach((b) => b.addEventListener("click", () => confirmDialog(`「${b.dataset.name}」 구독을 지울까요?`, "이미 가계부에 적힌 거래는 남습니다.", "지우기",
      async () => { await api("tools/delete_subscription", { id: Number(b.dataset.subDel) }); toast("구독을 지웠습니다."); refresh(); })));
  },
};

routes.trend = {
  title: "소비 분석",
  async render() {
    const t = await api("trend?months=6");
    const labels = t.months.map((m) => m.slice(2).replace("-", "."));
    const rows = t.categories.slice(0, 15).map((c) => `<tr><td>${esc(c.category)}</td>${c.series.map((v) => `<td class="hk-num">${num(v) ? esc(nf.format(num(v))) : '<span class="hk-text-muted">-</span>'}</td>`).join("")}
      <td class="hk-num">${esc(won(c.avg))}</td><td class="hk-num">${c.change_pct == null ? "-" : num(c.change_pct) >= 30 ? `<span class="hk-badge hk-badge--warning">+${c.change_pct}%</span>` : `${num(c.change_pct) > 0 ? "+" : ""}${c.change_pct}%`}</td></tr>`).join("");
    const cur = t.categories.filter((c) => c.change_pct != null && num(c.change_pct) >= 30 && num(c.current) >= 30000);
    return pageHeader("소비 분석", "최근 6달 수입과 지출, 분류별로 이번 달이 평소(앞선 5달 평균)보다 얼마나 다른지 봅니다.") +
      (cur.length ? banner("warning", "평소보다 많이 쓴 분류", cur.map((c) => `${c.category} ${won(c.current)} (평균 ${won(c.avg)})`).join(", ")) : "") +
      `<section class="hk-panel" aria-labelledby="tr-c"><h2 class="hk-panel__title" id="tr-c">월별 수입·지출</h2>${barChart(labels, [{ name: "수입", values: t.income, cls: "hkw-bar-in" }, { name: "지출", values: t.expense, cls: "hkw-bar-out" }])}</section>
      <section class="hk-panel" aria-labelledby="tr-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="tr-t">분류별 지출</h2><span class="hk-text-muted hk-text-ui">단위: 원</span></div>
      ${rows ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">분류</th>${labels.map((l) => `<th scope="col" class="hk-num">${esc(l)}</th>`).join("")}<th scope="col" class="hk-num">평균</th><th scope="col" class="hk-num">이번 달</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="hk-text-muted hk-text-ui">지출이 없습니다.</p>'}</section>`;
  },
};

routes.suggest = {
  title: "분류 제안",
  async render() {
    const r = await api("suggest");
    this._items = r.items;
    const SRC = { 내역: "이미 분류한 같은 거래처", 키워드: "흔한 가게·서비스 이름", AI: "AI가 거래처 이름만 보고 고름" };
    const cats = await categories();
    const rows = r.items.map((i, n) => `<tr><td><input type="checkbox" data-sg="${n}" checked aria-label="${esc(i.payee)} 선택"></td>
      <td><b>${esc(i.payee)}</b><div class="hk-text-caption hk-text-muted">${i.count}건 · ${esc(i.last)}</div></td>
      <td class="hk-num ${num(i.total) < 0 ? "" : "hkw-pos"}">${esc(won(num(i.total)))}</td>
      <td><input class="hk-input hkw-pat" data-pat="${n}" value="${esc(i.pattern)}" aria-label="${esc(i.payee)} 규칙 말" maxlength="40"></td>
      <td><div class="hk-select"><select data-cat="${n}" aria-label="${esc(i.payee)} 분류">${categoryOptions(cats, i.category_id)}</select></div></td>
      <td><span class="hk-badge" title="${esc(SRC[i.source] || "")}">${esc(i.source)}</span></td></tr>`).join("");
    const left = r.unmatched.map((u) => `${u.payee} (${u.count}건)`).join(", ");
    return pageHeader("분류 제안", "분류하지 않은 거래를 거래처별로 묶어 분류 후보를 드립니다. 고르고 「규칙 만들기」를 누르면 규칙으로 저장하고 기존 거래에도 적용합니다.",
      r.items.length ? '<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-sg-apply>선택한 규칙 만들기</button>' : "") +
      `<div class="hk-grid hkw-keys">${statCard("미분류 거래", `${r.uncategorized_total}건`, "분류가 없는 거래")}${statCard("제안", `${r.items.length}곳`, r.ai_used ? "내역·키워드·AI" : "내역·키워드")}</div>` +
      (r.ai_available ? "" : banner("info", "AI를 연결하면 더 많이 찾습니다", "관리 → 연결에서 자산 도우미 AI 키를 넣으면 남은 거래처도 AI가 후보를 냅니다. 이때 거래처 이름만 보내고 금액·날짜·계좌는 보내지 않습니다.")) +
      `<section class="hk-panel" aria-labelledby="sg-t"><h2 class="hk-panel__title" id="sg-t">제안</h2>${r.items.length ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col"><span class="hk-visually-hidden">선택</span></th><th scope="col">거래처</th><th scope="col" class="hk-num">합계</th><th scope="col">규칙 말</th><th scope="col">분류</th><th scope="col">근거</th></tr></thead><tbody>${rows}</tbody></table></div>
        <p class="hk-help">「규칙 말」이 거래처나 메모에 들어 있으면 그 분류로 자동 분류합니다. 너무 짧거나 흔한 말이면 고쳐 주세요.</p>` : '<p class="hk-text-muted hk-text-ui">제안할 거래가 없습니다. 분류하지 않은 거래가 없거나 이미 모두 규칙이 있습니다.</p>'}
      ${left ? `<p class="hk-text-ui hk-text-muted">후보를 못 찾음: ${esc(left)}</p>` : ""}</section>`;
  },
  bind(el) {
    $("[data-sg-apply]", el)?.addEventListener("click", async (e) => {
      const picks = $$("[data-sg]", el).filter((c) => c.checked).map((c) => Number(c.dataset.sg));
      if (!picks.length) { toast("고른 제안이 없습니다."); return; }
      e.target.disabled = true; let applied = 0, made = 0;
      try {
        for (const n of picks) {
          const pattern = $(`[data-pat="${n}"]`, el).value.trim(), category = Number($(`[data-cat="${n}"]`, el).value);
          if (!pattern || !category) continue;
          const r = await api("tools/add_category_rule", { pattern, category }); made++; applied += r.applied;
        }
        categoriesCache = null;
        toast(`규칙 ${made}개를 만들었습니다. 분류한 거래는 모두 ${applied}건입니다.`);
      } catch (err) { toast(err.message); }
      refresh();
    });
  },
};

routes.report = {
  title: "월간 리포트",
  async render(params) {
    const month = params.get("month") || "";
    const r = await api("report" + (month ? `?month=${month}` : ""));
    const nav = (m, d) => { const [y, mo] = m.split("-").map(Number); const t = new Date(y, mo - 1 + d, 1); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}`; };
    const label = `${r.month.slice(0, 4)}년 ${Number(r.month.slice(5))}월`;
    const move = (v, good) => v == null ? "" : `<span class="${num(v) === 0 ? "hk-text-muted" : (num(v) > 0) === good ? "hk-text-success" : "hk-text-danger"}">${num(v) > 0 ? "▲" : num(v) < 0 ? "▼" : "-"} ${esc(won(Math.abs(num(v))))}</span>`;
    const head = pageHeader("월간 리포트", `${label} 돈의 흐름을 한 번에 봅니다.`,
      `<a class="hk-btn hk-btn--sm" href="#/report?month=${nav(r.month, -1)}">이전 달</a><a class="hk-btn hk-btn--sm" href="#/report?month=${nav(r.month, 1)}">다음 달</a>`);
    if (!r.has_data) return head + '<div class="hk-panel"><p class="hk-text-muted hk-text-ui">이 달에는 거래가 없습니다.</p></div>';
    const cards = `<div class="hk-grid hkw-keys">${statCard("수입", won(r.income), `지난달보다 ${num(r.income_vs_prev.amount) >= 0 ? "+" : "-"}${won(Math.abs(num(r.income_vs_prev.amount)))}`)}` +
      `${statCard("지출", won(r.expense), `지난달보다 ${num(r.expense_vs_prev.amount) >= 0 ? "+" : "-"}${won(Math.abs(num(r.expense_vs_prev.amount)))}${r.expense_vs_prev.pct == null ? "" : ` (${r.expense_vs_prev.pct}%)`}`)}` +
      `${statCard("남은 돈", won(r.net), r.savings_rate == null ? "" : `저축률 ${r.savings_rate}%`)}` +
      `${statCard("순자산", wonShort(r.net_worth), `지난달보다 ${num(r.net_worth_change) >= 0 ? "+" : "-"}${wonShort(Math.abs(num(r.net_worth_change)))}`)}</div>`;
    const alerts = [];
    if (r.over_budget.length) alerts.push(banner("warning", "예산을 넘긴 분류", r.over_budget.join(", ")));
    if (r.uncategorized) alerts.push(banner("info", `분류하지 않은 거래 ${r.uncategorized}건`, "거래 화면에서 분류하면 분석이 정확해집니다."));
    if (r.new_fixed.length) alerts.push(banner("info", "새로 생긴 고정 지출", r.new_fixed.map((n) => `${n.payee} 월 ${won(n.monthly)}`).join(", ")));
    const catRows = r.categories.map((c) => `<li class="hk-list__item"><div class="hk-list__main hkw-cat"><span class="hk-list__title">${esc(c.category)}</span>
      <span class="hk-meter" style="--_v: ${num(c.share).toFixed(0)}" role="meter" aria-label="${esc(c.category)} 비중" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${num(c.share).toFixed(0)}"></span>
      <span class="hk-list__meta">지출의 ${c.share}%${c.budget != null ? ` · 예산 ${won(c.budget)}${c.over ? " 초과" : ""}` : ""}</span></div>
      <span class="hkw-amount"><b>${esc(won(c.amount))}</b><div class="hk-text-caption">${move(c.change, false)}</div></span></li>`).join("");
    const topRows = r.top_expenses.map((t) => `<tr><td>${esc(t.date)}</td><td>${esc(t.payee || "-")}</td><td>${esc(t.category || "미분류")}</td><td>${esc(t.account)}</td><td class="hk-num">${esc(won(-num(t.amount)))}</td></tr>`).join("");
    const inv = r.realized_count || num(r.dividends) ? `<section class="hk-panel" aria-labelledby="rp-i"><h2 class="hk-panel__title" id="rp-i">투자</h2>
      <p class="hk-text-ui">실현 손익 <b class="hkw-amount ${num(r.realized_pnl) < 0 ? "hkw-neg" : "hkw-pos"}">${esc(signedWon(r.realized_pnl))}</b> (${r.realized_count}건)${num(r.dividends) ? ` · 배당 ${esc(won(r.dividends))}` : ""}</p></section>` : "";
    return head + cards + alerts.join("") +
      `<section class="hk-panel" aria-labelledby="rp-c"><h2 class="hk-panel__title" id="rp-c">분류별 지출</h2><ul class="hk-list hkw-wrapitems">${catRows || '<li class="hk-list__item">지출이 없습니다.</li>'}</ul></section>` +
      (topRows ? `<section class="hk-panel" aria-labelledby="rp-t"><h2 class="hk-panel__title" id="rp-t">가장 큰 지출</h2><div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">날짜</th><th scope="col">거래처</th><th scope="col">분류</th><th scope="col">계좌</th><th scope="col" class="hk-num">금액</th></tr></thead><tbody>${topRows}</tbody></table></div></section>` : "") + inv;
  },
};

async function goalDialog(g = null) {
  const accts = await api("accounts");
  const dlg = dialog({
    title: g ? `${g.name} 고치기` : "목표 만들기", submit: g ? "저장" : "목표 만들기",
    body: field("gl-name", "이름", input("gl-name", "name", `required maxlength="60" value="${esc(g?.name || "")}" placeholder="예: 비상금 500만 원"`)) +
      `<div class="hkw-mapping">${field("gl-target", "목표 금액 (원)", input("gl-target", "target", `required inputmode="numeric" value="${g ? esc(nf.format(num(g.target))) : ""}"`))}` +
      field("gl-dl", "기한 (선택)", input("gl-dl", "deadline", `type="date" value="${esc(g?.deadline || "")}" min="${today()}"`), "정하면 매달 얼마씩 모아야 하는지 계산합니다") + "</div>" +
      (g ? "" : field("gl-src", "진행을 어떻게 셀까요", select("gl-src", "source", [["manual", "직접 모은 금액을 더해 가기"], ["account", "계좌 잔액"], ["networth", "순자산"]].map(([v, t]) => `<option value="${v}">${t}</option>`).join(""))) +
        `<div class="hkw-mapping">${field("gl-acc", "계좌", select("gl-acc", "account", accountOptions(accts, null, "계좌를 골라 주세요")), "", 'data-for="account"')}` +
        `${field("gl-saved", "지금까지 모은 금액", input("gl-saved", "saved", 'inputmode="numeric" placeholder="0"'), "", 'data-for="manual"')}</div>`) +
      field("gl-note", "메모", input("gl-note", "note", `maxlength="200" value="${esc(g?.note || "")}"`)),
    async onSubmit(d) {
      const body = { name: d.name, target: d.target.replace(/[^\d]/g, ""), ...(d.deadline ? { deadline: d.deadline } : g ? { deadline: "" } : {}), note: d.note };
      if (g) await api("tools/update_goal", { id: g.id, ...body });
      else await api("tools/add_goal", { ...body, source: d.source, ...(d.source === "account" ? { account: Number(d.account) } : {}), ...(d.source === "manual" ? { saved: (d.saved || "0").replace(/[^\d]/g, "") || "0" } : {}) });
      toast(g ? "목표를 고쳤습니다." : `「${d.name}」 목표를 만들었습니다.`); refresh();
    },
  });
  const sync = () => { const v = $("#gl-src", dlg)?.value; $$("[data-for]", dlg).forEach((f) => { f.hidden = f.dataset.for !== v; }); };
  $("#gl-src", dlg)?.addEventListener("change", sync); sync();
}

routes.goals = {
  title: "목표",
  async render() {
    const r = await api("goals");
    const row = (g) => {
      const pct = Math.min(num(g.pct), 100);
      const status = g.done ? '<span class="hk-badge" data-status="success">달성</span>'
        : g.on_track === true ? '<span class="hk-badge" data-status="success">기한 안에 닿음</span>'
          : g.on_track === false ? '<span class="hk-badge" data-status="attention">속도가 모자람</span>' : "";
      const lines = [`${g.source_label}${g.account ? ` · ${g.account}` : ""}`, g.deadline ? `기한 ${g.deadline}${g.months_left != null ? ` (${g.months_left}개월 남음)` : ""}` : "기한 없음"];
      if (!g.done && g.needed_per_month != null) lines.push(`매달 ${won(g.needed_per_month)} 필요`);
      if (!g.done && g.pace_per_month != null) lines.push(`지금 속도 월 ${signedWon(g.pace_per_month)}${g.projected ? ` · ${g.projected.slice(0, 7)}쯤 도달` : ""}`);
      return `<li class="hk-list__item"><div class="hk-list__main hkw-cat"><span class="hk-list__title">${esc(g.name)} ${status}</span>
        <span class="hk-meter" style="--_v: ${pct.toFixed(0)}" role="meter" aria-label="${esc(g.name)} 진행률" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}"></span>
        <span class="hk-list__meta">${esc(lines.join(" · "))}</span></div>
        <span class="hkw-amount"><b>${esc(won(g.current))}</b><div class="hk-text-caption hk-text-muted">/ ${esc(won(g.target))} · ${g.pct}%</div></span>
        <div class="hk-cluster">${g.source === "manual" && !g.done ? `<button class="hk-btn hk-btn--sm" type="button" data-goal-add="${g.id}" data-name="${esc(g.name)}">모으기</button>` : ""}
        <button class="hk-btn hk-btn--sm" type="button" data-goal-edit="${g.id}">수정</button>
        <button class="hk-btn hk-btn--icon hk-btn--sm hk-btn--ghost" type="button" data-goal-del="${g.id}" data-name="${esc(g.name)}" aria-label="${esc(g.name)} 지우기">${icon("trash")}</button></div></li>`;
    };
    this._goals = r.items;
    return pageHeader("목표", "모으고 싶은 돈의 목표와 기한을 정하면 얼마씩 모아야 하는지 계산합니다.", '<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-goal-new>목표 만들기</button>') +
      `<div class="hk-grid hkw-keys">${statCard("진행 중", `${r.active}개`, `달성 ${r.done}개`)}${statCard("매달 모아야 할 돈", won(r.needed_per_month), "기한이 있는 목표 합계")}</div>` +
      `<section class="hk-panel" aria-labelledby="gl-t"><h2 class="hk-panel__title" id="gl-t">목표</h2>${r.items.length ? `<ul class="hk-list hkw-wrapitems">${r.items.map(row).join("")}</ul>` : '<p class="hk-text-muted hk-text-ui">아직 목표가 없습니다. 「목표 만들기」로 비상금, 여행, 전세 자금 같은 목표를 넣어 보세요.</p>'}</section>`;
  },
  bind(el) {
    $("[data-goal-new]", el)?.addEventListener("click", () => goalDialog());
    $$("[data-goal-edit]", el).forEach((b) => b.addEventListener("click", () => goalDialog(this._goals.find((g) => String(g.id) === b.dataset.goalEdit))));
    $$("[data-goal-add]", el).forEach((b) => b.addEventListener("click", () => dialog({ title: `${b.dataset.name}에 모으기`, submit: "더하기",
      body: field("ga-amt", "금액 (원)", input("ga-amt", "amount", 'required inputmode="numeric"'), "빼려면 앞에 -를 붙여 주세요."),
      async onSubmit(d) { await api("tools/add_to_goal", { id: Number(b.dataset.goalAdd), amount: d.amount.replace(/[^\d-]/g, "") }); toast("모았습니다."); refresh(); } })));
    $$("[data-goal-del]", el).forEach((b) => b.addEventListener("click", () => confirmDialog(`「${b.dataset.name}」 목표를 지울까요?`, "계좌와 거래는 그대로 남습니다.", "지우기",
      async () => { await api("tools/delete_goal", { id: Number(b.dataset.goalDel) }); toast("목표를 지웠습니다."); refresh(); })));
  },
};

async function loanDialog() {
  const accts = (await api("accounts")).filter((a) => a.kind === "loan");
  dialog({
    title: "대출 등록", submit: "등록",
    body: field("ln-name", "이름", input("ln-name", "name", 'required maxlength="60" placeholder="예: 주택담보대출"')) +
      `<div class="hkw-mapping">${field("ln-p", "대출 원금 (원)", input("ln-p", "principal", 'required inputmode="numeric"'))}` +
      field("ln-r", "연 이자율 (%)", input("ln-r", "rate", 'required inputmode="decimal" placeholder="4.5"')) +
      field("ln-m", "기간 (개월)", input("ln-m", "months", 'required type="number" min="1" max="600" placeholder="360"')) +
      field("ln-method", "상환 방식", select("ln-method", "method", [["annuity", "원리금균등 (매달 같은 금액)"], ["equal", "원금균등 (원금이 같고 이자는 줄어듦)"], ["bullet", "만기일시 (이자만 내다 끝에 원금)"]].map(([v, t]) => `<option value="${v}">${t}</option>`).join(""))) +
      field("ln-start", "대출 시작일", input("ln-start", "start_on", `type="date" value="${today()}"`), "한 달 뒤부터 매달 같은 날 냅니다") +
      field("ln-acc", "연결 계좌 (선택)", select("ln-acc", "account", accountOptions(accts, null, "정하지 않음"))) + "</div>",
    async onSubmit(d) {
      await api("tools/add_loan", { name: d.name, principal: d.principal.replace(/[^\d]/g, ""), rate: d.rate, months: Number(d.months), method: d.method, start_on: d.start_on, ...(d.account ? { account: Number(d.account) } : {}) });
      toast(`「${d.name}」 대출을 등록했습니다.`); refresh();
    },
  });
}

routes.loans = {
  title: "대출",
  async render(params) {
    const r = await api("loans");
    const sel = params.get("id") || (r.items[0] ? String(r.items[0].id) : "");
    const extra = params.get("extra") || "", lump = params.get("lump") || "";
    const detail = sel ? await api(`loans/schedule?id=${sel}${extra ? `&extra_monthly=${extra}` : ""}${lump ? `&lump=${lump}` : ""}`).catch(() => null) : null;
    const rows = r.items.map((i) => `<li class="hk-list__item"><div class="hk-list__main"><a class="hk-list__title" href="#/loans?id=${i.id}">${esc(i.name)}</a>
      <span class="hk-list__meta">${esc(i.method_label)} · 연 ${i.rate}% · ${i.months}개월 · ${i.paid_count}/${i.months}회 납부${i.next ? ` · 다음 ${esc(i.next.date)} ${esc(won(i.next.payment))}` : " · 상환 끝"}</span></div>
      <span class="hkw-amount"><b>${esc(won(i.balance))}</b><div class="hk-text-caption hk-text-muted">남은 원금</div></span>
      <button class="hk-btn hk-btn--icon hk-btn--sm hk-btn--ghost" type="button" data-loan-del="${i.id}" data-name="${esc(i.name)}" aria-label="${esc(i.name)} 지우기">${icon("trash")}</button></li>`).join("");
    let det = "";
    if (detail) {
      const pre = detail.prepay;
      const sched = detail.schedule.map((x) => `<tr${x.date <= today() ? ' class="hkw-off"' : ""}><td class="hk-num">${x.n}</td><td>${esc(x.date)}</td><td class="hk-num">${esc(nf.format(num(x.payment)))}</td><td class="hk-num">${esc(nf.format(num(x.principal)))}</td><td class="hk-num">${esc(nf.format(num(x.interest)))}</td><td class="hk-num">${esc(nf.format(num(x.balance)))}</td></tr>`).join("");
      det = `<section class="hk-panel" aria-labelledby="ln-d"><div class="hk-panel__header"><h2 class="hk-panel__title" id="ln-d">${esc(detail.name)} 상환표</h2><span class="hk-text-ui hk-text-muted">총 이자 ${esc(won(detail.total_interest))} · 끝나는 날 ${esc(detail.end_date)}</span></div>
        <form id="prepay" class="hkw-mapping">${field("pp-x", "매달 추가 상환 (원)", input("pp-x", "extra", `inputmode="numeric" value="${esc(extra)}" placeholder="0"`))}${field("pp-l", "한꺼번에 상환 (원)", input("pp-l", "lump", `inputmode="numeric" value="${esc(lump)}" placeholder="0"`))}
        <div class="hk-actions"><button class="hk-btn hk-btn--sm" type="submit">이자 얼마나 줄까?</button></div></form>
        ${pre ? banner("success", `${pre.months_saved}개월 빨리 끝나고 이자 ${won(pre.interest_saved)}을 아낍니다`, `${pre.last_date}에 끝납니다. 총 이자 ${won(pre.interest)}.`) : ""}
        <div class="hk-table-wrap hkw-sched"><table class="hk-table"><thead><tr><th scope="col" class="hk-num">회차</th><th scope="col">납부일</th><th scope="col" class="hk-num">납부액</th><th scope="col" class="hk-num">원금</th><th scope="col" class="hk-num">이자</th><th scope="col" class="hk-num">남은 원금</th></tr></thead><tbody>${sched}</tbody></table></div></section>`;
    }
    return pageHeader("대출", "대출을 등록하면 상환표와 남은 원금, 추가 상환 효과를 계산합니다. 계산만 하고 실제 납부는 거래로 기록합니다.",
      '<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-loan-new>대출 등록</button>') +
      `<div class="hk-grid hkw-keys">${statCard("남은 원금", wonShort(r.balance), `${r.items.length}건`)}${statCard("이번 달 납부", won(r.monthly_payment), "다음 회차 합계")}${statCard("남은 이자", wonShort(r.interest_remaining), "끝까지 내면")}</div>` +
      `<section class="hk-panel" aria-labelledby="ln-t"><h2 class="hk-panel__title" id="ln-t">대출</h2>${r.items.length ? `<ul class="hk-list hkw-wrapitems">${rows}</ul>` : '<p class="hk-text-muted hk-text-ui">등록한 대출이 없습니다. 「대출 등록」으로 원금, 이자율, 기간을 넣어 보세요.</p>'}</section>` + det;
  },
  bind(el, params) {
    $("[data-loan-new]", el)?.addEventListener("click", () => loanDialog());
    $("#prepay", el)?.addEventListener("submit", (e) => {
      e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); const q = new URLSearchParams();
      if (params.get("id")) q.set("id", params.get("id"));
      if (d.extra) q.set("extra", d.extra.replace(/[^\d]/g, "")); if (d.lump) q.set("lump", d.lump.replace(/[^\d]/g, ""));
      location.hash = "#/loans?" + q;
    });
    $$("[data-loan-del]", el).forEach((b) => b.addEventListener("click", () => confirmDialog(`「${b.dataset.name}」 대출을 지울까요?`, "장부의 거래와 계좌는 그대로 남습니다.", "지우기",
      async () => { await api("tools/delete_loan", { id: Number(b.dataset.loanDel) }); toast("대출을 지웠습니다."); location.hash = "#/loans"; })));
  },
};

routes.allocation = {
  title: "자산 구성",
  async render() {
    const [al, real] = await Promise.all([api("allocation"), api("portfolio?mode=real")]);
    const pos = al.groups.filter((g) => num(g.amount) > 0), neg = al.groups.filter((g) => num(g.amount) < 0);
    const li = (g) => `<li class="hk-list__item"><div class="hk-list__main hkw-cat"><span class="hk-list__title">${esc(g.label)}</span>
      ${g.share != null ? `<span class="hk-meter" style="--_v: ${num(g.share).toFixed(0)}" role="meter" aria-label="${esc(g.label)} 비중" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${num(g.share).toFixed(0)}"></span><span class="hk-list__meta">자산의 ${g.share}%</span>` : ""}</div>
      <span class="hkw-amount ${num(g.amount) < 0 ? "hkw-neg" : ""}">${esc(won(g.amount))}</span></li>`;
    const top = real.items.slice().sort((a, b) => num(b.value) - num(a.value)).slice(0, 5);
    return pageHeader("자산 구성", "계좌 종류별로 돈이 어디에 얼마나 있는지 봅니다.") +
      `<div class="hk-grid hkw-keys">${keyCard("순자산", al.net_worth)}${keyCard("자산", al.assets)}${keyCard("부채", Math.abs(num(al.liabilities)), al.debt_ratio == null ? "" : `자산 대비 ${al.debt_ratio}%`)}</div>` +
      `<section class="hk-panel" aria-labelledby="al-a"><h2 class="hk-panel__title" id="al-a">자산</h2>${pos.length ? `<ul class="hk-list">${pos.map(li).join("")}</ul>` : '<p class="hk-text-muted hk-text-ui">자산이 없습니다.</p>'}</section>` +
      (neg.length ? `<section class="hk-panel" aria-labelledby="al-d"><h2 class="hk-panel__title" id="al-d">부채</h2><ul class="hk-list">${neg.map(li).join("")}</ul></section>` : "") +
      (top.length ? `<section class="hk-panel" aria-labelledby="al-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="al-t">투자 상위 종목</h2><a class="hk-btn hk-btn--ghost hk-btn--sm" href="#/invest?mode=real">투자 보기</a></div><ul class="hk-list">${top.map((it) => `<li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">${esc(it.name)}</span><span class="hk-list__meta">${esc(it.symbol)} · 투자의 ${it.weight}%</span></div><span class="hkw-amount">${esc(won(it.value))}</span></li>`).join("")}</ul>${num(top[0].weight) >= 50 ? banner("warning", "한 종목에 쏠려 있습니다", `${top[0].name}이 투자 평가액의 ${top[0].weight}%입니다.`) : ""}</section>` : "");
  },
};

const STRAT = {
  trend: { label: "추세 (이동평균 위에서 보유)", params: [["period", "이동평균 일수", 100], ["band", "여유폭(‰)", 0]] },
  sma_cross: { label: "이동평균 교차", params: [["fast", "짧은 평균(일)", 10], ["slow", "긴 평균(일)", 30]] },
  rsi_reversion: { label: "RSI 되돌림", params: [["period", "RSI 일수", 14], ["low", "매수 기준", 30], ["high", "매도 기준", 70]] },
};
const money2 = (v, cur) => cur === "USD" ? `$${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(num(v))}` : won(v);
const MKT = { crypto: "업비트", kr: "국내 주식", us: "미국 주식" };

function twoLineChart(a, b, aName, bName) {
  if (!a || a.length < 2) return "";
  const W = 960, H = 220, P = 28;
  const all = [...a, ...b].map((p) => num(p.equity));
  let lo = Math.min(...all), hi = Math.max(...all);
  if (lo === hi) { lo -= 1; hi += 1; }
  const x = (i, n) => P + ((W - 2 * P) * i) / (n - 1), y = (v) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const path = (pts) => pts.map((p, i) => `${i ? "L" : "M"}${x(i, pts.length).toFixed(1)},${y(num(p.equity)).toFixed(1)}`).join("");
  const lab = (pts, i) => `<text class="hkw-chart__label" x="${x(i, pts.length).toFixed(1)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === pts.length - 1 ? "end" : "middle"}">${esc(pts[i].date.slice(2, 7).replace("-", "."))}</text>`;
  return `<svg class="hkw-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aName)} 대 ${esc(bName)} 평가액 추이">
    <line class="hkw-chart__grid" x1="${P}" x2="${W - P}" y1="${y(lo)}" y2="${y(lo)}"/><line class="hkw-chart__grid" x1="${P}" x2="${W - P}" y1="${y(hi)}" y2="${y(hi)}"/>
    <path class="hkw-chart__line hkw-chart__line--hold" d="${path(b)}"/><path class="hkw-chart__line" d="${path(a)}"/>${lab(a, 0)}${lab(a, Math.floor(a.length / 2))}${lab(a, a.length - 1)}</svg>
    <div class="hk-cluster hk-text-ui"><span class="hkw-legend hkw-legend--line">${esc(aName)}</span><span class="hkw-legend hkw-legend--hold">${esc(bName)}</span></div>`;
}

/** 자동매매 프로필 만들기: 코인이나 주식 중 하나, 전략, 종목, 손절·익절 */
function botProfileDialog(pre = {}) {
  const dlg = dialog({
    title: "자동매매 프로필 만들기", submit: "프로필 만들기",
    body: "<p>프로필 하나가 같은 전략으로 여러 종목을 가상 체결하는 봇 묶음입니다. 방식이 다른 프로필을 여러 개 만들어 나란히 돌리고 성적을 견줍니다. 실제 주문은 나가지 않습니다.</p>" +
      field("bp-name", "이름", input("bp-name", "name", `required maxlength="30" value="${esc(pre.name || "")}" placeholder="예: 코인 추세20"`)) +
      `<fieldset class="hk-segmented" aria-label="시장"><label><input type="radio" name="market" value="crypto" ${pre.market === "stock" ? "" : "checked"}>코인</label><label><input type="radio" name="market" value="stock" ${pre.market === "stock" ? "checked" : ""}>주식 (국내·미국)</label></fieldset>` +
      field("bp-sym", "종목", input("bp-sym", "symbols", `value="${esc((pre.symbols || []).join(", "))}" placeholder="KRW-BTC, KRW-ETH" autocapitalize="characters"`), "쉼표로 나눕니다. 코인은 KRW-BTC, 국내 주식은 005930, 미국 주식은 AAPL처럼 씁니다. 봇 하나의 시작 가상 자금은 코인·국내 100만 원, 미국 1만 달러입니다.") +
      field("bp-st", "전략", select("bp-st", "strategy", Object.entries(STRAT).map(([k, v]) => `<option value="${k}" ${k === (pre.strategy || "trend") ? "selected" : ""}>${esc(v.label)}</option>`).join(""))) +
      `<div class="hkw-mapping" id="bp-params"></div>` +
      `<div class="hkw-mapping">${field("bp-sl", "손절 % (선택)", input("bp-sl", "stop", 'inputmode="decimal"'))}${field("bp-tp", "익절 % (선택)", input("bp-tp", "take", 'inputmode="decimal"'))}</div>`,
    async onSubmit(d) {
      const params = {};
      for (const [k] of STRAT[d.strategy].params) params[k] = Number(d[`p_${k}`]);
      const symbols = (d.symbols || "").split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
      const r = await api("tools/create_paper_profile", { name: d.name.trim(), market: d.market, strategy: d.strategy, params, symbols,
        ...(d.stop ? { stop_loss_pct: Number(d.stop) } : {}), ...(d.take ? { take_profit_pct: Number(d.take) } : {}) });
      toast(`${r.name} 프로필을 만들었습니다. 봇은 몇 분 안에 첫 봉을 읽습니다.`); location.hash = `#/bots?profile=${r.id}`; refresh();
    },
  });
  const fill = () => {
    const st = $("#bp-st", dlg).value;
    $("#bp-params", dlg).innerHTML = STRAT[st].params.map(([k, label, def]) => field(`bpp-${k}`, label, input(`bpp-${k}`, `p_${k}`, `type="number" value="${esc(pre.params?.[k] ?? def)}"`))).join("");
  };
  $("#bp-st", dlg).addEventListener("change", () => { pre = { ...pre, params: null }; fill(); });
  $$('input[name="market"]', dlg).forEach((r) => r.addEventListener("change", () => { $("#bp-sym", dlg).placeholder = r.value === "crypto" ? "KRW-BTC, KRW-ETH" : "005930, AAPL"; }));
  fill();
}
/** 프로필에 종목 하나 더하기(전략은 프로필 것) */
function addProfileBotDialog(prof) {
  dialog({ title: `${prof.name}에 봇 더하기`, submit: "더하기",
    body: `<p class="hk-help">${prof.market === "crypto" ? "코인(KRW-BTC처럼)" : "주식(국내 005930, 미국 AAPL)"}만 더할 수 있습니다. 전략·손절·익절은 프로필 것을 씁니다.</p>` +
      field("pb-sym", "종목", input("pb-sym", "symbol", `required autocapitalize="characters" placeholder="${prof.market === "crypto" ? "KRW-SOL" : "000660"}"`)),
    async onSubmit(d) { await api("tools/add_profile_bot", { profile: prof.id, symbol: d.symbol.trim().toUpperCase() }); toast("봇을 더했습니다."); refresh(); } });
}

routes.backtest = {
  title: "백테스트",
  async render(params) {
    const sym = (params.get("symbol") || "").trim().toUpperCase();
    const st = params.get("strategy") || "trend", days = params.get("days") || "730", cmp = params.get("compare") === "1";
    const sp = Object.fromEntries(STRAT[st].params.map(([k, , def]) => [k, params.get(`p_${k}`) ?? def]));
    const form = `<form id="bt-form" class="hk-panel hkw-mapping" aria-label="백테스트 조건">
      ${field("bf-sym", "종목", input("bf-sym", "symbol", `required value="${esc(sym)}" placeholder="005930, AAPL, KRW-BTC" autocapitalize="characters"`), "코인 KRW-BTC, 국내 005930, 해외 AAPL")}
      ${field("bf-st", "전략", select("bf-st", "strategy", Object.entries(STRAT).map(([k, v]) => `<option value="${k}" ${k === st ? "selected" : ""}>${esc(v.label)}</option>`).join("")))}
      ${field("bf-days", "기간", select("bf-days", "days", [["365", "1년"], ["730", "2년"], ["1825", "5년"], ["3000", "가능한 만큼"]].map(([v, t]) => `<option value="${v}" ${v === days ? "selected" : ""}>${t}</option>`).join("")))}
      ${STRAT[st].params.map(([k, label]) => field(`bf-${k}`, label, input(`bf-${k}`, `p_${k}`, `type="number" value="${esc(sp[k])}"`))).join("")}
      ${field("bf-sl", "손절 % (선택)", input("bf-sl", "stop_loss", `type="number" step="0.5" min="0" value="${esc(params.get("stop_loss") || "")}"`))}
      ${field("bf-tp", "익절 % (선택)", input("bf-tp", "take_profit", `type="number" step="0.5" min="0" value="${esc(params.get("take_profit") || "")}"`))}
      <div class="hk-actions"><button class="hk-btn hk-btn--primary" type="submit" value="run">돌려 보기</button><button class="hk-btn" type="submit" value="compare">전략 비교</button></div></form>`;
    const head = pageHeader("백테스트", "과거 일봉에 전략을 돌려 보고 단순 보유와 비교합니다. 과거 성적이라 앞으로를 보장하지 않습니다.");
    if (!sym) return head + form + '<p class="hk-text-muted hk-text-ui">종목을 넣고 「돌려 보기」를 누르세요. 수수료와 매도세를 반영하고, 신호가 난 다음 봉 시가에 체결한다고 가정합니다.</p>';
    const q = new URLSearchParams({ symbol: sym, days });
    try {
      if (cmp) {
        const c = await api(`backtest/compare?${q}`);
        this._last = null;
        const rows = c.results.map((r) => r.error ? `<tr><td>${esc(r.label)} ${esc(JSON.stringify(r.params))}</td><td colspan="5" class="hk-text-muted">${esc(r.error)}</td></tr>` : `<tr><td><a href="#/backtest?symbol=${esc(sym)}&strategy=${r.strategy}&days=${days}${Object.entries(r.params).map(([k, v]) => `&p_${k}=${v}`).join("")}">${esc(r.label)}</a><div class="hk-text-caption hk-text-muted">${esc(Object.entries(r.params).map(([k, v]) => `${k} ${v}`).join(", "))}</div></td>
          <td class="hk-num">${pctCell(r.total_return_pct)}</td><td class="hk-num">${pctCell(r.buy_hold_pct)}</td><td class="hk-num">${esc(r.max_drawdown_pct)}%</td><td class="hk-num">${r.trades}</td><td>${r.beats_hold ? '<span class="hk-badge" data-status="success">보유보다 나음</span>' : '<span class="hk-badge">보유보다 못함</span>'}</td></tr>`).join("");
        return head + form + `<section class="hk-panel" aria-labelledby="bt-c"><h2 class="hk-panel__title" id="bt-c">${esc(sym)} 전략 비교 (${esc(days)}일)</h2>${banner("info", "과거 성적입니다", c.note)}
          <div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">전략</th><th scope="col" class="hk-num">수익률</th><th scope="col" class="hk-num">단순 보유</th><th scope="col" class="hk-num">최대 낙폭</th><th scope="col" class="hk-num">거래</th><th scope="col">비교</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
      }
      for (const [k] of STRAT[st].params) q.set(`p_${k}`, sp[k]);
      q.set("strategy", st);
      if (params.get("stop_loss")) q.set("stop_loss", params.get("stop_loss"));
      if (params.get("take_profit")) q.set("take_profit", params.get("take_profit"));
      const r = await api(`backtest?${q}`);
      this._last = r;
      const cur = r.currency;
      const tr = r.trade_list.map((t) => `<tr><td>${esc(t.entry)}</td><td>${esc(t.exit)}</td><td class="hk-num">${pctCell(t.return_pct)}</td><td class="hk-num">${esc(nf.format(num(t.pnl)))}</td><td class="hk-text-caption">${esc(t.reason)}</td></tr>`).join("");
      const canBot = r.symbol && !/^KRW-/.test(r.symbol);
      return head + form + `<div class="hk-grid hkw-keys">${statCard("전략 수익률", `${num(r.total_return_pct) > 0 ? "+" : ""}${r.total_return_pct}%`, `${r.first} ~ ${r.last}`)}${statCard("단순 보유", `${num(r.buy_hold_pct) > 0 ? "+" : ""}${r.buy_hold_pct}%`, r.beats_hold ? "전략이 앞섬" : "전략이 못 미침")}${statCard("최대 낙폭", `-${r.max_drawdown_pct}%`, `보유 비율 ${r.exposure_pct}%`)}${statCard("거래", `${r.trades}번`, r.win_rate_pct == null ? "거래 없음" : `승률 ${r.win_rate_pct}% · 손익비 ${r.profit_factor ?? "-"}`)}</div>` +
        `<section class="hk-panel" aria-labelledby="bt-r"><div class="hk-panel__header"><h2 class="hk-panel__title" id="bt-r">${esc(r.symbol)} · ${esc(STRAT[r.strategy].label)}</h2>${canBot ? `<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-bot-from>이 설정으로 모의 봇 만들기</button>` : ""}</div>
          <p class="hk-text-ui hk-text-muted">시작 ${esc(money2(r.start_cash, cur))} → 끝 ${esc(money2(r.final_equity, cur))} · 수수료 ${esc(nf.format(num(r.fees)))} · 세금 ${esc(nf.format(num(r.taxes)))} (${cur})</p>
          ${twoLineChart(r.curve, r.hold_curve, "전략", "단순 보유")}</section>` +
        (tr ? `<section class="hk-panel" aria-labelledby="bt-t"><h2 class="hk-panel__title" id="bt-t">거래 (최근 ${r.trade_list.length}건)</h2><div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">진입</th><th scope="col">청산</th><th scope="col" class="hk-num">수익률</th><th scope="col" class="hk-num">손익(${cur})</th><th scope="col">이유</th></tr></thead><tbody>${tr}</tbody></table></div></section>` : "");
    } catch (e) {
      return head + form + banner("warning", "백테스트를 돌리지 못했습니다", e.message);
    }
  },
  bind(el, params) {
    const f = $("#bt-form", el);
    f?.addEventListener("submit", (e) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(f)), q = new URLSearchParams();
      for (const [k, v] of Object.entries(d)) if (v !== "") q.set(k, k === "symbol" ? String(v).trim().toUpperCase() : v);
      if (e.submitter?.value === "compare") { for (const k of [...q.keys()]) if (/^(p_|strategy|stop_loss|take_profit)/.test(k)) q.delete(k); q.set("compare", "1"); }
      location.hash = "#/backtest?" + q;
    });
    $("#bf-st", el)?.addEventListener("change", (e) => { const q = new URLSearchParams({ symbol: $("#bf-sym", el).value.trim().toUpperCase(), strategy: e.target.value, days: $("#bf-days", el).value }); location.hash = "#/backtest?" + q; });
    $("[data-bot-from]", el)?.addEventListener("click", () => { const r = this._last; if (r) botProfileDialog({ market: r.symbol.startsWith("KRW-") ? "crypto" : "stock", symbols: [r.symbol], strategy: r.strategy, params: r.params }); });
  },
};

routes.bots = {
  title: "자동매매",
  async render(params) {
    const [rows, profs, hist] = await Promise.all([api("trading"), api("paper/profiles"), api("paper/profiles/history?days=90").catch(() => ({ profiles: [] }))]);
    const bots = profs.filter((p) => p.id && p.strategy);
    const sel = params.get("profile") ?? localStorage.getItem("hkw-bot-profile") ?? "";
    const cur = bots.find((p) => String(p.id) === String(sel)) || null;
    if (params.has("profile")) localStorage.setItem("hkw-bot-profile", params.get("profile"));
    const status = (r) => r.state === "HALTED" ? ["error", "정지"] : r.state === "REDUCING" ? ["attention", "청산만"]
      : r.positions[r.symbol] ? ["running", "보유 중"] : ["idle", "대기"];
    const sname = (p) => `${(STRAT[p.strategy] || { label: p.strategy }).label.split(" ")[0]} ${Object.values(p.params || {}).join("/")}${p.stop_loss_pct ? ` · 손절 ${p.stop_loss_pct}%` : ""}${p.take_profit_pct ? ` · 익절 ${p.take_profit_pct}%` : ""}`;
    const mkt = (p) => p.market === "crypto" ? "코인" : p.market === "stock" ? "주식" : "섞임";
    const totalOf = (p) => p.bots.krw_return_pct ?? p.bots.usd_return_pct;
    const weekOf = (p) => num(p.bots.krw_start) ? p.bots.krw_week_pct : p.bots.usd_week_pct;
    const head = pageHeader("자동매매", "프로필마다 정한 전략으로 봇이 코인이나 주식을 모의매매(가상 체결)합니다. 실제 돈은 움직이지 않습니다.",
      `<a class="hk-btn hk-btn--sm" href="#/backtest">백테스트</a><button class="hk-btn hk-btn--sm" type="button" data-prof-bt>과거로 돌려 비교</button><button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-prof-add>프로필 만들기</button>`);
    if (!bots.length) return head + empty("trend", "자동매매 프로필이 없습니다", "「프로필 만들기」로 코인이나 주식 프로필을 만들고 전략과 종목을 정하면 봇이 가상으로 사고팝니다.", '<button class="hk-btn" type="button" data-prof-add>프로필 만들기</button>');
    const seg = `<fieldset class="hk-segmented" aria-label="프로필"><label><input type="radio" name="botprof" value="" ${cur ? "" : "checked"}>전체 비교</label>${bots.map((p) => `<label><input type="radio" name="botprof" value="${p.id}" ${cur && cur.id === p.id ? "checked" : ""}>${esc(p.name)}</label>`).join("")}</fieldset>`;
    if (!cur) {
      const table = `<section class="hk-panel" aria-labelledby="bt-cmp"><div class="hk-panel__header"><h2 class="hk-panel__title" id="bt-cmp">프로필 비교</h2><span class="hk-text-caption hk-text-muted">같은 가상 체결로 방식만 다르게 돌린 결과입니다</span></div>
        <div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">프로필</th><th scope="col">시장</th><th scope="col">전략</th><th scope="col" class="hk-num">봇</th><th scope="col" class="hk-num">보유 중</th><th scope="col" class="hk-num">거래</th><th scope="col" class="hk-num">가상 평가</th><th scope="col" class="hk-num">1주</th><th scope="col" class="hk-num">시작 이후</th><th scope="col">추이</th></tr></thead><tbody>${bots.map((p) => `<tr>
          <td><a href="#/bots?profile=${p.id}"><b>${esc(p.name)}</b></a></td><td><span class="hk-tag">${mkt(p)}</span></td><td class="hk-text-caption">${esc(sname(p))}</td>
          <td class="hk-num">${p.bots.count}</td><td class="hk-num">${p.bots.holding}</td><td class="hk-num">${p.bots.closed_trades}</td>
          <td class="hk-num">${num(p.bots.krw_start) ? esc(won(p.bots.krw_equity)) : ""}${num(p.bots.usd_start) ? `<div>${esc(money2(p.bots.usd_equity, "USD"))}</div>` : ""}</td>
          <td class="hk-num">${weekOf(p) == null ? "-" : pctCell(weekOf(p))}</td>
          <td class="hk-num">${totalOf(p) == null ? "-" : pctCell(totalOf(p))}</td>
          <td>${spark((hist.profiles.find((h) => h.id === p.id) || { points: [] }).points.map((x) => num(x.krw_pct ?? x.usd_pct)))}</td></tr>`).join("")}</tbody></table></div>
        <p class="hk-text-caption hk-text-muted">수익률은 봇들의 가상 평가액 합계로 셉니다(주식 프로필은 원화와 달러를 따로 세고, 원화 봇이 없으면 달러 기준). 성적은 하루 한 줄씩 쌓이고, 월요일 아침에 주간 성적 알림이 갑니다.</p></section>`;
      return head + `<div class="hk-cluster">${seg}</div>` + table;
    }
    const mine = rows.filter((r) => r.profile === cur.id);
    const counts = {};
    mine.forEach((r) => { const [st] = status(r); counts[st] = (counts[st] || 0) + 1; });
    const cards = mine.map((r) => {
      const [st, label] = status(r);
      const pos = r.positions[r.symbol];
      const ret = num(r.equity) / num(r.start_cash || 1000000) - 1;
      return `<article class="hk-card hk-card--object" data-status="${st}" data-st="${st}">
        <div class="hk-card__top"><span class="hk-badge" data-status="${st}">${esc(label)}</span><time>${esc((r.last_closed_bar || "").slice(0, 10))} 봉</time></div>
        <button class="hk-card__open" type="button" data-open="#/backtest?symbol=${encodeURIComponent(r.symbol)}&strategy=${encodeURIComponent(cur.strategy)}${Object.entries(cur.params).map(([k, v]) => `&p_${k}=${v}`).join("")}">${esc(r.symbol.replace("KRW-", ""))}</button>
        <p class="hk-card__meta">현재가 ${esc(money2(r.last_price, r.currency))} · ${pos ? `보유 ${esc(Number(pos.qty).toPrecision(5))}` : "현금"}</p>
        <p class="hk-card__quote">평가 ${esc(money2(r.equity, r.currency))} (${ret >= 0 ? "+" : ""}${(ret * 100).toFixed(2)}%) · 종료 거래 ${r.closed_trades}건</p>
        <div class="hk-card__tags"><span class="hk-tag">${esc(MKT[r.market] || "업비트")}</span><span class="hk-tag">모의매매</span></div>
        <div class="hk-card__footer"><button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-bot-del="${esc(r.symbol)}">빼기</button></div></article>`;
    }).join("");
    const waiting = cur.symbols.filter((s) => !mine.some((r) => r.symbol === s));
    const chip = (st, label) => counts[st] ? `<button class="hk-chip" type="button" aria-pressed="false" data-status="${st}" data-filter="${st}"><span class="hk-dot" aria-hidden="true"></span>${label} <b class="hk-chip__count">${counts[st]}</b></button>` : "";
    return head + `<div class="hk-cluster">${seg}</div>` +
      `<section class="hk-panel" aria-labelledby="bt-p"><div class="hk-panel__header"><h2 class="hk-panel__title" id="bt-p">${esc(cur.name)} <span class="hk-tag">${mkt(cur)}</span></h2>
        <div class="hk-cluster"><button class="hk-btn hk-btn--sm" type="button" data-bot-more>봇 더하기</button><button class="hk-btn hk-btn--sm" type="button" data-prof-notify="${cur.notify_trades === false ? "1" : ""}" aria-pressed="${cur.notify_trades !== false}">${cur.notify_trades === false ? "체결 알림 켜기" : "체결 알림 끄기"}</button><button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-prof-del>프로필 지우기</button></div></div>
        <p class="hk-panel__desc">${esc(sname(cur))} · 봇 ${cur.bots.count}개 · 보유 ${cur.bots.holding} · 거래 ${cur.bots.closed_trades}건${cur.bots.krw_return_pct == null ? "" : ` · 수익률 ${esc(cur.bots.krw_return_pct)}%`}</p></section>` +
      (waiting.length ? banner("info", "첫 봉을 기다리는 봇", `${waiting.join(", ")}: 몇 분 안에 일봉을 읽고 시작합니다.`) : "") +
      (mine.length ? `<div class="hk-chips hk-chips--scroll" role="group" aria-label="상태로 거르기">${chip("running", "보유 중")}${chip("idle", "대기")}${chip("attention", "청산만")}${chip("error", "정지")}</div>
      <div class="hk-grid" style="--hk-grid-min: 15rem" id="inv-cards">${cards}</div>` : "");
  },
  bind(el, params) {
    const sel = params?.get?.("profile") ?? localStorage.getItem("hkw-bot-profile") ?? "";
    $$("[data-prof-add]", el).forEach((b) => b.addEventListener("click", () => botProfileDialog()));
    $("[data-prof-bt]", el)?.addEventListener("click", () => profileBacktestDialog());
    $$('input[name="botprof"]', el).forEach((r) => r.addEventListener("change", () => { localStorage.setItem("hkw-bot-profile", r.value); location.hash = r.value ? `#/bots?profile=${r.value}` : "#/bots?profile="; }));
    const profile = Number(sel);
    $("[data-bot-more]", el)?.addEventListener("click", async () => { const ps = await api("paper/profiles"); const p = ps.find((x) => x.id === profile); if (p) addProfileBotDialog(p); });
    $("[data-prof-notify]", el)?.addEventListener("click", async (e) => {
      const on = Boolean(e.currentTarget.dataset.profNotify);
      try { await api("tools/update_paper_profile", { profile, notify_trades: on }); toast(on ? "이 프로필의 체결 알림을 켰습니다." : "이 프로필의 체결 알림을 껐습니다. 봇은 그대로 돕니다."); refresh(); }
      catch (err) { toast(err.message); }
    });
    $("[data-prof-del]", el)?.addEventListener("click", () => confirmDialog("이 프로필을 지울까요?", "프로필의 봇과 가상 체결 기록이 모두 지워집니다. 실제 돈과는 상관없습니다.", "지우기",
      async () => { await api("tools/delete_paper_profile", { profile }); localStorage.setItem("hkw-bot-profile", ""); toast("프로필을 지웠습니다."); location.hash = "#/bots?profile="; refresh(); }));
    $$("[data-bot-del]", el).forEach((b) => b.addEventListener("click", () => confirmDialog(`${b.dataset.botDel} 봇을 뺄까요?`, "이 봇의 가상 체결 기록도 함께 지워집니다.", "빼기",
      async () => { await api("tools/remove_profile_bot", { profile, symbol: b.dataset.botDel }); toast("봇을 뺐습니다."); refresh(); })));
    $$("[data-open]", el).forEach((b) => b.addEventListener("click", () => { location.href = b.dataset.open; }));
    $$("[data-filter]", el).forEach((c) => c.addEventListener("click", () => {
      const on = c.getAttribute("aria-pressed") !== "true";
      $$("[data-filter]", el).forEach((x) => x.setAttribute("aria-pressed", "false"));
      c.setAttribute("aria-pressed", String(on));
      $$("#inv-cards [data-st]", el).forEach((card) => (card.hidden = on && card.dataset.st !== c.dataset.filter));
    }));
  },
};

const CHANNEL = { web: "웹", "web-agent": "자산 도우미", mcp: "MCP", oauth: "OAuth 연결", notify: "알림", cli: "서버 CLI" };
const RESULT = { ok: ["success", "성공"], error: ["error", "실패"], denied: ["attention", "거부"] };
function describe(a) {
  const act = a.action;
  if (act.startsWith("tool:")) return `${act.slice(5)}${a.target === "read" ? " (조회)" : a.target === "destructive" ? " (삭제)" : a.target === "write" ? " (수정)" : ""}`;
  return act.replace(/^api:/, "").replace(/^mcp:/, "MCP ").replace(/^oauth:/, "OAuth ").replace(/^agent:/, "도우미 ");
}
routes.activity = {
  title: "기록",
  state: { limit: 100 },
  async render(params) {
    const f = { channel: params.get("channel") || "", status: params.get("status") || "", q: params.get("q") || "" };
    const res = await api("activity?" + qs({ ...f, limit: this.state.limit }));
    const ts = (s) => { const d = new Date(s), p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
    const total = Object.values(res.counts).reduce((x, y) => x + y, 0);
    const chip = (k, label, n) => `<a class="hk-chip" href="#/activity?${qs({ ...f, channel: k })}" aria-pressed="${f.channel === k}">${esc(label)}${n != null ? ` <b class="hk-chip__count">${n}</b>` : ""}</a>`;
    const rows = res.items.map((a) => {
      const [st, label] = RESULT[a.status] || ["", a.status];
      return `<tr><td class="hkw-nowrap">${esc(ts(a.ts))}</td><td><span class="hk-badge">${esc(CHANNEL[a.channel] || a.channel)}</span></td>
        <td>${esc(a.actor)}</td>
        <td><details class="hkw-detail"><summary>${esc(describe(a))}</summary><pre>${esc(JSON.stringify(a.detail, null, 1))}</pre></details></td>
        <td><span class="hk-badge" data-status="${st}">${esc(label)}</span></td><td class="hk-text-muted">${esc(a.ip || "-")}</td></tr>`;
    }).join("");
    return pageHeader("기록", "웹, 자산 도우미, MCP(Grok Bot 등), 서버에서 들어온 모든 요청을 남깁니다. 조회도 남고, 지우거나 고칠 수 없습니다.") +
      `<div class="hk-chips hk-chips--scroll" role="group" aria-label="경로로 거르기">${chip("", "전체", f.channel ? null : total)}${Object.entries(CHANNEL).map(([k, v]) => chip(k, v, res.counts[k] || 0)).join("")}</div>
      <form class="hk-toolbar" role="search" id="act-filter">
        <label class="hk-visually-hidden" for="act-q">기록 검색</label><input class="hk-input" id="act-q" name="q" type="search" value="${esc(f.q)}" placeholder="도구 이름, 계좌, 클라이언트로 찾기">
        <div class="hk-select"><select name="status" aria-label="결과">${[["", "모든 결과"], ["ok", "성공"], ["error", "실패"], ["denied", "거부"]].map(([v, t]) => `<option value="${v}" ${v === f.status ? "selected" : ""}>${t}</option>`).join("")}</select></div>
        <input type="hidden" name="channel" value="${esc(f.channel)}">
      </form>
      <section class="hk-panel" aria-labelledby="act-t"><div class="hk-panel__header"><h2 class="hk-panel__title" id="act-t">최근 ${res.items.length}${res.more ? "+" : ""}건</h2><span class="hk-text-muted hk-text-ui">행을 누르면 자세히 보입니다</span></div>
        ${res.items.length ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">시각</th><th scope="col">경로</th><th scope="col">누가</th><th scope="col">무엇을</th><th scope="col">결과</th><th scope="col">IP</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="hk-text-muted hk-text-ui">기록이 없습니다.</p>'}
        ${res.more ? `<div class="hk-actions"><button class="hk-btn" type="button" data-more>더 보기</button></div>` : ""}</section>`;
  },
  bind(el) {
    const form = $("#act-filter", el);
    const apply = () => { this.state.limit = 100; location.hash = "#/activity?" + qs(Object.fromEntries(new FormData(form))); };
    form?.addEventListener("change", apply);
    form?.addEventListener("submit", (e) => { e.preventDefault(); apply(); });
    $("[data-more]", el)?.addEventListener("click", () => { this.state.limit += 100; refresh(); });
  },
};

// 구독 AI: 오른쪽 채팅을 Claude Code, Codex, Grok Build CLI로 돌린다. 서버에서 기기 코드 로그인을 하고 주소·코드를 보여 준다.
function aiPanel(ai) {
  const row = (p) => {
    const st = p.logged_in ? (p.selected ? ["success", "채팅에 쓰는 중"] : ["success", "로그인됨"]) : p.installed ? ["", "로그인 안 됨"] : ["error", "CLI 없음"];
    const lg = p.login && p.login.state === "waiting" ? p.login : null;
    const loginBox = lg ? `<div class="hk-banner hk-banner--info" data-ai-wait="${esc(p.id)}"><div class="hk-banner__body">
        <p class="hk-text-ui"><b>1.</b> <a href="${esc(lg.url)}" target="_blank" rel="noopener noreferrer">${esc(p.site)} 로그인 열기</a>${lg.code ? ` <b>2.</b> 코드 <code>${esc(lg.code)}</code>를 확인해 승인하세요.` : " <b>2.</b> 승인 뒤 나오는 코드를 아래에 붙여 넣으세요."}</p>
        ${lg.needs_code ? `<form class="hk-actions" data-ai-code="${esc(p.id)}"><input class="hk-input" name="code" autocomplete="off" spellcheck="false" placeholder="브라우저에 나온 코드" aria-label="로그인 코드" required><button class="hk-btn hk-btn--sm hk-btn--primary" type="submit">코드 넣기</button></form>` : `<p class="hk-help">승인하면 이 화면이 저절로 바뀝니다.</p>`}</div></div>` : "";
    return `<tr><td><b>${esc(p.label)}</b><div class="hk-text-caption hk-text-muted">${esc(p.plan)}</div></td>
      <td><span class="hk-badge" data-status="${st[0]}">${st[1]}</span>${p.login && p.login.state === "error" ? `<div class="hk-text-caption" style="color: var(--hk-color-danger-text)">${esc(p.login.error || "")}</div>` : ""}</td>
      <td class="hkw-table-actions">${p.logged_in ? `${p.selected ? "" : `<button class="hk-btn hk-btn--sm hk-btn--primary" type="button" data-ai-select="${esc(p.id)}">채팅에 쓰기</button>`}<button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-ai-logout="${esc(p.id)}" data-label="${esc(p.label)}">로그아웃</button>`
        : `<button class="hk-btn hk-btn--sm" type="button" data-ai-login="${esc(p.id)}" ${p.installed ? "" : "disabled"}>${lg ? "다시 로그인" : "로그인"}</button>`}</td></tr>
      ${loginBox ? `<tr><td colspan="3">${loginBox}</td></tr>` : ""}`;
  };
  return `<section class="hk-panel" aria-labelledby="cn-sub" id="ai-sub"><div class="hk-panel__header"><h2 class="hk-panel__title" id="cn-sub">구독 AI (오른쪽 채팅)</h2><span class="hk-text-ui hk-text-muted">${ai.api_key ? "API 키가 있어 그쪽을 씁니다" : ai.active ? "연결됨" : "로그인 필요"}</span></div>
    <p class="hk-panel__desc">쓰고 있는 구독 계정으로 서버의 AI CLI에 로그인하면 오른쪽 채팅이 그 AI로 답합니다. API 키는 필요 없고 구독 사용량을 씁니다. CLI는 hkwallet 도구만 쓰고, 장부를 고치는 일은 채팅에서 허용해야 실행됩니다.</p>
    <div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">AI</th><th scope="col">상태</th><th scope="col"><span class="hk-visually-hidden">작업</span></th></tr></thead><tbody>${ai.providers.map(row).join("")}</tbody></table></div></section>`;
}
let aiPoll = null;
function bindAi(el) {
  clearInterval(aiPoll);
  if ($("[data-ai-wait]", el)) {
    // 로그인을 기다리는 동안 3초마다 상태를 보고, 끝나면 화면을 새로 그린다.
    aiPoll = setInterval(async () => {
      if (!document.body.contains(el)) return clearInterval(aiPoll);
      const ai = await api("ai").catch(() => null);
      if (ai && !ai.providers.some((p) => p.login && p.login.state === "waiting")) { clearInterval(aiPoll); toast(ai.active ? "로그인했습니다. 오른쪽 채팅에서 물어보세요." : "로그인이 끝나지 않았습니다."); refresh(); chat.greet(); }
    }, 3000);
  }
  $$("[data-ai-login]", el).forEach((b) => b.addEventListener("click", async () => {
    b.disabled = true;
    try { const r = await api("ai/login", { cli: b.dataset.aiLogin }); window.open(r.url, "_blank", "noopener"); refresh(); }
    catch (err) { toast(err.message); b.disabled = false; }
  }));
  $$("[data-ai-code]", el).forEach((f) => f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("button", f); btn.disabled = true;
    try { await api("ai/code", { cli: f.dataset.aiCode, code: new FormData(f).get("code") }); toast("로그인했습니다. 오른쪽 채팅에서 물어보세요."); refresh(); chat.greet(); }
    catch (err) { toast(err.message); btn.disabled = false; }
  }));
  $$("[data-ai-select]", el).forEach((b) => b.addEventListener("click", async () => {
    try { await api("ai/select", { cli: b.dataset.aiSelect }); toast("오른쪽 채팅이 이 AI를 씁니다."); refresh(); chat.greet(); }
    catch (err) { toast(err.message); }
  }));
  $$("[data-ai-logout]", el).forEach((b) => b.addEventListener("click", () =>
    confirmDialog(`${b.dataset.label}에서 로그아웃할까요?`, "서버에 남은 로그인 정보를 지웁니다. 다시 쓰려면 로그인하면 됩니다.", "로그아웃",
      async () => { await api("ai/logout", { cli: b.dataset.aiLogout }); toast("로그아웃했습니다."); refresh(); chat.greet(); })));
}

const receivesText = (r) => (!r || (!r.kinds && !r.profiles) ? "" :
  `<div class="hk-text-muted">정기 확인: ${esc(r.kinds ? `${r.kinds.length}종류` : "모든 종류")}${r.profiles ? ` · 체결은 ${esc(r.profiles.join(", "))}` : ""}</div>`);
// 「받을 알림」: 앱 연결·연결 키·웹훅 받는 곳마다 받을 종류(와 앱이면 자동매매 프로필)를 고른다. 아무것도 안 고르면 전부.
async function receivesDialog(b) {
  const [al, profs] = await Promise.all([api("alerts"), b.dataset.receives === "target" ? [] : api("paper/profiles").catch(() => [])]);
  const kinds = JSON.parse(b.dataset.kinds || "null"), picked = JSON.parse(b.dataset.profiles || "null");
  const box = (name, v, t, on) => `<label class="hk-check"><input type="checkbox" name="${name}" value="${esc(v)}" ${on ? "checked" : ""}>${esc(t)}</label>`;
  const named = profs.filter((p) => p.id);
  dialog({ title: `${b.dataset.label} · 받을 알림`, submit: "저장",
    body: `<p class="hk-help">고른 것만 보냅니다. 하나도 안 고르면 전부 보냅니다. 알림을 만드는 기준(큰 지출 금액 등)은 설정 → 알림에서 모든 곳에 같게 정합니다.</p>
      <fieldset class="hk-stack" style="border: 0; padding: 0; margin: 0"><legend class="hk-label">종류</legend><div class="hk-cluster">${Object.entries(al.rules.kinds).map(([k, t]) => box("kind", k, t, kinds?.includes(k))).join("")}</div></fieldset>` +
      (named.length ? `<fieldset class="hk-stack" style="border: 0; padding: 0; margin: 0"><legend class="hk-label">자동매매 체결은 이 프로필만</legend><div class="hk-cluster">${named.map((p) => box("profile", p.name, p.name, picked?.includes(p.name))).join("")}</div></fieldset>` : ""),
    async onSubmit(_v, form) {
      const all = (n) => $$(`input[name="${n}"]:checked`, form).map((i) => i.value);
      const k = all("kind"), p = all("profile");
      if (b.dataset.receives === "target") await api("tools/configure_notification_webhook", { target_id: b.dataset.id, kinds: k.length ? k : null });
      else await api("connections/receives", { [b.dataset.receives]: b.dataset.id, kinds: k.length ? k : null, profiles: p.length ? p : null });
      toast("받을 알림을 저장했습니다."); refresh();
    } });
}

routes.connections = {
  title: "연결",
  async render() {
    const [conns, creds, accts, keys, ai, about] = await Promise.all([api("connections"), api("credentials"), api("accounts"), api("keys").catch(() => []), api("ai").catch(() => null), api("about")]);
    const ts = (s) => s ? new Date(typeof s === "number" ? s * 1000 : s).toLocaleString("ko-KR", { hour12: false, dateStyle: "short", timeStyle: "short" }) : "-";
    const ago = (s) => { if (!s) return "쓴 적 없음"; const m = Math.round((Date.now() - (typeof s === "number" ? s * 1000 : Date.parse(s))) / 60000); return m < 1 ? "방금" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
    const credForm = (c) => {
        const acctOpts = c.account_kind ? accts.filter((a) => a.kind === c.account_kind || (c.account_kind === "brokerage" && ["brokerage", "pension"].includes(a.kind))) : [];
        const badge = c.error ? `<span class="hk-badge" data-status="error">키 오류</span>` : c.configured ? `<span class="hk-badge" data-status="success">${c.source === "env" ? "서버 설정으로 연결됨" : "연결됨"}</span>` : `<span class="hk-badge">설정 안 됨</span>`;
        return `<form class="hkw-cred" data-cred="${esc(c.provider)}" autocomplete="off">
          <div class="hk-panel__header"><h3 class="hk-label">${esc(c.label)}</h3>${badge}</div>
          <p class="hk-help">${esc(c.help)}${c.last_sync ? ` · 마지막 동기화 ${esc(ts(c.last_sync))} ${esc(c.last_status || "")}` : ""}${c.error ? ` · ${esc(c.error)}` : ""}</p>
          <div class="hkw-mapping">
            ${c.fields.map((f) => field(`cr-${c.provider}-${f.name}`, f.label, input(`cr-${c.provider}-${f.name}`, f.name,
              f.secret ? `type="password" autocomplete="new-password" placeholder="${f.hint ? `저장됨 ${esc(f.hint)} · 바꿀 때만 입력` : "입력"}"`
                : `value="${esc(f.hint || "")}" placeholder="${c.provider === "llm" && f.name === "base_url" ? "https://api.x.ai/v1" : c.provider === "llm" && f.name === "model" ? "예: grok-4" : ""}"`))).join("")}
            ${c.account_kind ? field(`cr-${c.provider}-acc`, "맞출 계좌", select(`cr-${c.provider}-acc`, "account", accountOptions(acctOpts, c.account_id, "계좌를 골라 주세요")),
              acctOpts.length ? "" : "먼저 계좌 화면에서 이 회사 계좌를 추가해 주세요") : ""}
          </div>
          ${c.options.map((o) => `<label class="hk-check"><input type="checkbox" name="opt_${o.name}" ${o.value ? "checked" : ""}>${esc(o.label)}</label>`).join("")}
          <div class="hk-actions">
            ${c.provider === "llm" ? `<button class="hk-btn hk-btn--sm" type="button" data-cred-test>연결 확인</button>` : `<button class="hk-btn hk-btn--sm" type="button" data-cred-sync ${c.configured ? "" : "disabled"}>지금 가져오기</button>`}
            ${c.source === "settings" ? `<button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-cred-del>지우기</button>` : ""}
            <button class="hk-btn hk-btn--sm" type="submit">저장</button></div></form>`;
    };
    const active = conns.filter((c) => c.active);
    const brokers = creds.filter((c) => c.account_kind);
    const llm = creds.find((c) => c.provider === "llm");
    const mcpUrl = about.mcp_url;
    const appRows = conns.map((c) => `<tr><td><b>${esc(c.label)}</b></td>
      <td>${c.scope.includes("write") ? '<span class="hk-badge" data-status="attention">조회·수정</span>' : '<span class="hk-badge">조회만</span>'}</td>
      <td>${esc(ts(c.created_at))}</td><td>${esc(ago(c.last_used))}</td>
      <td class="hk-text-caption">${c.events && c.events.length ? c.events.map((e) => `<span class="hk-tag">${esc(e.event_name)}</span>`).join(" ") : '<span class="hk-text-muted">없음</span>'}${receivesText(c.receives)}</td>
      <td>${c.notify === "muse"
        ? (c.last_poll ? `<span class="hk-badge" data-status="success">정기 확인</span> <span class="hk-text-caption hk-text-muted">${esc(ago(c.last_poll))}</span>` : '<span class="hk-badge" data-status="attention">아직 확인 안 함</span>')
        : c.notify ? '<span class="hk-badge" data-status="success">받음</span>' : '<span class="hk-text-muted">안 받음</span>'}</td>
      <td>${c.active ? '<span class="hk-badge" data-status="success">연결됨</span>' : '<span class="hk-badge">만료</span>'}</td>
      <td class="hkw-table-actions"><button class="hk-btn hk-btn--sm" type="button" data-receives="grant" data-id="${esc(c.id)}" data-label="${esc(c.label)}" data-kinds="${esc(JSON.stringify(c.receives?.kinds ?? null))}" data-profiles="${esc(JSON.stringify(c.receives?.profiles ?? null))}">받을 알림</button><button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-revoke="${esc(c.id)}" data-label="${esc(c.label)}">끊기</button></td></tr>`).join("");
    const brokerRows = brokers.map((c) => `<tr><td><b>${esc(c.label)}</b></td>
      <td>${c.error ? '<span class="hk-badge" data-status="error">키 오류</span>' : c.configured ? `<span class="hk-badge" data-status="success">${c.source === "env" ? "서버 설정" : "연결됨"}</span>` : '<span class="hk-badge">설정 안 됨</span>'}</td>
      <td>${esc((accts.find((a) => a.id === c.account_id) || {}).name || "-")}</td>
      <td class="hk-text-caption">${c.last_sync ? `${esc(ago(c.last_sync))} · ${esc(c.last_status || "")}` : "-"}</td>
      <td class="hkw-table-actions"><a class="hk-btn hk-btn--sm" href="#cred-${esc(c.provider)}" data-open-cred="${esc(c.provider)}">${c.configured ? "고치기" : "키 넣기"}</a></td></tr>`).join("");
    return pageHeader("연결", "hkwallet에 연결된 AI 앱(MCP), 증권사·거래소, 자산 도우미 AI를 한곳에서 관리합니다.") +
      `<div class="hk-grid hkw-keys">${statCard("AI 앱 (MCP)", `${active.length}개`, active.length ? active.map((c) => c.label).join(", ") : "연결된 앱 없음")}${statCard("증권·거래소", `${brokers.filter((c) => c.configured).length}곳`, `${brokers.length}곳 중 연결`)}${statCard("이 창의 채팅", llm && llm.configured ? "API로 연결됨" : ai && ai.active ? `${ai.providers.find((p) => p.id === ai.active).label} 구독` : "연결 안 됨", llm && llm.configured ? (llm.fields.find((f) => f.name === "model") || {}).hint || "" : ai && ai.active ? "구독 AI로 답합니다" : "아래 「구독 AI」에서 로그인해 주세요")}</div>` +
      (ai ? aiPanel(ai) : "") +
      `<section class="hk-panel" aria-labelledby="cn-mcp"><div class="hk-panel__header"><h2 class="hk-panel__title" id="cn-mcp">AI 앱 (MCP)</h2><span class="hk-text-ui hk-text-muted">${active.length}개 연결됨</span></div>
        <p class="hk-panel__desc">Cursor, Claude, ChatGPT, Grok 같은 앱의 커넥터(원격 MCP)에 아래 주소를 넣으면 이 사이트의 승인 화면을 거쳐 연결됩니다. 알림은 연결 승인 화면의 「알림 받기」로 정하고, 앱이 웹훅을 직접 설정합니다. Meta Muse처럼 웹훅을 못 받는 앱은 정해 둔 때마다 새 알림을 확인합니다. 웹훅을 받을 수 있는 앱은 MCP events로 도구 변경(tools.list_changed), 큰 지출, 구독 결제 같은 알림을 구독합니다. 모든 요청은 「기록」에 남습니다.</p>
        <div class="hkw-copy"><code>${mcpUrl}</code><button class="hk-btn hk-btn--sm" type="button" data-copy="${mcpUrl}">${icon("copy")}주소 복사</button></div>
        ${conns.some((c) => c.active && c.notify === "muse" && !c.last_poll) ? `<div class="hk-banner hk-banner--info">${icon("info")}<div class="hk-banner__body"><p class="hk-banner__title">Meta Muse가 아직 알림을 확인하지 않았습니다</p><p>Muse에게 이렇게 말하세요. 확인 사이에 생긴 알림도 읽을 때까지 남아 있습니다.</p><div class="hkw-copy"><code>30분마다 hkwallet 커넥터의 list_unread_activity로 새 알림을 확인하고, 있으면 알려 줘</code><button class="hk-btn hk-btn--sm" type="button" data-copy="30분마다 hkwallet 커넥터의 list_unread_activity로 새 알림을 확인하고, 있으면 알려 줘">${icon("copy")}복사</button></div></div></div>` : ""}
        ${conns.length ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">앱</th><th scope="col">권한</th><th scope="col">연결한 때</th><th scope="col">마지막 사용</th><th scope="col">받는 알림</th><th scope="col">알림</th><th scope="col">상태</th><th scope="col"><span class="hk-visually-hidden">작업</span></th></tr></thead><tbody>${appRows}</tbody></table></div>`
          : '<p class="hk-text-muted hk-text-ui">연결된 앱이 없습니다.</p>'}</section>` +
      `<section class="hk-panel" aria-labelledby="cn-keys"><div class="hk-panel__header"><h2 class="hk-panel__title" id="cn-keys">연결 키</h2><button class="hk-btn hk-btn--sm" type="button" data-key-new>키 만들기</button></div>
        <p class="hk-panel__desc">OAuth 승인 화면을 띄우지 못하는 앱(Codex CLI, Claude Code, Paseo)은 위 MCP 주소에 이 키를 <code>Authorization: Bearer</code>로 넣어 연결합니다. 조회와 장부 수정을 모두 할 수 있으니 쓰지 않는 키는 끊어 주세요. 키는 만들 때 한 번만 보입니다.</p>
        ${keys.length ? `<div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">이름</th><th scope="col">만든 때</th><th scope="col">마지막 사용</th><th scope="col"><span class="hk-visually-hidden">작업</span></th></tr></thead><tbody>${keys.map((k) => `<tr><td><b>${esc(k.name)}</b></td><td>${esc(ts(k.createdAt))}</td><td>${esc(ago(k.lastUsedAt))}</td>
          <td class="hkw-table-actions"><button class="hk-btn hk-btn--sm" type="button" data-receives="key" data-id="${esc(k.id)}" data-label="${esc(k.name)}" data-kinds="${esc(JSON.stringify(k.receives?.kinds ?? null))}" data-profiles="${esc(JSON.stringify(k.receives?.profiles ?? null))}">받을 알림</button><button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-key-del="${esc(k.id)}" data-label="${esc(k.name)}">끊기</button></td></tr>`).join("")}</tbody></table></div>` : '<p class="hk-text-muted hk-text-ui">만든 키가 없습니다.</p>'}</section>` +
      `<section class="hk-panel" aria-labelledby="cn-br"><div class="hk-panel__header"><h2 class="hk-panel__title" id="cn-br">증권사·거래소</h2><span class="hk-text-ui hk-text-muted">잔고만 10분마다 읽습니다</span></div>
        <div class="hk-table-wrap"><table class="hk-table"><thead><tr><th scope="col">회사</th><th scope="col">상태</th><th scope="col">맞출 계좌</th><th scope="col">마지막 동기화</th><th scope="col"><span class="hk-visually-hidden">작업</span></th></tr></thead><tbody>${brokerRows}</tbody></table></div>
        <p class="hk-help">키는 서버에 암호화해 저장하고 끝 네 자리만 보여 줍니다. 주문 권한은 쓰지 않습니다. 넣을 허용 IP는 각 키 설명에 있습니다.</p>
        ${brokers.map((c) => `<details class="hkw-details" id="cred-${esc(c.provider)}"><summary>${esc(c.label)} 키</summary>${credForm(c)}</details>`).join("")}</section>` +
      (llm ? `<section class="hk-panel" aria-labelledby="cn-ai"><div class="hk-panel__header"><h2 class="hk-panel__title" id="cn-ai">자산 도우미 AI (API 키, 선택)</h2></div><p class="hk-panel__desc">API 키를 넣으면 구독 AI 대신 이 키를 씁니다. 비워 두면 위의 구독 AI로 답합니다.</p>${credForm(llm)}</section>` : "");
  },
  bind(el) {
    bindAi(el);
    $$("[data-copy]", el).forEach((b) => b.addEventListener("click", async () => { await navigator.clipboard?.writeText(b.dataset.copy); toast("주소를 복사했습니다."); }));
    $$("[data-open-cred]", el).forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); const d = $(`#cred-${a.dataset.openCred}`, el); d.open = true; d.scrollIntoView({ block: "center" }); }));
    routes.settings.bind.call(this, el);
  },
};

routes.settings = {
  title: "설정",
  async render() {
    const [agent, cats, al] = await Promise.all([api("agent"), categories(), api("alerts")]);
    const ts = (s) => s ? new Date(typeof s === "number" ? s * 1000 : s).toLocaleString("ko-KR", { hour12: false }) : "-";
    const STATE = { delivered: ["success", "보냄"], queued: ["running", "보내는 중"], failed: ["error", "실패"], dropped: ["", "버림"] };

    const alertPanel = `<section class="hk-panel" aria-labelledby="st-alert"><div class="hk-panel__header"><h2 class="hk-panel__title" id="st-alert">알림</h2></div>
      <p class="hk-panel__desc">큰 지출, 예산, CSV 가져오기, 자동매매 체결, 외부 에이전트 연결, 보안 경고, 월간 요약을 보냅니다. 연결 확인을 마친 곳에만 보냅니다.</p>
      ${al.targets.length ? `<ul class="hk-list">${al.targets.map((t) => `<li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">${esc(t.label)}</span>
        <span class="hk-list__meta">${esc(t.provider_label)} · ${esc(t.host)}${t.last_at ? ` · 마지막 전송 ${esc(ts(t.last_at))} (${esc(t.last_status)})` : ""}</span></div>
        ${t.paused ? '<span class="hk-badge">멈춤</span>' : `<span class="hk-badge" data-status="${t.verified_at ? "success" : "attention"}">${t.verified_at ? "연결 확인됨" : "확인 필요"}</span>`}
        <div class="hk-cluster">${t.paused ? "" : `<button class="hk-btn hk-btn--sm" type="button" data-alert-test="${esc(t.id)}">테스트 보내기</button>`}
        ${t.provider === "mcp" ? "" : `<button class="hk-btn hk-btn--sm" type="button" data-alert-pause="${esc(t.id)}" data-paused="${t.paused ? "1" : ""}">${t.paused ? "다시 켜기" : "멈추기"}</button>
        <button class="hk-btn hk-btn--sm" type="button" data-alert-rename="${esc(t.id)}" data-label="${esc(t.label)}">이름</button>
        <button class="hk-btn hk-btn--sm" type="button" data-receives="target" data-id="${esc(t.id)}" data-label="${esc(t.label)}" data-kinds="${esc(JSON.stringify(t.kinds ?? null))}">받을 알림</button>`}
        <button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-alert-remove="${esc(t.id)}" data-label="${esc(t.label)}">끊기</button></div></li>`).join("")}</ul>`
        : '<p class="hk-text-muted hk-text-ui">아직 받는 곳이 없습니다. Grok Bot은 MCP로 연결한 뒤 「알림 받게 해줘」라고 하면 prepare_grok_webhook으로 직접 설정합니다.</p>'}
      <form id="alert-add" class="hkw-mapping">
        ${field("al-provider", "종류", select("al-provider", "provider", '<option value="discord">디스코드 웹훅</option><option value="paseo">Paseo Hub</option><option value="bearer">Bearer 웹훅</option>'))}
        ${field("al-url", "웹훅 주소", input("al-url", "url", 'type="url" required placeholder="https://discord.com/api/webhooks/..."'))}
        ${field("al-secret", "Bearer 키", input("al-secret", "secret", 'type="password" autocomplete="off" placeholder="Bearer만 필요"'))}
        <div class="hk-actions"><button class="hk-btn" type="submit">받는 곳 추가</button></div></form>
      <div class="hk-settings">
        <div class="hk-setting"><span class="hk-setting__label" id="lbl-big">큰 지출 기준<span class="hk-setting__desc">이 금액 이상 쓰면 알립니다</span></span>
          <div class="hk-setting__control"><label class="hk-visually-hidden" for="al-big">큰 지출 기준(원)</label><input class="hk-input" id="al-big" inputmode="numeric" value="${esc(nf.format(al.rules.large_expense_krw))}" style="max-inline-size: 10rem; text-align: end"></div></div>
        <div class="hk-setting"><span class="hk-setting__label" id="lbl-kinds">보낼 알림</span>
          <div class="hk-setting__control hk-cluster" role="group" aria-labelledby="lbl-kinds">${Object.entries(al.rules.kinds).map(([k, v]) =>
            `<label class="hk-check"><input type="checkbox" data-kind="${k}" ${al.rules.enabled.includes(k) ? "checked" : ""}>${esc(v)}</label>`).join("")}</div></div>
      </div>
      ${al.history.length ? `<h3 class="hk-label">최근 알림</h3><ul class="hk-list">${al.history.slice(0, 10).map((e) => {
        const d = e.deliveries[0]; const st = d ? (STATE[d.state] || ["", d.state]) : ["", "받는 곳 없음"];
        return `<li class="hk-list__item"><div class="hk-list__main"><span class="hk-list__title">${esc(e.title)}</span><span class="hk-list__meta">${esc(ts(e.created_at))} · ${esc(e.text)}</span></div>
          <span class="hk-badge" data-status="${st[0]}">${esc(st[1])}</span>${d && d.state === "failed" ? `<button class="hk-btn hk-btn--sm" type="button" data-alert-retry="${esc(e.id)}" data-target="${esc(d.target_id)}">다시 보내기</button>` : ""}</li>`;
      }).join("")}</ul>` : ""}</section>`;
    const accountPanel = `<section class="hk-panel" aria-labelledby="st-acc"><div class="hk-panel__header"><h2 class="hk-panel__title" id="st-acc">로그인</h2></div>
      <p class="hk-panel__desc">처음에 정한 비밀번호로 로그인합니다. 바꾸면 다른 기기는 모두 로그아웃됩니다.</p>
      <div class="hk-actions"><button class="hk-btn hk-btn--sm" type="button" data-pw>비밀번호 바꾸기</button><button class="hk-btn hk-btn--sm hk-btn--danger-subtle" type="button" data-logout>로그아웃</button></div></section>`;
    return pageHeader("설정", "") + accountPanel +
      `<section class="hk-panel" aria-labelledby="st-look"><h2 class="hk-panel__title" id="st-look">화면</h2>
        <div class="hk-settings">
          <div class="hk-setting"><span class="hk-setting__label" id="lbl-mode">모드</span>
            <fieldset class="hk-segmented hk-setting__control" aria-labelledby="lbl-mode">
              <label><input type="radio" name="mode" value="system" data-hk-mode checked>시스템</label>
              <label><input type="radio" name="mode" value="light" data-hk-mode>라이트</label>
              <label><input type="radio" name="mode" value="dark" data-hk-mode>다크</label></fieldset></div>
          <div class="hk-setting"><span class="hk-setting__label" id="lbl-size">글자 크기<span class="hk-setting__desc">이 기기에만 적용. 처음에는 작게로 시작합니다</span></span>
            <fieldset class="hk-segmented hk-setting__control" aria-labelledby="lbl-size">
              <label><input type="radio" name="text-size" value="sm" data-hk-text-size>작게</label>
              <label><input type="radio" name="text-size" value="md" data-hk-text-size checked>보통</label>
              <label><input type="radio" name="text-size" value="lg" data-hk-text-size>크게</label></fieldset></div>
          <div class="hk-setting"><span class="hk-setting__label" id="lbl-density">화면 밀도<span class="hk-setting__desc">기본은 촘촘하게입니다. 넉넉하게 하면 글자와 버튼이 커집니다</span></span>
            <fieldset class="hk-segmented hk-setting__control" aria-labelledby="lbl-density">
              <label><input type="radio" name="density" value="comfortable" data-hk-density>넉넉하게</label>
              <label><input type="radio" name="density" value="compact" data-hk-density checked>촘촘하게</label></fieldset></div>
          <div class="hk-setting"><span class="hk-setting__label" id="lbl-accent">테마 색</span>
            <fieldset class="hk-swatches" aria-labelledby="lbl-accent"><legend class="hk-visually-hidden">테마 색</legend>
              ${[["sage", "세이지"], ["classic", "클래식 블루"], ["peri", "페리"], ["mocha", "모카"], ["magenta", "마젠타"], ["graphite", "그래파이트"]].map(([v, t]) =>
                `<label class="hk-swatch" style="--_swatch: var(--hk-swatch-${v})"><input type="radio" name="accent" value="${v}" data-hk-accent><span>${t}</span></label>`).join("")}
            </fieldset></div>
        </div>
        <p class="hk-help">바꾸면 바로 적용되고 이 브라우저에 저장됩니다.</p></section>
      <section class="hk-panel" aria-labelledby="st-ai"><h2 class="hk-panel__title" id="st-ai">자산 도우미 (AI)</h2>
        ${agent.configured ? (agent.mode === "cli" ? `<p class="hk-text-ui"><b>${esc(agent.provider)}</b> 구독(${esc(agent.model)})으로 답합니다. 대화에는 장부 숫자가 함께 전송됩니다. <a href="#/connections">바꾸기</a></p>` : `<p class="hk-text-ui">${esc(agent.provider)}의 <b>${esc(agent.model)}</b> 모델을 씁니다. 대화에는 장부 숫자가 함께 전송됩니다.</p>`)
          : banner("warning", "AI가 아직 연결되지 않았습니다", "관리 → 연결의 「구독 AI」에서 Claude, ChatGPT, Grok 중 쓰고 있는 구독으로 로그인해 주세요.")}</section>
      <section class="hk-panel" aria-labelledby="st-rule"><div class="hk-panel__header"><h2 class="hk-panel__title" id="st-rule">자동 분류 규칙</h2></div>
        <form id="rule-form" class="hkw-mapping">
          ${field("r-pat", "거래처나 메모에 들어 있는 말", input("r-pat", "pattern", 'required placeholder="예: 스타벅스"'))}
          ${field("r-cat", "분류", select("r-cat", "category", categoryOptions(cats, "", { blank: "골라 주세요" }), "required"))}
          <div class="hk-actions"><button class="hk-btn" type="submit">규칙 추가</button></div></form></section>
      ${alertPanel}
      <section class="hk-panel" aria-labelledby="st-audit"><div class="hk-panel__header"><h2 class="hk-panel__title" id="st-audit">기록</h2><a class="hk-btn hk-btn--sm" href="#/activity">기록 보기</a></div>
        <p class="hk-panel__desc">웹, 자산 도우미, MCP, OAuth 연결, 서버 CLI에서 들어온 모든 요청을 지울 수 없게 남깁니다.</p></section>`;
  },
  bind(el) {
    $("[data-logout]", el)?.addEventListener("click", async () => {
      await fetch("/logout", { method: "POST", credentials: "same-origin" }); location.href = "/login";
    });
    $("[data-pw]", el)?.addEventListener("click", () => dialog({ title: "비밀번호 바꾸기", submit: "바꾸기",
      body: field("pw-cur", "지금 비밀번호", input("pw-cur", "current", 'type="password" autocomplete="current-password" required')) +
        field("pw-new", "새 비밀번호 (8자 이상)", input("pw-new", "password", 'type="password" autocomplete="new-password" minlength="8" required')) +
        field("pw-new2", "한 번 더", input("pw-new2", "confirm", 'type="password" autocomplete="new-password" minlength="8" required')),
      async onSubmit(v) { await api("owner/password", { current: v.current, password: v.password, confirm: v.confirm }); toast("비밀번호를 바꿨습니다. 다른 기기는 로그아웃됐습니다."); } }));
    window.HK?.init?.();
    $("#rule-form", el)?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target));
      try {
        const r = await api("tools/add_category_rule", { pattern: d.pattern, category: Number(d.category) });
        toast(`규칙을 추가했습니다. 기존 거래 ${r.applied}건에 적용했습니다.`);
        e.target.reset();
      } catch (err) { toast(err.message); }
    });
    $$("[data-cred]", el).forEach((form) => {
      const provider = form.dataset.cred;
      const collect = () => {
        const d = Object.fromEntries(new FormData(form));
        const fields = {}, options = {};
        for (const [k, v] of Object.entries(d)) if (k !== "account" && !k.startsWith("opt_")) fields[k] = v;
        $$('input[type="checkbox"][name^="opt_"]', form).forEach((c) => { options[c.name.slice(4)] = c.checked; });
        return { provider, fields, options, ...(d.account ? { account: Number(d.account) } : {}) };
      };
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        try { const r = await api("credentials/save", collect()); toast(r.configured ? "저장했습니다." : "저장했지만 아직 빠진 칸이 있습니다."); refresh(); }
        catch (err) { toast(err.message); }
      });
      $("[data-cred-sync]", form)?.addEventListener("click", async (e) => {
        e.target.disabled = true;
        try { const r = await api("credentials/sync", { provider }); toast(`종목 ${r.symbols.length}개를 가져왔습니다${r.cash != null ? `, 예수금 ${won(r.cash)}` : ""}.`); refresh(); }
        catch (err) { toast(err.message); refresh(); }
      });
      $("[data-cred-test]", form)?.addEventListener("click", async () => {
        try { await api("credentials/save", collect()); const r = await api("credentials/test-llm", {}); toast(`AI가 답했습니다: ${r.reply}`); refresh(); }
        catch (err) { toast(err.message); }
      });
      $("[data-cred-del]", form)?.addEventListener("click", () => confirmDialog("저장한 키를 지울까요?", "서버 환경변수에 같은 키가 있으면 그 값을 씁니다.", "지우기",
        async () => { await api("credentials/delete", { provider }); toast("키를 지웠습니다."); refresh(); }));
    });
    $("#alert-add", el)?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target));
      try {
        const r = await api("tools/set_notification_webhook", { provider: d.provider, url: d.url, ...(d.secret ? { secret: d.secret } : {}) });
        const t = await api("tools/test_notification_webhook", { target_id: r.target_id });
        toast(t.ok ? "받는 곳을 추가하고 테스트 알림을 보냈습니다." : `추가했지만 테스트가 실패했습니다 (${t.status ?? "연결 안 됨"}). 주소를 확인해 주세요.`);
        refresh();
      } catch (err) { toast(err.message); }
    });
    $$("[data-alert-test]", el).forEach((b) => b.addEventListener("click", async () => {
      try { const t = await api("tools/test_notification_webhook", { target_id: b.dataset.alertTest }); toast(t.ok ? "테스트 알림을 보냈습니다." : `테스트가 실패했습니다 (${t.status ?? "연결 안 됨"}).`); refresh(); }
      catch (err) { toast(err.message); }
    }));
    $$("[data-alert-pause]", el).forEach((b) => b.addEventListener("click", async () => {
      const paused = !b.dataset.paused;
      try { await api("tools/configure_notification_webhook", { target_id: b.dataset.alertPause, paused }); toast(paused ? "멈췄습니다. 다시 켤 때까지 보내지 않습니다." : "다시 켰습니다."); refresh(); }
      catch (err) { toast(err.message); }
    }));
    $$("[data-receives]", el).forEach((b) => b.addEventListener("click", () => receivesDialog(b)));
    $$("[data-alert-rename]", el).forEach((b) => b.addEventListener("click", () => dialog({ title: "받는 곳 이름", submit: "저장",
      body: field("al-label", "이름", input("al-label", "label", `maxlength="60" required value="${esc(b.dataset.label)}"`)),
      async onSubmit(v) { await api("tools/configure_notification_webhook", { target_id: b.dataset.alertRename, label: v.label }); toast("이름을 바꿨습니다."); refresh(); } })));
    $$("[data-alert-remove]", el).forEach((b) => b.addEventListener("click", () =>
      confirmDialog("알림 연결을 끊을까요?", `「${b.dataset.label}」로 더는 알림을 보내지 않습니다.`, "끊기", async () => {
        await api("tools/remove_notification_webhook", { target_id: b.dataset.alertRemove }); toast("알림 연결을 끊었습니다."); refresh();
      })));
    $$("[data-alert-retry]", el).forEach((b) => b.addEventListener("click", async () => {
      try { await api("tools/retry_notification_delivery", { event_id: b.dataset.alertRetry, target_id: b.dataset.target }); toast("다시 보내기로 했습니다."); }
      catch (err) { toast(err.message); }
    }));
    $("#al-big", el)?.addEventListener("change", async (e) => {
      const v = Number(e.target.value.replace(/[^\d]/g, ""));
      if (!v) return;
      try { await api("tools/set_notification_rules", { large_expense_krw: v }); toast("큰 지출 기준을 바꿨습니다."); } catch (err) { toast(err.message); }
    });
    $$("[data-kind]", el).forEach((c) => c.addEventListener("change", async () => {
      const enabled = $$("[data-kind]", el).filter((x) => x.checked).map((x) => x.dataset.kind);
      try { await api("tools/set_notification_rules", { enabled }); toast("보낼 알림을 바꿨습니다."); } catch (err) { toast(err.message); }
    }));
    $("[data-key-new]", el)?.addEventListener("click", () => dialog({ title: "연결 키 만들기", submit: "만들기",
      body: field("key-name", "이름", input("key-name", "name", 'required maxlength="60" placeholder="예: Claude Code"'), "어느 앱에 넣을 키인지 알아보기 쉬운 이름"),
      async onSubmit(v) {
        const k = await api("keys", { name: v.name });
        dialog({ title: "키를 복사해 두세요", submit: "닫기", cancel: "",
          body: `<p>이 창을 닫으면 다시 볼 수 없습니다.</p><div class="hkw-copy"><code>${esc(k.key)}</code><button class="hk-btn hk-btn--sm" type="button" data-copy-key>${icon("copy")}복사</button></div>`,
          async onSubmit() { refresh(); } });
        $("[data-copy-key]")?.addEventListener("click", async () => { await navigator.clipboard?.writeText(k.key); toast("키를 복사했습니다."); });
      } }));
    $$("[data-key-del]", el).forEach((b) => b.addEventListener("click", () => confirmDialog(`${b.dataset.label} 키를 끊을까요?`, "이 키로 연결한 앱은 바로 쓸 수 없게 됩니다.", "끊기",
      async () => { await api("keys/delete", { id: b.dataset.keyDel }); toast("키를 끊었습니다."); refresh(); })));
    $$("[data-revoke]", el).forEach((b) => b.addEventListener("click", () =>
      confirmDialog("연결을 끊을까요?", `「${b.dataset.label}」은 다시 허용하기 전까지 hkwallet에 접근할 수 없습니다.`, "연결 끊기", async () => {
        await api("connections/revoke", { id: b.dataset.revoke });
        toast("연결을 끊었습니다.");
        refresh();
      })));
  },
};

// ---------- 공통 작업 (대화상자) ----------
async function addAccountDialog() {
  const fees = await api("fees").catch(() => ({ institutions: [] }));
  dialog({
    title: "계좌 추가", submit: "계좌 추가",
    body: field("a-name", "이름", input("a-name", "name", 'required maxlength="40" placeholder="예: 국민 입출금"')) +
      field("a-kind", "종류", select("a-kind", "kind", Object.entries(KIND).map(([k, v]) => `<option value="${k}">${v}</option>`).join(""))) +
      field("a-inst", "금융사", input("a-inst", "institution", 'maxlength="40" placeholder="예: 국민은행, 토스증권, 업비트" list="a-inst-list"') +
        `<datalist id="a-inst-list">${fees.institutions.filter((i) => i.key !== "other").map((i) => `<option value="${esc(i.label)}">`).join("")}</datalist>`, "증권사·거래소를 고르면 그 회사 수수료로 계산합니다.") +
      field("a-bal", "지금 잔액", input("a-bal", "opening_balance", 'inputmode="numeric" placeholder="0"'), "카드값이나 대출처럼 갚을 돈은 앞에 -를 붙여 주세요."),
    async onSubmit(d) {
      await api("tools/add_account", { name: d.name, kind: d.kind, institution: d.institution, opening_balance: (d.opening_balance || "0").replace(/[^\d-]/g, "") || "0", opened_on: today() });
      toast(`「${d.name}」 계좌를 추가했습니다.`);
      refresh();
    },
  });
}

async function addTxDialog() {
  const [accts, cats] = await Promise.all([api("accounts"), categories()]);
  if (!accts.length) { addAccountDialog(); return; }
  dialog({
    title: "거래 추가", submit: "거래 저장",
    body: field("t-acc", "계좌", select("t-acc", "account", accountOptions(accts))) +
      `<div class="hk-field"><span class="hk-label">종류</span><fieldset class="hk-segmented" aria-label="종류"><label><input type="radio" name="dir" value="out" checked>나간 돈</label><label><input type="radio" name="dir" value="in">들어온 돈</label></fieldset></div>` +
      field("t-amt", "금액", input("t-amt", "amount", 'required inputmode="numeric" placeholder="12,000"')) +
      field("t-date", "날짜", input("t-date", "date", `type="date" required value="${today()}"`)) +
      field("t-payee", "거래처", input("t-payee", "payee", 'maxlength="80"')) +
      field("t-cat", "분류", select("t-cat", "category", categoryOptions(cats, "", { blank: "자동 분류" }))),
    async onSubmit(d) {
      const n = Number((d.amount || "").replace(/[^\d]/g, ""));
      if (!n) throw new Error("금액을 넣어 주세요.");
      await api("tools/add_transaction", { account: Number(d.account), date: d.date, amount: d.dir === "in" ? n : -n, payee: d.payee, ...(d.category ? { category: Number(d.category) } : {}) });
      toast("거래를 저장했습니다.");
      refresh();
    },
  });
}

async function addTransferDialog() {
  const accts = await api("accounts");
  if (accts.length < 2) { toast("이체는 계좌가 두 개 이상 있어야 합니다."); return; }
  dialog({
    title: "이체 기록", submit: "이체 저장",
    body: "<p>내 계좌 사이 이동입니다. 수입·지출에 잡히지 않습니다.</p>" +
      field("x-from", "보낸 계좌", select("x-from", "from_account", accountOptions(accts))) +
      field("x-to", "받은 계좌", select("x-to", "to_account", accountOptions(accts, accts[1].id))) +
      field("x-amt", "금액", input("x-amt", "amount", 'required inputmode="numeric"')) +
      field("x-date", "날짜", input("x-date", "date", `type="date" required value="${today()}"`)) +
      field("x-cat", "용도", select("x-cat", "category", ["이체", "카드 대금", "투자 이체"].map((c) => `<option>${c}</option>`).join(""))),
    async onSubmit(d) {
      await api("tools/add_transfer", { from_account: Number(d.from_account), to_account: Number(d.to_account), date: d.date, amount: (d.amount || "").replace(/[^\d]/g, ""), category: d.category });
      toast("이체를 기록했습니다.");
      refresh();
    },
  });
}

function valuationDialog(id, name) {
  dialog({
    title: `${name} 평가액`, submit: "평가액 저장",
    body: "<p>증권·코인·부동산처럼 값이 바뀌는 계좌는 지금 평가액을 넣으면 잔액으로 씁니다.</p>" +
      field("v-val", "평가액", input("v-val", "value", 'required inputmode="numeric"')) +
      field("v-date", "기준일", input("v-date", "date", `type="date" required value="${today()}"`)),
    async onSubmit(d) {
      await api("tools/set_valuation", { account: Number(id), value: d.value.replace(/[^\d-]/g, ""), date: d.date });
      toast("평가액을 저장했습니다.");
      refresh();
    },
  });
}

// ---------- 라우터 ----------
async function render() {
  const [path, query = ""] = (location.hash.replace(/^#\/?/, "") || "home").split("?");
  const route = routes[path] ? path : "home";
  currentRoute = route;
  const params = new URLSearchParams(query);
  const r = routes[route];
  $("#main-title").textContent = r.title;
  if (route === "transactions" && params.get("account")) {
    const acct = (sidebarAccounts || []).find((a) => String(a.id) === params.get("account"));
    if (acct) $("#main-title").innerHTML = `<a class="hk-main__crumb" href="#/accounts">계좌</a>${esc(acct.name)} 거래`;
  }
  document.title = `${r.title} · hkwallet`;
  $$(".hk-nav__item[data-route]").forEach((a) => (a.dataset.route === route ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  const el = view();
  el.setAttribute("aria-busy", "true");
  try {
    el.innerHTML = await r.render(params);
    r.bind?.call(r, el, params);
    // 한 화면에 주요 버튼은 하나: 화면에 자기 주요 버튼이 있으면 위쪽 「거래 추가」는 보통 버튼으로 둔다.
    $('.hk-main__actions [data-action="add-tx"]').classList.toggle("hk-btn--primary", !el.querySelector(".hk-btn--primary"));
  } catch (e) {
    el.innerHTML = pageHeader(r.title, "") + banner("danger", "화면을 불러오지 못했습니다", e.message);
  }
  el.setAttribute("aria-busy", "false");
}
let sidebarAccounts = [];
async function updateSidebar() {
  try {
    const [accts, unc] = await Promise.all([api("accounts"), api("transactions?uncategorized=1&limit=500")]);
    sidebarAccounts = accts;
    const n = unc.items.length + (unc.more ? 1 : 0);
    const tx = $('.hk-nav__item[data-route="transactions"]');
    $(".hk-nav__count", tx)?.remove();
    if (n) tx.insertAdjacentHTML("beforeend", `<span class="hk-nav__count" aria-label="미분류 ${n}${unc.more ? "건 이상" : "건"}">${n}${unc.more ? "+" : ""}</span>`);
    const list = $("#nav-accounts-list");
    $$("li:not(.hk-nav__label)", list).forEach((li) => li.remove());
    list.hidden = !accts.length;
    list.insertAdjacentHTML("beforeend", accts.slice(0, 8).map((a) =>
      `<li><a class="hk-nav__item" href="#/transactions?account=${a.id}"><span class="hk-nav__text">${esc(a.name)}</span></a></li>`).join(""));
    fillPalette();
  } catch { /* 사이드바는 보조 정보라 실패해도 화면은 그대로 둔다 */ }
}

function fillPalette() {
  const pages = Object.entries(routes).map(([k, r]) =>
    `<li class="hk-palette__item" role="option" data-go="#/${k}"><span class="hk-palette__title">${esc(r.title)}</span><span class="hk-palette__meta">화면</span></li>`);
  const acts = [["add-tx", "거래 추가", "n"], ["add-account", "계좌 추가", ""], ["add-transfer", "이체 기록", ""]].map(([a, t, k]) =>
    `<li class="hk-palette__item" role="option" data-act="${a}"><span class="hk-palette__title">${t}</span><span class="hk-palette__meta">작업${k ? ` · ${k}` : ""}</span></li>`);
  const accts = sidebarAccounts.map((a) =>
    `<li class="hk-palette__item" role="option" data-go="#/transactions?account=${a.id}"><span class="hk-palette__title">${esc(a.name)}</span><span class="hk-palette__meta">${esc(KIND[a.kind])} · ${esc(won(a.balance))}</span><span class="hk-palette__snippet">${esc(a.institution || "")}</span></li>`);
  $("#palette-list").innerHTML = [...acts, ...pages, ...accts].join("");
}
document.addEventListener("click", (e) => {
  const opt = e.target.closest('.hk-palette [role="option"]');
  if (!opt) return;
  if (opt.dataset.go) location.hash = opt.dataset.go;
  else if (opt.dataset.act) actions[opt.dataset.act]?.();
});

const refresh = () => { updateSidebar(); return render(); };

const actions = { "add-account": addAccountDialog, "add-tx": addTxDialog, "add-transfer": addTransferDialog };
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-action]");
  if (!a) return;
  const act = a.dataset.action;
  if (actions[act]) actions[act]();
  else if (act === "refresh") { categoriesCache = null; refresh(); }
  else if (act === "chat-reset") chat.reset();
});
function shortcuts() {
  if (!window.HK?.shortcuts) return;
  HK.shortcuts.add({ key: "n", label: "거래 추가", run: () => addTxDialog() });
  HK.shortcuts.add({ key: "/", label: "거래 검색", run: () => { if (currentRoute !== "transactions") location.hash = "#/transactions"; setTimeout(() => $("#f-q")?.focus(), 150); } });
  HK.shortcuts.add({ key: "c", label: "자산 도우미에게 묻기", run: () => $("#composer-input").focus() });
  [["1", "home", "홈으로 가기"], ["2", "accounts", "계좌로 가기"], ["3", "transactions", "거래로 가기"], ["4", "budget", "예산으로 가기"], ["5", "invest", "투자로 가기"], ["6", "recurring", "고정비·구독으로 가기"], ["7", "activity", "기록으로 가기"]]
    .forEach(([key, r, label]) => HK.shortcuts.add({ key, label, run: () => { location.hash = `#/${r}`; } }));
}
window.addEventListener("hashchange", render);

// ---------- 채팅 ----------
function md(text) {
  // 작은 마크다운: 이스케이프한 뒤 굵게, 코드, 목록, 표, 문단만 바꾼다.
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const lines = String(text || "").split("\n");
  let out = "", i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || "")) {
      const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = cells(l); i += 2;
      const body = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(cells(lines[i++]));
      out += `<div class="hk-table-wrap"><table class="hk-table"><thead><tr>${head.map((h) => `<th scope="col">${inline(h)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l);
      const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ""));
      out += `<${ordered ? "ol" : "ul"}>${items.map((t) => `<li>${inline(t)}</li>`).join("")}</${ordered ? "ol" : "ul"}>`;
      continue;
    }
    if (/^#{1,4}\s/.test(l)) { out += `<p><b>${inline(l.replace(/^#+\s/, ""))}</b></p>`; i++; continue; }
    if (!l.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^\s*([-*]|\d+\.)\s+|^\s*\|/.test(lines[i])) para.push(inline(lines[i++]));
    out += `<p>${para.join("<br>")}</p>`;
  }
  return out;
}

const chat = {
  session: sessionStorage.getItem("hkw-chat") || null,
  busy: false,
  log: () => $("#chat-log"),
  add(html) {
    this.log().insertAdjacentHTML("beforeend", html);
    window.HK?.scrollChatToEnd?.();
    return this.log().lastElementChild;
  },
  greet() {
    this.log().innerHTML = "";
    this.add(`<article class="hk-msg hk-msg--assistant" aria-label="어시스턴트 답변"><div class="hk-msg__body hk-prose"><p>장부를 보고 답해 드립니다. 바꾸는 작업은 허용을 받은 뒤에만 합니다.</p><p class="hk-text-caption hk-text-muted" data-chat-off hidden></p></div></article>
      <div class="hk-chips" role="group" aria-label="추천 질문">
        <button class="hk-chip" type="button">이번 달 지출 정리해줘</button>
        <button class="hk-chip" type="button">자동매매 프로필 성적 비교해줘</button>
        <button class="hk-chip" type="button">코인 프로필 하나 더 만들어줘</button></div>`);
    // 채팅을 돌릴 AI가 아직 없으면 그 사실만 한 줄로 알린다(채팅 창은 그대로 둔다).
    api("agent").then((a) => {
      const off = $("[data-chat-off]", this.log());
      if (a.configured || !off) return;
      off.hidden = false;
      off.innerHTML = 'AI가 아직 연결되지 않았습니다. 쓰고 있는 Claude, ChatGPT, Grok 구독으로 로그인하면 여기서 답합니다. <a href="#/connections" data-go-ai>구독 AI 로그인</a>';
      $("[data-go-ai]", off)?.addEventListener("click", () => setTimeout(() => document.getElementById("ai-sub")?.scrollIntoView({ block: "start" }), 400));
    }).catch(() => {});
  },
  reset() {
    if (this.session) api("chat/reset", { session: this.session }).catch(() => {});
    this.session = null; sessionStorage.removeItem("hkw-chat");
    this.greet();
  },
  setBusy(b) {
    this.busy = b;
    const btn = $("#composer-send");
    btn.disabled = b;
  },
  toolHtml(ev) {
    const st = { success: "success", error: "error", denied: "error" }[ev.status] || "success";
    const ic = st === "success" ? "check" : "alert";
    return `<details class="hk-tool" data-status="${st}"><summary>${icon(ic, "hk-icon hk-tool__icon")}<span class="hk-tool__name">${esc(ev.title)}</span><span class="hk-tool__detail">${esc(ev.summary || "")}</span></summary>
      <div class="hk-tool__body"><pre>${esc(ev.name)}(${esc(JSON.stringify(ev.args))})</pre></div></details>`;
  },
  stepsHtml(tools) {
    if (tools.length === 1) return this.toolHtml(tools[0]);
    const fail = tools.filter((t) => t.status !== "success").length;
    return `<details class="hk-steps"><summary><span class="hk-dot" data-status="${fail ? "error" : "success"}" aria-hidden="true"></span><span class="hk-steps__count">도구 ${tools.length}개</span>${fail ? `<span class="hk-steps__fail">${fail}개 실패</span>` : ""}<span class="hk-steps__names">${esc(tools.map((t) => t.title).join(", "))}</span></summary>
      <div class="hk-steps__body">${tools.map((t) => this.toolHtml(t)).join("")}</div></details>`;
  },
  render(res) {
    if (res.session) { this.session = res.session; sessionStorage.setItem("hkw-chat", res.session); }
    let changed = false;
    let tools = [];
    const flush = () => { if (tools.length) this.add(this.stepsHtml(tools)); tools = []; };
    for (const ev of res.events || []) {
      if (ev.type !== "tool") flush();
      if (ev.type === "text" && ev.text) this.add(`<article class="hk-msg hk-msg--assistant" aria-label="어시스턴트 답변"><div class="hk-msg__body hk-prose">${md(ev.text)}</div>
        <div class="hk-msg__actions hk-reveal"><button class="hk-btn hk-btn--icon hk-btn--sm" type="button" data-hk-copy aria-label="답변 복사" data-hk-tooltip>${icon("copy", "hk-icon hk-icon--sm")}</button></div></article>`);
      else if (ev.type === "tool") { tools.push(ev); if (ev.status === "success" && !ev.name.startsWith("get_") && !ev.name.startsWith("list_")) changed = true; }
      else if (ev.type === "approval") {
        const el = this.add(`<div class="hk-approval" role="group" aria-labelledby="ap-${esc(ev.id)}">
          <p class="hk-approval__title" id="ap-${esc(ev.id)}">허용이 필요합니다 <span class="hk-approval__kind">${esc(ev.title)}</span></p>
          <p>${ev.kind === "destructive" ? "장부에서 지웁니다. 지운 기록은 변경 기록에 남습니다." : "장부를 바꿉니다. 변경 기록에 남습니다."}</p>
          <pre>${esc(JSON.stringify(ev.args, null, 1))}</pre>
          <div class="hk-approval__actions"><button class="hk-btn hk-btn--primary hk-btn--sm" type="button" data-ok>허용</button><button class="hk-btn hk-btn--sm" type="button" data-no>거절</button></div></div>`);
        const decide = async (approve) => {
          $$("button", el).forEach((b) => (b.disabled = true));
          el.querySelector(".hk-approval__title").insertAdjacentHTML("beforeend", ` <span class="hk-badge ${approve ? "hk-badge--success" : ""}">${approve ? "허용함" : "거절함"}</span>`);
          await this.request("chat/decide", { session: this.session, id: ev.id, approve });
        };
        $("[data-ok]", el).addEventListener("click", () => decide(true));
        $("[data-no]", el).addEventListener("click", () => decide(false));
        window.HK?.announce?.("허용이 필요한 작업이 있습니다");
      }
    }
    flush();
    if (changed) { categoriesCache = null; refresh(); }
  },
  async request(path, body) {
    this.setBusy(true);
    const wait = this.add(`<article class="hk-msg hk-msg--assistant" aria-label="어시스턴트 답변" aria-busy="true"><div class="hk-msg__body"><span class="hk-typing" aria-hidden="true"><span></span><span></span><span></span></span></div></article>`);
    window.HK?.announce?.("답변을 작성하고 있습니다");
    try {
      const res = await api(path, body);
      wait.remove();
      this.render(res);
      window.HK?.announce?.("답변을 완료했습니다");
    } catch (e) {
      wait.remove();
      this.add(`<article class="hk-msg hk-msg--assistant hk-msg--error" aria-label="오류"><div class="hk-msg__body">${esc(e.message)}</div></article>`);
    } finally {
      this.setBusy(false);
    }
  },
  async send(text) {
    text = text.trim();
    if (!text || this.busy) return;
    $$(".hk-chips", this.log()).forEach((c) => c.remove());
    this.add(`<article class="hk-msg hk-msg--user" aria-label="내 메시지"><div class="hk-msg__body">${esc(text)}</div></article>`);
    window.HK?.expandSheet?.();
    await this.request("chat", { session: this.session, text });
  },
};

$("#composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const ta = $("#composer-input");
  const text = ta.value;
  e.target.reset();
  chat.send(text);
});
$("#chat-log").addEventListener("click", (e) => {
  const chip = e.target.closest(".hk-chip");
  if (chip) chat.send(chip.textContent);
});

chat.greet();
updateSidebar();
render();
if (window.HK) shortcuts(); else window.addEventListener("load", shortcuts, { once: true });
