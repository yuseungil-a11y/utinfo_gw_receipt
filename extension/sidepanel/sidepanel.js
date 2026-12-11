import { ACCOUNTS, MODELS, RELEASES_API, loadSettings, saveSettings, matchProjectFromFileName, modelInfo, costUSD } from "../lib/config.js";
import { probeExpenseForm, fetchGroupwareMeta, fillExpenseRows, readExecBudgetScreen, fillExecBudget } from "../lib/gw-page.js";
import { parseExecBudget } from "../lib/exec-budget.js";
import { CARD_SITES, PLANNED_CARDS, cardSiteFor, cardSiteLoose, slipFileName, hipassSlip } from "../lib/card-slip.js";
import { renderSlipPng } from "../lib/slip-render.js";
import { makeZip } from "../lib/zip.js";

const MAX_IMAGE_EDGE = 1568; // 이 이상은 Claude가 어차피 축소하므로 미리 줄여 전송량 절감
const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024;
const CONCURRENCY = 3;
const META_STALE_MS = 12 * 60 * 60 * 1000; // 12시간 지나면 그룹웨어 목록 자동 갱신

const $ = (sel) => document.querySelector(sel);
let settings = await loadSettings();
// 영수증 1장 = 지출 1건
// { id, file, name, mediaType, previewUrl, status, error, project_id, projectAuto, data }
let items = [];
let seq = 0;

// ---------- 지출 유형(대분류·소분류) ----------
// 그룹웨어에서 불러오기 전에는 카드계정 공지의 계정과목만 대분류로 사용
const majors = () => settings.categories.length
  ? settings.categories
  : ACCOUNTS.map((a) => ({ id: a.name, name: a.name, items: [] }));

// ---------- 설정 ----------
function renderSettings() {
  renderKeyStatus();
  const modelOptions = MODELS.map((m) => `<option value="${m.id}">${escapeHtml(m.label)} ($${m.input}/$${m.output})</option>`).join("");
  $("#model").innerHTML = modelOptions;
  $("#model").value = settings.model;
  $("#quickModel").innerHTML = modelOptions;
  $("#quickModel").value = settings.model;
  renderProjectsField();
  $("#hints").value = settings.hints;
  $("#projectHints").value = settings.projectHints || "";
  $("#recommendProject").checked = settings.recommendProject !== false;
  const line = settings.approvalLine || {};
  $("#lineConsensual").value = line.consensual || "";
  $("#lineApprover").value = line.approver || "";
  $("#lineReceiver").value = line.receiver || "";
  $("#autoApproval").checked = settings.autoApproval !== false;
  renderMetaStatus();
}

function renderProjectsField() {
  $("#projects").value = settings.projects
    .map((p) => [p.id, p.name, (p.aliases || []).join(",")].join("|").replace(/\|$/, ""))
    .join("\n");
}

function renderMetaStatus(extra = "") {
  const t = settings.metaLoadedAt ? new Date(settings.metaLoadedAt).toLocaleString("ko-KR") : "";
  $("#metaStatus").textContent = extra || (t
    ? `${t} 불러옴 · 프로젝트 ${settings.projects.length}개 · 유형 ${settings.categories.reduce((s, m) => s + m.items.length, 0)}개`
    : "아직 불러오지 않음 (기본 목록 사용 중)");
}

function parseProjects(text) {
  const prev = new Map(settings.projects.map((p) => [p.id, p]));
  return text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const [id, name, aliases] = l.split("|").map((s) => (s || "").trim());
    return {
      ...prev.get(id),
      id,
      name: name || id,
      aliases: aliases ? aliases.split(",").map((a) => a.trim()).filter(Boolean) : [],
    };
  });
}

// 설정 열림/닫힘을 버튼 모양·글자로도 보여 준다(열리면 파란 버튼 "설정 닫기")
function setSettingsOpen(open) {
  $("#settings").hidden = !open;
  const btn = $("#btnSettings");
  btn.classList.toggle("on", open);
  btn.setAttribute("aria-pressed", String(open));
  btn.textContent = open ? "✕ 설정 닫기" : "⚙ 설정";
  btn.title = open ? "설정 닫기" : "설정";
}
$("#btnSettings").onclick = () => setSettingsOpen($("#settings").hidden);

// ---------- API 키 (변경·초기화·확인) ----------
// 저장된 키는 입력칸에 다시 채우지 않고 끝 4자리만 보여준다. 새 키를 입력하고 저장하면 교체된다.
const maskKey = (k) => (k ? `sk-ant-…${k.slice(-4)}` : "");
function renderKeyStatus() {
  const st = $("#keyStatus");
  $("#apiKey").value = "";
  if (settings.apiKey) {
    st.textContent = `저장된 키: ${maskKey(settings.apiKey)} — 바꾸려면 새 키를 입력하고 저장`;
    st.className = "keyStatus set";
    $("#apiKey").placeholder = "새 키로 바꿀 때만 입력 (sk-ant-…)";
  } else {
    st.textContent = "저장된 키 없음 — Claude Console에서 발급한 키를 입력하세요";
    st.className = "keyStatus unset";
    $("#apiKey").placeholder = "sk-ant-…";
  }
  $("#btnKeyReset").disabled = !settings.apiKey;
}

function keyMsg(text, cls = "") {
  $("#keyMsg").textContent = text;
  $("#keyMsg").className = cls;
}

$("#btnKeyReset").onclick = async () => {
  if (!confirm("저장된 Claude API 키를 이 PC에서 삭제할까요?\n삭제 후에는 새 키를 입력해야 분석할 수 있습니다.")) return;
  settings.apiKey = "";
  await saveSettings({ apiKey: "" });
  renderKeyStatus();
  keyMsg("키를 삭제했습니다.", "ok");
};

// 입력칸의 새 키(없으면 저장된 키)로 Models API를 호출해 유효한지 확인 — 토큰 비용 없음
$("#btnKeyTest").onclick = async () => {
  const key = $("#apiKey").value.trim() || settings.apiKey;
  if (!key) { keyMsg("확인할 키가 없습니다.", "err"); return; }
  keyMsg("확인 중…");
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
    });
    if (res.ok) keyMsg(`사용 가능한 키입니다${$("#apiKey").value.trim() ? " — 저장을 눌러 적용하세요" : ""}.`, "ok");
    else if (res.status === 401) keyMsg("잘못되었거나 폐기된 키입니다 (401).", "err");
    else if (res.status === 403) keyMsg("이 키에 권한이 없습니다 (403).", "err");
    else keyMsg(`확인 실패 (HTTP ${res.status}).`, "err");
  } catch {
    keyMsg("네트워크 오류로 확인하지 못했습니다.", "err");
  }
};

// 메인 화면의 모델 선택 — 바로 저장되고 설정 화면과 동기화
$("#quickModel").onchange = async () => {
  settings.model = $("#quickModel").value;
  $("#model").value = settings.model;
  await saveSettings({ model: settings.model });
};
$("#btnSave").onclick = async () => {
  settings = {
    ...settings,
    // 입력칸이 비어 있으면 기존 키 유지, 새 키를 넣었으면 교체
    apiKey: $("#apiKey").value.trim() || settings.apiKey,
    model: $("#model").value,
    projects: parseProjects($("#projects").value),
    hints: $("#hints").value.trim(),
    projectHints: $("#projectHints").value.trim(),
    recommendProject: $("#recommendProject").checked,
    approvalLine: readApprovalLine(),
    autoApproval: $("#autoApproval").checked,
  };
  await saveSettings(settings);
  $("#quickModel").value = settings.model;
  renderKeyStatus();
  // 프로젝트 목록이 바뀌었을 수 있으니 파일 이름으로 자동 선택했던 항목은 다시 매칭
  items.forEach(rematchProject);
  $("#saveMsg").textContent = "저장됨";
  setTimeout(() => ($("#saveMsg").textContent = ""), 1500);
  render();
};

// ---------- 그룹웨어 연동 ----------
// ---------- 기능 메뉴(탭) ----------
// 새 기능 추가: 여기에 항목을 넣고 sidepanel.html에 <div id="tab-<id>" class="tabpane"> 섹션을 만든다.
// docIds: 이 기능이 동작하는 그룹웨어 화면(/request/registration/<docId>) — 그 화면을 열면 해당 탭을 자동 선택
const FEATURES = [
  { id: "receipt", label: "카드영수증", docIds: ["D005", "D015"], status: "ready" },
  { id: "budget", label: "실행예산 품의", docIds: ["D016"], status: "ready" },
  // 그룹웨어 화면 대신 카드사 이용내역 화면(lib/card-slip.js CARD_SITES)을 열면 자동 선택
  { id: "cardslip", label: "카드 매출전표", docIds: [], title: "카드사 이용내역 화면에서 매출전표를 PNG로 내려받기", status: "ready" },
];
let activeFeature = "receipt";

