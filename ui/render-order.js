// ── 주문표 실시간 증권사/VM 예약 상태 관리 ──
window.orderStatusCache = window.orderStatusCache || {
  vmSaved: false,
  vmOrders: [],
  unfilledOrders: [],
  filledOrders: [],
  vmOrdersChecked: false,
  brokerOrdersChecked: false,
  isLoading: false,
  hasEverLoaded: false,
  lastVerdict: null,
  lastUpdated: 0,
  lastLoadedAt: 0
};

let _roscInFlight = null;
let _roscReqSeq = 0;
async function refreshOrderStatusCache(force = false, isManual = false) {
  const cache = window.orderStatusCache;
  const now = Date.now();

  // 1. 방금 조회가 완료되었는데(1.5초 이내) 백그라운드에서 재호출된 경우 중복 실행 방지 (디바운스/쓰로틀)
  if (!isManual && cache && cache.lastLoadedAt && (now - cache.lastLoadedAt < 1500)) {
    return;
  }

  // 2. 30초 이내 일반 재호출 시 네트워크 요청 없이 반환
  if (!force && !isManual && cache && cache.lastUpdated && (now - cache.lastUpdated < 30000)) {
    return;
  }

  // 3. 이미 비동기 요청이 진행 중인 경우 중복 네트워크 방지
  if (_roscInFlight) {
    if (!isManual) {
      return _roscInFlight;
    }
  }

  if (cache) {
    cache.lastUpdated = now;
    cache.isLoading = true;
    // ⭐️ [깜빡임 방지] 이미 이전에 로드된 결과(hasEverLoaded)가 있고 수동 강제 조회가 아니라면,
    // 화면 버튼을 '⏳ 확인중'으로 되돌려 깜빡거리게 하지 않고 백그라운드에서 조용히 갱신한다.
    if (!cache.hasEverLoaded || isManual) {
      cache.lastVerdict = 'loading';
      if (typeof updateCombinedOrderMatchStatus === 'function') {
        updateCombinedOrderMatchStatus({ forceLoadingUi: true });
      }
    }
  }

  const thisSeq = ++_roscReqSeq;
  _roscInFlight = _refreshOrderStatusCacheInner(force, thisSeq, isManual);
  try {
    await _roscInFlight;
  } finally {
    if (_roscReqSeq === thisSeq) _roscInFlight = null;
  }
}
async function _refreshOrderStatusCacheInner(force, reqSeq, isManual = false) {
  try {
    const userId = window.myUserId || localStorage.getItem('vtotal3_id') || '';
    if (!userId) return;

    const BS = window.BrokerService;
    const BR = window.BrokerReconcile;
    const activeBr = (BS && typeof BS.activeBroker === 'string' && BS.activeBroker.length > 1) ? BS.activeBroker : 'kiwoom';
    const phase = typeof nyMarketPhaseForOrderCompare === 'function' ? nyMarketPhaseForOrderCompare() : 'reserved';
    const isBrokerPhase = phase === 'order' || phase === 'closed';

    window.orderStatusCache.vmOrdersChecked = false;
    window.orderStatusCache.brokerOrdersChecked = false;
    window.orderStatusCache.isLoading = true;
    window.__forceOrderViewReRender = true;

    // 1. 잔고 조회 (독립 비동기 실행: 주문표 일치 판정을 블로킹하지 않아 1~2초 지연 제거)
    const fetchBalTask = async () => {
      try {
        let resBal = null;
        if (BR && typeof BR.getBalance === 'function') resBal = await BR.getBalance(activeBr);
        else if (BS && typeof BS.fetchOverseasBalance === 'function') resBal = await BS.fetchOverseasBalance(activeBr);
        if (reqSeq !== _roscReqSeq) return;
        if (resBal && resBal.success !== false) {
          window.orderStatusCache.balance = resBal;
          if (typeof window.UI !== 'undefined' && window.UI.stats && typeof window.UI.stats.refreshStatsTable === 'function') {
            window.UI.stats.refreshStatsTable();
          }
        }
      } catch (e) {}
    };
    fetchBalTask().catch(() => {});

    let canUseVmFastPath = !isBrokerPhase;

    // 2. VM 예약 주문 및 발주/체결 검증 보고서 조회
    const fetchVmTask = async () => {
      if (BS && typeof BS.fetchPendingOrders === 'function') {
        try {
          const resP = await BS.fetchPendingOrders();
          if (reqSeq !== _roscReqSeq) return;
          if (resP && resP.ok) {
            window.orderStatusCache.vmOrders = Array.isArray(resP.orders) ? resP.orders : [];
            window.orderStatusCache.vmSaved = window.orderStatusCache.vmOrders.length > 0;
            window.orderStatusCache.vmOverdue = !!(resP.backtest && resP.backtest.overdue);
            window.orderStatusCache.vmRanToday = !!(resP.backtest && resP.backtest.ranToday);
            window.orderStatusCache.vmSavedAt = resP.savedAt || 0;
            window.orderStatusCache.executed = resP.executed || null;
            window.orderStatusCache.marketCloseResult = resP.marketCloseResult || null;
            if (resP.scheduler && resP.scheduler.orderTimeKst && userId) {
              localStorage.setItem(`vtotal3_order_time_${userId}`, resP.scheduler.orderTimeKst);
            }
          }
        } catch (e) {}
      }
      if (reqSeq !== _roscReqSeq) return;
      window.orderStatusCache.vmOrdersChecked = true;

      // ⭐️ [VM 알림/원장 대조 우선순위 Fast Path]
      // 1) 예약 시간대(!isBrokerPhase): 증권사 주문 전이므로 VM 예약표로 즉시 완료.
      // 2) 장중 시간대(order): VM이 09:20 ET에 발주 후 대조한 executed 보고서가 정상이면 증권사 실시간 TR 없이 0.1~0.2초 즉시 완료.
      // 3) 장마감 시간대(closed): VM이 16:05 ET에 체결 판정한 marketCloseResult 보고서가 정상이면 증권사 실시간 TR 없이 0.1~0.2초 즉시 완료.
      const todayYmd = typeof nyTodayStr === 'function' ? nyTodayStr().replace(/[^0-9]/g, '') : '';
      const exec = window.orderStatusCache.executed;
      const mc = window.orderStatusCache.marketCloseResult;

      const isTodayExec = exec && String(exec.date || '').replace(/[^0-9]/g, '') === todayYmd;
      const isExecVerified = isTodayExec && (
        (exec.report && exec.report.mismatched === 0 && exec.report.failed === 0) ||
        (Array.isArray(exec.results) && exec.results.length > 0 && exec.results.every(r => r.ok !== false && !r.error))
      );

      const isTodayMc = mc && String(mc.date || '').replace(/[^0-9]/g, '') === todayYmd;
      const isMcVerified = isTodayMc && mc.report && mc.report.failed === 0 && mc.report.notFound === 0;

      canUseVmFastPath = !isBrokerPhase || 
        (phase === 'order' && isExecVerified) || 
        (phase === 'closed' && isMcVerified);

      if (canUseVmFastPath) {
        window.orderStatusCache.brokerOrdersChecked = true;
        window.orderStatusCache.isLoading = false;
        window.orderStatusCache.hasEverLoaded = true;
        window.orderStatusCache.lastLoadedAt = Date.now();
        window.orderStatusCache.lastPhase = phase;
        if (typeof updateCombinedOrderMatchStatus === 'function') updateCombinedOrderMatchStatus();
        if (typeof window.updateOrderCompareModalDOM === 'function') window.updateOrderCompareModalDOM();
        if (typeof window.refreshOrderViewUI === 'function') window.refreshOrderViewUI();
      }
    };

    // 3. 증권사 미체결 / 체결 내역 조회 (Fast Path 불가 시 또는 수동 강제 조회 시에만 실행)
    const fetchBrokerTask = async () => {
      // ⭐️ 이미 VM 검증 보고서로 Fast Path 완료된 상태이고 수동 강제 조회가 아니라면 무거운 실시간 TR 생략
      if (canUseVmFastPath && !isManual) {
        window.orderStatusCache.brokerOrdersChecked = true;
        return;
      }
      const tasks = [];
      if (BS && typeof BS.fetchUnfilledOrders === 'function') {
        tasks.push(
          BS.fetchUnfilledOrders(activeBr).then(res1 => {
            if (reqSeq !== _roscReqSeq) return;
            if (res1 && res1.success && Array.isArray(res1.unfilled)) {
              window.orderStatusCache.unfilledOrders = res1.unfilled;
            }
          }).catch(() => {})
        );
      }

      const fetchFillsTask = async () => {
        let resFills = null;
        if (BR && typeof BR.getFills === 'function') resFills = await BR.getFills(activeBr);
        else if (BS && typeof BS.fetchOverseasFills === 'function') resFills = await BS.fetchOverseasFills(activeBr);
        if (reqSeq !== _roscReqSeq) return;
        if (resFills && resFills.success !== false) {
          const list = Array.isArray(resFills.executions) ? resFills.executions : (Array.isArray(resFills.rows) ? resFills.rows : []);
          if (list) window.orderStatusCache.filledOrders = list;
        }
      };
      tasks.push(fetchFillsTask().catch(() => {}));

      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
      if (reqSeq !== _roscReqSeq) return;
      window.orderStatusCache.brokerOrdersChecked = true;

      if (typeof updateCombinedOrderMatchStatus === 'function') updateCombinedOrderMatchStatus();
      if (typeof window.updateOrderCompareModalDOM === 'function') window.updateOrderCompareModalDOM();
      if (typeof window.refreshOrderViewUI === 'function') window.refreshOrderViewUI();
    };

    // ⭐️ 먼저 가벼운 VM 예약/검증 보고서(pending)를 확인해 canUseVmFastPath를 판정하고,
    //    Fast Path가 불가능하거나 수동 새로고침(isManual)일 때만 무거운 증권사 실시간 TR(unfilled/fills)을 호출한다.
    //    (기존에는 Promise.all로 동시 시작하여 fetchVmTask가 끝나기 전에 fetchBrokerTask가 canUseVmFastPath=false를 읽고 무조건 실행되는 레이스 버그가 있었음)
    await fetchVmTask();
    if (reqSeq !== _roscReqSeq) return;
    if (!canUseVmFastPath || isManual) {
      await fetchBrokerTask();
    }
    if (reqSeq !== _roscReqSeq) return;

    window.orderStatusCache.brokerOrdersChecked = true;
    window.orderStatusCache.isLoading = false;
    window.orderStatusCache.hasEverLoaded = true;
    window.orderStatusCache.lastLoadedAt = Date.now();
    window.orderStatusCache.lastPhase = phase;
    if (typeof updateCombinedOrderMatchStatus === 'function') updateCombinedOrderMatchStatus();
    if (typeof window.updateOrderCompareModalDOM === 'function') window.updateOrderCompareModalDOM();
    if (typeof window.refreshOrderViewUI === 'function') window.refreshOrderViewUI();
  } catch(e) {
    if (window.orderStatusCache && reqSeq === _roscReqSeq) {
      window.orderStatusCache.isLoading = false;
    }
  }
}
window.refreshOrderStatusCache = refreshOrderStatusCache;

// 오늘의 뉴욕 거래일(YYYY-MM-DD). 체결내역은 여러 날치를 받아오므로
// 반드시 당일분만 걸러야 한다 — 안 그러면 며칠 전 체결이 오늘 주문 행을
// "(체결)"로 물들인다(2026-07-29 증상: 매수 전부 체결, 매도 전부 예약).
function nyTodayStr() {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());
  return p; // en-CA → YYYY-MM-DD
}

// 주문표가 겨냥하는 거래일(YYYY-MM-DD).
// ⚠️ "오늘"이 아니다. 주문표는 마감 후 만들어져 **다음 세션**을 겨냥한다.
//    오늘 날짜로 체결을 대조하면, 방금 마감된 세션의 체결이 아직 내지도 않은
//    다음 세션 주문에 (체결)로 붙는다(2026-07-29 실제 증상: LOC매수가 체결로 표시).
// window.currentOrderDate 는 엔진이 준 "M/D" 문자열(render-order.js에서 세팅).
function orderTableDateStr() {
  const raw = String(window.currentOrderDate || "").replace(/\s*\(.*$/, "").trim();
  const m = raw.match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
  if (!m) return "";
  const today = nyTodayStr();                 // YYYY-MM-DD
  const year = Number(today.slice(0, 4));
  const mm = String(m[1]).padStart(2, "0");
  const dd = String(m[2]).padStart(2, "0");
  let cand = `${year}-${mm}-${dd}`;
  // 연말·연초 경계 보정: 대상일이 오늘보다 반년 이상 과거로 보이면 다음 해다.
  if (cand < today && (new Date(today) - new Date(cand)) / 86400000 > 180) {
    cand = `${year + 1}-${mm}-${dd}`;
  }
  return cand;
}

function isUSMarketClosedToday() {
  const now = new Date();

  // 1. 한국 시간(KST) 기준 파싱
  const kstParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Seoul", hour12: false, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  }).formatToParts(now);
  const kstWd = (kstParts.find(p => p.type === "weekday") || {}).value || "";
  const kstHh = Number((kstParts.find(p => p.type === "hour") || {}).value || 0) % 24;
  const kstMm = Number((kstParts.find(p => p.type === "minute") || {}).value || 0);
  const kstMins = kstHh * 60 + kstMm;

  // ⭐️ [한국 투자자 시점 시차 보정]
  // 한국 시간 06:20 ~ 24:00은 "오늘 밤 열릴 미국 세션"을 확인/준비/예약하는 낮 시간대입니다.
  // 미국 현지가 아직 시차로 인해 전날 밤이더라도, 오늘 밤 열릴 미국 세션의 개장 여부를 판정합니다.
  if (kstMins >= 6 * 60 + 20) {
    if (kstWd === "Sat") return { isClosed: true, reason: "주말(토)" };
    if (kstWd === "Sun") return { isClosed: true, reason: "주말(일)" };

    // 한국 기준 월~금: 오늘 밤 미국장이 열리는 날 (미국 당일 거래일 = 한국 당일 날짜)
    const ky = (kstParts.find(p => p.type === "year") || {}).value || "";
    const km = (kstParts.find(p => p.type === "month") || {}).value || "";
    const kd = (kstParts.find(p => p.type === "day") || {}).value || "";
    const tonightYmd = `${ky}-${km}-${kd}`;

    const isHol = typeof window.isUSMarketHoliday === "function"
      ? window.isUSMarketHoliday(tonightYmd)
      : (typeof isUSMarketHoliday === "function" ? isUSMarketHoliday(tonightYmd) : false);
    if (isHol) return { isClosed: true, reason: "미국 공휴일(휴장)" };

    // 오늘 밤 미국장은 정상 개장일!
    return { isClosed: false, reason: "" };
  }

  // ⭐️ 한국 시간 새벽(00:00 ~ 06:20): 전날 저녁 시작된 미국장이 현재 장중/마감 진행 중인 시간대
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour12: false, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  }).formatToParts(now);
  const wd = (parts.find(p => p.type === "weekday") || {}).value || "";
  const hh = Number((parts.find(p => p.type === "hour") || {}).value || 0) % 24;
  const mm = Number((parts.find(p => p.type === "minute") || {}).value || 0);
  const mins = hh * 60 + mm;

  if (wd === "Sat" || wd === "Sun") return { isClosed: true, reason: wd === "Sat" ? "주말(토)" : "주말(일)" };
  if (wd === "Fri" && mins >= 17 * 60 + 20) return { isClosed: true, reason: "주말(토)" };

  const y = (parts.find(p => p.type === "year") || {}).value || "";
  const m = (parts.find(p => p.type === "month") || {}).value || "";
  const d = (parts.find(p => p.type === "day") || {}).value || "";
  const ymd = y + "-" + m + "-" + d;
  const isHol = typeof window.isUSMarketHoliday === "function" ? window.isUSMarketHoliday(ymd) : (typeof isUSMarketHoliday === "function" ? isUSMarketHoliday(ymd) : false);
  if (isHol) return { isClosed: true, reason: "미국 공휴일(휴장)" };

  return { isClosed: false, reason: "" };
}

// ⭐️ 주문표 기준 미국 증시 휴장 여부 판정: 현재 시각이 아닌 주문표 대상 거래일(orderTableDateStr) 기준
function isUSMarketClosedForOrder(targetDateStr) {
  const rawDate = targetDateStr || orderTableDateStr() || window.currentOrderDate;
  if (rawDate) {
    const status = typeof getUSMarketDateStatus === 'function' 
      ? getUSMarketDateStatus(rawDate) 
      : (window.dateHelpers && typeof window.dateHelpers.getUSMarketDateStatus === 'function' ? window.dateHelpers.getUSMarketDateStatus(rawDate) : null);
    if (status && status.dateKey) {
      return {
        isClosed: !!status.isClosed,
        reason: status.isWeekend ? (status.label || "주말") : (status.isHoliday ? "미국 공휴일(휴장)" : "")
      };
    }
  }
  return isUSMarketClosedToday();
}

function nyMarketPhaseForOrderCompare() {
  // 주말(토/일) 및 미국 공휴일 체크: 장이 열리지 않는 날은 항상 reserved (주문/체결시간 진입 차단)
  const holidayCheck = isUSMarketClosedToday();
  if (holidayCheck.isClosed) return "reserved";

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit"
  }).formatToParts(new Date());

  const hh = Number((parts.find(p => p.type === "hour") || {}).value || 0) % 24;
  const mm = Number((parts.find(p => p.type === "minute") || {}).value || 0);
  const mins = hh * 60 + mm;

  // 유저의 설정 주문시간(KST -> ET 환산)
  const userId = window.myUserId || localStorage.getItem('vtotal3_id') || '';
  const orderTimeKst = (userId && localStorage.getItem(`vtotal3_order_time_${userId}`)) || "21:00";
  const [kh, km] = orderTimeKst.split(":").map(Number);
  const now = new Date();
  const nyH = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit" }).format(now));
  const kstH = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", hour12: false, hour: "2-digit" }).format(now));
  const diffHours = (kstH - nyH + 24) % 24;
  const orderNyMins = (((kh || 0) * 60 + (km || 0)) - diffHours * 60 + 24 * 60) % (24 * 60);

  // 1. 주문/장중 시간: VM 주문 시각 ~ 장 마감 전 (orderNyMins ~ 16:00 ET)
  if (mins >= orderNyMins && mins < 16 * 60) return "order";

  // 2. 장마감 후 ~ VM 주문표 생성/정산 시간 (16:00 ~ 17:20 ET): 체결/정산 대조
  if (mins >= 16 * 60 && mins < 17 * 60 + 20) return "closed";

  // 3. 예약 시간: VM 주문표 생성 완료 후 ~ VM 주문 전 (17:20 ~ 익일 orderNyMins ET)
  return "reserved";
}

function shouldCompareBrokerOrdersNow() {
  const phase = nyMarketPhaseForOrderCompare();
  return phase === "order" || phase === "closed";
}

function todayStrForTimeZone(timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());
}

function brokerCompareDateSet() {
  return new Set([orderTableDateStr(), nyTodayStr(), todayStrForTimeZone("Asia/Seoul")].filter(Boolean));
}

function normalizeOrderSide(value) {
  const s = String(value || "").toLowerCase();
  if (s.includes("buy") || s.includes("매수") || s === "02" || s === "2") return "buy";
  if (s.includes("sell") || s.includes("매도") || s === "01" || s === "1") return "sell";
  return "";
}

function normalizeOrderType(value, side, price) {
  const s = String(value || "").toUpperCase().trim();
  if (s.includes("MOC") || s === "33" || s === "M4") return "MOC";
  if (s.includes("LOC") || s === "30" || s === "M2" || s === "00") return "LOC";
  if (s === "03" || s === "M1" || s === "M3") return "MKT";
  // ⭐️ 가격이 0(또는 0.00)인 매도 주문은 증권사에서 MOC로 접수됨 (LS M4, 키움 33)
  if (side === "sell" && (price === 0 || price === "0" || price === "0.00" || price === 0.0)) {
    return "MOC";
  }
  return "";
}

