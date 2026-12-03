/**
 * `ERC8183JobOps` — headless job-lifecycle operations for a provider agent,
 * plus `fundedJobWatcher`, a signer-free polling loop that detects newly
 * funded jobs.
 *
 * Every write path (`submitResult`) and read path (`getJob`, `getResponse`,
 * `verifyJob`, `getPendingJobs`, `getSubmittedJobs`) returns a plain result
 * object instead of throwing, so a serving layer (HTTP handler, CLI, cron
 * job) can map `error_code` to its own protocol without unwrapping
 * exceptions. `error_code` values are stable, transport-neutral strings —
 * this module has no transport of its own.
 *
 * Retry contract: an error envelope carries `retryable: true` only for
 * transient failures (`chain_unavailable`, `internal_error`); its absence
 * means the failure is permanent and retrying cannot succeed.
 * Transaction-state exceptions are NOT retryable: a blind retry could
 * double-broadcast. They carry `tx_hash` so the caller can reconcile the
 * transaction explicitly.
 *
 * Seller verification is strict by default: a FUNDED job must contain a
 * provider-signed quote that was still valid at its indexed `JobFunded`
 * block. Altered or unsigned descriptions never reach fulfillment.
 *
 * Port of `python/bnbagent/erc8183/job_ops.py`.
 */

import { getAddress } from "viem";
import type { NetworkConfig } from "../config.js";
import { canonicalJson } from "../core/canonicalJson.js";
import { getEnv } from "../core/envUtil.js";
import {
  isRevertError,
  isTransientRpcError,
  rpcFailureCodes,
} from "../core/rpcError.js";
import { describeError } from "../core/txSender.js";
import {
  RelayRejectedError,
  RelaySubmissionUnverifiedError,
  RpcRangeLimitError,
  TransactionPendingError,
  isAltanaSubmitError,
} from "../errors.js";
import {
  type AssetId,
  type PaymentAsset,
  getAsset,
  getAssetByAddress,
  parseAssetId,
} from "../networks/assets.js";
import { LocalStorageProvider } from "../storage/localStorageProvider.js";
import type { StorageProvider } from "../storage/storageProvider.js";
import type { WalletProvider } from "../wallets/walletProvider.js";
import { ERC8183Client } from "./client.js";
import { ERC8183_ENV_PREFIX, resolveErc8183Network } from "./constants.js";
import { NegotiationHandler, parseJobDescription } from "./negotiation.js";
import {
  quoteContentError,
  signedContent,
  verifyQuoteSignature,
} from "./quoteVerify.js";
import { DeliverableManifest, SCHEMA_VERSION } from "./schema.js";
import { JobStatus, ZERO_ADDRESS } from "./types.js";

const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_MAX_METADATA_BYTES = 256 * 1024; // 256 KB

/** Strict decimal-integer literal (optional sign, digits only) — mirrors
 * what Python's `int(str)` accepts, rejecting forms `Number()` would
 * otherwise silently coerce (`"1e3"`, `"0x10"`, `"5.0"`, `""`). */
const INT_LITERAL_RE = /^[+-]?\d+$/;

function readIntEnv(key: string, defaultValue: number): number {
  const raw = getEnv(key, undefined, ERC8183_ENV_PREFIX);
  if (raw === undefined) {
    return defaultValue;
  }
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (
    !INT_LITERAL_RE.test(trimmed) ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    console.warn(
      `[ERC8183JobOps] ${ERC8183_ENV_PREFIX}${key}=${JSON.stringify(raw)} invalid, using default ${defaultValue}`,
    );
    return defaultValue;
  }
  return value;
}

function maxResponseBytes(): number {
  return readIntEnv("MAX_RESPONSE_BYTES", DEFAULT_MAX_RESPONSE_BYTES);
}

function maxMetadataBytes(): number {
  return readIntEnv("MAX_METADATA_BYTES", DEFAULT_MAX_METADATA_BYTES);
}

/** Plain exception message — mirrors Python's `str(exc)` (the top-level
 * message only; unlike {@link describeError}, this does NOT walk a `.cause`
 * chain). Used wherever this module classifies/redacts an exception's text,
 * so behavior matches the Python reference exactly. `describeError` is still
 * used for the informational console logging elsewhere in this module. */