function showFeature(id) {
  if (!FEATURES.some((f) => f.id === id)) id = FEATURES[0].id;
  activeFeature = id;
  for (const f of FEATURES) {
    const pane = $(`#tab-${f.id}`); // 영역을 빠뜨린 기능이 있어도 패널 전체가 멈추지 않도록
    if (pane) pane.hidden = f.id !== id;
    const btn = $(`#tabs [data-tab="${f.id}"]`);
    btn?.classList.toggle("on", f.id === id);
    btn?.setAttribute("aria-selected", String(f.id === id));
  }
  try { localStorage.setItem("gwr.tab", id); } catch { /* 저장 불가해도 무시 */ }
}

function renderTabs() {
  $("#tabs").innerHTML = FEATURES.map((f) =>
    `<button type="button" role="tab" data-tab="${f.id}" title="${escapeHtml(f.title || `${f.docIds.join("·")} 화면`)}">${escapeHtml(f.label)}` +
    (f.status === "wip" ? ` <span class="wip">기능구현중</span>` : "") + `</button>`).join("");
  $("#tabs").onclick = (e) => { const b = e.target.closest("[data-tab]"); if (b) showFeature(b.dataset.tab); };
  let saved = null;
  try { saved = localStorage.getItem("gwr.tab"); } catch { /* 무시 */ }
  showFeature(saved || "receipt");
  // 지금 열린 그룹웨어 화면에 맞는 기능 탭으로 자동 전환
  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    const f = featureForUrl(tab?.url);
    if (f) showFeature(f.id);
  }).catch(() => {});
}

// 이 주소에서 쓰는 기능 탭: 그룹웨어 요청 화면(D005 등) 또는 카드사 이용내역 화면
function featureForUrl(url) {
  if (cardSiteFor(url)) return FEATURES.find((x) => x.id === "cardslip");
  const docId = (url || "").match(/\/request\/registration\/(D\d{3})\b/)?.[1];
  return (docId && FEATURES.find((x) => x.docIds.includes(docId))) || null;
}

async function groupwareTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = "";
  try { host = new URL(tab?.url || "").hostname; } catch { /* chrome:// 등 */ }
  if (host !== "uthub.utinfo.co.kr") {
    throw new Error("UTHub(uthub.utinfo.co.kr) 탭을 연 상태에서 눌러주세요.");
  }
  return tab;
}

async function runInPage(func, args = []) {
  const tab = await groupwareTab();
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func, args });
  return result;
}

// 그룹웨어 목록을 불러올 탭: 지금 보고 있는 UTHub 탭, 없으면 열려 있는 아무 UTHub 탭(로그인 화면 제외)
async function anyGroupwareTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isGw = (t) => { try { return new URL(t?.url || "").hostname === "uthub.utinfo.co.kr"; } catch { return false; } };
  if (isGw(active)) return active;
  const tabs = await chrome.tabs.query({ url: ["https://uthub.utinfo.co.kr/*", "http://uthub.utinfo.co.kr/*"] });
  return tabs.find((t) => t.status === "complete" && !/\/login/i.test(t.url || "")) || null;
}

const needMeta = () => !settings.metaLoadedAt || !settings.categories.length || !settings.projects.length ||
  Date.now() - new Date(settings.metaLoadedAt).getTime() > META_STALE_MS;

// 자동 불러오기: 목록이 없거나 오래됐으면 UTHub 탭이 보일 때마다 조용히 시도 (15초 간격, 동시 실행 방지)
let autoMetaBusy = false, autoMetaLast = 0;
async function autoLoadMeta() {
  if (!needMeta() || autoMetaBusy || Date.now() - autoMetaLast < 15 * 1000) return;
  const tab = await anyGroupwareTab().catch(() => null);
  if (!tab) {
    if (!settings.categories.length) renderMetaStatus("UTHub에 로그인한 탭을 열면 프로젝트·지출 유형을 자동으로 불러옵니다.");
    return;
  }
  autoMetaBusy = true; autoMetaLast = Date.now();
  try { await loadMeta({ silent: true, tab }); } finally { autoMetaBusy = false; }
}

async function loadMeta({ silent = false, tab = null } = {}) {
  if (!silent) renderMetaStatus("불러오는 중…");
  try {
    const target = tab || await groupwareTab();
    const [{ result: meta }] = await chrome.scripting.executeScript({ target: { tabId: target.id }, world: "MAIN", func: fetchGroupwareMeta });
    // 로그인 전 등으로 아무것도 못 불러왔으면 '불러옴'으로 기록하지 않고 다음 기회에 다시 시도
    if (!meta.projects.length && !meta.categories.length) {
      // 이미 목록이 있으면(12시간 지난 갱신 실패) 정상 상태 문구를 그대로 둠
      if (!settings.categories.length || !silent) renderMetaStatus("UTHub에 로그인한 뒤 다시 불러옵니다.");
      if (!silent) alert(`그룹웨어 목록을 불러오지 못했습니다. UTHub에 로그인했는지 확인하세요.\n${meta.warnings.join("\n")}`);
      return;
    }
    const prev = new Map(settings.projects.map((p) => [p.id, p]));
    const patch = { metaLoadedAt: new Date().toISOString() };
    if (meta.projects.length) {
      // 그룹웨어 목록으로 교체하되, 사용자가 넣은 별칭은 유지.
      // '내 프로젝트' 조회가 실패해 mine이 정해지지 않았으면 이전 값을 유지 (전부 '내 프로젝트 아님'이 되는 것 방지)
      patch.projects = meta.projects.map((p) => ({
        ...p,
        mine: p.mine ?? prev.get(p.id)?.mine,
        aliases: prev.get(p.id)?.aliases || [],
      }));
    }
    if (meta.categories.length) patch.categories = meta.categories;
    settings = { ...settings, ...patch };
    await saveSettings(patch);
    // 목록 관련 칸만 다시 그림 — 저장 전인 API 키·힌트 입력값은 건드리지 않음.
    // 자동 불러오기 중 사용자가 프로젝트 칸(별칭)을 편집하고 있으면 그 칸도 덮어쓰지 않음(저장 시 반영)
    if (!(silent && document.activeElement === $("#projects"))) renderProjectsField();
    renderMetaStatus();
    items.forEach(rematchProject);
    render();
    if (meta.warnings.length) {
      if (silent) renderMetaStatus(`⚠ 일부 목록을 불러오지 못함: ${meta.warnings.join(" / ")}`);
      else alert(meta.warnings.join("\n"));
    }
  } catch (e) {
    renderMetaStatus();
    if (!silent) alert(e.message);
  }
}
$("#btnLoadMeta").onclick = () => loadMeta();

async function dumpPage() {
  return `<!-- URL: ${location.href} -->\n` + document.documentElement.outerHTML;
}
$("#btnDump").onclick = async () => {
  try {
    download(await runInPage(dumpPage), `uthub_구조_${stamp()}.html`, "text/html");
  } catch (e) { alert(e.message); }
};
$("#btnProbe").onclick = async () => {
  try {
    download(await runInPage(probeExpenseForm), `uthub_지급품의_진단_${stamp()}.json`, "application/json");
  } catch (e) { alert(e.message); }
};

function download(text, filename, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  a.click();
}
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");

// ---------- 파일 추가 ----------
function applyAutoProject(it) {
  const { id, kind } = matchProjectFromFileName(it.name, settings.projects);
  it.project_id = id;
  it.projectAuto = kind; // "exact" | "similar" | ""
}

function addFiles(fileList) {
  for (const file of fileList) {
    const isPdf = file.type === "application/pdf";
    if (!isPdf && !file.type.startsWith("image/")) continue;
    const it = {
      id: ++seq,
      file,
      name: file.name || `붙여넣기-${seq}.png`,
      mediaType: file.type,
      previewUrl: isPdf ? "" : URL.createObjectURL(file),
      status: "pending",
      error: "",
      project_id: "",
      projectAuto: "",
      data: null,
    };
    applyAutoProject(it);
    items.push(it);
  }
  render();
}

