"""x402 as a merchant integrates it, against both relays (make npm-e2e): x402's own packages
installed by npm, a merchant's Express server and a buyer's fetch
(npm-userops/facilitator-buyer.ts), each run by Node in a container of its own on the host's
network. The merchant is given Bruno's hosted facilitator as a URL
(facilitator-merchant.ts), or is its own facilitator and settles through Bruno's REST API
with the client (x402-own-facilitator.ts). Everything between Bruno and the buyer is x402's
code: what it asks of a facilitator, what it makes of the answers, and what it hands on to
the merchant and to the buyer."""

import json
import socket
import time
from typing import Any

import pytest
from eth_account.signers.local import LocalAccount
from eth_utils.address import to_checksum_address

from bruno.tests.calibur import fresh_client
from bruno.tests.localchain import USDC, USDC_DOMAIN, LocalChain
from bruno.tests.npm_scripts import Serving, run_script, serving
from bruno.tests.served import Served
from bruno.tests.transfers import MULTICALL3

pytestmark = pytest.mark.npm

# what the merchant asks: well over a settlement's fee on the local chain
PRICE = 100_000_000
# the merchant's start, its container's included
START_SECONDS = 60
# the buyer's whole run, its container's start included
SCRIPT_SECONDS = 120
# how long the merchant's line about a settlement is waited for, once the buyer has its answer
TOLD_SECONDS = 10
# the most a merchant that is its own facilitator pays Bruno to settle one payment
MAX_FEE = PRICE // 2
# what a payment's validity is given beyond the local chain's lead on the clock: each block
# landed while the buyer runs moves the chain's time on a slot, well ahead of the clock's
VALID_SECONDS = 3600


def free_port() -> int:
    """A port nothing listens on now, for the merchant."""
    with socket.socket() as listening:
        listening.bind(("127.0.0.1", 0))
        port: int = listening.getsockname()[1]
        return port


def buying(served: Served, buyer: LocalAccount, port: int) -> dict[str, str]:
    """What the buyer's script is given: the merchant's endpoint on `port`, `buyer`'s key, and
    the price in the local USDC as the most it pays."""
    return {
        "URL": f"http://127.0.0.1:{port}/report",
        "PRIVATE_KEY": "0x" + buyer.key.hex(),
        "NETWORK": f"eip155:{served.chain_id}",
        "TOKEN": USDC.address,
        "MAX": str(PRICE),
    }


async def valid_seconds(served: Served) -> str:
    """The `maxTimeoutSeconds` a merchant here gives: VALID_SECONDS past the chain's time."""
    ahead = max(0, (await served.latest()).timestamp - int(time.time()))
    return str(ahead + VALID_SECONDS)


async def said(merchant: Serving, seconds: float) -> dict[str, Any]:
    """The merchant's next line of JSON, x402's own logging passed over."""
    while True:
        line = await merchant.line(seconds)
        if line.startswith("{"):
            told: dict[str, Any] = json.loads(line)
            return told