function normalizeBrokerOrderDate(row) {
  if (!row) return "";
  if (window.BrokerReconcile && typeof window.BrokerReconcile.normalizeMarketDate === "function") {
    const d = window.BrokerReconcile.normalizeMarketDate(row);
    if (d) return d;
  }
  const raw = row.marketDate || row.date || row.orderDate || row.ordDate || row.trdDate || row.time || row.timestamp || "";
  const digits = String(raw).replace(/[^0-9]/g, "");
  if (digits.length >= 8) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  return "";
}

function brokerOrderSymbol(row) {
  return String(row?.symbol || row?.ticker || row?.stk_cd || row?.stockCode || row?.code || row?.IsuNo || row?.ShtnIsuNo || "").toUpperCase();
}

function brokerOrderQty(row) {
  return Math.abs(Number(row?.qty ?? row?.filledQty ?? row?.unfilledQty ?? row?.remainingQty ?? row?.orderQty ?? row?.ordQty ?? row?.OrdQty ?? row?.ExecQty ?? row?.cntr_qty ?? row?.ord_qty ?? row?.rmn_qty ?? 0) || 0);
}

function brokerOrderPrice(row) {
  return Math.round(Math.abs(Number(row?.orderPrice ?? row?.ordPrice ?? row?.limitPrice ?? row?.price ?? row?.filledPrice ?? row?.ord_uv ?? row?.cntr_uv ?? row?.OvrsOrdPrc ?? row?.ExecPrc ?? 0) || 0) * 100) / 100;
}

function getBrokerOrderMatchMarkup(order, slotNum) {
  const cache = window.orderStatusCache || {};
  const currentPhase = typeof nyMarketPhaseForOrderCompare === 'function' ? nyMarketPhaseForOrderCompare() : 'unknown';
  
  if (!cache.lastPhase || !cache.brokerOrdersChecked) {
    return '<span style="color:#f59e0b; font-size:9px; font-weight:800;" title="증권사 데이터 조회 중">확인중</span>';
  }

  const side = normalizeOrderSide(order[0]); // "buy" | "sell"
  const ordType = String(order[1] || '').toUpperCase() === 'MOC' ? 'MOC' : 'LOC';
  const price = Math.round((parseFloat(order[2]) || 0) * 100) / 100;
  const qty = parseInt(order[3], 10) || 0;
  const symbol = String(order[4] || '').toUpperCase() || getSoleActiveTicker();
  const compareDates = brokerCompareDateSet();
  const activeBr = window.BrokerService ? window.BrokerService.activeBroker : 'kiwoom';

  const unfilled = Array.isArray(cache.unfilledOrders) ? cache.unfilledOrders : [];
  const fills = Array.isArray(cache.filledOrders) ? cache.filledOrders : [];

  const filterRow = (row) => {
    if (!row) return false;
    if (row.broker && String(row.broker).toLowerCase() !== activeBr) return false;
    const rowSym = brokerOrderSymbol(row);
    if (symbol && rowSym && rowSym !== symbol) return false;
    const rowDate = normalizeBrokerOrderDate(row);
    if (rowDate && compareDates.size > 0 && !compareDates.has(rowDate)) return false;
    return true;
  };

  const activeUnfilled = unfilled.filter(filterRow);
  const activeFilled = fills.filter(filterRow);

  // ⭐️ 1. 체결시간대 (16:00 ~ 17:00 ET / 한국 05:00 ~ 06:00):
  if (currentPhase === 'closed') {
    if (side === 'buy') {
      const filledBuyQty = activeFilled.reduce((sum, f) => {
        const s = normalizeOrderSide(f.side || f.orderSide || f.ordSide || f.bsnTp || f.OrdPtnCode);
        return sum + (s === 'buy' ? (Number(f.filledQty || f.qty) || 0) : 0);
      }, 0);
      if (filledBuyQty >= qty && qty > 0) {
        return '<span style="color:#10b981; font-size:9px; font-weight:800;" title="증권사 정상 체결완료 (x' + filledBuyQty + '주)">일치</span>';
      }
      if (filledBuyQty > 0) {
        return '<span style="color:#f59e0b; font-size:9px; font-weight:800;" title="부분 체결 (' + filledBuyQty + '/' + qty + '주)">부분체결</span>';
      }
      return '<span style="color:#ef4444; font-size:9px; font-weight:800;" title="증권사 체결 미확인">불일치(미체결)</span>';
    } else {
      // 매도 주문: 당일 체결되었거나 목표가 미도달로 정상 미체결 마감
      const matchingSellFill = activeFilled.find(f => {
        const s = normalizeOrderSide(f.side || f.orderSide || f.ordSide || f.bsnTp || f.OrdPtnCode);
        return s === 'sell' && Math.abs(Number(f.filledQty || f.qty) - qty) === 0;
      });
      if (matchingSellFill) {
        return '<span style="color:#10b981; font-size:9px; font-weight:800;" title="증권사 매도 체결완료">일치(체결)</span>';
      }
      return '<span style="color:#10b981; font-size:9px; font-weight:800;" title="목표가 미도달로 정상 미체결 마감">일치</span>';
    }
  }

  // ⭐️ 2. 장중 시간대 (09:20 ~ 16:00 ET):
  // 주문시간에는 미체결 주문내역만 대조 (체결된 건 제외)
  const allBrokerOrders = [...activeUnfilled];
  const tungFn = typeof window.run_tungchigi_master === 'function' ? window.run_tungchigi_master : null;
  
  let combinedBroker = [];
  if (tungFn && allBrokerOrders.length > 0) {
    try {
      const rawTuples = allBrokerOrders.map(row => {
        const rawSide = normalizeOrderSide(row?.side || row?.orderSide || row?.ordSide || row?.bsnTp || row?.OrdPtnCode);
        const rawPrice = brokerOrderPrice(row);
        let rawType = normalizeOrderType(row?.ordType || row?.orderType || row?.type || row?.trde_tp || row?.OrdprcPtnCode, rawSide, rawPrice);
        if (rawType !== 'MOC') rawType = 'LOC';
        return [
          rawSide === 'buy' ? '매수' : '매도',
          rawType,
          rawPrice,
          brokerOrderQty(row)
        ];
      });
      const sanitized = rawTuples.map(o => {
        const c = [...o];
        if (c[2] !== undefined && c[2] !== '' && !isNaN(c[2])) c[2] = Math.round(parseFloat(c[2]) * 100) / 100;
        return c;
      });
      combinedBroker = tungFn(sanitized) || [];
    } catch (e) {
      combinedBroker = allBrokerOrders;
    }
  } else {
    combinedBroker = allBrokerOrders;
  }

  // 단일화된 정확한 일치 판정: side(매수/매도), ordType(LOC/MOC), price, qty 모두 일치 확인
  const hit = combinedBroker.find(v => {
    const vSide = normalizeOrderSide(v[0] || v.side || v.orderSide || v.ordSide || v.bsnTp || v.OrdPtnCode);
    const vPrice = Math.round((parseFloat(v[2] !== undefined ? v[2] : (v.price || v.orderPrice || v.OvrsOrdPrc)) || 0) * 100) / 100;
    const vType = normalizeOrderType(v[1] || v.ordType || v.orderType || v.type || v.trde_tp || v.OrdprcPtnCode, vSide, vPrice) || 'LOC';
    const vQty = Math.round(Number(v[3] !== undefined ? v[3] : (v.qty || v.orderQty || v.OrdQty || v.ExecQty)) || 0);

    return vSide === side &&
      vType === ordType &&
      vQty === qty &&
      (ordType === 'MOC' || Math.abs(vPrice - price) < 0.1);
  });

  if (hit) {
    return '<span style="color:#10b981; font-size:9px; font-weight:800;" title="증권사 정상 접수(일치)">일치</span>';
  }

  return '<span style="color:#ef4444; font-size:9px; font-weight:800;" title="증권사 주문 미확인">불일치(미접수)</span>';
}

// 앱 통합 주문표의 한 줄이 GCP 봇에 예약된 주문과 같은지 표시한다.
// order: [side('매수'/'매도'), mode('LOC'/'MOC'), price, qty]
function getVmMatchMarkup(order, slotNum) {
  if (shouldCompareBrokerOrdersNow()) {
    return getBrokerOrderMatchMarkup(order, slotNum);
  }

  const cache = window.orderStatusCache || {};
  let rawVm = Array.isArray(cache.vmOrders) ? cache.vmOrders : null;
  
  if (!cache.vmOrdersChecked) {
    return '<span style="color:#f59e0b; font-size:9px; font-weight:800;" title="GCP 주문표 조회 중">확인중</span>';
  }
  
  if (!rawVm || rawVm.length === 0) {
    if (cache.vmOverdue) {
      return '<span style="color:#ef4444; font-size:9px; font-weight:800;" title="' + decodeURIComponent('GCP%20%EB%B4%87%20%EC%A3%BC%EB%AC%B8%ED%91%9C%20%EB%AF%B8%EC%83%9D%EC%84%B1') + '">' + decodeURIComponent('%EB%AF%B8%EC%83%9D%EC%84%B1') + '</span>';
    }
    return '<span style="color:#64748b; font-size:9px;" title="' + decodeURIComponent('GCP%20%EC%A3%BC%EB%AC%B8%ED%91%9C%20%EB%8C%80%EA%B8%B0') + '">-</span>';
  }

  const activeBr = window.BrokerService ? window.BrokerService.activeBroker : 'kiwoom';
  const vm = rawVm.filter(v => {
    const b = v.broker || (window.BrokerService ? window.BrokerService.brokerForSlot(v.slot) : (Number(v.slot) <= 5 ? 'meritz' : (Number(v.slot) === 6 ? 'meritz2' : (Number(v.slot) <= 11 ? 'ls' : 'kiwoom'))));
    if (b !== activeBr) return false;
    if (slotNum !== undefined && Number(v.slot) !== Number(slotNum)) return false;
    return true;
  });

  if (!vm || vm.length === 0) return '<span style="color:#64748b; font-size:9px;">-</span>';

  const side = (order[0] === decodeURIComponent('%EB%A7%A4%EC%88%98') || order[0] === 'buy') ? 'buy' : 'sell';
  const ordType = String(order[1] || '').toUpperCase() === 'MOC' ? 'MOC' : 'LOC';
  const price = Math.round((parseFloat(order[2]) || 0) * 100) / 100;
  const qty = parseInt(order[3], 10) || 0;

  // 통합 주문표인 경우(slotNum === undefined): VM 주문들을 퉁치기 변환 후 비교
  let compareTarget = vm;
  if (slotNum === undefined) {
    const tungFn = typeof window.run_tungchigi_master === 'function' ? window.run_tungchigi_master : (typeof combineOrders === 'function' ? combineOrders : null);
    if (vm.length > 1 && tungFn) {
      try {
        const rawVmTuples = vm.map(v => [
          v.side === 'buy' ? decodeURIComponent('%EB%A7%A4%EC%88%98') : decodeURIComponent('%EB%A7%A4%EB%8F%84'),
          v.ordType || 'LOC',
          v.price,
          v.qty
        ]);
        const sanitizedOrders = rawVmTuples.map(o => {
          const copy = [...o];
          if (copy[2] !== undefined && copy[2] !== '' && !isNaN(copy[2])) {
            copy[2] = Math.round(parseFloat(copy[2]) * 100) / 100;
          }
          return copy;
        });
        const combinedTuples = tungFn(sanitizedOrders);
        compareTarget = combinedTuples.map(t => ({
          side: (t[0] === decodeURIComponent('%EB%A7%A4%EC%88%98') || t[0] === 'buy') ? 'buy' : 'sell',
          ordType: String(t[1] || '').toUpperCase(),
          price: parseFloat(t[2]) || 0,
          qty: parseInt(t[3], 10) || 0
        }));
      } catch(e) {}
    }
  }

  const hit = compareTarget.find(v =>
    String(v.side).toLowerCase() === side &&
    String(v.ordType || '').toUpperCase() === ordType &&
    Math.round(Number(v.qty)) === Math.round(qty) &&
    (ordType === 'MOC' || Math.abs(Number(v.price) - price) < 0.1));

  if (hit) {
    return '<span style="color:#3b82f6; font-size:9px; font-weight:800;" title="' + decodeURIComponent('GCP%20%EB%B4%87%20%EC%98%88%EC%95%BD%EB%B6%84%EA%B3%BC%20%EC%9D%BC%EC%B9%98') + '">' + decodeURIComponent('%EC%9D%BC%EC%B9%98') + '</span>';
  }
  return '<span style="color:#ef4444; font-size:9px; font-weight:800;" title="' + decodeURIComponent('GCP%20%EC%98%88%EC%95%BD%EA%B3%BC%20%EB%B6%88%EC%9D%BC%EC%B9%98') + '">' + decodeURIComponent('%EB%B6%88%EC%9D%BC%EC%B9%98') + '</span>';
}

function getSoleActiveTicker() {
  const set = new Set();
  const max = window.MAX_SLOTS || 12;
  for (let i = 1; i <= max; i++) {
    if (typeof window.isSlotActive === 'function' && !window.isSlotActive(i)) continue;
    if (window.BrokerService && typeof window.BrokerService.isSlotForBroker === 'function' && !window.BrokerService.isSlotForBroker(i)) continue;
    const tk = String(window.slotConfigs?.[i]?.basics?.ticker || "").toUpperCase();
    if (tk) set.add(tk);
  }
  return set.size === 1 ? Array.from(set)[0] : "";
}

function getOrderStatusBadgeMarkup(order, slotNum) {
  if (!order || !order[0]) return "";
  const side = (order[0] === decodeURIComponent('%EB%A7%A4%EC%88%98') || order[0] === "buy") ? "buy" : "sell";
  const qty = parseInt(order[3], 10) || 0;
  const price = parseFloat(order[2]) || 0;
  const symbol = String(order[4] || "").toUpperCase() || getSoleActiveTicker();
  if (!symbol) return "";

  const cache = window.orderStatusCache || {};
  const sideOf = (v) => String(v || "").toLowerCase();
  const targetDate = orderTableDateStr();
  const compareDates = brokerCompareDateSet();
  const activeBr = window.BrokerService ? window.BrokerService.activeBroker : "kiwoom";
  const currentPhase = typeof nyMarketPhaseForOrderCompare === 'function' ? nyMarketPhaseForOrderCompare() : 'reserved';

  // ⭐️ 1. 예약 시간대 (17:00 ~ 익일 09:20 ET):
  // 다음 세션을 위한 예약 주문 단계이므로 증권사 과거 체결/미체결을 대조하지 않고 VM 예약 여부만 표시
  if (currentPhase === 'reserved') {
    if (cache.lastUpdated > 0 && Array.isArray(cache.vmOrders) && cache.vmOrders.length > 0) {
      const activeVmOrders = cache.vmOrders.filter(v => {
        const b = v.broker || (window.BrokerService ? window.BrokerService.brokerForSlot(v.slot) : (Number(v.slot) <= 5 ? "meritz" : (Number(v.slot) === 6 ? "meritz2" : (Number(v.slot) <= 11 ? "ls" : "kiwoom"))));
        if (b !== activeBr) return false;
        if (slotNum !== undefined && Number(v.slot) !== Number(slotNum)) return false;
        return true;
      });
      if (activeVmOrders.length > 0) {
        return '<span style="color:#a855f7 !important; font-size:9px; font-weight:800; margin-left:3px;" title="' + decodeURIComponent('GCP%20%EB%B4%87%EC%97%90%20%EC%98%88%EC%95%BD%20%EC%A3%BC%EB%AC%B8%20%EC%A0%80%EC%9E%A5%EB%90%A8') + '">' + decodeURIComponent('(%EC%98%88%EC%95%BD)') + '</span>';
      }
    }
    return "";
  }

  // ⭐️ 2. 장마감/체결확인 시간대 (16:00 ~ 17:00 ET): 당일 체결 여부 대조
  if (currentPhase === 'closed') {
    if (Array.isArray(cache.filledOrders) && cache.filledOrders.length > 0) {
      const matchingFilled = cache.filledOrders.filter(f => {
        if (f.broker && String(f.broker).toLowerCase() !== activeBr) return false;
        const fSym = brokerOrderSymbol(f);
        const fSide = sideOf(f.side || f.orderSide || f.ordSide || f.bsnTp || f.OrdPtnCode);
        const fDate = normalizeBrokerOrderDate(f);
        return (fSym === symbol || !symbol) && fSide.includes(side) && (!fDate || !targetDate || fDate === targetDate || compareDates.has(fDate));
      });
      if (matchingFilled.length > 0) {
        return '<span style="color:#4ade80 !important; font-size:9px; font-weight:800; margin-left:3px;" title="증권사 체결 완료">(체결)</span>';
      }
    }
    // 체결되지 않은 주문은 (미체결) 배지 부여
    return '<span style="color:#94a3b8 !important; font-size:9px; font-weight:800; margin-left:3px;" title="목표가 미도달로 정상 미체결 마감">(미체결)</span>';
  }

  // ⭐️ 3. 주문/장중 시간대 (09:20 ~ 16:00 ET): 증권사 미체결/체결 대조
  if (currentPhase === 'order') {
    if (Array.isArray(cache.unfilledOrders) && cache.unfilledOrders.length > 0) {
      const matchingUnfilled = cache.unfilledOrders.filter(u => {
        if (u.broker && String(u.broker).toLowerCase() !== activeBr) return false;
        const uSym = brokerOrderSymbol(u);
        const uSide = sideOf(u.side || u.orderSide || u.ordSide || u.bsnTp || u.OrdPtnCode);
        return (uSym === symbol || !symbol) && uSide.includes(side);
      });
      if (matchingUnfilled.length > 0) {
        return '<span style="color:#60a5fa !important; font-size:9px; font-weight:800; margin-left:3px;" title="' + decodeURIComponent('%EC%A6%9D%EA%B6%8C%EC%82%AC%20%EC%A0%91%EC%88%98%20%EC%99%84%EB%A3%8C%20(%EB%AF%B8%EC%B2%B4%EA%B2%B0)') + '">' + decodeURIComponent('(%EC%A3%BC%EB%AC%B8)') + '</span>';
      }
    }

    if (targetDate && Array.isArray(cache.filledOrders) && cache.filledOrders.length > 0) {
      const matchingFilled = cache.filledOrders.filter(f => {
        if (f.broker && String(f.broker).toLowerCase() !== activeBr) return false;
        const fSym = brokerOrderSymbol(f);
        const fSide = sideOf(f.side || f.orderSide || f.ordSide || f.bsnTp || f.OrdPtnCode);
        const fDate = normalizeBrokerOrderDate(f);
        return (fSym === symbol || !symbol) && fSide.includes(side) && (fDate === targetDate || compareDates.has(fDate));
      });
      if (matchingFilled.length > 0) {
        return '<span style="color:#4ade80 !important; font-size:9px; font-weight:800; margin-left:3px;" title="' + decodeURIComponent('%EC%A6%9D%EA%B6%8C%EC%82%AC%20%EC%B2%B4%EA%B2%B0%20%EC%99%84%EB%A3%8C%20(') + targetDate + ')">' + decodeURIComponent('(%EC%B2%B4%EA%B2%B0)') + '</span>';
      }
    }

    return '<span style="color:#60a5fa !important; font-size:9px; font-weight:800; margin-left:3px;" title="미국장 주문 시간대 — 증권사 주문/체결 내역 대조">' + decodeURIComponent('(%EC%A3%BC%EB%AC%B8)') + '</span>';
  }

  return "";
}

function buildCombinedOrderSignature(orders, orderDate = "") {
  const list = Array.isArray(orders) ? orders : [];
  return `${orderDate}::${list.map(o => [o?.[0] || "", o?.[1] || "", Number(o?.[2] || 0).toFixed(2), Number(o?.[3] || 0)].join('|')).join('||')}`;
}

