"""What a visitor to the relay's root finds: the chains it serves and where each is, the
documents describing the interface, and a page saying the same for a browser, with a QR code
of each payee's address for donations; and the page of a payout address's x402 facilitator.
The accounts and the treasury aren't in the root's page: its script reads them from the root's
JSON when their section is opened.

A chain's path is its network's name where it has one ("sepolia"), else its chain id; either
routes to the chain."""

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from html import escape
from importlib.resources import files
from string import Template

import segno
from eth_typing import ChecksumAddress

from ..common import whole
from ..forks import NETWORK_EXPLORERS, NETWORK_NAMES
from ..maintenance import AccountsStatus
from ..treasury import Snapshot
from .operations import DESCRIPTION, DOCUMENTATION, REPOSITORY, SOURCE, TITLE, VERSION
from .wire import Address, Quantity, Wire

# a chain in a path: its id as canonical decimal (a safe integer), or a network's name
CHAIN_PATTERN = whole("[1-9][0-9]{0,14}|[a-z][a-z0-9-]*")
CHAIN_ID = re.compile("[1-9][0-9]{0,14}")
_IDS = {name: chain_id for chain_id, name in NETWORK_NAMES.items()}
# the root's page and a facilitator's (facilitator.py's page), their $names filled as each is
# made, and the style both have; the Worker's are these (make vectors)
PAGE = Template(files("bruno.server").joinpath("front.html").read_text())
FACILITATOR = Template(files("bruno.server").joinpath("facilitator.html").read_text())
STYLE = files("bruno.server").joinpath("front.css").read_text()
# under the documentation site: its index for an LLM (llmstxt.org), Bruno's logo and Mai Làm's
# icon, and the pages on accepting x402 payments and on being one's own facilitator
LLMS = "llms.txt"
LOGO = "assets/bruno.svg"
ICON = "assets/mailam.png"
GUIDE = "using/facilitator/"
OWN = "using/x402-facilitator/"


class HoldingEntry(Wire, frozen=True):
    """What an account holds of a token (ETH as ERC-7528's address), and its decimals and
    symbol."""

    token: Address
    amount: Quantity
    decimals: int
    symbol: str


class TreasuryEntry(Wire, frozen=True):
    """The treasury's last run, at `block` (`at`, Unix seconds): the float's target and the
    payee's reserve, how many transactions of the largest gas the float and accounts covered,
    the spend a day measured (none on the first run), and what the run did. Balances are the
    accounts' (AccountsEntry), as last read."""

    at: Quantity
    block: Quantity
    target: Quantity
    reserve: Quantity
    covers: Quantity
    outcome: str
    spend_a_day: Quantity | None = None

    @classmethod
    def of(cls, snapshot: Snapshot) -> TreasuryEntry:
        return cls(
            at=hex(snapshot.at),
            block=hex(snapshot.block),
            target=hex(snapshot.target),
            reserve=hex(snapshot.reserve),
            covers=hex(snapshot.covers),
            outcome=snapshot.outcome,
            spend_a_day=None if snapshot.spend_a_day is None else hex(snapshot.spend_a_day),
        )


class AccountsEntry(Wire, frozen=True):
    """The float, each concurrency account, the payee and its forwarder, as last read, at
    `block`: each's balance and nonce (the forwarder's balance only), and what the payee and
    the forwarder hold of each token."""

    block: Quantity
    float_balance: Quantity
    float_nonce: Quantity
    balances: tuple[Quantity, ...]
    nonces: tuple[Quantity, ...]
    payee_balance: Quantity
    payee_nonce: Quantity
    payee_tokens: tuple[HoldingEntry, ...]
    forwarder_balance: Quantity
    forwarder_tokens: tuple[HoldingEntry, ...]

    @classmethod
    def of(cls, status: AccountsStatus) -> AccountsEntry:
        return cls(
            block=hex(status.block),
            float_balance=hex(status.float_balance),
            float_nonce=hex(status.float_nonce),
            balances=tuple(hex(a.balance) for a in status.accounts),
            nonces=tuple(hex(a.nonce) for a in status.accounts),
            payee_balance=hex(status.payee_balance),
            payee_nonce=hex(status.payee_nonce),
            payee_tokens=tuple(
                HoldingEntry(h.token, hex(h.amount), h.decimals, h.symbol)
                for h in status.payee_tokens
            ),
            forwarder_balance=hex(status.forwarder_balance),
            forwarder_tokens=tuple(
                HoldingEntry(h.token, hex(h.amount), h.decimals, h.symbol)
                for h in status.forwarder_tokens
            ),
        )


