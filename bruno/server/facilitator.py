"""The hosted x402 facilitator: a merchant's URL, `/x402/facilitator/<payout>/`, with x402
v2's `/supported`, `/verify` and `/settle` under it. What a URL's path says: the payout
address, the merchant's terms, each a `name=value` segment, and the endpoint asked for; and
the payout address's own page, for a browser."""

import base64
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from html import escape

import msgspec
from eth_typing import ChecksumAddress, Hash32
from eth_utils.address import to_checksum_address

from .. import jsonrpc
from ..accounts import derive
from ..chain import has_code, word_of
from ..common import BrunoError
from ..config import SYMBOL, Denomination
from ..eip3009 import (
    ECDSA_BYTES,
    TransferAuthorization,
    digest,
    quoted_calldata,
    transfer_digest,
)
from ..erc6492 import WrapperError
from ..evm import EncodedCall
from ..forks import NETWORK_EXPLORERS, NETWORK_NAMES
from ..pricing import Payer, Quoted, QuotedCall
from ..refusals import Refusal, Refused, refused
from ..relay import NoCapacityError, Relay, UnderpaidError
from ..reverts import SimulationFailedError
from ..submission import InvalidSubmissionError, Submission, SubmittedCall
from ..targets import boundable
from ..tokens import balance_of_call
from ..tracked import Finished, Status
from .front import (
    CHAIN_ID,
    FACILITATOR,
    GUIDE,
    ICON,
    LOGO,
    OWN,
    STYLE,
    chain_id_of,
    chain_path,
)
from .operations import DOCUMENTATION, TITLE, VERSION
from .wire import (
    FacilitatorInfo,
    FacilitatorRequest,
    FeeSplit,
    SettleResponse,
    SupportedKind,
    SupportedResponse,
    TokenTerms,
    VerifyResponse,
    hex_data,
)
from .x402 import (
    ASSET_TRANSFER_METHOD,
    EXPIRED,
    INVALID_NETWORK,
    INVALID_PAYLOAD,
    INVALID_REQUIREMENTS,
    INVALID_SCHEME,
    INVALID_SIGNATURE,
    INVALID_VERSION,
    NOT_YET_VALID,
    PAYMENT_FLOW,
    RECIPIENT_MISMATCH,
    SCHEME,
    VALUE_MISMATCH,
    X402_VERSION,
    network,
    transfer_refusal,
)

# the endpoints under a facilitator URL; none is the payout address's own page
ENDPOINTS = ("supported", "verify", "settle")
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
_AMOUNT = re.compile(r"([0-9]{1,78})(?:\.([0-9]{1,77}))?")
_MAX_UINT256 = 2**256 - 1


class InvalidRouteError(BrunoError):
    """A facilitator URL that isn't one: which part (`field`: `payout`, a term's name, or the
    segment itself), and why."""

    def __init__(self, field_: str, why: str) -> None:
        self.field = field_
        self.why = why
        self.refused: Refused = refused(Refusal.MALFORMED, why=why)
        super().__init__(f"{field_}: {self.refused}")


@dataclass(frozen=True, slots=True)
class Terms:
    """A merchant's limits on what Bruno does for it on one chain (its URL's terms, as they
    mean there: WrittenTerms.on): the `tokens` taken (None: every token the relay takes by
    EIP-3009), and the most the fee may be in a token, in its base units (`max_fee`: a token
    without one settles at whatever the fee is)."""

    tokens: frozenset[ChecksumAddress] | None = None
    max_fee: Mapping[ChecksumAddress, int] = field(default_factory=dict)

    def takes(self, token: ChecksumAddress) -> bool:
        """Whether a payment in `token` is within the terms."""
        return self.tokens is None or token in self.tokens

    def allows(self, token: ChecksumAddress, fee: int) -> bool:
        """Whether a `fee` in `token` is within the terms: at most its cap, if it has one."""
        most = self.max_fee.get(token)
        return most is None or fee <= most


