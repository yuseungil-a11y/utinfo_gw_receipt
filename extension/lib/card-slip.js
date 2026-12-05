// 카드사 홈페이지의 이용내역 화면에서 매출전표를 읽어 오는 기능.
// 카드사마다 화면이 달라 CARD_SITES에 카드사별 항목(주소 판별 + 페이지 함수)을 둔다. 새 카드사는 항목만 추가한다.
//
// 페이지 함수(list/fetch/cleanup)는 chrome.scripting.executeScript로 그 카드사 탭의 MAIN world에서 실행되므로
// 바깥 변수·import를 쓰지 않고 함수 하나로 완결돼야 한다.
//
// 후불 하이패스 이용내역(조회구분 "후불 하이패스")은 카드사가 매출전표를 주지 않는다. 목록의 출발지·도착지·결제일로
// "하이패스 이용내역" 그림을 직접 만든다(hipassSlip) — 행의 kind가 "hipass"이고 카드사 화면을 다시 읽지 않는다.
//
// 매출전표 한 장(fetch 결과) 형식 — lib/slip-render.js가 이 형식을 그림으로 그린다:
// { title, sections: [{ title, value, rows: [[항목, 값], ...] }], confirm, signLines: [..],
//   merchant, date("YYYYMMDD"), time("HHMMSS"), amount(숫자), approvalNo }

// ---------- 삼성카드 ----------
// 화면: 개인 → 이용내역 → 카드이용/취소/매출전표내역 (/personal/card/activity/UHPPRP0801M0.jsp)
// "매출전표 보기"는 EVENT00.popOpen이 이름 "popupWin"인 새 창(UHPPRP0801P3.jsp)을 연다.
// 같은 이름의 숨김 iframe을 먼저 만들어 두면 그 iframe 안에 열리므로 팝업 차단·창 깜빡임이 없다.

/**
 * 이용내역 목록을 읽는다. “더보기(현재페이지10/전체페이지47)”를 눌러 10건씩 펼치는데(한 번에 약 0.5초),
 * 사이드패널이 진행 상황을 보여 줄 수 있도록 한 번 부를 때 최대 maxMore번만 누르고
 * 더 남았으면 { ok, more: true, loaded, total }을, 다 펼쳤으면 { ok, rows }를 돌려준다.
 */
