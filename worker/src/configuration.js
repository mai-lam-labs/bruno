/**
 * The configuration's text: JSON ({"chains": {...}}, as the Python relay's). Kept out of the
 * bundle (make worker-build), it's uploaded beside it: deploy.ts uploads the deployed
 * configuration as this module, and workerd runs the tests with this one, the chain the root
 * lists with the payee the tests configure (anvil's account 8), and its tokens' symbols and
 * decimals, as the tests' own configuration states them (bruno/tests/served.py): a facilitator
 * URL's terms are read against these, before any chain's object is asked. The tests configure
 * the rest of each chain through the hooks.
 */
export default JSON.stringify({
  chains: {
    "31337": {
      payee: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
      tokens: [
        { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", decimals: 6 },
        { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT", decimals: 6 },
        { address: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" },
        { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", symbol: "WETH", decimals: 18 },
      ],
    },
  },
});
