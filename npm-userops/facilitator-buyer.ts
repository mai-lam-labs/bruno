/**
 * Buys from an x402 merchant with x402's own client: a fetch that answers a 402 by signing the
 * payment it asks for (the exact scheme, an EIP-3009 authorization) and asking again. The buyer
 * holds only the token, and knows nothing of the merchant's facilitator.
 *
 *   npm install @x402/fetch @x402/evm viem
 *   node facilitator-buyer.ts
 *
 * Set URL to the merchant's paid endpoint, PRIVATE_KEY to the buyer's key, and what the buyer
 * is willing to pay: NETWORK, the chain as x402 names it (eip155:1), TOKEN, the token's address,
 * and MAX, the most for one payment, in the token's smallest unit.
 */

import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import type { Network } from "@x402/core/types";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} isn't set`);
  return value;
}

const account = privateKeyToAccount(env("PRIVATE_KEY") as Hex);
// left as it comes, x402's client pays at most a dollar, and only in a token it knows
const client = new x402Client().setSpendControls({
  allowedAssets: [{
    network: env("NETWORK") as Network,
    asset: env("TOKEN"),
    maxAmountPerPayment: env("MAX"),
  }],
});
registerExactEvmScheme(client, { signer: account });
const paying = wrapFetchWithPayment(fetch, client);

const response = await paying(env("URL"));
// what the merchant's server says of the settlement, to the buyer
const settled = response.headers.get("PAYMENT-RESPONSE");
console.log(JSON.stringify({
  account: account.address,
  status: response.status,
  body: await response.text(),
  settled: settled === null ? null : decodePaymentResponseHeader(settled),
}));
if (!response.ok) process.exit(1);