export function samsungListSlips(maxMore = 1000) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  return (async () => {
    if (!/\/personal\/card\/activity\/UHPPRP0801M0\.jsp/.test(location.pathname)) {
      return { ok: false, error: "삼성카드 이용내역 화면(카드이용/취소/매출전표내역)에서 눌러주세요." };
    }
    if (!/로그아웃/.test(document.body.textContent)) return { ok: false, error: "삼성카드에 로그인한 뒤 다시 눌러주세요." };
    const count = () => document.querySelectorAll("li.rowList").length;
    const moreBtn = () => [...document.querySelectorAll("button.more_view_arr")].find((b) => b.offsetWidth > 0);
    let stalled = false;
    for (let i = 0; i < maxMore; i++) {
      const more = moreBtn();
      if (!more) break;
      const n = count();
      more.click();
      const t0 = Date.now();
      while (Date.now() - t0 < 8000 && count() === n) await sleep(50);
      if (count() === n) { stalled = true; break; } // 8초 동안 늘지 않으면 중단
    }
    const more = moreBtn();
    if (more && stalled) return { ok: false, error: "카드사 화면에서 더보기가 응답하지 않습니다. 로그인 시간이 끝났는지 확인하고 다시 조회한 뒤 눌러주세요." };
    if (more) {
      const total = Number(clean(more.textContent).match(/\/\s*[^\d]*(\d+)\s*\)/)?.[1]) || 0;
      return { ok: true, more: true, loaded: count(), total };
    }
    const rows = [...document.querySelectorAll("li.rowList")].map((r, idx) => {
      const detail = (label) => {
        const li = [...r.querySelectorAll(".desc_wrap li")].find((l) => clean(l.querySelector(".fl_l")?.textContent) === label);
        return clean(li?.querySelector(".fl_r")?.textContent);
      };
      const amountTxt = clean(r.querySelector(".head .fl_r strong")?.textContent);
      // 후불 하이패스: 상세에 출발지/시간·도착지/시간이 있다("서울/09:00:00"). 이용 시각은 도착(요금 낸) 시각
      const from = detail("출발지/시간"), to = detail("도착지/시간");
      const hipass = !!(from || to);
      const split = (s) => {
        const m = s.match(/^(.*)\/\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*$/);
        if (!m) return [clean(s.replace(/\/\s*$/, "")), ""]; // 시간이 없으면 끝의 "/"만 떼고 장소로
        return [clean(m[1]), m[2].split(":").map((p) => p.padStart(2, "0")).concat("00").slice(0, 3).join("")]; // 9:05 → 090500
      };
      const [fromPlace, fromTime] = split(from), [toPlace, toTime] = split(to);
      // 상태 칸(취소 등) — "분할납부하기" 같은 버튼 글자는 빼고 읽는다
      const stateEl = r.querySelector(".head .state_area")?.cloneNode(true);
      stateEl?.querySelectorAll("button, a").forEach((b) => b.remove());
      return {
        idx,
        merchant: clean(r.querySelector(".head .name")?.textContent),
        date: clean(r.querySelector(".head .td.first strong")?.textContent).replace(/\D/g, ""),
        time: hipass ? (toTime || fromTime) : clean(r.querySelector(".head .td.second span:not(.hide)")?.textContent).replace(/\D/g, ""),
        amount: Number(amountTxt.replace(/[^\d-]/g, "")) || 0,
        state: clean(stateEl?.textContent),
        approvalNo: detail("승인번호"),
        hasSlip: [...r.querySelectorAll("button")].some((b) => /매출전표 보기/.test(b.textContent)),
        ...(hipass ? { kind: "hipass", fromPlace, fromTime, toPlace, toTime, payDate: detail("결제일").replace(/\D/g, "") } : {}),
      };
    });
    return { ok: true, rows };
  })();
}

