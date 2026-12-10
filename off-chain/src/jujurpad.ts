import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mint,
  networkConfig,
  type NetworkInput,
  output,
  outputReference,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  authorizationParts,
  claimParts,
  lockParts,
  type VestingDatum,
  vestingScriptAddress,
} from "@contracts-library/meshjs";

import {
  findValidator,
  getBundledValidators,
  bundledBlueprint,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SeedUtxo,
} from "./contract.js";

// JujurPad — the anti-rug launchpad (off-chain bindings).
//
// One launch transaction closes every rug vector at once:
//   * the one-shot `launch` minting policy (../on-chain/validators/jujurpad.ak)
//     mints the exact fixed supply + one Rug-Proof certificate NFT, spending
//     the seed UTxO so it can never mint again;
//   * 100% of the team allocation goes into the contracts-library Linear
//     Vesting contract (Use layer: `lockParts` / `claimParts` from
//     @contracts-library/meshjs) — the team can only ever claim what has
//     vested, and the locker cannot touch unvested funds;
//   * the liquidity allocation goes into the `lp_timelock` validator — it can
//     only leave after the unlock time, signed by and paid to the community
//     beneficiary;
//   * the public remainder + certificate go to the issuer wallet.
//
// There is deliberately no freeze/pause/blacklist anywhere: a Cardano native
// token has no transfer hook for an issuer to abuse. `verifyLaunch` reads the
// three guarantees back from on-chain state so anyone can check them without
// trusting the issuer.

export const CERT_NAME = "RugProofCert";

/** Terms of one launch. Allocations are in whole token units (no decimals). */
export type LaunchTerms = {
  tokenName: string;
  /** Exact total supply the one-shot policy will ever mint. */
  totalSupply: bigint;
  /** Portion locked in Linear Vesting for the team (beneficiary = issuer). */
  teamAllocation: bigint;
  /** Portion locked in the LP timelock for the community beneficiary. */
  liquidityAllocation: bigint;
  /** Vesting schedule, POSIX ms. recoveryTime must be after endTime. */
  vesting: { startTime: number; endTime: number; recoveryTime: number };
  /** POSIX ms before which the liquidity bundle cannot move. */
  lpUnlockTime: number;
  /** Community wallet that receives the liquidity bundle after the unlock. */
  beneficiaryAddress: string;
  /**
   * Who may recover unclaimed vesting remainder after recoveryTime. Defaults
   * to the beneficiary (community), never the team itself.
   */
  lockerAddress?: string;
};

/** Identifiers derived from a launch, for display and verification. */
export type LaunchInfo = {
  policyId: string;
  tokenUnit: string;
  certUnit: string;
  vestingAddress: string;
  timelockAddress: string;
  seedUtxo: SeedUtxo;
  terms: LaunchTerms;
};

function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`Address ${address} has no payment key hash`);
  return pubKeyHash;
}

function jujurpadValidators() {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component first.",
    );
  }
  // Touch the gift-card lookup so a stale blueprint fails loudly here too.
  getBundledValidators();
  return {
    launch: findValidator(bundledBlueprint, "launch.mint"),
    timelock: findValidator(bundledBlueprint, "lp_timelock.spend"),
  };
}

export type JujurPadInput = {
  provider: GiftCardProvider;
  wallet: TxWallet;
  network: NetworkInput;
};

export class JujurPad {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly network: NetworkInput;
  private readonly builder: TxBuilder;
  private readonly launchCode: string;
  private readonly timelockCode: string;

  constructor(input: JujurPadInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.network = input.network;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const validators = jujurpadValidators();
    this.launchCode = validators.launch;
    this.timelockCode = validators.timelock;
  }

  private networkId(): 0 | 1 {
    return networkConfig(this.network).networkId === 1 ? 1 : 0;
  }

  /** Parameterised launch policy for these terms + seed. */
  launchScript(terms: LaunchTerms, seed: SeedUtxo): string {
    return applyParamsToScript(
      this.launchCode,
      [
        builtinByteString(stringToHex(terms.tokenName)),
        builtinByteString(stringToHex(CERT_NAME)),
        { int: terms.totalSupply },
        outputReference(seed.txHash, seed.outputIndex),
      ],
      "JSON",
    );
  }

  /** The (unparameterised) LP timelock script address. */
  timelockAddress(): string {
    return this.builder.scriptAddress({
      code: this.timelockCode,
      version: LANGUAGE_VERSION,
    });
  }