class ChainEntry(Wire, frozen=True):
    """A chain served: its id, its network's name if it has one, its interface's URLs, the
    payee, to which donations go too, the payee's forwarder, which a sponsorship pays, the
    float and its concurrency accounts and their balances and nonces as last read, its block explorer if it has one, its treasury's last
    run, if it has one, its x402 endpoint and the tokens it takes there, if any, and what's
    wrong with it as last measured: none if all's well."""

    chain_id: int
    json_rpc: str
    rest: str
    payee: Address
    forwarder: Address
    name: str | None = None
    float_account: Address | None = None
    concurrency_accounts: tuple[Address, ...] = ()
    explorer: str | None = None
    accounts_status: AccountsEntry | None = None
    treasury: TreasuryEntry | None = None
    x402: str | None = None
    x402_tokens: tuple[Address, ...] = ()
    problems: tuple[str, ...] = ()


class IndexResult(Wire, frozen=True):
    """The relay's root: what it is, where its documents and its source (this version's, and the
    repository) are, and the chains it serves."""

    title: str
    description: str
    version: str
    documentation: str
    repository: str
    source: str
    openrpc: str
    openapi: str
    chains: tuple[ChainEntry, ...]


@dataclass(frozen=True, slots=True)
class ChainShown:
    """What the root shows of a chain: its payee and the payee's forwarder, its float and
    concurrency accounts (none without the float's key) and their balances as last read, its treasury's
    last snapshot, if it has one, the tokens it takes over x402, and what's wrong with it as
    last measured."""

    payee: ChecksumAddress
    forwarder: ChecksumAddress
    float_account: ChecksumAddress | None = None
    accounts: tuple[ChecksumAddress, ...] = ()
    status: AccountsStatus | None = None
    snapshot: Snapshot | None = None
    x402_tokens: tuple[ChecksumAddress, ...] = ()
    problems: tuple[str, ...] = ()


def chain_path(chain_id: int) -> str:
    """The chain's path segment: its network's name, else its id."""
    return NETWORK_NAMES.get(chain_id, str(chain_id))


def chain_id_of(segment: str) -> int | None:
    """The chain a path segment names, by id or network name: None if it names none."""
    if CHAIN_ID.fullmatch(segment):
        return int(segment)
    return _IDS.get(segment)


def server(origin: str, chain_id: int) -> dict[str, str]:
    """The chain's JSON-RPC endpoint, as an OpenRPC server."""
    return {"name": chain_path(chain_id), "url": f"{origin}/{chain_path(chain_id)}"}


def index(origin: str, chains: Mapping[int, ChainShown]) -> IndexResult:
    """The root's JSON: what the relay is, its documents, and each chain served, with its
    payee, float and accounts, and its treasury's last snapshot, if it has one."""
    entries = tuple(
        ChainEntry(
            chain_id=chain_id,
            json_rpc=f"{origin}/{chain_path(chain_id)}",
            rest=f"{origin}/{chain_path(chain_id)}/v1",
            payee=shown.payee,
            forwarder=shown.forwarder,
            name=NETWORK_NAMES.get(chain_id),
            float_account=shown.float_account,
            concurrency_accounts=shown.accounts,
            explorer=NETWORK_EXPLORERS.get(chain_id),
            accounts_status=None if shown.status is None else AccountsEntry.of(shown.status),
            treasury=None if shown.snapshot is None else TreasuryEntry.of(shown.snapshot),
            x402=f"{origin}/{chain_path(chain_id)}/v1/x402" if shown.x402_tokens else None,
            x402_tokens=shown.x402_tokens,
            problems=shown.problems,
        )
        for chain_id, shown in sorted(chains.items())
    )
    return IndexResult(
        title=TITLE,
        description=DESCRIPTION,
        version=VERSION,
        documentation=DOCUMENTATION,
        repository=REPOSITORY,
        source=SOURCE,
        openrpc=f"{origin}/openrpc.json",
        openapi=f"{origin}/openapi.json",
        chains=entries,
    )


