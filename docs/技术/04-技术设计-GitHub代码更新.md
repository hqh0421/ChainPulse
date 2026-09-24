# 04 · 技术设计：GitHub 代码更新（V1 核心功能块 · 现状）

> 状态：**已实现**，本文档沉淀当前实现的设计（与代码同步维护）
> 来源：ChatGPT 调研对话《调研币圈代码监控项目》第一部分（代码监控竞品调研）确立的产品形态 + PRD V1（Crypto Code Radar）
> 关联：[02-PRD-ChainPulse-V1](../产品/02-PRD-ChainPulse-V1.md) F-003 指标口径 ｜ [03-技术方案-链上大额交易](./03-技术方案-链上大额交易.md)（V2 挂接点）

---

## 1. 功能块概述

回答一个问题：**「这个 Crypto 项目的开发是否真实活跃？」**

能力链：市值榜单同步 → 币种↔GitHub 主仓库映射 → 增量采集 commits/Release/PR → 指标聚合 → 动态 Feed 与预警 → 前端展示。

对话调研（对话第一部分）确立的三条设计原则，均已体现在实现中：

| 调研结论 | 实现落点 |
|:--|:--|
| DeveloperActivity 证明产品形态（项目→指标→排行）但闭源不可自部署 | 自建采集：项目库 + 雷达排行 + 详情页（形态对标） |
| commit 数易被刷（格式化/自动生成/机器人/文档提交都算"活跃"） | 四层降噪：bot 剔除 + doc_only 判定 + non_protocol 仓库隔离 + 贡献者集中度预警 |
| 真正有价值的是"真实研发活动"而非"提交次数" | 活跃分 = commits 40% + 活跃开发者 40% + 新鲜度 20%（log 归一化抗极值）+ Release 加成 |

---

## 2. 模块与数据流

```
CoinGecko 榜单 ──► sync-coins.js ──► coins（市值排名/链/赛道，跌出 Top300 → archived 停采）
      │
      ├── 官网爬取（discover-web.js，主链路）──► repos（官方自指 GitHub 链接优先）
      └── CoinGecko links（map-repos.js，兜底）──► repos（star 最高者为主仓库）
                                                  │
GitHub REST ─────────────► collect.js ──► commits（60 天滚动窗口，last_commit_sha 增量游标）
                                                  │   ├─ events（新 commit 聚合 / Release 动态）
                                                  │   └─ alerts（骤降/停更/激增/集中度）
                                                  ▼
                              scheduler.js（12h 周期编排）──► api.js（聚合查询 + 静态托管）──► web/
```

- **零依赖**：Node ≥ 24 内置 `node:sqlite` / `fetch` / `node:http`；无 npm install
- 所有 HTTP 经 `lib/http.js`（超时/重试/429 退避）；GitHub 访问统一走 `lib/gh.js`（token 池）

---

## 3. 数据模型（SQLite，`data/chainpulse.db`，WAL）

| 表 | 职责 | 关键字段 |
|:--|:--|:--|
| `coins` | 币种注册表 | `cg_id`(唯一)、`rank`、`chain`/`category`、`status`(active/archived)、`mapped` |
| `repos` | 仓库映射（一币多仓） | `full_name`(唯一)、`last_commit_sha`(**增量游标**)、`last_collect`、`prs_24h/30d`、`releases_30d`、`non_protocol`(非协议仓库不计活跃度)、`description`/`readme_intro` |
| `commits` | 核心数据 | `UNIQUE(repo_id, sha)`、`additions/deletions`(stats 补抓标记)、`doc_only`(纯文档提交标记) |
| `events` | 动态 Feed | `type`(commit/release)、`adds/dels`、`occurred_at` |
| `alerts` | 预警 | `UNIQUE(coin_id, rule)`（同币同规则一条，重复命中刷新 `last_seen`）、`severity` |

删除 `data/chainpulse.db` 即重置。

---

## 4. 采集管线（collect.js）

单仓库流程 `collectRepo()`：

1. **仓库元信息**：stars / pushed_at / 默认分支
2. **简介**：README 首段摘录（仅首次或缺失时拉取，失败不阻塞）
3. **commits 增量**：近 60 天窗口（预留 30 天环比），`since` + `last_commit_sha` 双游标；`--limit N` 支持小范围验证
4. **分支补扫**：仓库 `pushed_at` 比默认分支最新提交新 1 天以上 → 扫描其他分支（发版/版本分支优先，按版本号降序），避免"主分支静默但活跃在 release 分支"的低估
5. **stats 补抓**：commit 增删行数逐条取（最新优先），上限 `GITHUB_STATS_CAP`（无 token 40 / 有 token 150）
6. **Release**：近 30 天发布数；7 天内的 Release 生成动态事件
7. **PR 计数**：近 24h / 30d（最多 3 页，超出近似）
8. **事件聚合**：本轮新 commit 聚合为一条动态事件

**降噪规则**（PRD F-003）：

