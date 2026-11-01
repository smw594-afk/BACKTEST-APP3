// UI 헬퍼/업데이트 함수들
// formatStrategyNameWithSmallParentheses, getDateHighlightClass, syncCurrencyUI,
// updateDefaultCurrency, updateTheme, updateSortOrder, updateCombinedMode, updateFontSize,
// getBestResult, calculateCombinedSummary, setupDragScrollX, updateStatsTitleByMode

function formatStrategyNameWithSmallParentheses(name) {
  if (!name) return '';
  return name.replace(/\(([^)]+)\)/g, '<span class="stats-profit-rate">($1)</span>');
}
window.formatStrategyNameWithSmallParentheses = formatStrategyNameWithSmallParentheses;

function normalizeHighlightDate(dateValue) {
  if (!dateValue || dateValue === "-") return "";
  const normalized = typeof parseDateStr === 'function' ? parseDateStr(dateValue) : String(dateValue).trim();
  if (!normalized || normalized === "-") return "";
  return normalized.length === 10 ? normalized.substring(2) : normalized;
}
window.normalizeHighlightDate = normalizeHighlightDate;

function getPrimaryStrategyDisplayDate() {
  for (let i = 1; i <= (window.MAX_SLOTS || 12); i++) {
    if (typeof window.isSlotActive === 'function' ? window.isSlotActive(i) : (window.slotConfigs && window.slotConfigs[i])) {
      const res = typeof getBestResult === 'function' ? getBestResult(window.lastBTResults ? window.lastBTResults[i] : null, i) : null;
      const rawDate = typeof getDisplaySheetDate === 'function' ? getDisplaySheetDate(i, res, window.slotConfigs ? window.slotConfigs[i] : null) : "";
      if (rawDate && rawDate !== "-") {
        return normalizeHighlightDate(rawDate);
      }
    }
  }
  return "";
}
window.getPrimaryStrategyDisplayDate = getPrimaryStrategyDisplayDate;

function isTargetHighlightDate(rawVal) {
  if (!rawVal || rawVal === "-") return false;
  const s = String(rawVal).trim();
  const targets = new Set();

  // 1) Primary Strategy Date from sheet
  const primary = typeof getPrimaryStrategyDisplayDate === 'function' ? getPrimaryStrategyDisplayDate() : '';
  if (primary) {
    targets.add(primary); // "26-09-09"
    targets.add("20" + primary); // "2026-09-09"
    const parts = primary.split('-');
    if (parts.length === 3) targets.add(`${parts[1]}/${parts[2]}`); // "09/09"
  }

  // 2) Latest date from globalMainData (chart prices)
  const mainData = window.globalMainDataSlot?.[1] || window.globalMainData;
  if (mainData && Array.isArray(mainData.dates) && mainData.dates.length > 0) {
    const lastDate = mainData.dates[mainData.dates.length - 1];
    const ny = window.formatDateNY ? window.formatDateNY(lastDate) : String(lastDate);
    if (ny) {
      targets.add(ny);
      const norm = normalizeHighlightDate(ny);
      if (norm) {
        targets.add(norm);
        const parts = norm.split('-');
        if (parts.length === 3) targets.add(`${parts[1]}/${parts[2]}`);
      }
    }
  }

  // 3) Today NY
  if (typeof formatDateNY === 'function') {
    const todayNY = formatDateNY(new Date());
    targets.add(todayNY);
    const norm = normalizeHighlightDate(todayNY);
    if (norm) {
      targets.add(norm);
      const parts = norm.split('-');
      if (parts.length === 3) targets.add(`${parts[1]}/${parts[2]}`);
    }
  }

  // 4) Today KST
  const now = new Date();
  const kstY = now.getFullYear();
  const kstM = String(now.getMonth() + 1).padStart(2, '0');
  const kstD = String(now.getDate()).padStart(2, '0');
  targets.add(`${kstY}-${kstM}-${kstD}`);
  targets.add(`${String(kstY).slice(-2)}-${kstM}-${kstD}`);
  targets.add(`${kstM}/${kstD}`);

  const normVal = normalizeHighlightDate(s);
  if (normVal && targets.has(normVal)) return true;

  for (const t of targets) {
    if (!t) continue;
    if (s === t || s.startsWith(t) || s.includes(t)) return true;
  }
  return false;
}
window.isTargetHighlightDate = isTargetHighlightDate;

