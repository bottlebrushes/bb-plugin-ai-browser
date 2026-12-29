#!/usr/bin/env bash
# This repository is public: refuses secrets, personal data and private addresses in its files and history.
# Needs gitleaks. Runs in CI on every pull request and push.
set -euo pipefail
cd "$(dirname "$0")/.."
gitleaks git --no-banner --redact .

# A home folder of a person, a bb id, an address of a machine, an email address that is not an example's.
pattern='/(home|Users)/[A-Za-z][A-Za-z0-9._-]*|\b(thr|env|host|proj)_[a-z0-9]{10}\b|\bsslip\.io\b|\.ts\.net\b|\b([0-9]{1,3}\.){3}[0-9]{1,3}\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}'
allowed='/home/user\b|\b(127\.0\.0\.1|0\.0\.0\.0|100\.1\.2\.3|203\.0\.113\.[0-9]+|154\.0\.0\.0)\b|@example\.(com|org|test)\b|\buser:pass@host\b|git@github\.com'
found=$(git grep -nIoP "$pattern" -- . ':!*package-lock.json' ':!scripts/check-public.sh' | grep -vP "$allowed" || true)
# Not commits GitHub wrote (a merge or a squash): it uses the address the merging account shows, after this check ran.
emails=$(git log --format='%ce %h %ae%n%ce %h %ce' | grep -v '^noreply@github\.com ' | cut -d' ' -f2- | sort -u | grep -vE '@users\.noreply\.github\.com$' || true)
if [[ -n "$found$emails" ]]; then
  printf 'Private data in a public repository:\n%s\n%s\n' "$found" "$emails" >&2
  exit 1
fi
echo "No private data found."