@dataclass(frozen=True, slots=True)
class Named:
    """A token as a facilitator URL's terms name it: by `token`, its address (checksummed) or
    its symbol as written, on one `chain` (its id) or on any the relay serves. Written
    `<token>[@<chain>]`, the chain by name or id, as ERC-681 writes one."""

    token: str
    chain: int | None = None

    def names(self, chain_id: int, address: ChecksumAddress, symbol: str) -> bool:
        """Whether this names the token at `address`, called `symbol`, on `chain_id`: a
        symbol in any case. (No symbol reads as an address: a configuration refuses one.)"""
        if self.chain is not None and self.chain != chain_id:
            return False
        return self.token == address or self.token.lower() == symbol.lower()

    def written(self) -> str:
        """As a URL writes it, its chain by name where it has one."""
        return self.token if self.chain is None else f"{self.token}@{chain_path(self.chain)}"


@dataclass(frozen=True, slots=True)
class Cap:
    """The most a fee may be, as a facilitator URL writes it: `digits` in the token's base
    units, or, written with a decimal point, whole tokens with the last `places` of the
    digits after the point (1.5 is 15 with one place)."""

    digits: int
    places: int | None = None

    def base_units(self, decimals: int) -> int:
        """The cap in the base units of a token with `decimals`, exactly: InvalidRouteError
        if it has more decimal places than the token, or is more than an amount can be."""
        if self.places is None:
            return self.digits
        units, lost = divmod(self.digits * 10**decimals, 10**self.places)
        if lost:
            raise InvalidRouteError("max-fee", "more decimal places than the token has")
        if units > _MAX_UINT256:
            raise InvalidRouteError("max-fee", "more than an amount can be")
        return units

    def written(self) -> str:
        """As a URL writes it."""
        if self.places is None:
            return str(self.digits)
        text = str(self.digits).rjust(self.places + 1, "0")
        return f"{text[: -self.places]}.{text[-self.places :]}"


@dataclass(frozen=True, slots=True)
class WrittenTerms:
    """A merchant's limits as its facilitator URL writes them, for whichever chain a payment
    is on: the `tokens` taken (None: every one), and the most the fee may be in a token
    (`max_fee`). A URL names no chain, so a token named by its symbol, or a cap in whole
    tokens, means what it does on the chain it's used on (`on`)."""

    tokens: tuple[Named, ...] | None = None
    max_fee: Mapping[Named, Cap] = field(default_factory=dict[Named, Cap])

    def on(self, chain_id: int, denominations: Mapping[ChecksumAddress, Denomination]) -> Terms:
        """The terms on `chain_id`, whose tokens are `denominations`: the tokens taken there,
        and each one's cap in its base units. Of the caps that name a token, one naming the
        chain is used before one that doesn't, and the least of several. InvalidRouteError
        if a cap can't be written in a token's base units."""
        tokens: frozenset[ChecksumAddress] | None = None
        if self.tokens is not None:
            tokens = frozenset(
                address
                for address, known in denominations.items()
                if any(named.names(chain_id, address, known.symbol) for named in self.tokens)
            )
        max_fee: dict[ChecksumAddress, int] = {}
        for address, known in denominations.items():
            naming = [
                (named, cap)
                for named, cap in self.max_fee.items()
                if named.names(chain_id, address, known.symbol)
            ]
            here = [cap for named, cap in naming if named.chain is not None]
            caps = here or [cap for _, cap in naming]
            if caps:
                max_fee[address] = min(cap.base_units(known.decimals) for cap in caps)
        return Terms(tokens, max_fee)

    def check(self, chains: Mapping[int, Mapping[ChecksumAddress, Denomination]]) -> None:
        """InvalidRouteError unless the terms mean something on the `chains` served, each
        with its tokens: a chain named is one of them; a symbol is a token's on a chain it's
        named for; a cap in whole tokens is for a token whose decimals are known, and can be
        written in its base units wherever it applies."""
        every = [("tokens", named, None) for named in self.tokens or ()]
        every += [("max-fee", named, cap) for named, cap in self.max_fee.items()]
        for term, named, cap in every:
            if named.chain is not None and named.chain not in chains:
                raise InvalidRouteError(term, "a chain that isn't served")
            known = any(
                named.names(chain_id, address, denomination.symbol)
                for chain_id, tokens in chains.items()
                for address, denomination in tokens.items()
            )
            if not known and not _ADDRESS.fullmatch(named.token):
                raise InvalidRouteError(term, "a symbol that's no token's here")
            if not known and cap is not None and cap.places is not None:
                raise InvalidRouteError(term, "whole tokens of one whose decimals aren't known")
        for chain_id, tokens in chains.items():
            self.on(chain_id, tokens)


