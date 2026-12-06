// Talking to a Koinos node: balances, mana, building and sending a KOIN transfer, history.
// No koilib Contract/Serializer here (they compile encoders with `new Function`); the few messages
// we need are encoded by abi-lite, and transactions themselves by koilib's static protobuf modules.
import { Provider, Transaction, utils } from "koilib";
import { callContractOperation, decodeBoolResult, decodeFields, decodeDecimalsResult, decodeStringResult, decodeUint64Result, encodeBalanceOfArgs, encodeBurnArgs, encodeGetAllowedCallerArgs, encodeSetAllowedCallerArgs, encodeTransferArgs, POB_ENTRY, PQWALLET_ENTRY, TOKEN_ENTRY, } from "./abi-lite.js";
import { signTxId, verifyEntry } from "./sign.js";
export const NETWORKS = {
    mainnet: {
        name: "mainnet",
        rpc: ["https://api.koinos.io/jsonrpc"],
        chainId: "EiBZK_GGVP0H_fXVAM3j6EAuz3-B-l3ejxRSewi7qIBfSA==",
        rest: "https://api.koinos.io/v1",
        // KOIN moved to this contract; the original 15DJN4a8SgrbGhhGksSBASiSYjGnMU8dGL still answers name/symbol but
        // every state read on it fails with "user code cannot access system space" (checked 2026-10-18).
        koin: "19GYjDBVXU7keLbYvMLazsGQn3GTWHjHkK",
        // both as the node's get_contract_address system call names them (checked 2026-11-23)
        vhp: "12Y5vW6gk8GceH53YfRkRre2Rrcsgw7Naq",
        pob: "159myq5YUhhoVWu3wsHKHiJYKPKGUrGiyv",
        // koinosscan.com (mainnet only as of 2026-10-20): /tx/<id>, /address/<account>
        explorerTx: (id) => `https://koinosscan.com/tx/${id}`,
        explorerAddress: (a) => `https://koinosscan.com/address/${a}`,
        autoBlocks: true,
    },
    testnet: {
        name: "testnet",
        rpc: ["https://testnet.koinosfoundation.org/jsonrpc"],
        chainId: "EiAIKVvm6-V2qmsmUvPJy09vCCLbtn9lHFpwrJbcTIEWRQ==", // Harbinger, after its 2026 reset
        rest: "https://testnet.koinosfoundation.org/v1",
        koin: "1FaSvLjQJsCJKq5ybmGsMMQs8RQYyVv8ju",
        vhp: "17n12ktwN79sR6ia9DDgCfmw77EgpbTyBi",
        pob: "1MAbK5pYkhp9yHnfhYamC3tfSLmVRTDjd9",
        // koinosscan has no Harbinger view; koinosblocks still does
        explorerTx: (id) => `https://harbinger.koinosblocks.com/tx/${id}`,
        explorerAddress: (a) => `https://harbinger.koinosblocks.com/address/${a}`,
        autoBlocks: true,
    },
    devnet: {
        name: "devnet",
        rpc: ["http://127.0.0.1:8080/"],
        chainId: null,
        rest: null,
        koin: "1BRmrUgtSQVUggoeE9weG4f7nidyydnYfQ",
        vhp: null,
        pob: null,
        explorerTx: null,
        explorerAddress: null,
        autoBlocks: false,
    },
};
/** The name of the pinned network that has this chain id ("mainnet", "testnet"), or null when none has. */
export function pinnedNetworkOf(chainId) {
    for (const n of Object.values(NETWORKS))
        if (n.chainId !== null && n.chainId === chainId)
            return n.name;
    return null;
}
export const KOIN_DECIMALS = 8;
const ONE_KOIN = 10n ** BigInt(KOIN_DECIMALS);
const MAX_UINT64 = 0xffffffffffffffffn;
export function formatKoin(base, places = 8) {
    const neg = base < 0n;
    const v = neg ? -base : base;
    const whole = v / ONE_KOIN;
    const frac = (v % ONE_KOIN).toString().padStart(KOIN_DECIMALS, "0").slice(0, places).replace(/0+$/, "");
    return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}
