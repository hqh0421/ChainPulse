# ChainPulse

**English** | [简体中文](README.zh-CN.md)

A crypto project intelligence platform for research: **V1 Crypto Code Radar** tracks development activity across public code repositories associated with the top 300 cryptocurrencies by market capitalization; **V2** monitors large on-chain transfers.

- Dependency-free runtime: Node.js ≥ 24, using built-in `node:sqlite`, `fetch`, and `node:http`; no `npm install` required.
- Coverage follows the CoinGecko top-300 list. Assets that leave the list are archived and no longer collected.
- Collection runs on a 12-hour default schedule, collecting updates incrementally. Code metrics exclude bots and documentation-only commits; on-chain transfers are classified by approximate USD value (stored at ≥$100K by default).

## Quick start

> Recommended: copy `.env.example` to `.env`, fill in your own API credentials as needed, and deploy using Docker below. Never commit `.env`. The direct Node.js commands below are cross-platform; the original npm scripts use Windows command syntax.

```bash
# 1. Synchronize the top 300 assets and prices for USD conversion.
node src/sync-coins.js                       # Configure a proxy in .env if needed.

# 2. Map assets to GitHub repositories; start small (use --all for all).
node src/map-repos.js --limit 5

# 3. Collect developer activity; configure a read-only GitHub token.
node src/collect.js --limit 3               # Start with a small verification run.

# 4. V2 whale transfers: build contract mappings across eight chains first
#    (incremental; the original README estimated ~11 minutes for a first full run).
node src/sync-contracts.js
node src/collect-whales.js                   # Configure the API keys in .env.

# 5. Start the API and scheduler (default 12 hours):
#    asset sync + contract/repository mapping + collection + market snapshot
#    + classification + optional notification + retention cleanup.
node src/api.js                             # http://localhost:8399

# Run one full cycle manually, without waiting for the scheduler.
node -e "require('./src/scheduler').runCycle('manual').then(()=>process.exit(0))"
```

Unauthenticated GitHub API access has limited capacity; for top-300 monitoring, create a read-only token at <https://github.com/settings/tokens>. The collector supports comma-separated `GITHUB_TOKENS` values and rotates configured credentials. Always respect the actual provider quota and terms.

## Environment variables

| Variable | Description |
|:---|:---|
| `GITHUB_TOKENS` | One or more comma-separated read-only tokens; limits depend on GitHub account and policy. |
| `GITHUB_TOKEN` | Legacy single-token configuration. |
| `GITHUB_STATS_CAP` | Maximum commit-addition/deletion backfills per repository per run (default: 40 without a token, 150 with one). |
| `ETHERSCAN_API_KEYS` | Comma-separated Etherscan V2 keys; provider quotas and supported chains depend on the plan. The EVM adapter covers five chains; missing credentials may skip chains or use configured public RPC paths. |
| `WHALE_MIN_USD` | Transfer storage threshold in USD, default 100000. |
| `WHALE_MAX_PAGES` | Page limit per contract per run, default 3 × 1000 entries; a cursor preserves subsequent progress. |
| `WHALES_ENABLED` / `WHALES_RPC_FALLBACK` | Collection switch / public RPC fallback on Etherscan failure (both enabled by default). |
| `HTTPS_PROXY` / `NODE_USE_ENV_PROXY=1` | Configure only as needed for network access. |
| `PORT` | API port, default 8399. |
| `X_CG_DEMO_API_KEY` | CoinGecko Demo API key for asset synchronization and repository mapping. |
| `SCHEDULE_INTERVAL_H` | Collection interval in hours, code default 12. |
| `WHALES_FORCE_RPC` | Set to `1` for the EVM public RPC path; node limitations or missing credentials can leave coverage gaps. |
| `TRONGRID_API_KEY` / `HELIUS_API_KEY` | Optional Tron quota increase / required for the Solana Helius path. |
| `RPC_URL_BSC` etc. | Per-chain RPC overrides; see `.env.example`. |
| `WATCH_MIN_USD` / `WATCH_ALERT_USD` | Watch-wallet persistence and event thresholds; see `.env.example`. |
| `SEMANTIC_LLM_URL` / `SEMANTIC_LLM_KEY` / `SEMANTIC_LLM_MODEL` / `SEMANTIC_LLM_DELAY_MS` | Optional classification of low-confidence commits; rules are the default, external model calls may incur charges. |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` / `DISCORD_WEBHOOK_URL` | Optional notifications; skipped if not configured. |

## Architecture

![ChainPulse architecture](docs/images/architecture.en.svg)

```text
CoinGecko list ──► sync-coins ──► coins (cap rank / price / chain / sector)
      │                              │
      ├── sync-contracts ──► token_contracts (eight-chain contract tuples)
      ├── Website discovery (discover-web, primary) ──► repos (official links)
      └── CoinGecko links (map-repos, fallback) ──► repos (highest stars)
                                                       │
