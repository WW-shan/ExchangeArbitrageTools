# 多会场发现与组合基准只读审查（2026-12-01）

## 范围与结论

本次仅静态审查以下文件，未运行测试、未调用 API、未修改源码：

- `scripts/discover-multivenue-live.ts`
- `scripts/backtest-portfolio-db.ts`
- `scripts/lib/portfolio-backtest.ts`
- `scripts/lib/portfolio-benchmark.ts`

结论：存在 2 个 P0。第一是 buy-and-hold 基线与策略权益曲线的时间轴没有对齐，且 `maxEquityPoints` 采样会丢末点、反复抽样并突破上限；第二是资产身份别名使用未规范化的 token，加上多网络 composite token 与 union 闭包，存在误并和漏并风险。

## P0-1 buy-and-hold 基线时间点缺失，且权益曲线会丢末点、反复抽样、突破上限

### 证据

1. 基线只使用 book 的 `fetchedAt` 作为时间点，并在任一持仓 venue 尚无 book 时直接跳过整个时间点：
   - `scripts/lib/portfolio-benchmark.ts:134-136`：时间轴是各 venue book `fetchedAt` 的并集。
   - `scripts/lib/portfolio-benchmark.ts:140-156`：若某 venue 持有 base 且在该时刻没有 `latestBookAtOrBefore`，`fullyPriced=false`，该时间点被 `continue` 丢弃。
2. 策略点包含不在 book 时间点集合中的时间，比较函数只接受完全相同的 timestamp：
   - `scripts/lib/portfolio-backtest.ts:998-1008`：`executionTime = decisionTime + executionLatencyMs`。
   - `scripts/lib/portfolio-backtest.ts:843`、`849`、`864`：成交/失败点用 `pending.at` 记录。
   - `scripts/lib/portfolio-benchmark.ts:199-202`：`baselineByTimestamp.get(strategy.timestamp)` 找不到就直接跳过并记录 missing，不做 as-of 对齐。
   - 因此即使执行 book 可由 `latestBookAtOrBefore` 获得，只要 `pending.at` 不等于某个 book 的 `fetchedAt`，该策略点就没有 baseline。
3. 初始点本身不保证有 baseline：
   - `scripts/backtest-portfolio-db.ts:1247-1255`：策略序列先人工插入 `timestamp: at` 的初始点。
   - `scripts/backtest-portfolio-db.ts:1414-1424`、`1495-1496`：`at` 来自 `groupedRange(...).start`，是所有 book 的最小时间，不是各持仓 venue 的首个共同可估值时间。
   - 若某个持有 base 的 venue 首笔 book 晚于全局最小时间，初始点没有 baseline；`comparePortfolioToBuyHold` 会把它列为 missing。
4. 只要存在至少一个匹配点，摘要仍会输出，且首末值取“首个/最后一个匹配点”，不是真实初始和结束：
   - `scripts/backtest-portfolio-db.ts:1275-1288`：`firstBenchmark`/`lastBenchmark` 来自 `benchmarkCurve`，即使 `missings` 非空、`complete=false`，仍计算 `initialEquityUsd`、`finalEquityUsd` 和 `strategyBeatsBuyHold`。
   - `scripts/backtest-portfolio-db.ts:1283-1284`：`strategyBeatsBuyHold` 只看最后一个匹配点是否为盈利，不要求完整区间。
5. `maxEquityPoints` 的采样逻辑不是一次性的全量降采样：
   - `scripts/lib/portfolio-backtest.ts:710-713`：默认上限 1000，未从 `scripts/backtest-portfolio-db.ts:861-875` 的调用处传入，长回测必然触发。
   - `scripts/lib/portfolio-backtest.ts:752-758`：超过上限时无条件保留所有 `executedAt`/`closedAt` 的 batch 点；batch 点数量本身没有上限。
   - `scripts/lib/portfolio-backtest.ts:759-763`：网格循环只执行 `0..maxEquityPoints-2`，最后一个索引永远取不到；末点只有在碰巧是 batch 时间时才被保留。除末点外，其他非 batch 的极值/尾部点也会被覆盖。
   - `scripts/lib/portfolio-backtest.ts:764-765`：每次新增一个点后都对“已经被截断的曲线”重新采样，导致历史点和极值被反复稀释。
   - `scripts/lib/portfolio-backtest.ts:1064`：最终点又额外 `recordEquity(endTime, true)`，但在上述采样后可能已经不在 `equityCurve` 中。
   - `scripts/backtest-portfolio-db.ts:1319-1322`：序列化时又额外加入一个 `initial` 点，因此输出长度并非严格受 `maxEquityPoints` 约束；batch 点较多时总长度可达到 `maxEquityPoints + batch 点数` 量级。

