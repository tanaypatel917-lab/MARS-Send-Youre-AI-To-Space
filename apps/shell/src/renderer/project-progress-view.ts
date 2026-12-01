import type { Task } from "@mars/contracts";
import { h, type ShellDocument, type ShellElement } from "./dom";

export type ProjectProgressState = {
  /** Only the current workbench's tasks, as returned by tasks.list. */
  tasks: readonly Task[];
  workspaceLabel?: string | undefined;
  /** False while disconnected/loading, even if a previous snapshot exists. */
  available: boolean;
  onOpenTasks?: (() => void) | undefined;
};

const STATUSES: { status: Task["status"]; label: string }[] = [
  { status: "completed", label: "Completed" },
  { status: "running", label: "Running" },
  { status: "pending", label: "Pending" },
  { status: "paused", label: "Paused" },
  { status: "failed", label: "Failed" },
  { status: "cancelled", label: "Cancelled" },
];

function chartMeter(
  doc: ShellDocument,
  value: number,
  total: number,
  label: string,
  className: string,
): ShellElement {
  return h(doc, "meter", {
    class: `project-progress-meter ${className}`,
    min: "0",
    max: String(total),
    value: String(value),
    "aria-label": label,
    "aria-valuetext": `${value} of ${total} tasks`,
  });
}

function emptyChart(doc: ShellDocument, message: string): ShellElement {
  return h(
    doc,
    "div",
    { class: "project-progress-empty" },
    h(doc, "div", {
      class: "project-progress-gridlines",
      "aria-hidden": "true",
    }),
    h(doc, "p", {}, message),
  );
}

/** A current task snapshot, not a fabricated time series or delivery forecast. */
export function renderProjectProgress(
  doc: ShellDocument,
  state: ProjectProgressState,
): ShellElement {
  const tasks = state.available ? state.tasks : [];
  const total = tasks.length;
  const counts = Object.fromEntries(
    STATUSES.map(({ status }) => [status, 0]),
  ) as Record<Task["status"], number>;
  for (const task of tasks) counts[task.status] += 1;
  const completed = counts.completed;
  const percentage = total > 0 ? Math.round((completed / total) * 100) : null;
  const emptyMessage = state.available
    ? "Your graphs will appear when this project has tasks."
    : "Connect a workbench to see project progress.";
  const openTasks = state.onOpenTasks
    ? h(
        doc,
        "button",
        {
          type: "button",
          class: "project-progress-open",
          "data-focus-key": "project-progress-tasks",
        },
        "View tasks",
      )
    : null;
  openTasks?.addEventListener("click", () => state.onOpenTasks?.());

  return h(
    doc,
    "section",
    {
      class: "project-progress",
      "aria-label": "Project progress",
      "data-project-progress": !state.available
        ? "unavailable"
        : total > 0
          ? "ready"
          : "empty",
    },
    h(
      doc,
      "header",
      { class: "project-progress-heading" },
      h(
        doc,
        "div",
        {},
        h(doc, "h2", {}, "Project progress"),
        h(
          doc,
          "p",
          { class: "project-progress-context" },
          state.workspaceLabel ?? "Current project",
        ),
      ),
      openTasks,
    ),
    h(
      doc,
      "div",
      { class: "project-progress-charts" },
      h(
        doc,
        "article",
        { class: "project-progress-card", "aria-label": "Task completion" },
        h(doc, "h3", {}, "Task completion"),
        total > 0
          ? h(
              doc,
              "div",
              { class: "project-progress-completion" },
              h(
                doc,
                "p",
                { class: "project-progress-number" },
                `${percentage}%`,
              ),
              h(
                doc,
                "p",
                { class: "project-progress-caption" },
                `${completed} of ${total} tasks completed`,
              ),
              chartMeter(
                doc,
                completed,
                total,
                "Completed tasks",
                "project-progress-completed",
              ),
              h(
                doc,
                "p",
                { class: "project-progress-note" },
                "Share of all tasks, including failed and cancelled tasks. Not an estimate of remaining work.",
              ),
            )
          : emptyChart(doc, emptyMessage),
      ),
      h(
        doc,
        "article",
        { class: "project-progress-card", "aria-label": "Task status" },
        h(doc, "h3", {}, "Task status"),
        total > 0
          ? h(
              doc,
              "ul",
              { class: "project-progress-statuses" },
              ...STATUSES.map(({ status, label }) =>
                h(
                  doc,
                  "li",
                  {
                    class: `project-progress-status project-progress-${status}`,
                  },
                  h(doc, "span", {}, label),
                  chartMeter(doc, counts[status], total, `${label} tasks`, ""),
                  h(
                    doc,
                    "span",
                    { class: "project-progress-count" },
                    counts[status],
                  ),
                ),
              ),
            )
          : emptyChart(doc, "No task status data yet."),
      ),
    ),
    h(
      doc,
      "p",
      { class: "project-progress-source" },
      total > 0
        ? "Current workbench snapshot · updates automatically"
        : "Real project data only. No sample activity.",
    ),
  );
}
