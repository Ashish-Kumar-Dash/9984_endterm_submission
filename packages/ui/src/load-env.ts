// Imported first by every entry point (src/server.ts, scripts/*.ts), for its side effect only.
//
// Some modules read process.env while they load: ANVIL_CONFIG.rpcUrl in @acl/config (ANVIL_RPC_URL), the jitter bounds
// in @acl/egress (JITTER_*). ESM runs every import before the importing file's own code, in import order, so a
// loadRepoEnv() call in an entry point's body comes after those reads and the .env values never reach them. As the
// first import, this runs before any of them.
import { loadRepoEnv } from './env.ts';

loadRepoEnv();
