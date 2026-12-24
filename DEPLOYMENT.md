# Testnet deployment & proof transactions

Deployed 2026-12-23. Network: Stellar testnet.
Explorer: https://stellar.expert/explorer/testnet

## Contracts

| Contract | ID |
| --- | --- |
| Policy vault | `CBBQUSOIIZ2ZUZYCX4FSRI3N43FBGXT3OZROTPKSMARORJKGVIW6JKUR` |
| TUSD test dollar (SAC) | `CBV6FJM63O4EZPJZN4GTKAAEXBY2WUZZUKZ6JONWQS3LYRXIJEOHIEMN` |

TUSD is a self-issued test asset (`TUSD:GDZMRQ5JF4DSX5KZULRTH4ZPEBOPRLYVOMBWTZ32FBSORUXFWJSKU37Y`,
7 decimals like USDC/PYUSD/USDY SACs) so the demo never touches real funds.
The vault is token-agnostic: point `initialize` at a dollar SAC to use it
with a real Stellar dollar.

## Accounts

| Role | Address |
| --- | --- |
| Owner / deployer | `GAEQJPCRSYN4ARGZ2QNJR6APSE7P6R34E4KTY3D2XPB77O5X732YKTOU` |
| Agent | `GCHW3O4YWRMT7FIVTLJEDFIXWYLBUER3WIL7URHOOFXG5KCWNLF5HWRB` |
| Seller (`price-feed`) | `GBDQUTE5JQC23FYLVLVWVJNAFY2MWSTQZWN5HCSYK7JXTTDCMV2HCA32` |

## Policy used for the proofs

- Per-call cap: `1_000_000` (0.10 TUSD)
- Daily cap: `2_500_000` (0.25 TUSD)
- Expiry: `1798597964` (2026-12-30T02:32:44Z)
- Allowlist: seller above, listing `price-feed`
- Vault funded with 10 TUSD

## Transactions

Setup:

- TUSD SAC deploy: `20d4a73e8c1ec3da6a4fa561aa798304a9741568e56ab6752f7a92ea7ff7ac7a`
- Mint 100 TUSD to owner: `314a3863b6f4137352fcb2e603d668982b383b28aaadc2129bb200981c3218b1`
- Vault deploy: `093e5bf5bb1844e50499cdd7cc69fdb09390b979482cfeb6120d1a2afaf9d728`
- `initialize`: `d4c8669dd7f81b8d9d06dc7ae965e980699f4a36e0457a6fcad53a0157d21107`
- `deposit` 10 TUSD: `1c5f5705875747967c0a33485d5c22943615593442e45d7b931e8aebe8024b0c`
- `set_policy`: `d93bb8f9a1f578504b5750e025c50f6c312a3bfa820a2975174be78d16a72dbf`

Proofs (agent calling `spend`):

- ✅ Allowed — 0.04 TUSD to allowlisted seller for `price-feed`:
  `bff16efabd5e370257b40347639860f75e6ff79d61b6c5137ab446cf461d8c11`
- ❌ Rejected — 0.1000001 TUSD, over the per-call cap
  (`Error(Contract, #6)` PerCallCapExceeded):
  `e8d710e2413c10ba5aebe10b5bad94142baf75564c18175f5b93dccaec25501b`
- ❌ Rejected — 0.01 TUSD to a seller not on the allowlist
  (`Error(Contract, #8)` NotAllowlisted):
  `2a4a3907ce967725f50590d5c516cbaa45ffb9b541e0c9158c3b527c2cd6a843`
- ❌ Rejected — 0.01 TUSD after policy expiry was set in the past
  (`Error(Contract, #5)` PolicyExpired; policy restored afterwards in
  `80efe0fd5c4b54e0ee6a862b24972c6bfdeb639ffc346a61e0a4c31b4d6b19e7`):
  `0351bef3363d211c74a108603715f22afaedf601a65fb68dcff783478eef8900`

The rejected spends are real failed transactions on the ledger, submitted
with `scripts/prove-rejection.mjs` (the Stellar CLI stops at simulation
for a failing invoke, so the script borrows footprint/auth from a valid
simulation and submits the violating call for real).

After the proofs: vault balance 9.96 TUSD, spent today 0.04 TUSD, policy
restored to the values above.

## Gateway proofs (2026-12-24)

x402 gateway (`gateway/`, scheme `exact-vault`, listing `price-feed` at
0.04 TUSD) verified end-to-end on testnet. Settlement transactions are
`vault.spend` calls submitted by the facilitator/seller account (fee
sponsored); the agent only signs the spend auth entry.

- ✅ First paid call — HTTP 402 → agent pays → HTTP 200 + data:
  `76d6c884027596ff69c46b5fa5aa12507772e5f2e37dd74851479bfabae7e209`
  (vault 9.96 → 9.92 TUSD, seller 0.04 → 0.08 TUSD)
- ✅ Demo script run (`gateway/scripts/demo.mjs`, all checks PASS):
  paid call `42d2c537be6052b35d41eacadb8b4d67bbf5e79fbd7dd68621add39b354f8bdb`
  (vault 9.92 → 9.88 TUSD)
- ❌ Out-of-policy through the gateway: owner tightened the per-call cap
  to 0.01 TUSD (`dbbb0414538eeab4b9af5c68ff295da7dda0df476cd766f52f97e05f5503dff1`),
  the normal agent client was refused with `PerCallCapExceeded`, and a
  hand-signed hostile payload got HTTP 402 (`vault_policy_rejected` from
  facilitator simulation) with no data released and no balance change.
  Policy restored afterwards:
  `72e17c9ec105a1116b291cd21906bbaf6a4459b78738be382ef68c8f644966e2`

After the proofs: vault balance 9.88 TUSD, spent today 0.08 TUSD, policy
back to the values above. Note the hostile attempt was rejected at
facilitator simulation, so no failed settlement transaction exists for it;
the on-chain failed-transaction proofs are the direct `spend` rejections
from 2026-12-23 above.
