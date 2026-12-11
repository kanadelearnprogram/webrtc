set -e
mkdir -p bench/longpoll/.build bench/longpoll/baseline/server bench/longpoll/baseline/client bench/longpoll/baseline/shared
git show HEAD:src/server/http-signaling.ts > bench/longpoll/baseline/server/http-signaling.ts
git show HEAD:src/client/signaling.ts > bench/longpoll/baseline/client/signaling.ts
git show HEAD:src/shared/protocol.ts > bench/longpoll/baseline/shared/protocol.ts
./node_modules/.bin/esbuild bench/longpoll/baseline/server/http-signaling.ts --bundle --format=esm --platform=node --outfile=bench/longpoll/.build/http-baseline.mjs --log-level=warning
./node_modules/.bin/esbuild src/server/http-signaling.ts --bundle --format=esm --platform=node --outfile=bench/longpoll/.build/http-after.mjs --log-level=warning
./node_modules/.bin/esbuild bench/longpoll/baseline/client/signaling.ts --bundle --format=esm --platform=node --outfile=bench/longpoll/.build/client-baseline.mjs --log-level=warning
./node_modules/.bin/esbuild src/client/signaling.ts --bundle --format=esm --platform=node --outfile=bench/longpoll/.build/client-after.mjs --log-level=warning
echo BUILT
