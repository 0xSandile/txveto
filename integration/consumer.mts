import { createSimulator, formatReport, type RuleCheck, vetoTransaction } from "txveto";
import { startProxyServer } from "txveto/proxy";
import { createTxVetoTransport } from "txveto/viem";
import { http, type Transport } from "viem";

const rpcUrl = "http://127.0.0.1:8545";
const simulator = createSimulator({ rpcUrl });
const config = { simulator, policy: "strict-agent" };
export const transport: Transport = createTxVetoTransport(http(rpcUrl), config);
const server = await startProxyServer({
  ...config,
  upstreamRpcUrl: rpcUrl,
  anvilOptions: { maxConcurrentForks: 1 },
});
const report = await vetoTransaction({ ...config, tx: { from: "0x00" } });
export const check: RuleCheck = { rule: "example", status: "passed", missing: undefined };
formatReport(report, { color: undefined, title: undefined });
await server.close();
