#!/usr/bin/env bash
# ChainPulse 开源同步：把本地分支的改动以「普通提交」增量推到 GitHub。
#
# 与 monitor_stock 的差异（不要照搬那边的净化逻辑）：
#   - ChainPulse 的 GitHub 本来就是完整历史、两边 HEAD 一致，历史无真实密钥残留，
#     .env 已被 gitignore 且从未入库 —— 所以**不需要净化步骤**。
#   - 默认分支是 mvp（不是 master）；脚本用当前检出的分支，可用参数覆盖。
#
# 纪律：
#   1. Gitee(origin) 与 GitHub(github) 都是完整历史镜像，两边内容应保持一致；
#      本地是事实源，GitHub 只接收本地分支上的普通 push。
#   2. 推送前校验同步标记：远端 HEAD 与标记不符（有未回流 PR 或网页改动）时
#      拒绝推送，避免覆盖贡献者的合并提交。**普通 push，绝不用 --force**。
#   3. 绝不把 .env / data / .workbuddy 推上去（gitignore 已覆盖，自检再兜底）。
#
# 用法：
#   HTTPS_PROXY=http://127.0.0.1:7892 https_proxy=http://127.0.0.1:7892 \
#     bash scripts/publish_github.sh [branch]        # 默认当前分支
set -euo pipefail

REPO_ROOT=$(git rev-parse --show-toplevel)
cd "$REPO_ROOT"

BRANCH="${1:-$(git rev-parse --abbrev-ref HEAD)}"
if [ "$BRANCH" = "HEAD" ]; then
  echo "!! 处于 detached HEAD，请指定分支" >&2
  exit 1
fi
REMOTE_URL=$(git remote get-url github)
MARKER="$REPO_ROOT/.workbuddy/github-synced-head-${BRANCH}"

echo "==> 检查 ${BRANCH} 是否有未回流的提交"
mkdir -p "$(dirname "$MARKER")"
CURRENT_REMOTE=$(git ls-remote "$REMOTE_URL" "refs/heads/${BRANCH}" | awk '{print $1}')
if [ -z "$CURRENT_REMOTE" ]; then
  echo "!! GitHub 上不存在分支 ${BRANCH}，请先手动建立" >&2
  exit 1
fi
if [ -f "$MARKER" ]; then
  SYNCED=$(cat "$MARKER")
  if [ "$CURRENT_REMOTE" != "$SYNCED" ]; then
    echo "!! GitHub ${BRANCH} HEAD ($CURRENT_REMOTE) 与同步记录 ($SYNCED) 不一致。" >&2
    echo "   说明有 PR 合并或网页改动尚未回流，请先运行 scripts/merge_github_pr.sh" >&2
    exit 1
  fi
else
  echo "   首次运行：把当前远端 HEAD 记为基线 $(echo "$CURRENT_REMOTE" | cut -c1-7)"
fi

# 泄露自检：只匹配真实密钥值格式，排除本脚本自身（含正则字面量）与占位示例文件
echo "==> 泄露自检（工作树不应含真实密钥值）"
if grep -rInE "ghp_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9]{24,}|xox[baprs]-[A-Za-z0-9-]{20,}" \
    --exclude=publish_github.sh --exclude=.env.example --exclude-dir=.git \
    --exclude-dir=node_modules --exclude-dir=.workbuddy --exclude-dir=data \
    --exclude-dir=logs --exclude-dir=.tmp-cex . ; then
  echo "!! 疑似含真实密钥值，中止发布" >&2
  exit 1
fi

# 确认待推送内容相对远端的关系（应快进，不允许分叉）
echo "==> 拉取 GitHub ${BRANCH} 最新历史做快进检查"
git fetch -q github "$BRANCH"
LOCAL_HEAD=$(git rev-parse "$BRANCH")
if ! git merge-base --is-ancestor FETCH_HEAD "$LOCAL_HEAD"; then
  echo "!! 本地 ${BRANCH} 不是 GitHub 远端的快进（历史分叉）。" >&2
  echo "   请先回流或 rebase，禁止强推。" >&2
  exit 1
fi

if [ "$LOCAL_HEAD" = "$CURRENT_REMOTE" ]; then
  echo "==> 与 GitHub 内容一致，无需推送"
  echo "$CURRENT_REMOTE" > "$MARKER"
  exit 0
fi

echo "==> 普通推送 ${BRANCH} 到 GitHub（非 --force）"
git push "$REMOTE_URL" "${BRANCH}:${BRANCH}"

NEW_HEAD=$(git ls-remote "$REMOTE_URL" "refs/heads/${BRANCH}" | awk '{print $1}')
echo "$NEW_HEAD" > "$MARKER"
echo "==> 完成。GitHub ${BRANCH}: $(echo "$CURRENT_REMOTE" | cut -c1-7)..$(echo "$NEW_HEAD" | cut -c1-7)"