/** "1.5" -> 150000000n; rejects anything that is not a plain decimal with at most 8 places */
export function parseKoin(text) {
    const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(text.trim());
    if (!m)
        throw new Error("amount must be a number with at most 8 decimal places");
    const v = BigInt(m[1]) * ONE_KOIN + BigInt((m[2] ?? "").padEnd(KOIN_DECIMALS, "0"));
    if (v > MAX_UINT64)
        throw new Error("amount is larger than the chain can represent");
    return v;
}
export function isAddress(s) {
    try {
        const b = utils.decodeBase58(s.trim());
        return b.length === 25 && utils.isChecksumAddress(s.trim());
    }
    catch {
        return false;
    }
}
/** koinos.chain.system_call_id.get_contract_metadata */
const GET_CONTRACT_METADATA = 112;
/**
 * get_contract_metadata_result { contract_metadata_object value = 1; } with
 * contract_metadata_object { bytes hash = 1; bool system = 2; bool authorizes_call_contract = 3;
 * bool authorizes_transaction_application = 4; bool authorizes_upload_contract = 5; }.
 * The hash is a multihash: 0x12 0x20 and the 32 SHA-256 bytes.
 */
export function decodeContractMeta(result) {
    const inner = decodeFields(result).get(1)?.[0];
    if (!(inner instanceof Uint8Array))
        throw new Error("the node's answer is not a contract record");
    const f = decodeFields(inner);
    const flag = (n) => {
        const v = f.get(n)?.[0];
        return typeof v === "bigint" && v !== 0n;
    };
    const hash = f.get(1)?.[0];
    let sha256 = "";
    if (hash instanceof Uint8Array && hash.length === 34 && hash[0] === 0x12 && hash[1] === 0x20) {
        for (const b of hash.subarray(2))
            sha256 += b.toString(16).padStart(2, "0");
    }
    return { sha256, system: flag(2), authorizesCall: flag(3), authorizesTransaction: flag(4), authorizesUpload: flag(5) };
}
/**
 * Thrown when a signed transaction was submitted and the node gave no clear answer: it may be in the
 * mempool, it may be mined in a moment, it may be lost. The caller must not sign a replacement until
 * `Chain.landed(txId)` says which, or the same payment or burn can happen twice.
 */
export class UnconfirmedSendError extends Error {
    constructor(txId, why) {
        super(`the node gave no clear answer (${why.split("\n")[0].slice(0, 160)}); the transaction may still go through`);
        this.name = "UnconfirmedSendError";
        this.txId = txId;
    }
}
/**
 * A refusal is the node's own verdict on the transaction: koilib throws it as the JSON of the RPC error
 * ({"error": "account ... has not authorized transaction", "code": ...}). Anything else, and an RPC error
 * that is really the gateway failing to reach the chain, is no verdict at all.
 */
