/**
 * Each batch and each block on one chain: the queue's best mapped onto concurrency accounts,
 * funded from the float, and their transactions signed and sent each block, and what was sent
 * reconciled with its receipts; the batch and the funding in flight kept in the Store. As
 * bruno/batches.py's.
 */

import { derive } from "./accounts.ts";
import { type Builder, sendBundle } from "./builders.ts";
import {
  atomicParams,
  type BundleParams,
  bundles,
  fundingJson,
  signFunding,
  type TopUp,
} from "./bundle.ts";
import { type Chain, ChainError, type Latest, quantity, type Receipt, receiptOf } from "./chain.ts";
import { JsonRpcError, resultOf } from "./jsonrpc.ts";
import type { ChainConfig } from "./config.ts";
import { runnerSalt, saltKey } from "./deployer.ts";
import { type Address, bytes, type Hex, hex, hexQuantity, NATIVE_ASSET } from "./evm.ts";
import type { GasSchedule } from "./forks.ts";
import { Fraction } from "./fraction.ts";
import { isOwn, makePlans, type Plan, planBasis, planCost, type Planned, planOf } from "./plan.ts";
import { SimulationFailedError } from "./reverts.ts";
import {
  BlockUnseenError,
  fails,
  SignedSimulation,
  type Simulating,
  Simulation,
  simulations,
} from "./simulation.ts";
import type { Denomination } from "./config.ts";
import { exists, monitor, survey } from "./maintenance.ts";
import { PriceError } from "./prices.ts";
import { feeCeiling, type Pricing, UnsupportedError } from "./pricing.ts";
import {
  lookup,
  type Measurements,
  Measuring,
  scheduleOf,
  UnavailableError,
} from "./measurements.ts";
import { isSponsorship } from "./sponsorship.ts";
import { InvalidSubmissionError } from "./submission.ts";
import { MAX_REVERT_BYTES, paying, Queue, SENT_KEPT, type Tracked } from "./tracked.ts";
import {
  maxCost,
  sign,
  type SignedTransaction,
  type Signer,
  TransactionError,
} from "./transactions.ts";

import type { Store } from "./store.ts";

/** The float's funding fails, simulated before it's sent: a bug of ours (its gas schedule short,
 * say), so it isn't sent. */
export class FundingFailsError extends Error {
  constructor(accounts: number) {
    super(`the funding of ${accounts} accounts fails, simulated: not sent`);
  }
}

/** A batch's submission, by its id (it's stored), on concurrency account `account`. */
interface Slot {
  readonly id: Hex;
  readonly account: number;
}

/** A tracked submission, and its transactions' simulation (as planned, or as signed). */
interface Run {
  readonly tracked: Tracked;
  readonly simulation: Simulating;
}

/** A batch's submissions on their accounts, and the accounts awaiting the funding. */
interface Batch {
  readonly slots: readonly Slot[];
  readonly awaiting: readonly number[];
}

/**
 * The float's funding, not yet landed: its top-ups, the accounts they're for, and the float's
 * nonce it's signed at; the transactions sent for it (the latest SENT_KEPT, one a block, each
 * signed at that block's fees), and the block it was last sent for. It's stored before each is
 * sent: an object replaced between storing and sending loses nothing, every copy sent is
 * looked for, and only one at the nonce can land.
 */
interface Funding {
  readonly topUps: readonly TopUp[];
  readonly accounts: readonly number[];
  readonly nonce: number;
  readonly sent: readonly Hex[];
  readonly sentFor: number;
}

export class Batches {
  private batch: Batch;
  private funding: Funding | null;

  constructor(
    private readonly chain: Chain,
    private readonly config: ChainConfig,
    private readonly floatAccount: Signer,
    private readonly builders: readonly Builder[],
    /** The payee's forwarder: what it holds is read with the accounts. */
    private readonly forwarder: Address,
    private readonly store: Store,
    private readonly queue: Queue,
    private readonly pricing: Pricing,
    private readonly measuring: Measuring,
  ) {
    this.batch = JSON.parse(store.get("batch") ?? '{"slots":[],"awaiting":[]}');
    this.funding = parseFunding(store.get("funding") ?? "null");
  }

