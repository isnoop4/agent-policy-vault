// Unit tests that need no network: price parsing and the facilitator's
// payload checks that run before simulation. On-chain behaviour is covered
// by scripts/demo.mjs against testnet and by the vault's Rust tests.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";
import { createEd25519Signer } from "@x402/stellar";

import {
  VAULT_SCHEME,
  ExactVaultClientScheme,
  ExactVaultFacilitatorScheme,
  ExactVaultServerScheme,
  describeVaultError,
} from "../src/vault-scheme.mjs";

const VAULT = "CBBQUSOIIZ2ZUZYCX4FSRI3N43FBGXT3OZROTPKSMARORJKGVIW6JKUR";
const ASSET = "CBV6FJM63O4EZPJZN4GTKAAEXBY2WUZZUKZ6JONWQS3LYRXIJEOHIEMN";
const SELLER = "GBDQUTE5JQC23FYLVLVWVJNAFY2MWSTQZWN5HCSYK7JXTTDCMV2HCA32";

const requirements = {
  scheme: VAULT_SCHEME,
  network: "stellar:testnet",
  asset: ASSET,
  amount: "400000",
  payTo: SELLER,
  maxTimeoutSeconds: 120,
  extra: { vault: VAULT, listing: "price-feed", areFeesSponsored: true },
};

function spendPayload({ seller = SELLER, listing = "price-feed", amount = 400000n, vault = VAULT, fn = "spend" } = {}) {
  const source = new Account(Keypair.random().publicKey(), "0");
  const tx = new TransactionBuilder(source, {
    fee: "1000000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: vault,
        function: fn,
        args: [
          nativeToScVal(seller, { type: "address" }),
          nativeToScVal(listing, { type: "string" }),
          nativeToScVal(amount, { type: "i128" }),
        ],
        auth: [],
      }),
    )
    .setTimeout(120)
    .build();
  return {
    x402Version: 2,
    accepted: requirements,
    payload: { transaction: tx.toXDR() },
  };
}

function facilitator() {
  const signer = createEd25519Signer(Keypair.random().secret(), "stellar:testnet");
  return new ExactVaultFacilitatorScheme([signer], {
    rpcUrl: "http://127.0.0.1:9/unreachable",
  });
}

test("server scheme parses dollar price into token units with vault extra", async () => {
  const server = new ExactVaultServerScheme({
    vault: VAULT,
    listing: "price-feed",
    asset: ASSET,
  });
  const parsed = await server.parsePrice("$0.04", "stellar:testnet");
  assert.equal(parsed.amount, "400000");
  assert.equal(parsed.asset, ASSET);
  assert.deepEqual(parsed.extra, { vault: VAULT, listing: "price-feed" });

  const enhanced = await server.enhancePaymentRequirements(requirements, {
    extra: { areFeesSponsored: true },
  });
  assert.equal(enhanced.extra.vault, VAULT);
  assert.equal(enhanced.extra.areFeesSponsored, true);
});

test("facilitator rejects wrong amount before any network call", async () => {
  const result = await facilitator().verify(
    spendPayload({ amount: 2000000n }),
    requirements,
  );
  assert.equal(result.isValid, false);
  assert.equal(result.invalidReason, "invalid_exact_vault_payload_wrong_amount");
});

test("facilitator rejects wrong listing and wrong seller", async () => {
  const f = facilitator();
  const listing = await f.verify(spendPayload({ listing: "premium-feed" }), requirements);
  assert.equal(listing.invalidReason, "invalid_exact_vault_payload_wrong_listing");
  const seller = await f.verify(
    spendPayload({ seller: Keypair.random().publicKey() }),
    requirements,
  );
  assert.equal(seller.invalidReason, "invalid_exact_vault_payload_wrong_recipient");
});

test("facilitator rejects a spend on a different contract or function", async () => {
  const f = facilitator();
  // A different (valid) contract id: the asset contract.
  const wrongVault = await f.verify(spendPayload({ vault: ASSET }), requirements);
  assert.equal(wrongVault.invalidReason, "invalid_exact_vault_payload_wrong_vault");
  const wrongFn = await f.verify(spendPayload({ fn: "withdraw" }), requirements);
  assert.equal(wrongFn.invalidReason, "invalid_exact_vault_payload_wrong_function");
});

test("facilitator rejects unsigned payload (no agent auth entry)", async () => {
  const result = await facilitator().verify(spendPayload(), requirements);
  assert.equal(result.isValid, false);
  assert.equal(result.invalidReason, "invalid_exact_vault_payload_no_auth_entries");
});

test("client rejects non-vault requirements", async () => {
  const signer = createEd25519Signer(Keypair.random().secret(), "stellar:testnet");
  const client = new ExactVaultClientScheme(signer);
  await assert.rejects(
    client.createPaymentPayload(2, { ...requirements, scheme: "exact" }),
    /Unsupported scheme/,
  );
  await assert.rejects(
    client.createPaymentPayload(2, { ...requirements, extra: { listing: "price-feed" } }),
    /Invalid vault address/,
  );
});

test("vault error codes are described readably", () => {
  assert.match(describeVaultError("HostError: Error(Contract, #6)"), /PerCallCapExceeded/);
  assert.match(describeVaultError("Error(Contract, #8)"), /NotAllowlisted/);
  assert.equal(describeVaultError("boom"), "boom");
});
