/**
 * A chain's configuration: the same JSON as bruno/config.py's (DEPLOYMENT.md,
 * Configuration), checked as it's read. Secrets aren't in it: the float's key is a binding.
 */

import type { Mode } from "./bundle.ts";
import { MAX_BATCH, type Node } from "./jsonrpc.ts";
import { type Address, checksum, NATIVE_ASSET } from "./evm.ts";
import { Fraction } from "./fraction.ts";
import { blockDelayOf } from "./chain.ts";
import { Millis, Seconds } from "./units.ts";

/** What's wrong with a chain's configuration: a value in it (`invalid-config`), no payee, a key
 * not bound, or one that isn't a key; or no configuration for the chain at all
 * (bruno/config.py's Misconfiguration). */
export type Misconfiguration =
  | "invalid-config"
  | "no-payee"
  | "unbound-key"
  | "invalid-key"
  | "not-configured";

/** The configuration is the operator's mistake: what's wrong (`reason`), and the `field` at
 * fault: a path within the chain's configuration (the object, where two of its fields disagree,
 * or a check spans it), or the binding a key comes from. */
export class ConfigError extends Error {
  constructor(readonly reason: Misconfiguration, readonly field: string, why: string) {
    super(`${field}: ${why}`);
  }
}

/** A value in the configuration that isn't valid, at `field`. */
function invalid(field: string, why: string): ConfigError {
  return new ConfigError("invalid-config", field, why);
}

export type PoolKind = "uniswap-v2" | "uniswap-v3";

/** A pool on a token's way to ETH. Which of its tokens is which, it says itself. */
export interface Hop {
  readonly kind: PoolKind;
  readonly pool: Address;
}

/** A token's EIP-712 domain as its EIP-3009 authorizations are signed for: its name() and
 * version(); its chain id and address complete it. */
export interface Eip712Domain {
  readonly name: string;
  readonly version: string;
}

/** A token's decimals and symbol: how its amounts are written, and what it's called. */
export interface Denomination {
  readonly decimals: number;
  readonly symbol: string;
}

/** ETH's, which a configuration doesn't state. */
export const ETH: Denomination = { decimals: 18, symbol: "ETH" };
/** A symbol: no space, and none of what separates the parts of a facilitator URL's terms. */
export const SYMBOL = /^[^\s,:@/=]{1,32}$/;
/** The most decimals an amount in a uint256 has room for. */
const MOST_DECIMALS = 77;

/** A token accepted in payment; one with `eip3009` over x402 too. Its `denomination` is as it
 * states it (`symbol`, `decimals`), which the relay doesn't ask the chain for (it checks the
 * decimals against the token's own when it measures the chain); ETH's is fixed, and it states
 * neither. */
export interface TokenConfig {
  readonly address: Address;
  readonly denomination: Denomination;
  readonly price: readonly Hop[];
  readonly marginMultiplier: Fraction;
  readonly eip3009: Eip712Domain | null;
}

/** The least our fee is on a transaction: `amount` whole tokens (by its decimals()) of `token`,
 * one the chain accepts. */
export interface MinFee {
  readonly token: Address;
  readonly amount: Fraction;
  /** The amount as written: x402's minimum price, in OpenAPI. */
  readonly text: string;
}

export interface BuilderConfig {
  readonly url: string;
  readonly mode: Mode;
  /** The identity key, as hex: a secret, bound by name. */
  readonly identityKey: string | null;
}

/** Converting the payee's revenue to ETH for the float (bruno/config.py's TreasuryConfig). */
export interface TreasuryConfig {
  /** Uniswap's SwapRouter02. */
  readonly router: Address;
  readonly intervalSeconds: number;
  readonly runwayDays: Fraction;
  readonly maxCostMultiplier: Fraction;
  readonly slippageMultiplier: Fraction;
}