function collectCurrentCombinedOrders() {
  const orders = [];
  let currentDate = "";
  // ⚠️ 2026-07-31부터 "통합 주문표"도 활성 브로커(키움 슬롯1~3 / LS 슬롯4~6)만 필터링한다.
  for (let i = 1; i <= window.MAX_SLOTS; i++) {
    if (!window.isSlotActive(i)) continue;
    if (window.BrokerService && !window.BrokerService.isSlotForBroker(i)) continue;
    const res = window.getBestResult(window.lastBTResults[i], i);
    if (!res) continue;
    if (!currentDate && res.orderDateStr) currentDate = res.orderDateStr;
    if (Array.isArray(res.rawOrders) && res.rawOrders.length > 0) orders.push(...res.rawOrders);
    else if (Array.isArray(res.orders) && res.orders.length > 0) orders.push(...res.orders);
  }
  return { orders, orderDate: currentDate, signature: buildCombinedOrderSignature(orders, currentDate) };
}

function getMarketDateMarkup(dateValue) {
  const cleaned = String(dateValue || "").replace(/\s*\(동기화됨\)\s*$/, "");
  const targetDate = window.dateHelpers?.getTargetOrderDate ? window.dateHelpers.getTargetOrderDate(cleaned) : cleaned;
  return window.dateHelpers?.formatOrderDateWithMarketStatus
    ? window.dateHelpers.formatOrderDateWithMarketStatus(targetDate)
    : targetDate;
}

function getMarketStatusBadgeMarkup() {
  return window.dateHelpers?.getOrderHeaderMarketStatusBadge
    ? window.dateHelpers.getOrderHeaderMarketStatusBadge()
    : "";
}

function renderCombinedOrderBook(allRawOrders, alreadyCombined = false) {
  const tbody = document.getElementById('combinedOrderBody');
  if (!tbody) return;

  // ⚠️ Check for ticker mismatch. If active slots have different tickers, show error and display no orders.
  // 2026-07-31: 활성 브로커(키움 1~3 / LS 4~6) 슬롯만 대상으로 한다.
  const activeTickers = [];
  for (let i = 1; i <= window.MAX_SLOTS; i++) {
    if (window.isSlotActive(i) && (!window.BrokerService || window.BrokerService.isSlotForBroker(i))) {
      const tk = window.slotConfigs[i]?.basics?.ticker || "";
      if (tk) activeTickers.push(tk);
    }
  }
  const uniqueTickers = Array.from(new Set(activeTickers));
  if (uniqueTickers.length > 1) {
    tbody.innerHTML = "<tr><td colspan='3' style='padding:20px; color:#ef4444; text-align:center; font-weight:bold;'>⚠️ 티커 불일치 오류</td></tr>";
    const buyQtyEl = document.getElementById('combinedBuyQtyVal');
    const sellQtyEl = document.getElementById('combinedSellQtyVal');
    const pgEl = document.getElementById('combinedProgressVal');
    if (buyQtyEl) buyQtyEl.textContent = "0";
    if (sellQtyEl) sellQtyEl.textContent = "0";
    if (pgEl) pgEl.textContent = "-";
    return;
  }

  // ⚠️ 2026-07-31 실증: 캐시 키가 브로커 구분 없이 userId만으로 잡혀 있으면, LS로 전환해
  // 활성 슬롯이 0개(current.orders.length===0)가 됐을 때 isFreshCombinedSnapshot()가
  // "아직 데이터 로딩 전"이라고 오판해 기본값 true를 반환 — 키움의 예전 스냅샷을 "최신"으로
  // 착각해 그대로 복원해버렸다. 캐시 키 자체에 브로커를 넣어 완전히 분리한다.
  const cacheUserId = window.myUserId || localStorage.getItem('vtotal3_id') || '';
  const cacheBroker = (window.BrokerService && window.BrokerService.activeBroker) || 'kiwoom';
  const cacheKey = cacheUserId ? `vtotal3_snap_combined_orders_${cacheUserId}_${cacheBroker}` : '';
  const viewCacheKey = cacheUserId ? `vtotal3_combined_order_view_${cacheUserId}_${cacheBroker}` : '';

  const isFreshCombinedSnapshot = (snapshot) => {
    if (!snapshot) return false;
    const snapshotSig = snapshot.orderSignature || buildCombinedOrderSignature(snapshot.orders || [], snapshot.sourceOrderDate || "");
    const current = collectCurrentCombinedOrders();
    if (current.orders.length > 0) return snapshotSig === current.signature;
    if (typeof window.isFreshCombinedOrderSnapshot === 'function') {
      try { return window.isFreshCombinedOrderSnapshot(snapshot, cacheUserId); } catch (e) { }
    }
    return true;
  };

  const restoreRenderedView = () => {
    if (!viewCacheKey || window.__forceOrderViewReRender) return false;
    try {
      const cachedView = JSON.parse(localStorage.getItem(viewCacheKey) || 'null');
      if (cachedView?.html && isFreshCombinedSnapshot(cachedView)) {
        tbody.innerHTML = cachedView.html.replace(/<span[^>]*>[\(?](?:\uCCB4\uACB0|\uC8FC\uBB38|\uC608\uC57D|\?\?)[\)?]<\/span>/g, "");
        const buyQtyEl = document.getElementById('combinedBuyQtyVal');
        const sellQtyEl = document.getElementById('combinedSellQtyVal');
        const pgEl = document.getElementById('combinedProgressVal');
        if (buyQtyEl && cachedView.buyQty !== undefined) buyQtyEl.textContent = Number(cachedView.buyQty).toLocaleString();
        if (sellQtyEl && cachedView.sellQty !== undefined) sellQtyEl.textContent = Number(cachedView.sellQty).toLocaleString();
        if (pgEl && cachedView.progress !== undefined) pgEl.textContent = cachedView.progress;
        return true;
      }
    } catch (e) { }
    return false;
  };

  // 매개변수가 없으면 lastBTResults에서 수집
  if (!allRawOrders) {
    const current = collectCurrentCombinedOrders();
    if (current.orders.length > 0) {
      allRawOrders = current.orders;
    } else {
      // 활성 슬롯 데이터가 아직 없을 때만 통합 주문표 스냅샷을 사용한다.
      try {
        const cached = cacheKey ? localStorage.getItem(cacheKey) : null;
        const parsed = cached ? JSON.parse(cached) : null;
        if (parsed && parsed.type === 'final' && Array.isArray(parsed.orders) && parsed.orders.length > 0 && isFreshCombinedSnapshot(parsed)) {
          allRawOrders = parsed.orders;
          alreadyCombined = true;
        } else if (parsed && parsed.type === 'raw' && Array.isArray(parsed.orders) && parsed.orders.length > 0 && isFreshCombinedSnapshot(parsed)) {
          allRawOrders = parsed.orders;
        } else if (Array.isArray(parsed) && parsed.length > 0 && isFreshCombinedSnapshot(parsed)) {
          allRawOrders = parsed;
        }
      } catch (e) { }
    }
  }

  // ⚠️ 수집/스냅샷 복원이 전부 비었을 때(신규 기기 첫 로그인 등) undefined인 채로
  //    아래 .map()에 도달하면 크래시가 나서 앱 초기화 전체가 끊긴다. 빈 배열로 안전 처리.
  if (!Array.isArray(allRawOrders)) allRawOrders = [];

  // 실제 주문 원본을 확보한 즉시 저장한다. 서버 동기화가 끝나는 시점까지 기다리지 않는다.
  if (cacheKey && Array.isArray(allRawOrders) && allRawOrders.length > 0 && !alreadyCombined) {
    try { localStorage.setItem(cacheKey, JSON.stringify({ type: 'raw', orders: allRawOrders })); } catch (e) { }
  }

  let finalCombinedOrders = allRawOrders;
  if (!alreadyCombined && typeof window.run_tungchigi_master === 'function') {
    // ℹ️ Clean up floating point precision errors to ensure '===' matches correctly in run_tungchigi_master.
    const sanitizedOrders = allRawOrders.map(o => {
      const copy = [...o];
      if (copy[2] !== undefined && copy[2] !== "" && !isNaN(copy[2])) {
        copy[2] = Math.round(parseFloat(copy[2]) * 100) / 100;
      }
      return copy;
    });
    finalCombinedOrders = window.run_tungchigi_master(sanitizedOrders);
  }

  if (!finalCombinedOrders || finalCombinedOrders.length === 0) {
    // 초기 로딩 중 빈 메모리 결과가 마지막 정상 주문표를 덮지 않게 한다.
    if (restoreRenderedView()) return;
    tbody.innerHTML = "<tr><td colspan='3' style='padding:20px; color:#64748b; text-align:center;'>통합 주문 내역이 없습니다</td></tr>";
    // ⚠️ 2026-07-31: BUY/SELL/PG 카운터도 같이 리셋한다 — 안 그러면 브로커를 바꿔 주문표가
    // 비어도 이전 브로커의 수량이 그대로 남아 있었다.
    const buyQtyElEmpty = document.getElementById('combinedBuyQtyVal');
    const sellQtyElEmpty = document.getElementById('combinedSellQtyVal');
    const pgElEmpty = document.getElementById('combinedProgressVal');
    if (buyQtyElEmpty) buyQtyElEmpty.textContent = "-";
    if (sellQtyElEmpty) sellQtyElEmpty.textContent = "-";
    if (pgElEmpty) pgElEmpty.textContent = "-";
    return;
  }

  let sortedOrders = [...finalCombinedOrders];
  const orderSortOrder = localStorage.getItem(`vtotal3_sort_order_${window.myUserId}`) || 'asc';
  sortedOrders.sort((a, b) => {
    let pA = parseFloat(a[2]) || 0;
    let pB = parseFloat(b[2]) || 0;
    return orderSortOrder === 'desc' ? (pB - pA) : (pA - pB);
  });

  const buyQty = sortedOrders.reduce((sum, o) => {
    const qty = Number(o?.[3] || 0) || 0;
    return sum + (o?.[0] === '매수' ? qty : 0);
  }, 0);
  const sellQty = sortedOrders.reduce((sum, o) => {
    const qty = Number(o?.[3] || 0) || 0;
    return sum + (o?.[0] === '매도' ? qty : 0);
  }, 0);

  window.__latestCombinedOrders = sortedOrders;

  tbody.innerHTML = sortedOrders.map(o => {
    const cls = o[0] === '매수' ? 'buy' : 'sell';
    const statusBadge = getOrderStatusBadgeMarkup(o);
    const sideText = ((o[1] === 'MOC' || o[1] === 'LOC') ? o[1] + o[0] : o[0]) + statusBadge;
    return `<tr><td class="${cls}" style="width:40%; text-align:center;">${sideText}</td><td class="${cls}" style="width:34%; text-align:center;">${Number(o[2]).toLocaleString(undefined, { minimumFractionDigits: 2 })}</td><td class="${cls}" style="width:26%; text-align:center;">${o[3]}주</td></tr>`;
  }).join('')
    // 📤 App3: 통합 주문 전송 버튼 (활성 브로커 키움 1 / 메리츠 2~6 / LS 7~12 기준)
    + (window.BrokerService && sortedOrders.length > 0 ? (() => {
      const activeBr = window.BrokerService.activeBroker;
      const isKiwoom = activeBr === 'kiwoom';
      const isMeritz = activeBr === 'meritz';
      const isMeritz2 = activeBr === 'meritz2';
      const brokerName = isKiwoom ? '키움' : (isMeritz ? '메리츠1' : (isMeritz2 ? '메리츠2' : 'LS'));
      const grad = isKiwoom ? '#f97316, #ea580c' : (isMeritz ? '#10b981, #059669' : (isMeritz2 ? '#06b6d4, #0284c7' : '#a855f7, #7e22ce'));
      return `<tr><td colspan="3" style="padding:8px 4px; text-align:center;">
        <button id="btnSubmitCombinedOrders" onclick="window.submitCombinedOrdersToBroker()"
          style="width:100%; padding:8px 10px; border:none; border-radius:8px; cursor:pointer;
                 background:linear-gradient(135deg, ${grad});
                 color:#fff; font-size:12px; font-weight:800; letter-spacing:0.2px; box-shadow:0 2px 6px rgba(0,0,0,0.3);">
          📤 ${brokerName} 통합주문 전송 (총 ${sortedOrders.length}건)
        </button>
      </td></tr>`;
    })() : '');

  // ⭐️ 통합 주문표 상단 및 일치확인 버튼 상태 갱신
  if (typeof updateCombinedOrderMatchStatus === 'function') {
    updateCombinedOrderMatchStatus();
  }

  const buyQtyEl = document.getElementById('combinedBuyQtyVal');
  const sellQtyEl = document.getElementById('combinedSellQtyVal');
  if (buyQtyEl) buyQtyEl.textContent = Number(buyQty).toLocaleString();
  if (sellQtyEl) sellQtyEl.textContent = Number(sellQty).toLocaleString();

  // ℹ️ Update the combined progress (PG) value representing the asset depletion percentage.
  const pgEl = document.getElementById('combinedProgressVal');
  let depletionVal = "0.0%";
  if (pgEl) {
    const combSummary = typeof window.calculateCombinedSummary === 'function' ? window.calculateCombinedSummary() : null;
    const baseDepVal = combSummary ? ((combSummary.depletion || 0) * 100).toFixed(1) + '%' : "0.0%";

    const activeSlotPgs = [];
    for (let i = 1; i <= window.MAX_SLOTS; i++) {
      if (window.isSlotActive(i) && (!window.BrokerService || window.BrokerService.isSlotForBroker(i))) {
        const slotRes = window.getBestResult(window.lastBTResults[i], i);
        const statusData = window.UI?.stats?.getDisplayStatusData ? window.UI.stats.getDisplayStatusData(slotRes, i) : null;
        let slotPgStr = "-";
        if (statusData && statusData.depletion !== undefined && statusData.depletion !== null) {
          slotPgStr = (Math.abs(Number(statusData.depletion || 0)) * 100).toFixed(1) + "%";
        }
        activeSlotPgs.push(slotPgStr);
      }
    }

    let slotPgsStr = "";
    if (activeSlotPgs.length > 0) {
      slotPgsStr = `<span class="stats-profit-rate" style="color: var(--text) !important; font-weight:700; margin-left: 2px;">(${activeSlotPgs.join(', ')})</span>`;
    }

    depletionVal = `${baseDepVal}${activeSlotPgs.length > 0 ? `(${activeSlotPgs.join(', ')})` : ''}`;
    pgEl.innerHTML = `<span style="color:#fbbf24 !important; font-weight:800;">${baseDepVal}</span>${slotPgsStr}`;
  }

  updateCombinedPerfRatesUI();
  // 마지막으로 실제 표시된 표를 계산 캐시와 분리해 보관한다.
  // 이 키는 런타임 임시 캐시 정리 대상이 아니므로 다음 시작 때 즉시 복원된다.
  if (viewCacheKey) {
    try {
      localStorage.setItem(viewCacheKey, JSON.stringify({
        html: tbody.innerHTML,
        buyQty,
        sellQty,
        progress: depletionVal,
        savedAt: Date.now(),
        sourceOrderDate: window.currentOrderDate || "",
        orderSignature: buildCombinedOrderSignature(sortedOrders, window.currentOrderDate || "")
      }));
    } catch (e) { }
  }
}

function renderOrderTableSlot(orders, slotNum) {
  const tbody = document.getElementById('orderBody' + slotNum);
  if (!tbody) return;
  // Keep the latest per-slot ticket for the REST submit button below.
  window.__slotOrdersForBroker = window.__slotOrdersForBroker || {};
  window.__slotOrdersForBroker[slotNum] = Array.isArray(orders) ? [...orders] : [];
  if (!orders || orders.length === 0) {
    tbody.innerHTML = "<tr><td colspan='3' style='padding:20px; color:#64748b;'>주문 없음</td></tr>";
    return;
  }

  let sortedOrders = [...orders];
  const orderSortOrder = localStorage.getItem(`vtotal3_sort_order_${window.myUserId}`) || 'asc';
  sortedOrders.sort((a, b) => {
    let pA = parseFloat(a[2]) || 0;
    let pB = parseFloat(b[2]) || 0;
    return orderSortOrder === 'desc' ? (pB - pA) : (pA - pB);
  });

  tbody.innerHTML = sortedOrders.map(o => {
    const cls = o[0] === '매수' ? 'buy' : 'sell';
    const statusBadge = getOrderStatusBadgeMarkup(o, slotNum);
    const sideText = ((o[1] === 'MOC' || o[1] === 'LOC') ? o[1] + o[0] : o[0]) + statusBadge;
    return `<tr><td class="${cls}" style="width:40%; text-align:center;">${sideText}</td><td class="${cls}" style="width:34%; text-align:center;">$${Number(o[2]).toLocaleString(undefined, { minimumFractionDigits: 2 })}</td><td class="${cls}" style="width:26%; text-align:center;">${o[3]}주</td></tr>`;
  }).join('')
    // 📤 App3: per-slot REST submit row (키움 슬롯1 / 메리츠 슬롯2~6 / LS 슬롯7~12 — BrokerService가 판정)
    // ⚠️ 이 버튼이 주문이 나가는 유일한 경로다. 비우면 주문 전송 수단이 사라진다.
    + (window.BrokerService ? (() => {
      const br = window.BrokerService.brokerForSlot(slotNum);
      const isKiwoom = br === 'kiwoom';
      const isMeritz = br === 'meritz';
      const isMeritz2 = br === 'meritz2';
      const brokerName = isKiwoom ? '키움' : (isMeritz ? '메리츠1' : (isMeritz2 ? '메리츠2' : 'LS'));
      const grad = isKiwoom ? '#f97316, #ea580c' : (isMeritz ? '#10b981, #059669' : (isMeritz2 ? '#06b6d4, #0284c7' : '#a855f7, #7e22ce'));
      return `<tr><td colspan="3" style="padding:6px 4px; text-align:center;">
        <button onclick="window.submitSlotOrdersToBroker(${slotNum})"
          style="width:100%; padding:6px 8px; border:none; border-radius:6px; cursor:pointer;
                 background:linear-gradient(135deg, ${grad});
                 color:#fff; font-size:11px; font-weight:800; letter-spacing:0.2px;">
          📤 ${brokerName} 슬롯${slotNum} 주문전송
        </button>
      </td></tr>`;
    })() : '');
}