  /** Whether the float's funding is out, not yet landed. */
  get fundingInFlight(): boolean {
    return this.funding !== null;
  }

  private get payee(): Address {
    return this.config.payee;
  }

  /** One submission's work failing, the rest going on: what it may meet logged; anything else a
   * bug of ours, logged and listed with the chain's problems, so it's seen. As bruno/batches.py's
   * _item. */
  private itemFailed(what: string, e: unknown): void {
    if (itemError(e)) {
      console.warn(`${what}:`, e.message);
      return;
    }
    console.error(`${what}: internal error`, e);
    this.measuring.internalError(what, e);
  }

  /**
   * Make the next batch, as of `latest`: rank the queue, take the top `accounts` that still
   * simulate and cover the next block's price, map them onto accounts, and send the float's
   * funding for those that need it, for the next block (unless a funding is in flight: they
   * wait for the next batch). Nothing queued, nothing read. The queue's reads, its simulations and the
   * accounts' state are each one batch.
   */
  async closeBatch(latest: Latest): Promise<void> {
    const pending = this.queue.pending();
    if (pending.length === 0) {
      this.batch = { slots: [], awaiting: [] };
      this.saveState();
      return;
    }
    const measured = await this.measuring.measurements();
    if (measured.unavailable !== null) { // nothing sent: the queue waits, to its deadlines
      this.batch = { slots: [], awaiting: [] };
      this.saveState();
      return;
    }
    const schedule = scheduleOf(measured);
    const fees = this.pricing.fees(latest);
    const sender = this.sender;
    const plans = await makePlans(
      this.chain,
      pending.map((t) => t.submission),
      pending.map((t) => t.proof),
      schedule,
      measured.tokens,
      sender,
      measured.payeeHolds,
      measured.payeeNew,
      this.salts(pending, latest.number + 1),
    );
    const ranked: { profit: Fraction; tracked: Tracked; plan: Plan }[] = [];
    const covered = await this.covered(measured, latest, pending, (t) => t, plans, "ranking");
    for (const { item: tracked, plan } of covered) {
      try {
        const profit = await this.pricing.profit(tracked, fees, latest.nextBaseFee);
        ranked.push({ profit, tracked, plan });
      } catch (e) {
        this.itemFailed(`ranking ${tracked.id}`, e); // this one waits; the rest go on
      }
    }
    ranked.sort((a, b) => b.profit.compare(a.profit));
    // every ranked one simulated together: the best that still simulate are chosen
    const simulating = await this.stillSimulate(
      ranked.map((r) => ({
        tracked: r.tracked,
        simulation: new Simulation(r.tracked.submission, r.plan, sender),
      })),
    );
    const chosen = ranked.filter((_, i) => simulating[i]).slice(0, this.config.accounts);
    if (chosen.length === 0) {
      this.batch = { slots: [], awaiting: [] };
      this.saveState();
      return;
    }
    const status = await survey(
      this.chain,
      this.floatAccount,
      this.config.accounts,
      latest.number,
      this.payee,
      this.forwarder,
      payeeTokens(measured),
    );
    this.measuring.recordAccounts(status);
    const free = [...status.accounts];
    const ceiling = feeCeiling(latest, this.config.quoteBlocks);
    const slots: Slot[] = [];
    const topUps: TopUp[] = [];
    const awaiting: number[] = [];
    for (const { tracked, plan } of chosen) {
      if (tracked.status !== "pending") continue; // evicted while the accounts were read
      const cost = planCost(plan, ceiling);
      let covering = free.find((a) => a.balance >= cost);
      if (covering === undefined) {
        if (this.funding !== null) continue; // one funding transaction at a time
        covering = free[0];
        if (covering === undefined) break;
        const amount = this.config.fundingMultiplier.mul(cost).ceil() - covering.balance;
        topUps.push({ account: covering.address, amount, newAccount: !exists(covering) });
        awaiting.push(covering.index);
      }
      free.splice(free.indexOf(covering), 1);
      slots.push({ id: tracked.id, account: covering.index });
    }
    this.batch = { slots, awaiting };
    if (topUps.length > 0) {
      const funding = {
        topUps,
        accounts: awaiting,
        nonce: status.floatNonce,
        sent: [],
        sentFor: 0,
      };
      this.funding = funding;
      await this.sendFunding(funding, latest, schedule, status.floatBalance);
    }
    this.saveState();
  }

