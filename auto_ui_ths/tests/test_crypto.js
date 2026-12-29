'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const Crypto = require('../js/crypto.js');
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PY_MODULE_PATH = path.join(REPO_ROOT, 'backend/src/core/services/external_trading_crypto.py');

function runPython(script, stdinPayload) {
  const pyCandidates = [
    process.env.PYTHON_BIN,
    '/Users/sevenshal/Dev/github/quant/.venv/bin/python',
    'python3'
  ].filter(Boolean);
  for (const py of pyCandidates) {
    if (py !== 'python3' && !fs.existsSync(py)) continue;
    const r = spawnSync(py, ['-c', script], {
      input: JSON.stringify(stdinPayload || {}),
      encoding: 'utf8',
      env: Object.assign({}, process.env, { QUANT_DB_READ_ONLY: 'true' })
    });
    if (r.status === 0) return JSON.parse(r.stdout.trim());
    if (py === 'python3') throw new Error('python failed: ' + r.stderr);
  }
}

const pyBootstrap = `
import sys, json, base64, importlib.util
spec = importlib.util.spec_from_file_location("etcrypto", ${JSON.stringify(PY_MODULE_PATH)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
req = json.loads(sys.stdin.read())
`;

let passed = 0;
function test(name, fn) {
  try { fn(); console.log('  ✓ ' + name); passed++; }
  catch (e) { console.error('  ✗ ' + name + '\n' + (e && e.stack || e)); process.exitCode = 1; }
}

console.log('test_crypto.js');

test('sha256 & hmac-sha256 vectors match Node crypto / RFC4231', () => {
  const crypto = require('crypto');
  const data = Buffer.from('abc123同花顺');
  const jsHash = Buffer.from(Crypto.sha256Bytes(Array.from(data))).toString('hex');
  assert.strictEqual(jsHash, crypto.createHash('sha256').update(data).digest('hex'));
  const key = Array.from(Buffer.from('secret-key'));
  const jsHmac = Buffer.from(Crypto.hmacSha256Bytes(key, Array.from(data))).toString('hex');
  assert.strictEqual(jsHmac, crypto.createHmac('sha256', Buffer.from('secret-key')).update(data).digest('hex'));
});

test('Python decrypt_message decrypts JS encryptMessage (Chinese + emoji)', () => {
  const payload = { type: 'result', id: 'req-中文-1', ok: true, data: { text: '买入成功 委托编号:12345 🚀', qty: 100 } };
  const encrypted = Crypto.encryptMessage(payload);
  const out = runPython(pyBootstrap + `
ct = m.decrypt_message(req['enc'])
import hashlib
sigOk = False
try:
    m.verify_handshake_signature(req['accountId'], req['identifier'], req['ts'], req['nonce'], req['sig'])
    sigOk = True
except Exception as e:
    sigOk = str(e)
print(json.dumps({"plain": ct, "sigOk": sigOk, "sha": hashlib.sha256(b"hello").hexdigest()}))
`, {
    enc: encrypted,
    accountId: 'ptrade-bridge',
    identifier: 'GS66301027527',
    ts: String(Math.floor(Date.now() / 1000)),
    nonce: 'test-nonce-1',
    sig: Crypto.signHandshake('ptrade-bridge', 'GS66301027527', String(Math.floor(Date.now() / 1000)), 'test-nonce-1')
  });
  assert.deepStrictEqual(out.plain, payload);
  assert.strictEqual(out.sigOk, true);
});

test('JS decryptMessage decrypts Python encrypt_message + tamper MAC rejected', () => {
  const src = pyBootstrap + `
ct = m.encrypt_message({"type": "command", "id": "cmd-42", "action": "place_orders", "payload": {"orders": [{"symbol": "600000.SH", "side": "BUY", "quantity": 200}]}})
print(json.dumps({"enc": ct}))
`;
  const r = spawnSync('/Users/sevenshal/Dev/github/quant/.venv/bin/python', ['-c', src], {
    input: '{}', encoding: 'utf8', env: Object.assign({}, process.env, { QUANT_DB_READ_ONLY: 'true' })
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const enc = JSON.parse(r.stdout).enc;
  const dec = Crypto.decryptMessage(enc);
  assert.strictEqual(dec.action, 'place_orders');
  assert.strictEqual(dec.payload.orders[0].symbol, '600000.SH');

  const env = JSON.parse(enc);
  const ctBytes = Buffer.from(env.ciphertext + '=='.slice(0, (4 - (env.ciphertext.length % 4)) % 4).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  ctBytes[0] ^= 1;
  env.ciphertext = ctBytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.throws(() => Crypto.decryptMessage(env), /authentication failed/);
});

test('buildWsUrl produces parseable URL with expected query params and default host', () => {
  const u = new URL(Crypto.buildWsUrl('wss://52etf.vip/', 'ptrade-bridge', 'GS66301027527'));
  assert.strictEqual(u.protocol, 'wss:');
  assert.strictEqual(u.host, '52etf.vip');
  assert.strictEqual(u.pathname, '/api/external-trading-accounts/ws');
  assert.strictEqual(u.searchParams.get('account_id'), 'ptrade-bridge');
  assert.strictEqual(u.searchParams.get('identifier'), 'GS66301027527');
  assert.ok(u.searchParams.get('signature').length > 100);
  assert.ok(!u.searchParams.get('signature').includes('='));
});

if (!process.exitCode) console.log('test_crypto.js PASSED (' + passed + ' tests)');
