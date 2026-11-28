/**
 * `deploy/install.sh`（一键部署脚本）的行为回归。
 *
 * 用 `file://` 伪造一个 Release 目录：假二进制只回显参数。平台与 Docker 检查
 * 用测试开关跳过（CI 与开发机未必是 Linux + Docker），其余路径全部真实执行。
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@^1";
import { fromFileUrl, join } from "jsr:@std/path@^1";

const SCRIPT = fromFileUrl(new URL("../../deploy/install.sh", import.meta.url));
const VERSION = "v9.9.9";
const BIN = "noj-cli-linux-amd64";

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    data as Uint8Array<ArrayBuffer>,
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 建一个假 Release；`shaOverride` 可替换校验文件内容。 */
async function fakeRelease(
  root: string,
  opts: { version?: string; shaOverride?: string } = {},
): Promise<string> {
  const version = opts.version ?? VERSION;
  const dir = join(root, "rel", "download", version);
  await Deno.mkdir(dir, { recursive: true });
  const body = new TextEncoder().encode(
    '#!/usr/bin/env bash\necho "FAKE-NOJ-CLI $*"\n',
  );
  await Deno.writeFile(join(dir, BIN), body);
  const hash = await sha256Hex(body);
  const shaContent = opts.shaOverride ?? `${hash}  ${BIN}\n`;
  await Deno.writeTextFile(join(dir, `${BIN}.sha256`), shaContent);
  return `file://${join(root, "rel")}`;
}

