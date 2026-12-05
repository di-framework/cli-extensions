import { gcm } from '@noble/ciphers/aes.js';
import { p256 } from '@noble/curves/nist.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { base64urlnopad } from '@scure/base';
import { PKCS1_SHA256 } from 'micro-rsa-dsa-dh/rsa.js';
import { toArrayBuffer, toBytes } from './bytes';
import { digestSync, hashFunction, normalizeHashName } from './crypto-hash';
import { fillRandom, getRandomBytes } from './wasi-random';

type AlgorithmIdentifier = string | { name: string; [parameter: string]: unknown };
type BufferSource = ArrayBufferView | ArrayBuffer;
type JsonWebKey = Record<string, unknown>;

export type GuestCryptoKey = {
  type: 'secret' | 'private' | 'public';
  extractable: boolean;
  algorithm: { name: string; [parameter: string]: unknown };
  usages: string[];
  kind: 'hmac' | 'hkdf' | 'aes-gcm' | 'ecdh-private' | 'ecdh-public' | 'rsa-public';
  bytes: Uint8Array;
};

type NobleHash = {
  (data: Uint8Array): Uint8Array;
  create(): { update(data: Uint8Array): unknown; digest(): Uint8Array };
  outputLen: number;
};

const HASH_OUTPUT: Record<string, { noble: NobleHash; bits: number }> = {
  sha256: { noble: sha256 as NobleHash, bits: 256 },
  sha384: { noble: sha384 as NobleHash, bits: 384 },
  sha512: { noble: sha512 as NobleHash, bits: 512 },
};

function operationError(message: string): Error {
  const error = new Error(message) as Error & { name: string };
  error.name = 'OperationError';
  return error;
}

function notSupported(message: string): Error {
  const error = new Error(message) as Error & { name: string };
  error.name = 'NotSupportedError';
  return error;
}

function dataError(message: string): Error {
  const error = new Error(message) as Error & { name: string };
  error.name = 'DataError';
  return error;
}

export function algorithmName(algorithm: AlgorithmIdentifier): string {
  if (typeof algorithm === 'string') return algorithm.toUpperCase();
  if (algorithm !== null && typeof algorithm === 'object' && typeof algorithm.name === 'string') {
    return algorithm.name.toUpperCase();
  }
  throw notSupported('Unrecognized algorithm');
}

function hashFromAlgorithm(algorithm: unknown): string {
  if (typeof algorithm === 'string') return normalizeHashName(algorithm);
  if (algorithm !== null && typeof algorithm === 'object') {
    const record = algorithm as { name?: unknown; hash?: unknown };
    if (record.hash !== undefined) return hashFromAlgorithm(record.hash);
    if (typeof record.name === 'string') return normalizeHashName(record.name);
  }
  throw notSupported('Unrecognized hash algorithm');
}

function asKey(key: unknown): GuestCryptoKey {
  if (key !== null && typeof key === 'object' && 'kind' in key && 'bytes' in key) {
    return key as GuestCryptoKey;
  }
  throw dataError('Invalid CryptoKey');
}

function algorithmParams(algorithm: AlgorithmIdentifier): Record<string, unknown> {
  return typeof algorithm === 'string' ? { name: algorithm } : { ...algorithm };
}

/** Web Crypto's per-call `getRandomValues` quota, in bytes. */
export const GET_RANDOM_VALUES_MAX = 65_536;

const INTEGER_ARRAYS = [
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'BigInt64Array',
  'BigUint64Array',
] as const;

function isIntegerTypedArray(value: unknown): value is ArrayBufferView {
  if (!ArrayBuffer.isView(value)) return false;
  return INTEGER_ARRAYS.some((name) => {
    const ctor = (globalThis as Record<string, unknown>)[name];
    return typeof ctor === 'function' && value instanceof (ctor as new () => unknown);
  });
}

/** A Web Crypto `DOMException`, or an Error with the same name and legacy code without one. */
function domException(message: string, name: string, code: number): Error {
  const DOMExceptionCtor = (globalThis as { DOMException?: new (m: string, n: string) => Error })
    .DOMException;
  if (typeof DOMExceptionCtor === 'function') return new DOMExceptionCtor(message, name);
  return Object.assign(new Error(message), { name, code });
}

/**
 * Like Node v22's `crypto.getRandomValues`: integer-type typed arrays only
 * (`TypeMismatchError`), at most 65,536 bytes (`QuotaExceededError`).
 */
