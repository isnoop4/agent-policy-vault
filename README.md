# Agent Policy Vault

A Soroban policy vault for buyer agents on Stellar.

**Problem.** Giving an AI agent a wallet key to buy API data means trusting
it with the whole balance. A buggy or manipulated agent can drain it in one
call.

**This vault.** The owner funds a Soroban contract and sets a spending
policy on-chain: a per-call cap, a daily cap, an allowlist of
(seller, listing) pairs, and an expiry. The agent's key can call `spend`,
but the vault itself rejects — on-chain, not in a gateway server — every
payment outside the policy. The owner can withdraw or rotate the agent key
at any time; the agent has no path to the funds except a policy-compliant
`spend`.

Amounts are in the token's smallest unit. For Stellar dollar SACs
(USDC/PYUSD/USDY, 7 decimals), `1_000_000` = 0.10 dollars.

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

Rejection errors: `PolicyExpired`, `PerCallCapExceeded`,
`DailyCapExceeded`, `NotAllowlisted`, `InvalidAmount`,
`InsufficientVaultBalance`.

## Build and test

Requirements: Rust with the `wasm32v1-none` target and the Stellar CLI.

```sh
cargo test            # unit tests: every policy rule, allowed + rejected
stellar contract build
```

## Testnet deployment

Deployer: `GAEQJPCRSYN4ARGZ2QNJR6APSE7P6R34E4KTY3D2XPB77O5X732YKTOU`

Contract ID and proof transactions are recorded in
[`DEPLOYMENT.md`](DEPLOYMENT.md) after each deploy, including one allowed
spend and the rejected spends (over per-call cap, unlisted seller, expired
policy) so anyone can verify enforcement on a block explorer.

## Paid-API gateway (x402)

[`gateway/`](gateway/README.md) sells one listing (`price-feed`, $0.04 per
call) over x402. Settlement is a `vault.spend` call (custom scheme
`exact-vault`), not a raw transfer from the agent's wallet, so the policy
above is enforced on-chain at payment time: unpaid requests get `402`,
in-policy payments settle and release the data, and out-of-policy payments
— including hand-signed hostile payloads — are refused with no data
released. `gateway/scripts/demo.mjs` runs that whole scenario on testnet.

## Honest limits (current state)

- Testnet only; the demo token is a test asset, not mainnet USDC.
- One owner, one agent, one token per vault instance.
- The daily cap resets at UTC midnight, not on a rolling window.
- The gateway sells one listing and speaks a custom x402 scheme
  (`exact-vault`); the demo page is a separate component being built next.
