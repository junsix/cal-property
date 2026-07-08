'use strict';
/**
 * 재개발·재건축 분담금 계산기 — 백엔드 (옵션 B)
 *
 * 역할:
 *   - public/ 정적 파일(계산기 프런트엔드) 서빙
 *   - 국토교통부 아파트 매매 실거래가 OpenAPI 프록시 (/api/apt-trade)
 *     → 브라우저 CORS·키노출 문제를 서버가 대신 처리
 *
 * 검증된 사실(2026-07 기준):
 *   - 실거래가는 공공 OpenAPI로 자동 수집 가능 (시세 데이터)
 *   - 비례율·종전자산 감정가·조합원분양가·총사업비는 공개 API가 없어 수동 입력
 *
 * 의존성 없음 (Node.js 18+ 내장 fetch / AbortController / URL 사용).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- 서비스키 ----------
function resolveKey() {
  if (process.env.DATA_GO_KR_KEY) return process.env.DATA_GO_KR_KEY.trim();
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
    if (cfg.serviceKey) return String(cfg.serviceKey).trim();
  } catch (e) { /* config.json 없음 → 무시 */ }
  return '';
}
const SERVICE_KEY = resolveKey();

// data.go.kr은 Encoding(이미 %인코딩) / Decoding(원본) 두 종류 키를 준다.
// URLSearchParams가 한 번 인코딩하므로, 이미 인코딩된 키는 먼저 디코딩해 이중인코딩을 막는다.
function normalizeKey(k) {
  if (/%[0-9A-Fa-f]{2}/.test(k)) { try { return decodeURIComponent(k); } catch (e) { return k; } }
  return k;
}

const APT_TRADE_ENDPOINT = process.env.APT_TRADE_ENDPOINT
  || 'https://apis.data.go.kr/1613000/RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev';

// ---------- XML 파싱 (경량) ----------
function tag(xml, name) {
  const m = new RegExp('<' + name + '>([\\s\\S]*?)<\\/' + name + '>').exec(xml);
  return m ? m[1].trim() : '';
}
function parseItems(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml))) {
    const obj = {};
    const inner = m[1];
    const tre = /<([A-Za-z0-9_가-힣]+)>([\s\S]*?)<\/\1>/g;
    let t;
    while ((t = tre.exec(inner))) {
      obj[t[1]] = t[2].replace(/<!\[CDATA\[|\]\]>/g, '').trim();
    }
    items.push(obj);
  }
  return items;
}
function pick(o, keys) {
  for (const k of keys) { if (o[k] != null && o[k] !== '') return o[k]; }
  return '';
}