/** 목록의 한 건(행 번호·승인번호)의 매출전표를 숨김 iframe으로 열어 내용을 읽는다. */
export function samsungFetchSlip(row) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  return (async () => {
    const rows = [...document.querySelectorAll("li.rowList")];
    const apOf = (r) => {
      const li = [...r.querySelectorAll(".desc_wrap li")].find((l) => clean(l.querySelector(".fl_l")?.textContent) === "승인번호");
      return clean(li?.querySelector(".fl_r")?.textContent);
    };
    // 사이드패널이 닫혀 정리 요청이 오지 않아도 숨김 iframe이 남지 않도록, 마지막 요청 20초 뒤 스스로 지운다
    clearTimeout(window.__gwrSlipTimer);
    const armCleanup = () => { window.__gwrSlipTimer = setTimeout(() => document.getElementById("gwrSlipFrame")?.remove(), 20000); };
    // 이 행이 요청한 건인지: 승인번호 + 날짜·시간·금액(취소 건은 원거래와 승인번호가 같을 수 있음)
    const same = (x) => {
      const date = clean(x.querySelector(".head .td.first strong")?.textContent).replace(/\D/g, "");
      const time = clean(x.querySelector(".head .td.second span:not(.hide)")?.textContent).replace(/\D/g, "");
      const amount = Number(clean(x.querySelector(".head .fl_r strong")?.textContent).replace(/[^\d-]/g, "")) || 0;
      return apOf(x) === (row.approvalNo || "") && date === (row.date || "") && time === (row.time || "") && amount === (row.amount || 0);
    };
    // 목록이 다시 조회돼 순서가 바뀌었을 수 있으니 행 번호 자리를 확인하고, 다르면 같은 건을 다시 찾는다
    let r = rows[row.idx];
    if (!r || !same(r)) r = rows.find(same);
    if (!r) { armCleanup(); return { ok: false, error: "목록에서 이 건을 찾지 못했습니다. 목록을 다시 불러오세요." }; }
    const btn = [...r.querySelectorAll("button")].find((b) => /매출전표 보기/.test(b.textContent));
    if (!btn) return { ok: false, error: "매출전표 보기 버튼이 없는 건입니다." };

    let frame = document.getElementById("gwrSlipFrame");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "gwrSlipFrame";
      frame.name = "popupWin"; // EVENT00.popOpen이 여는 창 이름
      frame.setAttribute("aria-hidden", "true");
      frame.tabIndex = -1;
      frame.style.cssText = "position:fixed;left:-10000px;top:0;width:700px;height:1000px;border:0;visibility:hidden;";
      document.body.appendChild(frame);
    }
    let oldDoc = null;
    try { oldDoc = frame.contentDocument; } catch { /* 다른 출처면 무시 */ }
    const ap = apOf(r);
    const wantDt = `${row.date || ""}${row.time || ""}`;
    btn.click();

    // 새 문서가 열리고 승인번호·거래일시가 맞고, 값(부가세 등은 따로 불러옴)이 더 바뀌지 않을 때까지 기다린다
    const t0 = Date.now();
    let box = null, last = "", stable = 0;
    while (Date.now() - t0 < 15000) {
      await sleep(100);
      let d;
      try { d = frame.contentDocument; if (!d || d === oldDoc || d.readyState !== "complete") continue; } catch { continue; }
      const b = d.querySelector(".state_box");
      if (!b) continue;
      const cell = (label) => clean([...b.querySelectorAll("th")].find((th) => clean(th.textContent) === label)?.nextElementSibling?.textContent);
      const apVal = cell("승인번호");
      if (!apVal || (ap && apVal !== ap)) continue;
      const dtVal = cell("거래일자").replace(/\D/g, "");
      if (wantDt.length === 14 && dtVal && dtVal !== wantDt) continue;
      // 부가세는 따로 불러오므로 값(숫자)이 들어올 때까지 기다린다 — 3초가 지나도 안 오면 그대로 진행
      const vat = cell("부가세");
      const hasVatRow = [...b.querySelectorAll("th")].some((th) => clean(th.textContent) === "부가세");
      const ready = !hasVatRow || /\d/.test(vat) || Date.now() - t0 > 3000;
      const snap = clean(b.textContent);
      if (snap === last) { if (++stable >= 2 && ready) { box = b; break; } } else { last = snap; stable = 0; }
    }
    armCleanup();
    if (!box) return { ok: false, timeout: true, error: "매출전표를 불러오지 못했습니다(시간 초과). 카드사 로그인 시간이 끝났는지 확인하세요." };

    const sections = [...box.querySelectorAll(".tit_wrap")].map((t) => {
      const tbl = t.nextElementSibling && t.nextElementSibling.matches(".table_row") ? t.nextElementSibling : null;
      return {
        title: clean(t.querySelector(".txt_define")?.textContent),
        value: clean(t.querySelector(".txt_status")?.textContent),
        rows: [...(tbl ? tbl.querySelectorAll("tr") : [])].map((tr) => [clean(tr.querySelector("th")?.textContent), clean(tr.querySelector("td")?.textContent)]),
      };
    });
    const signSpan = box.querySelector(".sign_box .sign_name span");
    const signLines = [];
    if (signSpan) {
      let cur = "";
      for (const n of signSpan.childNodes) {
        if (n.nodeName === "BR") { if (clean(cur)) signLines.push(clean(cur)); cur = ""; } else cur += n.textContent;
      }
      if (clean(cur)) signLines.push(clean(cur));
    }
    const sec = (title) => sections.find((s) => s.title === title);
    const val = (label) => { for (const s of sections) { const f = s.rows.find((x) => x[0] === label); if (f) return f[1]; } return ""; };
    const dt = val("거래일자").replace(/\D/g, ""); // YYYYMMDDhhmmss
    return {
      ok: true,
      slip: {
        title: clean(box.querySelector(".tit02")?.textContent) || "카드매출전표",
        sections,
        confirm: clean(box.querySelector(".sign_box .txt_confirm")?.textContent),
        signLines,
        merchant: sec("가맹점명")?.value || row.merchant || "",
        date: dt.slice(0, 8) || row.date || "",
        time: dt.slice(8, 14) || row.time || "",
        amount: Number((sec("이용금액 합계")?.value || "").replace(/[^\d-]/g, "")) || row.amount || 0,
        approvalNo: val("승인번호") || ap,
      },
    };
  })();
}

