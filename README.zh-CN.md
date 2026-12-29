# ChainPulse 链脉

[English](README.md) | **简体中文**

面向研究的 Crypto 项目情报平台：**市值 Top 300 币种的公开代码仓库开发活跃度雷达（V1）+ 链上大额转账监控（V2）**。

- 零依赖：Node.js ≥ 24（内置 `node:sqlite` / `fetch` / `node:http`），无需 npm install
- 数据范围：市值 Top 300 币种（CoinGecko 榜单驱动），跌出榜自动归档停采
- 采集口径：默认每 12h 调度一轮，增量采集；代码数据已排除 bot 与文档类提交；链上大额按 USD 价值分级（≥$100K 入库）

## 快速开始

> 推荐：复制 `.env.example` 为 `.env`，按需填入自己的 API 凭据，然后直接用 Docker 部署（见下方 Docker 段）。请勿提交 `.env`。以下命令为跨平台的 Node.js 直接调用；原 `npm run` 脚本使用 Windows 命令语法。

```bash
# 1. 同步市值 Top 300 币种榜单（CoinGecko 可能需要代理；顺带刷新 price_usd 供大额 USD 折算）
node src/sync-coins.js # 如需代理，先按 .env.example 配置

# 2. 币种 → GitHub 主仓库自动映射（先小范围验证，去掉 --limit 加 --all 全量）
node src/map-repos.js --limit 5

# 3. 采集开发数据（建议设置 GITHUB_TOKEN，无 token 时限额 60 次/小时）
node src/collect.js --limit 3                 # 全量采集前先小范围验证

# 4. V2 链上大额：先建 8 链合约映射（增量；首轮全量约 11 分钟），再采集大额转账
node src/sync-contracts.js
node src/collect-whales.js                    # 按 .env 配置 API key

# 5. 启动服务（内置调度引擎：默认每 12 小时自动 榜单同步+合约/仓库映射+增量采集+大额采集+市场快照+分类+推送+数据清理）
node src/api.js                               # → http://localhost:8399

# 手动触发一轮完整周期（不等定时）
node -e "require('./src/scheduler').runCycle('手动').then(()=>process.exit(0))"
```

> GitHub API 无 token 时限额 60 次/小时，仅够小范围验证；正式跑 Top 300 请在
> <https://github.com/settings/tokens> 生成只读 token 传入；支持逗号分隔的 `GITHUB_TOKENS`，采集器按配置轮换；请遵守服务方配额和使用条款。

## 环境变量

| 变量 | 说明 |
|:---|:---|
| `GITHUB_TOKENS` | GitHub 只读 token，**逗号分隔可多个**（实际配额以 GitHub 账户及策略为准） |
| `GITHUB_TOKEN` | 兼容旧写法，等价于 GITHUB_TOKENS 单值 |
| `GITHUB_STATS_CAP` | 单仓库单次 commit 增删补抓上限（默认：无 token 40 / 有 token 150） |
| `ETHERSCAN_API_KEYS` | Etherscan V2 key，**逗号分隔可多个**（额度轮换；EVM 适配器覆盖 5 条链，实际权限与限额取决于套餐）；缺少所需凭据时跳过对应链或采用已配置的公共 RPC 路径 |
| `WHALE_MIN_USD` | 大额入库阈值 USD（默认 100000） |
| `WHALE_MAX_PAGES` | 单合约单轮翻页上限（默认 3 页 × 1000 条，超限记游标下轮续拉） |
| `WHALES_ENABLED` / `WHALES_RPC_FALLBACK` | 大额采集总开关 / Etherscan 失败时公共 RPC 兜底开关（均默认开） |
| `HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1` | 按本机网络条件配置代理，而非固定端口 |
| `PORT` | API 端口（默认 8399） |
| `X_CG_DEMO_API_KEY` | CoinGecko Demo API key，榜单和仓库映射使用 |
| `SCHEDULE_INTERVAL_H` | 调度间隔小时数（代码默认 12） |
| `WHALES_FORCE_RPC` | `1` 启用 EVM 公共 RPC 路径；节点限制或缺失凭据可能造成覆盖缺口 |
| `TRONGRID_API_KEY` / `HELIUS_API_KEY` | Tron 可选提额 / Solana Helius 路径必需 |
| `RPC_URL_BSC` 等 | 按链覆盖 RPC 地址，详见 `.env.example` |
| `WATCH_MIN_USD` / `WATCH_ALERT_USD` | 关注钱包入库 / 动态阈值，详见 `.env.example` |
| `SEMANTIC_LLM_URL` / `SEMANTIC_LLM_KEY` / `SEMANTIC_LLM_MODEL` / `SEMANTIC_LLM_DELAY_MS` | 可选低置信度 commit 分类；默认使用规则，启用外部模型可能产生费用 |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` / `DISCORD_WEBHOOK_URL` | 可选推送；未配置时跳过 |

## 架构

![链脉架构图](docs/images/architecture.zh-CN.svg)

```
CoinGecko 榜单 ──► sync-coins ──► coins（市值排名/价格/链/赛道）
      │                                │
      ├── sync-contracts ──► token_contracts（8 链合约三元组）
      ├── 官网爬取（discover-web，主链路）──► repos（官方自指链接优先）
      └── CoinGecko links（map-repos，兜底）──► repos（star 最高）
                                                  │
