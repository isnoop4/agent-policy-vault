// Buyer agent: buys the gateway's listing over x402.
//
// The agent holds only its own key. It never touches vault funds directly:
// it signs an auth entry for one vault.spend(seller, listing, amount) call,
// and the vault decides on-chain whether that spend is inside the owner's
// policy. If it is not, no payment settles and no data is released.
//
// Run:  AGENT_SECRET=S... npm run agent [gateway-url]

import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";

import { config, requireSecret } from "./config.mjs";
import { ExactVaultClientScheme } from "./vault-scheme.mjs";

const gatewayUrl = process.argv[2] ?? `http://127.0.0.1:${config.port}`;
const signer = createEd25519Signer(requireSecret("AGENT_SECRET"), config.network);

const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [
    {
      network: config.network,
      client: new ExactVaultClientScheme(signer, { rpcUrl: config.rpcUrl }),
    },
  ],
  // The vault's token is not a default x402 asset, so opt it in explicitly
  // with a per-payment cap (0.10 dollars, matching the demo policy). The
  // vault enforces the real policy on-chain; this is client-side hygiene.
  spendControls: {
    allowedAssets: [
      { network: config.network, asset: config.asset, maxAmountPerPayment: "1000000" },
    ],
  },
});

const response = await fetchWithPayment(`${gatewayUrl}/api/price-feed`);
console.log(`HTTP ${response.status}`);
const paymentResponse = response.headers.get("PAYMENT-RESPONSE");
if (paymentResponse) {
  const settled = decodePaymentResponseHeader(paymentResponse);
  console.log(`settled: ${JSON.stringify(settled)}`);
  if (settled.transaction) {
    console.log(
      `https://stellar.expert/explorer/testnet/tx/${settled.transaction}`,
    );
  }
}
console.log(JSON.stringify(await response.json(), null, 2));
process.exit(response.ok ? 0 : 1);