function plainMessage(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

/** Preserve a revert selector without exposing RPC URLs or encoded arguments. */
function findRevertSelector(exc: unknown): string | undefined {
  const seen = new Set<object>();
  let current = exc;
  let reverted = false;
  while (
    current !== null &&
    typeof current === "object" &&
    !seen.has(current)
  ) {
    seen.add(current);
    const error = current as {
      message?: unknown;
      data?: unknown;
      cause?: unknown;
    };
    reverted ||=
      typeof error.message === "string" &&
      /\brevert(?:ed)?\b/i.test(error.message);
    if (
      reverted &&
      typeof error.data === "string" &&
      /^0x[0-9a-f]{8}(?:[0-9a-f]{64})*$/i.test(error.data)
    ) {
      return error.data.slice(0, 10).toLowerCase();
    }
    current = error.cause;
  }
  return undefined;
}

/** Full transient-keyword list used by {@link excErrorFields}. */
const TRANSIENT_ERROR_KEYWORDS = [
  "timeout",
  "connection",
  "network",
  "rpc",
  "429",
  "too many requests",
  "rate limit",
  "limit exceeded",
];

// ── Semantic error codes (transport-neutral) ──
//
// `error_code` values are stable machine-readable strings, NOT HTTP status
// codes — this module has no transport. A serving layer maps them to its
// own protocol's rejection.
export const ERR_BUDGET_TOO_LOW = "budget_too_low"; // budget < service_price
export const ERR_NOT_ASSIGNED = "not_assigned"; // job.provider != this agent
export const ERR_NOT_FOUND = "not_found"; // job / stored response missing
export const ERR_JOB_EXPIRED = "job_expired"; // past job.expiredAt
export const ERR_WRONG_STATUS = "wrong_status"; // job not in the required status
export const ERR_DESCRIPTION_INVALID = "description_invalid"; // malformed description (fail closed)
export const ERR_QUOTE_INVALID = "quote_invalid"; // missing, altered, expired-at-funding, or invalid provider quote
export const ERR_JOB_TOKEN_MISMATCH = "job_token_mismatch";
export const ERR_UNTRUSTED_ROUTING = "untrusted_routing";
export const ERR_SUBMIT_DEADLINE_PASSED = "submit_deadline_passed"; // past expiredAt - disputeWindow
export const ERR_PAYLOAD_TOO_LARGE = "payload_too_large"; // response/metadata size cap hit
export const ERR_METADATA_INVALID = "metadata_invalid"; // metadata not JSON-serializable (e.g. a bigint) — permanent
export const ERR_INTERNAL = "internal_error"; // unexpected failure (retryable)
export const ERR_CHAIN_UNAVAILABLE = "chain_unavailable"; // transient chain/RPC trouble (retryable)
export const ERR_ALTANA_CALLS_FAILED = "altana_calls_failed"; // terminal relay result for the submitted calls bundle
export const ERR_TX_PENDING = "tx_pending"; // tx broadcast but unconfirmed (NOT retryable)
export const ERR_TX_UNVERIFIED = "tx_unverified"; // relay hash not observed (NOT blindly retryable)
export const ERR_RELAY_REJECTED = "relay_rejected"; // relay refused the submission (retryable only when definite)

function untrustedRouting(error: string): OpResult {
  return { valid: false, error, error_code: ERR_UNTRUSTED_ROUTING };
}

/**
 * Safe `{ error, error_code }` fields for an exception.
 *
 * Transport errors are replaced by a generic message and any URL-shaped
 * token is redacted (RPC endpoints embed API keys in the path); other
 * messages (e.g. revert reasons) pass through. `error_code` is
 * `chain_unavailable` for transient chain/RPC trouble, `internal_error`
 * otherwise — both retryable. A raw JSON-RPC error code (e.g. `-32005`),
 * when present, rides along separately as `rpc_error_code` — never mixed
 * into `error_code`.
 *
 * Transaction-state exceptions are NOT retryable: a blind retry could risk a
 * double-broadcast. {@link TransactionPendingError} is reported as
 * `tx_pending`; {@link RelaySubmissionUnverifiedError} as `tx_unverified`.
 * Both carry `tx_hash` for explicit reconciliation.
 */
export function excErrorFields(exc: unknown): Record<string, unknown> {
  if (isAltanaSubmitError(exc)) {
    const callsId =
      typeof exc.callsId === "string" &&
      /^0x(?:[0-9a-f]{2})+$/i.test(exc.callsId)
        ? exc.callsId
        : undefined;
    const txHash =
      typeof exc.txHash === "string" && /^0x[0-9a-f]{64}$/i.test(exc.txHash)
        ? exc.txHash
        : undefined;
    const outcome = callsId || txHash ? exc.outcome : "unverified";
    const transport = rpcFailureCodes(exc);
    const code =
      outcome === "failed"
        ? ERR_ALTANA_CALLS_FAILED
        : outcome === "pending"
          ? ERR_TX_PENDING
          : ERR_TX_UNVERIFIED;
    return {
      error:
        outcome === "failed"
          ? "Altana submit failed"
          : "Altana submit requires reconciliation",
      error_code: code,
      retryable: false,
      ...(transport.status !== undefined
        ? { http_status: transport.status }
        : {}),
      ...(transport.code !== undefined
        ? { rpc_error_code: transport.code }
        : {}),
      ...(callsId ? { calls_id: callsId } : {}),
      ...(Number.isSafeInteger(exc.statusCode)
        ? { relay_status_code: exc.statusCode }
        : {}),
      ...(txHash ? { tx_hash: txHash } : {}),
    };
  }
  if (exc instanceof TransactionPendingError) {
    return {
      error: exc.message,
      error_code: ERR_TX_PENDING,
      retryable: false,
      tx_hash: exc.txHash,
    };
  }

  if (exc instanceof RelaySubmissionUnverifiedError) {
    return {
      error: exc.message,
      error_code: ERR_TX_UNVERIFIED,
      retryable: false,
      tx_hash: exc.txHash,
    };
  }

  if (exc instanceof RelayRejectedError) {
    // A definite rejection consumed no nonce, so a retry is safe. An
    // ambiguous (definite=false) failure may have entered the relay queue —
    // treat it like an unverified submission: no blind retry.
    return {
      error: exc.message,
      error_code: ERR_RELAY_REJECTED,
      retryable: exc.definite,
      ...(exc.rpcErrorCode !== undefined
        ? { rpc_error_code: exc.rpcErrorCode }
        : {}),
    };
  }

  let message: string;

  if (
    exc !== null &&
    typeof exc === "object" &&
    !(exc instanceof Error) &&
    "message" in exc
  ) {
    // A raw RPC-shaped payload: `{ code, message }` thrown directly rather
    // than wrapped in an Error instance — surface the inner message instead
    // of a dict-repr / "[object Object]".
    const payload = exc as { code?: unknown; message: unknown };
    message = String(payload.message);
  } else {
    // Mirrors Python's `else: message = str(exc)`.
    message = plainMessage(exc);
  }

  // Unlike `message`, `rpc_error_code` extraction is NOT limited to the
  // plain-object shape above: viem's `RpcRequestError` sets `.code` on an
  // `Error` instance (often nested in `.cause`), and `callWithRetry`
  // rethrows it unmodified — that is how every real RPC failure actually
  // arrives here.
  const rpcCode = rpcFailureCodes(exc).code;

  const lower = message.toLowerCase();
  let fields: Record<string, unknown>;
  if (TRANSIENT_ERROR_KEYWORDS.some((k) => lower.includes(k))) {
    fields = {
      error: "Temporary chain/RPC error",
      error_code: ERR_CHAIN_UNAVAILABLE,
      retryable: true,
    };
  } else {
    const redacted = message.replace(/\S+:\/\/\S+/g, "<redacted>");
    fields = { error: redacted, error_code: ERR_INTERNAL, retryable: true };
  }
  const selector = findRevertSelector(exc);
  if (selector !== undefined) {
    fields.error += ` (execution reverted: ${selector})`;
  }
  if (rpcCode !== undefined) {
    fields.rpc_error_code = rpcCode;
  }
  return fields;
}

/** Generic result bag returned by every `ERC8183JobOps` method. The
 * error-envelope wire keys stay `snake_case` (`error_code`, `tx_hash`,
 * `retryable`, `rpc_error_code`) so the failure shape survives JSON transport
 * unchanged; everything else is open-ended (`jobs`, `job`, `warnings`,
 * `deliverable`, ...).
 *
 * Note the two distinct tx-hash fields, on mutually exclusive branches:
 * `txHash` (camelCase, the declared member below) is the SUCCESS-path field,
 * set by `submitResult` on a successful `submit`. `tx_hash` (snake_case) is
 * the error-envelope field `excErrorFields` attaches on a
 * `TransactionPendingError` FAILURE; it is not a declared member and rides
 * the index signature. Don't collapse them — they carry different semantics
 * on different paths. */
export interface OpResult {
  success?: boolean;
  valid?: boolean;
  error?: string;
  error_code?: string;
  retryable?: boolean;
  txHash?: string;
  [key: string]: unknown;
}

/** Options accepted by {@link ERC8183JobOps.create}. */
export interface ERC8183JobOpsCreateOpts {
  /** Provider signing material. Required for `submitResult`; omit for a
   * read/poll-only instance built from `providerAddress`. */
  walletProvider?: WalletProvider | null;
  /** Preset name or a `NetworkConfig` for custom deployments. Defaults to
   * `"bsc-testnet"`. */
  network?: string | NetworkConfig;
  /** Agent address for a keyless read/poll-only instance. Required when
   * `walletProvider` is omitted. */
  providerAddress?: string;
  /** Optional off-chain storage for deliverable payloads. */
  storageProvider?: StorageProvider | null;
  /** Minimum acceptable budget in token raw units. Used by `verifyJob` to
   * reject under-priced jobs (`budget_too_low`). */
  servicePrice?: bigint;
  /** Canonical AssetId to minimum atomic-unit budget for multi-token sellers. */
  servicePrices?: Readonly<Partial<Record<AssetId, bigint>>>;
  /** Public base URL of this agent (required when storage returns a
   * `file://` URL). */
  agentUrl?: string | null;
  /**
   * Unsafe compatibility escape hatch for legacy jobs that did not carry a
   * signed negotiation quote. Defaults to false: seller verification is
   * fail-closed before any work or submission begins.
   */
  allowUnsignedJobs?: boolean;
  /** Cache failed response lookups for this many seconds (default 5; 0 disables). */
  responseCacheTtl?: number;
  /** Maximum cached failures (default 1024). */
  responseCacheMaxEntries?: number;
  /** Maximum active distinct response lookups (default 8). */
  responseMaxInflight?: number;
  /**
   * Unsafe compatibility escape hatch for legacy jobs that were not settled
   * through the configured Router. Defaults to false.
   */
  allowUnroutedJobs?: boolean;
}

/** A submit transport error can carry signed request bytes anywhere in the cause chain. */
function safeSubmitFailure(
  error: unknown,
  stage: "prepare" | "submit",
): Record<string, unknown> {
  const fields = excErrorFields(error);
  if (isAltanaSubmitError(error)) return fields;
  const selector = findRevertSelector(error);
  const hash = fields.tx_hash;
  const { status } = rpcFailureCodes(error);
  return {
    error: `Job ${stage} failed (${fields.error_code})${selector ? ` (execution reverted: ${selector})` : ""}`,
    error_code: fields.error_code,
    retryable: fields.retryable,
    ...(status !== undefined ? { http_status: status } : {}),
    ...(Number.isSafeInteger(fields.rpc_error_code)
      ? { rpc_error_code: fields.rpc_error_code }
      : {}),
    ...(typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash)
      ? { tx_hash: hash }
      : {}),
  };
}

