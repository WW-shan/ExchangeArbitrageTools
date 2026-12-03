# 单币库存循环回测：Gate.io ↔ Bitget

日期：2026-11-21
性质：只读历史回测，不发单、不提币、不改实盘配置。

## 结论

先回答最关键的问题：**旧结果里的 `+6.39 USDT / 23 次循环` 不能当作真实账户收益。**
那是固定 notional 的 bps 模型，没有逐所 base/quote 账本，也没有把初始 base 库存的
市价波动算进账户 PnL。

最终执行器对齐的候选是：

1. 标的：**ALIGN/USDT**。
2. 场所与主方向：**Gate.io 买入 → Bitget 卖出**。
3. 普通入场最低净边际：**150 bps**。
4. 恢复腿下限：**-50 bps**；入场净边际与恢复净边际之和在发单前必须
   `>= 100 bps`。
5. 仓位：**按两侧实际可用余额撮合**；买所 quote 和卖所 base 取较小可成交规模，
   不设 14 USDT 固定上限。
6. 最大持有：**4 小时**。

34 天、5 分钟、按余额撮合、150 bps 的历史库存账本结果：

| 指标                         |                     结果 |
| ---------------------------- | -----------------------: |
| 入场信号 / 完成循环          |                    7 / 7 |
| 完成率 / open / expired      |             100% / 0 / 0 |
| 价差捕获                     |             +3.1882 USDT |
| 交易手续费                   |              0.2305 USDT |
| 账户 PnL（含 base 价格变化） |             -1.5626 USDT |
| 最大未恢复 base              |              0.0050 USDT |
| 中位 / p90 恢复时间          |             15 / 45 分钟 |
| 数据覆盖                     | Gate 100% / Bitget 83.6% |

137、140、150 bps 在这段离散历史样本里都得到同样的 7 次循环，因此最终选择
150 bps：它没有牺牲本次 5 分钟样本的完成率，但减少对低质量入场的暴露。

验证状态必须说清楚：**回测已经完成，策略没有通过。** 5 分钟主样本有干净的库存
闭环和正的价差捕获，但账户 PnL 为负；7 天时序留出仍为负；1 分钟粒度还出现了未恢复
库存。因此当前证据不足以支持 live，也不足以宣称稳定盈利。

| 检查             | 样本            | 150 bps 结果                                    | 结论           |
| ---------------- | --------------- | ----------------------------------------------- | -------------- |
| 主方向主样本     | 34 天 / 5 分钟  | 7/7 完成，价差 +3.1882，账户 -1.5626 USDT       | clean，但亏钱  |
| 固定规则时序留出 | 最近 7 天 / 5m  | 3/3 完成，价差 +0.9034，账户 -1.9174 USDT       | clean，但亏钱  |
| 粒度敏感性       | 34 天 / 15 分钟 | 4/4 完成，价差 +2.4570，账户 -2.2201 USDT       | clean，但亏钱  |
| 粒度敏感性       | 最近 6 天 / 1m  | 8/9 完成，1 open，未对冲 base 约 11.8182 USDT   | 不 clean，失败 |
| 反向主方向       | 34 天 / 5 分钟  | 0/1 完成，1 expired，未恢复 base 约 9.2459 USDT | 失败           |

报告层的 `inventoryRecommendable` 也已收紧为 fail-closed：必须 clean、达到最小循环数，
且 `accountPnlUsd > 0`。因此当前 34 天 5 分钟 artifact 的 `inventoryRecommendable=[]`、
`inventoryBest=null`；干净的价差闭环但账户亏钱，不再被标成“可推荐”。

7 天留出窗口是在同一轮探索后固定参数再回看的，不是严格盲测；严格样本外需要等未来
未参与选参的数据。它只能说明尾段稳定性，不能替代真正的前向验证。

完整 5 分钟样本的 7 笔完成循环只集中在 4 个交易日、两段行情簇：
2026-11-05 至 11-06 共 4 笔，2026-11-19 至 11-20 共 3 笔。`0.48 次/天` 是整段平均，
不是每天都有机会。

