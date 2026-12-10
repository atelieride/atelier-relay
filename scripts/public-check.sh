#!/usr/bin/env bash
# Refuses commits that would publish what must stay private: this repository is public.
#
#   scripts/public-check.sh                 every commit HEAD reaches (what GitHub runs on each push)
#   scripts/public-check.sh <rev-list args>  those commits only (main..HEAD, <sha> --not --remotes=origin)
#   scripts/public-check.sh --install       copies itself in as this clone's pre-push hook, for every worktree and
#                                           branch (npm install does it)
#
# As the pre-push hook (git gives the remote's name, then one line per ref on stdin) it checks the commits the push
# would add, and a refusal stops the push before anything leaves this computer.
#
# A commit is refused when:
# - its author or committer email isn't a GitHub noreply address (GitHub › Settings › Emails gives yours:
#   git config --global user.email <id>+<login>@users.noreply.github.com);
# - its message links a Claude session or anything else on claude.ai (the Claude-Session trailer);
# - it adds or changes a file under docs/superpowers/ (working notes: git-ignored);
# - it adds a line with a Cloudflare account id (account_id in a wrangler file: set CLOUDFLARE_ACCOUNT_ID instead).
set -euo pipefail

ZERO=0000000000000000000000000000000000000000

# Prints one line per problem found in the commits `git rev-list "$@"` names; fails if there was any.
check() {
  local problems
  problems=$(
    git log --format='%h%x09%ae%x09%ce' "$@" | while IFS=$'\t' read -r sha author committer; do
      for email in "$author" "$committer"; do
        case "$email" in
          (*@users.noreply.github.com | noreply@github.com) ;;
          (*) echo "$sha: the email $email isn't a GitHub noreply address" ;;
        esac
      done
    done | sort -u

    git log --format='%h%x09%B%x00' "$@" | tr '\n' ' ' | tr '\0' '\n' | grep -iE 'Claude-Session:|claude\.ai/' |
      sed -E 's/^ *([0-9a-f]+).*/\1: the message links claude.ai (a Claude-Session trailer?)/' || true

    # --diff-filter=d: taking such a file out is always fine.
    git log --format='commit %h' --name-only --diff-filter=d "$@" | awk '
      /^commit / { sha = $2; next }
      /^docs\/superpowers\// { print sha ": " $0 " is under docs/superpowers/" }' || true

    git log --format='commit %h' -p --unified=0 "$@" | awk '
      /^commit / { sha = $2; next }
      /^\+[^+]/ && /account_id/ && /[0-9a-f]{32}/ { print sha ": adds a Cloudflare account id" }' | sort -u || true
  )
  [[ -z "$problems" ]] && return 0
  {
    echo "public-check: this repository is public, and these commits would publish what must stay private:"
    echo "$problems" | sed 's/^/  /'
    echo "Fix the commits (git commit --amend, git rebase), then push again. scripts/public-check.sh says why."
  } >&2
  return 1
}

# The pre-push hook: the commits each pushed ref would add to the remote.
pre_push() {
  local remote="$1" failed=0 local_ref local_sha remote_ref remote_sha
  while read -r local_ref local_sha remote_ref remote_sha; do
    [[ "$local_sha" == "$ZERO" ]] && continue # a deleted ref publishes nothing
    if [[ "$remote_sha" != "$ZERO" ]] && git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
      check "$remote_sha..$local_sha" || failed=1
    else
      check "$local_sha" --not --remotes="$remote" || failed=1
    fi
  done
  return $failed
}

if [[ "$(basename "$0")" == "pre-push" ]]; then
  pre_push "${1:-origin}"
elif [[ "${1:-}" == "--install" ]]; then
  # The common git dir: one hook for the clone and all its worktrees, whatever branch each has checked out.
  hooks="$(git rev-parse --git-common-dir)/hooks"
  mkdir -p "$hooks"
  cp "$0" "$hooks/pre-push"
  chmod +x "$hooks/pre-push"
  echo "public-check: installed as $hooks/pre-push"
elif [[ $# -eq 0 ]]; then
  check HEAD
else
  check "$@"
fi
