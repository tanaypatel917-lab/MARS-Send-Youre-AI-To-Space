import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import proof from "../../../documentation/evidence/live-openrouter-bugfix.json";
import { prepareIntroProfile } from "../src/main/intro-profile";
import { type IpcEventLike, registerWelcomeBridge } from "../src/main/ipc";
import { createController } from "../src/renderer/controller";
import { INTRO_CLAIM, INTRO_SEEN } from "../src/shared/welcome";
import { ipcFixture } from "./ipc-fixture";
import { findAll, MiniDocument } from "./mini-dom";
import { fakeBridge, loadFixtureData, type RecordedCall } from "./test-utils";

test("fresh profile can claim once per launch, pending survives an ineligible launch, finished survives updates", async () => {
  const root = await mkdtemp(join(tmpdir(), "intro-profile-"));
  try {
    const profile = join(root, "new");
    const launch = await prepareIntroProfile(profile);
    expect(launch.claim()).toBe(true);
    expect(launch.claim()).toBe(false);
    const next = await prepareIntroProfile(profile);
    expect(next.claim()).toBe(true);
    await next.finish();
    expect((await prepareIntroProfile(profile)).claim()).toBe(false);
    expect((await prepareIntroProfile(join(root, "another"))).claim()).toBe(
      true,
    );
    for (const name of [
      "setup-journal.json",
      "Preferences",
      "local-workbench",
      "assistant-history",
      "Local State",
    ]) {
      const legacy = join(root, name + "-profile");
      await mkdir(legacy);
      await writeFile(join(legacy, name), "");
      expect((await prepareIntroProfile(legacy)).claim()).toBe(false);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("only the trusted main frame can claim or finish a welcome", async () => {
  const ipc = new Map<
    string,
    (event: IpcEventLike, payload?: unknown) => unknown
  >();
  const { options, owner, otherWindow, childFrame } = ipcFixture();
  let claims = 0,
    finishes = 0;
  registerWelcomeBridge(
    {
      handle: (channel, fn) => {
        ipc.set(channel, fn);
      },
    },
    {
      claim: () => ++claims === 1,
      finish: async () => {
        finishes++;
      },
    },
    options,
  );
  for (const frame of [childFrame, otherWindow]) {
    expect(ipc.get(INTRO_CLAIM)?.(frame)).toBe(false);
    await ipc.get(INTRO_SEEN)?.(frame);
  }
  expect([claims, finishes]).toEqual([0, 0]);
  expect(ipc.get(INTRO_CLAIM)?.(owner)).toBe(true);
  await ipc.get(INTRO_SEEN)?.(owner);
  expect(finishes).toBe(1);
});

test("offline sample shows only the reviewed patch and recorded suite, without calling the workbench or disturbing the chat draft", async () => {
  const doc = new MiniDocument(),
    fixture = await loadFixtureData(),
    calls: RecordedCall[] = [];
  fixture.tasks = [];
  let requests = 0;
  const controller = createController(
    fakeBridge(fixture, calls),
    doc,
    doc.root,
    undefined,
    {
      request: async () => {
        requests++;
        return {
          ok: true,
          workspace: "",
          configured: false,
          canConfigure: true,
          sessions: [],
        };
      },
    },
  );
  await controller.load();
  const count = calls.length,
    assistantRequests = requests;
  const input = doc.getElementById("assistant-composer-input");
  input?.focus();
  if (!input) throw new Error("Missing composer");
  input.value = "unsent";
  findAll(doc.root, (e) => e === input)[0]?.dispatch("input");
  const button = (name: string) => {
    const el = findAll(
      doc.root,
      (e) => e.tagName === "BUTTON" && e.textContent === name,
    )[0];
    if (!el) throw new Error("Missing button: " + name);
    return el;
  };
  button("Explore sample run").click();
  expect(doc.activeElement?.getAttribute("id")).toBe("sample-heading");
  const text = doc.root.textContent;
  expect(text).toContain("3 failed");
  expect(text).toContain("6 passed");
  expect(text).toContain("No check log available.");
  expect(text).toContain(proof.baseline_docker_output);
  for (const c of proof.baseline_docker_output.matchAll(
    /^\((?:pass|fail)\) (.*)$/gm,
  ))
    expect(text).toContain(c[1] ?? "");
  const displayed = findAll(
    doc.root,
    (e) => e.getAttribute("data-provenance") === "workspace diff",
  ).flatMap((e) => findAll(e, (c) => c.tagName === "PRE"));
  expect(displayed).toHaveLength(2);
  expect(
    createHash("sha256")
      .update(displayed[1]?.textContent ?? "")
      .digest("hex"),
  ).toBe(proof.verification_record.patch_sha256);
  expect(
    findAll(doc.root, (e) => e.getAttribute("data-action") === "export-patch"),
  ).toHaveLength(0);
  button("Back to Assistant").click();
  expect(doc.getElementById("assistant-composer-input")?.value).toBe("unsent");
  controller.openSample();
  button("Start a coding task ↗").click();
  expect(
    findAll(
      doc.root,
      (e) => e.getAttribute("data-focus-key") === "composer-request",
    ),
  ).toHaveLength(1);
  expect(doc.root.textContent).not.toContain("CSV parsing fix");
  expect([calls.length, requests]).toEqual([count, assistantRequests]);
  controller.dispose();
});
