# auto_ui_ths — 手机同花顺自动交易桥（替代 PTrade 外网客户端）

由于券商禁用了 PTrade 环境的外网访问权限，`ptrade/ptrade_client.py` 无法再连接后端。
本目录把自动交易客户端迁移到 Android 手机上的 **AutoUI Bridge** App（`com.autoui.bridge`，内嵌 `js_bridge` 无障碍 WebView）中运行，直接驱动同花顺手机版（`com.hexin.plat.android`）下单。

线上地址：**https://52etf.vip/ths/ptrade_client**

## 当前支持范围

- 仅支持 **A 股买入（BUY）/ 卖出（SELL）限价单（LIMIT）**。
- 不支持市价单（返回 `NOT_SUPPORTED` / `UNSUPPORTED_ORDER_TYPE`），不支持北交所标的（返回 `NOT_SUPPORTED` / `UNSUPPORTED_MARKET`，`retryable=false`）。
- 科创板买入校验最低 200 股；零股卖出须等于全部可卖。
- 后端指令支持：
  - `place_orders`（按页序串行执行；批量预留 52s 预算，避免后端执行器 60s 超时后重复报单；排队超 40s 未执行整批拒绝）
  - `cancel_orders`（在本地跟踪记录中找到对应订单，到「委托」列表匹配活动委托行点击撤单并确认；15s 预算保护）
  - `get_today_orders`（读取同花顺当日「委托」页）
  - `get_quotes` / `get_positions` / `get_assets` / `get_account_snapshot` 等行情/资产指令暂不支持，返回 `ok=false`（行情仍由后端原有 Tushare/Longport/Hub 报价链路提供）。
- 委托状态与成交回报：页面空闲时约每 25 秒读取一次同花顺「委托」列表，匹配本地已跟踪订单后推送 `order_event` 与 `trade_event`（成交增量计算 + 确定性 `fill_key` 防重复入账）。

## 后端零改动原理

- 复用后端已有的反向 WebSocket `/api/external-trading-accounts/ws`。
- 传输身份 `account_id = ptrade-bridge`（后端对此通道标识跳过普通 `account_id` 校验，直接按 `identifier` 查 `ExternalTradingAccount`），`identifier = GS66301027527`（生产已存在的 `PTrade-国盛实盘`，`id=2`）。因此**后端 Python 代码与数据库表结构均无需改动**。
- 默认 `wsHost = wss://52etf.vip`（与页面同源，实测公网网关对 `api.52etf.vip` 的转发异常不可用，`wss://52etf.vip` 稳定可用）。
- `js/crypto.js` 用纯 JS 实现 SHA-256 / HMAC-SHA256 / ChaCha20 / BigInt RSA-SHA256（PKCS#1 v1.5），与后端 `external_trading_crypto.py` 完全一致（有交叉测试与生产实测验证）。

## 页面使用与 AutoUI 配置

1. 在 AutoUI Bridge App 中把加载 URL 设为 `https://52etf.vip/ths/ptrade_client`。
2. 确保手机已开启 AutoUI 无障碍服务、前台桥接服务，并且同花顺已登录交易账户（资金密码 / 券商安全验证弹窗需人工处理，脚本绝不代填密码）。
   - **华为/EMUI 注意**：用 `adb shell am force-stop com.autoui.bridge` 强停 App 可能导致系统清空 `enabled_accessibility_services`（无障碍服务断绑）。修改 URL 尽量通过 AutoUI 界面保存/重载；若无障碍被关，可在系统「无障碍设置」中重新开启，或用 ADB 重新写入：
     `adb shell settings put secure enabled_accessibility_services com.autoui.bridge/com.autoui.bridge.AutoUiAccessibilityService && adb shell settings put secure accessibility_enabled 1`
   - 页面启动后会先等待 AutoUI 在 `onPageFinished` 注入 `auto_bridge.js`（`onUiAutoReady` 回调）再启动定时循环与 WS 自动连接；在此之前 `window.ui_auto_wait` 尚未挂载，不能调用立即返回的 Promise 空转。
