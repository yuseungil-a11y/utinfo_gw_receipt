// 실행예산 엑셀(유티정보 실행예산서 양식) → 실행예산 품의(D016) 화면 입력 데이터.
// 시트는 이름 앞부분으로 찾는다(사업마다 "실행예산서(경영AI)"처럼 뒤에 붙는 말이 다름).
// 칸 위치를 고정하지 않고 "계약명", "합계", "직급" 같은 제목 글자를 찾아 그 옆·아래 값을 읽는다.
// 변경 실행예산: 실행예산서 시트에 "실행예산(1차)" 말고 "실행예산(2차)"·"실행예산(변경)" 같은 열(보통 H·I열)이 있고 금액이 있으면
// 그 열(변경분)을 기준으로 하고, 내역도 "산출내역_2차"처럼 그 차수의 시트에서 읽는다(없으면 가장 높은 차수 시트).
// 변경 열은 없을 수도, 위치·이름이 다를 수도, 일부 줄만 채워져 있을 수도 있다 — 제목 글자로 찾고, 빈 줄은 1차 값을 쓴다.
import { readXlsx } from "./xlsx.js";

const norm = (s) => String(s ?? "").replace(/\s+/g, "");
const isNum = (v) => typeof v === "number" && isFinite(v);
const round = (n, d = 0) => Math.round(n * 10 ** d) / 10 ** d;

// D016 화면 인건비 직급 순서 = 그룹웨어 코드 PD01~PD08
export const GRADES = ["전무", "상무", "이사", "부장", "차장", "과장", "대리", "사원"];
// D016 화면 경비 항목(그룹웨어 지출 유형 대분류 이름) — 엑셀 산출내역 과목명을 여기에 맞춘다
export const EXPENSE_CATS = ["제안비용", "PM/PL 수당", "복리후생비", "여비교통비", "사무실운영", "사무집기류", "장비임대", "통신비", "임차료",
  "수선유지비", "차량유지비", "운반비", "교육훈련비", "도서인쇄비", "소모품비", "지급수수료", "수도광열비", "전력비", "접대비", "잡비", "재료비"];
const catOf = (name) => EXPENSE_CATS.find((c) => norm(c) === norm(name));

const SHEETS = { summary: "실행예산서", proposal: "제안비", detail: "산출내역", labor: "노무비" };

function find(rows, pred, from = 1) {
  for (let r = from; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;
    for (let c = 0; c < row.length; c++) if (row[c] !== undefined && pred(row[c], r, c)) return { r, c };
  }
  return null;
}
const rightOf = (rows, at, wantNum) => {
  const row = rows[at.r] || [];
  for (let c = at.c + 1; c < row.length; c++) {
    const v = row[c];
    if (v === undefined || v === "") continue;
    if (!wantNum || isNum(v)) return v;
  }
  return undefined;
};
const labelOf = (row, upto) => {
  for (let c = 0; c < Math.min(upto, row.length); c++) if (typeof row[c] === "string" && row[c].trim()) return row[c].trim();
  return "";
};
const stripMark = (s) => s.replace(/^\s*(\([가-힣A-Za-z0-9]\)|[-·•])\s*/, "").trim();

/**
 * 엑셀 파일(ArrayBuffer) → { meta, purchase, labor, expenses, checks, warnings }
 *  meta: { contract, prjNo, amount }
 *  purchase: [{ rmrk, prc }]                     — 매입 › 외주 용역
 *  labor: { PE01: [{grade, mpCnt, totalMm, untpc}], PE02: [...] } — 상주 / 비상주 인건비
 *  expenses: [{ cat, sub, rmrk, prc }]           — 경비 (cat = EXPENSE_CATS, sub = 제안비용의 인건비·외주비·경비)
 *  checks: [{ label, excel, ours }]              — 엑셀 실행예산서 금액과 읽은 내역 합계 대조
 */
