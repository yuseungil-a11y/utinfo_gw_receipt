// 최소 xlsx 리더 — 외부 라이브러리 없이 셀 값만 읽는다.
// xlsx = zip 묶음: 중앙 디렉터리에서 파일 위치를 찾고, 압축(deflate)은 브라우저 내장 DecompressionStream으로 푼다.
// 수식 셀은 엑셀이 저장해 둔 마지막 계산 결과(<v>)를 쓴다. 서식·병합·날짜 변환은 하지 않는다.
// XML은 정규식으로 읽어 DOMParser가 없는 환경(Node 테스트)에서도 동작한다.

const td = new TextDecoder("utf-8");

function unzipIndex(buf) {
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("엑셀(.xlsx) 파일이 아니거나 손상되었습니다.");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("엑셀 파일 구조를 읽지 못했습니다.");
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = td.decode(new Uint8Array(buf, p + 46, nameLen));
    files.set(name, { method, size, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

async function readEntry(buf, files, name) {
  const e = files.get(name);
  if (!e) return null;
  const dv = new DataView(buf);
  const start = e.local + 30 + dv.getUint16(e.local + 26, true) + dv.getUint16(e.local + 28, true);
  const raw = new Uint8Array(buf, start, e.size);
  if (e.method === 0) return td.decode(raw);
  if (e.method !== 8) throw new Error(`지원하지 않는 압축 방식(${e.method})입니다.`);
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return td.decode(await new Response(stream).arrayBuffer());
}

const unescapeXml = (s) => s
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&amp;/g, "&");
const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w:]+)="([^"]*)"/g)].map((m) => [m[1], unescapeXml(m[2])]));
// <t> 텍스트만 이어 붙인다 — 한글 엑셀에 흔한 윗주(<rPh>, 발음 표기)는 제외
const textOf = (xml) => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").replace(/<t\b[^>]*\/>/g, "").matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join("");

/** "B12" → [12, 1] (행 번호 1부터, 열 번호 0부터) */
export function cellRef(ref) {
  const m = /^([A-Z]+)(\d+)$/.exec(ref);
  if (!m) return null;
  let c = 0;
  for (const ch of m[1]) c = c * 26 + (ch.charCodeAt(0) - 64);
  return [Number(m[2]), c - 1];
}

/**
 * xlsx 파일(ArrayBuffer)을 읽는다.
 * pick(sheetName) → true인 시트만 셀을 읽는다(큰 시트는 건너뛰어 빠르게).
 * 반환: [{ name, rows }] — rows[행번호][열번호] = 문자열|숫자|boolean (빈 칸은 undefined)
 */
export async function readXlsx(buf, pick = () => true) {
  const files = unzipIndex(buf);
  const wbXml = await readEntry(buf, files, "xl/workbook.xml");
  if (!wbXml) throw new Error("엑셀 통합문서(workbook.xml)를 찾지 못했습니다.");
  const relXml = (await readEntry(buf, files, "xl/_rels/workbook.xml.rels")) || "";
  const rels = new Map([...relXml.matchAll(/<Relationship\b([^>]*)\/?>/g)].map((m) => attrs(m[1])).map((a) => [a.Id, a.Target]));
  const sstXml = (await readEntry(buf, files, "xl/sharedStrings.xml")) || "";
  const sst = [...sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]));

  const sheets = [];
  for (const m of wbXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const a = attrs(m[1]);
    const name = a.name || "";
    if (!pick(name)) { sheets.push({ name, rows: null }); continue; }
    let target = rels.get(a["r:id"]) || "";
    target = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    const xml = (await readEntry(buf, files, target)) || "";
    const rows = [];
    for (const c of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ca = attrs(c[1]);
      const pos = cellRef(ca.r || "");
      const body = c[2] || "";
      if (!pos || !body) continue;
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let val;
      if (ca.t === "s") val = v != null ? sst[Number(v)] : undefined;
      else if (ca.t === "inlineStr") val = textOf(body);
      else if (ca.t === "str" || ca.t === "e") val = v != null ? unescapeXml(v) : undefined;
      else if (ca.t === "b") val = v === "1";
      else val = v != null && v !== "" ? Number(v) : undefined;
      if (val === undefined || val === "") continue;
      (rows[pos[0]] ||= [])[pos[1]] = val;
    }
    sheets.push({ name, rows });
  }
  return sheets;
}
