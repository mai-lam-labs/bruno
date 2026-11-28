/**
 * An x402 merchant on Ethereum with Bruno as its facilitator: one paid endpoint, served by
 * x402's own Express middleware. The merchant holds no ETH and has no account with Bruno. Its
 * buyers pay its receipt address, and each payment reaches its payout address less Bruno's fee.
 *
 *   npm install @x402/express @x402/core @x402/evm express
 *   node facilitator-merchant.ts
 *
 * Set BRUNO_URL to the relay (https://bruno.mailam.app), PAYOUT to the address you want paid,
 * NETWORK to the chain as x402 names it (eip155:1), TOKEN to the token's address, TOKEN_NAME and
 * TOKEN_VERSION to its EIP-712 domain's name and version (USD Coin and 2 for USDC on Ethereum),
 * AMOUNT to the price in the token's smallest unit, and PORT. MAX_TIMEOUT_SECONDS is how long a
 * buyer's payment stays valid, 300 if it isn't set.
 */

import { HTTPFacilitatorClient } from "@x402/core/server";
import type { Network } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import express from "express";

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} isn't set`);
  return value;
}

// the facilitator is a URL made from the payout address: nothing to sign up for
const facilitator = `${env("BRUNO_URL")}/x402/facilitator/${env("PAYOUT")}`;
const network = env("NETWORK") as Network;

// where buyers pay: the payout address's receipt address on this chain
const answered = await fetch(`${facilitator}/`);
if (!answered.ok) throw new Error(`${facilitator}/: ${answered.status} ${await answered.text()}`);
const { payTo } = await answered.json() as { payTo: Record<string, string> };
const receipt = payTo[network];
if (receipt === undefined) throw new Error(`Bruno doesn't settle on ${network}`);

const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitator }))
  .register(network, new ExactEvmScheme())
  // each settlement, with the fee Bruno told this server and x402 keeps from the buyer:
  // the asset, the amount paid, the fee, what the receipt wallet kept, and the payout
  .onAfterSettle(async ({ result }) => {
    console.log(JSON.stringify({
      transaction: result.transaction,
      payer: result.payer,
      fee: result.extensionResponses?.["bruno-fee"],
    }));
  });

const app = express();
app.use(paymentMiddleware({
  "GET /report": {
    accepts: [{
      scheme: "exact",
      network,
      payTo: receipt,
      price: {
        amount: env("AMOUNT"),
        asset: env("TOKEN"),
        extra: { name: env("TOKEN_NAME"), version: env("TOKEN_VERSION") },
      },
      maxTimeoutSeconds: Number(process.env.MAX_TIMEOUT_SECONDS ?? "300"),
    }],
    description: "Today's report",
    mimeType: "application/json",
  },
}, server));
// reached only by a request whose payment verified. Its answer is held until the payment has
// settled, and isn't sent if it doesn't
app.get("/report", (_request, response) => {
  response.json({ report: "All quiet." });
});

const port = Number(env("PORT"));
app.listen(port, () => console.log(JSON.stringify({ listening: port, payTo: receipt })));
