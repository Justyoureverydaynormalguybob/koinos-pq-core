// The chain's own record of an account (bytecode hash + the three authority flags) is read and judged:
// get_info and the registered key alone cannot tell a locked account on the reviewed contract from one the
// command-line tool installed and never locked, or one on another build.
import { describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { utils } from "koilib";
import { Chain, NETWORKS, decodeContractMeta, type ContractMeta } from "../src/chain";
import { PQWALLET_WASM_SHA256 } from "../src/contract";
import { deriveKeys } from "../src/keys";
import { accountSound, bootstrapAddress, checkPqwalletAccount, judgeAccount, setupPqwalletAccount } from "../src/setup";

// answers of the mainnet node on 2026-12-06 to chain.invoke_system_call { id: 112 }
const MAINNET_PQ_ACCOUNT = "0a2a0a2212208b1175cd70c58a015e6f2acee794bf30f5cefa584b25e5963742e9c5e5b3861a180120012801"; // 1LQYsdpGuA3nwU5G1jANCnMWs3yYWfHwkQ
const MAINNET_KOIN = "0a2c0a221220eb38ea471cf855ff4d336e51bf47df8cfc8a0a9ae49193b0d7e103b890d464d61001180120012801"; // 19GYjDBVXU7keLbYvMLazsGQn3GTWHjHkK

const keys = deriveKeys(sha256(utf8ToBytes("koinos-pq account check key")));
const account = bootstrapAddress(keys);

/** get_contract_metadata_result for a contract with this hash and these flags, as the node encodes it */
function metaBytes(sha: string, call: boolean, tx: boolean, upload: boolean): Uint8Array {
  const inner = [0x0a, 34, 0x12, 0x20, ...hexToBytes(sha)];
  if (call) inner.push(0x18, 1);
  if (tx) inner.push(0x20, 1);
  if (upload) inner.push(0x28, 1);
  return new Uint8Array([0x0a, inner.length, ...inner]);
}

interface Fake {
  chain: Chain;
  sent: unknown[];
  asked: Array<{ method: string; params: unknown }>;
}
/** A node whose account has the pqwallet contract installed (get_info answers), no key registered, and this record. */
function fakeNode(record: Uint8Array | null | Error): Fake {
  const chain = new Chain(NETWORKS.devnet!);
  const p = chain.provider as unknown as Record<string, unknown>;
  const out: Fake = { chain, sent: [], asked: [] };
  p.call = async (method: string, params: unknown) => {
    out.asked.push({ method, params });
    if (method === "chain.get_resource_limits") return { resource_limit_data: { disk_storage_cost: "10", network_bandwidth_cost: "5", compute_bandwidth_cost: "1" } };
    if (method === "chain.invoke_system_call") {
      if (record instanceof Error) throw record;
      return record ? { value: utils.encodeBase64url(record) } : {};
    }
    throw new Error(`unexpected call ${method}`);
  };
  p.readContract = async () => ({ result: utils.encodeBase64url(new Uint8Array([0x10, 0xa0, 0x0a])) }); // get_info: public_key_bytes 1312, no key yet
  p.sendTransaction = async (tx: unknown) => {
    out.sent.push(tx);
    return {};
  };
  return out;
}

describe("the chain's record of an account", () => {
  it("decodes the mainnet node's answers", () => {
    expect(decodeContractMeta(hexToBytes(MAINNET_PQ_ACCOUNT))).toEqual<ContractMeta>({ sha256: PQWALLET_WASM_SHA256, system: false, authorizesCall: true, authorizesTransaction: true, authorizesUpload: true });
    const koin = decodeContractMeta(hexToBytes(MAINNET_KOIN));
    expect(koin.system).toBe(true);
    expect(koin.sha256).toBe("eb38ea471cf855ff4d336e51bf47df8cfc8a0a9ae49193b0d7e103b890d464d6");
  });

  it("a flag left out is false, a hash that is not SHA-256 is no hash, and an answer of another shape is refused", () => {
    const m = decodeContractMeta(metaBytes(PQWALLET_WASM_SHA256, true, true, false));
    expect([m.authorizesCall, m.authorizesTransaction, m.authorizesUpload]).toEqual([true, true, false]);
    const other = new Uint8Array([0x0a, 6, 0x0a, 4, 0x11, 0x02, 0xaa, 0xbb]); // a 2-byte digest of another kind
    expect(decodeContractMeta(other).sha256).toBe("");
    expect(() => decodeContractMeta(new Uint8Array([0x08, 1]))).toThrow(/not a contract record/);
  });

  it("asks get_contract_metadata (112) with the 25 address bytes; no contract is null; no answer throws", async () => {
    const ok = fakeNode(hexToBytes(MAINNET_PQ_ACCOUNT));
    expect((await ok.chain.contractMeta(account))?.sha256).toBe(PQWALLET_WASM_SHA256);
    const q = ok.asked[0]!;
    expect(q.method).toBe("chain.invoke_system_call");
    const params = q.params as { id: number; args: string };
    expect(params.id).toBe(112);
    const args = utils.decodeBase64url(params.args);
    expect(Array.from(args.subarray(0, 2))).toEqual([0x0a, 25]);
    expect(utils.encodeBase58(args.subarray(2))).toBe(account);

    expect(await fakeNode(null).chain.contractMeta(account)).toBeNull();
    await expect(fakeNode(new Error("fetch failed")).chain.contractMeta(account)).rejects.toThrow(/fetch failed/);
    await expect(ok.chain.contractMeta("not-an-address")).rejects.toThrow();
  });
});

describe("judging an account", () => {
  it("is sound only on this contract with all three authorities", async () => {
    expect(accountSound(judgeAccount(decodeContractMeta(hexToBytes(MAINNET_PQ_ACCOUNT))))).toBe(true);
    expect(accountSound(await checkPqwalletAccount(fakeNode(hexToBytes(MAINNET_PQ_ACCOUNT)).chain, account))).toBe(true);
    for (const flags of [[false, true, true], [true, false, true], [true, true, false], [false, false, false]] as const) {
      const c = judgeAccount(decodeContractMeta(metaBytes(PQWALLET_WASM_SHA256, ...flags)));
      expect(c).toMatchObject({ knownContract: true, locked: false });
      expect(accountSound(c)).toBe(false);
    }
    const otherBuild = judgeAccount(decodeContractMeta(metaBytes("8d09f0ddb53b1317c977c78e46f9ec153752b2e7501cb22813e804fec3cc77d2", true, true, true)));
    expect(otherBuild).toMatchObject({ knownContract: false, locked: true });
    expect(accountSound(otherBuild)).toBe(false);
    expect(judgeAccount(null)).toEqual({ knownContract: false, locked: false, meta: null });
  });
});

describe("activation on an account that already has a contract", () => {
  it("sends nothing when the contract was never locked", async () => {
    const node = fakeNode(metaBytes(PQWALLET_WASM_SHA256, true, true, false));
    await expect(setupPqwalletAccount(node.chain, keys, () => {})).rejects.toThrow(/ordinary key still has a say; nothing was sent/);
    expect(node.sent).toEqual([]);
  });

  it("sends nothing when the contract is another build", async () => {
    const node = fakeNode(metaBytes("0239248c467afe3ef4263e50eb8ff5aa45681ce73db47ba8dcf205318d498827", true, true, true));
    await expect(setupPqwalletAccount(node.chain, keys, () => {})).rejects.toThrow(/not the one this wallet installs.*nothing was sent/);
    expect(node.sent).toEqual([]);
  });

  it("sends nothing when the node will not say", async () => {
    const node = fakeNode(new Error("fetch failed"));
    await expect(setupPqwalletAccount(node.chain, keys, () => {})).rejects.toThrow();
    expect(node.sent).toEqual([]);
  });
});