@dataclass(frozen=True, slots=True)
class Route:
    """What a facilitator URL's path names, after its prefix: the `payout` address, the
    merchant's `terms` as written, and the `endpoint` asked for (one of ENDPOINTS; empty for
    the payout address's own page)."""

    payout: ChecksumAddress
    terms: WrittenTerms
    endpoint: str


def route_of(segments: Sequence[str]) -> Route:
    """The route a facilitator URL's path `segments` name, each percent-decoded already: the
    payout address, then the terms, each `name=value` and each at most once, then the
    endpoint, if any. `tokens=<token>,<token>` and `max-fee=<token>:<most>,<token>:<most>`:
    a token by its address, in any case, or by its symbol, with `@<chain>` after it to name
    it on one chain alone (a chain's name or id); the most in the token's base units, or
    with a decimal point in whole tokens. InvalidRouteError for anything else: a term
    unknown or given twice, a token named twice the same way in one."""
    if not segments:
        raise InvalidRouteError("payout", "missing: the payout address")
    payout = _address(segments[0], "payout")
    rest = list(segments[1:])
    endpoint = ""
    if rest and "=" not in rest[-1]:
        endpoint = rest.pop()
        if endpoint not in ENDPOINTS:
            raise InvalidRouteError(endpoint, "an unknown endpoint")
    given: dict[str, str] = {}
    for segment in rest:
        name, found, value = segment.partition("=")
        if not found:
            raise InvalidRouteError(segment, "not a term: name=value")
        if name in given:
            raise InvalidRouteError(name, "given twice")
        given[name] = value
    tokens: tuple[Named, ...] | None = None
    max_fee: dict[Named, Cap] = {}
    for name, value in given.items():
        if name == "tokens":
            tokens = tuple(_named(each, name) for each in value.split(","))
            if len({_same(named) for named in tokens}) != len(tokens):
                raise InvalidRouteError(name, "a token twice")
        elif name == "max-fee":
            for each in value.split(","):
                token, _, most = each.rpartition(":")
                capped = _named(token, name)
                if _same(capped) in {_same(named) for named in max_fee}:
                    raise InvalidRouteError(name, "a token twice")
                max_fee[capped] = _cap(most, name)
        else:
            raise InvalidRouteError(name, "an unknown term")
    return Route(payout, WrittenTerms(tokens, max_fee), endpoint)


def _address(text: str, field_: str) -> ChecksumAddress:
    """The address `text` is, in any case: InvalidRouteError naming `field_` if it isn't one."""
    if not _ADDRESS.fullmatch(text):
        raise InvalidRouteError(field_, "an address")
    return to_checksum_address(text)


def _named(text: str, field_: str) -> Named:
    """The token `text` names, `<token>[@<chain>]`: InvalidRouteError naming `field_` if it
    names none."""
    token, at, chain = text.partition("@")
    chain_id = chain_id_of(chain) if at else None
    if at and chain_id is None:
        raise InvalidRouteError(field_, "an unknown chain")
    if _ADDRESS.fullmatch(token):
        return Named(to_checksum_address(token), chain_id)
    if not re.fullmatch(SYMBOL, token) or token.lower().startswith("0x"):
        raise InvalidRouteError(field_, "a token: its address or its symbol")
    return Named(token, chain_id)


def _same(named: Named) -> tuple[str, int | None]:
    """What two names of one token on one chain have in common, however each is cased."""
    return named.token.lower(), named.chain


def _cap(text: str, field_: str) -> Cap:
    """The cap `text` writes: InvalidRouteError naming `field_` if it writes none."""
    written = _AMOUNT.fullmatch(text)
    if written is None:
        raise InvalidRouteError(field_, "an amount: base units, or whole tokens with a point")
    whole, part = written.group(1), written.group(2)
    if part is None:
        if int(whole) > _MAX_UINT256:
            raise InvalidRouteError(field_, "more than an amount can be")
        return Cap(int(whole))
    return Cap(int(whole + part), len(part))