def page(origin: str, root: IndexResult) -> str:
    """The root's page, for a browser: `root` as HTML, but for its accounts and treasuries,
    which the page's script reads from the root's JSON when asked."""
    example = root.chains[0].json_rpc if root.chains else f"{origin}/{{chain}}"
    figures = "\n".join(donation(payee) for payee in dict.fromkeys(c.payee for c in root.chains))
    return PAGE.substitute(
        title=escape(root.title),
        description=escape(root.description),
        version=escape(root.version),
        style=STYLE,
        logo=escape(root.documentation + LOGO),
        icon=escape(root.documentation + ICON),
        origin=escape(origin),
        chains="\n".join(chain_shown(c) for c in root.chains),
        figures=figures,
        example=escape(example),
        guide=escape(root.documentation + GUIDE),
        documentation=escape(root.documentation),
        llms=escape(root.documentation + LLMS),
        openrpc=escape(root.openrpc),
        openapi=escape(root.openapi),
        repository=escape(root.repository),
        source=escape(root.source),
    )


def donation(payee: str) -> str:
    """A payee on the root's page, to donate to: a QR code of its address and the address,
    each a link a wallet opens (ERC-681's `ethereum:` URI, naming no chain: whichever the
    wallet is on), and a button that copies the address."""
    address = escape(payee)
    return (
        f'<figure><a href="ethereum:{address}">{svg(qr(payee))}</a>'
        f'<figcaption><a href="ethereum:{address}"><code>{address}</code></a> '
        f'<button type="button" data-copy="{address}">Copy</button></figcaption></figure>'
    )


def chain_shown(chain: ChainEntry) -> str:
    """A chain on the root's page: its name and id, then a row each for its endpoints (x402's
    only if it has one) and for what's wrong with it, if anything. A URL is never wrapped: a
    narrow window scrolls it."""
    named = f"{escape(chain.name)} <small>chain {chain.chain_id}</small>" if chain.name else ""
    endpoints = [("JSON-RPC (POST)", chain.json_rpc), ("REST", chain.rest)]
    if chain.x402 is not None:
        endpoints.append(("x402 (POST)", chain.x402))
    rows = [
        f"<tr><th>{name}</th><td><code>{escape(url)}</code></td></tr>" for name, url in endpoints
    ]
    status = escape("; ".join(chain.problems)) if chain.problems else "ok"
    rows.append(f"<tr><th>Status</th><td>{status}</td></tr>")
    return (
        f"<h3>{named or f'chain {chain.chain_id}'}</h3>\n"
        '<div class="wide"><table class="urls">\n' + "\n".join(rows) + "\n</table></div>"
    )


def qr(text: str) -> tuple[bytes, ...]:
    """`text` as a QR code's modules, row by row, 1 dark: byte mode, error correction level
    M, the smallest version that holds it. The Worker's encoder reproduces it (make vectors)."""
    code = segno.make_qr(text, error="m", mode="byte", boost_error=False)
    return tuple(bytes(row) for row in code.matrix)


def svg(rows: Sequence[bytes]) -> str:
    """A QR code as SVG: its dark modules one path, each row's runs a rectangle, inside the
    four-module light border a reader needs."""
    size = len(rows) + 8
    runs: list[str] = []
    for y, row in enumerate(rows):
        x = 0
        while x < len(row):
            start = x
            while x < len(row) and row[x]:
                x += 1
            if x > start:
                runs.append(f"M{start + 4} {y + 4}h{x - start}v1h-{x - start}z")
            x += 1
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" '
        f'width="{size * 5}" height="{size * 5}" shape-rendering="crispEdges">'
        f'<rect width="{size}" height="{size}" fill="#fff"/>'
        f'<path fill="#000" d="{"".join(runs)}"/></svg>'
    )