反向的 Bitget→Gate 150 bps 在同一窗口为 **0 次完成 / 1 次 expired**，模型末态仍留下
约 **9.2459 USDT** 的未恢复 base。因此不能把两个方向当成对称策略，也不能承诺自动
恢复一定发生。

策略收益和账户收益必须分开：

- `spreadCapturePnlUsd = +3.1882` 是低买高卖、扣除交易费后的价差捕获；
- `accountPnlUsd = -1.5626` 还包含持有 base 的价格变化；
- 不能把 base 上涨算成策略利润，也不能因为账户 PnL 为正就把价格 beta 当价差收益。

## 按实际余额全量撮合

这次不再用固定 14 USDT 名义额。新增口径：

- 买入腿最多花买所可用于该笔交易的 quote；
- 卖出腿最多卖卖所实际持有的 base；
- 两条腿只成交两边都能覆盖的数量；
- 恢复腿按实际缺口和可用余额撮合；
- 最终库存有多少保留多少，不做强制清零。

这避免两个错误：把买所 quote 能买多少误当成卖所全部持仓，以及用固定 14U 强行截断
真实库存。

全量撮合不能消除方向性风险。买所 quote 不足时，卖所多出的 base 不能被“全仓卖出”；
否则会变成没有对应买入腿的单边裸露。实际多出来的 base 必须在下一轮恢复或人工对冲。
因此固定上限虽然去掉了，但仓位仍受**两边真实余额的较小值**约束。

## 回测到底怎么算

### 1. 信号和成交价

- 当前 K 线收盘价只用于产生信号。
- 成交使用下一根 K 线开盘价。
- 开盘价再施加每边 `10 bps 额外滑点 + 2 bps 安全缓冲`：

```text
buy_price  = raw_buy_open  * (1 + 12/10000)
sell_price = raw_sell_open * (1 - 12/10000)
```

因此一次两腿交易的净边际是：

```text
pair_net_bps =
  (sell_price / buy_price - 1) * 10000
  - buy_fee_bps
  - sell_fee_bps
```

不是“原始价差减一次 12 bps”。旧库存模型确实少扣了一次价格缓冲，已经修正。

### 2. 交易手续费

最终执行器对齐回测读取 `config/align-spread.toml`：

| 场所    |          配置中的有效 taker fee |
| ------- | ------------------------------: |
| Gate.io | 2.97 bps（9.9 bps gross × 30%） |
| Bitget  |   10 bps（该 profile 没有返佣） |

`config/live-rotation.toml` 另有 Bitget 80% 返佣后的 2 bps 口径；本次没有切换成更乐观的
live 口径，所以 Bitget 按 10 bps 计算是保守的。

库存账本当前假设：

```text
买入手续费扣 base
卖出手续费扣 quote
```

这不是“所有账户永远如此”的事实，而是当前模型对已观察成交的假设。真实账户必须用
逐笔订单的 fee currency 和余额 delta 再核一次；如果实际是混合扣费，回测需要改模型，
不能把这个假设当成已证明。

### 3. 提币费、最小提币额、到账延迟

transfer 模式只有同时拿到以下信息才会生成：

- base 提币费；
- quote 提币费；
- 两边路径的提币/到账最小额；
- 配置的到账延迟。

执行时按实际余额扣减：

```text
received = sent - withdraw_fee
```

并且在发送前检查 `minWithdrawAmount`，到账后检查 `depositMinAmount`。延迟未到不会执行转账。

但这轮最终候选 **A8 实际只跑 reverse 模式**：

- A8 的 Bitget→Gate base 提币费已知，最小额约 3298 A8；
- 14 USDT 对应的 seed base 约 2979 A8，低于最小提币额；
- Gate→Bitget USDT 提币费当前没有公开值，无法构造完整费用计划。

因此不能声称“A8 的提币恢复成本已经算清”。它能回测的是反向成交恢复库存；如果反向
机会一直不出现，当前模型会记为未恢复/过期，而不是假装提币成功。

ALIGN 也一样：Gate→Bitget ALIGN 提币费未知，所以 transfer 模式 fail-closed，不会被
当作零费用路径。

### 4. 库存账本和完成条件

每个交易所单独维护 `{base, quote}`：