# x402's extension this facilitator answers the merchant by (EXTENSION-RESPONSES): the fee
EXTENSION = "bruno-fee"
# how far ahead a settlement's deadline is, at most: /settle is held until it's included or
# this passes, under the 90 seconds x402's reference client gives a facilitator's answer
WAIT_BLOCKS = 5
# how many slots past the deadline's time the receipt wallet's own authorizations stay valid:
# slots missed before the deadline's block make its time later than expected
_LATE_SLOTS = 2
# why a payment isn't settled, where x402's own codes say nothing: the token isn't taken (by
# the relay, by EIP-3009 at a gas it bounds, or by the merchant's terms); the fee is over the
# terms' cap; the payment doesn't exceed the fee; it wasn't included by its deadline, the
# payment unused, to be tried again
ASSET_NOT_ACCEPTED = "bruno_asset_not_accepted"
FEE_OVER_MAX = "bruno_fee_over_max"
PAYMENT_UNDER_FEE = "bruno_payment_under_fee"
NOT_INCLUDED = "bruno_not_included"
# the reference facilitator's code for a payer that's a smart wallet not deployed yet
UNDEPLOYED_SMART_WALLET = "invalid_exact_evm_payload_undeployed_smart_wallet"


class RefusedError(BrunoError):
    """A payment the facilitator won't settle: x402's code for why, or one of Bruno's own."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True, slots=True)
class Split:
    """A settled payment in parts, in `token`'s base units: what the buyer `paid`, the `fee`
    Bruno keeps, what the receipt wallet keeps (`kept`: one unit, the first time it holds the
    token, so its balance's slot stays set), and the merchant's `payout`, the rest."""

    token: ChecksumAddress
    paid: int
    fee: int
    kept: int

    @property
    def payout(self) -> int:
        return self.paid - self.fee - self.kept

    def wire(self) -> FeeSplit:
        return FeeSplit(self.token, str(self.paid), str(self.fee), str(self.kept), str(self.payout))


@dataclass(frozen=True, slots=True)
class Settlement:
    """A payment as Bruno settles it: the `submission` that does (the buyer's transfer to the
    receipt wallet, then the wallet's to the merchant, and as its payment the wallet's of the
    fee to Bruno), the buyer's `transfer` and its `digest`, and the payment's `split`."""

    submission: Submission
    transfer: TransferAuthorization
    digest: bytes
    split: Split


def supported(relays: Mapping[int, Relay]) -> SupportedResponse:
    """What the facilitator settles: `exact` on each chain that takes x402, its extension, and
    each such chain's sending accounts."""
    taking = {chain_id: relay for chain_id, relay in relays.items() if relay.domains}
    return SupportedResponse(
        kinds=tuple(SupportedKind(X402_VERSION, SCHEME, network(c)) for c in taking),
        extensions=(EXTENSION,),
        signers={
            network(chain_id): tuple(
                derive(relay.float_account, i).address for i in range(relay.config.accounts)
            )
            for chain_id, relay in taking.items()
        },
    )


def denominations(relay: Relay) -> dict[ChecksumAddress, Denomination]:
    """Each of `relay`'s tokens' decimals and symbol, as its chain is configured."""
    return {token.address: token.denomination for token in relay.config.tokens}


def settles(relay: Relay, token: ChecksumAddress) -> bool:
    """Whether `relay` settles payments in `token`: one it takes over x402, whose key-signed
    transfer it bounds."""
    key_signed = EncodedCall(token, quoted_calldata(None))
    return token in relay.domains and boundable(relay.chain.chain_id, key_signed)


def info(relays: Mapping[int, Relay], route: Route) -> FacilitatorInfo:
    """Where `route`'s payout address is paid, and the tokens its URL takes with each one's
    cap, on each chain that takes x402."""
    taking = {chain_id: relay for chain_id, relay in relays.items() if relay.domains}
    tokens: dict[str, tuple[TokenTerms, ...]] = {}
    for chain_id, relay in taking.items():
        known = denominations(relay)
        terms = route.terms.on(chain_id, known)
        tokens[network(chain_id)] = tuple(
            TokenTerms(
                token,
                known[token].symbol,
                known[token].decimals,
                None if token not in terms.max_fee else str(terms.max_fee[token]),
            )
            for token in relay.domains
            if settles(relay, token) and terms.takes(token)
        )
    return FacilitatorInfo(
        payout=route.payout,
        pay_to={
            network(chain_id): relay.receipt_account(route.payout).address
            for chain_id, relay in taking.items()
        },
        tokens=tokens,
    )


def page(origin: str, route: Route, info: FacilitatorInfo) -> str:
    """The page of a payout address's x402 facilitator, for a browser: its URL with `route`'s
    terms written one way, where its buyers pay on each chain and the tokens the URL takes
    there with each one's cap (`info`), each address linked to the chain's explorer if it
    has one."""
    base = f"{origin}/x402/facilitator/{route.payout}"
    receipts = "\n".join(
        f"<tr><td>{escape(_network_name(named))}</td><td><code>{escape(named)}</code></td>"
        f"<td>{_explored(named, receipt)}</td></tr>"
        for named, receipt in info.pay_to.items()
    )
    taken = "\n".join(
        f"<tr><td>{escape(_network_name(named))}</td>"
        f"<td>{_explored(named, each.token, escape(each.symbol))}</td>"
        f"<td>{_cap_shown(each)}</td></tr>"
        for named, tokens in info.tokens.items()
        for each in tokens
    )
    return FACILITATOR.substitute(
        title=escape(TITLE),
        version=escape(VERSION),
        style=STYLE,
        logo=escape(DOCUMENTATION + LOGO),
        icon=escape(DOCUMENTATION + ICON),
        origin=escape(origin),
        payout=escape(route.payout),
        url=escape("".join(f"{part}/" for part in [base, *terms_segments(route.terms)])),
        base=escape(base),
        receipts=receipts,
        taken=taken,
        guide=escape(DOCUMENTATION + GUIDE),
        own=escape(DOCUMENTATION + OWN),
    )


def terms_segments(terms: WrittenTerms) -> list[str]:
    """`terms` as a facilitator URL's path segments, written one way: `tokens`, then
    `max-fee`, each only if given, an address checksummed and a chain by its name."""
    segments: list[str] = []
    if terms.tokens is not None:
        segments.append("tokens=" + ",".join(named.written() for named in terms.tokens))
    if terms.max_fee:
        caps = (f"{named.written()}:{cap.written()}" for named, cap in terms.max_fee.items())
        segments.append("max-fee=" + ",".join(caps))
    return segments


def _cap_shown(taken: TokenTerms) -> str:
    """The most the fee may be in a token the URL takes, in whole tokens and in base units:
    or that there's no cap."""
    if taken.max_fee is None:
        return "no cap"
    units = int(taken.max_fee)
    whole, part = divmod(units, 10**taken.decimals)
    fraction = str(part).rjust(taken.decimals, "0").rstrip("0") if taken.decimals else ""
    decimal = f"{whole}.{fraction}" if fraction else str(whole)
    return f"{decimal} {escape(taken.symbol)} (<code>{units}</code> in its smallest unit)"


def _chain_of(named: str) -> int | None:
    """The chain a CAIP-2 network `named` so is, if it's an EIP-155 one."""
    namespace, _, reference = named.partition(":")
    return int(reference) if namespace == "eip155" and CHAIN_ID.fullmatch(reference) else None


def _network_name(named: str) -> str:
    """The name of the chain a CAIP-2 network `named` so is, if it has one: else nothing."""
    chain_id = _chain_of(named)
    return "" if chain_id is None else NETWORK_NAMES.get(chain_id, "")


def _explored(named: str, address: str, shown: str | None = None) -> str:
    """An address, in full unless it's to be `shown` another way, linked to the explorer of
    the chain `named`, if it has one."""
    shown = f"<code>{escape(address)}</code>" if shown is None else shown
    chain_id = _chain_of(named)
    explorer = None if chain_id is None else NETWORK_EXPLORERS.get(chain_id)
    if explorer is None:
        return shown
    return f'<a href="{escape(explorer)}/address/{escape(address)}">{shown}</a>'


def relay_of(relays: Mapping[int, Relay], request: FacilitatorRequest) -> Relay:
    """The relay of the chain `request`'s payment is on: RefusedError if it's none served."""
    named = request.payment_requirements.network
    for chain_id, relay in relays.items():
        if relay.domains and network(chain_id) == named:
            return relay
    raise RefusedError(INVALID_NETWORK)


def split_headers(split: Split | None) -> dict[str, str]:
    """The headers that tell the merchant of `split`, if there's one: EXTENSION-RESPONSES,
    base64 of a JSON object keyed by the extension's name."""
    if split is None:
        return {}
    value = base64.b64encode(msgspec.json.encode({EXTENSION: split.wire()})).decode()
    return {"EXTENSION-RESPONSES": value}


async def settlement(relay: Relay, route: Route, request: FacilitatorRequest) -> Settlement:
    """`request`'s payment as Bruno would settle it for `route`'s merchant now, checked against
    what was required of it and against the terms, its fee the relay's quote for the three
    transfers: RefusedError why not. Its signature and the buyer's balance aren't checked
    here: the settlement's simulation finds those."""
    payload, required = request.payment_payload, request.payment_requirements
    accepted = payload.accepted
    if request.x402_version != X402_VERSION or payload.x402_version != X402_VERSION:
        raise RefusedError(INVALID_VERSION)
    if required.scheme != SCHEME or accepted.scheme != SCHEME:
        raise RefusedError(INVALID_SCHEME)
    if accepted.network != required.network:
        raise RefusedError(INVALID_NETWORK)
    token = to_checksum_address(required.asset)
    chain_id = relay.chain.chain_id
    # taken by the relay over x402, at a gas it bounds, and by the merchant's terms, as they
    # mean on this chain
    terms = route.terms.on(chain_id, denominations(relay))
    if (
        to_checksum_address(accepted.asset) != token
        or not settles(relay, token)
        or not terms.takes(token)
    ):
        raise RefusedError(ASSET_NOT_ACCEPTED)
    extra = required.extra
    method = None if extra is None else extra.asset_transfer_method
    flow = None if extra is None else extra.payment_flow
    if method not in (None, ASSET_TRANSFER_METHOD) or flow not in (None, PAYMENT_FLOW):
        raise RefusedError(INVALID_REQUIREMENTS)
    receipt = relay.receipt_account(route.payout)
    authorization = payload.payload.authorization
    paid_to = (to_checksum_address(authorization.to), to_checksum_address(required.pay_to))
    if paid_to != (receipt.address, receipt.address):
        raise RefusedError(RECIPIENT_MISMATCH)
    # exact: the transfer is of the amount required, no more and no less
    amount = required.amount
    if not (amount.isascii() and amount.isdecimal()) or int(amount) != int(authorization.value):
        raise RefusedError(VALUE_MISMATCH)
    if any(
        int(each) > _MAX_UINT256
        for each in (authorization.value, authorization.valid_after, authorization.valid_before)
    ):
        raise RefusedError(INVALID_PAYLOAD)
    transfer = payload.transfer()
    try:
        deadline = await relay.x402_deadline(
            transfer.valid_after, transfer.valid_before, WAIT_BLOCKS
        )
    except InvalidSubmissionError as e:
        raise RefusedError(NOT_YET_VALID if e.field == "validAfter" else EXPIRED) from e
    at = relay.chain.seen_tag
    code, held = await relay.chain.batch(
        [
            jsonrpc.Call("eth_getCode", [transfer.payer, at]),
            balance_of_call(token, receipt.address, at),
        ],
        atomic=True,
    )
    try:
        wrapped = transfer.deployment is not None
    except WrapperError as e:
        raise RefusedError(INVALID_SIGNATURE) from e
    if wrapped and not has_code(jsonrpc.result_of(code)):
        raise RefusedError(UNDEPLOYED_SMART_WALLET)
    kept = 0 if word_of(jsonrpc.result_of(held)) else 1
    # priced with the wallet's own transfers at their dearest, no byte of theirs zero, so the
    # fee covers them whatever they come to hold
    paying = EncodedCall(token, transfer.calldata())
    dearest = TransferAuthorization(
        receipt.address,
        route.payout,
        _MAX_UINT256,
        _MAX_UINT256,
        _MAX_UINT256,
        b"\xff" * 32,
        b"\xff" * ECDSA_BYTES,
    )
    paying_out = EncodedCall(token, dearest.calldata())
    quoted = Quoted(tuple(QuotedCall(call, len(call.data)) for call in (paying, paying_out)))
    quotes = await relay.quote(quoted, [token], Payer(address=receipt.address))
    (quote,) = quotes.quotes
    split = Split(token, transfer.value, quote.amount, kept)
    if split.payout <= 0:
        raise RefusedError(PAYMENT_UNDER_FEE)
    if not terms.allows(token, split.fee):
        raise RefusedError(FEE_OVER_MAX)
    latest = await relay.measuring.latest()
    lasting = (deadline - latest.number + _LATE_SLOTS) * relay.chain.slot
    valid_before = latest.timestamp + lasting

    def signed(to: ChecksumAddress, value: int) -> TransferAuthorization:
        """The receipt wallet's authorization of `value` of the token to `to`, signed."""
        nonce = os.urandom(32)
        domain = relay.domains[token]
        hash_ = digest(domain, chain_id, token, receipt.address, to, value, 0, valid_before, nonce)
        signature = bytes(receipt.unsafe_sign_hash(Hash32(hash_)).signature)
        return TransferAuthorization(receipt.address, to, value, 0, valid_before, nonce, signature)

    out = EncodedCall(token, signed(route.payout, split.payout).calldata())
    gas = quotes.gas or (None, None)
    submission = Submission(
        calls=tuple(
            SubmittedCall(call, given) for call, given in zip((paying, out), gas, strict=True)
        ),
        authorizations=(),
        token=token,
        payee=relay.payee,
        amount=split.fee,
        max_block_number=deadline,
        transfer=signed(relay.payee, split.fee),
    )
    return Settlement(
        submission,
        transfer,
        transfer_digest(relay.domains[token], chain_id, token, transfer),
        split,
    )


async def verify(
    relay: Relay, route: Route, request: FacilitatorRequest
) -> tuple[VerifyResponse, Split | None]:
    """x402's /verify: whether `request`'s payment would be settled for `route`'s merchant
    now, its settlement made and simulated and nothing sent; and its split, as a quote."""
    payer = to_checksum_address(request.payment_payload.payload.authorization.from_)
    try:
        made = await settled_as(relay, route, request)
    except RefusedError as e:
        return VerifyResponse(is_valid=False, invalid_reason=e.reason, payer=payer), None
    try:
        await relay.would_take(made.submission)
    except SimulationFailedError:
        why = await transfer_refusal(relay, made.split.token, made.transfer)
        return VerifyResponse(is_valid=False, invalid_reason=why, payer=payer), None
    return VerifyResponse(is_valid=True, payer=payer), made.split


async def settled_as(relay: Relay, route: Route, request: FacilitatorRequest) -> Settlement:
    """`settlement`, a payment whose own transfer fails its quote's estimate refused for why
    (a contract payer's, which the relay doesn't bound)."""
    try:
        return await settlement(relay, route, request)
    except SimulationFailedError as e:
        transfer = request.payment_payload.transfer()
        token = to_checksum_address(request.payment_requirements.asset)
        raise RefusedError(await transfer_refusal(relay, token, transfer)) from e


async def settle(
    relay: Relay, route: Route, request: FacilitatorRequest
) -> tuple[SettleResponse, Split | None]:
    """x402's /settle: `request`'s payment settled for `route`'s merchant, held until its
    submission is included or its deadline passes. One being settled already, or settled, is
    answered by that submission; one that wasn't included is tried again. Its split is
    answered by the call that made the settlement."""
    payer = to_checksum_address(request.payment_payload.payload.authorization.from_)
    named = network(relay.chain.chain_id)

    def failed(reason: str) -> SettleResponse:
        return SettleResponse(
            success=False, transaction="", network=named, error_reason=reason, payer=payer
        )

    token = to_checksum_address(request.payment_requirements.asset)
    if token not in relay.domains:
        return failed(ASSET_NOT_ACCEPTED), None
    buying = request.payment_payload.transfer()
    paid = transfer_digest(relay.domains[token], relay.chain.chain_id, token, buying)
    split: Split | None = None
    id_ = relay.queue.settlement(paid)
    if id_ is not None:
        earlier = relay.queue.status(id_)
        if isinstance(earlier, Finished) and earlier.status is not Status.INCLUDED:
            id_ = None  # not included: another try
    if id_ is None:
        try:
            made = await settled_as(relay, route, request)
            id_ = (await relay.submit(made.submission, settlement=made.digest)).id
            split = made.split
        except RefusedError as e:
            return failed(e.reason), None
        except SimulationFailedError:
            return failed(await transfer_refusal(relay, token, buying)), None
        except UnderpaidError, NoCapacityError:
            # the fee moved, or the queue is full: nothing sent, to be tried again
            return failed(NOT_INCLUDED), None
    tracked = await relay.queue.outcome(id_)
    if tracked.status is Status.INCLUDED and tracked.transaction_hash is not None:
        return (
            SettleResponse(
                success=True,
                transaction=hex_data(tracked.transaction_hash),
                network=named,
                payer=payer,
                amount=str(buying.value),
            ),
            split,
        )
    if tracked.revert_data is not None:  # it stopped simulating: why, if it's known
        return failed(await transfer_refusal(relay, token, buying)), None
    return failed(NOT_INCLUDED), None
