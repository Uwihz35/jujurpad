import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { JujurPad, verifyLaunch, type LaunchTerms } from "./jujurpad.js";

// Unit tests for the JujurPad bindings that need no chain: script derivation
// is deterministic in (terms, seed), the vesting datum locks exactly the team
// allocation, and verification reads the locks back from UTxO state.

const beneficiary =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";
const issuer =
  "addr_test1qpw0djgj0x59ngrjvqthn7enhvruxnsavsw5th63la3mjel3tkc974sr23jmlzgq5zda4gtv8k9cy38756r9y3qgmkqqjz6aa7";

const terms: LaunchTerms = {
  tokenName: "JUJUR",
  totalSupply: 1_000_000_000n,
  teamAllocation: 100_000_000n,
  liquidityAllocation: 400_000_000n,
  vesting: { startTime: 1_800_000_000_000, endTime: 1_815_552_000_000, recoveryTime: 1_973_000_000_000 },
  lpUnlockTime: 1_815_552_000_000,
  beneficiaryAddress: beneficiary,
};

const seed = { txHash: "ab".repeat(32), outputIndex: 0 };

function pad(): JujurPad {
  return new JujurPad({
    provider: {} as never,
    wallet: {} as never,
    network: "preprod",
  });
}

describe.skipIf(!hasBundledBlueprint())("JujurPad bindings", () => {
  it("derives a deterministic policy id from terms + seed", () => {
    const a = pad().launchInfo(terms, seed);
    const b = pad().launchInfo(terms, seed);
    expect(a.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(a.policyId).toBe(b.policyId);
    expect(a.tokenUnit.startsWith(a.policyId)).toBe(true);
    expect(a.certUnit).not.toBe(a.tokenUnit);
    // A different seed is a different launch (one-shot uniqueness).
    const c = pad().launchInfo(terms, { ...seed, outputIndex: 1 });
    expect(c.policyId).not.toBe(a.policyId);
    // A different supply is a different policy: supply is baked into the script.
    const d = pad().launchInfo({ ...terms, totalSupply: 2_000_000_000n }, seed);
    expect(d.policyId).not.toBe(a.policyId);
  });

  it("locks exactly the team allocation in the vesting datum", () => {
    const info = pad().launchInfo(terms, seed);
    const datum = pad().vestingDatum(terms, info, issuer);
    expect(datum.vesting).toHaveLength(1);
    expect(datum.vesting[0].total).toBe(terms.teamAllocation);
    expect(datum.vesting[0].policyId).toBe(info.policyId);
    expect(datum.endTime).toBeGreaterThan(datum.startTime);
    expect(datum.recoveryTime).toBeGreaterThan(datum.endTime);
    // Locker defaults to the community beneficiary, never the team.
    expect(datum.locker).not.toEqual(datum.beneficiary);
  });

  it("verifyLaunch reads the locks back from UTxO state", async () => {
    const info = pad().launchInfo(terms, seed);
    const utxo = (address: string, quantity: bigint) => ({
      input: { txHash: "cd".repeat(32), outputIndex: 0 },
      output: {
        address,
        amount: [{ unit: info.tokenUnit, quantity: quantity.toString() }],
        plutusData: undefined,
      },
    });
    const fetcher = {
      fetchAddressUTxOs: async (address: string) =>
        address === info.vestingAddress
          ? [utxo(address, terms.teamAllocation)]
          : [utxo(address, terms.liquidityAllocation)],
      get: async () => ({ quantity: terms.totalSupply.toString() }),
    };
    const v = await verifyLaunch(fetcher as never, info);
    expect(v.totalSupplyOnChain).toBe(terms.totalSupply);
    expect(v.vesting?.remaining).toBe(terms.teamAllocation);
    expect(v.lpTimelock?.locked).toBe(terms.liquidityAllocation);
    expect(v.lpTimelock?.unlockTime).toBe(terms.lpUnlockTime);
  });
});
