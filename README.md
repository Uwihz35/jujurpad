# JujurPad — the anti-rug launchpad

*The launchpad where a rug is not a promise broken — it's code that doesn't exist.*

JujurPad launches a token so that the classic rug pulls are **impossible by
construction**, not prevented by promises:

| Rug vector | Closed by |
|---|---|
| Issuer freezes / taxes sales | Cardano itself — a native token has no transfer hook, pause, or blacklist. Anyone can sell without the issuer's signature |
| Inflation mint | Custom one-shot `launch` minting policy (Aiken): exact fixed supply + 1 Rug-Proof certificate NFT, minted once in the transaction that spends the seed UTxO. No admin key, no second mint |
| Team dump | **Linear Vesting from the Cardano Contracts Library** (Use layer): 100% of the team allocation is locked at launch and released linearly; the locker (community) cannot touch unvested funds |
| LP rug | Custom `lp_timelock` validator (Aiken): the liquidity bundle can only leave after the unlock time, signed by and paid in full to the community beneficiary |

This project exists because of a real rug: in 2019 the author bought $100 of
SMRAT (15 million tokens) and the next day could not sell — the developer had
locked selling and disappeared. JujurPad is the launchpad that makes that
story structurally impossible. Full specification, invariants, and threat
model: [`spec/jujurpad.md`](spec/jujurpad.md).

Built for the **Cardano DevX Hackathon 2026** (AlwaysTrue / Input Output)
with **cardano-init v0.6.1** (`--contracts-library --devnet yaci`) and the
**Contracts Library** (`@contracts-library/meshjs@0.2.0`,
`contracts-library-aiken v0.1.0` — latest releases, pinned).

**Team:** Zuhri (solo) — GitHub [@Uwihz35](https://github.com/Uwihz35)

## How it works

One launch transaction creates all state atomically:

1. **Mint** — one-shot policy (parameters: token name, certificate name,
   total supply, seed UTxO) mints exactly `total_supply` tokens + 1
   `RugProofCert` NFT. The policy id commits to the supply.
2. **Team allocation → Linear Vesting** (contracts-library `lockParts`):
   beneficiary = team, locker = community, `recovery_time` far after
   `end_time`.
3. **Liquidity allocation → LP timelock** (`TimelockDatum {unlock_time,
   beneficiary}`).
4. **Public remainder + certificate** → issuer, with the launch terms as the
   certificate's inline datum.

After launch: the team claims vested tokens (`claimParts`), anyone verifies
the three guarantees from chain state, and after the unlock time the
community beneficiary releases the liquidity bundle.

The scaffold's worked example (gift card gated by the contracts-library
**Settings** protocol) is kept intact alongside JujurPad — the project uses
the library at both the Use layer (Linear Vesting) and the Compose layer
(Settings reference input read by the redeem validator).

## Quick start

Requirements: `just`, Aiken v1.1.24, Node ≥ 22, and Yaci DevKit
(`npm install -g @bloxbean/yaci-devkit`) for the devnet integration test.
`cardano-init doctor` checks your toolchain.

```bash
git clone https://github.com/Uwihz35/jujurpad.git
cd jujurpad
just build    # Aiken validators -> blueprint/plutus.json, then MeshJS build
just test     # on-chain tests, off-chain tests, Yaci devnet integration (e2e)
just frontend # public verification page at http://localhost:8081
```

What you should see:

- `just build` ends with `✓ Build complete` (Aiken: 0 errors, 0 warnings;
  off-chain dependencies install automatically on first run).
- `just test` ends with `✓ All tests passed` — 20 on-chain checks, 12
  off-chain unit tests, then the Yaci devnet end-to-end run (gift card +
  Settings pause/redeem, and the full JujurPad launch → verify → early
  unlock rejected → partial vesting claim → LP release flow). The devnet
  part spins up a local chain, so it takes a few minutes.
- `just frontend` serves the verification page described below.

### Launch a token

```bash
cp .env.example .env                 # CARDANO_NETWORK=preprod
cp off-chain/.env.example off-chain/.env.local   # DEMETER_API_KEY + MNEMONIC
just -f off-chain/Justfile launch <communityBeneficiaryAddress> JUJUR
just -f off-chain/Justfile verify    # read the guarantees back from chain
just -f off-chain/Justfile claim     # team claims the vested portion
just -f off-chain/Justfile unlock    # community releases LP after unlock
```

Default terms: 1,000,000,000 supply, 10% team allocation vesting linearly
over 180 days, 40% liquidity timelocked for 180 days, 50% public.

Against a local devnet instead: `just -f devnet/Justfile dev` writes
`INDEXER_URL` into `.env` and the same commands target the devnet (no API
key needed).

### Verify a launch (no trust required)

