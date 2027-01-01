#!/usr/bin/env bash
# PMV Haven Auto Assistant — 无头 Chrome 行为验证入口
# 用法: verify/harness/run.sh [--target <插件目录>] [--label v5.1.1] [--report verify/behavior-report.txt]
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$DIR/run.js" "$@"