export function isRefusal(e) {
    const msg = e?.message ?? "";
    if (/AMQP|rpc failed|timed? ?out|unavailable|connection|gateway|ECONN|fetch failed/i.test(msg))
        return false;
    try {
        const o = JSON.parse(msg);
        return !!o && typeof o === "object" && typeof o.error === "string" && o.error.length > 0;
    }
    catch {
        return false;
    }
}
export class Chain {
    constructor(net) {
        this.net = net;
        /** How often, and how far apart, a transaction is looked for after an unclear answer to its submission. */
        this.unclearLookups = 4;
        this.unclearLookupMs = 2500;
        this.provider = new Provider(net.rpc);
    }
    /** chain.read_contract with pre-encoded arguments; returns the raw result bytes (empty if none). */
    async read(contractId, entryPoint, args = new Uint8Array(0)) {
        const r = (await this.provider.readContract({ contract_id: contractId, entry_point: entryPoint, args: utils.encodeBase64url(args) }));
        return r.result ? utils.decodeBase64url(r.result) : new Uint8Array(0);
    }
    async balance(address) {
        return this.tokenBalance(this.net.koin, address);
    }
    /** balance_of on any KCS-4 token contract, in the token's base units. */
    async tokenBalance(contract, address) {
        return decodeUint64Result(await this.read(contract, TOKEN_ENTRY.balance_of, encodeBalanceOfArgs(address)));
    }
    /** name, symbol and decimals of a KCS-4 token contract. Throws if the contract does not answer like a token. */
    async tokenInfo(contract) {
        // Anyone can deploy a token with any name. Strip control, format and bidi characters (so a symbol
        // cannot reorder the amount next to it or hide in whitespace), trim, and cap the lengths.
        const name = cleanLabel(decodeStringResult(await this.read(contract, TOKEN_ENTRY.name)), 40);
        const symbol = cleanLabel(decodeStringResult(await this.read(contract, TOKEN_ENTRY.symbol)), 12);
        const decimals = decodeDecimalsResult(await this.read(contract, TOKEN_ENTRY.decimals));
        if (!symbol || decimals > 18)
            throw new Error("this contract does not answer like a token");
        return { name, symbol, decimals };
    }
    async mana(address) {
        return BigInt(await this.provider.getAccountRc(address));
    }
    /**
     * The pinned chain id for this network, so a hostile or misconfigured node cannot have the wallet sign
     * for another chain (the same key has the same address on every Koinos network). Devnets have no pin.
     */
    async chainId() {
        const live = await this.provider.getChainId();
        if (this.net.chainId !== null) {
            if (live !== this.net.chainId)
                throw new Error(`the ${this.net.name} node reports chain id ${live}, expected ${this.net.chainId}; refusing to use it`);
            return this.net.chainId;
        }
        // A network with no pin (a devnet, whose node is whatever address was typed in) must still never be
        // one of the pinned chains: a node that answers with mainnet's id would otherwise get a signature
        // that mainnet accepts while the wallet says "devnet".
        const real = pinnedNetworkOf(live);
        if (real)
            throw new Error(`the ${this.net.name} node reports the chain id of ${real}; refusing to sign for ${real} while set to ${this.net.name}`);
        return live;
    }
    async headHeight() {
        const h = (await this.provider.getHeadInfo());
        return h.head_topology?.height ?? "0";
    }
    /**
     * What the chain records about the contract at an address: the hash of its bytecode and which of the
     * account's three authorities the contract decides (the chain's get_contract_metadata system call, asked
     * through chain.invoke_system_call). null when there is no contract there. Throws when the node does not
     * answer or refuses the call: "could not ask" is never "nothing there".
     */
    async contractMeta(address) {
        const id = utils.decodeBase58(address);
        if (id.length !== 25)
            throw new Error("not a Koinos address");
        // get_contract_metadata_arguments { bytes contract_id = 1; }
        const args = new Uint8Array(2 + id.length);
        args.set([0x0a, id.length]);
        args.set(id, 2);
        const r = (await this.provider.call("chain.invoke_system_call", { id: GET_CONTRACT_METADATA, args: utils.encodeBase64url(args) }));
        return r.value ? decodeContractMeta(utils.decodeBase64url(r.value)) : null;
    }
    /**
     * Builds a token transfer, signs it with the ML-DSA key for the account's mode, checks the signature
     * locally, submits. `contract` is the token (KCS-4 `transfer` entry point); it defaults to KOIN, and any
     * other token goes through exactly the same path with a different contract id.
     */
    async sendKoin(opts) {
        const { from, to, valueBase, keys, mode } = opts;
        const contract = opts.contract ?? this.net.koin;
        if (!isAddress(to))
            throw new Error("recipient is not a valid Koinos address");
        if (valueBase <= 0n)
            throw new Error("amount must be positive");
        return this.sendCall({ from, contract, entryPoint: TOKEN_ENTRY.transfer, args: encodeTransferArgs(from, to, valueBase), keys, mode, rcLimit: opts.rcLimit });
    }
    /** Is `contract` on a pqwallet account's allowed list (may it use the account's authority from a nested call)? */
    async allowedCaller(account, contract) {
        return decodeBoolResult(await this.read(account, PQWALLET_ENTRY.get_allowed_caller, encodeGetAllowedCallerArgs(contract)));
    }
    /**
     * Burns KOIN for the same amount of VHP through the chain's proof-of-burn contract. One-way: VHP only
     * becomes KOIN again by producing blocks.
     *
     * The burn reaches KOIN through the PoB contract, a nested call, which a pqwallet account refuses unless
     * PoB is on its allowed list. Leaving PoB there would let any contract reached by a later signed
     * transaction burn this account's KOIN into VHP at an address of its choosing, so the permission is
     * given and taken back inside the same transaction: allow, burn, forbid. All three apply or none does.
     * An account that already allows PoB (the owner's own choice) is left as it is.
     */
    async burnKoin(opts) {
        const { from, valueBase, keys, mode } = opts;
        const pob = this.net.pob;
        if (!pob)
            throw new Error(`burning is not set up for ${this.net.name}`);
        const vhpAddress = opts.vhpAddress ?? from;
        if (!isAddress(vhpAddress))
            throw new Error("the VHP address is not a valid Koinos address");
        if (valueBase <= 0n)
            throw new Error("amount must be positive");
        const burn = { contract: pob, entryPoint: POB_ENTRY.burn, args: encodeBurnArgs(valueBase, from, vhpAddress) };
        let operations = [burn];
        if (mode === "pqwallet" && !(await this.allowedCaller(from, pob))) {
            operations = [
                { contract: from, entryPoint: PQWALLET_ENTRY.set_allowed_caller, args: encodeSetAllowedCallerArgs(pob, true) },
                burn,
                { contract: from, entryPoint: PQWALLET_ENTRY.set_allowed_caller, args: encodeSetAllowedCallerArgs(pob, false) },
            ];
        }
        let rcLimit = opts.rcLimit;
        if (rcLimit === undefined) {
            // Burnt KOIN takes its mana with it, and the fee is paid from what is left afterwards.
            const avail = await this.mana(from);
            if (valueBase >= avail)
                throw new Error("only KOIN with mana can be burned, and some must stay to pay for the transaction");
            const left = avail - valueBase, cap = 10n * ONE_KOIN, half = avail / 2n;
            rcLimit = [left, cap, half].reduce((a, b) => (b < a ? b : a));
        }
        return this.sendCalls({ from, operations, keys, mode, rcLimit });
    }
    /**
     * A single call_contract operation with pre-encoded arguments (a KCS-4 or KCS-5 transfer, say), through
     * the one signing path below.
     */
    async sendCall(opts) {
        const { from, contract, entryPoint, args, keys, mode, rcLimit } = opts;
        return this.sendCalls({ from, operations: [{ contract, entryPoint, args }], keys, mode, rcLimit });
    }
    /**
     * The one signing path: call_contract operations with pre-encoded arguments, in order, in one transaction
     * (all apply or none does), built, signed with the ML-DSA key for the account's mode, checked locally,
     * submitted.
     */
    async sendCalls(opts) {
        const { from, keys, mode } = opts;
        if (!isAddress(from))
            throw new Error("sender is not a valid Koinos address");
        if (opts.operations.length === 0)
            throw new Error("nothing to send");
        const operations = opts.operations.map(({ contract, entryPoint, args }) => {
            if (!isAddress(contract))
                throw new Error("contract is not a valid Koinos address");
            if (!Number.isInteger(entryPoint) || entryPoint < 0 || entryPoint > 0xffffffff)
                throw new Error("bad entry point");
            return callContractOperation(contract, entryPoint, args);
        });
        let rcLimit = opts.rcLimit;
        if (rcLimit === undefined) {
            // the mempool reserves each pending tx's rc_limit, so never ask for everything
            const avail = await this.mana(from);
            const cap = 10n * ONE_KOIN;
            rcLimit = avail / 2n < cap ? avail / 2n : cap;
            if (rcLimit <= 0n)
                throw new Error("this account has no mana");
        }
        const tx = { header: { payer: from, rc_limit: rcLimit.toString(), chain_id: await this.chainId() }, operations, signatures: [] };
        await Transaction.prepareTransaction(tx, this.provider, from);
        const txId = tx.id;
        const entry = signTxId(txId, keys, mode);
        if (!verifyEntry(entry, txId, keys.publicKey, mode))
            throw new Error("local signature check failed; nothing was sent");
        tx.signatures = [utils.encodeBase64url(entry)];
        let receipt;
        try {
            ({ receipt } = await this.provider.sendTransaction(tx));
        }
        catch (e) {
            if (isRefusal(e))
                throw e; // the node judged it and said no: nothing was accepted
            // No clear answer (a transport error, "AMQP connection is not open", a timeout). The node may have
            // taken the transaction all the same, so it is looked for before anyone is told it failed: signing
            // a fresh one now could send the same payment or burn twice.
            for (let i = 0; i < this.unclearLookups; i++) {
                await new Promise((r) => setTimeout(r, this.unclearLookupMs));
                if (await this.landed(txId))
                    return { txId, receipt: {}, entryBytes: entry.length };
            }
            throw new UnconfirmedSendError(txId, e?.message || String(e));
        }
        return { txId, receipt: (receipt ?? {}), entryBytes: entry.length };
    }
    /** True when a transaction with this id is in a block. False also when the node cannot say: use txStatus to tell those apart. */
    async landed(txId) {
        return (await this.txStatus(txId)) === "landed";
    }
    /**
     * "landed": the transaction is in a block. "absent": the node answered and has no such transaction in a
     * block (it may still be waiting in a mempool). "unknown": the node could not be asked. A caller that
     * holds back a second payment must not read "unknown" as "absent".
     */
    async txStatus(txId) {
        try {
            const r = (await this.provider.getTransactionsById([txId]));
            return r?.transactions?.length ? "landed" : "absent";
        }
        catch {
            return "unknown"; // a node that knows no such transaction answers with an empty list, not an error
        }
    }
    /** Resolves with the block height once the transaction is in a block (or throws on timeout). */
    async waitMined(txId, timeoutMs = 90000) {
        const r = (await this.provider.wait(txId, "byBlock", timeoutMs));
        if (typeof r === "object" && r !== null) {
            const o = r;
            return String(o.blockNumber ?? o.blockId ?? JSON.stringify(r));
        }
        return String(r);
    }
    /**
     * Account history through the JSON-RPC gateway (account_history.get_account_history). The REST
     * /v1/account/{a}/history carries the same data but sends no CORS headers, so a browser cannot read it.
     */
    async history(address, limit = 20) {
        const r = (await this.provider.call("account_history.get_account_history", { address, limit, ascending: false, irreversible: false }));
        return (r.values ?? []).map((row) => {
            try {
                return summarizeHistory(row, address, this.net);
            }
            catch {
                // one row the node sent in a shape that cannot be read must not blank the whole list
                const id = row.trx?.transaction?.id;
                return summarizeHistory({ seq_num: row.seq_num, trx: { transaction: { id } } }, address, this.net);
            }
        });
    }
}
// token transfer_event { bytes from = 1; bytes to = 2; uint64 value = 3 }, base64url on the JSON-RPC
function decodeTransferEvent(data) {
    const b = utils.decodeBase64url(data);
    const out = {};
    let i = 0;
    const varint = () => {
        let v = 0n, s = 0n;
        for (;;) {
            const c = b[i++];
            if (c === undefined)
                throw new Error("truncated event");
            v |= BigInt(c & 0x7f) << s;
            s += 7n;
            if (c < 0x80)
                return v;
        }
    };
    while (i < b.length) {
        const tag = varint();
        const field = Number(tag >> 3n), wire = Number(tag & 7n);
        if (wire === 2) {
            const len = Number(varint());
            const bytes = b.subarray(i, i + len);
            i += len;
            if (field === 1)
                out.from = utils.encodeBase58(bytes);
            if (field === 2)
                out.to = utils.encodeBase58(bytes);
        }
        else if (wire === 0) {
            const v = varint();
            if (field === 3)
                out.value = v.toString();
        }
        else {
            break;
        }
    }
    return out;
}
// token burn_event { bytes from = 1; uint64 value = 2 } and mint_event { bytes to = 1; uint64 value = 2 }
function decodeBurnOrMintEvent(data) {
    if (typeof data !== "string") {
        const o = (data ?? {});
        return { who: o.from ?? o.to, value: o.value };
    }
    const f = decodeFields(utils.decodeBase64url(data));
    const who = f.get(1)?.[0], value = f.get(2)?.[0];
    return { who: who instanceof Uint8Array ? utils.encodeBase58(who) : undefined, value: typeof value === "bigint" ? value.toString() : undefined };
}
/**
 * A proof-of-burn conversion by `me`: KOIN's burn_event from this address and a VHP mint_event of the same
 * amount in the same receipt (recorded on mainnet 2026-11-23: "token.burn_event" from the KOIN contract,
 * "token.mint_event" from the VHP contract). Returns the amount in base units, or null.
 */