function renderOrderViewSlot(res, slotNum) {
  if (!res) {
    renderOrderTableSlot([], slotNum);
    window.UI?.holdings?.renderTableSlot?.([], "", slotNum);
    const nameEl = document.getElementById('orderSlot' + slotNum + 'Name');
    if (nameEl) nameEl.innerHTML = "";
    const holdingsNameEl = document.getElementById('holdingsSlot' + slotNum + 'Name');
    if (holdingsNameEl) holdingsNameEl.innerHTML = "";
    const elTier = document.getElementById('tierCountVal' + slotNum);
    const elMode = document.getElementById('modeCountVal' + slotNum);
    const elWeight = document.getElementById('weightCountVal' + slotNum);
    const elQty = document.getElementById('qtyCountVal' + slotNum);
    const elPg = document.getElementById('progressVal' + slotNum);
    if (elTier) elTier.innerText = "-";
    if (elMode) elMode.innerText = "-";
    if (elWeight) elWeight.innerText = "-";
    if (elQty) elQty.innerText = "-";
    if (elPg) elPg.innerText = "-";
    refreshOrderViewUI();
    return;
  }

  renderOrderTableSlot(res.orders, slotNum);
  window.UI?.holdings?.renderTableSlot?.(res.inv || [], res.currentStrat, slotNum);

  // ℹ️ Append the ticker name (e.g. SOXL) to the strategy name in the header
  const ticker = window.slotConfigs[slotNum]?.basics?.ticker || "";
  const tickerSuffix = ticker ? ` (${ticker})` : "";

  const nameEl = document.getElementById('orderSlot' + slotNum + 'Name');
  if (nameEl) nameEl.innerHTML = window.formatStrategyNameWithSmallParentheses(res.currentStrat || "") + tickerSuffix;
  const holdingsNameEl = document.getElementById('holdingsSlot' + slotNum + 'Name');
  if (holdingsNameEl) holdingsNameEl.innerHTML = window.formatStrategyNameWithSmallParentheses(res.currentStrat || "") + tickerSuffix;

  const modeMap = { 'Middle': 'Mid1', 'Middle2': 'Mid2', 'Middle3': 'Mid3', 'SF': 'SF', 'AG': 'AG' };
  const elTier = document.getElementById('tierCountVal' + slotNum);
  const elMode = document.getElementById('modeCountVal' + slotNum);
  const elWeight = document.getElementById('weightCountVal' + slotNum);
  const elQty = document.getElementById('qtyCountVal' + slotNum);

  const t = res.nextOrderInfo?.tier ?? res.currentT ?? '-';
  const rawMode = res.nextOrderInfo?.mode ?? res.currentM ?? '-';
  const m = modeMap[rawMode] || rawMode || '-';
  const rawW = res.nextOrderInfo?.weight ?? res.currentW ?? '-';
  let w = '-';
  if (rawW !== '-' && rawW !== null && rawW !== undefined && rawW !== '') {
    w = typeof rawW === 'number' ? rawW + '%' : (String(rawW).includes('%') ? rawW : rawW + '%');
  }
  const q = res.nextOrderInfo?.qty ?? res.currentQ ?? '-';

  if (elTier) elTier.innerText = (t !== '' && t !== undefined) ? t : '-';
  if (elMode) elMode.innerText = (m !== '' && m !== undefined) ? m : '-';
  if (elWeight) elWeight.innerText = w;
  if (elQty) elQty.innerText = (q !== '' && q !== undefined) ? q : '-';

  const elPg = document.getElementById('progressVal' + slotNum);
  if (elPg) {
    let slotPgVal = "-";
    const statusData = window.UI?.stats?.getDisplayStatusData ? window.UI.stats.getDisplayStatusData(res, slotNum) : null;
    if (statusData && statusData.depletion !== undefined && statusData.depletion !== null) {
      const rawDep = Number(statusData.depletion || 0);
      slotPgVal = (Math.abs(rawDep) * 100).toFixed(1) + "%";
    }
    elPg.innerText = slotPgVal;
  }

  const rawOrderDate = res.orderDateStr || "";
  const orderDate = window.dateHelpers?.getTargetOrderDate ? window.dateHelpers.getTargetOrderDate(rawOrderDate) : rawOrderDate;
  if (!window.currentOrderDate || (window.BrokerService && window.BrokerService.isSlotForBroker(slotNum))) window.currentOrderDate = orderDate;
  refreshOrderViewUI();
}

function refreshOrderViewUI() {
  if (typeof refreshOrderStatusCache === 'function' && Date.now() - (window.orderStatusCache?.lastUpdated || 0) > 60000) {
    refreshOrderStatusCache();
  }
  const date1 = window.lastBTResults[1]?.orderDateStr || window.currentOrderDate || "";
  const currentCombined = collectCurrentCombinedOrders();

  for (let i = 1; i <= window.MAX_SLOTS; i++) {
    if (window.isSlotActive(i)) {
      const v = document.getElementById('orderView' + i);
      const f = document.getElementById('tierFooter' + i);
      if (v) v.style.display = 'block';
      if (f) f.style.display = 'flex';
    }
  }

  // 슬롯 전체의 가시성(display: flex/none) 일괄 갱신
  if (typeof window.updateSlotsVisibility === 'function') {
    window.updateSlotsVisibility();
  }

  const dualContainer = document.getElementById('dualOrderContainer');
  const orderTitle = document.getElementById('orderTitle');

  if (dualContainer) dualContainer.style.display = 'flex';

  const co = document.getElementById('combinedOrderView');
  const cf = document.getElementById('combinedTierFooter');
  if (co) co.style.display = 'block';
  if (cf) cf.style.display = 'flex';

  // 1fr/40px 동적 min-width 조정을 위해 클래스 적용
  const grid = document.getElementById('mainGrid');
  if (grid) {
    grid.classList.add('order-view-active');
  }

  // 주문표일치 / 시트일치 버튼 제어: 주문표 패널 표시 시 활성화
  document.querySelectorAll('#btnOrderCompare, #btnOrderCompareInOrder').forEach(btn => {
    btn.style.display = 'flex';
  });
  document.querySelectorAll('#btnSheetVerify, #btnSheetVerifyInOrder').forEach(btn => {
    btn.style.display = 'flex';
  });

  // 확대 아이콘 제어: 보유현황 모드(!window.isOrderView)일 때는 전체적으로 숨김
  const btnExpand = document.getElementById('btnExpandOrder');
  if (btnExpand) {
    if (!window.isOrderView) {
      btnExpand.style.display = 'none';
    } else {
      btnExpand.style.display = '';
    }
  }

  const currentUserId = window.myUserId || localStorage.getItem('vtotal3_id') || '';
  const combinedMode = localStorage.getItem(`vtotal3_combined_mode_${currentUserId}`) || 'combined';

  // 통합 주문표 제목은 티커/오류 상태와 관계없이 동일하게 표시한다.
  // 티커 불일치 오류는 주문표 본문에서 별도로 안내한다.
  const combinedPanelTitleEl = document.getElementById('combinedOrderPanelTitle');
  if (combinedPanelTitleEl) {
    combinedPanelTitleEl.textContent = "통합 주문표";
  }

  if (combinedMode === 'combined') {
    if (window.isOrderView) {
      if (typeof window.UI.order.renderCombinedOrderBook === 'function') {
        window.UI.order.renderCombinedOrderBook(currentCombined.orders.length > 0 ? currentCombined.orders : undefined, false);
      }
    } else {
      if (window.showIndividualHoldings) {
        for (let i = 1; i <= window.MAX_SLOTS; i++) {
          if (window.isSlotActive(i) && window.lastBTResults[i]) {
            if (typeof window.UI.holdings.renderTableSlot === 'function') {
              window.UI.holdings.renderTableSlot(window.lastBTResults[i].inv || [], window.lastBTResults[i].currentStrat, i);
            }
          }
        }
      } else {
        if (typeof window.UI.holdings.renderCombinedHoldings === 'function') {
          window.UI.holdings.renderCombinedHoldings();
        }
      }
    }
  } else if (combinedMode === 'combined_normal') {
    // 통합+일반 모드
    if (window.isOrderView) {
      if (typeof window.UI.order.renderCombinedOrderBook === 'function') {
        window.UI.order.renderCombinedOrderBook(currentCombined.orders.length > 0 ? currentCombined.orders : undefined, false);
      }
    } else {
      if (window.showIndividualHoldings) {
        for (let i = 1; i <= window.MAX_SLOTS; i++) {
          if (window.isSlotActive(i) && window.lastBTResults[i]) {
            if (typeof window.UI.holdings.renderTableSlot === 'function') {
              window.UI.holdings.renderTableSlot(window.lastBTResults[i].inv || [], window.lastBTResults[i].currentStrat, i);
            }
          }
        }
      } else {
        if (typeof window.UI.holdings.renderCombinedHoldings === 'function') {
          window.UI.holdings.renderCombinedHoldings();
        }
      }
    }
  } else {
    // 일반 모드
    if (window.isOrderView) {
      // 일반 모드일 때는 굳이 통합 주문표 렌더링을 하지 않아도 됨
    } else {
      if (window.showIndividualHoldings) {
        for (let i = 1; i <= window.MAX_SLOTS; i++) {
          if (window.isSlotActive(i) && window.lastBTResults[i]) {
            if (typeof window.UI.holdings.renderTableSlot === 'function') {
              window.UI.holdings.renderTableSlot(window.lastBTResults[i].inv || [], window.lastBTResults[i].currentStrat, i);
            }
          }
        }
      } else {
        if (typeof window.UI.holdings.renderCombinedHoldings === 'function') {
          window.UI.holdings.renderCombinedHoldings();
        }
      }
    }
  }

  // ⭐️ orderTitle 강제 덮어쓰기 로직을 전면 제거하고, 
  // 대신 window.UI.toggles.updateOrderHeaderUI() 가 헤더 타이틀 및 랭킹/설정 버튼 상태를 전담 통제하도록 위임합니다.
  if (window.UI?.toggles?.updateOrderHeaderUI) {
    window.UI.toggles.updateOrderHeaderUI();
  }
}

// 글로벌 window.UI에 등록
if (!window.UI) window.UI = {};
if (!window.UI.order) window.UI.order = {};
window.UI.order.renderCombinedOrderBook = renderCombinedOrderBook;
window.UI.order.renderOrderTableSlot = renderOrderTableSlot;
window.UI.order.renderOrderViewSlot = renderOrderViewSlot;
window.UI.order.refreshOrderViewUI = refreshOrderViewUI;

function updateCombinedPerfRatesUI() {
  const container = document.getElementById('combinedPerfRatesGroup');
  if (!container) return;

  const grid = document.getElementById('mainGrid');
  const currentMode = localStorage.getItem(`vtotal3_combined_mode_${window.myUserId}`) || 'combined';
  const isExpanded = grid ? grid.classList.contains('order-expanded') : false;
  const isOrderView = window.isOrderView !== false;
  const isStatsMode = window.isStatsMode === true;

  // 통합 주문표 화면에서 확장일 때만 표시하고, 통합+일반 주문표나 일반 주문표에서는 숨김
  const shouldShow = (currentMode === 'combined') && isExpanded && isOrderView && !isStatsMode;

  if (!shouldShow) {
    container.style.display = 'none';
    return;
  }

  container.style.display = 'flex';

  if (typeof window.calculateChartRatesDataEngine === 'function') {
    window.calculateChartRatesDataEngine();
  } else if (!window._isUpdatingChartRates && typeof window.updateChartRatesDisplay === 'function') {
    window.updateChartRatesDisplay();
  }
  let rates = window.chartRatesData;

  const getColor = (val) => {
    if (val > 0) return '#3b82f6'; // +면 파란색
    if (val < 0) return '#ef4444'; // -면 빨간색
    return 'var(--text)'; // 0이면 기본 색상
  };

  const formatProfitWithRateHtml = (profit, rate) => {
    const isKRW = window.isCurrencyKRW === true;
    const fx = isKRW ? (window.currentFXRate || 1450) : 1;
    const absP = Math.abs(profit);
    const signP = profit < 0 ? '-' : '';
    const moneyStr = isKRW
      ? signP + Math.round(absP * fx / 10000).toLocaleString() + '만'
      : signP + '$' + Math.round(absP).toLocaleString();
    const rateStr = rate.toFixed(1) + '%';
    const colorVal = getColor(rate);
    return `<span style="color:var(--text) !important; font-weight:700;">${moneyStr}</span><span style="color:${colorVal} !important; font-weight:800;">(${rateStr})</span>`;
  };

  const applyHtml = (el, htmlStr) => {
    if (!el) return;
    el.innerHTML = htmlStr;
  };

  const yRate = rates ? Number(rates.y || 0) : 0;
  const mRate = rates ? Number(rates.m || 0) : 0;
  const dRate = rates ? Number(rates.d || 0) : 0;
  const ddRate = rates ? Number(rates.dd || 0) : 0;

  const yProfit = rates ? Number(rates.yProfit || 0) : 0;
  const mProfit = rates ? Number(rates.mProfit || 0) : 0;
  const dProfit = rates ? Number(rates.dProfit || 0) : 0;

  let ddFormattedStr = ddRate.toFixed(1) + '%';
  if (Math.abs(ddRate) < 0.05) ddFormattedStr = '0.0%';
  const ddColor = getColor(ddRate);
  const ddHtml = `<span style="color:${ddColor} !important; font-weight:800;">${ddFormattedStr}</span>`;

  const yEl = document.getElementById('combinedYVal');
  const mEl = document.getElementById('combinedMVal');
  const dEl = document.getElementById('combinedDVal');
  const ddEl = document.getElementById('combinedDDVal');

  applyHtml(yEl, formatProfitWithRateHtml(yProfit, yRate));
  applyHtml(mEl, formatProfitWithRateHtml(mProfit, mRate));
  applyHtml(dEl, formatProfitWithRateHtml(dProfit, dRate));
  applyHtml(ddEl, ddHtml);
}

// App 3: submit one slot's whole order ticket to the broker proxy (kiwoom/LS by slot range).
// Order row shape: [side('매수'|'매도'), type(''|'LOC'|'MOC'), price, qty]
window.submitSlotOrdersToBroker = async function (slotNum) {
  const orders = (window.__slotOrdersForBroker || {})[slotNum] || [];
  if (!orders.length) { alert("전송할 주문이 없습니다."); return; }
  if (!window.BrokerService) { alert("BrokerService가 로드되지 않았습니다."); return; }

  const symbol = window.slotConfigs?.[slotNum]?.basics?.ticker || "";
  if (!symbol) { alert("슬롯 티커를 찾을 수 없습니다. 설정을 확인하세요."); return; }

  // ⚠️ 실제 발주 브로커 결정 — BrokerService.brokerForSlot이 단일 진실 공급원이다.
  //    서버(broker3-proxy의 sanitizeOrders3)도 slot 번호로 같은 판정을 하므로 경계가 어긋나면
  //    화면과 다른 계좌로 주문이 나간다.
  const broker = window.BrokerService.brokerForSlot(slotNum);
  if (!broker) { alert(`유효하지 않은 슬롯(${slotNum})입니다.`); return; }
  const brokerLabel = broker === "kiwoom" ? "키움" : (broker === "meritz" ? "메리츠1증권" : (broker === "meritz2" ? "메리츠2증권" : "LS증권"));

  // 실전/모의를 주문 직전에 서버에서 확인해 팝업에 명시한다.
  // 실전이면 이 확인 팝업이 유일한 안전장치이므로(자동주문 스케줄러 없음) 문구를 강하게.
  let modeLine = "";
  try {
    const st = await window.BrokerService.keyStatus(broker);
    if (st && st.success !== false) {
      if (!st.hasKey && !st.registered) {
        alert(`[${brokerLabel}] API 키가 등록되지 않았습니다.\n설정 → 🔐 브로커 API 키에서 먼저 등록하세요.`);
        return;
      }
      modeLine = String(st.paperMode) === "1"
        ? "🟡 모의투자 — 실제 체결되지 않습니다\n\n"
        : "🔴 실전 계좌 — 실제로 체결되어 돈이 나갑니다\n\n";
    }
  } catch (e) { modeLine = "⚠️ 실전/모의 확인 실패 — 실전일 수 있습니다\n\n"; }

  const totalUsd = orders.reduce((s, o) => s + (Number(o[2]) || 0) * (Number(o[3]) || 0), 0);
  const summary = orders.map(o =>
    `${o[0]}${o[1] ? `(${o[1]})` : ""} ${symbol} ${o[3]}주 @ $${Number(o[2]).toFixed(2)}`).join("\n");
  if (!confirm(`${modeLine}[${brokerLabel}] 슬롯${slotNum} 주문 ${orders.length}건 전송\n총 체결금액(예상): $${totalUsd.toLocaleString(undefined, { minimumFractionDigits: 2 })}\n\n${summary}\n\n전송하시겠습니까?`)) return;

  const results = [];
  for (const o of orders) {
    const side = o[0] === '매수' ? 'BUY' : 'SELL';
    try {
      const res = await window.BrokerService.sendOverseasOrder({
        slot: slotNum, symbol, qty: Number(o[3]) || 0,
        price: Number(o[2]) || 0, side, ordType: o[1] || ""
      });
      results.push(`${side} $${Number(o[2]).toFixed(2)} x${o[3]} → ${res && res.success ? "✅ " + (res.message || "OK") : "❌ " + (res && (res.error || res.message) || "실패")}`);
    } catch (e) {
      results.push(`${side} $${Number(o[2]).toFixed(2)} x${o[3]} → ❌ ${e.message}`);
    }
  }
  alert(`[${brokerLabel}] 슬롯${slotNum} 전송 결과\n\n` + results.join("\n"));
};


