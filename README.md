# ChainPulse 链脉 · V1 Crypto Code Radar

Crypto 项目情报平台第一步：**市值 Top 300 币种的开源项目开发活跃度雷达**。

- 零依赖：Node.js ≥ 24（内置 `node:sqlite` / `fetch` / `node:http`），无需 npm install
- 数据范围：市值 Top 300 币种（CoinGecko 榜单驱动），跌出榜自动归档停采
- 采集口径：每日 1 次全量；已排除 bot 与文档类提交（README/docs/.github）

## 快速开始

> 推荐：配置好  后直接用 Docker 部署（见下方 Docker 段），自动包含以下所有步骤。

```bash
# 1. 同步市值 Top 300 币种榜单（CoinGecko 需代理）
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7892 npm run sync-coins

# 2. 币种 → GitHub 主仓库自动映射（先小范围验证，去掉 --limit 加 --all 全量）
npm run map-repos -- --limit 5

# 3. 采集开发数据（建议设置 GITHUB_TOKEN，无 token 时限额 60 次/小时）
GITHUB_TOKEN=ghp_xxx npm run collect          # 或 npm run collect -- --limit 3

# 4. 启动服务（内置调度引擎：每 12 小时自动 榜单同步+增量采集+数据清理）
npm run dev                                    # → http://localhost:8399

# 手动触发一轮完整周期（不等定时）
node -e "require('./src/scheduler').runCycle('手动').then(()=>process.exit(0))"
```

> GitHub API 无 token 时限额 60 次/小时，仅够小范围验证；正式跑 Top 300 请在
> https://github.com/settings/tokens 生成只读 token 传入；多账号多 token 用 `GITHUB_TOKENS=token1,token2`，采集器自动轮换（额度耗尽自动切换下一个）。

## 环境变量

| 变量 | 说明 |
|:---|:---|
| `GITHUB_TOKENS` | GitHub 只读 token，**逗号分隔可多个**（不同账号才叠加额度，5000/h × N） |
| `GITHUB_TOKEN` | 兼容旧写法，等价于 GITHUB_TOKENS 单值 |
| `GITHUB_STATS_CAP` | 单仓库单次 commit 增删补抓上限（默认：无 token 40 / 有 token 150） |
| `HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1` | 采集脚本访问 CoinGecko 需走本地代理 |
| `PORT` | API 端口（默认 8399） |

## 架构

```
CoinGecko 榜单 ──► sync-coins ──► coins（市值排名/链/赛道）
      │                                │
      ├── 官网爬取（discover-web，主链路）──► repos（官方自指链接优先）
      └── CoinGecko links（map-repos，兜底）──► repos（star 最高）
                                                  │
GitHub REST ─────────────────────► collect ──► commits（60 天窗口，增量）
                                                  │   ├─ events（动态 Feed / Release）
                                                  │   └─ alerts（骤降/停更/激增/集中度）
                                                  ▼
                              api.js（SQLite 聚合查询 + 静态托管）──► web/（前端）
```

- 指标口径见 [docs/产品/02-PRD-ChainPulse-V1.md](docs/产品/02-PRD-ChainPulse-V1.md) F-003
- 预警规则：30D 环比骤降 ≥50%、停更 ≥30 天、单日激增 ≥5× 活跃日中位数、Top1 集中度 ≥70%
- 数据库：`data/chainpulse.db`（SQLite，WAL），删除即重置

## Docker 部署（推荐 VPS）

部署文件在 `docker/` 目录。本机装有 Docker 的话，两条命令起全套（API + 调度引擎 + 数据持久化）：

```bash
cd docker
docker compose up -d --build
docker logs -f chainpulse                    # 实时日志（docker logs 视角）
```

宿主机日志：`logs/app-YYYYMMDD.log` 按日切分（容器挂载至 `/app/logs`），直接 `tail -f` 即可监控。

- 数据持久化：`./data`（SQLite）与 `./logs`（日志）分别挂载进容器，重建容器不丢数据
- 代理：容器内通过 `host.docker.internal:7892` 访问宿主机代理（CoinGecko 需要）
- 健康检查：`/api/overview`，异常自动重启

## 文档

- 产品：[docs/产品/01-产品定位.md](docs/产品/01-产品定位.md) ｜ [docs/产品/02-PRD-ChainPulse-V1.md](docs/产品/02-PRD-ChainPulse-V1.md)
- 技术：[docs/技术/03-技术方案-链上大额交易.md](docs/技术/03-技术方案-链上大额交易.md) ｜ [docs/技术/04-技术设计-GitHub代码更新.md](docs/技术/04-技术设计-GitHub代码更新.md)
- 原型：[docs/prototype/index.html](docs/prototype/index.html)（静态设计原型）