function isPrimaryStrategyDate(dateValue) {
  return isTargetHighlightDate(dateValue);
}

function getDateHighlightClass(dateValue) {
  return isTargetHighlightDate(dateValue) ? ' class="date-sync-highlight"' : '';
}

function updateStatsTitleByMode() {
  const statsTitle = document.getElementById('statsTitle');
  if (!statsTitle) return;
  statsTitle.innerHTML = statsDisplayMode === 'chart' ? '💼 자산현황' : '💳 계좌 정보';
}

function syncCurrencyUI() {
  const btns = document.querySelectorAll('.btn-currency-toggle, #btnCurrencyToggle');
  const FLAG_USD_B64 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAVBAMAAADGNLEtAAAALVBMVEX////GU3LZjKGzGUINM2PsxtAYPWotT3hed5enma46WoBPa46zGkMkR3Jrgp+6ntXWAAAAiklEQVQY02Nwc0lJcQMSxghgw+CRVdaWkVXWooQEGFxaPLxKWjxcGJCBn1fJExAWRAJglUuAKlEEPdyXgA1A0e62LTu9bFt2CopF3iCh9LItKE5yX5tVe31tVgmq9pL0NLcy95RQJMAAdiUQo2ifCQUoKrECY0xgw6CEBWDXLogFYBfECrBahM1JAItMTcEiMDpsAAAAAElFTkSuQmCC";
  const FLAG_KRW_B64 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAbCAMAAAA5zj1cAAAAvVBMVEX///8AR6DNLjrt7e6cnJwKCgoaGhrY2NiMjIxAQEB5eXmvr6+8vLyEhIQdQ5IgICCYmJivMUn59vfExMQ6OjrGxsaJiYlkZGReXl5wcHDQR1P55OYMT6TyyczH1ur+/f0RERGVlZWhoaEhISFoiLzZ4/HmvsZnOWx7n84HRZzlk5rOND/FLj3109XOMT3Ozs5HR0ff398zMzMgXqyFNl3dcXmWkrfkjpVKPXvCgpUmYq65zOXIqLuwvtqfudvB4UIoAAABKklEQVQ4y7WTWXeCMBCFmZCEQEBRW8oiKuC+Vbvv//9nFdLIaRPl+GDvS3KG73CTmRvD+D9Zpl4zLb02vHN6aq3nXOkgawfU/fNT06WsjVVuTzjB5PZ36ZpkJA9UczvahXb0s082XbHe2OFONccFpgGtvifLGCH0mFTeDqe5Yo75yCduuUlXSGiVCnOfcuWUlmeH5TLdIqltKsw9vUGsvHI3RrXiypydaPr0QHXWCG0apvMksRYsZmjZAI4fJFfq5bkBnMNsLTmA1wZwALCQGMDHCai6tfEGtVrDo7eWfRz0a/DzaB/rydTkVxUz4o+UyeQFo5mYtTm/B+iP38WsXZqpQbMjzg7pmUwMmR7GtejuyzT6ah59grU8Gqzw9IR7esLPfzNnv8KL6RtMsRLeZtvj3wAAAABJRU5ErkJggg==";
  const ICON_USD = `<img src="${FLAG_USD_B64}" style="width:16px; height:12px; border-radius:2px; margin-right:5px; flex-shrink:0; box-shadow: 0 0 2px rgba(0,0,0,0.5);">`;
  const ICON_KRW = `<img src="${FLAG_KRW_B64}" style="width:16px; height:12px; border-radius:2px; margin-right:5px; flex-shrink:0; box-shadow: 0 0 2px rgba(0,0,0,0.5);">`;

  btns.forEach(btn => {
    btn.style.alignItems = "center"; btn.style.justifyContent = "center";
    btn.style.minWidth = "70px"; btn.style.padding = "4px 8px"; btn.style.marginLeft = "auto"; btn.style.marginRight = "0px";
    btn.innerHTML = isCurrencyKRW ? `${ICON_KRW} KRW` : `${ICON_USD} USD`;
    btn.style.color = 'var(--text)'; btn.style.border = 'none'; btn.style.outline = 'none'; btn.style.boxShadow = 'none'; btn.style.background = 'none'; btn.style.fontWeight = 'bold';
  });
}