// ⭐️ [단일 진실 공급원 SSOT] 홈 화면과 수동 대조 모달이 100% 동일하게 공유하는 주문 대조 평가 엔진
window.getCombinedOrderEvaluationData = function() {
  const cache = window.orderStatusCache || {};
  const currentPhase = typeof nyMarketPhaseForOrderCompare === 'function' ? nyMarketPhaseForOrderCompare() : 'reserved';
  const isBrokerPhase = currentPhase === 'order' || currentPhase === 'closed';
  const isClosedPhase = currentPhase === 'closed';
  const activeBr = window.BrokerService ? window.BrokerService.activeBroker : 'kiwoom';
  const symbol = getSoleActiveTicker() || 'SOXL';
  const compareDates = typeof brokerCompareDateSet === 'function' ? brokerCompareDateSet() : new Set();
  
  const tungFn = typeof window.run_tungchigi_master === 'function' ? window.run_tungchigi_master : (typeof combineOrders === 'function' ? combineOrders : null);

  // 1. KST Time offsets & Dynamic User Order Time
  const now = new Date();
  const nowEtStr = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit" }).format(now);
  const nowKstStr = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", hour12: false, hour: "2-digit" }).format(now);
  const diffHours = (Number(nowKstStr) - Number(nowEtStr) + 24) % 24;

  const userId = window.myUserId || localStorage.getItem('vtotal3_id') || '';
  const orderTimeKst = (userId && localStorage.getItem(`vtotal3_order_time_${userId}`)) || "21:00";
  const [okh, okm] = orderTimeKst.split(":").map(Number);
  const orderNyMins = (((okh || 0) * 60 + (okm || 0)) - diffHours * 60 + 24 * 60) % (24 * 60);
  const orderNyH = Math.floor(orderNyMins / 60);
  const orderNyM = orderNyMins % 60;
  const nyOrderTimeStr = `${String(orderNyH).padStart(2, '0')}:${String(orderNyM).padStart(2, '0')}`;

  const fmtTime = (h, m) => `${String((h + diffHours) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const kstOrderStr = `${orderTimeKst} ~ ${fmtTime(16, 0)}`;
  const kstClosedStr = `${fmtTime(16, 0)} ~ ${fmtTime(17, 20)}`;
  const kstReservedStr = `${fmtTime(17, 20)} ~ ${orderTimeKst}`;

  // ⭐️ [앱 초기 로딩 가드] 모든 활성 슬롯의 백테스트가 완료되었는지 확인
  let anyActiveSlotPending = false;
  for (let s = 1; s <= (window.MAX_SLOTS || 12); s++) {
    const isActive = typeof window.isSlotActive === "function" ? window.isSlotActive(s) : true;
    const conf = window.slotConfigs ? window.slotConfigs[s] : null;
    if (isActive && conf && conf.basics && conf.basics.strategy && conf.basics.strategy !== "정지" && conf.basics.strategy !== "-- 선택 안 함 --") {
      if (!window.lastBTResults || !window.lastBTResults[s]) {
        anyActiveSlotPending = true;
        break;
      }
    }
  }

  // 2. App Orders (앱 통합 주문표)
  let appRaw = [];
  let appCombined = [];
  if (!anyActiveSlotPending && typeof collectCurrentCombinedOrders === 'function') {
    appRaw = collectCurrentCombinedOrders().orders || [];
    try {
      const sanitizedApp = appRaw.map(o => {
        const c = [...o];
        if (c[2] !== undefined && c[2] !== '' && !isNaN(c[2])) c[2] = Math.round(parseFloat(c[2]) * 100) / 100;
        return c;
      });
      appCombined = tungFn ? tungFn(sanitizedApp) : sanitizedApp;
    } catch(e) {
      appCombined = appRaw;
    }
  }
  const appMap = {};
  (appCombined || []).forEach(o => {
    const s = (o[0] === '매수' || o[0] === 'buy') ? 'buy' : 'sell';
    const t = String(o[1] || '').toUpperCase() === 'MOC' ? 'MOC' : 'LOC';
    const p = t === 'MOC' ? '0.00' : Number(o[2]).toFixed(2);
    appMap[`${s}|${t}|${p}`] = (appMap[`${s}|${t}|${p}`] || 0) + Number(o[3]);
  });

  // 3. VM Orders (VM 통합 주문표)
  const vmRawOrders = (Array.isArray(cache.vmOrders) ? cache.vmOrders : []).filter(v => {
    if (!v) return false;
    const b = v.broker || (window.BrokerService ? window.BrokerService.brokerForSlot(v.slot) : (Number(v.slot) <= 5 ? 'meritz' : (Number(v.slot) === 6 ? 'meritz2' : (Number(v.slot) <= 11 ? 'ls' : 'kiwoom'))));
    return b === activeBr;
  });
  let vmCombined = [];
  try {
    const rawTuples = vmRawOrders.map(row => [
      normalizeOrderSide(row?.side || row?.orderSide || row[0]) === 'buy' ? '매수' : '매도',
      normalizeOrderType(row?.ordType || row?.orderType || row[1]) === 'MOC' ? 'MOC' : 'LOC',
      (row && row.price !== undefined) ? row.price : (row ? row[2] : 0),
      (row && row.qty !== undefined) ? row.qty : (row ? row[3] : 0)
    ]);
    vmCombined = tungFn ? tungFn(rawTuples.map(o => { const c=[...o]; if(c[2]!==undefined && c[2]!=="") c[2]=Math.round(parseFloat(c[2])*100)/100; return c; })) : rawTuples;
  } catch(e) {
    vmCombined = vmRawOrders.map(row => [
      normalizeOrderSide(row?.side || row?.orderSide || row[0]) === 'buy' ? '매수' : '매도',
      normalizeOrderType(row?.ordType || row?.orderType || row[1]) === 'MOC' ? 'MOC' : 'LOC',
      (row && row.price !== undefined) ? row.price : (row ? row[2] : 0),
      (row && row.qty !== undefined) ? row.qty : (row ? row[3] : 0)
    ]);
  }
  const vmMap = {};
  (vmCombined || []).forEach(o => {
    const s = (o[0] === '매수' || o[0] === 'buy') ? 'buy' : 'sell';
    const t = String(o[1] || '').toUpperCase() === 'MOC' ? 'MOC' : 'LOC';
    const p = t === 'MOC' ? '0.00' : Number(o[2]).toFixed(2);
    vmMap[`${s}|${t}|${p}`] = (vmMap[`${s}|${t}|${p}`] || 0) + Number(o[3]);
  });

  // 4. Broker Orders (증권사 주문/체결)
  const unfilled = Array.isArray(cache.unfilledOrders) ? cache.unfilledOrders : [];
  const fills = Array.isArray(cache.filledOrders) ? cache.filledOrders : [];
  const filterRow = (row) => {
    if (!row) return false;
    if (row.broker && String(row.broker).toLowerCase() !== activeBr) return false;
    const rowSym = brokerOrderSymbol(row);
    if (symbol && rowSym && rowSym !== symbol) return false;
    const rowDate = normalizeBrokerOrderDate(row);
    if (rowDate && compareDates.size > 0 && !compareDates.has(rowDate)) return false;
    return true;
  };
  const activeUnfilled = unfilled.filter(filterRow);
  const activeFilled = fills.filter(filterRow);

  const fillPriceMap = {};
  const fillQtyMap = {};
  const brMap = {};

  if (isBrokerPhase) {
    if (isClosedPhase) {
      // ⭐️ 장마감 체결시간대: 실제 체결 데이터와 매칭
      const filledBuys = activeFilled.filter(f => {
        const s = normalizeOrderSide(f.side || f.orderSide || f.ordSide || f.bsnTp || f.OrdPtnCode);
        return s === 'buy';
      });
      const filledSells = activeFilled.filter(f => {
        const s = normalizeOrderSide(f.side || f.orderSide || f.ordSide || f.bsnTp || f.OrdPtnCode);
        return s === 'sell';
      });

      let remainingBuyFills = [...filledBuys];
      let remainingSellFills = [...filledSells];

      const allOrderKeys = Array.from(new Set([...Object.keys(appMap), ...Object.keys(vmMap)]));
      allOrderKeys.forEach(k => {
        const parts = k.split('|');
        const side = parts[0];
        const ordType = parts[1];
        const orderPrc = parseFloat(parts[2]) || 0;
        const targetQty = Math.max(appMap[k] || 0, vmMap[k] || 0);

        if (side === 'buy') {
          if (remainingBuyFills.length > 0) {
            // 체결내역에서 매칭
            const f = remainingBuyFills[0];
            const fQty = Number(f.filledQty || f.qty) || 0;
            const fPrice = parseFloat(f.price || f.cntr_price || f.ord_uv) || 0;
            if (fQty > 0) {
              fillQtyMap[k] = fQty;
              fillPriceMap[k] = fPrice;
              brMap[k] = fQty;
            }
          }
        } else if (side === 'sell') {
          if (remainingSellFills.length > 0) {
            const f = remainingSellFills[0];
            const fQty = Number(f.filledQty || f.qty) || 0;
            const fPrice = parseFloat(f.price || f.cntr_price || f.ord_uv) || 0;
            if (fQty > 0) {
              fillQtyMap[k] = fQty;
              fillPriceMap[k] = fPrice;
              brMap[k] = fQty;
            }
          }
        }
      });

      // ⭐️ 증권사 체결 실시간 TR 조회가 생략되었거나 비어있을 때, VM의 장종료 체결 판정(marketCloseResult) 보고서 우선 활용
      if (remainingBuyFills.length === 0 && remainingSellFills.length === 0 && cache.marketCloseResult) {
        const todayYmd = typeof nyTodayStr === 'function' ? nyTodayStr().replace(/[^0-9]/g, '') : '';
        if (String(cache.marketCloseResult.date || '').replace(/[^0-9]/g, '') === todayYmd) {
          const details = cache.marketCloseResult.report?.details || [];
          const activeDetails = details.filter(r => {
            if (!r) return false;
            const b = r.broker || (window.BrokerService ? window.BrokerService.brokerForSlot(r.slot) : (Number(r.slot) <= 5 ? 'meritz' : (Number(r.slot) === 6 ? 'meritz2' : (Number(r.slot) <= 11 ? 'ls' : 'kiwoom'))));
            return b === activeBr;
          });
          activeDetails.forEach(item => {
            const s = normalizeOrderSide(item.side || item.sideKo);
            const t = normalizeOrderType(item.ordType);
            const p = t === 'MOC' ? '0.00' : Number(item.price || 0).toFixed(2);
            const fQty = Number(item.filledQty || 0);
            const fPrice = Number(item.fillPrice || item.price || 0);
            const k = `${s}|${t}|${p}`;
            if (fQty > 0) {
              fillQtyMap[k] = fQty;
              fillPriceMap[k] = fPrice;
              brMap[k] = fQty;
            }
          });
        }
      }
    } else {
      // ⭐️ 주문시간에는 미체결 주문내역만 대조 (체결된 건 제외)
      let allBrokerOrders = [...activeUnfilled];

      // ⭐️ 증권사 미체결 실시간 TR 조회가 생략되었거나 비어있을 때, VM의 자동주문 원장 대조(executed) 보고서 우선 활용
      if (allBrokerOrders.length === 0 && cache.executed) {
        const todayYmd = typeof nyTodayStr === 'function' ? nyTodayStr().replace(/[^0-9]/g, '') : '';
        if (String(cache.executed.date || '').replace(/[^0-9]/g, '') === todayYmd) {
          const list = (cache.executed.report && Array.isArray(cache.executed.report.details))
            ? cache.executed.report.details
            : (Array.isArray(cache.executed.results) ? cache.executed.results : []);
          const activeList = list.filter(r => {
            if (!r) return false;
            const b = r.broker || (window.BrokerService ? window.BrokerService.brokerForSlot(r.slot) : (Number(r.slot) <= 5 ? 'meritz' : (Number(r.slot) === 6 ? 'meritz2' : (Number(r.slot) <= 11 ? 'ls' : 'kiwoom'))));
            if (b !== activeBr) return false;
            // ⚠️ FAILED(발주 실패/증권사 거부) 건은 증권사 미체결 목록에 포함시키지 않음 (포함 시 실패 주문이 일치로 오판됨)
            if (r.status === 'FAILED' || r.error) return false;
            return true;
          });
          allBrokerOrders = activeList.map(item => ({
            ...item,
            side: item.side || item.sideKo,
            ordType: item.ordType || item.orderType,
            price: item.price,
            qty: item.qty || item.expQty,
            broker: activeBr,
            orderId: item.orderId
          }));
        }
      }

      try {
        const rawTuples = allBrokerOrders.map(row => {
          const rawSide = normalizeOrderSide(row?.side || row?.orderSide || row?.ordSide || row?.bsnTp || row?.OrdPtnCode);
          const rawPrice = brokerOrderPrice(row);
          let rawType = normalizeOrderType(row?.ordType || row?.orderType || row?.type || row?.trde_tp || row?.OrdprcPtnCode, rawSide, rawPrice);
          if (rawType !== 'MOC') rawType = 'LOC';
          return [
            rawSide === 'buy' ? '매수' : '매도',
            rawType,
            rawPrice,
            brokerOrderQty(row)
          ];
        });
        const brokerCombined = tungFn ? tungFn(rawTuples.map(o => { const c=[...o]; if(c[2]!==undefined && c[2]!=="") c[2]=Math.round(parseFloat(c[2])*100)/100; return c; })) : rawTuples;
        (brokerCombined || []).forEach(o => {
          const s = (o[0] === '매수' || o[0] === 'buy') ? 'buy' : 'sell';
          const t = String(o[1] || '').toUpperCase() === 'MOC' ? 'MOC' : 'LOC';
          const p = t === 'MOC' ? '0.00' : Number(o[2]).toFixed(2);
          brMap[`${s}|${t}|${p}`] = (brMap[`${s}|${t}|${p}`] || 0) + Number(o[3]);
        });
      } catch(e) {}
    }
  }

  // 5. Keys & Match Evaluation
  const allKeys = Array.from(new Set([...Object.keys(appMap), ...Object.keys(vmMap), ...(isBrokerPhase && !isClosedPhase ? Object.keys(brMap) : [])]));
  let isAllMatched = true;

  if (allKeys.length === 0) {
    isAllMatched = true;
  } else {
    allKeys.forEach(k => {
      const vQty = vmMap[k] || 0;
      const aQty = appMap[k] || 0;
      if (isClosedPhase) {
        // 체결시간대: VM과 앱 주문표가 같으면 일치 (LOC 체결여부는 보유현황/매도내역에서 증명)
        if (vQty !== aQty) isAllMatched = false;
      } else if (isBrokerPhase) {
        // 장중: VM == 앱 == 증권사호가창
        const bQty = brMap[k] || 0;
        if (vQty !== aQty || aQty !== bQty) isAllMatched = false;
      } else {
        // 예약시간: VM == 앱
        if (vQty !== aQty) isAllMatched = false;
      }
    });
  }

  // ⭐️ 휴장일 판정: 오늘이 주말/공휴일(휴장)이거나, 주문표 대상 거래일(orderTableDateStr)이 휴장일인 경우
  const todayClosed = isUSMarketClosedToday();
  const targetOrderDate = orderTableDateStr();
  const targetHolidayInfo = isUSMarketClosedForOrder(targetOrderDate);
  const holidayInfo = todayClosed.isClosed ? todayClosed : targetHolidayInfo;
  const isHoliday = todayClosed.isClosed || targetHolidayInfo.isClosed;

  return {
    cache,
    currentPhase,
    isBrokerPhase,
    isClosedPhase,
    activeBr,
    symbol,
    kstOrderStr,
    kstClosedStr,
    kstReservedStr,
    nyOrderTimeStr,
    appMap,
    vmMap,
    brMap,
    fillPriceMap,
    fillQtyMap,
    allKeys,
    isAllMatched,
    holidayInfo,
    isHoliday,
    isPendingCalculation: anyActiveSlotPending
  };
};

window.closeOrderCompareModal = function() {
  if (window._orderCompareModalTimer) {
    clearInterval(window._orderCompareModalTimer);
    window._orderCompareModalTimer = null;
  }
  const existing = document.getElementById('orderCompareManualModal');
  if (existing) existing.remove();
};

window.updateOrderCompareModalDOM = function() {
  const modal = document.getElementById('orderCompareManualModal');
  if (!modal) return;

  const evalData = typeof window.getCombinedOrderEvaluationData === 'function'
    ? window.getCombinedOrderEvaluationData()
    : null;
  if (!evalData) return;

  const {
    cache,
    currentPhase,
    isBrokerPhase,
    isClosedPhase,
    kstOrderStr,
    kstClosedStr,
    kstReservedStr,
    appMap,
    vmMap,
    brMap,
    fillPriceMap,
    fillQtyMap,
    allKeys,
    isAllMatched,
    holidayInfo,
    isHoliday,
    isPendingCalculation
  } = evalData;

  const isVmReady = !!cache.vmOrdersChecked;
  const isBrokerReady = (isHoliday || !isBrokerPhase) ? true : !!cache.brokerOrdersChecked;
  const isDataReady = isVmReady && isBrokerReady && !cache.isLoading && !isPendingCalculation;

  let tbodyHtml = '';
  const colSpanCount = isClosedPhase ? 6 : 5;

  if (!isDataReady) {
    let loadingMsg = "⏳ 증권사/VM 데이터를 확인 중입니다... (잠시 후 자동 갱신됩니다)";
    if (isPendingCalculation) {
      loadingMsg = "⏳ 앱에서 슬롯별 주문표를 계산 중입니다... (잠시 후 자동 갱신됩니다)";
    }
    tbodyHtml = `<tr><td colspan="${colSpanCount}" style="padding:16px; color:#f59e0b; font-size:12px; text-align:center; font-weight:bold;">${loadingMsg}</td></tr>`;
  } else if (allKeys.length === 0) {
    tbodyHtml = `<tr><td colspan="${colSpanCount}" style="padding:16px; color:var(--text-muted, #94a3b8); font-size:12px; text-align:center;">비교할 주문 내역이 없습니다.</td></tr>`;
  } else {
    allKeys.forEach(k => {
      const parts = k.split('|');
      const sideStr = parts[0] === 'buy' ? '<span style="color:#ef4444">매수</span>' : '<span style="color:#3b82f6">매도</span>';
      const priceDisplay = parts[1] === 'MOC' ? '<span style="font-size:11px; color:var(--text-muted);">시장가</span>' : '$' + Number(parts[2]).toFixed(2);
      const label = `${parts[1]} ${sideStr} ${priceDisplay}`;
      
      const vQty = vmMap[k] || 0;
      const aQty = appMap[k] || 0;

      if (isClosedPhase) {
        // ⭐️ [체결시간대] 6열 레이아웃: 주문 | 체결가 | VM | 앱 | 증권사(체결) | 결과
        const bFillQty = (fillQtyMap && fillQtyMap[k]) || 0;
        const bFillPrice = (fillPriceMap && fillPriceMap[k]) || 0;
        const isMatched = (vQty === aQty);

        let fillPriceHtml = '<span style="color:var(--text-muted);">-</span>';
        let brokerFillHtml = '<span style="color:var(--text-muted);">0주</span>';
        let resultBadgeHtml = '';

        if (bFillQty > 0) {
          fillPriceHtml = bFillPrice > 0 ? `<span style="color:#10b981; font-weight:bold;">$${bFillPrice.toFixed(2)}</span>` : `<span style="color:#10b981; font-weight:bold;">체결</span>`;
          brokerFillHtml = `<span style="color:#10b981; font-weight:bold;">${bFillQty}주</span>`;
          resultBadgeHtml = isMatched ? '<span style="color:#10b981; font-weight:bold;">✅ 체결일치</span>' : '<span style="color:#ef4444; font-weight:bold;">불일치</span>';
        } else {
          resultBadgeHtml = isMatched ? '<span style="color:#10b981; font-size:11px; font-weight:bold;">✅ 정상 미체결</span>' : '<span style="color:#ef4444; font-weight:bold;">불일치</span>';
        }

        tbodyHtml += `
          <tr style="border-bottom:1px solid var(--card-border, rgba(255,255,255,0.07)); height:32px;">
            <td style="text-align:left; padding-left:12px;">${label}</td>
            <td>${fillPriceHtml}</td>
            <td style="font-weight:bold; color:${vQty > 0 ? 'var(--text)' : 'var(--text-muted)'}">${vQty}</td>
            <td style="font-weight:bold; color:${aQty > 0 ? 'var(--text)' : 'var(--text-muted)'}">${aQty}</td>
            <td>${brokerFillHtml}</td>
            <td>${resultBadgeHtml}</td>
          </tr>
        `;
      } else {
        // ⭐️ [장중 / 예약시간대] 5열 레이아웃: 주문 | VM | 앱 | 증권사 | 결과
        const bQty = isBrokerPhase ? (brMap[k] || 0) : 0;
        const matched = isBrokerPhase ? ((vQty === aQty) && (aQty === bQty)) : (vQty === aQty);

        tbodyHtml += `
          <tr style="border-bottom:1px solid var(--card-border, rgba(255,255,255,0.07)); height:32px;">
            <td style="text-align:left; padding-left:12px;">${label}</td>
            <td style="font-weight:bold; color:${vQty > 0 ? 'var(--text)' : 'var(--text-muted)'}">${vQty}</td>
            <td style="font-weight:bold; color:${aQty > 0 ? 'var(--text)' : 'var(--text-muted)'}">${aQty}</td>
            ${isBrokerPhase ? `<td style="font-weight:bold; color:${bQty > 0 ? '#10b981' : 'var(--text-muted)'}">${bQty}</td>` : '<td style="color:var(--text-muted); font-size:11px;">-</td>'}
            <td>
              ${matched ? '<span style="color:#10b981; font-weight:bold;">일치</span>' : '<span style="color:#ef4444; font-weight:bold;">불일치</span>'}
            </td>
          </tr>
        `;
      }
    });
  }

  // Phase Badge & Table Headers
  let phaseBadge = '';
  let theadHtml = '';

  if (!isDataReady) {
    phaseBadge = '<span style="font-size:11px; background:#64748b; color:#fff; padding:2px 6px; border-radius:4px; font-weight:600;">⏳ 데이터 확인중</span>';
    theadHtml = `
      <tr style="height:36px; border-bottom:1px solid var(--card-border, rgba(255,255,255,0.1));">
        <th style="width:30%; text-align:left; padding-left:12px;">주문</th>
        <th style="width:15%;">VM</th>
        <th style="width:15%;">앱</th>
        <th style="width:20%;">증권사</th>
        <th style="width:20%;">결과</th>
      </tr>
    `;
  } else if (isClosedPhase) {
    phaseBadge = '<span style="font-size:11px; background:#10b981; color:#fff; padding:2px 6px; border-radius:4px; font-weight:600;">체결/정산확인 (VM/앱/증권사)</span>';
    theadHtml = `
      <tr style="height:36px; border-bottom:1px solid var(--card-border, rgba(255,255,255,0.1));">
        <th style="width:26%; text-align:left; padding-left:12px;">주문</th>
        <th style="width:16%;">체결가</th>
        <th style="width:12%;">VM</th>
        <th style="width:12%;">앱</th>
        <th style="width:16%;">증권사(체결)</th>
        <th style="width:18%;">결과</th>
      </tr>
    `;
  } else if (currentPhase === 'order') {
    phaseBadge = '<span style="font-size:11px; background:#0ea5e9; color:#fff; padding:2px 6px; border-radius:4px; font-weight:600;">주문중 (VM/앱/증권사)</span>';
    theadHtml = `
      <tr style="height:36px; border-bottom:1px solid var(--card-border, rgba(255,255,255,0.1));">
        <th style="width:30%; text-align:left; padding-left:12px;">주문</th>
        <th style="width:15%;">VM</th>
        <th style="width:15%;">앱</th>
        <th style="width:20%;">증권사</th>
        <th style="width:20%;">결과</th>
      </tr>
    `;
  } else if (isHoliday) {
    phaseBadge = `<span style="font-size:11px; background:#8b5cf6; color:#fff; padding:2px 8px; border-radius:4px; font-weight:600;">🏖️ 미국 휴장일 (${holidayInfo.reason}) — 다음 거래일 예약</span>`;
    theadHtml = `
      <tr style="height:36px; border-bottom:1px solid var(--card-border, rgba(255,255,255,0.1));">
        <th style="width:30%; text-align:left; padding-left:12px;">주문</th>
        <th style="width:15%;">VM</th>
        <th style="width:15%;">앱</th>
        <th style="width:20%;"><span style="color:var(--text-muted); font-weight:normal;">증권사 (휴장)</span></th>
        <th style="width:20%;">결과</th>
      </tr>
    `;
  } else {
    phaseBadge = '<span style="font-size:11px; background:#f59e0b; color:#fff; padding:2px 6px; border-radius:4px; font-weight:600;">예약중 (VM/앱)</span>';
    theadHtml = `
      <tr style="height:36px; border-bottom:1px solid var(--card-border, rgba(255,255,255,0.1));">
        <th style="width:30%; text-align:left; padding-left:12px;">주문</th>
        <th style="width:15%;">VM</th>
        <th style="width:15%;">앱</th>
        <th style="width:20%;"><span style="color:var(--text-muted); font-weight:normal;">증권사 (-)</span></th>
        <th style="width:20%;">결과</th>
      </tr>
    `;
  }

  const badgeEl = document.getElementById('orderComparePhaseBadge');
  if (badgeEl) badgeEl.innerHTML = phaseBadge;

  const theadEl = document.getElementById('orderCompareThead');
  if (theadEl) theadEl.innerHTML = theadHtml;

  const tbodyEl = document.getElementById('orderCompareTbody');
  if (tbodyEl) tbodyEl.innerHTML = tbodyHtml;

  // Update time cards styling
  const card1 = document.getElementById('orderCompareTimeCard1');
  const card2 = document.getElementById('orderCompareTimeCard2');
  const card3 = document.getElementById('orderCompareTimeCard3');
  if (card1) {
    card1.style.background = currentPhase === 'order' ? 'rgba(14,165,233,0.15)' : 'transparent';
    card1.style.borderColor = currentPhase === 'order' ? '#0ea5e9' : 'var(--card-border, rgba(255,255,255,0.07))';
  }
  if (card2) {
    card2.style.background = currentPhase === 'closed' ? 'rgba(16,185,129,0.15)' : 'transparent';
    card2.style.borderColor = currentPhase === 'closed' ? '#10b981' : 'var(--card-border, rgba(255,255,255,0.07))';
  }
  if (card3) {
    card3.style.background = currentPhase === 'reserved' ? 'rgba(245,158,11,0.15)' : 'transparent';
    card3.style.borderColor = currentPhase === 'reserved' ? '#f59e0b' : 'var(--card-border, rgba(255,255,255,0.07))';
  }
};

window.compareOrderBookManual = async function() {
  if (typeof window.checkSheetVerificationStatus === 'function') {
    window.checkSheetVerificationStatus();
  }

  window.closeOrderCompareModal();

  const evalData = window.getCombinedOrderEvaluationData();
  const kstOrderStr = evalData.kstOrderStr;
  const kstClosedStr = evalData.kstClosedStr;
  const kstReservedStr = evalData.kstReservedStr;
  const nyOrderTimeStr = evalData.nyOrderTimeStr || "09:20";
  const modalId = 'orderCompareManualModal';

  const modalHtml = `
    <div id="${modalId}" style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.6); z-index:99999; display:flex; align-items:center; justify-content:center; padding:20px; backdrop-filter:blur(3px);" onclick="if(event.target === this) window.closeOrderCompareModal()">
      <div style="background:var(--card, #1e293b); color:var(--text, #fff); width:100%; max-width:600px; max-height:90vh; border-radius:12px; display:flex; flex-direction:column; box-shadow:0 10px 25px rgba(0,0,0,0.5); overflow:hidden; border:1px solid var(--card-border, rgba(255,255,255,0.1));">
        <div style="padding:14px 20px; border-bottom:1px solid var(--card-border, rgba(255,255,255,0.1)); display:flex; justify-content:space-between; align-items:center;">
          <div style="display:flex; align-items:center; gap:8px;">
            <h3 style="margin:0; font-size:16px; color:var(--primary, #8b5cf6);">주문표 일치 확인 (수동 대조)</h3>
          </div>
          <div id="orderComparePhaseBadge"></div>
        </div>
        
        <!-- 시간대 안내 카드 -->
        <div style="padding:10px 16px 4px 16px;">
          <div style="background:var(--bg, #0f172a); border:1px solid var(--card-border, rgba(255,255,255,0.1)); border-radius:8px; padding:8px 12px; font-size:11px;">
            <div style="font-weight:bold; color:var(--text, #fff); margin-bottom:6px; display:flex; justify-content:space-between; align-items:center;">
              <span>🕒 상태별 비교 시간대 안내</span>
              <span style="font-size:10px; color:var(--text-muted);">기준: 뉴욕(ET) / 한국(KST)</span>
            </div>
            <div id="orderCompareTimeCards" style="display:grid; grid-template-columns:repeat(3, 1fr); gap:6px; text-align:center;">
              <div id="orderCompareTimeCard1" style="border:1px solid var(--card-border, rgba(255,255,255,0.07)); border-radius:6px; padding:5px 2px;">
                <div style="font-weight:bold; color:#0ea5e9; font-size:11px;">1. 주문시간</div>
                <div style="font-size:10px; color:var(--text, #fff); margin-top:2px;">${nyOrderTimeStr} ~ 16:00 ET</div>
                <div style="font-size:10px; color:var(--text-muted); font-weight:600;">(한국 ${kstOrderStr})</div>
              </div>
              <div id="orderCompareTimeCard2" style="border:1px solid var(--card-border, rgba(255,255,255,0.07)); border-radius:6px; padding:5px 2px;">
                <div style="font-weight:bold; color:#10b981; font-size:11px;">2. 체결/정산시간</div>
                <div style="font-size:10px; color:var(--text, #fff); margin-top:2px;">16:00 ~ 17:20 ET</div>
                <div style="font-size:10px; color:var(--text-muted); font-weight:600;">(한국 ${kstClosedStr})</div>
              </div>
              <div id="orderCompareTimeCard3" style="border:1px solid var(--card-border, rgba(255,255,255,0.07)); border-radius:6px; padding:5px 2px;">
                <div style="font-weight:bold; color:#f59e0b; font-size:11px;">3. 예약시간</div>
                <div style="font-size:10px; color:var(--text, #fff); margin-top:2px;">17:20 ~ ${nyOrderTimeStr} ET</div>
                <div style="font-size:10px; color:var(--text-muted); font-weight:600;">(한국 ${kstReservedStr})</div>
              </div>
            </div>
          </div>
        </div>

        <div style="padding:8px 16px 0 16px; overflow-y:auto; flex:1;">
          <table style="width:100%; border-collapse:collapse; text-align:center; font-size:12px;">
            <thead id="orderCompareThead" style="background:var(--bg, #020617); position:sticky; top:0;"></thead>
            <tbody id="orderCompareTbody"></tbody>
          </table>
        </div>

        <div style="padding:12px 20px; border-top:1px solid var(--card-border, rgba(255,255,255,0.1)); display:flex; justify-content:space-between; align-items:center; background:var(--bg, #020617);">
          <div style="font-size:11px; color:var(--text-muted);">
            <span style="color:#0ea5e9;">ℹ️</span> 모든 주문표는 <b>퉁치기(상계/합산)</b>하여 표기 및 비교합니다.
          </div>
          <button onclick="window.closeOrderCompareModal()" style="background:var(--card, #334155); color:var(--text, #fff); border:1px solid var(--card-border, rgba(255,255,255,0.15)); border-radius:6px; padding:6px 16px; font-size:12px; font-weight:bold; cursor:pointer;">닫기</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);

  // 초기 렌더링
  window.updateOrderCompareModalDOM();

  // ⭐️ 모달 열림 시 비동기 갱신 트리거 및 실시간 감시 타이머 가동
  const refreshModalData = async () => {
    try {
      if (typeof window.refreshOrderStatusCache === 'function') {
        await window.refreshOrderStatusCache(true, true);
      }
    } catch (e) {
      console.warn("Modal status cache refresh error:", e);
    } finally {
      if (typeof window.updateOrderCompareModalDOM === 'function') {
        window.updateOrderCompareModalDOM();
      }
    }
  };
  refreshModalData();

  // ⭐️ 300ms 간격으로 준비 상태를 폴링하여 데이터 도착 즉시 모달 자동 갱신
  window._orderCompareModalTimer = setInterval(() => {
    const curModal = document.getElementById('orderCompareManualModal');
    if (!curModal) {
      clearInterval(window._orderCompareModalTimer);
      window._orderCompareModalTimer = null;
      return;
    }
    window.updateOrderCompareModalDOM();
    const curData = window.getCombinedOrderEvaluationData();
    const c = window.orderStatusCache || {};
    const ready = !!c.vmOrdersChecked && ((curData.isHoliday || !curData.isBrokerPhase) ? true : !!c.brokerOrdersChecked) && !c.isLoading && !curData.isPendingCalculation;
    if (ready) {
      // 준비 완료되면 백그라운드 동기화용으로 4초 폴링 전환
      clearInterval(window._orderCompareModalTimer);
      window._orderCompareModalTimer = setInterval(() => {
        if (!document.getElementById('orderCompareManualModal')) {
          clearInterval(window._orderCompareModalTimer);
          window._orderCompareModalTimer = null;
          return;
        }
        window.updateOrderCompareModalDOM();
      }, 4000);
    }
  }, 300);
};

