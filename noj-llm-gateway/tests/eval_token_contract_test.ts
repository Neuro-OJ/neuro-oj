/**
 * eval_token v3 跨模块契约校验（动态读取 noj-tests/fixtures/eval-token.schema.json
 * 与 noj-tests/fixtures/eval-token.contract.json）。
 *
 * 两侧（noj-core 签发侧 / noj-llm-gateway 校验侧）共用同一份 JSON Schema 与确定性夹具：
 * - `noj-tests/fixtures/eval-token.schema.json`
 * - `noj-tests/fixtures/eval-token.contract.json`
 *
 * 编译期通过 `Record<keyof EvalTokenPayload, true>` 与 `RequiredKeys`
 * 锁定 Gateway `crypto.ts` 接口字段集合与必填性；运行期验证 `verifyEvalToken` /
 * `mintEvalToken` 对跨模块向量的 100% 互操作及负例拒绝语义。
 *
 * Core 侧对应断言见 `noj-core/src/modules/platform/gateway/tests/eval-token-contract.test.ts`。
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import {
  type EvalTokenPayload,
  mintEvalToken,
  verifyEvalToken,
} from "../src/crypto.ts";

const SCHEMA_URL = new URL(
  "../../noj-tests/fixtures/eval-token.schema.json",
  import.meta.url,
);
const CONTRACT_URL = new URL(
  "../../noj-tests/fixtures/eval-token.contract.json",
  import.meta.url,
);

const STANDARD_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

type RequiredKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

// 编译期穷举锁定：增删改 crypto.ts EvalTokenPayload 字段或必填性必须同步 Schema。
const GATEWAY_PAYLOAD_KEY_MAP: Record<keyof EvalTokenPayload, true> = {
  domain_id: true,
  jti: true,
  submission_id: true,
  attempt_id: true,
  problem_version_id: true,
  protocol_version: true,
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

const GATEWAY_REQUIRED_KEY_MAP: Record<RequiredKeys<EvalTokenPayload>, true> = {
  domain_id: true,
  jti: true,
  submission_id: true,
  attempt_id: true,
  protocol_version: true,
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
    payload: EvalTokenPayload;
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

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function encryptDeterministic(
  canonicalJson: string,
  secret: string,
  ivHex: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  const key = await crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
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

Deno.test("eval_token Schema: Gateway 字段、必填项、协议版本与 wire 元数据双向同步", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const contract = await loadJson<ContractFixture>(CONTRACT_URL);

  assertEquals(
    Object.keys(GATEWAY_PAYLOAD_KEY_MAP).sort(),
    Object.keys(schema.properties ?? {}).sort(),
    "Gateway EvalTokenPayload 字段集合必须与 eval-token.schema.json properties 一致",
  );
  assertEquals(
    Object.keys(GATEWAY_REQUIRED_KEY_MAP).sort(),
    [...(schema.required ?? [])].sort(),
    "Gateway EvalTokenPayload 必填字段必须与 eval-token.schema.json required 一致",
  );
  assertEquals(schema.properties?.protocol_version?.const, 3);

  const wireEnvelopeDef = schema.$defs?.WireEnvelope;
  assert(wireEnvelopeDef, "schema 缺少 $defs.WireEnvelope");
  assert(schema["x-wire-envelope"], "schema 缺少 x-wire-envelope 元数据");
  assertMatchesSchema(
    schema["x-wire-envelope"],
    wireEnvelopeDef,
    "x-wire-envelope",
  );
  assertEquals(schema["x-wire-envelope"], contract.wire_constraints);
});

Deno.test("eval_token 契约: verifyEvalToken 解密跨模块全部样例并与确定性向量 100% 互操作", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const contract = await loadJson<ContractFixture>(CONTRACT_URL);
  assert(contract.valid_vectors.length >= 4);

  for (const vector of contract.valid_vectors) {
    assertMatchesSchema(vector.payload, schema, `fixture:${vector.name}`);
    assertEquals(JSON.stringify(vector.payload), vector.canonical_json);

    // 1) 直接解密跨模块夹具密文（对齐 core mintEvalToken wire 字节）
    assert(STANDARD_BASE64_RE.test(vector.token));
    const verifiedFixture = await verifyEvalToken(
      vector.token,
      contract.service_token,
    );
    assertEquals(verifiedFixture, vector.payload);
    assertMatchesSchema(verifiedFixture, schema, `verified:${vector.name}`);

    // 2) 使用标准 WebCrypto 按固定 IV 构造规范密文并验证逐字节一致
    assertEquals(
      await encryptDeterministic(
        vector.canonical_json,
        contract.service_token,
        vector.iv_hex,
      ),
      vector.token,
    );

    // 3) Gateway mintEvalToken → verifyEvalToken 往返 + wire 长度校验
    const minted = await mintEvalToken(vector.payload, contract.service_token);
    assert(STANDARD_BASE64_RE.test(minted));
    const decoded = decodeBase64(minted);
    assert(
      decoded.byteLength >= Number(contract.wire_constraints.min_decoded_bytes),
    );
    assertEquals(decoded.byteLength, vector.decoded_byte_length);

    const verifiedMinted = await verifyEvalToken(
      minted,
      contract.service_token,
    );
    assertEquals(verifiedMinted, vector.payload);
  }

  // 4) Gateway 接口允许省略可选 problem_version_id，仍能通过 Schema 与往返加解密
  const { problem_version_id: _omitted, ...legacyOptionalPayload } =
    contract.valid_vectors[0]!.payload;
  assertMatchesSchema(
    legacyOptionalPayload,
    schema,
    "omitted problem_version_id",
  );
  const optionalToken = await mintEvalToken(
    legacyOptionalPayload,
    contract.service_token,
  );
  assertEquals(
    await verifyEvalToken(optionalToken, contract.service_token),
    legacyOptionalPayload,
  );
});

Deno.test("eval_token 契约: verifyEvalToken 与 Schema 拒绝全部负例与边界", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const contract = await loadJson<ContractFixture>(CONTRACT_URL);
  const samplePayload = contract.valid_vectors[0]!.payload;

  for (const neg of contract.negative_vectors) {
    if (neg.expected_failure === "expired") {
      await assertRejects(
        () => verifyEvalToken(neg.token, contract.service_token),
        Error,
        "eval_token 已过期",
      );
    } else if (neg.expected_failure === "protocol_mismatch") {
      assert(neg.payload, `${neg.name} 应携带 payload`);
      assert(
        validateAgainstSchema(neg.payload, schema).length > 0,
        `负例 ${neg.name} 必须被 Schema 拒绝`,
      );
      await assertRejects(
        () => verifyEvalToken(neg.token, contract.service_token),
        Error,
        "eval_token 域协议不匹配",
      );
    } else if (neg.expected_failure === "auth_failed") {
      await assertRejects(
        () => verifyEvalToken(neg.token, contract.service_token),
        Error,
        "eval_token 校验失败",
      );
    } else if (neg.expected_failure === "malformed_format") {
      await assertRejects(
        () => verifyEvalToken(neg.token, contract.service_token),
        Error,
        "eval_token 格式错误",
      );
    } else if (neg.expected_failure === "invalid_encoding") {
      await assertRejects(
        () => verifyEvalToken(neg.token, contract.service_token),
        TypeError,
      );
    } else {
      throw new Error(`未处理的负例类型: ${neg.expected_failure}`);
    }
  }

  // verifyEvalToken 边界：empty domain_id / attempt_id 被拒；exp < now 拒绝，exp === now 允许
  for (
    const badProtocol of [
      { ...samplePayload, domain_id: "" },
      { ...samplePayload, attempt_id: "" },
      { ...samplePayload, protocol_version: 99 },
    ]
  ) {
    assert(validateAgainstSchema(badProtocol, schema).length > 0);
    const badToken = await mintEvalToken(badProtocol, contract.service_token);
    await assertRejects(
      () => verifyEvalToken(badToken, contract.service_token),
      Error,
      "eval_token 域协议不匹配",
    );
  }

  const fixedNowMs = 1_800_000_000_000;
  const fixedNowSec = Math.floor(fixedNowMs / 1000);
  const originalNow = Date.now;
  Date.now = () => fixedNowMs;
  try {
    const boundaryOk = await mintEvalToken(
      { ...samplePayload, iat: fixedNowSec - 60, exp: fixedNowSec },
      contract.service_token,
    );
    const verified = await verifyEvalToken(boundaryOk, contract.service_token);
    assertEquals(verified.exp, fixedNowSec);

    const boundaryExpired = await mintEvalToken(
      { ...samplePayload, iat: fixedNowSec - 60, exp: fixedNowSec - 1 },
      contract.service_token,
    );
    await assertRejects(
      () => verifyEvalToken(boundaryExpired, contract.service_token),
      Error,
      "eval_token 已过期",
    );
  } finally {
    Date.now = originalNow;
  }

  // Schema 负例：缺必填字段、未知字段、非法数值/格式
  for (const requiredKey of schema.required ?? []) {
    const missing = { ...samplePayload } as Record<string, unknown>;
    delete missing[requiredKey];
    assert(
      validateAgainstSchema(missing, schema).length > 0,
      `缺失必填字段 ${requiredKey} 必须被 Schema 拒绝`,
    );
  }
  for (
    const invalid of [
      { ...samplePayload, unknown_field: 1 },
      { ...samplePayload, provider_id: "byok:" },
      { ...samplePayload, allowed_models: [] },
      { ...samplePayload, model_map: {} },
      { ...samplePayload, max_calls: 0 },
      { ...samplePayload, max_tokens: 0 },
    ]
  ) {
    assert(validateAgainstSchema(invalid, schema).length > 0);
  }
});
