// 화폐 거래소 시세 계산
//   API 시장 하나 = 품목 두 개의 쌍(A|B). volume_traded = { A: 그 시간에 거래된 A 개수, B: 그 시간에 거래된 B 개수 }.
//   한 거래는 양쪽 품목이 함께 움직이므로 방향(사기/팔기)과 상관없이 그 쌍에 한 번 쌓인다. A|B 와 B|A 는 같은 쌍.
//
// 거래량 산정 기준
//   쌍별 거래량 : 그 시장에서 이 품목이 거래된 개수. 같은 쌍은 시간대를 합친다.
//   품목 거래량 : 쌍별 거래량의 합(개수). 거래 하나는 한 시장에만 기록되므로 중복 없음.
//
// 화면 시세 (base) — 환산하지 않는다
//   base.ex / base.chaos / base.div : 그 기본 화폐와 직접 거래된 쌍만으로 낸 시세.
//     { v: 1개 = 기본 화폐 몇 개, vol: 이 품목 개수, bvol: 기본 화폐 개수, hours, odd }. 직접 거래가 없으면 null.
//
// 내부 값 (ex) — 정렬·이상 표시용, 화면 시세로는 쓰지 않음
//   엑잘티드 = 1. 품목을 거래 규모 큰 순으로 줄 세우고, 자기보다 큰 품목과의 쌍들의 비율을
//   이 품목 거래 개수로 가중한 중앙값으로 정한다 (몇 개짜리 오입력·이체 거래가 끌고 가지 못함).
//   pairs[].odd : 그 쌍으로 본 값이 이 내부 값과 3배 넘게 다름.
export const EXALT = 'Metadata/Items/Currency/CurrencyAddModToRare';
export const DIVINE = 'Metadata/Items/Currency/CurrencyModValues';
export const CHAOS = 'Metadata/Items/Currency/CurrencyRerollRare';
export const BASES = { ex: EXALT, chaos: CHAOS, div: DIVINE };   // 화면에서 고르는 기본 화폐

// 가중 중앙값: 개수 기준 절반이 되는 지점의 값. 몇 개짜리 엉뚱한 거래(오입력·덤핑)가 끌고 가지 못한다.
function wmedian(pts) {
  pts.sort((x, y) => x[0] - y[0]);
  const half = pts.reduce((a, p) => a + p[1], 0) / 2;
  let c = 0;
  for (let i = 0; i < pts.length; i++) {
    c += pts[i][1];
    if (c > half) return pts[i][0];
    if (c === half) return Math.sqrt(pts[i][0] * pts[i + 1][0]);  // 딱 반이면 두 값의 기하 평균
  }
  return pts[pts.length - 1][0];
}

// 시장 기록 → 리그별 쌍 목록 [{ a, b, va, vb, hours }] (a < b 로 정렬해 같은 쌍을 합침)
export function groupPairs(markets) {
  const byLeague = new Map();
  for (const m of markets) {
    const [a, b] = m.market_pair ?? m.market_id.split('|');
    const va = Number(m.volume_traded?.[a] ?? 0), vb = Number(m.volume_traded?.[b] ?? 0);
    if (!(va > 0 && vb > 0)) continue;
    const L = byLeague.get(m.league) ?? new Map();
    byLeague.set(m.league, L);
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;              // 같은 쌍은 시간대가 달라도 하나로
    const p = L.get(key) ?? { a: a < b ? a : b, b: a < b ? b : a, va: 0, vb: 0, hours: 0 };
    if (p.a === a) { p.va += va; p.vb += vb; } else { p.va += vb; p.vb += va; }
    p.hours++;
    L.set(key, p);
  }
  return new Map([...byLeague].map(([l, m]) => [l, [...m.values()]]));
}

