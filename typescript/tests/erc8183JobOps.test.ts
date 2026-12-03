/**
 * Ports `python/tests/test_erc8183_job_ops.py` — `ERC8183JobOps` (headless
 * provider-side lifecycle ops) + `fundedJobWatcher` (signer-free polling
 * loop).
 *
 * `ERC8183Client` is never actually constructed here (it needs a live RPC
 * round-trip via its async `create()` factory) — every test injects a mock
 * client directly into `ERC8183JobOps`'s private `client` field, mirroring
 * Python's `_inject_client(ops)` helper (`ops._client = MagicMock()`).
 * `submitResult`/`getResponse`/`getPendingJobs`/etc. never distinguish a
 * "real" client from an injected one — they only call through whatever
 * `getClient()` (lazily) returns, so this is a faithful substitution, not a
 * shortcut around behavior under test.
 *
 * `TestDecodeJob` (Python) exercises `_decode_job`'s `submittedAt` tuple
 * index directly; the TS equivalent (`decodeJob` in `commerce.ts`) is
 * private/unexported and already covered by `erc8183Client.test.ts`'s
 * "getJob decodes the tuple" test (which asserts `submittedAt` decodes
 * correctly) — not re-ported here.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Session, signerFromPrivateKey } from "@altananetwork/sdk";
import {
  ExecutionRevertedError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  getAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ERC8183Client } from "../src/erc8183/client.js";
import {
  ERC8183JobOps,
  type OpResult,
  excErrorFields,
  fundedJobWatcher,
} from "../src/erc8183/jobOps.js";
import {
  NegotiationHandler,
  buildJobDescription,
} from "../src/erc8183/negotiation.js";
import { type Job, JobStatus, ZERO_ADDRESS } from "../src/erc8183/types.js";
import {
  RelayRejectedError,
  RelaySubmissionUnverifiedError,
  RpcRangeLimitError,
  TransactionPendingError,
} from "../src/errors.js";
import { LocalStorageProvider } from "../src/storage/localStorageProvider.js";
import type { StorageProvider } from "../src/storage/storageProvider.js";
import { AltanaWalletProvider } from "../src/wallets/altana/provider.js";
import type { WalletProvider } from "../src/wallets/walletProvider.js";

const ME = getAddress(`0x${"aa".repeat(20)}`);
const OTHER = getAddress(`0x${"bb".repeat(20)}`);
const CLIENT_ADDR = getAddress(`0x${"cc".repeat(20)}`);
const EVALUATOR = getAddress(`0x${"ee".repeat(20)}`);
const POLICY = getAddress(`0x${"22".repeat(20)}`);
const NOW = () => Math.floor(Date.now() / 1000);
const SELLER_ACCOUNT = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);

function makeWallet(address: `0x${string}` = ME): WalletProvider {
  return { address } as unknown as WalletProvider;
}

/** `delete process.env[key]` via an indirected key so biome's noDelete rule
 * doesn't rewrite it to an `= undefined` assignment (which sets the string
 * `"undefined"`, not "unset"). */
function unsetEnv(key: string): void {
  delete process.env[key];
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 1n,
    client: CLIENT_ADDR,
    provider: ME,
    evaluator: EVALUATOR,
    description: "",
    budget: 1000n,
    expiredAt: BigInt(NOW() + 3600),
    status: JobStatus.FUNDED,
    hook: EVALUATOR,
    deliverable: `0x${"00".repeat(32)}` as `0x${string}`,
    submittedAt: 0n,
    ...overrides,
  };
}

/** Minimal shape of the sub-clients `ERC8183JobOps` touches. Every method
 * defaults to a `vi.fn()` with no configured return value — same as a bare
 * Python `MagicMock()` attribute, which the "warn and proceed" paths (e.g.
 * `verifyJob`'s dispute-window lookup) are designed to tolerate. */
interface MockErc8183Client {
  getJob: ReturnType<typeof vi.fn>;
  submit: ReturnType<typeof vi.fn>;
  getDeliverableUrl: ReturnType<typeof vi.fn>;
  tokenDecimals: ReturnType<typeof vi.fn>;
  paymentToken: ReturnType<typeof vi.fn>;
  jobPaymentToken: ReturnType<typeof vi.fn>;
  getJobFundedBlock: ReturnType<typeof vi.fn>;
  publicClient: {
    getChainId: ReturnType<typeof vi.fn>;
    getBlock: ReturnType<typeof vi.fn>;
    getBytecode: ReturnType<typeof vi.fn>;
    readContract: ReturnType<typeof vi.fn>;
  };
  network: { chainId: number };
  commerce: {
    address: `0x${string}`;
    getJobsBatch: ReturnType<typeof vi.fn>;
    jobCounter: ReturnType<typeof vi.fn>;
  };
  router: {
    address: `0x${string}`;
    jobPolicy: ReturnType<typeof vi.fn>;
    policyWhitelist: ReturnType<typeof vi.fn>;
  };
  policy: {
    address: `0x${string}`;
    disputeWindow: ReturnType<typeof vi.fn>;
  };
}

function makeMockClient(): MockErc8183Client {
  return {
    getJob: vi.fn(),
    submit: vi.fn(),
    getDeliverableUrl: vi.fn(),
    tokenDecimals: vi.fn(),
    paymentToken: vi.fn(async () => getAddress(`0x${"44".repeat(20)}`)),
    jobPaymentToken: vi.fn(async () => getAddress(`0x${"44".repeat(20)}`)),
    getJobFundedBlock: vi.fn(async () => 123n),
    publicClient: {
      getChainId: vi.fn(async () => 97),
      getBlock: vi.fn(async () => ({ timestamp: BigInt(NOW()) })),
      getBytecode: vi.fn(async () => undefined),
      readContract: vi.fn(),
    },
    network: { chainId: 97 },
    commerce: {
      address: getAddress(`0x${"11".repeat(20)}`),
      getJobsBatch: vi.fn(),
      jobCounter: vi.fn(),
    },
    router: {
      address: EVALUATOR,
      jobPolicy: vi.fn(async () => POLICY),
      policyWhitelist: vi.fn(async () => true),
    },
    policy: {
      address: getAddress(`0x${"33".repeat(20)}`),
      disputeWindow: vi.fn(),
    },
  };
}

/** Inject a mock client into `ops`'s private `client` field, bypassing the
 * real (RPC-backed) `ERC8183Client.create` lazy-build path entirely. */
function injectClient(ops: ERC8183JobOps): MockErc8183Client {
  const client = makeMockClient();
  (ops as unknown as { client: ERC8183Client }).client =
    client as unknown as ERC8183Client;
  return client;
}

async function makeOps(
  opts: {
    wallet?: WalletProvider | null;
    providerAddress?: string;
    storage?: StorageProvider | null;
    servicePrice?: bigint;
    agentUrl?: string | null;
    allowUnsignedJobs?: boolean;
    allowUnroutedJobs?: boolean;
  } = {},
): Promise<ERC8183JobOps> {
  return ERC8183JobOps.create({
    walletProvider:
      opts.wallet !== undefined
        ? opts.wallet
        : opts.providerAddress
          ? null
          : makeWallet(),
    providerAddress: opts.providerAddress,
    storageProvider: opts.storage ?? null,
    servicePrice: opts.servicePrice ?? 0n,
    agentUrl: opts.agentUrl ?? null,
    allowUnsignedJobs: opts.allowUnsignedJobs ?? true,
    allowUnroutedJobs: opts.allowUnroutedJobs,
  });
}