// 📊 시트 검증 버튼 상태 관리 ('시트확인중', '시트일치', '시트불일치')
window.updateSheetVerifyButton = function(status, reason) {
  const btns = document.querySelectorAll('#btnSheetVerify, #btnSheetVerifyInOrder');
  if (!btns || btns.length === 0) return;
  btns.forEach(btn => {
    if (status === 'checking' || status === 'syncing') {
      btn.innerHTML = '시트확인중';
      btn.style.background = 'linear-gradient(135deg, #f59e0b, #d97706)';
      btn.title = status === 'syncing' ? '구글 시트 데이터 동기화(로그인)가 진행 중입니다...' : '구글 시트와 앱의 데이터를 검증 중입니다...';
    } else if (status === 'matched') {
      btn.innerHTML = '시트일치';
      btn.style.background = 'linear-gradient(135deg, #10b981, #059669)';
      btn.title = '모든 활성 슬롯의 시트 데이터가 앱과 100% 일치합니다.';
    } else if (status === 'mismatched') {
      btn.innerHTML = '시트불일치';
      btn.style.background = 'linear-gradient(135deg, #ef4444, #dc2626)';
      btn.title = reason ? `시트 데이터 불일치 (${reason})` : '시트 데이터와 앱의 데이터가 일치하지 않는 슬롯이 있습니다.';
    }
  });
};

window.isHoldingsMatchForVerification = function(arr1, arr2) {
  if (!Array.isArray(arr1) || !Array.isArray(arr2)) return false;
  if (arr1.length !== arr2.length) return false;
  for (let idx = 0; idx < arr1.length; idx++) {
    const h1 = arr1[idx];
    const h2 = arr2[idx];
    if (String(h1.mode) !== String(h2.mode)) return false;
    if (String(h1.tier) !== String(h2.tier)) return false;
    if (Number(h1.qty) !== Number(h2.qty)) return false;
    if (Math.abs(Number(h1.buy_price) - Number(h2.buy_price)) >= 0.05) return false;
  }
  return true;
};

window.collectAppStatesForVerification = function() {
  const appStates = [];
  for (let i = 1; i <= (window.MAX_SLOTS || 12); i++) {
    const isActive = typeof window.isSlotActive === "function" ? window.isSlotActive(i) : true;
    const conf = window.slotConfigs ? window.slotConfigs[i] : null;
    if (!isActive || !conf || !conf.basics || conf.basics.strategy === "정지" || conf.basics.strategy === "-- 선택 안 함 --") {
      appStates.push({ slot: i, active: false, ticker: conf?.basics?.ticker || "-", strategy: "정지", holdings: [] });
      continue;
    }
    const res = typeof window.getBestResult === "function" ? window.getBestResult(window.lastBTResults?.[i], i) : window.lastBTResults?.[i];
    const dailyStates = Array.isArray(res?.dailyStates) ? res.dailyStates : [];
    const lastState = dailyStates.length > 0 ? dailyStates[dailyStates.length - 1] : null;
    let parsed = {};
    if (lastState?.json) {
      try { parsed = JSON.parse(lastState.json); } catch(e){}
    }
    const rawOrders = Array.isArray(res?.rawOrders) ? res.rawOrders : (Array.isArray(res?.orders) ? res.orders : []);
    const buyOrder = rawOrders.find(o => {
      const s = String(o[0] || o.side || "").toLowerCase();
      return s.includes("매수") || s.includes("buy");
    });
    const noi = res?.nextOrderInfo;
    
    const sheetLastDate = typeof window.normalizeSheetStateDate === "function" 
      ? window.normalizeSheetStateDate(localStorage.getItem(`vtotal3_sheet_last_date_${i}_${window.myUserId}`)) 
      : (localStorage.getItem(`vtotal3_sheet_last_date_${i}_${window.myUserId}`) || "");
    const slotDate = (lastState?.date ? String(lastState.date).slice(0, 10) : "") || (sheetLastDate !== "1900-01-01" ? sheetLastDate : "") || (res?.summary?.date || "");

    const activeHoldings = (Array.isArray(res?.inv) && res.inv.length > 0)
      ? res.inv
      : (Array.isArray(parsed.holdings) && parsed.holdings.length > 0 ? parsed.holdings : []);

    const normalizedHoldings = activeHoldings.map(h => ({
      mode: h.mode || "-",
      tier: h.tier !== undefined ? h.tier : "-",
      qty: Number(h.qty || 0),
      buy_price: Number(h.buy_price || h.price || 0),
      buyDate: h.buyDate || ""
    }));

    appStates.push({
      slot: i,
      active: true,
      ticker: String(conf.basics.ticker || "").toUpperCase(),
      strategy: String(res?.currentStrat || conf.basics.strategy || ""),
      date: slotDate,
      asset: res?.isSynced && res?.summary?.totalAssets ? Number(res.summary.totalAssets) : (lastState ? Number(lastState.asset || 0) : Number(res?.summary?.totalAssets || 0)),
      inout: res?.isSynced && res?.summary?.inout !== undefined ? Number(res.summary.inout) : (lastState ? Number(lastState.inout || 0) : Number(res?.summary?.inout || 0)),
      cash: res?.isSynced && res?.summary?.cash !== undefined ? Number(res.summary.cash) : Number(parsed.cash ?? res?.summary?.cash ?? 0),
      base: res?.isSynced && res?.summary?.base !== undefined ? Number(res.summary.base) : Number(parsed.base_principal ?? parsed.base ?? res?.summary?.base ?? 0),
      realPrincipal: res?.isSynced && res?.summary?.realPrincipal !== undefined ? Number(res.summary.realPrincipal) : Number(parsed.realPrincipal ?? res?.summary?.realPrincipal ?? 0),
      mode: noi?.mode || res?.currentM || "-",
      tier: (noi?.tier !== undefined && noi?.tier !== null) ? noi.tier : (res?.currentT || "-"),
      weight: noi?.weight ? (String(noi.weight).replace('%', '') + '%') : "-",
      buyQty: buyOrder ? Number(buyOrder[3] || buyOrder.qty || 0) : 0,
      buyPrice: buyOrder ? Number(buyOrder[2] || buyOrder.price || 0) : 0,
      orders: rawOrders,
      holdings: normalizedHoldings,
      rawJson: lastState?.json || ""
    });
  }
  return appStates;
};

// ⭐️ 시트 데이터 검증 평가 공통 함수 (결과 반환: true/false)
window.evaluateSheetVerificationResult = function(vmRes) {
  if (!vmRes || !vmRes.ok || !Array.isArray(vmRes.slotStates)) return false;
  const appStates = window.collectAppStatesForVerification ? window.collectAppStatesForVerification() : [];
  if (!appStates.length) return false;

  for (let slot = 1; slot <= (window.MAX_SLOTS || 12); slot++) {
    const app = appStates[slot - 1];
    const vm = vmRes.slotStates.find(s => s.slot === slot) || { slot, active: false, holdings: [] };
    if (!app?.active && !vm?.active) continue;

    const sheet = vm.sheetActual || {
      date: vm.date,
      asset: vm.asset,
      inout: vm.inout,
      cash: vm.cash,
      base: vm.base,
      realPrincipal: vm.realPrincipal,
      holdings: vm.holdings
    };

    const isNewSlotPending = sheet.hasSheetLogs === false || (
      !String(sheet.date || '').replace(/[^0-9]/g, '') &&
      Number(sheet.asset || 0) === 0 &&
      Number(sheet.realPrincipal || 0) > 0 &&
      (!Array.isArray(sheet.holdings) || sheet.holdings.length === 0)
    );
    const hMatch = window.isHoldingsMatchForVerification ? window.isHoldingsMatchForVerification(app.holdings, sheet.holdings) : true;
    const d1 = String(app.date || '').replace(/[^0-9]/g, '');
    const d2 = String(sheet.date || '').replace(/[^0-9]/g, '');
    const isDateMatch = isNewSlotPending ? true : (d1 === d2);
    const isAssetMatch = isNewSlotPending ? true : (Math.abs(Number(app.asset || 0) - Number(sheet.asset || 0)) < 0.05);
    const isInoutMatch = Math.abs(Number(app.inout || 0) - Number(sheet.inout || 0)) < 0.05;
    const isCashMatch = Math.abs(Number(app.cash || 0) - Number(sheet.cash || 0)) < 0.05;
    const isBaseMatch = Math.abs(Number(app.base || 0) - Number(sheet.base || 0)) < 0.05;
    const isPrincipalMatch = Math.abs(Number(app.realPrincipal || 0) - Number(sheet.realPrincipal || 0)) < 0.05;

    if (!isDateMatch || !isAssetMatch || !isInoutMatch || !isCashMatch || !isBaseMatch || !isPrincipalMatch || !hMatch) {
      return false;
    }
  }
  return true;
};