/**
 * Headless job-lifecycle operations for a provider agent.
 *
 * Construct via the async {@link ERC8183JobOps.create} factory (keeps the
 * async-factory convention shared with {@link ERC8183Client}, even though
 * construction itself performs no I/O — the underlying `ERC8183Client` is
 * built lazily on first use).
 */
export class ERC8183JobOps {
  private readonly walletProvider: WalletProvider | null;
  private readonly agentAddressValue: `0x${string}`;
  private readonly network: string | NetworkConfig;
  private readonly storage: StorageProvider | null;
  private readonly servicePrice: bigint;
  private readonly servicePrices: ReadonlyMap<AssetId, bigint> | null;
  private readonly agentUrl: string | null;
  private readonly allowUnsignedJobs: boolean;
  private readonly responseCacheTtl: number;
  private readonly responseCacheMaxEntries: number;
  private readonly responseMaxInflight: number;
  private readonly responseMisses = new Map<
    number,
    { expires: number; result: OpResult }
  >();
  private readonly fundedBlocks = new Map<
    string,
    { expires: number; block: bigint }
  >();
  private readonly responseSuccesses = new Map<
    number,
    { expires: number; json: string; bytes: number }
  >();
  private responseSuccessBytes = 0;
  private readonly responseTasks = new Map<number, Promise<OpResult>>();
  private readonly allowUnroutedJobs: boolean;

  private client: ERC8183Client | null = null;
  private readonly deliverableUrls = new Map<number, string>();
  private lastKnownCounter = 0;
  private startupScanDone = false;
  private readonly pendingOpenIds = new Set<number>();

  private constructor(opts: {
    walletProvider: WalletProvider | null;
    agentAddress: `0x${string}`;
    network: string | NetworkConfig;
    storage: StorageProvider | null;
    servicePrice: bigint;
    servicePrices: ReadonlyMap<AssetId, bigint> | null;
    agentUrl: string | null;
    allowUnsignedJobs: boolean;
    responseCacheTtl: number;
    responseCacheMaxEntries: number;
    responseMaxInflight: number;
    allowUnroutedJobs: boolean;
  }) {
    this.walletProvider = opts.walletProvider;
    this.agentAddressValue = opts.agentAddress;
    this.network = opts.network;
    this.storage = opts.storage;
    this.servicePrice = opts.servicePrice;
    this.servicePrices = opts.servicePrices;
    this.agentUrl = opts.agentUrl;
    this.allowUnsignedJobs = opts.allowUnsignedJobs;
    if (!Number.isFinite(opts.responseCacheTtl) || opts.responseCacheTtl < 0) {
      throw new Error("responseCacheTtl must be finite and non-negative");
    }
    if (
      [opts.responseCacheMaxEntries, opts.responseMaxInflight].some(
        (value) => !Number.isSafeInteger(value) || value <= 0,
      )
    ) {
      throw new Error("Response lookup capacities must be positive integers");
    }
    this.responseCacheTtl = opts.responseCacheTtl;
    this.responseCacheMaxEntries = opts.responseCacheMaxEntries;
    this.responseMaxInflight = opts.responseMaxInflight;
    this.allowUnroutedJobs = opts.allowUnroutedJobs;
  }

  static async create(
    opts: ERC8183JobOpsCreateOpts = {},
  ): Promise<ERC8183JobOps> {
    const walletProvider = opts.walletProvider ?? null;
    if (walletProvider === null && !opts.providerAddress) {
      throw new Error(
        "ERC8183JobOps needs a walletProvider (to sign) or a providerAddress (read/poll-only)",
      );
    }
    const agentAddress =
      walletProvider !== null
        ? walletProvider.address
        : getAddress(opts.providerAddress as string);

    const network = opts.network ?? "bsc-testnet";
    const servicePrices = ERC8183JobOps.validateServicePrices(
      network,
      opts.servicePrices,
    );

    return new ERC8183JobOps({
      walletProvider,
      agentAddress,
      network,
      storage: opts.storageProvider ?? null,
      servicePrice: opts.servicePrice ?? 0n,
      servicePrices,
      agentUrl: opts.agentUrl ?? null,
      allowUnsignedJobs: opts.allowUnsignedJobs ?? false,
      responseCacheTtl: opts.responseCacheTtl ?? 5,
      responseCacheMaxEntries: opts.responseCacheMaxEntries ?? 1024,
      responseMaxInflight: opts.responseMaxInflight ?? 8,
      allowUnroutedJobs: opts.allowUnroutedJobs ?? false,
    });
  }

  private static validateServicePrices(
    network: string | NetworkConfig,
    servicePrices: Readonly<Partial<Record<AssetId, bigint>>> | undefined,
  ): ReadonlyMap<AssetId, bigint> | null {
    if (servicePrices === undefined) return null;
    const entries = Object.entries(servicePrices);
    if (entries.length === 0) {
      throw new Error(
        "servicePrices must contain at least one canonical AssetId",
      );
    }
    const chainId = resolveErc8183Network(network).chainId;
    const validated = new Map<AssetId, bigint>();
    for (const [rawAssetId, price] of entries) {
      const assetId = parseAssetId(rawAssetId);
      getAsset(chainId, assetId);
      if (typeof price !== "bigint" || price < 0n) {
        throw new Error(
          `service price for ${assetId} must be a non-negative bigint`,
        );
      }
      validated.set(assetId, price);
    }
    return validated;
  }

  private static jobTokenError(): OpResult {
    return {
      valid: false,
      error:
        "Job payment token does not match the signed quote and seller catalog",
      error_code: ERR_JOB_TOKEN_MISMATCH,
    };
  }

  private static chainReadError(): OpResult {
    return {
      valid: false,
      error: "Temporary chain/RPC error",
      error_code: ERR_CHAIN_UNAVAILABLE,
      retryable: true,
    };
  }

  get agentAddress(): `0x${string}` {
    return this.agentAddressValue;
  }

  /** The underlying `ERC8183Client`, or `null` if it has not been built
   * yet (built lazily by the first async method call). */
  get erc8183Client(): ERC8183Client | null {
    return this.client;
  }

  private async getClient(): Promise<ERC8183Client> {
    if (this.client === null) {
      this.client = await ERC8183Client.create({
        walletProvider: this.walletProvider,
        network: this.network,
      });
    }
    return this.client;
  }

  // -------------------------------------------------------- URL resolution

  /**
   * Return a URL that is reachable by client/voter.
   *
   * Non-`file://` URLs (`ipfs://`, `https://`, ...) are passed through
   * unchanged. `file://` (or empty) URLs fall back to the agent's own HTTP
   * endpoint `{agentUrl}/job/{jobId}/response`. Returns null when the fallback is
   * needed but `agentUrl` was not configured.
   */
  private publicDeliverableUrl(
    jobId: number,
    storageUrl: string,
  ): string | null {
    if (storageUrl && !storageUrl.startsWith("file://")) {
      return storageUrl;
    }
    if (!this.agentUrl) return null;
    return `${this.agentUrl.replace(/\/+$/, "")}/job/${jobId}/response`;
  }

  // ------------------------------------------------------------- submission

