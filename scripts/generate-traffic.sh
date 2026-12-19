#!/usr/bin/env bash
# Sends a mix of good, declined and invalid orders so the dashboards and
# Jaeger have something to show. Usage: ./scripts/generate-traffic.sh [count] [base_url]
set -euo pipefail
COUNT="${1:-50}"
BASE_URL="${2:-http://localhost:3000}"

for i in $(seq 1 "$COUNT"); do
  case $((i % 10)) in
    0) amount=25000 ;;   # declined by the payment provider
    5) amount=-1 ;;      # rejected by validation
    *) amount=$((RANDOM % 2000 + 1)) ;;
  esac
  curl -s -o /dev/null -w "%{http_code} " -X POST "$BASE_URL/orders" \
    -H 'content-type: application/json' \
    -H "x-request-id: load-$i" \
    -d "{\"customerId\":\"cust_$((RANDOM % 20))\",\"amount\":$amount}"
  sleep 0.1
done
echo