// ⚡ 브라우저 메모리에 이미 로드된 구글 시트 로그(lastMyPerfData)로 검증 데이터 0.001초 즉석 생성
window.generateLocalSheetVerificationRes = function() {
  const perfData = window.lastMyPerfData;
  if (!perfData) return null;
  const maxSlots = window.MAX_SLOTS || 12;
  const slotStates = [];
  let hasActiveSlot = false;

  const normalizeDateStr = (d) => {
    if (!d || d === "-") return "-";
    const s = String(d).trim();
    const p = s.replace(/[^0-9.\-\s\/]/g, "").replace(/[.\s\/]+/g, "-").split("-").filter(Boolean);
    if (p.length >= 3) {
      const y = p[0].length === 2 ? "20" + p[0] : (p[0].length === 4 ? p[0] : p[0]);
      const m = p[1].padStart(2, "0");
      const d = p[2].padStart(2, "0");
      return `${y}-${m}-${d}`;
    }
    return s.slice(0, 10);
  };

  const computeTotalInout = (logs) => {
    let total = 0;
    if (Array.isArray(logs)) {
      for (let i = 0; i < logs.length; i++) {
        total += (parseFloat(String(logs[i][2] || 0).replace(/[^0-9.-]+/g, "")) || 0);
      }
    }
    return Math.round(total * 100) / 100;
  };

  const computeTruePrincipal = (logs, fallback) => {
    if (Array.isArray(logs) && logs.length > 0) {
      let firstPrincipal = 0;
      if (logs[0][3]) {
        try {
          const p0 = typeof logs[0][3] === "string" ? JSON.parse(logs[0][3]) : logs[0][3];
          firstPrincipal = Number(p0.realPrincipal ?? p0.base_principal ?? 0);
        } catch (e) {}
      }
      if (!firstPrincipal || firstPrincipal <= 0) {
        firstPrincipal = parseFloat(String(logs[0][1] || 0).replace(/[^0-9.-]+/g, "")) || 0;
      }
      let totalInout = 0;
      for (let i = 0; i < logs.length; i++) {
        totalInout += (parseFloat(String(logs[i][2] || 0).replace(/[^0-9.-]+/g, "")) || 0);
      }
      return Math.round((firstPrincipal + totalInout) * 100) / 100;
    }
    return Number(fallback || 0);
  };

  for (let i = 1; i <= maxSlots; i++) {
    const isActive = typeof window.isSlotActive === "function" ? window.isSlotActive(i) : true;
    const conf = window.slotConfigs ? window.slotConfigs[i] : null;
    const isConfActive = !!(conf && conf.basics && conf.basics.strategy && conf.basics.strategy !== "정지" && conf.basics.strategy !== "-- 선택 안 함 --");
    
    if (!isActive || !isConfActive) {
      slotStates.push({
        slot: i,
        active: false,
        ticker: conf?.basics?.ticker || "-",
        strategy: "정지",
        holdings: []
      });
      continue;
    }

    const perfSlot = perfData[`strat${i}`];
    if (!perfSlot || !Array.isArray(perfSlot.logs) || perfSlot.logs.length === 0) {
      return null;
    }

    hasActiveSlot = true;
    const logs = perfSlot.logs;
    const sheetLastRow = logs[logs.length - 1];
    let sheetLastJson = {};
    if (sheetLastRow && sheetLastRow[3]) {
      try {
        sheetLastJson = typeof sheetLastRow[3] === "string" ? JSON.parse(sheetLastRow[3]) : sheetLastRow[3];
      } catch (e) {}
    }
    const sheetLastHoldings = Array.isArray(sheetLastJson.holdings) ? sheetLastJson.holdings : [];
    const totalInout = computeTotalInout(logs);
    const initialCash = Number(conf.basics.initialCash || (sheetLastRow ? sheetLastRow[1] : 0));
    const trueRealPrincipal = computeTruePrincipal(logs, initialCash);

    const sheetActual = {
      date: normalizeDateStr(sheetLastRow ? sheetLastRow[0] : ""),
      asset: sheetLastRow ? (parseFloat(String(sheetLastRow[1] || "").replace(/[^0-9.-]+/g, "")) || 0) : 0,
      inout: totalInout,
      cash: Number(sheetLastJson.cash ?? 0),
      base: Number(sheetLastJson.base_principal ?? sheetLastJson.base ?? 0),
      realPrincipal: trueRealPrincipal,
      holdings: sheetLastHoldings.map(h => ({
        mode: h.mode || "-",
        tier: h.tier !== undefined ? h.tier : "-",
        qty: Number(h.qty || 0),
        buy_price: Number(h.buy_price || h.price || 0),
        buyDate: h.buyDate || ""
      }))
    };

    slotStates.push({
      slot: i,
      active: true,
      ticker: String(conf.basics.ticker || "").toUpperCase(),
      strategy: String(conf.basics.strategy || ""),
      date: sheetActual.date,
      asset: sheetActual.asset,
      inout: sheetActual.inout,
      cash: sheetActual.cash,
      base: sheetActual.base,
      realPrincipal: sheetActual.realPrincipal,
      holdings: sheetActual.holdings,
      sheetActual: sheetActual
    });
  }

  if (!hasActiveSlot) return null;
  return { ok: true, slotStates: slotStates };
};

// 🔄 시트 1:1 대조 자동 검증 함수 (초고속 Fast Path 탑재)
window.checkSheetVerificationStatus = async function(forceNetwork = false) {
  // 1) ⚡ 초고속 Fast Path 1: 최근 60초 이내 검증 결과 캐시 재활용 (0ms 즉시 완료)
  if (!forceNetwork && window.__lastSheetVerificationVmRes && (Date.now() - (window.__lastSheetVerificationTime || 0) < 60000)) {
    const isMatched = window.evaluateSheetVerificationResult(window.__lastSheetVerificationVmRes);
    window.updateSheetVerifyButton(isMatched ? 'matched' : 'mismatched');
    return isMatched;
  }

  // 2) ⚡ 초고속 Fast Path 2: 브라우저 메모리에 이미 로드된 구글 시트 로그(lastMyPerfData)로 즉각 검증 (0.001초!)
  //    (방금 backtest-log-init으로 최신 시트 원본을 받아왔으므로, 수동 강제 검증(forceNetwork=true)이 아닐 때는
  //     VM에 또 /api/orders/verify-sheet 네트워크 요청을 중복 발주하지 않고 즉시 완료한다.)
  if (!forceNetwork) {
    const localRes = window.generateLocalSheetVerificationRes ? window.generateLocalSheetVerificationRes() : null;
    if (localRes && localRes.ok && Array.isArray(localRes.slotStates)) {
      window.__lastSheetVerificationVmRes = localRes;
      window.__lastSheetVerificationTime = Date.now();
      const isMatched = window.evaluateSheetVerificationResult(localRes);
      window.updateSheetVerifyButton(isMatched ? 'matched' : 'mismatched');
      return isMatched;
    }
  }

  // 3) 폴백: 로컬 시트 데이터도 아직 준비되지 않았거나 사용자가 명시적으로 새로고침한 경우에만 VM 대기
  window.updateSheetVerifyButton('checking');
  try {
    const vmRes = await (window.BrokerService?.fetchSheetVerification ? window.BrokerService.fetchSheetVerification(forceNetwork) : fetch(`${window.WORKER3_URL || 'https://autumn-limit-001e-3.smw594.workers.dev'}/api/orders/verify-sheet?userId=${encodeURIComponent(window.myUserId || '')}${forceNetwork ? '&force=1' : ''}`, { headers: { 'x-app-key': window.BROKER_APP_KEY || '', 'x-user-id': window.myUserId || '' } }).then(r => r.json()));
    
    if (!vmRes || !vmRes.ok || !Array.isArray(vmRes.slotStates)) {
      window.updateSheetVerifyButton('mismatched', vmRes?.reason || 'VM 응답 오류');
      return false;
    }

    window.__lastSheetVerificationVmRes = vmRes;
    window.__lastSheetVerificationTime = Date.now();
    window.__lastSheetVerificationServerTime = Date.now();

    const isMatched = window.evaluateSheetVerificationResult(vmRes);
    window.updateSheetVerifyButton(isMatched ? 'matched' : 'mismatched');
    return isMatched;
  } catch (err) {
    window.updateSheetVerifyButton('mismatched', err.message);
    return false;
  }
};


// ⭐️ 시트 데이터 검증 모달 내용 생성 함수 (캐시된 vmRes로 즉시 렌더링)
function buildSheetVerificationBodyContent(vmRes) {
  const appStates = window.collectAppStatesForVerification ? window.collectAppStatesForVerification() : [];
  let overallAllMatched = true;
  let activeSlotsHtml = "";
  let activeCount = 0;

  const fmtMoney = (v) => `${Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const isMoneyMatch = (a, b) => Math.abs(Number(a || 0) - Number(b || 0)) < 0.05;
  const isExactMatch = (a, b) => String(a ?? "").trim() === String(b ?? "").trim();
  const normDateStr = (d) => {
    if (!d || d === "-") return "-";
    const s = String(d).trim();
    const p = s.replace(/[^0-9.\-\s\/]/g, "").replace(/[.\s\/]+/g, "-").split("-").filter(Boolean);
    if (p.length >= 3) {
      const y = p[0].length === 2 ? "20" + p[0] : (p[0].length === 4 ? p[0] : p[0]);
      const m = p[1].padStart(2, "0");
      const d = p[2].padStart(2, "0");
      return `${y}-${m}-${d}`;
    }
    return s.slice(0, 10);
  };

  const formatHoldingsHtml = (hList) => {
    if (!Array.isArray(hList) || hList.length === 0) {
      return '<div style="text-align:center; color:var(--text-muted, #94a3b8); font-size:11px;">(보유 없음)</div>';
    }
    const totalQty = hList.reduce((s, h) => s + Number(h.qty || 0), 0);
    const itemsHtml = hList.map(h => {
      const d = h.buyDate ? String(h.buyDate).slice(5) : '';
      return `
      <div style="background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.1); border-radius:4px; padding:2px 6px; margin:2px auto; font-size:11px; white-space:nowrap; display:flex; justify-content:space-between; align-items:center; max-width:200px;">
        <span style="font-weight:700; color:var(--primary, #a78bfa);">${h.mode} ${h.tier}T ${h.qty}주</span>
        <span style="font-weight:700; color:var(--text, #fff); margin-left:6px;">${Number(h.buy_price || 0).toFixed(2)} ${d}</span>
      </div>
    `;
    }).join('');

    return `
      <div style="text-align:center; display:flex; flex-direction:column; align-items:center;">
        <div style="font-weight:800; color:var(--text, #fff); font-size:11.5px; margin-bottom:2px; text-align:center;">총 ${totalQty}주 (${hList.length}건)</div>
        <div style="max-height:80px; overflow-y:auto; padding:0 2px; width:100%; display:flex; flex-direction:column; align-items:center;">${itemsHtml}</div>
      </div>
    `;
  };

  for (let slot = 1; slot <= (window.MAX_SLOTS || 12); slot++) {
    const app = appStates[slot - 1];
    const vm = vmRes.slotStates.find(s => s.slot === slot) || { slot, active: false, holdings: [] };
    if (!app?.active && !vm?.active) continue;

    const br = window.BrokerService ? window.BrokerService.brokerForSlot(slot) : (slot <= 5 ? 'meritz' : (slot === 6 ? 'meritz2' : (slot <= 11 ? 'ls' : 'kiwoom')));
    const brokerTag = br === 'kiwoom'
      ? '<span style="background:rgba(249,115,22,0.2); color:#f97316; border:1px solid #f97316; font-size:10px; font-weight:800; padding:1px 5px; border-radius:4px;">키움</span>'
      : (br === 'meritz'
        ? '<span style="background:rgba(16,185,129,0.2); color:#10b981; border:1px solid #10b981; font-size:10px; font-weight:800; padding:1px 5px; border-radius:4px;">메리츠1</span>'
        : (br === 'meritz2'
          ? '<span style="background:rgba(6,182,212,0.2); color:#06b6d4; border:1px solid #06b6d4; font-size:10px; font-weight:800; padding:1px 5px; border-radius:4px;">메리츠2</span>'
          : '<span style="background:rgba(168,85,247,0.2); color:#a855f7; border:1px solid #a855f7; font-size:10px; font-weight:800; padding:1px 5px; border-radius:4px;">LS</span>'));

    const sheet = vm.sheetActual || {
      date: vm.date,
      asset: vm.asset,
      inout: vm.inout,
      cash: vm.cash,
      base: vm.base,
      realPrincipal: vm.realPrincipal,
      holdings: vm.holdings
    };

    const isNewSlotPending = sheet.hasSheetLogs === false || (
      !String(sheet.date || '').replace(/[^0-9]/g, '') &&
      Number(sheet.asset || 0) === 0 &&
      Number(sheet.realPrincipal || 0) > 0 &&
      (!Array.isArray(sheet.holdings) || sheet.holdings.length === 0)
    );
    const items = [
      {
        label: "1. 기준 거래일자",
        appVal: app.date || "-",
        vmVal: sheet.date || "-",
        format: (v) => normDateStr(v),
        match: (a, b) => isNewSlotPending ? true : (normDateStr(a) === normDateStr(b))
      },
      {
        label: "2. 총자산 ($)",
        appVal: app.asset,
        vmVal: (isNewSlotPending && Number(sheet.asset || 0) === 0) ? app.asset : sheet.asset,
        format: (v) => `$${fmtMoney(v)}`,
        match: (a, b) => isNewSlotPending ? true : isMoneyMatch(a, b)
      },
      {
        label: "3. 누적 입출금 ($)",
        appVal: app.inout,
        vmVal: sheet.inout,
        format: (v) => `$${fmtMoney(v)}`,
        match: isMoneyMatch
      },
      {
        label: "4. 예수금 / 현금 ($)",
        appVal: app.cash,
        vmVal: sheet.cash,
        format: (v) => `$${fmtMoney(v)}`,
        match: isMoneyMatch
      },
      {
        label: "5. 기준 갱신금 ($)",
        appVal: app.base,
        vmVal: sheet.base,
        format: (v) => `$${fmtMoney(v)}`,
        match: isMoneyMatch
      },
      {
        label: "6. 설정 원금 ($)",
        appVal: app.realPrincipal,
        vmVal: sheet.realPrincipal,
        format: (v) => `$${fmtMoney(v)}`,
        match: isMoneyMatch
      },
      {
        label: "7. 보유 주식 내역 (JSON)",
        appVal: app.holdings,
        vmVal: sheet.holdings,
        isCustom: true,
        renderApp: () => formatHoldingsHtml(app.holdings),
        renderVm: () => formatHoldingsHtml(sheet.holdings),
        match: () => window.isHoldingsMatchForVerification ? window.isHoldingsMatchForVerification(app.holdings, sheet.holdings) : true
      }
    ];

    let slotAllMatch = true;
    const rowsHtml = items.map(it => {
      const isMatched = it.match(it.appVal, it.vmVal);
      if (!isMatched) {
        slotAllMatch = false;
        overallAllMatched = false;
      }
      const badge = isMatched
        ? `<span style="color:#10b981; font-weight:800; font-size:11px;">✓ 일치</span>`
        : `<span style="color:#ef4444; font-weight:800; font-size:11px;">❌ 불일치</span>`;
      const rowBg = isMatched ? "" : "background:rgba(239,68,68,0.08);";

      if (it.isCustom) {
        return `
          <tr style="border-bottom:1px solid var(--card-border, rgba(255,255,255,0.06)); ${rowBg}">
            <td style="text-align:left; padding-left:12px; font-weight:600; color:var(--text-muted, #94a3b8); font-size:11.5px; vertical-align:middle;">${it.label}</td>
            <td style="padding:6px; text-align:center; vertical-align:middle;">${it.renderApp()}</td>
            <td style="padding:6px; text-align:center; vertical-align:middle;">${it.renderVm()}</td>
            <td style="text-align:center; vertical-align:middle;">${badge}</td>
          </tr>
        `;
      }

      const appDisplay = it.format(it.appVal);
      const vmDisplay = it.format(it.vmVal);

      return `
        <tr style="border-bottom:1px solid var(--card-border, rgba(255,255,255,0.06)); height:30px; ${rowBg}">
          <td style="text-align:left; padding-left:12px; font-weight:600; color:var(--text-muted, #94a3b8); font-size:11.5px;">${it.label}</td>
          <td style="font-weight:700; color:var(--text, #fff); font-size:12px;">${appDisplay}</td>
          <td style="font-weight:700; color:var(--text, #fff); font-size:12px;">${vmDisplay}</td>
          <td style="text-align:center;">${badge}</td>
        </tr>
      `;
    }).join('');

    const slotBadge = slotAllMatch
      ? `<span style="background:rgba(16,185,129,0.15); border:1px solid #10b981; color:#10b981; font-size:11px; font-weight:800; padding:3px 8px; border-radius:6px;">✓ 7개 시트 데이터 항목 모두 일치</span>`
      : `<span style="background:rgba(239,68,68,0.15); border:1px solid #ef4444; color:#ef4444; font-size:11px; font-weight:800; padding:3px 8px; border-radius:6px;">⚠️ 불일치 발생</span>`;

    activeSlotsHtml += `
      <div style="background:var(--bg, #0f172a); border:1px solid ${slotAllMatch ? 'var(--card-border, rgba(255,255,255,0.1))' : 'rgba(239,68,68,0.5)'}; border-radius:10px; margin-bottom:16px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.2);">
        <div style="padding:10px 14px; background:rgba(255,255,255,0.03); border-bottom:1px solid var(--card-border, rgba(255,255,255,0.08)); display:flex; justify-content:space-between; align-items:center;">
          <div style="display:flex; align-items:center; gap:8px;">
            ${brokerTag}
            <span style="font-weight:800; font-size:13px; color:var(--text, #fff);">슬롯 #${slot}</span>
            <span style="font-size:12px; color:var(--primary, #8b5cf6); font-weight:700;">${app.ticker || vm.ticker}</span>
            <span style="font-size:11px; color:var(--text-muted, #94a3b8);">(${app.strategy || vm.strategy})</span>
          </div>
          ${slotBadge}
        </div>
        <table style="width:100%; border-collapse:collapse; text-align:center;">
          <thead>
            <tr style="height:28px; background:rgba(0,0,0,0.2); border-bottom:1px solid var(--card-border, rgba(255,255,255,0.08)); color:var(--text-muted, #94a3b8); font-size:10.5px; font-weight:700;">
              <th style="width:34%; text-align:left; padding-left:12px;">검증 항목</th>
              <th style="width:23%;">앱 (브라우저)</th>
              <th style="width:23%;">VM (GCP 서버)</th>
              <th style="width:20%;">판정</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    `;
  }

  // 일치 판정에 따라 상단 버튼 상태 갱신
  if (typeof window.updateSheetVerifyButton === 'function') {
    window.updateSheetVerifyButton(overallAllMatched ? 'matched' : 'mismatched');
  }

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; padding:0 2px;">
      <div style="font-size:12px; color:var(--text, #fff); font-weight:700;">
        총 <span style="color:var(--primary, #8b5cf6); font-weight:800;">${activeCount}</span>개 활성 슬롯 정밀 대조 결과:
      </div>
      <div style="display:flex; gap:8px; align-items:center;">
        ${overallAllMatched 
          ? '<span style="background:rgba(16,185,129,0.2); color:#10b981; border:1px solid #10b981; padding:4px 10px; border-radius:6px; font-size:12px; font-weight:800;">🎉 모든 활성 슬롯 100% 일치</span>'
          : '<span style="background:rgba(239,68,68,0.2); color:#ef4444; border:1px solid #ef4444; padding:4px 10px; border-radius:6px; font-size:12px; font-weight:800;">⚠️ 불일치 항목 확인 필요</span>'
        }
        <button onclick="window.openSheetVerificationModal(true)" style="background:var(--card, #334155); color:var(--text, #fff); border:1px solid var(--card-border, rgba(255,255,255,0.2)); border-radius:6px; padding:4px 8px; font-size:11px; font-weight:700; cursor:pointer;">🔄 다시 검증</button>
      </div>
    </div>
    ${activeSlotsHtml || '<div style="text-align:center; padding:30px; color:var(--text-muted);">활성화된 슬롯이 없습니다.</div>'}
  `;
}

