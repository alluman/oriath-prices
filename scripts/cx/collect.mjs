#!/usr/bin/env node
// PoE2 화폐 거래소 시세 수집 (GitHub Actions에서 매시간 실행)
//   출처: GGG 공식 공개 API  GET https://web.poecdn.com/api/currency-exchange/poe2/<시각>
//         (https://www.pathofexile.com/developer/docs/reference#currencyexchange — 한 시간 단위 거래 기록, 인증 없음)
//   지난번에 받은 다음 시각부터 지금까지 밀린 시간을 따라잡는다. 한 번에 최대 MAX_HOURS 시간.
//   저장: R2 (S3 호환) 또는 로컬 폴더 (--out <폴더>, 시험용)
//         또는 GitHub Pages (--pages <공개 주소> --out <폴더>): 지난 결과를 공개 주소에서 읽고, 새 결과를 폴더에 써서 Pages로 올린다
//     poe2/state.json            { next, lastHour, leagues }      다음에 받을 시각
//     poe2/pairs/<리그>.json      { league, ids, hours }           최근 24시간 시간별 거래 쌍 (품목을 누르면 보이는 거래 내역)
//     poe2/history/<리그>.json    { league, hourly, daily }       시간별 7일, 일별 90일
//         한 점 = [시각, 내부값(ex), 거래 개수, 엑잘티드 쌍 이 품목 개수, 엑잘티드 개수, 카오스 쌍 …, …, 디바인 쌍 …, …]
//     poe2/latest.json           { updated, window, bases, leagues }  화면에서 읽는 최신 시세
//   화면 시세는 기본 화폐(엑잘티드·카오스·디바인)와 직접 거래된 쌍만 쓴다(환산 없음). 계산 기준은 rates.mjs 머리말
//
//   환경 변수
//     CX_UA            User-Agent (GGG 요구 형식: "OAuth 앱이름/버전 (contact: 이메일)")  ← 필수
//     R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET   R2에 쓸 때
//   옵션
//     --out <폴더>      R2 대신 로컬 폴더에 쓴다
//     --pages <주소>    (--out 과 함께) 폴더에 없는 파일은 이 공개 주소에서 읽는다 (예: https://alluman.github.io/oriath-prices)
//     --src <폴더>      API 대신 <폴더>/<시각>.json 을 읽는다 (시험용)
//     --start <시각>    상태가 없을 때 시작 시각 (기본: 7일 전)
//     --max <시간>      한 번에 받을 최대 시간 수 (기본 72)
import fs from 'node:fs/promises';
import path from 'node:path';
import { groupPairs, mergePairs, ratesFromPairs, BASES } from './rates.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] == null ? true : all[i + 1]]] : a), []));
const API = 'https://web.poecdn.com/api/currency-exchange/poe2';
const HOUR = 3600, DAY = 86400;
const MAX_HOURS = Number(args.max ?? 72);
const KEEP_HOURLY = 7 * 24, KEEP_DAILY = 90, WINDOW = 24; // 화면 시세·거래량·거래 내역은 최근 24시간
const BK = Object.keys(BASES); // ['ex', 'chaos', 'div']
const sleep = ms => new Promise(r => setTimeout(r, ms));
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'league';

