/**
 * eval_token v3 跨模块契约校验（动态读取 noj-tests/fixtures/eval-token.schema.json
 * 与 noj-tests/fixtures/eval-token.contract.json）。
 *
 * 两侧（noj-core 签发侧 / noj-llm-gateway 校验侧）共用同一份 JSON Schema 与确定性夹具：
 * - `noj-tests/fixtures/eval-token.schema.json`
 * - `noj-tests/fixtures/eval-token.contract.json`
 *
 * 编译期通过 `Record<keyof CoreEvalTokenPayload, true>` 与 `RequiredKeys`
 * 锁定 `mintEvalToken` 入参字段集合与必填性；运行期校验 `mintEvalToken`
 * 签发 wire 格式、WebCrypto AES-256-GCM 逆向解密及负例边界。
 *
 * Gateway 侧对应断言见 `noj-llm-gateway/tests/eval_token_contract_test.ts`。
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import {
  LLM_TOKEN_PROTOCOL_VERSION,
  mintEvalToken,
} from "../services/llm-token.ts";

const SCHEMA_URL = new URL(
  "../../../../../../noj-tests/fixtures/eval-token.schema.json",
  import.meta.url,
);
const CONTRACT_URL = new URL(
  "../../../../../../noj-tests/fixtures/eval-token.contract.json",
  import.meta.url,
);

const STANDARD_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

type CoreEvalTokenPayload = Parameters<typeof mintEvalToken>[0];
type RequiredKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

// 编译期穷举锁定：增删改 llm-token.ts EvalTokenPayload 字段或必填性必须同步 Schema。
const CORE_PAYLOAD_KEY_MAP: Record<keyof CoreEvalTokenPayload, true> = {
  domain_id: true,
  jti: true,
  attempt_id: true,
  problem_version_id: true,
  protocol_version: true,
  submission_id: true,
  problem_id: true,
  user_id: true,
  provider_id: true,
  allowed_models: true,
  model_map: true,
  iat: true,
  exp: true,
  max_calls: true,
  max_tokens: true,
};

const CORE_REQUIRED_KEY_MAP: Record<RequiredKeys<CoreEvalTokenPayload>, true> =
  {
    domain_id: true,
    jti: true,
    attempt_id: true,
    problem_version_id: true,
    protocol_version: true,
    submission_id: true,
    problem_id: true,
    user_id: true,
    provider_id: true,
    allowed_models: true,
    iat: true,
    exp: true,
    max_calls: true,
    max_tokens: true,
  };

interface JsonSchemaNode {
  $schema?: string;
  $id?: string;
  $ref?: string;
  $defs?: Record<string, JsonSchemaNode>;
  "x-wire-envelope"?: Record<string, unknown>;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  minLength?: number;
  pattern?: string;
  minimum?: number;
  minItems?: number;
  items?: JsonSchemaNode;
  minProperties?: number;
  propertyNames?: JsonSchemaNode;
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
  additionalProperties?: boolean | JsonSchemaNode;
  not?: JsonSchemaNode;
}

interface ContractFixture {
  service_token: string;
  wire_constraints: Record<string, unknown>;
  valid_vectors: Array<{
    name: string;
    description: string;
    iv_hex: string;
    payload: CoreEvalTokenPayload;
    canonical_json: string;
    decoded_byte_length: number;
    token: string;
  }>;
  negative_vectors: Array<{
    name: string;
    description: string;
    expected_failure: string;
    iv_hex?: string;
    payload?: Record<string, unknown>;
    token: string;
  }>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length &&
      keysA.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    default:
      return false;
  }
}

function validateNode(
  value: unknown,
  schema: JsonSchemaNode,
  path: string,
): string[] {
  const errors: string[] = [];
  if (schema.not !== undefined) {
    if (validateNode(value, schema.not, path).length === 0) {
      errors.push(`${path}: 不应满足 not 子 schema`);
    }
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${path}: 期望常量 ${JSON.stringify(schema.const)}`);
  }
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesType(value, t))) {
      errors.push(`${path}: 类型期望 ${JSON.stringify(schema.type)}`);
    }
  }
  if (typeof value === "string") {
    if (
      schema.minLength !== undefined && [...value].length < schema.minLength
    ) {
      errors.push(`${path}: 字符串长度小于 minLength=${schema.minLength}`);
    }
    if (
      schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)
    ) {
      errors.push(`${path}: 字符串不匹配 pattern ${schema.pattern}`);
    }
  }
  if (typeof value === "number" && schema.minimum !== undefined) {
    if (value < schema.minimum) {
      errors.push(`${path}: 数值 ${value} < minimum ${schema.minimum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: 数组长度小于 minItems=${schema.minItems}`);
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateNode(value[i], schema.items, `${path}[${i}]`));
      }
    }
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (
      schema.minProperties !== undefined && keys.length < schema.minProperties
    ) {
      errors.push(
        `${path}: 对象键数量小于 minProperties=${schema.minProperties}`,
      );
    }
    if (schema.required !== undefined) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req) || value[req] === undefined) {
          errors.push(`${path}: 缺少必填字段 ${req}`);
        }
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (schema.propertyNames !== undefined) {
        errors.push(
          ...validateNode(k, schema.propertyNames, `${path}.<key:${k}>`),
        );
      }
      const childPath = `${path}.${k}`;
      if (Object.hasOwn(props, k)) {
        errors.push(...validateNode(v, props[k], childPath));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: 存在未知字段 ${k}`);
      } else if (isPlainObject(schema.additionalProperties)) {
        errors.push(
          ...validateNode(v, schema.additionalProperties, childPath),
        );
      }
    }
  }
  return errors;
}

function validateAgainstSchema(
  value: unknown,
  schema: JsonSchemaNode,
): string[] {
  return validateNode(value, schema, "$");
}

function assertMatchesSchema(
  value: unknown,
  schema: JsonSchemaNode,
  label: string,
): void {
  const errors = validateAgainstSchema(value, schema);
  if (errors.length > 0) {
    throw new Error(
      `${label} 未通过 JSON Schema 校验:\n- ${errors.join("\n- ")}`,
    );
  }
}

async function loadJson<T>(url: URL): Promise<T> {
  return JSON.parse(await Deno.readTextFile(url)) as T;
}

async function deriveAesGcmKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return await crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function decryptWithWebCrypto(
  token: string,
  secret: string,
): Promise<unknown> {
  const raw = decodeBase64(token);
  if (raw.byteLength < 12) {
    throw new Error("wire token 长度不足 12 字节 IV");
  }
  const key = await deriveAesGcmKey(secret);
  const iv = raw.slice(0, 12);
  const ciphertext = raw.slice(12);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ciphertext,
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

async function encryptDeterministic(
  canonicalJson: string,
  secret: string,
  ivHex: string,
): Promise<string> {
  const key = await deriveAesGcmKey(secret);
  const iv = hexToBytes(ivHex);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(canonicalJson),
  );
  const data = new Uint8Array(iv.byteLength + ciphertext.byteLength);
  data.set(iv);
  data.set(new Uint8Array(ciphertext), iv.byteLength);
  return encodeBase64(data);
}

async function withServiceToken<T>(
  secret: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = Deno.env.get("NOJ_LLM_SERVICE_TOKEN");
  if (secret === undefined) Deno.env.delete("NOJ_LLM_SERVICE_TOKEN");
  else Deno.env.set("NOJ_LLM_SERVICE_TOKEN", secret);
  try {
    return await fn();
  } finally {
    if (previous === undefined) Deno.env.delete("NOJ_LLM_SERVICE_TOKEN");
    else Deno.env.set("NOJ_LLM_SERVICE_TOKEN", previous);
  }
}

Deno.test("eval_token Schema: Core 字段、必填项、协议版本与 wire 元数据双向同步", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const contract = await loadJson<ContractFixture>(CONTRACT_URL);

  assertEquals(
    Object.keys(CORE_PAYLOAD_KEY_MAP).sort(),
    Object.keys(schema.properties ?? {}).sort(),
    "Core EvalTokenPayload 字段集合必须与 eval-token.schema.json properties 一致",
  );
  assertEquals(
    LLM_TOKEN_PROTOCOL_VERSION,
    schema.properties?.protocol_version?.const,
    "LLM_TOKEN_PROTOCOL_VERSION 必须与 schema protocol_version.const 一致",
  );
  for (const wireRequired of schema.required ?? []) {
    assert(
      Object.hasOwn(CORE_REQUIRED_KEY_MAP, wireRequired),
      `Schema 必填字段 ${wireRequired} 必须在 Core EvalTokenPayload 中为必填`,
    );
  }
  assertEquals(
    Object.keys(CORE_REQUIRED_KEY_MAP).sort(),
    [...(schema.required ?? []), "problem_version_id"].sort(),
    "Core 必填字段仅在 problem_version_id（显式 string|null）上严于共享 wire required",
  );

  const wireEnvelopeDef = schema.$defs?.WireEnvelope;
  assert(wireEnvelopeDef, "schema 缺少 $defs.WireEnvelope");
  assert(schema["x-wire-envelope"], "schema 缺少 x-wire-envelope 元数据");
  assertMatchesSchema(
    schema["x-wire-envelope"],
    wireEnvelopeDef,
    "x-wire-envelope",
  );
  assertEquals(schema["x-wire-envelope"], contract.wire_constraints);
  assert(
    contract.service_token.length >=
      Number(contract.wire_constraints.gateway_min_secret_chars),
  );
});

Deno.test("eval_token 契约: mintEvalToken 签发全部样例并通过标准 WebCrypto 逆向解密与确定性向量校验", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const contract = await loadJson<ContractFixture>(CONTRACT_URL);
  assert(contract.valid_vectors.length >= 4);

  // 确认测试向量真实覆盖非 URL 安全 base64 字符（+、/、=），锁定实际生产编码
  assert(
    contract.valid_vectors.some((v) =>
      v.token.includes("+") && v.token.includes("/")
    ),
  );
  assert(contract.valid_vectors.some((v) => v.token.endsWith("=")));

  await withServiceToken(contract.service_token, async () => {
    for (const vector of contract.valid_vectors) {
      assertMatchesSchema(vector.payload, schema, `fixture:${vector.name}`);
      assertEquals(JSON.stringify(vector.payload), vector.canonical_json);
      if (vector.payload.provider_id.startsWith("byok:")) {
        assertEquals(
          vector.payload.provider_id,
          `byok:${vector.payload.user_id}`,
        );
      }

      // 1) Core 真实 mintEvalToken 两次签发：校验标准 base64、随机 12B IV、16B tag 最小长度及解密还原
      const tokenA = await mintEvalToken(vector.payload);
      const tokenB = await mintEvalToken(vector.payload);
      assert(
        STANDARD_BASE64_RE.test(tokenA) && STANDARD_BASE64_RE.test(tokenB),
        `${vector.name}: mintEvalToken 输出必须为标准 base64`,
      );
      assert(tokenA !== tokenB, `${vector.name}: 每次签发必须生成独立随机 IV`);

      const bytesA = decodeBase64(tokenA);
      const bytesB = decodeBase64(tokenB);
      const expectedByteLen = 12 +
        new TextEncoder().encode(vector.canonical_json).byteLength + 16;
      assert(
        bytesA.byteLength >=
          Number(contract.wire_constraints.min_decoded_bytes),
      );
      assertEquals(bytesA.byteLength, expectedByteLen);
      assertEquals(bytesA.byteLength, vector.decoded_byte_length);
      assertEquals(bytesB.byteLength, expectedByteLen);
      assert(
        !bytesA.slice(0, 12).every((b, idx) => b === bytesB[idx]),
        `${vector.name}: 随机 IV 不得复用`,
      );

      const decryptedA = await decryptWithWebCrypto(
        tokenA,
        contract.service_token,
      );
      const decryptedB = await decryptWithWebCrypto(
        tokenB,
        contract.service_token,
      );
      assertEquals(decryptedA, vector.payload);
      assertEquals(decryptedB, vector.payload);
      assertMatchesSchema(decryptedA, schema, `minted:${vector.name}`);

      // 2) 跨模块确定性向量：同 IV + 同 secret 加密字节逐字节一致且可直接逆向解密
      assert(STANDARD_BASE64_RE.test(vector.token));
      const fixtureBytes = decodeBase64(vector.token);
      assertEquals(fixtureBytes.byteLength, vector.decoded_byte_length);
      assertEquals(
        await encryptDeterministic(
          vector.canonical_json,
          contract.service_token,
          vector.iv_hex,
        ),
        vector.token,
      );
      const decryptedFixture = await decryptWithWebCrypto(
        vector.token,
        contract.service_token,
      );
      assertEquals(decryptedFixture, vector.payload);
      assertMatchesSchema(decryptedFixture, schema, `wire:${vector.name}`);
    }
  });
});

Deno.test("eval_token 契约: Core 密钥门槛、损坏密文与 Schema 负例校验", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const contract = await loadJson<ContractFixture>(CONTRACT_URL);
  const samplePayload = contract.valid_vectors[0]!.payload;

  // 1) NOJ_LLM_SERVICE_TOKEN 缺失或短于 16 字符必须拒绝签发
  await withServiceToken(undefined, async () => {
    await assertRejects(
      () => mintEvalToken(samplePayload),
      Error,
      "NOJ_LLM_SERVICE_TOKEN 未配置或长度不足",
    );
  });
  await withServiceToken("short-secret-15", async () => {
    await assertRejects(
      () => mintEvalToken(samplePayload),
      Error,
      "NOJ_LLM_SERVICE_TOKEN 未配置或长度不足",
    );
  });
  await withServiceToken("exact-16-char-ok", async () => {
    const token = await mintEvalToken(samplePayload);
    assertEquals(
      await decryptWithWebCrypto(token, "exact-16-char-ok"),
      samplePayload,
    );
  });

  // 2) 跨模块负例向量
  for (const neg of contract.negative_vectors) {
    if (neg.expected_failure === "protocol_mismatch") {
      assert(neg.payload, `${neg.name} 应携带 payload`);
      assert(
        validateAgainstSchema(neg.payload, schema).length > 0,
        `负例 ${neg.name} 必须被 eval-token.schema.json 拒绝`,
      );
    } else if (neg.expected_failure === "auth_failed") {
      await assertRejects(() =>
        decryptWithWebCrypto(neg.token, contract.service_token)
      );
    } else if (neg.expected_failure === "malformed_format") {
      assert(
        decodeBase64(neg.token).byteLength <
          Number(contract.wire_constraints.iv_bytes),
      );
      await assertRejects(() =>
        decryptWithWebCrypto(neg.token, contract.service_token)
      );
    } else if (neg.expected_failure === "invalid_encoding") {
      let threw = false;
      try {
        decodeBase64(neg.token);
      } catch {
        threw = true;
      }
      assert(threw, "URL-safe base64 字符必须被标准 decodeBase64 拒绝");
    } else if (neg.expected_failure === "expired") {
      const decrypted = await decryptWithWebCrypto(
        neg.token,
        contract.service_token,
      );
      assert(isPlainObject(decrypted));
      assert(Number(decrypted.exp) < Math.floor(Date.now() / 1000));
    }
  }

  // 3) Schema 负例：缺必填项、未知字段、非法约束；以及省略可选 problem_version_id 兼容
  for (const requiredKey of schema.required ?? []) {
    const missing = { ...samplePayload } as Record<string, unknown>;
    delete missing[requiredKey];
    assert(
      validateAgainstSchema(missing, schema).length > 0,
      `缺失必填字段 ${requiredKey} 必须被 Schema 拒绝`,
    );
  }
  const { problem_version_id: _pv, ...withoutProblemVersion } = samplePayload;
  assertMatchesSchema(
    withoutProblemVersion,
    schema,
    "gateway optional problem_version_id omitted",
  );

  const invalidCases: Record<string, unknown>[] = [
    { ...samplePayload, extra_field: true },
    { ...samplePayload, protocol_version: 2 },
    { ...samplePayload, domain_id: "" },
    { ...samplePayload, attempt_id: "" },
    { ...samplePayload, problem_version_id: "" },
    { ...samplePayload, provider_id: "byok:" },
    { ...samplePayload, allowed_models: [] },
    { ...samplePayload, allowed_models: [""] },
    { ...samplePayload, model_map: {} },
    { ...samplePayload, model_map: { BadAlias: "qwen-plus" } },
    { ...samplePayload, model_map: { fast: "" } },
    { ...samplePayload, iat: -1 },
    { ...samplePayload, exp: -1 },
    { ...samplePayload, max_calls: 0 },
    { ...samplePayload, max_tokens: 0 },
    { ...samplePayload, max_calls: 1.5 },
  ];
  for (const invalid of invalidCases) {
    assert(
      validateAgainstSchema(invalid, schema).length > 0,
      `非法载荷 ${JSON.stringify(invalid)} 必须被 Schema 拒绝`,
    );
  }
});
