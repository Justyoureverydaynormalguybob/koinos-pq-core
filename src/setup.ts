// Turning the wallet's key into a pqwallet account on a network: the one-time setup that the
// koinos-pq CLI does with `deploy --lock` and `register`, done in the browser.
//
//   1. The account is the address of the bootstrap secp256k1 key (derived from the seed). The user
//      funds it; mana is what the activation costs.
//   2. ONE transaction, signed by the bootstrap key, with two operations: upload the pqwallet
//      contract to that address with call, transaction and upload authority all governed by the
//      contract ("locked"), then register the ML-DSA-44 public key with a proof of possession (the
//      contract's legacy fallback accepts the bootstrap signature only while no key is registered).
//      Both land in the same block or neither does, so there is no moment at which the contract is
//      installed while the bootstrap key, whose public key that transaction reveals, still rules it.
//   3. Check the registered key is ours, and that the chain's own record of the account says what the
//      upload asked for: this contract (by the hash of its bytecode) deciding calls, transactions and
//      uploads. From then on the account answers only to ML-DSA-44.
//
// An account left installed-but-unregistered by an older two-step activation (or the CLI) is finished
// with a register-only transaction.
//
// Transactions are encoded with koilib's static protobuf modules and abi-lite: no code generation,
// so this runs under a Manifest V3 extension's CSP.
import { Transaction, utils } from "koilib";
import { callContractOperation, decodeGetInfoResult, decodeGetPublicKeyResult, encodeSetPublicKeyArgs, PQWALLET_ENTRY } from "./abi-lite.js";
import { isRefusal, type Chain, type ContractMeta } from "./chain.js";
import { loadPqwalletBytecode, pqwalletAbi, PQWALLET_WASM_SHA256 } from "./contract.js";
import { bootstrapSigner, type PqKeys } from "./keys.js";
import { proofOfPossession } from "./sign.js";

export type SetupStep = "checking" | "uploading" | "registering" | "verifying" | "done";
export interface SetupStatus {
  step: SetupStep;
  message: string;
  txId?: string;
}
export interface SetupResult {
  account: string;
  uploadTx: string | null;
  registerTx: string | null;
}
export interface SetupCosts {
  deployRc: bigint;
  registerRc: bigint;
  /** mana the account should hold before starting (base units, 1e-8 KOIN) */
  requiredMana: bigint;
}

export interface ResourcePrices {
  /** rc per byte of state written */
  disk: bigint;
  /** rc per byte of transaction */
  network: bigint;
  /** rc per compute tick */
  compute: bigint;
}

/**
 * What the two transactions use, from the Harbinger run (upload: 62,266 B bytecode + 3 KB ABI stored
 * and carried; register: the 1,312 B key stored, a 4 KB transaction, about 6.5 M ticks to verify the
 * proof of possession in interpreted WASM). Priced from the live resource market with a 25% margin:
 * the model gives 5.45 / 0.54 tKOIN where Harbinger charged 5.07 / 0.35; mainnet charged 44.9 / 2.9 KOIN
 * against budgets of 60.2 / 5.6.
 */
const UPLOAD_USAGE = { disk: 66_000n, network: 66_500n, compute: 2_500_000n };
const REGISTER_USAGE = { disk: 1_600n, network: 4_000n, compute: 6_500_000n };

export function setupCostsFromPrices(p: ResourcePrices): SetupCosts {
  const price = (u: { disk: bigint; network: bigint; compute: bigint }) => ((u.disk * p.disk + u.network * p.network + u.compute * p.compute) * 125n) / 100n;
  const deployRc = price(UPLOAD_USAGE), registerRc = price(REGISTER_USAGE);
  return { deployRc, registerRc, requiredMana: deployRc + registerRc };
}

/** Live prices from the node's resource market (chain.get_resource_limits). */
export async function estimateSetupCosts(chain: Chain): Promise<SetupCosts> {
  const r = (await chain.provider.call("chain.get_resource_limits", {})) as { resource_limit_data?: Record<string, string> };
  const l = r.resource_limit_data ?? {};
  const prices: ResourcePrices = { disk: BigInt(l.disk_storage_cost ?? "0"), network: BigInt(l.network_bandwidth_cost ?? "0"), compute: BigInt(l.compute_bandwidth_cost ?? "0") };
  if (prices.disk <= 0n || prices.network <= 0n || prices.compute <= 0n) throw new Error("could not read resource prices from the node");
  return setupCostsFromPrices(prices);
}

export function bootstrapAddress(keys: PqKeys): string {
  return bootstrapSigner(keys.seed).getAddress();
}

export interface PqwalletInfo {
  deployed: boolean;
  keyRegistered: boolean;
}

