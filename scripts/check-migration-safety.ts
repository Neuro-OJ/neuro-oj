/**
 * 迁移安全性静态门禁。
 *
 * 背景（2026-09-12 架构评审 §2.1）：`drizzle/0080_woozy_romulus.sql` 由 drizzle-kit
 * 生成为 `ADD COLUMN "updated_at" text NOT NULL`（无 DEFAULT、无回填）。PostgreSQL
 * 允许**空表**直接添加 NOT NULL 列，因此唯一执行文件迁移的测试（跑在空库上）无法
 * 发现该缺陷——只有**存量库**升级时才会失败，而失败会让整批迁移回滚、core 无法启动
 * （`depends_on: migrate: service_completed_successfully`）。
 *
 * 本门禁静态拦截这一类写法：向**已存在的表**添加 NOT NULL 列，必须带 DEFAULT 或
 * 采用三步式（加可空列 → 回填 → SET NOT NULL）。
 *
 * 自检：如果扫描不到任何迁移文件、或一条 `ALTER TABLE ... ADD COLUMN` 都没解析到，
 * 则判定门禁自身失效并**失败**——防止"脚本存在、路径失效、永远报绿"这类假绿灯。
 */

export interface UnsafeAddColumn {
  file: string;
  statement: string;
  reason: string;
}

/** 迁移文件中的单条语句（已剥离行注释、去掉结尾分号） */
export interface MigrationStatement {
  file: string;
  text: string;
}

const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

/**
 * 把一段 SQL 切成单条语句（以 `;` 分隔）。
 *
 * 必要性：仓库中 **38/83 个迁移文件完全没有 `--> statement-breakpoint` 标记**，
 * 一个"块"里含多条语句。若直接对整块做正则匹配，`ADD COLUMN` 之后的
 * `CHECK (... IS NOT NULL)`、`CREATE INDEX ... WHERE ... IS NOT NULL` 会被当成
 * 加列语句的一部分，产生误报（实测：0017_problem_runtime_config.sql）。
 *
 * 处理单引号字符串与 `$$` 美元引用（0021 使用），避免在字符串/函数体内错误切分。
 */