function updateDefaultCurrency(val) {
  isCurrencyKRW = (val === 'KRW');
  window.isCurrencyKRW = isCurrencyKRW;  // ⚠️ window 객체에도 동기화
  if (myUserId) {
    localStorage.setItem(`vtotal3_pref_currency_${myUserId}`, val);
    showToast(`기본 통화가 ${val === 'KRW' ? '원화' : '달러'}로 설정되었습니다.`);
  }
  syncCurrencyUI();
  window.UI.toggles.refreshAllUI();
  // ⚠️ 2026-08-04: 통화 설정 변경 시 실전 매도 내역도 다시 렌더링해야 한다
  // renderDBTradeHistory는 window.renderDBTradeHistory로 직접 호출
  if (typeof window.renderDBTradeHistory === 'function') {
    window.renderDBTradeHistory();
  }
}

function updateTheme(val) {
  const docHtml = document.getElementById('docHtml') || document.documentElement;
  if (val === 'light') {
    document.body.classList.add('light-mode');
    if (docHtml) {
      docHtml.style.backgroundColor = '#f1f5f9';
      docHtml.style.background = '#f1f5f9';
    }
    document.body.style.backgroundColor = '#f1f5f9';
    document.body.style.background = '#f1f5f9';
  } else {
    document.body.classList.remove('light-mode');
    if (docHtml) {
      docHtml.style.backgroundColor = '#000000';
      docHtml.style.background = '#000000';
    }
    document.body.style.backgroundColor = '#000000';
    document.body.style.background = '#000000';
  }

  // Chart.js 캔버스 캐시 무효화 및 강제 재렌더
  window.currentChartSignature = "";
  window.currentBarChartSignature = "";
  window.barChartSignatures = {};
  if (typeof periodDisplayMode !== 'undefined' && periodDisplayMode === 'chart' && typeof renderPeriodBarChart === 'function') {
    renderPeriodBarChart();
  }

  // 테마 전환 시 UI 컴포넌트들 즉시 동기화 재렌더링
  if (window.UI?.holdings?.renderCombinedHoldings) window.UI.holdings.renderCombinedHoldings();
  for (let i = 1; i <= window.MAX_SLOTS; i++) {
    if (window.UI?.holdings?.renderTableSlot && window.lastBTResults?.[i]) {
      window.UI.holdings.renderTableSlot(window.lastBTResults[i].inv || [], window.lastBTResults[i].currentStrat, i);
    }
  }
  if (window.UI?.order?.refreshOrderViewUI) window.UI.order.refreshOrderViewUI();
  if (window.UI?.tradeHistory?.renderDBTradeHistory) window.UI.tradeHistory.renderDBTradeHistory();
  if (window.UI?.stats?.refreshStatsTable) window.UI.stats.refreshStatsTable();
  if (typeof applyPrimaryDateHighlight === 'function') applyPrimaryDateHighlight();

  setTimeout(() => {
    if (window.statsPieChartInstance && typeof updateStatsPieChart === 'function') {
      updateStatsPieChart();
    }
    if (typeof renderChartAll === 'function') renderChartAll();
  }, 30);

  if (typeof myUserId !== 'undefined' && myUserId) {
    localStorage.setItem(`vtotal3_pref_theme_${myUserId}`, val);
    if (typeof showToast === 'function') showToast(`테마가 ${val === 'light' ? '라이트' : '다크'}로 설정되었습니다.`);
  }
}

function updateSortOrder(val) {
  if (myUserId) {
    localStorage.setItem(`vtotal3_sort_order_${myUserId}`, val);
    showToast(`주문표 정렬이 ${val === 'asc' ? '상승(▲)' : '하강(▼)'}으로 즉시 설정되었습니다.`);
    if (typeof window.UI.order.renderCombinedOrderBook === 'function') window.UI.order.renderCombinedOrderBook();
    for (let i = 1; i <= MAX_SLOTS; i++) {
      if (lastBTResults[i] && lastBTResults[i].orders) {
        window.UI.order.renderOrderTableSlot(lastBTResults[i].orders, i);
      }
    }
  }
}

