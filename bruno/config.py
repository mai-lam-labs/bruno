"""The relay's configuration: a JSON file, one entry a chain, keyed by chain id.

Secrets are never in it: the float's key is a path (or given on the command line, so one
configuration serves several floats), as is a bundler's identity key. Nodes with API keys in
their URLs go in a local configuration merged over the default (`merged`), never committed:

    python -m bruno.config DEFAULT [LOCAL] > MERGED
"""

import re
import sys
from dataclasses import dataclass
from enum import StrEnum
from fractions import Fraction
from pathlib import Path
from typing import Annotated

import msgspec
from eth_typing import ChecksumAddress
from eth_utils.address import to_checksum_address

from .bundle import Mode
from .chain import block_delay_of
from .common import BrunoError, Invalid, Json, whole
from .evm import NATIVE_ASSET
from .jsonrpc import Node
from .units import Millis, Seconds

# an address, as the configuration writes it in any case; checksummed once decoded (_checksum)
type Address = Annotated[ChecksumAddress, msgspec.Meta(pattern=whole("0x[0-9a-fA-F]{40}"))]
# a decimal, as the configuration writes it: a string, exactly ("1.1" is 11/10), never a JSON
# number, an exponent or Infinity; as the Worker reads it too
type DecimalText = Annotated[str, msgspec.Meta(pattern=whole(r"-?\d+(\.\d+)?"))]


def _at_least_one(multiplier: DecimalText) -> None:
    """A multiplier on cost, "1.1" being 10% over it: never under it."""
    if not Fraction(multiplier) >= 1:
        raise ValueError(f"a multiplier is at least 1, not {multiplier}")


def _checksum(config: object, *fields: str) -> None:
    """`config`'s address `fields` checksummed, as it's decoded: compared and shown so
    everywhere."""
    for field in fields:
        if (value := getattr(config, field)) is not None:
            object.__setattr__(config, field, to_checksum_address(value))


class Misconfiguration(StrEnum):
    """What's wrong with a chain's configuration: a value in it (`invalid-config`), no payee,
    a key not given or bound, or one that isn't a key; or no configuration for the chain at
    all."""

    INVALID = "invalid-config"
    NO_PAYEE = "no-payee"
    UNBOUND_KEY = "unbound-key"
    INVALID_KEY = "invalid-key"
    NOT_CONFIGURED = "not-configured"


class ConfigError(BrunoError):
    """The configuration is the operator's mistake: what's wrong (`reason`), and the `field`
    at fault: a path within the chain's configuration (the object, where two of its fields
    disagree), or the setting a key comes from."""

    def __init__(self, reason: Misconfiguration, field: str, why: str) -> None:
        super().__init__(f"{field}: {why}")
        self.reason = reason
        self.field = field

    @classmethod
    def of(cls, e: msgspec.ValidationError, whole: str) -> ConfigError:
        """msgspec's ValidationError `e`, a value in the configuration; `whole` if it's all of
        it."""
        at = Invalid.of(e, whole)
        return cls(Misconfiguration.INVALID, at.field, at.why)


class PoolKind(StrEnum):
    UNISWAP_V2 = "uniswap-v2"
    UNISWAP_V3 = "uniswap-v3"


@dataclass(frozen=True, slots=True)
class Hop:
    """A pool on a token's way to ETH. Which of its tokens is which, it says itself."""

    kind: PoolKind
    pool: Address

    def __post_init__(self) -> None:
        _checksum(self, "pool")


@dataclass(frozen=True, slots=True)
class Eip712Domain:
    """A token's EIP-712 domain as its EIP-3009 authorizations are signed for: its name() and
    version(); its chain id and address complete it."""

    name: str
    version: str


@dataclass(frozen=True, slots=True)
class Denomination:
    """A token's decimals and symbol: how its amounts are written, and what it's called."""

    decimals: int
    symbol: str


