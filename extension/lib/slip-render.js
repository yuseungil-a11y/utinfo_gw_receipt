// 매출전표(lib/card-slip.js의 slip 형식)를 카드사 화면과 같은 모양의 PNG 이미지로 그린다.
// 사이드패널(확장 프로그램 페이지)에서 실행한다. 직인 이미지는 넣지 않는다 — 카드사 이미지 서버에서 받지 못하는 경우가 있고
// 건마다 기다리느라 느려져, 사용자 결정(2026-12-05)으로 회사명 글자까지만 그린다.

const W = 640;          // 그림 폭(CSS px). 실제 PNG는 SCALE배
const SCALE = 2;
const PAD = 26;
const TH_X = 48, TD_X = 258, VALUE_X = 248;
const ROW_H = 56;
const FONT = '"Malgun Gothic", "맑은 고딕", "Apple SD Gothic Neo", sans-serif';
const C = { text: "#101010", td: "#303030", muted: "#777777", accent: "#2e81f8", line: "#444444" };

// 폭을 넘는 글자는 줄바꿈(글자 단위 — 한글 주소 등)
function wrap(ctx, text, maxW) {
  const lines = [];
  let cur = "";
  for (const ch of String(text)) {
    if (ctx.measureText(cur + ch).width > maxW && cur) { lines.push(cur); cur = ch.trimStart(); } else cur += ch;
  }
  if (cur || !lines.length) lines.push(cur);
  return lines;
}

// draw=false면 높이만 계산
function layout(ctx, slip, draw) {
  let y = PAD;
  const text = (s, x, yy, font, color, align = "left") => {
    if (!draw) return;
    ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = "middle";
    ctx.fillText(s, x, yy);
  };
  const hline = (yy, color, w = 1) => {
    if (!draw) return;
    ctx.fillStyle = color; ctx.fillRect(PAD, yy, W - PAD * 2, w);
  };

  // 제목
  text(slip.title || "카드매출전표", PAD, y + 12, `bold 20px ${FONT}`, C.text);
  y += 32;
  hline(y, C.line);
  y += 10;

  for (const sec of slip.sections || []) {
    y += 14;
    text(sec.title, PAD, y + 16, `21px ${FONT}`, C.text);
    // 값(가맹점명 등)이 길면 줄바꿈
    ctx.font = `bold 20px ${FONT}`;
    const vLines = sec.value ? wrap(ctx, sec.value, W - PAD - VALUE_X) : [];
    vLines.forEach((ln, i) => text(ln, VALUE_X, y + 16 + i * 28, `bold 20px ${FONT}`, C.accent));
    y += 38 + Math.max(0, vLines.length - 1) * 28;
    hline(y, C.line);
    y += 4;
    for (const [k, v] of sec.rows || []) {
      ctx.font = `15px ${FONT}`;
      const lines = wrap(ctx, v, W - PAD - TD_X);
      const h = Math.max(ROW_H, 22 * lines.length + 34);
      text(k, TH_X, y + 28, `bold 15px ${FONT}`, C.text);
      lines.forEach((ln, i) => text(ln, TD_X, y + 28 + i * 22, `15px ${FONT}`, C.td));
      y += h;
    }
  }

  // 확인 문구 · 회사명
  y += 16;
  if (slip.confirm) {
    // 긴 안내 문구(하이패스 이용내역 등)는 폭에 맞춰 줄바꿈
    ctx.font = `14px ${FONT}`;
    const cl = wrap(ctx, slip.confirm, W - PAD * 2);
    cl.forEach((ln, i) => text(ln, W - PAD, y + 9 + i * 20, `14px ${FONT}`, C.muted, "right"));
    y += 30 + (cl.length - 1) * 20;
  }
  const lines = slip.signLines || [];
  lines.forEach((ln, i) => text(ln, W - PAD, y + 12 + i * 24, `bold 15px ${FONT}`, C.text, "right"));
  y += lines.length * 24 + PAD;
  return y;
}

/** slip → PNG Blob */
export async function renderSlipPng(slip) {
  const measure = new OffscreenCanvas(10, 10).getContext("2d");
  const h = Math.ceil(layout(measure, slip, false));
  const canvas = new OffscreenCanvas(W * SCALE, h * SCALE);
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, h);
  layout(ctx, slip, true);
  return canvas.convertToBlob({ type: "image/png" });
}
