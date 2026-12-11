set -e
./node_modules/.bin/esbuild bench/verify/baseline/server/http-signaling.ts --bundle --format=esm --platform=node --outfile=bench/verify/build/http-baseline.mjs --log-level=warning
./node_modules/.bin/esbuild src/server/http-signaling.ts --bundle --format=esm --platform=node --outfile=bench/verify/build/http-current.mjs --log-level=warning
./node_modules/.bin/esbuild bench/verify/baseline/server/signaling.ts --bundle --format=esm --platform=node --external:ws --outfile=bench/verify/build/ws-baseline.mjs --log-level=warning
./node_modules/.bin/esbuild src/server/signaling.ts --bundle --format=esm --platform=node --external:ws --outfile=bench/verify/build/ws-current.mjs --log-level=warning
echo BUILT