async function runScript(
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; out: string }> {
  const out = await new Deno.Command("bash", {
    args: [SCRIPT, ...args],
    env: {
      NOJ_INSTALL_SKIP_PLATFORM_CHECK: "1",
      NOJ_INSTALL_SKIP_DOCKER_CHECK: "1",
      ...env,
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return {
    code: out.code,
    out: dec.decode(out.stdout) + dec.decode(out.stderr),
  };
}

Deno.test("install.sh：校验通过后以同一标签调用 noj-cli install 并透传参数", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = await fakeRelease(root);
    const dir = join(root, "inst");
    const r = await runScript(
      ["--version", VERSION, "--dir", `${dir}/`, "--", "--yes"],
      { NOJ_INSTALL_BASE_URL: base },
    );
    assertEquals(r.code, 0, r.out);
    assertStringIncludes(
      r.out,
      `FAKE-NOJ-CLI install --dir ${dir} --ref ${VERSION} --yes`,
    );
    assert((await Deno.stat(dir)).isDirectory, "安装目录应被创建");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("install.sh：--ref 别名与不带 v 前缀的稳定标签可用", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = await fakeRelease(root, { version: "0.11.0" });
    const dir = join(root, "inst");
    const r = await runScript(
      ["--ref", "0.11.0", "--dir", dir],
      { NOJ_INSTALL_BASE_URL: base },
    );
    assertEquals(r.code, 0, r.out);
    assertStringIncludes(
      r.out,
      `FAKE-NOJ-CLI install --dir ${dir} --ref 0.11.0`,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("install.sh：SHA-256 不一致时中止且绝不执行二进制", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = await fakeRelease(root, {
      shaOverride: `${"0".repeat(64)}  ${BIN}\n`,
    });
    const r = await runScript(
      ["--version", VERSION, "--dir", join(root, "inst")],
      { NOJ_INSTALL_BASE_URL: base },
    );
    assertEquals(r.code, 1, r.out);
    assertStringIncludes(r.out, "SHA-256 校验失败");
    assertEquals(r.out.includes("FAKE-NOJ-CLI"), false, r.out);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("install.sh：校验文件格式非法时中止且绝不执行二进制", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = await fakeRelease(root, {
      shaOverride: "not-a-valid-sha256\n",
    });
    const r = await runScript(
      ["--version", VERSION, "--dir", join(root, "inst")],
      { NOJ_INSTALL_BASE_URL: base },
    );
    assertEquals(r.code, 1, r.out);
    assertStringIncludes(r.out, "校验文件格式非法");
    assertEquals(r.out.includes("FAKE-NOJ-CLI"), false, r.out);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("install.sh：--cli-only 原子安装到 <dir>/bin/noj-cli 且不执行 install", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = await fakeRelease(root);
    const dir = join(root, "judge-inst");
    const r = await runScript(
      ["--cli-only", "--version", VERSION, "--dir", dir],
      { NOJ_INSTALL_BASE_URL: base },
    );
    assertEquals(r.code, 0, r.out);
    assertEquals(r.out.includes("FAKE-NOJ-CLI"), false, r.out);
    const binPath = join(dir, "bin", "noj-cli");
    const st = await Deno.stat(binPath);
    assert(st.isFile, "应落盘 <dir>/bin/noj-cli");
    assert(((st.mode ?? 0) & 0o111) !== 0, "二进制应具有可执行权限");
    const entries: string[] = [];
    for await (const e of Deno.readDir(join(dir, "bin"))) {
      entries.push(e.name);
    }
    assertEquals(entries, ["noj-cli"], "不应遗留暂存文件");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("install.sh：--cli-only 拒绝透传参数", async () => {
  const r = await runScript(
    [
      "--cli-only",
      "--version",
      VERSION,
      "--dir",
      "/tmp/noj-test",
      "--",
      "--yes",
    ],
    { NOJ_INSTALL_BASE_URL: "file:///nonexistent" },
  );
  assertEquals(r.code, 1, r.out);
  assertStringIncludes(r.out, "--cli-only 不接受透传参数");
});

Deno.test("install.sh：自定义 --repo 归一化并转发给 noj-cli install", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = await fakeRelease(root);
    const dir = join(root, "inst");
    const r = await runScript(
      [
        "--version",
        VERSION,
        "--dir",
        dir,
        "--repo",
        "https://mirror.example.com/Neuro-OJ/neuro-oj.git/",
      ],
      { NOJ_INSTALL_BASE_URL: base },
    );
    assertEquals(r.code, 0, r.out);
    assertStringIncludes(
      r.out,
      `FAKE-NOJ-CLI install --dir ${dir} --ref ${VERSION} --repo https://mirror.example.com/Neuro-OJ/neuro-oj`,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("install.sh：拒绝非 HTTPS 或非法 --repo", async () => {
  for (
    const bad of [
      "http://github.com/Neuro-OJ/neuro-oj",
      "file:///tmp/repo",
      "https://example.com/repo?foo=1",
    ]
  ) {
    const r = await runScript(["--repo", bad, "--version", VERSION], {
      NOJ_INSTALL_BASE_URL: "file:///nonexistent",
    });
    assertEquals(r.code, 1, `${bad}: ${r.out}`);
    assertStringIncludes(r.out, "仓库地址必须为合法 HTTPS URL");
  }
});

Deno.test("install.sh：拒绝不安全的 --dir 路径", async () => {
  for (const bad of ["", "   ", "/", "///", ".", ".."]) {
    const r = await runScript(["--dir", bad, "--version", VERSION], {
      NOJ_INSTALL_BASE_URL: "file:///nonexistent",
    });
    assertEquals(r.code, 1, `${JSON.stringify(bad)}: ${r.out}`);
    assertStringIncludes(r.out, "安装目录不安全或为空");
  }
});

Deno.test("install.sh：拒绝 main/latest/路径穿越等非法标签", async () => {
  for (const bad of ["main", "latest", "v1.2.3..4", "../v1.0.0", "v1.2"]) {
    const r = await runScript(["--version", bad], {
      NOJ_INSTALL_BASE_URL: "file:///nonexistent",
    });
    assertEquals(r.code, 1, `${bad}: ${r.out}`);
    assertStringIncludes(r.out, "版本标签格式不合法");
  }
});

Deno.test("install.sh：--help 输出关键选项并退出 0", async () => {
  const r = await runScript(["--help"], {});
  assertEquals(r.code, 0, r.out);
  assertStringIncludes(r.out, "--version");
  assertStringIncludes(r.out, "--dir");
  assertStringIncludes(r.out, "--repo");
  assertStringIncludes(r.out, "--cli-only");
});

Deno.test("install.sh：bash 语法检查", async () => {
  const out = await new Deno.Command("bash", { args: ["-n", SCRIPT] })
    .output();
  assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
});
