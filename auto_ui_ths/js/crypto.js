/* AutoUI THS Client - Protocol crypto (pure JS, compatible with backend external_trading_crypto.py)
 * - RSA-SHA256 (PKCS#1 v1.5) handshake signature using raw modulus/private exponent
 * - ChaCha20 (counter starts at 1, "expand 32-byte k") + HMAC-SHA256 secure envelopes
 * No async WebCrypto needed, works on plain HTTP origins and older WebView builds.
 */
(function (root) {
  'use strict';

  var RSA_N_HEX = (
    'd10e83e0f75ddef1fa41d524bbf4ff76dc9f28a1d1d376f09a9920b0e66362503b5fba39003215f68a911bb33d160745f9f452bfa775c73ca9a3741509b1e5f0e74f35fe2f7e09e4da3bd0eefdea5765322b62a90c080e0ab500853ce8147d7e837dd3cda9c089fe47934065a0da0f3e00cb9de406bd254e0e585d5c67f7af3e0d0729847ca04e69b9ce81e598cdde04e50305e7ecdd0fbeba18a30f307ac795f8145bb149e8a855eaff687077f95305b6419fbf3878dca91edef4666f51fdcdd1c70495fa94f74bdd2733261e04cffaa24a8b040d46897e940ad25756093538d85b321b115cd29970cd51fba8b18c48b2b6e406a71d72a9b58b402d0025854b'
  );
  var RSA_D_HEX = (
    '50a13bf9be2542eb05b2853f1dc3b1a3fc15bd906bf516c4ea3702cf131ef64b06f6c8443614d213bc92740ffe7e4acd9148f013ab33e9d2ecf175e53e2b6dc0bd63ae7bf780b1b27cb4979fa7e83b4f2b4b8992fe1fcf78589052d322e1f1f7362219a21320f53c9a09eb5d9036aed12328d2fba0b499c2301634be3968e3d54067e300fe5649a64b5fbe49cdc20e944c8265c5523628777c0802fd86784a6ce007ddb48cb9e3db14061ccd3e28331ac04fed8289395d553308ee90bbbf17d5cd84889caeb11520a3e238783133aa84c9c0da9bf5cef9982325c2ae13be182cb4d58e2d59ea7def87f93874759e7360218f0df56d7556547f0163fba1e93a1'
  );
  var SHARED_KEY_B64 = 'W4YVL+KUu7gcLlAuMGf/oD5T4y0RXjNvxVgAWrHVNe4=';
  var SHA256_DIGESTINFO_PREFIX = [
    0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01,
    0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20
  ];

  // ---- byte helpers ----
  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
    var enc = unescape(encodeURIComponent(str));
    var out = [];
    for (var i = 0; i < enc.length; i++) out.push(enc.charCodeAt(i) & 0xff);
    return out;
  }
  function bytesToUtf8(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 8192) {
      s += String.fromCharCode.apply(null, bytes.slice(i, i + 8192));
    }
    return decodeURIComponent(escape(s));
  }
  function concatBytes(a, b) {
    var out = new Array(a.length + b.length);
    for (var i = 0; i < a.length; i++) out[i] = a[i];
    for (var j = 0; j < b.length; j++) out[a.length + j] = b[j];
    return out;
  }
  function b64Encode(bytes) {
    if (typeof btoa === 'function') {
      var s = '';
      for (var i = 0; i < bytes.length; i += 8192) {
        s += String.fromCharCode.apply(null, bytes.slice(i, i + 8192));
      }
      return btoa(s);
    }
    return Buffer.from(bytes).toString('base64');
  }
  function b64Decode(str) {
    if (typeof atob === 'function') {
      var raw = atob(str);
      var out = [];
      for (var i = 0; i < raw.length; i++) out.push(raw.charCodeAt(i) & 0xff);
      return out;
    }
    return Array.from(Buffer.from(str, 'base64'));
  }
  function b64urlEncode(bytes) {
    return b64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(str) {
    var s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return b64Decode(s);
  }

  // ---- SHA-256 ----
  var K256 = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  function rotr32(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }

  function sha256Bytes(inputBytes) {
    var bytes = inputBytes.slice();
    var bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    var hi = Math.floor(bitLen / 0x100000000) >>> 0;
    var lo = (bitLen >>> 0) >>> 0;
    bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
    bytes.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);

    var H = [
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ];
    var w = new Array(64);
    for (var off = 0; off < bytes.length; off += 64) {
      for (var i = 0; i < 16; i++) {
        var j = off + i * 4;
        w[i] = (((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3])) >>> 0;
      }
      for (var t = 16; t < 64; t++) {
        var s0 = (rotr32(w[t - 15], 7) ^ rotr32(w[t - 15], 18) ^ (w[t - 15] >>> 3)) >>> 0;
        var s1 = (rotr32(w[t - 2], 17) ^ rotr32(w[t - 2], 19) ^ (w[t - 2] >>> 10)) >>> 0;
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (var r = 0; r < 64; r++) {
        var S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
        var ch = ((e & f) ^ ((~e >>> 0) & g)) >>> 0;
        var temp1 = (h + S1 + ch + K256[r] + w[r]) >>> 0;
        var S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
        var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        var temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    var out = [];
    for (var k = 0; k < 8; k++) {
      out.push((H[k] >>> 24) & 255, (H[k] >>> 16) & 255, (H[k] >>> 8) & 255, H[k] & 255);
    }
    return out;
  }

  function hmacSha256Bytes(keyBytes, msgBytes) {
    var key = keyBytes.slice();
    if (key.length > 64) key = sha256Bytes(key);
    while (key.length < 64) key.push(0);
    var oKey = [], iKey = [];
    for (var i = 0; i < 64; i++) {
      oKey.push(key[i] ^ 0x5c);
      iKey.push(key[i] ^ 0x36);
    }
    return sha256Bytes(concatBytes(oKey, sha256Bytes(concatBytes(iKey, msgBytes))));
  }

  // ---- ChaCha20 ----
  function rotl32(v, s) { return ((v << s) | (v >>> (32 - s))) >>> 0; }
  function quarterRound(st, a, b, c, d) {
    st[a] = (st[a] + st[b]) >>> 0; st[d] = rotl32(st[d] ^ st[a], 16);
    st[c] = (st[c] + st[d]) >>> 0; st[b] = rotl32(st[b] ^ st[c], 12);
    st[a] = (st[a] + st[b]) >>> 0; st[d] = rotl32(st[d] ^ st[a], 8);
    st[c] = (st[c] + st[d]) >>> 0; st[b] = rotl32(st[b] ^ st[c], 7);
  }
  function readU32LE(bytes, off) {
    return ((bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24))) >>> 0;
  }
  function chacha20Block(keyBytes, counter, nonceBytes) {
    var st = [
      0x61707865, 0x3320646e, 0x79622d32, 0x6b206574
    ];
    for (var i = 0; i < 8; i++) st.push(readU32LE(keyBytes, i * 4));
    st.push(counter >>> 0);
    st.push(readU32LE(nonceBytes, 0), readU32LE(nonceBytes, 4), readU32LE(nonceBytes, 8));
    var work = st.slice();
    for (var r = 0; r < 10; r++) {
      quarterRound(work, 0, 4, 8, 12);
      quarterRound(work, 1, 5, 9, 13);
      quarterRound(work, 2, 6, 10, 14);
      quarterRound(work, 3, 7, 11, 15);
      quarterRound(work, 0, 5, 10, 15);
      quarterRound(work, 1, 6, 11, 12);
      quarterRound(work, 2, 7, 8, 13);
      quarterRound(work, 3, 4, 9, 14);
    }
    var out = [];
    for (var j = 0; j < 16; j++) {
      var v = (work[j] + st[j]) >>> 0;
      out.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255);
    }
    return out;
  }
  function chacha20Xor(dataBytes, nonceBytes, encKeyBytes) {
    var result = [];
    var counter = 1;
    for (var off = 0; off < dataBytes.length; off += 64) {
      var block = chacha20Block(encKeyBytes, counter++, nonceBytes);
      var n = Math.min(64, dataBytes.length - off);
      for (var i = 0; i < n; i++) result.push(dataBytes[off + i] ^ block[i]);
    }
    return result;
  }

  var _sharedKey = b64Decode(SHARED_KEY_B64);
  var _encKey = sha256Bytes(concatBytes(utf8Bytes('external-trading-enc:'), _sharedKey));
  var _macKey = sha256Bytes(concatBytes(utf8Bytes('external-trading-mac:'), _sharedKey));
  var _nonceCounter = 0;

  function randomBytes(len) {
    var out = [];
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      var arr = new Uint8Array(len);
      crypto.getRandomValues(arr);
      return Array.from(arr);
    }
    while (out.length < len) {
      _nonceCounter++;
      var seed = utf8Bytes(Date.now() + '|' + Math.random() + '|' + _nonceCounter);
      out = out.concat(sha256Bytes(concatBytes(_sharedKey, seed)));
    }
    return out.slice(0, len);
  }

  function canonicalHandshakePayload(accountId, identifier, ts, nonce) {
    // Backend uses json.dumps(sort_keys=True, separators=(',', ':'))
    var obj = { account_id: String(accountId), identifier: String(identifier), nonce: String(nonce), ts: String(ts) };
    return utf8Bytes(
      '{"account_id":' + JSON.stringify(obj.account_id) +
      ',"identifier":' + JSON.stringify(obj.identifier) +
      ',"nonce":' + JSON.stringify(obj.nonce) +
      ',"ts":' + JSON.stringify(obj.ts) + '}'
    );
  }

  function modPow(base, exp, mod) {
    var result = 1n;
    base = base % mod;
    while (exp > 0n) {
      if (exp & 1n) result = (result * base) % mod;
      exp >>= 1n;
      base = (base * base) % mod;
    }
    return result;
  }

  function rsaSha256SignBytes(messageBytes) {
    var n = BigInt('0x' + RSA_N_HEX);
    var d = BigInt('0x' + RSA_D_HEX);
    var keySize = Math.floor((n.toString(2).length + 7) / 8);
    var digestInfo = SHA256_DIGESTINFO_PREFIX.concat(sha256Bytes(messageBytes));
    var padLen = keySize - digestInfo.length - 3;
    var em = [0x00, 0x01];
    for (var i = 0; i < padLen; i++) em.push(0xff);
    em.push(0x00);
    em = em.concat(digestInfo);
    var hex = '0x' + em.map(function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    var sigInt = modPow(BigInt(hex), d, n);
    var sigHex = sigInt.toString(16);
    if (sigHex.length % 2) sigHex = '0' + sigHex;
    while (sigHex.length < keySize * 2) sigHex = '0' + sigHex;
    var out = [];
    for (var k = 0; k < sigHex.length; k += 2) out.push(parseInt(sigHex.slice(k, k + 2), 16));
    return out;
  }

  function signHandshake(accountId, identifier, ts, nonce) {
    return b64urlEncode(rsaSha256SignBytes(canonicalHandshakePayload(accountId, identifier, ts, nonce)));
  }

  function encryptMessage(messageObj) {
    var nonce = randomBytes(12);
    var plaintext = utf8Bytes(JSON.stringify(messageObj));
    var ciphertext = chacha20Xor(plaintext, nonce, _encKey);
    var mac = hmacSha256Bytes(_macKey, nonce.concat(ciphertext));
    return JSON.stringify({
      type: 'secure',
      alg: 'CHACHA20-HMAC-SHA256',
      nonce: b64urlEncode(nonce),
      ciphertext: b64urlEncode(ciphertext),
      mac: b64urlEncode(mac)
    });
  }

  function decryptMessage(rawText) {
    var envelope = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
    if (!envelope || envelope.type !== 'secure') throw new Error('message is not encrypted');
    var nonce = b64urlDecode(envelope.nonce || '');
    var ciphertext = b64urlDecode(envelope.ciphertext || '');
    var mac = b64urlDecode(envelope.mac || '');
    var expected = hmacSha256Bytes(_macKey, nonce.concat(ciphertext));
    if (expected.length !== mac.length) throw new Error('message authentication failed');
    var diff = 0;
    for (var i = 0; i < expected.length; i++) diff |= (expected[i] ^ mac[i]);
    if (diff !== 0) throw new Error('message authentication failed');
    var plain = chacha20Xor(ciphertext, nonce, _encKey);
    return JSON.parse(bytesToUtf8(plain));
  }

  function urlEncode(str) {
    return encodeURIComponent(String(str)).replace(/[!'()*]/g, function (c) {
      return '%' + c.charCodeAt(0).toString(16).toUpperCase();
    });
  }

  function buildWsUrl(wsHost, accountId, identifier) {
    var host = String(wsHost || 'wss://52etf.vip').replace(/\/+$/, '');
    var ts = String(Math.floor(Date.now() / 1000));
    var nonce = b64urlEncode(randomBytes(16));
    var signature = signHandshake(accountId, identifier, ts, nonce);
    return host + '/api/external-trading-accounts/ws?account_id=' + urlEncode(accountId) +
      '&identifier=' + urlEncode(identifier) +
      '&ts=' + ts + '&nonce=' + urlEncode(nonce) + '&signature=' + urlEncode(signature);
  }

  var api = {
    sha256Bytes: sha256Bytes,
    hmacSha256Bytes: hmacSha256Bytes,
    encryptMessage: encryptMessage,
    decryptMessage: decryptMessage,
    signHandshake: signHandshake,
    buildWsUrl: buildWsUrl,
    canonicalHandshakePayload: canonicalHandshakePayload
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ThsCrypto = api;
})(typeof window !== 'undefined' ? window : this);