// 쌍 목록 → 품목별 { ex, vol, exVol, base, pairs }
export function ratesFromPairs(pairs) {
  const sides = p => [[p.a, p.b, p.va, p.vb], [p.b, p.a, p.vb, p.va]]; // [이 품목, 상대, 이 품목 개수, 상대 개수]
  const value = new Map([[EXALT, 1]]);
  // 1) 처음 값: 엑잘티드에서 퍼뜨리기 (v1 과 같음)
  for (let r = 0; r < 8; r++) {
    const acc = new Map();
    for (const p of pairs) for (const [me, ot, vm, vo] of sides(p)) {
      if (value.has(me) || !value.has(ot)) continue;
      const w = value.get(ot) * vo, s = acc.get(me) ?? { s: 0, w: 0 };
      s.s += value.get(ot) * (vo / vm) * w; s.w += w; acc.set(me, s);
    }
    if (!acc.size) break;
    for (const [k, s] of acc) value.set(k, s.s / s.w);
  }
  // 2) 다시 매기기: 거래액(1의 값으로 환산)이 큰 품목부터 차례로, 이미 정해진(더 큰) 품목과의 쌍만 써서 개수 가중 중앙값.
  //    작은 시장이 큰 시장 품목(디바인 등)의 시세를 끌고 가지 못하게 한다. 같은 쌍 묶음 안에서 순서가 곧 신뢰도.
  const size = new Map();
  for (const p of pairs) for (const [me, , vm] of sides(p)) if (value.has(me)) size.set(me, (size.get(me) ?? 0) + vm * value.get(me));
  const order = [...size.keys()].filter(k => k !== EXALT).sort((x, y) => size.get(y) - size.get(x));
  const fixed = new Map([[EXALT, 1]]);
  for (const me of order) {
    const pts = [];                                            // [쌍별 ex 환산, 이 품목 개수]
    for (const p of pairs) for (const [m, ot, vm, vo] of sides(p)) {
      if (m !== me || !fixed.has(ot)) continue;
      pts.push([fixed.get(ot) * (vo / vm), vm]);
    }
    fixed.set(me, pts.length ? wmedian(pts) : value.get(me)); // 더 큰 품목과 쌍이 없으면 처음 값 유지
  }
  for (const [k, v] of fixed) value.set(k, v);
  // 3) 품목별 정리: 거래된 품목은 시세가 없어도(엑잘티드와 이어지지 않아도) 쌍 내역을 모두 남긴다
  const items = {};
  for (const p of pairs) for (const [me, ot, vm, vo] of sides(p)) {
    const it = items[me] ??= { ex: value.get(me) ?? null, vol: 0, exVol: 0, base: {}, pairs: [] };
    it.vol += vm;
    it.pairs.push({ with: ot, vol: vm, withVol: vo, rate: vo / vm, exVia: value.has(ot) ? value.get(ot) * (vo / vm) : null, hours: p.hours });
  }
  for (const [id, it] of Object.entries(items)) {
    it.exVol = it.ex != null ? it.vol * it.ex : 0;
    it.pairs.sort((x, y) => y.vol - x.vol);                    // 거래 개수 많은 순
    // 이상 표시: 이 쌍으로 본 값이 품목 시세와 3배 넘게 다르면 odd (목록에는 남기고 표시만)
    for (const q of it.pairs) q.odd = it.ex != null && q.exVia != null && (q.exVia / it.ex > 3 || it.ex / q.exVia > 3);
    // 기본 화폐 3종 시세: 그 화폐와 직접 거래된 쌍만. 없으면 null (다른 화폐로 환산하지 않는다)
    for (const [k, b] of Object.entries(BASES)) {
      const d = id === b ? null : it.pairs.find(q => q.with === b);
      it.base[k] = d ? { v: d.rate, vol: d.vol, bvol: d.withVol, hours: d.hours, odd: d.odd } : null;
    }
  }
  return items;
}

// 시장 기록 → { 리그: 품목별 결과 }
export function leagueRates(markets) {
  const out = {};
  for (const [league, pairs] of groupPairs(markets)) out[league] = ratesFromPairs(pairs);
  return out;
}

// 여러 시간의 쌍 목록을 하나로 합친다 (같은 쌍은 개수·시간 수를 더함)
export function mergePairs(lists) {
  const m = new Map();
  for (const list of lists) for (const p of list) {
    const k = `${p.a}|${p.b}`, q = m.get(k) ?? { a: p.a, b: p.b, va: 0, vb: 0, hours: 0 };
    q.va += p.va; q.vb += p.vb; q.hours += p.hours ?? 1; m.set(k, q);
  }
  return [...m.values()];
}
