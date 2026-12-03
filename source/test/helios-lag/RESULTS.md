# Helios Tier 1 "out of sync": cause and measurements (2026-12-02)

## Result

Helios 0.12.0 on Sepolia stays in sync with Nimbus as its consensus endpoint and is out of sync most of the time with
Lodestar. One 18-minute run (`run-0.12.0.csv`): both clients started side by side with the same flags, execution
upstream (`ethereum-sepolia-rpc.publicnode.com`) and checkpoint (finalized root `0x12a69d…c0b2`, from Lodestar over
https), polled every 20 s against a public node:

| `--consensus-rpc` | Samples | Answered | "out of sync" | Lag when answered | Worst |
|---|---|---|---|---|---|
| `https://lodestar-sepolia.chainsafe.io` | 54 | 6 | 48 (89 %) | 2–4 blocks | 407 s behind |
| `http://unstable.sepolia.beacon-api.nimbus.team` | 54 | 53 | 1 (2 %) | 1–4 blocks | 66 s behind |

With Lodestar the lag grows by 20 s every sample from about 60 s to about 400 s, then drops to 2–4 blocks for one to
three samples (at 406 s, and at 772–812 s), then grows again: the head moves once per epoch (32 slots, 384 s). The
earlier probe (`D:/mp2/wt-sepolia-verify/helios-0.12.0.log`, 300 s) shows the same saw-tooth.

## Cause

- Helios answers every `latest` read with `out of sync: N seconds behind` once its head block is more than 60 s old
  (`check_head_age` in `core/src/client/node.rs`, a fixed limit).
- Helios 0.12 moves its head only from `/eth/v1/beacon/light_client/finality_update`: `advance()` in
  `ethereum/src/consensus.rs` calls `get_finality_update` every 12 s and never `get_optimistic_update` (removed in
  helios #391).
- Lodestar refreshes that update only when finality moves. At one moment its `finality_update` attested slot was
  11708928 while its head and its own `optimistic_update` were at 11708944–11708948. Nimbus's `finality_update` was 1
  slot behind its head at the same moment.
- So it does not depend on checkpoint age or the execution upstream: both runs shared them. The consensus endpoint is
  the only difference.

## Helios 0.12.1 (2026-11-25)

No change here. Its commits are OP Stack (jovian/karst forks, gossip length), Linea deprecation, the verifiable API
deprecation and EVM memory budgets. No file under `ethereum/src/consensus.rs`, `ethereum/src/rpc`,
`ethereum/consensus-core` or `core/src/client` changed (`gh api repos/a16z/helios/compare/0.12.0...0.12.1`).
The 0.12.1 binary (`helios_linux_amd64.tar.gz`, sha256 `9913fd85…0cfe`, matches the release digest) was not run:
this session was not permitted to execute it. So the Dockerfile stays on 0.12.0.

## Other endpoints checked

| Endpoint | Light-client bootstrap | `finality_update` |
|---|---|---|
| `ethereum-sepolia-beacon-api.publicnode.com` | 404 | none |
| `sepolia.beaconcha.in` | no beacon API | none |
| `https://unstable.sepolia.beacon-api.nimbus.team` | no https | none |
| `beaconstate-sepolia.chainsafe.io`, `sepolia-beacon.blockpi.network` | 404 | none |

Nimbus is plain http. That does not weaken verification: Helios checks every update's sync-committee signatures against
the checkpoint it bootstrapped from. The app fetches that checkpoint root over https only (`spawnHelios`), so a party on
the network path can delay or withhold Nimbus's updates (Helios then says "out of sync" and the read moves to Tier 2)
but cannot forge them.

## Reproduce

```bash
CP=$(curl -s https://lodestar-sepolia.chainsafe.io/eth/v1/beacon/headers/finalized | grep -o '"root":"0x[0-9a-f]*"' | cut -d'"' -f4)
for c in "lodestar 18760 https://lodestar-sepolia.chainsafe.io" "nimbus 18762 http://unstable.sepolia.beacon-api.nimbus.team"; do
  set -- $c
  docker run -d --name hl-$1 -p 127.0.0.1:$2:8545 --entrypoint helios mp2-acl:latest ethereum --network sepolia \
    --rpc-bind-ip 0.0.0.0 --rpc-port 8545 --execution-rpc https://ethereum-sepolia-rpc.publicnode.com \
    --consensus-rpc $3 --checkpoint $CP
done
node test/helios-lag/probe.mjs 1080 20 lodestar=http://127.0.0.1:18760 nimbus=http://127.0.0.1:18762 > run.csv
```

Lag is measured against `PROBE_REF_RPC` (default `https://ethereum-sepolia-rpc.publicnode.com`).
