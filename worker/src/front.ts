/**
 * What a visitor to the relay's root finds: the chains it serves and where each is, the
 * documents describing the interface, and a page saying the same for a browser, with a QR code
 * of each payee's address for donations; and the page of a payout address's x402 facilitator
 * (bruno/server/front.py's, whose pages, style and links make vectors writes to front.json).
 * The accounts and the treasury aren't in the root's page: its script reads them from the
 * root's JSON when their section is opened.
 *
 * A chain's path is its network's name where it has one ("sepolia"), else its chain id; either
 * routes to the chain.
 */

import { type Address, hexQuantity } from "./evm.ts";
import { NETWORK_EXPLORERS, NETWORK_NAMES } from "./forks.ts";
import { qr, svg } from "./qr.ts";
import frontDocument from "./front.json" with { type: "json" };
import openapiDocument from "./openapi.json" with { type: "json" };
import openrpcDocument from "./openrpc.json" with { type: "json" };
import { openapiOperation } from "./x402.ts";
import type { AccountsStatus, Holding } from "./maintenance.ts";
import type { Snapshot } from "./treasury.ts";

export const CHAIN_ID = /^[1-9]\d{0,14}$/;
const IDS = new Map(Object.entries(NETWORK_NAMES).map(([id, name]) => [name, Number(id)]));
const INFO = openrpcDocument.info;
/** The root's page and a facilitator's (facilitator.ts's page), their $names filled as each
 * is made, and the style both have. */
export const PAGE = frontDocument.template;
export const FACILITATOR = frontDocument.facilitator;
export const STYLE = frontDocument.style;
export const TITLE = INFO.title;
export const VERSION = INFO.version;
export const DOCUMENTATION = frontDocument.documentation;
/** Under the documentation site: its index for an LLM (llmstxt.org), Bruno's logo and Mai
 * Làm's icon, and the pages on accepting x402 payments and on being one's own facilitator. */
const LLMS = "llms.txt";
export const LOGO = "assets/bruno.svg";
export const ICON = "assets/mailam.png";
export const GUIDE = "using/facilitator/";
export const OWN = "using/x402-facilitator/";

/** What an account holds of a token (ETH as ERC-7528's address), and its decimals. */
export interface HoldingEntry {
  readonly token: Address;
  readonly amount: string;
  readonly decimals: number;
  readonly symbol: string;
}

/** The treasury's last run, its own figures and what it did: quantities as hex. Balances are the
 * accounts', as last read. */
export interface TreasuryEntry {
  readonly at: string;
  readonly block: string;
  readonly target: string;
  readonly reserve: string;
  readonly covers: string;
  readonly outcome: string;
  readonly spendADay?: string;
}

export interface ChainEntry {
  readonly chainId: number;
  readonly jsonRpc: string;
  readonly rest: string;
  readonly payee: Address;
  /** The payee's forwarder, which a sponsorship pays. */
  readonly forwarder: Address;
  readonly name?: string;
  readonly floatAccount?: Address;
  readonly concurrencyAccounts?: readonly Address[];
  readonly explorer?: string;
  readonly accountsStatus?: AccountsEntry;
  readonly treasury?: TreasuryEntry;
  readonly x402?: string;
  readonly x402Tokens?: readonly Address[];
  readonly problems?: readonly string[];
}

/** The float, each concurrency account, the payee and its forwarder, as last read, at `block`:
 * each's balance and nonce (the forwarder's balance only), and what the payee and the forwarder
 * hold of each token; quantities as hex. */
export interface AccountsEntry {
  readonly block: string;
  readonly floatBalance: string;
  readonly floatNonce: string;
  readonly balances: readonly string[];
  readonly nonces: readonly string[];
  readonly payeeBalance: string;
  readonly payeeNonce: string;
  readonly payeeTokens: readonly HoldingEntry[];
  readonly forwarderBalance: string;
  readonly forwarderTokens: readonly HoldingEntry[];
}

