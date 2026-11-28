/**
 * The root's page reads its accounts and treasuries from the root's JSON when their section is
 * opened, and its own script turns them into tables. The script is run here as the page has it,
 * on the JSON the Worker's root answers.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { checksum } from "../src/evm.ts";
import { accountsEntry, type ChainShown, index, PAGE, page, treasuryEntry } from "../src/front.ts";

const SEPOLIA = 11_155_111;
const PAYEE = checksum("0xfBC0cF0d2C09C57222C871B1cbF9b153bfFA0049");
const FORWARDER = checksum("0x00000000000000000000000000000000000000f0");
const FLOAT = checksum("0x00000000000000000000000000000000000000a1");
const FIRST = checksum("0x00000000000000000000000000000000000000b2");
const USDC = checksum("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238");
const EXPLORER = "https://sepolia.etherscan.io/address";

/** The page's `statusHtml`, from its script as the page carries it, the document it reaches for
 * standing in: nothing here opens the section. */
async function statusHtml(): Promise<(root: unknown) => string> {
  const script = /<script>([\s\S]*)<\/script>/.exec(PAGE)?.[1];
  if (script === undefined) throw new Error("the page has no script");
  Object.assign(globalThis, {
    document: {
      getElementById: () => ({ addEventListener: () => undefined }),
      querySelectorAll: () => [],
    },
  });
  const module = await import(
    `data:text/javascript,${encodeURIComponent(`${script}\nexport { statusHtml };`)}`
  ) as { statusHtml: (root: unknown) => string };
  return module.statusHtml;
}

const SHOWN: ChainShown = {
  payee: PAYEE,
  forwarder: FORWARDER,
  floatAccount: FLOAT,
  accounts: [FIRST],
  status: accountsEntry({
    block: 100,
    floatBalance: 1_500_000_000_000_000_000n,
    floatNonce: 7,
    accounts: [{ index: 0, address: FIRST, balance: 250_000_000_000_000_000n, nonce: 3 }],
    payeeBalance: 0n,
    payeeNonce: 12,
    payeeTokens: [{ token: USDC, amount: 2_500_000n, decimals: 6, symbol: "USDC" }],
    forwarderBalance: 4n,
    forwarderTokens: [{ token: USDC, amount: 1n, decimals: 6, symbol: "<USDC>" }],
  }),
  snapshot: treasuryEntry({
    at: 1_700_000_000,
    block: 99,
    floatBalance: 0n,
    accounts: [0n],
    spendADay: null,
    target: 2_000_000_000_000_000_000n,
    reserve: 500_000_000_000_000_000n,
    covers: 3n,
    outcome: "sent: forwarding <1 ETH>",
    forwarded: 0n,
    forwardTx: null,
    approving: false,
  }),
  x402Tokens: [USDC],
  x402MinFee: null,
  problems: [],
};

Deno.test("the page's script makes the accounts' and the treasury's tables of the root's JSON", async () => {
  const root = index("https://relay.example", new Map([[SEPOLIA, SHOWN]]));
  const html = (await statusHtml())(JSON.parse(JSON.stringify(root)));
  const cell = (text: string) => `<td class="n"><code>${text}</code></td>`;
  const address = (a: string) =>
    `<a href="${EXPLORER}/${a}"><code>${a.slice(0, 6)}…${a.slice(-4)}</code></a>`;

  // each account's row: its ETH to six places, its nonce and the block it was read at
  assertStringIncludes(
    html,
    `<tr><td>sepolia</td><td>float</td><td>${address(FLOAT)}</td>${cell("1.500000")}` +
      `<td>ETH</td>${cell("7")}${cell("100")}</tr>`,
  );
  assertStringIncludes(
    html,
    `<tr><td>sepolia</td><td>0</td><td>${address(FIRST)}</td>${cell("0.250000")}` +
      `<td>ETH</td>${cell("3")}${cell("100")}</tr>`,
  );
  // the payee's row, then what it holds of each token, the token linked
  assertStringIncludes(
    html,
    `<td>payee</td><td>${address(PAYEE)}</td>${cell("0.000000")}<td>ETH</td>${cell("12")}` +
      `${cell("100")}</tr><tr><td></td><td></td><td></td>${cell("2.500000")}` +
      `<td><a href="${EXPLORER}/${USDC}">USDC</a></td>`,
  );
  // the forwarder has no nonce shown, and a token's own symbol is escaped
  assertStringIncludes(
    html,
    `<td>forwarder</td><td>${address(FORWARDER)}</td>${cell("0.000000")}<td>ETH</td>` +
      `<td class="n"></td>${cell("100")}</tr>`,
  );
  assertStringIncludes(
    html,
    `${cell("0.000001")}<td><a href="${EXPLORER}/${USDC}">&lt;USDC&gt;</a>`,
  );
  // the treasury's last run, what it did escaped
  assertStringIncludes(
    html,
    `<tr><td>sepolia</td>${cell("3")}${cell("2.000000")}${cell("0.500000")}${cell("99")}</tr>` +
      `<tr><td>last run</td><td colspan="4">sent: forwarding &lt;1 ETH&gt;</td></tr>`,
  );
});

Deno.test("a relay naming no accounts has none to show, and its page carries none", async () => {
  const bare: ChainShown = {
    ...SHOWN,
    floatAccount: null,
    accounts: [],
    status: null,
    snapshot: null,
  };
  const root = index("https://relay.example", new Map([[SEPOLIA, bare]]));
  const html = (await statusHtml())(JSON.parse(JSON.stringify(root)));
  assertEquals(html, '<p class="quiet">This relay shows no accounts.</p>');

  // the page itself has the section, closed, and nothing of the accounts
  const shown = index("https://relay.example", new Map([[SEPOLIA, SHOWN]]));
  const browsed = page("https://relay.example", shown);
  assertStringIncludes(browsed, '<details id="status">');
  assertEquals(browsed.includes(FLOAT.slice(0, 6) + "…"), false);
  assertEquals(browsed.includes(FLOAT), false);
});