  /**
   * Build a structured deliverable, upload it, and call `submit` on-chain.
   *
   * The on-chain `deliverable` (bytes32) is
   * `DeliverableManifest.manifestHash()` — keccak256 of the canonical
   * manifest JSON (all fields, not just content). The full manifest JSON is
   * uploaded to storage and its URL is passed as `optParams` so verifiers
   * can fetch, re-hash, and confirm integrity.
   */
  async submitResult(
    jobId: number,
    responseContent: string,
    metadata?: Record<string, unknown>,
  ): Promise<OpResult> {
    if (this.walletProvider === null) {
      throw new Error("submit_result requires a signing wallet_provider");
    }
    try {
      const verification = await this.verifyJob(jobId);
      if (!verification.valid) {
        const fields: Record<string, unknown> = {
          success: false,
          error: `Job verification failed: ${verification.error ?? "unknown"}`,
          error_code: verification.error_code,
        };
        if (verification.retryable) {
          fields.retryable = true;
        }
        return fields;
      }

      const maxResp = maxResponseBytes();
      const actualResp = new TextEncoder().encode(responseContent).length;
      if (actualResp > maxResp) {
        return {
          success: false,
          error: `response_content size ${actualResp} bytes exceeds limit ${maxResp} bytes`,
          error_code: ERR_PAYLOAD_TOO_LARGE,
        };
      }

      if (metadata !== undefined) {
        // Validate serializability up front: a bigint (or other non-JSON
        // value) in caller-supplied metadata makes both this size check and
        // the manifest hash / storage upload below throw. That is a
        // deterministic, permanent input error — return it WITHOUT
        // `retryable` so a retry-driven caller doesn't loop forever (the
        // catch-all below would otherwise misclassify it as retryable).
        let metaJson: string;
        try {
          metaJson = JSON.stringify(metadata);
        } catch {
          return {
            success: false,
            error:
              "metadata is not JSON-serializable (e.g. contains a bigint — stringify values first)",
            error_code: ERR_METADATA_INVALID,
          };
        }
        const maxMeta = maxMetadataBytes();
        const actualMeta = new TextEncoder().encode(metaJson).length;
        if (actualMeta > maxMeta) {
          return {
            success: false,
            error: `metadata size ${actualMeta} bytes exceeds limit ${maxMeta} bytes`,
            error_code: ERR_PAYLOAD_TOO_LARGE,
          };
        }
      }

      const client = await this.getClient();

      const manifest = new DeliverableManifest({
        version: SCHEMA_VERSION,
        jobId,
        chainId: client.network.chainId,
        contracts: {
          commerce: client.commerce.address,
          router: client.router.address,
          policy: client.policy.address,
        },
        response: { content: responseContent, contentType: "text/plain" },
        metadata: metadata ?? {},
      });
      const data = manifest.toDict();
      const deliverable = manifest.manifestHash();

      let storageUrl = "";
      if (this.storage) {
        storageUrl = await this.storage.upload(
          data,
          `erc8183-job-${jobId}.json`,
        );
        console.info(`[ERC8183JobOps] Deliverable uploaded for job ${jobId}`);
        this.deliverableUrls.set(jobId, storageUrl);
      }

      const publicUrl = this.publicDeliverableUrl(jobId, storageUrl);
      if (!publicUrl)
        return {
          success: false,
          error: "Set ERC8183_AGENT_URL to publish a local deliverable.",
          error_code: ERR_INTERNAL,
          retryable: true,
        };
      let result: Awaited<ReturnType<ERC8183Client["submit"]>>;
      try {
        result = await client.submit(BigInt(jobId), deliverable, {
          deliverable_url: publicUrl,
        });
      } catch (error) {
        const fields = safeSubmitFailure(error, "submit");
        console.error(`[ERC8183JobOps] submit(${jobId}) failed`, fields);
        return {
          success: false,
          ...fields,
          ...(isAltanaSubmitError(error)
            ? { deliverable, deliverableUrl: publicUrl }
            : {}),
        };
      }
      console.info(
        `[ERC8183JobOps] submit(${jobId}) tx: ${result.transactionHash}`,
      );
      return {
        success: true,
        txHash: result.transactionHash,
        ...(result.callsId ? { calls_id: result.callsId } : {}),
        ...(typeof result.statusCode === "number"
          ? { relay_status_code: result.statusCode }
          : {}),
        deliverableUrl: publicUrl,
        deliverable,
      };
    } catch (error) {
      const fields = safeSubmitFailure(error, "prepare");
      console.error(`[ERC8183JobOps] prepare submit(${jobId}) failed`, fields);
      return { success: false, ...fields };
    }
  }

  // ------------------------------------------------------------------ reads

  async getJob(jobId: number): Promise<OpResult> {
    try {
      const client = await this.getClient();
      const job = await client.getJob(BigInt(jobId));
      return {
        success: true,
        jobId: Number(job.id),
        client: job.client,
        provider: job.provider,
        evaluator: job.evaluator,
        description: job.description,
        // bigint fields are stringified so the result is JSON-serializable
        // for a serving layer (JSON.stringify throws on a raw bigint);
        // callers doing arithmetic re-parse with BigInt(). Matches the
        // service_price treatment in verifyJob.
        budget: job.budget.toString(),
        expiredAt: job.expiredAt.toString(),
        submittedAt: job.submittedAt.toString(),
        status: job.status,
        hook: job.hook,
        deliverable: job.deliverable,
      };
    } catch (error) {
      console.error(
        `[ERC8183JobOps] get_job(${jobId}) failed: ${describeError(error)}`,
      );
      // Return a generic message — the raw exception can embed the RPC URL
      // (and its API key) on transport errors. Classify here so callers
      // still get the right status without parsing the message.
      const isNet = isTransientRpcError(error);
      return {
        success: false,
        error: isNet
          ? "Temporary chain/RPC error"
          : "Failed to fetch job from chain",
        error_code: isNet ? ERR_CHAIN_UNAVAILABLE : ERR_INTERNAL,
        retryable: true,
      };
    }
  }

  async getJobStatus(jobId: number): Promise<OpResult> {
    const result = await this.getJob(jobId);
    if (!result.success) {
      return result;
    }
    return { success: true, status: result.status };
  }

  /** Retrieve a deliverable with bounded, shared per-job lookup work. */
  async getResponse(jobId: number): Promise<OpResult> {
    if (!Number.isSafeInteger(jobId) || jobId <= 0) {
      return {
        success: false,
        error: "Invalid job id",
        error_code: ERR_NOT_FOUND,
      };
    }
    if (!this.storage)
      return { success: false, error: "No storage configured" };
    const success = this.responseSuccesses.get(jobId);
    if (success) {
      this.responseSuccesses.delete(jobId);
      this.responseSuccessBytes -= success.bytes;
      if (performance.now() < success.expires) {
        this.responseSuccesses.set(jobId, success);
        this.responseSuccessBytes += success.bytes;
        return JSON.parse(success.json) as OpResult;
      }
    }
    const cached = this.responseMisses.get(jobId);
    if (
      cached &&
      !this.deliverableUrls.has(jobId) &&
      performance.now() < cached.expires
    ) {
      this.responseMisses.delete(jobId);
      this.responseMisses.set(jobId, cached);
      return { ...cached.result };
    }
    this.responseMisses.delete(jobId);
    let task = this.responseTasks.get(jobId);
    if (!task) {
      if (this.responseTasks.size >= this.responseMaxInflight) {
        return {
          success: false,
          error: "Response lookup is busy; retry later",
          error_code: ERR_CHAIN_UNAVAILABLE,
          retryable: true,
        };
      }
      // Defer work until the shared task is registered, and keep its slot
      // until completion even if an HTTP caller disconnects.
      task = Promise.resolve()
        .then(() => this.getResponseUncached(jobId))
        .then((result) => {
          if (result.success && this.responseCacheTtl > 0) {
            const json = JSON.stringify(result);
            const bytes = Buffer.byteLength(json);
            if (bytes <= 16 * 1024 * 1024) {
              this.responseSuccesses.set(jobId, {
                expires: performance.now() + this.responseCacheTtl * 1000,
                json,
                bytes,
              });
              this.responseSuccessBytes += bytes;
              while (
                this.responseSuccesses.size > this.responseCacheMaxEntries ||
                this.responseSuccessBytes > 16 * 1024 * 1024
              ) {
                const oldest = this.responseSuccesses.keys().next().value;
                if (oldest !== undefined) {
                  this.responseSuccessBytes -=
                    this.responseSuccesses.get(oldest)?.bytes ?? 0;
                  this.responseSuccesses.delete(oldest);
                }
              }
            }
          }
          if (
            !result.success &&
            this.responseCacheTtl > 0 &&
            !this.deliverableUrls.has(jobId) &&
            (result.error_code === ERR_NOT_FOUND ||
              result.error_code === ERR_CHAIN_UNAVAILABLE)
          ) {
            this.responseMisses.set(jobId, {
              expires: performance.now() + this.responseCacheTtl * 1000,
              result: { ...result },
            });
            while (this.responseMisses.size > this.responseCacheMaxEntries) {
              const oldest = this.responseMisses.keys().next().value;
              if (oldest !== undefined) this.responseMisses.delete(oldest);
            }
          }
          return result;
        })
        .finally(() => this.responseTasks.delete(jobId));
      this.responseTasks.set(jobId, task);
    }
    return { ...(await task) };
  }

