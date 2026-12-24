// Gateway configuration. Defaults point at the testnet deployment recorded
// in ../DEPLOYMENT.md; every value can be overridden by environment so the
// same code runs against a fresh vault a judge deploys themselves.
//
// Secrets are read from the environment only, never from files in this repo:
//   FACILITATOR_SECRET  seller/facilitator key (sponsors settlement fees)
//   AGENT_SECRET        buyer-agent key (agent client + demo)
//   OWNER_SECRET        vault owner key (demo policy toggle only)

export const config = {
  network: process.env.X402_NETWORK ?? "stellar:testnet",
  rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
  port: Number(process.env.PORT ?? 4021),

  // Policy vault + the one listing sold through this gateway.
  vault:
    process.env.VAULT_CONTRACT ??
    "CBBQUSOIIZ2ZUZYCX4FSRI3N43FBGXT3OZROTPKSMARORJKGVIW6JKUR",
  // Token SAC the vault holds (TUSD test dollar, 7 decimals).
  asset:
    process.env.TOKEN_CONTRACT ??
    "CBV6FJM63O4EZPJZN4GTKAAEXBY2WUZZUKZ6JONWQS3LYRXIJEOHIEMN",
  seller:
    process.env.SELLER_ADDRESS ??
    "GBDQUTE5JQC23FYLVLVWVJNAFY2MWSTQZWN5HCSYK7JXTTDCMV2HCA32",
  listing: process.env.LISTING ?? "price-feed",
  // Price per call in dollars; must stay inside the vault policy caps.
  price: process.env.PRICE ?? "$0.04",
  maxTimeoutSeconds: Number(process.env.MAX_TIMEOUT_SECONDS ?? 120),
};

export function requireSecret(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`missing required environment variable ${name}`);
    process.exit(2);
  }
  return value;
}