```text
buy grossBase:
  base  += grossBase - feeBase
  quote -= grossBase * price + feeQuote

sell grossBase:
  base  -= grossBase
  quote += grossBase * price - feeQuote
```

一次循环只有在以下条件同时满足时才计入 completed：

- 入场腿和恢复腿都已成交；
- 卖方交易所的 base 库存恢复到初始库存附近；
- 买方交易所剩余 base 的 USD 价值 <= `max-unhedged-base-usd`；
- 卖方 base 缺口和全账户 base 残差也都不超过该 dust 阈值；
- 实际价差净收益 >= `min-cycle-net-bps`；
- 没有未恢复的 open/expired 库存。

`min-cycle-net-bps` 现在是**恢复前门槛**：

```text
entry_net_bps + recovery_net_bps >= min_cycle_net_bps
```

不达标时不执行恢复腿。旧逻辑是成交后才判断，导致低质量恢复先改库存、再被丢弃，已经修正。

### 5. 两种 PnL 必须分开看

- `spreadCapturePnlUsd`：完成循环的价差捕获，按最终匹配 mark 估值。
- `accountPnlUsd`：从初始库存 mark 到最终 mark 的真实账户 PnL，包含 base 价格波动。
- `spreadReturnOnInventoryBps`：价差捕获 / 初始双边库存价值。
- `returnOnInventoryBps`：账户 PnL / 初始双边库存价值。

初始库存是**预置状态**：

```text
买方交易所：quote
卖方交易所：base
```

回测没有把这笔 seed base 的首次购买成本算进去。若从 USDT 现建仓，必须另外扣 seed 的
买入手续费、滑点和冲击成本。

## A8 结果

### 34 天、5 分钟、Bitget→Gate、最低 200 bps

```text
对齐样本：          8,186 根（约 31.23 天）
循环频率：          0.384 次/天
完成循环：          12
完成率：            100%
初始双边库存：      28.2068 USDT
交易手续费：        0.3502 USDT
提币费：            0 USDT（reverse，不提币）
价差捕获：          +4.1133 USDT = +1458.3 bps
账户 PnL：          -0.7543 USDT = -267.3 bps
中位恢复时间：      15 分钟
p90 恢复时间：      60 分钟
最大库存暴露：      2 小时
最终 base dust：    约 0.003 USDT
```

账户 PnL 为负不是账本算错，而是 A8 的 base 在这段窗口里下跌；价差赚了 4.11 USDT，
持有 base 的价格损失更大。

| 窗口           | 方向/门槛       | 完成循环 | 完成率 | 价差 bps | 账户 bps | 交易费 | 数据覆盖                  |
| -------------- | --------------- | -------: | -----: | -------: | -------: | -----: | ------------------------- |
| 34d 5m         | Bitget→Gate 200 |       12 |   100% |  +1457.4 |   -267.3 | 0.3502 | Gate 100% / Bitget 83.6%  |
| 10-21→11-07 5m | Bitget→Gate 200 |        3 |   100% |   +342.7 |  -1016.7 | 0.0951 | Gate 100% / Bitget 83.58% |
| 11-02→11-19 5m | Bitget→Gate 200 |       10 |   100% |  +1399.3 |   +226.5 | 0.3343 | Gate 100% / Bitget 99.9%  |
| 最近 6 天 1m   | Gate→Bitget 200 |        4 |   100% |   +929.1 |   +345.2 | 0.1481 | Gate 100% / Bitget 99.91% |
| 最近 6 天 1m   | Bitget→Gate 200 |        2 |   100% |   +450.1 |   -159.5 | 0.0724 | Gate 100% / Bitget 99.91% |

这组结果说明：

- 价差捕获在三段 5 分钟窗口和最近 1 分钟窗口均为正；
- 账户 PnL 方向取决于 base 行情，不能保证；
- 方向也会随窗口变化，不能用“永远只做一个方向”掩盖风险；
- 5 分钟 Bitget 历史只有 83.6% 的精确对齐覆盖，不能称为完整历史。

## ALIGN 执行器对齐结果

旧文档中的 `100 bps / 23 cycles / +6.39 USDT` 来自固定 notional 的 bps 模型。
artifact 对同一 bps 模型的逐门槛结果是：

