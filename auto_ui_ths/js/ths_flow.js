/* AutoUI THS Client - THS limit order state machine, preflight rules & order status reconciliation.
 * Scope: A-share BUY / SELL LIMIT orders on mobile THS (同花顺) via AutoUI js_bridge.
 * Pure helpers are exported for Node unit tests.
 */
(function (root) {
  'use strict';

  var STORE_KEY = 'auto_ui_ths_tracked_v1';
  var DRYRUN_KEY = 'auto_ui_ths_dryrun_v1';
  var MILLI_PREFIXES = ['10', '11', '12', '13', '15', '16', '18', '50', '51', '52', '53', '56', '58', '59'];
  var TERMINAL_RAW = { '5': true, '6': true, '8': true, '9': true };

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function toInt(v, def) {
    var n = parseInt(v, 10);
    return isNaN(n) ? (def || 0) : n;
  }

  function toFloat(v, def) {
    if (v === null || v === undefined || v === '') return def;
    var n = Number(v);
    return isNaN(n) ? def : n;
  }

  function shortId() {
    return Math.random().toString(16).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function normalizeSymbol(symbol) {
    var raw = String(symbol || '').trim().toUpperCase();
    if (!raw) return { ok: false, status: 'NOT_SUPPORTED', error_code: 'INVALID_SYMBOL', retryable: false, message: '证券代码为空' };

    // SH.600000 / XSHG.600000 prefix form
    var mPrefix = raw.match(/^(SH|SS|XSHG|SZ|XSHE|BJ|XBSE)[.\-]?(\d{6})$/);
    var code6 = null, market = null;
    if (mPrefix) {
      code6 = mPrefix[2];
      market = (mPrefix[1] === 'SH' || mPrefix[1] === 'SS' || mPrefix[1] === 'XSHG') ? 'SH' : (mPrefix[1] === 'BJ' || mPrefix[1] === 'XBSE' ? 'BJ' : 'SZ');
    } else {
      var parts = raw.split('.');
      if (parts.length === 2) {
        var left = parts[0], right = parts[1];
        var suffixMkt = { SH: 'SH', SS: 'SH', XSHG: 'SH', SZ: 'SZ', XSHE: 'SZ', BJ: 'BJ', XBSE: 'BJ' };
        if (/^\d{6}$/.test(left) && suffixMkt[right]) {
          code6 = left; market = suffixMkt[right];
        } else if (/^\d{6}$/.test(right) && suffixMkt[left]) {
          code6 = right; market = suffixMkt[left];
        }
      } else if (/^\d{6}$/.test(raw)) {
        code6 = raw;
        if (/^(60|68|51|52|56|58|50|11)/.test(raw)) market = 'SH';
        else if (/^(00|30|20|15|12|13)/.test(raw)) market = 'SZ';
        else if (/^(43|83|87|88|92)/.test(raw)) market = 'BJ';
        else market = (raw[0] === '5' || raw[0] === '6') ? 'SH' : 'SZ';
      }
    }
    if (!code6) {
      return { ok: false, status: 'NOT_SUPPORTED', error_code: 'UNSUPPORTED_MARKET', retryable: false, message: '无法解析A股代码: ' + symbol };
    }
    if (market === 'BJ' || /^(43|83|87|88|92)/.test(code6)) {
      return { ok: false, status: 'NOT_SUPPORTED', error_code: 'UNSUPPORTED_MARKET', retryable: false, symbol: code6, message: '手机同花顺客户端暂不支持北交所标的 ' + code6 };
    }
    var clientSuffix = market === 'SH' ? 'XSHG' : 'XSHE';
    return {
      ok: true,
      code6: code6,
      apiSymbol: code6 + '.' + market,
      clientSymbol: code6 + '.' + clientSuffix
    };
  }

  function priceTick(code6) {
    var p2 = String(code6 || '').slice(0, 2);
    return MILLI_PREFIXES.indexOf(p2) >= 0 ? 0.001 : 0.01;
  }

  function roundPriceToTick(price, side, tick) {
    var scaled = Number(price) / tick;
    var q = side === 'BUY' ? Math.floor(scaled + 1e-7) : Math.ceil(scaled - 1e-7);
    var rounded = q * tick;
    return Number(rounded.toFixed(tick < 0.01 ? 4 : 3));
  }

  function formatPrice(price, tick) {
    return Number(price).toFixed(tick < 0.01 ? 3 : 2);
  }

  function isStarMarket(code6) {
    return String(code6 || '').indexOf('688') === 0 || String(code6 || '').indexOf('689') === 0;
  }

  /** five_buy_sale contentDescription = "ask5 ask4 ask3 ask2 ask1 bid1 bid2 bid3 bid4 bid5" (space separated). */
  function parseFiveLevels(desc) {
    if (!desc || typeof desc !== 'string') return null;
    var matches = desc.match(/\d+(?:\.\d+)?/g);
    if (!matches || matches.length < 6) return null;
    var nums = matches.map(Number).filter(function (n) { return n > 0; });
    if (nums.length < 6) return null;
    // Expect 10 values: first 5 descending ask5..ask1, last 5 bid1..bid5.
    var first5 = nums.slice(0, 5);
    var last5 = nums.slice(5, 10);
    var isAskDescending = first5.length === 5 && first5[0] >= first5[4];
    var askLevels, bidLevels;
    if (isAskDescending && last5.length === 5) {
      askLevels = first5.slice().reverse();
      bidLevels = last5.slice();
    } else {
      return null;
    }
    return { askLevels: askLevels, bidLevels: bidLevels };
  }

  function computeLimitPrice(order, fiveDesc, defaultPriceText) {
    var side = String(order.side || 'BUY').toUpperCase();
    var code6 = order.code6 || normalizeSymbol(order.symbol).code6 || '510300';
    var tick = priceTick(code6);
    var explicit = toFloat(order.limit_price, null) || toFloat(order.price, null);
    var rawPrice = null, source = '';

    if (explicit !== null && explicit > 0) {
      rawPrice = explicit;
      source = 'explicit_limit_price';
    } else {
      var levels = parseFiveLevels(fiveDesc);
      var levelRaw = order.price_level;
      var level = (levelRaw === undefined || levelRaw === null || levelRaw === '') ? -1 : parseInt(levelRaw, 10);
      if (levels) {
        if (level === -1) {
          rawPrice = side === 'BUY' ? levels.bidLevels[0] : levels.askLevels[0];
          source = side === 'BUY' ? 'bid_level_1' : 'ask_level_1';
        } else if (level === 0) {
          rawPrice = side === 'BUY' ? levels.askLevels[0] : levels.bidLevels[0];
          source = side === 'BUY' ? 'ask_level_1' : 'bid_level_1';
        } else if (level >= 1 && level <= 5) {
          var arr = side === 'BUY' ? levels.askLevels : levels.bidLevels;
          rawPrice = arr[Math.min(level, arr.length) - 1] || arr[0];
          source = (side === 'BUY' ? 'ask' : 'bid') + '_level_' + level;
        }
      }
      if (rawPrice === null || rawPrice <= 0) {
        rawPrice = toFloat(defaultPriceText, null);
        source = 'ths_default_price';
      }
    }
    if (rawPrice === null || rawPrice <= 0 || isNaN(rawPrice)) {
      throw new Error('无法确定 ' + code6 + ' 限价价格（盘口/默认价均不可用）');
    }

    var protRaw = side === 'BUY'
      ? (order.protection_limit_price || order.max_buy_price)
      : (order.protection_limit_price || order.min_sell_price);
    var prot = toFloat(protRaw, null);
    var protUsed = null;
    if (prot !== null && prot > 0) {
      if (side === 'BUY' && rawPrice > prot) { rawPrice = prot; source += '_capped_by_protection'; protUsed = prot; }
      else if (side === 'SELL' && rawPrice < prot) { rawPrice = prot; source += '_floored_by_protection'; protUsed = prot; }
      else protUsed = prot;
    }

    var finalPrice = roundPriceToTick(rawPrice, side, tick);
    if (finalPrice <= 0) throw new Error('计算后的限价无效: ' + finalPrice);
    return {
      price: finalPrice,
      priceStr: formatPrice(finalPrice, tick),
      priceSource: source,
      priceLevel: order.price_level != null ? toInt(order.price_level, -1) : -1,
      protectionLimitPrice: protUsed
    };
  }

  function parseSellable(text) {
    if (!text) return null;
    var m = String(text).match(/([\d][\d,]*)\s*股?/);
    if (!m) return null;
    var n = parseInt(m[1].replace(/,/g, ''), 10);
    return isNaN(n) ? null : n;
  }

  function classifyPrompt(text) {
    var t = String(text || '').trim();
    if (!t) return { kind: 'empty' };
    var entrustMatch = t.match(/(?:委托编号|合同编号|合同号|委托号)\s*[:：]?\s*([A-Za-z0-9\-]+)/);
    var entrustNo = entrustMatch ? entrustMatch[1] : null;
    if (/委托编号|合同编号|合同号|委托成功|提交成功|已成功|已提交委托|委托已提交/.test(t)) {
      return { kind: 'success', entrustNo: entrustNo };
    }
    if (/\[\d{3,}\]/.test(t) || /失败|被拒绝|拒绝|禁止|不足|无效|超出|不能|异常|错误|废单/.test(t)) {
      return { kind: 'error', message: t.slice(0, 300) };
    }
    return { kind: 'unknown', message: t.slice(0, 300) };
  }

  function mapThsStatus(statusText) {
    var s = String(statusText || '').replace(/\s/g, '');
    if (!s) return '2';
    if (s.indexOf('部成') >= 0) return '7';
    if (s.indexOf('已成') >= 0 || s === '成交' || s === '全部成交') return '8';
    if (s.indexOf('部撤') >= 0) return '5';
    if (s.indexOf('已撤') >= 0 || s === '撤' || s === '已撤销') return '6';
    if (s.indexOf('废') >= 0 || s.indexOf('拒') >= 0 || s.indexOf('错') >= 0) return '9';
    return '2'; // 已报/待报/正报/未知 -> active
  }

  function isActiveStatusText(statusText) {
    var r = mapThsStatus(statusText);
    return !TERMINAL_RAW[r];
  }

  /** Parse THS buy/sell page "委托" tab rows from ui_auto_dump nodes. */
  function parseWeituoRows(nodes, pkg) {
    var ridPrefix = (pkg || 'com.hexin.plat.android') + ':id/';
    var suffixes = ['result0', 'result1', 'result2', 'result3', 'first_tv', 'second_tv', 'result6', 'result7', 'chedan'];
    var buckets = {};
    suffixes.forEach(function (s) { buckets[s] = []; });

    (nodes || []).forEach(function (n) {
      if (!n || !n.resourceId) return;
      var b = n.boundsInScreen;
      if (!b || b.length < 4 || b[3] - b[1] <= 2) return;
      var r = n.resourceId;
      for (var i = 0; i < suffixes.length; i++) {
        if (r === ridPrefix + suffixes[i]) {
          buckets[suffixes[i]].push(n);
          break;
        }
      }
    });

    var anchors = buckets.result0.slice().sort(function (a, b) { return a.boundsInScreen[1] - b.boundsInScreen[1]; });
    var rows = [];
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var top = a.boundsInScreen[1] - 8;
      var nextTop = (i + 1 < anchors.length) ? anchors[i + 1].boundsInScreen[1] - 8 : a.boundsInScreen[1] + 132;
      // Skip rows below the bottom tab bar (~y=1385 on 720p portrait)
      if (top >= 1382) continue;

      var cells = {};
      for (var k = 1; k < suffixes.length; k++) {
        var list = buckets[suffixes[k]];
        for (var j = 0; j < list.length; j++) {
          var node = list[j];
          var bb = node.boundsInScreen;
          var cy = (bb[1] + bb[3]) / 2;
          if (cy >= top && cy < nextTop) { cells[suffixes[k]] = node; break; }
        }
      }
      if (!cells.result7 || !cells.first_tv) continue; // need at least status + qty columns

      var qty = toInt(cells.first_tv.text, -1);
      var filled = toInt(cells.second_tv && cells.second_tv.text, 0);
      var orderPrice = toFloat(cells.result2 && cells.result2.text, null);
      var avgPrice = toFloat(cells.result3 && cells.result3.text, null);
      var sideText = String(cells.result6 ? (cells.result6.text || '') : '').replace(/\s/g, '');
      if (sideText.indexOf('买') >= 0) sideText = '买入';
      else if (sideText.indexOf('卖') >= 0) sideText = '卖出';
      else continue;
      if (qty <= 0 || orderPrice === null) continue;

      rows.push({
        stockName: String(a.text || '').trim(),
        timeText: String(cells.result1 ? (cells.result1.text || '') : '').trim(),
        orderPrice: orderPrice,
        avgPrice: avgPrice,
        qty: qty,
        filledQty: filled,
        sideText: sideText,
        statusText: String(cells.result7.text || '').trim(),
        rawStatus: mapThsStatus(cells.result7.text),
        chedanBounds: cells.chedan ? cells.chedan.boundsInScreen : null,
        rowTop: a.boundsInScreen[1],
        rowBottom: nextTop
      });
    }
    return rows;
  }

  function timeOfDaySeconds(hms) {
    var m = String(hms || '').match(/(\d{1,2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }

  function findMatchingRows(rows, order, usedIdx) {
    var wantSide = order.side === 'BUY' ? '买入' : '卖出';
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      if (usedIdx && usedIdx[i]) continue;
      var r = rows[i];
      if (r.sideText !== wantSide) continue;
      if (r.qty !== order.qty) continue;
      if (Math.abs(r.orderPrice - order.price) > 0.0005) continue;
      if (order.stockName && r.stockName !== order.stockName) continue;

      var score = i; // lower index = higher in list = more recent
      var rowSec = timeOfDaySeconds(r.timeText);
      if (rowSec !== null && order.placedAtMs) {
        var d = new Date(order.placedAtMs);
        var ordSec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
        var diff = rowSec - ordSec;
        // Penalize rows placed long before our order
        score = diff >= -30 ? Math.abs(diff) * 0.2 : 10000 + Math.abs(diff);
      }
      out.push({ index: i, row: r, score: score });
    }
    out.sort(function (a, b) { return a.score - b.score; });
    return out;
  }

  function makeOrderError(order, status, errorCode, retryable, message, extra) {
    return Object.assign({
      ok: false,
      client_order_id: order && order.client_order_id != null ? order.client_order_id : null,
      status: status || 'FAILED',
      error_code: errorCode || null,
      retryable: retryable === undefined ? false : retryable,
      symbol: order && order.symbol ? normalizeSymbol(order.symbol).apiSymbol : null,
      quantity: 0,
      submitted_price: null,
      order_id: null,
      entrust_no: null,
      raw_status: null,
      filled_quantity: 0,
      avg_fill_price: null,
      message: String(message || '下单失败')
    }, extra || {});
  }

  // ---------------- Stateful flow factory ----------------

  function createFlow(opts) {
    var bridge = opts.bridge;
    var pkg = (opts.packageName || 'com.hexin.plat.android');
    var Sel = root.ThsSelectors ? root.ThsSelectors.makeSelectors(pkg) : require('./selectors.js').makeSelectors(pkg);
    var store = opts.store; // simple KV storage (getItem/setItem)
    var onOrdersChanged = opts.onOrdersChanged || function () {};

    var tracked = {};
    try {
      var raw = store ? store.getItem(STORE_KEY) : null;
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') tracked = parsed;
      }
    } catch (e) { tracked = {}; }

    function persistTracked() {
      try {
        var keys = Object.keys(tracked);
        if (keys.length > 300) {
          keys.sort(function (a, b) { return (tracked[b].placedAtMs || 0) - (tracked[a].placedAtMs || 0); });
          var next = {};
          keys.slice(0, 300).forEach(function (k) { next[k] = tracked[k]; });
          tracked = next;
        }
        if (store) store.setItem(STORE_KEY, JSON.stringify(tracked));
      } catch (e) {}
      try { onOrdersChanged(getTrackedList()); } catch (e) {}
    }

    function getTrackedList() {
      return Object.keys(tracked).map(function (k) { return tracked[k]; })
        .sort(function (a, b) { return (b.placedAtMs || 0) - (a.placedAtMs || 0); });
    }

    function trackKey(orderId, clientOrderId) {
      return clientOrderId ? 'C:' + clientOrderId : 'O:' + orderId;
    }

    function rememberOrder(entry) {
      var key = trackKey(entry.orderId, entry.clientOrderId);
      var prev = tracked[key] || {};
      tracked[key] = Object.assign({}, prev, entry, { updatedAt: Date.now() });
      persistTracked();
      return tracked[key];
    }

    function findTrackedByIds(orderId, clientOrderId) {
      if (clientOrderId && tracked['C:' + clientOrderId]) return tracked['C:' + clientOrderId];
      for (var k in tracked) {
        if (!Object.prototype.hasOwnProperty.call(tracked, k)) continue;
        var t = tracked[k];
        if (orderId && (String(t.orderId) === String(orderId) || String(t.entrustNo) === String(orderId))) return t;
      }
      return null;
    }

    function queryText(sel, label, timeoutMs) {
      return bridge.tryCall(Object.assign({}, sel, { action: 'query', timeoutMs: timeoutMs || 2500 }), label)
        .then(function (r) {
          return (r && r.ok && r.node && r.node.text != null) ? String(r.node.text) : null;
        });
    }

    function queryNode(sel, label, timeoutMs) {
      return bridge.tryCall(Object.assign({}, sel, { action: 'query', timeoutMs: timeoutMs || 2000 }), label)
        .then(function (r) { return (r && r.ok && r.node) ? r.node : null; });
    }

    function isOnOrderForm(side) {
      return bridge.tryCall(Object.assign({}, Sel.submitButton(side), { action: 'query', timeoutMs: 1200 }), '当前页探测', true)
        .then(function (r) { return !!(r && r.ok); });
    }

    function ensureOrderForm(side) {
      return isOnOrderForm(side).then(function (ok) {
        if (ok) {
          bridge.log('已在' + side + '下单页，跳过导航');
          return;
        }
        return bridge.launchApp(pkg)
          .catch(function (e) { bridge.log('launchApp 警告: ' + (e.message || e), 'warn'); })
          .then(function () { return bridge.wait(1200); })
          .then(function () {
            // Tap bottom 交易 tab (RelativeLayout desc=交易, fallback text=交易)
            return bridge.tryCall(Object.assign({}, Sel.bottomTradeTab, { action: 'tap', timeoutMs: 5000 }), '底部交易Tab')
              .then(function (r) {
                if (r && r.ok) return r;
                return bridge.tryCall(Object.assign({}, Sel.bottomTradeText, { action: 'tap', timeoutMs: 3000 }), '底部交易文字');
              });
          })
          .then(function () { return bridge.wait(1000); })
          .then(function () { return isOnOrderForm(side); })
          .then(function (already) {
            if (already) return;
            return bridge.tryCall(Object.assign({}, Sel.topTab(side), { action: 'click', timeoutMs: 2000 }), '顶部' + side + 'Tab')
              .then(function (topRes) {
                if (topRes && topRes.ok) {
                  return bridge.wait(800).then(function () { return isOnOrderForm(side); }).then(function (nowOk) {
                    if (nowOk) return true;
                    return tapMenuEntry(side);
                  });
                }
                return tapMenuEntry(side);
              });
          })
          .then(function () { return bridge.wait(800); })
          .then(function () {
            return bridge.apiCall(Object.assign({}, Sel.submitButton(side), { action: 'query', timeoutMs: 6000 }), '确认' + side + '下单页');
          });
      });
    }

    function tapMenuEntry(side) {
      return bridge.apiCall(Object.assign({}, Sel.menuEntry(side), { action: 'tap', timeoutMs: 6000 }), '点击' + side + '菜单')
        .catch(function () {
          return bridge.apiCall(Object.assign({}, Sel.topTab(side), { action: 'tap', timeoutMs: 4000 }), '手势点顶部' + side + 'Tab');
        });
    }

    function ensureWeituoTab() {
      return ensureOrderForm('BUY').then(function () {
        return bridge.apiCall(Object.assign({}, Sel.weituoTab, { action: 'click', timeoutMs: 4000 }), '底部委托Tab')
          .catch(function () { return bridge.apiCall(Object.assign({}, Sel.weituoTab, { action: 'tap', timeoutMs: 4000 }), '底部委托Tab手势'); });
      }).then(function () { return bridge.wait(1300); });
    }

    function pickStock(code) {
      return bridge.setTextAndVerify(Sel.code, code, '证券代码')
        .then(function () { return bridge.wait(600); })
        .then(function () { return bridge.tryCall(Object.assign({}, Sel.name, { action: 'tap', timeoutMs: 5000 }), '打开选股弹窗'); })
        .then(function (r) {
          if (!r || !r.ok) {
            return bridge.tryCall(Object.assign({}, Sel.name, { action: 'click', timeoutMs: 3000 }), '点击股票名称');
          }
          return r;
        })
        .then(function () { return bridge.wait(700); })
        .then(function () {
          return bridge.apiCall({
            class: 'TextView', text: '^' + escapeRegExp(code) + '$',
            package: pkg, action: 'tap', timeoutMs: 8000, allWindows: true
          }, '点选搜索结果 ' + code);
        })
        .then(function () { return bridge.wait(1200); })
        .then(function () { return queryText(Sel.name, '股票名称', 3000); })
        .then(function (nm) {
          if (!nm || nm === '股票名称' || nm === '股票代码/简拼') {
            throw new Error('选股后未解析出股票名称（当前: ' + (nm || '空') + '）');
          }
          bridge.log('✓ 同花顺已选中标的: ' + nm, 'ok');
          return nm;
        });
    }

    function readOrderBookText() {
      return queryNode(Sel.five, '五档盘口', 2000).then(function (n) {
        return n ? (n.contentDescription || n.text || '') : '';
      });
    }

    function dismissPromptIfAny() {
      return queryNode(Sel.promptContent, '残留提示弹窗', 800).then(function (p) {
        if (!p) return false;
        var wid = p.windowId;
        var txt = p.text || '';
        bridge.log('关闭提示弹窗: ' + String(txt).slice(0, 80), 'warn');
        var req = Object.assign({}, Sel.okBtn, { action: 'click', timeoutMs: 2000 });
        if (typeof wid === 'number' && wid > 0) req.windowId = wid;
        return bridge.apiCall(req, '关闭提示弹窗').catch(function () {
          return bridge.tryCall(Object.assign({}, Sel.okBtn, { text: '^确定$|^确认$', action: 'click', timeoutMs: 2000 }), '兜底关闭弹窗');
        }).then(function () { return bridge.wait(400); });
      });
    }

    function placeSingleLimitOrder(order, ctx) {
      var clientOrderId = order.client_order_id != null ? String(order.client_order_id) : null;
      var sym = normalizeSymbol(order.symbol);
      if (!sym.ok) {
        return Promise.resolve(makeOrderError(order, sym.status, sym.error_code, false, sym.message, { symbol: sym.code6 || order.symbol }));
      }
      var side = String(order.side || '').toUpperCase();
      if (side !== 'BUY' && side !== 'SELL') {
        return Promise.resolve(makeOrderError(order, 'FAILED', 'INVALID_SIDE', false, 'orders[' + ctx.index + '].side 必须为 BUY 或 SELL'));
      }
      var orderType = String(order.order_type || 'LIMIT').toUpperCase();
      if (orderType === 'MKT') orderType = 'MARKET';
      if (orderType !== 'LIMIT') {
        return Promise.resolve(makeOrderError(order, 'NOT_SUPPORTED', 'UNSUPPORTED_ORDER_TYPE', false, '手机同花顺客户端当前仅支持限价单(LIMIT)，不支持 ' + orderType, { order_type: orderType, symbol: sym.apiSymbol }));
      }
      var reqQty = toInt(order.quantity, 0);
      if (reqQty <= 0) {
        return Promise.resolve(makeOrderError(order, 'FAILED', 'INVALID_QUANTITY', false, '委托数量必须大于0: ' + order.quantity, { symbol: sym.apiSymbol }));
      }

      var sel = {
        code6: sym.code6, apiSymbol: sym.apiSymbol, clientSymbol: sym.clientSymbol,
        side: side, sideLabel: side === 'BUY' ? '买入' : '卖出', requestedQty: reqQty
      };

      return dismissPromptIfAny()
        .then(function () { return ensureOrderForm(side); })
        .then(function () { return pickStock(sym.code6); })
        .then(function (stockName) {
          sel.stockName = stockName;
          return queryText(Sel.could, '可买/可卖数量', 2000);
        })
        .then(function (couldText) {
          sel.sellableRaw = parseSellable(couldText);
          return queryText(Sel.price, '默认价格', 2000);
        })
        .then(function (defaultPrice) {
          var hasExplicit = toFloat(order.limit_price, null) > 0 || toFloat(order.price, null) > 0;
          if (hasExplicit) {
            return computeLimitPrice(Object.assign({}, order, { code6: sym.code6, side: side }), null, defaultPrice);
          }
          // Use live 五档盘口 only when no explicit price was given.
          return readOrderBookText().then(function (fiveDesc) {
            return computeLimitPrice(Object.assign({}, order, { code6: sym.code6, side: side }), fiveDesc, defaultPrice);
          });
        })
        .then(function (priceInfo) {
          sel.priceInfo = priceInfo;
          var qty = reqQty;
          var clipMeta = {
            requested_quantity: reqQty,
            submitted_quantity: qty,
            quantity_clipped: false,
            clip_sell_to_available: side === 'SELL',
            sellable_quantity: sel.sellableRaw,
            position_quantity: null
          };
          if (side === 'SELL' && sel.sellableRaw !== null && sel.sellableRaw >= 0) {
            if (sel.sellableRaw <= 0) {
              throw Object.assign(new Error('可卖数量为0（持仓不足或当日T+1不可卖），未提交订单'), {
                preflightResult: makeOrderError(order, 'FAILED', 'INSUFFICIENT_SELLABLE', true,
                  'SELL ' + sym.code6 + ' 可卖数量为0（请求' + reqQty + '股），未提交', Object.assign({ symbol: sym.apiSymbol, side: side, clip_sell_to_available: true }, clipMeta))
              });
            }
            if (qty > sel.sellableRaw) {
              qty = sel.sellableRaw;
              clipMeta.quantity_clipped = true;
              bridge.log('SELL ' + sym.code6 + ' 数量按可卖裁剪: ' + reqQty + ' -> ' + qty, 'warn');
            }
          }
          clipMeta.submitted_quantity = qty;
          sel.qty = qty;
          sel.clipMeta = clipMeta;

          if (isStarMarket(sym.code6)) {
            if (side === 'BUY' && qty < 200) {
              throw Object.assign(new Error('科创板最低买入200股'), {
                preflightResult: makeOrderError(order, 'REJECTED', 'INVALID_LOT_SIZE', false, '科创板最低买入申报200股，计划' + qty + '股，未提交', { symbol: sym.apiSymbol, side: side })
              });
            }
            if (side === 'SELL' && qty < 200 && qty !== sel.sellableRaw) {
              throw Object.assign(new Error('科创板零股卖出须为全部可卖'), {
                preflightResult: makeOrderError(order, 'REJECTED', 'INVALID_LOT_SIZE', false, '科创板卖出数量<200时须等于全部可卖数量', { symbol: sym.apiSymbol, side: side })
              });
            }
          }

          // Enter price first, then quantity (stock selection must already be done).
          return bridge.setTextAndVerify(Sel.price, priceInfo.priceStr, '价格');
        })
        .then(function () { return bridge.setTextAndVerify(Sel.qty, String(sel.qty), '数量'); })
        .then(function () { return verifyForm(sel); })
        .then(function () {
          if (ctx.isDryRun) {
            return queryNode(Sel.submitButton(side), '提交按钮探测', 3000).then(function (btnNode) {
              bridge.log('=== 演练完成：未提交委托（代码/价格/数量已填好） ===', 'warn');
              return {
                ok: true,
                dry_run: true,
                client_order_id: clientOrderId,
                status: 'DRY_RUN',
                symbol: sym.apiSymbol,
                client_symbol: sym.clientSymbol,
                side: side,
                order_type: 'LIMIT',
                quantity: sel.qty,
                requested_quantity: sel.clipMeta.requested_quantity,
                submitted_quantity: sel.qty,
                quantity_clipped: sel.clipMeta.quantity_clipped,
                sellable_quantity: sel.sellableRaw,
                calculated_price: sel.priceInfo.price,
                submitted_price: sel.priceInfo.price,
                price_source: sel.priceInfo.priceSource,
                order_id: null,
                message: '演练模式：已填单复核（' + sel.stockName + ' ' + side + ' ' + sel.qty + '@' + sel.priceInfo.priceStr + '），未点击提交',
                submit_button_found: !!btnNode
              };
            });
          }
          return submitRealOrder(order, sel, clientOrderId);
        })
        .catch(function (err) {
          if (err && err.preflightResult) return err.preflightResult;
          var errCode = (err && err.dialogMismatchCancelled) ? 'DIALOG_MISMATCH' : ((err && err.code) || 'EXEC_ERROR');
          return makeOrderError(order, 'FAILED', errCode, true,
            (sideLabelSafe(side) + ' ' + sym.apiSymbol + ' 下单流程失败: ' + (err && err.message || err)),
            { symbol: sym.apiSymbol, side: side, requested_quantity: reqQty, submitted_quantity: 0, order_type: 'LIMIT' });
        });
    }

    function sideLabelSafe(s) { return s === 'BUY' ? 'BUY' : s === 'SELL' ? 'SELL' : String(s || ''); }

    function verifyForm(sel) {
      var expectedQty = String(sel.qty);
      var expectedCode = sel.code6;
      var expectedPrice = sel.priceInfo.price;
      return queryText(Sel.code, '复核代码', 3000).then(function (c) {
        return queryText(Sel.qty, '复核数量', 3000).then(function (q) {
          return queryText(Sel.price, '复核价格', 3000).then(function (p) {
            var priceOk = p !== null && Math.abs(Number(p) - expectedPrice) < 0.0005;
            if (String(c) === expectedCode && String(q) === expectedQty && priceOk) {
              bridge.log('✓ 提交前复核通过: ' + sel.stockName + ' ' + sel.sideLabel + ' ' + c + ' ' + q + '股 @' + p, 'ok');
              return true;
            }
            throw new Error('提交前复核不一致：代码=' + c + '(期望' + expectedCode + ') 数量=' + q + '(期望' + expectedQty + ') 价格=' + p + '(期望' + expectedPrice + ')');
          });
        });
      });
    }

    function clickDialogButton(sel, windowId, label) {
      var req = Object.assign({}, sel, { action: 'click', timeoutMs: 3000 });
      if (typeof windowId === 'number' && windowId > 0) req.windowId = windowId;
      return bridge.apiCall(req, label);
    }

    function submitRealOrder(order, sel, clientOrderId) {
      // Click 买 入 / 卖 出 (no retry on click)
      return bridge.apiCall(Object.assign({}, Sel.submitButton(sel.side), { action: 'click', timeoutMs: 6000 }), '点击' + sel.sideLabel + '提交')
        .then(function () { return waitForConfirmOrPrompt(0); })
        .then(function (state) {
          if (state.prompt) return handleImmediateErrorPrompt(state.prompt, order, sel);
          if (!state.dialog) {
            // Never retry submit blindly! Treat as possibly submitted and track for reconciliation.
            var uncertainEntry = rememberSubmitted(sel, clientOrderId, null, null);
            bridge.log('未捕获确认弹窗，委托结果不确定，纳入本地跟踪并停止重试', 'warn');
            return buildSubmitResponse(uncertainEntry, true, '提交后未捕获确认弹窗（结果不确定，按已提交跟踪，请人工核对）');
          }
          return verifyAndConfirmDialog(state.dialog, sel)
            .catch(function (err) {
              if (err && err.dialogMismatchCancelled) throw err;
              // Failure while clicking 确认买入/确认卖出: outcome unknown -> never report retryable failure.
              bridge.log('确认按钮阶段出现异常，按结果不确定处理（不重复提交）: ' + (err && err.message || err), 'err');
              return { confirmUncertain: String(err && err.message || err) };
            })
            .then(function (confirmResult) {
              if (confirmResult && confirmResult.confirmUncertain) {
                var uEntry = rememberSubmitted(sel, clientOrderId, null, confirmResult.confirmUncertain);
                return buildSubmitResponse(uEntry, true, '确认按钮执行异常（结果不确定，按已提交跟踪，请人工核对）: ' + confirmResult.confirmUncertain);
              }
              return pollResultPrompt(0, 16).then(function (promptNode) {
              if (!promptNode) {
                var entry0 = rememberSubmitted(sel, clientOrderId, null, null);
                bridge.log('确认后未出现结果弹窗，纳入本地跟踪，后台将同步委托状态', 'warn');
                return buildSubmitResponse(entry0, true, '已确认委托（未收到结果弹窗，后台持续跟踪状态）');
              }
              var pText = promptNode.text || '';
              var pWid = promptNode.windowId;
              var kind = classifyPrompt(pText);
              return clickDialogButton(Sel.okBtn, pWid, '关闭委托结果弹窗')
                .catch(function () { return bridge.tryCall({ text: '^确定$', resourceId: Sel.RID + 'ok_btn', action: 'click', timeoutMs: 2000, package: pkg }, '兜底关闭结果弹窗'); })
                .then(function () {
                  bridge.log('券商结果回报[' + kind.kind + ']: ' + pText, kind.kind === 'success' ? 'ok' : 'err');
                  if (kind.kind === 'success') {
                    var entry = rememberSubmitted(sel, clientOrderId, kind.entrustNo, pText);
                    return buildSubmitResponse(entry, true, (sel.sideLabel + ' ' + sel.code6 + ', 数量: ' + sel.qty + ', 价格: ' + sel.priceInfo.priceStr + (kind.entrustNo ? ', 合同编号: ' + kind.entrustNo : '')));
                  }
                  if (kind.kind === 'error') {
                    return makeOrderError(order, 'FAILED', 'BROKER_REJECTED', true, sel.sideLabel + ' ' + sel.code6 + ' 券商拒绝/失败: ' + kind.message, {
                      symbol: sel.apiSymbol, client_symbol: sel.clientSymbol, side: sel.side,
                      quantity: sel.qty, submitted_price: sel.priceInfo.price, raw_status: '9', order_type: 'LIMIT',
                      requested_quantity: sel.clipMeta.requested_quantity, submitted_quantity: 0,
                      quantity_clipped: false, sellable_quantity: sel.sellableRaw, clip_sell_to_available: sel.side === 'SELL'
                    });
                  }
                  // Unknown prompt content after confirm click: treat as submitted to avoid duplicate orders, let poller reconcile.
                  var entryU = rememberSubmitted(sel, clientOrderId, kind.entrustNo || null, pText);
                  return buildSubmitResponse(entryU, true, '券商返回提示（已按提交中跟踪，请留意回报）: ' + pText);
                });
              });
            });
        });
    }

    function waitForConfirmOrPrompt(attempt) {
      return queryNode(Sel.dialog.confirmOk, '确认弹窗按钮', 1000).then(function (okNode) {
        return queryText(Sel.dialog.codeValue, '确认弹窗代码', 800).then(function (dc) {
          return queryNode(Sel.promptContent, '即时提示弹窗', 400).then(function (pNode) {
            if (okNode && (okNode.text || '').replace(/\s/g, '').match(/确认(买入|卖出)/)) {
              return queryNode(Sel.dialog.confirmCancel, '确认弹窗取消按钮', 600).then(function (cancelNode) {
                var wid = (cancelNode && cancelNode.windowId) || okNode.windowId;
                return { dialog: { okNode: okNode, windowId: wid } };
              });
            }
            if (pNode) return { prompt: pNode };
            if (attempt < 8) return bridge.wait(350).then(function () { return waitForConfirmOrPrompt(attempt + 1); });
            return {};
          });
        });
      });
    }

    function handleImmediateErrorPrompt(promptNode, order, sel) {
      var t = promptNode.text || '';
      var wid = promptNode.windowId;
      return clickDialogButton(Sel.okBtn, wid, '关闭错误弹窗')
        .catch(function () {})
        .then(function () {
          var kind = classifyPrompt(t);
          if (kind.kind === 'success') {
            var entry = rememberSubmitted(sel, order && order.client_order_id != null ? String(order.client_order_id) : null, kind.entrustNo, t);
            return buildSubmitResponse(entry, true, '券商即时回报成功: ' + t);
          }
          return makeOrderError(order || {}, 'FAILED', 'BROKER_REJECTED', true, '券商提示: ' + t, {
            symbol: sel ? sel.apiSymbol : (order && order.symbol),
            side: sel ? sel.side : (order && order.side),
            order_type: 'LIMIT',
            raw_status: '9',
            message: '券商拒绝: ' + t
          });
        });
    }

    function verifyAndConfirmDialog(dialogState, sel) {
      var wid = dialogState.windowId;
      return queryText(Sel.dialog.codeValue, '弹窗代码', 2000).then(function (codeTxt) {
        return queryText(Sel.dialog.qtyValue, '弹窗数量', 2000).then(function (qtyTxt) {
          return queryText(Sel.dialog.priceValue, '弹窗价格', 2000).then(function (priceTxt) {
            var qtyDigits = String(qtyTxt || '').replace(/\D/g, '');
            var priceOk = priceTxt !== null && Math.abs(Number(priceTxt) - sel.priceInfo.price) < 0.0005;
            if (String(codeTxt) !== sel.code6 || Number(qtyDigits) !== sel.qty || !priceOk) {
              bridge.log('确认弹窗参数不符（代码' + codeTxt + ' 数量' + qtyTxt + ' 价格' + priceTxt + '），自动点取消！', 'err');
              return clickDialogButton(Sel.dialog.confirmCancel, wid, '取消错误委托').then(function () {
                var e = new Error('确认弹窗参数与预期不一致，已自动取消未提交');
                e.dialogMismatchCancelled = true;
                throw e;
              });
            }
            bridge.log('确认弹窗核对无误，点击「确认' + sel.sideLabel + '」', 'warn');
            return clickDialogButton(Sel.dialog.confirmOk, wid, '确认提交' + sel.sideLabel);
          });
        });
      });
    }

    function pollResultPrompt(attempt, maxAttempts) {
      return queryNode(Sel.promptContent, '委托结果弹窗', 600).then(function (n) {
        if (n) return n;
        if (attempt >= maxAttempts) return null;
        return bridge.wait(400).then(function () { return pollResultPrompt(attempt + 1, maxAttempts); });
      });
    }

    function rememberSubmitted(sel, clientOrderId, entrustNo, rawPrompt) {
      var fallbackOrderId = 'THS-' + (clientOrderId ? clientOrderId.slice(0, 12) : shortId()) + '-' + shortId().slice(0, 4);
      var orderId = entrustNo || fallbackOrderId;
      var entry = rememberOrder({
        key: trackKey(orderId, clientOrderId),
        orderId: orderId,
        entrustNo: entrustNo || orderId,
        clientOrderId: clientOrderId,
        code: sel.code6,
        symbol: sel.apiSymbol,
        clientSymbol: sel.clientSymbol,
        stockName: sel.stockName,
        side: sel.side,
        qty: sel.qty,
        requestedQty: sel.clipMeta.requested_quantity,
        quantityClipped: sel.clipMeta.quantity_clipped,
        sellableQuantity: sel.sellableRaw,
        price: sel.priceInfo.price,
        placedAtMs: Date.now(),
        lastRawStatus: '0',
        reportedFilled: 0,
        avgFillPrice: null,
        lastPrompt: rawPrompt || null
      });
      return entry;
    }

    function buildSubmitResponse(entry, ok, message) {
      return {
        ok: ok,
        client_order_id: entry.clientOrderId,
        status: 'SUCCESS',
        symbol: entry.symbol,
        client_symbol: entry.clientSymbol,
        side: entry.side,
        order_type: 'LIMIT',
        quantity: entry.qty,
        requested_quantity: entry.requestedQty,
        submitted_quantity: entry.qty,
        quantity_clipped: !!entry.quantityClipped,
        clip_sell_to_available: entry.side === 'SELL',
        sellable_quantity: entry.sellableQuantity != null ? entry.sellableQuantity : null,
        calculated_price: entry.price,
        submitted_price: entry.price,
        order_id: entry.orderId,
        entrust_no: entry.entrustNo || entry.orderId,
        raw_status: entry.lastRawStatus || '0',
        filled_quantity: entry.reportedFilled || 0,
        avg_fill_price: entry.avgFillPrice || null,
        message: message
      };
    }

    function placeOrderBatch(payload, ctx) {
      ctx = ctx || {};
      var orders = (payload && payload.orders) || [];
      if (!Array.isArray(orders)) throw new Error('place_orders payload.orders 必须为数组');
      if (orders.length === 0) return Promise.resolve({ orders: [] });

      var startAt = Date.now();
      var results = [];

      var runNext = function (idx) {
        if (idx >= orders.length) return Promise.resolve();
        var remaining = orders.length - idx;
        // Reserve ~12s per remaining order inside the executor's 60s command timeout (accounting for queue wait).
        var originAt = (ctx && ctx.receivedAtMs) || startAt;
        var elapsed = Date.now() - originAt;
        if (idx > 0 && elapsed + 12000 > 52000) {
          for (var j = idx; j < orders.length; j++) {
            results.push(makeOrderError(orders[j], 'FAILED', 'BATCH_TIME_BUDGET', true,
              '批次已达52秒预算以避免60秒超时，本笔未提交，可安全重试', { order_type: 'LIMIT' }));
          }
          bridge.log('批次时间预算保护触发：剩余 ' + remaining + ' 笔未提交，已返回可重试结果', 'warn');
          return Promise.resolve();
        }
        return placeSingleLimitOrder(orders[idx], { index: idx, isDryRun: ctx.isDryRun })
          .then(function (res) {
            results.push(res);
            return runNext(idx + 1);
          });
      };
      return runNext(0).then(function () { return { orders: results }; });
    }

    function cancelSingle(item, index) {
      var orderId = item && typeof item === 'object' ? (item.order_id || item.entrust_no) : item;
      var clientOrderId = item && typeof item === 'object' ? item.client_order_id : null;
      var trackedEntry = findTrackedByIds(orderId, clientOrderId);
      var base = {
        client_order_id: clientOrderId || (trackedEntry && trackedEntry.clientOrderId) || null,
        order_id: orderId || (trackedEntry && trackedEntry.orderId) || null
      };
      if (!trackedEntry) {
        return Promise.resolve(Object.assign(base, { ok: false, status: 'FAILED', message: '本地未找到该委托记录（可能为手动委托或非本客户端下单），请人工处理' }));
      }

      return dismissPromptIfAny()
        .then(function () { return ensureWeituoTab(); })
        .then(function () { return bridge.dump({ maxNodes: 800, maxDepth: 40, package: pkg }); })
        .then(function (d) {
          var rows = parseWeituoRows(d.nodes || [], pkg);
          var matches = findMatchingRows(rows, trackedEntry).filter(function (m) {
            return isActiveStatusText(m.row.statusText);
          });
          if (!matches.length) {
            // Refresh from snapshot without touching rows -> report current status
            var foundAny = rows.filter(function (r) {
              return r.sideText === (trackedEntry.side === 'BUY' ? '买入' : '卖出') &&
                     Math.abs(r.orderPrice - trackedEntry.price) < 0.0005 && r.qty === trackedEntry.qty;
            })[0];
            return Object.assign(base, {
              ok: false, status: 'FAILED',
              message: foundAny
                ? ('该委托当前状态为「' + foundAny.statusText + '」，不可撤单')
                : '在当日委托列表中未找到对应可撤记录（可能已成交或不在可见页）'
            });
          }
          var target = matches[0].row;
          bridge.log('定位待撤委托行: ' + target.stockName + ' ' + target.orderPrice + ' x' + target.qty + ' [' + target.statusText + ']', 'warn');
          var b = target.chedanBounds;
          if (!b || b.length < 4) {
            return Object.assign(base, { ok: false, status: 'FAILED', message: '该行无可用的撤单按钮坐标（可能已成交/已撤）' });
          }
          var cx = Math.round((b[0] + b[2]) / 2), cy = Math.round((b[1] + b[3]) / 2);
          var selCancel = {
            resourceId: Sel.RID + 'chedan', package: pkg,
            bounds: b, tolerance: 8, x: cx, y: cy, action: 'tap', timeoutMs: 3000
          };
          return bridge.tryCall(selCancel, '点击该委托的撤单按钮').then(function (tapRes) {
            if (!tapRes || !tapRes.ok) {
              // Fallback by exact screen coordinates anchored on this row's first cell
              return bridge.tryCall({ resourceId: Sel.RID + 'result0', bounds: [0, target.rowTop, 720, Math.floor(target.rowBottom)], x: cx, y: cy, package: pkg, action: 'tap', timeoutMs: 2000 }, '坐标点撤单');
            }
            return tapRes;
          }).then(function () {
            return bridge.wait(600);
          }).then(function () {
            // Confirm cancel dialog if present (确定 / 确认 / 确认撤单)
            return queryNode(Sel.okBtn, '撤单确认按钮', 1500).then(function (okNode) {
              var wid = okNode && okNode.windowId;
              if (!okNode || (okNode.text && /确定|确认/.test(okNode.text) === false)) {
                return bridge.tryCall({ text: '^确认$|^确认撤单$', clickable: true, package: pkg, action: 'click', timeoutMs: 1500 }, '文本确认撤单').catch(function () {});
              }
              return clickDialogButton(Sel.okBtn, wid, '确认撤单');
            });
          }).then(function () {
            return bridge.wait(600).catch(function () {});
          }).then(function () {
            var t = tracked[trackKey(trackedEntry.orderId, trackedEntry.clientOrderId)];
            if (t) {
              t.lastRawStatus = '3';
              t.cancelRequestedAt = Date.now();
            }
            persistTracked();
            return Object.assign(base, { ok: true, status: 'CANCEL_REQUESTED', message: '撤单指令已提交' });
          });
        })
        .catch(function (err) {
          return Object.assign(base, { ok: false, status: 'FAILED', message: '撤单执行异常: ' + (err && err.message || err) });
        });
    }

    function cancelOrderBatch(payload) {
      var items = (payload && (payload.orders || payload.order_ids)) || [];
      if (!Array.isArray(items)) throw new Error('cancel_orders orders 必须为数组');
      var startAt = Date.now();
      var results = [];

      var next = function (i) {
        if (i >= items.length) return Promise.resolve();
        // Server cancel timeout is 15s: do not start new cancels past 9s elapsed.
        if (i > 0 && Date.now() - startAt > 9000) {
          for (var j = i; j < items.length; j++) {
            var it = items[j];
            results.push({
              client_order_id: it && typeof it === 'object' ? it.client_order_id : null,
              order_id: it && typeof it === 'object' ? it.order_id : it,
              ok: false, status: 'FAILED', message: '撤单批次时间预算不足（15秒限制），请重试'
            });
          }
          return Promise.resolve();
        }
        return cancelSingle(items[i], i).then(function (r) { results.push(r); return next(i + 1); });
      };
      return next(0).then(function () { return { orders: results }; });
    }

    /** Query 委托 list and emit order_event / trade_event deltas for locally tracked orders. */
    function reconcileOrdersFromWeituo(optsInternal) {
      var internal = optsInternal || {};
      return ensureWeituoTab()
        .then(function () { return bridge.dump({ maxNodes: 800, maxDepth: 40, package: pkg }); })
        .then(function (d) {
          var rows = parseWeituoRows(d.nodes || [], pkg);
          return { rows: rows, report: applyWeituoRowsToTracked(rows, internal.sendEvents !== false) };
        });
    }

    function applyWeituoRowsToTracked(rows, sendEvents) {
      var changedOrders = [];
      var changedTrades = [];
      var used = {};
      var summary = { matched: 0, events: 0, trades: 0 };

      Object.keys(tracked).forEach(function (k) {
        var t = tracked[k];
        if (!t || !t.placedAtMs) return;
        // Only reconcile today's orders (within 24h)
        if (Date.now() - t.placedAtMs > 26 * 3600 * 1000) return;
        if (t.lastRawStatus === '8' || t.lastRawStatus === '6' || t.lastRawStatus === '5' || t.lastRawStatus === '9') {
          // Terminal locally AND already reported terminal status -> skip (unless unreported fills remain)
          if (t.reportedFilled >= (t.qty || 0) || t.reportedTerminal) return;
        }
        var candidates = findMatchingRows(rows, t, used);
        // Prefer still-visible active candidate when tracked order is not terminal yet
        var activeCand = null;
        for (var i = 0; i < candidates.length; i++) {
          if (isActiveStatusText(candidates[i].row.statusText) || candidates[i].row.rawStatus !== '2') {
            activeCand = candidates[i]; break;
          }
        }
        var chosen = activeCand || candidates[0];
        if (!chosen) return;
        used[chosen.index] = true;
        var r = chosen.row;
        summary.matched++;

        if (r.rawStatus !== t.lastRawStatus) {
          changedOrders.push({
            client_order_id: t.clientOrderId,
            order_id: t.orderId,
            entrust_no: t.entrustNo || t.orderId,
            symbol: t.symbol,
            client_symbol: t.clientSymbol,
            side: t.side,
            quantity: t.qty,
            price: t.price,
            status: r.rawStatus,
            avg_fill_price: r.avgPrice || t.avgFillPrice || null,
            submitted_at: new Date(t.placedAtMs).toISOString(),
            event_time: new Date().toISOString()
          });
          t.lastRawStatus = r.rawStatus;
        }

        var cumFilled = r.filledQty || 0;
        if (cumFilled > (t.reportedFilled || 0) && (r.avgPrice || t.price) > 0) {
          var deltaQty = cumFilled - (t.reportedFilled || 0);
          var avgPrice = (r.avgPrice && r.avgPrice > 0) ? r.avgPrice : t.price;
          changedTrades.push({
            client_order_id: t.clientOrderId,
            order_id: t.orderId,
            entrust_no: t.entrustNo || t.orderId,
            symbol: t.symbol,
            client_symbol: t.clientSymbol,
            side: t.side,
            status: cumFilled >= t.qty ? '8' : '7',
            quantity: deltaQty,
            filled_quantity: cumFilled,
            business_amount: deltaQty,
            price: avgPrice,
            business_price: avgPrice,
            avg_fill_price: avgPrice,
            fill_key: 'THS:' + t.orderId + ':' + cumFilled,
            business_time: new Date().toISOString(),
            traded_at: new Date().toISOString()
          });
          t.reportedFilled = cumFilled;
          t.avgFillPrice = avgPrice;
          summary.trades++;
        }

        t.statusText = r.statusText;
        if (TERMINAL_RAW[r.rawStatus] && t.reportedFilled >= cumFilled && r.rawStatus !== '7') {
          // Mark terminal reported only after order_event for this status was emitted in this cycle
          if (changedOrders.some(function (o) { return o.client_order_id === t.clientOrderId && o.status === r.rawStatus; })) {
            t.reportedTerminal = true;
          }
        }
        t.updatedAt = Date.now();
      });

      if (changedOrders.length || changedTrades.length || summary.matched > 0) persistTracked();
      summary.events = changedOrders.length;
      if (sendEvents && typeof opts.sendWsEvent === 'function') {
        // Send fills first so order status merge sees recorded fill quantities.
        if (changedTrades.length) {
          opts.sendWsEvent({ type: 'trade_event', source: 'ths_weituo_poll', trades: changedTrades, ts: new Date().toISOString() });
        }
        if (changedOrders.length) {
          opts.sendWsEvent({ type: 'order_event', source: 'ths_weituo_poll', orders: changedOrders, ts: new Date().toISOString() });
        }
      }
      if (summary.events || summary.trades) {
        bridge.log('委托状态同步：匹配' + summary.matched + '笔，状态更新' + summary.events + '，新成交回报' + summary.trades, 'ok');
      }
      return summary;
    }

    function getTodayOrdersPayload() {
      return ensureWeituoTab()
        .then(function () { return bridge.dump({ maxNodes: 800, maxDepth: 40, package: pkg }); })
        .then(function (d) {
          var rows = parseWeituoRows(d.nodes || [], pkg);
          // Also merge matched tracked IDs into result
          var orders = rows.map(function (r) {
            var side = r.sideText === '卖出' ? 'SELL' : 'BUY';
            var matched = null;
            Object.keys(tracked).some(function (k) {
              var t = tracked[k];
              if (t.side === side && t.qty === r.qty && Math.abs(t.price - r.orderPrice) < 0.0005 &&
                  (!t.stockName || t.stockName === r.stockName)) {
                matched = t; return true;
              }
              return false;
            });
            return {
              client_order_id: matched ? matched.clientOrderId : null,
              symbol: matched ? matched.symbol : (r.stockName || null),
              stock_name: r.stockName,
              side: side,
              quantity: r.qty,
              price: r.orderPrice,
              status: r.rawStatus,
              status_text: r.statusText,
              order_id: matched ? matched.orderId : ('THSROW-' + r.timeText + '-' + r.orderPrice),
              entrust_no: matched ? (matched.entrustNo || matched.orderId) : null,
              filled_quantity: r.filledQty,
              avg_fill_price: r.avgPrice,
              event_time: new Date().toISOString(),
              submitted_at: r.timeText
            };
          });
          var now = new Date();
          return {
            current_time: now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0') +
                          ' ' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0'),
            orders: orders
          };
        });
    }

    return {
      placeOrderBatch: placeOrderBatch,
      cancelOrderBatch: cancelOrderBatch,
      placeSingleLimitOrder: placeSingleLimitOrder,
      reconcileOrdersFromWeituo: reconcileOrdersFromWeituo,
      getTodayOrdersPayload: getTodayOrdersPayload,
      getTrackedList: getTrackedList,
      clearTracked: function () { tracked = {}; persistTracked(); },
      ensureOrderForm: ensureOrderForm
    };
  }

  var pure = {
    STORE_KEY: STORE_KEY,
    DRYRUN_KEY: DRYRUN_KEY,
    normalizeSymbol: normalizeSymbol,
    priceTick: priceTick,
    roundPriceToTick: roundPriceToTick,
    formatPrice: formatPrice,
    parseFiveLevels: parseFiveLevels,
    computeLimitPrice: computeLimitPrice,
    parseSellable: parseSellable,
    classifyPrompt: classifyPrompt,
    mapThsStatus: mapThsStatus,
    isActiveStatusText: isActiveStatusText,
    parseWeituoRows: parseWeituoRows,
    findMatchingRows: findMatchingRows,
    isStarMarket: isStarMarket
  };

  var api = { createFlow: createFlow, pure: pure };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.ThsFlow = api;
  }
})(typeof window !== 'undefined' ? window : this);