export interface ChainConfig {
  /** Every node the chain is read by: `rpc`'s, then `rpc_extra`'s (those a local configuration
   * adds, leaving the default's in place), each a URL, or {url, max_batch, without} for a node
   * sent fewer calls in a request, or never asked some methods. */
  readonly nodes: readonly Node[];
  readonly payee: Address;
  readonly weth: Address;
  readonly bundlers: readonly BuilderConfig[];
  readonly tokens: readonly TokenConfig[];
  readonly accounts: number;
  readonly maxPending: number;
  readonly maxDeadlineBlocks: number;
  /** The furthest ahead an x402 payment's deadline may be: how long its request is held. */
  readonly x402DeadlineBlocks: number;
  readonly maxAuthorizations: number;
  readonly retentionSeconds: number;
  /** How old the chain's measurements may get before they're taken again, when next needed. */
  readonly measureSeconds: number;
  readonly maxGas: number;
  readonly maxCallBytes: number;
  readonly marginMultiplier: Fraction;
  /** Our fee is the market's tip a gas, at least this many wei a gas, and at least minFee. */
  readonly minFeePerGas: bigint;
  readonly minFee: MinFee | null;
  readonly priceTtlSeconds: number;
  readonly quoteBlocks: number;
  readonly slotSeconds: number;
  /** How long after a slot starts its block can be read at the chain's nodes: unset, a twelfth
   * of the slot (chain.ts's blockDelayOf). */
  readonly blockDelay: Millis;
  readonly batchSeconds: number;
  /** The least time between steps (alarms), whatever the block time: 5 s on a real network. */
  readonly minStepSeconds: number;
  readonly fundingMultiplier: Fraction;
  readonly treasury: TreasuryConfig | null;
}

type Json = Record<string, unknown>;

/** One chain's entry of the configuration's `chains`. */
export function chainConfig(raw: unknown): ChainConfig {
  const c = object(raw, "chain");
  const maxDeadlineBlocks = integer(c.max_deadline_blocks, "max_deadline_blocks", 1);
  const slotSeconds = integer(c.slot_seconds ?? 12, "slot_seconds", 1);
  const x402DeadlineBlocks = integer(c.x402_deadline_blocks ?? 10, "x402_deadline_blocks", 1);
  if (x402DeadlineBlocks > maxDeadlineBlocks) {
    throw invalid(
      "chain",
      `x402_deadline_blocks ${x402DeadlineBlocks} is over max_deadline_blocks ${maxDeadlineBlocks}`,
    );
  }
  const weth = address(c.weth, "weth");
  const tokens = array(c.tokens, "tokens").map((t, i) => token(t, `tokens[${i}]`, weth));
  const fee = c.min_fee === undefined || c.min_fee === null ? null : minFee(c.min_fee, "min_fee");
  const symbols = tokens.map((t) => t.denomination.symbol.toLowerCase());
  for (const [i, symbol] of symbols.entries()) {
    if (symbols.indexOf(symbol) < i) {
      const named = tokens[i]?.denomination.symbol;
      throw invalid(`tokens[${i}].symbol`, `${named} names another of the chain's tokens`);
    }
  }
  if (fee !== null && !tokens.some((t) => t.address === fee.token)) {
    throw invalid("min_fee.token", `${fee.token} isn't one of the chain's tokens`);
  }
  const nodes = [
    ...array(c.rpc, "rpc").map((n, i) => node(n, `rpc[${i}]`)),
    ...array(c.rpc_extra ?? [], "rpc_extra").map((n, i) => node(n, `rpc_extra[${i}]`)),
  ];
  for (const method of [...new Set(nodes.flatMap((n) => [...n.without]))].sort()) {
    if (nodes.every((n) => n.without.has(method))) {
      throw invalid("rpc", `every node is without ${method}`);
    }
  }
  return {
    nodes,
    payee: address(c.payee, "payee"),
    weth,
    bundlers: array(c.bundlers, "bundlers").map((b, i) => builderConfig(b, `bundlers[${i}]`)),
    tokens,
    accounts: integer(c.accounts, "accounts", 1),
    maxPending: integer(c.max_pending, "max_pending", 1),
    maxDeadlineBlocks,
    x402DeadlineBlocks,
    maxAuthorizations: integer(c.max_authorizations ?? 1, "max_authorizations", 0),
    retentionSeconds: nonNegative(c.retention_seconds ?? 3600, "retention_seconds"),
    measureSeconds: positive(c.measure_seconds ?? 3600, "measure_seconds"),
    maxGas: integer(c.max_gas, "max_gas", 1),
    maxCallBytes: integer(c.max_call_bytes, "max_call_bytes", 0),
    marginMultiplier: multiplier(c.margin_multiplier ?? "1", "margin_multiplier", "chain"),
    minFeePerGas: BigInt(integer(c.min_fee_per_gas ?? 0, "min_fee_per_gas", 0)),
    minFee: fee,
    priceTtlSeconds: integer(c.price_ttl_seconds ?? 60, "price_ttl_seconds", 0),
    quoteBlocks: integer(c.quote_blocks ?? 1, "quote_blocks", 1),
    slotSeconds,
    blockDelay: c.block_delay_seconds === undefined || c.block_delay_seconds === null
      ? blockDelayOf(Seconds(slotSeconds))
      : Millis.ofSeconds(nonNegative(c.block_delay_seconds, "block_delay_seconds")),
    batchSeconds: positive(c.batch_seconds ?? 12, "batch_seconds"),
    minStepSeconds: positive(c.min_step_seconds ?? 5, "min_step_seconds"),
    fundingMultiplier: multiplier(c.funding_multiplier ?? "1", "funding_multiplier", "chain"),
    treasury: c.treasury === undefined || c.treasury === null
      ? null
      : treasury(c.treasury, "treasury"),
  };
}