export function getRandomValues<T extends ArrayBufferView>(array: T): T {
  if (!isIntegerTypedArray(array)) {
    throw domException(
      'The data argument must be an integer-type TypedArray',
      'TypeMismatchError',
      17,
    );
  }
  if (array.byteLength > GET_RANDOM_VALUES_MAX) {
    throw domException('The requested length exceeds 65,536 bytes', 'QuotaExceededError', 22);
  }
  fillRandom(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
  return array;
}

export function randomUUID(): string {
  const bytes = getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function digest(algorithm: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> {
  const name = algorithmName(algorithm);
  if (name !== 'SHA-256' && name !== 'SHA-384' && name !== 'SHA-512' && name !== 'SHA-1') {
    throw notSupported(`subtle.digest does not support ${name}`);
  }
  return toArrayBuffer(digestSync(name, toBytes(data)));
}

const rsaKeys = new WeakMap<GuestCryptoKey, { n: bigint; e: bigint }>();

function jwkInteger(value: unknown, maxBytes: number): Uint8Array {
  if (typeof value === 'string' && value.length <= Math.ceil((maxBytes * 4) / 3)) {
    try {
      const bytes = base64urlnopad.decode(value);
      if (bytes.length && bytes[0] !== 0) return bytes;
    } catch {
      // Normalize decoding errors to the WebCrypto import error.
    }
  }
  throw dataError('Invalid RSA public key integer');
}

function importRsaPublicKey(
  jwk: JsonWebKey,
  algorithm: AlgorithmIdentifier,
  extractable: boolean,
  usages: string[],
): GuestCryptoKey {
  if (hashFromAlgorithm(algorithmParams(algorithm).hash) !== 'sha256') {
    throw notSupported('RSA verification requires SHA-256');
  }
  if (usages.some((usage) => usage !== 'verify')) throw invalidAccess('RSA verification');
  if (
    jwk.kty !== 'RSA' ||
    jwk.d !== undefined ||
    (jwk.alg !== undefined && jwk.alg !== 'RS256') ||
    (jwk.use !== undefined && jwk.use !== 'sig') ||
    (jwk.ext === false && extractable) ||
    (jwk.key_ops !== undefined &&
      (!Array.isArray(jwk.key_ops) ||
        !usages.every((usage) => (jwk.key_ops as unknown[]).includes(usage))))
  ) {
    throw dataError('Incompatible RSA public JWK');
  }
  const modulus = jwkInteger(jwk.n, 2048);
  const exponent = jwkInteger(jwk.e, 32);
  const n = BigInt('0x' + bytesToHex(modulus));
  const e = BigInt('0x' + bytesToHex(exponent));
  const modulusLength = n.toString(2).length;
  if (modulusLength < 2048 || !(n & 1n) || e < 3n || !(e & 1n)) {
    throw dataError('Invalid RSA modulus or public exponent');
  }
  const key: GuestCryptoKey = {
    type: 'public',
    extractable,
    usages,
    kind: 'rsa-public',
    bytes: modulus,
    algorithm: {
      name: 'RSASSA-PKCS1-v1_5',
      hash: { name: 'SHA-256' },
      modulusLength,
      publicExponent: exponent,
    },
  };
  rsaKeys.set(key, { n, e });
  return key;
}

async function importKey(
  format: string,
  keyData: BufferSource | JsonWebKey,
  algorithm: AlgorithmIdentifier,
  extractable: boolean,
  keyUsages: readonly string[],
): Promise<GuestCryptoKey> {
  const name = algorithmName(algorithm);
  const usages = [...keyUsages];
  if (format === 'jwk' && name === 'RSASSA-PKCS1-V1_5') {
    return importRsaPublicKey(keyData as JsonWebKey, algorithm, extractable, usages);
  }
  if (format !== 'raw') throw notSupported(`importKey format ${format} is not supported`);
  const bytes = toBytes(keyData);
  if (name === 'HMAC') {
    const hashAlg = algorithmParams(algorithm).hash;
    if (hashAlg === undefined) throw notSupported('HMAC requires a hash');
    hashFunction(hashFromAlgorithm(hashAlg));
    return {
      type: 'secret',
      extractable,
      algorithm: { name: 'HMAC', hash: { name: algorithmName(hashAlg as AlgorithmIdentifier) } },
      usages,
      kind: 'hmac',
      bytes,
    };
  }
  if (name === 'HKDF') {
    return {
      type: 'secret',
      extractable,
      algorithm: { name: 'HKDF' },
      usages,
      kind: 'hkdf',
      bytes,
    };
  }
  if (name === 'AES-GCM') {
    if (bytes.length !== 16 && bytes.length !== 24 && bytes.length !== 32) {
      throw dataError(`AES-GCM key must be 16, 24, or 32 bytes, got ${bytes.length}`);
    }
    return {
      type: 'secret',
      extractable,
      algorithm: { name: 'AES-GCM', length: bytes.length * 8 },
      usages,
      kind: 'aes-gcm',
      bytes,
    };
  }
  if (name === 'ECDH') {
    const namedCurve = String(
      (algorithmParams(algorithm).namedCurve as string | undefined) ?? 'P-256',
    ).toUpperCase();
    if (namedCurve !== 'P-256') throw notSupported(`ECDH curve ${namedCurve} is not supported`);
    if (bytes.length !== 65 || bytes[0] !== 0x04) {
      throw dataError('ECDH P-256 public key must be uncompressed (65 bytes)');
    }
    return {
      type: 'public',
      extractable,
      algorithm: { name: 'ECDH', namedCurve: 'P-256' },
      usages,
      kind: 'ecdh-public',
      bytes,
    };
  }
  throw notSupported(`importKey algorithm ${name} is not supported`);
}

async function exportKey(format: string, key: GuestCryptoKey): Promise<ArrayBuffer> {
  if (format !== 'raw') throw notSupported(`exportKey format ${format} is not supported`);
  const cryptoKey = asKey(key);
  if (cryptoKey.kind === 'rsa-public') throw notSupported('RSA raw export is not supported');
  if (cryptoKey.kind === 'ecdh-public') return toArrayBuffer(cryptoKey.bytes);
  if (!cryptoKey.extractable) throw operationError('key is not extractable');
  return toArrayBuffer(cryptoKey.bytes);
}

async function generateKey(
  algorithm: AlgorithmIdentifier,
  extractable: boolean,
  keyUsages: readonly string[],
): Promise<GuestCryptoKey | { publicKey: GuestCryptoKey; privateKey: GuestCryptoKey }> {
  const name = algorithmName(algorithm);
  if (name !== 'ECDH') throw notSupported(`generateKey algorithm ${name} is not supported`);
  const namedCurve = String(
    (algorithmParams(algorithm).namedCurve as string | undefined) ?? 'P-256',
  ).toUpperCase();
  if (namedCurve !== 'P-256') throw notSupported(`ECDH curve ${namedCurve} is not supported`);
  const seedLength = Number(p256.lengths.seed ?? 48);
  const secretKey = p256.utils.randomSecretKey(getRandomBytes(seedLength));
  const publicBytes = p256.getPublicKey(secretKey, false);
  const usages = [...keyUsages];
  return {
    publicKey: {
      type: 'public',
      extractable: true,
      algorithm: { name: 'ECDH', namedCurve: 'P-256' },
      usages: [],
      kind: 'ecdh-public',
      bytes: publicBytes,
    },
    privateKey: {
      type: 'private',
      extractable,
      algorithm: { name: 'ECDH', namedCurve: 'P-256' },
      usages,
      kind: 'ecdh-private',
      bytes: secretKey,
    },
  };
}

async function deriveBits(
  algorithm: AlgorithmIdentifier,
  baseKey: GuestCryptoKey,
  length: number,
): Promise<ArrayBuffer> {
  const name = algorithmName(algorithm);
  const key = asKey(baseKey);
  const byteLength = Math.ceil(length / 8);
  if (name === 'HKDF') {
    if (key.kind !== 'hkdf') throw invalidAccess('HKDF');
    const params = algorithmParams(algorithm);
    const hash = HASH_OUTPUT[hashFromAlgorithm(params.hash)];
    if (hash === undefined) throw notSupported('HKDF hash is not supported');
    const salt = toBytes(params.salt);
    const info = toBytes(params.info);
    return toArrayBuffer(hkdf(hash.noble as never, key.bytes, salt, info, byteLength));
  }
  if (name === 'ECDH') {
    if (key.kind !== 'ecdh-private') throw invalidAccess('ECDH');
    const peer = asKey(paramsPublic(algorithm));
    if (peer.kind !== 'ecdh-public') throw dataError('ECDH public key required');
    const shared = p256.getSharedSecret(key.bytes, peer.bytes, true);
    const secret = shared.length === 32 ? shared : shared.subarray(shared.length - 32);
    if (secret.length < byteLength) throw operationError('deriveBits length too large');
    return toArrayBuffer(secret.subarray(0, byteLength));
  }
  throw notSupported(`deriveBits algorithm ${name} is not supported`);
}

function paramsPublic(algorithm: AlgorithmIdentifier): unknown {
  const params = algorithmParams(algorithm);
  return params.public;
}

function invalidAccess(name: string): Error {
  const error = new Error(`Key is not valid for ${name}`) as Error & { name: string };
  error.name = 'InvalidAccessError';
  return error;
}

async function sign(
  algorithm: AlgorithmIdentifier,
  key: GuestCryptoKey,
  data: BufferSource,
): Promise<ArrayBuffer> {
  const name = algorithmName(algorithm);
  const cryptoKey = asKey(key);
  if (name !== 'HMAC' && name !== 'HMAC-SHA-256') {
    throw notSupported(`subtle.sign does not support ${name}`);
  }
  if (cryptoKey.kind !== 'hmac') throw invalidAccess('HMAC');
  const hash = HASH_OUTPUT[hashFromAlgorithm(cryptoKey.algorithm.hash)] ?? HASH_OUTPUT.sha256;
  if (hash === undefined) throw notSupported('HMAC hash is not supported');
  return toArrayBuffer(hmac(hash.noble as never, cryptoKey.bytes, toBytes(data)));
}

async function verify(
  algorithm: AlgorithmIdentifier,
  key: GuestCryptoKey,
  signature: BufferSource,
  data: BufferSource,
): Promise<boolean> {
  if (algorithmName(algorithm) === 'RSASSA-PKCS1-V1_5') {
    const rsa = rsaKeys.get(key);
    if (!rsa || !key.usages.includes('verify')) throw invalidAccess('RSA verification');
    return PKCS1_SHA256.verify(rsa, toBytes(data), toBytes(signature));
  }
  const expected = new Uint8Array(await sign(algorithm, key, data));
  const actual = toBytes(signature);
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= (expected[i] ?? 0) ^ (actual[i] ?? 0);
  return diff === 0;
}

function gcmParams(algorithm: AlgorithmIdentifier): { iv: Uint8Array; aad?: Uint8Array } {
  const params = algorithmParams(algorithm);
  const iv = toBytes(params.iv);
  if (iv.length !== 12) throw notSupported('AES-GCM IV must be 12 bytes');
  const aad = params.additionalData === undefined ? undefined : toBytes(params.additionalData);
  return { iv, aad };
}

async function encrypt(
  algorithm: AlgorithmIdentifier,
  key: GuestCryptoKey,
  data: BufferSource,
): Promise<ArrayBuffer> {
  if (algorithmName(algorithm) !== 'AES-GCM') {
    throw notSupported(`subtle.encrypt does not support ${algorithmName(algorithm)}`);
  }
  const cryptoKey = asKey(key);
  if (cryptoKey.kind !== 'aes-gcm') throw invalidAccess('AES-GCM');
  const { iv, aad } = gcmParams(algorithm);
  return toArrayBuffer(gcm(cryptoKey.bytes, iv, aad).encrypt(toBytes(data)));
}

async function decrypt(
  algorithm: AlgorithmIdentifier,
  key: GuestCryptoKey,
  data: BufferSource,
): Promise<ArrayBuffer> {
  if (algorithmName(algorithm) !== 'AES-GCM') {
    throw notSupported(`subtle.decrypt does not support ${algorithmName(algorithm)}`);
  }
  const cryptoKey = asKey(key);
  if (cryptoKey.kind !== 'aes-gcm') throw invalidAccess('AES-GCM');
  const { iv, aad } = gcmParams(algorithm);
  try {
    return toArrayBuffer(gcm(cryptoKey.bytes, iv, aad).decrypt(toBytes(data)));
  } catch {
    throw operationError('Decryption failed');
  }
}

export const subtle = {
  digest,
  importKey,
  exportKey,
  generateKey,
  deriveBits,
  sign,
  verify,
  encrypt,
  decrypt,
};

export const webcrypto = {
  getRandomValues,
  randomUUID,
  subtle,
};