/**
 * get_info on the account. "No contract there" only on the node's own word (it refuses the read, or what
 * it returns is not this contract's answer). A node that cannot be reached is tried again and then
 * THROWS: an unanswered read taken for "nothing installed" would have the activation sign and pay for an
 * upload onto an account that already has one, or report a mined activation as reverted.
 */
export async function pqwalletInfo(chain: Chain, account: string, tries = 3): Promise<PqwalletInfo> {
  let raw: Uint8Array;
  for (let i = 0; ; i++) {
    try {
      raw = await chain.read(account, PQWALLET_ENTRY.get_info);
      break;
    } catch (e) {
      if (isRefusal(e)) return { deployed: false, keyRegistered: false };
      if (i >= tries - 1) throw new Error(`the ${chain.net.name} node did not answer when asked about the account (${((e as Error)?.message || String(e)).split("\n")[0]!.slice(0, 120)}); nothing was sent`);
      await new Promise((r) => setTimeout(r, pqwalletInfoRetryMs * (i + 1)));
    }
  }
  try {
    const info = decodeGetInfoResult(raw);
    return { deployed: info.publicKeyBytes === 1312, keyRegistered: info.keyRegistered };
  } catch {
    return { deployed: false, keyRegistered: false }; // some other contract answered
  }
}
/** pause before a get_info read is tried again (tests shorten it) */
export let pqwalletInfoRetryMs = 400;
export function setPqwalletInfoRetryMs(ms: number): void {
  pqwalletInfoRetryMs = ms;
}

/**
 * Whether an account is what this wallet's activation leaves behind, by the chain's own record of it.
 * get_info and the registered key say who the contract answers to; they do not say that the contract is
 * the reviewed one, nor that it decides everything. An account installed by the command-line tool and
 * never locked, or carrying an older build, passes those two reads and is still open to its first,
 * ordinary key (whose public key its first transaction revealed).
 */
export interface AccountCheck {
  /** the contract there is the one bundled with this library, byte for byte */
  knownContract: boolean;
  /** the contract decides calls, transactions and uploads; false when the ordinary key still decides one of them */
  locked: boolean;
  /** the chain's record; null when there is no contract at the address */
  meta: ContractMeta | null;
}

export function judgeAccount(meta: ContractMeta | null): AccountCheck {
  return {
    knownContract: !!meta && meta.sha256 === PQWALLET_WASM_SHA256,
    locked: !!meta && meta.authorizesCall && meta.authorizesTransaction && meta.authorizesUpload,
    meta,
  };
}

/** True when nothing about the account is left to its ordinary key and the contract is the known one. */
export const accountSound = (c: AccountCheck): boolean => c.knownContract && c.locked;

/** Reads the chain's record of the account and judges it. Throws when the node cannot be asked. */
export async function checkPqwalletAccount(chain: Chain, account: string): Promise<AccountCheck> {
  return judgeAccount(await chain.contractMeta(account));
}

/** The reason an account is not sound, in words; `tail` says what the caller did about it. */
function unsoundReason(c: AccountCheck, tail: string): string {
  if (!c.knownContract) return `the contract on this account is not the one this wallet installs (another version of it, or another contract that answers the same way); ${tail}`;
  return `the contract on this account does not decide all of calls, transactions and uploads, so the account's first, ordinary key still has a say; ${tail}`;
}

export async function registeredPublicKey(chain: Chain, account: string): Promise<Uint8Array | null> {
  return decodeGetPublicKeyResult(await chain.read(account, PQWALLET_ENTRY.get_public_key));
}

/**
 * The mempool keeps a transaction's whole rc_limit on hold until its block is irreversible (about
 * three minutes on mainnet and Harbinger) and the chain refuses a new transaction that would exceed
 * mana minus that hold with "insufficient pending account resources". After the upload this is
 * normal, so wait it out instead of failing.
 */
async function withManaHoldRetry<T>(fn: () => Promise<T>, onWait: (attempt: number) => void, tries = 36, delayMs = 10_000): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (!/insufficient pending account resources/.test(msg) || attempt >= tries) throw e;
      onWait(attempt);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/**
 * The operations of the single activation transaction, in order: install the contract with every
 * authority locked to it, then register this key with its proof of possession.
 */
export function activationOperations(account: string, keys: PqKeys, bytecode: Uint8Array): Array<Record<string, unknown>> {
  const proof = proofOfPossession(utils.decodeBase58(account), keys);
  return [
    {
      upload_contract: {
        contract_id: account,
        bytecode: utils.encodeBase64url(bytecode),
        abi: JSON.stringify(pqwalletAbi),
        authorizes_call_contract: true,
        authorizes_transaction_application: true,
        authorizes_upload_contract: true,
      },
    },
    callContractOperation(account, PQWALLET_ENTRY.set_public_key, encodeSetPublicKeyArgs(keys.publicKey, proof)),
  ];
}

