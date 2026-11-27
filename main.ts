// Steady Sharpe Sniper — entrypoint (v8: live momentum).
//
// The bot speaks agent-fun/replay/v2 through the vendored shim: the harness sends one
// hello line, then one batch line per slot (each batch carries that slot's events, marks,
// fills and account), and this bot answers each batch with one reply of orders. Orders
// decided on slot s fill at slot s + 2 (latency_slots), so every signal is computed from
// data at least two slots old. All strategy logic lives in strategy.ts: enter on a live
// momentum signal (price up >= 5% over the trailing 300 slots with positive net inflow),
// exit on a -15% stop or after 300 slots held. This file only wires the hello / batch /
// done callbacks to it.

import { runBot } from './vendor/makefun-bot.ts';
import { Sniper } from './strategy.ts';

const sniper = new Sniper();

await runBot({
  onBatch(state, batch) {
    const orders = sniper.onBatch(state, batch);
    if (batch.seq % 500 === 0) {
      console.error(
        `batch ${batch.seq} slot ${batch.slot}: cash ${(Number(state.cash) / 1e9).toFixed(3)} SOL, ` +
          `open ${state.positions.size}, mints ${sniper.distinctTraded.size}, ` +
          `round trips ${sniper.roundTrips.size}, probes ${sniper.probesSent}`,
      );
    }
    return orders;
  },
  onDone(state, done) {
    console.error(
      `done (${done.reason}): cash ${(Number(state.cash) / 1e9).toFixed(3)} SOL, ` +
        `batches ${sniper.batchesSeen}, mints ${sniper.distinctTraded.size}, ` +
        `round trips ${sniper.roundTrips.size}, probes ${sniper.probesSent}`,
    );
  },
});