# ETH's, which a configuration doesn't state
ETH = Denomination(18, "ETH")
# a symbol: no space, and none of what separates the parts of a facilitator URL's terms
SYMBOL = whole(r"[^\s,:@/=]{1,32}")
# the most decimals an amount in a uint256 has room for
_MOST_DECIMALS = 77


@dataclass(frozen=True, slots=True)
class TokenConfig:
    """An asset accepted in payment, its margin, and the pools from it to WETH: a token's
    address, or ERC-7528's for ETH, which has no pools. A token states its `symbol` and
    `decimals`, which the relay doesn't ask the chain for (it checks the decimals against the
    token's own when it measures the chain); ETH's are fixed, and it states neither. A token
    with `eip3009` is accepted over x402 too, paid by a signed transferWithAuthorization."""

    address: Address
    price: tuple[Hop, ...] = ()
    margin_multiplier: DecimalText = "1"
    eip3009: Eip712Domain | None = None
    symbol: str | None = None
    decimals: int | None = None

    def __post_init__(self) -> None:
        _checksum(self, "address")
        _at_least_one(self.margin_multiplier)
        if self.address == NATIVE_ASSET:
            if self.eip3009 is not None:
                raise ValueError("ETH has no EIP-3009 transfer: eip3009 is a token's")
            if self.symbol is not None or self.decimals is not None:
                raise ValueError("ETH's symbol and decimals are fixed: it states neither")
            return
        if self.symbol is None or self.decimals is None:
            raise ValueError(f"{self.address} states its symbol and its decimals")
        if not re.fullmatch(SYMBOL, self.symbol) or self.symbol.lower().startswith("0x"):
            raise ValueError(f"{self.symbol!r} isn't a symbol")
        if not 0 <= self.decimals <= _MOST_DECIMALS:
            raise ValueError(f"decimals are 0 to {_MOST_DECIMALS}, not {self.decimals}")

    @property
    def denomination(self) -> Denomination:
        """Its decimals and symbol: as stated, or ETH's."""
        if self.symbol is None or self.decimals is None:
            return ETH
        return Denomination(self.decimals, self.symbol)


@dataclass(frozen=True, slots=True)
class MinFee:
    """The least our fee is on a transaction: `amount` whole tokens (by its decimals()) of
    `token`, one the chain accepts, priced through its pools."""

    token: Address
    amount: DecimalText

    def __post_init__(self) -> None:
        _checksum(self, "token")
        if not Fraction(self.amount) > 0:
            raise ValueError(f"a minimum fee is over 0, not {self.amount}")


@dataclass(frozen=True, slots=True)
class BuilderConfig:
    """A builder's bundle endpoint, the mode it's sent bundles in, and the key that signs
    them (X-Flashbots-Signature), for one that wants it."""

    url: str
    mode: Mode
    identity_key: str | None = None


@dataclass(frozen=True, slots=True)
class TreasuryConfig:
    """Converting the payee's revenue to ETH for the float, every `interval_seconds`: the
    float and its accounts topped up to `runway_days` of their measured spend, at least
    enough to fund every account once. A conversion goes ahead only if it delivers at least
    its amount / `max_cost_multiplier`, unless the float would otherwise run dry; a swap takes
    at least the pools' price / `slippage_multiplier`."""

    # Uniswap's SwapRouter02
    router: Address
    interval_seconds: Annotated[int, msgspec.Meta(ge=1)] = 21600
    runway_days: DecimalText = "2"
    max_cost_multiplier: DecimalText = "1.02"
    slippage_multiplier: DecimalText = "1.005"

    def __post_init__(self) -> None:
        _checksum(self, "router")
        if not Fraction(self.runway_days) > 0:
            raise ValueError(f"runway_days is over 0, not {self.runway_days}")
        _at_least_one(self.max_cost_multiplier)
        _at_least_one(self.slippage_multiplier)