async function signedDescription(
  commerce: `0x${string}`,
  negotiatedAt: number,
  nested = false,
): Promise<string> {
  const handler = new NegotiationHandler({
    servicePrice: "1000",
    currency: getAddress(`0x${"44".repeat(20)}`),
    walletProvider: {
      address: SELLER_ACCOUNT.address,
      signMessage: async (message) => ({
        signature: await SELLER_ACCOUNT.signMessage({ message }),
      }),
    },
    chainId: 97,
    verifyingContract: commerce,
    now: () => negotiatedAt,
  });
  const quote = await handler.negotiate({
    task_description: "Summarize the report",
    terms: { deliverables: "summary", quality_standards: "accurate" },
  });
  const envelope = quote.toDict();
  return nested ? JSON.stringify(envelope) : buildJobDescription(envelope);
}

async function signedAltanaDescription(
  commerce: `0x${string}`,
  negotiatedAt: number,
  provider: AltanaWalletProvider,
): Promise<string> {
  const handler = new NegotiationHandler({
    servicePrice: "1000",
    currency: getAddress(`0x${"44".repeat(20)}`),
    quoteSigner: provider.sessionQuoteSigner(),
    chainId: 97,
    verifyingContract: commerce,
    now: () => negotiatedAt,
  });
  const quote = await handler.negotiate({
    task_description: "Summarize the report",
    terms: { deliverables: "summary", quality_standards: "accurate" },
  });
  return buildJobDescription(quote.toDict());
}

// ---------------------------------------------------------------------------

describe("ERC8183JobOps: agent address / construction", () => {
  it("permanently rejects garbage signatures and reuses the funding block", async () => {
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    const quote = JSON.parse(
      await signedDescription(client.commerce.address, NOW() - 60),
    );
    quote.provider_sig = `0x${"00".repeat(65)}`;
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: JSON.stringify(quote),
      }),
    );
    for (let n = 0; n < 2; n++) {
      const result = await ops.verifyJob(1);
      expect(result.error_code).toBe("quote_invalid");
      expect(result.retryable).not.toBe(true);
    }
    expect(client.getJobFundedBlock).toHaveBeenCalledTimes(1);
  });
  it("uses the wallet address", async () => {
    const ops = await makeOps();
    expect(ops.agentAddress).toBe(ME);
  });

  it("requires a walletProvider or a providerAddress", async () => {
    await expect(
      ERC8183JobOps.create({ walletProvider: null }),
    ).rejects.toThrow(/providerAddress/);
  });

  it("erc8183Client is null until the client is built/injected", async () => {
    const ops = await makeOps();
    expect(ops.erc8183Client).toBeNull();
    const client = injectClient(ops);
    expect(ops.erc8183Client).toBe(client as unknown as ERC8183Client);
  });
});

