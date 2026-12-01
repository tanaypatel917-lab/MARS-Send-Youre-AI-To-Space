import type { VerificationCheckLogs } from "@mars/contracts";
import { disclosure, h, type ShellDocument, type ShellElement } from "./dom";
import { untrusted } from "./untrusted";

type CheckSummary = {
  kind: string;
  path: string;
  check_id?: string | undefined;
  status: string;
  duration_ms: number;
  exit_code?: number | undefined;
  reason?: string | null | undefined;
};

export function checkResults(
  doc: ShellDocument,
  record: { run_id: string; checks: readonly CheckSummary[] },
  logs: VerificationCheckLogs | undefined,
): ShellElement[] {
  return record.checks.map((check, index) => {
    const log = logs?.checks.find((entry) => entry.check_index === index);
    return h(
      doc,
      "article",
      { class: "record" },
      untrusted(doc, check.check_id ?? check.path, "required check"),
      h(
        doc,
        "p",
        {},
        `${check.status} · ${check.duration_ms} ms${check.exit_code === undefined ? "" : ` · exit ${check.exit_code}`}`,
      ),
      check.reason ? untrusted(doc, check.reason, "check reason") : null,
      log
        ? disclosure(
            doc,
            "patch-details",
            `check:${record.run_id}:${index}`,
            log.capture_truncated
              ? "Check log (excerpt; later output was discarded)"
              : "Check log (output tail)",
            untrusted(doc, log.output_tail, "sandbox check output"),
          )
        : check.kind === "host_test"
          ? h(doc, "p", { class: "muted" }, "No check log available.")
          : null,
    );
  });
}

function countPatch(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

export function patchFile(
  doc: ShellDocument,
  file: { path: string; patch: string; status: string },
  digest?: string,
) {
  const counts = countPatch(file.patch);
  return h(
    doc,
    "article",
    { class: "change-file" },
    h(
      doc,
      "p",
      { class: "change-summary" },
      `${file.status} · +${counts.added} −${counts.removed}`,
    ),
    untrusted(doc, file.path, "workspace diff"),
    digest ? h(doc, "small", { class: "digest" }, `sha256 ${digest}`) : null,
    disclosure(
      doc,
      "patch-details",
      `patch:${file.path}`,
      "Patch",
      untrusted(doc, file.patch, "workspace diff"),
    ),
  );
}