function getUserManualPrincipal(targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'kiwoom';
  const uid = (typeof myUserId !== 'undefined' && myUserId) || window.myUserId || localStorage.getItem('vtotal3_id') || '';
  const curr = getManualPrincipalCurrency(broker);

  // ⭐️ KRW 모드인 경우: 사용자가 입력한 KRW 원금을 최신 환율로 동적 환산하여 반환
  if (curr === 'KRW') {
    const krwVal = localStorage.getItem(`vtotal3_manual_principal_krw_${broker}_${uid}`);
    if (krwVal !== null && krwVal !== '') {
      const krwNum = Number(krwVal);
      if (!isNaN(krwNum) && krwNum > 0) {
        const fx = (window.currentFXRate && window.currentFXRate > 0) ? window.currentFXRate : (window.currencyService?.getCurrentFXRate() || 1450);
        return Math.round(krwNum / fx);
      }
    }
  }

  const val = localStorage.getItem(`vtotal3_manual_principal_${broker}_${uid}`);
  if (val !== null && val !== '') {
    const num = Number(val);
    if (!isNaN(num) && num > 0) return num;
  }
  // 하위 호환: 키움 모드에서 기존 단일 키 폴백 지원
  if (broker === 'kiwoom') {
    const legacyVal = localStorage.getItem(`vtotal3_manual_principal_${uid}`);
    if (legacyVal !== null && legacyVal !== '') {
      const num = Number(legacyVal);
      if (!isNaN(num) && num > 0) return num;
    }
  }
  return 0;
}

function getRealtimeOperatingPrincipal(targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'meritz';
  const maxSlots = window.MAX_SLOTS || 12;
  let sumRealPrincipal = 0;
  let hasValidData = false;

  for (let i = 1; i <= maxSlots; i++) {
    const isThisBroker = window.BrokerService
      ? window.BrokerService.isSlotForBroker(i, broker)
      : (i <= 5 ? broker === 'meritz' : (i === 6 ? broker === 'meritz2' : (i <= 11 ? broker === 'ls' : broker === 'kiwoom')));

    if (isThisBroker && (typeof isSlotActive === 'function' ? isSlotActive(i) : true)) {
      const b = (typeof getBestResult === 'function' && window.lastBTResults)
        ? getBestResult(window.lastBTResults[i], i)
        : (window.lastBTResults ? window.lastBTResults[i] : null);

      if (b) {
        const st = (window.UI?.stats?.getDisplayStatusData)
          ? window.UI.stats.getDisplayStatusData(b, i)
          : (b.summary || null);

        const p = st ? Number(st.realPrincipal !== undefined ? st.realPrincipal : (st.base || st.base_principal || 0))
                     : (b.summary ? Number(b.summary.realPrincipal !== undefined ? b.summary.realPrincipal : (b.summary.base || b.summary.base_principal || 0)) : 0);

        if (!isNaN(p) && p > 0) {
          sumRealPrincipal += p;
          hasValidData = true;
        }
      }
    }
  }

  if (hasValidData && sumRealPrincipal > 0) {
    return sumRealPrincipal;
  }

  // combSummary fallback (활성 브로커 기준)
  if (broker === (window.BrokerService?.activeBroker || 'kiwoom')) {
    try {
      if (typeof calculateCombinedSummary === 'function') {
        const comb = calculateCombinedSummary();
        if (comb && comb.realPrincipal && Number(comb.realPrincipal) > 0) {
          return Number(comb.realPrincipal);
        }
      }
    } catch (e) { }
    if (window.cachedCombinedStats && window.cachedCombinedStats.realPrincipal && Number(window.cachedCombinedStats.realPrincipal) > 0) {
      return Number(window.cachedCombinedStats.realPrincipal);
    }
  }

  return 0;
}

