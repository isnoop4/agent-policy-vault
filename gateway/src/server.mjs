// Paid-API gateway: one listing, sold over x402, settled through the
// policy vault (scheme "exact-vault", see vault-scheme.mjs).
//
//   GET  /                  free: what is for sale and how payment works
//   GET  /demo              free: phone-friendly owner/agent demo page
//   GET  /api/price-feed    paid: 402 until a vault spend settles on-chain
//   GET  /api/vault-state   free: live vault policy/budget (for dashboards)
//   POST /facilitator/verify    x402 facilitator endpoint
//   POST /facilitator/settle    x402 facilitator endpoint
//   GET  /facilitator/supported x402 facilitator endpoint
//
// The facilitator runs in this process for the demo, but it is a separate
// x402 role reached over HTTP (HTTPFacilitatorClient): it holds only the
// seller/fee-sponsor key, never the agent key, and it cannot move vault
// funds beyond the one spend the agent signed and the policy allows.
//
// Run:  FACILITATOR_SECRET=S... npm start

import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import {
  Contract,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

import { config, requireSecret } from "./config.mjs";
import {
  VAULT_SCHEME,
  ExactVaultFacilitatorScheme,
  ExactVaultServerScheme,
} from "./vault-scheme.mjs";

const facilitatorSigner = createEd25519Signer(
  requireSecret("FACILITATOR_SECRET"),
  config.network,
);
if (facilitatorSigner.address !== config.seller) {
  console.warn(
    `warning: facilitator ${facilitatorSigner.address} != seller ${config.seller}`,
  );
}

const facilitator = new x402Facilitator().register(
  config.network,
  new ExactVaultFacilitatorScheme([facilitatorSigner], { rpcUrl: config.rpcUrl }),
);

const app = express();
app.use(express.json());

// Demo page (static, no keys, read-only against /api/vault-state + 402 probe).
app.get("/demo", (_req, res) => {
  res.sendFile(new URL("../public/demo.html", import.meta.url).pathname);
});

// --- Facilitator endpoints -------------------------------------------------
app.get("/facilitator/supported", (_req, res) => {
  res.json(facilitator.getSupported());
});
app.post("/facilitator/verify", async (req, res) => {
  const { paymentPayload, paymentRequirements } = req.body ?? {};
  res.json(await facilitator.verify(paymentPayload, paymentRequirements));
});
app.post("/facilitator/settle", async (req, res) => {
  const { paymentPayload, paymentRequirements } = req.body ?? {};
  res.json(await facilitator.settle(paymentPayload, paymentRequirements));
});

// --- Free endpoints ----------------------------------------------------------
let ready = false;
app.get("/health", (_req, res) => res.json({ ok: true, ready }));

app.get("/", (_req, res) => {
  res.json({
    service: "agent-policy-vault gateway",
    network: config.network,
    listing: {
      id: config.listing,
      path: "/api/price-feed",
      price: config.price,
      description: "XLM/USD spot price, paid per call",
    },
    payment: {
      protocol: "x402",
      scheme: VAULT_SCHEME,
      vault: config.vault,
      asset: config.asset,
      payTo: config.seller,
      note: "Settlement is vault.spend(seller, listing, amount); the vault enforces the owner's spending policy on-chain.",
    },
  });
});

app.get("/api/vault-state", async (_req, res) => {
  try {
    const server = new rpc.Server(config.rpcUrl, {
      allowHttp: config.network === "stellar:testnet",
    });
    // Simulation only; the source account never signs or pays.
    const source = await server.getAccount(config.seller);
    const tx = new TransactionBuilder(source, {
      fee: "1000000",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(config.vault).call("get_state"))
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (!sim.result) throw new Error(sim.error ?? "simulation failed");
    const state = scValToNative(sim.result.retval);
    res.json(
      JSON.parse(
        JSON.stringify(state, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
      ),
    );
  } catch (error) {
    res.status(502).json({ error: String(error?.message ?? error) });
  }
});

// --- Paid listing -------------------------------------------------------------
async function priceFeed() {
  try {
    const response = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd",
      { signal: AbortSignal.timeout(4000) },
    );
    const body = await response.json();
    const usd = body?.stellar?.usd;
    if (typeof usd !== "number") throw new Error("unexpected upstream body");
    return { pair: "XLM/USD", price: usd, source: "coingecko", fetchedAt: new Date().toISOString() };
  } catch {
    // Honest fallback: labelled, never presented as live.
    return {
      pair: "XLM/USD",
      price: null,
      source: "unavailable (upstream fetch failed)",
      fetchedAt: new Date().toISOString(),
    };
  }
}

const resourceServer = new x402ResourceServer(
  new HTTPFacilitatorClient({
    url: `http://127.0.0.1:${config.port}/facilitator`,
  }),
).register(
  config.network,
  new ExactVaultServerScheme({
    vault: config.vault,
    listing: config.listing,
    asset: config.asset,
  }),
);

const routes = {
  "GET /api/price-feed": {
    accepts: [
      {
        scheme: VAULT_SCHEME,
        price: config.price,
        network: config.network,
        payTo: config.seller,
        maxTimeoutSeconds: config.maxTimeoutSeconds,
        extra: { vault: config.vault, listing: config.listing },
      },
    ],
    description: "XLM/USD spot price, paid per call through the policy vault",
    mimeType: "application/json",
  },
};

// The payment middleware syncs with the facilitator on creation, and the
// facilitator is this same process — so mount it once we are listening.
app.listen(config.port, () => {
  app.use(paymentMiddleware(routes, resourceServer));
  app.get("/api/price-feed", async (_req, res) => {
    res.json({ listing: config.listing, data: await priceFeed() });
  });
  ready = true;
  console.log(
    `gateway listening on http://127.0.0.1:${config.port} ` +
      `(listing ${config.listing} at ${config.price}, vault ${config.vault})`,
  );
});
