// x402 scheme "exact-vault" for Stellar.
//
// The stock x402 "exact" scheme on Stellar settles as a SEP-41
// `transfer(from = buyer, to = seller, amount)`: the buyer signs an auth
// entry and the facilitator submits it. That means the buyer's own wallet
// holds the money and nothing limits what a buggy or manipulated agent can
// spend.
//
// exact-vault keeps the x402 v2 wire protocol (402 + PAYMENT-REQUIRED,
// PAYMENT-SIGNATURE, PAYMENT-RESPONSE, facilitator /verify + /settle) and
// the same auth-entry payload shape, but the authorized invocation is
//
//   vault.spend(seller, listing, amount)
//
// instead of a raw token transfer. The funds sit in the policy vault
// contract; the agent's signature only authorizes that one spend call, and
// the vault itself enforces the owner's policy on-chain at settlement:
// per-call cap, daily cap, (seller, listing) allowlist, expiry. A payment
// outside the policy fails simulation at the facilitator and would fail
// on-chain if submitted anyway — the gateway never releases data for it.
//
// PaymentRequirements for this scheme:
//   scheme  "exact-vault"
//   network "stellar:testnet" (CAIP-2)
//   asset   token SAC contract id the vault holds
//   amount  exact price in the token's smallest unit
//   payTo   seller address
//   extra   { vault: <vault contract id>, listing: <listing id>,
//             areFeesSponsored: true }
//
// Payload: { transaction: <base64 XDR> } — a transaction whose single
// operation invokes vault.spend with the agent's signed auth entry, exactly
// like the exact scheme's payload. The facilitator rebuilds it under its
// own account (fee sponsorship) and submits.