  private async getResponseUncached(jobId: number): Promise<OpResult> {
    if (!this.storage) {
      return { success: false, error: "No storage configured" };
    }

    // Authenticate every source, including mutable local and cached URLs.
    const authenticate = async (
      data: Record<string, unknown>,
    ): Promise<OpResult> => {
      const commitment = await this.getJob(jobId);
      if (!commitment.success) return { ...commitment };
      try {
        const client = await this.getClient();
        const manifest = DeliverableManifest.fromDict(data);
        if (
          !manifest.verify(commitment.deliverable as `0x${string}`) ||
          !manifest.verifyContext({
            jobId,
            chainId: client.network.chainId,
            commerce: client.commerce.address,
          })
        ) {
          throw new Error("Manifest commitment mismatch");
        }
        // HTTP endpoints add a transport wrapper; only authenticated fields escape.
        return { ...manifest.toDict(), success: true };
      } catch {
        return {
          success: false,
          error: "Deliverable hash or job context mismatch",
          error_code: "deliverable_invalid",
          retryable: false,
        };
      }
    };
    const url = this.deliverableUrls.get(jobId);
    if (url) {
      try {
        const data = await this.storage.download(url);
        return authenticate(data);
      } catch (error) {
        console.warn(
          `[ERC8183JobOps] get_response(${jobId}) download failed: ${describeError(error)}`,
        );
      }
    }

    if (this.storage instanceof LocalStorageProvider) {
      const filename = `erc8183-job-${jobId}.json`;
      try {
        // Mirrors Python's `filepath.exists()` guard: a job whose result
        // was never locally cached is the common case, not a failure — only
        // warn when a file exists but fails to read/parse.
        if (await this.storage.exists(filename)) {
          const data = await this.storage.download(filename);
          return authenticate(data);
        }
      } catch (error) {
        console.warn(
          `[ERC8183JobOps] get_response(${jobId}) file read failed: ${describeError(error)}`,
        );
      }
    }

    const statusResult = await this.getJob(jobId);
    if (!statusResult.success) {
      if (statusResult.error_code === ERR_NOT_FOUND) return { ...statusResult };
      return {
        success: false,
        error: "Temporary chain/RPC error",
        error_code: ERR_CHAIN_UNAVAILABLE,
        retryable: true,
      };
    }
    if (
      String(statusResult.provider ?? "").toLowerCase() !==
      this.agentAddressValue.toLowerCase()
    ) {
      return {
        success: false,
        error: "Response not found",
        error_code: ERR_NOT_FOUND,
      };
    }
    if (
      statusResult.status === JobStatus.OPEN ||
      statusResult.status === JobStatus.FUNDED
    ) {
      return {
        success: false,
        error: `Response not found for job ${jobId}`,
        error_code: ERR_NOT_FOUND,
      };
    }
    try {
      const client = await this.getClient();
      const deliverableUrl = await client.getDeliverableUrl(BigInt(jobId));
      if (deliverableUrl) {
        const data = await this.storage.download(deliverableUrl);
        return authenticate(data);
      }
    } catch (error) {
      if (error instanceof RpcRangeLimitError) {
        console.warn(
          `[ERC8183JobOps] get_response(${jobId}) rate-limited: ${describeError(error)}`,
        );
        return {
          success: false,
          error: `Deliverable for job ${jobId} temporarily unresolvable (RPC rate limit); retry`,
          error_code: ERR_CHAIN_UNAVAILABLE,
          retryable: true,
        };
      }
      console.warn(
        `[ERC8183JobOps] get_response(${jobId}) on-chain fallback failed: ${describeError(error)}`,
      );
    }

    // A job that has been submitted on-chain MUST have a JobInitialised
    // event, so failing to resolve its URL above (rate-limited RPC, submit
    // older than the fallback scan window, storage hiccup) is a resolution
    // failure — retryable, not proof of absence. Only a job that never
    // reached SUBMITTED genuinely has no response.
    if (
      !statusResult.success ||
      statusResult.status === JobStatus.SUBMITTED ||
      statusResult.status === JobStatus.COMPLETED
    ) {
      return {
        success: false,
        error: `Deliverable for job ${jobId} temporarily unresolvable; retry`,
        error_code: ERR_CHAIN_UNAVAILABLE,
        retryable: true,
      };
    }
    return {
      success: false,
      error: `Response not found for job ${jobId}`,
      error_code: ERR_NOT_FOUND,
    };
  }

  // ---------------------------------------------------- verification helper

