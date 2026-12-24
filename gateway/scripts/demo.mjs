// End-to-end demo against Stellar testnet.
//
//   FACILITATOR_SECRET=S... AGENT_SECRET=S... OWNER_SECRET=S... npm run demo
//
// Scenario:
//   1. Unpaid request            -> HTTP 402 with exact-vault requirements
//   2. Agent pays inside policy  -> HTTP 200 + data, settlement tx on-chain
//   3. Owner tightens the per-call cap below the listing price, then:
//      a. the normal agent client refuses (vault simulation says no)
//      b. a hostile client that signs anyway gets HTTP 402, no data —
//         the facilitator's simulation hits the vault's policy check
//      c. owner restores the original policy
// Step 3 needs OWNER_SECRET; without it the demo runs steps 1-2 and says so.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { Api, assembleTransaction } from "@stellar/stellar-sdk/rpc";
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import {
  decodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { createEd25519Signer } from "@x402/stellar";

import { config, requireSecret } from "../src/config.mjs";
import { ExactVaultClientScheme } from "../src/vault-scheme.mjs";

const PORT = Number(process.env.DEMO_PORT ?? 4022);
const BASE = `http://127.0.0.1:${PORT}`;
const server = new rpc.Server(config.rpcUrl, { allowHttp: true });

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

async function vaultState() {
  const res = await fetch(`${BASE}/api/vault-state`);
  return res.json();
}

function policyScVal(policy) {
  const entry = (e) =>
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: nativeToScVal("listing", { type: "symbol" }),
        val: nativeToScVal(e.listing, { type: "string" }),
      }),
      new xdr.ScMapEntry({
        key: nativeToScVal("seller", { type: "symbol" }),
        val: nativeToScVal(e.seller, { type: "address" }),
      }),
    ]);
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: nativeToScVal("allowlist", { type: "symbol" }),
      val: xdr.ScVal.scvVec(policy.allowlist.map(entry)),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("daily_cap", { type: "symbol" }),
      val: nativeToScVal(BigInt(policy.daily_cap), { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("expiry", { type: "symbol" }),
      val: nativeToScVal(BigInt(policy.expiry), { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("per_call_cap", { type: "symbol" }),
      val: nativeToScVal(BigInt(policy.per_call_cap), { type: "i128" }),
    }),
  ]);
}

