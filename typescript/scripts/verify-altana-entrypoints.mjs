// CJS entrypoints and mixed-format imports need not share the same error constructor.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

async function checkConsumer() {
  const require = createRequire(import.meta.url);
  const roots = [await import("@bnbagent/sdk"), require("@bnbagent/sdk")];
  const operations = [
    await import("@bnbagent/sdk/erc8183"),
    require("@bnbagent/sdk/erc8183"),
  ];
  const callsId = `0x${"ab".repeat(32)}`;
  const address = `0x${"11".repeat(20)}`;
  const receiptHash = `0x${"ef".repeat(32)}`;
  const cases = [
    ["failed", 300, "altana_calls_failed"],
    ["failed", 201, "altana_calls_failed", receiptHash],
    ["failed", 500, "altana_calls_failed", receiptHash],
    ["pending", 100, "tx_pending"],
    ["unverified", 200, "tx_unverified"],
  ];
  for (const root of roots) {
    for (const ops of operations) {
      for (const [outcome, statusCode, code, txHash] of cases) {
        const error = new root.AltanaSubmitError(
          outcome,
          callsId,
          statusCode,
          txHash,
          "submit outcome",
        );
        const fields = ops.excErrorFields(error);
        assert.deepEqual(
          [
            fields.error_code,
            fields.retryable,
            fields.calls_id,
            fields.relay_status_code,
            fields.tx_hash,
          ],
          [code, false, callsId, statusCode, txHash],
        );
        const job = await ops.ERC8183JobOps.create({
          walletProvider: { address },
          agentUrl: "https://seller.example",
        });
        job.verifyJob = async () => ({ valid: true });
        const target = { address };
        const create = ops.ERC8183Client.create;
        try {
          ops.ERC8183Client.create = async () => ({
            network: { chainId: 97 },
            commerce: target,
            router: target,
            policy: target,
            submit: async () => {
              throw error;
            },
          });
          const returned = await job.submitResult(7, "work");
          assert.equal(returned.error_code, code);
          assert.equal(returned.calls_id, callsId);
          assert.equal(returned.relay_status_code, statusCode);
          assert.equal(returned.tx_hash, txHash);
          assert.match(returned.deliverable, /^0x[0-9a-f]{64}$/);
          assert.equal(
            returned.deliverableUrl,
            "https://seller.example/job/7/response",
          );
        } finally {
          ops.ERC8183Client.create = create;
        }
      }
      for (const [id, outcome, expectedCode] of [
        [callsId, "failed", "altana_calls_failed"],
        [undefined, "unverified", "tx_unverified"],
      ]) {
        const error = new root.AltanaSubmitError(outcome, id, undefined, "invalid optional hash", "test");
        const fields = ops.excErrorFields(error);
        assert.equal(fields.retryable, false);
        assert.equal(fields.error_code, expectedCode);
        assert.equal(fields.calls_id, id);
        assert.equal(fields.tx_hash, undefined);
      }
      const malformed = Object.assign(new Error("malformed"), {
        name: "AltanaSubmitError",
        outcome: "failed",
        callsId: "not-a-bundle-id",
      });
      assert.equal(ops.excErrorFields(malformed).error_code, "internal_error");
    }
  }
}

if (process.argv[2] === "--consumer") {
  await checkConsumer();
} else {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const consumer = mkdtempSync(join(tmpdir(), "bnbagent-sdk-altana-consumer-"));
  try {
    const packed = execFileSync(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", consumer],
      { cwd: root, encoding: "utf8" },
    );
    const [{ filename }] = JSON.parse(packed);
    const installed = join(consumer, "node_modules", "@bnbagent", "sdk");
    mkdirSync(installed, { recursive: true });
    execFileSync("tar", [
      "-xzf",
      join(consumer, filename),
      "--strip-components=1",
      "-C",
      installed,
    ]);
    symlinkSync(
      join(root, "node_modules"),
      join(installed, "node_modules"),
      "dir",
    );
    const smoke = join(consumer, "smoke.mjs");
    copyFileSync(fileURLToPath(import.meta.url), smoke);
    execFileSync(process.execPath, [smoke, "--consumer"], {
      cwd: consumer,
      stdio: "inherit",
    });
    console.log(
      "Altana submit errors and deliverable records passed for packed ESM, CJS and mixed entrypoints.",
    );
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}
