/**
 * App 3 Broker Reconcile Service (ported from App1's Kiwoom reconciliation, adapted for US stocks).
 *
 * Provides the shared data layer for four features:
 *   1. 계좌 정보          — live balance/USD cash modal
 *   2. 보유현황 일치       — holdings vs broker BUY fills
 *   3. 실전매도내역 일치    — sell trades vs broker SELL fills
 *   4. 키움/LS 매수매도내역 — raw fills table
 *
 * Both brokers go through the same GCP VM proxy (BrokerService), so one cache serves all views.
 *
 * ⚠️ Proxy response contract (proxy/broker3-proxy.js must map real broker TRs to this shape):
 *   /balance → { usdCash, buyingPowerUsd, holdings:[{symbol,qty,avgPrice,currentPrice,evalPnlUsd}] }
 *   /fills   → { executions:[{id,symbol,side:"BUY"|"SELL",qty,price,time,marketDate?}] }
 *   `marketDate` (NY trading date, YYYY-MM-DD) is preferred; otherwise `time` is converted from KST.
 */

(function () {
  "use strict";

  const CACHE_MS = 60000; // 1분 캐시 (키움·메리츠·LS 공통 1분 주기 갱신)
  const BROKERS = ["kiwoom", "meritz", "meritz2", "ls"];
  const BROKER_LABEL = { kiwoom: "🟢 키움", meritz: "🟠 메리츠1", meritz2: "🟢 메리츠2", ls: "🟣 LS증권" };

  const fillsCache = {};   // broker → { at, data }
  const fillsPromise = {};
  const balanceCache = {}; // broker → { at, data }
  const balancePromise = {};

  function getCachedBalance(broker) {
    const target = broker || (window.BrokerService ? window.BrokerService.activeBroker : "kiwoom");
    const uid = (window.BrokerService && typeof window.BrokerService.getUserId === 'function')
      ? window.BrokerService.getUserId()
      : (localStorage.getItem("vtotal3_id") || "");
    if (!uid) return null;
    const c = balanceCache[target];
    if (c && c.data && c.uid === uid) return c.data;
    // 📸 [스냅샷 캐시]: 메모리 캐시가 없더라도 로컬 스토리지에 저장된 마지막 계좌 스냅샷 즉시 반환
    try {
      const snapKey = `vtotal3_balance_snap_${target}_${uid}`;
      const snapStr = localStorage.getItem(snapKey);
      if (snapStr) {
        const snap = JSON.parse(snapStr);
        if (snap && snap.success !== false) {
          balanceCache[target] = { at: 0, data: snap, uid }; // 메모리 캐시에도 적재
          return snap;
        }
      }
    } catch (e) {
      console.warn("[BrokerReconcile] getCachedBalance snapshot load error:", e);
    }
    return null;
  }

  // ─────────── date helpers (US market date, not KST calendar date) ───────────
  // A fill at 05:00 KST belongs to the PREVIOUS New York trading day, so a naive
  // substring of a KST timestamp would bucket it one day late.
  function nyDateKey(dt) {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(dt);
    } catch (e) {
      return "";
    }
  }

  function normalizeMarketDate(row) {
    if (!row) return "";
    // 1) explicit market date from the proxy wins
    const explicit = row.marketDate || row.date || "";
    const plain = String(explicit).replace(/[^0-9]/g, "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(explicit))) return String(explicit);
    if (plain.length === 8) return `${plain.slice(0, 4)}-${plain.slice(4, 6)}-${plain.slice(6, 8)}`;

    // 2) derive from a KST timestamp string
    const t = String(row.time || row.timestamp || "");
    const m = t.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      const [, y, mo, d, hh = "0", mi = "0", ss = "0"] = m;
      const isKst = /KST/i.test(t) || !/UTC|Z|GMT/i.test(t); // proxy reports KST by default
      const dt = isKst
        ? new Date(Date.UTC(+y, +mo - 1, +d, +hh - 9, +mi, +ss))
        : new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss));
      return nyDateKey(dt) || `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    return "";
  }

  // App holdings/trades store dates as YYYY-MM-DD (formatDateNY) but sheet-restored
  // rows can arrive as 26/07/21 or 2026.7.21 — normalize both sides before comparing.
  function normalizeDateKey(v) {
    const s = String(v || "").trim();
    if (!s || s === "-") return "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    // Separator form first — "2026.7.5" has 6 digits but is NOT YYMMDD, so the
    // digit-count shortcut below must never see a separated date.
    const parts = s.split(/[-/.]/).map(p => p.trim()).filter(Boolean);
    if (parts.length === 3 && parts.every(p => /^\d{1,4}$/.test(p))) {
      let [y, mo, d] = parts;
      if (y.length <= 2) y = "20" + y.padStart(2, "0");
      return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    const digits = s.replace(/[^0-9]/g, "");
    if (digits.length === 8) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
    if (digits.length === 6) return `20${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`;
    return "";
  }

  const normSymbol = (s) => String(s || "").trim().toUpperCase();
  // 슬롯→브로커 판정은 BrokerService가 단일 진실 공급원이다(services/broker-service.js).
  // 예전엔 여기에 `slot<=3`이 따로 복사돼 있어, 경계값을 바꿀 때 한쪽만 고치면
  // 체결 대조가 엉뚱한 브로커 계좌를 보게 됐다.
  const brokerForSlot = (slot) => (window.BrokerService
    ? window.BrokerService.brokerForSlot(slot)
    : (Number(slot) <= 5 ? "meritz" : (Number(slot) === 6 ? "meritz2" : (Number(slot) <= 11 ? "ls" : "kiwoom"))));

  // ─────────── cached proxy reads ───────────
  function hydrateFillsSnapshots() {
    try {
      const uid = (window.BrokerService && typeof window.BrokerService.getUserId === 'function')
        ? window.BrokerService.getUserId()
        : (localStorage.getItem("vtotal3_id") || "");
    if (!uid) return null;
      let hydratedAny = false;
      for (const br of BROKERS) {
        const snapStr = localStorage.getItem(`vtotal3_fills_snap_${br}_${uid}`);
        if (snapStr) {
          const snap = JSON.parse(snapStr);
          if (snap && snap.success !== false) {
            if (!fillsCache[br]) fillsCache[br] = { at: 0, data: snap, uid };
            ingest(br, snap, true); // ⭐️ isSnapshot = true
            hydratedAny = true;
          }
        }
      }
      if (hydratedAny) state.ready = true;
    } catch (e) {
      console.warn("[BrokerReconcile] hydrateFillsSnapshots error:", e);
    }
  }

  async function getFills(broker, force = false, days = null) {
    const now = Date.now();
    const uid = (window.BrokerService && typeof window.BrokerService.getUserId === 'function')
      ? window.BrokerService.getUserId()
      : (localStorage.getItem("vtotal3_id") || "");
    if (!uid) return null;
    const c = fillsCache[broker];
    if (!force && c && c.uid === uid && now - c.at < CACHE_MS && (!days || c.days >= days)) return c.data;
    const pKey = `${broker}_${uid}_${days || 60}_${force ? 1 : 0}`;
    if (!fillsPromise[pKey]) {
      fillsPromise[pKey] = window.BrokerService.fetchOverseasFills(broker, days, force)
        .finally(() => { fillsPromise[pKey] = null; });
    }
    const data = await fillsPromise[pKey];
    if (data && data.success !== false) {
      fillsCache[broker] = { at: Date.now(), data, uid, days: days || 60 };
      ingest(broker, data, false);
      state.ready = true;
      try {
        localStorage.setItem(`vtotal3_fills_snap_${broker}_${uid}`, JSON.stringify(data));
      } catch (e) {
        console.warn("[BrokerReconcile] fills snapshot save error:", e);
      }
// [Render Loop Defense] getFills pure data fetch
    }
    return data;
  }

  async function getBalance(broker) {
    const now = Date.now();
    const uid = (window.BrokerService && typeof window.BrokerService.getUserId === 'function')
      ? window.BrokerService.getUserId()
      : (localStorage.getItem("vtotal3_id") || "");
    if (!uid) return null;
    const c = balanceCache[broker];
    if (c && c.uid === uid && now - c.at < CACHE_MS) return c.data;
    const bKey = `${broker}_${uid}`;
    if (!balancePromise[bKey]) {
      balancePromise[bKey] = window.BrokerService.fetchOverseasBalance(broker)
        .finally(() => { balancePromise[bKey] = null; });
    }
    // 키 등록 여부는 VM이 판별한다(키는 VM에만 저장 — 골든 룰 5).
    // VM이 "키 미등록" 400을 주면 그 메시지가 그대로 error로 표시된다.
    let data = await balancePromise[bKey];
    if (!data) {
      data = {
        success: false,
        broker: broker.toUpperCase(),
        error: "VM 프록시 서버 통신 대기 중 (잠시 후 다시 [🔄 새로고침]을 눌러주세요)"
      };
    }
    if (data && data.success !== false) {
      balanceCache[broker] = { at: Date.now(), data, uid };
      // 📸 [스냅샷 영구 저장]: 로딩 전 선표시를 위해 로컬 스토리지에 마지막 정상 계좌 데이터 영구 보관
      try {
        const snapKey = `vtotal3_balance_snap_${broker}_${uid}`;
        localStorage.setItem(snapKey, JSON.stringify(data));
      } catch (e) {
        console.warn("[BrokerReconcile] balance snapshot save error:", e);
      }
    }
    return data;
  }

  function invalidate() {
    BROKERS.forEach(b => { fillsCache[b] = null; balanceCache[b] = null; });
    window.lastAccountNo = "";
    state.ready = false;
    state.failed = false;
    state.rows = [];
    state.buy.clear();
    state.sell.clear();
    state.coveredDates.clear();
  }

  function invalidateBroker(broker) {
    if (broker) {
      fillsCache[broker] = null;
      balanceCache[broker] = null;
    }
  }

  // ─────────── fill maps ───────────
  // state.buy / state.sell : Map<`SYMBOL|YYYY-MM-DD`, {qty, cost}>
  // state.coveredDates     : Set<YYYY-MM-DD> — dates the broker actually reported.
  //   A holding whose date is NOT covered is '미확인', never '불일치' — absence of
  //   data must not be rendered as a contradiction.
  const state = { buy: new Map(), sell: new Map(), coveredDates: new Set(), ready: false, failed: false, rows: [], liveSynced: {} };

  // ⚠️ 2026-07-30까지 키가 `symbol|date`뿐이라 키움·LS가 같은 종목을 같은 날 매매하면
  //    두 브로커의 체결이 한 칸에 합쳐졌다(수량 합산, 평균가 뒤섞임). 슬롯 1~3=키움,
  //    4~6=LS인데 조회는 항상 브로커별이라 이제 broker를 키에 포함해 완전히 분리한다.
  function ingest(broker, data, isSnapshot = false) {
    const rows = Array.isArray(data && data.executions) ? data.executions
      : (Array.isArray(data && data.rows) ? data.rows : []);
    
    // 해당 브로커의 기존 데이터 클리어
    state.rows = state.rows.filter(r => r.broker !== broker);
    for (const [k] of state.buy) { if (k.startsWith(broker + "|")) state.buy.delete(k); }
    for (const [k] of state.sell) { if (k.startsWith(broker + "|")) state.sell.delete(k); }
    for (const dKey of state.coveredDates) { if (dKey.startsWith(broker + "|")) state.coveredDates.delete(dKey); }

    // 체결내역 조회 시: 당일/전일(최근 2일)만 기본 조회 확인 날짜로 등록
    // (과거 일자는 브로커가 실제 반환한 executions에 체결이 존재하는 날짜만 아래 249라인에서 coveredDates로 등록됨)
    // ⭐️ [가짜 미체결 방지]: 실시간 서버 조회일 때만 당일/전일(최근 2일)을 기본 조회 확인 날짜로 등록
    // 로컬 스냅샷 복원 시에는 당일/전일을 임의로 coveredDates에 넣지 않는다!
    // (서버에서 실시간 체결을 실제로 수신하기 전까지 당일 거래가 0체결로 오인되어 '60미체결'이 뜨는 버그 원천 차단)
    if (!isSnapshot) {
      const now = Date.now();
      for (let i = 0; i < 2; i++) {
        const d = new Date(now - i * 86400000);
        const ymdKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
        state.coveredDates.add(`${broker}|${ymdKey}`);
      }
      if (!state.liveSynced) state.liveSynced = {};
      state.liveSynced[broker] = true;
    }

    // 1st pass: build symbol map from id / ord_no
    const symByOrdId = new Map();
    rows.forEach(r => {
      const sym = normSymbol(r.symbol || r.ticker || r.stk_cd || r.IsuNo || r.ShtnIsuNo);
      if (sym) {
        if (r.id) symByOrdId.set(String(r.id), sym);
        if (r.ord_no) symByOrdId.set(String(r.ord_no), sym);
        if (r.org_ord_no) symByOrdId.set(String(r.org_ord_no), sym);
      }
    });

    let lastKnownSym = "";
    rows.forEach(r => {
      let symbol = normSymbol(r.symbol || r.ticker || r.stk_cd || r.IsuNo || r.ShtnIsuNo);
      if (!symbol && r.id && symByOrdId.has(String(r.id))) symbol = symByOrdId.get(String(r.id));
      if (!symbol && r.ord_no && symByOrdId.has(String(r.ord_no))) symbol = symByOrdId.get(String(r.ord_no));
      if (!symbol && r.org_ord_no && symByOrdId.has(String(r.org_ord_no))) symbol = symByOrdId.get(String(r.org_ord_no));
      if (symbol) lastKnownSym = symbol;
      if (!symbol && lastKnownSym) symbol = lastKnownSym;
      if (!symbol && typeof getSoleActiveTicker === 'function') symbol = normSymbol(getSoleActiveTicker());
      if (!symbol) symbol = "SOXL"; // Fallback to primary SOXL if completely unidentified

      const date = normalizeMarketDate(r);
      const qty = Math.abs(Number(r.filledQty != null ? r.filledQty : r.qty) || 0);
      const price = Math.abs(Number(r.filledPrice != null ? r.filledPrice : r.price) || 0);
      if (!symbol || !date || qty <= 0) return;
      const side = String(r.side || "").toUpperCase();
      const isBuy = side.includes("BUY") || side.includes("매수");
      const target = isBuy ? state.buy : state.sell;
      const key = `${broker}|${symbol}|${date}`;
      const cur = target.get(key) || { qty: 0, cost: 0 };
      cur.qty += qty;
      cur.cost += qty * price;
      target.set(key, cur);
      state.coveredDates.add(`${broker}|${date}`);
      state.rows.push({ ...r, broker, _symbol: symbol, _date: date, _qty: qty, _price: price, _isBuy: isBuy });
    });
  }

  hydrateFillsSnapshots();

  const onDoneCallbacks = [];
  let refreshPromise = null;
  async function refreshFills(targetBroker, onDone, force = false, days = null) {
    if (typeof targetBroker === "boolean") {
      force = targetBroker;
      targetBroker = null;
    } else if (typeof targetBroker === "function") {
      if (typeof onDone === "boolean") force = onDone;
      onDone = targetBroker;
      targetBroker = null;
    } else if (typeof onDone === "boolean") {
      force = onDone;
      onDone = null;
    }
    if (typeof onDone === "function") onDoneCallbacks.push(onDone);
    if (refreshPromise) return await refreshPromise;
    if (!window.BrokerService) {
      const cbs = onDoneCallbacks.splice(0, onDoneCallbacks.length);
      for (const cb of cbs) {
        try { cb(); } catch (e) {}
      }
      return;
    }

    refreshPromise = (async () => {
      try {
        // ⚡ 모든 화면은 현재 활성 브로커(activeBroker) 슬롯만 표시하므로,
        //    명시적으로 'all'을 지정한 경우가 아니면 활성(또는 지정된) 브로커 1개만 조회한다.
        const activeBr = (window.BrokerService && window.BrokerService.activeBroker)
          || localStorage.getItem("vtotal3_active_broker")
          || "meritz";
        const brokersToFetch = targetBroker === "all"
          ? BROKERS
          : [targetBroker || activeBr];
        let anyOk = false;

        const tasks = brokersToFetch.map(async (br) => {
          try {
            const d = await getFills(br, force, days);
            if (d && d.success !== false) {
              anyOk = true;
              state.ready = true;
// [Render Loop Defense] per-task render disabled
            }
            return d;
          } catch (e) {
            return null;
          }
        });

        await Promise.allSettled(tasks);
        state.ready = true;
        state.failed = !anyOk;
        if (anyOk) {
          if (window.UI?.holdings?.renderCombinedHoldings) {
            try { window.UI.holdings.renderCombinedHoldings(); } catch (e) {}
          }
          if (window.UI?.tradeHistory?.renderDBTradeHistory && (!window.historyViewMode || window.historyViewMode === 'strategy')) {
            try {
              if (typeof window.lastTradeHistoryRenderSignature !== 'undefined') window.lastTradeHistoryRenderSignature = '';
              window.UI.tradeHistory.renderDBTradeHistory();
            } catch (e) {}
          }
        }
      } finally {
        refreshPromise = null;
        const cbs = onDoneCallbacks.splice(0, onDoneCallbacks.length);
        for (const cb of cbs) {
          try { cb(); } catch (e) {}
        }
      }
    })();
    return await refreshPromise;
  }

  // ─────────── 퉁치기(상계) 수량 산출 ───────────
  /**
   * 특정 브로커, 종목, 거래일에 대해 매도와 매수가 1:1 퉁치기(상계)된 수량을 산출한다.
   * 당일 및 과거 거래일 공통: 동일 브로커 내 슬롯들의 매수합과 매도합의 상계 수량(Math.min) 반환.
   */
  function getNettedQtyForTickerDate(tickerCode, dateStr, broker, forSell = false) {
    if (!tickerCode || !dateStr) return 0;
    const sym = normSymbol(tickerCode);
    const targetDate = typeof normalizeDateKey === 'function' ? normalizeDateKey(dateStr) : dateStr;
    if (!sym || !targetDate) return 0;

    const targetBroker = broker || (window.BrokerService ? window.BrokerService.activeBroker : 'kiwoom');
    let appSellQty = 0;
    let appBuyQty = 0;

    const maxSlots = window.MAX_SLOTS || 12;
    for (let s = 1; s <= maxSlots; s++) {
      if (typeof window.isSlotActive === 'function' && !window.isSlotActive(s)) continue;
      const sBroker = window.BrokerService ? window.BrokerService.brokerForSlot(s) : (s <= 5 ? 'meritz' : (s === 6 ? 'meritz2' : (s <= 11 ? 'ls' : 'kiwoom')));
      if (sBroker !== targetBroker) continue;

      const sTicker = normSymbol(window.slotConfigs?.[s]?.basics?.ticker || '');
      if (sTicker !== sym) continue;

      const res = typeof window.getBestResult === 'function'
        ? window.getBestResult(window.lastBTResults?.[s], s)
        : window.lastBTResults?.[s];
      if (!res) continue;

      // 1) 매도 수량 합산: res.trades에서 청산일이 targetDate인 건
      let trades = Array.isArray(res.trades) ? res.trades : [];
      if (trades.length === 0 && window.lastMyPerfData?.[`strat${s}`]?.logs) {
        if (typeof window.reconstructRealTrades === 'function') {
          trades = window.reconstructRealTrades(window.lastMyPerfData[`strat${s}`].logs, s);
        } else if (window.UI?.tradeHistory?.reconstructRealTrades) {
          trades = window.UI.tradeHistory.reconstructRealTrades(window.lastMyPerfData[`strat${s}`].logs, s);
        }
      }

      trades.forEach(t => {
        const sDate = typeof normalizeDateKey === 'function' ? normalizeDateKey(t.sellDate || t.sell_date || '') : (t.sellDate || '');
        if (sDate === targetDate) {
          appSellQty += Math.round(Number(t.qty || 0));
        }
      });

      // 2) 매수 수량 합산:
      // A) 현재 보유 중인 꾸러미(res.inv) 중 진입일이 targetDate인 건
      const inv = Array.isArray(res.inv) ? res.inv : [];
      inv.forEach(h => {
        const bDate = typeof normalizeDateKey === 'function' ? normalizeDateKey(h.buyDate || h.buy_date || '') : (h.buyDate || '');
        if (bDate === targetDate) {
          appBuyQty += Math.round(Number(h.qty || 0));
        }
      });

      // B) ⭐️ [과거 매매 상계 복원] 과거에 매수했다가 이미 매도 청산된 거래(trades) 중 진입일이 targetDate인 건도 매수 수량으로 합산!
      // (과거에 진입하여 나중에 매도된 수량은 res.inv에 없고 trades에만 있으므로, 이를 더해야 당일 퉁치기 상계 수량이 정확히 산출됨)
      trades.forEach(t => {
        const bDate = typeof normalizeDateKey === 'function' ? normalizeDateKey(t.buyDate || t.buy_date || '') : (t.buyDate || '');
        if (bDate === targetDate) {
          appBuyQty += Math.round(Number(t.qty || 0));
        }
      });
    }

    if (appSellQty <= 0 || appBuyQty <= 0) return 0;
    const plannedNetted = Math.min(appSellQty, appBuyQty);
    return plannedNetted;
  }
  window.getNettedQtyForTickerDate = getNettedQtyForTickerDate;

  // ─────────── reconcile status ───────────
  // Compare rounded quantities only. Prices differ legitimately (limit vs fill),
  // so a price gap alone is surfaced in the tooltip, not as a mismatch.
  // ⭐️ 브로커별 특정 종목의 앱 내 전체 슬롯 보유수량 합산 함수
  function getTotalAppHoldingQty(symbol, broker) {
    const sym = normSymbol(symbol);
    const targetBroker = broker || (window.BrokerService ? window.BrokerService.activeBroker : 'meritz');
    let totalQty = 0;
    const maxSlots = window.MAX_SLOTS || 12;
    for (let sNum = 1; sNum <= maxSlots; sNum++) {
      const b = brokerForSlot(sNum);
      if (b !== targetBroker) continue;
      const sCfg = window.slotConfigs?.[sNum];
      const sTicker = normSymbol(sCfg?.basics?.ticker || "");
      let res = null;
      if (typeof window.getBestResult === 'function' && window.lastBTResults) {
        try { res = window.getBestResult(window.lastBTResults[sNum], sNum); } catch (e) {}
      }
      if (!res) {
        res = window.cachedBacktestResults?.[sNum] || window.cachedResults?.[sNum];
      }
      if (!res) continue;
      const inv = Array.isArray(res.inv) ? res.inv : [];
      inv.forEach(h => {
        const hTicker = normSymbol(h.ticker || sTicker);
        if (hTicker === sym) {
          totalQty += Math.round(Number(h.qty || 0));
        }
      });
    }
    return totalQty;
  }

  function statusFor(map, broker, symbol, dateKey, appQty, nettedQty = 0, isBuyReconcile = false, totalAppQtyForSym = null) {
    if (!state.ready) return { status: state.failed ? "unknown" : "loading" };
    const sym = normSymbol(symbol);
    const date = normalizeDateKey(dateKey);
    if (!sym || !date) return { status: "unknown" };
    if (!state.coveredDates.has(`${broker}|${date}`)) {
      // ⭐️ [보류 개선]: 체결내역(executions)의 조회 기간 밖(pending)인 과거 보유 종목이더라도,
      // 브로커 잔고(balance)에 해당 종목이 정상 보유 중이고 수량이 부합하면 '일치(match)'로 인정!
      if (isBuyReconcile) {
        const bal = getCachedBalance(broker);
        const holdings = (bal && Array.isArray(bal.holdings)) ? bal.holdings : [];
        const balItem = holdings.find(h => normSymbol(h.symbol || h.ticker || h.stk_cd || h.IsuNo || h.ShtnIsuNo) === sym);
        if (balItem) {
          const liveBalQty = Math.round(Number(balItem.qty || balItem.poss_qty || 0));
          const totalExpected = Math.round(Number(totalAppQtyForSym) || getTotalAppHoldingQty(sym, broker));
          const roundedAppQty = Math.round(Number(appQty) || 0);
          if (liveBalQty > 0 && totalExpected > 0) {
            const diff = liveBalQty - totalExpected;
            if (diff === 0) {
              return { status: "match", appQty: roundedAppQty, liveQty: roundedAppQty, diff: 0, fromBalance: true, balTotalQty: liveBalQty };
            } else if (diff > 0) {
              return { status: "overbuy", appQty: roundedAppQty, liveQty: liveBalQty, diff, overQty: diff, fromBalance: true, balTotalQty: liveBalQty };
            }
            // ⭐️ [가짜 미체결 방지]: 잔고가 부족한 경우(diff < 0)는 최신 체결이 아직 미반영된 과거 잔고 스냅샷일 수 있으므로
            // 함부로 '미체결'로 오판하지 않고 체결내역 대조 대기(pending, 보류)로 안전하게 처리!
          }
        }
      }
      return { status: "pending", appQty };
    }
    const live = map.get(`${broker}|${sym}|${date}`);
    let rawLiveQty = live ? Math.round(live.qty || 0) : 0;
    // ⭐️ 매수 대조 시 당일에 신규 매수와 매도 상계(nettedQty > 0)가 있었던 경우에 한해,
    // 브로커의 당일 실매도 체결(예: 14:09 1주 매도)을 순 체결량으로 반영!
    // (10/12: 매수 101 - 실매도 1 = 100 순매수 체결 ➔ 11과매수 산출!)
    // (10/9처럼 상계가 없는 날은 매수 체결량 494주를 그대로 보존하여 정상 490주 일치 보장!)
    if (isBuyReconcile && nettedQty > 0) {
      const liveSell = state.sell.get(`${broker}|${sym}|${date}`);
      const rawLiveSellQty = liveSell ? Math.round(liveSell.qty || 0) : 0;
      rawLiveQty = Math.max(0, rawLiveQty - rawLiveSellQty);
    }
    const effectiveLiveQty = rawLiveQty + Math.round(nettedQty || 0);
    const roundedAppQty = Math.round(Number(appQty) || 0);
    if (effectiveLiveQty <= 0) return { status: "mismatch", appQty: roundedAppQty, liveQty: 0, livePrice: 0, diff: -roundedAppQty, underQty: roundedAppQty };
    const livePrice = (live && live.qty > 0) ? (live.cost / live.qty) : 0;
    const diff = effectiveLiveQty - roundedAppQty;
    if (diff === 0) {
      return { status: "match", appQty: roundedAppQty, liveQty: effectiveLiveQty, livePrice, nettedQty, diff: 0 };
    } else if (diff > 0) {
      return { status: "overbuy", appQty: roundedAppQty, liveQty: effectiveLiveQty, livePrice, nettedQty, diff, overQty: diff };
    } else {
      return { status: "mismatch", appQty: roundedAppQty, liveQty: effectiveLiveQty, livePrice, nettedQty, diff, underQty: Math.abs(diff) };
    }
  }

  // broker는 필수가 아니라 편의상 기본값을 둔다 — 실제로는 항상 brokerForSlot(slotNum)으로
  // 넘겨받아야 한다(안 넘기면 슬롯 4~6=LS 데이터를 잘못 키움 쪽에서 찾게 된다).
  const holdingStatus = (symbol, buyDate, appQty, broker = "kiwoom", appSellQty = 0, nettedQty = null, totalAppQtyForSym = null) => {
    // ⭐️ 총량 비교: 계획 총매수량(appQty) vs (실제 순매수체결 + 퉁치기 상계수량)
    // 101 실매수 - 1 실매도 = 100 순매수. 여기에 106 상계 더하면 206.
    // 계획 195 대비 정확히 11주 과매수 산출!
    const rawAppQty = Math.round(Number(appQty) || 0);
    const effectiveNetted = (nettedQty !== null && nettedQty !== undefined)
      ? Number(nettedQty)
      : getNettedQtyForTickerDate(symbol, buyDate, broker, false);
    return statusFor(state.buy, broker, symbol, buyDate, rawAppQty, effectiveNetted, true, totalAppQtyForSym);
  };
  const sellStatus = (symbol, sellDate, appQty, broker = "kiwoom") => {
    const effectiveNetted = getNettedQtyForTickerDate(symbol, sellDate, broker, true);
    return statusFor(state.sell, broker, symbol, sellDate, appQty, effectiveNetted, false);
  };

  function badge(st) {
    const isLight = typeof document !== 'undefined' && document.body && document.body.classList.contains('light-mode');
    const textMuted = isLight ? '#64748b' : '#94a3b8';
    switch (st && st.status) {
      case "match": return { text: "일치", icon: "✓", color: isLight ? "#1d4ed8" : "#3b82f6" };
      case "overbuy": return { text: `${Math.round(st.overQty || st.diff || 0)}과매수`, icon: "", color: "#f59e0b" };
      case "oversold": return { text: `${Math.round(st.overQty || st.diff || 0)}과매도`, icon: "", color: "#f59e0b" };
      case "mismatch": {
        const missQty = Math.round(st.underQty || Math.abs(st.diff || 0) || st.appQty || 0);
        return { text: missQty > 0 ? `${missQty}미체결` : "불일치", icon: "", color: "#ef4444" };
      }
      case "loading": return { text: "보류", icon: "△", color: textMuted };
      case "pending": return { text: "보류", icon: "△", color: textMuted };
      default: return { text: "미확인", icon: "△", color: textMuted };
    }
  }

  function badgeTitle(st) {
    if (!st) return "";
    if (st.fromBalance) {
      if (st.status === "match") {
        return `title="브로커 잔고 대조 일치 — 계좌 총 보유수량(${st.balTotalQty || st.liveQty}주)과 앱 보유수량 일치"`;
      }
      if (st.status === "overbuy") {
        return `title="브로커 잔고 과보유 — 계좌 총 보유수량(${st.balTotalQty}주) > 앱(${st.balTotalQty - st.overQty}주) (+${st.overQty}과매수)"`;
      }
      if (st.status === "mismatch") {
        return `title="브로커 잔고 수량 부족 — 계좌 총 보유수량(${st.balTotalQty}주) < 앱 보유수량 (-${st.underQty}미체결)"`;
      }
    }
    if (st.status === "overbuy") {
      const app = Math.round(st.appQty || 0);
      const live = Math.round(st.liveQty || 0);
      const over = Math.round(st.overQty || st.diff || 0);
      const netText = st.nettedQty > 0 ? ` (상계 ${Math.round(st.nettedQty)}주 포함)` : "";
      return `title="브로커 과체결 — 앱: ${app}주 / 브로커: ${live}주${netText} (+${over}주 과매수)"`;
    }
    if (st.status === "oversold") {
      const app = Math.round(st.appQty || 0);
      const live = Math.round(st.liveQty || 0);
      const over = Math.round(st.overQty || st.diff || 0);
      return `title="브로커 과매도 — 앱: ${app}주 / 브로커: ${live}주 (+${over}주 과매도)"`;
    }
    if (st.status === "mismatch") {
      const app = Math.round(st.appQty || 0);
      const live = Math.round(st.liveQty || 0);
      const under = Math.round(st.underQty || Math.abs(st.diff || 0));
      const netText = st.nettedQty > 0 ? ` (상계 ${Math.round(st.nettedQty)}주 포함)` : "";
      const priceText = st.livePrice > 0 ? ` @ $${Number(st.livePrice || 0).toFixed(2)}` : "";
      return `title="브로커 체결 부족 — 앱: ${app}주 / 브로커: ${live}주${netText} (-${under}주 미체결)${priceText}"`;
    }
    if (st.status === "pending" || st.status === "loading") return 'title="브로커 체결 대조 대기 — 조회 범위에 해당 일자가 없습니다"';
    if (st.status === "match") {
      if (st.nettedQty > 0) {
        return `title="브로커 체결(퉁치기 상계 ${Math.round(st.nettedQty)}주 포함)과 일치"`;
      }
      return 'title="브로커 체결과 일치"';
    }
    return 'title="브로커 체결내역 미확인"';
  }

  function cellHtml(st, isHighlighted = false) {
    const b = badge(st);
    const weight = isHighlighted ? '700' : 'normal';
    return `<td style="color:${b.color} !important; font-size:10px !important; font-weight:${weight} !important; white-space:nowrap; text-align:center; padding:2px 1px;" ${badgeTitle(st)}>${b.icon} ${b.text}</td>`;
  }

  // ─────────── 계좌 정보 modal ───────────
  const usd = (v) => "$" + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    function accountSectionHtml(broker, data) {
    const label = BROKER_LABEL[broker];
    const isLight = typeof document !== "undefined" && document.body && document.body.classList.contains("light-mode");

    if (!data || data.success === false) {
      return `<div style="margin-bottom:16px; background:var(--card, #0f172a); padding:14px; border-radius:10px; border:1px solid var(--card-border, #334155); color:var(--text, #f8fafc);">
        <div style="font-weight:700; font-size:14px; margin-bottom:6px; color:var(--text, #f8fafc);">${label}</div>
        <div style="color:#f43f5e; font-size:12px; background:rgba(244,63,94,0.1); padding:8px; border-radius:6px;">❌ ${escapeHtml((data && data.error) || "계좌 정보를 불러올 수 없습니다.")}</div>
      </div>`;
    }

    const usdCash = Number(data.usdCash || 0);
    const buyingPower = Number(data.buyingPowerUsd || usdCash);
    const holdings = Array.isArray(data.holdings) ? data.holdings : [];

    let evalStockAmt = 0;
    let totalPnl = 0;

    holdings.forEach(h => {
      const q = Number(h.qty || 0);
      const curr = Number(h.currentPrice || 0);
      const pnl = Number(h.evalPnlUsd || 0);
      evalStockAmt += (q * curr);
      totalPnl += pnl;
    });

    let cashAsset = usdCash;
    // ⚠️ LS는 외화 RP 95% 담보가 적용되므로 95% 역산, 키움은 RP가 없으므로 최종 정산예수금 그대로 사용
    if (broker === "ls" && buyingPower > usdCash) {
      const wonCollateralUsd = (buyingPower - usdCash) / 0.95;
      cashAsset = wonCollateralUsd + usdCash;
    }
    const totalEval = cashAsset + evalStockAmt;

    const rows = holdings.length
      ? holdings.map(h => {
        const rawQty = Number(h.qty) || 0;
        const qty = Number.isInteger(rawQty) ? rawQty : Math.round(rawQty * 10000) / 10000;
        const avgPrice = Number(h.avgPrice || 0);
        const currPrice = Number(h.currentPrice || 0);
        const pnl = Number(h.evalPnlUsd || 0);
        const pnlPct = (avgPrice > 0 && qty > 0) ? ((currPrice - avgPrice) / avgPrice * 100) : 0;
        const color = pnl > 0 ? (isLight ? "#1d4ed8" : "#3b82f6") : (pnl < 0 ? (isLight ? "#b91c1c" : "#ef4444") : "var(--text, #f8fafc)");

        return `<tr style="border-bottom:1px solid var(--card-border, #334155);">
            <td style="padding:10px 8px; font-weight:700; color:var(--text, #f8fafc);">${escapeHtml(h.symbol)}</td>
            <td style="padding:10px 8px; text-align:right; color:var(--text, #cbd5e1);">${qty.toLocaleString(undefined, { maximumFractionDigits: 4 })}주</td>
            <td style="padding:10px 8px; text-align:right; color:var(--text-muted, #94a3b8);">${usd(avgPrice)}</td>
            <td style="padding:10px 8px; text-align:right; color:var(--text, #f8fafc);">${usd(currPrice)}</td>
            <td style="padding:10px 8px; text-align:right; color:${color}; font-weight:700;">${pnl < 0 ? "-" : ""}${usd(Math.abs(pnl))}</td>
            <td style="padding:10px 8px; text-align:right; color:${color}; font-weight:700;">${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%</td>
          </tr>`;
      }).join("")
      : `<tr><td colspan="6" style="padding:16px; text-align:center; color:var(--text-muted, #64748b); font-size:13px;">현재 보유 중인 종목이 없습니다.</td></tr>`;

    return `
      <div style="margin-bottom:20px; background:var(--card, #0f172a); padding:16px; border-radius:12px; border:1px solid var(--card-border, #334155); color:var(--text, #f8fafc);">
        <!-- 상단 브로커 및 계좌번호 표시줄 -->
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; border-bottom:1px solid var(--card-border, #1e293b); padding-bottom:10px;">
          <span style="font-weight:700; font-size:15px; color:var(--text, #f8fafc);">${label}</span>
          <span style="font-size:12px; color:var(--text-muted, #94a3b8);">계좌: ${escapeHtml(data.accountNo || '연동 완료')}</span>
        </div>

        <!-- ⭐️ 1) 상단 배치: 실시간 보유 종목 테이블 (종목명~평가손익) -->
        <div style="font-size:13px; font-weight:700; margin-bottom:8px; color:var(--text, #cbd5e1); display:flex; justify-content:space-between;">
          <span>📦 실시간 보유 종목 (${holdings.length}건)</span>
        </div>
        <div style="overflow-x:auto; border-radius:8px; border:1px solid var(--card-border, #334155); margin-bottom:14px;">
          <table style="width:100%; border-collapse:collapse; font-size:12px; text-align:left; color:var(--text, #f8fafc);">
            <thead>
              <tr style="background:rgba(148,163,184,0.15); color:var(--text-muted, #94a3b8); border-bottom:1px solid var(--card-border, #334155);">
                <th style="padding:8px;">종목</th>
                <th style="padding:8px; text-align:right;">수량</th>
                <th style="padding:8px; text-align:right;">매수단가</th>
                <th style="padding:8px; text-align:right;">현재가</th>
                <th style="padding:8px; text-align:right;">평가손익</th>
                <th style="padding:8px; text-align:right;">수익률</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
        </div>

        <!-- ⭐️ 2) 하단 배치: 계좌 요약 카드 (예수금, 주문가능, 총평가금액) -->
        <div style="display:grid; grid-template-columns: 1fr 1fr 1fr; gap:10px; background:rgba(148,163,184,0.1); padding:12px; border-radius:8px;">
          <div>
            <div style="font-size:11px; color:var(--text-muted, #94a3b8);">${broker === 'ls' ? 'RP+정산 예수금' : '정산 예수금'}</div>
            <div style="font-size:14px; font-weight:700; color:#38bdf8; margin-top:2px;">${usd(broker === 'ls' ? cashAsset : usdCash)}</div>
          </div>
          <div>
            <div style="font-size:11px; color:var(--text-muted, #94a3b8);">주문 가능 금액</div>
            <div style="font-size:14px; font-weight:700; color:${isLight ? '#059669' : '#34d399'}; margin-top:2px;">${usd(buyingPower)}</div>
          </div>
          <div>
            <div style="font-size:11px; color:var(--text-muted, #94a3b8);">총 평가 금액</div>
            <div style="font-size:14px; font-weight:700; color:var(--text, #f8fafc); margin-top:2px;">${usd(totalEval)}</div>
          </div>
        </div>
      </div>
    `;
  }
  function escapeHtml(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[c]);
  }

  async function openAccountInfoModal() {
    invalidate(); // Always clear cache to fetch fresh live data from Kiwoom REST API
    const old = document.getElementById("broker-account-modal");
    if (old) old.remove();
    const modal = document.createElement("div");
    modal.id = "broker-account-modal";
    modal.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;z-index:9999;";
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
    modal.innerHTML = `
      <div style="max-width:560px;width:92%;max-height:82vh;overflow:auto;padding:22px;background:#1e293b;color:#f8fafc;border-radius:12px;box-shadow:0 20px 25px -5px rgba(0,0,0,0.5);" onclick="event.stopPropagation()">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
          <h3 style="margin:0;font-size:17px;font-weight:600;">📡 계좌 정보 (해외주식)</h3>
          <button onclick="document.getElementById('broker-account-modal').remove()"
            style="background:none;border:none;color:#94a3b8;font-size:20px;cursor:pointer;line-height:1;">×</button>
        </div>
        <div id="broker-account-body" style="font-size:12px;color:#94a3b8;">조회 중...</div>
        <div style="margin-top:14px;text-align:right;">
          <button onclick="window.BrokerReconcile.refreshAccountInfo()"
            style="padding:6px 14px;border-radius:6px;background:#334155;color:#fff;border:none;cursor:pointer;font-size:11px;">🔄 새로고침</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    await paintAccountInfo();
  }

  async function paintAccountInfo(targetBroker = null) {
    const body = document.getElementById("broker-account-body");
    if (!body) return;
    if (!window.BrokerService) { body.innerHTML = '<span style="color:#f43f5e;">BrokerService 미로드</span>'; return; }
    
    const active = targetBroker || (window.BrokerService.activeBroker || "kiwoom");
    body.innerHTML = '<div style="padding:20px; text-align:center; color:#94a3b8; font-size:13px;">⏳ [' + active.toUpperCase() + '] 계좌 정보를 불러오는 중...</div>';
    
    try {
      const data = await getBalance(active);
      body.innerHTML = accountSectionHtml(active, data);
    } catch (e) {
      body.innerHTML = '<div style="color:#f43f5e; padding:16px;">❌ 계좌 정보 조회 오류: ' + e.message + '</div>';
    }
  }

  function refreshAccountInfo() {
    BROKERS.forEach(b => { balanceCache[b] = null; });
    paintAccountInfo();
  }

  // ─────────── 내역모드 stats 패널용 계좌 정보 (App1 스타일) ───────────
  // 실시간 운영현황 자리를 대체한다. 활성 브로커(상단 토글)의 실전 잔고를 그린다.
  let panelRenderSeq = 0;
  async function renderBrokerAccountTable(container) {
    if (!container) return;
    const seq = ++panelRenderSeq;
    const active = (window.BrokerService && window.BrokerService.activeBroker) || "kiwoom";
    container.innerHTML = `<div style="padding:20px; color:#64748b; text-align:center; font-size:11px;">${BROKER_LABEL[active]} 실전 계좌 정보를 조회 중...</div>`;
    let data;
    try {
      data = await getBalance(active);
    } catch (e) {
      data = { success: false, error: e.message };
    }
    if (seq !== panelRenderSeq) return; // 최신 요청만 반영 (뷰 전환 중 덮어쓰기 방지)
    const others = BROKERS.filter(b => b !== active).map(b => BROKER_LABEL[b]).join(" / ");
    container.innerHTML = `
      <div style="display:flex; justify-content:flex-end; margin:2px 4px 4px 0;">
        <button onclick="window.BrokerReconcile.invalidate(); window.BrokerReconcile.renderBrokerAccountTable(this.closest('#statsTable') || document.getElementById('statsTable'))"
          style="border:none; border-radius:5px; padding:3px 10px; font-size:10px; cursor:pointer; background:#334155; color:#fff;">🔄 새로고침</button>
      </div>
      ${accountSectionHtml(active, data)}
      <div style="text-align:center; font-size:10px; color:#64748b; padding:4px 0 8px;">
        상단 ${others} 전환은 좌측 상단 브로커 버튼에서
      </div>`;
  }

  window.BrokerReconcile = {

  // ⭐️ 주문 전송 후 실시간 체결/미체결 자동 검증 및 확인 로직
  reconcileOrdersAndFills: async function(broker) {
    const targetBroker = broker || (window.BrokerService ? window.BrokerService.activeBroker : "kiwoom");
    console.log(`[주문확인] ${targetBroker} 실전 계좌 주문 체결 및 미체결 상태를 검증합니다...`);

    try {
      const [balance, unfilled, fills] = await Promise.all([
        window.BrokerService.fetchOverseasBalance(targetBroker),
        window.BrokerService.fetchOverseasUnfilled(targetBroker),
        window.BrokerService.fetchOverseasFills(targetBroker, 1)
      ]);

      console.log("[주문확인 결과]", { balance, unfilled, fills });

      return {
        success: true,
        broker: targetBroker,
        usdCash: balance.usdCash,
        holdingsCount: (balance.holdings || []).length,
        unfilledCount: Array.isArray(unfilled) ? unfilled.length : 0,
        fillsCount: Array.isArray(fills) ? fills.length : 0,
        timestamp: new Date().toISOString()
      };
    } catch (e) {
      console.error("[주문확인 오류]", e);
      return { success: false, error: e.message };
    }
  },

    BROKERS, BROKER_LABEL,
    normalizeMarketDate, normalizeDateKey, normSymbol, brokerForSlot,
    getFills, getBalance, getCachedBalance, invalidate, invalidateBroker, refreshFills, getFillsCache: (br) => fillsCache[br || (window.BrokerService ? window.BrokerService.activeBroker : "meritz")], getTotalAppHoldingQty,
    state,
    holdingStatus, sellStatus, getNettedQtyForTickerDate, badge, badgeTitle, cellHtml, escapeHtml,
    openAccountInfoModal, refreshAccountInfo, renderBrokerAccountTable,
    isReady: () => state.ready,
    isLiveSynced: (br) => !!(state.liveSynced && state.liveSynced[br || (window.BrokerService ? window.BrokerService.activeBroker : "meritz")])
  };
  window.normalizeDateKey = window.BrokerReconcile.normalizeDateKey;
})();


