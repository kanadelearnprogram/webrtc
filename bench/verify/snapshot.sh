set -e
mkdir -p bench/verify/baseline/server bench/verify/baseline/shared bench/verify/baseline/client bench/verify/results bench/verify/build docs/perf
for f in src/server/signaling.ts src/server/http-signaling.ts src/shared/protocol.ts src/client/crypto.ts src/client/flow.ts src/client/session.ts; do
  out=bench/verify/baseline/$(echo $f | sed -e 's|^src/||')
  mkdir -p $(dirname $out)
  git show main:$f > $out
done
git show main:tests/unit/signaling.test.ts > bench/verify/baseline/tests-signaling.test.ts
ls drizzle && for f in drizzle/*.sql; do cp $f bench/verify/baseline/; done
find bench/verify/baseline -type f | sort
echo ---hashes
for f in src/server/signaling.ts src/server/http-signaling.ts src/shared/protocol.ts src/client/crypto.ts src/client/flow.ts src/client/session.ts; do git show main:$f | shasum -a 256; done