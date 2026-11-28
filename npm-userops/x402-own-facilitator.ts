/**
 * An x402 merchant on Ethereum that is its own facilitator, with a Bruno relay sending for it:
 * one paid endpoint on x402's Express middleware, and where a facilitator's URL would go, an
 * object that verifies a buyer's payment and settles it through Bruno. Buyers pay the merchant's
 * own wallet. The merchant holds no ETH and needs none of the token to start: it pays Bruno out
 * of each payment, by a transfer it signs, made in the same transaction as the buyer's.
 *
 *   npm install @mailam/bruno @x402/express @x402/core @x402/evm express viem
 *   node x402-own-facilitator.ts
 *
 * Set BRUNO_URL to the relay (https://bruno.mailam.app), CHAIN to the chain's name or id
 * (ethereum), PRIVATE_KEY to the key of the wallet that's paid, TOKEN to an EIP-3009 token the
 * relay takes, by alias (USDC) or address, TOKEN_NAME and TOKEN_VERSION to its EIP-712 domain's
 * name and version (USD Coin and 2 for USDC on Ethereum), AMOUNT to the price and MAX_FEE to
 * the most the merchant pays Bruno to settle one payment, both in the token's smallest unit, and
 * PORT. MAX_TIMEOUT_SECONDS is how long a buyer's payment stays valid, 300 if it isn't set.
 */

import {
  Bruno,
  BrunoError,
  type Call,
  type Hex,
  type Transfer,
  transferCalldata,
  viemSigner,
} from "@mailam/bruno";
import type { FacilitatorClient } from "@x402/core/server";
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import express from "express";
import { getAddress, verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} isn't set`);
  return value;
}

const bruno = new Bruno({ url: env("BRUNO_URL"), chain: env("CHAIN") });
// the wallet buyers pay, which signs the fee's transfer: a key the merchant keeps
const merchant = privateKeyToAccount(env("PRIVATE_KEY") as Hex);
const token = bruno.token(env("TOKEN"));
const domain = { name: env("TOKEN_NAME"), version: env("TOKEN_VERSION") };
const network: Network = `eip155:${bruno.chainId}`;
const maxFee = BigInt(env("MAX_FEE"));

/** A buyer's payment as it was signed, and the token call that makes it, which anyone may send. */
interface Payment {
  readonly transfer: Transfer;
  readonly call: Call;
}

/** The payment in `payload`, if it's what `required` asks: the price, to the merchant's wallet,
 * valid now, signed by its payer's key. Else why not, as x402 names it. */
async function paymentOf(
  payload: PaymentPayload,
  required: PaymentRequirements,
): Promise<Payment | string> {
  const { authorization, signature } = payload.payload as {
    authorization: Record<"from" | "to" | "value" | "validAfter" | "validBefore" | "nonce", string>;
    signature: Hex;
  };
  const transfer: Transfer = {
    from: getAddress(authorization.from),
    to: getAddress(authorization.to),
    value: BigInt(authorization.value),
    validAfter: BigInt(authorization.validAfter),
    validBefore: BigInt(authorization.validBefore),
    nonce: authorization.nonce as Hex,
  };
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (transfer.to !== merchant.address) return "invalid_exact_evm_payload_recipient_mismatch";
  if (transfer.value !== BigInt(required.amount)) {
    return "invalid_exact_evm_payload_authorization_value_mismatch";
  }
  if (transfer.validAfter > now) return "invalid_exact_evm_payload_authorization_valid_after";
  if (transfer.validBefore <= now) return "invalid_exact_evm_payload_authorization_valid_before";
  const signed = await verifyTypedData({
    address: transfer.from,
    domain: { ...domain, chainId: bruno.chainId, verifyingContract: token.address },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: transfer,
    signature,
  });
  if (!signed) return "invalid_exact_evm_payload_signature";
  return { transfer, call: { to: token.address, data: transferCalldata(transfer, signature) } };
}

// each payment's submission, by the nonce its buyer signed: a payment settled once
const submissions = new Map<Hex, Hex>();

const facilitator: FacilitatorClient = {
  async getSupported() {
    return { kinds: [{ x402Version: 2, scheme: "exact", network }], extensions: [], signers: {} };
  },

  /** The payment checked, and priced by the relay with the merchant's wallet as its payer: the
   * buyer's transfer and the fee's together. Nothing is signed or sent. */
  async verify(payload, required): Promise<VerifyResponse> {
    const payment = await paymentOf(payload, required);
    if (typeof payment === "string") return { isValid: false, invalidReason: payment };
    const quote = await bruno.quote({ calls: [payment.call] }, [token.address], {
      payer: merchant.address,
    });
    const fee = quote.prices[0];
    if (fee === undefined || fee.baseUnits > maxFee) {
      return { isValid: false, invalidReason: "fee_over_max", payer: payment.transfer.from };
    }
    return { isValid: true, payer: payment.transfer.from };
  },

  /** The payment submitted to the relay with the fee the merchant signs at the relay's price
   * now, if that's within MAX_FEE, and waited for: both transfers land in one transaction, or
   * neither does. */
  async settle(payload, required): Promise<SettleResponse> {
    const payment = await paymentOf(payload, required);
    const unsettled = (errorReason: string): SettleResponse => ({
      success: false,
      errorReason,
      transaction: "",
      network,
    });
    if (typeof payment === "string") return unsettled(payment);
    const { transfer, call } = payment;
    let id = submissions.get(transfer.nonce);
    let fee: bigint | null = null;
    if (id === undefined) {
      try {
        const sent = await bruno.payAndSubmit({ calls: [call] }, viemSigner(merchant), {
          token: token.address,
          max: { baseUnits: maxFee },
          // included by two blocks past the last the quote's price holds for, or not at all
          deadlineBlocks: 2,
        });
        id = sent.id;
        fee = sent.paid.baseUnits;
      } catch (e) {
        if (!(e instanceof BrunoError)) throw e;
        return unsettled(e.data?.reason ?? "fee_over_max");
      }
      submissions.set(transfer.nonce, id);
    }
    const status = await bruno.wait(id, "confirming");
    const transaction = status.transactionHashes[0];
    if (status.status !== "included" || transaction === undefined) {
      // nothing landed, and the buyer's payment is unused: the same payment may be tried again
      submissions.delete(transfer.nonce);
      return unsettled(status.reason ?? status.status);
    }
    console.log(JSON.stringify({ transaction, payer: transfer.from, fee: fee?.toString() }));
    return { success: true, transaction, network, payer: transfer.from };
  },
};

const app = express();
app.use(paymentMiddleware({
  "GET /report": {
    accepts: [{
      scheme: "exact",
      network,
      payTo: merchant.address,
      price: { amount: env("AMOUNT"), asset: token.address, extra: domain },
      maxTimeoutSeconds: Number(process.env.MAX_TIMEOUT_SECONDS ?? "300"),
    }],
    description: "Today's report",
    mimeType: "application/json",
  },
}, new x402ResourceServer(facilitator).register(network, new ExactEvmScheme())));
// reached only by a request whose payment verified. Its answer is held until the payment has
// settled, and isn't sent if it doesn't
app.get("/report", (_request, response) => {
  response.json({ report: "All quiet." });
});

const port = Number(env("PORT"));
app.listen(port, () => console.log(JSON.stringify({ listening: port, payTo: merchant.address })));
