/**
 * 轻量 JSON Schema Draft 2020-12 校验辅助（仅依赖原生 TypeScript，无第三方包）。
 *
 * 覆盖契约 schema 使用的全部关键字：$ref(#/$defs/...)、type、const、enum、
 * minLength、minimum、maximum、exclusiveMinimum、minItems、items、required、
 * properties、additionalProperties、oneOf、allOf、if/then/else、not。
 */

export interface JsonSchemaNode {
  $schema?: string;
  $id?: string;
  $ref?: string;
  $defs?: Record<string, JsonSchemaNode>;
  title?: string;
  description?: string;
  default?: unknown;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  minLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  items?: JsonSchemaNode;
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
  additionalProperties?: boolean | JsonSchemaNode;
  oneOf?: JsonSchemaNode[];
  allOf?: JsonSchemaNode[];
  if?: JsonSchemaNode;
  then?: JsonSchemaNode;
  else?: JsonSchemaNode;
  not?: JsonSchemaNode;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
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

function resolveRef(
  rootSchema: JsonSchemaNode,
  reference: string,
): JsonSchemaNode {
  if (!reference.startsWith("#/")) {
    throw new Error(`不支持的 $ref: ${reference}`);
  }
  const segments = reference.slice(2).split("/");
  let cur: unknown = rootSchema;
  for (const seg of segments) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, seg)) {
      throw new Error(`无法解析 $ref 片段 ${seg} (${reference})`);
    }
    cur = cur[seg];
  }
  if (!isPlainObject(cur)) {
    throw new Error(`$ref 目标不是对象 (${reference})`);
  }
  return cur as JsonSchemaNode;
}

function validateNode(
  value: unknown,
  schema: JsonSchemaNode,
  rootSchema: JsonSchemaNode,
  path: string,
): string[] {
  const errors: string[] = [];

  if (schema.$ref !== undefined) {
    const target = resolveRef(rootSchema, schema.$ref);
    errors.push(...validateNode(value, target, rootSchema, path));
  }

  if (schema.not !== undefined) {
    const notErrors = validateNode(value, schema.not, rootSchema, path);
    if (notErrors.length === 0) {
      errors.push(`${path}: 不应满足 not 子 schema`);
    }
  }

  if (schema.allOf !== undefined) {
    for (const sub of schema.allOf) {
      errors.push(...validateNode(value, sub, rootSchema, path));
    }
  }

  if (schema.oneOf !== undefined) {
    const branchErrors = schema.oneOf.map((sub) =>
      validateNode(value, sub, rootSchema, path)
    );
    const matched = branchErrors.filter((errs) => errs.length === 0).length;
    if (matched !== 1) {
      errors.push(
        `${path}: oneOf 必须精确匹配 1 个分支（实际匹配 ${matched} 个）`,
      );
    }
  }

  if (schema.if !== undefined) {
    const condErrors = validateNode(value, schema.if, rootSchema, path);
    if (condErrors.length === 0) {
      if (schema.then !== undefined) {
        errors.push(...validateNode(value, schema.then, rootSchema, path));
      }
    } else if (schema.else !== undefined) {
      errors.push(...validateNode(value, schema.else, rootSchema, path));
    }
  }

  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${path}: 期望常量 ${JSON.stringify(schema.const)}`);
  }

  if (
    schema.enum !== undefined &&
    !schema.enum.some((item) => deepEqual(value, item))
  ) {
    errors.push(
      `${path}: 值 ${JSON.stringify(value)} 不在 enum ${
        JSON.stringify(schema.enum)
      } 内`,
    );
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesType(value, t))) {
      errors.push(
        `${path}: 类型期望 ${
          JSON.stringify(schema.type)
        }，实际 ${typeof value}`,
      );
    }
  }

  if (typeof value === "string" && schema.minLength !== undefined) {
    if ([...value].length < schema.minLength) {
      errors.push(`${path}: 字符串长度小于 minLength=${schema.minLength}`);
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: 数值 ${value} < minimum ${schema.minimum}`);
    }
    if (
      schema.exclusiveMinimum !== undefined &&
      value <= schema.exclusiveMinimum
    ) {
      errors.push(
        `${path}: 数值 ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`,
      );
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: 数值 ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: 数组长度小于 minItems=${schema.minItems}`);
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        errors.push(
          ...validateNode(value[i], schema.items, rootSchema, `${path}[${i}]`),
        );
      }
    }
  }

  if (isPlainObject(value)) {
    if (schema.required !== undefined) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) {
          errors.push(`${path}: 缺少必填字段 ${key}`);
        }
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      const childPath = `${path}.${k}`;
      if (Object.hasOwn(props, k)) {
        errors.push(...validateNode(v, props[k], rootSchema, childPath));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: 存在未知字段 ${k}`);
      } else if (isPlainObject(schema.additionalProperties)) {
        errors.push(
          ...validateNode(
            v,
            schema.additionalProperties,
            rootSchema,
            childPath,
          ),
        );
      }
    }
  }

  return errors;
}

export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchemaNode,
): string[] {
  return validateNode(value, schema, schema, "$");
}

export function assertMatchesSchema(
  value: unknown,
  schema: JsonSchemaNode,
  label = "payload",
): void {
  const errors = validateAgainstSchema(value, schema);
  if (errors.length > 0) {
    throw new Error(
      `${label} 未通过 JSON Schema 校验:\n- ${errors.join("\n- ")}`,
    );
  }
}

export function defNode(
  schema: JsonSchemaNode,
  name: string,
): JsonSchemaNode {
  const def = schema.$defs?.[name];
  if (!def) {
    throw new Error(`schema 缺少 $defs.${name}`);
  }
  return def;
}