export async function parseExecBudget(buf) {
  const want = Object.values(SHEETS);
  const sheets = await readXlsx(buf, (name) => want.some((p) => norm(name).startsWith(p)));
  const warnings = [];
  const out = { meta: {}, purchase: [], labor: { PE01: [], PE02: [] }, expenses: [], checks: [], warnings };
  const sum = sheets.find((s) => s.rows && norm(s.name).startsWith(SHEETS.summary))?.rows || null;

  // ---- 어느 실행예산 열을 쓸지 ----
  // 예) F열 "실행예산(1차)", H열 "실행예산(2차)" 또는 "실행예산(변경)" — 변경 열이 없거나 비어 있으면 1차
  const stage = { col: null, baseCol: null, label: "", n: 1, changed: false };
  if (sum) {
    // 제목 열은 "1. 계약금액" 줄보다 위, 금액 확인은 과목 표(1. 계약금액 ~ 별첨 전) 안에서만 한다
    const amtRow = find(sum, (v) => norm(v) === "1.계약금액")?.r;
    const endRow = amtRow ? (find(sum, (v) => /^별첨/.test(norm(v)), amtRow)?.r ?? amtRow + 30) : 0;
    // 허용하는 제목 모양: "실행예산", "실행예산(1차)", "실행예산(변경)", "실행예산2차", "변경실행예산"(공백 무시, 전각 괄호 허용)
    // 증/감·차이·대비·별첨·산출내역·비고·반영 같은 말이 들어간 칸은 제외
    const isHead = (t) => /^(실행예산([(（][^)）]+[)）]|\d+차|변경)?|변경(\d+차)?실행예산)$/.test(t) && !/증|감|차이|대비|별첨|산출|비고|반영/.test(t);
    const heads = [];
    if (amtRow) for (let r = 1; r < amtRow; r++) (sum[r] || []).forEach((v, c) => {
      const t = norm(v).replace(/（/g, "(").replace(/）/g, ")");
      if (typeof v !== "string" || !isHead(t)) return;
      const label = /\(([^)]+)\)/.exec(t)?.[1] || t.replace(/실행예산/g, "") || "1차";
      heads.push({ r, c, label });
    });
    heads.sort((a, b) => a.c - b.c); // 왼쪽 → 오른쪽
    const filled = (h) => { for (let r = amtRow; r < endRow; r++) { const v = sum[r]?.[h.c]; if (isNum(v) && v !== 0) return true; } return false; };
    const base = heads.find(filled) || heads[0];
    // 기준 열: 금액이 있는 가장 오른쪽 실행예산 열(변경 열이 없거나 비어 있으면 1차)
    const use = [...heads].reverse().find(filled) || base;
    if (use) {
      const nm = /(\d+)차/.exec(use.label);
      Object.assign(stage, {
        col: use.c, baseCol: base.c, label: use.label,
        // 차수: 이름의 숫자, "변경"이면 가장 높은 차수, 그 밖에는 1차 열이면 1·변경 열이면 가장 높은 차수
        n: nm ? Number(nm[1]) : /변경/.test(use.label) ? Infinity : use === base ? 1 : Infinity,
      });
      stage.changed = stage.n > 1; // 2차·변경 기준(1차 열이 비어 있고 변경 열만 채워진 경우 포함)
    }
  }
  // 내역 시트 고르기: 같은 이름 앞부분 시트가 차수별로 여럿이면(산출내역_1차·산출내역_2차) 기준 차수의 시트
  const usedSheets = [];
  const nOf = (s) => { const m = /(\d+)차/.exec(s.name); return m ? Number(m[1]) : /변경/.test(s.name) ? 999 : 1; };
  const sheet = (key) => {
    const cands = sheets.filter((s) => s.rows && norm(s.name).startsWith(SHEETS[key]));
    if (!cands.length) return null;
    const top = cands.reduce((a, b) => (nOf(b) > nOf(a) ? b : a));
    let pick = stage.n === Infinity ? top : cands.find((s) => nOf(s) === stage.n);
    if (!pick) pick = cands.length === 1 ? cands[0] : top;
    if (stage.n > 1 && nOf(pick) === 1) {
      warnings.push(`실행예산서는 '${stage.label}' 기준인데 ${SHEETS[key]} 시트가 1차('${pick.name}')뿐이라 그 시트로 읽었습니다.`);
    } else if (stage.n !== Infinity && nOf(pick) !== stage.n) {
      warnings.push(`${SHEETS[key]} ${stage.n}차 시트가 없어 '${pick.name}' 시트로 읽었습니다.`);
    }
    usedSheets.push(pick.name);
    return pick.rows;
  };

  // ---- 실행예산서: 계약명·프로젝트 번호·계약금액, 대조용 합계 ----
  const excel = {};
  if (!sum) warnings.push(`'${SHEETS.summary}' 시트를 찾지 못했습니다.`);
  else {
    const at = (label) => find(sum, (v) => norm(v) === label);
    const val = (label, num) => { const p = at(label); return p ? rightOf(sum, p, num) : undefined; };
    out.meta.contract = val("계약명") || "";
    out.meta.prjNo = String(val("프로젝트번호") || "");
    // 대조값·계약금액은 위에서 고른 실행예산 열(1차 또는 변경)에서 읽는다(앞의 VRB 열이 채워진 엑셀도 있음). 열을 못 찾으면 오른쪽 첫 숫자.
    const execCol = stage.col;
    // 변경 열의 그 줄이 비어 있으면 1차 열 값, 그것도 없으면 오른쪽 첫 숫자
    const execVal = (label) => {
      const p = at(label);
      if (!p) return undefined;
      for (const col of [execCol, stage.baseCol]) {
        const v = col != null ? sum[p.r]?.[col] : undefined;
        if (isNum(v)) return v;
      }
      return rightOf(sum, p, true);
    };
    excel.out = execVal("4.외주비");
    excel.labor = execVal("(2)노무비");
    excel.material = execVal("(1)재료비");
    excel.exp = execVal("(3)경비");
    excel.proposal = execVal("2.제안비용");
    // 수주금액: 변경 기준이면 변경 열의 "1. 계약금액"(0 이하·빈칸이면 아래로), 아니면 지금처럼 사업내역의 계약금액
    const stageAmt = stage.changed && execCol != null ? sum[at("1.계약금액")?.r]?.[execCol] : undefined;
    out.meta.amount = isNum(stageAmt) && stageAmt > 0 ? stageAmt : val("계약금액", true) ?? val("1.계약금액", true);
    out.meta.stage = stage.label;
    if (!isNum(out.meta.amount)) warnings.push("계약금액(수주금액)을 찾지 못했습니다.");
  }

  // ---- 제안비: 1. 제안비 집계 ----
  const prop = sheet("proposal");
  if (prop) {
    for (const [label, sub] of [["노무비", "인건비"], ["외주용역비", "외주비"], ["일반경비", "경비"]]) {
      const p = find(prop, (v) => norm(v) === label);
      const prc = p ? rightOf(prop, p, true) : undefined;
      if (isNum(prc) && prc > 0) out.expenses.push({ cat: "제안비용", sub, rmrk: `제안 ${label === "노무비" ? "노무비" : label === "외주용역비" ? "외주 용역비" : "일반 경비"}`, prc: round(prc) });
    }
  }

  // ---- 산출내역: 재료비·PM/PL 수당·경비 항목·외주비 ----
  const det = sheet("detail");
  let salary = 0;
  if (!det) warnings.push(`'${SHEETS.detail}' 시트를 찾지 못했습니다.`);
  else {
    const hSum = find(det, (v) => norm(v) === "합계");
    const hDesc = find(det, (v) => norm(v) === "산출내역");
    if (!hSum) warnings.push("산출내역 시트에서 '합계' 열을 찾지 못했습니다.");
    else {
      const amtCol = hSum.c, descCol = hDesc ? hDesc.c : amtCol;
      let sec = null, cur = null;
      const material = [];
      for (let r = hSum.r + 1; r < det.length; r++) {
        const row = det[r];
        if (!row) continue;
        const label = labelOf(row, descCol);
        const desc = typeof row[descCol] === "string" ? row[descCol].trim() : "";
        const n = norm(label);
        if (/^\(1\)재료비/.test(n)) { sec = "mat"; continue; }
        if (/^\(2\)노무비/.test(n)) { sec = "labor"; continue; }
        if (/^\(3\)경비/.test(n)) { sec = "exp"; cur = null; continue; }
        if (/^나\.외주비/.test(n)) { sec = "out"; continue; }
        if (/^[가-하]\./.test(n) || /^실행원가/.test(n)) { sec = null; continue; }
        const prc = row[amtCol];
        const amount = isNum(prc) ? round(prc) : 0;
        if (sec === "mat") {
          if (amount > 0) material.push({ name: stripMark(label || desc), prc: amount });
        } else if (sec === "labor") {
          const cat = catOf(stripMark(label));
          if (cat && amount > 0) out.expenses.push({ cat, sub: null, rmrk: desc || cat, prc: amount });
          else if (/급여/.test(n)) salary += amount;
          else if (amount > 0) warnings.push(`산출내역 노무비 '${label}'(${amount.toLocaleString()}원)은 화면 항목과 맞지 않아 넣지 않았습니다.`);
        } else if (sec === "exp") {
          if (!label && !desc) continue; // 과목명·설명 없는 줄(소계 등)은 이중 합산 방지를 위해 건너뜀
          if (label && /^\(/.test(label)) cur = catOf(stripMark(label)) || stripMark(label);
          if (amount <= 0) continue;
          const name = cur || stripMark(label) || desc;
          const cat = catOf(name);
          if (cat) out.expenses.push({ cat, sub: null, rmrk: desc || cat, prc: amount });
          else {
            out.expenses.push({ cat: "잡비", sub: null, rmrk: `${name}${desc && desc !== name ? ` ${desc}` : ""}`, prc: amount });
            warnings.push(`경비 '${name}'은 화면에 같은 항목이 없어 잡비로 넣었습니다.`);
          }
        } else if (sec === "out") {
          if (amount > 0) out.purchase.push({ rmrk: desc && label ? `${label}(${desc})` : label || desc, prc: amount });
        }
      }
      if (material.length) out.expenses.push({ cat: "재료비", sub: null, rmrk: material.map((m) => m.name).join(", "), prc: material.reduce((s, m) => s + m.prc, 0) });
    }
  }
  // 같은 경비 항목은 한 줄로 합친다(화면은 항목마다 비고·금액 한 줄)
  const merged = [];
  for (const e of out.expenses) {
    const m = merged.find((x) => x.cat === e.cat && x.sub === e.sub);
    if (m) { m.prc += e.prc; if (e.rmrk && !m.rmrk.split(", ").includes(e.rmrk)) m.rmrk += `, ${e.rmrk}`; }
    else merged.push({ ...e });
  }
  out.expenses = merged;

  // ---- 노무비: 직급별 월 단가(집계) + 상세 투입 계획(사람별 상주/비상주·직급·MM) ----
  const lab = sheet("labor");
  if (!lab) warnings.push(`'${SHEETS.labor}' 시트를 찾지 못했습니다.`);
  else {
    const hPrice = find(lab, (v) => norm(v) === "월단가");
    const hMm = find(lab, (v) => norm(v) === "투입MM");
    const price = {}, summaryMm = {};
    if (hPrice) {
      // 집계표의 직급 줄만 읽는다 — 직급이 아닌 줄을 만나면 표가 끝난 것(아래 '상세 투입' 표의 같은 직급 줄을 단가로 잘못 읽지 않도록)
      const seen = new Set();
      for (let r = hPrice.r + 1; r < lab.length; r++) {
        const g = norm(lab[r]?.[0]);
        if (!GRADES.includes(g) || seen.has(g)) { if (seen.size) break; continue; }
        seen.add(g);
        if (isNum(lab[r][hPrice.c])) price[g] = lab[r][hPrice.c];
        if (hMm && isNum(lab[r][hMm.c])) summaryMm[g] = lab[r][hMm.c];
      }
    }
    if (!Object.keys(price).length) warnings.push("노무비 시트에서 직급별 월 단가를 찾지 못했습니다.");

    // 상세 투입 계획: 제목 줄에 '직급'과 '투입구분'이 함께 있는 표
    const hGrade = find(lab, (v, r) => norm(v) === "직급" && (lab[r] || []).some((x) => norm(x) === "투입구분"));
    const plan = {}; // "PE01|이사" → { mpCnt, totalMm }
    if (hGrade) {
      const head = lab[hGrade.r];
      const divCol = head.findIndex((x) => norm(x) === "투입구분");
      const nameCol = head.findIndex((x) => norm(x) === "투입인력");
      const counted = new Set(); // 같은 사람이 여러 줄(업무별)로 나와도 인력 수는 한 번만
      const sub = lab[hGrade.r + 1] || [];
      let mmCol = sub.findIndex((x) => norm(x) === "합계");
      if (mmCol < 0) mmCol = head.findIndex((x) => norm(x).startsWith("투입기간"));
      for (let r = hGrade.r + 1; r < lab.length; r++) {
        const row = lab[r];
        if (!row) continue;
        if (norm(row[0]) === "합계") break;
        const g = norm(row[hGrade.c]), d = norm(row[divCol]), mm = row[mmCol];
        if (!GRADES.includes(g) || !isNum(mm) || mm <= 0) continue;
        const div = d === "상주" ? "PE01" : d === "비상주" ? "PE02" : null;
        // 상주로 확인되지 않은 인력은 비상주
        if (!div) { warnings.push(`노무비 투입 계획 ${r}행: 투입구분 '${row[divCol] ?? ""}'을 알 수 없어 비상주로 넣었습니다.`); }
        const k = `${div || "PE02"}|${g}`;
        plan[k] ||= { mpCnt: 0, totalMm: 0 };
        const who = nameCol >= 0 ? norm(row[nameCol]) : "";
        if (!who || !counted.has(`${k}|${who}`)) plan[k].mpCnt += 1;
        if (who) counted.add(`${k}|${who}`);
        plan[k].totalMm += mm;
      }
    }
    if (Object.keys(plan).length) {
      for (const [k, v] of Object.entries(plan)) {
        const [div, g] = k.split("|");
        out.labor[div].push({ grade: g, mpCnt: v.mpCnt, totalMm: round(v.totalMm, 2), untpc: price[g] ?? 0 });
        if (!(g in price)) warnings.push(`${g} 월 단가를 찾지 못해 0으로 넣었습니다.`);
      }
      // 집계에는 MM이 있는데 투입 계획에 없는 직급 → 비상주(인력 1명)로, 둘 다 있는데 MM이 다르면 알림
      for (const g of GRADES) {
        const planMm = round((plan[`PE01|${g}`]?.totalMm || 0) + (plan[`PE02|${g}`]?.totalMm || 0), 2);
        if (!isNum(summaryMm[g]) || summaryMm[g] <= 0) continue;
        if (!planMm) {
          out.labor.PE02.push({ grade: g, mpCnt: 1, totalMm: round(summaryMm[g], 2), untpc: price[g] ?? 0 });
          warnings.push(`${g} ${round(summaryMm[g], 2)}MM은 투입 계획에 없어 비상주 인건비(인력 1명)로 넣었습니다.`);
        } else if (Math.abs(round(summaryMm[g], 2) - planMm) > 0.001) {
          warnings.push(`${g} 투입 MM이 집계(${round(summaryMm[g], 2)})와 투입 계획(${planMm})에서 다릅니다. 투입 계획 기준으로 넣었습니다.`);
        }
      }
    } else {
      // 투입 계획이 없으면 집계표의 직급별 MM을 모두 비상주로
      for (const g of GRADES) {
        if (isNum(summaryMm[g]) && summaryMm[g] > 0) out.labor.PE02.push({ grade: g, mpCnt: 1, totalMm: round(summaryMm[g], 2), untpc: price[g] ?? 0 });
      }
      if (out.labor.PE02.length) warnings.push("노무비 상세 투입 계획을 찾지 못해 직급별 집계를 모두 비상주 인건비(인력 1명)로 넣었습니다.");
    }
    for (const div of ["PE01", "PE02"]) out.labor[div].sort((a, b) => GRADES.indexOf(a.grade) - GRADES.indexOf(b.grade));
  }

  // ---- 대조: 엑셀 실행예산서 금액 vs 읽은 내역 ----
  const laborSum = [...out.labor.PE01, ...out.labor.PE02].reduce((s, x) => s + x.totalMm * x.untpc, 0);
  const expOf = (pred) => out.expenses.filter(pred).reduce((s, x) => s + x.prc, 0);
  const pmpl = expOf((x) => x.cat === "PM/PL 수당");
  const add = (label, ex, ours) => { if (isNum(ex)) out.checks.push({ label, excel: round(ex), ours: round(ours) }); };
  add("외주비", excel.out, out.purchase.reduce((s, x) => s + x.prc, 0));
  add("노무비(급여+PM/PL 수당)", excel.labor, laborSum + pmpl);
  add("재료비", excel.material, expOf((x) => x.cat === "재료비"));
  add("경비", excel.exp, expOf((x) => !["제안비용", "PM/PL 수당", "재료비"].includes(x.cat)));
  add("제안비용", excel.proposal, expOf((x) => x.cat === "제안비용"));
  if (salary && Math.abs(round(salary) - round(laborSum)) > 1) warnings.push(`산출내역 급여(${round(salary).toLocaleString()}원)와 노무비 시트 계산(${round(laborSum).toLocaleString()}원)이 다릅니다.`);
  for (const c of out.checks) if (Math.abs(c.excel - c.ours) > 1) warnings.push(`${c.label}: 실행예산서 ${c.excel.toLocaleString()}원 ↔ 읽은 내역 ${c.ours.toLocaleString()}원 — 엑셀을 확인하세요.`);
  out.meta.sheets = usedSheets;
  out.warnings = [...new Set(warnings)];
  return out;
}
