/* AutoUI THS Client - UI wiring and page lifecycle. */
(function () {
  'use strict';

  var bridge = window.ThsBridge;
  var SelFactory = window.ThsSelectors;
  var flowMod = window.ThsFlow;
  var wsMod = window.ThsWsClient;

  var DRYRUN_KEY = flowMod.pure.DRYRUN_KEY;
  var AUTORECONCILE_KEY = 'auto_ui_ths_autoreconcile_v1';
  var CONN_KEY = 'auto_ui_ths_conn_v1';
  var AUTOCONN_KEY = 'auto_ui_ths_autoconnect_v1';

  function $(id) { return document.getElementById(id); }

  function queryParam(name) {
    try {
      var m = new RegExp('[?&]' + name + '=([^&]*)').exec(window.location.search || '');
      return m ? decodeURIComponent(m[1]) : null;
    } catch (e) { return null; }
  }

  function storeGet(key, def) {
    try {
      var v = window.localStorage.getItem(key);
      return v === null ? def : v;
    } catch (e) { return def; }
  }

  function storeSet(key, val) {
    try { window.localStorage.setItem(key, val); } catch (e) {}
  }

  // dryRun resolution: ?dryRun=0/1/true/false overrides persisted setting; default true.
  function resolveInitialDryRun() {
    var qp = queryParam('dryRun');
    if (qp !== null) {
      var v = !(qp === '0' || qp === 'false' || qp === 'no');
      storeSet(DRYRUN_KEY, v ? '1' : '0');
      return v;
    }
    var saved = storeGet(DRYRUN_KEY, null);
    if (saved === null) {
      storeSet(DRYRUN_KEY, '1');
      return true;
    }
    return saved === '1' || saved === 'true';
  }

  var currentDryRun = resolveInitialDryRun();
  var autoReconcile = storeGet(AUTORECONCILE_KEY, '1') !== '0';

  // Restore connection form defaults (wss://52etf.vip is verified reachable from device).
  var defaultConn = { wsHost: 'wss://52etf.vip', accountId: 'ptrade-bridge', identifier: 'GS66301027527' };
  try {
    var savedConn = JSON.parse(storeGet(CONN_KEY, '{}') || '{}');
    for (var ck in defaultConn) if (savedConn[ck]) defaultConn[ck] = savedConn[ck];
  } catch (e) {}
  if (queryParam('wsHost')) defaultConn.wsHost = queryParam('wsHost');
  if (queryParam('accountId')) defaultConn.accountId = queryParam('accountId');
  if (queryParam('identifier')) defaultConn.identifier = queryParam('identifier');

  $('wsHost').value = defaultConn.wsHost;
  $('accountId').value = defaultConn.accountId;
  $('identifier').value = defaultConn.identifier;
  $('dryRunToggle').checked = currentDryRun;
  $('autoReconcileToggle').checked = autoReconcile;
  var initialAutoConnect = queryParam('autoconnect') !== null ? queryParam('autoconnect') !== '0' : storeGet(AUTOCONN_KEY, '1') !== '0';
  $('autoConnectToggle').checked = initialAutoConnect;

  var wsClient = null;

  var flow = flowMod.createFlow({
    bridge: bridge,
    store: window.localStorage,
    sendWsEvent: function (msg) {
      if (wsClient) return wsClient.sendWsEvent(msg);
      return false;
    },
    onOrdersChanged: function () { renderTracked(); }
  });

  wsClient = wsMod.createWsClient({
    bridge: bridge,
    flow: flow,
    isDryRun: function () { return currentDryRun; },
    isAutoReconcile: function () { return autoReconcile; },
    onChange: function (s) { renderWsState(s); }
  });

  // --- Logs ---
  var logLines = [];
  var logBox = $('logBox');
  bridge.onLog(function (entry) {
    logLines.push(entry);
    if (logLines.length > 500) logLines = logLines.slice(-500);
    var div = document.createElement('div');
    div.className = 'log-line ' + (entry.kind || 'info');
    div.textContent = (entry.time || '') + ' ' + entry.message;
    logBox.appendChild(div);
    while (logBox.childNodes.length > 500) logBox.removeChild(logBox.firstChild);
    logBox.scrollTop = logBox.scrollHeight;
  });

  function copyText(text, doneLabel) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { bridge.log(doneLabel || '已复制到剪贴板', 'ok'); }, function () { bridge.log('复制失败，请手动选择文本', 'warn'); });
    } else {
      bridge.log('当前 WebView 不支持直接写剪贴板', 'warn');
    }
  }

  // --- UI renderers ---
  function renderModeBanner() {
    var b = $('modeBanner');
    if (currentDryRun) {
      b.className = 'banner dry';
      b.textContent = '演练模式已开启 (dryRun=true)：后端委托只做填单复核，不会真实报单';
    } else {
      b.className = 'banner real';
      b.textContent = '实盘模式运行中 (dryRun=false)：后端买卖指令将真实提交券商，请确认风险！';
    }
    refreshBridgePill();
  }

  function refreshBridgePill() {
    var ready = bridge.isBridgeReady();
    var pill = $('bridgePill');
    pill.className = 'pill ' + (ready ? 'green' : 'red');
    pill.textContent = ready ? 'js_bridge 已就绪' : 'js_bridge 未注入';
    $('bridgeMissingBanner').style.display = ready ? 'none' : 'block';
  }

  function fmtAgo(ts) {
    if (!ts) return '-';
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    return s < 60 ? s + '秒前' : Math.floor(s / 60) + '分钟前';
  }

  function renderWsState(s) {
    var pill = $('wsPill');
    var cls = 'gray', label = s.status;
    if (s.status === 'connected') { cls = 'green'; label = '已连接'; }
    else if (s.status === 'connecting') { cls = 'amber'; label = '连接中…'; }
    else if (s.status === 'error') { cls = 'red'; label = '异常'; }
    pill.className = 'pill ' + cls;
    pill.textContent = label + (s.activeCommands > 0 ? ' (执行中' + s.activeCommands + ')' : '');

    var lines = [];
    if (s.serverInfo && s.serverInfo.name) lines.push('账号: <b>' + escapeHtml(s.serverInfo.name) + '</b> (' + escapeHtml(s.serverInfo.market_type || '') + ')');
    lines.push('服务: ' + escapeHtml(s.config.wsHost) + ' · account=' + escapeHtml(s.config.accountId) + ' / ' + escapeHtml(s.config.identifier));
    lines.push('累计指令: <b>' + s.commandCount + '</b> · 最近指令: ' + (s.lastCommandAction || '-') + ' (' + fmtAgo(s.lastCommandAt) + ')');
    if (s.lastSeenAt) lines.push('最近收到服务端消息: ' + fmtAgo(s.lastSeenAt) + ' · 重连次数: ' + s.reconnectCount);
    if (s.lastError) lines.push('错误: ' + escapeHtml(s.lastError));
    $('wsDetail').innerHTML = lines.join('<br>');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function statusLabel(raw, statusText) {
    if (statusText) return statusText + '(' + (raw || '-') + ')';
    var map = { '0': '已提交', '1': '已提交', '2': '已报', '3': '撤单中', '4': '撤单中', '5': '部撤', '6': '已撤', '7': '部成', '8': '已成', '9': '废单', 'DRY_RUN': '演练' };
    return (map[raw] || raw || '未知');
  }

  function renderTracked() {
    var list = flow.getTrackedList();
    $('trackedCount').textContent = String(list.length);
    var box = $('trackedList');
    if (!list.length) { box.textContent = '暂无本地跟踪委托'; return; }
    var html = '';
    list.slice(0, 30).forEach(function (t) {
      var sideCls = t.side === 'BUY' ? 'red' : 'green';
      var sideTxt = t.side === 'BUY' ? '买入' : '卖出';
      html += '<div class="order-item">' +
        '<div class="head"><span>' + escapeHtml(t.code) + ' ' + escapeHtml(t.stockName || '') +
        ' <span class="pill ' + sideCls + '">' + sideTxt + '</span></span>' +
        '<span>' + escapeHtml(statusLabel(t.lastRawStatus, t.statusText)) + '</span></div>' +
        '<div class="kv">数量 ' + t.qty + (t.quantityClipped ? '(已裁剪自' + t.requestedQty + ')' : '') + ' @ ' + t.price +
        ' · 已成交回报 ' + (t.reportedFilled || 0) + (t.avgFillPrice ? ' 均价 ' + t.avgFillPrice : '') + '</div>' +
        '<div class="kv">合同/订单号: ' + escapeHtml(t.entrustNo || t.orderId || '-') +
        ' · 客户端ID: ' + escapeHtml(t.clientOrderId || '-') + '</div>' +
        (t.lastPrompt ? '<div class="kv">回报原文: ' + escapeHtml(String(t.lastPrompt).slice(0, 80)) + '</div>' : '') +
        '</div>';
    });
    box.innerHTML = html;
  }

  // --- Events ---
  $('dryRunToggle').addEventListener('change', function () {
    currentDryRun = $('dryRunToggle').checked;
    storeSet(DRYRUN_KEY, currentDryRun ? '1' : '0');
    bridge.log('切换运行模式为: ' + (currentDryRun ? 'DRY_RUN 演练（不提交）' : '实盘真实下单（谨慎！）'), currentDryRun ? 'warn' : 'err');
    renderModeBanner();
  });

  $('autoReconcileToggle').addEventListener('change', function () {
    autoReconcile = $('autoReconcileToggle').checked;
    storeSet(AUTORECONCILE_KEY, autoReconcile ? '1' : '0');
    bridge.log('自动委托同步: ' + (autoReconcile ? '开启' : '关闭'));
  });

  $('autoConnectToggle').addEventListener('change', function () {
    storeSet(AUTOCONN_KEY, $('autoConnectToggle').checked ? '1' : '0');
  });

  $('btnStop').addEventListener('click', function () {
    bridge.requestStop();
    bridge.log('已发出停止指令：当前无障碍步骤等待结束后立即中止后续步骤', 'err');
  });

  $('btnResetAbort').addEventListener('click', function () {
    bridge.resetAbort();
    bridge.log('停止标志已复位', 'ok');
  });

  function persistConnInputs() {
    var c = { wsHost: $('wsHost').value.trim(), accountId: $('accountId').value.trim(), identifier: $('identifier').value.trim() };
    storeSet(CONN_KEY, JSON.stringify(c));
    return c;
  }

  $('btnConnect').addEventListener('click', function () {
    var c = persistConnInputs();
    bridge.log('手动连接后端: ' + c.wsHost);
    wsClient.connect(c);
  });

  $('btnDisconnect').addEventListener('click', function () { wsClient.disconnect(); });

  $('btnManualOrder').addEventListener('click', function () {
    var order = {
      client_order_id: 'MANUAL-' + Date.now().toString(36),
      symbol: $('mCode').value.trim(),
      side: $('mSide').value,
      order_type: 'LIMIT',
      quantity: parseInt($('mQty').value, 10),
      limit_price: $('mPrice').value.trim() ? Number($('mPrice').value) : null,
      price_level: $('mLevel').value !== '' ? parseInt($('mLevel').value, 10) : undefined
    };
    var dry = currentDryRun;
    bridge.log('提交手动测试单: ' + JSON.stringify(order) + ' dryRun=' + dry, 'warn');
    bridge.enqueueUI('手动测试下单', function () {
      return flow.placeSingleLimitOrder(order, { index: 0, isDryRun: dry });
    }).then(function (res) {
      $('manualResult').textContent = JSON.stringify(res, null, 2);
    }, function (err) {
      $('manualResult').textContent = '异常: ' + (err && err.message || err);
    });
  });

  $('btnSyncOrders').addEventListener('click', function () {
    bridge.enqueueUI('手动同步当日委托', function () {
      return flow.reconcileOrdersFromWeituo({ sendEvents: true });
    }).then(function (res) {
      bridge.log('手动同步完成: 匹配 ' + res.matched + ' 笔，状态事件 ' + res.events + '，成交事件 ' + res.trades, 'ok');
      renderTracked();
    }, function (err) {
      bridge.log('手动同步失败: ' + (err && err.message || err), 'err');
    });
  });

  $('btnClearTracked').addEventListener('click', function () {
    if (window.confirm('确定清空本地跟踪的委托记录吗？（不会影响券商端已有委托）')) {
      flow.clearTracked();
      renderTracked();
    }
  });

  $('btnCopyLogs').addEventListener('click', function () {
    copyText(logLines.map(function (l) { return (l.time || '') + ' ' + l.message; }).join('\n'), '日志已复制');
  });
  $('btnClearLogs').addEventListener('click', function () { logLines = []; logBox.innerHTML = ''; });

  $('btnBridgeStatus').addEventListener('click', function () {
    $('debugOut').textContent = JSON.stringify(bridge.bridgeStatus() || { note: 'ui_auto_status 不可用' }, null, 2);
  });

  $('btnProbeForm').addEventListener('click', function () {
    bridge.enqueueUI('探测下单控件', function () {
      var Sel = SelFactory.makeSelectors('com.hexin.plat.android');
      return bridge.dump({ maxNodes: 800, maxDepth: 40 }).then(function (d) {
        var nodes = (d && d.nodes) || [];
        function findByRid(suffix) {
          var rid = Sel.RID + suffix;
          for (var i = 0; i < nodes.length; i++) if (nodes[i].resourceId === rid) return { text: nodes[i].text, bounds: nodes[i].boundsInScreen };
          return null;
        }
        var info = {
          nodeCount: nodes.length,
          code: findByRid('auto_stockcode'),
          name: findByRid('stockname'),
          could: findByRid('couldbuy'),
          five: (findByRid('five_buy_sale') || {}).text || null,
          prompt: findByRid('prompt_content'),
          dialogTitle: findByRid('dialog_title')
        };
        return Promise.all([
          bridge.tryCall(Object.assign({}, Sel.submitButton('BUY'), { action: 'query', timeoutMs: 1200 }), '买入按钮'),
          bridge.tryCall(Object.assign({}, Sel.submitButton('SELL'), { action: 'query', timeoutMs: 1200 }), '卖出按钮')
        ]).then(function (btns) {
          info.buyBtnPresent = !!(btns[0] && btns[0].ok);
          info.sellBtnPresent = !!(btns[1] && btns[1].ok);
          return info;
        });
      });
    }).then(function (info) {
      $('debugOut').textContent = JSON.stringify(info, null, 2);
    }, function (e) {
      $('debugOut').textContent = '失败: ' + (e && e.message || e);
    });
  });

  $('btnLaunchThs').addEventListener('click', function () {
    bridge.launchApp('com.hexin.plat.android').then(function () {
      bridge.log('已拉起同花顺 App', 'ok');
    }, function (e) { bridge.log('拉起同花顺失败: ' + (e.message || e), 'err'); });
  });

  // Initial paint + background ticks driven by ui_auto_wait (never setInterval on headless WebView).
  renderModeBanner();
  renderTracked();
  refreshBridgePill();
  bridge.log('页面脚本已执行：等待 auto_bridge.js shim 注入（onUiAutoReady）...');

  var started = false;
  function startRuntime() {
    if (started) return;
    if (!bridge.isBridgeReady()) return;
    started = true;
    bridge.log('js_bridge shim 已就绪，启动状态刷新循环与后端自动连接', 'ok');
    refreshBridgePill();

    function tickLoop() {
      bridge.wait(5000, true).then(function () {
        refreshBridgePill();
        renderWsState(wsClient.getState());
        tickLoop();
      }).catch(function () {});
    }
    tickLoop();

    if (initialAutoConnect) {
      bridge.wait(800).then(function () {
        var c = persistConnInputs();
        bridge.log('自动连接后端 WebSocket…', 'ok');
        wsClient.connect(c);
      });
    }
  }

  // Also expose hooks for external debugging via CDP or auto_bridge.
  window.__thsApp = { flow: flow, wsClient: wsClient, bridge: bridge, isDryRun: function () { return currentDryRun; }, startRuntime: startRuntime };

  window.onUiAutoReady = function () {
    bridge.log('收到 onUiAutoReady 回调，js_bridge 已注入', 'ok');
    refreshBridgePill();
    startRuntime();
  };

  // Fallback poll in case onUiAutoReady already fired before app.js ran or shim was injected later.
  var tries = 0;
  (function checkReadyLater() {
    tries++;
    if (!started && tries < 25) window.setTimeout(function () { startRuntime(); checkReadyLater(); }, 200);
  })();
})();