### 影响

- 初始点、执行点或终点的 baseline 缺失会被直接排除在比较之外；`benchmarkCurve` 可能只剩中间某段，首末端 PnL 不可比。
- `buyHoldBenchmark.initialEquityUsd` 可能实际是“首个可比点”的权益，而不是初始权益；`finalEquityUsd` 也可能不是回测结束权益。
- `strategyBeatsBuyHold` 可在 `complete=false` 时仍报告 `true`，使研究结论错误地偏向策略。
- `equityCurve` 可能丢失最终点、非 batch 尾部点以及回撤极值；虽然 `maxDrawdownUsd` 在采样前计算，曲线本身仍无法复现真实回撤。
- `maxEquityPoints` 名义上是上限，但实际输出可能超过它；调用方无法知道发生了截断或丢失了哪些 batch 点。

### 修复建议

1. 给 `buildBuyAndHoldBenchmark` 增加显式 `initialAt` 和可选 `timeline`。在 `initialAt` 无条件输出 `equityUsd=initialCostUsd` 的基准点；对每个策略时间点使用 `latestBookAtOrBefore` 生成 baseline，而不是只从 book 时间戳集合取点。
2. `comparePortfolioToBuyHold` 返回缺失的 baseline 时间戳之外，还应返回 `strategyFirstAt/strategyLastAt`、`baselineFirstAt/baselineLastAt` 和 `initialComplete/finalComplete`。`benchmarkSummary` 只有在首末均可比且 `complete=true` 时才输出 `strategyBeatsBuyHold`；否则输出 `null` 或明确的不完整状态。
3. 先跑完整模拟，再一次性降采样：强制保留 `initial`、最终点、全部 batch 的 `executedAt/closedAt`，剩余预算按时间均匀抽样；每个时间桶同时保留最小/最大权益点，避免丢失回撤极值。若强制点数量本身超过 `maxEquityPoints`，返回 `truncated:true`、`omittedBatchTimestamps` 或提高上限，不能静默突破。
4. 明确 `maxEquityPoints` 是否包含序列化初始点；建议把初始点计入预算并断言 `serializedEquityCurve.length <= maxEquityPoints`。同时将 `maxEquityPoints` 暴露为 CLI 参数，便于长区间测试和复现。
5. 增加针对性测试：不同 venue 首笔 book 时间不一致、`executionLatencyMs > 0` 导致策略时点不在 book 时间戳、初始点无 baseline、终点不是 batch 时间、`maxEquityPoints=2/3`、batch 数超过上限、最终点必须保留。

## P0-2 资产身份 token/contractIndex 的大小写、链别名、多网络、symbol-only 与 union 闭包误并

### 证据

1. `tokenFor` 的 token key 没有统一规范化，且 base 比较依赖调用方已传入大写值：
   - `scripts/discover-multivenue-live.ts:118-131`：`currency.find(entry => entry.code.trim().toUpperCase() === base)` 没有对 `base` 做 `trim().toUpperCase()`；symbol fallback 直接使用原始 `${base}`；contract key 直接使用原始 `network.network` 和 `network.address`，没有经过 `normalizeChain`/`normalizeAddress`。
   - `scripts/discover-multivenue-live.ts:90-94`：`normalizedContractKeys` 也先 `currencies.find`，且同样用未规范化的 `base` 过滤；只有 `identitiesForSymbol` 内部会规范化。结果是 contractIndex 使用规范化 key，但 union 的端点仍是原始 token key，形成两套身份空间。
   - `scripts/discover-multivenue-live.ts:186-195`：同 symbol 的 alias 路径用 `row.code.trim().toUpperCase() === left.market.base`，没有规范化 `left.market.base`；base 带空格或大小写不同会得到空身份集。
2. `tokenFor` 把一个币种的所有网络打包成一个 composite token；任意一个网络匹配就会把整套网络合并：
   - `scripts/discover-multivenue-live.ts:124-130`：key 为全部 `network|address` 排序拼接的 `contracts:...`。
   - `scripts/discover-multivenue-live.ts:161-173`：`contractIndex` 中某个规范化 `chain|address` 命中后，`aliases.union(tokenFor(left), tokenFor(right))` 合并的是两个 composite 集合。
   - 例如 A 有 `{BSC:X, ETH:Y}`，B 只有 `{BSC:X}`，C 只有 `{ETH:Y}`；一次 A-B union 会把 A 的 ETH:Y 也带入同一组，再与 C union 后 B/C 也被闭包合并，尽管 B/C 没有任何共同 contract。若 Y 是错误或过期网络，影响会扩散到整个连通分量。
