'use strict';
/** 数据库初始化与连接（node:sqlite，零依赖） */
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'chainpulse.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 15000;');   // 写入撞车（如手动跑脚本遇调度周期在写）时等待而非报错

db.exec(`
CREATE TABLE IF NOT EXISTS coins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cg_id TEXT UNIQUE NOT NULL,          -- CoinGecko coin id
  rank INTEGER,                        -- 市值排名（每日同步）
  name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  chain TEXT,                          -- 链/赛道分类（来自 CoinGecko categories）
  category TEXT,
  website TEXT,
  status TEXT NOT NULL DEFAULT 'active',  -- active | archived（跌出 Top300）
  mapped INTEGER NOT NULL DEFAULT 0,   -- 是否已映射 GitHub 主仓库
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coin_id INTEGER NOT NULL REFERENCES coins(id),
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  full_name TEXT UNIQUE NOT NULL,      -- owner/name
  stars INTEGER DEFAULT 0,
  pushed_at TEXT,
  last_collect TEXT,
  last_commit_sha TEXT,                -- 增量游标
  prs_24h INTEGER DEFAULT 0,
  prs_30d INTEGER DEFAULT 0,
  UNIQUE(coin_id, full_name)
);
CREATE TABLE IF NOT EXISTS commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  sha TEXT NOT NULL,
  author_name TEXT,
  author_login TEXT,
  committed_at TEXT NOT NULL,
  message TEXT,
  additions INTEGER,
  deletions INTEGER,
  stats_fetched INTEGER NOT NULL DEFAULT 0,  -- 是否已取增删行数
  doc_only INTEGER NOT NULL DEFAULT 0,       -- 纯文档类提交（不计核心活跃度）
  UNIQUE(repo_id, sha)
);
CREATE INDEX IF NOT EXISTS idx_commits_repo_time ON commits(repo_id, committed_at);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coin_id INTEGER,
  repo_id INTEGER,
  type TEXT NOT NULL,                  -- commit | release
  text TEXT NOT NULL,
  adds INTEGER DEFAULT 0,
  dels INTEGER DEFAULT 0,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coin_id INTEGER NOT NULL,
  rule TEXT NOT NULL,                  -- 活跃度骤降 | 长期停更 | 异常激增 | 贡献者集中
  severity TEXT NOT NULL,              -- high | mid | low
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  UNIQUE(coin_id, rule)                -- 同币同规则只保留一条，重复命中刷新 last_seen
);

-- V2 链上大额：Token+Chain+Contract 三元组（CoinGecko platforms 驱动，随榜单周期刷新）
CREATE TABLE IF NOT EXISTS token_contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coin_id INTEGER NOT NULL REFERENCES coins(id),
  chain TEXT NOT NULL,                 -- ethereum | bsc | arbitrum | base | polygon
  contract TEXT NOT NULL,              -- 合约地址（小写）
  decimals INTEGER,
  UNIQUE(chain, contract)
);
CREATE INDEX IF NOT EXISTS idx_token_contracts_coin ON token_contracts(coin_id);

-- 大额转账（USD 阈值过滤后入库；级别 1=🟢$100K 2=🟡$1M 3=🟠$10M 4=🔴$100M）
CREATE TABLE IF NOT EXISTS transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coin_id INTEGER,
  chain TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  block_number INTEGER,
  block_time TEXT NOT NULL,            -- ISO（UTC）
  contract TEXT NOT NULL,
  symbol TEXT,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  amount REAL,                         -- 已除 decimals
  amount_usd REAL NOT NULL,            -- 采集时点近似价折算
  level INTEGER NOT NULL,              -- 1..4
  source TEXT NOT NULL DEFAULT 'etherscan',  -- 数据来源：etherscan | rpc
  created_at TEXT NOT NULL,
  UNIQUE(chain, tx_hash, contract, from_addr, to_addr, amount)
);
CREATE INDEX IF NOT EXISTS idx_transfers_time ON transfers(block_time DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_coin ON transfers(coin_id, block_time DESC);

-- V2.1 预留：地址标签（交易所/金库等实体标注，种子见 address-labels.json）
CREATE TABLE IF NOT EXISTS address_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  label TEXT NOT NULL,                 -- 如 Binance / Tether Treasury
  entity TEXT,
  source TEXT,
  UNIQUE(chain, address)
);

-- B 路线：关注钱包名单（真源为 watch-wallets.json，每轮镜像同步）
CREATE TABLE IF NOT EXISTS watch_wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain TEXT NOT NULL,                 -- ethereum | bsc | arbitrum | base | polygon
  address TEXT NOT NULL,               -- 钱包地址（小写）
  alias TEXT,                          -- 备注名（如 "Binance 热钱包14"）
  created_at TEXT NOT NULL,
  UNIQUE(chain, address)
);

-- 大额采集增量游标（每 链+合约 一条；fail_count ≥2 且开启兜底时该对切 RPC）
CREATE TABLE IF NOT EXISTS whale_cursors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain TEXT NOT NULL,
  contract TEXT NOT NULL,
  cursor_block INTEGER,                -- 已处理到的区块（含）
  cursor_time TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  source TEXT,                         -- 上一轮成功使用的来源
  updated_at TEXT,
  UNIQUE(chain, contract)
);

-- V2.3 市场脉搏：DefiLlama 每日快照（TVL 按 gecko_id 映射到币种；价格批量取）
CREATE TABLE IF NOT EXISTS market_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coin_id INTEGER NOT NULL REFERENCES coins(id),
  tvl_usd REAL,                        -- 该币原生链 TVL（L1 gas token 语义；ERC20 代币为 NULL）
  price_usd REAL,                      -- DefiLlama 现价（CoinGecko 之外第二价源）
  captured_at TEXT NOT NULL,
  UNIQUE(coin_id, captured_at)
);
CREATE INDEX IF NOT EXISTS idx_market_coin_time ON market_snapshots(coin_id, captured_at DESC);

-- V2.3 推送状态：每条预警按 规则+渠道 记录已推送时的 last_seen，避免重复刷屏
CREATE TABLE IF NOT EXISTS notify_state (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,               -- telegram | discord
  alert_key TEXT NOT NULL,             -- coin_id:rule
  last_seen TEXT NOT NULL,
  UNIQUE(channel, alert_key)
);
`);

// 轻量迁移：旧库补列
try { db.exec('ALTER TABLE repos ADD COLUMN non_protocol INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
try { db.exec('ALTER TABLE repos ADD COLUMN releases_30d INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
try { db.exec('ALTER TABLE repos ADD COLUMN description TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE repos ADD COLUMN readme_intro TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE coins ADD COLUMN price_usd REAL'); } catch (e) {}  // V2：榜单同步时刷新，大额 USD 折算用
try { db.exec('ALTER TABLE address_labels ADD COLUMN type TEXT'); } catch (e) {}  // exchange | issuer（KPI 交易所流向分类用）
try { db.exec('ALTER TABLE commits ADD COLUMN semantic_tag TEXT'); } catch (e) {}  // V2.3：LLM/bugfix/feature 等语义标签
try { db.exec('ALTER TABLE commits ADD COLUMN semantic_source TEXT'); } catch (e) {}  // V2.3：rule | llm（标签来源）

module.exports = db;