export function splitSqlStatements(chunk: string): string[] {
  const out: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDollar = false;
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (!inSingle && chunk.slice(i, i + 2) === "$$") {
      inDollar = !inDollar;
      buf += "$$";
      i++;
      continue;
    }
    if (!inDollar) {
      if (ch === "'") {
        if (inSingle && chunk[i + 1] === "'") {
          buf += "''";
          i++;
          continue;
        }
        inSingle = !inSingle;
      } else if (ch === ";" && !inSingle) {
        if (buf.trim()) out.push(buf.trim());
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/**
 * 剥离 SQL 中的 `-- ...` 行尾注释与块注释，同时保留单引号串、
 * 双引号标识符与 `$$...$$` 美元引用字符串中的原始内容。
 */
export function stripSqlComments(sql: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inDollar = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inDollar) {
      if (ch === "$" && next === "$") {
        out += "$$";
        inDollar = false;
        i += 2;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        out += "''";
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      out += ch;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        out += '""';
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === "$" && next === "$") {
      inDollar = true;
      out += "$$";
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < sql.length) i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** 按顶层逗号切分多子句 ALTER TABLE（跳过括号内与字符串字面量内的逗号）。 */
function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let buf = "";
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    const next = body[i + 1];
    if (inSingle) {
      buf += ch;
      if (ch === "'" && next === "'") {
        buf += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      buf += ch;
      if (ch === '"' && next === '"') {
        buf += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
    } else if (ch === '"') {
      inDouble = true;
      buf += ch;
    } else if (ch === "(") {
      depth++;
      buf += ch;
    } else if (ch === ")") {
      if (depth > 0) depth--;
      buf += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

/** 按 drizzle 的语句分隔标记切分迁移文件，并剥离 `--` 与块注释 */
export function splitMigrationStatements(
  file: string,
  content: string,
): MigrationStatement[] {
  const rawChunks = content.split(STATEMENT_BREAKPOINT);
  const statements: MigrationStatement[] = [];
  for (const chunk of rawChunks) {
    const cleaned = stripSqlComments(chunk).trim().replace(/;+$/, "").trim();
    if (cleaned.length > 0) {
      statements.push({ file, text: cleaned });
    }
  }
  return statements;
}

/**
 * 判断单条语句是否为"不安全的加列"。
 *
 * 不安全 = `ALTER TABLE ... ADD [COLUMN] ... NOT NULL` 且该子句没有 `DEFAULT`。
 * 兼容行尾注释、块注释、多子句逗号分隔的 ALTER TABLE 与省略 COLUMN 关键字的写法。
 */
export function isUnsafeNotNullAddColumn(statement: string): boolean {
  const cleaned = stripSqlComments(statement).trim();
  const header = /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"[^"]+"|[^\s,]+)(?:\.(?:"[^"]+"|[^\s,]+))?\s+([\s\S]+)$/i
    .exec(cleaned);
  if (!header) return false;
  const clauses = splitTopLevelCommas(header[1]!);
  for (const clause of clauses) {
    // 排除 ADD CONSTRAINT / ADD CHECK / ADD FOREIGN KEY / ADD PRIMARY KEY / ADD UNIQUE
    if (
      /^\s*ADD\s+(?:CONSTRAINT|CHECK|FOREIGN|PRIMARY|UNIQUE|EXCLUDE)\b/i.test(
        clause,
      )
    ) {
      continue;
    }
    if (!/^\s*ADD(?:\s+COLUMN)?\b/i.test(clause)) continue;
    const withoutStrings = stripSqlStringLiterals(clause);
    if (!/\bNOT\s+NULL\b/i.test(withoutStrings)) continue;
    if (/\bDEFAULT\b/i.test(withoutStrings)) continue;
    return true;
  }
  return false;
}

/**
 * 去掉 SQL 中的字符串字面量内容（单引号串与 `$$` 美元引用），
 * 只保留 DDL 标识符，避免把值里出现的文本误判为 schema 限定符。
 *
 * 注意：DDL 标识符用的是**双引号**（`"public"`），单引号只会是字符串值，
 * 因此剥离单引号串不会影响对 `REFERENCES "public".` 的判定。
 */
export function stripSqlStringLiterals(statement: string): string {
  // 先处理 $$...$$（可含单引号），再处理 '...'（含 '' 转义）
  return statement
    .replace(/\$\$[\s\S]*?\$\$/g, "$$")
    .replace(/'(?:[^']|'')*'/g, "''");
}

/**
 * 检测语句是否硬编码了 `public` schema 限定符的外键引用。
 *
 * 背景（2026-09-19 D0 排查结论，长期无门禁）：drizzle-kit 在**引用已存在于
 * 其它 schema（含 public）的表**时，会生成 `REFERENCES "public"."foo"("id")`。
 * 这类迁移在 `public` search_path 之外的独立测试数据库上执行时，FK 会跨 schema
 * 指向 `public.foo`，于是测试里「父行刚插入却报 FK 失败」——报错与真实原因
 * 相距甚远，是当时排查耗时的主要来源。
 *
 * 仓库历史上有 0056/0063/0066 三个迁移带该前缀，靠人工修订去掉；但**没有任何
 * 门禁拦截**，`noj-core/drizzle.config.ts` 也未设 `schemaFilter`，因此
 * `deno task db:generate` 会持续生成带前缀的语句，同类缺陷会随下一个迁移回归。
 * 本函数把该约定变成静态门禁。
 *
 * 只匹配 `REFERENCES` 后的限定符，并先剥离字符串字面量，避免值中文本误判。
 */
export function hasHardcodedPublicSchemaRef(statement: string): boolean {
  return /REFERENCES\s+"?public"?\s*\./i.test(
    stripSqlStringLiterals(statement),
  );
}

/** 找出所有硬编码 `REFERENCES "public".` 的语句。 */
export function findHardcodedPublicSchemaRefs(
  statements: MigrationStatement[],
): MigrationStatement[] {
  const found: MigrationStatement[] = [];
  for (const chunk of statements) {
    for (const single of splitSqlStatements(chunk.text)) {
      if (hasHardcodedPublicSchemaRef(single)) {
        found.push({ file: chunk.file, text: single });
      }
    }
  }
  return found;
}

export function findUnsafeAddColumns(
  statements: MigrationStatement[],
): UnsafeAddColumn[] {
  const found: UnsafeAddColumn[] = [];
  for (const chunk of statements) {
    for (const single of splitSqlStatements(chunk.text)) {
      if (isUnsafeNotNullAddColumn(single)) {
        found.push({
          file: chunk.file,
          statement: single,
          reason:
            "向已存在的表添加 NOT NULL 列但没有 DEFAULT：存量库必失败。请改为三步式（加可空列 → 回填 → SET NOT NULL）。",
        });
      }
    }
  }
  return found;
}

/** 扫描迁移目录；返回错误列表（空数组 = 通过） */
export async function checkMigrationSafety(
  migrationsDir = "noj-core/drizzle",
): Promise<string[]> {
  const errors: string[] = [];

  let files: string[] = [];
  try {
    for await (const entry of Deno.readDir(migrationsDir)) {
      if (entry.isFile && entry.name.endsWith(".sql")) {
        files.push(`${migrationsDir}/${entry.name}`);
      }
    }
  } catch (err) {
    return [`无法读取迁移目录 ${migrationsDir}: ${(err as Error).message}`];
  }
  files = files.sort();

  // 自检 1：迁移目录必须真的被读到
  if (files.length === 0) {
    return [
      `迁移目录 ${migrationsDir} 中没有任何 .sql 文件——门禁已失去检查对象，判定失败（防止路径漂移后的假绿灯）`,
    ];
  }

  const allStatements: MigrationStatement[] = [];
  for (const file of files) {
    const content = await Deno.readTextFile(file);
    allStatements.push(...splitMigrationStatements(file, content));
  }

  // 自检 2：必须至少解析到一条加列语句，否则说明解析规则与迁移写法已脱节
  const addColumnCount = allStatements
    .flatMap((s) => splitSqlStatements(s.text))
    .filter((s) => /ADD\s+COLUMN/i.test(s)).length;
  if (addColumnCount === 0) {
    errors.push(
      `在 ${files.length} 个迁移文件中未解析到任何 ADD COLUMN 语句——解析规则可能已与迁移写法脱节，判定失败（防止恒真门禁）`,
    );
  }

  for (const bad of findUnsafeAddColumns(allStatements)) {
    errors.push(`${bad.file}: ${bad.statement}\n    → ${bad.reason}`);
  }

  // 门禁 2：迁移不得硬编码 `REFERENCES "public".` schema 前缀。
  // 自检：仓库当前有 0 处，若扫描规则失效（永远返回空）无法自证，
  // 故用一条**合成语句**验证检测函数本身可用，避免"恒真门禁"。
  const probe = findHardcodedPublicSchemaRefs([
    {
      file: "<self-check>",
      text: `ALTER TABLE "t" ADD CONSTRAINT "fk" FOREIGN KEY ("x") ` +
        `REFERENCES "public"."users"("id");`,
    },
  ]);
  if (probe.length !== 1) {
    errors.push(
      "迁移 schema 前缀门禁自检失败：合成语句未被识别（检测规则已失效），判定失败",
    );
  }
  for (const ref of findHardcodedPublicSchemaRefs(allStatements)) {
    errors.push(
      `${ref.file}: ${ref.text}\n    → 迁移硬编码了 REFERENCES "public". 前缀；` +
        `独立测试 search_path 下 FK 会跨 schema 指向 public。` +
        `请去掉 \`"public".\` 限定符（按 search_path 解析）。`,
    );
  }

  return errors;
}

if (import.meta.main) {
  const errors = await checkMigrationSafety();
  if (errors.length > 0) {
    for (const e of errors) console.error(`[迁移安全] ${e}`);
    console.error(
      `\n迁移安全检查失败：${errors.length} 项。规则见 scripts/check-migration-safety.ts 顶部说明。`,
    );
    Deno.exit(1);
  }
  console.log("迁移安全检查通过（无一步式 NOT NULL 加列）");
}