/** The accounts' status as the root shows it. */
export function accountsEntry(s: AccountsStatus): AccountsEntry {
  const held = (h: Holding): HoldingEntry => ({
    token: h.token,
    amount: hexQuantity(h.amount),
    decimals: h.decimals,
    symbol: h.symbol,
  });
  return {
    block: hexQuantity(s.block),
    floatBalance: hexQuantity(s.floatBalance),
    floatNonce: hexQuantity(s.floatNonce),
    balances: s.accounts.map((a) => hexQuantity(a.balance)),
    nonces: s.accounts.map((a) => hexQuantity(a.nonce)),
    payeeBalance: hexQuantity(s.payeeBalance),
    payeeNonce: hexQuantity(s.payeeNonce),
    payeeTokens: s.payeeTokens.map(held),
    forwarderBalance: hexQuantity(s.forwarderBalance),
    forwarderTokens: s.forwarderTokens.map(held),
  };
}

/** What the root shows of a chain: its payee and the payee's forwarder, its float and
 * concurrency accounts (none without the float's key) and their balances as last read, and its
 * treasury's last snapshot, if it has one. */
export interface ChainShown {
  readonly payee: Address;
  readonly forwarder: Address;
  readonly floatAccount: Address | null;
  readonly accounts: readonly Address[];
  readonly status: AccountsEntry | null;
  readonly snapshot: TreasuryEntry | null;
  readonly x402Tokens: readonly Address[];
  /** Its min_fee amount as written, if it takes x402 payments: OpenAPI's least price. */
  readonly x402MinFee: string | null;
  /** What's wrong with it as last measured: none if all's well. */
  readonly problems: readonly string[];
}

export interface IndexResult {
  readonly title: string;
  readonly description: string;
  readonly version: string;
  readonly documentation: string;
  readonly repository: string;
  /** This version's source, its tag in the repository: what the AGPL has the service offer. */
  readonly source: string;
  readonly openrpc: string;
  readonly openapi: string;
  readonly chains: readonly ChainEntry[];
}

/** The chain's path segment: its network's name, else its id. */
export function chainPath(chainId: number): string {
  return NETWORK_NAMES[chainId] ?? String(chainId);
}

/** The chain a path segment names, by id or network name: null if it names none. */
export function chainIdOf(segment: string): number | null {
  if (CHAIN_ID.test(segment)) {
    return Number(segment);
  }
  return IDS.get(segment) ?? null;
}

/** The chain's JSON-RPC endpoint, as an OpenRPC server. */
export function server(origin: string, chainId: number): { name: string; url: string } {
  return { name: chainPath(chainId), url: `${origin}/${chainPath(chainId)}` };
}

/** The OpenAPI document, served from `origin`; x402's operation in it if a chain takes x402
 * payments (`x402`), `minFee` the least minimum price, or null without one. */
export function openapi(origin: string, x402: boolean, minFee: string | null): unknown {
  if (!x402) return { ...openapiDocument, servers: [{ url: origin }] };
  const { operation, schemas } = openapiOperation(minFee);
  const components = (openapiDocument as { components?: { schemas?: object } }).components ?? {};
  return {
    ...openapiDocument,
    paths: { ...openapiDocument.paths, "/{chain}/v1/x402": operation },
    components: {
      ...components,
      schemas: { ...(schemas as object), ...(components.schemas ?? {}) },
    },
    servers: [{ url: origin }],
  };
}

/** A treasury's snapshot as the root shows it. */
export function treasuryEntry(s: Snapshot): TreasuryEntry {
  return {
    at: hexQuantity(s.at),
    block: hexQuantity(s.block),
    target: hexQuantity(s.target),
    reserve: hexQuantity(s.reserve),
    covers: hexQuantity(s.covers),
    outcome: s.outcome,
    ...(s.spendADay === null ? {} : { spendADay: hexQuantity(s.spendADay) }),
  };
}

/** The root's JSON: what the relay is, its documents, and each chain served, with its
 * payee, float and accounts, and its treasury's last snapshot, if it has one. */