function burnedForVhp(events, me, net) {
    if (!net.vhp)
        return null;
    const read = (suffix, source) => events.flatMap((ev) => {
        if (typeof ev.name !== "string" || !suffix.test(ev.name) || ev.source !== source)
            return [];
        try {
            return [decodeBurnOrMintEvent(ev.data)];
        }
        catch {
            return [];
        }
    });
    const minted = new Set(read(/(^|\.)mint_event$/, net.vhp).map((m) => m.value));
    const burn = read(/(^|\.)burn_event$/, net.koin).find((b) => b.who === me && b.value !== undefined && minted.has(b.value));
    return burn?.value ?? null;
}
export function summarizeHistory(row, me, net) {
    const seq = String(row.seq_num ?? "");
    const trx = row.trx;
    const block = row.block;
    const txId = trx?.transaction?.id ?? null;
    const events = trx?.receipt?.events ?? [];
    let summary = block ? "block produced" : "transaction";
    let contract = null, valueBase = null, direction = null, counterparty = null;
    // Every transfer event that names this address. Any contract reached by the transaction can emit one,
    // with any amount and any addresses in it, so which one is shown is chosen by where it comes from, not
    // by which comes first: the chain's own KOIN contract before any other. (The event's `source` is set by
    // the chain; the wallet labels the row with the token at that address, and an unlisted one says so.)
    const mine = [];
    for (const ev of events) {
        if (typeof ev.name !== "string" || !/(^|\.)transfer_event$/.test(ev.name))
            continue; // mainnet and Harbinger name it differently
        let d = {};
        try {
            d = typeof ev.data === "string" ? decodeTransferEvent(ev.data) : (ev.data ?? {});
        }
        catch {
            continue;
        }
        if (d.to !== me && d.from !== me)
            continue;
        mine.push({ d, source: typeof ev.source === "string" ? ev.source : null });
    }
    const shown = (net ? mine.find((m) => m.source === net.koin) : undefined) ?? mine[0];
    if (shown) {
        const d = shown.d;
        const amount = d.value ? formatKoin(BigInt(d.value)) : "?";
        if (d.to === me) {
            summary = `received ${amount} from ${short(d.from)}`;
            direction = "in";
            counterparty = d.from ?? null;
        }
        else {
            summary = `sent ${amount} to ${short(d.to)}`;
            direction = "out";
            counterparty = d.to ?? null;
        }
        contract = shown.source;
        valueBase = d.value ?? null;
    }
    // only when no transfer touched this address: a burn says more than "transaction"
    const burned = !direction && net ? burnedForVhp(events, me, net) : null;
    if (burned)
        summary = `burned ${formatKoin(BigInt(burned))} for VHP`;
    const reverted = !!trx?.receipt?.reverted;
    if (reverted)
        summary += " (reverted)";
    return { seq, txId, blockHeight: block?.header?.height ?? null, summary, contract, valueBase, direction, counterparty, transfers: mine.length, burnedForVhp: burned, reverted };
}
/** Removes control, format (bidi, zero-width) and private-use characters, collapses whitespace, caps length. */
export function cleanLabel(s, max) {
    return s.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, "").replace(/\s+/g, " ").trim().slice(0, max);
}
export function short(a) {
    return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "?";
}