function getInitialAssetTotal(targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'meritz';
  const maxSlots = window.MAX_SLOTS || 12;
  let sumActiveInitial = 0;
  let sumAllInitial = 0;

  for (let i = 1; i <= maxSlots; i++) {
    const isThisBroker = window.BrokerService
      ? window.BrokerService.isSlotForBroker(i, broker)
      : (i <= 5 ? broker === 'meritz' : (i === 6 ? broker === 'meritz2' : (i <= 11 ? broker === 'ls' : broker === 'kiwoom')));

    if (isThisBroker) {
      const cfg = (typeof getSlotConfig === 'function')
        ? getSlotConfig(i)
        : (window.slotConfigs && window.slotConfigs[i]);
      const rawCfg = (window.slotConfigs && window.slotConfigs[i]) || cfg;
      const rawVal = rawCfg?.basics?.initialCash || rawCfg?.basics?.renewCash || 0;
      const initCash = Number(typeof unformatComma === 'function' ? unformatComma(rawVal) : String(rawVal).replace(/,/g, '')) || 0;

      if (initCash > 0) {
        sumAllInitial += initCash;
        if (typeof isSlotActive === 'function' ? isSlotActive(i) : true) {
          sumActiveInitial += initCash;
        }
      }
    }
  }

  if (sumActiveInitial > 0) return sumActiveInitial;
  if (sumAllInitial > 0) return sumAllInitial;
  return 0;
}

function getDefaultEstimatedPrincipal(targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'kiwoom';
  // 1순위: 실시간 운영현황의 원금값
  const rt = getRealtimeOperatingPrincipal(broker);
  if (rt > 0) return rt;
  // 2순위: 실시간 운영현황 원금값이 없을 때는 초기자산값
  const init = getInitialAssetTotal(broker);
  if (init > 0) return init;
  return 0;
}

function getManualPrincipalCurrency(targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'kiwoom';
  const uid = (typeof myUserId !== 'undefined' && myUserId) || window.myUserId || localStorage.getItem('vtotal3_id') || '';
  return localStorage.getItem(`vtotal3_manual_principal_curr_${broker}_${uid}`) || 'USD';
}

function setManualPrincipalCurrency(curr, targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'kiwoom';
  const uid = (typeof myUserId !== 'undefined' && myUserId) || window.myUserId || localStorage.getItem('vtotal3_id') || '';
  localStorage.setItem(`vtotal3_manual_principal_curr_${broker}_${uid}`, curr || 'USD');
}

function handleManualPrincipalCurrencyChange(newCurr) {
  const broker = (window.BrokerService?.activeBroker) || 'kiwoom';
  const input = document.getElementById('manualEstimatedPrincipal');
  const fx = (window.currentFXRate && window.currentFXRate > 0) ? window.currentFXRate : (window.currencyService?.getCurrentFXRate() || 1450);

  const prevCurr = getManualPrincipalCurrency(broker);
  setManualPrincipalCurrency(newCurr, broker);

  if (input && input.value) {
    const rawNum = Number(String(input.value).replace(/[^0-9.-]/g, '')) || 0;
    if (rawNum > 0) {
      if (newCurr === 'KRW' && prevCurr !== 'KRW') {
        // USD -> KRW 환산
        const krwVal = Math.round(rawNum * fx);
        input.value = Number(krwVal).toLocaleString();
        input.placeholder = "예: 30,000,000";
      } else if (newCurr === 'USD' && prevCurr !== 'USD') {
        // KRW -> USD 환산
        const usdVal = Math.round(rawNum / fx);
        input.value = Number(usdVal).toLocaleString();
        input.placeholder = "예: 20,000";
      }
    }
  } else if (input) {
    input.placeholder = (newCurr === 'KRW') ? "예: 30,000,000" : "예: 20,000";
  }

  syncManualPrincipalInput(broker);
  if (input && input.value) {
    updateManualEstimatedPrincipal(input.value, broker);
  }
}

function getManualEstimatedPrincipal(targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'kiwoom';
  // ⭐️ 사용자 입력시 사용자 입력값을 최우선으로 하며 유지
  const userVal = getUserManualPrincipal(broker);
  if (userVal > 0) return userVal;
  // ⭐️ 기본값: 실시간 운영현황 원금 -> 없을 때 초기자산
  return getDefaultEstimatedPrincipal(broker);
}

