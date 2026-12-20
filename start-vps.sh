#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

if [ ! -d "node_modules" ]; then
  npm install --legacy-peer-deps
fi

if [ ! -f "dist/index.html" ]; then
  npm run build
fi

export NODE_ENV=production
export PORT="${PORT:-24002}"
exec npx tsx server.ts
