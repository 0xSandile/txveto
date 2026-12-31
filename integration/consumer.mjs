import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { TxVetoBlockedError } from "txveto";
import { startProxyServer } from "txveto/proxy";
import { TxVetoBlockedError as MiddlewareError, txInputFromRawSignedTx } from "txveto/viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

assert.equal(TxVetoBlockedError, MiddlewareError);
assert.equal(typeof startProxyServer, "function");
const installed = JSON.parse(readFileSync("node_modules/txveto/package.json", "utf8"));
assert.equal(
  execFileSync("node_modules/.bin/txveto", ["--version"], { encoding: "utf8" }).trim(),
  installed.version,
);
const scenarios = JSON.parse(
  execFileSync("node_modules/.bin/txveto", ["demo", "--json"], { encoding: "utf8" }),
);
assert.deepEqual(
  scenarios.map((s) => s.report.decision),
  ["BLOCK", "BLOCK", "BLOCK", "ALLOW"],
);

const sender = privateKeyToAccount(generatePrivateKey());
const authority = privateKeyToAccount(generatePrivateKey());
const to = "0x1111111111111111111111111111111111111111";
const auth = await authority.signAuthorization({ chainId: 1, contractAddress: to, nonce: 1 });
for (const fields of [
  { type: "legacy", gasPrice: 4n },
  { type: "eip2930", gasPrice: 4n, accessList: [{ address: to, storageKeys: [] }] },
  { type: "eip1559", maxFeePerGas: 4n, maxPriorityFeePerGas: 1n },
  { type: "eip7702", maxFeePerGas: 4n, maxPriorityFeePerGas: 1n, authorizationList: [auth] },
]) {
  const raw = await sender.signTransaction({ to, nonce: 2, chainId: 1, gas: 80000n, ...fields });
  const parsed = await txInputFromRawSignedTx(raw);
  assert.equal(parsed.from, sender.address);
  assert.equal(parsed.nonce, 2n);
  assert.equal(parsed.type, fields.type);
  assert.equal(parsed.chainId, 1);
  if (fields.accessList) assert.deepEqual(parsed.accessList, fields.accessList);
  if (fields.authorizationList)
    assert.equal(parsed.authorizationList[0].authority, authority.address);
}
