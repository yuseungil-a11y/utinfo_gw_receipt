// 매출전표(lib/card-slip.js의 slip 형식)를 카드사 화면과 같은 모양의 PNG 이미지로 그린다.
// 사이드패널(확장 프로그램 페이지)에서 실행한다 — 직인 이미지는 host_permissions 덕분에 카드사 서버에서 바로 받을 수 있다.

const W = 640;          // 그림 폭(CSS px). 실제 PNG는 SCALE배
const SCALE = 2;
const PAD = 26;
const TH_X = 48, TD_X = 258, VALUE_X = 248;
const ROW_H = 56;
const FONT = '"Malgun Gothic", "맑은 고딕", "Apple SD Gothic Neo", sans-serif';
const C = { text: "#101010", td: "#303030", muted: "#777777", accent: "#2e81f8", line: "#444444" };

// 직인은 카드사 서버(https://*.samsungcard.com) 주소만 받는다 — 페이지가 돌려준 값이라 다른 주소로 요청하지 않도록
const SEAL_HOST = /^https:\/\/([a-z0-9-]+\.)*samsungcard\.com\//i;

// 그림을 읽을 수 있는지(다른 출처 그림이라 캔버스가 오염되지 않는지) 확인
function readable(bitmap) {
  const c = new OffscreenCanvas(1, 1).getContext("2d");
  c.drawImage(bitmap, 0, 0, 1, 1);
  c.getImageData(0, 0, 1, 1); // 오염됐으면 SecurityError
  return bitmap;
}

// 직인 받기: ① fetch(host_permissions로 CORS 없이) → ② 실패하면 <img>로 불러오기(Origin 헤더 없이 요청).
// 둘 다 실패해도 전표는 그리고, 원인(reason)을 돌려줘 화면에 보여 준다.
async function loadSeal(url) {
  if (!url) return { seal: null, reason: "직인 주소 없음" };
  if (!SEAL_HOST.test(url)) return { seal: null, reason: "카드사 주소가 아님" };
  const reasons = [];
  try {
    const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { seal: readable(await createImageBitmap(await res.blob())), reason: "" };
  } catch (err) { reasons.push(`fetch: ${err.message}`); }
  try {
    if (typeof Image !== "function") throw new Error("Image 없음");
    const img = new Image();
    img.referrerPolicy = "no-referrer";
    img.src = url;
    await Promise.race([img.decode(), new Promise((_, rej) => setTimeout(() => rej(new Error("시간 초과")), 5000))]);
    return { seal: readable(await createImageBitmap(img)), reason: "" };
  } catch (err) { reasons.push(`img: ${err.message}`); }
  return { seal: null, reason: reasons.join(" / ") };
}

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
function layout(ctx, slip, seal, draw) {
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

  // 확인 문구 · 회사명 · 직인
  y += 16;
  if (slip.confirm) { text(slip.confirm, W - PAD, y + 9, `14px ${FONT}`, C.muted, "right"); y += 30; }
  const sealSize = 64;
  const lines = slip.signLines || [];
  const signH = Math.max(lines.length * 24, seal ? sealSize : 0);
  const textRight = W - PAD - (seal ? sealSize + 8 : 0);
  lines.forEach((ln, i) => text(ln, textRight, y + (signH - lines.length * 24) / 2 + 12 + i * 24, `bold 15px ${FONT}`, C.text, "right"));
  if (seal && draw) ctx.drawImage(seal, W - PAD - sealSize, y, sealSize, sealSize);
  y += signH + PAD;
  return y;
}

/** slip → { blob: PNG, sealOk: 직인을 넣었는지, sealReason: 못 넣은 이유 } */
export async function renderSlipPng(slip) {
  const { seal, reason } = await loadSeal(slip.sealUrl);
  const measure = new OffscreenCanvas(10, 10).getContext("2d");
  const h = Math.ceil(layout(measure, slip, seal, false));
  const canvas = new OffscreenCanvas(W * SCALE, h * SCALE);
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, h);
  layout(ctx, slip, seal, true);
  return { blob: await canvas.convertToBlob({ type: "image/png" }), sealOk: !!seal, sealReason: reason };
}
