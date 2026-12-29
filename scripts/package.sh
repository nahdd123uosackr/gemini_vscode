#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build
npm run test
npm run package -w gemini-web-vscode
npm run package -w gemini-web-browser
ls -lh releases/