async function ownerSetPolicy(ownerKeypair, policy) {
  const account = await server.getAccount(ownerKeypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: config.vault,
        function: "set_policy",
        args: [policyScVal(policy)],
        auth: [],
      }),
    )
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!Api.isSimulationSuccess(sim)) {
    throw new Error(`set_policy simulation failed: ${sim.error}`);
  }
  const assembled = assembleTransaction(tx, sim).build();
  assembled.sign(ownerKeypair);
  const sent = await server.sendTransaction(assembled);
  if (sent.status !== "PENDING") throw new Error(`set_policy send: ${sent.status}`);
  for (let i = 0; i < 30; i++) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === "SUCCESS") return sent.hash;
    if (result.status === "FAILED") throw new Error(`set_policy tx failed: ${sent.hash}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`set_policy tx not confirmed: ${sent.hash}`);
}

// A client that ignores policy entirely: signs the spend auth entry by hand
// and sends it straight to the gateway.
async function hostileAttempt(requirements, agentKeypair) {
  const { sequence } = await server.getLatestLedger();
  const expiration = sequence + 24;
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function:
      xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: nativeToScVal(config.vault, { type: "address" }).address(),
          functionName: "spend",
          args: [
            nativeToScVal(requirements.payTo, { type: "address" }),
            nativeToScVal(requirements.extra.listing, { type: "string" }),
            nativeToScVal(BigInt(requirements.amount), { type: "i128" }),
          ],
        }),
      ),
    subInvocations: [],
  });
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: nativeToScVal(agentKeypair.publicKey(), { type: "address" }).address(),
        nonce: xdr.Int64.fromString(String(Date.now())),
        signatureExpirationLedger: expiration,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });
  const signed = await authorizeEntry(
    unsigned,
    agentKeypair,
    expiration,
    Networks.TESTNET,
  );
  const tx = new TransactionBuilder(
    new Account(Keypair.random().publicKey(), "0"),
    { fee: "1000000", networkPassphrase: Networks.TESTNET },
  )
    .addOperation(
      Operation.invokeContractFunction({
        contract: config.vault,
        function: "spend",
        args: [
          nativeToScVal(requirements.payTo, { type: "address" }),
          nativeToScVal(requirements.extra.listing, { type: "string" }),
          nativeToScVal(BigInt(requirements.amount), { type: "i128" }),
        ],
        auth: [signed],
      }),
    )
    .setTimeout(120)
    .build();
  const payload = {
    x402Version: 2,
    accepted: requirements,
    payload: { transaction: tx.toXDR() },
  };
  return fetch(`${BASE}/api/price-feed`, {
    headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) },
  });
}

async function main() {
  requireSecret("FACILITATOR_SECRET");
  const agentSecret = requireSecret("AGENT_SECRET");
  const agentKeypair = Keypair.fromSecret(agentSecret);

  const gateway = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/server.mjs", import.meta.url))],
    { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] },
  );
  gateway.stdout.on("data", (d) => process.stdout.write(`[gateway] ${d}`));
  gateway.stderr.on("data", (d) => process.stderr.write(`[gateway] ${d}`));

  try {
    for (let i = 0; i < 50; i++) {
      try {
        const health = await (await fetch(`${BASE}/health`)).json();
        if (health.ready) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }

    console.log("\n== 1. Unpaid request ==");
    const unpaid = await fetch(`${BASE}/api/price-feed`);
    check("unpaid request returns 402", unpaid.status === 402, `HTTP ${unpaid.status}`);
    const required = decodePaymentRequiredHeader(
      unpaid.headers.get("PAYMENT-REQUIRED"),
    );
    const requirements = required.accepts[0];
    console.log(`   accepts: ${JSON.stringify(requirements)}`);
    check(
      "requirements are exact-vault for the listing",
      requirements.scheme === "exact-vault" &&
        requirements.extra.listing === config.listing &&
        requirements.extra.vault === config.vault,
    );

    console.log("\n== 2. Agent pays inside policy ==");
    const before = await vaultState();
    const signer = createEd25519Signer(agentSecret, config.network);
    const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
      schemes: [
        {
          network: config.network,
          client: new ExactVaultClientScheme(signer, { rpcUrl: config.rpcUrl }),
        },
      ],
      spendControls: {
        allowedAssets: [
          { network: config.network, asset: config.asset, maxAmountPerPayment: "1000000" },
        ],
      },
    });
    const paid = await fetchWithPayment(`${BASE}/api/price-feed`);
    const paidBody = await paid.json();
    check("paid request returns 200 with data", paid.status === 200 && !!paidBody.data,
      JSON.stringify(paidBody.data));
    const settled = decodePaymentResponseHeader(paid.headers.get("PAYMENT-RESPONSE"));
    check("settlement succeeded on-chain", settled.success === true,
      `tx ${settled.transaction}`);
    console.log(`   https://stellar.expert/explorer/testnet/tx/${settled.transaction}`);
    const after = await vaultState();
    check(
      "vault balance dropped by the price",
      BigInt(before.balance) - BigInt(after.balance) === BigInt(requirements.amount),
      `${before.balance} -> ${after.balance}`,
    );

    if (!process.env.OWNER_SECRET) {
      console.log("\n== 3. Out-of-policy attempt: SKIPPED (no OWNER_SECRET) ==");
      return;
    }

    console.log("\n== 3. Owner tightens cap below price; agent must be refused ==");
    const ownerKeypair = Keypair.fromSecret(process.env.OWNER_SECRET);
    const originalPolicy = after.policy;
    const tightened = { ...originalPolicy, per_call_cap: "100000" }; // 0.01 < 0.04
    try {
      const tightenTx = await ownerSetPolicy(ownerKeypair, tightened);
      console.log(`   policy tightened, tx ${tightenTx}`);

      let clientError;
      try {
        await fetchWithPayment(`${BASE}/api/price-feed`);
      } catch (error) {
        clientError = error;
      }
      check(
        "normal agent client is refused by vault policy",
        /PerCallCapExceeded/.test(String(clientError?.message ?? "")),
        String(clientError?.message ?? "no error").slice(0, 160),
      );

      const hostile = await hostileAttempt(requirements, agentKeypair);
      const hostileBody = await hostile.text();
      check(
        "hostile signed payload gets 402 and no data",
        hostile.status === 402 && !hostileBody.includes("XLM/USD"),
        `HTTP ${hostile.status} ${hostileBody.slice(0, 160)}`,
      );
      const hostileRequired = hostile.headers.get("PAYMENT-REQUIRED");
      if (hostileRequired) {
        const decoded = decodePaymentRequiredHeader(hostileRequired);
        console.log(`   gateway error: ${decoded.error ?? "(none)"}`);
      }
      const stateNow = await vaultState();
      check(
        "vault balance unchanged by refused attempts",
        stateNow.balance === after.balance,
        `${after.balance} -> ${stateNow.balance}`,
      );
    } finally {
      const restoreTx = await ownerSetPolicy(ownerKeypair, originalPolicy);
      console.log(`   policy restored, tx ${restoreTx}`);
      const restored = await vaultState();
      check(
        "policy restored",
        restored.policy.per_call_cap === originalPolicy.per_call_cap,
        `per_call_cap ${restored.policy.per_call_cap}`,
      );
    }
  } finally {
    gateway.kill();
  }
}

main()
  .then(() => {
    console.log(failures === 0 ? "\nDEMO OK" : `\nDEMO FAILED (${failures} checks)`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
