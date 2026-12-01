# 实时候选发现 v4：活跃候选驻留与公平轮转

日期：2026-12-02

## 目标

v3 的 group 轮转解决了覆盖公平性，但有两个实际缺陷：

1. 有真实 WS 逐笔、双侧活跃、短 episode 的组可能因为 FNV hash 顺序被推迟到 13-15 分钟后才再次订阅。
2. 每 30 秒重选会把仍在活跃的组取消再重连，造成连接抖动和发现延迟。

v4 只做一件事：**从同一个 discovery SQLite 的真实历史中推导有界 activity pin，让活跃组短期驻留；剩余槽位继续公平轮转。** 这不是新的收益模型，也不放宽任何成交假设。

## 数据来源与资格

`loadRealtimeActivitySignals(database, options)` 只读取同一个 discovery DB：

- `public_trades.local_received_at`：本机接收时间，窗口内真实逐笔计数。
- `public_trade_stream_events`：该 `venue + exchange_symbol` 必须存在 `watch_started`，且逐笔接收时间必须晚于首次订阅时间。这样混合库里的 REST 快照或历史行不会被当成实时 trade。
- `realtime_spread_episodes`：窗口内短 episode（默认 `duration_ms <= 30000`），且 `state != UNKNOWN_DUE_TO_GAP`、`trade_evidence in (BOTH_SIDES, ONE_SIDE)`；`UNKNOWN`/`NONE` 不加分。
- `realtime_candidate_events`：仅 `data_source = 'websocket_l2'` 且 payload `tradeEvidence = BOTH_SIDES` 的事件作为双侧活跃证据。

所有时间使用本机接收/观察时间；超过 `now + maxFutureSkewMs`（默认 5 秒）的未来行直接排除。没有历史数据或查询失败时，snapshot 为空，选择退化为 v3 轮转，不阻塞发现器。

## Pin 规则

- `--activity-pin-count` 默认 `0`，即完全保持 v3 行为；建议实盘研究使用 `2-4`。
- pin 资格必须来自真实 WS 逐笔：`lookbackTradeCount > 0` 且最后一笔在 pin TTL 内。
- 评分只使用活动证据，不使用 spread 大小：`tradeCount * 10 + bothVenuesActive * 50 + shortEpisode * 20 + bothSidesEvent * 5 + recency`。因此永久大价差但无成交不会进入 pin。
- pin 按分数排序，受 `topPerVenue` 和 `maxTotalSubscriptions` 硬限制。
- `pinTtlMs` 默认 240 秒；最后一笔真实逐笔超过 TTL 后该组自动释放。TTL 不是永久 pin，也不会续期旧的 `OPEN` episode。
- 剩余组从排除 pin 后的 hash 轮转池中按 `rotationOffset` 选择，`nextOffset` 只按实际选中的 rotating group 前进，保证非 pin 组仍公平覆盖。

## 交易流与 episode 语义

- `RealtimeTradeStreamManager.sync()` 只接收完整 group；selection 变化时显式取消离场 market，未变化 subscription 不重建（`subscriptionsStarted` 不增加）。
- pin 只影响 L2 订阅选择，不修改 `SpreadEpisodeTracker`。数据 gap 仍然关闭为 `UNKNOWN_DUE_TO_GAP`，不会因为 pinned 而继续 `OPEN`。
- trade evidence 为 `UNKNOWN` 的 stream 不会被当成“零成交”，也不会贡献 pin。

## CLI

```powershell
npx tsx scripts/discover-realtime-candidates.ts `
  --venues gateio,bitget,kucoin `
  --top-per-venue 30 --max-total 60 `
  --min-volume-usd 10 --max-volume-usd 20000000 `
  --priority-bases '' --rotation-start 0 `
  --reselect-ms 30000 --eval-ms 1000 `
  --taker-fee-bps gateio=2.97,bitget=2,kucoin=10 `
  --activity-pin-count 3 --activity-window-ms 180000 `
  --activity-pin-ttl-ms 240000 --activity-short-episode-ms 30000 `
  --duration-ms 180000 `
  --db data/ticks/realtime-discovery-v4.sqlite `
  --jsonl data/ticks/realtime-discovery-v4.jsonl `
  --proxy socks5://127.0.0.1:10808
```