function syncManualPrincipalInput(targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'kiwoom';
  const input = document.getElementById('manualEstimatedPrincipal');
  const currSelect = document.getElementById('manualPrincipalCurrency');
  if (!input) return;

  const uid = (typeof myUserId !== 'undefined' && myUserId) || window.myUserId || localStorage.getItem('vtotal3_id') || '';
  const curr = getManualPrincipalCurrency(broker);
  if (currSelect) currSelect.value = curr;

  const userValUSD = getUserManualPrincipal(broker);
  const isUserManual = userValUSD > 0;
  const finalValUSD = isUserManual ? userValUSD : getDefaultEstimatedPrincipal(broker);
  const brokerName = broker === 'meritz' ? '메리츠1' : (broker === 'meritz2' ? '메리츠2' : (broker === 'ls' ? 'LS증권' : '키움증권'));
  const fx = (window.currentFXRate && window.currentFXRate > 0) ? window.currentFXRate : (window.currencyService?.getCurrentFXRate() || 1450);

  if (curr === 'KRW') {
    input.placeholder = "예: 30,000,000";
    const savedKrw = localStorage.getItem(`vtotal3_manual_principal_krw_${broker}_${uid}`);
    const hasSavedKrw = savedKrw !== null && savedKrw !== '' && !isNaN(Number(savedKrw)) && Number(savedKrw) > 0;
    const finalValKRW = hasSavedKrw ? Number(savedKrw) : (finalValUSD > 0 ? Math.round(finalValUSD * fx) : 0);
    input.value = finalValKRW > 0 ? Number(finalValKRW).toLocaleString() : '';
    if (isUserManual) {
      input.title = `[${brokerName}] 사용자 지정 원금: ₩${Number(finalValKRW).toLocaleString()} (최신 환율 USD 환산: $${Number(userValUSD).toLocaleString()}) (지우면 기본값으로 자동 전환)`;
    } else {
      const rtVal = getRealtimeOperatingPrincipal(broker);
      const srcName = rtVal > 0 ? '실시간 운영현황 원금' : '초기자산';
      input.title = `[${brokerName}] ${srcName} 기본값: ₩${Number(finalValKRW).toLocaleString()} (USD: $${Number(finalValUSD).toLocaleString()}) (직접 수정 가능)`;
    }
  } else {
    input.placeholder = "예: 20,000";
    input.value = finalValUSD > 0 ? Number(finalValUSD).toLocaleString() : '';
    if (isUserManual) {
      input.title = `[${brokerName}] 사용자 지정 원금: $${Number(userValUSD).toLocaleString()} (지우면 기본값으로 자동 전환)`;
    } else {
      const rtVal = getRealtimeOperatingPrincipal(broker);
      const srcName = rtVal > 0 ? '실시간 운영현황 원금' : '초기자산';
      input.title = `[${brokerName}] ${srcName} 기본값: $${Number(finalValUSD).toLocaleString()} (직접 수정 가능)`;
    }
  }
}