@dataclass(frozen=True, slots=True)
class ChainConfig:
    # its nodes: each a URL, or {"url", "max_batch", "without"} for a node sent fewer calls in
    # a request, or never asked some methods. A later configuration's rpc replaces this list;
    # its rpc_extra adds to it
    rpc: tuple[str | Node, ...]
    # the chain's wrapped ether: where every token's price path ends
    weth: Address
    bundlers: tuple[BuilderConfig, ...]
    tokens: tuple[TokenConfig, ...]
    # how many concurrency accounts: a batch's size
    accounts: Annotated[int, msgspec.Meta(ge=1)]
    # the queue's size: a full queue takes a submission only by evicting its least profitable
    max_pending: Annotated[int, msgspec.Meta(ge=1)]
    # the furthest ahead a submission's maxBlockNumber may be
    max_deadline_blocks: Annotated[int, msgspec.Meta(ge=1)]
    max_gas: Annotated[int, msgspec.Meta(ge=1)]
    max_call_bytes: Annotated[int, msgspec.Meta(ge=0)]
    # nodes beside rpc's, as rpc's are given: where a local configuration lists the nodes with
    # API keys, leaving the default's public ones in place
    rpc_extra: tuple[str | Node, ...] = ()
    # the furthest ahead an x402 payment's deadline may be: its request is held until it lands
    # or this passes, so it bounds how long a client waits (maxTimeoutSeconds)
    x402_deadline_blocks: Annotated[int, msgspec.Meta(ge=1)] = 10
    # the most EIP-7702 authorizations a submission may carry: each costs reads to plan
    max_authorizations: Annotated[int, msgspec.Meta(ge=0)] = 1
    # how long a finished submission's status is kept before it's forgotten
    retention_seconds: Annotated[float, msgspec.Meta(ge=0)] = 3600.0
    margin_multiplier: DecimalText = "1"
    # our fee is the market's tip a gas, at least this many wei a gas, and at least min_fee
    min_fee_per_gas: Annotated[int, msgspec.Meta(ge=0)] = 0
    min_fee: MinFee | None = None
    price_ttl_seconds: Annotated[int, msgspec.Meta(ge=0)] = 60
    # how many blocks a quote is meant to hold for: its amount covers the next base fee
    # risen by the most EIP-1559 allows in as many blocks
    quote_blocks: Annotated[int, msgspec.Meta(ge=1)] = 1
    # the chain's block time: the next block is a slot after the latest
    slot_seconds: Annotated[int, msgspec.Meta(ge=1)] = 12
    # how long after a slot starts its block can be read at the chain's nodes: unset, a twelfth
    # of the slot (block_delay)
    block_delay_seconds: Annotated[float, msgspec.Meta(ge=0)] | None = None
    # how often a batch is made from the queue
    batch_seconds: Annotated[float, msgspec.Meta(gt=0)] = 12.0
    # the least time between the relay's steps, whatever the block time: 5 s on any real
    # network (make preflight refuses less); only a local test chain goes lower
    min_step_seconds: Annotated[float, msgspec.Meta(gt=0)] = 5.0
    # a top-up covers this many times its transaction's cost: headroom, so an account
    # covers its next transactions without a funding round
    funding_multiplier: DecimalText = "1"
    # how old the chain's measurements (its fork, its tokens' gas, the deployer) may get before
    # they're taken again, when next needed
    measure_seconds: Annotated[float, msgspec.Meta(gt=0)] = 3600.0
    # receives the payments; the float only funds the concurrency accounts. Without one, the
    # configuration's payee (or --payee's)
    payee: Address | None = None
    float_key: str | None = None
    # converting the payee's revenue for the float, given the payee's key; none without it
    treasury: TreasuryConfig | None = None

    @property
    def nodes(self) -> tuple[Node, ...]:
        """Every node the chain is read by: rpc's, then rpc_extra's."""
        return tuple(Node(n) if isinstance(n, str) else n for n in self.rpc + self.rpc_extra)

    @property
    def block_delay(self) -> Millis:
        """How long after a slot starts its block can be read: as configured, else a twelfth of
        the slot (1 s on Ethereum)."""
        if self.block_delay_seconds is None:
            return block_delay_of(Seconds(self.slot_seconds))
        return Millis.of_seconds(self.block_delay_seconds)

    def __post_init__(self) -> None:
        _checksum(self, "weth", "payee")
        _at_least_one(self.margin_multiplier)
        _at_least_one(self.funding_multiplier)
        if self.x402_deadline_blocks > self.max_deadline_blocks:
            raise ValueError(
                f"x402_deadline_blocks {self.x402_deadline_blocks} is over max_deadline_blocks "
                f"{self.max_deadline_blocks}"
            )
        # ETH (ERC-7528's address) has no pools; WETH needs none either. A ConfigError, not a
        # ValueError: msgspec would name the chain as the field at fault, not the token's price
        for i, token in enumerate(self.tokens):
            if token.address == NATIVE_ASSET:
                if token.price:
                    why = "ETH is priced at 1 wei a wei: it has no pools"
                    raise ConfigError(Misconfiguration.INVALID, f"tokens[{i}].price", why)
            elif not token.price and token.address != self.weth:
                why = f"no pools to price {token.address} by"
                raise ConfigError(Misconfiguration.INVALID, f"tokens[{i}].price", why)
        symbols = [t.denomination.symbol.lower() for t in self.tokens]
        for i, symbol in enumerate(symbols):
            if symbol in symbols[:i]:
                why = f"{self.tokens[i].denomination.symbol} names another of the chain's tokens"
                raise ConfigError(Misconfiguration.INVALID, f"tokens[{i}].symbol", why)
        if self.min_fee is not None and self.min_fee.token not in {t.address for t in self.tokens}:
            why = f"{self.min_fee.token} isn't one of the chain's tokens"
            raise ConfigError(Misconfiguration.INVALID, "min_fee.token", why)
        for method in sorted({m for n in self.nodes for m in n.without}):
            if all(method in n.without for n in self.nodes):
                why = f"every node is without {method}"
                raise ConfigError(Misconfiguration.INVALID, "rpc", why)


