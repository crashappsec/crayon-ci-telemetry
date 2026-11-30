import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveRuntimeMetadata, verifySignature } from "../dist/lib/runtime.mjs";

const IDENTITY = "https://github.com/example-org/example-repo/.github/workflows/runtime.yml@refs/heads/main";
const BUNDLE_URL = "https://downloads.example.test/runtime-1.2.3/crayon-linux-ci-runtime-x64.tar.zst.cosign.bundle";

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "co-runtime-sig-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function fetchServing(bytes, seen) {
  return async (url) => {
    seen.push(String(url));
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(bytes).buffer };
  };
}

test("verifySignature checks the Sigstore bundle against the signing identity", () =>
  withTempDir(async (dir) => {
    const archivePath = path.join(dir, "crayon-linux-ci-runtime-x64.tar.zst");
    const fetched = [];
    const runs = [];
    const mode = await verifySignature(
      { signatureUrl: BUNDLE_URL, signingIdentity: IDENTITY },
      archivePath,
      {
        fetchImpl: fetchServing('{"mediaType":"application/vnd.dev.sigstore.bundle"}', fetched),
        runImpl: async (command, args) => {
          runs.push({ command, args });
        }
      }
    );

    assert.equal(mode, "cosign");
    assert.deepEqual(fetched, [BUNDLE_URL]);
    const bundlePath = `${archivePath}.cosign.bundle`;
    assert.equal(readFileSync(bundlePath, "utf8"), '{"mediaType":"application/vnd.dev.sigstore.bundle"}');
    assert.deepEqual(runs, [
      {
        command: "cosign",
        args: [
          "verify-blob",
          "--bundle",
          bundlePath,
          "--certificate-identity",
          IDENTITY,
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          archivePath
        ]
      }
    ]);
    // cosign refuses a keyless verify-blob that names a signature but no
    // certificate or bundle, so a bare signature must never be what is asked.
    assert.equal(runs[0].args.includes("--signature"), false);
  }));

test("a runtime that cosign refuses fails the step", () =>
  withTempDir(async (dir) => {
    await assert.rejects(
      verifySignature(
        { signatureUrl: BUNDLE_URL, signingIdentity: IDENTITY },
        path.join(dir, "runtime.tar.zst"),
        {
          fetchImpl: fetchServing("{}", []),
          runImpl: async () => {
            throw new Error("cosign exited with 1");
          }
        }
      ),
      /cosign exited with 1/
    );
  }));

test("an unsigned runtime, or one with no signing identity, is refused before anything runs", async () => {
  const runImpl = async () => assert.fail("cosign must not run");
  const fetchImpl = async () => assert.fail("nothing must be downloaded");
  await assert.rejects(
    verifySignature({ signingIdentity: IDENTITY }, "/nonexistent/runtime.tar.zst", { runImpl, fetchImpl }),
    /signature or attestation metadata is required/
  );
  await assert.rejects(
    verifySignature({ signatureUrl: BUNDLE_URL }, "/nonexistent/runtime.tar.zst", { runImpl, fetchImpl }),
    /signing identity is required/
  );
});

test("the development override skips verification and says so", async () => {
  const mode = await verifySignature({}, "/nonexistent/runtime.tar.zst", {
    allowUnsignedRuntime: true,
    runImpl: async () => assert.fail("cosign must not run")
  });
  assert.equal(mode, "unsigned-development-override");
});

test("signature_url in the credential is the bundle URL the action verifies with", () => {
  const runtime = resolveRuntimeMetadata(
    {
      linux_ci_runtime: {
        url: "https://downloads.example.test/runtime.tar.zst",
        sha256: "0".repeat(64),
        signature_url: BUNDLE_URL,
        signing_identity: IDENTITY,
        sensor_mode: "stub"
      }
    },
    {}
  );
  assert.equal(runtime.signatureUrl, BUNDLE_URL);
  assert.equal(runtime.signingIdentity, IDENTITY);
});

// The CI service does not renew its credential during a job, so the action
// asks for one that outlasts the longest GitHub-hosted job (6 hours).
test("the default requested credential lifetime covers a whole hosted job", () => {
  const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
  const actionDefault = /requested-ttl-seconds:[\s\S]*?default:\s*"(\d+)"/.exec(read("action.yml"))?.[1];
  assert.equal(actionDefault, "21600");
  const mainDefault = /getIntegerInput\(env, "requested-ttl-seconds", (\d+)\)/.exec(read("dist/main.mjs"))?.[1];
  assert.equal(mainDefault, actionDefault);
});