function builderConfig(raw: unknown, at: string): BuilderConfig {
  const b = object(raw, at);
  const mode = string(b.mode, `${at}.mode`);
  if (mode !== "dropping" && mode !== "standalone") {
    throw invalid(`${at}.mode`, `dropping or standalone, not ${mode}`);
  }
  return {
    url: string(b.url, `${at}.url`),
    mode,
    identityKey: b.identity_key === undefined || b.identity_key === null
      ? null
      : string(b.identity_key, `${at}.identity_key`),
  };
}

function token(raw: unknown, at: string, weth: Address): TokenConfig {
  const t = object(raw, at);
  const tokenAddress = address(t.address, `${at}.address`);
  const price = array(t.price ?? [], `${at}.price`).map((h, i) => hop(h, `${at}.price[${i}]`));
  if (tokenAddress === NATIVE_ASSET && price.length > 0) {
    throw invalid(`${at}.price`, "ETH is priced at 1 wei a wei: it has no pools");
  }
  if (tokenAddress !== NATIVE_ASSET && tokenAddress !== weth && price.length === 0) {
    throw invalid(`${at}.price`, `no pools to price ${tokenAddress} by`);
  }
  return {
    address: tokenAddress,
    denomination: denomination(t, tokenAddress, at),
    price,
    marginMultiplier: multiplier(t.margin_multiplier ?? "1", `${at}.margin_multiplier`, at),
    eip3009: eip3009(t.eip3009, tokenAddress, at),
  };
}

/** Each token's decimals and symbol as a chain's entry `raw` states them, and nothing else of
 * it read: what a facilitator URL's terms are read against, where no relay is open. */
export function statedDenominations(raw: unknown): Map<Address, Denomination> {
  const tokens = array(object(raw, "chain").tokens, "tokens");
  return new Map(tokens.map((each, i) => {
    const at = `tokens[${i}]`;
    const t = object(each, at);
    const token = address(t.address, `${at}.address`);
    return [token, denomination(t, token, at)];
  }));
}

/** A token's decimals and symbol as `t` states them, `at` the token: ETH states neither. */
function denomination(t: Record<string, unknown>, token: Address, at: string): Denomination {
  const stated = (key: string) => t[key] !== undefined && t[key] !== null;
  if (token === NATIVE_ASSET) {
    if (stated("symbol") || stated("decimals")) {
      throw invalid(at, "ETH's symbol and decimals are fixed: it states neither");
    }
    return ETH;
  }
  if (!stated("symbol") || !stated("decimals")) {
    throw invalid(at, `${token} states its symbol and its decimals`);
  }
  const symbol = string(t.symbol, `${at}.symbol`);
  if (!SYMBOL.test(symbol) || symbol.toLowerCase().startsWith("0x")) {
    throw invalid(`${at}.symbol`, `${JSON.stringify(symbol)} isn't a symbol`);
  }
  const decimals = integer(t.decimals, `${at}.decimals`, 0);
  if (decimals > MOST_DECIMALS) {
    throw invalid(`${at}.decimals`, `decimals are 0 to ${MOST_DECIMALS}, not ${decimals}`);
  }
  return { decimals, symbol };
}

/** A token's EIP-3009 domain, `at` the token: ETH has none. */
function eip3009(raw: unknown, token: Address, at: string): Eip712Domain | null {
  if (raw === undefined || raw === null) return null;
  if (token === NATIVE_ASSET) {
    throw invalid(at, "ETH has no EIP-3009 transfer: eip3009 is a token's");
  }
  return domain(raw, `${at}.eip3009`);
}

function domain(raw: unknown, at: string): Eip712Domain {
  const d = object(raw, at);
  return { name: string(d.name, `${at}.name`), version: string(d.version, `${at}.version`) };
}

