// Submit a policy-violating spend for real, so the rejection exists as a
// failed transaction on the testnet ledger (the CLI stops at simulation,
// and a failed simulation returns no footprint to build a tx from).
//
// Trick: simulate a valid spend to obtain footprint/auth/resources, then
// build the violating spend with that Soroban data and submit it. The
// agent is the transaction source, so its require_auth is covered by the
// source-account credential, which does not bind the call arguments.
//
// Usage:
//   AGENT_SECRET=$(stellar keys secret vault-agent) \
//   node scripts/prove-rejection.mjs <seller> <listing> <amount>
// Requires the local RPC forwarder on 127.0.0.1:8899 (see TOOLCHAIN.md)
// and @stellar/stellar-sdk from ../x402-stack-test.
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../../x402-stack-test/package.json", import.meta.url)
);
const sdk = require("@stellar/stellar-sdk");

const VAULT = "CBBQUSOIIZ2ZUZYCX4FSRI3N43FBGXT3OZROTPKSMARORJKGVIW6JKUR";
const RPC = "http://127.0.0.1:8899";

const [seller, listing, amount] = process.argv.slice(2);
if (!seller || !listing || !amount || !process.env.AGENT_SECRET) {
  console.error(
    "usage: AGENT_SECRET=... node scripts/prove-rejection.mjs <seller> <listing> <amount>"
  );
  process.exit(2);
}
const agent = sdk.Keypair.fromSecret(process.env.AGENT_SECRET);
const server = new sdk.rpc.Server(RPC, { allowHttp: true });
const contract = new sdk.Contract(VAULT);

const simSeller = process.env.SIM_SELLER || seller;
const simListing = process.env.SIM_LISTING || listing;
function spendTx(account, amt, to = seller, what = listing) {
  return new sdk.TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: sdk.Networks.TESTNET,
  })
    .addOperation(
      contract.call(
        "spend",
        sdk.nativeToScVal(to, { type: "address" }),
        sdk.nativeToScVal(what, { type: "string" }),
        sdk.nativeToScVal(BigInt(amt), { type: "i128" })
      )
    )
    .setTimeout(120)
    .build();
}

// 1. Confirm the violating spend really is rejected in simulation.
let account = await server.getAccount(agent.publicKey());
const badSim = await server.simulateTransaction(spendTx(account, amount));
console.log("violating spend simulation:", badSim.error ?? "(no error)");
if (!badSim.error) {
  console.error("spend would succeed; not submitting");
  process.exit(1);
}

// 2. Simulate a valid 1-unit spend (never submitted) for footprint/auth.
account = await server.getAccount(agent.publicKey());
let goodSim = await server.simulateTransaction(spendTx(account, 1, simSeller, simListing));
let authEntries;
if (goodSim.error) {
  // No valid spend exists right now (e.g. policy expired). Borrow the
  // footprint from a get_state simulation (reads vault instance + token
  // balance: a superset of what spend touches before rejecting) and
  // build a source-account auth entry for the spend invocation.
  console.log("valid-spend sim unavailable, using get_state footprint");
  account = await server.getAccount(agent.publicKey());
  const stateTx = new sdk.TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: sdk.Networks.TESTNET,
  })
    .addOperation(contract.call("get_state"))
    .setTimeout(120)
    .build();
  goodSim = await server.simulateTransaction(stateTx);
  if (goodSim.error) {
    console.error("get_state simulation failed:", goodSim.error);
    process.exit(1);
  }
  const invocation = new sdk.xdr.SorobanAuthorizedInvocation({
    function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new sdk.xdr.InvokeContractArgs({
        contractAddress: new sdk.Address(VAULT).toScAddress(),
        functionName: "spend",
        args: [
          sdk.nativeToScVal(seller, { type: "address" }),
          sdk.nativeToScVal(listing, { type: "string" }),
          sdk.nativeToScVal(BigInt(amount), { type: "i128" }),
        ],
      })
    ),
    subInvocations: [],
  });
  authEntries = [
    new sdk.xdr.SorobanAuthorizationEntry({
      credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: invocation,
    }),
  ];
}

// 3. Build the violating spend with the valid simulation's Soroban data.
account = await server.getAccount(agent.publicKey());
const op = sdk.Operation.invokeContractFunction({
  contract: VAULT,
  function: "spend",
  args: [
    sdk.nativeToScVal(seller, { type: "address" }),
    sdk.nativeToScVal(listing, { type: "string" }),
    sdk.nativeToScVal(BigInt(amount), { type: "i128" }),
  ],
  auth: authEntries ?? goodSim.result?.auth ?? [],
});
const tx = new sdk.TransactionBuilder(account, {
  fee: "1000000",
  networkPassphrase: sdk.Networks.TESTNET,
  sorobanData: goodSim.transactionData.build(),
})
  .addOperation(op)
  .setTimeout(120)
  .build();
tx.sign(agent);

const sent = await server.sendTransaction(tx);
console.log("submitted:", sent.hash, sent.status, sent.errorResult ?? "");
for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  const res = await server.getTransaction(sent.hash);
  if (res.status !== "NOT_FOUND") {
    console.log("final status:", res.status);
    console.log(`https://stellar.expert/explorer/testnet/tx/${sent.hash}`);
    break;
  }
}
