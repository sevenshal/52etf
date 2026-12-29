/* AutoUI THS Client - Reverse WebSocket client for 52ETF external trading backend.
 * - RSA-SHA256 handshake + CHACHA20-HMAC-SHA256 secure envelopes via ThsCrypto.
 * - All sleeps use window.ui_auto_wait on device (fallback setTimeout in plain desktop browser).
 * - UI-driving commands are serialized through bridge.enqueueUI so they never overlap.
 */
(function (root) {
  'use strict';

  var SUPPORTED_UI_ACTIONS = { place_orders: true, cancel_orders: true, get_today_orders: true };
  var UNSUPPORTED_HINT = '手机同花顺桥当前仅支持 place_orders(LIMIT买卖) / cancel_orders / get_today_orders，不支持 ';

  function sleep(ms) {
    var d = Math.max(0, Math.min(60000, Number(ms) || 0));
    if (typeof root.ui_auto_wait === 'function') return root.ui_auto_wait(d);
    return new Promise(function (resolve) { setTimeout(resolve, d); });
  }

  function nowIso() { return new Date().toISOString(); }

  function createWsClient(opts) {
    var bridge = opts.bridge;
    var flow = opts.flow;
    var cryptoMod = root.ThsCrypto || (typeof require !== 'undefined' ? require('./crypto.js') : null);
    var isDryRun = opts.isDryRun || function () { return true; };
    var isAutoReconcile = opts.isAutoReconcile !== false ? opts.isAutoReconcile : function () { return true; };
    var onChange = opts.onChange || function () {};

    var state = {
      status: 'disconnected', // disconnected | connecting | connected | error
      lastError: null,
      connectedAt: null,
      lastSeenAt: null,
      lastHeartbeatAt: null,
      serverInfo: null,
      lastCommandAt: null,
      lastCommandAction: null,
      commandCount: 0,
      activeCommands: 0,
      reconnectCount: 0
    };

    var ws = null;
    var wantConnected = false;
    var openInFlight = false;
    var reconnectTimerRunning = false;
    var heartbeatLoopRunning = false;
    var pollerLoopRunning = false;
    var cfg = { wsHost: 'wss://52etf.vip', accountId: 'ptrade-bridge', identifier: 'GS66301027527' };

    function snapshot() {
      var copy = {};
      for (var k in state) if (Object.prototype.hasOwnProperty.call(state, k)) copy[k] = state[k];
      copy.wantConnected = wantConnected;
      copy.config = { wsHost: cfg.wsHost, accountId: cfg.accountId, identifier: cfg.identifier };
      return copy;
    }

    function notify() {
      try { onChange(snapshot()); } catch (e) {}
    }

    function log(msg, kind) {
      bridge.log('[WS] ' + msg, kind || 'info');
    }

    function configure(nextCfg) {
      cfg = {
        wsHost: (nextCfg.wsHost || cfg.wsHost || 'wss://52etf.vip').replace(/\/+$/, ''),
        accountId: nextCfg.accountId || cfg.accountId || 'ptrade-bridge',
        identifier: nextCfg.identifier || cfg.identifier || 'GS66301027527'
      };
      notify();
    }

    function isOpen() {
      return !!(ws && ws.readyState === 1); // WebSocket.OPEN
    }

    function sendPlain(obj) {
      if (!isOpen()) return false;
      try {
        ws.send(cryptoMod.encryptMessage(obj));
        return true;
      } catch (e) {
        log('发送消息失败: ' + (e.message || e), 'err');
        return false;
      }
    }

    function sendWsEvent(obj) {
      if (!isOpen()) {
        log('忽略事件推送（WS未连接）: ' + obj.type, 'warn');
        return false;
      }
      return sendPlain(obj);
    }

    function startBackgroundLoops() {
      if (!heartbeatLoopRunning) {
        heartbeatLoopRunning = true;
        (function hbLoop() {
          sleep(10000).then(function () {
            if (!wantConnected) { heartbeatLoopRunning = false; return; }
            if (isOpen()) {
              var idleMs = state.lastSeenAt ? (Date.now() - state.lastSeenAt) : 0;
              if (idleMs > 45000) {
                log('超过45秒未收到服务端任何帧，主动断开重连', 'warn');
                try { ws.close(); } catch (e) {}
              } else {
                if (sendPlain({ type: 'heartbeat', ts: nowIso() })) state.lastHeartbeatAt = Date.now();
              }
            }
            notify();
            hbLoop();
          }).catch(function () { heartbeatLoopRunning = false; });
        })();
      }

      if (!pollerLoopRunning) {
        pollerLoopRunning = true;
        (function pollLoop() {
          sleep(opts.pollIntervalMs || 25000).then(function () {
            if (!wantConnected) { pollerLoopRunning = false; return; }
            try {
              var uiBusy = bridge.getState ? bridge.getState().runningTasks > 0 : false;
              if (isOpen() && !uiBusy && state.activeCommands === 0 && isAutoReconcile()) {
                var needSync = hasNonTerminalTracked();
                if (needSync) {
                  bridge.enqueueUI('后台同步委托状态', function () {
                    return flow.reconcileOrdersFromWeituo({ sendEvents: true });
                  }).catch(function (e) {
                    log('后台同步异常: ' + (e && e.message || e), 'warn');
                  });
                }
              }
            } catch (e) {}
            pollLoop();
          }).catch(function () { pollerLoopRunning = false; });
        })();
      }
    }

    function hasNonTerminalTracked() {
      var list = flow.getTrackedList ? flow.getTrackedList() : [];
      var now = Date.now();
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        if (!t || now - (t.placedAtMs || 0) > 26 * 3600 * 1000) continue;
        var raw = String(t.lastRawStatus || '');
        if (t.reportedTerminal) continue;
        if (raw === '5' || raw === '6' || raw === '9') continue;
        if (raw === '8' && (t.reportedFilled || 0) >= (t.qty || 0)) continue;
        return true;
      }
      return false;
    }

    function openSocket() {
      if (openInFlight || isOpen() || !wantConnected) return Promise.resolve();
      openInFlight = true;
      var myWs = null;
      var url;
      try {
        url = cryptoMod.buildWsUrl(cfg.wsHost, cfg.accountId, cfg.identifier);
      } catch (e) {
        openInFlight = false;
        state.status = 'error';
        state.lastError = '生成签名失败: ' + (e.message || e);
        notify();
        return Promise.resolve();
      }

      state.status = 'connecting';
      notify();
      log('连接 ' + cfg.wsHost + ' (account=' + cfg.accountId + ', id=' + cfg.identifier + ') ...');

      var opened = false;
      try {
        myWs = new WebSocket(url);
      } catch (e) {
        openInFlight = false;
        state.status = 'error';
        state.lastError = String(e.message || e);
        notify();
        scheduleReconnect();
        return Promise.resolve();
      }
      ws = myWs;

      myWs.onopen = function () {
        opened = true;
        openInFlight = false;
        if (ws !== myWs || !wantConnected) { try { myWs.close(); } catch (e) {} return; }
        state.status = 'connected';
        state.connectedAt = Date.now();
        state.lastSeenAt = Date.now();
        state.lastError = null;
        log('WebSocket 已建立，等待服务端握手确认...', 'ok');
        notify();
      };

      myWs.onmessage = function (ev) {
        if (ws !== myWs) return;
        state.lastSeenAt = Date.now();
        var msg;
        try {
          msg = cryptoMod.decryptMessage(ev.data);
        } catch (e) {
          log('无法解密/解析服务端消息: ' + (e.message || e), 'warn');
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'connected') {
          state.serverInfo = { name: msg.name, market_type: msg.market_type, account_id: msg.account_id };
          log('后端已接受账号: ' + (msg.name || '') + ' (' + (msg.market_type || '') + ')', 'ok');
          notify();
        } else if (msg.type === 'pong') {
          notify();
        } else if (msg.type === 'command') {
          handleCommand(msg, myWs);
        } else {
          log('收到服务端消息 type=' + msg.type);
        }
      };

      myWs.onerror = function () {
        log('WebSocket onerror（稍后查看关闭码/重连）', 'warn');
      };

      myWs.onclose = function (ev) {
        if (ws !== myWs) return;
        openInFlight = false;
        ws = null;
        state.status = 'disconnected';
        state.serverInfo = null;
        log('WebSocket 关闭 code=' + (ev && ev.code) + ' reason=' + (ev && ev.reason || '') + (opened ? '' : '（握手未建立）'), 'warn');
        notify();
        if (wantConnected) scheduleReconnect();
      };
    }

    function scheduleReconnect() {
      if (reconnectTimerRunning || !wantConnected) return;
      reconnectTimerRunning = true;
      sleep(opts.reconnectDelayMs || 5000).then(function () {
        reconnectTimerRunning = false;
        if (!wantConnected) return;
        state.reconnectCount++;
        openSocket();
      }).catch(function () { reconnectTimerRunning = false; });
    }

    function handleCommand(msg, socketAtReceive) {
      var id = msg.id;
      var action = msg.action || '';
      var payload = msg.payload || {};
      var receivedAt = Date.now();
      state.lastCommandAt = receivedAt;
      state.lastCommandAction = action;
      state.commandCount++;
      state.activeCommands++;
      notify();
      log('收到指令 ' + action + ' id=' + id + ' ' + shortPayload(action, payload), 'warn');

      var promise;
      if (SUPPORTED_UI_ACTIONS[action]) {
        promise = bridge.enqueueUI('后端指令 ' + action, function () {
          var ageMs = Date.now() - receivedAt;
          if (action === 'place_orders' && ageMs > 40000) {
            throw new Error('指令排队已达 ' + Math.round(ageMs / 1000) + '秒，为避免服务端超时后迟到重复报单，本批次未执行');
          }
          if (action === 'cancel_orders' && ageMs > 8000) {
            throw new Error('撤单指令排队已达 ' + Math.round(ageMs / 1000) + '秒（超过15秒限制），未执行');
          }
          if (action === 'place_orders') {
            var dry = isDryRun();
            log('执行 place_orders，模式=' + (dry ? 'DRY_RUN演练(不提交)' : '实盘真实提交'), dry ? 'warn' : 'err');
            return flow.placeOrderBatch(payload, { isDryRun: dry, receivedAtMs: receivedAt });
          }
          if (action === 'cancel_orders') return flow.cancelOrderBatch(payload);
          return flow.getTodayOrdersPayload();
        });
      } else {
        promise = Promise.reject(new Error(UNSUPPORTED_HINT + action));
      }

      promise.then(function (data) {
        var res = { type: 'result', id: id, ok: true, data: data || {}, ts: nowIso() };
        if (isOpen()) {
          sendPlain(res);
          log('指令完成 ' + action + ' -> ok=true ' + summarizeResult(action, data), 'ok');
        } else {
          log('指令完成时 WS 已断开，结果未发送: ' + action, 'warn');
        }
      }, function (err) {
        var msgText = String(err && err.message || err);
        var res2 = { type: 'result', id: id, ok: false, error: msgText, message: msgText, ts: nowIso() };
        if (isOpen()) sendPlain(res2);
        log('指令失败 ' + action + ': ' + msgText, 'err');
      }).then(function () {
        state.activeCommands = Math.max(0, state.activeCommands - 1);
        notify();
      });
    }

    function shortPayload(action, payload) {
      try {
        if (action === 'place_orders' && Array.isArray(payload.orders)) {
          return 'orders=' + payload.orders.length + ' ' + JSON.stringify(payload.orders.map(function (o) {
            return (o.side || '') + ' ' + (o.symbol || '') + ' x' + (o.quantity || '') + ' @' + (o.limit_price || o.price || ('lvl' + o.price_level));
          })).slice(0, 200);
        }
        if (action === 'cancel_orders') return JSON.stringify(payload).slice(0, 200);
        return JSON.stringify(payload).slice(0, 200);
      } catch (e) { return ''; }
    }

    function summarizeResult(action, data) {
      try {
        if (data && Array.isArray(data.orders)) {
          return JSON.stringify(data.orders.map(function (o) {
            return { cid: o.client_order_id, ok: o.ok, st: o.status, qty: o.quantity, oid: o.order_id, msg: String(o.message || '').slice(0, 40) };
          })).slice(0, 400);
        }
      } catch (e) {}
      return '';
    }

    function connect(nextCfg) {
      if (nextCfg) configure(nextCfg);
      wantConnected = true;
      openSocket();
      startBackgroundLoops();
      notify();
    }

    function disconnect() {
      wantConnected = false;
      state.status = 'disconnected';
      state.serverInfo = null;
      if (ws) {
        try { ws.close(1000, 'client disconnect'); } catch (e) {}
      }
      ws = null;
      openInFlight = false;
      notify();
      log('已主动断开 WebSocket（自动重连已停止）');
    }

    return {
      connect: connect,
      disconnect: disconnect,
      configure: configure,
      sendWsEvent: sendWsEvent,
      isConnected: isOpen,
      getState: snapshot
    };
  }

  var api = { createWsClient: createWsClient, SUPPORTED_UI_ACTIONS: SUPPORTED_UI_ACTIONS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ThsWsClient = api;
})(typeof window !== 'undefined' ? window : this);