function treasury(raw: unknown, at: string): TreasuryConfig {
  const t = object(raw, at);
  const runwayDays = decimal(t.runway_days ?? "2", `${at}.runway_days`);
  if (runwayDays.compare(0n) <= 0) {
    throw invalid(at, `runway_days is over 0, not ${t.runway_days}`);
  }
  return {
    router: address(t.router, `${at}.router`),
    intervalSeconds: integer(t.interval_seconds ?? 21600, `${at}.interval_seconds`, 1),
    runwayDays,
    maxCostMultiplier: multiplier(
      t.max_cost_multiplier ?? "1.02",
      `${at}.max_cost_multiplier`,
      at,
    ),
    slippageMultiplier: multiplier(
      t.slippage_multiplier ?? "1.005",
      `${at}.slippage_multiplier`,
      at,
    ),
  };
}

function minFee(raw: unknown, at: string): MinFee {
  const m = object(raw, at);
  const text = string(m.amount, `${at}.amount`);
  const amount = decimal(text, `${at}.amount`);
  if (amount.compare(0n) <= 0) {
    throw invalid(at, `a minimum fee is over 0, not ${m.amount}`);
  }
  return { token: address(m.token, `${at}.token`), amount, text };
}

function hop(raw: unknown, at: string): Hop {
  const h = object(raw, at);
  const kind = string(h.kind, `${at}.kind`);
  if (kind !== "uniswap-v2" && kind !== "uniswap-v3") {
    throw invalid(`${at}.kind`, `uniswap-v2 or uniswap-v3, not ${kind}`);
  }
  return { kind: kind satisfies PoolKind, pool: address(h.pool, `${at}.pool`) };
}

/** A node: a URL, or {url, max_batch, without}; its URL never in an error (it may carry an API
 * key). */
function node(raw: unknown, at: string): Node {
  if (typeof raw === "string") return { url: raw, maxBatch: MAX_BATCH, without: new Set() };
  const n = object(raw, at);
  const without = array(n.without ?? [], `${at}.without`);
  return {
    url: string(n.url, `${at}.url`),
    maxBatch: integer(n.max_batch ?? MAX_BATCH, `${at}.max_batch`, 1),
    without: new Set(without.map((m, i) => string(m, `${at}.without[${i}]`))),
  };
}

function object(raw: unknown, at: string): Json {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid(`${at}`, `an object`);
  }
  return raw as Json;
}

function array(raw: unknown, at: string): unknown[] {
  if (!Array.isArray(raw)) {
    throw invalid(`${at}`, `a list`);
  }
  return raw;
}

function string(raw: unknown, at: string): string {
  if (typeof raw !== "string") {
    throw invalid(`${at}`, `a string`);
  }
  return raw;
}

/** A string decimal, exactly: "1.1" is 11/10. */
function decimal(raw: unknown, at: string): Fraction {
  const text = string(raw, at);
  // exactly a decimal, as bruno/config.py's DecimalText takes it: nothing around it either
  if (text !== text.trim()) throw invalid(at, `a decimal, not ${JSON.stringify(text)}`);
  try {
    return Fraction.decimal(text);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    throw invalid(`${at}`, `a decimal, not ${raw}`);
  }
}

function address(raw: unknown, at: string): Address {
  try {
    return checksum(string(raw, at));
  } catch (e) {
    throw invalid(`${at}`, `${e instanceof Error ? e.message : e}`);
  }
}

function integer(raw: unknown, at: string, min: number): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min) {
    throw invalid(`${at}`, `an integer, at least ${min}`);
  }
  return raw;
}

function nonNegative(raw: unknown, at: string): number {
  if (typeof raw !== "number" || !(raw >= 0)) {
    throw invalid(`${at}`, `a number, at least 0`);
  }
  return raw;
}

function positive(raw: unknown, at: string): number {
  if (typeof raw !== "number" || !(raw > 0)) {
    throw invalid(`${at}`, `a positive number`);
  }
  return raw;
}

/** A multiplier on cost, a string Decimal: "1.1" is 10% over, never under 1. Under it, the
 * object holding it (`owner`) is at fault, as bruno/config.py checks it there. */
function multiplier(raw: unknown, at: string, owner: string): Fraction {
  const value = decimal(raw, at);
  if (value.compare(1n) < 0) throw invalid(owner, `a multiplier is at least 1, not ${raw}`);
  return value;
}