window.toggleGcpBotEngine = async function() {
  const btn = document.getElementById("btnToggleGcpBotEngine");
  const active = (window.BrokerService && window.BrokerService.activeBroker) || "kiwoom";
  const isStopping = btn && btn.innerText.includes("정지");

  if (confirm(isStopping ? "정말로 GCP 봇 엔진을 정지하시겠습니까?" : "GCP 봇 엔진을 가동하시겠습니까?")) {
    try {
      btn.innerText = "⏳ 처리 중...";
      if (active === "kiwoom") {
        await window.BrokerService.setKiwoomAutoOrder(!isStopping);
      } else if (active === "meritz") {
        await window.BrokerService.setMeritzAutoOrder(!isStopping);
      } else if (active === "meritz2") {
        await window.BrokerService.setMeritz2AutoOrder(!isStopping);
      } else {
        await window.BrokerService.setLsAutoOrder(!isStopping);
      }
      if (!isStopping) {
        if (typeof window.pushTodayOrders === "function") {
          await window.pushTodayOrders();
        }
        if (typeof window.triggerVmRecalc === "function") {
          window.triggerVmRecalc();
        }
      }
      btn.innerText = isStopping ? "▶️ GCP 봇 엔진 가동" : "⏸️ GCP 봇 엔진 정지";
      btn.style.background = isStopping ? "#10b981" : "#ef4444";
      alert(isStopping ? "GCP 봇 엔진이 정지되었습니다." : "GCP 봇 엔진이 가동되었으며, 당일 주문이 VM에 예약되었습니다.");
    } catch(e) {
      alert("봇 엔진 상태 변경 실패: " + e.message);
      if (btn) btn.innerText = isStopping ? "⏸️ GCP 봇 엔진 정지" : "▶️ GCP 봇 엔진 가동";
    }
  }
};