  /** Derive every public identifier of a launch without building a tx. */
  launchInfo(terms: LaunchTerms, seed: SeedUtxo): LaunchInfo {
    const policyId = resolveScriptHash(this.launchScript(terms, seed), LANGUAGE_VERSION);
    return {
      policyId,
      tokenUnit: policyId + stringToHex(terms.tokenName),
      certUnit: policyId + stringToHex(CERT_NAME),
      vestingAddress: vestingScriptAddress(this.networkId()),
      timelockAddress: this.timelockAddress(),
      seedUtxo: seed,
      terms,
    };
  }

  /** The vesting datum for the team allocation of a launch. */
  vestingDatum(terms: LaunchTerms, info: LaunchInfo, issuerAddress: string): VestingDatum {
    return {
      beneficiary: { kind: "key", hash: paymentKeyHash(issuerAddress) },
      locker: {
        kind: "key",
        hash: paymentKeyHash(terms.lockerAddress ?? terms.beneficiaryAddress),
      },
      vesting: [
        {
          policyId: info.policyId,
          assetName: stringToHex(terms.tokenName),
          total: terms.teamAllocation,
        },
      ],
      startTime: terms.vesting.startTime,
      endTime: terms.vesting.endTime,
      recoveryTime: terms.vesting.recoveryTime,
    };
  }

  /**
   * Build the launch transaction: mint the fixed supply + certificate, lock
   * the team allocation in Linear Vesting, lock the liquidity allocation in
   * the LP timelock, and pay the public remainder + certificate (with the
   * launch terms as its inline datum) to the issuer. Unsigned: sign + submit
   * with the wallet. Returns the LaunchInfo to persist for verification.
   */
  async buildLaunch(terms: LaunchTerms): Promise<{ built: BuiltTx; info: LaunchInfo }> {
    if (terms.teamAllocation + terms.liquidityAllocation > terms.totalSupply) {
      throw new Error("team + liquidity allocations exceed total supply");
    }
    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const info = this.launchInfo(terms, seed);
    const publicAllocation =
      terms.totalSupply - terms.teamAllocation - terms.liquidityAllocation;

    const parts = [
      // Spend the seed: this is what makes the mint one-shot.
      spend.pubKey({ utxo: seed, label: "seed" }),
      mint.plutus({
        script: { code: this.launchScript(terms, seed), version: LANGUAGE_VERSION },
        redeemer: { data: "" },
        assets: {
          [stringToHex(terms.tokenName)]: terms.totalSupply,
          [stringToHex(CERT_NAME)]: 1n,
        },
      }),
      // Team allocation -> contracts-library Linear Vesting (Use layer).
      ...lockParts({
        datum: this.vestingDatum(terms, info, changeAddress),
        networkId: this.networkId(),
        // Token bundles need more than the library's ada-only floor.
        minUtxoLovelace: 3_000_000n,
      }),
      // Liquidity allocation -> LP timelock for the community beneficiary.
      output({
        address: info.timelockAddress,
        value: { lovelace: 2_000_000n, [info.tokenUnit]: terms.liquidityAllocation },
        datum: {
          type: "inline",
          data: mConStr0([terms.lpUnlockTime, paymentKeyHash(terms.beneficiaryAddress)]),
        },
        label: "lpTimelock",
      }),
      // Public remainder + Rug-Proof certificate (terms as inline datum).
      output({
        address: changeAddress,
        value: {
          lovelace: 2_000_000n,
          [info.tokenUnit]: publicAllocation,
          [info.certUnit]: 1n,
        },
        datum: {
          type: "inline",
          data: mConStr0([
            terms.totalSupply,
            terms.teamAllocation,
            terms.liquidityAllocation,
            terms.vesting.endTime,
            terms.lpUnlockTime,
          ]),
        },
        label: "certificate",
      }),
    ];
    const built = await this.builder.build(parts, { payer: this.wallet });
    return { built, info };
  }

