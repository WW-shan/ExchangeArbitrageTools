# 对冲延迟与事件驱动回放审计（2026-12-02）

- 状态：`INSUFFICIENT_DATA`
- `strictReady=false`
- `strictPositiveReturn=false`
- 性质：历史公共数据研究回放；maker 成交是不可观测反事实，不是实盘收益。
- 结论：正数仅为回放观测值，不能写成严格正收益或可上线结论。

## 执行摘要

已提交 `8e87956` 延迟模型、`c8b16a7` 共享资本回放、`dce8520` 反向筛选。真实旧数据已跑 `replay-hedge-latency` 五档 `0/100/250/500/1000 ms`，其中 `0 ms` 与基线 `b0b62e9` 一致。

`risk_averse` 测试净额依次为：

`0.06358245905 / 0.06358245905 / 0.05691213307 / 0.05691213307 / 0.05357280107`。

但 train 在 `0 ms` 和 `500 ms` 有 UNKNOWN，所以不是严格正收益。延迟不是越小越好：`100-250 ms` 修掉的是可观测盘口缺口，`500 ms` 又出现 1 个 UNKNOWN。

## 已提交改动

| 提交      | 内容                                  | 审计意义             |
| --------- | ------------------------------------- | -------------------- |
| `8e87956` | 在 maker queue 回放中显式建模对冲延迟 | 延迟可配置、可审计   |
| `c8b16a7` | 新增共享 10 USDT 资本的五档延迟回放   | 可比较不同延迟的结果 |
| `dce8520` | 新增显式反向 episode 候选过滤         | 候选必须满足反向条件 |

本文档记录这些已提交改动；本文档自身单独提交。

## 延迟回放

- 输出：`data/backtests/active-replay-20261202/hedge-latency-scenarios.json`
- 基线：`data/backtests/active-replay-20261202/analysis-report-ledger-audit.json`
- 基线提交：`b0b62e9`
- 实现：`scripts/lib/maker-queue.ts`、`scripts/replay-hedge-latency.ts`

|    延迟 | risk_averse test 净额（USDT） | test fills | train UNKNOWN PnL 订单 |
| ------: | ----------------------------: | ---------: | ---------------------: |
|    0 ms |               `0.06358245905` |          8 |                      2 |
|  100 ms |               `0.06358245905` |          8 |                      0 |
|  250 ms |               `0.05691213307` |          8 |                      0 |
|  500 ms |               `0.05691213307` |          8 |                      1 |
| 1000 ms |               `0.05357280107` |          8 |                      0 |

### 解释

- `0 ms` 为 17 单、8 fills、净额 `0.06358245905`，与 `b0b62e9` 基线一致。
- 基线 train 为 50 单、30 fills、2 个 UNKNOWN PnL 订单、终端权益 `10.18244554483`；`0 ms` 档一致。
- `0 ms` 的 2 个 train UNKNOWN 与 `500 ms` 的 1 个 UNKNOWN 均为 `hedge_unknown:missing_synchronized_reference_l2`。
- `100-250 ms` 的改善来自参考盘口在该窗口内可因果读取，不代表延迟本身创造收益。
- `1000 ms` 更低且 train 的 `0/500 ms` 存在缺口，说明延迟与收益不单调。
- 所有测试正值仍属短样本研究回放，不是严格正收益。

## 事件驱动回放

- 条件：`tradeBurst 3/5s`、`250 ms` 对冲延迟、共享 `10 USDT` 资本。
- 队列假设：`persistent_same_price_order_queue_preserved_not_live_verified`。
- 同价队列保留只是模型假设，尚未实盘验证。
- 旧结果：`data/backtests/active-replay-20261202/event-driven-replay.json`。
- `risk_averse` test 从 8 fills 降为 1 fill，净额从 `0.05691213307` 降为 `0.00085600192`。
- 该 `1 fill / 0.00085600192` 是 TTL 旧口径，不能与 maker-queue 结果直接等同。
- 持续队列修改后订单暴增：`risk_averse` train 769 单、test 212 单。
- 持续队列版本组合库存为 UNKNOWN，原因 `negative_inventory_requires_borrow`，`requiresBorrow=true`。
- 文件：`data/backtests/active-replay-20261202/event-driven-replay-persistent.json`。
- 实现：`scripts/replay-event-driven.ts`、`scripts/lib/event-driven-order-plans.ts`。

## 新采集与中途快照

- 采集目录：`data/ticks/long-independent-20261202-2h`
- 配置运行 `9,000,000 ms`，即 2.5 小时；截稿时未结束。
- 会话：`data/backtests/long-independent-20261202-2h/capture-session.json`
- 快照：`data/backtests/long-independent-20261202-2h/event-driven-live-snapshot.json`
- 快照仅覆盖约 1,611.812 秒（约 26.9 分钟），固定 30 分钟 split 不足。

| 模型          | test fills | test 净额（USDT） | 组合库存 | 判定                              |
| ------------- | ---------: | ----------------: | -------- | --------------------------------- |
| `risk_averse` |          1 |     `0.011113274` | OK       | 短样本，不可称严格正收益          |
| `touch_fill`  |         21 |   `0.25568180659` | UNKNOWN  | `requiresBorrow=true`，不能称盈利 |