  /**
   * `latest` is the latest block: reconcile what was sent for it and the funding in flight, then
   * send the funding again if it hasn't landed, and the batch's bundles, for the next. Each
   * slot's transactions are signed if they cover the block's price, their account covers their
   * cost, and they still simulate as they'll be signed (from the account, at its nonces and the
   * block's fees, validated); the receipts, the slots' reads, their accounts' state and their
   * simulations are each one batch, and none is read when there's none to read.
   */
  async onBlock(latest: Latest): Promise<void> {
    const target = latest.number + 1;
    this.queue.prune();
    await this.reconcile(latest);
    const slots = this.batch.slots.flatMap((slot) => {
      const tracked = this.queue.pendingOf(slot.id);
      if (
        tracked === null || tracked.status !== "pending" ||
        this.batch.awaiting.includes(slot.account)
      ) {
        return [];
      }
      return [{ tracked, account: slot.account, signer: derive(this.floatAccount, slot.account) }];
    });
    if (slots.length === 0) return;
    const measured = await this.measuring.measurements();
    if (measured.unavailable !== null) return; // reconciled, but nothing sent
    const schedule = scheduleOf(measured);
    const fees = this.pricing.fees(latest);
    const plans = await makePlans(
      this.chain,
      slots.map((s) => s.tracked.submission),
      slots.map((s) => s.tracked.proof),
      schedule,
      measured.tokens,
      this.sender,
      measured.payeeHolds,
      measured.payeeNew,
      this.salts(slots.map((s) => s.tracked), target),
    );
    const covered =
      (await this.covered(measured, latest, slots, (s) => s.tracked, plans, "signing"))
        .map(({ item: { tracked, account, signer }, plan }) => ({
          tracked,
          account,
          signer,
          plan,
        }));
    if (covered.length === 0) return;
    const states = await monitor(
      this.chain,
      this.floatAccount,
      covered.map((c) => c.account),
      hexQuantity(latest.number),
    );
    // an account short of its plan's cost: fees rose past its funding, the next batch tops it up
    const funded = covered.flatMap((c, i) => {
      const state = states[i];
      return state !== undefined && state.balance >= planCost(c.plan, fees)
        ? [{ ...c, state }]
        : [];
    });
    // each as it'll be signed: from its account, at its nonces, at the block's fees
    const simulating = await this.stillSimulate(funded.map((f) => ({
      tracked: f.tracked,
      simulation: new SignedSimulation(
        f.tracked.submission,
        f.plan,
        f.signer.address,
        f.state.nonce,
        fees,
      ),
    })));
    const ready = funded.filter((_, i) => simulating[i]);
    const signed: SignedTransaction[][] = [];
    for (const { tracked, signer, plan, state } of ready) {
      if (tracked.status !== "pending") continue; // evicted while it was checked
      try {
        // its plan's transactions, in order: its own at its account's consecutive nonces,
        // another account's as it signed them
        const txs: SignedTransaction[] = [];
        const own: Hex[] = [];
        for (const step of plan.steps) {
          if (!isOwn(step)) {
            txs.push(step.transaction.signed);
            continue;
          }
          const tx = sign(
            signer,
            this.chain.chainId,
            state.nonce + own.length,
            fees,
            step.gasLimit,
            step.transaction.to,
            step.transaction.data,
            step.transaction.value,
            step.authorizations,
          );
          txs.push(tx);
          own.push(hex(tx.hash));
        }
        tracked.sent = [...tracked.sent, ...own].slice(-SENT_KEPT * own.length);
        tracked.attempts += 1;
        this.queue.save(tracked);
        signed.push(txs);
      } catch (e) {
        this.itemFailed(`signing ${tracked.id}`, e);
      }
    }
    if (signed.length > 0) await this.send(target, signed);
  }

