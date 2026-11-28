#!/usr/bin/env bash
# 回流：把 GitHub 上已合并的 PR 提交 cherry-pick 回本地分支，再推 Gitee。
#
# 与 monitor_stock 同构，但：
#   - 默认分支 mvp（用当前检出分支，可参数覆盖）；
#   - 不需要任何净化/还原步骤——ChainPulse 两边本来就是完整历史镜像。
#
# 为什么 cherry-pick 而不是整树拉回：GitHub 上可能有网页改动或他人 PR，
# 整树覆盖会丢本地尚未推送的工作；只搬运提交粒度最安全。
#
# 用法：
#   bash scripts/merge_github_pr.sh <提交sha> [另一个sha ...]
#   bash scripts/merge_github_pr.sh --auto       # 自动找出 GitHub 上领先标记点的提交
#   bash scripts/merge_github_pr.sh --dry-run    # 只列出将要回流的提交
set -euo pipefail

REPO_ROOT=$(git rev-parse --show-toplevel)
cd "$REPO_ROOT"

BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$BRANCH" = "HEAD" ]; then
  echo "!! 处于 detached HEAD，请先在目标分支上操作" >&2
  exit 1
fi
MARKER="$REPO_ROOT/.workbuddy/github-synced-head-${BRANCH}"
REMOTE_URL=$(git remote get-url github)
MODE="${1:-}"
DRY_RUN=0
[ "$MODE" = "--dry-run" ] && DRY_RUN=1

if [ ! -f "$MARKER" ]; then
  echo "!! 找不到同步标记 $MARKER，请先运行 publish_github.sh 建立基线" >&2
  exit 1
fi
SYNCED=$(cat "$MARKER")

echo "==> 拉取 GitHub ${BRANCH} 最新历史（不改动工作区）"
git fetch -q "$REMOTE_URL" "$BRANCH"
GH_HEAD=$(git rev-parse FETCH_HEAD)

if [ "$MODE" = "--auto" ] || [ "$MODE" = "--dry-run" ]; then
  CANDIDATES=$(git log --reverse --format='%H%x09%s' "$SYNCED..$GH_HEAD" \
    | awk -F'\t' 'length($1)>0 {print $1}')
  if [ -z "$CANDIDATES" ]; then
    echo "==> 没有需要回流的提交（GitHub ${BRANCH} HEAD: ${GH_HEAD:0:7}）"
    exit 0
  fi
  echo "==> 候选提交："
  for sha in $CANDIDATES; do
    git log -1 --format='  %h  %s  (by %an)' "$sha"
  done
else
  CANDIDATES=""
  for arg in "$@"; do
    sha=$(git rev-parse "$arg" 2>/dev/null || true)
    if [ -z "$sha" ]; then
      echo "!! 无法解析提交：$arg" >&2
      exit 1
    fi
    if ! git merge-base --is-ancestor "$sha" "$GH_HEAD" 2>/dev/null; then
      echo "!! 提交 $arg 不在 github/${BRANCH} 历史上，拒绝回流" >&2
      exit 1
    fi
    CANDIDATES="$CANDIDATES $sha"
  done
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "==> --dry-run：仅列出，未改动任何文件"
  exit 0
fi

echo "==> cherry-pick 到本地 ${BRANCH}"
for sha in $CANDIDATES; do
  parents=$(git rev-list --parents -n 1 "$sha" | wc -w)
  if [ "$parents" -gt 2 ]; then
    echo "  -- merge commit，按 -m 1 挑选：${sha:0:7}"
    git cherry-pick -m 1 "$sha"
  else
    echo "  -- 普通提交：${sha:0:7}"
    git cherry-pick "$sha"
  fi
done

echo "==> 推送 Gitee（origin/${BRANCH}）"
git push origin "${BRANCH}:${BRANCH}"

echo "$GH_HEAD" > "$MARKER"
echo "==> 完成。已回流 $(echo $CANDIDATES | wc -w) 个提交，标记更新为 ${GH_HEAD:0:7}"