/** 숨김 iframe을 없앤다 — 남아 있으면 사용자가 직접 누른 “매출전표 보기”도 보이지 않는 iframe에 열린다. */
export function samsungCleanup() {
  clearTimeout(window.__gwrSlipTimer);
  document.getElementById("gwrSlipFrame")?.remove();
  return true;
}

/**
 * 후불 하이패스 한 건(목록 행)을 매출전표 그림 형식으로 바꾼다. 카드사가 발행한 전표가 아니므로 그림 아래에 그렇게 적는다.
 * 사이드패널에서 바로 실행한다(카드사 화면을 다시 읽지 않음).
 */
export function hipassSlip(siteName, row) {
  const d = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}.${s.slice(4, 6)}.${s.slice(6, 8)}` : s || "");
  const t = (s) => (s ? `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}` : "");
  const at = (place, time) => [place, t(time)].filter(Boolean).join(" / ");
  const route = [row.fromPlace, row.toPlace].filter(Boolean).join(" → ");
  const rows = [
    ["이용일자", d(row.date)],
    ["출발지 / 시간", at(row.fromPlace, row.fromTime)],
    ["도착지 / 시간", at(row.toPlace, row.toTime)],
    ["이용금액", `${Number(row.amount || 0).toLocaleString("ko-KR")}원`],
    ["결제일", d(row.payDate)],
    ["결제수단", `${siteName} 후불 하이패스`],
  ].filter(([, v]) => v);
  if (row.state) rows.push(["상태", row.state]);
  return {
    title: "하이패스 이용내역",
    sections: [{ title: "이용구간", value: route || "하이패스", rows }],
    confirm: `${siteName} 이용내역(후불 하이패스)으로 만든 그림이며, 카드사 매출전표가 아닙니다.`,
    signLines: [],
    merchant: route ? `하이패스 ${route.replace(/ → /g, "-")}` : "하이패스",
    date: row.date || "",
    time: row.time || "",
    amount: row.amount || 0,
    approvalNo: "",
  };
}

// ---------- 카드사 목록 ----------
export const CARD_SITES = [
  {
    id: "samsung",
    name: "삼성카드",
    // 이용내역 화면 주소인지
    match: (url) => /^https:\/\/www\.samsungcard\.com\/personal\/card\/activity\/UHPPRP0801M0\.jsp/.test(url || ""),
    // 이 카드사 사이트인지(이용내역 화면이 아니어도) — 안내 문구용
    site: (url) => /^https:\/\/([a-z0-9-]+\.)*samsungcard\.com\//.test(url || ""),
    guide: "삼성카드 홈페이지에 로그인 → 이용내역 → 카드이용/취소/매출전표내역에서 기간을 정해 조회한 화면",
    // 사이드패널의 카드사 버튼을 누르면 여는 이용내역 화면(로그인 안 돼 있으면 카드사가 로그인 화면으로 보냄)
    listUrl: "https://www.samsungcard.com/personal/card/activity/UHPPRP0801M0.jsp",
    list: samsungListSlips,
    fetch: samsungFetchSlip,
    cleanup: samsungCleanup,
  },
];

// 아직 지원하지 않는 카드사 — 사이드패널에 "준비중"으로만 보여 준다. 지원을 추가하면 위 CARD_SITES로 옮긴다.
export const PLANNED_CARDS = ["현대카드", "신한카드", "KB국민카드", "롯데카드", "하나카드", "우리카드", "BC카드", "NH농협카드"];

export const cardSiteFor = (url) => CARD_SITES.find((s) => s.match(url)) || null;
export const cardSiteLoose = (url) => CARD_SITES.find((s) => s.site(url)) || null;

/** 내려받을 파일 이름: 카드사_YYYYMMDD_hhmmss_가맹점_금액원.png */
export function slipFileName(siteName, slip) {
  const safe = (s) => String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim().slice(0, 60);
  return `${safe(siteName)}_${slip.date || "날짜없음"}_${slip.time || "000000"}_${safe(slip.merchant) || "가맹점"}_${slip.amount || 0}원.png`;
}