@dataclass(frozen=True, slots=True)
class Config:
    chains: dict[int, ChainConfig]
    # the payee of every chain that doesn't name its own; --payee replaces it
    payee: Address | None = None

    def __post_init__(self) -> None:
        _checksum(self, "payee")


def load(path: Path) -> Config:
    try:
        return msgspec.json.decode(path.read_bytes(), type=Config)
    except msgspec.ValidationError as e:
        raise ConfigError.of(e, str(path)) from e
    except (OSError, msgspec.DecodeError) as e:
        raise ConfigError(Misconfiguration.INVALID, str(path), str(e)) from e


def merged(base: Json, over: Json) -> Json:
    """`over` merged into `base`: objects key by key, at any depth; anything else (a list, a
    value) is `over`'s, whole."""
    if isinstance(base, dict) and isinstance(over, dict):
        out = dict(base)
        for key, value in over.items():
            out[key] = merged(base[key], value) if key in base else value
        return out
    return over


def _main(paths: list[Path]) -> None:
    """Each configuration merged over the one before, checked, written to stdout."""
    try:
        documents: list[Json] = [msgspec.json.decode(p.read_bytes()) for p in paths]
    except (OSError, msgspec.ValidationError, msgspec.DecodeError) as e:
        raise ConfigError(Misconfiguration.INVALID, "config", str(e)) from e
    result = documents[0]
    for document in documents[1:]:
        result = merged(result, document)
    encoded = msgspec.json.encode(result)
    try:
        msgspec.json.decode(encoded, type=Config)
    except msgspec.ValidationError as e:
        raise ConfigError.of(e, "merged") from e
    sys.stdout.write(msgspec.json.format(encoded, indent=2).decode() + "\n")


if __name__ == "__main__":
    _main([Path(p) for p in sys.argv[1:]])
