'use strict';
const assert = require('assert');
const ThsCrypto = require('../js/crypto.js');

global.ThsCrypto = ThsCrypto;

// Minimal mock WebSocket + native bridge timer
class MockWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    MockWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code, reason) {
    this.readyState = 3;
    if (this.onclose) this.onclose({ code: code || 1000, reason: reason || '' });
  }
  serverOpenAndWelcome() {
    this.readyState = 1;
    if (this.onopen) this.onopen();
    this.serverPush({ type: 'connected', name: 'PTrade-国盛实盘', market_type: 'A_STOCK' });
  }
  serverPush(obj) {
    if (this.onmessage) this.onmessage({ data: ThsCrypto.encryptMessage(obj) });
  }
  lastResult(id) {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const m = ThsCrypto.decryptMessage(this.sent[i]);
      if (m.type === 'result' && m.id === id) return m;
    }
    return null;
  }
}
MockWebSocket.instances = [];
global.WebSocket = MockWebSocket;

const ThsWsClient = require('../js/ws_client.js');

function makeMockBridge() {
  const chain = { tail: Promise.resolve(), running: 0 };
  return {
    logs: [],
    log(msg, kind) { this.logs.push({ msg, kind }); },
    getState() { return { runningTasks: chain.running }; },
    enqueueUI(label, fn) {
      chain.running++;
      const p = chain.tail.then(() => { chain.running--; return fn(); });
      chain.tail = p.catch(() => {});
      return p;
    }
  };
}

function waitUntil(cond, timeoutMs = 2000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    (function check() {
      if (cond()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('timeout waiting for condition'));
      setTimeout(check, 20);
    })();
  });
}

let passed = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    console.log('  ✓ ' + name);
    passed++;
  }, (e) => {
    console.error('  ✗ ' + name + '\n' + (e && e.stack || e));
    process.exitCode = 1;
  });
}

async function run() {
  console.log('test_ws_client.js');

  await test('Handshake URL, connected handshake, place_orders encrypted round-trip and unsupported command', async () => {
    const bridge = makeMockBridge();
    const received = [];
    const fakeFlow = {
      placeOrderBatch: (payload, ctx) => Promise.resolve({ orders: [{ client_order_id: payload.orders[0].client_order_id, ok: true, status: 'DRY_RUN', dry_run: ctx.isDryRun, order_id: null }] }),
      cancelOrderBatch: () => Promise.resolve({ orders: [] }),
      getTodayOrdersPayload: () => Promise.resolve({ orders: [] }),
      getTrackedList: () => [],
      reconcileOrdersFromWeituo: () => Promise.resolve({})
    };
    const client = ThsWsClient.createWsClient({ bridge, flow: fakeFlow, isDryRun: () => true, pollIntervalMs: 600000 });
    client.connect({ wsHost: 'wss://52etf.vip', accountId: 'ptrade-bridge', identifier: 'GS66301027527' });

    assert.strictEqual(MockWebSocket.instances.length, 1);
    const sock = MockWebSocket.instances[0];
    assert.ok(sock.url.startsWith('wss://52etf.vip/api/external-trading-accounts/ws?account_id=ptrade-bridge'));
    sock.serverOpenAndWelcome();
    assert.strictEqual(client.getState().status, 'connected');
    assert.strictEqual(client.getState().serverInfo.name, 'PTrade-国盛实盘');

    sock.serverPush({ type: 'command', id: 'cmd-1', action: 'place_orders', payload: { orders: [{ client_order_id: 'c1', symbol: '510300.SH', side: 'BUY', quantity: 100, limit_price: 1.2 }] } });
    await waitUntil(() => !!sock.lastResult('cmd-1'));
    const r1 = sock.lastResult('cmd-1');
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.data.orders[0].status, 'DRY_RUN');
    assert.strictEqual(r1.data.orders[0].dry_run, true);

    sock.serverPush({ type: 'command', id: 'cmd-2', action: 'get_positions', payload: {} });
    await waitUntil(() => !!sock.lastResult('cmd-2'));
    const r2 = sock.lastResult('cmd-2');
    assert.strictEqual(r2.ok, false);
    assert.ok(r2.error.includes('get_positions'));

    // Event push path
    const okPush = client.sendWsEvent({ type: 'order_event', orders: [{ order_id: 'x' }] });
    assert.strictEqual(okPush, true);
    client.disconnect();
    assert.strictEqual(client.getState().status, 'disconnected');
  });

  if (!process.exitCode) console.log('test_ws_client.js PASSED (' + passed + ' tests)');
  process.exit(process.exitCode || 0);
}

run();