  /**
   * Every builder its bundles for block `target` of the submissions' transactions as `signed`.
   * A submission of one transaction goes in the builder's bundles of them, where it may be left
   * out alone. One of several is a bundle of its own, with nothing a builder may leave out: it
   * lands whole or not at all.
   */
  private async send(
    target: number,
    signed: readonly (readonly SignedTransaction[])[],
  ): Promise<void> {
    const alone = signed.flatMap((txs) => txs.length === 1 ? txs : []);
    const together = signed.filter((txs) => txs.length > 1);
    await this.offer(
      target,
      this.builders.flatMap((builder) =>
        [
          ...(alone.length > 0 ? bundles(builder.mode, target, null, alone) : []),
          ...together.map((txs) => atomicParams(target, txs)),
        ].map((params) => ({ builder, params }))
      ),
    );
  }

  /**
   * `funding` signed at the float's nonce and the fees of the block after `latest`, and sent to
   * every builder for that block, a bundle of its own in either mode: only one transaction at
   * the nonce can land, so only one of those sent for it. Not sent again for a block it's been
   * sent for. One the float, holding `floatBalance`, can't cover isn't sent and is dropped: the
   * next batch funds what's needed then, the float perhaps topped up. Before it's first sent
   * it's simulated, at `latest`: one that fails is a bug of ours, not sent to fail at every
   * builder, dropped and reported (FundingFailsError). Nothing sent for an earlier block can
   * still land. As bruno/batches.py's _send_funding.
   */
  private async sendFunding(
    funding: Funding,
    latest: Latest,
    schedule: GasSchedule,
    floatBalance: bigint,
  ): Promise<void> {
    const target = latest.number + 1;
    if (funding.sentFor >= target) return;
    const tx = signFunding(
      this.floatAccount,
      this.chain.chainId,
      funding.nonce,
      this.pricing.fees(latest),
      funding.topUps,
      schedule,
    );
    if (floatBalance < maxCost(tx)) {
      console.warn(`funding: the float holds ${floatBalance} wei, the funding ${maxCost(tx)}`);
      this.funding = null;
      this.saveState();
      return;
    }
    if (funding.sent.length === 0) {
      const transaction = fundingJson(this.floatAccount.address, funding.topUps, schedule);
      if (await fails(this.chain, transaction, latest.number)) {
        const e = new FundingFailsError(funding.topUps.length);
        console.error("funding:", e.message);
        this.measuring.internalError("funding", e);
        this.funding = null;
        this.saveState();
        return;
      }
    }
    // stored before it's sent: a copy sent is always looked for
    const sent = [...funding.sent, hex(tx.hash)].slice(-SENT_KEPT);
    this.funding = { ...funding, sent, sentFor: target };
    this.saveState();
    await this.offer(
      target,
      this.builders.map((builder) => ({ builder, params: atomicParams(target, [tx]) })),
    );
  }

