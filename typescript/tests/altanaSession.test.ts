/**
 * Byte-exact Altana session serde (`src/wallets/altana/session.ts`) and the
 * default agent permissions builder (`src/wallets/altana/permissions.ts`).
 *
 * Uses the REAL `@altananetwork/sdk` (a devDependency) rather than a mock:
 * `signerFromPrivateKey` is pure offline crypto, and the whole point of the
 * serde contract is fidelity against the actual SDK's signer
 * reconstruction — a mock could drift from exactly the thing these tests
 * exist to pin (the on-chain hash commitment over the granted bytes).
 */

import { signerFromPrivateKey } from "@altananetwork/sdk";
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { NETWORKS } from "../src/config.js";
import { BNB_CHAIN_ADDRESSES } from "../src/networks/addresses.js";
import { AssetId, getAsset } from "../src/networks/assets.js";
import {
  AgentAuthorizationPolicy,
  DEFAULT_NATIVE_GAS_ALLOWANCE_WEI,
  defaultAgentPermissions,
} from "../src/wallets/altana/permissions.js";
import {
  ALTANA_SESSION_VERSION,
  deserializeSession,
  serializeSession,
} from "../src/wallets/altana/session.js";
import type {
  AltanaSession,
  AltanaSigner,
} from "../src/wallets/altana/types.js";

const SESSION_PK: `0x${string}` = `0x${"ab".repeat(32)}`;
const OTHER_PK: `0x${string}` = `0x${"cd".repeat(32)}`;
const WALLET: `0x${string}` = getAddress(`0x${"11".repeat(20)}`);
const TOKEN: `0x${string}` = getAddress(`0x${"22".repeat(20)}`);
const EXPIRY = 1_767_225_600;

/** A realistic granted session: token cap + native gas cap, one call rule. */
function makeSession(): AltanaSession {
  const signer = signerFromPrivateKey(SESSION_PK);
  return {
    walletAddress: WALLET,
    signer,
    publicKey: signer.publicKey,
    permissions: {
      calls: [{ to: TOKEN }],
      spend: [
        { limit: 10n ** 18n, period: "day", token: TOKEN },
        { limit: 10n ** 16n, period: "day" },
      ],
    },
    expiry: EXPIRY,
  };
}

describe("serializeSession / deserializeSession", () => {
  it("restores the 0.7.1 v1 envelope with the original signer and exact grant", async () => {
    const original = makeSession();
    const legacy = JSON.stringify({
      version: 1,
      walletAddress: WALLET,
      publicKey: original.publicKey,
      expiry: EXPIRY,
      permissions: {
        calls: [{ to: TOKEN }],
        spend: [
          {
            limit: { $bigint: "1000000000000000000" },
            period: "day",
            token: TOKEN,
          },
          { limit: { $bigint: "10000000000000000" }, period: "day" },
        ],
      },
      signer: { type: "privateKey", privateKey: SESSION_PK },
    });
    const restored = await deserializeSession(legacy);
    expect(restored.permissions).toEqual(original.permissions);
    expect(serializeSession(restored)).toBe(legacy);
    expect(restored.signer.publicKey).toBe(original.publicKey);
  });

  it("round-trips a session: bigint limits restored, fields verbatim, signer usable", async () => {
    const original = makeSession();
    const restored = await deserializeSession(serializeSession(original));

    expect(restored.walletAddress).toBe(original.walletAddress);
    expect(restored.publicKey).toBe(original.publicKey);
    expect(restored.expiry).toBe(original.expiry);
    // Deep-equality on permissions covers key order-insensitive structure;
    // the bigint checks pin the type (a number here breaks the on-chain
    // hash commitment).
    expect(restored.permissions).toEqual(original.permissions);
    const spend = restored.permissions.spend ?? [];
    expect(typeof spend[0]?.limit).toBe("bigint");
    expect(spend[0]?.limit).toBe(10n ** 18n);
    expect(typeof spend[1]?.limit).toBe("bigint");
    // The rebuilt signer is the same key: same publicKey, and it signs.
    expect(restored.signer.type).toBe("privateKey");
    expect(restored.signer.publicKey).toBe(original.signer.publicKey);
    const digest: `0x${string}` = `0x${"00".repeat(32)}`;
    expect(await restored.signer.signDigest(digest)).toBe(
      await original.signer.signDigest(digest),
    );
  });

  it("re-serializing a restored session is byte-identical (the on-chain hash contract)", async () => {
    const first = serializeSession(makeSession());
    const second = serializeSession(await deserializeSession(first));
    expect(second).toBe(first);
  });

  it("refuses to restore when the stored key does not derive the stored publicKey", async () => {
    const envelope = JSON.parse(serializeSession(makeSession())) as Record<
      string,
      unknown
    >;
    // Splice in another session's publicKey — simulates a corrupted or
    // hand-assembled file.
    envelope.publicKey = signerFromPrivateKey(OTHER_PK).publicKey;
    await expect(deserializeSession(JSON.stringify(envelope))).rejects.toThrow(
      /integrity check failed/,
    );
  });

  it("rejects non-privateKey signers with guidance (serialize and restore)", async () => {
    const passkeySigner: AltanaSigner = {
      type: "passkey",
      address: `0x${"00".repeat(20)}`,
      publicKey: `0x${"aa".repeat(33)}`,
      signDigest: async () => `0x${"bb".repeat(65)}`,
    };
    const session = { ...makeSession(), signer: passkeySigner };
    expect(() => serializeSession(session)).toThrow(/privateKey session/);
    expect(() => serializeSession(session)).toThrow(/passkey/);

    // A privateKey-typed signer without an accessible raw key is equally
    // unserializable (custom signer wrapping an HSM, say).
    const keylessSigner = {
      ...makeSession().signer,
      _privateKey: undefined,
    } as unknown as AltanaSigner;
    expect(() =>
      serializeSession({ ...makeSession(), signer: keylessSigner }),
    ).toThrow(/privateKey session/);

    // Restore path: a stored non-privateKey signer is refused too.
    const envelope = JSON.parse(serializeSession(makeSession())) as Record<
      string,
      unknown
    >;
    envelope.signer = { type: "passkey" };
    await expect(deserializeSession(JSON.stringify(envelope))).rejects.toThrow(
      /privateKey session/,
    );
  });

  it("rejects unknown envelope versions and non-envelope input", async () => {
    const envelope = JSON.parse(serializeSession(makeSession())) as Record<
      string,
      unknown
    >;
    envelope.version = ALTANA_SESSION_VERSION + 1;
    await expect(deserializeSession(JSON.stringify(envelope))).rejects.toThrow(
      /unsupported Altana session version/,
    );

    await expect(deserializeSession("not json at all")).rejects.toThrow(
      /invalid JSON/,
    );
    await expect(deserializeSession('"a string"')).rejects.toThrow(
      /expected a JSON object/,
    );
  });
});

