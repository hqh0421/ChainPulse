# Security policy / 安全政策

**English** | [简体中文](#简体中文)

## Reporting a vulnerability

Please report plausible vulnerabilities affecting the public ChainPulse repository, including credential leakage; unsafe external HTTP/RPC requests and URL handling; repository or chain data injection; API access or data export exposure; unsafe rendering or CSV output; inaccurate classification or valuations caused by a reproducible integrity flaw; dependency or deployment risks.

- Go to the repository's [Security tab](https://github.com/hqh0421/ChainPulse/security). If **Report a vulnerability** (private vulnerability reporting) is available, use it to share details privately.
- If no private-reporting option is available, open a public issue only to ask maintainers for a secure contact channel. **Do not include vulnerability details, proof of concept, screenshots, sensitive files or reproduction steps in a public issue.** Wait until an appropriate private channel is agreed.
- In the private report, include the affected commit or version, environment, impact, minimal safe reproduction and any suggested mitigation.
- Use synthetic data, mock responses and disposable databases. Do not include API keys, tokens, webhooks, private wallet associations, customer data, or unredacted logs. Do not test other people's services, probe production deployments or exceed provider quotas.

Please allow maintainers to investigate and coordinate disclosure before making technical details public. Reporting does not authorize testing against other people's systems. No supported-version schedule or response-time guarantee is published; use the latest public source when feasible and specify the exact commit tested.

## 简体中文

### 漏洞报告

请报告影响 ChainPulse 公开仓库的真实或疑似安全漏洞，包括凭据泄露、外部 HTTP/RPC 请求与 URL 处理风险、仓库或链上数据注入、API 访问和数据导出暴露、不安全渲染或 CSV 输出、可复现的数据完整性漏洞导致的分类/估值错误、依赖和部署风险。

- 进入仓库的 [Security 标签页](https://github.com/hqh0421/ChainPulse/security)。如已开启 **Report a vulnerability** 私密漏洞报告功能，请通过此渠道提交。
- 若未显示私密报告入口，仅可在公开 Issue 询问维护者如何建立安全联系渠道。**不要在公开 Issue 中披露漏洞详情、利用示例、截图、敏感文件或复现步骤。** 等适当的私密渠道确认后再提交详情。
- 私密报告应包含受影响的提交或版本、环境、风险影响、最小安全复现及可能的缓解措施。
- 使用合成数据、模拟响应和临时数据库；不要附带 API 密钥、令牌、Webhook、私密的钱包关联、客户数据或未脱敏日志。不要测试他人服务、探测生产部署或超出数据源限额。

请留出时间供维护者调查并协调披露，再公开技术详情。报告漏洞不代表获得测试他人系统的授权。目前未公布受支持版本计划或响应时限承诺；如条件允许请使用最新公开源码，并注明实际测试的提交。