| 门槛 | 完成循环 | `totalNetPnlUsd` |
| ---: | -------: | ---------------: |
|  137 |       15 |   +5.544566 USDT |
|  140 |       14 |   +5.382597 USDT |
|  150 |       11 |   +4.727551 USDT |

此前文档把“150 bps 的 11 次”和“137 bps 的 +5.5446”混在了一起，这里按 artifact
实数修正。即使修正后，这张表也只是价差估计，不是账户 PnL。

库存账本才是最终判据。34 天、5 分钟、反向成交恢复：

| 方向/门槛       | 完成循环 | 完成率 |     价差捕获 |     账户 PnL | 交易费 | open | expired | 结果   |
| --------------- | -------: | -----: | -----------: | -----------: | -----: | ---: | ------: | ------ |
| Gate→Bitget 137 |        7 |   100% | +3.1882 USDT | -1.5626 USDT | 0.2305 |    0 |       0 | clean  |
| Gate→Bitget 140 |        7 |   100% | +3.1882 USDT | -1.5626 USDT | 0.2305 |    0 |       0 | clean  |
| Gate→Bitget 150 |        7 |   100% | +3.1882 USDT | -1.5626 USDT | 0.2305 |    0 |       0 | clean  |
| Bitget→Gate 150 |        0 |     0% | +0.3202 USDT | -4.4228 USDT | 0.0158 |    0 |       1 | 未恢复 |

Gate→Bitget 的 7 次循环最终残差为：

```text
未恢复 base：              0.005035 USDT
卖所 base 缺口：           0.000026 USDT
全账户 base 残差：         0.005009 USDT
最大库存暴露时间：         45 分钟
```

Bitget 历史覆盖只有 83.6%，所以“0 expired”是这段可对齐样本上的结果，不是对缺失
16.4% 历史的无风险补全。真实盘口、部分成交、FOK 失败和 fee currency 仍需前向验证。

### 7 笔交易账本复算

从初始余额开始、按 artifact 中的每一笔 fill 顺序重放，7 次的
`balancesAtEntry`、`balancesAfter` 和最终余额都逐字段一致；按 fill 重建的手续费为
`0.2305221999959876 USDT`，与 artifact 完全一致。

逐笔 `cyclePnlUsd` 按各自恢复时的 mark price 计价，合计为
`3.1913735010954283 USDT`；总 `spreadCapturePnlUsd` 则统一按窗口末 mark price 计价，
为 `3.18819615400189 USDT`。把全部余额变化统一按末价重估后，正好得到后者。差额
`0.003177347 USDT` 来自约 0.005 USDT 的残留 base 在各次恢复时与窗口末 mark 的价格差，
不是手续费遗漏，也不是余额重放错误。

账户 PnL 的价格分解同样闭合：

```text
初始 base = 3163 ALIGN
初始 mark P0 = 0.004429
最终 mark P1 = 0.002927
价差捕获（按 P1）             = +3.188196154 USDT
初始 base 的价格变化 B0*(P1-P0) = -4.750826000 USDT
账户 PnL                       = -1.562629846 USDT
```

这里的价差捕获已经包含最终 base 残差的估值；`accountPnlUsd` 再叠加初始 base 从 P0
到 P1 的价格 beta。`maxDrawdownUsd=0` 只表示 7 笔已完成循环的逐笔 PnL 没有负值，
不是持有期间的逐分钟 mark-to-market 最大回撤。

### 留出和粒度敏感性

**最近 7 天 / 5 分钟（固定 150 bps，非盲测）**

```text
精确对齐：          2,015 根
数据覆盖：          Gate 100.00% / Bitget 99.95%
入场 / 完成：       3 / 3
open / expired：    0 / 0
价差捕获：          +0.903406 USDT = +319.53 bps
账户 PnL：          -1.917357 USDT = -678.16 bps
交易手续费：        0.099229 USDT
中位 / p90 恢复：   15 / 20 分钟
最大库存暴露：      20 分钟
残差 base：         约 0.0076 USDT
```

**34 天 / 15 分钟（同窗口粒度敏感性）**