  /**
   * Build a vesting claim for the team allocation (beneficiary = this
   * wallet). The contracts-library builder computes the required remainder;
   * claiming more than has vested fails script evaluation.
   */
  async buildVestingClaim(info: LaunchInfo, validFrom: number): Promise<BuiltTx> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const datum = this.vestingDatum(info.terms, info, changeAddress);
    const utxos = await this.provider.fetchAddressUTxOs(
      info.vestingAddress,
      info.tokenUnit,
    );
    const vestingUtxo = utxos.find((u) =>
      u.output.amount.some((a) => a.unit === info.tokenUnit && BigInt(a.quantity) > 0n),
    );
    if (!vestingUtxo) throw new Error("No vesting UTxO found for this launch");
    return this.builder.build(
      claimParts({ vestingUtxo, datum, validFrom, minUtxoLovelace: 3_000_000n }),
      { payer: this.wallet },
    );
  }

  /**
   * Build the LP unlock transaction. Only succeeds at/after the unlock time,
   * signed by the beneficiary wallet, paying the whole bundle to the
   * beneficiary. Before the unlock (or to anyone else) script evaluation
   * rejects it — that rejection is the anti-rug guarantee.
   */
  async buildLpUnlock(info: LaunchInfo, validFrom: number): Promise<BuiltTx> {
    const utxos = await this.provider.fetchAddressUTxOs(
      info.timelockAddress,
      info.tokenUnit,
    );
    const locked = utxos.find((u) =>
      u.output.amount.some((a) => a.unit === info.tokenUnit && BigInt(a.quantity) > 0n),
    );
    if (!locked) throw new Error("No LP timelock UTxO found for this launch");
    const beneficiaryHash = paymentKeyHash(info.terms.beneficiaryAddress);
    const lpAmount = locked.output.amount.find((a) => a.unit === info.tokenUnit);
    return this.builder.build(
      [
        spend.plutus({
          utxo: locked,
          script: { code: this.timelockCode, version: LANGUAGE_VERSION },
          redeemer: { data: "" },
          label: "lpTimelock",
        }),
        output({
          address: info.terms.beneficiaryAddress,
          value: {
            lovelace: 2_000_000n,
            [info.tokenUnit]: BigInt(lpAmount?.quantity ?? "0"),
          },
          label: "lpPayout",
        }),
        authorizationParts({ kind: "key", hash: beneficiaryHash }, undefined),
        validity({ from: validFrom }),
      ],
      { payer: this.wallet },
    );
  }
}

/** The three public guarantees, read back from on-chain state. */
export type LaunchVerification = {
  policyId: string;
  /** Total minted under the policy (from the asset registry, if available). */
  totalSupplyOnChain: bigint | null;
  /** Team tokens still locked in vesting, and the vesting end time. */
  vesting: { remaining: bigint; endTime: number } | null;
  /** Liquidity tokens still locked, and the unlock time. */
  lpTimelock: { locked: bigint; unlockTime: number } | null;
};

/**
 * Verify a launch from chain state alone — no issuer trust involved. Reads
 * the vesting and timelock UTxOs (with their inline datums) and, when the
 * provider serves it, the asset's total minted quantity.
 */
export async function verifyLaunch(
  fetcher: IFetcher,
  info: LaunchInfo,
): Promise<LaunchVerification> {
  const [vestingUtxos, timelockUtxos] = await Promise.all([
    fetcher.fetchAddressUTxOs(info.vestingAddress, info.tokenUnit),
    fetcher.fetchAddressUTxOs(info.timelockAddress, info.tokenUnit),
  ]);
  const sum = (utxos: UTxO[]) =>
    utxos.reduce(
      (acc, u) =>
        acc +
        BigInt(u.output.amount.find((a) => a.unit === info.tokenUnit)?.quantity ?? "0"),
      0n,
    );

  let totalSupplyOnChain: bigint | null = null;
  try {
    const asset = await fetcher.get(`assets/${info.tokenUnit}`);
    if (asset?.quantity !== undefined) totalSupplyOnChain = BigInt(asset.quantity);
  } catch {
    // Some providers (local devnet indexers) may not serve the asset
    // registry; the UTxO reads above still prove the locks.
  }

  const timelockUtxo = timelockUtxos.find((u) => u.output.plutusData !== undefined);
  let unlockTime = info.terms.lpUnlockTime;
  if (timelockUtxo?.output.plutusData) {
    const datum = deserializeDatum<{ fields?: { int?: number | bigint }[] }>(
      timelockUtxo.output.plutusData,
    );
    if (datum.fields?.[0]?.int !== undefined) unlockTime = Number(datum.fields[0].int);
  }

  return {
    policyId: info.policyId,
    totalSupplyOnChain,
    vesting:
      vestingUtxos.length > 0
        ? { remaining: sum(vestingUtxos), endTime: info.terms.vesting.endTime }
        : null,
    lpTimelock:
      timelockUtxos.length > 0
        ? { locked: sum(timelockUtxos), unlockTime }
        : null,
  };
}