describe("defaultAgentPermissions", () => {
  it("whitelists only explicit target+selector pairs and caps token + native spend", () => {
    const permissions = defaultAgentPermissions({
      chainId: 97,
      tokenSpend: { limit: 5n * 10n ** 18n },
    });

    const testnet = NETWORKS["bsc-testnet"];
    const paymentToken = BNB_CHAIN_ADDRESSES[97]?.paymentToken;
    expect(testnet).toBeDefined();
    expect(paymentToken).toBeDefined();
    if (!testnet || !paymentToken) return;
    expect(permissions.calls).toHaveLength(17);
    expect(permissions.calls).toContainEqual({
      to: getAddress(testnet.registryContract),
      signature: "register(string,(string,bytes)[])",
    });
    expect(permissions.calls).toContainEqual({
      to: getAddress(testnet.commerceContract),
      signature: "submit(uint256,bytes32,bytes)",
    });
    expect(permissions.calls).toContainEqual({
      to: getAddress(testnet.commerceContract),
      signature:
        "createJobWithToken(address,address,uint256,string,address,address)",
    });
    expect(
      permissions.calls?.some(
        (call) => "to" in call && call.to === paymentToken,
      ),
    ).toBe(false);
    expect(
      permissions.calls?.every((call) => "to" in call && "signature" in call),
    ).toBe(true);

    const spend = permissions.spend ?? [];
    expect(spend).toHaveLength(2);
    expect(spend[0]).toEqual({
      limit: 5n * 10n ** 18n,
      period: "day",
      token: paymentToken,
    });
    // The native entry is present even though nativeSpend was omitted —
    // without it the session cannot pay its own gas (NoSpendPermissions).
    expect(spend[1]).toEqual({
      limit: DEFAULT_NATIVE_GAS_ALLOWANCE_WEI,
      period: "day",
    });
    expect(spend[1] && "token" in spend[1]).toBe(false);
    expect(DEFAULT_NATIVE_GAS_ALLOWANCE_WEI).toBe(2n * 10n ** 16n);
  });

  it("applies address overrides, custom caps and extra calls; unknown chainId needs all five", () => {
    const commerceOverride = getAddress(`0x${"33".repeat(20)}`);
    const overridden = defaultAgentPermissions({
      chainId: 97,
      tokenSpend: { limit: 1n, period: "hour" },
      nativeSpend: { limit: 7n, period: "week" },
      addresses: { commerce: commerceOverride },
      extraCalls: [
        {
          to: getAddress(`0x${"77".repeat(20)}`),
          signature: "safeMethod(uint256)",
        },
      ],
    });
    expect(
      overridden.calls?.filter(
        (call) => "to" in call && call.to === commerceOverride,
      ),
    ).not.toHaveLength(0);
    expect(overridden.calls).toHaveLength(18);
    expect(overridden.calls?.[17]).toEqual({
      to: getAddress(`0x${"77".repeat(20)}`),
      signature: "safeMethod(uint256)",
    });
    expect(overridden.spend?.[0]?.period).toBe("hour");
    expect(overridden.spend?.[1]).toEqual({ limit: 7n, period: "week" });

    // Unknown chain, incomplete addresses → actionable error naming the gap.
    expect(() =>
      defaultAgentPermissions({
        chainId: 777,
        tokenSpend: { limit: 1n },
        addresses: { commerce: commerceOverride },
      }),
    ).toThrow(
      /chainId=777.*missing \[registry, router, policy, paymentToken\]/,
    );

    // Unknown chain with all five supplied works.
    const full = defaultAgentPermissions({
      chainId: 777,
      tokenSpend: { limit: 1n },
      addresses: {
        registry: getAddress(`0x${"44".repeat(20)}`),
        commerce: commerceOverride,
        router: getAddress(`0x${"55".repeat(20)}`),
        policy: getAddress(`0x${"66".repeat(20)}`),
        paymentToken: TOKEN,
      },
    });
    expect(full.calls).toHaveLength(17);
    expect(full.spend?.[0]?.token).toBe(TOKEN);
  });

  it("compiles one logical policy to Studio signing and least-privilege Altana roles", () => {
    const policy = new AgentAuthorizationPolicy({ roles: ["seller"] });
    const signing = policy.toSigningPolicy();
    const permissions = policy.toAltanaPermissions({
      chainId: 97,
      tokenSpend: { limit: 1n },
    });
    const commerce = getAddress(NETWORKS["bsc-testnet"].commerceContract);

    expect(signing.allowUnknownDomain).toBe(false);
    expect(permissions.calls).toEqual([
      {
        to: commerce,
        signature: "submit(uint256,bytes32,bytes)",
      },
    ]);
  });

  it("rejects wildcard-shaped extra permissions at runtime", () => {
    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpend: { limit: 1n },
        extraCalls: [{ signature: "transfer(address,uint256)" }] as never,
      }),
    ).toThrow(/must bind both to and signature/);
  });

  it("cannot opt the payment token back into session-call permissions", () => {
    const paymentToken = BNB_CHAIN_ADDRESSES[97]?.paymentToken;
    expect(paymentToken).toBeDefined();
    if (!paymentToken) return;
    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpend: { limit: 1n },
        extraCalls: [
          {
            to: paymentToken,
            signature: "approve(address,uint256)",
          },
        ],
      }),
    ).toThrow(/session calls to catalog payment tokens are forbidden/);
  });

  it.each([
    "approve(address,uint256)",
    "setApprovalForAll(address,bool)",
    "transferFrom(address,address,uint256)",
    "safeTransferFrom(address,address,uint256)",
    "safeTransferFrom(address,address,uint256,bytes)",
    // other spellings of the same selectors
    "function setApprovalForAll(address operator, bool approved)",
    "0xa22cb465",
  ])(
    "cannot opt the Registry's ERC-721 %s into session-call permissions (SRC-1403)",
    (signature) => {
      const registry = getAddress(NETWORKS["bsc-testnet"].registryContract);
      expect(() =>
        defaultAgentPermissions({
          chainId: 97,
          tokenSpend: { limit: 1n },
          extraCalls: [{ to: registry, signature }],
        }),
      ).toThrow(/Registry's ERC-721 approval and transfer functions/);
    },
  );

  it.each([
    ["the any-function selector on the Registry", "registry", "0x32323232"],
    ["the any-function selector on another target", "other", "0x32323232"],
    ["the any-target address", "any", "setApprovalForAll(address,bool)"],
    ["the any-target address with approve", "any", "approve(address,uint256)"],
  ] as const)(
    "cannot use Porto's wildcard values in extraCalls: %s (audit L01)",
    (_label, target, signature) => {
      const to = {
        registry: getAddress(NETWORKS["bsc-testnet"].registryContract),
        other: getAddress(`0x${"12".repeat(20)}`),
        any: `0x${"32".repeat(20)}` as const,
      }[target];
      expect(() =>
        defaultAgentPermissions({
          chainId: 97,
          tokenSpend: { limit: 1n },
          extraCalls: [{ to, signature }],
        }),
      ).toThrow(/any-target or any-function wildcard/);
    },
  );

  it.each([
    // Porto forwards these to the relay as the selector, verbatim
    "0x32323232 ",
    "0x3232323200",
    "0x32323232zz",
    "0x",
    // Porto cannot parse these; neither can the check
    "0X32323232",
    " 0x32323232",
    "32323232",
    "*",
    "not a signature",
  ])(
    "refuses an extraCalls signature that is not a function signature or an exact selector: %j (audit L12)",
    (signature) => {
      expect(() =>
        defaultAgentPermissions({
          chainId: 97,
          tokenSpend: { limit: 1n },
          extraCalls: [{ to: getAddress(`0x${"12".repeat(20)}`), signature }],
        }),
      ).toThrow(/needs a function signature or an exact 4-byte selector/);
    },
  );

  it("lowercases a hex selector in extraCalls, as it is sent to the relay", () => {
    const other = getAddress(`0x${"12".repeat(20)}`);
    const permissions = defaultAgentPermissions({
      chainId: 97,
      tokenSpend: { limit: 1n },
      extraCalls: [{ to: other, signature: "0xABCDEF12" }],
    });
    expect(permissions.calls).toContainEqual({
      to: other,
      signature: "0xabcdef12",
    });
  });

  it("still allows other Registry functions, and approve on other targets, in extraCalls", () => {
    const registry = getAddress(NETWORKS["bsc-testnet"].registryContract);
    const other = getAddress(`0x${"12".repeat(20)}`);
    const permissions = defaultAgentPermissions({
      chainId: 97,
      tokenSpend: { limit: 1n },
      extraCalls: [
        { to: registry, signature: "setAgentWallet(uint256,address,bytes)" },
        { to: other, signature: "approve(address,uint256)" },
      ],
    });
    expect(permissions.calls).toEqual(
      expect.arrayContaining([
        { to: registry, signature: "setAgentWallet(uint256,address,bytes)" },
        { to: other, signature: "approve(address,uint256)" },
      ]),
    );
  });

  it("expresses independent catalog-token caps for a multi-asset buyer", () => {
    const u = getAsset(97, AssetId.TEST_U);
    const usdc = getAsset(97, AssetId.TEST_USDC);
    const usdt = getAsset(97, AssetId.TEST_USDT);
    const permissions = defaultAgentPermissions({
      chainId: 97,
      tokenSpends: [
        { token: u.address, limit: 10n },
        { token: usdc.address, limit: 20n, period: "week" },
        { token: usdt.address, limit: 30n },
      ],
    });

    expect(permissions.spend).toEqual([
      { token: u.address, limit: 10n, period: "day" },
      { token: usdc.address, limit: 20n, period: "week" },
      { token: usdt.address, limit: 30n, period: "day" },
      { limit: DEFAULT_NATIVE_GAS_ALLOWANCE_WEI, period: "day" },
    ]);
  });

  it("fails closed on ambiguous, unknown, duplicate, non-checksum and invalid token caps", () => {
    const usdc = getAsset(97, AssetId.TEST_USDC);
    const unknown = getAddress(`0x${"99".repeat(20)}`);

    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpend: { limit: 1n },
        tokenSpends: [{ token: usdc.address, limit: 1n }],
      }),
    ).toThrow(/exactly one of tokenSpend or tokenSpends/);
    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpends: [{ token: unknown, limit: 1n }],
      }),
    ).toThrow(/registered catalog token/);
    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpends: [
          { token: usdc.address, limit: 1n },
          { token: usdc.address, limit: 2n },
        ],
      }),
    ).toThrow(/duplicate token spend cap/);
    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpends: [
          {
            token: usdc.address.toLowerCase() as `0x${string}`,
            limit: 1n,
          },
        ],
      }),
    ).toThrow(/checksummed/);
    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpends: [{ token: usdc.address, limit: -1n }],
      }),
    ).toThrow(/non-negative bigint/);
    expect(() =>
      defaultAgentPermissions({ chainId: 97, tokenSpends: [] }),
    ).toThrow(/non-empty/);
  });

  it("forbids session calls to every catalog payment token, not just legacy U", () => {
    const usdc = getAsset(97, AssetId.TEST_USDC);
    expect(() =>
      defaultAgentPermissions({
        chainId: 97,
        tokenSpend: { limit: 1n },
        extraCalls: [
          { to: usdc.address, signature: "approve(address,uint256)" },
        ],
      }),
    ).toThrow(/session calls to catalog payment tokens are forbidden/);
  });
});
