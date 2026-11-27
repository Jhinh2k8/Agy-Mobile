#!/bin/bash
set -e
cd "$(dirname "$0")"

MSG="${1:-Auto backup: $(date '+%Y-%m-%d %H:%M:%S')}"

git add .
if git diff --cached --quiet; then
  echo "ℹ️ Không có thay đổi mới để commit."
else
  git commit -m "$MSG"
fi
git push -u origin main
echo "✅ Đã đồng bộ lên GitHub thành công!"
