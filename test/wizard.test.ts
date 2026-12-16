import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chooseSetup } from "../src/distribution/wizard";
import { PROTOCOL } from "../src/wire";
import pkg from "../package.json";

const host = "wizard-" + randomUUID();
const center = {
  role: "center" as const, centerId: randomUUID(), daemon: true, protocol: PROTOCOL, version: pkg.version,
  versions: { cc: { version: "2.1.348" }, grok: { missing: true } },
};

function preview(answers: string[], daemon = true) {
  const output: string[] = [];
  const choice = chooseSetup(async () => answers.shift() ?? "", line => output.push(line),
    async target => { expect(target).toBe(host); return { ...center, daemon }; });
  return { choice, output };
}

test("setup previews versions and pins the confirmed identity across release selection", async () => {
  const { choice, output } = preview(["2", host, "2", "", "y"]);
  expect(await choice).toEqual({ args: ["worker", "--host", host, "--lazy"], id: center.centerId, backend: "codex" });
  expect(output.join(" ")).toContain("2.1.348");
  expect(output.join(" ")).toContain(center.centerId);
  expect(await preview(["2", host, "", "yes", "y"]).choice).toMatchObject({ args: ["worker", "--host", host] });
  expect(await preview(["1", "y"]).choice).toEqual({ args: ["center"] });
});

test("setup requires an explicit confirmation and a working daemon", async () => {
  for (const answers of [[], ["1"], ["2"], ["2", host, "1", "y", "n"]]) {
    expect(await preview(answers).choice).toBeUndefined();
  }
  await expect(preview(["2", "-bad"]).choice).rejects.toThrow("invalid SSH host");
  await expect(preview(["2", host], false).choice).rejects.toThrow("daemon status");
});
