# oriath-prices

Oriath DB 시세 페이지(`/ko/price`)가 읽는 PoE2 화폐 거래소 시세 데이터.
GitHub Actions가 매시간 7분에 GGG 공식 Currency Exchange API(한 시간 단위 거래 기록, 인증 없음)를 받아
리그별 시세를 계산하고 GitHub Pages(`https://alluman.github.io/oriath-prices/poe2/latest.json`)로 올린다.
새 리그는 따로 손댈 필요 없이 거래가 시작되면 자동으로 생기고, 거래가 가장 많은 리그가 맨 앞에 온다.

## 한 번만 하는 설정
1. 이 폴더를 공개 저장소 `oriath-prices` 로 push
2. Settings → Pages → Build and deployment → Source: **GitHub Actions**
3. Settings → Secrets and variables → Actions → New repository secret
   - 이름 `CX_UA`, 값 `OAuth oriathdb/1.0.0 (contact: 본인이메일)`  ← GGG 개발자 문서가 요구하는 형식
4. Actions → prices → Run workflow (max 168) 로 처음 한 번 돌리기 → 7일치를 받는다
5. 이후 매시간 자동. 결과 확인: `https://alluman.github.io/oriath-prices/poe2/latest.json`

## 지키는 것 (GGG 개발자 문서)
- 정해진 형식의 User-Agent, 호출 제한 헤더(`X-Rate-Limit-*`, `Retry-After`) 준수, 정시 전 재호출 안 함
- 문서에 없는 거래 사이트 API(trade2)·POESESSID는 쓰지 않는다

## 주의
- 공개 저장소에서 60일 동안 아무 커밋이 없으면 GitHub가 예약 실행을 멈춘다 (Actions 탭에 안내가 뜨면 Enable 누르기).
- 실시간 호가가 아니라 지난 한 시간까지의 실제 거래 기록이다.