150 bps 为 4/4 完成、价差 `+2.456954 USDT`、账户 `-2.220098 USDT`、交易费
`0.123414 USDT`；中位恢复 15 分钟、p90 45 分钟。Bitget 覆盖率只有 75.46%，而且
137/140 bps 会得到 5 次完成循环，不能把 15 分钟和 5 分钟结果视为相同策略。

**最近 6 天 / 1 分钟（关键反证）**

Gate→Bitget、150 bps：9 次入场、8 次完成、1 次 open；虽然在窗口末 mark 下账户 PnL
表面为 `+0.054926 USDT`，但未对冲 base 约 `11.818246 USDT`，`clean=false`，不能把这
个未完成库存当成利润。137/140 bps：8 次入场、7 次完成、1 次 expired，同样不 clean。
Bitget→Gate 只有 1 次干净循环，样本太小。

结论是：5 分钟与 15 分钟在本窗口表现较好，但 1 分钟粒度出现未恢复库存，说明策略
对采样粒度、恢复机会和持仓窗口敏感。不能用 5 分钟结果外推所有执行频率。

`data/backtest-cycle-align-holdout-7d-5m.json`、`data/backtest-cycle-align-15m-34d.json`
和 `data/backtest-cycle-align-holdout-6d-1m.json` 是本轮诊断 artifact；`data/` 默认不入库。

## WEEX

本轮用 Gate.io + WEEX 的 1 分钟 6 天数据检查 RAVE、CHIP、PTB、GMT、FTRB、BAY、
ANTFUN、RNBW、LIT：

- Gate 覆盖约 100%；
- WEEX 覆盖大多只有 **1.17%**，PTB 也只有 **3.48%**；
- 没有任何至少 2 次 clean completed cycle 的候选。

因此 WEEX 大价差不能因为数字大就进入推荐。没有历史覆盖、没有可重复反向恢复时，
只能算“看到的报价”，不能算“可回测的机会”。

## 仍未算清的部分

这次已经把交易费和库存账本补上，但不能说全部算清：

1. **OHLCV 不是盘口。** 10 bps 滑点是假设，不是用历史 L2 深度算出的。
2. **未模拟部分成交、腿风险、排队和冻结盘口。**
3. **Bitget 5 分钟覆盖 83.6%。** 缺失区间没有被当作无风险。
4. **A8/ALIGN 的 transfer 模式不可用。** 缺少必要路径费用时模型直接跳过，不会当 0。
5. **手续费币种假设。** 买入扣 base、卖出扣 quote 仍需逐笔账户验证。
6. **返佣到账时点未建模。** 最终 profile 对 Bitget 使用 10 bps，已经偏保守。
7. **seed 成本未模拟。** 回测假设 base 已预置；真实建仓另算。
8. **base 价格风险未对冲。** 所以 `spreadCapturePnlUsd` 和 `accountPnlUsd` 必须同时报告。
9. **没有严格盲测样本外。** 7 天留出仍来自已探索窗口；必须等未来数据或独立账户前向验证。
10. **机会高度聚集。** 7 次完成循环集中在两段行情簇，平均频率不能当作稳定日收益。
11. **回撤口径有限。** `maxDrawdownUsd` 只覆盖完成循环的逐笔 PnL，不是全程 mark-to-market。

## 建议

```text
标的：ALIGN/USDT
主方向：Gate.io 买入 → Bitget 卖出
普通入场：最低 150 bps（不是上限）
恢复腿：最低 -50 bps
循环门槛：入场 + 恢复 >= 100 bps，恢复发单前检查
仓位：按两侧实际可用余额撮合，不设 14 USDT 上限
库存恢复：只做精确反向成交；不依赖提币
最大持有：4 小时
最大未恢复 base：0.02 USDT
```

先做 forward/paper，不要直接放大。只有同时满足以下条件，才讨论小仓实盘：

- 未来未见样本中持续出现 completed cycle，而不是只在本轮两段行情簇中复现；
- 5 分钟和 1 分钟都不会留下 open/expired inventory，或已有明确的固定恢复流程和资本成本；
- `openEntries=0`、`expiredEntries=0`；
- `spreadCapturePnlUsd` 和 `accountPnlUsd` 分开报告，且扣掉 seed 与退出成本后仍可接受；
- 真实盘口能覆盖实际余额对应的仓位，并验证部分成交/FOK 失败时的实际暴露；
- 实际订单 fee currency 与账本一致；
- 发生 `UNKNOWN` / `EXPIRED` 时保持 kill switch，人工对账后显式释放。