const drop = $("#drop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); addFiles(e.dataTransfer.files); });
$("#fileInput").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
document.addEventListener("paste", (e) => {
  if (activeFeature !== "receipt") return; // 다른 기능 탭에서는 영수증으로 받지 않음
  const files = [...e.clipboardData.items].filter((i) => i.kind === "file").map((i) => i.getAsFile());
  if (files.length) addFiles(files);
});

// ---------- 프로젝트 일괄 지정 ----------
function projectOptions(selected) {
  return options(
    [
      { value: "", label: "(프로젝트 선택)" },
      ...settings.projects.map((p) => ({ value: p.id, label: `${p.id} ${p.name}${p.mine === false ? " ※내 프로젝트 아님" : ""}` })),
    ],
    selected,
  );
}
// 체크한 영수증에 적용 (영수증별 프로젝트가 여러 개일 때: 울산 건 체크 → 적용, 김천 건 체크 → 적용 …)
$("#btnBulkPicked").onclick = () => {
  const id = $("#bulkProject").value;
  const picked = items.filter((it) => it.picked);
  if (!id) { alert("적용할 프로젝트를 먼저 고르세요."); return; }
  if (!picked.length) { alert("목록에서 적용할 영수증을 체크하세요."); return; }
  picked.forEach((it) => { it.project_id = id; it.projectAuto = ""; it.picked = false; });
  $("#pickAll").checked = false;
  render();
};
// 프로젝트가 비어 있는 영수증에만 적용
$("#btnBulk").onclick = () => {
  const id = $("#bulkProject").value;
  if (!id) { alert("적용할 프로젝트를 먼저 고르세요."); return; }
  items.forEach((it) => { if (!it.project_id) { it.project_id = id; it.projectAuto = ""; } });
  render();
};
$("#pickAll").onchange = () => {
  items.forEach((it) => { it.picked = $("#pickAll").checked; });
  render();
};

// 파일 이름 자동 선택을 다시 계산. 사용자가 직접 고른 것과 Claude 추천은 그대로 둔다.
function rematchProject(it) {
  // 다시 불러온 목록에서 사라진 프로젝트는 비움(화면엔 미선택인데 값만 남는 것 방지)
  if (it.project_id && !settings.projects.some((p) => p.id === it.project_id)) { it.project_id = ""; it.projectAuto = ""; }
  if (it.projectAuto === "claude") return;
  if (it.projectAuto || !it.project_id) applyAutoProject(it);
}

// ---------- 전송용 변환 ----------
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

async function reencode(file, maxEdge, type) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  const canvas = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
  canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return { blob: await canvas.convertToBlob({ type, quality: 0.9 }), scale };
}

async function toPayload(item) {
  if (item.mediaType === "application/pdf") {
    return { mediaType: "application/pdf", base64: await blobToBase64(item.file) };
  }
  const supported = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(item.mediaType);
  const bmp = await createImageBitmap(item.file);
  const small = Math.max(bmp.width, bmp.height) <= MAX_IMAGE_EDGE;
  if (small && supported && item.file.size <= MAX_IMAGE_BYTES) {
    return { mediaType: item.mediaType, base64: await blobToBase64(item.file) };
  }
  const { blob } = await reencode(item.file, MAX_IMAGE_EDGE, "image/jpeg");
  return { mediaType: "image/jpeg", base64: await blobToBase64(blob) };
}

// 그룹웨어 첨부는 jpg/jpeg/png/svg만 허용 → 그 외 이미지는 png로 변환, PDF는 첨부 불가
async function toGroupwareAttachment(item) {
  if (item.mediaType === "application/pdf") return null;
  const ext = item.name.split(".").pop().toLowerCase();
  let blob = item.file, name = item.name, type = item.mediaType;
  if (!["jpg", "jpeg", "png"].includes(ext)) {
    ({ blob } = await reencode(item.file, 10000, "image/png"));
    name = item.name.replace(/\.[^.]*$/, "") + ".png";
    type = "image/png";
  }
  return { name, type, dataUrl: `data:${type};base64,${await blobToBase64(blob)}` };
}

// ---------- 분석 ----------
async function analyzeOne(item) {
  item.status = "analyzing"; item.error = ""; render();
  try {
    const file = await toPayload(item);
    const res = await chrome.runtime.sendMessage({ type: "ANALYZE", file });
    if (!res?.ok) throw new Error(res?.error || "알 수 없는 오류");
    item.data = res.result;
    // Claude 프로젝트 추천: 파일 이름이나 사용자가 이미 정한 프로젝트는 덮어쓰지 않음
    if (!item.project_id && res.result.project_id) {
      item.project_id = res.result.project_id;
      item.projectAuto = "claude";
    }
    item.model = res.model || settings.model; // 서버 대체 모델로 처리됐으면 그 모델
    item.cost = costUSD(item.model, res.usage);
    if (!settings.categories.length) item.data.majorId = item.data.major; // 대분류만 있는 모드: 이름이 곧 ID
    item.status = res.result.is_receipt ? "done" : "empty";
  } catch (e) {
    item.status = "error";
    item.error = e.message || String(e);
  }
  render();
}

$("#btnAnalyze").onclick = async () => {
  if (!settings.apiKey) { setSettingsOpen(true); $("#apiKey").focus(); return; }
  const queue = items.filter((i) => i.status === "pending" || i.status === "error");
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) await analyzeOne(queue.shift());
  });
  await Promise.all(workers);
};

// ---------- 결과 내보내기 / 그룹웨어 입력 ----------
const readyItems = () => items.filter((it) => it.status === "done");

function toRow(it) {
  const { is_receipt, ...d } = it.data;
  const p = settings.projects.find((x) => x.id === it.project_id);
  return { ...d, project_id: it.project_id, project_name: p?.name || "", file_name: it.name };
}

$("#btnExport").onclick = () => {
  download(JSON.stringify(readyItems().map(toRow), null, 2), `영수증분석_${stamp()}.json`, "application/json");
};

$("#btnFill").onclick = async () => {
  const ready = readyItems();
  const problems = [];
  const noProj = ready.filter((it) => !it.project_id).length;
  if (noProj) problems.push(`프로젝트 미선택 ${noProj}건`);
  if (!settings.categories.length) problems.push("지출 유형을 그룹웨어에서 불러오지 않음 (설정 → 그룹웨어에서 불러오기 후, 각 영수증의 대분류·소분류를 직접 고르거나 ✕로 지우고 다시 넣어 분석)");
  const noMinor = ready.filter((it) => !it.data.minorId).length;
  if (settings.categories.length && noMinor) problems.push(`소분류 미선택 ${noMinor}건`);
  if (problems.length) { alert(`입력 전에 확인하세요:\n- ${problems.join("\n- ")}`); return; }

  // 지급품의(개인) D005 / 지급품의(법인) D015 — 두 화면은 지출 목록 구조가 같고 카드구분만 다르다
  let docId;
  try {
    const tab = await groupwareTab();
    docId = tab.url.match(/\/request\/registration\/(D005|D015)\b/)?.[1];
  } catch (e) { alert(e.message); return; }
  if (!docId) {
    alert("지급품의(개인) 또는 지급품의(법인) 신규 요청 화면에서 눌러주세요.\n(uthub.utinfo.co.kr/request/registration/D005 또는 D015)");
    return;
  }
  const expectedCard = docId === "D015" ? "법인카드" : "개인카드";
  const otherCard = docId === "D015" ? "개인카드" : "법인카드";
  const mismatch = ready.filter((it) => it.data.card_type === otherCard);
  if (mismatch.length && !confirm(`지금 화면은 지급품의(${docId === "D015" ? "법인" : "개인"})인데, ${mismatch.length}건은 영수증에서 '${otherCard}'로 읽혔습니다.\n(${mismatch.map((it) => it.name).join(", ")})\n\n그래도 이 화면(${expectedCard})에 입력할까요?`)) return;

  const notMine = ready.filter((it) => settings.projects.find((p) => p.id === it.project_id)?.mine === false);
  if (notMine.length && !confirm(`${notMine.length}건은 '내 프로젝트'가 아니어서 그룹웨어 지출 화면에서 선택되지 않을 수 있습니다. 계속할까요?`)) return;

  // 이미 그룹웨어에 입력한 영수증을 다시 넣으면 같은 지출이 중복으로 생김
  const already = ready.filter((it) => it.filled);
  let targets = ready;
  if (already.length) {
    const fresh = ready.filter((it) => !it.filled);
    if (fresh.length && confirm(`${already.length}건은 이미 그룹웨어에 입력했습니다.\n\n[확인] 아직 입력하지 않은 ${fresh.length}건만 입력\n[취소] 이번 입력 취소`)) {
      targets = fresh;
    } else if (!fresh.length && confirm(`모든 영수증(${already.length}건)을 이미 입력했습니다. 다시 입력하면 같은 지출이 중복으로 생깁니다.\n그래도 다시 입력할까요?`)) {
      targets = ready;
    } else {
      return;
    }
  }

  try {
    const rows = [];
    for (const it of targets) {
      rows.push({
        date: it.data.date,
        amount: it.data.amount,
        majorId: it.data.majorId,
        minorId: it.data.minorId,
        memo: it.data.memo,
        prjId: it.project_id,
        file: await toGroupwareAttachment(it),
      });
    }
    // 설정 입력칸에서 고치고 저장을 안 눌렀어도 화면에 보이는 결재선으로 넣고, 그 값을 저장
    const line = readApprovalLine();
    const autoApproval = $("#autoApproval").checked;
    if (JSON.stringify(line) !== JSON.stringify(settings.approvalLine) || autoApproval !== (settings.autoApproval !== false)) {
      settings = { ...settings, approvalLine: line, autoApproval };
      await saveSettings({ approvalLine: line, autoApproval });
    }
    const res = await runInPage(fillExpenseRows, [rows, $("#autoApproval").checked ? line : null]);
    console.log("fillExpenseRows", res);
    if (res?.ok) { targets.forEach((it) => { it.filled = true; }); render(); }
    alert(res?.message || "그룹웨어 화면에서 응답이 없습니다. 화면을 새로고침한 뒤 다시 시도하세요.");
  } catch (e) {
    console.error(e);
    alert(`입력 실패: ${e.message}`);
  }
};