// ---------- 저장소 ----------
async function storage() {
  if (args.out) {
    const root = path.resolve(String(args.out));
    const pages = typeof args.pages === 'string' ? args.pages.replace(/\/$/, '') : null;
    const remote = async k => {
      if (!pages) return null;
      const r = await fetch(`${pages}/${k}?t=${Date.now()}`, { headers: { accept: 'application/json' } }).catch(() => null); // ?t= : 캐시 말고 지금 것
      if (!r || r.status === 404) return null;
      if (!r.ok) throw new Error(`지난 결과 읽기 ${k}: ${r.status}`); // 일시 오류면 덮어쓰지 않도록 멈춘다
      return r.json();
    };
    return {
      get: async k => { try { return JSON.parse(await fs.readFile(path.join(root, k), 'utf8')); } catch { return remote(k); } },
      put: async (k, v) => { await fs.mkdir(path.dirname(path.join(root, k)), { recursive: true }); await fs.writeFile(path.join(root, k), JSON.stringify(v)); },
    };
  }
  const { R2_ACCOUNT_ID: acc, R2_ACCESS_KEY_ID: id, R2_SECRET_ACCESS_KEY: secret, R2_BUCKET: bucket } = process.env;
  if (!acc || !id || !secret || !bucket) throw new Error('R2 환경 변수가 없습니다 (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET). 시험하려면 --out <폴더>');
  const { AwsClient } = await import('aws4fetch'); // R2에 쓸 때만 필요 (로컬 폴더 모드는 없어도 됨)
  const aws = new AwsClient({ accessKeyId: id, secretAccessKey: secret, service: 's3', region: 'auto' });
  const url = k => `https://${acc}.r2.cloudflarestorage.com/${bucket}/${k}`;
  return {
    get: async k => { const r = await aws.fetch(url(k)); if (r.status === 404) return null; if (!r.ok) throw new Error(`R2 읽기 ${k}: ${r.status}`); return r.json(); },
    put: async (k, v) => {
      const r = await aws.fetch(url(k), { method: 'PUT', body: JSON.stringify(v), headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' } });
      if (!r.ok) throw new Error(`R2 쓰기 ${k}: ${r.status}`);
    },
  };
}

// ---------- API ----------
async function fetchHour(t) {
  if (args.src) { try { return JSON.parse(await fs.readFile(path.join(String(args.src), `${t}.json`), 'utf8')); } catch { return { next_change_id: t, markets: [] }; } }
  const ua = process.env.CX_UA;
  if (!ua) throw new Error('CX_UA가 없습니다. GGG 요구 형식: "OAuth 앱이름/버전 (contact: 이메일)"');
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(`${API}/${t}`, { headers: { 'user-agent': ua, accept: 'application/json' } });
    if (r.status === 429) { const wait = Number(r.headers.get('retry-after') ?? 60); console.log(`  제한(429): ${wait}초 기다림`); await sleep(wait * 1000); continue; }
    if (r.status === 404) { console.log(`  ${t}: 404 (이 시각 기록 없음)`); return { next_change_id: t, markets: [], missing: true }; }
    if (!r.ok) throw new Error(`API ${t}: ${r.status}`);
    // 호출 제한 헤더: 남은 여유가 적으면 천천히
    const state = r.headers.get('x-rate-limit-ip-state') ?? '';
    const rule = r.headers.get('x-rate-limit-ip') ?? '';
    if (state && rule) {
      const used = Number(state.split(',')[0]?.split(':')[0] ?? 0), max = Number(rule.split(',')[0]?.split(':')[0] ?? 0);
      if (max && used >= max - 1) await sleep(Number(rule.split(',')[0]?.split(':')[1] ?? 10) * 1000);
    }
    return r.json();
  }
  throw new Error(`API ${t}: 계속 제한에 걸림`);
}

// ---------- 기록 ----------
const round = v => (v >= 100 ? Math.round(v * 10) / 10 : v >= 1 ? Math.round(v * 1000) / 1000 : Number(v.toPrecision(4)));
// 한 시간 결과 → 기록 한 점 [t, ex, vol, eI, eB, cI, cB, dI, dB]
function addHour(hist, t, items) {
  for (const [id, v] of Object.entries(items)) {
    const h = (hist.hourly[id] ??= []);
    if (h.length && h[h.length - 1][0] >= t) continue;
    const row = [t, v.ex != null ? round(v.ex) : null, v.vol];
    for (const k of BK) row.push(v.base[k]?.vol ?? 0, v.base[k]?.bvol ?? 0);
    h.push(row);
  }
}
function compact(hist, now) {
  // 7일 지난 시간별 기록은 하루로 합친다 (개수는 더하고, 내부값은 거래 개수 가중 평균)
  for (const [id, h] of Object.entries(hist.hourly)) {
    const old = h.filter(p => p[0] < now - KEEP_HOURLY * HOUR);
    if (old.length) {
      const daily = (hist.daily[id] ??= []);
      for (const p of old) {
        const d = Math.floor(p[0] / DAY) * DAY;
        let last = daily[daily.length - 1];
        if (!last || last[0] !== d) { last = [d, null, 0, 0, 0, 0, 0, 0, 0]; daily.push(last); }
        if (p[1] != null) { const w0 = Math.max(last[2], 1), w1 = Math.max(p[2], 1); last[1] = last[1] == null ? p[1] : round((last[1] * w0 + p[1] * w1) / (w0 + w1)); }
        for (let i = 2; i < 9; i++) last[i] += p[i] ?? 0;
      }
      hist.hourly[id] = h.filter(p => p[0] >= now - KEEP_HOURLY * HOUR);
    }
    if (hist.daily[id]) hist.daily[id] = hist.daily[id].filter(p => p[0] >= now - KEEP_DAILY * DAY);
    if (!hist.hourly[id].length && !(hist.daily[id]?.length)) { delete hist.hourly[id]; delete hist.daily[id]; }
  }
}
// 기간 (from, to] 안의 직접 거래 비율 (기본 화폐 개수 합 ÷ 이 품목 개수 합). 시간별 기록에 없으면 일별에서
function windowRate(hist, id, k, from, to) {
  const ki = 3 + BK.indexOf(k) * 2;
  const sum = rows => rows.filter(p => p[0] > from && p[0] <= to).reduce((a, p) => [a[0] + (p[ki] ?? 0), a[1] + (p[ki + 1] ?? 0)], [0, 0]);
  let [iv, bv] = sum(hist.hourly[id] ?? []);
  if (!iv) [iv, bv] = sum(hist.daily[id] ?? []);
  return iv > 0 && bv > 0 ? bv / iv : null;
}

// 화면용 요약: 최근 24시간 쌍을 합쳐 계산
function summary(hist, pairsDoc, now) {
  const lists = pairsDoc.hours.filter(([t]) => t > now - WINDOW * HOUR).map(([, list]) => list.map(([ai, bi, va, vb]) => ({ a: pairsDoc.ids[ai], b: pairsDoc.ids[bi], va, vb, hours: 1 })));
  const res = ratesFromPairs(mergePairs(lists));
  const items = [];
  for (const [id, r] of Object.entries(res)) {
    const base = {};
    for (const k of BK) {
      const b = r.base[k];
      if (!b) { base[k] = null; continue; }
      const prev = windowRate(hist, id, k, now - 2 * WINDOW * HOUR, now - WINDOW * HOUR);
      const wk = windowRate(hist, id, k, now - 8 * DAY, now - 7 * DAY);
      const ki = 3 + BK.indexOf(k) * 2, h = hist.hourly[id] ?? [];
      const spark = [];
      for (let j = WINDOW - 1; j >= 0; j--) { const p = h.find(q => q[0] === now - j * HOUR); spark.push(p && p[ki] > 0 && p[ki + 1] > 0 ? round(p[ki + 1] / p[ki]) : null); }
      base[k] = { v: round(b.v), vol: b.vol, bvol: b.bvol, odd: b.odd || undefined, ch24: prev ? round(((b.v - prev) / prev) * 100) : null, ch7: wk ? round(((b.v - wk) / wk) * 100) : null, spark };
    }
    items.push({ id, ex: r.ex != null ? round(r.ex) : null, vol: r.vol, base });
  }
  items.sort((a, b) => (b.ex ?? 0) * b.vol - (a.ex ?? 0) * a.vol);
  // 기본 화폐 세 쌍 (상단 고정)
  const pairOf = (a, b) => { const p = res[a]?.pairs.find(q => q.with === b); return p ? { a, b, rate: round(p.rate), vol: p.vol, bvol: p.withVol } : { a, b, rate: null }; };
  const top = [pairOf(BASES.div, BASES.ex), pairOf(BASES.div, BASES.chaos), pairOf(BASES.chaos, BASES.ex)];
  return { top, items };
}

// 시간별 쌍 문서에 한 시간 추가 (최근 WINDOW 시간만 남김)
function addPairsHour(doc, t, pairs) {
  if (doc.hours.some(([ht]) => ht === t)) return;
  const idx = new Map(doc.ids.map((id, i) => [id, i]));
  const ix = id => { if (!idx.has(id)) { idx.set(id, doc.ids.length); doc.ids.push(id); } return idx.get(id); };
  doc.hours.push([t, pairs.map(p => [ix(p.a), ix(p.b), p.va, p.vb])]);
  doc.hours.sort((x, y) => x[0] - y[0]);
}
function trimPairs(doc, now) {
  doc.hours = doc.hours.filter(([t]) => t > now - WINDOW * HOUR);
  // 안 쓰는 Id 정리
  const used = new Set(doc.hours.flatMap(([, l]) => l.flatMap(([a, b]) => [a, b])));
  const keep = doc.ids.map((id, i) => used.has(i) ? id : null), remap = new Map(); const ids = [];
  keep.forEach((id, i) => { if (id != null) { remap.set(i, ids.length); ids.push(id); } });
  doc.hours = doc.hours.map(([t, l]) => [t, l.map(([a, b, va, vb]) => [remap.get(a), remap.get(b), va, vb])]);
  doc.ids = ids;
}

// ---------- 실행 ----------
const store = await storage();
const state = (await store.get('poe2/state.json')) ?? {};
let t = Number(state.next ?? args.start ?? Math.floor(Date.now() / 1000 / HOUR) * HOUR - 7 * DAY);
console.log(`시작 시각 ${new Date(t * 1000).toISOString()} (${state.next ? '지난 결과에서 이어서' : '처음'})`);
const histories = new Map(), pairDocs = new Map();
const histOf = async league => {
  if (!histories.has(league)) histories.set(league, (await store.get(`poe2/history/${slug(league)}.json`)) ?? { league, hourly: {}, daily: {} });
  return histories.get(league);
};
const pairsOf = async league => {
  if (!pairDocs.has(league)) pairDocs.set(league, (await store.get(`poe2/pairs/${slug(league)}.json`)) ?? { league, ids: [], hours: [] });
  return pairDocs.get(league);
};
let done = 0, lastHour = state.lastHour ?? null;
const t0 = Date.now();
while (done < MAX_HOURS) {
  let data = await fetchHour(t);
  // 처음 시작 시각에 기록이 없으면(보관 기간 밖 등) 시각 없이 불러 가장 오래된 기록부터 시작
  if (data.missing && !done && !state.next && !args.src) {
    console.log('  시작 시각 기록이 없어 가장 오래된 기록부터 찾습니다');
    const r = await fetch(API, { headers: { 'user-agent': process.env.CX_UA, accept: 'application/json' } });
    console.log(`  시각 없이: ${r.status}`);
    if (r.ok) { const first = await r.json(); const ft = Number(first.next_change_id); console.log(`  가장 오래된 다음 시각: ${ft ? new Date(ft * 1000).toISOString() : '?'}`); if (ft && ft > t) { t = Math.max(ft - HOUR, t); data = await fetchHour(t); } }
  }
  const next = Number(data.next_change_id ?? t);
  if (next === t) { console.log(`  ${new Date(t * 1000).toISOString().slice(0, 13)}시: 다음 시각 없음 (next_change_id=${data.next_change_id ?? '없음'}, 시장 ${data.markets?.length ?? 0})`); break; } // 아직 다음 시간이 안 나옴
  const grouped = groupPairs(data.markets ?? []);
  for (const [league, pairs] of grouped) {
    addHour(await histOf(league), t, ratesFromPairs(pairs));
    addPairsHour(await pairsOf(league), t, pairs);
  }
  console.log(`${new Date(t * 1000).toISOString().slice(0, 13)}시: 시장 ${data.markets?.length ?? 0}, 리그 ${grouped.size}`);
  lastHour = t; t = next; done++;
  if (!args.src) await sleep(1500);
}
if (!done) { console.log('새 기록 없음 (다음 정시 이후에 다시)'); process.exit(0); }

// 기존 리그 기록도 모두 읽어 요약에 넣는다
for (const lg of state.leagues ?? []) { await histOf(lg); await pairsOf(lg); }
const now = lastHour;
const leagues = [];
for (const [league, hist] of histories) {
  compact(hist, now);
  await store.put(`poe2/history/${slug(league)}.json`, hist);
  const pd = await pairsOf(league);
  trimPairs(pd, now);
  await store.put(`poe2/pairs/${slug(league)}.json`, pd);
  const s = summary(hist, pd, now);
  if (s.items.length) leagues.push({ name: league, slug: slug(league), ...s });
}
// 거래가 많은 리그부터 (보통 현재 리그 → Standard → Hardcore)
const size = l => l.items.reduce((x, i) => x + (i.ex ?? 0) * i.vol, 0);
leagues.sort((a, b) => size(b) - size(a));
await store.put('poe2/latest.json', { updated: now, window: WINDOW, source: 'GGG Currency Exchange API (hourly)', bases: BASES, leagues });
await store.put('poe2/state.json', { next: t, lastHour: now, leagues: [...histories.keys()] });
console.log(`완료: ${done}시간, 마지막 ${new Date(now * 1000).toISOString()}, 리그 ${leagues.map(l => `${l.name}(${l.items.length})`).join(', ')} (${((Date.now() - t0) / 1000).toFixed(1)}초)`);
