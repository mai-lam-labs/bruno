"""A user docs' script as an npm user runs it, in a container: one of npm-userops/, installed
by npm with the packed client in NPM_USEROPS_APP (make npm-e2e, make sepolia-userops), run by
Node in NODE_IMAGE on the host's network, so it reaches the relay and the node the test gives
it, and a test reaches a port it listens on."""

import asyncio
import os
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager

# the environment variable naming the installed project the scripts are run from
USEROPS = "NPM_USEROPS_APP"
# how often a waiting test lands a block on the local chain, while a script runs
LAND_SECONDS = 0.5


def _container(env: dict[str, str], script: str) -> list[str]:
    """The command running `script` with `env` in a container of its own. Docker's init is
    the container's first process, so a signal sent to it ends Node, which as the first
    process would ignore one it doesn't handle."""
    names = [arg for name, value in env.items() for arg in ("-e", f"{name}={value}")]
    return [
        "docker",
        "run",
        "--rm",
        "--init",
        "--network=host",
        f"--user={os.getuid()}:{os.getgid()}",
        "-v",
        f"{os.environ[USEROPS]}:/app:ro",
        "-w",
        "/app",
        *names,
        os.environ["NODE_IMAGE"],
        "node",
        script,
    ]


async def run_script(
    env: dict[str, str],
    seconds: float,
    land: Callable[[], Awaitable[object]] | None = None,
    *,
    script: str,
) -> tuple[int, str, str]:
    """`script` run with `env`, for at most `seconds`, its container's start included: its exit
    status, output and errors. `land`, if given, lands a block each LAND_SECONDS while it runs
    (a local chain, whose blocks come only when asked)."""
    node = await asyncio.create_subprocess_exec(
        *_container(env, script),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    running = asyncio.create_task(node.communicate())
    try:
        async with asyncio.timeout(seconds):
            while not running.done():
                if land is not None:
                    await land()
                await asyncio.wait({running}, timeout=LAND_SECONDS)
    finally:
        if node.returncode is None:
            node.terminate()  # docker passes it on to the container, which --rm removes
    out, err = await running
    assert node.returncode is not None
    return node.returncode, out.decode(), err.decode()


class Serving:
    """A script that serves, while it runs: what it prints, a line at a time."""

    def __init__(self, out: asyncio.StreamReader) -> None:
        self._out = out
        self.printed: list[str] = []

    async def line(self, seconds: float) -> str:
        """Its next line of output, its errors' among them, waited for `seconds` at most. An
        AssertionError with all it has printed, if none comes or it has exited."""
        try:
            async with asyncio.timeout(seconds):
                line = (await self._out.readline()).decode()
        except TimeoutError:
            line = ""
        assert line, f"the script printed nothing more: {''.join(self.printed)}"
        self.printed.append(line)
        return line


@asynccontextmanager
async def serving(env: dict[str, str], *, script: str) -> AsyncGenerator[Serving]:
    """`script` run with `env` until the block is left, then ended: a server, read as it
    prints."""
    node = await asyncio.create_subprocess_exec(
        *_container(env, script),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    assert node.stdout is not None
    try:
        yield Serving(node.stdout)
    finally:
        if node.returncode is None:
            node.terminate()
        await node.wait()