// 결재선 입력칸 → { consensual, approver, receiver } (쉼표 뒤 공백 정리)
function readApprovalLine() {
  // 쉼표·띄어쓰기·줄바꿈으로 구분, "홍길동(부서)"의 괄호 단서는 한 덩어리로 유지
  const clean = (s) => (s.match(/[^\s,，(]+(?:\s*\([^)]*\))?/g) || []).map((x) => x.trim()).join(", ");
  return { consensual: clean($("#lineConsensual").value), approver: clean($("#lineApprover").value), receiver: clean($("#lineReceiver").value) };
}

$("#btnLine").onclick = async () => {
  const line = readApprovalLine();
  if (!line.consensual && !line.approver && !line.receiver) { alert("합의자·승인자·수신자 중 하나 이상 입력하세요."); return; }
  // 입력칸 값을 바로 저장해 두고 적용
  settings = { ...settings, approvalLine: line };
  await saveSettings({ approvalLine: line });
  try {
    const tab = await groupwareTab();
    if (!/\/request\/registration\/(D005|D015|D016)\b/.test(tab.url)) { alert("지급품의(개인 D005 / 법인 D015) 또는 실행예산 품의(D016) 신규 요청 화면에서 눌러주세요."); return; }
    const res = await runInPage(fillExpenseRows, [[], line]);
    alert(res?.message || "그룹웨어 화면에서 응답이 없습니다. 화면을 새로고침한 뒤 다시 시도하세요.");
  } catch (e) {
    alert(`결재선 지정 실패: ${e.message}`);
  }
};

// ---------- 실행예산 품의(D016): 엑셀 → 화면 ----------
let budget = null; // { name, data } — data: lib/exec-budget.js parseExecBudget 결과

async function loadBudgetFile(file) {
  if (!file) return;
  if (!/\.xlsx$/i.test(file.name)) { alert("실행예산 엑셀 파일(.xlsx)을 올려 주세요. (.xls 파일은 엑셀에서 .xlsx로 다시 저장)"); return; }
  try {
    const data = await parseExecBudget(await file.arrayBuffer());
    budget = { name: file.name, data };
  } catch (e) {
    console.error(e);
    alert(`엑셀 파일을 읽지 못했습니다: ${e.message}`);
    return;
  }
  renderBudget();
}

function renderBudget() {
  $("#budgetDrop").hidden = !!budget;
  $("#budgetView").hidden = !budget;
  if (!budget) return;
  const { meta, purchase, labor, expenses, checks, warnings } = budget.data;
  const won = (n) => `${fmt.format(Math.round(n || 0))}원`;
  const laborRows = [...labor.PE01.map((x) => ({ ...x, div: "상주" })), ...labor.PE02.map((x) => ({ ...x, div: "비상주" }))];
  const sums = {
    purchase: purchase.reduce((s, x) => s + x.prc, 0),
    labor: laborRows.reduce((s, x) => s + x.totalMm * x.untpc, 0),
    expenses: expenses.reduce((s, x) => s + x.prc, 0),
  };
  const profit = (meta.amount || 0) - sums.purchase - sums.labor - sums.expenses;
  $("#budgetName").textContent = budget.name;
  $("#budgetName").title = budget.name;
  $("#budgetSummary").innerHTML = [
    ["계약명", escapeHtml(meta.contract || "-"), false],
    // 실행예산서의 변경(2차) 열에 금액이 있으면 그 기준으로 읽었음을 알린다
    ...(meta.stage ? [["기준", escapeHtml(`실행예산(${meta.stage})${meta.sheets?.length ? ` — ${[...new Set(meta.sheets)].join(", ")}` : ""}`), false]] : []),
    ["수주금액", won(meta.amount), true],
    [`매입 · 외주 용역 ${purchase.length}건`, won(sums.purchase), true],
    [`인건비 · 상주 ${labor.PE01.length}·비상주 ${labor.PE02.length}개 직급`, won(sums.labor), true],
    [`경비 · ${expenses.length}개 항목`, won(sums.expenses), true],
    ["실행(손)이익 (예상)", won(profit), true, "total"],
  ].map(([k, v, num, cls]) => `<tr${cls ? ` class="${cls}"` : ""}><th>${escapeHtml(k)}</th><td${num ? ' class="num"' : ""}>${v}</td></tr>`).join("");
  const li = (arr) => arr.length ? `<ul>${arr.map((s) => `<li>${s}</li>`).join("")}</ul>` : `<p class="muted">없음</p>`;
  $("#budgetDetail").innerHTML =
    `<h4>매입 · 외주 용역 (구분: 시스템 구축)</h4>` + li(purchase.map((x) => `${escapeHtml(x.rmrk)} — ${won(x.prc)}`)) +
    `<h4>인건비</h4>` + li(laborRows.map((x) => `${x.div} ${escapeHtml(x.grade)} ${x.mpCnt}명 · ${x.totalMm}MM × ${won(x.untpc)} = ${won(x.totalMm * x.untpc)}`)) +
    `<h4>경비</h4>` + li(expenses.map((x) => `${escapeHtml(x.cat)}${x.sub ? ` › ${escapeHtml(x.sub)}` : ""}: ${escapeHtml(x.rmrk)} — ${won(x.prc)}`));
  const okChecks = checks.filter((c) => Math.abs(c.excel - c.ours) <= 1).map((c) => c.label);
  $("#budgetWarn").innerHTML = warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("") +
    (okChecks.length ? `<li class="ok">실행예산서 금액과 일치: ${escapeHtml(okChecks.join(", "))}</li>` : "");
  $("#btnBudgetFill").disabled = !Number.isFinite(meta.amount) && !purchase.length && !laborRows.length && !expenses.length;
}

const budgetDrop = $("#budgetDrop");
budgetDrop.addEventListener("dragover", (e) => { e.preventDefault(); budgetDrop.classList.add("over"); });
budgetDrop.addEventListener("dragleave", () => budgetDrop.classList.remove("over"));
budgetDrop.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); budgetDrop.classList.remove("over"); loadBudgetFile(e.dataTransfer.files[0]); });
$("#budgetFile").addEventListener("change", (e) => { loadBudgetFile(e.target.files[0]); e.target.value = ""; });
$("#btnBudgetClear").onclick = () => { budget = null; renderBudget(); };

$("#btnBudgetFill").onclick = async () => {
  if (!budget) return;
  let tab;
  try { tab = await groupwareTab(); } catch (e) { alert(e.message); return; }
  if (!/\/request\/registration\/D016\b/.test(tab.url)) {
    alert("실행예산 품의 신규 요청 화면에서 눌러주세요.\n(프로젝트 → 실행예산 관리 → 신규승인 요청)");
    return;
  }
  const btn = $("#btnBudgetFill");
  btn.disabled = true;
  try {
    const screen = await runInPage(readExecBudgetScreen);
    if (!screen?.ok) { alert("실행예산 품의 화면을 찾지 못했습니다. 화면을 새로고침한 뒤 다시 시도하세요."); return; }
    if (!screen.prjId) { alert("화면에서 프로젝트를 먼저 선택하세요.\n(프로젝트 → 실행예산 관리 → 신규승인 요청으로 열면 자동 선택됩니다)"); return; }
    // 엑셀 프로젝트 번호(UT-2601-0045)와 화면 프로젝트 코드(26-PRJ-0045)의 끝 번호 비교
    const tail = (s) => String(s || "").match(/(\d+)\D*$/)?.[1]?.replace(/^0+/, "") || "";
    const { meta } = budget.data;
    if (meta.prjNo && tail(meta.prjNo) && tail(meta.prjNo) !== tail(screen.prjId) &&
      !confirm(`엑셀의 프로젝트 번호(${meta.prjNo})와 화면의 프로젝트(${screen.prjId} ${screen.prjNm})가 달라 보입니다.\n그래도 입력할까요?`)) return;
    if (screen.hasData && !confirm("화면에 이미 입력된 실행예산이 있습니다. 엑셀 내용으로 바꿔 넣을까요?")) return;
    const res = await runInPage(fillExecBudget, [{ ...budget.data, memo: meta.contract ? `${meta.contract} 실행예산 품의` : "" }]);
    let msg = res?.message || "그룹웨어 화면에서 응답이 없습니다. 화면을 새로고침한 뒤 다시 시도하세요.";
    // 결재선 자동 지정(설정) — 지급품의와 같은 결재선 사용
    const line = readApprovalLine();
    if (res?.ok && $("#autoApproval").checked && (line.consensual || line.approver || line.receiver)) {
      const lr = await runInPage(fillExpenseRows, [[], line]);
      if (lr?.message) msg += `\n\n${lr.message}`;
    }
    alert(res?.ok ? `${msg}\n\n화면에서 내용과 결재선을 확인한 뒤 직접 요청하세요.` : msg);
  } catch (e) {
    console.error(e);
    alert(`입력 실패: ${e.message}`);
  } finally {
    renderBudget(); // 버튼 활성 상태를 읽은 내용 기준으로 되돌림
  }
};