The verification page is hosted publicly — just open
**[uwihz35.github.io/jujurpad](https://uwihz35.github.io/jujurpad/)** and
click through, nothing to install. To run the same page locally instead:

```bash
just frontend   # open http://localhost:8081
```

The page opens with a **verified on-chain snapshot** of the JUJUR preprod
launch below — no key needed, and every number links to a public
CardanoScan (preprod) page so you can confirm it in one click. Below the
snapshot, an optional live re-verification reads chain state again through a
Blockfrost-compatible preprod API. That part needs your own **preprod
provider key**: create a free project at
[blockfrost.io](https://blockfrost.io) on the Cardano preprod network and
paste its `project_id` into the page — or point the API base field at any
other Blockfrost-compatible preprod endpoint. Your key stays in your
browser; nothing is sent anywhere except the provider you chose. The form is
pre-filled with the JUJUR launch (policy id, token name, vesting and
timelock addresses; URL parameters such as
`?policy=…&name=JUJUR&vesting=…&timelock=…` override them for any other
launch).

With a key pasted in, click **Verify on-chain**. For the JUJUR launch you
should see four cards:
total minted supply **1,000,000,000**, team tokens still vesting
**100,000,000**, liquidity still timelocked **400,000,000**, and the
no-freeze note. The page reads only public chain state (asset registry +
the vesting/timelock UTxOs) — no issuer cooperation involved.

## Preprod deployment

Live on **Cardano preprod** — launch transaction
[`f05860b0faada0877b3e73dec36a3c70eeccea6cf519905b5c0fe8927ead7c4d`](https://preprod.cardanoscan.io/transaction/f05860b0faada0877b3e73dec36a3c70eeccea6cf519905b5c0fe8927ead7c4d):

| | |
|---|---|
| Token | JUJUR — 1,000,000,000 fixed supply |
| Policy id | `e496c46d34a97b27cd5961b1f668dd23af2f58b6ebd0636cdc58a12a` |
| Certificate | `RugProofCert` NFT under the same policy |
| Vesting script (team 10%) | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| LP timelock script (liquidity 40%) | `addr_test1wptacq3sww7ktxquyazy7zln3ex8a6rke65gvda8vprq7nqeeelvn` |
| Issuer | `addr_test1qplagqyhjm2wlhylrfs6g7tlx5dk7nx4c50z2tcxpfjtw6peuqvz3l82k58f6tsqwljsv9twk6ue7nrvq9ft8cp70faqkkekl3` |
| Community beneficiary | `addr_test1qpxthg6jzt5x37l8w6epuwptdrplykttnnwnsmhqln4ng2r803txuph4yh2qx3tugdwy878fwp69zh5sk3dj2ytacc6qv29xg0` |
| Vesting | 2026-12-10 14:04 UTC → 2027-06-08 14:04 UTC |
| LP unlock | 2027-06-08 14:04 UTC |

Verified from chain state after launch: team allocation 100,000,000 still
vesting, liquidity 400,000,000 still timelocked. The same identifiers are in
[`off-chain/launch.json`](off-chain/launch.json), and the `just frontend`
verification page is pre-filled with them.

## Architecture

```
jujurpad/
├── on-chain/    Aiken validators
│   ├── validators/jujurpad.ak   launch (one-shot mint) + lp_timelock
│   └── validators/giftcard.ak   scaffold example, gated by library Settings
├── off-chain/   MeshJS bindings (TypeScript)
│   ├── src/jujurpad.ts          launch / claim / unlock / verify
│   ├── src/contract.ts          gift card bindings
│   └── src/settings.ts          contracts-library Settings driver
├── frontend/    static Rug-Proof verification page
├── devnet/      Yaci DevKit local devnet + integration tests
├── blueprint/   CIP-57 blueprint (plutus.json)
└── spec/        protocol specification
```

Components compose through the cardano-init interface contract: the blueprint
is the on-chain → off-chain contract, and `.env` is the connection seam.

## Tests

- **On-chain (Aiken): 20 checks** — 13 JujurPad (exact supply, no-seed
  second mint, inflated/short supply, missing certificate, extra asset,
  burn; timelock release, early unlock, issuer signature, diverted payout,
  skimmed payout, missing datum) + 7 gift card / Settings.
- **Off-chain (Vitest): 12 unit tests** — script derivation, vesting datum,
  verification reads, gift card, Settings.
- **Devnet integration (Yaci):** gift card + Settings pause/redeem, and the
  full JujurPad flow with minute-scale schedules — launch, verify locks,
  early LP unlock rejected, partial vesting claim, LP release to the
  beneficiary after unlock.

## Security notes

- The contracts-library is a pre-release (v0.x) and not audited; versions are
  pinned and bumped together (Aiken + npm).
- JujurPad itself is a hackathon build, not audited. Testnets only.
- A launch with dishonest terms (short vesting/unlock) is publicly visible
  in the datums before anyone buys — that transparency is the product.
