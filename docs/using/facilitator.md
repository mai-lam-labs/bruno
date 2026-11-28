---
description: "Accept x402 payments on Ethereum with Bruno as your facilitator: your facilitator URL and receipt address, what a payment becomes on chain, the fee and how you're told it, the limits you can put in the URL, and what each refusal means"
task: "I want to accept x402 payments on Ethereum"
---

# Accepting x402 payments

For a merchant whose x402 server needs a facilitator on Ethereum. Bruno is one, at a URL you
make from the address you want paid. Your buyers pay as they pay any x402 resource (the
`exact` scheme, with EIP-3009). You need no ETH and no account with Bruno, and Bruno's fee
comes out of each payment as it settles.

## Set it up

1. Choose your **payout address**: where you want the money.
2. Your **facilitator URL** is `https://bruno.mailam.app/x402/facilitator/<payout address>/`.
   Give it to your x402 server as its facilitator. It answers x402 v2's `/supported`,
   `/verify` and `/settle`.
3. Open the URL in a browser for its page, which has your **receipt address** on each chain
   and these steps. To anything else `GET` answers the same as JSON:

    ```json
    {
      "payout": "0x…your payout address",
      "payTo": { "eip155:1": "0x…your receipt address on Ethereum" },
      "tokens": {
        "eip155:1": [{ "token": "0x…USDC", "symbol": "USDC", "decimals": 6, "maxFee": "250000" }]
      }
    }
    ```

    `tokens` is what the URL takes on each chain. `maxFee` is there only if the URL caps
    the fee in that token.

4. Put the receipt address, not the payout address, in your payment requirements' `payTo`.
   Everything else is an ordinary `exact` requirement:

    ```json
    {
      "scheme": "exact",
      "network": "eip155:1",
      "amount": "1000000",
      "asset": "0x…the token",
      "payTo": "0x…your receipt address",
      "maxTimeoutSeconds": 120,
      "extra": { "name": "…the token's EIP-712 name", "version": "…its version" }
    }
    ```

A payment whose `payTo` isn't your receipt address is refused, so a buyer can't be pointed at
someone else's.

## With x402's own server

A whole merchant, on x402's Express middleware (`@x402/express`). It reads its receipt
address from the facilitator URL, sells one endpoint, and prints each settlement with the
fee it was told:

```ts
--8<-- "npm-userops/facilitator-merchant.ts"
```

And a buyer to try it with, x402's fetch (`@x402/fetch`):

```ts
--8<-- "npm-userops/facilitator-buyer.ts"
```

Left as it comes, x402's client pays at most a dollar for one payment, and only in a token
it knows on that chain: on Ethereum, USDC. A buyer paying more, or on a chain where it knows
no token (Sepolia), has to allow it, as the buyer above does. Price what you sell with that
in mind.

## What a payment becomes

The receipt address is a wallet Bruno holds the key to, one for each payout address. When
your server calls `/settle`, Bruno sends three transfers of the token:

1. the buyer's payment, to the receipt wallet;
2. the payment less the fee, from the receipt wallet to your payout address;
3. the fee, from the receipt wallet to Bruno.

For a buyer that signs with a key they are one transaction, so they happen together or not
at all. A buyer that's a deployed smart wallet has its transfer in a transaction of its own,
ahead of the other two in one bundle.

The first time a receipt wallet is paid in a token, it keeps one base unit of it (0.000001
USDC), which makes every later settlement cheaper. That comes out of your first payout.

## The fee

The fee is what the settlement's gas costs when `/settle` is called, in the token paid, with
Bruno's margin. It moves with Ethereum's gas price, and it's about the same whatever the
payment's size. A payment that doesn't exceed the fee is refused.

Bruno tells your server the fee in the `EXTENSION-RESPONSES` header of its answers to
`/verify` and `/settle`, which x402 keeps from the buyer. It's base64 of JSON, keyed by the
extension's name (the figures here are an example):

```json
{
  "bruno-fee": {
    "asset": "0x…the token",
    "amount": "1000000",
    "fee": "182000",
    "kept": "0",
    "payout": "818000"
  }
}
```

Each amount is in the token's base units, as a decimal string, and `fee`, `kept` and
`payout` add up to `amount`. On `/verify` it's the price now, as a quote. On `/settle` it's
what was charged. x402's own server puts it on the result as `extensionResponses`, which a
hook such as `onAfterSettle` reads, as the merchant above does, and leaves it out of what it
tells the buyer. The extension is listed in `/supported`'s `extensions` as `bruno-fee`.

## Limits you can set

Add terms to the URL's path, after the payout address, each as `name=value`:

```
https://bruno.mailam.app/x402/facilitator/<payout>/tokens=USDC/max-fee=USDC:0.25/
```

- `tokens`: the tokens you take, with commas between. A payment in any other is refused.
  Without it, every token Bruno settles.
- `max-fee`: the most the fee may be in a token, as `<token>:<amount>`, several with commas
  between. A payment whose fee would be more isn't settled. A token with no cap settles at
  whatever the fee is.

A token is named by its symbol (`USDC`, in any case) or by its address.

An amount with a decimal point is in whole tokens: `USDC:0.25` is a quarter of a USDC. An
amount without one is in the token's base units: `USDC:250000` is the same cap, and
`USDC:1` is a millionth of a USDC, not one USDC. Write `1.0` for one.

