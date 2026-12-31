import type { Transport } from "viem";
import { TxVetoBlockedError } from "../index.js";
import { shouldBlock } from "../inspection.js";
import { inspectRpcWriteMethod, isWriteMethod, type TxVetoGuardOptions } from "../rpc/guard.js";

export {
  INSPECTED_WRITE_METHODS,
  inspectRpcWriteMethod,
  isInspectedWriteMethod,
  type RawRpcAuthorization,
  type RawRpcTxObject,
  type TxVetoGuardOptions,
  txInputFromRawSignedTx,
  txInputFromRpcObject,
} from "../rpc/guard.js";
export { TxVetoBlockedError };

export function createTxVetoTransport(upstream: Transport, options: TxVetoGuardOptions): Transport {
  return (config) => {
    const inner = upstream(config);
    return {
      config: inner.config,
      value: inner.value,
      async request(args, opts) {
        if (!isWriteMethod(args.method)) return inner.request(args, opts);
        const signal =
          options.signal && opts?.signal
            ? AbortSignal.any([options.signal, opts.signal])
            : (options.signal ?? opts?.signal);
        signal?.throwIfAborted();
        // Policy callbacks may run asynchronously. Forward the same snapshot we inspected.
        const snapshot = structuredClone(args);
        const req = snapshot as { method: string; params?: unknown };
        const report = await inspectRpcWriteMethod(req.method, req.params, { ...options, signal });
        signal?.throwIfAborted();
        if (report && shouldBlock(report, options.blockOnWarn))
          throw new TxVetoBlockedError(report);
        return inner.request(snapshot, signal ? { ...opts, signal } : opts);
      },
    };
  };
}
