// Entrypoint: hands the dip-and-ride strategy to the kit's SDK shim.
// The grader runs this as `node /bot/main.ts` with the repo mounted at /bot.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