  /** Check whether a job can be worked by this agent. Returns
   * `{ valid, error?, error_code?, job?, warnings? }`. */
  async verifyJob(jobId: number): Promise<OpResult> {
    try {
      let jobResult = await this.getJob(jobId);
      if (!jobResult.success) {
        // getJob already returns a sanitized message + error_code.
        const fields: Record<string, unknown> = {
          valid: false,
          error: jobResult.error ?? "Failed to fetch job from chain",
          error_code: jobResult.error_code ?? ERR_INTERNAL,
        };
        if (jobResult.retryable) {
          fields.retryable = true;
        }
        return fields;
      }

      const me = this.agentAddressValue.toLowerCase();

      const status = jobResult.status as JobStatus;
      if (status !== JobStatus.FUNDED) {
        const statusName = JobStatus[status] ?? String(status);
        return {
          valid: false,
          error: `Job status is ${statusName}, expected FUNDED`,
          error_code: ERR_WRONG_STATUS,
        };
      }

      if (String(jobResult.provider ?? "").toLowerCase() !== me) {
        return {
          valid: false,
          error: "This agent is not the provider for this job",
          error_code: ERR_NOT_ASSIGNED,
        };
      }

      const client = await this.getClient();
      if (!this.allowUnroutedJobs) {
        let routerAddress: `0x${string}`;
        try {
          routerAddress = getAddress(client.router.address);
        } catch {
          return untrustedRouting("Configured Router address is invalid");
        }
        let evaluator: `0x${string}`;
        try {
          evaluator = getAddress(String(jobResult.evaluator));
        } catch {
          return untrustedRouting("Job evaluator is not the configured Router");
        }
        if (evaluator !== routerAddress) {
          return untrustedRouting("Job evaluator is not the configured Router");
        }
        let hook: `0x${string}`;
        try {
          hook = getAddress(String(jobResult.hook));
        } catch {
          return untrustedRouting("Job hook is not the configured Router");
        }
        if (hook !== routerAddress) {
          return untrustedRouting("Job hook is not the configured Router");
        }
        let policyRaw: string;
        try {
          policyRaw = await client.router.jobPolicy(BigInt(jobId));
        } catch {
          return ERC8183JobOps.chainReadError();
        }
        let policy: `0x${string}`;
        try {
          policy = getAddress(policyRaw);
        } catch {
          return untrustedRouting("Job is not registered with a Router policy");
        }
        if (policy === getAddress(ZERO_ADDRESS)) {
          return untrustedRouting("Job is not registered with a Router policy");
        }
        let whitelisted: boolean;
        try {
          whitelisted = await client.router.policyWhitelist(policy);
        } catch {
          return ERC8183JobOps.chainReadError();
        }
        if (!whitelisted) {
          return untrustedRouting(
            "Job policy is not whitelisted by the Router",
          );
        }
      }

      const now = BigInt(Math.floor(Date.now() / 1000));
      // getJob stringifies bigint fields for transport; re-parse for compare.
      const expiredAt = BigInt(
        (jobResult.expiredAt as string | undefined) ?? "0",
      );
      if (expiredAt <= now) {
        return {
          valid: false,
          error: "Job has expired",
          error_code: ERR_JOB_EXPIRED,
        };
      }

      // OptimisticPolicy reverts `commerce.submit` with `SubmissionTooLate`
      // once `now > expiredAt - disputeWindow`. Detect that here so the
      // agent doesn't keep retrying every funded-poll tick on a job whose
      // submit deadline has already passed.
      try {
        const disputeWindow = await client.policy.disputeWindow();
        const submitDeadline = expiredAt - disputeWindow;
        if (now > submitDeadline) {
          return {
            valid: false,
            error: `Submission deadline has passed (expiredAt - disputeWindow = ${submitDeadline}, now = ${now})`,
            error_code: ERR_SUBMIT_DEADLINE_PASSED,
          };
        }
      } catch (error) {
        console.warn(
          `[ERC8183JobOps] dispute_window lookup failed; proceeding without submit-deadline check: ${describeError(error)}`,
        );
      }

      let rawJobToken: string;
      try {
        rawJobToken = await client.jobPaymentToken(BigInt(jobId));
      } catch {
        return ERC8183JobOps.chainReadError();
      }
      let jobToken: `0x${string}`;
      let jobAsset: PaymentAsset | null = null;
      try {
        jobToken = getAddress(rawJobToken);
        try {
          jobAsset = getAssetByAddress(client.network.chainId, jobToken);
        } catch {
          jobAsset = null;
        }
      } catch {
        return ERC8183JobOps.jobTokenError();
      }

      let effectiveServicePrice: bigint;
      if (this.servicePrices === null) {
        let rawDefaultToken: string;
        try {
          rawDefaultToken = await client.paymentToken();
        } catch {
          return ERC8183JobOps.chainReadError();
        }
        let defaultToken: `0x${string}`;
        try {
          defaultToken = getAddress(rawDefaultToken);
        } catch {
          return ERC8183JobOps.jobTokenError();
        }
        if (jobToken !== defaultToken) {
          return ERC8183JobOps.jobTokenError();
        }
        effectiveServicePrice = this.servicePrice;
      } else {
        if (jobAsset === null || !this.servicePrices.has(jobAsset.assetId)) {
          return ERC8183JobOps.jobTokenError();
        }
        if (
          jobToken !==
          getAsset(client.network.chainId, jobAsset.assetId).address
        ) {
          return ERC8183JobOps.jobTokenError();
        }
        effectiveServicePrice = this.servicePrices.get(
          jobAsset.assetId,
        ) as bigint;
      }

      const description = (jobResult.description as string | undefined) ?? "";
      let quoteEnvelope: Record<string, unknown> | null = null;
      let quoteResponse: Record<string, unknown> | null = null;
      let hasStructuredDescription = false;
      if (description) {
        try {
          hasStructuredDescription = parseJobDescription(description) !== null;
          if (description.trimStart().startsWith("{")) {
            quoteEnvelope = JSON.parse(description) as Record<string, unknown>;
            if (
              quoteEnvelope.response !== null &&
              typeof quoteEnvelope.response === "object" &&
              !Array.isArray(quoteEnvelope.response)
            ) {
              quoteResponse = quoteEnvelope.response as Record<string, unknown>;
              hasStructuredDescription = true;
            }
          }
        } catch (error) {
          return {
            valid: false,
            error: `Malformed job description: ${describeError(error)}`,
            error_code: ERR_DESCRIPTION_INVALID,
          };
        }
      }

      const hasSignatureMaterial =
        quoteEnvelope !== null &&
        (quoteEnvelope.negotiation_hash !== undefined ||
          quoteEnvelope.provider_sig !== undefined);
      if (!this.allowUnsignedJobs || hasSignatureMaterial) {
        if (!hasStructuredDescription || quoteEnvelope === null) {
          return {
            valid: false,
            error:
              "Job description does not contain a signed negotiation quote",
            error_code: ERR_QUOTE_INVALID,
          };
        }
        // Match the time-field precedence used to build signed content.
        const negotiatedAt = quoteResponse
          ? quoteEnvelope.negotiated_at || quoteResponse.negotiated_at
          : quoteEnvelope.negotiated_at;
        const quoteExpiresAt = quoteResponse
          ? quoteEnvelope.quote_expires_at || quoteResponse.quote_expires_at
          : quoteEnvelope.quote_expires_at;
        if (
          quoteEnvelope.negotiation_hash === undefined ||
          quoteEnvelope.provider_sig === undefined ||
          negotiatedAt === undefined ||
          negotiatedAt === null ||
          quoteExpiresAt === undefined ||
          quoteExpiresAt === null ||
          quoteEnvelope.chain_id === undefined
        ) {
          return {
            valid: false,
            error:
              "Signed negotiation quote is missing hash, signature, negotiated time, expiry, or chain binding",
            error_code: ERR_QUOTE_INVALID,
          };
        }

        if (
          typeof negotiatedAt !== "number" ||
          !Number.isSafeInteger(negotiatedAt) ||
          negotiatedAt < 0 ||
          typeof quoteExpiresAt !== "number" ||
          !Number.isSafeInteger(quoteExpiresAt) ||
          quoteExpiresAt <= negotiatedAt ||
          quoteExpiresAt - negotiatedAt >
            NegotiationHandler.MAX_QUOTE_TTL_SECONDS
        ) {
          return {
            valid: false,
            error: `Signed negotiation quote window must be at most ${NegotiationHandler.MAX_QUOTE_TTL_SECONDS} seconds`,
            error_code: ERR_QUOTE_INVALID,
          };
        }

        const contentError = quoteContentError(quoteEnvelope);
        if (contentError)
          return {
            valid: false,
            error: contentError,
            error_code: ERR_QUOTE_INVALID,
          };
        // negotiation_hash commits to exactly this content and its signature
        // is verified below, before the job is accepted; reading it here keeps
        // every local check ahead of the funding-history search.
        const signed = signedContent(quoteEnvelope);
        const signedPriceRaw = signed.price;
        if (
          typeof signedPriceRaw !== "string" ||
          !/^\d+$/.test(signedPriceRaw)
        ) {
          return {
            valid: false,
            error: "Signed negotiation quote contains an invalid price",
            error_code: ERR_QUOTE_INVALID,
          };
        }
        const signedPrice = BigInt(signedPriceRaw);
        const fundedBudget = BigInt(
          (jobResult.budget as string | undefined) ?? "0",
        );
        if (fundedBudget < signedPrice) {
          return {
            valid: false,
            error: `Job budget (${fundedBudget}) is below signed quote price (${signedPrice})`,
            error_code: ERR_BUDGET_TOO_LOW,
          };
        }

        const signedCurrencyRaw = signed.currency;
        let signedCurrency: `0x${string}`;
        try {
          if (typeof signedCurrencyRaw !== "string") {
            throw new Error("currency is not a string");
          }
          signedCurrency = getAddress(signedCurrencyRaw);
        } catch {
          return {
            valid: false,
            error: "Signed negotiation quote contains an invalid currency",
            error_code: ERR_QUOTE_INVALID,
          };
        }
        if (signedCurrency !== jobToken) {
          return ERC8183JobOps.jobTokenError();
        }
        if (fundedBudget < effectiveServicePrice)
          return {
            valid: false,
            error: "Job budget is below service price",
            error_code: ERR_BUDGET_TOO_LOW,
          };
        const key = `${jobId}:${quoteEnvelope.negotiation_hash}`;
        const cachedBlock = this.fundedBlocks.get(key);
        const fundedBlock =
          cachedBlock && performance.now() < cachedBlock.expires
            ? cachedBlock.block
            : await client.getJobFundedBlock(BigInt(jobId), {
                negotiatedAt,
                quoteExpiresAt,
              });
        if (fundedBlock !== null) {
          this.fundedBlocks.delete(key);
          this.fundedBlocks.set(key, {
            expires:
              cachedBlock && performance.now() < cachedBlock.expires
                ? cachedBlock.expires
                : performance.now() + 60_000,
            block: fundedBlock,
          });
          while (this.fundedBlocks.size > 1024) {
            const oldest = this.fundedBlocks.keys().next().value;
            if (oldest !== undefined) this.fundedBlocks.delete(oldest);
          }
        }
        if (fundedBlock === null) {
          return {
            valid: false,
            error: `Job ${jobId} was not funded inside the signed quote window`,
            error_code: ERR_QUOTE_INVALID,
          };
        }

        const verdict = await verifyQuoteSignature({
          envelope: quoteEnvelope,
          provider: getAddress(String(jobResult.provider)),
          publicClient: client.publicClient,
          expectedVerifyingContract: client.commerce.address,
          blockNumber: fundedBlock,
        });
        if (!verdict.valid) {
          return {
            valid: false,
            error: `Provider quote rejected: ${verdict.reason}`,
            error_code: ERR_QUOTE_INVALID,
          };
        }

        const authenticated = { ...verdict.signedContent };
        authenticated.negotiation_hash = quoteEnvelope.negotiation_hash;
        authenticated.provider_sig = quoteEnvelope.provider_sig;
        jobResult = { ...jobResult, description: canonicalJson(authenticated) };
      }

      if (effectiveServicePrice > 0n) {
        const budget = BigInt((jobResult.budget as string | undefined) ?? "0");
        if (budget < effectiveServicePrice) {
          const decimals =
            jobAsset?.decimals ?? (await client.tokenDecimals(jobToken));
          return {
            valid: false,
            error:
              `Job budget (${budget}) is below agent's` +
              ` service price (${effectiveServicePrice})`,
            error_code: ERR_BUDGET_TOO_LOW,
            service_price: effectiveServicePrice.toString(),
            decimals,
          };
        }
      }

      const warnings: Array<{ code: string; message: string }> = [];
      const evaluator = String(jobResult.evaluator ?? "").toLowerCase();
      const clientAddr = String(jobResult.client ?? "").toLowerCase();
      if (evaluator === clientAddr) {
        warnings.push({
          code: "CLIENT_AS_EVALUATOR",
          message:
            "Evaluator equals client — client can self-reject" +
            " and refund after you submit.",
        });
      }

      return {
        valid: true,
        job: jobResult,
        warnings: warnings.length > 0 ? warnings : null,
      };
    } catch (error) {
      console.error(
        `[ERC8183JobOps] verify_job(${jobId}) failed: ${describeError(error)}`,
      );
      // The content checks above return a permanent quote_invalid without
      // throwing. What reaches here is the chain's or the network's: only a
      // revert is deterministic, anything else may pass on a retry, which
      // fundedJobWatcher caps at maxAttempts.
      const isNet = isTransientRpcError(error);
      return {
        valid: false,
        error: isNet ? "Temporary chain/RPC error" : "Failed to verify job",
        error_code: isNet ? ERR_CHAIN_UNAVAILABLE : ERR_INTERNAL,
        retryable: !isRevertError(error),
      };
    }
  }

