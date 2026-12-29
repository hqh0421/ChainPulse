# ChainPulse · 链脉

[English](README.md) | **简体中文**

开源加密资产项目情报看板，用于研究。**代码雷达**跟踪 CoinGecko 市值榜资产所关联的公开代码仓库活动；**链上监测**在数据源能力允许的范围内追踪大额转账及配置的关注钱包地址。

## 核心功能

- 资产榜单、近似价格、官方网站仓库发现及 CoinGecko 链接回退。
- 增量采集 GitHub commit 和 Release；核心活动指标排除已识别的机器人及纯文档提交，基于定义的阈值提示停滞、骤降、异常突增和贡献集中等信号。
- 适配五条 EVM 链、Tron、Solana 和 Bitcoin，支持近似美元金额分级和关注钱包事件。
- 本地 SQLite 存储、Web 看板、CSV 导出、调度状态、市场快照、规则分类及可选模型分类、Telegram/Discord 通知。

项目未声明第三方 npm 依赖。运行时使用 Node.js 24+ 内置模块，包括 `node:sqlite`、`fetch` 和 `node:http`。

## 快速开始

安装 Node.js 24+，在仓库根目录将 [.env.example](.env.example) 复制为 `.env`，按需配置密钥，切勿提交秘密。建议用独立开发副本测试；以下命令会调用外部 API 并写入本地数据库。

```bash
node src/sync-coins.js
node src/map-repos.js --limit 5
node src/collect.js --limit 3
node src/api.js
```

打开 `http://localhost:8399`。API 会自动启动调度器，数据过期还会触发初始采集，默认间隔 12 小时。若需验证链上采集，先配置数据源密钥：

```bash
node src/sync-contracts.js
node src/collect-whales.js --limit 3
```

首次合约映射可能消耗较多配额。开发时缩小样本并遵守 API 条款；缺少凭据、限额或网络异常可能造成数据缺口。

## 架构

![ChainPulse 架构](docs/images/architecture.zh-CN.svg)

[调度器](src/scheduler.js) 依次执行资产同步、合约与仓库映射、采集、市场快照（DefiLlama）、分类、可选预警推送及历史清理。各模块共用 [SQLite 数据结构](src/db.js)，[API](src/api.js) 聚合已有数据并托管 [Web 界面](web/index.html)。

默认资产范围为市值前 300，而非全部加密市场。移出已同步榜单的资产会归档。实际覆盖及新鲜度取决于数据源配额、仓库映射质量、增量刷新和游标规则。

## 配置

| 变量 | 用途 |
|---|---|
| `GITHUB_TOKENS` / `GITHUB_TOKEN` | GitHub 只读凭据，支持逗号分隔列表或旧版单 token。 |
| `X_CG_DEMO_API_KEY`、`ETHERSCAN_API_KEYS` | 资产与 EVM 数据凭据。 |
| `TRONGRID_API_KEY`、`HELIUS_API_KEY`、`RPC_URL_*` | 各链凭据及 RPC 地址配置。 |
| `WHALE_MIN_USD`、`WHALE_MAX_PAGES` | 普通转账阈值（默认 10 万美元）及翻页上限。 |
| `WHALES_ENABLED`、`WHALES_RPC_FALLBACK`、`WHALES_FORCE_RPC` | 链上采集及 EVM RPC 控制。 |
| `WATCH_MIN_USD`、`WATCH_ALERT_USD` | 关注钱包阈值，可能与普通转账阈值不同。 |
| `PORT`、`SCHEDULE_INTERVAL_H` | 本地 API 端口（8399）、默认调度间隔（12 小时）。 |
| `HTTPS_PROXY`、`NODE_USE_ENV_PROXY` | 仅在网络确实需要代理时设置。 |
| `SEMANTIC_LLM_URL`、`SEMANTIC_LLM_KEY`、`SEMANTIC_LLM_MODEL` | 可选模型分类，外部调用可能产生费用。 |
| `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`、`DISCORD_WEBHOOK_URL` | 可选通知，不需要时留空。 |

Node 脚本可直接在支持的平台运行，现有 npm scripts 使用 Windows Shell 语法。

## 自建部署

[Docker Compose 配置](docker/docker-compose.yml) 基于 Node 24 Alpine 镜像。准备根目录 `.env`，确保容器非 root 用户对持久化目录具有写权限，并按环境调整网络配置后执行：

```bash
cd docker
docker compose up -d --build
docker logs -f chainpulse
```

- SQLite 数据位于 `data/chainpulse.db`（WAL），日志在 `logs/`，均通过挂载持久化；清理前先备份。
- Compose 默认设置 12 小时周期及宿主机代理（`host.docker.internal`，默认端口 7890）；采用直连时应调整或删除对应配置。
- 健康检查 `/api/overview`，重启策略为 `unless-stopped`；健康检查失败本身不保证触发重启。
- 当前服务未实现应用级身份认证。应将 8399 端口限定于私有访问，并在对外暴露前增加认证及 HTTPS 访问控制。

## 开发与数据边界

```bash
node --check src/api.js
node --check src/scheduler.js
```

[package.json](package.json) 未声明自动化测试套件；语法检查不等同于实际数据源验收。

- 代码活动信号不能完整衡量项目开发情况，不构成投资建议。预警规则含最低样本阈值及结合 Release 调整严重程度的逻辑。
- 普通大额转账按近似美元金额分级（默认 10 万、100 万、1,000 万、1 亿美元）；关注钱包事件使用独立可配置阈值。
- Bitcoin 仅覆盖关注和标注地址，不是全网索引；Solana 的 Helius 路径需要凭据；EVM 原生转账覆盖不完整。参阅 [链适配器约定](src/adapters/README.md)。
- 调度清理保留 commit 60 天、事件和转账 90 天。外部 API、行情和链上数据的获取与留存应遵守提供方条款。

文档：[产品定位](docs/产品/01-产品定位.md)、[V1 PRD](docs/产品/02-PRD-ChainPulse-V1.md)、[链上大额交易设计](docs/技术/03-技术方案-链上大额交易.md)、[GitHub 活动设计](docs/技术/04-技术设计-GitHub代码更新.md)、[静态界面原型](docs/prototype/index.html)。

## 开源许可

本项目采用 [Apache License 2.0](LICENSE)（Apache-2.0）。第三方组件及外部数据仍受各自许可证、版权声明及提供方条款约束。

## 社区与安全

- [安全政策](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md)
- 非安全缺陷及功能建议请通过 [GitHub Issues](https://github.com/hqh0421/ChainPulse/issues) 提交；疑似漏洞请按安全政策报告。
