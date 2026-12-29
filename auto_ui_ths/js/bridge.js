/* AutoUI THS Client - Native js_bridge Promise wrapper + serialized UI task queue.
 * IMPORTANT: all sleeps must use window.ui_auto_wait (native Handler timer), never setTimeout,
 * because Android throttles/freezes JS timers in background headless WebViews.
 */
(function (root) {
  'use strict';

  var listeners = [];
  var state = {
    uiChain: Promise.resolve(),
    runningTasks: 0,
    lastUiActionAt: 0,
    abort: false
  };

  function nowIso() {
    try { return new Date().toISOString(); } catch (e) { return ''; }
  }

  function emitLog(entry) {
    try { console.log('[AutoUI-THS] ' + entry.message); } catch (e) {}
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](entry); } catch (e) {}
    }
  }

  function log(message, kind) {
    emitLog({ ts: nowIso(), time: new Date().toLocaleTimeString(), kind: kind || 'info', message: String(message) });
  }

  function onLog(fn) {
    if (typeof fn === 'function') listeners.push(fn);
    return function () {
      var idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  }

  function isBridgeReady() {
    return typeof root.ui_auto_call === 'function' &&
           typeof root.ui_auto_launch_app === 'function' &&
           typeof root.ui_auto_wait === 'function';
  }

  function checkAbort() {
    if (state.abort) throw new Error('用户已停止自动化流程');
  }

  function requestStop() {
    state.abort = true;
  }

  function resetAbort() {
    state.abort = false;
  }

  function wait(ms, ignoreAbort) {
    var delay = Math.max(0, Math.min(60000, Number(ms) || 0));
    if (!isBridgeReady()) {
      // Fallback in plain browser preview (or before auto_bridge.js shim is injected):
      // must be a macrotask (setTimeout), NEVER an immediately-resolved microtask,
      // otherwise callers awaiting wait() in a loop starve the renderer main thread.
      return new Promise(function (resolve) {
        setTimeout(function () { resolve({ ok: true, waitedMs: delay }); }, Math.min(Math.max(delay, 50), 1000));
      });
    }
    return root.ui_auto_wait(delay).then(function () {
      if (!ignoreAbort) checkAbort();
      return true;
    });
  }

  function summarizeReq(req) {
    var copy = {};
    for (var k in req) {
      if (!Object.prototype.hasOwnProperty.call(req, k)) continue;
      if (k === 'value') copy.value = req[k]; // quantities/prices/codes only, never credentials
      else copy[k] = req[k];
    }
    try {
      var s = JSON.stringify(copy);
      return s.length > 260 ? s.slice(0, 260) + '...' : s;
    } catch (e) { return String(copy); }
  }

  function apiCall(req, label, opts) {
    var tag = label || 'ui_auto_call';
    if (!isBridgeReady()) {
      return Promise.reject(new Error('js_bridge 未注入，请在 AutoUI Bridge App 内打开本页'));
    }
    checkAbort();
    var merged = Object.assign({ package: 'com.hexin.plat.android', allWindows: true }, req || {});
    if (!(opts && opts.silent)) log('→ ' + tag + ' ' + summarizeReq(merged));
    return root.ui_auto_call(merged).then(function (res) {
      if (!(opts && opts.silent)) {
        var info = tag + ' ' + (res && res.ok ? 'OK' : (res && res.code) || 'ERR');
        if (res && typeof res.performed !== 'undefined') info += ' performed=' + res.performed;
        if (res && res.node && res.node.text != null) info += ' text=' + JSON.stringify(String(res.node.text).slice(0, 40));
        info += (res && typeof res.durationMs === 'number') ? ' ' + res.durationMs + 'ms' : '';
        log('← ' + info, res && res.ok ? 'ok' : 'warn');
      }
      state.lastUiActionAt = Date.now();
      return res;
    }, function (errObj) {
      var code = (errObj && errObj.code) || 'ERROR';
      var msg = (errObj && (errObj.message || errObj.error)) || '未知错误';
      if (!(opts && opts.silent)) log('← ' + tag + ' 失败 ' + code + ': ' + msg, 'err');
      var e = new Error(code + ': ' + msg);
      e.code = code;
      e.raw = errObj;
      throw e;
    });
  }

  function tryCall(req, label) {
    return apiCall(req, label, { silent: true }).then(function (r) {
      if (r && r.ok) log('✓ ' + (label || '探测') + (r.node && r.node.text != null ? ': ' + r.node.text : ' OK'), 'ok');
      return r;
    }, function (e) {
      log('· ' + (label || '探测') + ' 未命中 (' + (e.code || '') + ')', 'info');
      return { ok: false, code: e.code, message: e.message };
    });
  }

  function dump(options) {
    if (typeof root.ui_auto_dump !== 'function') {
      return Promise.resolve({ ok: false, nodes: [] });
    }
    return root.ui_auto_dump(Object.assign({ maxDepth: 40, maxNodes: 800, allWindows: true, package: 'com.hexin.plat.android' }, options || {}));
  }

  function launchApp(pkg) {
    if (typeof root.ui_auto_launch_app !== 'function') {
      return Promise.reject(new Error('ui_auto_launch_app 不可用'));
    }
    return root.ui_auto_launch_app({ package: pkg || 'com.hexin.plat.android' });
  }

  function bridgeStatus() {
    if (typeof root.ui_auto_status !== 'function') return null;
    try { return root.ui_auto_status(); } catch (e) { return { ok: false, error: String(e) }; }
  }

  function setTextAndVerify(sel, value, label) {
    var target = String(value);
    var req = Object.assign({}, sel, { action: 'input_text', value: target, timeoutMs: 8000 });
    return apiCall(req, label + ' 输入 ' + target).then(function (res) {
      if (res && res.performed) return res;
      return apiCall(Object.assign({}, sel, { action: 'click', timeoutMs: 3000 }), label + ' 聚焦')
        .catch(function () {})
        .then(function () { return wait(250); })
        .then(function () { return apiCall(req, label + ' 重试输入'); });
    }).then(function (res) {
      if (!res || !res.performed) {
        return apiCall(Object.assign({}, sel, { action: 'set_text', value: target, timeoutMs: 4000 }), label + ' set_text回退')
          .catch(function () { return res; });
      }
      return res;
    }).then(function (res) {
      if (!res || !res.performed) throw new Error(label + ' 输入未执行');
      return wait(500).then(function () {
        return apiCall(Object.assign({}, sel, { action: 'query', timeoutMs: 3000 }), label + ' 回读');
      });
    }).then(function (check) {
      var actual = check && check.node && check.node.text != null ? String(check.node.text) : '';
      if (actual !== target) {
        // Numeric fields may format decimals (e.g. 1.2 -> 1.200); tolerate numeric equality when numeric.
        var na = Number(actual), nt = Number(target);
        var numericEqual = !isNaN(na) && !isNaN(nt) && target.trim() !== '' && Math.abs(na - nt) < 1e-9;
        if (!numericEqual) throw new Error(label + ' 回读不一致：期望 ' + target + '，实际 ' + actual);
      }
      log('✓ ' + label + ' 校验通过: ' + actual, 'ok');
      return actual;
    });
  }

  /** Serialize all phone-UI driving tasks so background polls never collide with orders. */
  function enqueueUI(label, taskFn, opts) {
    var runNext = function () {
      if (!(opts && opts.allowDuringAbort)) resetAbort();
      state.runningTasks++;
      var started = Date.now();
      log('━━ 开始任务 [' + label + '] ━━');
      return Promise.resolve()
        .then(taskFn)
        .then(function (res) {
          state.runningTasks--;
          state.lastUiActionAt = Date.now();
          log('━━ 完成 [' + label + '] 耗时 ' + (Date.now() - started) + 'ms ━━', 'ok');
          return res;
        }, function (err) {
          state.runningTasks--;
          state.lastUiActionAt = Date.now();
          log('━━ 失败 [' + label + '] ' + (err && err.message || err) + ' ━━', 'err');
          throw err;
        });
    };
    var next = state.uiChain.then(runNext, runNext);
    state.uiChain = next.catch(function () {});
    return next;
  }

  var api = {
    log: log,
    onLog: onLog,
    isBridgeReady: isBridgeReady,
    checkAbort: checkAbort,
    requestStop: requestStop,
    resetAbort: resetAbort,
    wait: wait,
    apiCall: apiCall,
    tryCall: tryCall,
    dump: dump,
    launchApp: launchApp,
    bridgeStatus: bridgeStatus,
    setTextAndVerify: setTextAndVerify,
    enqueueUI: enqueueUI,
    getState: function () { return state; }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ThsBridge = api;
})(typeof window !== 'undefined' ? window : this);
