'use strict';
const assert = require('assert');
const SelMod = require('../js/selectors.js');
const FlowMod = require('../js/ths_flow.js');
const { pure, createFlow } = FlowMod;
const Sel = SelMod.makeSelectors('com.hexin.plat.android');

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

function makeMemStore() {
  const m = {};
  return { getItem: k => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: k => { delete m[k]; } };
}

/**
 * Scriptable mock bridge that simulates THS pages/dialogs.
 * behavior hooks:
 *   sellableText: string (e.g. '可卖1000股')
 *   fiveDesc: string
 *   defaultPrice: string
 *   afterSubmit: 'success' | 'broker_error' | 'dialog_mismatch' | 'no_prompt' | 'immediate_error' | 'confirm_click_throw'
 */
function makeMockBridge(behavior) {
  const b = Object.assign({
    sellableText: '可买10000股',
    fiveDesc: '1.296 1.295 1.294 1.293 1.292 1.291 1.290 1.289 1.288 1.287',
    defaultPrice: '1.291',
    afterSubmit: 'success'
  }, behavior || {});

  const texts = {
    [Sel.RID + 'auto_stockcode']: '510300',
    [Sel.RID + 'stockname']: '股票名称',
    qty: '100',
    price: '1.291',
    [Sel.RID + 'couldbuy']: b.sellableText,
    [Sel.RID + 'five_buy_sale']: b.fiveDesc
  };

  let uiState = 'other'; // 'form' | 'confirm' | 'prompt'
  let currentSide = 'BUY';
  const events = { clicks: [], setTexts: [], cancels: 0, submits: 0 };

  function nodeForReq(req) {
    if (req.parent && req.parent.resourceId === Sel.RID + 'stockvolume') return { text: texts.qty, windowId: 0 };
    if (req.parent && req.parent.resourceId === Sel.RID + 'stockprice') return { text: texts.price, windowId: 0 };
    if (req.resourceId === Sel.RID + 'auto_stockcode') return { text: texts[Sel.RID + 'auto_stockcode'], windowId: 0 };
    if (req.resourceId === Sel.RID + 'stockname') return { text: texts[Sel.RID + 'stockname'], windowId: 0 };
    if (req.resourceId === Sel.RID + 'couldbuy') return { text: b.sellableText, windowId: 0 };
    if (req.resourceId === Sel.RID + 'five_buy_sale') return { text: '', contentDescription: b.fiveDesc, windowId: 0 };
    if (req.resourceId === Sel.RID + 'stockvolume') return { text: texts.qty, windowId: 0 };
    if (req.parent && req.parent.resourceId === Sel.RID + 'stockprice') return { text: texts.price, windowId: 0 };
    if (req.resourceId === Sel.RID + 'stockprice') return { text: texts.price, windowId: 0 };
    if (req.resourceId === Sel.RID + 'stockvolume') return { text: texts.qty, windowId: 0 };
    return null;
  }

  const mock = {
    events,
    log: () => {},
    wait: () => Promise.resolve(true),
    launchApp: () => { uiState = 'form'; return Promise.resolve({ ok: true }); },
    dump: () => Promise.resolve({ ok: true, nodes: b.weituoNodes || [] }),
    setTextAndVerify: function (sel, value, label) {
      events.setTexts.push({ label, value: String(value) });
      if (sel.resourceId === Sel.RID + 'auto_stockcode') texts[Sel.RID + 'auto_stockcode'] = String(value);
      else if (sel.parent && sel.parent.resourceId === Sel.RID + 'stockprice') texts.price = String(value);
      else if (sel.parent && sel.parent.resourceId === Sel.RID + 'stockvolume') texts.qty = String(value);
      return Promise.resolve(String(value));
    },
    enqueueUI: (label, fn) => Promise.resolve().then(fn),
    apiCall: function (req, label) {
      if (req.action === 'query') {
        // Order form submit button presence
        if (req.text === '^买\\s*入$' || req.text === '^卖\\s*出$') {
          if (uiState === 'form') return Promise.resolve({ ok: true, node: { text: currentSide === 'BUY' ? '买 入' : '卖 出' } });
          return Promise.reject(new Error('NOT_FOUND'));
        }
        if (req.resourceId === Sel.RID + 'ok_btn' && uiState === 'confirm') return Promise.resolve({ ok: true, node: { text: '确认买入', windowId: 99 } });
        if (req.resourceId === Sel.RID + 'stock_code_value' && uiState === 'confirm') return Promise.resolve({ ok: true, node: { text: texts[Sel.RID + 'auto_stockcode'] } });
        if (req.resourceId === Sel.RID + 'number_value' && uiState === 'confirm') {
          const t = b.dialogQtyOverride || texts.qty;
          return Promise.resolve({ ok: true, node: { text: t } });
        }
        if (req.resourceId === Sel.RID + 'price_value' && uiState === 'confirm') return Promise.resolve({ ok: true, node: { text: b.dialogPriceOverride || texts.price } });
        if (req.resourceId === Sel.RID + 'cancel_btn' && uiState === 'confirm') return Promise.resolve({ ok: true, node: { text: '取消', windowId: 99 } });
        if (req.resourceId === Sel.RID + 'prompt_content' && uiState === 'prompt') return Promise.resolve({ ok: true, node: { text: b.promptText || '', windowId: 101 } });
        const n = nodeForReq(req);
        if (n && uiState !== 'confirm' && uiState !== 'prompt') return Promise.resolve({ ok: true, node: n });
        return Promise.reject(new Error('NODE_NOT_FOUND'));
      }
      return Promise.resolve({ ok: true, performed: true });
    },
    tryCall: function (req, label) {
      if (req.action === 'query') {
        return mock.apiCall(req, label).catch(() => ({ ok: false }));
      }
      if (req.resourceId === Sel.RID + 'weituo') { uiState = 'form'; return Promise.resolve({ ok: true }); }
      if (req.resourceId === Sel.RID + 'stockname' && (req.action === 'tap' || req.action === 'click')) {
        texts[Sel.RID + 'stockname'] = b.stockName || '沪深300ETF华泰柏瑞';
        texts[Sel.RID + 'couldbuy'] = currentSide === 'SELL' ? b.sellableText : '可买10000股';
        uiState = 'form';
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    }
  };
  // Track side selection and submit transitions via apiCall on click/tap
  const origApi = mock.apiCall;
  mock.apiCall = function (req, label) {
    if (req.text === '^买\\s*入$' && req.action === 'click') { currentSide = 'BUY'; events.submits++; return doSubmit(); }
    if (req.text === '^卖\\s*出$' && req.action === 'click') { currentSide = 'SELL'; events.submits++; return doSubmit(); }
    if (req.resourceId === Sel.RID + 'ok_btn' && uiState === 'confirm' && req.action === 'click') {
      if (b.afterSubmit === 'confirm_click_throw') return Promise.reject(new Error('click timeout after click dispatched'));
      uiState = 'prompt';
      b.promptText = b.promptText || '委托编号：12345678\n您的委托已成功提交';
      return Promise.resolve({ ok: true, performed: true });
    }
    if (req.resourceId === Sel.RID + 'cancel_btn' && uiState === 'confirm' && req.action === 'click') {
      events.cancels++;
      uiState = 'form';
      return Promise.resolve({ ok: true });
    }
    if (req.resourceId === Sel.RID + 'ok_btn' && uiState === 'prompt' && req.action === 'click') {
      uiState = 'form';
      return Promise.resolve({ ok: true });
    }
    return origApi.call(mock, req, label);
  };

  function doSubmit() {
    if (b.afterSubmit === 'immediate_error') {
      uiState = 'prompt';
      b.promptText = '[120022][该功能禁止在目前系统状态下运行]';
      return Promise.resolve({ ok: true, performed: true });
    }
    uiState = 'confirm';
    return Promise.resolve({ ok: true, performed: true });
  }

  return mock;
}

function weituoFixtureRows() {
  // Build a realistic flat dump for one 委托 row.
  const y0 = 600;
  function n(rid, text, l, t, r, bt) {
    return { resourceId: Sel.RID + rid, text: text, boundsInScreen: [l, t, r, bt] };
  }
  return [
    n('result0', '沪深300ETF', 10, y0, 120, y0 + 40),
    n('result1', '09:45:12', 125, y0, 200, y0 + 40),
    n('result2', '1.291', 205, y0, 275, y0 + 40),
    n('result3', '1.292', 280, y0, 350, y0 + 40),
    n('first_tv', '500', 355, y0, 420, y0 + 40),
    n('second_tv', '200', 425, y0, 490, y0 + 40),
    n('result6', '买入', 495, y0, 555, y0 + 40),
    n('result7', '部成', 560, y0, 625, y0 + 40),
    n('chedan', '撤单', 630, y0, 700, y0 + 40)
  ];
}

async function run() {
  console.log('test_flow.js');

  await test('normalizeSymbol handles SH/SZ suffixes, prefixes, rejects BJ', () => {
    assert.strictEqual(pure.normalizeSymbol('600000.SH').clientSymbol, '600000.XSHG');
    assert.strictEqual(pure.normalizeSymbol('000001.SZ').clientSymbol, '000001.XSHE');
    assert.strictEqual(pure.normalizeSymbol('588000').apiSymbol, '588000.SH');
    assert.strictEqual(pure.normalizeSymbol('510300.XSHG').code6, '510300');
    assert.strictEqual(pure.normalizeSymbol('SZ.159915').apiSymbol, '159915.SZ');
    const bj = pure.normalizeSymbol('830799.BJ');
    assert.strictEqual(bj.ok, false);
    assert.strictEqual(bj.error_code, 'UNSUPPORTED_MARKET');
    assert.strictEqual(bj.retryable, false);
  });

  await test('priceTick & roundPriceToTick (BUY floor / SELL ceil)', () => {
    assert.strictEqual(pure.priceTick('588000'), 0.001);
    assert.strictEqual(pure.priceTick('600000'), 0.01);
    assert.strictEqual(pure.roundPriceToTick(1.2345, 'BUY', 0.001), 1.234);
    assert.strictEqual(pure.roundPriceToTick(1.2341, 'SELL', 0.001), 1.235);
    assert.strictEqual(pure.roundPriceToTick(10.126, 'BUY', 0.01), 10.12);
  });

  await test('parseFiveLevels + computeLimitPrice price_level and protection cap/floor', () => {
    const five = '1.296 1.295 1.294 1.293 1.292 1.291 1.290 1.289 1.288 1.287';
    const lv = pure.parseFiveLevels(five);
    assert.deepStrictEqual(lv.askLevels, [1.292, 1.293, 1.294, 1.295, 1.296]);
    assert.deepStrictEqual(lv.bidLevels, [1.291, 1.29, 1.289, 1.288, 1.287]);

    const explicit = pure.computeLimitPrice({ code6: '588000', side: 'BUY', limit_price: 1.2888 }, five, '1.291');
    assert.strictEqual(explicit.price, 1.288); // floored to tick for BUY

    const ask2 = pure.computeLimitPrice({ code6: '588000', side: 'BUY', price_level: 2 }, five, '1.291');
    assert.strictEqual(ask2.price, 1.293); // askLevels[1]

    const cap = pure.computeLimitPrice({ code6: '588000', side: 'BUY', limit_price: 1.5, protection_limit_price: 1.31 }, five, '1.291');
    assert.strictEqual(cap.price, 1.31);
    assert.ok(cap.priceSource.includes('capped_by_protection'));

    const floor = pure.computeLimitPrice({ code6: '588000', side: 'SELL', price_level: 0, protection_limit_price: 1.295 }, five, '1.291');
    // SELL price_level 0 -> bidLevels[0] = 1.291 -> floored to 1.295
    assert.strictEqual(floor.price, 1.295);
    assert.ok(floor.priceSource.includes('floored_by_protection'));
  });

  await test('classifyPrompt and mapThsStatus on real broker strings', () => {
    const err = pure.classifyPrompt('[120022][该功能禁止在目前系统状态下运行]\n[sys_status=6,en_sys_status=12,function_id=333002]');
    assert.strictEqual(err.kind, 'error');
    const ok = pure.classifyPrompt('委托编号：12345678\n您的委托已成功提交');
    assert.strictEqual(ok.kind, 'success');
    assert.strictEqual(ok.entrustNo, '12345678');
    assert.strictEqual(pure.mapThsStatus('部成'), '7');
    assert.strictEqual(pure.mapThsStatus('已成'), '8');
    assert.strictEqual(pure.mapThsStatus('已撤'), '6');
    assert.strictEqual(pure.mapThsStatus('废单'), '9');
    assert.strictEqual(pure.mapThsStatus('已报'), '2');
    assert.strictEqual(pure.parseSellable('可卖1,200股'), 1200);
  });

  await test('parseWeituoRows parses result columns and findMatchingRows', () => {
    const rows = pure.parseWeituoRows(weituoFixtureRows(), 'com.hexin.plat.android');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].qty, 500);
    assert.strictEqual(rows[0].filledQty, 200);
    assert.strictEqual(rows[0].sideText, '买入');
    assert.strictEqual(rows[0].rawStatus, '7');
    assert.ok(rows[0].chedanBounds);
    const matches = pure.findMatchingRows(rows, { side: 'BUY', qty: 500, price: 1.291, stockName: '沪深300ETF' });
    assert.strictEqual(matches.length, 1);
  });

  await test('Dry-run BUY fills price+qty and returns status DRY_RUN without submit click', async () => {
    const bridge = makeMockBridge();
    const flow = createFlow({ bridge, store: makeMemStore() });
    const res = await flow.placeOrderBatch({ orders: [{ client_order_id: 'cid-dry-1', symbol: '510300.SH', side: 'BUY', quantity: 200, limit_price: 1.288 }] }, { isDryRun: true });
    assert.strictEqual(res.orders.length, 1);
    const r = res.orders[0];
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'DRY_RUN');
    assert.strictEqual(r.dry_run, true);
    assert.strictEqual(r.client_order_id, 'cid-dry-1');
    assert.strictEqual(r.submitted_price, 1.288);
    assert.strictEqual(bridge.events.submits, 0, 'must not click submit in dry run');
    assert.deepStrictEqual(bridge.events.setTexts.slice(-2).map(x => x.value), ['1.288', '200']);
  });

  await test('SELL clips to sellable and fails without submitting when sellable=0', async () => {
    const bridge = makeMockBridge({ sellableText: '可卖300股' });
    const flow = createFlow({ bridge, store: makeMemStore() });
    const res = await flow.placeSingleLimitOrder({ client_order_id: 'cid-sell-1', symbol: '600000', side: 'SELL', quantity: 1000, limit_price: 10.5 }, { index: 0, isDryRun: true });
    assert.strictEqual(res.quantity, 300);
    assert.strictEqual(res.quantity_clipped, true);
    assert.strictEqual(bridge.events.setTexts.slice(-1)[0].value, '300');

    const bridge0 = makeMockBridge({ sellableText: '可卖0股' });
    const flow0 = createFlow({ bridge: bridge0, store: makeMemStore() });
    const r0 = await flow0.placeSingleLimitOrder({ client_order_id: 'cid-sell-0', symbol: '600000', side: 'SELL', quantity: 500, limit_price: 10.5 }, { index: 0, isDryRun: true });
    assert.strictEqual(r0.ok, false);
    assert.strictEqual(r0.error_code, 'INSUFFICIENT_SELLABLE');
    assert.strictEqual(r0.client_order_id, 'cid-sell-0');
    assert.strictEqual(bridge0.events.submits, 0);
  });

  await test('MARKET order and BJ symbol return NOT_SUPPORTED without touching UI submit', async () => {
    const bridge = makeMockBridge();
    const flow = createFlow({ bridge, store: makeMemStore() });
    const m = await flow.placeSingleLimitOrder({ client_order_id: 'm1', symbol: '600000.SH', side: 'BUY', order_type: 'MARKET', quantity: 100 }, { index: 0, isDryRun: false });
    assert.strictEqual(m.ok, false);
    assert.strictEqual(m.status, 'NOT_SUPPORTED');
    assert.strictEqual(m.error_code, 'UNSUPPORTED_ORDER_TYPE');
    const bj = await flow.placeSingleLimitOrder({ client_order_id: 'bj1', symbol: '430047.BJ', side: 'BUY', quantity: 100 }, { index: 0, isDryRun: false });
    assert.strictEqual(bj.status, 'NOT_SUPPORTED');
    assert.strictEqual(bj.error_code, 'UNSUPPORTED_MARKET');
    assert.strictEqual(bridge.events.submits, 0);
  });

  await test('Real BUY success prompt returns order_id, tracks order; poller emits trade_event before order_event', async () => {
    const nodes = weituoFixtureRows();
    // Match the order we will submit: stock name from mock pickStock, qty=100, price=1.291, filledQty=40, status 部成
    nodes.forEach(n => {
      if (n.resourceId === Sel.RID + 'result0') n.text = '沪深300ETF华泰柏瑞';
      if (n.resourceId === Sel.RID + 'first_tv') n.text = '100';
      if (n.resourceId === Sel.RID + 'second_tv') n.text = '40';
      if (n.resourceId === Sel.RID + 'result2') n.text = '1.291';
      if (n.resourceId === Sel.RID + 'result3') n.text = '1.290';
    });
    const bridge = makeMockBridge({ afterSubmit: 'success', promptText: '委托编号：998877\n委托成功', weituoNodes: nodes });
    const sent = [];
    const flow = createFlow({ bridge, store: makeMemStore(), sendWsEvent: e => sent.push(e) });
    const r = await flow.placeSingleLimitOrder({ client_order_id: 'cid-real-1', symbol: '510300.SH', side: 'BUY', quantity: 100, limit_price: 1.291 }, { index: 0, isDryRun: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.order_id, '998877');
    assert.strictEqual(r.entrust_no, '998877');
    assert.strictEqual(r.client_order_id, 'cid-real-1');
    assert.strictEqual(bridge.events.submits, 1);
    assert.strictEqual(flow.getTrackedList().length, 1);

    const syncRes = await flow.reconcileOrdersFromWeituo({ sendEvents: true });
    const summary = syncRes.report;
    assert.strictEqual(summary.matched, 1);
    assert.strictEqual(summary.trades, 1);
    const tradeIdx = sent.findIndex(e => e.type === 'trade_event');
    const orderIdx = sent.findIndex(e => e.type === 'order_event');
    assert.ok(tradeIdx >= 0, 'trade_event emitted');
    assert.ok(orderIdx > tradeIdx, 'order_event emitted after trade_event');
    const tr = sent[tradeIdx].trades[0];
    assert.strictEqual(tr.quantity, 40);
    assert.strictEqual(tr.price, 1.29);
    assert.strictEqual(tr.status, '7');
    assert.strictEqual(tr.client_order_id, 'cid-real-1');
    assert.strictEqual(tr.fill_key, 'THS:' + r.order_id + ':40');

    // Second poll with no new fills must not emit duplicate trade_event (dedup by reportedFilled).
    sent.length = 0;
    await flow.reconcileOrdersFromWeituo({ sendEvents: true });
    assert.strictEqual(sent.filter(e => e.type === 'trade_event').length, 0);
  });

  await test('Broker rejection prompt returns ok=false retryable=true with client_order_id', async () => {
    const bridge = makeMockBridge({ afterSubmit: 'success', promptText: '[120022][资金不足] 可用资金余额不足' });
    const flow = createFlow({ bridge, store: makeMemStore() });
    const r = await flow.placeSingleLimitOrder({ client_order_id: 'cid-rej-1', symbol: '600000.SH', side: 'BUY', quantity: 100, limit_price: 10 }, { index: 0, isDryRun: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error_code, 'BROKER_REJECTED');
    assert.strictEqual(r.retryable, true);
    assert.strictEqual(r.client_order_id, 'cid-rej-1');
    assert.strictEqual(r.raw_status, '9');
    assert.strictEqual(flow.getTrackedList().length, 0, 'rejected order must not be tracked as submitted');
  });

  await test('Confirm dialog qty mismatch auto-cancels dialog and returns retryable failure without submitting', async () => {
    const bridge = makeMockBridge({ dialogQtyOverride: '9999' });
    const flow = createFlow({ bridge, store: makeMemStore() });
    const r = await flow.placeSingleLimitOrder({ client_order_id: 'cid-mm-1', symbol: '600000.SH', side: 'BUY', quantity: 100, limit_price: 10 }, { index: 0, isDryRun: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error_code, 'DIALOG_MISMATCH');
    assert.strictEqual(r.client_order_id, 'cid-mm-1');
    assert.strictEqual(bridge.events.cancels, 1, 'clicked cancel on mismatch dialog');
    assert.strictEqual(bridge.events.submits, 1, 'submit clicked only once, never retried');
  });

  await test('Confirm button click exception is treated as uncertain submitted (prevents duplicate orders)', async () => {
    const bridge = makeMockBridge({ afterSubmit: 'confirm_click_throw' });
    const flow = createFlow({ bridge, store: makeMemStore() });
    const r = await flow.placeSingleLimitOrder({ client_order_id: 'cid-unc-1', symbol: '600000.SH', side: 'BUY', quantity: 100, limit_price: 10 }, { index: 0, isDryRun: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'SUCCESS');
    assert.strictEqual(r.client_order_id, 'cid-unc-1');
    assert.ok(r.order_id);
    assert.strictEqual(flow.getTrackedList().length, 1);
    assert.strictEqual(bridge.events.submits, 1);
  });

  if (!process.exitCode) console.log('test_flow.js PASSED (' + passed + ' tests)');
}

run();