$("#btnClear").onclick = () => {
  if (items.length && !confirm("목록을 모두 지울까요?")) return;
  items.forEach((i) => i.previewUrl && URL.revokeObjectURL(i.previewUrl));
  items = [];
  render();
};

// ---------- 카드 매출전표 다운로드 ----------
// 카드사 이용내역 탭에서 목록을 읽고(lib/card-slip.js), 고른 건의 매출전표를 PNG로 그려(lib/slip-render.js) 내려받는다.
const cs = { site: null, tabId: null, rows: [], picked: new Set(), status: {}, cache: new Map(), sent: new Set(), busy: false };
const csKey = (r) => `${r.idx}|${r.approvalNo}`;
// 그림으로 만들 수 있는 건: 매출전표가 있는 건 + 후불 하이패스(목록 내용으로 직접 그림)
const csCan = (r) => r.hasSlip || r.kind === "hipass";
const isHipass = (r) => r.kind === "hipass";
const CS_STATUS = { work: ["가져오는 중…", ""], ok: ["완료", "ok"], err: ["오류", "err"] };

async function cardSiteTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const site = cardSiteFor(tab?.url);
  if (site) return { tab, site };
  const loose = cardSiteLoose(tab?.url);
  throw new Error(loose ? `${loose.name} 이용내역 화면으로 이동해서 눌러주세요: ${loose.guide}`
    : "카드사 이용내역 화면을 연 탭에서 눌러주세요. 지금은 삼성카드만 됩니다.");
}

async function runInCard(func, args = []) {
  const tab = await chrome.tabs.get(cs.tabId).catch(() => null);
  if (!tab || !cs.site?.match(tab.url)) throw new Error("카드사 이용내역 탭이 닫혔거나 다른 화면으로 바뀌었습니다. 목록을 다시 불러오세요.");
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: cs.tabId }, world: "MAIN", func, args });
  return result;
}

// 진행률 막대: done/total이면 비율, total이 0이면 움직이는 막대(양을 모를 때), null이면 숨김
function setCsProgress(done, total, label = "") {
  const wrap = $("#slipProg");
  if (done == null) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const bar = wrap.querySelector(".progBar");
  const fill = wrap.querySelector(".progFill");
  bar.classList.toggle("busy", !total);
  if (total) {
    const pct = Math.min(100, Math.round((done / total) * 100));
    fill.style.width = `${pct}%`;
    wrap.querySelector(".progTxt").textContent = `${label}${done} / ${total} (${pct}%)`;
  } else {
    fill.style.width = "";
    wrap.querySelector(".progTxt").textContent = label;
  }
}

// ---------- 카드사 버튼 줄 ----------
// 지원 카드사 버튼: 누르면 그 카드사 이용내역 화면을 연다(이미 열린 탭이 있으면 그 탭으로). 지금 화면의 카드사는 ●로 켠다.
function renderCardSites(url) {
  const now = cardSiteFor(url);
  $("#cardSites").innerHTML =
    CARD_SITES.map((s) => `<button type="button" data-site="${escapeHtml(s.id)}" aria-pressed="${s === now}" class="${s === now ? "on" : ""}" title="${escapeHtml(s.name)} 이용내역 화면 열기">${escapeHtml(s.name)}</button>`).join("") +
    PLANNED_CARDS.map((n) => `<button type="button" class="planned" disabled title="아직 지원하지 않습니다">${escapeHtml(n)}<small>준비중</small></button>`).join("");
  const loose = !now && cardSiteLoose(url);
  const el = $("#cardNow");
  el.className = `small cardNow ${now ? "ok" : loose ? "warn" : "muted"}`;
  el.textContent = now ? `지금 화면: ${now.name} 이용내역 ✓ — 조회한 뒤 목록 불러오기를 누르세요.`
    : loose ? `지금 화면: ${loose.name} — 이용내역(카드이용/취소/매출전표내역) 화면이 아닙니다. 위 ${loose.name} 버튼을 누르세요.`
    : "카드사 버튼을 눌러 이용내역 화면을 연 뒤 로그인·조회하세요.";
}
async function refreshCardSites() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  renderCardSites(tab?.url || "");
}
$("#cardSites").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-site]");
  const site = b && CARD_SITES.find((s) => s.id === b.dataset.site);
  if (!site) return;
  // 이미 열려 있는 그 카드사 이용내역 탭이 있으면 그 탭으로, 없으면 새 탭
  const tabs = await chrome.tabs.query({ currentWindow: true }).catch(() => []);
  const open = tabs.find((t) => site.match(t.url));
  try {
    if (open) await chrome.tabs.update(open.id, { active: true });
    else await chrome.tabs.create({ url: site.listUrl });
  } catch (err) {
    setCsMsg(`${site.name} 화면을 열지 못했습니다: ${err.message}`, "status err");
  }
});

function setCsMsg(text, cls = "") {
  const m = $("#slipMsg");
  m.textContent = text;
  m.className = `small ${cls || "muted"}`;
}

function renderSlips() {
  const fmtDate = (d, t) => d ? `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6, 8)}${t ? ` ${t.slice(0, 2)}:${t.slice(2, 4)}` : ""}` : "";
  $("#slipList").innerHTML = cs.rows.map((r) => {
    const k = csKey(r);
    const st = cs.status[k];
    const [stText, stCls] = st ? CS_STATUS[st.kind] : ["", ""];
    // 후불 하이패스는 매출전표가 없어 "하이패스" 표시와 구간(출발→도착)을 보여 주고, 목록 내용으로 이용내역 그림을 만든다
    const route = isHipass(r) ? [r.fromPlace, r.toPlace].filter(Boolean).join(" → ") : "";
    const name = route || r.merchant || "(가맹점 없음)";
    return `<li class="${cs.picked.has(k) ? "picked" : ""}${csCan(r) ? "" : " disabled"}">` +
      `<input type="checkbox" class="pick" data-k="${escapeHtml(k)}"${cs.picked.has(k) ? " checked" : ""}${csCan(r) && !cs.busy ? "" : " disabled"}>` +
      `<div class="sMain"><div class="sName" title="${escapeHtml(name)}">${isHipass(r) ? `<span class="sTag" title="카드사 매출전표가 없어 이용내역으로 그림을 만듭니다">하이패스</span>` : ""}${escapeHtml(name)}</div>` +
      `<small>${escapeHtml(fmtDate(r.date, r.time))}${r.state ? ` · ${escapeHtml(r.state)}` : ""}${csCan(r) ? "" : " · 매출전표 없음"}</small>` +
      (st ? ` <span class="sState ${stCls}" title="${escapeHtml(st.msg || "")}">${escapeHtml(stText)}${st.kind === "err" && st.msg ? `: ${escapeHtml(st.msg)}` : ""}</span>` : "") +
      `</div><div class="sAmt">${fmt.format(r.amount)}원</div></li>`;
  }).join("");
  const n = cs.picked.size;
  const selectable = cs.rows.filter(csCan).length;
  $("#slipActions").hidden = !cs.rows.length;
  $("#btnSlipDownload").textContent = `PNG 다운로드 (${n})`;
  $("#btnSlipToReceipt").textContent = `카드영수증 탭으로 보내기 (${n})`;
  $("#btnSlipDownload").disabled = $("#btnSlipToReceipt").disabled = !n || cs.busy;
  $("#btnSlipList").disabled = cs.busy;
  $("#slipAll").disabled = cs.busy || !selectable;
  $("#slipAll").checked = !!selectable && n === selectable;
}

$("#slipList").addEventListener("change", (e) => {
  const k = e.target.dataset?.k;
  if (!k) return;
  if (e.target.checked) cs.picked.add(k); else cs.picked.delete(k);
  renderSlips();
});
$("#slipAll").addEventListener("change", (e) => {
  cs.picked = new Set(e.target.checked ? cs.rows.filter(csCan).map(csKey) : []);
  renderSlips();
});

$("#btnSlipList").onclick = async () => {
  if (cs.busy) return;
  cs.busy = true; // 연타 방지 — 탭 확인 전에 먼저 잠근다
  try {
    const { tab, site } = await cardSiteTab();
    renderSlips();
    setCsMsg(`${site.name} 목록을 불러오는 중…`);
    setCsProgress(0, 0, "목록 불러오는 중");
    // 카드사 화면의 "더보기"를 3번(30건)씩 눌러 가며 진행 상황을 보여 준다
    let result, total = 0;
    for (let guard = 0; guard < 200; guard++) {
      [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: site.list, args: [3] });
      if (!result?.ok || !result.more) break;
      total = result.total || total;
      setCsMsg(`${site.name} 목록을 불러오는 중… ${result.loaded}${result.total ? ` / ${result.total}` : ""}건`);
      setCsProgress(result.loaded, result.total, result.total ? "" : "목록 불러오는 중");
    }
    if (!result?.ok) throw new Error(result?.error || "목록을 읽지 못했습니다.");
    if (!result.rows) throw new Error("목록을 끝까지 펼치지 못했습니다. 카드사 화면을 새로고침해 다시 조회한 뒤 눌러주세요.");
    Object.assign(cs, { site, tabId: tab.id, rows: result.rows, status: {}, cache: new Map(), sent: new Set() });
    cs.picked = new Set(result.rows.filter(csCan).map(csKey));
    const sum = result.rows.reduce((a, r) => a + r.amount, 0);
    if (total && result.rows.length < total) {
      setCsMsg(`카드사 화면의 전체 ${total}건 중 ${result.rows.length}건만 불러왔습니다. 카드사 화면을 새로고침해 다시 조회한 뒤 목록 불러오기를 다시 누르세요.`, "status warn");
    } else {
      setCsMsg(result.rows.length ? `${site.name} ${result.rows.length}건(합계 ${fmt.format(sum)}원)을 불러왔습니다. 내려받을 건을 고르세요.`
        : "조회된 이용내역이 없습니다. 카드사 화면에서 기간을 정해 조회한 뒤 다시 누르세요.");
    }
  } catch (err) {
    setCsMsg(err.message, "status err");
  } finally {
    cs.busy = false; setCsProgress(null); renderSlips();
  }
};