## 复现

```bash
ARB_SOCKS_PROXY=socks5://127.0.0.1:10808 \
BUY_QUOTE_BALANCE_USD="<actual buy-venue USDT free>" \
SELL_BASE_BALANCE="<actual sell-venue base free>" \
npm run backtest:cycles -- \
  --config config/align-spread.toml \
  --venues gateio,bitget \
  --bases ALIGN \
  --quote USDT \
  --days 34 \
  --timeframe 5m \
  --sizing-mode balances \
  --notional 0 \
  --buy-quote-balance-usd "$BUY_QUOTE_BALANCE_USD" \
  --sell-base-balance "$SELL_BASE_BALANCE" \
  --thresholds-bps 150 \
  --recovery-min-bps -50 \
  --min-cycle-net-bps 100 \
  --max-unhedged-base-usd 0.02 \
  --max-hold-ms 14400000 \
  --min-candle-volume-usd 20 \
  --min-history-coverage 0.5 \
  --until 2026-11-20T18:55:15.126Z \
  --out data/backtest-cycle-align-final-5m-34d.json
```

最近 7 天 5 分钟留出与 1 分钟敏感性：

```bash
ARB_SOCKS_PROXY=socks5://127.0.0.1:10808 \
BUY_QUOTE_BALANCE_USD="<actual buy-venue USDT free>" \
SELL_BASE_BALANCE="<actual sell-venue base free>" \
npm run backtest:cycles -- \
  --config config/align-spread.toml --venues gateio,bitget --bases ALIGN --quote USDT \
  --days 7 --until 2026-11-20T18:55:15.126Z --timeframe 5m \
  --sizing-mode balances --notional 0 \
  --buy-quote-balance-usd "$BUY_QUOTE_BALANCE_USD" \
  --sell-base-balance "$SELL_BASE_BALANCE" \
  --thresholds-bps 150 --min-cycle-net-bps 100 --recovery-min-bps -50 \
  --max-unhedged-base-usd 0.02 --max-hold-ms 14400000 --min-history-coverage 0.5 \
  --out data/backtest-cycle-align-holdout-7d-5m.json

ARB_SOCKS_PROXY=socks5://127.0.0.1:10808 \
BUY_QUOTE_BALANCE_USD="<actual buy-venue USDT free>" \
SELL_BASE_BALANCE="<actual sell-venue base free>" \
npm run backtest:cycles -- \
  --config config/align-spread.toml --venues gateio,bitget --bases ALIGN --quote USDT \
  --days 6 --until 2026-11-20T18:55:15.126Z --timeframe 1m \
  --sizing-mode balances --notional 0 \
  --buy-quote-balance-usd "$BUY_QUOTE_BALANCE_USD" \
  --sell-base-balance "$SELL_BASE_BALANCE" \
  --thresholds-bps 150 --min-cycle-net-bps 100 --recovery-min-bps -50 \
  --max-unhedged-base-usd 0.02 --max-hold-ms 14400000 --min-history-coverage 0.5 \
  --out data/backtest-cycle-align-holdout-6d-1m.json
```

重点看：

```text
inventoryRecommendable
inventoryBest
inventoryRanked[].completedCycles
inventoryRanked[].spreadCapturePnlUsd
inventoryRanked[].accountPnlUsd
inventoryRanked[].tradingFeesPaidUsd
inventoryRanked[].withdrawalFeesPaidUsd
inventoryRanked[].openEntries
inventoryRanked[].expiredEntries
inventoryRanked[].unhedgedBaseUsd
inventoryRanked[].sellVenueBaseDeficitUsd
inventoryRanked[].totalBaseResidualUsd
pairReports[].coverage
```

不要用旧的 `best`、`rankedByProfit` 或单看 `totalNetPnlUsd` 作为策略收益；那些是
固定 notional 的 bps/价差模型，不是库存账本账户闭环。
