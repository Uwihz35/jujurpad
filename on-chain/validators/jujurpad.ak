use aiken/collection/dict
use aiken/collection/list
use aiken/interval
use aiken/interval.{Finite}
use cardano/address
use cardano/address.{VerificationKey}
use cardano/assets
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction
use cardano/transaction.{
  Input, Output, OutputReference, Transaction, placeholder,
}
use helpers.{mock_input, mock_output_reference}

// JujurPad — the anti-rug launchpad.
//
// Two custom validators close the rug vectors that a plain Cardano native
// token does not already close by architecture:
//
//   1. `launch` — a one-shot minting policy. The entire fixed supply (plus
//      exactly one Rug-Proof certificate NFT) is minted in the single
//      transaction that spends the parameterised seed UTxO. That UTxO can be
//      spent only once, so no second mint — inflation rug — can ever exist.
//      There is no admin key and no burn path in this policy.
//
//   2. `lp_timelock` — a spending validator for the liquidity (LP) bundle.
//      The locked assets can leave only at or after `unlock_time`, only in a
//      transaction signed by the beneficiary, and only into an output that
//      pays the beneficiary every non-ada asset that was locked. The issuer
//      cannot pull liquidity early (LP rug) and cannot divert it elsewhere
//      after the unlock either.
//
// The third vector — the team dumping its allocation — is closed by the
// contracts-library Linear Vesting contract (Use layer, driven off-chain via
// @contracts-library/meshjs `lockParts`/`claimParts`): 100% of the team
// allocation is locked there at launch. And the first EVM vector — the issuer
// freezing sales — has no hook to exist on Cardano: a native token has no
// transfer approval, pause, or blacklist. JujurPad's verification page proves
// all of this from on-chain state instead of asking for trust.

// --------------------------- LAUNCH (MINT) ----------------------------------
// ------------------------------------------------------------------------------

/// One-shot launch policy, parameterised by the token name, the certificate
/// asset name, the exact total supply, and the seed UTxO that must be spent
/// by the launch transaction.
///
/// Invariants enforced:
///   * the seed UTxO is spent (so this can happen exactly once),
///   * exactly `total_supply` of `token_name` is minted — no more, no less,
///   * exactly 1 certificate NFT (`cert_name`) is minted alongside,
///   * nothing else under this policy is minted or burned.
validator launch(
  token_name: AssetName,
  cert_name: AssetName,
  total_supply: Int,
  seed: OutputReference,
) {
  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, mint, .. } = tx
    let minted = mint |> assets.tokens(policy_id) |> dict.to_pairs()
    and {
      total_supply > 0,
      token_name != cert_name,
      // The seed UTxO is consumed by this transaction: one-shot.
      list.any(inputs, fn(input) { input.output_reference == seed }),
      // Exactly two asset names under this policy, with exact quantities.
      list.length(minted) == 2,
      assets.quantity_of(mint, policy_id, token_name) == total_supply,
      assets.quantity_of(mint, policy_id, cert_name) == 1,
    }
  }

  else(_) {
    fail
  }
}

// ------------------------- LP TIMELOCK (SPEND) ------------------------------
// ------------------------------------------------------------------------------

/// Datum of a locked liquidity bundle. `unlock_time` is POSIX milliseconds.
/// `beneficiary` is the payment key hash that — and only that — may receive
/// the bundle once the unlock time has passed (e.g. a community wallet; use a
/// burn-style unspendable credential for a permanent lock).
pub type TimelockDatum {
  unlock_time: Int,
  beneficiary: ByteArray,
}

/// Spending validator guarding a locked LP bundle.
///
/// Invariants enforced:
///   * the transaction validity range starts at or after `unlock_time`
///     (a finite lower bound is required, so inclusion time is provably
///     past the unlock),
///   * the beneficiary signed the transaction,
///   * some output pays the beneficiary's payment credential and carries at
///     least every non-ada asset held by the locked UTxO — the bundle cannot
///     be split off to the issuer on the way out.
validator lp_timelock {
  spend(
    datum: Option<TimelockDatum>,
    _redeemer: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(TimelockDatum { unlock_time, beneficiary }) = datum
    let Transaction { inputs, outputs, validity_range, extra_signatories, .. } =
      tx
    // The locked UTxO being spent, to read the bundle it holds.
    expect Some(own_input) =
      list.find(inputs, fn(input) { input.output_reference == own_ref })
    // Provably at/after the unlock: finite lower bound >= unlock_time.
    expect Finite(lower) = validity_range.lower_bound.bound_type
    let time_ok =
      if validity_range.lower_bound.is_inclusive {
        lower >= unlock_time
      } else {
        lower >= unlock_time - 1
      }
    and {
      time_ok,
      list.has(extra_signatories, beneficiary),
      list.any(
        outputs,
        fn(output) {
          output.address.payment_credential == VerificationKey(beneficiary) &&
          bundle_preserved(own_input.output, output)
        },
      ),
    }
  }

  else(_) {
    fail
  }
}

