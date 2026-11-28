import {
  baseline_docker_exit_code,
  baseline_docker_output,
  diff,
  model_id,
  recorded_at,
  verification_record,
} from "../../../../documentation/evidence/live-openrouter-bugfix.json";
import { disclosure, h, type ShellDocument } from "./dom";
import { checkResults, patchFile } from "./review-pieces";
import { untrusted } from "./untrusted";

// The original report has one host verdict for the whole protected suite, not six per-test receipts.
const cases = Array.from(
  baseline_docker_output.matchAll(
    /^\((pass|fail)\) parseCsv \(RFC-4180\) > (.+?)(?: \[.*?\])?$/gm,
  ),
  (m) => ({ baseline: m[1], name: m[2] }),
);
export function renderSample(
  doc: ShellDocument,
  start: () => void,
  back: () => void,
) {
  const button = (
    text: string,
    key: string,
    fn: () => void,
    primary = false,
  ) => {
    const el = h(
      doc,
      "button",
      {
        class: primary ? "primary-btn" : "start-task",
        type: "button",
        "data-focus-key": key,
      },
      text,
    );
    el.addEventListener("click", fn);
    return el;
  };
  const failed = cases.filter((row) => row.baseline === "fail").length;
  const summary = (label: string, title: string, detail: string) =>
    h(
      doc,
      "section",
      { class: "sample-result" },
      h(doc, "p", { class: "eyebrow" }, label),
      h(doc, "h2", {}, title),
      h(doc, "p", { class: "muted" }, detail),
    );
  return h(
    doc,
    "main",
    {
      class: "main recorded-sample",
      "data-panel": "sample",
      "data-scroll-key": "recorded-sample",
    },
    h(
      doc,
      "header",
      { class: "workspace-toolbar" },
      h(
        doc,
        "div",
        { class: "breadcrumb" },
        "Task",
        h(doc, "span", {}, "/"),
        h(doc, "strong", {}, "Recorded sample"),
      ),
      h(doc, "span", { class: "mode-badge" }, "Read only"),
    ),
    h(
      doc,
      "article",
      { class: "sample-sheet" },
      h(
        doc,
        "p",
        { class: "eyebrow" },
        "RECORDED SAMPLE  /  " + recorded_at.slice(0, 10),
      ),
      h(
        doc,
        "h1",
        {
          id: "sample-heading",
          tabindex: "-1",
          "aria-label": "Recorded sample · CSV parsing fix",
        },
        "CSV parsing fix",
      ),
      h(
        doc,
        "p",
        { class: "sample-lede" },
        "A parser lost escaped quotes, split quoted newlines and dropped empty fields. See the patch and the host’s independent check.",
      ),
      h(
        doc,
        "div",
        { class: "sample-results" },
        summary(
          "Before the fix",
          failed + " failed",
          `Protected baseline · exit ${baseline_docker_exit_code}`,
        ),
        summary(
          "After the fix",
          cases.length + " passed",
          "Protected suite · Docker, network disabled",
        ),
      ),
      disclosure(
        doc,
        "sample-disclosure",
        "sample:diff",
        "View diff",
        ...diff.files.map((file) => patchFile(doc, file)),
        h(
          doc,
          "small",
          { class: "digest" },
          "Exact patch · SHA-256 " + verification_record.patch_sha256,
        ),
      ),
      disclosure(
        doc,
        "sample-disclosure",
        "sample:evidence",
        "Inspect evidence",
        h(doc, "h3", {}, "Recorded host verdict"),
        ...checkResults(doc, verification_record, undefined),
        h(
          doc,
          "p",
          {},
          "The six tests below are named in the baseline. The host recorded one passing verdict for the suite; individual post-fix logs are not included.",
        ),
        h(
          doc,
          "ul",
          {},
          ...cases.map((row) =>
            h(doc, "li", {}, row.name, " · baseline " + row.baseline),
          ),
        ),
        disclosure(
          doc,
          "patch-details",
          "sample:baseline",
          "Baseline output",
          untrusted(doc, baseline_docker_output, "recorded Docker baseline"),
        ),
        h(
          doc,
          "p",
          { class: "muted" },
          "Source: live-openrouter-bugfix · " +
            model_id +
            " · " +
            verification_record.recorded_at,
        ),
      ),
      h(
        doc,
        "p",
        { class: "sample-note" },
        "This recording is local. Exploring it won’t start a model, run a command or change your project.",
      ),
      h(
        doc,
        "footer",
        { class: "sample-actions" },
        button("Start a coding task ↗", "sample-start", start, true),
        button("Back to Assistant", "sample-back", back),
      ),
    ),
  );
}
