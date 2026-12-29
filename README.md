# ChainPulse

**English** | [简体中文](README.zh-CN.md)

An open-source crypto project intelligence dashboard for research. **Crypto Code Radar** tracks public repository activity for assets in the CoinGecko market-cap list; **on-chain monitoring** tracks large transfers and configured wallet addresses where data sources permit.

## Features

- Asset list, approximate prices, official-site repository discovery and CoinGecko link fallback.
- Incremental collection of GitHub commits and releases; core-activity metrics exclude identified bots and documentation-only commits. Alerts highlight inactivity, declines, spikes and concentrated contributions under defined thresholds.
- On-chain adapters for five EVM chains, Tron, Solana and Bitcoin; approximate USD transfer tiers and watched-wallet events.
- Local SQLite storage, web dashboard, CSV exports, scheduler status, market snapshots, rules-based commit classification and optional model classification/Telegram/Discord notices.

No third-party npm packages are declared. The runtime uses Node.js 24+ built-in modules (including `node:sqlite`, `fetch` and `node:http`).

## Quick start

Use Node.js 24+ from the repository root. Copy [.env.example](.env.example) to `.env`, configure credentials as needed, and keep secrets out of Git. Run on a separate development checkout if testing; these commands make external API requests and write the local database.

```bash
node src/sync-coins.js
node src/map-repos.js --limit 5
node src/collect.js --limit 3
node src/api.js
```

Open `http://localhost:8399`. The API starts the scheduler automatically, including an initial run if data is stale; the default interval is 12 hours. To test on-chain collection, configure the provider keys first:

```bash
node src/sync-contracts.js
node src/collect-whales.js --limit 3
```

The first contract-mapping run may require substantial provider quota. Use small development samples and respect API terms; missing credentials, rate limits or connection failures can leave data gaps.

## Architecture

![ChainPulse architecture](docs/images/architecture.en.svg)

[The scheduler](src/scheduler.js) runs asset sync, contract and repository mapping, collection, market snapshots (DefiLlama), classification, optional alerts delivery and retention cleanup sequentially. All modules share the [SQLite schema](src/db.js); [the API](src/api.js) aggregates stored results and serves the [web interface](web/index.html).

The default asset scope is the top 300, not the entire crypto market. Assets outside the synchronized list are archived. Provider quotas, repository mapping quality and incremental refresh/cursor rules determine actual coverage and freshness.

## Configuration

| Variables | Purpose |
|---|---|
| `GITHUB_TOKENS` / `GITHUB_TOKEN` | Read-only GitHub credentials; comma-separated list or legacy single token. |
| `X_CG_DEMO_API_KEY`, `ETHERSCAN_API_KEYS` | Asset and EVM data credentials. |
| `TRONGRID_API_KEY`, `HELIUS_API_KEY`, `RPC_URL_*` | Chain-specific credentials and RPC overrides. |
| `WHALE_MIN_USD`, `WHALE_MAX_PAGES` | General transfer threshold (default $100K) and page limit. |
| `WHALES_ENABLED`, `WHALES_RPC_FALLBACK`, `WHALES_FORCE_RPC` | On-chain collection and EVM RPC controls. |
| `WATCH_MIN_USD`, `WATCH_ALERT_USD` | Watched-wallet thresholds, which may differ from general transfers. |
| `PORT`, `SCHEDULE_INTERVAL_H` | Local API port (8399) and interval (12 hours by default). |
| `HTTPS_PROXY`, `NODE_USE_ENV_PROXY` | Set only if network access requires a proxy. |
| `SEMANTIC_LLM_URL`, `SEMANTIC_LLM_KEY`, `SEMANTIC_LLM_MODEL` | Optional model classification; external requests can incur charges. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `DISCORD_WEBHOOK_URL` | Optional notifications; unset if undesired. |

The Node scripts run directly on supported operating systems. The existing npm scripts use Windows shell syntax.

## Self-hosting

The [Docker Compose configuration](docker/docker-compose.yml) uses a Node 24 Alpine image. Prepare the root `.env`, ensure the container's non-root user can write to the mounted data/log directories, and adjust network configuration for your environment before running:

```bash
cd docker
docker compose up -d --build
docker logs -f chainpulse
```

- SQLite data at `data/chainpulse.db` (WAL) and logs in `logs/` are bind-mounted; back up persistent data before cleanup.
- The supplied Compose configuration sets a 12-hour schedule and a host proxy (`host.docker.internal`, default port 7890); adjust/remove the corresponding settings for direct access.
- Health endpoint: `/api/overview`. Container restart policy is `unless-stopped`; health failures alone do not guarantee a restart.
- The service has no application-level authentication in this snapshot. Bind/restrict port 8399 to private access, and add authenticated HTTPS access controls before exposure.

## Development and data boundaries

```bash
node --check src/api.js
node --check src/scheduler.js
```

There is no automated test suite declared in [package.json](package.json); syntax checks are not live provider acceptance.

- Code signals are observations, not investment advice or a complete measure of development. Alert rules include minimum sample thresholds and release-aware severity adjustments.
- General large-transfer levels are based on approximate USD value ($100K, $1M, $10M, $100M at the default threshold). Watched-wallet events have separate configurable thresholds.
- Bitcoin covers watched/labeled addresses, not a full-network index; the Solana Helius path requires credentials; EVM native transfer coverage is incomplete. See the [adapter contract](src/adapters/README.md).
- Scheduled cleanup retains commits for 60 days and events/transfers for 90 days. Follow third-party terms when accessing and retaining API, market and chain data.

Documentation (mostly Chinese): [product positioning](docs/产品/01-产品定位.md), [V1 PRD](docs/产品/02-PRD-ChainPulse-V1.md), [on-chain transfer design](docs/技术/03-技术方案-链上大额交易.md), [GitHub activity design](docs/技术/04-技术设计-GitHub代码更新.md), [static UI prototype](docs/prototype/index.html).

## License

Licensed under the [Apache License 2.0](LICENSE) (Apache-2.0). Third-party components and external data remain subject to their respective licenses, notices and provider terms.

## Community and security

- [Security policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md)
- Use [GitHub Issues](https://github.com/hqh0421/ChainPulse/issues) for non-security bugs and feature requests; follow the security policy for potential vulnerabilities.
