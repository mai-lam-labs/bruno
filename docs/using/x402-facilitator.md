---
description: "Be your own x402 facilitator on Ethereum with Bruno sending for you: a whole merchant on x402's Express middleware whose buyers pay its own wallet, each payment settled through Bruno's REST API in one transaction with the fee the merchant signs, and no ETH held"
task: "I want to be my own x402 facilitator on Ethereum without holding ETH"
---

# Your own x402 facilitator

For a merchant who wants x402 payments on Ethereum paid straight into a wallet whose key
only the merchant holds. An x402 server needs a facilitator to check a payment and put it on
the chain. Here the merchant's server is its own, and Bruno sends the transaction. The
merchant holds no ETH, and pays Bruno out of each payment by a transfer it signs.

With Bruno's [hosted facilitator](facilitator.md) you run nothing more than x402's
middleware, and Bruno holds the key of the wallet your buyers pay. Here you hold it, and
your server does what the facilitator did, in one file.

## The whole merchant

One paid endpoint on x402's Express middleware (`@x402/express`). Where a facilitator's URL
would go, it's given an object with x402's three operations, written with the
[TypeScript client](typescript.md). Its comment says which environment variables to set.

```ts
--8<-- "npm-userops/x402-own-facilitator.ts"
```

It prints where it listens and the address buyers pay, then each settlement: its
transaction, its payer and the fee, in the token's smallest unit. Any x402 buyer pays it;
[x402's own fetch](facilitator.md#with-x402s-own-server) is the one it's tested with.

## What it does

- **`verify`** checks the payment is the one asked for (the price, to the merchant's wallet,
  valid now, signed by its payer's key), and asks the relay to
  [quote](rest.md) the buyer's transfer with the merchant's wallet as `payer`. That prices
  the buyer's transfer and the fee's together. A fee over `MAX_FEE` isn't accepted. Nothing
  is signed.
- **`settle`** quotes again, because the price is only good for the quote's blocks and the
  merchant's handler has run since. The merchant signs a transfer of that fee to Bruno's
  payee, and both go to the relay as one submission: the buyer's transfer as its call, the
  fee's as its payment, to be included by two blocks past the quote's `validUntilBlock` or not
  at all. The client's
  `payAndSubmit` does the three steps.
- **The settlement is one transaction.** Both transfers are USDC's
  `transferWithAuthorization` signed by a key, which the relay sends together through
  Multicall3. The buyer's comes first, so the fee is paid out of it, and a merchant's wallet
  that starts empty ends with the price less the fee. If either fails, neither happens.
- **A payment is settled once.** The submission's id is kept by the nonce the buyer signed,
  and a second `settle` for the same payment waits on the same submission. A submission that
  no block included is forgotten, so the same payment can be tried again.

## What to know

- **The fee's signed transfer can be landed on its own.** It's an EIP-3009 authorization
  like the buyer's, valid for up to an hour, and whoever holds it can submit it without the
  buyer's transfer. From an empty wallet that fails. From a wallet that already holds the
  token, it pays the fee for nothing. You give it to the relay you settle through, so you
  trust that relay with at most `MAX_FEE` for each payment. A wallet that's emptied after
  each payment leaves nothing for it to take.
- **Keys only.** The merchant's `verify` recovers a key's signature. A buyer that's a smart
  wallet needs its signature checked on the chain (ERC-1271), which this example leaves out.
- **Kept in memory.** The settled payments are a `Map`, lost when the server restarts. A
  settled payment sent again after that is submitted again and refused by the relay, since
  the token doesn't take a nonce twice. Nothing is paid twice, and that request isn't
  served.
- **The buyer's side is unchanged.** x402's client pays at most a dollar in a token it
  knows unless its user allows more, as [the buyer's script](facilitator.md#with-x402s-own-server)
  does.

Why two transfers signed by keys land as one transaction is in the
[design](https://github.com/mai-lam-labs/bruno/blob/main/docs/development/design/runner.md).
The requests the client makes for you are on the [REST page](rest.md).