`touch_fill` 的正数只是回放账面值；库存依赖借币假设，不能当作已实现利润。

## 候选筛选

`dce8520` 的显式反向筛选对候选 `UP`、`NES`、`WLFI` 使用 `minReverse=1`：

| 候选 | eligible |
| ---- | -------: |
| UP   |        0 |
| NES  |        0 |
| WLFI |        0 |

- 文件：`data/backtests/independent-discovery-20261202/candidate-report.json`
- 选择集：`data/backtests/independent-discovery-20261202/selection-strict.json`
- 实现：`scripts/select-active-candidates.ts`、`scripts/lib/active-candidate-selection.ts`
- 结论：当前无合格候选，不能推导可交易机会。

## 外部调查

精简参考：

- `https://github.com/nkaz001/hftbacktest`
- `https://github.com/nautechsystems/nautilus_trader`
- `https://github.com/hummingbot/hummingbot`

仅参考事件回放、延迟建模与执行框架组织，未复制代码，不将开源项目表现外推为本策略收益。未登录 X，未参考不可验证帖子，社媒内容不作为审计证据。

## 完成项

- 完成 `8e87956` 延迟模型核对。
- 完成 `c8b16a7` 五档共享资本回放。
- 完成 `dce8520` 反向 episode 筛选。
- 确认 `0 ms` 与 `b0b62e9` 一致。
- 记录 test 正值及 train UNKNOWN，未包装为严格正收益。
- 记录旧 TTL 事件驱动结果、持续队列订单暴增及组合库存 UNKNOWN。
- 生成新采集 mid-run snapshot，并确认约 27 分钟覆盖不足。
- 完成 `UP/NES/WLFI` 筛选，均 0 eligible。
- 完成 GitHub 参考核对，明确 X 未登录、不可验证帖子未采用。
- 事件驱动实验代码已作为 `991f38b` 提交，只用于研究，未接入实盘。
- 本次只新增本文档，未改代码、未提交。

## 未达成项

- 未达成严格正收益：train 在 `0/500 ms` 有 UNKNOWN。
- 后续 2.5 小时采集已完成；完整库存回放仍未通过。
- 固定 30 分钟 split 不足，不能做最终样本外判断。
- 未验证真实 maker 回报与队列位置。
- `touch_fill` 出现 `requiresBorrow=true`，组合库存 UNKNOWN。
- `UP/NES/WLFI` 在 `minReverse=1` 下均无合格候选。
- 未改实盘、未下单、未改执行器。

## 下一步（仅验证）

1. 等待 `data/ticks/long-independent-20261202-2h` 的 2.5 小时采集完整结束。
2. 仅在独立长样本上重跑，检查固定 split、UNKNOWN、库存与共享资本。
3. 仅用真实 maker 回报/队列位置验证同价队列假设。
4. 证据不足前维持 `INSUFFICIENT_DATA`，不把正值写成严格正收益。
5. 不改实盘、不扩大参数搜索。

## 关键路径

- `docs/hedge-latency-and-event-driven-replay-20261202.md`
- `docs/maker-queue-ledger-audit-20261202.md`
- `scripts/lib/maker-queue.ts`
- `scripts/replay-hedge-latency.ts`
- `scripts/replay-event-driven.ts`
- `scripts/lib/event-driven-order-plans.ts`
- `scripts/select-active-candidates.ts`
- `scripts/lib/active-candidate-selection.ts`
- `data/backtests/active-replay-20261202/analysis-report-ledger-audit.json`
- `data/backtests/active-replay-20261202/hedge-latency-scenarios.json`
- `data/backtests/active-replay-20261202/event-driven-replay.json`
- `data/backtests/active-replay-20261202/event-driven-replay-persistent.json`
- `data/backtests/long-independent-20261202-2h/event-driven-live-snapshot.json`
- `data/ticks/long-independent-20261202-2h`
- `data/backtests/independent-discovery-20261202/candidate-report.json`
- `data/backtests/independent-discovery-20261202/selection-strict.json`

## 最终判定

延迟模型和事件驱动回放链路已建立，部分场景出现研究回放正数；但存在 UNKNOWN、样本不足、TTL 旧口径、借币库存和未验证队列假设，不能称为盈利或严格正收益。当前保持 `INSUFFICIENT_DATA`、`strictReady=false`、`strictPositiveReturn=false`，不改实盘。

## 后续验收更新

完整采集已完成，最终回放见 data/backtests/long-independent-20261202-2h/event-driven-inventory-final.json。最新状态见 docs/strict-inventory-replay-20261202.md。

- 1376c83 已限制共享公共成交量与实际现金/库存，不能继续使用本文件旧版负库存正值。
- WLFI taker 连续回放为 -0.0521004498 USDT，单标的 maker 终值也为负；均未通过严格正收益。
- 新候选采样尚未提供足够双向退出证据，未改实盘。