window.openSheetVerificationModal = async function(forceReload = false) {
  const modalId = 'sheetVerificationModal';
  let existing = document.getElementById(modalId);
  if (existing) existing.remove();

  const isSyncing = !!window.isServerSyncing;

  if (forceReload) {
    window.__lastSheetVerificationVmRes = null;
    window.__lastSheetVerificationTime = 0;
  }

  // ⭐️ 캐시된 검증 데이터가 있거나 로컬 시트 데이터가 있는 경우 로딩창 없이 0ms 즉시 오픈! (60초 TTL)
  if (!forceReload && !isSyncing && !window.__lastSheetVerificationVmRes) {
    const localRes = window.generateLocalSheetVerificationRes ? window.generateLocalSheetVerificationRes() : null;
    if (localRes && localRes.ok) {
      window.__lastSheetVerificationVmRes = localRes;
      window.__lastSheetVerificationTime = Date.now();
    }
  }
  const hasFreshCache = !forceReload && !isSyncing && window.__lastSheetVerificationVmRes && (Date.now() - (window.__lastSheetVerificationTime || 0) < 60000);

  const initialBodyHtml = hasFreshCache 
    ? buildSheetVerificationBodyContent(window.__lastSheetVerificationVmRes)
    : (isSyncing 
      ? `
        <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; padding:40px 20px; gap:12px;">
          <div style="width:36px; height:36px; border:3px solid rgba(245,158,11,0.2); border-top-color:#f59e0b; border-radius:50%; animation:spin 1s linear infinite;"></div>
          <div style="font-size:14px; font-weight:800; color:#f59e0b;">⏳ 구글 시트 데이터 동기화(로그인)가 진행 중입니다...</div>
          <div style="font-size:11px; color:var(--text-muted, #94a3b8);">앱에 최신 시트 데이터가 반영되는 즉시 1:1 대조 검증이 자동으로 진행됩니다.</div>
        </div>
      `
      : `
        <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; padding:40px 20px; gap:12px;">
          <div style="width:36px; height:36px; border:3px solid rgba(99,102,241,0.2); border-top-color:#6366f1; border-radius:50%; animation:spin 1s linear infinite;"></div>
          <div style="font-size:13px; font-weight:700; color:var(--text, #fff);">VM 백엔드에서 시트 최신 계산 및 JSON 꾸러미 데이터를 수집 중입니다...</div>
          <div style="font-size:11px; color:var(--text-muted, #94a3b8);">시트 전날 데이터 기준 금일 10대 항목 + 매수티어별 JSON 1:1 대조</div>
        </div>
      `);

  const modalHtml = `
    <div id="${modalId}" style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.7); z-index:999999; display:flex; align-items:center; justify-content:center; padding:16px; backdrop-filter:blur(4px);">
      <div style="background:var(--card, #1e293b); color:var(--text, #fff); width:100%; max-width:860px; max-height:92vh; border-radius:14px; display:flex; flex-direction:column; box-shadow:0 12px 30px rgba(0,0,0,0.6); overflow:hidden; border:1px solid var(--card-border, rgba(255,255,255,0.12)); font-family:inherit;">
        <!-- Header -->
        <div style="padding:14px 20px; border-bottom:1px solid var(--card-border, rgba(255,255,255,0.12)); display:flex; justify-content:space-between; align-items:center; background:var(--bg, #0f172a);">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-size:18px;">📊</span>
            <h3 style="margin:0; font-size:16px; font-weight:800; color:var(--text, #fff); letter-spacing:-0.3px;">시트 데이터 검증 (앱 vs VM)</h3>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <button onclick="window.openSheetVerificationModal(true)" style="background:linear-gradient(135deg, #6366f1, #4f46e5); color:#fff; border:none; border-radius:6px; padding:5px 12px; font-size:11px; font-weight:700; cursor:pointer; display:flex; align-items:center; gap:4px;">🔄 새로고침</button>
            <button onclick="document.getElementById('${modalId}').remove()" style="background:transparent; border:none; color:var(--text-muted, #94a3b8); font-size:20px; font-weight:700; cursor:pointer; line-height:1; padding:2px 6px;">✕</button>
          </div>
        </div>

        <!-- Body -->
        <div id="${modalId}_body" style="padding:20px; overflow-y:auto; flex:1;">
          ${initialBodyHtml}
        </div>

        <!-- Footer -->
        <div style="padding:12px 20px; border-top:1px solid var(--card-border, rgba(255,255,255,0.1)); display:flex; justify-content:space-between; align-items:center; background:var(--bg, #0f172a);">
          <div style="font-size:11px; color:var(--text-muted, #94a3b8);">
            ℹ️ 시트의 전날 종가/스냅샷을 기반으로 생성된 금일 데이터와 JSON 매수티어별 내역을 실시간 비교합니다.
          </div>
          <button onclick="document.getElementById('${modalId}').remove()" style="background:var(--card, #334155); color:var(--text, #fff); border:1px solid var(--card-border, rgba(255,255,255,0.15)); border-radius:6px; padding:7px 18px; font-size:12px; font-weight:700; cursor:pointer;">닫기</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);

  // 캐시가 유효하면 즉시 리턴 (네트워크 지연/로딩 없음!)
  if (hasFreshCache) {
    return;
  }

  // Fetch VM Data and Render Content
  try {
    if (isSyncing && window.initDataFuture) {
      try { await window.initDataFuture; } catch (e) {}
    }
    const vmRes = await (window.BrokerService?.fetchSheetVerification ? window.BrokerService.fetchSheetVerification(forceReload) : fetch(`${window.WORKER3_URL || 'https://autumn-limit-001e-3.smw594.workers.dev'}/api/orders/verify-sheet?userId=${encodeURIComponent(window.myUserId || '')}${forceReload ? '&force=1' : ''}`, { headers: { 'x-app-key': window.BROKER_APP_KEY || '', 'x-user-id': window.myUserId || '' } }).then(r => r.json()));

    if (!vmRes || !vmRes.ok || !Array.isArray(vmRes.slotStates)) {
      throw new Error(vmRes?.reason || vmRes?.error || "VM 응답 데이터 형식이 올바르지 않습니다.");
    }

    // 캐시 저장
    window.__lastSheetVerificationVmRes = vmRes;
    window.__lastSheetVerificationTime = Date.now();

    const bodyEl = document.getElementById(`${modalId}_body`);
    if (bodyEl) {
      bodyEl.innerHTML = buildSheetVerificationBodyContent(vmRes);
    }
  } catch (err) {
    const bodyEl = document.getElementById(`${modalId}_body`);
    if (bodyEl) {
      bodyEl.innerHTML = `
        <div style="padding:30px 20px; text-align:center; color:#ef4444;">
          <div style="font-size:28px; margin-bottom:10px;">⚠️</div>
          <div style="font-weight:800; font-size:14px; margin-bottom:6px;">시트 검증 데이터 수집 실패</div>
          <div style="font-size:12px; color:var(--text-muted); margin-bottom:16px;">${err.message}</div>
          <button onclick="window.openSheetVerificationModal(true)" style="background:var(--primary, #6366f1); color:#fff; border:none; border-radius:6px; padding:6px 16px; font-weight:700; cursor:pointer;">🔄 재시도</button>
        </div>
      `;
    }
  }
};

// 📤 App3: 통합 주문표의 전체 통합 주문을 활성 브로커(키움/LS)로 일괄 전송
window.submitCombinedOrdersToBroker = async function() {
  let orders = window.__latestCombinedOrders;
  
  // Fallback: If __latestCombinedOrders is not populated yet, collect from active slots
  if (!orders || !orders.length) {
    const rawOrders = [];
    const maxSlots = window.MAX_SLOTS || 12;
    for (let i = 1; i <= maxSlots; i++) {
      if (typeof window.isSlotActive === 'function' && !window.isSlotActive(i)) continue;
      if (window.BrokerService && typeof window.BrokerService.isSlotForBroker === 'function' && !window.BrokerService.isSlotForBroker(i)) continue;
      const res = typeof window.getBestResult === 'function' ? window.getBestResult(window.lastBTResults?.[i], i) : window.lastBTResults?.[i];
      if (res && Array.isArray(res.orders)) {
        rawOrders.push(...res.orders);
      }
    }
    const tungFn = typeof window.run_tungchigi_master === 'function' ? window.run_tungchigi_master : null;
    if (tungFn && rawOrders.length > 0) {
      orders = tungFn(rawOrders);
    } else {
      orders = rawOrders;
    }
  }

  if (!orders || !orders.length) {
    alert("전송할 통합 주문이 없습니다.");
    return;
  }
  if (!window.BrokerService) {
    alert("BrokerService가 로드되지 않았습니다.");
    return;
  }

  const broker = window.BrokerService?.activeBroker || 'meritz';
  const brokerLabel = broker === 'meritz' ? '메리츠1증권' : (broker === 'meritz2' ? '메리츠2증권' : (broker === 'ls' ? 'LS증권' : '키움증권'));
  const slotRange = broker === 'meritz' ? '1~5' : (broker === 'meritz2' ? '6' : (broker === 'ls' ? '7~11' : '12'));

  const symbol = (typeof getSoleActiveTicker === 'function' ? getSoleActiveTicker() : '') || 'SOXL';

  // 실전/모의 계좌 상태 확인
  let modeLine = "";
  try {
    const st = await window.BrokerService.keyStatus(broker);
    if (st && st.success !== false) {
      if (!st.hasKey && !st.registered) {
        alert(`[${brokerLabel}] API 키가 등록되지 않았습니다.\n설정 → 🔐 브로커 API 키에서 먼저 등록하세요.`);
        return;
      }
      modeLine = String(st.paperMode) === "1"
        ? "🟡 모의투자 — 실제 체결되지 않습니다\n\n"
        : "🔴 실전 계좌 — 실제로 체결되어 돈이 나갑니다\n\n";
    }
  } catch (e) {
    modeLine = "⚠️ 실전/모의 확인 실패 — 실전일 수 있습니다\n\n";
  }

  const totalUsd = orders.reduce((s, o) => s + (Number(o[2]) || 0) * (Number(o[3]) || 0), 0);
  const summary = orders.map((o, idx) =>
    `${idx + 1}. ${o[0]}${o[1] ? `(${o[1]})` : ""} ${symbol} ${o[3]}주 @ $${Number(o[2]).toFixed(2)}`
  ).join("\n");

  const confirmMsg = `${modeLine}🏛️ [${brokerLabel} 통합 주문 전송]\n슬롯 범위: 슬롯 ${slotRange}\n총 주문 건수: ${orders.length}건\n총 예상 대금: $${totalUsd.toLocaleString(undefined, { minimumFractionDigits: 2 })}\n\n[주문 상세 목록]\n${summary}\n\n위 통합 주문을 ${brokerLabel}에 지금 전송하시겠습니까?`;

  if (!confirm(confirmMsg)) return;

  const btn = document.getElementById('btnSubmitCombinedOrders');
  const orgText = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `⏳ ${brokerLabel} 주문 전송 중...`;
  }

  const results = [];
  try {
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      const side = o[0] === '매수' ? 'BUY' : 'SELL';
      const ordType = o[1] || 'LOC';
      const price = Number(o[2]) || 0;
      const qty = Number(o[3]) || 0;

      try {
        const res = await window.BrokerService.sendOverseasOrder({
          broker,
          symbol,
          qty,
          price,
          side,
          ordType
        });
        const ok = res && (res.success || res.orderId || res.rsp_cd === "00000" || res.return_code === 0);
        const ordNo = res?.orderId || res?.ord_no || res?.OrdNo || "";
        const ordNoStr = ordNo ? ` (주문번호: ${ordNo})` : "";
        const errMsg = res?.error || res?.reason || res?.rsp_msg || res?.message || "실패";
        results.push(`[${i + 1}/${orders.length}] ${side}(${ordType}) $${price.toFixed(2)} x${qty}주 → ${ok ? '✅ 접수완료' + ordNoStr : '❌ ' + errMsg}`);
      } catch (err) {
        results.push(`[${i + 1}/${orders.length}] ${side}(${ordType}) $${price.toFixed(2)} x${qty}주 → ❌ ${err.message}`);
      }
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = orgText;
    }
  }

  // 주문 전송 후 캐시 무효화 및 화면 갱신
  try {
    if (window.BrokerReconcile && typeof window.BrokerReconcile.invalidate === 'function') {
      window.BrokerReconcile.invalidate();
    }
    if (typeof window.refreshOrderStatusCache === 'function') {
      window.refreshOrderStatusCache(true);
    }
  } catch (e) {
    console.warn("Status refresh error after submit:", e);
  }

  alert(`[${brokerLabel} 통합 주문 전송 결과]\n\n` + results.join("\n"));
};


// ⭐️ [단일 일치 판정] 통합 주문표 헤더 제목 및 [일치확인] 버튼 상태를 VM/앱/증권사 대조 결과에 따라 일괄 동기화
function updateCombinedOrderMatchStatus(opts = {}) {
  const compareBtns = document.querySelectorAll('#btnOrderCompare, #btnOrderCompareInOrder');
  const titleEl = document.getElementById('combinedOrderPanelTitle');
  const setBtns = (html, bg, title) => {
    compareBtns.forEach(b => {
      b.innerHTML = html;
      b.style.background = bg;
      if (title) b.title = title;
    });
  };
  const cache = window.orderStatusCache || {};
  const activeBr = (window.BrokerService && typeof window.BrokerService.activeBroker === 'string' && window.BrokerService.activeBroker.length > 1) 
    ? window.BrokerService.activeBroker : 'kiwoom';
  if (cache.lastBroker && cache.lastBroker !== activeBr) {
    cache.hasEverLoaded = false;
  }
  cache.lastBroker = activeBr;

  const currentPhase = typeof nyMarketPhaseForOrderCompare === 'function' ? nyMarketPhaseForOrderCompare() : 'reserved';
  const isBrokerPhase = currentPhase === 'order' || currentPhase === 'closed';

  // ⭐️ 데이터 로딩 완료 여부 확인
  // 예약 시간대: VM 데이터(vmOrdersChecked) 필요
  // 장중/체결시간대: VM 데이터(vmOrdersChecked) + 증권사 데이터(brokerOrdersChecked) 필요
  const isVmReady = !!cache.vmOrdersChecked;
  const isBrokerReady = isBrokerPhase ? !!cache.brokerOrdersChecked : true;
  const isDataReady = isVmReady && isBrokerReady && !cache.isLoading;

  // 데이터가 아직 준비되지 않은 경우
  if (!isDataReady) {
    // ⭐️ [깜빡임 방지] 이미 이전에 결과가 표시되었고(hasEverLoaded) 수동 강제 로딩 UI 요청이 아니라면 기존 상태 유지!
    if (cache.hasEverLoaded && !opts.forceLoadingUi) {
      return;
    }
    setBtns('확인중', 'linear-gradient(135deg, #64748b, #475569)', 'VM/앱/증권사 주문 데이터를 확인 중입니다...');
    if (titleEl) {
      titleEl.innerHTML = '통합 주문표 <span style="color:#94a3b8; font-size:11px; font-weight:700;">(확인중)</span>';
    }
    return;
  }

  // ⭐️ SSOT 공통 평가 함수로부터 정확한 일치 여부 획득
  const evalData = window.getCombinedOrderEvaluationData();

  // 앱 슬롯별 백테스트 계산이 진행 중인 경우 불일치가 아닌 계산중으로 표시
  if (evalData.isPendingCalculation) {
    setBtns('계산중', 'linear-gradient(135deg, #64748b, #475569)', '주문표 백테스트 계산이 진행 중입니다...');
    if (titleEl) {
      titleEl.innerHTML = '통합 주문표 <span style="color:#94a3b8; font-size:11px; font-weight:700;">(계산중)</span>';
    }
    return;
  }

  const isAllMatched = evalData.isAllMatched;
  const isHoliday = evalData.isHoliday;

  // Save Final Verdict & Mark as loaded
  cache.hasEverLoaded = true;
  cache.lastVerdict = isAllMatched ? 'matched' : 'mismatched';
    
    try {
      const evalDataForLog = evalData;
      const cacheForLog = cache;
      const symbolLog = evalData.symbol;
      const isBrokerPhaseLog = evalData.isBrokerPhase;
      const isDataReadyLog = isDataReady;
      
      // --- 대조 결과 로깅 (VM으로 전송) ---
      // ⚠️ 발주 직후 첫 1분(09:20 ET / 한국 22:20)은 VM이 순차 발주 중인 In-Flight 상태이므로
      // 증권사에 아직 주문이 접수되기 전 일시적인 0주를 '발주 실패/거부'로 오판하여 로깅하는 것을 방지
      const isDispatchWindow = (() => {
        try {
          const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit" }).formatToParts(new Date());
          const hh = Number((parts.find(p => p.type === "hour") || {}).value || 0) % 24;
          const mm = Number((parts.find(p => p.type === "minute") || {}).value || 0);
          return (hh === 9 && mm === 20);
        } catch (_) { return false; }
      })();

      // ⚠️ 장마감 체결 대조 시간대(isClosedPhase, 한국 05:00~06:20)에는 미체결 LOC 주문이 체결되지 않아 brMap(체결내역)이 0이 되는 것이 정상이므로,
      // 순수 장중 시간대(!isClosedPhase)에만 증권사 호가창 미접수를 '발주 실패'로 판정해야 한다.
      if (isDataReadyLog && isBrokerPhaseLog && !evalDataForLog.isClosedPhase && !isDispatchWindow) {
        const mismatches = [];
        evalDataForLog.allKeys.forEach(k => {
          const vQty = evalDataForLog.vmMap[k] || 0;
          const aQty = evalDataForLog.appMap[k] || 0;
          const bQty = evalDataForLog.brMap[k] || 0;
          
          if (vQty > 0 && bQty === 0) {
            const [side, type, price] = k.split('|');
            const sStr = side === 'buy' ? '매수' : '매도';
            mismatches.push(`❌ 발주 실패: 주문 취소됨 또는 증권사 거부 (${vQty}주 누락) [${symbolLog} ${sStr} @${price} ${type}]`);
          } else if (vQty > 0 && bQty > 0 && vQty !== bQty) {
            const [side, type, price] = k.split('|');
            const sStr = side === 'buy' ? '매수' : '매도';
            mismatches.push(`❌ 수량 불일치: VM ${vQty}주 vs 증권사 ${bQty}주 [${symbolLog} ${sStr} @${price} ${type}]`);
          }
        });
        
        const logHash = mismatches.join(';');
        if (mismatches.length > 0 && cacheForLog.lastLogHash !== logHash) {
          cacheForLog.lastLogHash = logHash;
          const userId = window.myUserId || localStorage.getItem("vtotal3_id") || "";
          if (userId) {
            mismatches.forEach(msg => {
              if (window.BrokerService && typeof window.BrokerService.pushLog === 'function') {
                window.BrokerService.pushLog(userId, msg).catch(e => {});
              }
            });
          }
        }
      }
    } catch(e) { console.error("Log eval error", e); }

  // Update UI Elements
  if (isHoliday) {
    setBtns('휴장일', 'linear-gradient(135deg, #8b5cf6, #6d28d9)', '미국 증시 휴장일입니다.');
  } else if (isAllMatched) {
    setBtns('주문표일치', 'linear-gradient(135deg, #10b981, #047857)', 'VM/앱/증권사 주문표가 일치합니다.');
  } else {
    setBtns('주문표불일치', 'linear-gradient(135deg, #ef4444, #b91c1c)', 'VM/앱/증권사 주문표에 불일치가 있습니다.');
  }

  if (titleEl) {
    if (isHoliday) {
      if (isAllMatched) {
        titleEl.innerHTML = '통합 주문표 <span style="color:#8b5cf6; font-size:11px; font-weight:800;">(휴장일·일치)</span>';
      } else {
        titleEl.innerHTML = '통합 주문표 <span style="color:#ef4444; font-size:11px; font-weight:800;">(휴장일·불일치)</span>';
      }
    } else {
      if (isAllMatched) {
        titleEl.innerHTML = '통합 주문표 <span style="color:#10b981; font-size:11px; font-weight:800;">(일치)</span>';
      } else {
        titleEl.innerHTML = '통합 주문표 <span style="color:#ef4444; font-size:11px; font-weight:800;">(불일치)</span>';
      }
    }
  }

  // ⭐️ 수동 대조 모달이 열려 있다면 모달 내용도 즉시 실시간 갱신!
  if (typeof window.updateOrderCompareModalDOM === 'function') {
    window.updateOrderCompareModalDOM();
  }
}
window.updateCombinedOrderMatchStatus = updateCombinedOrderMatchStatus;
