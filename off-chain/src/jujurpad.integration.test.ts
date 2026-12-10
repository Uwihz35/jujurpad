import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider, type BuiltTx } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { JujurPad, verifyLaunch, type LaunchTerms } from "./jujurpad.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime } from "./settings.js";

// End-to-end JujurPad launch on a real local devnet (Yaci DevKit), with
// minute-scale schedules so the time-based guarantees can be exercised:
//   1. launch mints the fixed supply once; team allocation lands in the
//      contracts-library Linear Vesting, liquidity in the LP timelock;
//   2. verifyLaunch reads both locks back from chain state;
//   3. the team claims only the vested portion mid-schedule;
//   4. the LP bundle refuses to move before its unlock time, then releases
//      to the community beneficiary after it.
// Gated exactly like contract.integration.test.ts: runs only with a live
// devnet (INDEXER_URL) and a bundled blueprint, otherwise skips.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

async function fundedWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10"); // collateral
  await provider.addressTopup(address, "10000");
  await provider.addressTopup(address, "10000");
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 3,
  );
  return { wallet, words, address };
}

(canRun ? describe : describe.skip)("JujurPad launch on a Yaci devnet", () => {
  it("locks team + liquidity, claims vested only, unlocks LP on time", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const issuer = await fundedWallet(provider);
    const community = await fundedWallet(provider);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: issuer.words,
      },
      provider,
    );

    const now = await chainTime(provider);
    const terms: LaunchTerms = {
      tokenName: "JUJUR",
      totalSupply: 1_000_000_000n,
      teamAllocation: 100_000_000n,
      liquidityAllocation: 400_000_000n,
      vesting: {
        startTime: now,
        endTime: now + 120_000,
        recoveryTime: now + 3_600_000,
      },
      lpUnlockTime: now + 60_000,
      beneficiaryAddress: community.address,
    };

    const pad = new JujurPad({ provider, wallet: issuer.wallet, network });
    const { built, info } = await pad.buildLaunch(terms);
    await waitForTx(provider, await signAndSubmit(built), issuer.address);

    // The three guarantees, read back from chain state.
    const v = await verifyLaunch(provider, info);
    expect(v.vesting?.remaining).toBe(terms.teamAllocation);
    expect(v.lpTimelock?.locked).toBe(terms.liquidityAllocation);
    expect(v.lpTimelock?.unlockTime).toBe(terms.lpUnlockTime);

    // LP cannot move before the unlock — even signed by the beneficiary.
    const communityPad = new JujurPad({ provider, wallet: community.wallet, network });
    await expect(
      communityPad.buildLpUnlock(info, await chainTime(provider)),
    ).rejects.toThrow();

    // Mid-schedule, the team can claim only what has vested so far.
    await waitUntil(provider, terms.vesting.startTime + 30_000);
    const claim = await pad.buildVestingClaim(info, await chainTime(provider));
    await waitForTx(provider, await signAndSubmit(claim), issuer.address);
    const afterClaim = await verifyLaunch(provider, info);
    expect(afterClaim.vesting).not.toBeNull();
    expect(afterClaim.vesting!.remaining).toBeLessThan(terms.teamAllocation);
    expect(afterClaim.vesting!.remaining).toBeGreaterThan(0n);

    // After the unlock time, the bundle releases to the community wallet.
    await waitUntil(provider, terms.lpUnlockTime + 2_000);
    const unlock = await communityPad.buildLpUnlock(info, await chainTime(provider));
    await waitForTx(provider, await signAndSubmit(unlock), community.address);
    const communityUtxos = await provider.fetchAddressUTxOs(
      community.address,
      info.tokenUnit,
    );
    const received = communityUtxos.reduce(
      (acc, u) =>
        acc +
        BigInt(u.output.amount.find((a) => a.unit === info.tokenUnit)?.quantity ?? "0"),
      0n,
    );
    expect(received).toBe(terms.liquidityAllocation);
  }, 600_000);
});