  /** Each bundle in `sends` to its builder, for block `target`: one refused is logged. */
  private async offer(
    target: number,
    sends: readonly { builder: Builder; params: BundleParams }[],
  ): Promise<void> {
    const results = await Promise.allSettled(
      sends.map(({ builder, params }) => sendBundle(builder, params)),
    );
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        console.warn(`block ${target}: ${sends[i]?.builder.url} refused a bundle:`, result.reason);
      }
    });
  }

  private saveState(): void {
    this.store.put("batch", JSON.stringify(this.batch));
    this.store.put("funding", serializeFunding(this.funding));
  }

  /**
   * Whether each pending submission's latest transactions landed, and the funding in flight, as
   * of `latest`: every receipt looked for in one batch, with the float's nonce, and its balance
   * if there's a funding. Receipts take no block, but the nonce is read at `latest`, and a node
   * without that block fails it: so the receipts are a node's that has the block, never one
   * behind it with none of the block's yet, and a nonce the funding moved has its receipt there
   * to be found. Each transaction is looked for again until it's SENT_KEPT sends old. A
   * submission past its deadline, unlanded, expires; a funding not landed is sent again for the
   * next block.
   */
  private async reconcile(latest: Latest): Promise<void> {
    const target = latest.number + 1;
    const pending = this.queue.pending();
    const funding = this.funding;
    const hashes = pending.flatMap((t) => [...t.sent, ...signedHashes(t)]);
    let methods = hashes.length > 0 ? ["eth_getTransactionCount"] : [];
    if (funding !== null) {
      hashes.push(...funding.sent);
      methods = ["eth_getTransactionCount", "eth_getBalance"];
    }
    const floats = methods.map(
      (method) => ({ method, params: [this.floatAccount.address, hexQuantity(latest.number)] }),
    );
    const answers = await this.chain.batch([
      ...hashes.map((hash) => ({ method: "eth_getTransactionReceipt", params: [hash] })),
      ...floats,
    ], { atomic: true });
    const receipts = new Map(hashes.map((hash, i) => [hash, answers[i]]));
    const receipt = (hash: Hex): Receipt | null => {
      const answer = receipts.get(hash);
      if (answer === undefined) throw new ChainError(`no receipt answer for ${hash}`);
      return receiptOf(resultOf(answer));
    };
    // the receipts are as of `latest` only if the nonce beside them is: read it first
    const [nonceAnswer, balanceAnswer] = answers.slice(hashes.length);
    const nonce = nonceAnswer === undefined ? 0n : quantity(resultOf(nonceAnswer));
    for (const tracked of pending) {
      if (tracked.status !== "pending") continue; // evicted while the receipts were read
      try {
        this.reconcileOne(tracked, target, receipt);
      } catch (e) {
        this.itemFailed(`reconciling ${tracked.id}`, e);
      }
    }
    if (funding !== null) {
      if (nonceAnswer === undefined || balanceAnswer === undefined) {
        throw new ChainError("no answer for the float's nonce and balance");
      }
      const balance = quantity(resultOf(balanceAnswer));
      if (this.reconcileFunding(funding, receipt, Number(nonce))) {
        const measured = await this.measuring.measurements();
        if (measured.unavailable === null) {
          await this.sendFunding(funding, latest, scheduleOf(measured), balance);
        }
      }
    }
  }

  private reconcileOne(
    tracked: Tracked,
    target: number,
    receipt: (hash: Hex) => Receipt | null,
  ): void {
    // each send is its plan's transactions, as many as its basis has: included if every one of
    // a send's landed and succeeded, its transaction then its last, which lands only after the
    // others (its account's nonces); reverted if one that landed failed. If some landed, each
    // succeeding, and not the rest, a builder broke a bundle it was to land whole or not at all:
    // it's rejected as that, nothing more of it sent, and listed with the chain's problems with
    // the ETH those that landed sent. What became of it is decided by the relay's own
    // transactions; its hashes are every transaction of it that landed, a sponsored account's
    // own among them, which follow the relay's first
    const steps = tracked.basis.length;
    for (let first = 0; first < tracked.sent.length; first += steps) {
      const found = tracked.sent.slice(first, first + steps).flatMap((sent) => {
        const landed = receipt(sent);
        return landed === null ? [] : [{ sent, landed }];
      });
      const last = found.at(-1);
      if (last !== undefined) {
        const theirs = signedHashes(tracked).filter((hash) => receipt(hash) !== null);
        const own = found.map(({ sent }) => sent);
        tracked.transactionHashes = [...own.slice(0, 1), ...theirs, ...own.slice(1)];
        tracked.blockNumber = last.landed.blockNumber;
        if (found.some(({ landed }) => landed.status !== 1)) {
          this.queue.finish(tracked, "rejected", "reverted");
        } else if (found.length === steps) {
          this.queue.finish(tracked, "included");
        } else {
          const sent = tracked.basis.slice(0, found.length).reduce((wei, b) => wei + b.value, 0n);
          this.measuring.brokenBundle(
            `${tracked.id}: ${found.length} of its ${steps} transactions landed, ${sent} wei sent`,
          );
          this.queue.finish(tracked, "rejected", "bundle-broken");
        }
        return;
      }
    }
    if (target > tracked.submission.maxBlockNumber) {
      this.queue.finish(tracked, "expired");
    }
  }

  /**
   * Whether the funding in flight is still to land, by its transactions' receipts and the
   * float's nonce. Landed, its accounts are ready. One whose nonce the float has used for
   * something else is dropped: the next batch funds what's needed then.
   */
  private reconcileFunding(
    funding: Funding,
    receipt: (hash: Hex) => Receipt | null,
    floatNonce: number,
  ): boolean {
    for (const sent of funding.sent) {
      const landed = receipt(sent);
      if (landed !== null) {
        this.funding = null;
        if (landed.status === 1) {
          const awaiting = this.batch.awaiting.filter((a) => !funding.accounts.includes(a));
          this.batch = { slots: this.batch.slots, awaiting };
        } else {
          console.error(`funding ${sent} reverted`);
        }
        this.saveState();
        return false;
      }
    }
    if (floatNonce > funding.nonce) {
      this.funding = null;
      console.error(`funding: the float's nonce ${funding.nonce} was used by another transaction`);
      this.saveState();
      return false;
    }
    return true;
  }

  /**
   * Which of `runs` still simulate, in one batch; those that don't are rejected, with their
   * revert data. One with a transaction out only sits out: it may have landed, which its
   * receipt tells, and a landed call no longer simulates. So does one whose node hadn't the
   * block, or that a block wouldn't take as signed (its nonce, fee or balance): nothing is held
   * against it, and the next block tries it again, until its deadline. One evicted while they
   * were simulated stays as it was.
   */
  private async stillSimulate(runs: readonly Run[]): Promise<boolean[]> {
    const reverts = await simulations(this.chain, runs.map((r) => r.simulation));
    return runs.map(({ tracked }, i) => {
      const revert = reverts[i];
      if (revert === null || revert === undefined) return true;
      if (revert instanceof BlockUnseenError || revert instanceof ChainError) {
        console.warn(`simulating ${tracked.id}: ${revert.message}`); // it sits out, unknown yet
        return false;
      }
      if (tracked.sent.length > 0 || tracked.status !== "pending") return false;
      tracked.revertData = hex(revert.slice(0, MAX_REVERT_BYTES));
      this.queue.finish(tracked, "rejected", "simulation-failed");
      return false;
    });
  }

  /**
   * Of `items`, each a submission tracked (`trackedOf`) and planned as `plans`, those whose amount
   * covers their charge in the block after `latest`, with their plans; each kept its plan's gas
   * limit and size. One whose plan failed simulation is rejected (plannedOrFailed); one that
   * can't be planned or priced sits out, logged as `doing`, and the rest go on; one a bug of ours
   * met sits out too, reported.
   */
  private async covered<T>(
    measured: Measurements,
    latest: Latest,
    items: readonly T[],
    trackedOf: (item: T) => Tracked,
    plans: readonly Planned[],
    doing: string,
  ): Promise<{ item: T; plan: Plan }[]> {
    const covered: { item: T; plan: Plan }[] = [];
    for (const [index, item] of items.entries()) {
      const one = trackedOf(item);
      if (one.status !== "pending") continue; // evicted while the plans or a charge were read
      try {
        const plan = this.plannedOrFailed(one, plans[index]);
        if (plan === null) continue;
        one.basis = planBasis(plan);
        const required = await this.pricing.charge(measured, latest, one.submission.token, plan);
        if (paying(one, latest.nextBaseFee) >= required) covered.push({ item, plan });
      } catch (e) {
        this.itemFailed(`${doing} ${one.id}`, e);
      }
    }
    return covered;
  }

  /** Each one's runner's salt for the block `target` (deployer's runnerSalt): its own in every
   * block it's tried for. */
  private salts(tracked: readonly Tracked[], target: number): Uint8Array[] {
    const key = saltKey(this.floatAccount);
    return tracked.map((t) => runnerSalt(key, bytes(t.id), target));
  }

  /** The float's account 0: what a submission's transaction is planned and simulated as sent
   * from. */
  get sender(): Address {
    return derive(this.floatAccount, 0).address;
  }

  /**
   * `tracked`'s plan; or, its estimate having reverted, null, it rejected with that revert data
   * as a simulation that fails is (unless its transactions are out, when it only sits out: it
   * may have landed). Why else there's no plan, thrown.
   */
  private plannedOrFailed(
    tracked: Tracked,
    result: Planned | undefined,
  ): Plan | null {
    if (result?.status === "rejected" && result.reason instanceof SimulationFailedError) {
      if (tracked.sent.length === 0) {
        tracked.revertData = hex(result.reason.revertData.slice(0, MAX_REVERT_BYTES));
        this.queue.finish(tracked, "rejected", "simulation-failed");
      }
      return null;
    }
    return planOf(result);
  }
}