// 고른 건마다 매출전표를 읽어 PNG로 만들고 action(blob, 파일이름) 실행. 이미 만든 그림은 다시 받지 않는다.
async function eachPickedSlip(verb, action, skip = () => false) {
  if (cs.busy) return 0;
  const targets = cs.rows.filter((r) => cs.picked.has(csKey(r)) && !skip(csKey(r)));
  if (!targets.length) return 0;
  cs.busy = true;
  let done = 0, failed = 0, timeouts = 0, stopped = "", tabGone = false;
  try {
    for (const [i, r] of targets.entries()) {
      const k = csKey(r);
      // 카드사 탭이 끊긴 뒤에는 매출전표 건만 건너뛰고, 목록 값으로 만드는 하이패스 건은 계속 만든다
      if (tabGone && !isHipass(r)) { cs.status[k] = { kind: "err", msg: "카드사 탭을 확인하세요" }; failed++; continue; }
      cs.status[k] = { kind: "work" };
      setCsMsg(`${verb} 중… ${i + 1}/${targets.length}`);
      setCsProgress(i, targets.length, "");
      renderSlips();
      try {
        let got = cs.cache.get(k);
        if (!got) {
          let slip;
          if (isHipass(r)) slip = hipassSlip(cs.site.name, r); // 매출전표가 없어 목록 내용으로 그림
          else {
            const res = await runInCard(cs.site.fetch, [r]);
            if (!res?.ok) { const e = new Error(res?.error || "매출전표를 읽지 못했습니다."); e.timeout = !!res?.timeout; throw e; }
            slip = res.slip;
          }
          got = { blob: await renderSlipPng(slip), name: slipFileName(cs.site.name, slip) };
          cs.cache.set(k, got);
        }
        await action(got.blob, got.name, k);
        cs.status[k] = { kind: "ok" };
        done++;
        timeouts = 0;
      } catch (err) {
        cs.status[k] = { kind: "err", msg: err.message };
        failed++;
        // 탭이 없으면 남은 매출전표 건은 건너뛰고(하이패스 건은 계속), 연속 시간 초과(대개 카드사 로그인 만료)면 중단
        if (/탭이 닫혔거나/.test(err.message)) { stopped = "카드사 탭을 확인하세요"; tabGone = true; continue; }
        if (err.timeout && ++timeouts >= 2) { stopped = "카드사 로그인 시간이 끝났는지 확인하세요. 로그인연장만 했다면 같은 버튼을 다시 누르고, 다시 로그인·조회했다면 목록 불러오기부터 하세요"; break; }
      }
      setCsProgress(i + 1, targets.length, "");
    }
  } finally {
    // 숨김 iframe 정리 — 남으면 사용자가 직접 누른 “매출전표 보기”가 보이지 않는 곳에 열린다
    await runInCard(cs.site.cleanup).catch(() => {});
    cs.busy = false;
    setCsProgress(null);
    cs.lastSummary = {
      text: `${verb}: ${done}건 완료${failed ? `, ${failed}건 실패(목록의 오류 표시를 확인하세요)` : ""}.` +
        (stopped ? ` 중단됨 — ${stopped}.` : ""),
      cls: failed ? "status warn" : "status ok",
    };
    setCsMsg(cs.lastSummary.text, cs.lastSummary.cls);
    renderSlips();
  }
  return done;
}

async function saveDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({ url, filename: `카드매출전표/${name}`, conflictAction: "uniquify", saveAs: false });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60 * 1000); // 저장이 시작된 뒤 해제
  }
}

// 한 건이면 PNG 그대로, 여러 건이면 ZIP 하나로 저장한다.
// 크롬 설정 "다운로드 전에 각 파일의 저장 위치 확인"이 켜져 있으면 파일마다 저장 창이 뜨므로, 묶어서 한 번만 묻게 한다.
$("#btnSlipDownload").onclick = async () => {
  const files = [];
  const n = await eachPickedSlip("PNG 만들기", async (blob, name) => { files.push({ blob, name }); });
  if (!n) return;
  const { text, cls } = cs.lastSummary;
  cs.busy = true; renderSlips();
  try {
    if (files.length === 1) {
      await saveDownload(files[0].blob, files[0].name);
      setCsMsg(`${text} PNG 저장을 시작했습니다(다운로드 폴더의 카드매출전표 폴더 — 저장 창에서 취소했다면 저장되지 않습니다).`, cls);
    } else {
      const days = files.map((f) => f.name.split("_")[1]).filter((d) => /^\d{8}$/.test(d)).sort();
      const range = days.length ? `_${days[0]}${days.at(-1) !== days[0] ? `-${days.at(-1)}` : ""}` : "";
      const allHipass = cs.rows.filter((r) => cs.picked.has(csKey(r))).every(isHipass);
      const zipName = `${cs.site.name}_${allHipass ? "하이패스이용내역" : "매출전표"}${range}_${files.length}건.zip`;
      setCsProgress(0, 0, "ZIP으로 묶는 중");
      await saveDownload(await makeZip(files), zipName);
      setCsMsg(`${text} ZIP 파일 하나(${zipName})로 저장을 시작했습니다(다운로드 폴더의 카드매출전표 폴더 — 저장 창에서 취소했다면 저장되지 않습니다). 압축을 풀면 건별 PNG가 나옵니다.`, cls);
    }
  } catch (err) {
    setCsMsg(`저장하지 못했습니다: ${err.message}`, "status err");
  } finally {
    cs.busy = false; setCsProgress(null); renderSlips();
  }
};

$("#btnSlipToReceipt").onclick = async () => {
  const files = [];
  // 이미 보낸 건은 다시 보내지 않는다(카드영수증 목록에 중복으로 들어가지 않도록)
  const already = cs.rows.filter((r) => cs.picked.has(csKey(r)) && cs.sent.has(csKey(r))).length;
  const n = await eachPickedSlip("카드영수증 탭으로 보내기", async (blob, name, k) => {
    files.push(new File([blob], name, { type: "image/png" }));
    cs.sent.add(k);
  }, (k) => cs.sent.has(k));
  if (n) { addFiles(files); showFeature("receipt"); }
  else if (already) setCsMsg("고른 건은 이미 카드영수증 탭으로 보냈습니다.", "status warn");
};

