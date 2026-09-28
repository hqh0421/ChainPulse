# Chain Adapters（链适配器）

> 定位：**Adapter 是"从某条链取转账"的策略层**，编排（游标、USD 过滤分级、标签、动态入库）在 `collect-whales.js`。
> 原则（来自 03 方案 V2.2 演进）：不要把 EVM 当系统底层抽象——**每条链一个 Adapter，产出统一的 transfers 行**。

## 目录

```
src/adapters/
├── README.md    # 本文件：契约 + 接入指南
├── index.js     # 注册表：getAdapter(chain) / CHAIN_LABEL 聚合
└── evm.js       # EVM 适配器（ethereum/bsc/arbitrum/base/polygon）
```

分层约定：

- `lib/` 是**协议客户端**（HTTP 层原语，无业务语义）：`rpc.js` = EVM JSON-RPC、`etherscan.js` = Etherscan API、`gh.js` = GitHub。Adapter 组合它们实现策略。
- `adapters/` 是**链策略**（分页、兜底切换、精数学习、时间戳回查等 I/O 技巧都在这层）。
- `collect-*.js` 是**编排**（DB 读写、阈值、标签、事件生成），不出现任何链特有调用。

## Adapter 契约

```js
module.exports = {
  id: 'evm',                                  // 适配器标识
  chains: { ethereum: 'Ethereum', ... },      // 支持的链 → 显示名（并入全局 CHAIN_LABEL，labels/watch 的 "*" 通配按此展开）
  blockSeconds: { ethereum: 12, ... },        // 出块秒数（编排层初始化游标回溯窗口用）
  hasCredentials(),                           // 该适配器是否具备可用凭证（无凭证且无免费路径时编排层跳过）
  async latestBlock(chain, opts) → number|null,
  async fetchTransfers(opts) → {
    ok: true,
    complete: bool,          // false = 翻页超限有积压，游标停在 lastBlock 下轮续拉
    lastBlock, lastTime,     // 游标推进依据（已成功处理到的位置）
    learnedDecimals,         // 链上学习到的精数（编排层负责回填 token_contracts）
    transfers: [{
      tx_hash, block_number, block_time /* ISO */, from_addr, to_addr,
      value_raw /* 字符串/数值原值 */, decimals, symbol, source,
    }],
  }
  // 或 { ok: false, reason }
}
```

`fetchTransfers` 入参 opts：

| 字段 | 说明 |
|---|---|
| `chain, contract, symbol, decimals` | 目标 (链, 合约) 对；decimals 可能为 null（依赖适配器学习） |
| `fromBlock, toBlock` | 约定扫描 `(fromBlock, toBlock]` |
| `maxPages` | 单轮翻页/扫块上限（防刷爆，编排层配置） |
| `priceUsd, minUsdFloor` | **性能提示**：适配器可用它预过滤小单（如 RPC 路径省时间戳回查），正确性过滤始终在编排层 `processTx` |

## 接入新链 checklist

1. 写 `adapters/<chain>.js` 实现上述契约（复用/新建 `lib/` 协议客户端）
2. 在 `index.js` 的 `ADAPTERS` 注册
3. `CHAIN_LABEL` 自动并入——`address-labels.json` / `watch-wallets.json` 的 `"*"` 通配即对新链生效；按链写的话直接加对应链名节点
4. 注意各链地址格式不同：`address-labels.json` 加载层的 `ADDR_RE`（目前 0x40 位十六进制）需为新链放宽（见 collect-whales.js）

## 接入路线（03 方案 V2.2，按性价比排序）

| 适配器 | 数据源 | 形态差异要点 |
|---|---|---|
| `evm-native`（或并入 evm.js） | Etherscan `account/txlist` | 原生币（ETH/BNB/POL）无事件日志，走账户交易索引；contract 为 null |
| `tron.js` | TronGrid HTTP API（免费 key） | 账户模型，TRC-20 Transfer 事件与 EVM 几乎同构，成本最低的非 EVM 链 |
| `solana.js` | 公共 RPC `getSignaturesForAddress`+`getTransaction`，或 Helius 免费档 | Instruction 模型：解析 SPL Token Transfer/TransferChecked 指令；地址 base58、无 0x |
| `bitcoin.js` | mempool.space / Blockstream REST（免费无 key） | UTXO 模型：无 Token 概念，做"交易所地址流 + 超大额 tx"专项，transfers 表 contract 置 null 可装下 |