/// Every non-ada asset in `locked` is present in `payout` at least in the
/// locked quantity. Ada is exempt: the payout output's min-ada and the
/// transaction fee are legitimately settled from the bundle's lovelace.
fn bundle_preserved(locked: Output, payout: Output) -> Bool {
  locked.value
    |> assets.flatten()
    |> list.all(
      fn(entry) {
        let (policy, name, quantity) = entry
        policy == "" ||
        assets.quantity_of(payout.value, policy, name) >= quantity
      },
    )
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const test_supply = 1_000_000_000

const test_token = "JUJUR"

const test_cert = "RugProofCert"

fn launch_tx(mint: assets.Assets, seed_index: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(seed_index))],
    mint,
  }
}

fn run_launch(tx: Transaction) -> Bool {
  launch.mint(
    test_token,
    test_cert,
    test_supply,
    mock_output_reference(0),
    "",
    helpers.test_policy_id,
    tx,
  )
}

fn exact_mint() -> assets.Assets {
  assets.from_asset(helpers.test_policy_id, test_token, test_supply)
    |> assets.add(helpers.test_policy_id, test_cert, 1)
}

test launch_mints_exact_supply_and_cert() {
  run_launch(launch_tx(exact_mint(), 0))
}

test fail_launch_without_seed() fail {
  // A second mint attempt can never spend the seed again.
  run_launch(launch_tx(exact_mint(), 1))
}

test fail_launch_inflated_supply() fail {
  let mint =
    assets.from_asset(helpers.test_policy_id, test_token, test_supply + 1)
      |> assets.add(helpers.test_policy_id, test_cert, 1)
  run_launch(launch_tx(mint, 0))
}

test fail_launch_short_supply() fail {
  let mint =
    assets.from_asset(helpers.test_policy_id, test_token, test_supply - 1)
      |> assets.add(helpers.test_policy_id, test_cert, 1)
  run_launch(launch_tx(mint, 0))
}

test fail_launch_without_cert() fail {
  let mint = assets.from_asset(helpers.test_policy_id, test_token, test_supply)
  run_launch(launch_tx(mint, 0))
}

test fail_launch_extra_asset() fail {
  let mint = exact_mint() |> assets.add(helpers.test_policy_id, "SNEAKY", 1)
  run_launch(launch_tx(mint, 0))
}

test fail_launch_burn() fail {
  let mint =
    assets.from_asset(helpers.test_policy_id, test_token, -test_supply)
      |> assets.add(helpers.test_policy_id, test_cert, 1)
  run_launch(launch_tx(mint, 0))
}

// --- timelock fixtures ---

const beneficiary_key =
  #"22222222222222222222222222222222222222222222222222222222"

const issuer_key =
  #"33333333333333333333333333333333333333333333333333333333"

const lp_policy =
  #"44444444444444444444444444444444444444444444444444444444"

const unlock = 1_800_000_000_000

fn locked_input() -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: Output {
      address: address.from_script(
        #"55555555555555555555555555555555555555555555555555555555",
      ),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(lp_policy, "LP", 500_000),
      datum: transaction.InlineDatum(
        TimelockDatum { unlock_time: unlock, beneficiary: beneficiary_key },
      ),
      reference_script: None,
    },
  }
}

fn payout_output(to: ByteArray, lp_amount: Int) -> Output {
  Output {
    address: address.from_verification_key(to),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(lp_policy, "LP", lp_amount),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn timelock_tx(
  valid_from: Int,
  signatory: ByteArray,
  payout: Output,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [locked_input()],
    outputs: [payout],
    validity_range: interval.after(valid_from),
    extra_signatories: [signatory],
  }
}

fn run_timelock(tx: Transaction) -> Bool {
  lp_timelock.spend(
    Some(TimelockDatum { unlock_time: unlock, beneficiary: beneficiary_key }),
    "",
    mock_output_reference(0),
    tx,
  )
}

test timelock_releases_to_beneficiary_after_unlock() {
  run_timelock(
    timelock_tx(unlock, beneficiary_key, payout_output(beneficiary_key, 500_000)),
  )
}

test fail_timelock_before_unlock() fail {
  run_timelock(
    timelock_tx(
      unlock - 1,
      beneficiary_key,
      payout_output(beneficiary_key, 500_000),
    ),
  )
}

test fail_timelock_issuer_signature() fail {
  // Even after the unlock, the issuer cannot take the bundle.
  run_timelock(
    timelock_tx(unlock, issuer_key, payout_output(issuer_key, 500_000)),
  )
}

test fail_timelock_diverted_payout() fail {
  // Beneficiary signs, but the LP is paid to the issuer: rejected.
  run_timelock(
    timelock_tx(unlock, beneficiary_key, payout_output(issuer_key, 500_000)),
  )
}

test fail_timelock_skimmed_payout() fail {
  // Beneficiary is paid, but part of the bundle is skimmed: rejected.
  run_timelock(
    timelock_tx(unlock, beneficiary_key, payout_output(beneficiary_key, 499_999)),
  )
}

test fail_timelock_without_datum() fail {
  lp_timelock.spend(
    None,
    "",
    mock_output_reference(0),
    timelock_tx(unlock, beneficiary_key, payout_output(beneficiary_key, 500_000)),
  )
}