async def test_a_stock_merchant_is_paid_by_a_stock_buyer(chain: LocalChain, served: Served) -> None:
    """A merchant's server, x402's Express middleware with Bruno's facilitator URL for its
    payout address, sells a report for 100 USDC. A buyer holding only that, x402's fetch,
    asks for it, is told the price, signs it and is answered the report. The payment settled
    in one transaction, Multicall3's: the payout address gained the price less the fee and
    the unit its receipt wallet keeps the first time. The merchant's server was handed the
    fee's split by x402's own client, summing to the price; the buyer was told the
    transaction and nothing of the fee."""
    payout = fresh_client("a stock merchant's payout").address
    buyer = fresh_client("a stock buyer")
    await chain.mint(USDC, buyer.address, PRICE)
    before = await chain.balance_of(USDC, served.payee)
    relay = str(served.http.base_url).rstrip("/")
    port = free_port()

    async with serving(
        {
            "BRUNO_URL": relay,
            "PAYOUT": payout,
            "NETWORK": f"eip155:{served.chain_id}",
            "TOKEN": USDC.address,
            "TOKEN_NAME": USDC_DOMAIN.name,
            "TOKEN_VERSION": USDC_DOMAIN.version,
            "AMOUNT": str(PRICE),
            "PORT": str(port),
            "MAX_TIMEOUT_SECONDS": await valid_seconds(served),
        },
        script="facilitator-merchant.ts",
    ) as merchant:
        listening = await said(merchant, START_SECONDS)
        status, out, err = await run_script(
            buying(served, buyer, port),
            SCRIPT_SECONDS,
            served.land,
            script="facilitator-buyer.ts",
        )
        assert status == 0, f"{out}\n{err}\n{''.join(merchant.printed)}"
        told = await said(merchant, TOLD_SECONDS)

    receipt = to_checksum_address(listening["payTo"])
    bought = json.loads(out.strip().splitlines()[-1])
    assert bought["status"] == 200, bought
    assert json.loads(bought["body"]) == {"report": "All quiet."}
    settled = bought["settled"]
    assert settled["success"] is True, settled
    assert settled["payer"] == buyer.address
    assert settled["network"] == f"eip155:{served.chain_id}"
    # the buyer is told nothing of the fee
    assert "extensionResponses" not in settled
    assert "bruno-fee" not in out + err

    assert told["transaction"] == settled["transaction"]
    assert told["payer"] == buyer.address
    fee = int(told["fee"]["fee"])
    assert told["fee"] == {
        "asset": USDC.address,
        "amount": str(PRICE),
        "fee": str(fee),
        "kept": "1",
        "payout": str(PRICE - fee - 1),
    }
    assert 0 < fee < PRICE
    assert await chain.balance_of(USDC, payout) == PRICE - fee - 1
    assert await chain.balance_of(USDC, served.payee) - before == fee
    assert await chain.balance_of(USDC, receipt) == 1
    assert await chain.balance_of(USDC, buyer.address) == 0
    sent = await chain.rpc("eth_getTransactionByHash", [settled["transaction"]])
    assert to_checksum_address(sent["to"]) == MULTICALL3


async def test_a_merchant_is_its_own_facilitator(chain: LocalChain, served: Served) -> None:
    """A merchant's server whose facilitator is an object of its own, settling through Bruno's
    REST API: its buyers pay the merchant's own wallet, which holds no ETH and none of the
    token. A buyer's payment and the fee the merchant signs for it land in one transaction,
    Multicall3's: the wallet gains the price less the fee, Bruno's payee the fee, within the
    most the merchant set, and the wallet still holds no ETH. The buyer is told the
    transaction."""
    merchant = fresh_client("a merchant that is its own facilitator")
    buyer = fresh_client("a buyer of a merchant that is its own facilitator")
    await chain.mint(USDC, buyer.address, PRICE)
    before = await chain.balance_of(USDC, served.payee)
    port = free_port()

    async with serving(
        {
            "BRUNO_URL": str(served.http.base_url).rstrip("/"),
            "CHAIN": str(served.chain_id),
            "PRIVATE_KEY": "0x" + merchant.key.hex(),
            "TOKEN": USDC.address,
            "TOKEN_NAME": USDC_DOMAIN.name,
            "TOKEN_VERSION": USDC_DOMAIN.version,
            "AMOUNT": str(PRICE),
            "MAX_FEE": str(MAX_FEE),
            "PORT": str(port),
            "MAX_TIMEOUT_SECONDS": await valid_seconds(served),
        },
        script="x402-own-facilitator.ts",
    ) as serving_merchant:
        listening = await said(serving_merchant, START_SECONDS)
        status, out, err = await run_script(
            buying(served, buyer, port), SCRIPT_SECONDS, served.land, script="facilitator-buyer.ts"
        )
        assert status == 0, f"{out}\n{err}\n{''.join(serving_merchant.printed)}"
        told = await said(serving_merchant, TOLD_SECONDS)

    assert listening["payTo"] == merchant.address
    bought = json.loads(out.strip().splitlines()[-1])
    assert bought["status"] == 200, bought
    settled = bought["settled"]
    assert settled["success"] is True, settled
    assert settled["payer"] == buyer.address
    assert told["transaction"] == settled["transaction"]
    fee = int(told["fee"])
    assert 0 < fee <= MAX_FEE
    assert await chain.balance_of(USDC, merchant.address) == PRICE - fee
    assert await chain.balance_of(USDC, served.payee) - before == fee
    assert await chain.balance_of(USDC, buyer.address) == 0
    assert await chain.eth_balance(merchant.address) == 0
    sent = await chain.rpc("eth_getTransactionByHash", [settled["transaction"]])
    assert to_checksum_address(sent["to"]) == MULTICALL3