// ---------- 렌더링 ----------
const fmt = new Intl.NumberFormat("ko-KR");
const STATUS_TEXT = { pending: "분석 대기", analyzing: "분석 중…", done: "분석 완료", empty: "영수증이 아닌 것 같습니다", error: "오류" };

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
function options(list, selected) {
  return list.map((o) => `<option value="${escapeHtml(o.value)}"${o.value === selected ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("");
}

function render() {
  $("#bulkProject").innerHTML = projectOptions($("#bulkProject").value);
  const list = $("#list");
  list.innerHTML = "";
  for (const it of items) {
    const li = $("#tplItem").content.firstElementChild.cloneNode(true);
    const img = li.querySelector(".thumb");
    if (it.previewUrl) { img.src = it.previewUrl; img.onclick = () => window.open(it.previewUrl); }
    else { img.alt = "PDF"; }
    li.querySelector(".fname").textContent = it.name;
    const st = li.querySelector(".status");
    st.textContent = (it.status === "error" ? `오류: ${it.error}` : STATUS_TEXT[it.status]) + (it.filled ? " · 그룹웨어 입력함" : "");
    st.className = "status " + ({ error: "err", done: "ok", empty: "warn" }[it.status] || "");
    li.querySelector(".remove").onclick = () => { items = items.filter((x) => x !== it); render(); };

    // 프로젝트 (사용자 선택, 파일명 자동매칭)
    const ps = li.querySelector('[data-f="project_id"]');
    ps.innerHTML = projectOptions(it.project_id);
    ps.onchange = () => { it.project_id = ps.value; it.projectAuto = ""; render(); };
    const pc = it.data?.project_confidence;
    const auto = li.querySelector(".auto");
    auto.textContent =
      it.projectAuto === "exact" ? "(파일 이름으로 자동 선택)"
      : it.projectAuto === "similar" ? "(파일 이름과 비슷한 프로젝트 — 확인 필요)"
      : it.projectAuto === "claude" ? `(Claude 추천 ${Math.round((pc || 0) * 100)}% — 확인 필요)`
      : "";
    auto.title = it.projectAuto === "claude"
      ? `${it.data?.project_reason || ""}${it.data?.location ? ` [장소: ${it.data.location}]` : ""}`
      : "";
    // 일괄 지정용 체크박스
    const pick = li.querySelector(".pick");
    pick.checked = !!it.picked;
    pick.onchange = () => { it.picked = pick.checked; li.classList.toggle("picked", it.picked); updatePickCount(); };
    li.classList.toggle("picked", !!it.picked);
    if (!it.project_id) li.classList.add("noproj");
    markUnset(ps, !it.project_id);

    // 분석 결과 (확인·수정용)
    const fields = li.querySelector(".fields");
    const d = it.data;
    if (it.status !== "done" || !d) {
      fields.hidden = true;
    } else {
      const majorSel = li.querySelector('[data-f="majorId"]');
      const minorSel = li.querySelector('[data-f="minorId"]');
      const fillMinor = () => {
        const m = majors().find((x) => x.id === d.majorId);
        minorSel.innerHTML = options([{ value: "", label: "(소분류 선택)" }, ...(m?.items || []).map((s) => ({ value: s.id, label: s.name }))], d.minorId);
        minorSel.disabled = !m?.items?.length;
        markUnset(majorSel, !d.majorId);
        // 소분류가 없는 대분류(목록 미로딩 모드)는 미선택으로 보지 않음
        markUnset(minorSel, !minorSel.disabled && !d.minorId);
      };
      majorSel.innerHTML = options([{ value: "", label: "(대분류 선택)" }, ...majors().map((m) => ({ value: m.id, label: m.name }))], d.majorId);
      fillMinor();
      // 사용자가 유형을 직접 바꾸면 Claude 확률 대신 "직접 선택"으로 표시
      const manualCategory = () => { d.category_confidence = null; setProbs(li, d); updateSummary(); };
      majorSel.onchange = () => {
        d.majorId = majorSel.value;
        d.major = majorSel.selectedOptions[0]?.text || "";
        const m = majors().find((x) => x.id === d.majorId);
        if (!m?.items?.some((s) => s.id === d.minorId)) { d.minorId = ""; d.minor = ""; }
        fillMinor();
        manualCategory();
      };
      minorSel.onchange = () => {
        d.minorId = minorSel.value;
        d.minor = minorSel.selectedOptions[0]?.text || "";
        fillMinor();
        manualCategory();
      };
      setProbs(li, d);
      for (const input of fields.querySelectorAll("input[data-f]")) {
        const f = input.dataset.f;
        input.value = d[f] ?? "";
        input.onchange = () => { d[f] = f === "amount" ? Number(input.value) : input.value; updateSummary(); };
      }
      const modelName = modelInfo(it.model).label.split(" — ")[0].replace("Claude ", "");
      li.querySelector(".reason").textContent =
        `${d.reason}` + (it.model ? ` · ${modelName} · $${(it.cost || 0).toFixed(4)}` : "");
      if ((d.confidence ?? 1) < 0.7) li.classList.add("low");
    }
    list.appendChild(li);
  }
  const todo = items.filter((i) => i.status === "pending" || i.status === "error").length;
  $("#btnAnalyze").textContent = `분석 (${todo})`;
  $("#btnAnalyze").disabled = todo === 0 || items.some((i) => i.status === "analyzing");
  const hasRows = readyItems().length > 0;
  $("#btnFill").disabled = !hasRows;
  $("#btnExport").disabled = !hasRows;
  updatePickCount();
  updateSummary();
}

function updatePickCount() {
  const n = items.filter((it) => it.picked).length;
  $("#btnBulkPicked").textContent = `체크한 영수증에 적용 (${n})`;
  $("#pickAll").checked = items.length > 0 && n === items.length;
}

// 선택 안 된 드롭다운: 빨간 테두리 + 라벨 옆 "미선택"
function markUnset(sel, unset) {
  sel.classList.toggle("unset", !!unset);
  const tag = sel.parentElement.querySelector(".unsetTag");
  if (tag) tag.hidden = !unset;
}

// 확률 배지: 지출일·금액 = 글자 인식 확률, 대분류·소분류 = 유형 분류 확률 (70% 미만 주황, 50% 미만 빨강)
function setProbs(li, d) {
  for (const el of li.querySelectorAll(".prob")) {
    const v = el.dataset.p === "read" ? d.read_confidence : d.category_confidence;
    el.className = "prob";
    if (v === null && el.dataset.p === "category") { el.textContent = "직접 선택"; continue; }
    if (typeof v !== "number") { el.textContent = ""; continue; }
    const pct = Math.round(v * 100);
    el.textContent = `${pct}%`;
    el.title = el.dataset.p === "read" ? "영수증 글자를 정확히 읽었을 확률" : "지출 유형 분류가 맞을 확률";
    if (pct < 50) el.classList.add("low");
    else if (pct < 70) el.classList.add("mid");
  }
}

function updateSummary() {
  const ready = readyItems();
  const noProj = items.filter((i) => !i.project_id).length;
  const noType = ready.filter((it) => !it.data.majorId || (settings.categories.length && !it.data.minorId)).length;
  const apiCost = items.reduce((s, it) => s + (it.cost || 0), 0);
  $("#summary").textContent = items.length
    ? `영수증 ${items.length}장 · 분석 완료 ${ready.length}건 · 합계 ${fmt.format(ready.reduce((s, it) => s + (Number(it.data.amount) || 0), 0))}원` +
      (noProj ? ` · 프로젝트 미선택 ${noProj}건` : "") +
      (noType ? ` · 유형 미선택 ${noType}건` : "") +
      (apiCost ? ` · 분석 비용 $${apiCost.toFixed(3)}` : "")
    : "";
}

// ---------- 시작 ----------
$("#appVersion").textContent = `v${chrome.runtime.getManifest().version}`;
renderTabs();
// 사용 매뉴얼(확장 프로그램에 포함된 manual/index.html)을 새 탭으로
$("#btnManual").onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL("manual/index.html") });
// 그룹웨어에서 다른 요청 화면으로 옮기거나 다른 탭으로 바꾸면 맞는 기능 탭으로 전환(이 창의 활성 탭만)
const followTab = (tab) => {
  if (!tab?.active || !tab.url) return;
  chrome.windows.getCurrent().then((w) => {
    if (tab.windowId !== w.id) return;
    const f = featureForUrl(tab.url);
    if (f) showFeature(f.id);
  }).catch(() => {});
};
chrome.tabs.onUpdated.addListener((_, info, tab) => { if (info.url) followTab(tab); if (tab?.active && (info.url || info.status === "complete")) refreshCardSites(); });
chrome.tabs.onActivated.addListener(({ tabId }) => { chrome.tabs.get(tabId).then(followTab).catch(() => {}); refreshCardSites(); });
refreshCardSites();
// 드롭 영역 밖에 파일을 놓아도 브라우저가 파일을 열지 않도록
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  if (activeFeature === "budget" && e.dataTransfer?.files?.length) loadBudgetFile(e.dataTransfer.files[0]);
});
renderSettings();
if (!settings.apiKey) setSettingsOpen(true);
render();
// 목록이 없거나 오래됐으면 조용히 불러오기 — 지금 열려 있는 UTHub 탭에서, 없으면 UTHub 탭이 열리거나 로그인되는 순간
autoLoadMeta();
// 로그인 직후처럼 탭 이벤트가 15초 제한에 걸리거나(또는 화면 전환 없는 로그인) 놓친 경우를 위해, 목록이 비어 있는 동안만 30초마다 재시도
setInterval(() => { if (!settings.categories.length || !settings.projects.length) autoLoadMeta(); }, 30 * 1000);
chrome.tabs.onUpdated.addListener((_, info, tab) => {
  if (info.status === "complete" && /^https?:\/\/uthub\.utinfo\.co\.kr\//.test(tab.url || "")) autoLoadMeta();
});
chrome.tabs.onActivated.addListener(() => autoLoadMeta());
// ---------- 업데이트 알림 + "지금 업데이트" ----------
// GitHub Releases에 더 새 버전이 있으면 상단 배너와 업데이트 버튼을 보여준다 (실패하면 조용히 무시).
const isNewer = (a, b) => {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
};

// 설치 폴더(디스크)에 있는 버전 — PC 업데이트 스크립트가 파일을 바꾸면 실행 중인 버전보다 높아진다
async function diskVersion() {
  try {
    const res = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    return (await res.json()).version;
  } catch { return ""; }
}

// 압축을 푼 폴더(게시판 zip)를 크롬에 직접 불러온 경우: 그 폴더에만 있는 portable.json 으로 알아내 경고.
// 이 상태로는 자동 업데이트가 반영되지 않으므로 설치 프로그램으로 설치 후 설치 폴더를 다시 불러오게 안내한다.
async function checkPortable() {
  try {
    const res = await fetch(chrome.runtime.getURL("portable.json"), { cache: "no-store" });
    if (!res.ok) return;
  } catch { return; } // 파일 없음 = 설치 폴더에서 실행 중(정상)
  const isMac = /Mac/i.test(navigator.userAgentData?.platform || navigator.platform || "");
  const banner = $("#portableBanner");
  banner.innerHTML =
    "<strong>⚠ 압축을 푼 폴더에서 실행 중입니다 — 이대로는 자동 업데이트가 되지 않습니다.</strong>" +
    `<ol><li>${isMac ? "압축 푼 폴더의 <code>install-mac.sh</code>를 터미널에서 <code>bash</code>로 실행" : "설치 프로그램(exe)을 실행하거나, 압축 푼 폴더의 <code>install.cmd</code>를 더블클릭"}해 설치합니다.</li>` +
    "<li><code>chrome://extensions</code>에서 지금 이 도우미를 <b>삭제</b>합니다.</li>" +
    `<li><b>압축해제된 확장 프로그램을 로드합니다</b>로 설치 폴더 <code>${isMac ? "~/Library/Application Support/UTGwReceipt/gw-receipt-helper" : "C:\\UTGwReceipt\\gw-receipt-helper"}</code>를 불러옵니다(설치 창이 알려준 경로).</li></ol>` +
    "<small>API 키·결재선은 다시 입력해야 합니다. 자세한 방법: 📖 매뉴얼 2장</small>";
  banner.hidden = false;
}

async function checkUpdate() {
  try {
    const res = await fetch(RELEASES_API, { headers: { Accept: "application/vnd.github+json" } });
    if (!res.ok) return;
    const rel = await res.json();
    const latest = String(rel.tag_name || "").replace(/^v/, "");
    const current = chrome.runtime.getManifest().version;
    if (!latest || !isNewer(latest, current)) return;
    showUpdateBanner(latest, current, rel.body);
  } catch { /* 오프라인 등 */ }
}

// Release 설명(CHANGELOG.md의 해당 버전 절, 마크다운)을 목록 항목 배열로 — 목록·굵게·코드만 처리.
// 들여쓴 하위 목록("  - ")은 바로 앞 항목의 하위로 묶는다: [{ html, subs: [html…] }]
function notesItems(md) {
  const inline = (s) => escapeHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
  const items = [];
  for (const raw of String(md || "").split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || /^\*\*Full Changelog\*\*/i.test(l) || /^#/.test(l)) continue;
    const html = inline(/^[-*] /.test(l) ? l.slice(2) : l);
    if (/^\s+[-*] /.test(raw) && items.length) items[items.length - 1].subs.push(html);
    else items.push({ html, subs: [] });
  }
  return items;
}
const itemsHtml = (items) => `<ul>${items.map((i) => `<li>${i.html}${i.subs.length ? `<ul>${i.subs.map((s) => `<li>${s}</li>`).join("")}</ul>` : ""}</li>`).join("")}</ul>`;
const notesHtml = (md) => { const items = notesItems(md); return items.length ? itemsHtml(items) : ""; };

const BANNER_NOTES = 3; // 배너에 바로 보여 줄 변경 내용 상위 항목 수(나머지·하위 설명은 '전체 보기' 팝업)

function showUpdateBanner(latest, current, notesBody) {
  const banner = $("#updateBanner");
  const items = notesItems(notesBody);
  const hasSubs = items.slice(0, BANNER_NOTES).some((i) => i.subs.length);
  const more = items.length - BANNER_NOTES; // 상위 항목 기준
  banner.innerHTML =
    `<div class="row"><span>새 버전 <strong>v${escapeHtml(latest)}</strong>이 있습니다 (현재 v${escapeHtml(current)})</span>` +
    `<button id="btnUpdateNow">지금 업데이트</button></div>` +
    // 배너에는 상위 항목만(하위 목록은 전체 보기 팝업에서)
    (items.length ? `<ul class="bannerNotes">${items.slice(0, BANNER_NOTES).map((i) => `<li>${i.html}</li>`).join("")}</ul>` : "") +
    // 숨겨진 항목이나 하위 설명이 있을 때만 전체 보기 링크
    `<small id="updateMsg">${more > 0 ? `<a href="#" id="btnNotes">변경 내용 전체 보기 (${more}개 더)</a>` : hasSubs ? `<a href="#" id="btnNotes">변경 내용 자세히 보기</a>` : ""}</small>`;
  banner.hidden = false;
  $("#btnUpdateNow").onclick = () => runUpdate(latest);
  const link = $("#btnNotes");
  if (link) link.onclick = (e) => {
    e.preventDefault();
    showNotesPopup(`v${latest} 변경 내용`, notesHtml(notesBody), latest);
  };
}

// 변경 내용 팝업(사이드패널 안, 외부 링크 없음) — 바깥·닫기·Esc로 닫힘
function showNotesPopup(title, bodyHtml, latest) {
  $("#notesPopup")?.remove();
  const wrap = document.createElement("div");
  wrap.id = "notesPopup";
  wrap.className = "modalWrap";
  wrap.innerHTML =
    `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="notesTitle">` +
    `<h2 id="notesTitle">${escapeHtml(title)}</h2><div class="modalBody">${bodyHtml}</div>` +
    `<div class="row modalBtns"><button id="notesUpdate">지금 업데이트</button><button id="notesClose" class="ghost">닫기</button></div></div>`;
  document.body.appendChild(wrap);
  const close = () => { wrap.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  $("#notesClose").onclick = close;
  $("#notesUpdate").onclick = () => { close(); runUpdate(latest); };
  $("#notesClose").focus();
}

// 1) 이미 새 파일이 설치돼 있으면 바로 다시 로드
// 2) 아니면 PC 업데이트 스크립트를 utgwr-update:// 로 실행 → 새 파일이 생기면 다시 로드
async function runUpdate(latest) {
  const msg = $("#updateMsg");
  const btn = $("#btnUpdateNow");
  if (!isNewer(latest, await diskVersion()) ) {
    msg.textContent = "새 버전을 적용합니다…";
    setTimeout(() => chrome.runtime.reload(), 500);
    return;
  }
  btn.disabled = true;
  const isMac = /Mac/i.test(navigator.userAgentData?.platform || navigator.platform || "");
  msg.textContent = `업데이트를 받는 중입니다… (크롬이 '${isMac ? "UTGwReceipt Updater" : "PowerShell"} 열기'를 물으면 허용하세요)`;
  let tab;
  try { tab = await chrome.tabs.create({ url: "utgwr-update://run", active: true }); } catch { /* 무시 */ }
  const started = Date.now();
  // 크롬 확인 창에서 취소했을 수도 있으니 15초 뒤에는 버튼을 다시 누를 수 있게 하고,
  // 아무 창도 뜨지 않은 경우(설치 프로그램 없이 폴더를 직접 불러온 PC — 업데이트 프로그램이 등록돼 있지 않음)를 안내
  setTimeout(async () => {
    btn.disabled = false;
    if (isNewer(latest, await diskVersion())) {
      // 정상 설치 PC도 업데이트는 창 없이 진행되므로, 판단은 '크롬의 열기 확인 창'과 '로드 위치'로 안내한다
      msg.innerHTML = `크롬이 '${isMac ? "UTGwReceipt Updater" : "PowerShell"} 열기'를 묻지 않았다면 설치 프로그램으로 설치되지 않았을 수 있습니다. ` +
        "<code>chrome://extensions</code> → 세부정보의 <b>로드 위치</b>가 <code>UTGwReceipt</code> 폴더면 정상이니 잠시 기다리세요(1시간 안에 자동 업데이트). " +
        `다른 폴더면 ${isMac ? "설치 파일의 <code>install-mac.sh</code>" : "설치 프로그램(exe)"}로 설치한 뒤 설치 창이 알려준 폴더로 다시 불러오세요(📖 매뉴얼 6장). 계속 기다리는 중…`;
    }
  }, 15000);
  const timer = setInterval(async () => {
    const v = await diskVersion();
    if (v && !isNewer(latest, v)) {
      clearInterval(timer);
      msg.textContent = `v${v} 설치 완료 — 다시 불러옵니다…`;
      if (tab?.id) chrome.tabs.remove(tab.id).catch(() => {});
      setTimeout(() => chrome.runtime.reload(), 800);
    } else if (Date.now() - started > 120000) {
      clearInterval(timer);
      btn.disabled = false;
      if (tab?.id) chrome.tabs.remove(tab.id).catch(() => {});
      msg.innerHTML = "업데이트를 확인하지 못했습니다. 잠시 후 다시 누르거나, 1시간 안에 자동으로 업데이트됩니다. " +
        `(계속되면 <code>${isMac ? "~/Library/Application Support/UTGwReceipt/update.log" : "C:\\UTGwReceipt\\update.log"}</code> 확인)`;
    }
  }, 3000);
}

// 함수·상수 정의가 모두 끝난 뒤 새 버전 확인 (isNewer 등 const 참조 순서 보장)
checkUpdate();
checkPortable();