/** Each measured token but ETH, and its decimals and symbol: what the payee's holdings are read
 * of. */
/** The hashes of `tracked`'s transactions another account signed (a sponsorship's own), once
 * it's been sent: looked for with the relay's, only to say which landed. */
function signedHashes(tracked: Tracked): Hex[] {
  const taken = tracked.submission;
  if (!isSponsorship(taken) || tracked.sent.length === 0) return [];
  return taken.transactions.map((t) => hex(t.signed.hash));
}

export function payeeTokens(
  measured: Measurements,
): Map<Address, Denomination> {
  return new Map(
    [...measured.tokens.keys()].filter((t) => t !== NATIVE_ASSET).map((t) => [
      t,
      {
        decimals: lookup(measured.decimals, t, "a token's decimals"),
        symbol: lookup(measured.symbols, t, "a token's symbol"),
      },
    ]),
  );
}

/** Whether `e` is what one submission's work may fail with, without failing the others' in its
 * batch or block: a node's failure, the client's mistake, a price or transaction refused
 * (bruno/batches.py's _ITEM_ERRORS). */
function itemError(e: unknown): e is Error {
  return e instanceof UnsupportedError ||
    e instanceof UnavailableError || e instanceof InvalidSubmissionError ||
    e instanceof SimulationFailedError || e instanceof ChainError || e instanceof JsonRpcError ||
    e instanceof PriceError || e instanceof TransactionError;
}

function serializeFunding(f: Funding | null): string {
  if (f === null) return "null";
  return JSON.stringify({
    ...f,
    topUps: f.topUps.map((t) => ({ ...t, amount: t.amount.toString() })),
  });
}

/** The funding stored, or null; one stored by 0.5 (`raw`, sent to the mempool) is let go: it
 * lands or doesn't by itself, and the next batch funds what's still needed. */
function parseFunding(text: string): Funding | null {
  const raw = JSON.parse(text);
  if (raw === null || raw.topUps === undefined) return null;
  return {
    ...raw,
    topUps: raw.topUps.map((t: { account: Address; amount: string; newAccount: boolean }) => ({
      ...t,
      amount: BigInt(t.amount),
    })),
  };
}