  // ----------------------------------------------------- pending-job scanner

  private async multicallScan(jobIds: number[]): Promise<OpResult> {
    if (jobIds.length === 0) {
      return { success: true, jobs: [] };
    }

    const client = await this.getClient();
    const me = this.agentAddressValue.toLowerCase();

    const jobs = await client.commerce.getJobsBatch(
      jobIds.map((id) => BigInt(id)),
    );

    const now = BigInt(Math.floor(Date.now() / 1000));
    const pending: Record<string, unknown>[] = [];
    for (const job of jobs) {
      if (job === null) {
        continue;
      }
      const id = Number(job.id);
      if (job.provider.toLowerCase() !== me) {
        this.pendingOpenIds.delete(id);
        continue;
      }
      if (job.status === JobStatus.FUNDED && job.expiredAt > now) {
        pending.push({
          success: true,
          jobId: id,
          client: job.client,
          provider: job.provider,
          evaluator: job.evaluator,
          description: job.description,
          // Stringified for JSON transport (see getJob).
          budget: job.budget.toString(),
          expiredAt: job.expiredAt.toString(),
          status: job.status,
          hook: job.hook,
          deliverable: job.deliverable,
        });
        this.pendingOpenIds.delete(id);
      } else if (job.status === JobStatus.OPEN) {
        this.pendingOpenIds.add(id);
      } else {
        this.pendingOpenIds.delete(id);
      }
    }

    return { success: true, jobs: pending };
  }

  private async startupScan(): Promise<OpResult> {
    const client = await this.getClient();
    let counter: bigint;
    try {
      counter = await client.commerce.jobCounter();
    } catch (error) {
      console.warn(
        `[ERC8183JobOps] startup scan counter failed: ${describeError(error)}`,
      );
      this.startupScanDone = true;
      return { success: false, ...excErrorFields(error), jobs: [] };
    }

    if (counter === 0n) {
      this.startupScanDone = true;
      return { success: true, jobs: [] };
    }

    const ids = Array.from({ length: Number(counter) }, (_, i) => i + 1);
    const result = await this.multicallScan(ids);
    this.lastKnownCounter = Number(counter);
    this.startupScanDone = true;
    console.info(
      `[ERC8183JobOps] Startup scan: ${(result.jobs as unknown[]).length} pending of ${counter} total` +
        ` (agent=${this.agentAddressValue})`,
    );
    return result;
  }

  /** Return funded, non-expired jobs assigned to this provider. */
  async getPendingJobs(): Promise<OpResult> {
    try {
      if (!this.startupScanDone) {
        return await this.startupScan();
      }

      const client = await this.getClient();
      const counter = await client.commerce.jobCounter();
      const scanSet = new Set<number>();
      if (Number(counter) > this.lastKnownCounter) {
        for (let i = this.lastKnownCounter + 1; i <= Number(counter); i++) {
          scanSet.add(i);
        }
      }
      for (const id of this.pendingOpenIds) {
        scanSet.add(id);
      }
      if (scanSet.size === 0) {
        return { success: true, jobs: [] };
      }

      const result = await this.multicallScan(
        [...scanSet].sort((a, b) => a - b),
      );
      this.lastKnownCounter = Number(counter);
      return result;
    } catch (error) {
      console.error(
        `[ERC8183JobOps] get_pending_jobs failed: ${describeError(error)}`,
      );
      return { success: false, ...excErrorFields(error), jobs: [] };
    }
  }

