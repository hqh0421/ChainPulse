# Contributing / 贡献指南

**English** | [简体中文](#简体中文)

Thanks for contributing to ChainPulse. Please read the [Code of Conduct](CODE_OF_CONDUCT.md) and [Security Policy](SECURITY.md) first.

## Before opening a pull request

1. Check existing issues for duplicates; discuss significant features, API or behavior changes before undertaking them.
2. Fork the public repository and create a descriptive branch from the current default branch (`mvp`). Keep each change focused. Do not include internal code, personal files, credentials or generated data.
3. Node.js 24+ is required; no third-party npm packages are declared. From the repository root, check syntax for the changed modules (for example):

```bash
node --check src/api.js
node --check src/scheduler.js
```

There is no automated test suite declared in `package.json`. For behavior validation use a separate checkout, disposable SQLite data, synthetic/mocked responses and small samples. If a live provider test is necessary, configure your own credentials, comply with its terms, minimize requests and document costs/coverage; never post keys. Starting `src/api.js` starts a scheduler and can trigger external calls. Report syntax and behavior tests separately.

4. Update affected English and Chinese documentation together. Explain behavior changes, limitations, tests executed and any skipped checks in the PR; use the relevant issue/PR template. Never describe untested behavior as validated.
5. By submitting a contribution, confirm you have the right to contribute it under this repository's [Apache License 2.0](LICENSE), preserving applicable third-party licenses, notices and attribution. Do not include material you are not authorized to share.

Maintainers review contributions and may request changes. Merging or release timing is not guaranteed.

## 简体中文

感谢参与 ChainPulse。请先阅读[行为准则](CODE_OF_CONDUCT.md)和[安全政策](SECURITY.md)。

### 提交 Pull Request 前

1. 检索已有 Issue，避免重复；较大的功能、接口或行为变化建议先讨论。
2. Fork 公开仓库，从当前默认分支（`mvp`）建立描述清晰的分支，保持改动聚焦。不要包含内部代码、个人文件、凭据或生成数据。
3. 需要 Node.js 24+；项目未声明第三方 npm 软件包。在仓库根目录检查修改模块的语法（例如）：

```bash
node --check src/api.js
node --check src/scheduler.js
```

`package.json` 未声明自动化测试套件。行为验证使用独立副本、临时 SQLite 数据、合成/模拟响应和小样本。如确需实测数据源，应使用自己的凭据、遵守服务条款、尽量减少请求，并记录费用及覆盖范围；禁止公开密钥。启动 `src/api.js` 会同时启动调度器，可能触发外部调用。分别报告语法检查和行为验证。

4. 同步更新受影响的中英文文档；在 PR 中说明行为变化、适用限制、实际测试及跳过情况，并使用相应的 Issue/PR 模板。不得将未测试行为描述为已验证。
5. 提交贡献时请确认你有权按照本仓库的 [Apache License 2.0](LICENSE) 提供该贡献，并保留适用的第三方许可证、版权声明及署名。不要提交无权分享的材料。

维护者会审阅贡献，并可能提出修改意见。不保证合并或发布时间。
