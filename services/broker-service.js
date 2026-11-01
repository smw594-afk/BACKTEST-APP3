/**
 * App 3 Broker Service Manager (Meritz + LS + Kiwoom)
 * Slots 1~5 = Meritz1, Slot 6 = Meritz2, Slots 7~11 = LS Securities, Slot 12 = Kiwoom
 * 2026-10-31 개편: 메리츠1 1~5, 메리츠2 6, LS 7~11, 키움 12
 * Supports Local Storage Key Pre-filling & VM Proxy Sync
 */

// 로컬 프록시는 "명시적으로 켤 때만" 쓴다.
//   window.LOCAL_PROXY_BASE = "http://localhost:8788"  (index.html 등에서 지정)
// 기본은 localhost에서도 Worker3 → VM 경로다. 브로커 키는 VM에만 있어야 하므로
// (골든 룰 5) 로컬 프록시를 기본으로 두면 개발용으로 실계좌 키를 로컬에 복사하게 된다.
const LOCAL_PROXY_BASE = window.LOCAL_PROXY_BASE || "";
const WORKER3_RELAY_BASE = window.WORKER3_URL || "https://autumn-limit-001e-3.smw594.workers.dev";

window.BrokerService = {

  getUserId() {
    return localStorage.getItem("vtotal3_id") || localStorage.getItem("user_id") || "";
  },


  setKiwoomAutoOrder: async function(enabled) {
    return this.setAutoOrder("kiwoom", enabled);
  },
  setMeritzAutoOrder: async function(enabled) {
    return this.setAutoOrder("meritz", enabled);
  },
  setMeritz2AutoOrder: async function(enabled) {
    return this.setAutoOrder("meritz2", enabled);
  },
  setLsAutoOrder: async function(enabled) {
    return this.setAutoOrder("ls", enabled);
  },

  // 설정 화면의 슬롯 탭을 활성 브로커 것만 보이게 한다(메리츠1=1~5 / 메리츠2=6 / LS=7~11 / 키움=12).
  // ⚠️ 표시만 바꾸면 안 된다 — 지금 열려 있는 탭(activeSettingsTab)이 반대 브로커 슬롯이면
  //    사용자에게 보이지 않는 슬롯에 설정이 저장된다. 그래서 현재 브로커의 첫 슬롯으로 옮긴다.
  applySettingsTabVisibility() {
    const broker = this.activeBroker || "meritz";
    const groups = {
      kiwoom: "settingsTabGroupKiwoom",
      meritz: "settingsTabGroupMeritz",
      meritz2: "settingsTabGroupMeritz2",
      ls: "settingsTabGroupLs"
    };
    Object.keys(groups).forEach((b) => {
      const el = document.getElementById(groups[b]);
      if (el) el.style.display = (b === broker) ? "" : "none";
    });

    const mine = this.slotsForBroker(broker);
    if (!mine.length) return;

    // ⚠️ 반드시 switchSettingsTab()을 통해 옮긴다. activeSettingsTab은 script.js의 지역
    //    변수이고 저장 대상 슬롯을 결정하므로, window에만 값을 써넣으면 화면에 보이는 탭과
    //    실제 저장되는 슬롯이 갈라진다.
    //    부팅 순서상 이 함수가 script.js보다 먼저 돌 수 있는데, 그때는 아직 옮길 수
    //    없으므로 표시만 바꾸고 넘어간다 — 설정 화면을 열 때 toggleSettings()가 다시 부른다.
    if (typeof window.switchSettingsTab !== "function") return;

    const current = Number(window.activeSettingsTab || 0);
    if (!mine.includes(current)) window.switchSettingsTab(mine[0]);
  },

  saveCurrentViewBeforeSwitch() {
    try {
      const settingsScreen = document.getElementById('settingsScreen');
      const isSettingsOpen = settingsScreen && (
        settingsScreen.style.display === 'flex' ||
        (typeof window.getComputedStyle === 'function' && window.getComputedStyle(settingsScreen).display === 'flex')
      );
      if (isSettingsOpen) {
        localStorage.setItem('vtotal3_last_view_after_broker_switch', 'settings');
        return;
      }

      const priceInfoCard = document.getElementById('panelPriceInfo');
      const isPriceActive = document.getElementById('btnPriceInfo')?.classList.contains('active') || (
        priceInfoCard && priceInfoCard.style.display !== 'none' && priceInfoCard.style.display !== '' &&
        (typeof window.getComputedStyle === 'function' && window.getComputedStyle(priceInfoCard).display !== 'none')
      );
      if (isPriceActive) {
        localStorage.setItem('vtotal3_last_view_after_broker_switch', 'price');
        return;
      }

      const perfAnalysisCard = document.getElementById('panelAnalysisView');
      const isAnalysisActive = document.getElementById('btnAnalysis')?.classList.contains('active') || (
        perfAnalysisCard && !perfAnalysisCard.classList.contains('hidden') && perfAnalysisCard.style.display !== 'none' && perfAnalysisCard.style.display !== '' &&
        (typeof window.getComputedStyle === 'function' && window.getComputedStyle(perfAnalysisCard).display !== 'none')
      );
      if (isAnalysisActive) {
        localStorage.setItem('vtotal3_last_view_after_broker_switch', 'analysis');
        return;
      }

      const isPerfActive = document.getElementById('btnPerfShow')?.classList.contains('active');
      if (isPerfActive) {
        localStorage.setItem('vtotal3_last_view_after_broker_switch', 'perf');
        return;
      }

      const isStatsActive = document.getElementById('btnStatsShow')?.classList.contains('active') || window.isStatsMode;
      if (isStatsActive) {
        localStorage.setItem('vtotal3_last_view_after_broker_switch', 'stats');
        return;
      }

      // 주문표 화면 내에서 '보유현황' 보기 상태인지 확인
      if (!window.isStatsMode && window.isOrderView === false) {
        localStorage.setItem('vtotal3_last_view_after_broker_switch', 'holdings');
        return;
      }

      localStorage.setItem('vtotal3_last_view_after_broker_switch', 'order');
    } catch (e) {
      console.warn("saveCurrentViewBeforeSwitch error:", e);
    }
  },

  switchBrokerMode(broker, isInitial = false) {
    const prevBroker = this.activeBroker;
    this.activeBroker = broker;
    localStorage.setItem("vtotal3_active_broker", broker);
    if (this._lastMaintPopup) this._lastMaintPopup[broker] = 0;

    // 설정 화면 슬롯 탭도 이 브로커 것만 보이도록 갱신
    try { this.applySettingsTabVisibility(); } catch (e) { console.warn("[BrokerService] applySettingsTabVisibility error:", e); }

    // Update Single Nav Bar Button Text & Style
    try {
      const btn = document.getElementById("btnSingleBrokerNav");
      if (btn) {
        if (broker === "kiwoom") {
          btn.innerHTML = '키움 <span style="font-size:9px;">▼</span>';
          btn.style.background = "linear-gradient(135deg, #f97316, #ea580c)";
          btn.style.color = "#fff";
          btn.style.boxShadow = "0 2px 6px rgba(249,115,22,0.4)";
        } else if (broker === "meritz") {
          btn.innerHTML = '메리츠1 <span style="font-size:9px;">▼</span>';
          btn.style.background = "linear-gradient(135deg, #10b981, #059669)";
          btn.style.color = "#000";
          btn.style.boxShadow = "0 2px 6px rgba(16,185,129,0.4)";
        } else if (broker === "meritz2") {
          btn.innerHTML = '메리츠2 <span style="font-size:9px;">▼</span>';
          btn.style.background = "linear-gradient(135deg, #06b6d4, #0284c7)";
          btn.style.color = "#fff";
          btn.style.boxShadow = "0 2px 6px rgba(6,182,212,0.4)";
        } else {
          btn.innerHTML = 'LS <span style="font-size:9px;">▼</span>';
          btn.style.background = "linear-gradient(135deg, #a855f7, #7e22ce)";
          btn.style.color = "#fff";
          btn.style.boxShadow = "0 2px 6px rgba(168,85,247,0.4)";
        }
      }
    } catch (e) { console.warn("[BrokerService] btn update error:", e); }

    // ⚡ 초기 부팅(isInitial=true) 시에는 브로커 상태/버튼/탭 표시만 복원하고 즉시 종료한다.
    // (초기 데이터 로드·선조회·주문표/시트 대조는 enterAppDirectly()가 순서대로 수행하므로,
    //  여기서 캐시를 날리고 refreshFills/refreshOrderStatusCache(true, true)/checkSheetVerificationStatus를
    //  중복 호출하면 부팅 시 3개 증권사 TR과 시트 검증 요청이 한꺼번에 폭주한다.)
    if (isInitial) {
      if (window.orderStatusCache) window.orderStatusCache.activeBroker = broker;
      return;
    }

    // 1. orderStatusCache 초기화 및 전환된 브로커 캐시 리셋
    // ⚠️ 전체 대조 맵(state.buy)은 보존하여 화면 깜빡임을 방지하되,
    //    전환된 브로커의 fills/balance 캐시는 비워 서버에서 최신 체결을 즉시 다시 가져오게 한다!
    try {
      if (window.BrokerReconcile && typeof window.BrokerReconcile.invalidateBroker === "function") {
        window.BrokerReconcile.invalidateBroker(broker);
      }
      if (window.orderStatusCache) {
        window.orderStatusCache.unfilledOrders = [];
        window.orderStatusCache.filledOrders = [];
        window.orderStatusCache.vmOrders = [];
        window.orderStatusCache.vmOrdersChecked = false;
        window.orderStatusCache.brokerOrdersChecked = false;
        window.orderStatusCache.isLoading = true;
        window.orderStatusCache.hasEverLoaded = false;
        window.orderStatusCache.lastVerdict = 'loading';
        window.orderStatusCache.lastUpdated = 0;
        window.orderStatusCache.activeBroker = broker;
      }
      if (typeof window.updateCombinedOrderMatchStatus === "function") {
        window.updateCombinedOrderMatchStatus({ forceLoadingUi: true });
      }
    } catch (e) { console.warn("[BrokerService] invalidate error:", e); }

    // 2. 전체 UI 실시간 동기화 (화면 깜빡임이나 새로고침 없이 즉시 전환)
    try {
      if (typeof window.updateSlotsVisibility === "function") {
        window.updateSlotsVisibility();
      }
      if (window.UI && window.UI.order && typeof window.UI.order.renderCombinedOrderBook === "function") {
        window.UI.order.renderCombinedOrderBook();
      }
      if (window.UI && window.UI.stats && typeof window.UI.stats.refreshStatsTable === "function") {
        window.UI.stats.refreshStatsTable();
      }
      if (window.UI && window.UI.holdings && typeof window.UI.holdings.renderCombinedHoldings === "function") {
        window.UI.holdings.renderCombinedHoldings();
      }
      if (window.UI && window.UI.tradeHistory && typeof window.UI.tradeHistory.syncHistoryViewModeToBroker === "function") {
        window.UI.tradeHistory.syncHistoryViewModeToBroker();
      }
      if (typeof window.updateHistorySummary === "function") {
        window.updateHistorySummary();
      } else if (window.UI?.misc?.updateHistorySummary) {
        window.UI.misc.updateHistorySummary();
      }
      if (window.BrokerReconcile && typeof window.BrokerReconcile.refreshFills === "function") {
        window.BrokerReconcile.refreshFills(broker, () => {
          if (window.UI?.tradeHistory?.renderDBTradeHistory) window.UI.tradeHistory.renderDBTradeHistory();
          if (window.UI?.holdings?.renderCombinedHoldings) window.UI.holdings.renderCombinedHoldings();
        });
      }
      if (window.BrokerReconcile && typeof window.BrokerReconcile.getBalance === "function") {
        window.BrokerReconcile.getBalance(broker).then(() => {
          if (typeof window.updateStatsPieChart === "function") window.updateStatsPieChart();
          if (typeof window.renderHomeAccountTable === "function") window.renderHomeAccountTable();
        }).catch(() => {});
      }
      if (typeof window.updateStatsPieChart === "function") {
        window.updateStatsPieChart();
      }
      if (typeof window.renderHomeAccountTable === "function") {
        window.renderHomeAccountTable();
      }
      try {
        if (typeof window.syncManualPrincipalInput === 'function') {
          window.syncManualPrincipalInput(broker);
        } else if (typeof syncManualPrincipalInput === 'function') {
          syncManualPrincipalInput(broker);
        } else {
          const manualPrincipalInput = document.getElementById('manualEstimatedPrincipal');
          if (manualPrincipalInput && typeof getManualEstimatedPrincipal === 'function') {
            const p = getManualEstimatedPrincipal(broker);
            manualPrincipalInput.value = p > 0 ? Number(p).toLocaleString() : '';
          }
        }
      } catch (e) { }
      // 성과추이(Period Table / Bar Chart / Line Chart) 활성 브로커 기준으로 즉시 재계산 및 렌더링
      window.__forcePerfRender = true;
      if (window.barChartSignatures) window.barChartSignatures = {};
      window.lastMonthlySig = null;
      window.currentChartSignature = "";
      window.chartRatesData = null;
      if (window.UI && window.UI.performance) {
        if (typeof window.UI.performance.calculateCombinedPeriodData === "function") {
          window.UI.performance.calculateCombinedPeriodData();
        }
        if (typeof window.UI.performance.renderPerfTables === "function") {
          window.UI.performance.renderPerfTables();
        }
        if (typeof window.UI.performance.renderAnalysisView === "function") {
          window.UI.performance.renderAnalysisView();
        }
      }
      if (typeof window.renderPeriodBarChart === "function") {
        window.renderPeriodBarChart();
      } else if (typeof renderPeriodBarChart === "function") {
        renderPeriodBarChart();
      }
      // 📈 메인 성과추이 꺾은선 차트 (myChart / balanceChart)
      if (typeof window.renderChartAll === "function") {
        window.renderChartAll();
      } else if (typeof renderChartAll === "function") {
        renderChartAll();
      }
      // 📈 성과추이 우측 상단 Y/M/D 수익률 뱃지 갱신
      if (typeof window.updateChartRatesDisplay === "function") {
        window.updateChartRatesDisplay();
      } else if (typeof updateChartRatesDisplay === "function") {
        updateChartRatesDisplay();
      }
      if (typeof window.refreshOrderStatusCache === "function") {
        window.refreshOrderStatusCache(true, true);
      }
      if (typeof window.checkSheetVerificationStatus === "function") {
        window.checkSheetVerificationStatus();
      }
    } catch (e) { console.warn("[BrokerService] render error:", e); }
  },
  openBrokerSelectPopup() {
    const old = document.getElementById("broker-select-popup-modal");
    if (old) old.remove();

    const active = this.activeBroker || "meritz";

    const modal = document.createElement("div");
    modal.id = "broker-select-popup-modal";
    modal.style.cssText = "position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(0,0,0,0.8); display:flex; align-items:center; justify-content:center; z-index:99999; backdrop-filter:blur(4px);";
    modal.onclick = function(e) { if (e.target === modal) modal.remove(); };

    modal.innerHTML = `
      <div style="max-width:340px; width:88%; padding:20px; background:#1e293b; color:#f8fafc; border-radius:14px; box-shadow:0 25px 50px -12px rgba(0,0,0,0.7); border:1px solid #334155;" onclick="event.stopPropagation()">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; border-bottom:1px solid #334155; padding-bottom:10px;">
          <h3 style="margin:0; font-size:16px; font-weight:700; color:#f8fafc; display:flex; align-items:center; gap:6px;">
            🏛️ 연동 증권사 선택
          </h3>
          <span onclick="document.getElementById('broker-select-popup-modal').remove()" style="cursor:pointer; font-size:22px; color:#94a3b8; line-height:1;">&times;</span>
        </div>

        <p style="font-size:12px; color:#94a3b8; margin-bottom:14px;">사용하실 증권사 모드를 선택해 주세요.</p>

        <div style="display:flex; flex-direction:column; gap:10px;">
          <!-- 메리츠1증권 선택 버튼 -->
          <button onclick="document.getElementById('broker-select-popup-modal')?.remove(); window.BrokerService.switchBrokerMode('meritz');" 
            style="padding:12px; border-radius:10px; background:${active === 'meritz' ? 'linear-gradient(135deg, #10b981, #059669)' : '#0f172a'}; color:${active === 'meritz' ? '#000' : '#fff'}; border:2px solid ${active === 'meritz' ? '#10b981' : '#334155'}; font-size:14px; font-weight:700; cursor:pointer; text-align:left; display:flex; justify-content:space-between; align-items:center;">
            <span>🟢 메리츠1 모드 (슬롯 1~5)</span>
            ${active === 'meritz' ? '<span style="font-size:11px; background:#000; color:#10b981; padding:2px 6px; border-radius:4px; font-weight:800;">선택됨 ✓</span>' : ''}
          </button>

          <!-- 메리츠2증권 선택 버튼 -->
          <button onclick="document.getElementById('broker-select-popup-modal')?.remove(); window.BrokerService.switchBrokerMode('meritz2');" 
            style="padding:12px; border-radius:10px; background:${active === 'meritz2' ? 'linear-gradient(135deg, #06b6d4, #0284c7)' : '#0f172a'}; color:#fff; border:2px solid ${active === 'meritz2' ? '#06b6d4' : '#334155'}; font-size:14px; font-weight:700; cursor:pointer; text-align:left; display:flex; justify-content:space-between; align-items:center;">
            <span>🟢 메리츠2 모드 (슬롯 6)</span>
            ${active === 'meritz2' ? '<span style="font-size:11px; background:#fff; color:#0284c7; padding:2px 6px; border-radius:4px; font-weight:800;">선택됨 ✓</span>' : ''}
          </button>

          <!-- LS증권 선택 버튼 -->
          <button onclick="document.getElementById('broker-select-popup-modal')?.remove(); window.BrokerService.switchBrokerMode('ls');" 
            style="padding:12px; border-radius:10px; background:${active === 'ls' ? 'linear-gradient(135deg, #a855f7, #7e22ce)' : '#0f172a'}; color:#fff; border:2px solid ${active === 'ls' ? '#a855f7' : '#334155'}; font-size:14px; font-weight:700; cursor:pointer; text-align:left; display:flex; justify-content:space-between; align-items:center;">
            <span>🟢 LS증권 모드 (슬롯 7~11)</span>
            ${active === 'ls' ? '<span style="font-size:11px; background:#fff; color:#a855f7; padding:2px 6px; border-radius:4px; font-weight:800;">선택됨 ✓</span>' : ''}
          </button>

          <!-- 키움증권 선택 버튼 -->
          <button onclick="document.getElementById('broker-select-popup-modal')?.remove(); window.BrokerService.switchBrokerMode('kiwoom');" 
            style="padding:12px; border-radius:10px; background:${active === 'kiwoom' ? 'linear-gradient(135deg, #f97316, #ea580c)' : '#0f172a'}; color:#fff; border:2px solid ${active === 'kiwoom' ? '#f97316' : '#334155'}; font-size:14px; font-weight:700; cursor:pointer; text-align:left; display:flex; justify-content:space-between; align-items:center;">
            <span>🟢 키움증권 모드 (슬롯 12)</span>
            ${active === 'kiwoom' ? '<span style="font-size:11px; background:#fff; color:#ea580c; padding:2px 6px; border-radius:4px; font-weight:800;">선택됨 ✓</span>' : ''}
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  },
  _lastMaintPopup: {},
  isMaintenanceError(msg) {
    if (!msg) return false;
    const s = String(msg);
    // ⚠️ Timeout은 일시적 통신 지연이지 증권사 '시스템 점검'이 아니다.
    // 점검 팝업("주말 정기 전산 시스템 점검")을 띄워 사용자에게 혼란을 주는 오작동 방지.
    if (/Timeout/i.test(s)) return false;
    return /IGW|GW라우팅|라우팅 중 오류|시스템\s*점검|정기\s*점검|전산\s*점검|서버\s*점검|서비스\s*점검|전산\s*작업|서비스\s*준비중|일시\s*중단|통신\s*장애|응답\s*없음/i.test(s)
      || ((s.includes("500") || s.includes("502") || s.includes("503") || s.includes("504")) && /GW|게이트웨이|라우팅|점검|Bad Gateway|Gateway/i.test(s))
      || /502 Bad Gateway|relay failed/i.test(s)
      || /인증\s*실패:\s*\{\}|start\.html|비정상적\s*응답|서비스\s*중단|애프터마켓/i.test(s);
  },

  showMaintenancePopup(broker, errorMsg, force = false) {
    const targetBroker = broker || this.activeBroker || "meritz";
    const now = Date.now();
    if (!force && this._lastMaintPopup && this._lastMaintPopup[targetBroker] && (now - this._lastMaintPopup[targetBroker] < 30000)) {
      return;
    }
    if (!this._lastMaintPopup) this._lastMaintPopup = {};
    this._lastMaintPopup[targetBroker] = now;

    const old = document.getElementById("broker-maintenance-notice-modal");
    if (old) old.remove();

    const isMeritz = targetBroker === "meritz" || targetBroker === "meritz2";
    const isLs = targetBroker === "ls";
    const brokerName = targetBroker === "meritz" ? "메리츠1증권" : (targetBroker === "meritz2" ? "메리츠2증권" : (isLs ? "LS증권" : "키움증권"));
    const brokerColor = targetBroker === "meritz" ? "#10b981" : (targetBroker === "meritz2" ? "#06b6d4" : (isLs ? "#a855f7" : "#f97316"));
    const altBroker = isMeritz ? "ls" : "meritz";
    const altBrokerName = altBroker === "ls" ? "🟣 LS증권" : "🟢 메리츠1증권";
    const altBrokerSlots = altBroker === "ls" ? "슬롯 7~11" : "슬롯 1~5";

    // 점검 스케줄 상세 안내
    const maintInfo = isMeritz ? {
      title: "정기 전산 시스템 점검",
      duration: "전산 작업 진행 중",
      estimatedDone: "작업 완료 후 순차 정상화 예정",
      reason: "시스템 및 오픈API 게이트웨이 정기 점검"
    } : (isLs ? {
      title: "주말 정기 전산 시스템 점검",
      duration: "토요일 전산 작업 진행 중",
      estimatedDone: "작업 완료 후 순차 정상화 예정",
      reason: "시스템 및 통신 게이트웨이 정기 점검"
    } : {
      title: "시스템 작업",
      duration: "전산 작업 진행 중",
      estimatedDone: "작업 완료 후 정상화 예정",
      reason: "시스템 작업 (MTS, HTS, API 일시 점검)"
    });

    const modal = document.createElement("div");
    modal.id = "broker-maintenance-notice-modal";
    modal.style.cssText = "position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(0,0,0,0.82); display:flex; align-items:center; justify-content:center; z-index:999999; backdrop-filter:blur(5px);";
    modal.onclick = function(e) { if (e.target === modal) modal.remove(); };

    modal.innerHTML = `
      <div style="max-width:380px; width:90%; padding:22px 20px; background:#1e293b; color:#f8fafc; border-radius:14px; box-shadow:0 25px 50px -12px rgba(0,0,0,0.7); border:1px solid #334155; text-align:center;" onclick="event.stopPropagation()">
        <div style="font-size:36px; margin-bottom:6px;">🛠️</div>
        <h3 style="margin:0 0 10px 0; font-size:16px; font-weight:700; color:#f8fafc;">
          <span style="color:${brokerColor};">${brokerName}</span> 시스템 점검 안내
        </h3>

        <div style="background:rgba(245,158,11,0.08); border:1px solid rgba(245,158,11,0.3); border-radius:8px; padding:10px 12px; margin-bottom:14px; text-align:left; font-size:11.5px; line-height:1.5;">
          <div style="display:flex; justify-content:space-between; margin-bottom:4px; gap:8px;">
            <span style="color:#94a3b8; flex-shrink:0;">점검 작업:</span>
            <span style="color:#f8fafc; font-weight:600; text-align:right;">${maintInfo.title}</span>
          </div>
          <div style="display:flex; justify-content:space-between; margin-bottom:4px; gap:8px;">
            <span style="color:#94a3b8; flex-shrink:0;">점검 일시:</span>
            <span style="color:#f59e0b; font-weight:700; text-align:right;">${maintInfo.duration}</span>
          </div>
          <div style="display:flex; justify-content:space-between; gap:8px;">
            <span style="color:#94a3b8; flex-shrink:0;">정상화 예정:</span>
            <span style="color:#38bdf8; font-weight:700; text-align:right;">${maintInfo.estimatedDone}</span>
          </div>
        </div>

        <p style="font-size:11.5px; color:#cbd5e1; line-height:1.4; margin:0 0 12px 0;">
          점검 중에는 실시간 계좌 잔고/미체결 조회 및 주문 연동이 일시 제한되며, 점검 완료 후 자동 정상화됩니다.
        </p>
        <div style="background:#0f172a; border:1px solid #334155; border-radius:8px; padding:7px 10px; font-size:9.5px; color:#94a3b8; word-break:break-all; margin-bottom:14px; text-align:left; max-height:60px; overflow-y:auto;">
          <strong style="color:#e2e8f0;">증권사 응답:</strong> ${String(errorMsg || "시스템 점검 중").slice(0, 160)}
        </div>
        <div style="display:flex; flex-direction:column; gap:8px;">
          <button onclick="document.getElementById('broker-maintenance-notice-modal')?.remove(); window.BrokerService.switchBrokerMode('${altBroker}');"
            style="padding:10px; border-radius:8px; background:${altBroker === 'meritz' ? 'linear-gradient(135deg, #10b981, #059669)' : (altBroker === 'meritz2' ? 'linear-gradient(135deg, #06b6d4, #0284c7)' : (altBroker === 'kiwoom' ? 'linear-gradient(135deg, #f97316, #ea580c)' : 'linear-gradient(135deg, #a855f7, #7e22ce)'))}; color:${altBroker === 'meritz' ? '#000' : '#fff'}; border:none; font-size:12.5px; font-weight:700; cursor:pointer;">
            ${altBrokerName} 모드로 전환 (${altBrokerSlots})
          </button>
          <button onclick="document.getElementById('broker-maintenance-notice-modal')?.remove();"
            style="padding:9px; border-radius:8px; background:#334155; color:#cbd5e1; border:none; font-size:12px; font-weight:600; cursor:pointer;">
            확인 (현재 모드 유지)
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  },
  activeBroker: "meritz",

  getApiBase() {
    const isLocal = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
    if (isLocal && LOCAL_PROXY_BASE) return LOCAL_PROXY_BASE;
    return WORKER3_RELAY_BASE;
  },

  // ⚠️ 슬롯 → 브로커 판정의 단일 진실 공급원.
  // 2026-10-31 개편: 슬롯 1~5=메리츠1(meritz), 슬롯 6=메리츠2(meritz2), 슬롯 7~11=LS, 슬롯 12=키움.
  // 서버 쪽 짝: proxy/broker3-proxy.js의 brokerForSlot, daily-backtest3.js의 BROKER_OF.
  // 경계값은 항상 함께 바꾼다.
  BROKER_LABEL: {
    meritz: "메리츠1",
    meritz2: "메리츠2",
    ls: "LS증권",
    kiwoom: "키움증권"
  },

  MERITZ_SLOTS: [1, 2, 3, 4, 5],
  MERITZ2_SLOTS: [6],
  LS_SLOTS: [7, 8, 9, 10, 11],
  KIWOOM_SLOTS: [12],

  brokerForSlot(slot) {
    const s = Number(slot);
    if (s >= 1 && s <= 5) return "meritz";
    if (s === 6) return "meritz2";
    if (s >= 7 && s <= 11) return "ls";
    if (s === 12) return "kiwoom";
    return null; // ⚠️ 유효 슬롯(1~12) 외에는 절대 fallback 브로커를 반환하지 않는다
  },

  // 그 브로커가 쓰는 슬롯 번호 목록(설정 화면 탭 표시 등에 사용)
  slotsForBroker(broker = this.activeBroker) {
    const max = window.MAX_SLOTS || 12;
    const out = [];
    for (let i = 1; i <= max; i++) if (this.brokerForSlot(i) === broker) out.push(i);
    return out;
  },

  isSlotForBroker(slot, broker = this.activeBroker) {
    if (window.isManualBacktestMode) return true;
    const slotNum = Number(slot);
    const max = window.MAX_SLOTS || 12;
    if (!(slotNum >= 1 && slotNum <= max)) return false;
    if (broker === "kiwoom" || broker === "meritz" || broker === "meritz2" || broker === "ls") return this.brokerForSlot(slotNum) === broker;
    return true;
  },

    async getLogs(userId, days = 7) {
    const uid = userId || this.getUserId();
    return await this.brokerFetch(`/api/orders/logs?userId=${encodeURIComponent(uid)}&days=${days}`, "GET", null, 10000);
  },
  async pushLog(userId, msg) {
    const uid = userId || this.getUserId();
    return await this.brokerFetch(`/api/orders/logs`, "POST", { userId: uid, msg }, 5000);
  },

  async brokerFetch(endpoint, method = "GET", payload = null, timeoutMs = 8000) {
    const userId = this.getUserId();
    if (!userId) {
      return { success: false, error: "로그인이 필요합니다." };
    }
    const baseUrl = this.getApiBase();
    const url = `${baseUrl}${endpoint}`;
    const headers = {
      "Content-Type": "application/json",
      "x-app-key": window.BROKER_APP_KEY || "",
      "x-user-id": userId
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const options = { method, headers, signal: controller.signal };
    if (payload && method !== "GET" && method !== "HEAD") {
      options.body = JSON.stringify(payload);
    }

    try {
      const resp = await fetch(url, options);
      clearTimeout(timer);
      if (!resp.ok) {
        // VM 프록시는 400/502에도 {success:false, error:"..."} JSON을 준다 — 메시지를 살린다.
        try {
          const body = await resp.json();
          if (body && body.error) return { success: false, error: body.error, httpStatus: resp.status };
        } catch (e) { }
        return { success: false, error: `HTTP ${resp.status}` };
      }
      return await resp.json();
    } catch (err) {
      clearTimeout(timer);
      if (err.name !== 'AbortError') {
        console.warn("[BrokerService] Fetch error:", err.message || err);
      }
      return { success: false, error: err.name === 'AbortError' ? 'Timeout (VM Proxy 대기 중)' : err.toString() };
    }
  },

  async sendOverseasOrder({ slot, broker: targetBroker, symbol, qty, price, side, ordType = "LIMIT" }) {
    const broker = targetBroker || (slot ? this.brokerForSlot(slot) : this.activeBroker);
    if (!broker) {
      return { success: false, error: `유효하지 않은 슬롯(${slot}) 또는 브로커입니다.` };
    }
    const userId = this.getUserId();
    return await this.brokerFetch(`/api/broker/${broker}/order`, "POST", { userId, symbol, qty, price: Number(price).toFixed(2), side, ordType });
  },

  async cancelOverseasOrder(slot, orderNo) {
    const broker = this.brokerForSlot(slot);
    if (!broker) {
      return { success: false, error: `유효하지 않은 슬롯(${slot})입니다.` };
    }
    const userId = this.getUserId();
    return await this.brokerFetch(`/api/broker/${broker}/cancel`, "POST", { userId, orderNo });
  },

  // 조회 계열은 VM이 증권사 TR을 여러 번 호출한다(체결내역은 일자별 TR).
  // 기본 3.5초로는 동시 호출이 겹칠 때 모자라 "Timeout" 오류가 난다.
  _bsInFlight: {},
  async _dedupFetch(key, fn) {
    if (this._bsInFlight[key]) return this._bsInFlight[key];
    this._bsInFlight[key] = (async () => {
      try {
        const res = await fn();
        setTimeout(() => { delete this._bsInFlight[key]; }, 2000);
        return res;
      } catch (err) {
        delete this._bsInFlight[key];
        throw err;
      }
    })();
    return this._bsInFlight[key];
  },

  async fetchUnfilledOrders(broker = this.activeBroker) {
    if (typeof broker !== "string" || broker.length <= 1) broker = "kiwoom";
    const timeout = broker === "ls" ? 30000 : 20000;
    const userId = this.getUserId();
    const res = await this._dedupFetch(`unfilled_${broker}_${userId}`, () => this.brokerFetch(`/api/broker/${broker}/unfilled?userId=${encodeURIComponent(userId)}`, "GET", null, timeout));
    if (res && res.success === false && this.isMaintenanceError(res.error)) {
      this.showMaintenancePopup(broker, res.error);
    }
    return res;
  },

  async fetchOverseasBalance(broker = this.activeBroker) {
    if (typeof broker !== "string" || broker.length <= 1) broker = "kiwoom";
    const timeout = broker === "ls" ? 30000 : 25000;
    const userId = this.getUserId();
    const res = await this._dedupFetch(`balance_${broker}_${userId}`, () => this.brokerFetch(`/api/broker/${broker}/balance?userId=${encodeURIComponent(userId)}`, "GET", null, timeout));
    if (res && res.success === false && this.isMaintenanceError(res.error)) {
      this.showMaintenancePopup(broker, res.error);
    }
    return res;
  },

  async fetchOverseasFills(broker = this.activeBroker, days = null, force = false) {
    if (typeof broker !== "string" || broker.length <= 1) broker = "kiwoom";
    // ⚡ 기본 체결 조회 일수: 부팅 및 주문표 대조는 최근 3일치만 빠르게 조회(0.1초)
    // 과거 60일치 전체 내역은 매매내역 화면(history) 진입 시에만 명시적으로 days=60을 전달받아 조회함
    const defaultDays = 60; // ⭐️ 기본 60일로 일원화 (통합보유/실전매도/매매내역 동일 캐시 공유)
    const d = Number(days) || defaultDays;
    const forceParam = force ? "&force=1" : "";
    const timeout = broker === "ls" ? 60000 : 40000;
    const userId = this.getUserId();
    const res = await this._dedupFetch(`fills_${broker}_${userId}_${d}_${force ? 1 : 0}`, () => this.brokerFetch(`/api/broker/${broker}/fills?days=${d}&userId=${encodeURIComponent(userId)}${forceParam}`, "GET", null, timeout));
    if (res && res.success === false && this.isMaintenanceError(res.error)) {
      this.showMaintenancePopup(broker, res.error);
    }
    return res;
  },

  async fetchPendingOrders() {
    const userId = this.getUserId();
    return await this._dedupFetch(`pending_${userId}`, () => this.brokerFetch(`/api/orders/pending?userId=${encodeURIComponent(userId)}`, "GET", null, 10000));
  },

  async fetchSheetVerification(force = false) {
    const userId = this.getUserId();
    const q = force ? "&force=1" : "";
    return await this.brokerFetch(`/api/orders/verify-sheet?userId=${encodeURIComponent(userId)}${q}`, "GET", null, 30000);
  },

  // ─────────── 키 상태 / 자동주문 on-off ───────────
  async keyStatus(broker = this.activeBroker) {
    const userId = this.getUserId();
    return await this.brokerFetch(`/api/user/${broker}-key/status?userId=${encodeURIComponent(userId)}`, "GET");
  },

  async setAutoOrder(broker, enabled) {
    const userId = this.getUserId();
    return await this.brokerFetch(`/api/user/${broker}-key/autoorder`, "POST", { userId, enabled: !!enabled });
  },

  // ─────────── 사용자별 자동 주문시간 (KST) ───────────
  async getUserOrderTime(userId = this.getUserId()) {
    try {
      const res = await this.brokerFetch(`/api/user/order-time?userId=${encodeURIComponent(userId)}`, "GET");
      if (res && res.success && res.orderTimeKst) {
        localStorage.setItem(`vtotal3_order_time_${userId}`, res.orderTimeKst);
        return res;
      }
    } catch (e) {
      console.warn(`[주문시간 조회 실패] ${userId}:`, e.message);
    }
    const cached = localStorage.getItem(`vtotal3_order_time_${userId}`) || "21:00";
    return { success: false, userId, orderTimeKst: cached };
  },

  async setUserOrderTime(userId = this.getUserId(), orderTimeKst = "21:00") {
    const res = await this.brokerFetch(`/api/user/order-time`, "POST", { userId, orderTimeKst });
    if (res && res.success) {
      localStorage.setItem(`vtotal3_order_time_${userId}`, res.orderTimeKst);
    }
    return res;
  },

  async deleteKey(broker = this.activeBroker) {
    const userId = this.getUserId();
    return await this.brokerFetch(`/api/user/${broker}-key`, "DELETE", { userId });
  },

    async syncKeysToVM(broker, savedKeys) {
    if (!savedKeys || !savedKeys.appKey || !savedKeys.accountNo) return;
    const userId = this.getUserId();
    const appSecret = savedKeys.appSecret || (window.__brokerSecrets && window.__brokerSecrets[broker]) || "";
    try {
      await this.brokerFetch(`/api/user/${broker}-key`, "POST", {
        appKey: savedKeys.appKey,
        appSecret: appSecret,
        accountNo: savedKeys.accountNo,
        userId
      });
      console.log(`[키 동기화] ${broker} API 키가 VM 프록시(${userId})에 동기화되었습니다.`);
    } catch (e) {
      console.warn(`[키 동기화 실패] ${broker}:`, e.message);
    }
  },

  getSavedKeys(broker) {
    try {
      const userId = this.getUserId();
      if (!userId) return { appKey: "", appSecret: "", accountNo: "" };
      const userScopedKey = `vtotal3_${userId}_${broker}_keys`;
      const raw = localStorage.getItem(userScopedKey);
      const parsed = raw ? JSON.parse(raw) : {};
      // 과거 버전이 appSecret을 저장했을 수 있다 — 읽는 즉시 제거(마이그레이션).
      if (parsed && parsed.appSecret) {
        delete parsed.appSecret;
        localStorage.setItem(userScopedKey, JSON.stringify(parsed));
      }
      return { appKey: parsed.appKey || "", appSecret: "", accountNo: parsed.accountNo || "" };
    } catch (e) {
      return { appKey: "", appSecret: "", accountNo: "" };
    }
  },

  openBrokerKeySelect(broker = this.activeBroker) {
    return this.openBrokerKeyModal(broker);
  },

  openBrokerKeyModal(broker = this.activeBroker) {
    const oldModal = document.getElementById("broker-key-modal");
    if (oldModal) oldModal.remove();

    const title = broker === "kiwoom"
      ? "🟠 키움증권 해외주식 API 키 설정"
      : (broker === "meritz" ? "🟢 메리츠1증권 해외주식 API 키 설정" : (broker === "meritz2" ? "🟢 메리츠2증권 해외주식 API 키 설정" : "🟣 LS증권 해외주식 API 키 설정"));
    const saved = this.getSavedKeys(broker);

    const modal = document.createElement("div");
    modal.id = "broker-key-modal";
    modal.className = "modal-backdrop";
    modal.style.cssText = "position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(3px);";
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

    modal.innerHTML = `
      <div class="modal-content" style="max-width: 480px; width: 90%; padding: 24px; background: #1e293b; color: #f8fafc; border-radius: 12px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); border:1px solid #334155;" onclick="event.stopPropagation()">
        <h3 style="margin-top:0; font-size:18px; font-weight:600; display:flex; align-items:center; justify-content:space-between;">
          <span>${title}</span>
          <span onclick="document.getElementById('broker-key-modal').remove()" style="cursor:pointer; font-size:20px; color:#94a3b8;">&times;</span>
        </h3>

        <!-- 브로커 선택 탭: 메리츠1/메리츠2/LS/키움 각각 따로 등록한다 -->
        <div style="display:flex; gap:6px; margin-bottom:14px;">
          <button onclick="window.BrokerService.openBrokerKeyModal('meritz')"
            style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-size:12px; font-weight:700;
                   border:2px solid ${broker === 'meritz' ? '#10b981' : '#334155'};
                   background:${broker === 'meritz' ? 'linear-gradient(135deg,#10b981,#059669)' : '#0f172a'}; color:${broker === 'meritz' ? '#000' : '#fff'};">
            🟢 메리츠1(1~5)
          </button>
          <button onclick="window.BrokerService.openBrokerKeyModal('meritz2')"
            style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-size:12px; font-weight:700;
                   border:2px solid ${broker === 'meritz2' ? '#06b6d4' : '#334155'};
                   background:${broker === 'meritz2' ? 'linear-gradient(135deg,#06b6d4,#0d9488)' : '#0f172a'}; color:#fff;">
            🟢 메리츠2(6)
          </button>
          <button onclick="window.BrokerService.openBrokerKeyModal('ls')"
            style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-size:12px; font-weight:700;
                   border:2px solid ${broker === 'ls' ? '#a855f7' : '#334155'};
                   background:${broker === 'ls' ? 'linear-gradient(135deg,#a855f7,#7e22ce)' : '#0f172a'}; color:#fff;">
            🟢 LS(7~11)
          </button>
          <button onclick="window.BrokerService.openBrokerKeyModal('kiwoom')"
            style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-size:12px; font-weight:700;
                   border:2px solid ${broker === 'kiwoom' ? '#f97316' : '#334155'};
                   background:${broker === 'kiwoom' ? 'linear-gradient(135deg,#f97316,#ea580c)' : '#0f172a'}; color:#fff;">
            🟠 키움(12)
          </button>
        </div>

        <!-- 예수금 부족 경고 알림 ON/OFF 스위치 및 테스트 -->
        <div id="broker-deposit-warning-box" style="display:flex; align-items:center; justify-content:space-between;
             background:#0f172a; border:1px solid #334155; border-radius:8px; padding:10px 12px; margin-bottom:8px; margin-top:4px;">
          <div>
            <div style="font-size:13px; font-weight:700; color:#f8fafc;">⚠️ 예수금 부족 경고 알림</div>
            <div id="broker-deposit-warning-status" style="font-size:11px; color:#94a3b8; margin-top:2px;">
              ${localStorage.getItem('vtotal3_ignore_deposit_warning') === 'true' ? 'OFF (알림 차단됨)' : 'ON (예수금 체크 및 푸시 알림)'}
            </div>
          </div>
          <div style="display:flex; gap:6px; align-items:center;">
            <button onclick="window.BrokerService.sendDepositTestFromModal()" id="btnDepositTest"
              style="padding:4px 8px; border-radius:6px; font-size:11px; font-weight:600; cursor:pointer; border:1px solid #f59e0b; background:#78350f; color:#fde68a;">테스트</button>
            <button onclick="localStorage.setItem('vtotal3_ignore_deposit_warning', 'false'); window.BrokerService.openBrokerKeyModal('${broker}');"
              style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; cursor:pointer;
                     border:1px solid ${localStorage.getItem('vtotal3_ignore_deposit_warning') !== 'true' ? '#10b981' : '#334155'};
                     background:${localStorage.getItem('vtotal3_ignore_deposit_warning') !== 'true' ? '#10b981' : '#1e293b'}; color:#fff;">ON</button>
            <button onclick="localStorage.setItem('vtotal3_ignore_deposit_warning', 'true'); window.BrokerService.openBrokerKeyModal('${broker}');"
              style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; cursor:pointer;
                     border:1px solid ${localStorage.getItem('vtotal3_ignore_deposit_warning') === 'true' ? '#ef4444' : '#334155'};
                     background:${localStorage.getItem('vtotal3_ignore_deposit_warning') === 'true' ? '#ef4444' : '#1e293b'}; color:#fff;">OFF</button>
          </div>
        </div>

        <!-- 브라우저 푸시 알림 (Web Push) ON/OFF 및 테스트 -->
        <div id="broker-webpush-box" style="display:flex; align-items:center; justify-content:space-between;
             background:#0f172a; border:1px solid #334155; border-radius:8px; padding:10px 12px; margin-bottom:8px; margin-top:4px;">
          <div>
            <div style="font-size:13px; font-weight:700; color:#f8fafc;">🔔 브라우저 푸시 알림</div>
            <div id="broker-webpush-status" style="font-size:11px; color:#94a3b8; margin-top:2px;">상태 확인 중...</div>
          </div>
          <div style="display:flex; gap:6px; align-items:center;">
            <button onclick="window.BrokerService.sendPushTestFromModal()" id="btnPushTest"
              style="padding:4px 8px; border-radius:6px; font-size:11px; font-weight:600; cursor:pointer; border:1px solid #3b82f6; background:#1e3a8a; color:#93c5fd;">테스트</button>
            <button onclick="window.BrokerService.togglePushFromModal(true)" id="btnPushOn"
              style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; cursor:pointer; border:1px solid #334155; background:#1e293b; color:#fff;">ON</button>
            <button onclick="window.BrokerService.togglePushFromModal(false)" id="btnPushOff"
              style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; cursor:pointer; border:1px solid #334155; background:#1e293b; color:#fff;">OFF</button>
          </div>
        </div>

        <!-- GCP 봇(자동주문) 정지 스위치 — 브로커별로 독립 -->
        <div id="broker-autoorder-box" style="display:flex; align-items:center; justify-content:space-between;
             background:#0f172a; border:1px solid #334155; border-radius:8px; padding:10px 12px; margin-bottom:4px;">
          <div>
            <div style="font-size:13px; font-weight:700; color:#f8fafc;">🤖 GCP 자동주문 봇</div>
            <div id="broker-autoorder-status" style="font-size:11px; color:#94a3b8; margin-top:2px;">상태 확인 중...</div>
          </div>
          <div style="display:flex; gap:6px;">
            <button onclick="window.BrokerService.toggleBotFromModal('${broker}', true)"
              style="padding:6px 12px; border-radius:6px; border:none; cursor:pointer; font-size:12px; font-weight:700; background:#166534; color:#fff;">가동</button>
            <button onclick="window.BrokerService.toggleBotFromModal('${broker}', false)"
              style="padding:6px 12px; border-radius:6px; border:none; cursor:pointer; font-size:12px; font-weight:700; background:#7f1d1d; color:#fff;">정지</button>
          </div>
        </div>
        <div style="margin-top:12px;">
          <label style="display:block; font-size:12px; margin-bottom:4px; color:#cbd5e1;">AppKey / API Key</label>
          <input type="password" id="broker-modal-appkey" value="${saved.appKey || ''}" placeholder="AppKey 입력" style="width:100%; padding:10px; border-radius:6px; background:#0f172a; border:1px solid #334155; color:#fff; font-size:14px; outline:none;" />
        </div>
        <div style="margin-top:12px;">
          <label style="display:block; font-size:12px; margin-bottom:4px; color:#cbd5e1;">AppSecret / Secret Key</label>
          <input type="password" id="broker-modal-appsecret" value="${saved.appSecret || ''}" placeholder="AppSecret 입력" style="width:100%; padding:10px; border-radius:6px; background:#0f172a; border:1px solid #334155; color:#fff; font-size:14px; outline:none;" />
        </div>
        <div style="margin-top:12px;">
          <label style="display:block; font-size:12px; margin-bottom:4px; color:#cbd5e1;">계좌번호</label>
          <input type="text" id="broker-modal-account" value="${saved.accountNo || ''}" placeholder="계좌번호 입력" style="width:100%; padding:10px; border-radius:6px; background:#0f172a; border:1px solid #334155; color:#fff; font-size:14px; outline:none;" />
        </div>
        <div style="margin-top:24px; display:flex; gap:10px; justify-content:flex-end; align-items:center;">
          <button onclick="document.getElementById('broker-key-modal').remove()" style="padding:10px 18px; border-radius:6px; background:#475569; color:#fff; border:none; cursor:pointer; font-size:13px; font-weight:500;">취소</button>
          <button id="btnSaveBrokerKeys" onclick="window.BrokerService.saveModalKeys('${broker}')" style="padding:10px 20px; border-radius:6px; background:linear-gradient(135deg, #2563eb, #1d4ed8); color:#fff; border:none; font-weight:600; font-size:13px; cursor:pointer; transition:all 0.15s ease; box-shadow:0 4px 6px -1px rgba(37,99,235,0.4);">저장 및 연결</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    this.refreshBotStatusInModal(broker);
    this.refreshPushStatusInModal();
  },

  // 모달의 봇 상태줄을 서버 값으로 채운다(등록 여부 + 자동주문 on/off).
  async refreshBotStatusInModal(broker) {
    const el = document.getElementById("broker-autoorder-status");
    if (!el) return;
    try {
      const st = await this.keyStatus(broker);
      if (!st || st.success === false) { el.textContent = "상태 조회 실패"; return; }
      if (!st.hasKey && !st.registered) {
        el.innerHTML = `<span style="color:#94a3b8;">키 미등록 — 먼저 저장하세요</span>`;
        return;
      }
      if (st.accountNo) {
        const accInput = document.getElementById("broker-modal-account");
        if (accInput) {
          const curDigits = accInput.value.replace(/\D/g, "");
          const srvDigits = String(st.accountNo).replace(/\D/g, "");
          if (!curDigits || (srvDigits && curDigits !== srvDigits)) {
            accInput.value = st.accountNo;
            if (curDigits && srvDigits && curDigits !== srvDigits) {
              const appKeyInput = document.getElementById("broker-modal-appkey");
              if (appKeyInput) appKeyInput.value = "";
            }
          }
        }
      }
      const on = !!st.autoOrderEnabled;
      const mode = String(st.paperMode) === "1" ? "모의" : "실전";
      let extraBal = "";
      try {
        const bal = await this.fetchOverseasBalance(broker);
        if (bal && bal.success !== false) {
          const cash = Number(bal.usdCash || 0).toLocaleString(undefined, {minimumFractionDigits:2});
          const rp = Number(bal.rpCash || 0).toLocaleString(undefined, {minimumFractionDigits:2});
          const bp = Number(bal.buyingPowerUsd || 0).toLocaleString(undefined, {minimumFractionDigits:2});
          extraBal = `<div style="margin-top:4px; font-size:11px; color:#cbd5e1;">예수금: ${cash} | 외화RP: ${rp} | 주문가능: ${bp}</div>`;
        }
      } catch (e) {}

      el.innerHTML = (on
        ? `<span style="color:#4ade80; font-weight:700;">가동 중</span> · ${mode} · 계좌 ${st.accountNo || "-"}`
        : `<span style="color:#f87171; font-weight:700;">정지됨</span> · ${mode} · 계좌 ${st.accountNo || "-"}`) + extraBal;
    } catch (e) {
      el.textContent = "상태 조회 실패: " + e.message;
    }
  },

  async toggleBotFromModal(broker, enabled) {
    const label = broker === "kiwoom" ? "키움" : (broker === "meritz" ? "메리츠1" : (broker === "meritz2" ? "메리츠2" : "LS증권"));
    // 실계좌 자동발주를 켜는 쪽만 확인을 받는다(끄는 건 언제나 안전).
    if (enabled && !confirm(`[${label}] GCP 자동주문 봇을 가동합니다.\n\n개장 10분 전에 예약된 주문이 사람 확인 없이 실제로 나갑니다.\n계속할까요?`)) return;
    const el = document.getElementById("broker-autoorder-status");
    if (el) el.textContent = "적용 중...";
    try {
      const res = await this.setAutoOrder(broker, enabled);
      if (res && res.success === false) {
        if (el) el.textContent = "실패: " + (res.error || "알 수 없는 오류");
        return;
      }
      await this.refreshBotStatusInModal(broker);

      // ⭐️ [VM 주문 예약 즉시 동기화] 봇 가동 시 오늘자 주문표를 즉시 계산하여 VM에 예약
      if (enabled) {
        if (el) el.innerHTML += `<div id="bot-order-sync-msg" style="color:#60a5fa; font-size:11px; margin-top:4px;">⏳ VM 주문표 자동 예약 중...</div>`;
        try {
          let pushCount = 0;
          if (typeof window.pushTodayOrders === "function") {
            const pushRes = await window.pushTodayOrders();
            if (pushRes && pushRes.ok) pushCount = pushRes.count || 0;
          }
          if (typeof window.triggerVmRecalc === "function") {
            window.triggerVmRecalc();
          }
          const syncEl = document.getElementById("bot-order-sync-msg");
          if (syncEl) syncEl.innerHTML = `<span style="color:#4ade80;">✅ VM 주문 예약 완료 (${pushCount}건)</span>`;
        } catch (err) {
          console.warn("[BotToggle] VM 주문 예약 중 오류 (비치명적):", err);
          const syncEl = document.getElementById("bot-order-sync-msg");
          if (syncEl) syncEl.innerHTML = `<span style="color:#f59e0b;">⚠️ VM 주문 예약 건너뜀 (${err.message})</span>`;
        }
      }
    } catch (e) {
      if (el) el.textContent = "실패: " + e.message;
    }
  },

  async ensurePushNotificationSubscribed() {
    if (!window.PushNotificationService || !window.PushNotificationService.isSupported) return;
    const userId = this.getUserId();
    if (!userId) return;

    // 사용자가 명시적으로 알림을 끈 경우(disabled === '1')에만 자동 구독 건너뜀 (기본값 ON!)
    if (localStorage.getItem(`vtotal3_webpush_disabled_${userId}`) === "1") {
      return;
    }

    try {
      const perm = window.PushNotificationService.getPermission();
      if (perm === "granted") {
        const sub = await window.PushNotificationService.getSubscription();
        if (!sub) {
          console.log(`[WebPush] 기본값 ON 정책: [${userId}] 푸시 자동 신규 구독 진행...`);
          await window.PushNotificationService.subscribe();
          console.log(`[WebPush] 기본값 ON 정책: [${userId}] 푸시 자동 신규 구독 완료`);
        } else {
          // ⭐️ 브라우저에 이미 구독이 있더라도 현재 userId로 VM에 반드시 동기화(재등록)
          // (계정 전환 시 sbg594 등 새 사용자에 푸시 엔드포인트가 등록되지 않는 누락 방지)
          await this.brokerFetch('/api/user/push-subscription', 'POST', {
            userId,
            subscription: sub.toJSON()
          });
          console.log(`[WebPush] [${userId}] 브라우저 푸시 구독 VM 동기화 완료`);
        }
      }
    } catch (e) {
      console.warn("[WebPush] 자동 푸시 구독 중 예외 (무시 가능):", e.message);
    }
  },

  async refreshPushStatusInModal() {
    const el = document.getElementById("broker-webpush-status");
    const onBtn = document.getElementById("btnPushOn");
    const offBtn = document.getElementById("btnPushOff");
    if (!el) return;

    if (!window.PushNotificationService || !window.PushNotificationService.isSupported) {
      const msg = typeof window !== 'undefined' && window.location.protocol === 'file:'
        ? '로컬 파일(file://) 환경에서는 지원되지 않습니다'
        : '이 브라우저는 웹 푸시를 지원하지 않습니다';
      el.innerHTML = `<span style="color:#94a3b8;">${msg}</span>`;
      if (onBtn) onBtn.disabled = true;
      if (offBtn) offBtn.disabled = true;
      return;
    }

    const perm = window.PushNotificationService.getPermission();
    if (perm === "denied") {
      el.innerHTML = `<span style="color:#ef4444; font-weight:700;">알림 차단됨</span> (브라우저 설정에서 권한 해제 필요)`;
      if (onBtn) { onBtn.style.border = "1px solid #334155"; onBtn.style.background = "#1e293b"; }
      if (offBtn) { offBtn.style.border = "1px solid #ef4444"; offBtn.style.background = "#ef4444"; }
      return;
    }

    try {
      let isSub = await window.PushNotificationService.isSubscribed();
      const userId = this.getUserId();
      const isExplicitlyDisabled = userId && localStorage.getItem(`vtotal3_webpush_disabled_${userId}`) === "1";

      // ⭐️ 기본값 ON: 권한이 허용되어 있고 사용자가 명시적으로 끄지 않았다면 즉시 자동 구독
      if (!isSub && perm === "granted" && !isExplicitlyDisabled) {
        try {
          await window.PushNotificationService.subscribe();
          isSub = true;
        } catch (subErr) {
          console.warn("[WebPush] 모달 진입 시 자동 구독 시도:", subErr.message);
        }
      }

      if (isSub) {
        el.innerHTML = `<span style="color:#4ade80; font-weight:700;">켜짐 (수신 중)</span> · 발주 직후 원장 대조 푸시 수신`;
        if (onBtn) { onBtn.style.border = "1px solid #10b981"; onBtn.style.background = "#10b981"; }
        if (offBtn) { offBtn.style.border = "1px solid #334155"; offBtn.style.background = "#1e293b"; }
      } else {
        el.innerHTML = `<span style="color:#f87171; font-weight:700;">꺼짐</span> · 알림 받으려면 ON 클릭`;
        if (onBtn) { onBtn.style.border = "1px solid #334155"; onBtn.style.background = "#1e293b"; }
        if (offBtn) { offBtn.style.border = "1px solid #ef4444"; offBtn.style.background = "#ef4444"; }
      }
    } catch (e) {
      el.textContent = "상태 확인 오류: " + e.message;
    }
  },

  async togglePushFromModal(enable) {
    const el = document.getElementById("broker-webpush-status");
    if (el) el.textContent = enable ? "알림 등록 중..." : "알림 해제 중...";
    try {
      const userId = this.getUserId();
      if (enable) {
        if (userId) localStorage.removeItem(`vtotal3_webpush_disabled_${userId}`);
        await window.PushNotificationService.subscribe();
      } else {
        if (userId) localStorage.setItem(`vtotal3_webpush_disabled_${userId}`, "1");
        await window.PushNotificationService.unsubscribe();
      }
      await this.refreshPushStatusInModal();
    } catch (e) {
      alert("알림 설정 오류: " + e.message);
      await this.refreshPushStatusInModal();
    }
  },

  async sendPushTestFromModal() {
    const btn = document.getElementById("btnPushTest");
    if (btn) { btn.disabled = true; btn.textContent = "발송 중..."; }
    try {
      const isSub = await window.PushNotificationService.isSubscribed();
      if (!isSub) {
        alert("알림이 꺼져 있습니다. 먼저 ON 버튼을 눌러 알림을 허용해주세요.");
        return;
      }
      await window.PushNotificationService.sendTestPush();
      alert("테스트 알림이 발송되었습니다! 잠시 후 윈도우/스마트폰 알림 팝업을 확인하세요.");
    } catch (e) {
      alert("테스트 알림 실패: " + e.message);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "테스트"; }
    }
  },

  async sendDepositTestFromModal() {
    const btn = document.getElementById("btnDepositTest");
    if (btn) { btn.disabled = true; btn.textContent = "발송 중..."; }
    try {
      const isSub = await window.PushNotificationService.isSubscribed();
      if (!isSub) {
        alert("브라우저 푸시 알림이 꺼져 있습니다.\n아래 '🔔 브라우저 푸시 알림'의 ON 버튼을 먼저 눌러 알림을 허용해주세요.");
        return;
      }
      const userId = this.getUserId();
      const res = await this.brokerFetch('/api/user/test-deposit-push', 'POST', { userId });
      if (!res || !res.success) {
        throw new Error(res?.error || '테스트 알림 발송 실패');
      }
      // 로컬 화면에서도 바로 팝업 확인 가능하도록 팝업 띄움
      this.openDepositWarningModal({
        detailLines: "• 키움: 필요 $694.40 > 주문가능 $500.00 (약 $194.40 부족) [테스트]\n• 스마트폰/PC 상단 알림 배너를 클릭해도 이 팝업이 바로 열립니다."
      });
      alert("⚠️ 예수금 부족 테스트 알림이 발송되었습니다!\n잠시 후 스마트폰/PC 상단에 뜨는 푸시 알림을 탭하면 이 경고 팝업이 다시 열립니다.");
    } catch (e) {
      alert("테스트 알림 실패: " + e.message);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "테스트"; }
    }
  },

  openDepositWarningModal(payload) {
    const existing = document.getElementById('deposit-warning-modal');
    if (existing) existing.remove();

    let detailText = (payload && payload.detailLines) || '';
    if (!detailText) {
      detailText = '• 키움: 필요 금액 대비 주문가능 금액(예수금) 부족\n• 상세 내역은 상단 [📜 로그] 메뉴에서 확인하실 수 있습니다.';
    }
    const safeDetailHtml = String(detailText).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);

    const modal = document.createElement('div');
    modal.id = 'deposit-warning-modal';
    modal.className = 'modal-overlay';
    modal.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:100002; backdrop-filter:blur(3px);';
    modal.innerHTML = `
      <div class="modal-content" style="max-width:440px; width:90%; padding:22px; background:#1e293b; color:#f8fafc; border-radius:12px; box-shadow:0 20px 25px -5px rgba(0,0,0,0.5); border:1px solid #f59e0b;" onclick="event.stopPropagation()">
        <h3 style="margin-top:0; font-size:17px; font-weight:700; color:#fbbf24; display:flex; align-items:center; justify-content:space-between;">
          <span>⚠️ 매수 예수금 부족 경고 알림</span>
          <span onclick="document.getElementById('deposit-warning-modal').remove()" style="cursor:pointer; font-size:20px; color:#94a3b8;">&times;</span>
        </h3>
        <p style="font-size:13px; color:#cbd5e1; line-height:1.5; margin:10px 0;">당일 주문표 생성 완료 후 증권사 잔고를 점검한 결과, 매수 필요 금액보다 주문가능 예수금이 부족한 증권사가 감지되었습니다.</p>
        <div style="background:#0f172a; border:1px solid #334155; border-radius:8px; padding:12px; margin:12px 0; font-family:monospace; font-size:12.5px; color:#fef08a; line-height:1.6; white-space:pre-wrap;">${safeDetailHtml}</div>
        <p style="font-size:12px; color:#f87171; font-weight:700; margin:8px 0 16px 0;">※ 21:00 발주 전까지 해당 증권사 계좌로 달러를 충전/환전해 주세요. (미충전 시 증권사에서 매수 주문이 거부됩니다)</p>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button onclick="if(typeof openGcpLogsModal==='function') openGcpLogsModal(); document.getElementById('deposit-warning-modal').remove();"
            style="padding:8px 14px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; border:1px solid #0284c7; background:#0369a1; color:#fff;">📜 발주 로그 보기</button>
          <button onclick="document.getElementById('deposit-warning-modal').remove()"
            style="padding:8px 16px; border-radius:6px; font-size:12px; font-weight:700; cursor:pointer; border:none; background:#d97706; color:#fff;">확인 완료</button>
        </div>
      </div>
    `;
    modal.onclick = () => modal.remove();
    document.body.appendChild(modal);
  },

  async saveModalKeys(broker) {
    const saveBtn = document.getElementById("btnSaveBrokerKeys");
    try {
      const appKeyEl = document.getElementById("broker-modal-appkey");
      const appSecretEl = document.getElementById("broker-modal-appsecret");
      const accountNoEl = document.getElementById("broker-modal-account");

      if (!appKeyEl || !appSecretEl || !accountNoEl) {
        alert("입력 양식을 찾을 수 없습니다.");
        return;
      }

      const appKey = appKeyEl.value.trim();
      const appSecret = appSecretEl.value.trim();
      const accountNo = accountNoEl.value.trim();

      if (!appKey || !appSecret || !accountNo) {
        alert("모든 항목(AppKey, AppSecret, 계좌번호)을 입력해 주세요.");
        return;
      }

      // Visual Button Loading Feedback
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerText = "⏳ 저장 및 연결 중...";
        saveBtn.style.opacity = "0.75";
        saveBtn.style.cursor = "wait";
      }

      // 1. 편의용 프리필만 사용자별 스코프로 로컬 저장 — appSecret은 절대 브라우저에 남기지 않는다(골든 룰 5).
      const userId = this.getUserId();
      if (userId) {
        localStorage.setItem(`vtotal3_${userId}_${broker}_keys`, JSON.stringify({ appKey, accountNo }));
      }
      localStorage.removeItem(`vtotal3_${broker}_keys`);

      // 2. Sync to VM Proxy server
      const res = await this.brokerFetch(`/api/user/${broker}-key`, "POST", { appKey, appSecret, accountNo, userId });

      if (res && res.success) {
        alert(`[${broker.toUpperCase()}] API 키가 GCP VM 프록시에 안전하게 저장되었습니다!`);
        const modal = document.getElementById("broker-key-modal");
        if (modal) modal.remove();
      } else {
        // VM에 저장 안 됐으면 모달을 닫지 않는다 — 성공으로 오인하지 않게.
        alert(`[${broker.toUpperCase()}] VM 저장 실패: ${(res && res.error) || 'VM 프록시 연결 불가'}\n(VM 프록시가 켜져 있는지 확인 후 다시 시도하세요)`);
      }
    } catch (err) {
      console.error("[BrokerService] saveModalKeys Exception:", err);
      alert("키 저장 처리 중 오류가 발생했습니다: " + err.message);
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.innerText = "저장 및 연결";
        saveBtn.style.opacity = "1";
        saveBtn.style.cursor = "pointer";
      }
    }
  }
};

// 시작 시: 저장된 활성 브로커 복원 + 상단 브로커 버튼 상태 반영
(function initBrokerService() {
  const paint = () => {
    try {
      const saved = localStorage.getItem("vtotal3_active_broker");
      const initialBroker = (saved === "ls" || saved === "kiwoom" || saved === "meritz" || saved === "meritz2") ? saved : "meritz";
      window.BrokerService.switchBrokerMode(initialBroker, true);
    } catch (e) { console.warn("[BrokerService] init:", e.message); }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", paint);
  else paint();
})();
