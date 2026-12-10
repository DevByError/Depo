#!/usr/bin/env sh
# Start the web app on macOS or Linux. Run its checks and tests with: ./run.sh test
set -eu
cd "$(dirname "$0")"

# Prefer Bun: it installs the bundler's platform binary reliably, where npm's optional-dependency
# bug can leave it out ("Cannot find native binding").
if command -v bun >/dev/null 2>&1; then PM=bun
elif command -v npm >/dev/null 2>&1; then PM=npm
else
  echo "Bun (https://bun.sh/) or Node.js 20+ (https://nodejs.org/) is needed." >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing packages ..."
  "$PM" install
fi

if [ "${1:-}" = "test" ]; then
  "$PM" run typecheck
  exec "$PM" run test
fi

echo "The web app runs on http://127.0.0.1:5173"
exec "$PM" run dev