GitHub REST ─────────────────────► collect ──► commits（60 天窗口，增量）
                                                  │   ├─ events（动态 Feed / Release）
                                                  │   └─ alerts（骤降/停更/激增/集中度）
链适配器（EVM/Tron/Solana/BTC） ► collect-whales ► transfers（USD 分级 🟢🟡🟠🔴，增量游标）
                                                  │   └─ L3/L4 生成 whale 动态
                                                  ▼
                              api.js（SQLite 聚合查询 + 静态托管）──► web/（前端）
```

- 指标口径见 [docs/产品/02-PRD-ChainPulse-V1.md](docs/产品/02-PRD-ChainPulse-V1.md) F-003；大额分级见 [docs/技术/03-技术方案-链上大额交易.md](docs/技术/03-技术方案-链上大额交易.md)
- 预警规则：30D 环比骤降 ≥50%、停更 ≥30 天、单日激增 ≥5× 活跃日中位数、Top1 集中度 ≥70%
- 大额分级：🟢 ≥$100K ｜ 🟡 ≥$1M ｜ 🟠 ≥$10M ｜ 🔴 ≥$100M（价格为采集时点近似价）
- 数据库：`data/chainpulse.db`（SQLite，WAL）；建议先备份，删除即重置。
- 链适配器范围及限制见 [链适配器契约](src/adapters/README.md)：EVM 5 链、Tron、Solana、Bitcoin。Bitcoin 仅监控关注/标注地址，不是全网索引；Solana 的 Helius 路径需要凭据；EVM 原生币大额转账不是完整覆盖范围。
- 调度器还同步 DefiLlama 市场快照、默认规则分类（可选 LLM）和可选 Telegram / Discord 预警；历史窗口定期清理（commits 60 天，events/transfers 90 天）。

## Docker 部署（推荐 VPS）

部署文件在 `docker/` 目录。本机装有 Docker 的话，两条命令起全套（API + 调度引擎 + 数据持久化）：

```bash
cd docker
docker compose up -d --build
docker logs -f chainpulse                    # 实时日志（docker logs 视角）
```

仓库根目录日志：`logs/app-YYYYMMDD.log` 按日切分（容器挂载至 `/app/logs`），直接 `tail -f` 即可监控。

- 数据持久化：仓库根目录 `data/`（SQLite）与 `logs/`（日志）分别挂载进容器，重建容器不丢数据
- 代理：容器内通过 `host.docker.internal:${HOST_PROXY_PORT:-7890}` 访问宿主机代理，按实际端口配置 `docker/.env`，不需要代理时应按网络环境调整 compose
- 健康检查：`/api/overview`；容器配置 `restart: unless-stopped`（健康检查失败本身不保证自动重启）。生产环境请设置防火墙及反向代理/TLS，避免直接暴露 8399

## 文档

- 产品：[docs/产品/01-产品定位.md](docs/产品/01-产品定位.md) ｜ [docs/产品/02-PRD-ChainPulse-V1.md](docs/产品/02-PRD-ChainPulse-V1.md)
- 技术：[docs/技术/03-技术方案-链上大额交易.md](docs/技术/03-技术方案-链上大额交易.md) ｜ [docs/技术/04-技术设计-GitHub代码更新.md](docs/技术/04-技术设计-GitHub代码更新.md)
- 原型：[docs/prototype/index.html](docs/prototype/index.html)（静态设计原型）

## 研究边界与许可

- 项目用于公开代码活动与链上数据的观察和研究，不能反映全部项目研发活动、所有链上资金流或投资表现，不构成投资建议。USD 金额按采集时的近似价折算，映射、数据源额度、网络和链上索引覆盖会影响结果。
- 外部 API、行情与链上数据的获取和留存应遵守提供方条款。密钥仅配置在运行环境中，不应提交到仓库。
- ChainPulse 采用 [Apache License 2.0](LICENSE) 开源许可证（Apache-2.0）。第三方组件仍遵循各自的许可证及版权声明。
