import { type Chain, type ContractMeta } from "./chain.js";
import { type PqKeys } from "./keys.js";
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
export declare function setupCostsFromPrices(p: ResourcePrices): SetupCosts;
/** Live prices from the node's resource market (chain.get_resource_limits). */
export declare function estimateSetupCosts(chain: Chain): Promise<SetupCosts>;
export declare function bootstrapAddress(keys: PqKeys): string;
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
export declare function pqwalletInfo(chain: Chain, account: string, tries?: number): Promise<PqwalletInfo>;
/** pause before a get_info read is tried again (tests shorten it) */
export declare let pqwalletInfoRetryMs: number;
export declare function setPqwalletInfoRetryMs(ms: number): void;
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
export declare function judgeAccount(meta: ContractMeta | null): AccountCheck;
/** True when nothing about the account is left to its ordinary key and the contract is the known one. */
export declare const accountSound: (c: AccountCheck) => boolean;
/** Reads the chain's record of the account and judges it. Throws when the node cannot be asked. */
export declare function checkPqwalletAccount(chain: Chain, account: string): Promise<AccountCheck>;
export declare function registeredPublicKey(chain: Chain, account: string): Promise<Uint8Array | null>;
/**
 * The operations of the single activation transaction, in order: install the contract with every
 * authority locked to it, then register this key with its proof of possession.
 */
export declare function activationOperations(account: string, keys: PqKeys, bytecode: Uint8Array): Array<Record<string, unknown>>;
export declare function setupPqwalletAccount(chain: Chain, keys: PqKeys, onStatus: (s: SetupStatus) => void): Promise<SetupResult>;
