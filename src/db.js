'use strict';
/** 数据库初始化与连接（node:sqlite，零依赖） */
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'chainpulse.db'));
db.exec('PRAGMA journal_mode = WAL;');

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
`);

// 轻量迁移：旧库补列
try { db.exec('ALTER TABLE repos ADD COLUMN non_protocol INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
try { db.exec('ALTER TABLE repos ADD COLUMN releases_30d INTEGER NOT NULL DEFAULT 0'); } catch (e) {}
try { db.exec('ALTER TABLE repos ADD COLUMN description TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE repos ADD COLUMN readme_intro TEXT'); } catch (e) {}

module.exports = db;