3. 无效地址没有被过滤，且 symbol-only fallback 过于宽松：
   - `scripts/discover-multivenue-live.ts:120-123`：只检查地址非空，没有调用 core 的 `isUsableAddress`；`invalid-*` 占位地址也能进入 contract token。
   - `scripts/discover-multivenue-live.ts:128-130`：没有任何可用地址时统一回退为 `symbol:${base}`。所有没有 contract 元数据、且 base 写法相同的 venue 共享同一 token，直接按 ticker 合并，而不是按已证明的资产身份合并。
   - `scripts/discover-multivenue-live.ts:311-316`：`buildSpotGroups` 直接把这个 token 作为分组 key；symbol-only 的同一 ticker 会把多个无关资产归入同一组。
4. `DisjointAssetTokens` 是全局 union-find，缺少边来源和冲突闸门：
   - `scripts/discover-multivenue-live.ts:96-115`：`union` 只做传递闭包，不记录证据。
   - `scripts/discover-multivenue-live.ts:139-173`：对全部 spot inputs 建图，且在任何 quote/volume/age 过滤之前执行；`buildSpotGroups` 的过滤在 `293-308` 之后才发生。一个未被选中的小市场或脏 metadata 可以污染活跃分组。
   - `scripts/discover-multivenue-live.ts:161-173`：对 contractIndex 中同一 key 的所有左右行做笛卡尔积 union；同一 venue 多个市场共享一条 contract 时会制造不必要的广泛连接。
   - `scripts/discover-multivenue-live.ts:196-204`：同 symbol 路径只要 `matchAssetAcrossVenues` 返回 `same-asset` 就 union 整个 composite token，也没有对已有连通分量做一致性校验。
5. 下游虽然还有一次 `matchAssetAcrossVenues` 校验，但 `unknown` 不会形成冲突记录：
   - `scripts/discover-multivenue-live.ts:1270-1288`：只有 `different-asset` 进入 `identityConflicts`，`unknown` 直接 `continue`。
   - `scripts/discover-multivenue-live.ts:1391-1394`：输出说明把深度机会称为 symbol-only research rows，但实际也包含 contract identity 分组；无 `assetIdentityVerified` 的显式字段，误并组会在 `topSpreadScreens`、`depthTargets` 和 `allOpportunities` 中留下不实机会。

### 影响

- 大小写或空白差异可导致同一资产漏并，降低候选发现率；链别名和地址大小写没有统一到 token key 时，结果依赖是否恰好命中 contractIndex。
- 多网络 composite token 会把“某一链上同一 contract”扩大成“所有网络都相同”，union 闭包可把一个坏地址/坏网络扩散到多个 symbol 和多个 venue，产生不存在的跨 venue 价差。
- symbol-only 回退会把所有同名 ticker 合并；`UP`、`LIT`、`CRO` 这类同名不同资产会被当作同一组，污染顶部位差、深度扫描和研究会话。
- `unknown` 不进入 `identityConflicts`，无法从报告审计哪些 pair 只是“缺元数据”而不是“已证明同一资产”；下游若只读取 `allOpportunities` 或 `topSpreadScreens`，容易误把研究行当成可执行候选。

### 修复建议

1. 在入口统一规范化：先计算 `const base = market.base.trim().toUpperCase()`；所有匹配、排序、key 构造都使用该值；不要用未规范化的原始 `base` 做 `find` 或 symbol key。
2. 不再生成 `contracts:allNetworks` 这样的 composite token。以规范化后的单个 `(chain,address)` 作为 contract identity；每个市场映射到其所有可用 contract identity，分组时按共同 contract 建边，并记录每条边的 `leftVenue/rightVenue/chain/address/symbol`。
3. 地址和链一律复用 core 的 `identitiesForSymbol`、`normalizeChain`、`normalizeAddress`、`isUsableAddress`；过滤 `invalid-*`、空地址和占位地址。不要用 `currencies.find` 只取第一条同名币种，改为遍历 `identitiesForSymbol(currencies, base)` 的全部记录。
4. 对多网络币种采用“pairwise shared contract”而不是全局等价闭包：两个 venue 只有在至少一个规范化 contract 相同且 symbol 一致（或有明确的跨 symbol alias 证据）时才可配对；不要因为 A-B 共享链 1、A-C 共享链 2 就把 B/C 合并。若必须做传递分组，要求组内任意跨 venue pair 都有共同 contract，或按 contract 拆成多个 group。
5. `symbol-only` 单独标记为 `identityStatus: 'unknown'`，不要进入已验证分组；如需保留同名研究，可输出独立的 `symbolOnlyResearchGroups`，并强制 `executable=false`、`assetIdentityVerified=false`。`topSpreadScreens`、`depthTargets`、`executableInventoryCandidates` 只接受已验证 contract 组。
6. union-find 增加 provenance 和冲突检测：同一 token 同时被推到两个不共享 contract 的组件时，记录 `identityAmbiguous`/`identityConflict` 并拒绝合并；只对经过 quote/volume/age 过滤后的候选 universe 建图，避免未使用市场污染结果。
7. 增加测试矩阵：混合大小写 base、`BSC` vs `BEP20`、EVM checksum vs lowercase、同一币种多网络部分重叠、无效占位地址、symbol-only 同名不同资产、A-B/C-D 链式闭包、同一 venue 多个同 code 币种记录。

