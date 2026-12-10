import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@^1";
import { join } from "node:path";
import {
  CONTRACT_MAPPINGS,
  CONTRACT_SOURCE_REL,
  CONTRACT_TARGETS_REL,
  CORE_DOMAIN_CONTRACT_SOURCE_REL,
  CORE_DOMAIN_CONTRACT_TARGETS_REL,
  EDUCATION_COMMUNITY_CONTRACT_SOURCE_REL,
  EDUCATION_COMMUNITY_CONTRACT_TARGETS_REL,
  renderGeneratedContract,
  syncApiContracts,
} from "./gen-api-contracts.ts";

Deno.test("gen-api-contracts: 拒绝含 import 或 Deno 运行时引用的契约源", () => {
  assertThrows(
    () =>
      renderGeneratedContract(
        'import { Foo } from "./foo.ts";\nexport type A = Foo;\n',
      ),
    Error,
  );
  assertThrows(
    () => renderGeneratedContract("export const x = Deno.env.get('A');\n"),
    Error,
  );
  assertThrows(
    () =>
      renderGeneratedContract(
        "export const x = process.env.A;\n",
        CORE_DOMAIN_CONTRACT_SOURCE_REL,
      ),
    Error,
    CORE_DOMAIN_CONTRACT_SOURCE_REL,
  );
});

Deno.test("gen-api-contracts: 单映射兼容导出（CONTRACT_SOURCE_REL / CONTRACT_TARGETS_REL）", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const src = join(tmp, CONTRACT_SOURCE_REL);
    await Deno.mkdir(join(src, ".."), { recursive: true });
    await Deno.writeTextFile(
      src,
      "export interface SampleDto {\n  id: string;\n}\n",
    );

    const mappings = [
      { source: CONTRACT_SOURCE_REL, targets: CONTRACT_TARGETS_REL },
    ];
    const before = await syncApiContracts(tmp, { checkOnly: true, mappings });
    assertEquals(before.changed.length, CONTRACT_TARGETS_REL.length);

    const written = await syncApiContracts(tmp, { checkOnly: false, mappings });
    assertEquals(written.changed.length, CONTRACT_TARGETS_REL.length);

    const after = await syncApiContracts(tmp, { checkOnly: true, mappings });
    assertEquals(after.changed, []);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("gen-api-contracts: CONTRACT_MAPPINGS 支持多文件映射与精确漂移检测", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    for (const mapping of CONTRACT_MAPPINGS) {
      const src = join(tmp, mapping.source);
      await Deno.mkdir(join(src, ".."), { recursive: true });
      await Deno.writeTextFile(
        src,
        `export interfaceDtoFrom_${
          mapping.source.replaceAll(/[^a-zA-Z0-9]/g, "_")
        } {\n  id: string;\n}\n`.replace(
          "interfaceDtoFrom_",
          "interface DtoFrom_",
        ),
      );
    }

    const totalTargets = CONTRACT_MAPPINGS.reduce(
      (sum, m) => sum + m.targets.length,
      0,
    );
    const before = await syncApiContracts(tmp, { checkOnly: true });
    assertEquals(before.checked, totalTargets);
    assertEquals(before.changed.length, totalTargets);

    const written = await syncApiContracts(tmp, { checkOnly: false });
    assertEquals(written.changed.length, totalTargets);

    for (const mapping of CONTRACT_MAPPINGS) {
      for (const rel of mapping.targets) {
        const text = await Deno.readTextFile(join(tmp, rel));
        assertStringIncludes(text, `事实源：\`${mapping.source}\``);
      }
    }

    const after = await syncApiContracts(tmp, { checkOnly: true });
    assertEquals(after.changed, []);

    assertEquals(
      CONTRACT_MAPPINGS.some((m) =>
        m.source === EDUCATION_COMMUNITY_CONTRACT_SOURCE_REL &&
        m.targets.includes(EDUCATION_COMMUNITY_CONTRACT_TARGETS_REL[0])
      ),
      true,
    );

    // 人为篡改 core-domain-contracts 与 education-community-contracts 目标，--check 应精确报告漂移项
    const driftedRels = [
      CORE_DOMAIN_CONTRACT_TARGETS_REL[0],
      EDUCATION_COMMUNITY_CONTRACT_TARGETS_REL[0],
    ];
    for (const driftedRel of driftedRels) {
      await Deno.writeTextFile(join(tmp, driftedRel), "// drifted\n");
    }
    const drifted = await syncApiContracts(tmp, { checkOnly: true });
    assertEquals(drifted.changed, driftedRels);

    const resynced = await syncApiContracts(tmp, { checkOnly: false });
    assertEquals(resynced.changed, driftedRels);
    assertEquals(
      (await syncApiContracts(tmp, { checkOnly: true })).changed,
      [],
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