3. 页面顶部「演练模式 (dryRun)」开关：
   - **默认开启（`dryRun=true`）**：完整执行代码选股、读可卖数量、五档/限价定价、填价格与数量、提交前复核，但**不点击**最终「买 入 / 卖 出」按钮，后端订单记录为 `DRY_RUN`。
   - 关闭（`dryRun=false`）后才会真实点击提交与「确认买入/确认卖出」。
   - 设置持久化在 `localStorage`（`auto_ui_ths_dryrun_v1`），支持 URL 参数覆盖并持久化：`?dryRun=0`（开实盘）或 `?dryRun=1`（开演练）。可用 `?autoconnect=1` 控制是否自动连 WS。

## 防重复报单安全设计（重要）

- 所有手机 UI 操作经 `bridge.enqueueUI` 串行排队，后台轮询不会与下单/撤单并发冲突。
- 后台等待一律使用原生 `window.ui_auto_wait(ms)`，绝不依赖 WebView 后台会被冻结/节流的 `setTimeout` / `setInterval`。
- 「买 入 / 卖 出」按钮与「确认买入 / 确认卖出」按钮**绝不自动重试**：
  - 确认弹窗的代码 / 数量 / 价格任一项与预期不符时，**自动点击取消**，返回可重试的 `FAILED`（未提交）。
  - 点击提交后未捕获确认弹窗、点击确认按钮阶段出现异常、或确认后未出现结果弹窗：一律按「结果不确定」处理，返回 `ok=true`（后端记为 `SUBMITTED`）并纳入本地跟踪，由后台轮询「委托」列表收敛真实状态，避免后端重试导致重复下单。
  - 明确收到券商拒绝/错误提示（如 `[120022]...` 或失败关键词）时，关闭弹窗并返回 `ok=false, status=FAILED, retryable=true, error_code=BROKER_REJECTED`。
- 定价优先级：显式 `limit_price`/`price` > `price_level` 对应五档盘口价 > 同花顺页面默认价；并受后端传入的 `protection_limit_price`（买封顶 / 卖保底）约束，按品种最小报价单位取整（ETF/基金 0.001，股票 0.01）。
- 卖出自动读取 `@couldbuy` 可卖数量：数量为 0 时不提交并返回 `INSUFFICIENT_SELLABLE`；请求数量超过可卖时裁剪到可卖数量并回填裁剪字段。

## 目录结构

```
auto_ui_ths/
  index.html          # 手机 WebView 客户端页面（部署到 /ths/ptrade_client/）
  js/
    crypto.js         # RSA / ChaCha20-HMAC / SHA-256 纯 JS 实现
    bridge.js         # js_bridge Promise 封装 + 串行 UI 任务队列 + setTextAndVerify
    selectors.js      # 已在国盛同花顺实机验证的无障碍选择器
    ths_flow.js       # 限价买卖状态机、撤单、委托页解析与成交/状态回报
    ws_client.js      # 反向 WebSocket 客户端（心跳、重连、指令分发、后台状态轮询）
    app.js            # 页面交互与生命周期
  tests/              # Node 单元与加密交叉测试（不发布到公网）
  README.md
```

## 测试

```bash
node auto_ui_ths/tests/test_crypto.js
node auto_ui_ths/tests/test_flow.js
node auto_ui_ths/tests/test_ws_client.js
```

`test_crypto.js` 会调用后端 `backend/src/core/services/external_trading_crypto.py`（纯 stdlib 模块，按文件路径直接加载，无 DB import 副作用）做双向加解密与签名交叉验证。

## 部署

`.github/workflows/deploy.yml` 中 `auto_ui_ths/**` 变更会触发 `deploy-frontend`：
- 先构建并替换 React 前端 `www/*`；
- 随后把 `index.html` 和 `js/` 解压到 `/home/quantd/quant_prod/www/ths/ptrade_client/`（保证前端重新部署不会把它抹掉）。

服务器 Caddy（`/home/quantd/quant_prod/Caddyfile`）已配置：

```
try_files {path} {path}/index.html /index.html
```

使无尾斜杠的 `/ths/ptrade_client` 也能直接命中目录下的 `index.html`。
