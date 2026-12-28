# x402 gateway — paid API settled through the policy vault

One listing (`price-feed`, XLM/USD spot, $0.04 per call) sold over the
[x402](https://x402.org) protocol on Stellar testnet. Settlement is **not**
a raw token transfer from the buyer's wallet: it is a `vault.spend(...)`
call against the [policy vault](../README.md) in this repo, so the owner's
spending policy (per-call cap, daily cap, seller/listing allowlist, expiry)
is enforced on-chain at payment time. A payment outside the policy does
not settle and the data is not released.

## How it works

x402 v2 wire protocol, custom scheme **`exact-vault`** (see
[`src/vault-scheme.mjs`](src/vault-scheme.mjs) for the full rationale):

1. `GET /api/price-feed` without payment → `402` + `PAYMENT-REQUIRED`
   header: scheme `exact-vault`, amount `400000` (0.04 TUSD, 7 decimals),
   `payTo` = seller, `extra = { vault, listing, areFeesSponsored }`.
2. The agent client signs a Soroban auth entry authorizing exactly one
   `vault.spend(seller, "price-feed", 400000)` call and retries with
   `PAYMENT-SIGNATURE`. The agent key alone cannot move vault funds any
   other way.
3. The facilitator verifies the payload (invocation, args, auth entry,
   then simulation — where the vault enforces policy), rebuilds the
   transaction under its own account to sponsor the fee, and settles.
4. Only after settlement succeeds does the gateway return the data, with a
   `PAYMENT-RESPONSE` header carrying the transaction hash.

Roles and keys: the facilitator holds the seller/fee-sponsor key; the
agent holds only the agent key; the owner key is needed only to change
policy. No role can do another role's job.

## Run it (testnet)

```sh
npm install            # @x402/* 2.30.0, @stellar/stellar-sdk 16.4.1, express 5
FACILITATOR_SECRET=S... npm start        # gateway + facilitator on :4021
AGENT_SECRET=S... npm run agent          # buy the listing once
npm test                                 # offline unit tests
FACILITATOR_SECRET=S... AGENT_SECRET=S... OWNER_SECRET=S... npm run demo
```

Defaults point at the testnet deployment in [`../DEPLOYMENT.md`](../DEPLOYMENT.md);
override with `VAULT_CONTRACT`, `TOKEN_CONTRACT`, `SELLER_ADDRESS`,
`LISTING`, `PRICE`, `STELLAR_RPC_URL`, `PORT` (see `src/config.mjs` and
`.env.example`). Secrets come from the environment only. There is no
committed `package-lock.json`; direct dependencies are pinned exactly in
`package.json`, transitive versions resolve at install time.

### Running it yourself (judge path, your own testnet keys)

You do not need the demo deployment's keys. Note the gateway requires
`FACILITATOR_SECRET` at startup even for the read-only demo page and
`/api/vault-state`, so generate your own throwaway testnet keypair for
that role:

1. Generate three testnet keypairs (owner, agent, seller/facilitator)
   with the Stellar CLI (`stellar keys generate <name> --network testnet`)
   or any Stellar SDK, and fund each with Friendbot
   (`https://friendbot.stellar.org/?addr=<public-address>`) so the
   accounts exist on testnet. Testnet only — never use mainnet keys.
2. Read-only check against the demo deployment: start the gateway with
   your throwaway facilitator secret
   (`FACILITATOR_SECRET=S... npm start`). A warning that the facilitator
   address differs from the seller is expected in this mode; settlement
   would not work, but `GET /demo`, `GET /api/vault-state`, and the
   unpaid `GET /api/price-feed` → HTTP `402` probe all work read-only.
3. Full paid flow: deploy your own vault (`stellar contract build`, then
   deploy + `initialize(owner, agent, token)`, `deposit`, `set_policy`
   with your seller allowlisted for `price-feed`), then run the gateway
   with `FACILITATOR_SECRET` = your seller secret,
   `SELLER_ADDRESS` = your seller address, and `VAULT_CONTRACT` /
   `TOKEN_CONTRACT` pointing at your deployment. The facilitator address
   must equal `SELLER_ADDRESS` for settlement. Then
   `AGENT_SECRET=S... npm run agent` buys once, and the demo script
   (which also needs `OWNER_SECRET`) runs the full scenario.

The demo script runs the full scenario: unpaid → 402, agent pays inside
policy → 200 + on-chain settlement, owner tightens the per-call cap below
the price → both the normal agent client and a hand-signed hostile payload
are refused with no data released, then the policy is restored.

## Honest limits

- Testnet only; the token is a self-issued test dollar (TUSD SAC), not
  mainnet USDC. The scheme itself is token-agnostic: point the vault at a
  dollar SAC and set `TOKEN_CONTRACT`.
- One listing, one vault, one agent. The facilitator runs in the gateway
  process for the demo (reached over HTTP as a separate x402 role); in
  production it would be its own service.
- `exact-vault` is a custom scheme: generic x402 clients that only speak
  `exact` cannot pay this gateway yet. The client, facilitator, and server
  implementations are all in `src/vault-scheme.mjs`.
- Price data comes from CoinGecko's public API at request time; if the
  upstream fetch fails the response says so (`price: null`) instead of
  serving stale data as live.
- The demo page (`GET /demo`, `public/demo.html`) is read-only: it shows
  live policy from `/api/vault-state`, the listing and purchase flow, a
  free unpaid-402 probe, and links to the on-chain proof transactions.
  Actually paying needs the agent key, so purchases run from the agent
  client, never from the page.
