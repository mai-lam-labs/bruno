# 0.7.0: what's left

A holding place for what's still to do. 0.7.0 is x402: several calls in a submission first,
then the facilitator built on them. The rest is carried from 0.6.1.

## Where the work stands (2026-11-28)

Everything built so far is committed and pushed on `next-0.7.0`, with the draft pull request
(#20), whose description is kept up with each push. The last push's run on CI hasn't been
read yet: read it first (`gh pr checks 20`). Before it, locally: `make check` passed, 584
tests on each fork on both relays, with the Worker's 46, before the Worker's terms were read
from the bundled configuration; since that, the facilitator, documents and server tests (121
on both relays), the Worker's suite and `make npm-e2e` (32). `make npm-test` wasn't run, the
client being untouched.

- The groundwork is done: steps 1 to 7, several calls in a submission and one planner for
  everything, in both relays, the client and the docs (`39e5147` and before).
- With the facilitator's commit: a quote's breakdown has a `value` part (the ETH the calls
  send; the parts still sum to the amount); a transaction after the one carrying a
  submission's authorizations is estimated with them applied (found by a new flow: a payer
  its own submission delegates, paying by its key's signature, was refused when its calls
  were sent directly); "the calls" in the user pages and plans.
- The hosted facilitator's endpoints are built in both relays, with its docs. Its 36 flow
  tests pass on both (`bruno/tests/test_facilitator.py`), and vectors hold the Worker's
  receipt keys and URL parsing to Python's. `make check` passed on it locally, 572 tests on
  each fork on both relays, before its docs were written; `make npm-test` and `make npm-e2e`
  last ran before the facilitator, and are left to CI.
  - `receipt.py`, `receipt.ts`: the receipt wallet's key, a root on the float's key at
    `m/44'/60'/2'/0/0` hashed with the payout address.
  - `server/facilitator.py`, `facilitator.ts`: what a URL's path names (`route_of`,
    `Terms`); `settlement` (the checks, the fee as the relay's quote for the three
    transfers with the wallet's own at their dearest, the wallet's two authorizations
    signed); `verify` (the settlement made and simulated, nothing sent); `settle`
    (submitted with the payment's digest and held for its outcome; a payment being settled
    or settled is answered by that submission, one not included is tried again); `Split`
    and the `EXTENSION-RESPONSES` header; `supported`; `info`.
  - The relay: `would_take` (a submission checked, priced and simulated, nothing taken),
    `submit(settlement=)`, `x402_deadline(..., blocks)`, `receipt_account`;
    `Tracked.settlement`, `Finished.settlement`, `Queue.settlement(digest)`, a `settlement`
    key in the Worker's stored rows, absent from 0.6.0's. `transfer_refusal` reads why a
    transfer failed.
  - The routes have no chain in the path: a payment names its network.
    `GET /x402/facilitator/<payout>/[terms/]` answers where buyers pay on each chain, as
    JSON for now; `.../supported`; `POST .../verify`, `.../settle`. In the Worker the outer
    handler takes them before a chain's routes, joins each chain's part for the two GETs,
    and sends a payment on to the object of the chain it names
    (`/{chain}/__facilitator/...`).
  - A token is taken if the relay takes it over x402, its key-signed transfer is marked
    `bounded`, and the terms take it: so USDC, as configured today.
  - Docs: `docs/using/facilitator.md` (a merchant's page, in the navigation, its `task`
    the `llms.txt` route), `design/facilitator.md`, and `plans/facilitator.md` cut down to
    what isn't built.
- A stock merchant and a stock buyer, made of x402's own packages (2.32.0), run end to end
  on both relays (`bruno/tests/test_facilitator_script.py`, in `make npm-e2e`):
  `npm-userops/facilitator-merchant.ts`, x402's Express middleware given the facilitator
  URL, and `facilitator-buyer.ts`, x402's fetch, each in a container of its own
  (`npm_scripts.serving` runs one that serves). Both are included whole in the merchant's
  page. The merchant's `onAfterSettle` hook is handed the fee's split, and the buyer is
  told nothing of it.