import {
  Address,
  BASE_FEE,
  Operation,
  Transaction,
  TransactionBuilder,
  contract,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import {
  getNetworkPassphrase,
  getRpcUrl,
  isStellarNetwork,
  validateStellarAssetAddress,
  validateStellarDestinationAddress,
} from "@x402/stellar";
import { convertToTokenAmount, parseMoney } from "@x402/core/utils";

export const VAULT_SCHEME = "exact-vault";
const SUPPORTED_X402_VERSION = 2;
const ESTIMATED_LEDGER_SECONDS = 5;
// Safety ceiling for the settlement fee the facilitator sponsors.
const DEFAULT_MAX_TRANSACTION_FEE_STROOPS = 200_000;
const SIGNATURE_EXPIRATION_LEDGER_TOLERANCE = 2;

// Vault contract error codes (src/lib.rs), for readable rejection reasons.
const VAULT_ERRORS = {
  3: "InvalidAmount",
  5: "PolicyExpired",
  6: "PerCallCapExceeded",
  7: "DailyCapExceeded",
  8: "NotAllowlisted",
  9: "InsufficientVaultBalance",
};

export function describeVaultError(simulationError) {
  const match = /Error\(Contract, #(\d+)\)/.exec(simulationError ?? "");
  if (match && VAULT_ERRORS[match[1]]) {
    return `vault policy rejected the spend: ${VAULT_ERRORS[match[1]]} (Error(Contract, #${match[1]}))`;
  }
  return simulationError ?? "simulation failed";
}

function rpcServer(network, rpcUrl) {
  return new rpc.Server(rpcUrl ?? getRpcUrl(network), {
    allowHttp: network === "stellar:testnet",
  });
}

function spendArgs(requirements) {
  return [
    nativeToScVal(requirements.payTo, { type: "address" }),
    nativeToScVal(requirements.extra.listing, { type: "string" }),
    nativeToScVal(BigInt(requirements.amount), { type: "i128" }),
  ];
}

function validateRequirements(requirements) {
  if (requirements.scheme !== VAULT_SCHEME) {
    throw new Error(`Unsupported scheme: ${requirements.scheme}`);
  }
  if (!isStellarNetwork(requirements.network)) {
    throw new Error(`Unsupported Stellar network: ${requirements.network}`);
  }
  if (!validateStellarDestinationAddress(requirements.payTo)) {
    throw new Error(`Invalid seller address: ${requirements.payTo}`);
  }
  if (!validateStellarAssetAddress(requirements.asset)) {
    throw new Error(`Invalid asset address: ${requirements.asset}`);
  }
  if (!validateStellarAssetAddress(requirements.extra?.vault ?? "")) {
    throw new Error(`Invalid vault address: ${requirements.extra?.vault}`);
  }
  if (typeof requirements.extra?.listing !== "string" || !requirements.extra.listing) {
    throw new Error("extra.listing is required");
  }
  if (!/^\d+$/.test(requirements.amount) || BigInt(requirements.amount) <= 0n) {
    throw new Error(`Invalid amount: ${requirements.amount}`);
  }
}

// ---------------------------------------------------------------------------
// Client (buyer agent)
// ---------------------------------------------------------------------------

export class ExactVaultClientScheme {
  scheme = VAULT_SCHEME;

  /** @param signer SEP-43 signer for the agent key (see createEd25519Signer) */
  constructor(signer, { rpcUrl } = {}) {
    this.signer = signer;
    this.rpcUrl = rpcUrl;
  }

  async createPaymentPayload(x402Version, requirements) {
    validateRequirements(requirements);
    const { network, maxTimeoutSeconds } = requirements;
    const networkPassphrase = getNetworkPassphrase(network);
    const rpcUrl = this.rpcUrl ?? getRpcUrl(network);
    const server = rpcServer(network, rpcUrl);

    const { sequence: currentLedger } = await server.getLatestLedger();
    const maxLedger =
      currentLedger + Math.ceil(maxTimeoutSeconds / ESTIMATED_LEDGER_SECONDS);

    const tx = await contract.AssembledTransaction.build({
      contractId: requirements.extra.vault,
      method: "spend",
      args: spendArgs(requirements),
      networkPassphrase,
      rpcUrl,
      parseResultXdr: (result) => result,
    });
    if (Api.isSimulationError(tx.simulation)) {
      // The vault already said no. Surface its reason instead of signing a
      // payment that cannot settle.
      throw new Error(describeVaultError(tx.simulation.error));
    }

    const missing = tx.needsNonInvokerSigningBy();
    if (missing.length !== 1 || missing[0] !== this.signer.address) {
      throw new Error(
        `Expected to sign with [${this.signer.address}], but got [${missing.join(", ")}]`,
      );
    }
    await tx.signAuthEntries({
      address: this.signer.address,
      signAuthEntry: this.signer.signAuthEntry,
      expiration: maxLedger,
    });

    await tx.simulate();
    if (Api.isSimulationError(tx.simulation)) {
      throw new Error(describeVaultError(tx.simulation.error));
    }
    const stillMissing = tx.needsNonInvokerSigningBy();
    if (stillMissing.length > 0) {
      throw new Error(`unexpected signer(s) required: [${stillMissing.join(", ")}]`);
    }

    return { x402Version, payload: { transaction: tx.built.toXDR() } };
  }
}

// ---------------------------------------------------------------------------
// Facilitator (verifies + settles; sponsors the transaction fee)
// ---------------------------------------------------------------------------

function invalid(reason, payer, message) {
  return { isValid: false, invalidReason: reason, payer, invalidMessage: message };
}

export class ExactVaultFacilitatorScheme {
  scheme = VAULT_SCHEME;
  caipFamily = "stellar:*";

  /**
   * @param signers SEP-43 signers the facilitator settles with (fee sponsor)
   * @param options.rpcUrl custom Soroban RPC URL
   * @param options.maxTransactionFeeStroops fee ceiling for sponsored settles
   */
  constructor(signers, { rpcUrl, maxTransactionFeeStroops } = {}) {
    if (!signers?.length) throw new Error("At least one signer is required");
    this.signerMap = new Map(signers.map((s) => [s.address, s]));
    this.rpcUrl = rpcUrl;
    this.maxTransactionFeeStroops =
      maxTransactionFeeStroops ?? DEFAULT_MAX_TRANSACTION_FEE_STROOPS;
    this.inclusionFeeStroops = Number(BASE_FEE);
  }

  getExtra() {
    return { areFeesSponsored: true };
  }

  getSigners() {
    return [...this.signerMap.keys()];
  }

  async verify(payload, requirements) {
    return (await this._verify(payload, requirements)).response;
  }

  async settle(payload, requirements) {
    const network = requirements.network;
    let payer;
    let txHash = "";
    try {
      const { response: verifyResult, simResponse, transaction } =
        await this._verify(payload, requirements);
      payer = verifyResult.payer;
      if (!verifyResult.isValid || !simResponse) {
        return {
          success: false,
          network,
          transaction: "",
          errorReason: verifyResult.invalidReason ?? "verification_failed",
          errorMessage: verifyResult.invalidMessage,
          payer,
        };
      }

      const signer = [...this.signerMap.values()][0];
      const server = rpcServer(network, this.rpcUrl);
      const facilitatorAccount = await server.getAccount(signer.address);
      const rebuiltTx = new TransactionBuilder(facilitatorAccount, {
        fee: String(this.inclusionFeeStroops),
        networkPassphrase: getNetworkPassphrase(network),
        ledgerbounds: transaction.ledgerBounds,
        memo: transaction.memo,
        sorobanData: simResponse.transactionData.build(),
      })
        .setTimeout(requirements.maxTimeoutSeconds ?? 60)
        .addOperation(Operation.invokeHostFunction(transaction.operations[0]))
        .build();

      const { signedTxXdr, error: signError } = await signer.signTransaction(
        rebuiltTx.toXDR(),
        { networkPassphrase: getNetworkPassphrase(network) },
      );
      if (signError) {
        return {
          success: false,
          network,
          transaction: "",
          errorReason: "settle_exact_vault_signing_failed",
          payer,
        };
      }

      const txToSubmit = TransactionBuilder.fromXDR(
        signedTxXdr,
        getNetworkPassphrase(network),
      );
      const sent = await server.sendTransaction(txToSubmit);
      if (sent.status !== "PENDING") {
        return {
          success: false,
          network,
          transaction: "",
          errorReason: "settle_exact_vault_submission_failed",
          errorMessage: `Soroban RPC sendTransaction returned status ${sent.status}`,
          payer,
        };
      }
      txHash = sent.hash;

      for (let i = 0; i < 30; i++) {
        const result = await server.getTransaction(txHash);
        if (result.status === "SUCCESS") {
          return { success: true, transaction: txHash, network, payer };
        }
        if (result.status === "FAILED") {
          return {
            success: false,
            network,
            transaction: txHash,
            errorReason: "settle_exact_vault_transaction_failed",
            payer,
          };
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      return {
        success: false,
        network,
        transaction: txHash,
        errorReason: "settle_exact_vault_confirmation_timeout",
        payer,
      };
    } catch (error) {
      console.error("Unexpected settlement error:", error);
      return {
        success: false,
        network,
        transaction: txHash,
        errorReason: "unexpected_settle_error",
        errorMessage: String(error?.message ?? error),
        payer,
      };
    }
  }

  async _verify(payload, requirements) {
    let payer;
    try {
      if (payload.x402Version !== SUPPORTED_X402_VERSION) {
        return { response: invalid("invalid_x402_version") };
      }
      if (payload.accepted?.scheme !== VAULT_SCHEME || requirements.scheme !== VAULT_SCHEME) {
        return { response: invalid("unsupported_scheme") };
      }
      if (requirements.network !== payload.accepted.network) {
        return { response: invalid("network_mismatch") };
      }
      try {
        validateRequirements(requirements);
      } catch (error) {
        return { response: invalid("invalid_requirements", undefined, error.message) };
      }
      const networkPassphrase = getNetworkPassphrase(requirements.network);
      const server = rpcServer(requirements.network, this.rpcUrl);

      const stellarPayload = payload.payload;
      if (!stellarPayload || typeof stellarPayload.transaction !== "string") {
        return { response: invalid("invalid_exact_vault_payload_malformed") };
      }
      let transaction;
      try {
        transaction = new Transaction(stellarPayload.transaction, networkPassphrase);
      } catch {
        return { response: invalid("invalid_exact_vault_payload_malformed") };
      }
      if (transaction.operations.length !== 1) {
        return { response: invalid("invalid_exact_vault_payload_wrong_operation") };
      }
      const operation = transaction.operations[0];
      if (operation.type !== "invokeHostFunction") {
        return { response: invalid("invalid_exact_vault_payload_wrong_operation") };
      }
      if (
        this.signerMap.has(operation.source ?? "") ||
        this.signerMap.has(transaction.source)
      ) {
        return { response: invalid("invalid_exact_vault_payload_unsafe_source") };
      }

      const func = operation.func;
      if (!func || func.switch().name !== "hostFunctionTypeInvokeContract") {
        return { response: invalid("invalid_exact_vault_payload_wrong_operation") };
      }
      const invokeArgs = func.invokeContract();
      const contractAddress = Address.fromScAddress(
        invokeArgs.contractAddress(),
      ).toString();
      if (contractAddress !== requirements.extra.vault) {
        return { response: invalid("invalid_exact_vault_payload_wrong_vault") };
      }
      if (invokeArgs.functionName().toString() !== "spend") {
        return { response: invalid("invalid_exact_vault_payload_wrong_function") };
      }
      const args = invokeArgs.args();
      if (args.length !== 3) {
        return { response: invalid("invalid_exact_vault_payload_wrong_function") };
      }
      const seller = scValToNative(args[0]);
      const listing = scValToNative(args[1]);
      const amount = scValToNative(args[2]);
      if (seller !== requirements.payTo) {
        return { response: invalid("invalid_exact_vault_payload_wrong_recipient") };
      }
      if (listing !== requirements.extra.listing) {
        return { response: invalid("invalid_exact_vault_payload_wrong_listing") };
      }
      if (amount !== BigInt(requirements.amount)) {
        return { response: invalid("invalid_exact_vault_payload_wrong_amount") };
      }
      // The facilitator may also be the seller (this deployment). What must
      // never happen is the facilitator being the payer, checked below.

      // Auth entry: exactly the agent authorizing this spend call.
      const authCheck = this._checkAuthEntries(operation, requirements);
      if (authCheck.response) return authCheck;
      payer = authCheck.payer;
      if (this.signerMap.has(payer)) {
        return { response: invalid("invalid_exact_vault_payload_facilitator_is_payer", payer) };
      }

      // Simulate: this is where the vault enforces policy. A spend outside
      // the policy fails here with the vault's contract error, and would
      // fail identically if submitted on-chain.
      const simResponse = await server.simulateTransaction(transaction);
      if (!Api.isSimulationSuccess(simResponse)) {
        return {
          response: invalid(
            "vault_policy_rejected",
            payer,
            describeVaultError(simResponse.error),
          ),
        };
      }

      const settlementFee =
        parseInt(simResponse.minResourceFee, 10) + this.inclusionFeeStroops;
      if (settlementFee > this.maxTransactionFeeStroops) {
        return {
          response: invalid(
            "invalid_exact_vault_payload_fee_exceeds_maximum",
            payer,
            `simulation-derived fee ${settlementFee} stroops exceeds ceiling ${this.maxTransactionFeeStroops}`,
          ),
        };
      }

      const eventCheck = this._checkTransferEvent(simResponse.events, requirements, payer);
      if (eventCheck) return { response: eventCheck };

      const { sequence: currentLedger } = await server.getLatestLedger();
      const maxLedger =
        currentLedger +
        Math.ceil((requirements.maxTimeoutSeconds ?? 60) / ESTIMATED_LEDGER_SECONDS);
      if (
        authCheck.expirationLedger >
        maxLedger + SIGNATURE_EXPIRATION_LEDGER_TOLERANCE
      ) {
        return {
          response: invalid("invalid_exact_vault_signature_expiration_too_far", payer),
        };
      }

      return { response: { isValid: true, payer }, simResponse, transaction };
    } catch (error) {
      console.error("Unexpected verification error:", error);
      return { response: invalid("unexpected_verify_error", payer, String(error?.message ?? error)) };
    }
  }

  _checkAuthEntries(operation, requirements) {
    const entries = operation.auth ?? [];
    if (entries.length === 0) {
      return { response: invalid("invalid_exact_vault_payload_no_auth_entries") };
    }
    let payer;
    let expirationLedger;
    for (const entry of entries) {
      const credentials = entry.credentials();
      const type = credentials.switch().name;
      let addressCredentials;
      if (type === "sorobanCredentialsAddress") {
        addressCredentials = credentials.address();
      } else if (type === "sorobanCredentialsAddressV2") {
        addressCredentials = credentials.addressV2();
      } else {
        return { response: invalid("invalid_exact_vault_payload_unsupported_credential_type") };
      }
      const address = Address.fromScAddress(addressCredentials.address()).toString();
      const signature = addressCredentials.signature();
      if (signature.switch().name === "scvVoid") {
        return { response: invalid("invalid_exact_vault_payload_missing_agent_signature", address) };
      }
      const root = entry.rootInvocation();
      const rootFunc = root.function();
      if (rootFunc.switch().name !== "sorobanAuthorizedFunctionTypeContractFn") {
        return { response: invalid("invalid_exact_vault_payload_wrong_auth_function", address) };
      }
      const rootArgs = rootFunc.contractFn();
      const rootContract = Address.fromScAddress(rootArgs.contractAddress()).toString();
      if (
        rootContract !== requirements.extra.vault ||
        rootArgs.functionName().toString() !== "spend"
      ) {
        return { response: invalid("invalid_exact_vault_payload_wrong_auth_function", address) };
      }
      const rootCallArgs = rootArgs.args();
      if (
        rootCallArgs.length !== 3 ||
        scValToNative(rootCallArgs[0]) !== requirements.payTo ||
        scValToNative(rootCallArgs[1]) !== requirements.extra.listing ||
        scValToNative(rootCallArgs[2]) !== BigInt(requirements.amount)
      ) {
        return { response: invalid("invalid_exact_vault_payload_auth_args_mismatch", address) };
      }
      // Any sub-invocation the agent authorized must be exactly the vault's
      // token transfer to the seller — nothing else rides along.
      for (const sub of root.subInvocations()) {
        const subCheck = this._checkSubInvocation(sub, requirements);
        if (subCheck) return { response: subCheck };
      }
      if (payer && payer !== address) {
        return { response: invalid("invalid_exact_vault_payload_multiple_payers", address) };
      }
      payer = address;
      expirationLedger = addressCredentials.signatureExpirationLedger();
    }
    return { payer, expirationLedger };
  }

  _checkSubInvocation(invocation, requirements) {
    const func = invocation.function();
    if (func.switch().name !== "sorobanAuthorizedFunctionTypeContractFn") {
      return invalid("invalid_exact_vault_payload_unexpected_subinvocation");
    }
    const args = func.contractFn();
    const contractAddress = Address.fromScAddress(args.contractAddress()).toString();
    const callArgs = args.args();
    const ok =
      contractAddress === requirements.asset &&
      args.functionName().toString() === "transfer" &&
      callArgs.length === 3 &&
      scValToNative(callArgs[0]) === requirements.extra.vault &&
      scValToNative(callArgs[1]) === requirements.payTo &&
      scValToNative(callArgs[2]) === BigInt(requirements.amount);
    if (!ok) {
      return invalid("invalid_exact_vault_payload_unexpected_subinvocation");
    }
    for (const sub of invocation.subInvocations()) {
      const check = this._checkSubInvocation(sub, requirements);
      if (check) return check;
    }
    return undefined;
  }

  _checkTransferEvent(events, requirements, payer) {
    const transfers = [];
    for (const diagnosticEvent of events ?? []) {
      const event = diagnosticEvent.event();
      if (event.type().name !== "contract") continue;
      const body = event.body().v0();
      const topics = body.topics();
      if (topics.length < 3 || topics[0].switch().name !== "scvSymbol") continue;
      if (topics[0].sym().toString() !== "transfer") continue;
      const contractId = event.contractId();
      const eventContract = contractId
        ? Address.fromScAddress(
            xdr.ScAddress.scAddressTypeContract(contractId),
          ).toString()
        : undefined;
      transfers.push({
        contract: eventContract,
        from: scValToNative(topics[1]),
        to: scValToNative(topics[2]),
        amount: scValToNative(body.data()),
      });
    }
    if (transfers.length !== 1) {
      return invalid("invalid_exact_vault_payload_transfer_event_count", payer);
    }
    const [transfer] = transfers;
    if (
      transfer.contract !== requirements.asset ||
      transfer.from !== requirements.extra.vault ||
      transfer.to !== requirements.payTo ||
      transfer.amount !== BigInt(requirements.amount)
    ) {
      return invalid("invalid_exact_vault_payload_transfer_event_mismatch", payer);
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Resource server
// ---------------------------------------------------------------------------

export class ExactVaultServerScheme {
  scheme = VAULT_SCHEME;
  defaultAssetTransferMethod = "default";
  paymentFlows = {
    default: { supported: ["authorization", "upfront"], default: "authorization" },
  };

  /**
   * @param options.vault vault contract id payments settle through
   * @param options.listing listing id sold by this server
   * @param options.asset token SAC contract id (7 decimals, dollar SACs)
   * @param options.decimals token decimals (default 7)
   */
  constructor({ vault, listing, asset, decimals = 7 }) {
    this.vault = vault;
    this.listing = listing;
    this.asset = asset;
    this.decimals = decimals;
  }

  getAssetDecimals() {
    return this.decimals;
  }

  async parsePrice(price) {
    if (typeof price === "object" && price !== null && "amount" in price) {
      return {
        amount: price.amount,
        asset: price.asset ?? this.asset,
        extra: { vault: this.vault, listing: this.listing, ...(price.extra ?? {}) },
      };
    }
    const { amount } = parseMoney(price);
    return {
      amount: convertToTokenAmount(amount, this.decimals),
      asset: this.asset,
      extra: { vault: this.vault, listing: this.listing },
    };
  }

  enhancePaymentRequirements(requirements, supportedKind) {
    const areFeesSponsored = supportedKind.extra?.areFeesSponsored;
    return Promise.resolve({
      ...requirements,
      extra: {
        ...requirements.extra,
        vault: this.vault,
        listing: this.listing,
        ...(typeof areFeesSponsored === "boolean" && { areFeesSponsored }),
      },
    });
  }
}