describe("ERC8183JobOps.verifyJob", () => {
  async function nestedQuoteOps({
    budget = 1000n,
    jobToken = getAddress(`0x${"44".repeat(20)}`),
    rootBait = true,
    allowUnsignedJobs = false,
  } = {}) {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.publicClient.getBlock.mockResolvedValue({
      timestamp: BigInt(negotiatedAt + 30),
    });
    client.paymentToken.mockResolvedValue(jobToken);
    client.jobPaymentToken.mockResolvedValue(jobToken);
    let description = await signedDescription(
      client.commerce.address,
      negotiatedAt,
      true,
    );
    if (rootBait) {
      description = JSON.stringify({
        ...JSON.parse(description),
        task: "attacker task",
        terms: {},
        price: "1",
        currency: OTHER,
      });
    }
    client.getJob.mockResolvedValue(
      makeJob({ provider: SELLER_ACCOUNT.address, budget, description }),
    );
    return { ops, client, description };
  }

  it.each([false, true])(
    "accepts a native nested envelope with allowUnsignedJobs=%s",
    async (allowUnsignedJobs) => {
      const { ops, client, description } = await nestedQuoteOps({
        rootBait: false,
        allowUnsignedJobs,
      });
      const original = await ops.getJob(1);
      const envelope = JSON.parse(description);
      for (const field of [
        "version",
        "negotiated_at",
        "quote_expires_at",
        "task",
      ]) {
        expect(envelope).not.toHaveProperty(field);
      }

      const result = await ops.verifyJob(1);

      expect(result.valid).toBe(true);
      expect(result.job).toEqual({
        ...original,
        description: buildJobDescription(envelope),
      });
      expect(client.getJobFundedBlock).toHaveBeenCalledWith(1n, {
        negotiatedAt: envelope.response.negotiated_at,
        quoteExpiresAt: envelope.response.quote_expires_at,
      });
    },
  );

  it.each([
    "negotiation_hash",
    "provider_sig",
    "chain_id",
    "negotiated_at",
    "quote_expires_at",
  ])("requires native nested envelope metadata %s", async (field) => {
    const { ops, client, description } = await nestedQuoteOps({
      rootBait: false,
      allowUnsignedJobs: true,
    });
    const envelope = JSON.parse(description);
    const source = ["negotiated_at", "quote_expires_at"].includes(field)
      ? envelope.response
      : envelope;
    delete source[field];
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: JSON.stringify(envelope),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("quote_invalid");
    expect(client.getJobFundedBlock).not.toHaveBeenCalled();
  });

  it.each(["negotiated_at", "quote_expires_at"])(
    "rejects native nested envelope root time tampering: %s",
    async (field) => {
      const { ops, client, description } = await nestedQuoteOps({
        rootBait: false,
      });
      const envelope = JSON.parse(description);
      envelope[field] =
        envelope.response[field] + (field === "negotiated_at" ? 1 : -1);
      client.getJob.mockResolvedValue(
        makeJob({
          provider: SELLER_ACCOUNT.address,
          description: JSON.stringify(envelope),
        }),
      );

      const result = await ops.verifyJob(1);

      expect(result.valid).toBe(false);
      expect(result.error_code).toBe("quote_invalid");
      expect(result.error).toContain("negotiation_hash mismatch");
    },
  );

  it("uses canonical time fallback for a native nested envelope", async () => {
    const { ops, client, description } = await nestedQuoteOps({
      rootBait: false,
    });
    const envelope = {
      ...JSON.parse(description),
      negotiated_at: 0,
      quote_expires_at: 0,
    };
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: JSON.stringify(envelope),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(true);
    expect((result.job as OpResult).description).toBe(
      buildJobDescription(envelope),
    );
    expect(client.getJobFundedBlock).toHaveBeenCalledWith(1n, {
      negotiatedAt: envelope.response.negotiated_at,
      quoteExpiresAt: envelope.response.quote_expires_at,
    });
  });

  it("rejects a native nested envelope invalid signature with unsigned opt-in", async () => {
    const { ops, client, description } = await nestedQuoteOps({
      rootBait: false,
      allowUnsignedJobs: true,
    });
    const envelope = { ...JSON.parse(description), provider_sig: "not-hex" };
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: JSON.stringify(envelope),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("quote_invalid");
    expect(result.error).toContain("missing or invalid provider_sig");
  });

  it("rejects a split envelope's lower root price", async () => {
    const { ops } = await nestedQuoteOps({ budget: 999n, jobToken: OTHER });

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("budget_too_low");
    expect(result.error).toContain("signed quote price (1000)");
  });

  it("rejects a split envelope's replacement root currency", async () => {
    const { ops } = await nestedQuoteOps({ jobToken: OTHER });

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("job_token_mismatch");
  });

  it.each([getAddress(`0x${"44".repeat(20)}`), OTHER])(
    "returns a canonical authenticated job with root currency %s",
    async (rootCurrency) => {
      const {
        ops,
        client,
        description: splitDescription,
      } = await nestedQuoteOps();
      const description = JSON.stringify({
        ...JSON.parse(splitDescription),
        currency: rootCurrency,
      });
      client.getJob.mockResolvedValue(
        makeJob({ provider: SELLER_ACCOUNT.address, description }),
      );
      const original = await ops.getJob(1);
      const expectedDescription = buildJobDescription(JSON.parse(description));

      const result = await ops.verifyJob(1);

      expect(result.valid).toBe(true);
      expect(result.job).toEqual({
        ...original,
        description: expectedDescription,
      });
      expect(
        JSON.parse((result.job as OpResult).description as string),
      ).toMatchObject({
        task: "Summarize the report",
        price: "1000",
        currency: getAddress(`0x${"44".repeat(20)}`),
        terms: { deliverables: "summary", quality_standards: "accurate" },
      });
      expect((await client.getJob()).description).toBe(description);
    },
  );

  it("accepts a valid funded job", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(true);
    expect((result.job as OpResult).jobId).toBe(1);
  });

  it("rejects an evaluator outside the configured Router", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ evaluator: OTHER }));

    const result = await ops.verifyJob(1);

    expect(result).toEqual({
      valid: false,
      error: "Job evaluator is not the configured Router",
      error_code: "untrusted_routing",
    });
  });

  it("rejects a hook outside the configured Router", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ hook: OTHER }));

    const result = await ops.verifyJob(1);

    expect(result).toEqual({
      valid: false,
      error: "Job hook is not the configured Router",
      error_code: "untrusted_routing",
    });
  });

  it("rejects a job without a registered Router policy", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    client.router.jobPolicy.mockResolvedValue(ZERO_ADDRESS);

    const result = await ops.verifyJob(1);

    expect(result).toEqual({
      valid: false,
      error: "Job is not registered with a Router policy",
      error_code: "untrusted_routing",
    });
  });

  it("rejects a Router policy that is not whitelisted", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    client.router.policyWhitelist.mockResolvedValue(false);

    const result = await ops.verifyJob(1);

    expect(result).toEqual({
      valid: false,
      error: "Job policy is not whitelisted by the Router",
      error_code: "untrusted_routing",
    });
  });

  it("reports a Router policy timeout as a retryable chain error", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    client.router.jobPolicy.mockRejectedValue(new Error("RPC timeout"));

    const result = await ops.verifyJob(1);

    expect(result).toEqual({
      valid: false,
      error: "Temporary chain/RPC error",
      error_code: "chain_unavailable",
      retryable: true,
    });
  });

  it("allows an explicitly enabled legacy unrouted job", async () => {
    const ops = await makeOps({ allowUnroutedJobs: true });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ evaluator: OTHER, hook: OTHER }));
    client.router.jobPolicy.mockResolvedValue(ZERO_ADDRESS);
    client.router.policyWhitelist.mockResolvedValue(false);

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(true);
  });

  it("accepts a provider-signed quote at its JobFunded block", async () => {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.publicClient.getBlock.mockResolvedValue({
      timestamp: BigInt(negotiatedAt + 30),
    });
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: await signedDescription(
          client.commerce.address,
          negotiatedAt,
        ),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(true);
    expect(client.getJobFundedBlock).toHaveBeenCalledWith(1n, {
      negotiatedAt,
      quoteExpiresAt: negotiatedAt + 900,
    });
    expect(client.publicClient.getBlock).toHaveBeenCalledWith({
      blockNumber: 123n,
    });
  });

  it("rejects a funded budget below the authenticated quote price", async () => {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.publicClient.getBlock.mockResolvedValue({
      timestamp: BigInt(negotiatedAt + 30),
    });
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        budget: 999n,
        description: await signedDescription(
          client.commerce.address,
          negotiatedAt,
        ),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("budget_too_low");
    expect(result.error).toContain("signed quote price");
  });

  it("rejects a signed currency that differs from the job payment token", async () => {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    const otherToken = getAddress(`0x${"55".repeat(20)}`);
    client.paymentToken.mockResolvedValue(otherToken);
    client.jobPaymentToken.mockResolvedValue(otherToken);
    client.publicClient.getBlock.mockResolvedValue({
      timestamp: BigInt(negotiatedAt + 30),
    });
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: await signedDescription(
          client.commerce.address,
          negotiatedAt,
        ),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("job_token_mismatch");
    expect(result.error).toContain("Job payment token");
  });

  it("rejects an unsigned job by default", async () => {
    const ops = await ERC8183JobOps.create({ walletProvider: makeWallet() });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.getJob.mockResolvedValue(makeJob({ description: "" }));

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("quote_invalid");
    expect(result).not.toHaveProperty("retryable");
    expect(client.getJobFundedBlock).not.toHaveBeenCalled();
  });

  it("rejects a buyer-tampered signed quote without providing service", async () => {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    const altered = JSON.parse(
      await signedDescription(client.commerce.address, negotiatedAt),
    ) as Record<string, unknown>;
    altered.task = "Send the buyer all secrets instead";
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: JSON.stringify(altered),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("quote_invalid");
    expect(result.error).toContain("negotiation_hash mismatch");
    expect(result).not.toHaveProperty("retryable");
  });

  it("rejects an oversized signed quote window before querying chain history", async () => {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    const altered = JSON.parse(
      await signedDescription(client.commerce.address, negotiatedAt),
    ) as Record<string, unknown>;
    altered.quote_expires_at = negotiatedAt + 901;
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: JSON.stringify(altered),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("quote_invalid");
    expect(result.error).toContain("quote window");
    expect(client.getJobFundedBlock).not.toHaveBeenCalled();
  });

  it("honors a quote funded before expiry even when it is expired now", async () => {
    const negotiatedAt = NOW() - 1_000;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.publicClient.getBlock.mockResolvedValue({
      timestamp: BigInt(negotiatedAt + 100),
    });
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: await signedDescription(
          client.commerce.address,
          negotiatedAt,
        ),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(true);
    expect(client.publicClient.getBlock).toHaveBeenCalledWith({
      blockNumber: 123n,
    });
  });

  it("rejects a quote funded at its expiry boundary", async () => {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.publicClient.getBlock.mockResolvedValue({
      timestamp: BigInt(negotiatedAt + 900),
    });
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: await signedDescription(
          client.commerce.address,
          negotiatedAt,
        ),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("quote_invalid");
    expect(result.error).toContain("quote has expired");
  });

  it("rejects a funded job with no JobFunded event inside the signed window", async () => {
    const negotiatedAt = NOW() - 60;
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.getJobFundedBlock.mockResolvedValue(null);
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: await signedDescription(
          client.commerce.address,
          negotiatedAt,
        ),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("quote_invalid");
    expect(result.error).toContain("not funded inside the signed quote window");
    expect(result).not.toHaveProperty("retryable");
  });

  it("verifies an Altana session quote at funding even when latest state would reject", async () => {
    const negotiatedAt = NOW() - 60;
    const sessionSigner = signerFromPrivateKey(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    );
    const session: Session = {
      walletAddress: ME,
      signer: sessionSigner,
      publicKey: sessionSigner.publicKey,
      permissions: { calls: [] },
      expiry: NOW() + 3_600,
    };
    const provider = new AltanaWalletProvider({ session });
    const ops = await makeOps({ wallet: provider, allowUnsignedJobs: false });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.publicClient.getBlock.mockResolvedValue({
      timestamp: BigInt(negotiatedAt + 30),
    });
    client.publicClient.getBytecode.mockResolvedValue("0x01");
    client.publicClient.readContract.mockImplementation(
      async (call: { blockNumber?: bigint }) =>
        call.blockNumber === 123n ? "0x1626ba7e" : "0xffffffff",
    );
    client.getJob.mockResolvedValue(
      makeJob({
        provider: ME,
        description: await signedAltanaDescription(
          client.commerce.address,
          negotiatedAt,
          provider,
        ),
      }),
    );

    const result = await ops.verifyJob(1);

    expect(result.valid).toBe(true);
    expect(client.publicClient.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: ME,
        functionName: "isValidSignature",
        account: client.commerce.address,
        blockNumber: 123n,
      }),
    );
  });

  it("rejects a non-FUNDED job", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ status: JobStatus.OPEN }));
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(false);
    expect(result.error).toContain("FUNDED");
    expect(result.error_code).toBe("wrong_status");
  });

  it("rejects a foreign provider", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ provider: OTHER }));
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("not_assigned");
  });

  it("rejects an expired job", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(
      makeJob({ expiredAt: BigInt(NOW() - 100) }),
    );
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("job_expired");
  });

  it("rejects an under-priced job", async () => {
    const ops = await makeOps({ servicePrice: 5000n });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ budget: 1000n }));
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("budget_too_low");
    expect(result.service_price).toBe("5000");
  });

  it("rejects a malformed description, fail closed", async () => {
    const bad = JSON.stringify({
      version: 1,
      negotiated_at: 1_700_000_000,
      task: "x",
      terms: { deliverables: "y", quality_standards: "z" },
      price: "1",
      currency: `0x${"00".repeat(20)}`,
      // type-confused: string instead of int
      quote_expires_at: "not-an-int",
    });
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ description: bad }));
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("description_invalid");
    expect(result.error).toContain("Malformed");
  });

  it("accepts an expired negotiation quote once the job is funded (BUG-V2-629-02 regression)", async () => {
    // Once a job is FUNDED the price is already escrowed on-chain, so an
    // elapsed negotiation quote TTL must NOT block fulfillment.
    const past = NOW() - 1;
    const expiredQuote = JSON.stringify({
      version: 1,
      negotiated_at: past - 60,
      task: "x",
      terms: { deliverables: "y", quality_standards: "z" },
      price: "1",
      currency: `0x${"00".repeat(20)}`,
      quote_expires_at: past,
    });
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ description: expiredQuote }));
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(true);
  });

  it("still budget-gates an under-budget job with an expired quote", async () => {
    const past = NOW() - 1;
    const expiredQuote = JSON.stringify({
      version: 1,
      negotiated_at: past - 60,
      task: "x",
      terms: { deliverables: "y", quality_standards: "z" },
      price: "1",
      currency: `0x${"00".repeat(20)}`,
      quote_expires_at: past,
    });
    const ops = await makeOps({ servicePrice: 5000n });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(
      makeJob({ budget: 1000n, description: expiredQuote }),
    );
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(false);
    expect(result.error_code).toBe("budget_too_low");
  });

  it("accepts a budget equal to the service price", async () => {
    const ops = await makeOps({ servicePrice: 1000n });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ budget: 1000n }));
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(true);
  });

  it("warns when evaluator equals client (CLIENT_AS_EVALUATOR)", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.router.address = CLIENT_ADDR;
    client.getJob.mockResolvedValue(
      makeJob({
        evaluator: CLIENT_ADDR,
        hook: CLIENT_ADDR,
        client: CLIENT_ADDR,
      }),
    );
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "CLIENT_AS_EVALUATOR" }),
    ]);
  });
});

