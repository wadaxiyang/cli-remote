import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cli } from "../src/compatibility";
import { accountModel, requireDsh } from "../src/dsh/account";
import { prepare } from "../src/dsh/profile";

test("DSH requires HTTP MCP, resumable sessions and an account model", () => {
  expect(() => requireDsh({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } })).toThrow();
  expect(() => requireDsh({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } })).toThrow();
  expect(accountModel('["deepseek-account","deepseek-flash"]')).toBeTrue();
  for (const bad of ["deepseek-flash", "default", '["deepseek-official","deepseek-flash"]', '["deepseek-account",null]', {}]) {
    expect(accountModel(bad)).toBeFalse();
  }
});

test("DSH validates the composed profile before starting ACP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-profile-"));
  try {
    const bin = join(dir, "dsh");
    expect(await prepare(dir, {}, null)).toEqual({ reason: "missing" });
    const check = async (dump: string, version = cli.dsh.tested) => {
      writeFileSync(bin, `#!/bin/sh
if [ "$1" = --version ]; then echo ${version}; exit 0; fi
[ "$5" = --dump-config ] || exit 1
{ ${dump}; } | sed -e '/^- insert:/d' -e 's/^    - id:/- id:/' -e 's/^      name:/  name:/'
`, { mode: 0o700 });
      return prepare(dir, { PATH: "/usr/bin:/bin" }, bin);
    };
    const profile = await check('cat "$4"');
    expect(profile).toMatchObject({ version: cli.dsh.tested, autoReview: true });
    expect(statSync(profile.args![3]).mode & 0o777).toBe(0o600);
    expect((await check('cat "$4"', "0.3.0-rc.2")).autoReview).toBeTrue();
    expect((await check('cat "$4"', "0.3.0-rc.3")).autoReview).toBeFalse();
    expect((await check('cat "$4"', "9.0.0")).autoReview).toBeFalse();
    for (const dump of [
      'sed "s/deepseek-account/deepseek-official/" "$4"',
      'sed "s/disabled: true/disabled: false/g" "$4"',
      'sed "s/tool-bash/other/" "$4"',
      'cat "$4"; echo "- id: tool-command"',
      'cat "$4"; echo "- id: extra"; echo \'  name: "@deepseek-ai/dsh-tool-bash"\'',
      'cat "$4"; echo "- id: desktop"; echo \'  name: "@deepseek-ai/dsh-cua/runtime-group"\'',
      'cat "$4"; echo "- id: provider"; echo \'  name: "@deepseek-ai/dsh-computer-use"\'',
      'echo private-data >&2; exit 1',
    ]) expect(await check(dump)).toEqual({ reason: "profile" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
