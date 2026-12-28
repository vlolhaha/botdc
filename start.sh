#!/bin/bash
set -e

# Cài Tor nếu chưa có
if ! command -v tor &>/dev/null; then
    apt-get update -qq && apt-get install -y -qq tor >/dev/null 2>&1 || true
fi

# Khởi động Tor nếu chưa chạy
if ! pgrep -x tor >/dev/null 2>&1; then
    tor --daemon 2>/dev/null || true
    sleep 3
fi

# Chạy server
exec node server.js