# Agent Policy Vault — spending limits an AI agent cannot break

A Soroban vault that lets an AI agent buy paid APIs over x402, while the
contract itself rejects every payment outside the owner's policy.

**Problem.** Giving an AI agent a wallet key to buy API data means trusting
it with the whole balance. A buggy or manipulated agent can drain it in one
call.

**This vault.** The owner funds a Soroban contract and sets a spending
policy on-chain: a per-call cap, a daily cap, an allowlist of
(seller, listing) pairs, and an expiry. The agent's key can call `spend`,
but the vault itself — on-chain, not in a gateway server — rejects every
payment outside the policy with a specific error. The owner can withdraw
or rotate the agent key at any time; the agent has no path to the funds
except a policy-compliant `spend`.

Amounts are in the token's smallest unit. For Stellar dollar SACs
(USDC/PYUSD/USDY, 7 decimals), `1_000_000` = 0.10 dollars.

## Architecture

```
Owner ──set_policy / deposit / withdraw / set_agent──▶ Policy vault (Soroban)
Agent ──signs one vault.spend auth entry─────────────▶ Policy vault
                                                          │ policy check
                                                          ▼ on-chain
Gateway (x402) ──402 / 200 + data──▶ Agent        seller gets paid only
Facilitator ──submits settlement, sponsors fee only─▶ if every rule passes
```

- **Policy vault (Soroban, Rust).** Holds the funds and the policy, and is
  the only place enforcement happens. A payment that breaks any rule fails
  as a transaction, whoever submits it.
- **Paid-API gateway (x402, Node).** Sells one listing, `price-feed`
  (XLM/USD spot, 0.04 per call), using a custom x402 scheme,
  `exact-vault`: settlement is a `vault.spend(seller, listing, amount)`
  call, not a raw token transfer from the agent's wallet. Unpaid requests
  get HTTP `402`; in-policy payments settle and release the data;
  out-of-policy payments are refused and no data is released.
- **Facilitator.** Verifies the payment payload, simulates it (where the
  vault enforces policy), then submits the settlement under its own
  account to sponsor the fee. It only sponsors the fee — it cannot move
  vault funds, change policy, or pay a seller the policy does not allow.
- **Demo page.** The gateway serves a phone-friendly page at `GET /demo`:
  the owner view shows the live on-chain policy, vault balance, and spent
  today; the agent view shows the listing and the purchase flow. The page
  is read-only — actually paying needs the agent key, so purchases run
  from the agent client, never from the page.

## Contract interface

| Function | Who | What |
| --- | --- | --- |
| `initialize(owner, agent, token)` | owner, once | Sets owner/agent/token. Default policy denies everything. |
| `set_policy(policy)` | owner | `per_call_cap`, `daily_cap`, `expiry`, `allowlist` of `{seller, listing}`. |
| `set_agent(agent)` | owner | Rotates the agent key. |
| `deposit(amount)` | owner | Funds the vault. |
| `withdraw(amount)` | owner | Reclaims vault funds. |
| `spend(seller, listing, amount)` | agent | Pays only if every policy rule passes; otherwise the transaction fails with a specific error. |
| `get_state()` | anyone | Owner, agent, token, policy, spent today, vault balance. |