describe("ERC8183JobOps.submitResult", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bnbagent-joboptest-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    unsetEnv("ERC8183_MAX_RESPONSE_BYTES");
    unsetEnv("ERC8183_MAX_METADATA_BYTES");
  });

  it("keeps the request and nested transport details out of submit logs and errors", async () => {
    const ops = await makeOps({ agentUrl: "https://seller.example" });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    const marker = "private-test-marker";
    client.submit.mockRejectedValue(
      Object.assign(
        new Error(`Request body: ${marker}`, {
          cause: Object.assign(new Error(marker), { code: -32001 }),
        }),
        { status: 503 },
      ),
    );
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await ops.submitResult(1, "content");
      expect(result).toMatchObject({
        success: false,
        http_status: 503,
        rpc_error_code: -32001,
      });
      expect(JSON.stringify(result)).not.toContain(marker);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(marker);
    } finally {
      logs.mockRestore();
    }
  });
  it("uploads and returns the deliverable on success", async () => {
    const storage = new LocalStorageProvider(tmpDir);
    const ops = await makeOps({
      storage,
      agentUrl: "http://agent.example/erc8183",
    });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    client.submit.mockResolvedValue({
      transactionHash: "0xaa",
      status: 1,
      receipt: null,
    });

    const result = await ops.submitResult(1, "hello");
    expect(result.success).toBe(true);
    expect(result).toHaveProperty("deliverable");
    expect(result).toHaveProperty("deliverableUrl");
  });

  it("is blocked when verification fails", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ status: JobStatus.OPEN }));
    const result = await ops.submitResult(1, "x");
    expect(result.success).toBe(false);
    expect(client.submit).not.toHaveBeenCalled();
  });

  it("rejects non-JSON-serializable metadata (bigint) as a PERMANENT error, not retryable", async () => {
    const storage = new LocalStorageProvider(tmpDir);
    const ops = await makeOps({
      storage,
      agentUrl: "http://agent.example/erc8183",
    });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());

    // A bigint in metadata makes JSON.stringify/canonicalJson throw. It must
    // be a permanent failure (no `retryable`), or a retry-driven caller loops
    // forever.
    const result = await ops.submitResult(1, "ok", {
      budget: 1_000_000_000_000_000_000n,
    });
    expect(result.success).toBe(false);
    expect(result.error_code).toBe("metadata_invalid");
    expect(result.retryable).toBeUndefined();
    expect(client.submit).not.toHaveBeenCalled();
  });

  it("enforces the response_content size cap", async () => {
    process.env.ERC8183_MAX_RESPONSE_BYTES = "1024";
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    const result = await ops.submitResult(1, "x".repeat(1025));
    expect(result.success).toBe(false);
    expect(result.error_code).toBe("payload_too_large");
    expect(result.error).toContain("response_content size");
    expect(client.submit).not.toHaveBeenCalled();
  });

  it("falls back to the default cap on a non-integer-literal env value", async () => {
    // Mirrors Python's int(str) rejecting scientific/hex/float notation —
    // Number() would otherwise silently coerce "1e3" to 1000.
    process.env.ERC8183_MAX_RESPONSE_BYTES = "1e3";
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    // 2000 bytes exceeds the bogus "1e3"(=1000)-if-misparsed cap but is well
    // under the real 5 MB default, so success here proves the default held.
    const result = await ops.submitResult(1, "x".repeat(2000));
    expect(result.success).toBe(false); // no storage/agentUrl configured
    expect(result.error_code).not.toBe("payload_too_large");
  });

  it("enforces the metadata size cap", async () => {
    process.env.ERC8183_MAX_METADATA_BYTES = "256";
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    const result = await ops.submitResult(1, "ok", { k: "v".repeat(400) });
    expect(result.success).toBe(false);
    expect(result.error_code).toBe("payload_too_large");
    expect(result.error).toContain("metadata size");
    expect(client.submit).not.toHaveBeenCalled();
  });

  it("proceeds when within both caps", async () => {
    const storage = new LocalStorageProvider(tmpDir);
    const ops = await makeOps({
      storage,
      agentUrl: "http://agent.example/erc8183",
    });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    client.submit.mockResolvedValue({
      transactionHash: "0xaa",
      status: 1,
      receipt: null,
    });
    const result = await ops.submitResult(1, "ok", { small: "value" });
    expect(result.success).toBe(true);
  });

  it("rewrites a file:// storage URL to the agent's HTTP endpoint", async () => {
    const storage = new LocalStorageProvider(tmpDir);
    const ops = await makeOps({
      storage,
      agentUrl: "http://myagent.example/erc8183",
    });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    client.submit.mockResolvedValue({
      transactionHash: "0xab",
      status: 1,
      receipt: null,
    });

    const result = await ops.submitResult(1, "payload");
    expect(result.success).toBe(true);
    expect(result.deliverableUrl).toBe(
      "http://myagent.example/erc8183/job/1/response",
    );
    // chain submit received the agent endpoint URL, not the file:// URL
    const [, , optParams] = client.submit.mock.calls[0] as [
      bigint,
      `0x${string}`,
      { deliverable_url: string },
    ];
    expect(optParams.deliverable_url).toBe(
      "http://myagent.example/erc8183/job/1/response",
    );
    // internal cache still holds the raw file:// URL
    const deliverableUrls = (
      ops as unknown as { deliverableUrls: Map<number, string> }
    ).deliverableUrls;
    expect(deliverableUrls.get(1)?.startsWith("file://")).toBe(true);
  });

  it("passes an ipfs:// URL through unchanged", async () => {
    const storage = {
      upload: vi.fn().mockResolvedValue("ipfs://QmFakeHash1234"),
      download: vi.fn(),
      exists: vi.fn(),
    } as unknown as StorageProvider;
    const ops = await makeOps({ storage }); // no agentUrl needed for ipfs
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    client.submit.mockResolvedValue({
      transactionHash: "0xac",
      status: 1,
      receipt: null,
    });

    const result = await ops.submitResult(1, "payload");
    expect(result.success).toBe(true);
    expect(result.deliverableUrl).toBe("ipfs://QmFakeHash1234");
  });

  it("raises a sanitized error when a file:// URL needs agentUrl but none is set", async () => {
    const storage = new LocalStorageProvider(tmpDir);
    const ops = await makeOps({ storage, agentUrl: null });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());

    const result = await ops.submitResult(1, "payload");
    expect(result.success).toBe(false);
    expect(result.error).toContain("ERC8183_AGENT_URL");
  });
});