GitHub REST ───────────────────► collect ──► commits (60-day window, incremental)
                                                       │ ├─ events (feed / release)
                                                       │ └─ alerts (drop / stale / spike / concentration)
Chain adapters (EVM/Tron/Solana/BTC) ► collect-whales ► transfers (USD levels, cursor)
                                                       │ └─ L3/L4 whale events
                                                       ▼
                              api.js (SQLite aggregation + static hosting) ──► web/
```

- See F-003 in the [V1 PRD](docs/产品/02-PRD-ChainPulse-V1.md) for the metric definitions and the [large-transfer design](docs/技术/03-技术方案-链上大额交易.md) for classification.
- Alert rules: ≥50% 30-day month-over-month decline; no update for ≥30 days; one-day spike ≥5× the median active day; top-one contributor concentration ≥70%.
- Transfer levels: 🟢 ≥$100K | 🟡 ≥$1M | 🟠 ≥$10M | 🔴 ≥$100M. Prices are approximations at collection time.
- Database: `data/chainpulse.db` (SQLite, WAL). Back up before deleting; deletion resets state.
- The [chain adapter contract](src/adapters/README.md) describes EVM (five chains), Tron, Solana and Bitcoin. Bitcoin covers watched/labeled addresses, not a network-wide index. Solana's Helius path requires credentials. EVM native-coin transfer coverage is incomplete.
- The scheduler also synchronizes DefiLlama market snapshots, rule-based classification (optional LLM), and optional Telegram / Discord notifications, with rolling retention: commits 60 days, events/transfers 90 days.

## Docker deployment (recommended for a VPS)

Deployment files are under `docker/`. After configuring `.env`, run the API, scheduler and persistent data services:

```bash
cd docker
docker compose up -d --build
docker logs -f chainpulse
```

Daily logs are in the repository's `logs/app-YYYYMMDD.log`; the container mounts this under `/app/logs`.

- Data persistence: repository-root `data/` (SQLite) and `logs/` are bind-mounted; rebuilding the container does not discard them.
- Proxy: the supplied Compose file uses `host.docker.internal:${HOST_PROXY_PORT:-7890}`; set the actual port in `docker/.env`, or adjust Compose for a directly connected deployment.
- Health check: `/api/overview`; the container has `restart: unless-stopped`. A failed health check alone does not guarantee a restart. Restrict access to port 8399 with a firewall and reverse proxy/TLS in production.

## Documentation

- Product: [Positioning](docs/产品/01-产品定位.md) · [V1 PRD](docs/产品/02-PRD-ChainPulse-V1.md)
- Technical: [On-chain transfer design](docs/技术/03-技术方案-链上大额交易.md) · [GitHub activity design](docs/技术/04-技术设计-GitHub代码更新.md)
- [Static UI prototype](docs/prototype/index.html)

The linked design documents and the current UI may be in Chinese.

## Research boundaries and licensing

- The project observes public source-code activity and on-chain records; it cannot establish all development activity, all transfers, or investment performance. It is not investment advice. Approximate USD valuations, repository mappings, API quotas, connectivity and chain-index coverage affect results.
- Follow the providers' terms when accessing and retaining external API/market/chain data. Keep credentials in the runtime environment, never in tracked files.
- The current public branch does not include a `LICENSE` file. This document does not grant additional rights; ask the maintainer about permitted use, modification and redistribution.