function updateManualEstimatedPrincipal(val, targetBroker) {
  const broker = targetBroker || (window.BrokerService?.activeBroker) || 'kiwoom';
  const cleanStr = String(val === undefined || val === null ? '' : val).trim();
  const rawNum = Number(cleanStr.replace(/[^0-9.-]/g, '')) || 0;
  const uid = (typeof myUserId !== 'undefined' && myUserId) || window.myUserId || localStorage.getItem('vtotal3_id') || '';
  const brokerName = broker === 'meritz' ? '메리츠1' : (broker === 'meritz2' ? '메리츠2' : (broker === 'ls' ? 'LS증권' : '키움증권'));
  const curr = getManualPrincipalCurrency(broker);
  const fx = (window.currentFXRate && window.currentFXRate > 0) ? window.currentFXRate : (window.currencyService?.getCurrentFXRate() || 1450);

  // ⭐️ KRW 통화 입력 시 현재 최신 환율로 USD 환산하여 저장
  const usdNum = (curr === 'KRW')
    ? (rawNum > 0 ? Math.round(rawNum / fx) : 0)
    : (rawNum > 0 ? rawNum : 0);

  const userVal = getUserManualPrincipal(broker);
  const defaultVal = getDefaultEstimatedPrincipal(broker);

  // 사용자가 아직 직접 입력한 적이 없고(기본값 모드), 현재 입력값이 기본값과 동일하면 저장하지 않고 기본값 유지
  if (userVal <= 0 && usdNum > 0 && Math.round(usdNum) === Math.round(defaultVal)) {
    syncManualPrincipalInput(broker);
    return;
  }

  if (cleanStr !== '' && (curr === 'KRW' ? rawNum > 0 : usdNum > 0)) {
    if (curr === 'KRW') {
      localStorage.setItem(`vtotal3_manual_principal_krw_${broker}_${uid}`, String(rawNum));
      localStorage.setItem(`vtotal3_manual_principal_${broker}_${uid}`, String(usdNum));
      if (typeof showToast === 'function') {
        showToast(`[${brokerName}] 원금이 ₩${rawNum.toLocaleString()} (최신 환율 USD 환산: $${usdNum.toLocaleString()})로 설정되었습니다.`);
      }
    } else {
      localStorage.setItem(`vtotal3_manual_principal_${broker}_${uid}`, String(usdNum));
      localStorage.removeItem(`vtotal3_manual_principal_krw_${broker}_${uid}`);
      if (typeof showToast === 'function') {
        showToast(`[${brokerName}] 원금이 $${usdNum.toLocaleString()}로 설정되었습니다.`);
      }
    }
  } else {
    localStorage.removeItem(`vtotal3_manual_principal_${broker}_${uid}`);
    localStorage.removeItem(`vtotal3_manual_principal_krw_${broker}_${uid}`);
    if (broker === 'kiwoom') localStorage.removeItem(`vtotal3_manual_principal_${uid}`);
    if (typeof showToast === 'function') showToast(`[${brokerName}] 원금이 기본값으로 초기화되었습니다.`);
  }

  syncManualPrincipalInput(broker);

  // 자산현황 및 계좌정보 즉시 리프레시 (환산된 USD 원금 기반으로 도넛차트, 총원금, 수익률 즉시 재계산)
  if (typeof renderKiwoomBalanceOnStatsTable === 'function') {
    renderKiwoomBalanceOnStatsTable();
  }
  if (typeof updateStatsPieChart === 'function') {
    updateStatsPieChart();
  }
  if (typeof window.updateStatsPieChart === 'function' && window.updateStatsPieChart !== updateStatsPieChart) {
    window.updateStatsPieChart();
  }
  if (typeof window.renderHomeAccountTable === 'function') {
    window.renderHomeAccountTable();
  }
}

function updateCombinedMode(val) {
  if (myUserId) {
    localStorage.setItem(`vtotal3_combined_mode_${myUserId}`, val);
    showToast(`통합주문서 모드가 ${val === 'combined' ? '통합주문' : '일반'}으로 설정되었습니다.`);
    updateSlotsVisibility();
    window.UI.order.refreshOrderViewUI();
  }
}

function updateFontSize(val) {
  if (myUserId) {
    localStorage.setItem(`vtotal3_font_size_${myUserId}`, val);
    document.documentElement.style.setProperty('--app-font-size', val);
    showToast(`기본 폰트 크기가 ${val}로 변경되었습니다.`);
    // 차트 데이터가 같아도 폰트 변경 시에는 반드시 새 설정으로 다시 그린다.
    window.currentChartSignature = "";
    window.currentBarChartSignature = "";
    window.barChartSignatures = {};
    if (window.UI?.stats?.refreshStatsTable) window.UI.stats.refreshStatsTable();
    if (typeof renderChartAll === 'function') renderChartAll();
    if (typeof renderPeriodBarChart === 'function') renderPeriodBarChart();
    if (typeof updateStatsPieChart === 'function') updateStatsPieChart();
  }
}

function getBestResult(currentRes, slotNum) {
  if (window.isManualBacktestMode || isViewingHistory) return currentRes;
  if (currentRes && currentRes.isSynced) return currentRes;
  const cachedStr = localStorage.getItem(`vtotal3_snap${slotNum}_` + myUserId);
  if (cachedStr) {
    try {
      const snap = JSON.parse(cachedStr);
      if (snap.isSynced && (!currentRes || snap.currentStrat === currentRes.currentStrat)) return snap;
    } catch (e) { }
  }
  return currentRes;
}

