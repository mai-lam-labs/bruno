---
description: "Working on Bruno: the make targets, the local chain and its fixtures, how it's tested, the two implementations, and the live tests"
---

# Development

```
make install          toolchain, project-local
make check            lint, format, ty, pyrefly; tests on Prague and Amsterdam anvils; the Worker's
make worker-check     the Worker (worker/): Deno's format, lint, types; tests against make vectors
make check-sepolia    live test on Sepolia (spends Sepolia ETH)
make burn-in          minutes of seeded random load on the local chain, both relays (BURNIN_SEED=)
make serve            the relay, its float and payee keys made in .secrets/ the first time (DEPLOYMENT.md)
make worker-deploy    the Worker on Cloudflare; then worker-secret, worker-domain (DEPLOYMENT.md)
make <net>-wallet     create or show .secrets/<net>/wallet.key
make preflight        every configured chain checked against its live nodes, read-only
make rpc-check        every configured node checked on its own: chain, lag, methods, batch size
make <net>-verify     a deployed relay verified with real payments (spends gas)
make anvil-verify     the same run rehearsed on the local chain, both relays, both rules
make <net>-forwarder-deploy deploy the payee's forwarder where it's missing (spends ETH)
make <net>-deploy     deploy Calibur and x402's Permit2 proxy on a testnet
make <net>-sweep      drain the live-test accounts into the wallet
```

anvil: v1.10.0, port 8546, `--order fifo --disable-pool-balance-checks`, its genesis
`ANVIL_GENESIS_SECONDS_AGO` (600 s) before it starts.
`tests/localchain.py` installs the fixtures in `tests/fixtures/evm/`
(Calibur, Permit2, the x402 proxy, USDC, UNI, WETH9, USDT, Statera, and Uniswap's pools, position
manager, v2 factory and SwapRouter02), and mints the pools' liquidity. `tests/mockbuilder.py` applies
the builder rule ([design, bundling](design/bundling.md)) to anvil.

`make check-sepolia` sends standalone bundles to `https://builder-sepolia.nflaig.dev/rpc`, which
needs an `X-Flashbots-Signature`.

## How it's tested

**Against real code, not models of it.** Contracts are fetched from mainnet (Calibur, USDC,
USDT, UNI, WETH9, Statera (a token that burns part of each transfer), Permit2, Uniswap's v2
and v3 pools, its position manager and SwapRouter02) and installed on anvil at their mainnet
addresses. Runners and the forwarder are generated and executed on-chain, and gas is asserted exactly against receipts, on a Prague and an Amsterdam anvil.
The pools hold real liquidity, minted through their own code, so the treasury's swaps run
through Uniswap's router as they would on Ethereum.

**A mock builder** applies rbuilder's commit rule to anvil, bundle by bundle, so both bundling
modes are tested end to end. The live test sends standalone bundles to an ePBS builder on
Sepolia. The Python relay is served by uvicorn in the test's own event loop, as in production.

**Every test starts on the wall clock.** Each reverts to the setup's snapshot when it's done,
and the setup's head is behind the wall clock (anvil's genesis is in the past), so each test
starts with a block mined at the wall clock: the chain's time is the same whatever ran before.
anvil refuses a timestamp that doesn't rise, and `evm_setTime` stamps blocks below their
parent, so neither rewinds it. The tools' chains look again for a receipt every 100 ms, anvil
mining as a transaction's sent.

**The relay's own clock is tested at the chain's pace.** A test on the relay's own clock (the
Python relay's loop, the Worker's alarms) waits through `served.pace`: a block a slot apart, two
seconds on the fast chain, waits counted in slots, the relay's state read from the relay
itself (`served.clock`: busy, only waiting to forget, set at all), never inferred from a
Worker alarm, which reads as none while it runs.

**What a node gets wrong is tested on both relays.** The test harness stands between each
relay and anvil and answers as a failing node does, as a test sets it: a web page, an HTTP 429
with or without `Retry-After`, a rate-limit error to one call of a batch, a method it hasn't,
a block it hasn't seen. A second node can be configured without a method. Each test asserts
what the client is answered and which node was asked what. The tooling's own reads are tested
against a node left a block behind the other.