export async function setupPqwalletAccount(chain: Chain, keys: PqKeys, onStatus: (s: SetupStatus) => void): Promise<SetupResult> {
  const signer = bootstrapSigner(keys.seed);
  signer.provider = chain.provider;
  const account = signer.getAddress();
  const costs = await estimateSetupCosts(chain);
  let uploadTx: string | null = null;
  let registerTx: string | null = null;

  onStatus({ step: "checking", message: "Checking the account" });
  let info = await pqwalletInfo(chain, account);
  if (info.deployed) {
    // something is installed already (an older two-step activation, or the command-line tool): go on only
    // if it is this contract and locked, since registering a key on anything else would look finished and not be
    const before = await checkPqwalletAccount(chain, account);
    if (!accountSound(before)) throw new Error(unsoundReason(before, "nothing was sent. Finish it with the koinos-pq command-line tool (lock), or use a new account"));
  }

  if (!info.deployed) {
    const mana = await chain.mana(account);
    if (mana < costs.requiredMana) throw new Error(`the account needs more mana to activate (has ${mana}, needs ${costs.requiredMana} base units)`);
    onStatus({ step: "uploading", message: "Installing the contract and registering your key, in one transaction" });
    const operations = activationOperations(account, keys, await loadPqwalletBytecode());
    const sent = await withManaHoldRetry(
      async () => {
        if ((await pqwalletInfo(chain, account)).deployed) return null; // an earlier attempt landed meanwhile
        const tx: Record<string, unknown> = { header: { payer: account, rc_limit: costs.requiredMana.toString(), chain_id: await chain.chainId() }, operations, signatures: [] };
        await Transaction.prepareTransaction(tx as never, chain.provider, account);
        const signed = await signer.signTransaction(tx as never);
        await chain.provider.sendTransaction(signed);
        return (signed as { id: string }).id;
      },
      (n) => onStatus({ step: "uploading", message: `Waiting for the network to release an earlier mana hold (try ${n}, up to a few minutes)` }),
    );
    if (sent) {
      uploadTx = registerTx = sent;
      onStatus({ step: "uploading", message: "Activation submitted, waiting for a block", txId: sent });
      await chain.waitMined(sent);
    }
    info = await pqwalletInfo(chain, account);
    // a transaction that reverts undoes both operations, so "installed but not registered" cannot come from it
    if (!info.deployed) throw new Error("the activation was mined but the contract cannot be read back; it may have reverted; check the account before trying again");
  }

  if (!info.keyRegistered) {
    // only an account installed by an older two-step activation, or by the command-line tool, gets here
    onStatus({ step: "registering", message: "Registering the post-quantum key" });
    const proof = proofOfPossession(utils.decodeBase58(account), keys);
    const operation = callContractOperation(account, PQWALLET_ENTRY.set_public_key, encodeSetPublicKeyArgs(keys.publicKey, proof));
    const tx: Record<string, unknown> = { header: { payer: account, rc_limit: costs.registerRc.toString(), chain_id: await chain.chainId() }, operations: [operation], signatures: [] };
    await Transaction.prepareTransaction(tx as never, chain.provider, account);
    const signed = await signer.signTransaction(tx as never); // bootstrap signature: the contract's legacy fallback, valid only before a key is registered
    let alreadyRegistered = false;
    await withManaHoldRetry(
      async () => {
        // an earlier attempt may have gone through while the mempool was still reporting a hold
        if ((await pqwalletInfo(chain, account)).keyRegistered) {
          alreadyRegistered = true;
          return;
        }
        await chain.provider.sendTransaction(signed);
      },
      (n) => onStatus({ step: "registering", message: `Upload done. Waiting for the network to release the upload's mana hold before registering (try ${n}, up to a few minutes)` }),
    );
    if (!alreadyRegistered) {
      registerTx = (signed as { id: string }).id;
      onStatus({ step: "registering", message: "Registration submitted, waiting for a block", txId: registerTx });
      await chain.waitMined(registerTx);
    }
    info = await pqwalletInfo(chain, account);
    if (!info.keyRegistered) throw new Error("registration was mined but the contract reports no key; stop here and check the account");
  }

  onStatus({ step: "verifying", message: "Checking the registered key is this wallet's" });
  const pk = await registeredPublicKey(chain, account);
  if (!pk || pk.length !== keys.publicKey.length || !pk.every((b, i) => b === keys.publicKey[i])) {
    throw new Error("this account is registered to a different post-quantum key; it was not added");
  }
  const after = await checkPqwalletAccount(chain, account);
  if (!accountSound(after)) throw new Error(unsoundReason(after, "the activation is not complete"));

  onStatus({ step: "done", message: "The account answers only to this wallet's ML-DSA-44 key" });
  return { account, uploadTx, registerTx };
}