每轮 `subscriptions_selected` 输出：

- `activity.pinLimit`、`pinnedGroupCount`、`pinnedMarketCount`
- `activity.pins[]`：`base`、`score`、`reasons`、`tradeCount`、`buyAggressorTradeCount`、`sellAggressorTradeCount`、`venuesWithTrades`、`ageMs`、`expiresAt`
- `activity.rotatingGroupCount`、`rotatingMarketCount`、`rotatingSelectableGroupCount`
- `activity.estimatedRotatingFullRotationRounds/Ms`
- `pinChanges.added/retained/released`

不传 `--activity-pin-count` 时上述字段不输出，行为与 v3 一致。

## v3 历史 fixture 验证

用 `data/ticks/realtime-discovery-v3-20261202-0020.sqlite` 的 281 笔真实逐笔、124 个事件、52 个 episode 做 selector fixture（不是新的实盘结果）：

- pin limit 3，`pinTtlMs=240000`、`windowMs=180000`。
- 命中 `WLFI`：111 笔（Gate 67 + Bitget 44），双边，24 个短 episode，51 个 BOTH_SIDES 事件。
- 命中 `ANTFUN`：21 笔（Gate 12 + KuCoin 9），双边，1 个短 episode。
- 命中 `RAVE`：20 笔（Bitget 7 + KuCoin 13），双边。
- `GPS`、`NATIX` 留在 rotating 槽位，没有被大价差误导。

## 真实 v4 公共烟测

命令参数：Gate/Bitget/KuCoin，`--max-total 60`、`--top-per-venue 30`、`--reselect-ms 30000`、`--activity-pin-count 3`，运行 182.955 秒。

- 全市场：`verifiedGroupCount = 4782`，`subscribableGroupCount = 666`，4 次 selection，累计 `booksReceived = 42389`、`evaluations = 15502`。
- 真实公共逐笔：764 笔、50 个 symbol；Gate 475/17、Bitget 127/14、KuCoin 162/19。
- 事件：139 个；episode：46 个（CLOSED 33、OPEN 1、ROTATED_OUT 8、UNKNOWN_DUE_TO_GAP 4）；BOTH_SIDES 37、ONE_SIDE 2、NONE 6、UNKNOWN 1。
- pin 汇总：3 轮有 pin，`uniquePinnedGroups = 4`，`pinSelections = 9`，`retainedTransitions = 5`，`releasedTransitions = 1`。
- 第 1 轮：pin 0，24 groups / 59 markets，rotation 0 → 24。
- 第 2 轮：pin 3（WLFI eth 64 笔 + 3 short episodes、CASHCAT 73 笔、WLFI bsc 26 笔），pin markets 7，rotating 22 groups / 53 markets，rotation 24 → 46。
- 第 3 轮：pin 3（HANA 221 笔、WLFI 144 笔 + 14 short episodes、WLFI 86 笔），新增 HANA、释放 CASHCAT，rotating 21 groups / 52 markets，rotation 46 → 67。
- 第 4 轮：同一组 pin 全部保留，rotating 21 groups / 52 markets，rotation 67 → 88；`estimatedRotatingFullRotationMs` 约 960 秒。
- trade stream 同步：`subscriptionsStarted = 164`，`watch_stopped_by_selection = 159`，first batch 超时 144（多数为静默流）；UNKNOWN 只作为未知证据，不贡献 pin。

结论：v4 能在真实公共流里把 WLFI/HANA/CASHCAT 这类有逐笔活动的组驻留，并把非活跃组继续轮转；但这只是**发现延迟和覆盖**改进，不是成交或收益证明。

## 明确限制

- activity pin 只减少“活跃组再次被发现的延迟”，不等于成交概率、排队位置、滑点或正收益。
- 当前没有 maker queue position、真实 FOK 成交、库存账本或链上确认；不能把 L2/逐笔事件直接当利润。
- 本版不访问私有 API、不读取余额、不下单、不改实盘进程。
