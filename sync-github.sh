#!/bin/bash
set -e
cd "$(dirname "$0")"

MSG="${1:-Auto backup: $(date '+%Y-%m-%d %H:%M:%S')}"

git add .
if git diff --cached --quiet; then
  echo "ℹ️ Không có thay đổi local mới để commit."
else
  git commit -m "$MSG"
fi

echo "🔄 Đang kiểm tra và kéo cập nhật mới từ GitHub (nếu có)..."
git pull --rebase origin main

git push -u origin main
echo "✅ Đã đồng bộ hai chiều với GitHub thành công!"