The URL names no chain, so its terms hold on every chain Bruno settles on. To mean a token
on one chain alone, add `@` and the chain's name or id: `max-fee=USDC:0.25,USDC@sepolia:50`
caps the fee at 0.25 USDC, and at 50 on Sepolia. A cap that names the chain is used there
before one that doesn't.

A URL whose terms name a symbol Bruno has no token for, a chain it doesn't serve, or an
amount with more decimal places than the token has, is refused with status 400.

Your receipt address is the same whatever the terms, so you can change them without changing
`payTo`. The terms limit what's done through that URL. `GET` of the URL answers what its
terms come to: the tokens it takes on each chain, each with its cap in base units.

## When a payment isn't settled

`/settle` holds your request until the payment is included, for up to five blocks (about a
minute). If no block includes it by then, the answer is `success: false` with the reason
`bruno_not_included`: nothing moved, and the buyer's payment is unused. Send the same payment
to `/settle` again to try again, while its authorization is still valid.

Deliver what was bought once `/settle` answers `success: true`. Give buyers a
`maxTimeoutSeconds` of a couple of minutes or more: x402's reference client signs a payment
that's valid for that long, and a settlement can't outlast its payment.

A payment that was already settled is answered with the same transaction, so calling
`/settle` twice is safe. Only the first answer carries the fee.

## Why a payment is refused

A payment Bruno won't settle is answered with status 200 and a reason, as x402 has it:
`/verify` answers `isValid: false` with an `invalidReason`, and `/settle` answers
`success: false` with an `errorReason` and an empty `transaction`. Nothing has moved, and the
buyer's payment is unused. Both endpoints refuse a payment for the same reasons, and neither
answer carries the fee.

Four reasons are Bruno's own, named `bruno_…` so they're recognisable in your logs:

| Reason | What it means | What to do |
|---|---|---|
| `bruno_asset_not_accepted` | The token isn't one Bruno settles on that chain, or your URL's `tokens` don't take it | Ask for a token `GET` of your URL lists |
| `bruno_fee_over_max` | The fee now is over your URL's `max-fee` for the token | Raise the cap, or try when gas is cheaper |
| `bruno_payment_under_fee` | The payment doesn't exceed the fee, so nothing would be left to pay you | Price above the fee |
| `bruno_not_included` | No block included the settlement within the wait, or the fee moved or Bruno's queue was full as it was sent | Send the same payment to `/settle` again |

The rest are x402's:

| Reason | What it means |
|---|---|
| `invalid_exact_evm_payload_recipient_mismatch` | The payment, or your requirements' `payTo`, isn't to your receipt address |
| `invalid_exact_evm_payload_authorization_value_mismatch` | The amount signed isn't the amount required |
| `invalid_exact_evm_payload_signature` | The signature isn't the buyer's |
| `insufficient_funds` | The buyer holds less than the payment |
| `invalid_exact_evm_payload_authorization_valid_before` | The payment has expired, or will have before the next block |
| `invalid_exact_evm_payload_authorization_valid_after` | The payment isn't valid yet |
| `invalid_exact_evm_payload_undeployed_smart_wallet` | The buyer is a smart wallet that isn't deployed yet |
| `invalid_transaction_state` | The buyer's transfer fails on the chain though its signature is the buyer's and the buyer holds enough, such as an authorization already used |
| `invalid_network` | The payment is on a chain Bruno doesn't settle on, or not the one your requirements name |
| `invalid_scheme` | The scheme isn't `exact` |
| `invalid_payment_requirements` | The requirements ask for a transfer method other than EIP-3009 |
| `invalid_x402_version` | The request isn't x402 version 2 |
| `invalid_payload` | An amount or a time in the payment is too large to be one |

Three things are answered with another status, because they aren't about one payment:

| Status | When | Body |
|---|---|---|
| 400 | The request's body isn't an x402 `/verify` or `/settle` request | x402's, with the reason `invalid_payload` |
| 400 | The URL isn't a facilitator URL: a payout address that isn't an address, a term Bruno doesn't know, a symbol that's no token's, a chain it doesn't serve, a cap with more decimal places than the token has | Bruno's [error object](rest.md#errors), its `field` the part at fault |
| 404 | `GET` of `/verify` or `/settle`, or `POST` of anything but those two | none of x402's |

If Bruno can't serve the chain at that moment (its nodes don't answer, say), it answers as
its other interfaces do, with status 503 and its own [error object](rest.md#errors). x402's
facilitator client reports any answer that isn't a 200 as a failed call.

## What it takes, and what it doesn't

- **EIP-3009 only.** The token must take `transferWithAuthorization`, as `exact` on EVM has
  it by default. `/supported` lists the chains.
- **USDC today.** Bruno settles a token whose transfer it has measured and can give an exact
  gas limit. On Ethereum and Sepolia that's USDC.
- **Buyers with a key, or a deployed smart wallet.** A smart wallet that isn't deployed yet
  can't pay: it signs exactly the price, which leaves nothing to deploy it with.
- **Bruno holds the receipt key.** A payment only reaches you through a settlement Bruno
  makes. If someone lands a buyer's signed transfer on its own, outside a settlement, the
  money is in the receipt wallet and isn't paid out by itself. To be paid into a wallet
  whose key you hold, [be your own facilitator](x402-facilitator.md), with Bruno sending
  for you.