function calculateCombinedSummary() {
  const activeRes = [];
  const activeDataList = [];
  // ⚠️ 2026-07-31: "합산" 요약도 활성 브로커(키움 1~6 / LS 7~12)만 필터링한다(사용자 요청).
  for (let i = 1; i <= MAX_SLOTS; i++) {
    if (isSlotActive(i) && (!window.BrokerService || window.BrokerService.isSlotForBroker(i))) {
      const b = getBestResult(lastBTResults[i], i);
      if (b) {
        activeRes.push(b);
        const st = (window.UI && window.UI.stats && window.UI.stats.getDisplayStatusData)
          ? window.UI.stats.getDisplayStatusData(b, i) : b.summary;
        if (st) activeDataList.push(st);
      }
    }
  }

  const combSummary = calculateCombinedSummaryEngine(activeRes);
  if (!combSummary) return null;

  // ⭐️ 시트 실계좌 데이터가 존재하면 실원금/실자산/예수금/평가액/수익금을 시트 기준으로 정확히 합산
  if (activeDataList.length > 0) {
    let tAssets = 0, evalVal = 0, totalProfit = 0, cash = 0, qty = 0;
    let sumRealPrincipal = 0, sumBase = 0, evalProfit = 0;
    let avgPriceSum = 0;

    activeDataList.forEach(s => {
      tAssets += Number(s.totalAssets || 0);
      evalVal += Number(s.evalVal || 0);
      sumRealPrincipal += Number(s.realPrincipal || 0);
      sumBase += Number(s.base || 0);
      cash += Number(s.cash || 0);
      qty += Number(s.qty || 0);
      totalProfit += Number(s.totalProfit !== undefined ? s.totalProfit : ((s.totalAssets || 0) - (s.realPrincipal || 0)));
      evalProfit += Number(s.evalProfit || 0);
      avgPriceSum += (Number(s.avgPrice || 0) * Number(s.qty || 0));
    });

    combSummary.totalAssets = tAssets;
    combSummary.realPrincipal = sumRealPrincipal;
    combSummary.base = sumBase;
    combSummary.cash = cash;
    combSummary.evalVal = evalVal;
    combSummary.qty = qty;
    combSummary.totalProfit = totalProfit;
    combSummary.evalProfit = evalProfit;
    combSummary.avgPrice = qty > 0 ? avgPriceSum / qty : 0;
    combSummary.yield = sumRealPrincipal > 0 ? totalProfit / sumRealPrincipal : 0;
    combSummary.depletion = tAssets > 0 ? (evalVal / tAssets) : 0;
  }

  return combSummary;
}

function setupDragScrollX(elementId) {
  const el = document.getElementById(elementId);
  if (!el || el.dataset.dragScrollReady === "1") return;
  el.dataset.dragScrollReady = "1";
  let dragging = false;
  let startX = 0;
  let startLeft = 0;

  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || e.pointerType === 'pen') return;
    if (el.scrollWidth <= el.clientWidth + 5) return;
    dragging = true;
    startX = e.clientX;
    startLeft = el.scrollLeft;
    el.classList.add('grabbing');
    el.setPointerCapture?.(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    e.preventDefault();
    el.scrollLeft = startLeft - (e.clientX - startX);
  });
  const stop = (e) => {
    dragging = false;
    el.classList.remove('grabbing');
    try { el.releasePointerCapture?.(e.pointerId); } catch (_) { }
  };
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);
  el.addEventListener('pointerleave', stop);
}

// Window 객체에 함수 할당 (UI 모듈에서 접근 가능하게)
window.getBestResult = getBestResult;
window.calculateCombinedSummary = calculateCombinedSummary;
window.setupDragScrollX = setupDragScrollX;
window.updateStatsTitleByMode = updateStatsTitleByMode;
window.syncCurrencyUI = syncCurrencyUI;
window.updateDefaultCurrency = updateDefaultCurrency;
window.updateTheme = updateTheme;
window.updateSortOrder = updateSortOrder;
window.updateCombinedMode = updateCombinedMode;
window.updateFontSize = updateFontSize;
window.getManualEstimatedPrincipal = getManualEstimatedPrincipal;
window.updateManualEstimatedPrincipal = updateManualEstimatedPrincipal;
window.getUserManualPrincipal = getUserManualPrincipal;
window.getManualPrincipalCurrency = getManualPrincipalCurrency;
window.setManualPrincipalCurrency = setManualPrincipalCurrency;
window.handleManualPrincipalCurrencyChange = handleManualPrincipalCurrencyChange;
window.getRealtimeOperatingPrincipal = getRealtimeOperatingPrincipal;
window.getInitialAssetTotal = getInitialAssetTotal;
window.getDefaultEstimatedPrincipal = getDefaultEstimatedPrincipal;
window.syncManualPrincipalInput = syncManualPrincipalInput;
