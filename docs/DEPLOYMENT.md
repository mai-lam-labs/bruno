---
description: "Running a relay: the Python server, Docker and the Cloudflare Worker, its accounts, how a chain runs, and its configuration"
---

# Deploying Bruno

## The license

The relay is free software under the [AGPL-3.0-or-later](https://github.com/mai-lam-labs/bruno/blob/main/LICENSE).
Run it unmodified, and its root page already offers its users its source: this version's, at its
tag in the repository. Run it modified as a service anyone can reach, and the AGPL (section 13)
has you offer those users your version's source too: change `Repository` in `pyproject.toml`'s
`[project.urls]` to where yours is (then `make vectors`, for the Worker), and tag it as `version`
says (the root page links `<Repository>/tree/v<version>`). The TypeScript client is Apache-2.0,
and the documentation and its examples CC0.

## Running

```
python -m bruno.server --config CONFIG [--host 127.0.0.1] [--port 8402] [--float-key PATH] [--payee ADDRESS] [--payee-key PATH]
make serve [CONFIG=…] [PORT=8402] [FLOAT_KEY=…] [PAYEE=…] [PAYEE_KEY=…]
```

Each option may be an environment variable instead; an option given wins:

| Option | Variable |
|---|---|
| `--config` | `BRUNO_CONFIG` |
| `--host` | `BRUNO_HOST` |
| `--port` | `BRUNO_PORT` |
| `--float-key` | `BRUNO_FLOAT_KEY` |
| `--payee` | `BRUNO_PAYEE` |
| `--payee-key` | `BRUNO_PAYEE_KEY` |

`config.default.json` serves Ethereum and Sepolia: public nodes, every builder Bruno sends to,
and ETH, WETH and the USD stablecoins with deep Uniswap pools. It names no payee and no float:
give both (`--payee`, `--float-key`).

**A local configuration** (`config.local.json`, gitignored) is merged over the default into
`dist/config.json`, which `make serve`, `preflight`, `<net>-verify` and `worker-deploy` all read:
objects merge key by key, at any depth, and anything else (a list, a value) is the local
file's, whole. It's where nodes with API keys go, kept out of the repository but still
deployed. To use Alchemy's and Infura's nodes on Ethereum as well as the default's public ones:

```json
{"chains": {"1": {"rpc_extra": [
  "https://eth-mainnet.g.alchemy.com/v2/KEY",
  "https://mainnet.infura.io/v3/KEY"
]}}}
```

A chain is read by its `rpc` nodes and its `rpc_extra` nodes together, so the local file holds
only the nodes that can't be committed. Giving `rpc` there instead replaces the default's list
for that chain. Either way the rest of the chain's configuration, and every other chain, stay
the default's. A node is only ever named by its host, in logs and errors, never by its URL. The
keys are plain text in the Worker's upload, as in the file.

`make rpc-check` checks every listed node on its own, read-only, for what the relay needs of
it:

- **Its chain,** and how far its head lags the others'.
- **One batch of every method the relay reads by,** as large as the largest request the relay
  sends the node: up to 20 calls, or the node's own cap, `{"url": "https://…", "max_batch":
  10}` in place of its URL. A method the node refuses is named (`REFUSES eth_simulateV1`,
  which keyless tiers often do). Listing it in the node's `without` keeps the node for
  everything else, and the check then skips it.
- **If that batch fails whole,** each method is asked alone, to name the one refused, and the
  batch is halved until the node answers it, the check then saying which cap to give it
  (`SET max_batch 10`).

A node counts as usable if it answers its one batch in full, about twenty calls. A chain's
nodes are asked their heads together, then checked one at a time. Each node is named by its
host and its URL's last four characters, so two keys at one provider tell apart.

`make serve` runs with nothing given: the merged configuration; the float `.secrets/float.key` and the payee in `.secrets/payee.address`
(from `.secrets/payee.key`), each created the first time, only addresses printed; and the
treasuries, with `.secrets/payee.key` (unless `PAYEE` names another payee; `PAYEE_KEY=` runs
none). Fund the float's address to send.

One process serves every chain in the configuration, each under `/{chain}`: its chain id, or
its network's name.
`--float-key` overrides every chain's `float_key`: one configuration, several nodes, each with
its own float. `--payee` is the payee of every chain that doesn't name its own, in place of the
configuration's. `--payee-key` runs the treasury ([design, treasury](https://github.com/mai-lam-labs/bruno/blob/main/docs/development/design/treasury.md)) of each chain that
configures one and whose payee the key is.

Nothing is read on start: the server starts whatever the chains are doing. Each chain is
measured when it's first needed, and again once `measure_seconds` old ([design, measured, not
assumed](https://github.com/mai-lam-labs/bruno/blob/main/docs/development/design/reads.md#measured-not-assumed)): its nodes' chain id, the fork in force, the deployer's code, each token's
`balanceOf` gas and its `decimals()` (checked against the configured `decimals`), each x402 token's `transferWithAuthorization` signed for
its `eip3009` domain, and the payee's balance of it. A token that fails is suspended; a chain
whose nodes are another chain, whose fork no schedule matches, or whose deployer is missing is
unavailable (503); a chain where the payee's forwarder isn't deployed takes no sponsorship
(503, `no-forwarder`) and serves everything else, until the forwarder is deployed, which the
next sponsorship asked for finds; the root lists each. Submissions are kept in memory: a restart loses
them, and a status URL given out before it answers 404 after.

**Before deploying,** `make preflight` checks every chain against its live nodes, read-only:
the same measurements, every token priced, the payee's forwarder, the treasury's router and
WETH, every builder answering. `make worker-deploy` runs it first and deploys nothing if a chain isn't ready.
The runner's deployer is Arachnid's, and calls the relay groups go through Multicall3: a
chain has both already or the relay doesn't serve it (`no-deployer`, `no-multicall3`).
`make <net>-forwarder-deploy` deploys the payee's forwarder (`KEY=` the key paying, `PAYEE=` the payee
if it isn't `.secrets/payee.address`'s). The forwarder's address follows from the payee, so a
new payee needs its own deployed. The root shows each chain's forwarder with its accounts, and
what it holds: a token's one base unit once it has forwarded some, and anything paid to it that
no call has sent on to the payee yet, which anyone may send on by calling it. **After deploying,** `make <net>-verify` sends real payments through the deployed
URL: one a unit short, which must be refused, one that must land, a sponsorship of the client's
own transactions, which must land between the relay's two, and one over x402 where it's
taken. The client is the network's own key, `.secrets/<net>/verify.key` (created the first
time), funded by the payee. How it's funded is fixed by the network, and nothing overrides it.
On Ethereum the payee funds it from the tokens it holds, and a relay quoting more than 5 tokens
for the run is refused before it pays anything. On Sepolia, whose pools price its tokens as
they will, nothing is capped: what the payee lacks it buys with ETH through the token's own pool,
the one the relay quotes by. A payee without the ETH for that stops the run, showing
its address and a QR code to fund it. Any other network isn't verified. The tokens come back to the
payee as payments, so what's spent is gas. The client keeps a little of the token between
runs, which a sponsorship's quote needs it to hold, and the ETH its sponsored transactions
didn't spend. `make anvil-verify` rehearses the run first on the
local chain, spending nothing: both relays on their own clocks, funded both ways.

| Path | |
|---|---|
| `/` | The chains served and the documents, each chain's float and concurrency accounts, its treasury's last run, and what's wrong with it as last measured: JSON, or for a browser a page, with a QR code of the payee for donations. The page reads the accounts and the treasury from the JSON only when their section is opened |
| `/{chain}/v1/…` | REST ([SPEC.md, Interface](SPEC.md#interface)) |
| `POST /{chain}` | JSON-RPC |
| `POST /{chain}/v1/x402` | A call paid over x402, on a chain with an `eip3009` token ([design, x402](https://github.com/mai-lam-labs/bruno/blob/main/docs/development/design/x402.md)) |
| `/x402/facilitator/{payout}/…` | The hosted x402 facilitator of a payout address: x402's `/supported`, `/verify` and `/settle`, and the address's own page ([Accepting x402 payments](using/facilitator.md)) |
| `/.well-known/x402` | Each chain's x402 endpoint, for discovery |
| `/openapi.json` | OpenAPI, the x402 operation with its `x-payment-info` |
| `/openrpc.json` | OpenRPC; also `rpc.discover` |

**Behind a reverse proxy,** the server must see the scheme and host clients used: x402's
`resource.url` and its status URLs are built from them, and discovery wants `https://`. The
proxy passes `X-Forwarded-Proto` and `Host`; uvicorn trusts forwarded headers only from the
addresses in `FORWARDED_ALLOW_IPS` (by default `127.0.0.1`).

