#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/build.mjs
mkdir -p ../releases
rm -f ../releases/gemini-web-chrome.zip
(cd dist && zip -qr ../../releases/gemini-web-chrome.zip .)
echo "chrome zip -> releases/gemini-web-chrome.zip"