- The example, a merchant that is its own facilitator: `npm-userops/x402-own-facilitator.ts`,
  x402's Express middleware given an object in place of a facilitator's URL, which
  verifies a payment and settles it with the client's `quote` and `payAndSubmit`, the
  buyer's transfer as the call and the merchant's signed fee as the payment. Tested on both
  relays with the same stock buyer (a merchant's wallet holding nothing ends with the price
  less the fee, one Multicall3 transaction). Its page is `docs/using/x402-facilitator.md`,
  under Integrations, linked from the x402 page and the merchant's page.

- The pages: the relay's home page and a payout address's facilitator page, in Mai Làm's
  style (`bruno/server/front.css`, shared by `front.html` and `facilitator.html`; the
  Worker's copies in `front.json`, by `make vectors`). The home page no longer carries the
  accounts' and the treasury's tables: a closed section's script makes them from the root's
  JSON when it's opened (`worker/test/front_test.ts` runs that script on the Worker's
  JSON). It has a section on accepting x402 payments, with a box that opens a payout
  address's page. `GET /x402/facilitator/<payout>/[terms/]` answers a browser that page
  (`facilitator.page` in both relays), and JSON otherwise.

What's next: [before the release](#before-the-release), and what's
[left of the pages](#the-pages-people-see).

v0.6.1 was never deployed and 0.7 is the next deploy. So the Worker reads a submission's
stored row as 0.6.0 wrote it, and no sponsorship's row in an older shape.

How the work is done:

- Each change is made in Python, its flow test seen failing on the Worker, then ported.
  `make vectors` regenerates what the Worker reads, and `make workerd-stop workerd-start`
  rebuilds the Worker before a test run.
- When a full check runs in the background, record `make check`'s own exit status
  (`make check > log 2>&1; echo "make check exit $?" >> log`): the shell around it reports 0
  whatever the check did.
- When trying one fork by hand, give pytest the fork too:
  `make anvil-start ANVIL_HARDFORK=amsterdam`, then `ANVIL_HARDFORK=amsterdam pytest ...`.
- A test that waits on a request the relay holds can wait for ever. Run one that's being
  written under `timeout -s KILL`, with its output in a file.

## Left of the groundwork

- A call only an EOA may make. It's for EntryPoint v0.9 alone, which reverts if a contract
  with code calls it, and is added with it. Until then a list of calls is sent all directly
  or all in one runner. With it comes splitting a list: a call that must be direct ends a
  runner and is a transaction of its own, and a submission paying by its calls is refused
  where they can't all be one runner. The proofs still each plan their own layout
  (`proof_of`, each proof's `plan`), sharing the steps they're made of.
- Nothing fails locally without the 63rd of headroom a transfer sent directly is given over
  its bound, or without the 63rd of its largest call a Multicall3 group is given. Mainnet's
  USDC, which anvil has, leaves room to spare; only Sepolia's showed the first.
- Nice to have: why a runner or a group failed, from one more simulation run only once it
  has failed. For a runner, with Arachnid's address overridden by code that passes the
  revert data up (the runner's tests do this, `REASONING`). For a group, with its calls
  simulated apart.

## Before the release

- `@mailam/bruno-agentkit` is still on npm and JSR, where published versions can't be
  withdrawn: mark it deprecated on npm and archive it on JSR, by hand, with 2FA, pointing at
  the client and x402. The release notes say so under the breaking changes.
- The verify run rehearsed locally, and the live check on Sepolia.
- This note removed, and the version set.

## Hosted x402 facilitator on Ethereum

Built, as [Where the work stands](#where-the-work-stands-2026-11-28) says. What a merchant
does is in [Accepting x402 payments](docs/using/facilitator.md), why it's built this way in
its [design page](docs/development/design/facilitator.md), and what isn't built in
[its plan](docs/development/plans/facilitator.md#not-built).

Two things about it that only this note says:

- What's said of x402's specification in those pages (no notion of a fee, reasons not held
  to a list, extension names unrestricted) was read on 2026-11-28 by an agent, and not
  checked further. What's said of its reference code was read since in the packages npm
  installs (`dist/npm-userops/node_modules/@x402`, 2.32.0), and the stock run holds the
  first two: the facilitator client puts `EXTENSION-RESPONSES` on the verify and settle
  results and the server takes it off what the buyer is told; a facilitator is given 90
  seconds for one answer; each endpoint's URL is the base and `/verify` joined; a buyer
  signs `validAfter` 0 and `validBefore` now plus `maxTimeoutSeconds` (300 if the merchant
  gives none); the Express middleware holds the handler's answer until the settlement, and
  sends a 402 in its place if that fails.
- x402's client, left as it comes, pays at most a dollar for one payment and only in a
  token it knows on that chain (USDC on Ethereum; none on Sepolia). A payment through the
  hosted facilitator has to exceed the fee, so on Ethereum a stock buyer's payment lies
  between the fee and a dollar unless the buyer raises its limit. The merchant's page says
  so. Nothing to build, but it bears on how the facilitator is presented.


## The pages people see

Built. Left of them:

- Nobody has looked at them in a browser. `scratchpad/render.py` writes both with sample
  figures (`scratchpad/home.html`, `scratchpad/facilitator.html`); the accounts section
  only loads from a running relay.
- The logo and the icon are the documentation site's (`assets/bruno.svg`,
  `assets/mailam.png` under the documentation's URL), not served by the relay: a relay
  whose documentation is elsewhere shows what's there.
- In the Worker, the home page still reads each chain's object for its row (what's wrong
  with it, whether it takes x402). Only the tables were moved out of the page.
- A payout address's page doesn't quote the fee now
  ([its plan](docs/development/plans/facilitator.md#not-built)).
- Built since, on the user's rulings of 2026-11-28, in both relays:
  - Each configured token states its `symbol` and `decimals` (`config.default.json` too;
    breaking for a configuration). The relay no longer reads `symbol()`, and reads
    `decimals()` only as a check: a token that disagrees is suspended (`test_degraded.py`).
  - A facilitator URL's terms name a token by address or symbol, with `@<chain>` for one
    chain alone; a cap with a decimal point is whole tokens, without one base units
    (`1000` is a thousand base units, `1000.0` a thousand tokens). They're kept as written
    (`WrittenTerms`, `Named`, `Cap`) and read on a chain (`on`, `termsOn`), a cap naming the
    chain used before one that doesn't; `check` refuses what names nothing. In the Worker
    the outer handler checks them against the bundled configuration's tokens
    (`statedDenominations`), no chain's object asked. The tests' bundled configuration
    (`worker/src/configuration.js`) states the local chain's tokens for it, and has to
    agree with `bruno/tests/served.py`'s.
  - `GET` of a facilitator URL answers `tokens` by network (each token taken, its symbol,
    decimals and `maxFee`), and its page shows a cap both ways.
  - The home page's chains are a block each, and its donate section is a QR code and
    address that are `ethereum:` links (ERC-681), with a copy button and no chain names.

## Example: Be your own x402 facilitator

Built ([Your own x402 facilitator](docs/using/x402-facilitator.md)). What the example
leaves out is in [its plan](docs/development/plans/facilitator.md#merchant-run-facilitator).

## After deploying

- The REST and JSON-RPC pages' sponsorship example is from a local chain, and says so, and
  had `"calls": []` added to its answer by hand. Take it again from Sepolia.
- The REST and JSON-RPC pages' quote and malformed-request examples had `calls` written into
  them by hand. Take them again from Sepolia.

## Open

### Improve LLM discoverability

- A smoke check against a deployed relay: take the x402 page's request as the docs site
  publishes it (`using/x402-request.json`) and post it to the relay, expecting its price and
  not the reference call's. The verify run is the place for it. Locally, a test already holds
  the page's request to the relay's discovery example and posts it to both relays.

### First: CI runs the same checks three times on one commit

A release's commit goes through the whole `check` workflow three times: on the pull request,
on the push to main, and on the tag. The merge is a fast-forward and the tag is main's commit,
so all three are the same commit, and the second and third repeat the first (the checks on
both forks, the packages under npm, pnpm and Bun, the image's build), about ten minutes each.

The checks are to run once for a commit. A push to main or a tag whose commit has already
passed goes straight to what only it does: publishing the site, or the image, the packages
and the GitHub release. Those still wait on that commit having passed, and the publish jobs
stay as isolated as they are. [releasing](docs/development/releasing.md) steps 9 and 11 say
the checks run again, and change with it.

### The gas a sponsorship's quote fills in

Where a transaction comes without its gas, the quote gives it the gas it used in one
simulation of the whole sequence, and a tenth more. Two separate facts make that weaker than a
call's gas, which is `eth_estimateGas`'s:

- Gas used isn't the limit a transaction needs. Refunds are taken off it, and a call is given
  only part of the gas left at each depth, so the limit needed can be well over the gas used.
  An approval followed by a Uniswap swap is quoted, and the swap then fails at its quoted gas.
- A transaction that depends on an earlier one of the same sponsorship can't be given to
  `eth_estimateGas` instead, by the relay or by the client. It takes one transaction, and
  can't be told what the earlier ones did.

The same figure is used for the payment's gas. A sponsorship's calls aren't part of this:
the relay makes those, and gives each its bound or its estimate as it does a submission's.

A client is to state the gas of its own transactions, and the relay simulates what it's given.
The figure the relay fills in is described as a simulation's. A proper estimate for a sequence
would take significant changes, and isn't to be patched with retries or a larger multiplier.

A possible check: the quote runs the sequence once more at the limits it's about
to give, and refuses if it fails there. It would stop a quote being answered whose filled-in
limits already fail against the state it was quoted on. It wouldn't estimate a dependent
sequence, and wouldn't guarantee later acceptance or inclusion, since the chain and its fees
move. It costs one more simulation for each token quoted, and needs a refusal that names the
transaction that must come with its gas.

### Sponsorship

- A quote's deadline can't be given as a count of blocks, so a client that doesn't know the
  head gets the furthest deadline, which costs the most.
- A transaction to sign can't pin its own nonce or fees, and a quote takes only authorizations
  signed already.
- A sponsorship's quote has no breakdown of its price.
- No test shows a sponsorship sitting out a block whose fees its payment doesn't cover.
- Sponsorship isn't ready for an OP-stack chain: the account isn't sent its own transactions'
  data fees.

### The rest

- EntryPoint v0.9 ([erc4337.md](docs/development/plans/erc4337.md)). An op paying by its calls
  reuses the plan a sponsorship is sent as: `handleOps`, then the forwarder's check. The
  forwarder is already in `postpaid_config`. What's left is v0.9's encoding, a call only an
  EOA may make ([above](#left-of-the-groundwork)), simulating the transactions in sequence
  where a helper contract did it, the plan built for either use, and an ERC-7769 receipt
  read from the `handleOps` transaction.
- The funding in a dropping bundle ahead of the runs, which would save a block.
- A Safe by one signature ([safe.md](docs/development/plans/safe.md)).
- Money hygiene: the cold wallet, and persistence for the Python relay's queue and treasury
  snapshot.
- `make burn-in` fails on both relays, as it did before this branch (seed 16136353). Every
  violation is the relay asking its one node about a block the node doesn't have yet. No
  transaction reverts and no status is wrong. Not traced.

### Refactors to consider

- The measurements split into what's measured of a chain, what's reported as wrong with it,
  and what the root shows of the accounts.
- The accounts' state a batch is built from kept apart from what's read for the root alone.
- The Worker's stored forms and its readers of another version's rows moved out of its
  tracked module.
- The Python relay's clock moved out of the relay.
- One type for what's taken, a submission or a sponsorship.