### Docker

`ghcr.io/mai-lam-labs/bruno`, built and pushed by CI from `main` (`:main`, `:sha-…`) and from
version tags (`:1.2.3`). It runs the server on port 8402, on every interface
(`BRUNO_HOST=0.0.0.0`), with `config.default.json` built in at `/etc/bruno/config.json`
(`BRUNO_CONFIG`). The float's key is mounted, never built in; options after the image name, or
variables, set the rest:

```
docker run -p 8402:8402 -v ./float.key:/float.key:ro \
  -e BRUNO_FLOAT_KEY=/float.key -e BRUNO_PAYEE=0x… ghcr.io/mai-lam-labs/bruno
```

A configuration of its own is mounted in the default's place, or anywhere `BRUNO_CONFIG`
names.

A bundler's `identity_key`, if a configuration names one, is a path inside the container:
mount it too.

### Cloudflare

The Worker (`worker/`), deployed through Cloudflare's API with an account API token: no
Wrangler. `.secrets/cloudflare/` holds `account_id` and `api_token` (Workers Scripts: Edit,
and for the domain, Workers Routes: Edit and Zone: Read on the domain's zone).

```
make worker-deploy    create the Worker, or replace its code, configuration and bindings; the configuration checked first
make worker-secret    FLOAT_KEY and PAYEE_KEY from their key files, never shown: addresses printed
make worker-domain    WORKER_DOMAIN routed to the Worker, its DNS record and certificate made
```

| Variable | Default | |
|---|---|---|
| `WORKER_NAME` | `bruno` | The Worker's name in the account. |
| `WORKER_DOMAIN` | `bruno.mailam.app` | Its hostname, in whichever of the account's zones holds it. |
| `WORKER_CONFIG` | `dist/config.json` | The configuration, uploaded with the code: by default the default merged with `config.local.json`. Only the Worker's own size (64 MiB) bounds it. |
| `WORKER_PAYEE` | `.secrets/payee.address` | The default payee, bound as `PAYEE`. |
| `WORKER_FLOAT_KEY` | `.secrets/float.key` | The float's key file, set as the `FLOAT_KEY` secret. |
| `WORKER_PAYEE_KEY` | `.secrets/payee.key`, unless `WORKER_PAYEE` is given | The payee's key file, set as the `PAYEE_KEY` secret: the treasuries. Empty, none is set. |
| `CLOUDFLARE` | `.secrets/cloudflare` | The directory holding `account_id` and `api_token`. |

**Workers Paid ($5 a month) is required.** The Free plan's 10 ms of CPU an invocation is a
hard limit: an alarm over it is killed, and one always over it never gets through a block.
Paid allows 30 seconds, and its included usage covers a relay's. Turn on the Worker's
observability (Workers Logs) to see each invocation's CPU time.

The first deploy creates the relay's SQLite-backed Durable Object class; later ones keep it,
and keep the secrets. Each deploy sets the hourly cron trigger that runs the treasuries. The compatibility date is `workerd.capnp`'s, the runtime the Worker is
tested on. The tool reaches only `api.cloudflare.com`, and reads only the files it's given.

**First deploy:** the three in order, then `curl https://$WORKER_DOMAIN/`. Until `FLOAT_KEY` is
set, a chain answers 500 with `"data": {"reason": "unbound-key", "field": "FLOAT_KEY"}`; the
domain's certificate takes a minute or so. **Afterwards:** `make worker-deploy` alone, for new code or configuration: every
chain's object restarts on the next request and reads it. A chain's first request after that
is slower, its nodes checked and its tokens measured.

What the Worker reads: the configuration, uploaded with its code (`float_key` is ignored; a
bundler's `identity_key` names a secret binding holding its key), and its bindings.

| Binding | Kind | |
|---|---|---|
| `RELAY` | Durable Object namespace | `ChainRelay`, one object a chain: its queue, batch and funding in SQLite. |
| `PAYEE` | text | The payee of every chain that doesn't name its own, in place of the configuration's. |
| `FLOAT_KEY` | secret | The float's key, as 0x-prefixed hex. |
| `PAYEE_KEY` | secret | The payee's key, as `FLOAT_KEY`, if given: each chain with a `treasury` whose payee it is runs one. |
| `TEST_HOOKS` | — | Never bound in a deployment: only the local `workerd.capnp` sets it. |

A chain the configuration doesn't name is refused before any object is made. An object with
nothing queued holds no alarm and is evicted: idle, a deployment costs only its requests.

**Rate limiting is required for a public deployment:** one rate-limiting rule on the zone
(Security, Security rules, Create rule, Rate limiting rules), which a Free zone has. Its
expression is custom, the builder offering no hostname field: `(http.host eq "<WORKER_DOMAIN>")`,
every path counted. Counted by IP, 30 requests a 10 seconds, then blocked for 10 seconds (a
429). A wallet's x402 call is a handful of requests, its status read at `Retry-After`'s pace.
Every path that spends gas needs a payment that simulates, so floods can't reach the funds;
but they can run up the plan's requests (billed past its included 10 million a month) or the
public nodes' rate limits, and held x402 requests are bounded by nothing else. A blocked
request never reaches the Worker, so it isn't billed. A billing alert catches what gets past.

## Accounts

- **Float:** its key is the only secret. It funds the concurrency accounts, and they derive
  from it (BIP-32 with the float's key as seed, `m/44'/60'/0'/0/i`). It sends one funding
  transaction at a time, as a bundle, so its nonce has one user. Keep it holding enough ETH for the
  top-ups.
- **Concurrency accounts:** `accounts` of them, indices 0 to `accounts − 1`. They hold ETH
  between batches; `make <net>-sweep` drains them back to the float.
- **Payee:** receives the payments. Given its key, the treasury converts what it collects
  into ETH for the float, keeping a reserve of ETH for its own gas ([design, treasury](https://github.com/mai-lam-labs/bruno/blob/main/docs/development/design/treasury.md)).
  Fund it with a little ETH to start.
- **Builder identities:** the key signing a builder's `X-Flashbots-Signature`: the float's,
  unless a builder names its own. It needn't hold funds.

Keys are files holding the private key as hex, given by path, never inline.

## How a chain runs

1. **Taking a submission:** its token and payee, its calls' gas, each and together, against `max_gas`, their
   lengths, each and together, against `max_call_bytes`, its authorizations' chain ids, a `maxBlockNumber` at
   most `max_deadline_blocks` ahead, `amount` against the next block's price, then a
   simulation of its transaction (`eth_simulateV1`, which a node of the chain must answer:
   one that doesn't is configured `without` it).
2. **The queue:** at most `max_pending` submissions, none holding an account, ranked by
   profit: the amount in wei less the transaction's gas limit × the next block's fee. A full
   queue takes a submission only by evicting its least profitable ("outbid"); otherwise
   -32013 says what amount would be taken.
3. **Every `batch_seconds` while there's work, a batch** (the first at once): the top `accounts` of the queue that still cover the
   price and simulate (one that doesn't is rejected) are mapped onto accounts, each to the
   lowest-numbered free account covering its transaction at the fee ceiling, else the
   lowest-numbered free account, topped up to `funding_multiplier` × that cost. The top-ups
   are one funding transaction, not waited for: a bundle of its own to every builder, for the
   next block, and its accounts join once it lands. While one is in flight, a batch leaves out
   what needs funding. The next batch replaces the mapping.
4. **Each block, while there's work:** reconciles what was sent and the funding; expires what's past its deadline;
   signs the funding again for the next block at the float's same nonce, if it hasn't landed;
   for each of the batch's submissions on a ready account, simulates it again, checks this
   block's price and the account's balance, signs, and sends every builder its bundles.

The clock runs only while a submission is pending or funding is in flight: idle, the relay
reads nothing from its nodes ([design, clock and reads](https://github.com/mai-lam-labs/bruno/blob/main/docs/development/design/reads.md#clock-and-reads)).

**Tip:** the larger of the median of the last 20 blocks' median tips and the median of the
last 5 (eth_feeHistory's 50th percentile). Every transaction, funding included, offers it.
**Our fee:** the gas limit × the larger of the tip and `min_fee_per_gas`, and at least
`min_fee`. **Price:** the gas limit × (the next block's base fee + the tip), + our fee, in the
token at the pools' price, × `margin_multiplier` × the token's `margin_multiplier`, rounded
up. **Quote:** the same, with the next base fee risen by ⅛ a block (EIP-1559's most) for
`quote_blocks` − 1 blocks and twice the tip, for their rising. **Fee ceiling**, for top-ups:
the next base fee risen for `quote_blocks` blocks, + 2 × the tip.

## Configuration

JSON, by chain id. Multipliers are string `Decimal`s, at least `"1"`: `"1.1"` is 10% over.

A mistake in it stops the Python relay at startup, and makes a chain on the Worker answer 500
(Internal error, -32603), each saying what's wrong (`reason`) and where (`field`):
`invalid-config`, a value, `field` its path within the chain's entry (`tokens[2].price`; the
object, where a check spans its fields, such as a multiplier under 1: `tokens[2]`); `no-payee`;
`unbound-key`, a key not given or not bound, and `invalid-key`, one that isn't a secp256k1 key,
`field` the setting or binding (`float_key`, `FLOAT_KEY`, a bundler's `identity_key`'s binding).

```json
{"chains": {"11155111": {
  "rpc": ["https://…", "https://…"],
  "payee": "0x…",
  "weth": "0x…",
  "bundlers": [
    {"url": "https://…", "mode": "standalone", "identity_key": ".secrets/…/identity.key"},
    {"url": "https://…", "mode": "dropping"}
  ],
  "tokens": [
    {"address": "0x…USDC", "symbol": "USDC", "decimals": 6, "margin_multiplier": "1.003",
     "price": [{"kind": "uniswap-v3", "pool": "0x…USDC/WETH"}]},
    {"address": "0x…UNI", "symbol": "UNI", "decimals": 18, "margin_multiplier": "1.02",
     "price": [{"kind": "uniswap-v3", "pool": "0x…UNI/USDC"},
               {"kind": "uniswap-v3", "pool": "0x…USDC/WETH"}]},
    {"address": "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"}
  ],
  "accounts": 4,
  "max_pending": 16,
  "max_deadline_blocks": 10,
  "max_gas": 2000000,
  "max_call_bytes": 40960,
  "min_fee_per_gas": 10000000,
  "min_fee": {"token": "0x…USDC", "amount": "0.01"},
  "price_ttl_seconds": 60,
  "quote_blocks": 3,
  "batch_seconds": 12,
  "funding_multiplier": "3",
  "float_key": ".secrets/…/wallet.key"
}}}
```

### Chain

| Field | Default | |
|---|---|---|
| `rpc` | required | Nodes: each a URL, or `{"url": …, "max_batch": …, "without": […]}`. `max_batch` is the most calls the node is sent in one request (20 unless given). `without` lists methods it's never asked, for a node that serves reads but refuses `eth_simulateV1`, say; some node must serve every method. A batch of calls is spread across the nodes, and what one fails goes to another. A node that answers 429 is left out for its `Retry-After`, or 5 seconds. Public nodes rate-limit, Cloudflare's shared addresses especially: list several. |
| `rpc_extra` | none | Nodes beside `rpc`'s, given the same way. A local configuration lists its nodes with API keys here, leaving the default's `rpc` in place. |
| `payee` | the configuration's | Receives the payments. Without one, the top-level `payee` (`{"payee": …, "chains": …}`), or `--payee`'s in its place. |
| `weth` | required | The chain's wrapped ether, where every price path ends. |
| `float_key` | none | Path to the float's key; `--float-key` overrides it. One of the two is required. |

### Builders: `bundlers[]`

| Field | Default | |
|---|---|---|
| `url` | required | The builder's `eth_sendBundle` endpoint. |
| `mode` | required | `dropping` (one bundle a block, every submission in `droppingTxHashes`) or `standalone` (a bundle a submission). |
| `identity_key` | the float's | Path to the key signing `X-Flashbots-Signature`. |

Every bundle goes to every builder. Neither mode carries funding: the funding is a bundle of
its own, the same in both.

### Tokens: `tokens[]`

| Field | Default | |
|---|---|---|
| `address` | required | An asset accepted in payment: a token, or ERC-7528's `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` for ETH. |
| `symbol` | required, none for ETH | What the token is called: on the root's page, and in a facilitator URL's terms, where a merchant may name the token by it. One a chain, in any case. |
| `decimals` | required, none for ETH | How many decimal places the token's amounts have: what `min_fee`'s amount and a facilitator URL's cap in whole tokens are expanded by. The relay doesn't take it from the chain. It reads the token's `decimals()` when it measures the chain, and suspends a token whose answer differs. |
| `price` | required, none for ETH or WETH | The pools from the token to `weth`, in order: `{"kind": "uniswap-v2" \| "uniswap-v3", "pool"}`. Each pool's `token0()` and `token1()` say which side is which. |
| `margin_multiplier` | `"1"` | The token's margin, on top of the chain's: what converting it costs, `"1.003"` through a 0.3% pool. |
| `eip3009` | none | `{"name", "version"}`: the token's EIP-712 domain, its `name()` and `version()`. The token is then taken over x402 too, paid by `transferWithAuthorization`. Ethereum's USDC: `"USD Coin"`, `"2"`; Sepolia's: `"USDC"`, `"2"`. |

A pool's spot price is read (v2 `getReserves`, v3 `slot0`); a spot price can be moved within
a block, so choose deep pools.

A token whose transfer runs code beyond moving balances (on the receiving side, as ERC-777 and
ERC-1363 hooks do, or a fee, a rebase, a cost that grows with the amount) may not work well. An
`eip3009` token's transfer is given a bound measured from a zero-value transfer, so a dearer
path fails the transfer, and the submission with it.

### Pricing

| Field | Default | |
|---|---|---|
| `margin_multiplier` | `"1"` | The chain's margin, over cost and our fee. |
| `min_fee_per_gas` | `0` | The least our fee is, in wei a gas: what we earn when the market tips little. |
| `min_fee` | none | The least our fee is on a transaction: `{"token", "amount"}`, the amount in whole tokens (by the token's `decimals`), the token one the chain accepts, priced through its pools. `"0.01"` of USDC is a cent. |
| `price_ttl_seconds` | `60` | How long a token's price is reused before the pools are read again. Concurrent requests for a price being read share the one read. |
| `quote_blocks` | `1` | How many blocks of base-fee rise a quote, and a top-up, allow for. |

### Limits

| Field | Default | |
|---|---|---|
| `max_gas` | required | The most gas a submission's transactions may use, everything in them: the runner, a deployment, a transfer and its signature check, and the calls. It bounds each call's gas, and the calls' together. The treasury sizes the float and the accounts on it. |
| `max_call_bytes` | required | The longest call data: one call's, and a submission's calls' together. |
| `max_deadline_blocks` | required | The furthest ahead a `maxBlockNumber` may be. The default configuration allows two minutes: 10 blocks at 12 s. |
| `x402_deadline_blocks` | `10` | The furthest ahead an x402 payment's deadline may be, at most `max_deadline_blocks`: how long its request is held, as `maxTimeoutSeconds` says. |
| `max_authorizations` | `1` | The most EIP-7702 authorizations a submission may carry: each costs reads to plan. |

### Capacity

| Field | Default | |
|---|---|---|
| `accounts` | required | Concurrency accounts: a batch's size, so transactions in flight a block. |
| `max_pending` | required | The queue's size. |
| `retention_seconds` | `3600` | How long a finished submission's status is kept before it's forgotten. |
| `measure_seconds` | `3600` | How old the chain's measurements may get before they're taken again: the longest a fork or token change goes unnoticed. |
| `batch_seconds` | `12` | How often a batch is made. |
| `min_step_seconds` | `5` | The least time between the relay's steps, whatever the block time. `make preflight` refuses less: only local tests go lower. |
| `slot_seconds` | `12` | The chain's block time: the next block is a slot after the latest. |
| `block_delay_seconds` | a twelfth of `slot_seconds` | How long after a slot starts its block can be read at the chain's nodes: the relay looks for each block then. Too short, it reads the previous block again and looks once more `min_step_seconds` later. |

Each block re-simulates up to `accounts` submissions; each batch plans and simulates up to
`max_pending`. Each is one batched request a kind of read, whatever the number.

### Funding

| Field | Default | |
|---|---|---|
| `funding_multiplier` | `"1"` | A top-up covers this many times its transaction's cost at the fee ceiling. Above 1, an account covers its next transactions without a funding round. |

The accounts hold at most `accounts` × `funding_multiplier` × the largest transaction's cost
at the fee ceiling. The lowest-numbered accounts are used first, so those that stay funded
follow the actual concurrency.

### Treasury: `treasury`

Without it, the chain has no treasury. It runs only given the payee's key.

| Field | Default | |
|---|---|---|
| `router` | required | Uniswap's SwapRouter02 on the chain: `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` on Ethereum, `0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E` on Sepolia. |
| `interval_seconds` | `21600` | How often it runs. The Worker checks hourly. |
| `runway_days` | `"2"` | The float and accounts are topped up to this many days of their measured spend, and to at least every account funded once for the largest transaction. |
| `max_cost_multiplier` | `"1.02"` | A conversion goes ahead only if it delivers at least its value / this, unless the float is running dry. |
| `slippage_multiplier` | `"1.005"` | A swap takes at least the pools' price, less the token's margin, / this. |

The payee's reserve is derived: one run's gas at its max fee, × `funding_multiplier`. Each
chain's last run shows on the root.

**Starting one:** deploy with the payee's key (`make serve`, or `make worker-deploy
worker-secret`), then send the payee a little ETH and some of a token the chain accepts. The
first run (at once in the Python server; within the hour on the Worker) approves the router
for each token, and does nothing else; the next (two minutes later; the next hour) converts
what's needed and tops the float up. The root shows each run.