  /**
   * Return SUBMITTED jobs assigned to this provider (opt-in auto-settle).
   *
   * Unlike {@link getPendingJobs} (FUNDED, incremental cursor), this does a
   * full scan each call — SUBMITTED jobs sit awaiting the dispute window, so
   * there is no monotonic cursor. Each entry includes `submittedAt` so the
   * caller can check the window exactly instead of approximating it with
   * `expiredAt`.
   */
  async getSubmittedJobs(): Promise<OpResult> {
    try {
      const client = await this.getClient();
      const me = this.agentAddressValue.toLowerCase();
      const counter = await client.commerce.jobCounter();
      if (counter === 0n) {
        return { success: true, jobs: [] };
      }
      const ids = Array.from({ length: Number(counter) }, (_, i) =>
        BigInt(i + 1),
      );
      const jobs = await client.commerce.getJobsBatch(ids);
      const submitted = jobs
        .filter(
          (job) =>
            job !== null &&
            job.provider.toLowerCase() === me &&
            job.status === JobStatus.SUBMITTED,
        )
        .map((job) => {
          const j = job as NonNullable<typeof job>;
          return {
            jobId: Number(j.id),
            client: j.client,
            provider: j.provider,
            evaluator: j.evaluator,
            description: j.description,
            // Stringified for JSON transport (see getJob).
            budget: j.budget.toString(),
            expiredAt: j.expiredAt.toString(),
            submittedAt: j.submittedAt.toString(),
            status: j.status,
            hook: j.hook,
            deliverable: j.deliverable,
          };
        });
      return { success: true, jobs: submitted };
    } catch (error) {
      console.error(
        `[ERC8183JobOps] get_submitted_jobs failed: ${describeError(error)}`,
      );
      return { success: false, ...excErrorFields(error), jobs: [] };
    }
  }
}

// ---------------------------------------------------------------------------
// fundedJobWatcher
// ---------------------------------------------------------------------------

/** Options accepted by {@link fundedJobWatcher}. */
export interface FundedJobWatcherOpts {
  /** Poll interval in seconds. Default `30`. */
  interval?: number;
  /** Ends the loop when aborted; otherwise it runs until the process exits. */
  stop?: AbortSignal;
  /** Maximum attempts per job, including transient retry reads (default 5). */
  maxAttempts?: number;
}

/** Resolves `true` if `signal` aborts before `ms` elapses, `false` if the
 * timer fires first. Resolves promptly on abort (event-driven, not
 * polling), so the watcher's loop can react to `stop` mid-wait. */
function waitForAbortOrTimeout(
  signal: AbortSignal,
  ms: number,
): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      cleanup();
      resolve(true);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, ms);
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
    signal.addEventListener("abort", onAbort);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll `jobOps.getPendingJobs()`, verify each provider quote, and fire
 * `onFunded(job)` only for a valid FUNDED job.
 *
 * Signer-free detection loop for keyless services: it NEVER submits or
 * settles — the caller decides what to do (e.g. delegate signing to a
 * separate agent). `onFunded` may be sync or async.
 *
 * Retry contract: quote verification happens before seller work starts.
 * Permanent verification failures are dropped; transient verification
 * failures, `onFunded` throwing, or `onFunded` returning `false` /
 * `{ retry: true }`, mark the job for retry on the next tick (after
 * re-checking on-chain that it is still FUNDED and unexpired —
 * `getPendingJobs` reports each job only once, so retries are re-validated
 * via `getJob`). Attempts stop at `maxAttempts` (default 5), or when the job
 * leaves FUNDED or expires. Failed retry reads also consume attempts.
 * Any other return value (incl. `undefined`) keeps fire-once
 * behavior. Pass an `AbortSignal` as `stop` to end the loop; otherwise it
 * runs until cancelled.
 */
export async function fundedJobWatcher(
  jobOps: ERC8183JobOps,
  onFunded: (job: Record<string, unknown>) => unknown | Promise<unknown>,
  opts: FundedJobWatcherOpts = {},
): Promise<void> {
  const interval = opts.interval ?? 30;
  const stop = opts.stop;

  const maxAttempts = opts.maxAttempts ?? 5;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0)
    throw new Error("maxAttempts must be a positive integer");
  const attempts = new Map<number, number>();
  const seen = new Set<number>();
  const retry = new Set<number>();

  async function fire(job: Record<string, unknown>): Promise<void> {
    const jobId = job.jobId as number;
    attempts.set(jobId, (attempts.get(jobId) ?? 0) + 1);
    let verification: OpResult;
    try {
      verification = await jobOps.verifyJob(jobId);
    } catch (error) {
      console.error(
        `[fundedJobWatcher] verifyJob(${jobId}) failed; will retry: ${describeError(error)}`,
      );
      retry.add(jobId);
      return;
    }
    if (!verification.valid) {
      if (verification.retryable) {
        retry.add(jobId);
      } else {
        retry.delete(jobId);
        seen.add(jobId);
      }
      console.warn(
        `[fundedJobWatcher] rejected job ${jobId}${verification.retryable ? "; will retry" : ""}: ${String(verification.error ?? "verification failed")}`,
      );
      return;
    }

    let result: unknown;
    try {
      result = await onFunded(verification.job as Record<string, unknown>);
    } catch (error) {
      console.error(
        `[fundedJobWatcher] onFunded(${jobId}) failed; will retry: ${describeError(error)}`,
      );
      retry.add(jobId);
      return;
    }
    // Mirrors Python's `result.get("retry")` truthy check (not `is True`) —
    // any truthy `retry` value opts into a retry, not just the literal `true`.
    const wantsRetry =
      result === false ||
      (typeof result === "object" &&
        result !== null &&
        Boolean((result as { retry?: unknown }).retry));
    if (wantsRetry) {
      retry.add(jobId);
    } else {
      retry.delete(jobId);
      seen.add(jobId);
    }
  }

  while (true) {
    try {
      // Re-validate + re-fire previously failed jobs first, so a job
      // failing below is not retried within the same tick.
      for (const jobId of [...retry]) {
        if ((attempts.get(jobId) ?? 0) >= maxAttempts) {
          retry.delete(jobId);
          seen.add(jobId);
          console.warn(`[fundedJobWatcher] attempt limit reached for ${jobId}`);
          continue;
        }
        let fresh: OpResult;
        try {
          fresh = await jobOps.getJob(jobId);
        } catch {
          attempts.set(jobId, (attempts.get(jobId) ?? 0) + 1);
          continue;
        }
        if (!fresh.success) {
          attempts.set(jobId, (attempts.get(jobId) ?? 0) + 1);
          continue; // transient read error — keep for next tick
        }
        const status = fresh.status as JobStatus;
        // getJob stringifies bigint fields for transport; re-parse to compare.
        const expiredAt = BigInt(
          (fresh.expiredAt as string | undefined) ?? "0",
        );
        if (
          status !== JobStatus.FUNDED ||
          expiredAt <= BigInt(Math.floor(Date.now() / 1000))
        ) {
          retry.delete(jobId); // job moved on — stop retrying
          continue;
        }
        await fire(fresh);
      }

      const result = await jobOps.getPendingJobs();
      if (result.success) {
        for (const job of (result.jobs as Record<string, unknown>[]) ?? []) {
          const jobId = job.jobId as number;
          if (seen.has(jobId) || retry.has(jobId)) {
            continue;
          }
          await fire(job);
        }
      } else {
        console.warn(`[fundedJobWatcher] poll error: ${result.error}`);
      }
    } catch (error) {
      console.error(
        `[fundedJobWatcher] iteration failed: ${describeError(error)}`,
      );
    }

    if (stop) {
      const aborted = await waitForAbortOrTimeout(stop, interval * 1000);
      if (aborted) {
        return;
      }
    } else {
      await sleep(interval * 1000);
    }
  }
}