## P1 清单

- `scripts/lib/portfolio-backtest.ts:751`、`1064`：`equityTimes` 只写入不读取，且最终点可能与最后一个 batch/hedge 的时间相同；`comparePortfolioToBuyHold` 在 `scripts/lib/portfolio-benchmark.ts:195-197` 会因重复策略 timestamp 抛错，应统一去重/合并同一时刻点。
- `scripts/discover-multivenue-live.ts:1230-1256`、`1296-1304`：`books` 和买卖 book 查询按 `venueId` 建 Map；若 alias 使同一 venue 出现多个 symbol（如 `UP` 与 `UNITAS`），后写入的书会覆盖前一个，需改为 `venueId|exchangeSymbol` 并显式绑定 market。
- `scripts/discover-multivenue-live.ts:1277-1288`、`1391-1394`：`unknown` 身份没有进入 `identityConflicts`，且输出文案未区分“symbol-only 研究行”和 contract 组；建议增加 `unknownIdentityPairs`、`assetIdentityVerified` 和 `identityStatus` 字段。
- `scripts/backtest-portfolio-db.ts:1509-1516`：序列化只传 `outcome.books`，没有把 `exitBooks` 纳入 benchmark；若库按 `exitBooks` 生成最终点，最终策略 timestamp 会再次缺少 baseline。
- `scripts/discover-multivenue-live.ts:90-94`、`118-131`：`currencies.find` 只取同 code 的第一条记录；同一 venue 存在多个同名但不同 contract 的币种时，市场和 contract 会错配，建议遍历全部记录并在不唯一时 fail closed。
- `scripts/backtest-portfolio-db.ts:1275-1288`：`strategyBeatsBuyHold` 使用 `number > 0` 且不要求完整比较区间；应使用 Decimal 比较并在 `complete=false` 时返回 `null`。

## 修复验收结果（2026-12-01）

**结论：P0-1、P0-2 已修复。**

### P0-1：buy-and-hold 基准与权益曲线

- 增加显式 `initialAt` 与可选 `timeline`；基准按各策略时点的 as-of book 对齐，而不是只使用 book 时间戳集合。
- 区分 `baselineLastAt` 与 `baselineLastKnownAt`，保留最后可用基准信息，同时明确基准点的实际可比截止时间。
- `complete=false` 时 `strategyBeatsBuyHold=null`，不再基于不完整区间给出胜负结论。
- 背景点受 `maxEquityPoints` 预算控制；initial/final/全部 batch 执行点强制保留，batch 点可使输出超过 `maxEquityPoints`，但必须在 `equityCurveSampling` 中明确标注 `totalPoints`/`sampledPoints`/`truncated`。

### P0-2：资产身份

- 以规范化后的单合约 `(quote, chain, address)` 分组，每个组只对应一个 contract；移除 composite token、union-find 和跨 contract 传递合并。
- `unknown`、`identityConflicts`、`identityAmbiguous` 分开报告；unknown 与 conflict/ambiguous 均不得进入已验证候选。
- `symbolOnlyResearchGroups` 仅用于无可用合约身份的 symbol-only 研究，标记 `identityStatus:'unknown'`、`assetIdentityVerified:false`、`executable:false`，不进入机会候选。
- book 缓存与深度评估使用 `venueId|exchangeSymbol` 显式绑定 market，避免同 venue 多 symbol 覆盖。

### 验收命令

- Focused tests：**71/71 通过（4 个测试文件）**
- `npm run typecheck`：**通过**
- Prettier：**通过**
- Git：**未提交**