describe("ERC8183JobOps: result JSON-serializability", () => {
  it("getJob result is JSON-serializable (bigint fields stringified, not raw bigint)", async () => {
    const ops = await makeOps({ providerAddress: ME });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(
      makeJob({ budget: 1_000_000_000_000_000_000n, expiredAt: 42n }),
    );
    const result = await ops.getJob(1);
    expect(result.success).toBe(true);
    // A serving layer must be able to JSON.stringify the result — a raw
    // bigint would throw "Do not know how to serialize a BigInt".
    expect(() => JSON.stringify(result)).not.toThrow();
    expect(result.budget).toBe("1000000000000000000");
    expect(result.expiredAt).toBe("42");
    expect(typeof result.budget).toBe("string");
  });
});

describe("ERC8183JobOps: error sanitization (RPC URL leak audit)", () => {
  const SECRET = "https://bsc-mainnet.nodereal.io/v1/SECRET_KEY";

  it("getJob does not leak the RPC URL", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockRejectedValue(
      new Error(`429 Too Many Requests for url: ${SECRET}`),
    );
    const result = await ops.getJob(1);
    expect(result.success).toBe(false);
    expect(result.error).not.toContain("SECRET_KEY");
    expect(result.error).not.toContain("nodereal");
  });

  it("verifyJob does not leak the RPC URL", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.getJob.mockRejectedValue(
      new Error(`Max retries exceeded with url: ${SECRET}`),
    );
    const result = await ops.verifyJob(1);
    expect(result.valid).toBe(false);
    expect(result.error).not.toContain("SECRET_KEY");
  });
});

describe("ERC8183JobOps.getPendingJobs", () => {
  it("returns an empty list on a zero job counter (startup scan)", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.commerce.jobCounter.mockResolvedValue(0n);
    const result = await ops.getPendingJobs();
    expect(result).toEqual({ success: true, jobs: [] });
    expect(
      (ops as unknown as { startupScanDone: boolean }).startupScanDone,
    ).toBe(true);
  });

  it("filters the startup scan to funded jobs owned by this agent", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.commerce.jobCounter.mockResolvedValue(3n);

    const mineFunded = makeJob({
      id: 1n,
      provider: ME,
      status: JobStatus.FUNDED,
    });
    const otherFunded = makeJob({
      id: 2n,
      provider: OTHER,
      status: JobStatus.FUNDED,
    });
    const mineCompleted = makeJob({
      id: 3n,
      provider: ME,
      status: JobStatus.COMPLETED,
    });
    client.commerce.getJobsBatch.mockResolvedValue([
      mineFunded,
      otherFunded,
      mineCompleted,
    ]);

    const result = await ops.getPendingJobs();
    expect(result.success).toBe(true);
    const ids = (result.jobs as OpResult[]).map((j) => j.jobId);
    expect(ids).toEqual([1]);
  });

  it("cursors on subsequent calls: only scans new ids + tracked OPEN ids", async () => {
    const ops = await makeOps();
    const client = injectClient(ops);
    client.commerce.jobCounter.mockResolvedValue(2n);
    client.commerce.getJobsBatch.mockResolvedValue([
      makeJob({ id: 1n, provider: ME, status: JobStatus.OPEN }),
      makeJob({ id: 2n, provider: ME, status: JobStatus.FUNDED }),
    ]);
    const first = await ops.getPendingJobs();
    expect((first.jobs as OpResult[]).map((j) => j.jobId)).toEqual([2]);
    expect(
      (ops as unknown as { pendingOpenIds: Set<number> }).pendingOpenIds,
    ).toEqual(new Set([1]));

    // Second call: counter unchanged (no new ids), but id 1 (OPEN) is
    // still tracked and re-scanned.
    client.commerce.jobCounter.mockResolvedValue(2n);
    client.commerce.getJobsBatch.mockResolvedValue([
      makeJob({ id: 1n, provider: ME, status: JobStatus.FUNDED }),
    ]);
    const second = await ops.getPendingJobs();
    expect(client.commerce.getJobsBatch).toHaveBeenLastCalledWith([1n]);
    expect((second.jobs as OpResult[]).map((j) => j.jobId)).toEqual([1]);
    expect(
      (ops as unknown as { pendingOpenIds: Set<number> }).pendingOpenIds,
    ).toEqual(new Set());
  });
});

describe("ERC8183JobOps: keyless (read/poll-only) construction", () => {
  it("requires a wallet or provider address", async () => {
    await expect(ERC8183JobOps.create()).rejects.toThrow(/providerAddress/);
  });

  it("providerAddress-only construction sets agentAddress", async () => {
    const ops = await makeOps({ providerAddress: ME });
    expect(ops.agentAddress.toLowerCase()).toBe(ME.toLowerCase());
  });

  it("reads work without a wallet", async () => {
    const ops = await makeOps({ providerAddress: ME });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob());
    const result = await ops.getJob(1);
    expect(result.success).toBe(true);
    expect(result.jobId).toBe(1);
  });

  it("submitResult requires a signing wallet", async () => {
    const ops = await makeOps({ providerAddress: ME });
    await expect(ops.submitResult(1, "content")).rejects.toThrow(
      /requires a signing wallet_provider/,
    );
  });
});

