# JujurPad — specification

*The launchpad where a rug is not a promise broken — it's code that doesn't exist.*

## 1. Problem

Rug pulls are the defining scam of retail token launches. This project exists
because of a real one: in 2019 the author bought $100 of a meme token (SMRAT,
15 million tokens) and the next day **could not sell** — the developer had
locked selling and disappeared.

On EVM chains there are three classic rug vectors:

| # | Vector | How it works |
|---|--------|--------------|
| 1 | Freeze / tax sales | ERC-20 hooks (`pause`, blacklist, transfer tax) let the issuer stop you selling |
| 2 | Inflation | The issuer mints new supply at will and dumps it |
| 3a | Team dump | The team allocation is liquid from block one |
| 3b | LP rug | The issuer withdraws the liquidity pool |

Existing launchpads answer with audits and promises. JujurPad removes the
*capability*, vector by vector, using Cardano's architecture plus the
contracts-library:

| # | Closed by | Mechanism |
|---|-----------|-----------|
| 1 | Cardano itself | A native token has no transfer hook — no pause, blacklist, or issuer approval exists to abuse. JujurPad proves it live with a transfer between two unrelated wallets, no issuer signature |
| 2 | `launch` minting policy (custom Aiken) | One-shot: parameterised by a seed UTxO that the launch transaction spends. Exact fixed supply + 1 certificate NFT, minted once, no admin key, no second mint, no burn path |
| 3a | **Linear Vesting** (contracts-library, Use layer) | 100% of the team allocation is locked at launch; the beneficiary can only claim what has vested linearly, and the locker cannot touch unvested funds (library invariant I5). `recovery_time` is set far after `end_time` |
| 3b | `lp_timelock` validator (custom Aiken) | The liquidity bundle can only leave at/after `unlock_time`, signed by the community beneficiary, paid in full to that beneficiary. Not early, not to the issuer, not skimmed |

## 2. Actors

- **Issuer / team** — launches the token, receives the public remainder and
  the Rug-Proof certificate, is the vesting beneficiary.
- **Community beneficiary** — receives the liquidity bundle after the unlock;
  also the vesting *locker* by default (never the team itself), so unclaimed
  remainder after `recovery_time` goes to the community.
- **Public / buyers** — verify everything from chain state; trade freely.
- **Anyone** — can read the verification page; no trust in the issuer needed.

## 3. State

One launch transaction creates all state atomically:

1. **Mint** under the one-shot `launch` policy (parameters: token name,
   certificate name, total supply, seed UTxO):
   - exactly `total_supply` of the token,
   - exactly 1 `RugProofCert` NFT.
   The policy id therefore commits to the supply: a different supply is a
   different policy.
2. **Vesting UTxO** at the contracts-library Linear Vesting script address,
   inline datum `{beneficiary: team, locker: community, vesting: [team
   allocation], start_time, end_time, recovery_time}` (POSIX ms).
3. **Timelock UTxO** at the `lp_timelock` script address, inline datum
   `TimelockDatum {unlock_time, beneficiary}` holding the liquidity bundle.
4. **Certificate output** to the issuer: public remainder + certificate NFT,
   inline datum `Constr 0 [total_supply, team_allocation,
   liquidity_allocation, vesting_end, lp_unlock]` — the launch terms as a
   public passport.

## 4. Transactions

### 4.1 Launch
Spends the seed UTxO, mints as above, creates outputs 2–4. Built by
`JujurPad.buildLaunch` (off-chain), composing the library's vesting
`lockParts` with the custom mint and timelock output in one transaction —
the contracts-library composability principle in action.

### 4.2 Vesting claim
Library `claimParts`: beneficiary claims up to the vested amount at the
transaction's validity lower bound; the required remainder returns to the
vesting script with the identical datum. Over-claiming fails validation.

### 4.3 Vesting cancel (recovery)
Library `cancelParts`: only the locker, only after `recovery_time`
(strictly after `end_time`), recovers whatever remains unclaimed.

### 4.4 LP unlock
Spends the timelock UTxO. Validator requires: finite validity lower bound
≥ `unlock_time`; beneficiary signature; an output paying the beneficiary's
payment credential carrying at least every non-ada asset locked. Built by
`JujurPad.buildLpUnlock`.

### 4.5 Transfer (the anti-freeze proof)
An ordinary payment of the token between two wallets. No script runs, no
issuer signature is involved — by construction there is nothing to freeze.

## 5. Invariants

- **J1 (fixed supply).** For a launch policy, total minted = `total_supply`
  token + 1 certificate, forever. The seed UTxO exists once.
- **J2 (team cannot dump).** At any time `t`, team tokens released ≤
  `team_allocation × clamp((t − start)/(end − start))` (library vesting).
- **J3 (liquidity cannot leave early or sideways).** The timelock bundle
  moves only at/after `unlock_time`, only to the beneficiary, in full
  (non-ada assets).
- **J4 (no freeze).** Token transfers require only the holder's signature.
- **J5 (public verifiability).** J1–J3 are checkable from UTxO state and
  datums alone (`verifyLaunch` / the verification page).

## 6. Threat model

- **Issuer tries to mint more** — impossible: seed spent (J1); a new seed is
  a new, visibly different policy id.
- **Issuer dumps team allocation early** — vesting validator rejects
  over-claims; locker is the community, and recovery is after `end_time`.
- **Issuer pulls liquidity** — timelock rejects before `unlock_time`, and
  after it pays only the beneficiary in full; the issuer's signature is
  worthless here.
- **Issuer freezes sales** — no hook exists (J4).
- **Malicious datum at lock time** — the vesting library re-checks schedule
  and bundle well-formedness on every claim; the timelock datum is read by
  the verification page, so a short unlock is publicly visible before anyone
  buys. JujurPad's launch builder sets honest terms; a fork that doesn't is
  detectable from chain state, which is the point.
- **Double satisfaction / bundle splitting** — vesting remainders are
  enforced per-input by the library; the timelock requires the full bundle
  in a single beneficiary output.
- **Certificate forgery** — the certificate is minted under the same one-shot
  policy as the supply; exactly one exists per launch.

## 7. What JujurPad is not

- Not a DEX: the liquidity bundle locked in the timelock is the launch's
  liquidity allocation (or, once a pool exists, its LP tokens — the
  validator is asset-agnostic and locks any bundle the same way).
- Not audited. The contracts-library is a pre-release (v0.x) and this code
  is a hackathon build. Testnets only.
