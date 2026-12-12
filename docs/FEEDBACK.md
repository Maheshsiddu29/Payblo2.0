# Uniswap feedback draft

Based on PR #7's Sepolia adapter, quote reads and local fork rehearsal.

- The per-chain deployment page made it straightforward to check that the
  Sepolia router, factory and quoter addresses had contract code.
- The factory's `getPool` and the pool's `liquidity` exposed the route and
  liquidity before quoting. QuoterV2's output matched the fork rehearsal
  for the selected fee tier in PR #7.
- An end-to-end example that connects the exact-input quote, fee tier,
  SwapRouter02 calldata, simulation and receipt checks would make the
  integration easier to verify. Include token transfer logs as evidence
  and explain the deadline wrapper for SwapRouter02.

A public Sepolia swap and this draft's submission are pending.
