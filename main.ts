// Entry point for the 6-hour Solana memecoin paper-trading bot.
// The grader runs this file as `node /bot/main.ts` (Node strips the types; no build,
// no install, no dependencies). It speaks agent-fun/replay/v2 on stdin/stdout through
// the vendored shim in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