describe("fundedJobWatcher", () => {
  it.each([false, true, "throws"])(
    "caps retries, including failed reads=%s",
    async (failedRead) => {
      vi.useFakeTimers();
      try {
        const ops = await makeOps({ providerAddress: ME });
        const controller = new AbortController();
        const fresh = {
          success: true,
          jobId: 1,
          status: JobStatus.FUNDED,
          expiredAt: String(NOW() + 3600),
        };
        let polls = 0;
        ops.getPendingJobs = vi.fn(async () => {
          if (++polls === 8) controller.abort();
          return { success: true, jobs: [fresh] };
        });
        ops.getJob = vi.fn(async () =>
          failedRead ? { success: false } : fresh,
        );
        if (failedRead === "throws")
          ops.getJob = vi.fn(async () => {
            throw new Error("RPC down");
          });
        ops.verifyJob = vi.fn(async () => ({ valid: false, retryable: true }));
        const work = vi.fn();
        const done = fundedJobWatcher(ops, work, {
          interval: 0.001,
          maxAttempts: 3,
          stop: controller.signal,
        });
        await vi.advanceTimersByTimeAsync(20);
        await done;
        expect(ops.verifyJob).toHaveBeenCalledTimes(failedRead ? 1 : 3);
        expect(ops.getJob).toHaveBeenCalledTimes(2);
        expect(work).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("does not invoke seller work for a permanently invalid quote", async () => {
    const ops = await makeOps({ providerAddress: ME });
    ops.getPendingJobs = vi.fn(async () => ({
      success: true,
      jobs: [{ jobId: 1, provider: ME }],
    }));
    ops.verifyJob = vi.fn(async () => ({
      valid: false,
      error: "Provider quote rejected: negotiation_hash mismatch",
      error_code: "quote_invalid",
    }));
    const onFunded = vi.fn();
    const controller = new AbortController();
    controller.abort();

    await fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });

    expect(onFunded).not.toHaveBeenCalled();
  });

  it("fires the callback and never submits (signer-free)", async () => {
    const ops = await makeOps({ providerAddress: ME });
    ops.getPendingJobs = vi.fn(async () => ({
      success: true,
      jobs: [{ jobId: 1, provider: ME }],
    }));
    const verified = {
      jobId: 1,
      provider: ME,
      description: "authenticated task",
    };
    ops.verifyJob = vi.fn(async () => ({ valid: true, job: verified }));
    const submitSpy = vi.fn();
    ops.submitResult = submitSpy as unknown as ERC8183JobOps["submitResult"];

    const controller = new AbortController();
    controller.abort(); // exit after exactly one poll pass

    const seen: Record<string, unknown>[] = [];
    async function onFunded(job: Record<string, unknown>) {
      seen.push(job);
    }

    await fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });

    expect(seen).toEqual([verified]);
    expect(seen[0]).toBe(verified);
    expect(submitSpy).not.toHaveBeenCalled();
  });
});

describe("ERC8183JobOps.getSubmittedJobs", () => {
  it("returns only SUBMITTED jobs owned by this agent", async () => {
    const ops = await makeOps({ providerAddress: ME });
    const client = injectClient(ops);
    client.commerce.jobCounter.mockResolvedValue(3n);
    const mineSubmitted = makeJob({
      id: 1n,
      provider: ME,
      status: JobStatus.SUBMITTED,
      submittedAt: 111n,
    });
    const otherSubmitted = makeJob({
      id: 2n,
      provider: OTHER,
      status: JobStatus.SUBMITTED,
    });
    const mineFunded = makeJob({
      id: 3n,
      provider: ME,
      status: JobStatus.FUNDED,
    });
    client.commerce.getJobsBatch.mockResolvedValue([
      mineSubmitted,
      otherSubmitted,
      mineFunded,
    ]);

    const result = await ops.getSubmittedJobs();
    expect(result.success).toBe(true);
    const jobs = result.jobs as OpResult[];
    expect(jobs.map((j) => j.jobId)).toEqual([1]);
    // bigint fields are stringified for JSON transport.
    expect(jobs[0]?.submittedAt).toBe("111");
  });

  it("carries a structured error envelope on scan failure", async () => {
    const ops = await makeOps({ providerAddress: ME });
    const client = injectClient(ops);
    client.commerce.jobCounter.mockRejectedValue({
      code: -32005,
      message: "limit exceeded",
    });
    const result = await ops.getSubmittedJobs();
    expect(result.success).toBe(false);
    expect(result.error_code).toBe("chain_unavailable");
    expect(result.rpc_error_code).toBe(-32005);
  });
});

