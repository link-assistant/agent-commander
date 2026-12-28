// Run with Node from the repository root, optionally passing an absolute
// path to a template's scripts/rerun-unacquired.mjs. All requests are mocks.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { rerunUnacquired } = await import(
  pathToFileURL(
    resolve(process.argv[2] || "scripts/shared/rerun-unacquired.mjs"),
  )
);
for (const latest of [[], [{ id: 99 }], [{ id: 101 }], [{ id: 100 }]]) {
  let posts = 0;
  const result = await rerunUnacquired({
    repository: "owner/repo",
    run: {
      id: 100,
      run_attempt: 1,
      conclusion: "failure",
      workflow_id: 5,
      head_branch: "main",
      event: "push",
    },
    log() {},
    async request(method, path) {
      if (method === "POST" && path.endsWith("/rerun-failed-jobs")) {
        posts++;
        return {};
      }
      if (path.endsWith("/runs/100"))
        return { status: "completed", run_attempt: 1 };
      if (path.includes("/workflows/")) return { workflow_runs: latest };
      if (path.includes("/jobs?")) {
        return {
          total_count: 1,
          jobs: [
            {
              id: 50,
              name: "Test",
              conclusion: "cancelled",
              runner_name: "",
              steps: [],
              check_run_url:
                "https://api.github.com/repos/owner/repo/check-runs/50",
            },
          ],
        };
      }
      if (path.includes("/annotations?")) {
        return [
          {
            message:
              "The job was not acquired by Runner of type hosted even after multiple attempts",
          },
        ];
      }
      throw new Error(path);
    },
  });
  console.log({ latest: latest[0]?.id, action: result.action, posts });
  if (posts !== Number(latest[0]?.id === 100)) process.exitCode = 1;
}
