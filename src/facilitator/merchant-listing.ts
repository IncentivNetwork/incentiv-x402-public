import { decodeFunctionResult, encodeFunctionData, hashTypedData, numberToHex, parseAbi, verifyTypedData, type Address, type Hex, type PublicClient } from "viem";
import { CHAIN_ID } from "../constants.js";
import { withDeadline } from "../userop.js";

export const MERCHANT_LISTING_EXTENSION = "incentiv-listing";
export const LISTING_PROOF_TTL_SECONDS = 300;
/** How far ahead of the facilitator's clock a merchant's clock may run before its proofs are refused. */
export const LISTING_CLOCK_SKEW_SECONDS = 10;
/** How long the signing extension waits for the merchant's signer before it sends the 402 without a listing proof. */
export const LISTING_SIGN_MS = 2_000;
/** Maximum signer operations in flight per merchant extension, including operations that ignore cancellation. */
export const LISTING_MAX_PENDING_SIGNATURES = 16;
/**
 * The encoded PAYMENT-REQUIRED budget when adding signatures. Declare the listing extension last so the
 * budget includes other extensions' response data. Node allows 16 KiB by default for all response headers.
 */
export const LISTING_HEADER_BYTES = 8_192;

/** The signature runs through the same wire-format check when issued and when verified. */
export function isListingSignature(value: unknown): value is Hex {
  return typeof value === "string" && value.length <= 2 + 2 * 2_048 && /^0x(?:[0-9a-fA-F]{2})*$/.test(value);
}

const erc1271 = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

export function listingTypedData(
  resource: string, method: string, payTo: Address, detailsHash: Hex, expiresAt: number,
) {
  return {
    domain: { name: "Incentiv Bazaar Listing", version: "1", chainId: CHAIN_ID },
    types: {
      Listing: [
        { name: "resource", type: "string" },
        { name: "method", type: "string" },
        { name: "payTo", type: "address" },
        { name: "detailsHash", type: "bytes32" },
        { name: "expiresAt", type: "uint64" },
      ],
    },
    primaryType: "Listing",
    message: { resource, method, payTo, detailsHash, expiresAt: BigInt(expiresAt) },
  } as const;
}

/** The longest a listing signature check may take; a settle gives it less when its own window is nearly over. */
export const LISTING_CHECK_MS = 5_000;
/**
 * Gas for the ERC-1271 call. Whoever settles picks the payTo, so its code must not get the node's whole call gas
 * cap; an account's signature check, a passkey one included, needs far less.
 */
export const ERC1271_GAS = 2_000_000n;

export async function verifyMerchantListing(
  client: Pick<PublicClient, "request">,
  data: ReturnType<typeof listingTypedData>,
  digest: Hex,
  signature: Hex,
  timeLeft: () => number,
): Promise<boolean> {
  const timeoutMs = timeLeft();
  if (timeoutMs <= 0) return false;
  const address = data.message.payTo;
  // Use direct RPC reads so a contract revert cannot trigger viem's CCIP Read or other follow-up calls.
  const controller = new AbortController();
  const requestOptions = { retryCount: 0, signal: controller.signal };
  const verify = async () => {
    const code = await client.request({ method: "eth_getCode", params: [address, "latest"] }, requestOptions);
    if (controller.signal.aborted || timeLeft() <= 0) return false;
    if (code === "0x") return verifyTypedData({ ...data, address, signature });
    const result = await client.request({
      method: "eth_call",
      params: [{
        to: address,
        gas: numberToHex(ERC1271_GAS),
        data: encodeFunctionData({ abi: erc1271, functionName: "isValidSignature", args: [digest, signature] }),
      }, "latest"],
    }, requestOptions);
    return result !== "0x" &&
      decodeFunctionResult({ abi: erc1271, functionName: "isValidSignature", data: result }) === "0x1626ba7e";
  };
  try {
    return await withDeadline(verify(), timeoutMs) && timeLeft() > 0;
  } catch {
    return false;
  } finally {
    controller.abort();
  }
}

export function listingDigest(data: ReturnType<typeof listingTypedData>) {
  return hashTypedData(data);
}