export function index(origin: string, shown: ReadonlyMap<number, ChainShown>): IndexResult {
  const chains = [...shown.keys()].sort((a, b) => a - b).map((chainId): ChainEntry => {
    const name = NETWORK_NAMES[chainId];
    const explorer = NETWORK_EXPLORERS[chainId];
    const chain = shown.get(chainId) as ChainShown;
    return {
      chainId,
      jsonRpc: `${origin}/${chainPath(chainId)}`,
      rest: `${origin}/${chainPath(chainId)}/v1`,
      payee: chain.payee,
      forwarder: chain.forwarder,
      ...(name === undefined ? {} : { name }),
      ...(chain.floatAccount === null ? {} : { floatAccount: chain.floatAccount }),
      ...(chain.accounts.length === 0 ? {} : { concurrencyAccounts: chain.accounts }),
      ...(explorer === undefined ? {} : { explorer }),
      ...(chain.status === null ? {} : { accountsStatus: chain.status }),
      ...(chain.snapshot === null ? {} : { treasury: chain.snapshot }),
      ...(chain.x402Tokens.length === 0
        ? {}
        : { x402: `${origin}/${chainPath(chainId)}/v1/x402`, x402Tokens: chain.x402Tokens }),
      ...(chain.problems.length === 0 ? {} : { problems: chain.problems }),
    };
  });
  return {
    title: INFO.title,
    description: INFO.description,
    version: INFO.version,
    documentation: frontDocument.documentation,
    repository: frontDocument.repository,
    source: frontDocument.source,
    openrpc: `${origin}/openrpc.json`,
    openapi: `${origin}/openapi.json`,
    chains,
  };
}

/** The root's page, for a browser: `root` as HTML, but for its accounts and treasuries, which
 * the page's script reads from the root's JSON when asked. */
export function page(origin: string, root: IndexResult): string {
  const example = root.chains[0]?.jsonRpc ?? `${origin}/{chain}`;
  const figures = [...new Set(root.chains.map((c) => c.payee))].map(donation).join("\n");
  return substituted(PAGE, {
    title: escape(root.title),
    description: escape(root.description),
    version: escape(root.version),
    style: STYLE,
    logo: escape(root.documentation + LOGO),
    icon: escape(root.documentation + ICON),
    origin: escape(origin),
    chains: root.chains.map(chainShown).join("\n"),
    figures,
    example: escape(example),
    guide: escape(root.documentation + GUIDE),
    documentation: escape(root.documentation),
    llms: escape(root.documentation + LLMS),
    openrpc: escape(root.openrpc),
    openapi: escape(root.openapi),
    repository: escape(root.repository),
    source: escape(root.source),
  });
}

/** A payee on the root's page, to donate to: a QR code of its address and the address, each a
 * link a wallet opens (ERC-681's `ethereum:` URI, naming no chain: whichever the wallet is on),
 * and a button that copies the address. */
function donation(payee: Address): string {
  const address = escape(payee);
  return `<figure><a href="ethereum:${address}">${svg(qr(payee))}</a>` +
    `<figcaption><a href="ethereum:${address}"><code>${address}</code></a> ` +
    `<button type="button" data-copy="${address}">Copy</button></figcaption></figure>`;
}

/** A chain on the root's page: its name and id, then a row each for its endpoints (x402's only
 * if it has one) and for what's wrong with it, if anything. A URL is never wrapped: a narrow
 * window scrolls it. */
function chainShown(chain: ChainEntry): string {
  const named = chain.name === undefined
    ? `chain ${chain.chainId}`
    : `${escape(chain.name)} <small>chain ${chain.chainId}</small>`;
  const endpoints: [string, string][] = [["JSON-RPC (POST)", chain.jsonRpc], ["REST", chain.rest]];
  if (chain.x402 !== undefined) endpoints.push(["x402 (POST)", chain.x402]);
  const rows = endpoints.map(([name, url]) =>
    `<tr><th>${name}</th><td><code>${escape(url)}</code></td></tr>`
  );
  const status = chain.problems === undefined ? "ok" : escape(chain.problems.join("; "));
  rows.push(`<tr><th>Status</th><td>${status}</td></tr>`);
  return `<h3>${named}</h3>\n<div class="wide"><table class="urls">\n${rows.join("\n")}\n` +
    "</table></div>";
}

/** `template` with each $name replaced by its value, as Python's string.Template does. */
export function substituted(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\$(\w+)/g, (_, name: string) => values[name] ?? "");
}

/** As Python's html.escape: &, <, >, " and '. */
export function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}
