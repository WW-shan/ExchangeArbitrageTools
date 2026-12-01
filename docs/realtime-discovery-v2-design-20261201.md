# 实时候选发现 v2：有界组轮转 + 去固定优先

日期：2026-12-01

## 目标

停止让 `SPA/DRV/HOLD` 固定占满订阅槽位，也不能把 60 个订阅说成“实时监控全市场”。本版只做三件事：

1. 默认优先币列表为空；显式 `--priority-bases` 仍可保留为研究用参数。
2. 以“同一链 + 同一合约”为一个组，按组做有界公平轮转；订阅上限仍是硬限制。
3. CLI 输出真实覆盖报告：全市场 verified group 数、可订阅组数、本轮选中组数、被延迟组数、预计完整轮转时间。

## 设计

### 身份与组

- 只使用 `chain + address` 作为资产身份；`symbol` 本身永远不能把两个市场合并。
- `verifiedGroupCount`：当前三所市场中至少有一个 active USDT 市场且能解析出合约身份的去重 identity group 数。
- `subscribableGroupCount`：在 `min-volume-usd` / `max-volume-usd` 过滤后，至少出现在两个 venue 的组数。
- 单 venue 的 identity 只计入 verified universe，不进入可套利订阅。

### 有界轮转

- 先按合约组而不是按单市场排序；组内每个 venue 只取最优市场。
- 组的顺序使用稳定 FNV-1a hash 排序，再用 `rotationOffset` 做窗口旋转。
- 每组整体订阅：只有 2 个以上成员都拿得到订阅槽位时才加入本轮，避免一边订阅一边漏掉另一边。
- `topPerVenue` 是每所单轮订阅上限；`maxTotalSubscriptions` 是全局硬上限。两者都没有被删除。
- 每轮重选后 `nextOffset = (offset + selectedGroupCount) % subscribableGroupCount`，CLI 下一次重选自动推进。
- `estimatedFullRotationMs = ceil(subscribableGroupCount / selectedGroupCount) * reselectIntervalMs`，只是覆盖估算，不是实时监控承诺。

### 成交证据

- 当前 `CcxtCexAdapter` 没有公共 `watchTrades` 接口，发现器不会用 REST 轮询伪装成逐笔。
- 对每个 venue 写一条 `trade_stream_unsupported`，`details.tradeEvidence = MISSING_TRADE_EVIDENCE`。
- 这是“缺少成交证据”，不是“taker 不可能成交”，也不据此禁止 L2 事件。

## CLI

```powershell
npx tsx scripts/discover-realtime-candidates.ts `
  --venues gateio,bitget,kucoin `
  --top-per-venue 30 --max-total 60 `
  --min-volume-usd 10 --max-volume-usd 20000000 `
  --priority-bases '' --rotation-start 0 `
  --reselect-ms 30000 --eval-ms 1000 `
  --max-pair-skew-ms 1500 --max-book-age-ms 5000 --cooldown-ms 3000 `
  --min-net-bps 0 `
  --taker-fee-bps gateio=2.97,bitget=2,kucoin=10 `
  --depth 20 --rps 4 --duration-ms 180000 --market-timeout-ms 60000 `
  --db data/ticks/realtime-discovery-v2.sqlite `
  --jsonl data/ticks/realtime-discovery-v2.jsonl `
  --proxy socks5://127.0.0.1:10808
```

## 真实公共烟测（2026-12-01）

会话：`d49ec815-0003-40c2-b3ec-e241ac98c5be`

- 运行：约 `181.5s`，Gate/Bitget/KuCoin 公共 REST + WS，无私有 API、无下单。
- 市场加载：Gate `2135`、Bitget `3650`、KuCoin `974` 个市场。
- `verifiedGroupCount = 4782`（三所全部 active USDT 身份组；Gate+Bitget 早期扫描的 261 是较小范围，不等于本三所全量）。
- `subscribableGroupCount = 666`（经过最低成交量过滤后跨至少两所）。
- 第一轮：`59` 个市场、`24` 个组；`deferredGroupCount = 642`；`rotationOffset 0 -> 24`；`estimatedFullRotationMs = 840000`（约 14 分钟）。
- 第二轮：`59` 个市场、`25` 个组；`rotationOffset 24 -> 49`；`deferredGroupCount = 641`；`estimatedFullRotationMs = 810000`（约 13.5 分钟）。
- 第三轮：`60` 个市场、`25` 个组；`rotationOffset 49 -> 74`；`estimatedFullRotationMs = 810000`。
- 结束汇总：`subscriptionsStarted = 178`、`booksReceived = 45078`、`evaluations = 15058`、`eventsWritten = 36`、`duplicatesSuppressed = 78`。
- 事件覆盖 10 个 base：`SWARM` 10、`RAVE` 10、`GPS` 5、`WLFI` 5、`UNION` 3、`ANTFUN/HOLD/CYBER` 各 1。
- 拒绝原因：`book_unavailable 8598`、`below_min_net_bps 3254`、`pair_skew_exceeded 1190`、`stale_buy_book 1181`、`stale_sell_book 721`。
- `trade_stream_unsupported`：Gate/Bitget/KuCoin 各 1 条，均为 `MISSING_TRADE_EVIDENCE`。

## 已知限制

- 本轮没有真实公共逐笔，因此不能报告“有 trade 的候选”或成交概率；事件全部只是 L2 快照级机会。
- `RAVE`/`UNION` 等数百到两万 bps 的静态价差异常，优先视为待核验的永久错价或数据问题，不能据此宣称收益。
- 轮转只解决覆盖公平性，不证明任何一轮的机会可成交或可盈利。
- `watchTrades` 适配器实现是下一步，不应阻塞轮转和覆盖报告的交付。