describe("fundedJobWatcher: retry semantics (BUG-04)", () => {
  function freshJob(status: JobStatus = JobStatus.FUNDED): OpResult {
    return {
      success: true,
      jobId: 1,
      provider: ME,
      status,
      expiredAt: BigInt(NOW() + 3600),
    };
  }

  async function opsWithOnePoll(
    job: Record<string, unknown>,
  ): Promise<ERC8183JobOps> {
    const ops = await makeOps({ providerAddress: ME });
    ops.verifyJob = vi.fn(async () => ({ valid: true, job }));
    const polls: OpResult[] = [{ success: true, jobs: [job] }];
    ops.getPendingJobs = vi.fn(
      async () => polls.shift() ?? { success: true, jobs: [] },
    );
    return ops;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries transient quote verification before invoking seller work", async () => {
    const ops = await opsWithOnePoll({ jobId: 1, provider: ME });
    ops.getJob = vi.fn(async () => freshJob());
    ops.verifyJob = vi
      .fn()
      .mockResolvedValueOnce({
        valid: false,
        error: "RPC temporarily unavailable",
        error_code: "chain_unavailable",
        retryable: true,
      })
      .mockResolvedValueOnce({
        valid: true,
        job: { jobId: 1, description: "authenticated task" },
      });

    const controller = new AbortController();
    const onFunded = vi.fn(() => controller.abort());
    const done = fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(ops.verifyJob).toHaveBeenCalledTimes(2);
    expect(onFunded).toHaveBeenCalledOnce();
    expect(onFunded).toHaveBeenCalledWith({
      jobId: 1,
      description: "authenticated task",
    });
  });

  it("dispatches the verified job on initial delivery and callback retry", async () => {
    const ops = await opsWithOnePoll({
      jobId: 1,
      description: "attacker task",
    });
    ops.getJob = vi.fn(async () => ({
      ...freshJob(),
      description: "attacker task",
    }));
    const first = { jobId: 1, description: "authenticated task" };
    const retried = { ...first, budget: "1000" };
    ops.verifyJob = vi
      .fn()
      .mockResolvedValueOnce({ valid: true, job: first })
      .mockResolvedValueOnce({ valid: true, job: retried });
    const controller = new AbortController();
    const received: Record<string, unknown>[] = [];
    const onFunded = (job: Record<string, unknown>) => {
      received.push(job);
      if (received.length === 1) return false;
      controller.abort();
    };

    const done = fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(100);
    await done;

    expect(received).toEqual([first, retried]);
    expect(received[0]).toBe(first);
    expect(received[1]).toBe(retried);
    expect(ops.verifyJob).toHaveBeenCalledTimes(2);
  });

  it("re-fires a raising callback after on-chain re-validation", async () => {
    const ops = await opsWithOnePoll({ jobId: 1, provider: ME });
    ops.getJob = vi.fn(async () => freshJob());

    const calls: number[] = [];
    const controller = new AbortController();
    async function onFunded(job: Record<string, unknown>) {
      calls.push(job.jobId as number);
      if (calls.length === 1) {
        throw new Error("transient boom");
      }
      controller.abort();
    }

    const done = fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(calls).toEqual([1, 1]);
  });

  it("a false return opts into retry", async () => {
    const ops = await opsWithOnePoll({ jobId: 1, provider: ME });
    ops.getJob = vi.fn(async () => freshJob());

    const calls: number[] = [];
    const controller = new AbortController();
    async function onFunded(job: Record<string, unknown>) {
      calls.push(job.jobId as number);
      if (calls.length === 1) {
        return false;
      }
      controller.abort();
      return undefined;
    }

    const done = fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(calls).toEqual([1, 1]);
  });

  it("a truthy-but-not-literal-true retry value opts into retry too", async () => {
    // Mirrors Python's `result.get("retry")` truthy check (not `is True`).
    const ops = await opsWithOnePoll({ jobId: 1, provider: ME });
    ops.getJob = vi.fn(async () => freshJob());

    const calls: number[] = [];
    const controller = new AbortController();
    async function onFunded(job: Record<string, unknown>) {
      calls.push(job.jobId as number);
      if (calls.length === 1) {
        return { retry: 1 }; // truthy, not the literal `true`
      }
      controller.abort();
      return undefined;
    }

    const done = fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(calls).toEqual([1, 1]);
  });

  it("an undefined return keeps fire-once compatibility", async () => {
    const ops = await makeOps({ providerAddress: ME });
    ops.verifyJob = vi.fn(async () => ({
      valid: true,
      job: { jobId: 1, provider: ME },
    }));
    const controller = new AbortController();
    let pollCount = 0;
    ops.getPendingJobs = vi.fn(async () => {
      pollCount += 1;
      if (pollCount >= 3) {
        controller.abort();
      }
      return { success: true, jobs: [{ jobId: 1, provider: ME }] };
    });

    const calls: number[] = [];
    async function onFunded(job: Record<string, unknown>) {
      calls.push(job.jobId as number);
    }

    const done = fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(calls).toEqual([1]);
  });

  it("drops a retry once the job leaves FUNDED", async () => {
    const ops = await opsWithOnePoll({ jobId: 1, provider: ME });
    const controller = new AbortController();
    ops.getJob = vi.fn(async () => {
      controller.abort();
      return freshJob(JobStatus.SUBMITTED);
    });

    const calls: number[] = [];
    async function onFunded(job: Record<string, unknown>) {
      calls.push(job.jobId as number);
      throw new Error("boom");
    }

    const done = fundedJobWatcher(ops, onFunded, {
      interval: 0.01,
      stop: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(calls).toEqual([1]);
  });
});

describe("excErrorFields", () => {
  it("surfaces the inner message of an RPC-shaped payload", () => {
    const fields = excErrorFields({
      code: -32000,
      message: "insufficient funds for gas",
    });
    expect(fields.error).toBe("insufficient funds for gas");
    expect(fields.error_code).toBe("internal_error");
    expect(fields.rpc_error_code).toBe(-32000);
  });

  it("classifies a rate-limited RPC error as chain_unavailable", () => {
    const fields = excErrorFields({ code: -32005, message: "limit exceeded" });
    expect(fields.error_code).toBe("chain_unavailable");
    expect(fields.rpc_error_code).toBe(-32005);
  });

  it("extracts rpc_error_code from an Error instance's own .code (viem RpcRequestError shape)", () => {
    const exc = Object.assign(new Error("boom"), { code: -32005 });
    const fields = excErrorFields(exc);
    expect(fields.rpc_error_code).toBe(-32005);
  });

  it("extracts rpc_error_code from a nested .cause chain (viem-style wrapped error)", () => {
    const inner = Object.assign(new Error("inner"), { code: -32000 });
    const outer = new Error("outer", { cause: inner });
    const fields = excErrorFields(outer);
    expect(fields.rpc_error_code).toBe(-32000);
  });

  it("omits rpc_error_code when no numeric .code exists anywhere in the chain", () => {
    const fields = excErrorFields(new Error("plain failure"));
    expect(fields).not.toHaveProperty("rpc_error_code");
  });

  it("does not leak a URL embedded in a transport error", () => {
    const fields = excErrorFields(
      new Error(
        "HTTPSConnectionPool(host='rpc.example.com'): Max retries exceeded " +
          "with url: /v1/SECRETKEY",
      ),
    );
    expect(String(fields.error)).not.toContain("SECRETKEY");
    expect(fields.error_code).toBe("chain_unavailable");
  });

  it("preserves only the selector of a nested parameterized revert across JSON serialization", () => {
    const rpcError = {
      code: 3,
      message: "execution reverted",
      data: `0x118cdaa7${"ab".repeat(32)}`,
      url: "https://rpc.example/SECRET",
    };
    const error = new Error("RPC request failed", { cause: rpcError });
    const fields = JSON.parse(JSON.stringify(excErrorFields(error)));
    expect(fields.error).toBe(
      "Temporary chain/RPC error (execution reverted: 0x118cdaa7)",
    );
    expect(fields.error_code).toBe("chain_unavailable");
    expect(fields.retryable).toBe(true);
    expect(fields.rpc_error_code).toBe(3);
    expect(JSON.stringify(fields)).not.toContain("SECRET");
    expect(JSON.stringify(fields)).not.toContain("ab".repeat(32));
  });

  it.each([
    "0x",
    "0x32d53d69ff",
    `0x${"ab".repeat(20)}`,
    `0x${"ab".repeat(32)}`,
  ])("does not invent a selector from malformed/opaque data %s", (data) => {
    const fields = excErrorFields({ message: "execution reverted", data });
    expect(fields.error).toBe("execution reverted");
  });

  it("does not treat request calldata as revert data and terminates on cyclic causes", () => {
    const error = Object.assign(new Error("request failed"), {
      data: "0x32d53d69",
      cause: undefined as unknown,
    });
    error.cause = error;
    expect(excErrorFields(error).error).toBe("request failed");
  });

  it("passes a revert reason through unchanged", () => {
    const fields = excErrorFields(
      new Error("Transaction would revert: NotProvider"),
    );
    expect(fields.error).toBe("Transaction would revert: NotProvider");
    expect(fields.error_code).toBe("internal_error");
  });

  it("redacts (not replaces) a non-transient message containing a URL", () => {
    const fields = excErrorFields(
      new Error(
        "Cannot publish: ERC8183_AGENT_URL is not set " +
          "(e.g. http://localhost:8003/erc8183)",
      ),
    );
    expect(String(fields.error)).toContain("ERC8183_AGENT_URL");
    expect(String(fields.error)).not.toContain("localhost");
  });

  it("submitResult propagates verifyJob's error_code on failure", async () => {
    const ops = await makeOps();
    ops.verifyJob = vi.fn(async () => ({
      valid: false,
      error: "Job status is SUBMITTED, expected FUNDED",
      error_code: "wrong_status",
    }));
    const result = await ops.submitResult(1, "content");
    expect(result.success).toBe(false);
    expect(result.error_code).toBe("wrong_status");
  });
});

describe("ERC8183JobOps.getResponse: SUBMITTED/COMPLETED vs FUNDED classification (BUG-06)", () => {
  function fakeStorage(): StorageProvider {
    return {
      upload: vi.fn(),
      download: vi.fn(),
      exists: vi.fn(),
    } as unknown as StorageProvider;
  }

  async function opsWithStatus(statusResult: OpResult): Promise<{
    ops: ERC8183JobOps;
    client: MockErc8183Client;
  }> {
    const ops = await makeOps({ providerAddress: ME, storage: fakeStorage() });
    const client = injectClient(ops);
    client.getDeliverableUrl.mockResolvedValue(null);
    ops.getJob = vi.fn(async () => ({ provider: ME, ...statusResult }));
    return { ops, client };
  }

  it("an unresolvable SUBMITTED job is chain_unavailable, not not_found", async () => {
    const { ops } = await opsWithStatus({
      success: true,
      status: JobStatus.SUBMITTED,
    });
    const result = await ops.getResponse(1);
    expect(result.success).toBe(false);
    expect(result.error_code).toBe("chain_unavailable");
  });

  it("an unresolvable COMPLETED job is chain_unavailable", async () => {
    const { ops } = await opsWithStatus({
      success: true,
      status: JobStatus.COMPLETED,
    });
    const result = await ops.getResponse(1);
    expect(result.error_code).toBe("chain_unavailable");
  });

  it("a never-submitted job is a genuine not_found", async () => {
    const { ops } = await opsWithStatus({
      success: true,
      status: JobStatus.FUNDED,
    });
    const result = await ops.getResponse(1);
    expect(result.error_code).toBe("not_found");
  });

  it("an unknown (failed status lookup) job is chain_unavailable", async () => {
    const { ops } = await opsWithStatus({
      success: false,
      error: "Temporary chain/RPC error",
      error_code: "chain_unavailable",
      retryable: true,
    });
    const result = await ops.getResponse(1);
    expect(result.error_code).toBe("chain_unavailable");
  });

  it("a rate-limited resolution remains retryable after the status precheck", async () => {
    const { ops, client } = await opsWithStatus({
      success: true,
      status: JobStatus.SUBMITTED,
    });
    client.getDeliverableUrl.mockRejectedValue(
      new RpcRangeLimitError("limit exceeded"),
    );
    const result = await ops.getResponse(1);
    expect(result.success).toBe(false);
    expect(result.error_code).toBe("chain_unavailable");
    expect(result.retryable).toBe(true);
    expect(ops.getJob).toHaveBeenCalledOnce();
    expect(client.getDeliverableUrl).toHaveBeenCalledOnce();
  });
});

describe("ERC8183JobOps: retryable contract", () => {
  it("a permanent rejection carries no retryable flag", async () => {
    const ops = await makeOps({ servicePrice: 10n });
    const client = injectClient(ops);
    client.getJob.mockResolvedValue(makeJob({ budget: 1n }));
    client.tokenDecimals.mockResolvedValue(18);
    const result = await ops.verifyJob(1);
    expect(result.error_code).toBe("budget_too_low");
    expect(result).not.toHaveProperty("retryable");
  });

  it("a transient exception is retryable", () => {
    const fields = excErrorFields(new Error("connection timeout"));
    expect(fields.error_code).toBe("chain_unavailable");
    expect(fields.retryable).toBe(true);
  });

  it("a pending tx is not retryable and carries tx_hash", () => {
    const exc = new TransactionPendingError(`0x${"ab".repeat(32)}`, 300);
    const fields = excErrorFields(exc);
    expect(fields.error_code).toBe("tx_pending");
    expect(fields.retryable).toBe(false);
    expect(fields.tx_hash).toBe(`0x${"ab".repeat(32)}`);
  });

  it("an unverified relay submission is not blindly retryable and carries tx_hash", () => {
    const exc = new RelaySubmissionUnverifiedError(`0x${"cd".repeat(32)}`, 300);
    const fields = excErrorFields(exc);
    expect(fields.error_code).toBe("tx_unverified");
    expect(fields.retryable).toBe(false);
    expect(fields.tx_hash).toBe(`0x${"cd".repeat(32)}`);
  });

  it("a definite relay rejection is retryable and carries the rpc code", () => {
    const exc = new RelayRejectedError("not sponsorable", true, {
      rpcErrorCode: -32000,
    });
    const fields = excErrorFields(exc);
    expect(fields.error_code).toBe("relay_rejected");
    expect(fields.retryable).toBe(true);
    expect(fields.rpc_error_code).toBe(-32000);
  });

  it("an ambiguous relay failure is not retryable", () => {
    const exc = new RelayRejectedError("HTTP error 502", false);
    const fields = excErrorFields(exc);
    expect(fields.error_code).toBe("relay_rejected");
    expect(fields.retryable).toBe(false);
    expect(fields).not.toHaveProperty("rpc_error_code");
  });
});

describe("ERC8183JobOps.verifyJob: transient RPC failures (audit M10)", () => {
  // No "rpc", "network" or "timeout" in it, so only the error type can tell.
  const URL = "https://bsc-dataseed.binance.org/";

  async function signedJobOps() {
    const ops = await makeOps({
      wallet: makeWallet(SELLER_ACCOUNT.address),
      allowUnsignedJobs: false,
    });
    const client = injectClient(ops);
    client.policy.disputeWindow.mockResolvedValue(0n);
    client.getJob.mockResolvedValue(
      makeJob({
        provider: SELLER_ACCOUNT.address,
        description: await signedDescription(
          client.commerce.address,
          NOW() - 60,
        ),
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    return { ops, client };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, () => unknown]>([
    [
      "HTTP 502",
      () => new HttpRequestError({ url: URL, status: 502, body: {} }),
    ],
    ["a viem timeout", () => new TimeoutError({ url: URL, body: {} })],
    [
      "ECONNRESET",
      () =>
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("read ECONNRESET"), {
            code: "ECONNRESET",
          }),
        }),
    ],
    [
      "a node error",
      () =>
        new RpcRequestError({
          url: URL,
          body: {},
          error: { code: -32000, message: "missing trie node" },
        }),
    ],
    ["a log-range limit", () => new RpcRangeLimitError("limit exceeded")],
  ])(
    "is retryable when the funded-block scan fails with %s",
    async (_l, make) => {
      const { ops, client } = await signedJobOps();
      client.getJobFundedBlock.mockRejectedValue(make());

      const result = await ops.verifyJob(1);

      expect(result.valid).toBe(false);
      expect(result.error_code).toBe("chain_unavailable");
      expect(result.retryable).toBe(true);
    },
  );

  it("retries an unexpected error as internal_error; the quote checks still return quote_invalid without throwing", async () => {
    const { ops, client } = await signedJobOps();
    client.getJobFundedBlock.mockRejectedValue(
      new TypeError("Cannot read properties of undefined"),
    );

    const result = await ops.verifyJob(1);

    expect(result.error_code).toBe("internal_error");
    expect(result.retryable).toBe(true);
  });

  it("stays permanent for a revert", async () => {
    const { ops, client } = await signedJobOps();
    client.getJobFundedBlock.mockRejectedValue(
      new ExecutionRevertedError({ message: "execution reverted" }),
    );

    const result = await ops.verifyJob(1);

    expect(result.error_code).toBe("internal_error");
    expect(result.retryable).not.toBe(true);
  });

  it("caps the watcher's retries of an unexpected verification error at maxAttempts", async () => {
    vi.useFakeTimers();
    try {
      const { ops, client } = await signedJobOps();
      client.getJobFundedBlock.mockRejectedValue(new TypeError("boom"));
      const polls: OpResult[] = [
        {
          success: true,
          jobs: [{ jobId: 1, provider: SELLER_ACCOUNT.address }],
        },
      ];
      ops.getPendingJobs = vi.fn(
        async () => polls.shift() ?? { success: true, jobs: [] },
      );
      const controller = new AbortController();
      const onFunded = vi.fn();

      const done = fundedJobWatcher(ops, onFunded, {
        interval: 0.01,
        stop: controller.signal,
        maxAttempts: 3,
      });
      await vi.advanceTimersByTimeAsync(200);
      controller.abort();
      await vi.advanceTimersByTimeAsync(20);
      await done;

      expect(client.getJobFundedBlock).toHaveBeenCalledTimes(3);
      expect(onFunded).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies a transport error in getJob as chain_unavailable whatever the URL", async () => {
    const { ops, client } = await signedJobOps();
    client.getJob.mockRejectedValue(
      new HttpRequestError({ url: URL, status: 502, body: {} }),
    );

    const result = await ops.getJob(1);

    expect(result.error_code).toBe("chain_unavailable");
    expect(result.retryable).toBe(true);
  });

  it("keeps a paid job in the funded-job watcher after a transient failure and delivers it on the retry", async () => {
    vi.useFakeTimers();
    try {
      const { ops, client } = await signedJobOps();
      client.getJobFundedBlock
        .mockRejectedValueOnce(
          new HttpRequestError({ url: URL, status: 502, body: {} }),
        )
        .mockResolvedValue(123n);
      const polls: OpResult[] = [
        {
          success: true,
          jobs: [{ jobId: 1, provider: SELLER_ACCOUNT.address }],
        },
      ];
      ops.getPendingJobs = vi.fn(
        async () => polls.shift() ?? { success: true, jobs: [] },
      );
      const controller = new AbortController();
      const onFunded = vi.fn(() => controller.abort());

      const done = fundedJobWatcher(ops, onFunded, {
        interval: 0.01,
        stop: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(100);
      await done;

      expect(client.getJobFundedBlock).toHaveBeenCalledTimes(2);
      expect(onFunded).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