Rejection errors: `PolicyExpired` (#5), `PerCallCapExceeded` (#6),
`DailyCapExceeded`, `NotAllowlisted` (#8), `InvalidAmount`,
`InsufficientVaultBalance`.

## Build and test from a clean clone

Requirements: Rust with the `wasm32v1-none` target, the Stellar CLI, and
Node.js (gateway dependencies are pinned: `@x402/*` 2.30.0,
`@stellar/stellar-sdk` 16.4.1, `express` 5.3.0).

One command builds the contract and runs both test suites
(12 contract tests covering every policy rule, allowed and rejected;
7 gateway tests):

```sh
cargo test && stellar contract build && (cd gateway && npm install && npm test)
```

## Run the demo (testnet)

The gateway, agent client, and a scripted end-to-end demo live in
[`gateway/`](gateway/README.md); that README lists the exact start/agent/
demo commands and the environment variables each role needs. Secrets come
from the environment only and are never committed. In short:

1. Start the gateway (it also serves the demo page at `GET /demo`).
2. Open `/demo` to see the live policy, or probe the listing unpaid —
   `GET /api/price-feed` returns HTTP `402` with the `exact-vault`
   payment requirements, no keys needed.
3. Run the agent client to buy `price-feed` once (0.04): the payment
   settles through `vault.spend` and the gateway returns the data with
   the settlement transaction hash.
4. Run the demo script (`gateway/scripts/demo.mjs`) for the full
   scenario: unpaid → `402`, agent pays inside policy → `200` + data,
   owner tightens the per-call cap below the price → both the normal
   agent client and a hand-signed hostile payload are refused with no
   data released, then the policy is restored.

Running the paid flow needs your own testnet keys and a vault you own
(deploy the contract, fund it, set a policy), or the demo deployment
below for read-only verification. Testnet only — never use mainnet keys
or funds with this demo.

## Testnet deployment and proof transactions

Network: Stellar testnet. Explorer: https://stellar.expert/explorer/testnet

| Item | Value |
| --- | --- |
| Policy vault contract | `CBBQUSOIIZ2ZUZYCX4FSRI3N43FBGXT3OZROTPKSMARORJKGVIW6JKUR` |
| TUSD test dollar (SAC) | `CBV6FJM63O4EZPJZN4GTKAAEXBY2WUZZUKZ6JONWQS3LYRXIJEOHIEMN` |
| Owner / deployer | `GAEQJPCRSYN4ARGZ2QNJR6APSE7P6R34E4KTY3D2XPB77O5X732YKTOU` |
| Agent | `GCHW3O4YWRMT7FIVTLJEDFIXWYLBUER3WIL7URHOOFXG5KCWNLF5HWRB` |
| Seller (`price-feed`) | `GBDQUTE5JQC23FYLVLVWVJNAFY2MWSTQZWN5HCSYK7JXTTDCMV2HCA32` |

Demo policy: per-call cap 0.10 TUSD, daily cap 0.25 TUSD, allowlist =
the seller above for listing `price-feed`, expiry 2027-01-31 (extended
on 2026-12-30 so the demo stays live through judging; `set_policy` tx
[`bda73f58e0942c7a72b722ac357a0e6c26286f064c1125e2fc529d04410de596`](https://stellar.expert/explorer/testnet/tx/bda73f58e0942c7a72b722ac357a0e6c26286f064c1125e2fc529d04410de596)).
TUSD is a
self-issued test asset (7 decimals, like USDC/PYUSD/USDY SACs) so the
demo never touches real funds; the vault is token-agnostic — point
`initialize` at a dollar SAC to use it with a real Stellar dollar.

Proofs from the full end-to-end run on 2026-12-26 (each hash opens on the
explorer above as `…/tx/<hash>`):

- ✅ Paid API call inside policy — HTTP `402` → agent pays → HTTP `200` +
  data, vault 9.88 → 9.84 TUSD:
  [`37bb1dd8948d0a07c124f00fb862c55498476df6541f73b4b202f343d4c2efbc`](https://stellar.expert/explorer/testnet/tx/37bb1dd8948d0a07c124f00fb862c55498476df6541f73b4b202f343d4c2efbc)
- ❌ Rejected on-chain, over the per-call cap — 0.1000001 TUSD to the
  allowlisted seller, `Error(Contract, #6)` `PerCallCapExceeded`, a real
  FAILED transaction:
  [`af46f96e525a1e830346891a7c9fd77b6d124502eeb745613b5f1c6e79fcdd66`](https://stellar.expert/explorer/testnet/tx/af46f96e525a1e830346891a7c9fd77b6d124502eeb745613b5f1c6e79fcdd66)
- ❌ Rejected on-chain, seller not on the allowlist —
  `Error(Contract, #8)` `NotAllowlisted`, a real FAILED transaction:
  [`606e16f34f04ecbb06e5000f1e08041d92257f92ba09f57efa9afcfd3707116d`](https://stellar.expert/explorer/testnet/tx/606e16f34f04ecbb06e5000f1e08041d92257f92ba09f57efa9afcfd3707116d)
- ❌ Rejected on-chain, policy expired — `Error(Contract, #5)`
  `PolicyExpired`, a real FAILED transaction (policy restored afterwards):
  [`eda8ced484aeeae69bb3dca627d51be2405298165378a1bb9c11763824743b0d`](https://stellar.expert/explorer/testnet/tx/eda8ced484aeeae69bb3dca627d51be2405298165378a1bb9c11763824743b0d)

Earlier proofs (first allowed spend, first paid gateway call, setup
transactions) are recorded in [`DEPLOYMENT.md`](DEPLOYMENT.md).

## Honest limits (current state)

- **Testnet only**, and the demo token is a self-issued test dollar
  (TUSD), not mainnet USDC. No real funds are involved anywhere.
- **`exact-vault` is a custom x402 scheme.** Generic x402 clients that
  only speak the standard `exact` scheme cannot pay this gateway yet;
  the client, facilitator, and server implementations are in this repo.
- **Gateway-path rejection happens at facilitator simulation.** When an
  out-of-policy (including hand-signed hostile) payload reaches the
  gateway, it is refused with HTTP `402` before settlement, so no failed
  settlement transaction exists for that path. The on-chain
  failed-transaction proofs above are direct `spend` calls submitted to
  the ledger and rejected by the contract itself.
- One owner, one agent, one token, one listing per deployment. The
  facilitator runs alongside the gateway for the demo; in production it
  would be its own service.
- The daily cap resets at UTC midnight, not on a rolling window.
- Price data comes from a public price API at request time; if the
  upstream fetch fails, the response says so instead of serving stale
  data as live.