- **bot 剔除**：`author_login/name` 含 `bot` 或为 `web-flow` → 不计入任何活跃度查询
- **doc_only**：commit 的变更文件全部命中文档路径（README/docs/.github 等）→ 标记，不计核心活跃度
- **non_protocol**：仓库为官网/文档/SDK 工具等非协议代码 → 隔离出活跃度口径（映射时可标记）

**预警规则**（`computeAlerts()`，仅对已采集仓库判定，未采集 ≠ 停更）：

| 规则 | 条件 | 说明 |
|:--|:--|:--|
| 活跃度骤降 | 30D 环比（近 30 天 vs 前 30 天）下降 ≥ 50% | Release 驱动型项目（commit 降但发版持续）降级提示，不误报 |
| 长期停更 | 最新提交距今 ≥ 30 天 | Release 驱动型项目降级提示 |
| 异常激增 | 近 30 天某日 ≥ 5 × 活跃日中位数 | 可能是版本发布或刷量 |
| 贡献者集中 | Top1 贡献者占比 ≥ 70%（30D） | 单点风险 |

---

## 5. 指标口径与活跃分（api.js `coinMetrics()`）

每币种聚合（均先过滤 bot + doc_only + non_protocol）：

| 指标 | 窗口 |
|:--|:--|
| `c7` / `c30` | 近 7 / 30 天 commits 数 |
| `devs30` | 近 30 天去重活跃开发者 |
| `adds` / `dels` | 近 30 天代码增删行数 |
| `last_push` | 最新提交时间 |
| `rel30` | 近 30 天 Release 数 |
| `prev30` | 前 30 天 commits（环比分母） |

**活跃分**（排行榜与详情页）：

```
score = 40 × logn(c30, maxC) + 40 × logn(devs30, maxD) + 20 × fresh30 + (rel30 > 0 ? 5 : 0)
其中 logn = log1p(v) / log1p(max)      # log 归一化抗极值
      fresh30 = max(0, 1 - 距last_push天数/30)
```

搜索排序按代币代码/名称相关度加权（符号精确 > 前缀 > 包含 > 名称…），同级按市值排名。

---

## 6. 仓库映射（双链路）

| 链路 | 脚本 | 逻辑 |
|:--|:--|:--|
| 主 | `discover-web.js` | 抓币种官网首页 HTML，提取 github org/repo 候选（过滤 issues/blog 等垃圾路径），官方自指链接可信度最高；支持 `--report` 只发现不写库 |
| 兜底 | `map-repos.js` | CoinGecko links 字段取 github 仓库，多仓时取 star 最高 |

映射结果含 `non_protocol` 人工可覆写（`repo-overrides.json` / `site-overrides.json`）。

## 7. 调度引擎（scheduler.js）

- 周期 **12h**（`INTERVAL_H`），由 api.js 启动；状态暴露于 `/api/scheduler`
- 启动补跑：距上次成功周期超过间隔 → 立即执行一轮
- 单步超时默认 60min（`SCHEDULE_STEP_TIMEOUT_MIN`），单步失败不阻塞后续步骤记录
- 周期四步：榜单同步(10min) → 官网映射发现(45min) → CoinGecko 映射兜底(45min) → 增量采集(60min)，之后数据清理
- 清理：commits 保留 60 天（环比预警需要）、events 保留 90 天

## 8. API 端点

| 端点 | 说明 |
|:--|:--|
| `GET /api/overview` | 全局 KPI（币数/仓库数/24h commits/PR/开发者/已采集数），兼健康检查 |
| `GET /api/coins?q=&chain=&top=&archived=` | 项目列表 + 指标 + 12 天趋势 + 活跃分（搜索相关度排序） |
| `GET /api/coins/:id` | 详情：指标/环比/仓库/30 天趋势/Top5 贡献者/最近 8 条 commit/预警/活跃排名 |
| `GET /api/events?limit=` | 全局动态 Feed |
| `GET /api/alerts` | 预警中心（severity 排序） |
| `GET /api/scheduler` | 调度状态与历史 |

## 9. 运行与部署

```bash
# 手动分步
npm run sync-coins / map-repos / collect / dev / discover

# 一键（含调度引擎，12h 自动周期）
npm run dev          # → http://localhost:8399
```

- Docker：`docker/`（`node:24-alpine` + tini，零依赖直接拷贝运行）；`data/`、`logs/` volume 持久化；健康检查 `/api/overview`
- GitHub 额度：无 token 60/h（仅够验证）；`GITHUB_TOKENS=t1,t2` 多账号池轮换（5000/h × N），余量 < 200 预防性轮换，403/429 自动切换
- 日志：`logs/app-YYYYMMDD.log` 按日切分（UTF-8）

## 10. 预留挂接点（通往 V2）

- `coins.id` 是全平台主键：V2 的 `transfers` / `token_contracts` 经 `coin_id` 挂接，项目详情页 F-005 预留的 On-chain 区块由 V2 填充
- `events.type` 枚举已抽象（当前 `commit | release`，V2 追加 `whale`），Feed 天然支持多源混排
- `alerts` 的 `rule` 为自由文本规则名，V2 背离信号（链上热 × 开发冷）可平行新增规则而不动表结构
