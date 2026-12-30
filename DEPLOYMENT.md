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
- Expiry: `1798597964` (2026-12-30T02:32:44Z) during the proofs;
  extended 2026-12-30 to `1801439999` (2027-01-31T23:59:59Z), see
  "Policy expiry extension" at the end of this file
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

## Demo page (2026-12-25)

Phone-friendly owner/agent demo page served by the gateway at `GET /demo`
(live policy from `/api/vault-state`, price-feed payment flow, honest
limits). Verified HTTP 200, live policy read, unpaid 402; gateway tests
7/7. Local commit `094732d`.

## Full end-to-end + hostile run (2026-12-26)

The exact judge/video scenario, run fresh on testnet:

- ✅ Unpaid request → HTTP 402, `exact-vault` requirements for
  `price-feed` (0.04 TUSD).
- ✅ Agent pays inside policy → HTTP 200 + data (XLM/USD from
  CoinGecko), settlement tx
  `37bb1dd8948d0a07c124f00fb862c55498476df6541f73b4b202f343d4c2efbc`
  (vault 9.88 → 9.84 TUSD).
- ❌ Owner tightened per-call cap to 0.01 TUSD
  (`9959471d68c2bad9dbf1d66c14045047c105aeae4a20f7e188667f94301b3953`):
  normal agent client refused (`PerCallCapExceeded`, Error #6);
  hand-signed hostile payload got HTTP 402 `vault_policy_rejected`,
  no data, no balance change. That gateway rejection happens at
  facilitator simulation, so no failed settlement tx exists for it —
  the on-chain failed transactions are the direct `spend` proofs below.
  Policy restored:
  `a67f61cc652118898daa79c7c9c251629f664472c974d3ab149cc756bc839c54`.

Fresh on-chain rejection proofs (real FAILED transactions, same day):

- ❌ Over per-call cap — 0.1000001 TUSD to allowlisted seller
  (`Error(Contract, #6)` PerCallCapExceeded):
  `af46f96e525a1e830346891a7c9fd77b6d124502eeb745613b5f1c6e79fcdd66`
- ❌ Seller not on allowlist — 0.01 TUSD to the owner address
  (`Error(Contract, #8)` NotAllowlisted):
  `606e16f34f04ecbb06e5000f1e08041d92257f92ba09f57efa9afcfd3707116d`
- ❌ Expired policy — expiry set in the past
  (`f2c3926369e389a720d64efe56572c8f9554c625cff860d504b69454f48a6a04`),
  0.01 TUSD spend rejected (`Error(Contract, #5)` PolicyExpired):
  `eda8ced484aeeae69bb3dca627d51be2405298165378a1bb9c11763824743b0d`;
  policy restored to demo values:
  `3f1d00c741e6480d7deff1a41aa28f5a0dc0ca2dfc272af085da031192e8d091`

After the run: vault balance 9.84 TUSD, spent today 0.04 TUSD, policy
back to the demo values above (per-call 0.10, daily 0.25, expiry
2026-12-30). Contract tests 12/12, gateway tests 7/7.

## Policy expiry extension (2026-12-30)

The demo policy above expired 2026-12-30T02:32:44Z, before judging.
The owner extended it with the same caps and allowlist, expiry only
moved to `1801439999` (2027-01-31T23:59:59Z), so the deployment judges
read is live:

- `set_policy` (per-call 0.10, daily 0.25, expiry 2027-01-31,
  allowlist seller/`price-feed`):
  `bda73f58e0942c7a72b722ac357a0e6c26286f064c1125e2fc529d04410de596`

Verified with `get_state` after the transaction: expiry `1801439999`,
vault balance still 9.84 TUSD, spent today 0.
