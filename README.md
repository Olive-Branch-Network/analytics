# OBN analytics data

Written by the daily job on the `main` branch of this repository. Do not edit these files by hand; the code, the definitions and the rules for a deliberate rebuild are in the README on `main`.

- `analytics.json`: daily chart series for the network and for each nonprofit pool, through the finalized block in `throughBlock`. This is the file the OBN sites read.
- `state.json`: the worker's checkpoint (public on-chain wallet balances and an exact block position). The next run continues from it.

Everything here is derived from public Base mainnet history of the OBN staking contract `0x2C4Bd5B2a48a76f288d7F2DB23aFD3a03b9E7cD2` and the annual governance contract `0x1135d5fEA8098b09b4ED3AFbfFDc7B248359D270`.
