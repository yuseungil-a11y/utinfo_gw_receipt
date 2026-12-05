// 매뉴얼 상단 바와 탭 제목에 지금 설치된 버전을 넣는다(버전 표기가 낡지 않도록 manifest에서 읽음).
try {
  const v = chrome.runtime.getManifest().version;
  document.getElementById("appVer").textContent = `v${v}`;
  document.title += ` v${v}`;
} catch { /* 확장 프로그램 밖(파일로 직접 연 경우)에서는 버전 표시를 생략 */ }