async function fetchAptTrade(lawdCd, dealYmd) {
  if (!SERVICE_KEY) { const e = new Error('NO_KEY'); e.code = 'NO_KEY'; throw e; }
  const params = new URLSearchParams({
    serviceKey: normalizeKey(SERVICE_KEY),
    LAWD_CD: lawdCd,
    DEAL_YMD: dealYmd,
    numOfRows: '900',
    pageNo: '1'
  });
  const url = APT_TRADE_ENDPOINT + '?' + params.toString();

  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 12000);
  let text, status;
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/xml' } });
    status = res.status;
    text = await res.text();
  } finally { clearTimeout(to); }

  // 게이트웨이 단계의 비-XML 에러 (예: 잘못된 키 → 평문 "Unauthorized")
  if (!/<\w/.test(text)) {
    const snippet = (text || '').trim().slice(0, 150) || ('HTTP ' + status);
    const e = new Error('API 인증/요청 오류: "' + snippet + '" — data.go.kr 서비스키·승인상태·트래픽 한도(일 1만 건)를 확인하세요.');
    e.code = 'AUTH'; throw e;
  }

  // OpenAPI 표준 에러 봉투 (XML 안의 오류 코드)
  const resultCode = tag(text, 'resultCode') || tag(text, 'returnReasonCode');
  const resultMsg = tag(text, 'resultMsg') || tag(text, 'returnAuthMsg') || tag(text, 'errMsg');
  if (resultCode && !/^0+$/.test(resultCode) && resultCode !== '00' && resultCode !== '000') {
    const isAuth = /KEY|인증|등록|LIMIT|access|deny|unauth/i.test((resultMsg || '') + ' ' + resultCode);
    const e = new Error(resultMsg || ('API 오류 코드 ' + resultCode));
    e.code = isAuth ? 'AUTH' : 'API_ERR'; e.detail = { resultCode, resultMsg };
    throw e;
  }
  // 정상 응답이지만 해당 월 거래가 없는 경우
  if (!/<item>/.test(text)) {
    return { count: 0, items: [], stats: null };
  }

  const items = parseItems(text).map((o) => {
    const amt = Number(pick(o, ['dealAmount', '거래금액']).replace(/[,\s]/g, '')) || 0; // 만원
    const y = pick(o, ['dealYear', '년']);
    const mo = pick(o, ['dealMonth', '월']);
    const d = pick(o, ['dealDay', '일']);
    return {
      apt: pick(o, ['aptNm', '아파트']),
      dong: pick(o, ['umdNm', '법정동']),
      area: Number(pick(o, ['excluUseAr', '전용면적'])) || 0,
      amountManwon: amt,
      floor: pick(o, ['floor', '층']),
      buildYear: pick(o, ['buildYear', '건축년도']),
      date: (y && mo && d) ? (y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0')) : ''
    };
  }).filter((x) => x.amountManwon > 0);

  const amounts = items.map((x) => x.amountManwon).sort((a, b) => a - b);
  const n = amounts.length;
  const stats = n ? {
    count: n,
    min: amounts[0],
    max: amounts[n - 1],
    avg: Math.round(amounts.reduce((s, v) => s + v, 0) / n),
    median: n % 2 ? amounts[(n - 1) / 2] : Math.round((amounts[n / 2 - 1] + amounts[n / 2]) / 2)
  } : null;

  return { count: items.length, items, stats };
}

// ---------- 정적 서빙 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.woff2': 'font/woff2'
};
function serveStatic(req, res) {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/' || p === '') p = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(p));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}
function sendJson(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(b);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (u.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, hasKey: !!SERVICE_KEY, endpoints: ['/api/apt-trade'] });
  }

  if (u.pathname === '/api/apt-trade') {
    const lawdCd = (u.searchParams.get('lawdCd') || '').trim();
    const dealYmd = (u.searchParams.get('dealYmd') || '').trim();
    if (!/^\d{5}$/.test(lawdCd)) return sendJson(res, 400, { error: 'lawdCd(법정동코드 5자리)가 필요합니다.' });
    if (!/^\d{6}$/.test(dealYmd)) return sendJson(res, 400, { error: 'dealYmd(YYYYMM 6자리)가 필요합니다.' });
    try {
      return sendJson(res, 200, await fetchAptTrade(lawdCd, dealYmd));
    } catch (e) {
      if (e.code === 'NO_KEY') return sendJson(res, 400, { error: '서비스키가 설정되지 않았습니다. README의 키 설정을 따르세요.', code: 'NO_KEY' });
      if (e.code === 'AUTH') return sendJson(res, 502, { error: e.message, code: 'AUTH' });
      if (e.code === 'API_ERR') return sendJson(res, 502, { error: e.message, code: 'API_ERR', detail: e.detail });
      if (e.name === 'AbortError') return sendJson(res, 504, { error: '실거래가 API 응답 시간 초과(12초).' });
      return sendJson(res, 502, { error: '실거래가 조회 실패: ' + e.message });
    }
  }

  if (u.pathname.startsWith('/api/')) return sendJson(res, 404, { error: '알 수 없는 API 경로' });
  return serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log('▶ 분담금 계산기 서버 실행: http://localhost:' + PORT);
  console.log('  서비스키: ' + (SERVICE_KEY ? '설정됨 ✓' : '미설정 ✗  (실거래가 조회 비활성 — README의 키 설정 참고)'));
});
