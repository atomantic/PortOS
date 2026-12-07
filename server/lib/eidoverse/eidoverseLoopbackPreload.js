// Bun `--preload` module that keeps the managed Eidoverse sequencer on loopback and trusts typed names there.
//
// Upstream hardcodes `hostname: "0.0.0.0"` and reads no bind-address variable,
// and PortOS does not edit the external checkout (#17865). Everything that needs
// the sequencer reaches it on 127.0.0.1; browsers come through PortOS's gated
// proxy. Must stay importable by Bun with no PortOS runtime state: it runs inside
// the third-party process. Under Node (tests) there is no global `Bun`.
import { EIDOVERSE_PORT } from './eidoversePort.js';

const LOOPBACK = '127.0.0.1';

// Bun falls back to these variables when `serve` gets no port.
const requestedPort = (options, env) => Number(
  options?.port ?? env.BUN_PORT ?? env.PORT ?? env.NODE_PORT ?? 3000,
);

export function installLoopbackServe(bun, env = process.env) {
  const serve = bun.serve;
  bun.serve = (options, ...rest) => serve.call(
    bun,
    requestedPort(options, env) === EIDOVERSE_PORT ? { ...options, hostname: LOOPBACK } : options,
    ...rest,
  );
}

/**
 * A PortOS install has one human and no Eidoverse sign-in, so a name is the
 * stable identity PortOS grants Owner to. Upstream warns this is for private
 * servers only: it is set only for the loopback-bound managed port, where the
 * proxy admits the operator alone and rewrites federated visitors to guests,
 * which TRUST_NAMES never applies to. An operator's own value is kept.
 */
export function trustNamesOnLoopback(env = process.env) {
  if (Number(env.PORT) === EIDOVERSE_PORT && env.TRUST_NAMES === undefined) env.TRUST_NAMES = '1';
}

if (globalThis.Bun) {
  trustNamesOnLoopback();
  installLoopbackServe(globalThis.Bun);
}