**Every run's timings are kept.** Each setup, call and teardown, its start and how long it
took, a line each as it happens, in `dist/test-timings/` (a file a run): a slow or failing run
is explained from its record, not by running it again.

**A burn-in** (`make burn-in`, minutes, not part of `make check`) leaves each relay to its own
clock on the fast chain for a hundred-odd blocks under a seeded random load: clients paying in
USDC, USDT or WETH, honest or underpaying, spending their tokens after submitting, deadlines a
block away, submitting twice, base-fee shocks, and the treasury living on the revenue. Every
block, none of the relay's transactions may revert on-chain, nothing may answer with a server
error, and nothing may land past its deadline. At the end, nothing may be left pending, and
neither relay may have logged an error. Its seed replays the load.

**The client is tested as an npm user gets it, in containers, apart from `make check`.**
Both targets need Docker, and neither is part of `make check`. CI runs them in a job of its
own (`npm` in `.github/workflows/check.yml`) on every pull request, push to main and version
tag, and a release publishes only the tarball that job tested.

- `make npm-test` packs the client as JSR builds it for npm, then installs the tarball with
  npm, pnpm and Bun, each in a container. In each it type-checks `npm-test/client.ts` against
  the client's generated declarations alone, strictly, and runs `npm-test/smoke.ts`: a
  stand-in relay, one call paid over x402 by a viem account, the payment's signature checked.
- `make npm-e2e` runs the tests marked `npm` (`test_bundler_clients.py`,
  `test_sponsor_script.py`, `test_facilitator_script.py`) on the local chain against both
  relays. Node runs in a container: the user docs' own scripts from `npm-userops/`, installed
  with the packed client. The facilitator's are a merchant's server and a buyer made of
  x402's own packages, each in a container of its own: the merchant given the hosted
  facilitator's URL, and one that is its own facilitator through the REST API.

A change to the client, `npm-test/` or `npm-userops/` is checked by these and by nothing in
`make check` but the client's own Deno tests. The package managers' caches are kept in
`dist/npm-cache`, and `make npm-cache-prune` prunes them.

**Releases are checked against the networks.** Before the merge, `make check-sepolia` runs the
branch's own two relays against Sepolia's nodes and builder, and `make rpc-check` checks each
configured node for what the relay needs of it. Before deploying, `make preflight` checks every
configured chain against its live nodes, read-only. After, `make <net>-verify` pays through the
deployed relay: a payment a unit short refused, one landed, its client's own transactions
sponsored, one over x402. Its client's call is its own `transferWithAuthorization` to the
payee, so it needs no ETH and no delegation. Both
exist because Ethereum was once served for two releases without the deployer: every check had
run on a local chain that installs it.

## Two implementations

The Python relay (`bruno/`) and the Cloudflare Worker (`worker/`) are two implementations of
the same relay, equals, module for module: changed together, each module's shared definitions
in the same order on both, and what one finds improves the other.

**Python writes golden vectors** that the Worker must reproduce exactly: runner initcode (as its
keccak256), every gas figure, signed transactions, funding, bundles, RLP at its boundaries and
QR codes (`make vectors`). It also writes the documents and pages the Worker serves: OpenRPC,
OpenAPI, the root's page and a facilitator's, with the style both have. The root page's QR
codes Python makes with segno and the Worker's own encoder reproduces, mask choice included.
The root page's script, which makes the accounts' and the treasury's tables from the root's
JSON in the browser, is run by a Worker test on the JSON the Worker answers
(`worker/test/front_test.ts`).

**The server tests run against both.** The Worker runs under workerd, against anvil and the
mock builder served over HTTP. Its batches and blocks are driven through test hooks that only a
local build enables, or left to its own alarms on a fast chain: a block every two seconds,
built by the mock builder at the chain's pace.

**A small supply chain.** Deno and workerd are single binaries pinned by sha256. The Worker's
only packages are `@noble/hashes`, `@noble/curves`, `@scure/bip32` and `@scure/base`: audited,
depending on nothing else, fetched from JSR and locked by integrity. There's no npm, no install
scripts and no Wrangler: the Workers runtime types the relay uses are declared in the Worker,
and the QR encoder is its own.
