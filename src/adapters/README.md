# Chain Adapters（链适配器）

> 定位：**Adapter 是"从某条链取转账"的策略层**，编排（游标、USD 过滤分级、标签、动态入库）在 `collect-whales.js`。
> 原则（来自 03 方案 V2.2 演进）：不要把 EVM 当系统底层抽象——**每条链一个 Adapter，产出统一的 transfers 行**。

## 目录

```
src/adapters/
├── README.md    # 本文件：契约 + 接入指南
├── index.js     # 注册表：getAdapter(chain) / CHAIN_LABEL 聚合 / anyAdapterReady()
├── evm.js       # EVM 适配器（ethereum/bsc/arbitrum/base/polygon）
├── tron.js      # Tron（TronGrid v1 事件，时间游标）
├── solana.js    # Solana（Helius Enhanced，key 门控）
└── btc.js       # Bitcoin（mempool.space 地址流专项）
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
| `fromTime` | 游标时间（cursor_time）：时间索引型链（tron/solana）用作窗口起点，返回 lastTime 回写游标；块索引链忽略 |
| `addresses` | 地址驱动型适配器（btc）专用：编排层传入 LABELS+WATCH 中该链全部地址 |

## 已实现适配器要点

| 适配器 | 链 | 数据源 | 光标语义 | 备注 |
|---|---|---|---|---|
| `evm` | ethereum/bsc/arbitrum/base/polygon | Etherscan tokentx + getLogs 兜底 | 块号 | 主链路 + RPC 兜底切换由编排层按 fail_count 决策 |
| `tron` | tron | TronGrid v1 events（confirmed） | 时间（cursor_time） | hex20→base58 转换；时间过滤块级粒度，边界块重取靠 DB 幂等；无 key 可用（TRONGRID_API_KEY 提额） |
| `solana` | solana | Helius Enhanced `/v0/addresses/{mint}/transactions` | slot + 时间 | 公共 RPC 无 SPL 全量转账索引，HELIUS_API_KEY 必需（免费 1M credits/月），无 key 自动跳过该链 |
| `btc` | bitcoin | mempool.space Esplora 地址交易 | 块高（地址驱动） | 不扫全网：只盯 WATCH/标签名单 BTC 大户（交易所冷钱包）；多输入取首输入地址简化；地址接口限最近 ~25 笔确认 |

## 接入新链 checklist

1. 写 `adapters/<chain>.js` 实现上述契约（复用/新建 `lib/` 协议客户端）
2. 在 `index.js` 的 `ADAPTERS` 注册
3. `CHAIN_LABEL` 自动并入——`address-labels.json` / `watch-wallets.json` 的 `"*"` 通配即对新链生效；按链写的话直接加对应链名节点
4. 地址格式：`collect-whales.js` 的 `ADDR_OK`/`normAddr` 已支持 EVM/Tron/BTC/Solana；新格式需在此扩展（注意 base58/bech32 大小写敏感，勿小写化）
5. `sync-contracts.js`：`PLATFORM_MAP` 加 CoinGecko 平台名映射 + `CHAIN_ADDR_RE` 加地址校验（BTC 类无合约链用 'native' 哨兵，见 contract-overrides.json）

## 后续候选

- Tron 原生 TRX 转账（/v1/accounts/{addr}/transactions，同地址流思路）
- evm 原生币转账（Etherscan account/txlist）——ETH/BNB/POL 大额搬运仍是盲区
- TON / Sui / Aptos / Cosmos：暂无需求驱动，待 Top300 占比与数据源成熟度评估

