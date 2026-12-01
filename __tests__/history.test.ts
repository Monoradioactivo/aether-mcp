import { harness, jsonResponse, olderServerHistory, pkg, RecordedCall, releases, Route, windowServerHistory } from "./helpers";

const PATH = "/v1/apps/Shop/deployments/Production/history";
const TARGET = { app: "Shop", deployment: "Production" };

function historyHarness(route: Route) {
  return harness({ routes: { [PATH]: route } });
}

function queries(calls: RecordedCall[]): string[] {
  return calls.map((call) => call.url.search);
}

function errorText(response: any): string {
  expect(response.result.isError).toBe(true);
  return response.result.content[0].text;
}

describe("history from a server with the newest-first window", () => {
  test("list_release_history makes one call for exactly the releases it returns, on a deployment over 500 releases", async () => {
    const h = historyHarness(windowServerHistory(releases(1, 620)));
    const response = await h.call("list_release_history", { ...TARGET, limit: 3 });
    expect(response.result.structuredContent.releases.map((r: any) => r.label)).toEqual(["v620", "v619", "v618"]);
    expect(response.result.structuredContent.totalReleases).toBe(620);
    expect(response.result.structuredContent.truncated).toBe(false);
    expect(queries(h.calls)).toEqual(["?order=desc&limit=3"]);
    const defaults = await h.call("list_release_history", TARGET, 2);
    expect(defaults.result.structuredContent.releases).toHaveLength(10);
    expect(queries(h.calls).slice(1)).toEqual(["?order=desc&limit=10"]);
  });

  test("an empty deployment answers in one call", async () => {
    const h = historyHarness(windowServerHistory([]));
    const list = await h.call("list_release_history", TARGET);
    expect(list.result.structuredContent).toMatchObject({ releases: [], totalReleases: 0 });
    const preview = await h.call("preview_rollback", { ...TARGET, targetRelease: "v1" });
    expect(preview.result.structuredContent.refusal.code).toBe("rollback_no_releases");
    expect(h.calls).toHaveLength(2);
  });

  test("preview_rollback without a target makes one call on a deployment over 500 releases", async () => {
    const h = historyHarness(windowServerHistory(releases(1, 620)));
    const preview = (await h.call("preview_rollback", TARGET)).result.structuredContent;
    expect(preview.outcome).toBe("would_roll_back");
    expect(preview.currentRelease.label).toBe("v620");
    expect(preview.targetRelease.label).toBe("v619");
    expect(queries(h.calls)).toEqual(["?order=desc&limit=2"]);
  });

  test("preview_rollback of the only release is refused in one call", async () => {
    const h = historyHarness(windowServerHistory([pkg("v1")]));
    const preview = (await h.call("preview_rollback", TARGET)).result.structuredContent;
    expect(preview.refusal.code).toBe("rollback_no_prior_releases");
    expect(h.calls).toHaveLength(1);
  });

  test("a named target among the newest 100 takes one call", async () => {
    const h = historyHarness(windowServerHistory(releases(1, 620)));
    const preview = (await h.call("preview_rollback", { ...TARGET, targetRelease: "v521" })).result.structuredContent;
    expect(preview.targetRelease.label).toBe("v521");
    expect(preview.currentRelease.label).toBe("v620");
    expect(queries(h.calls)).toEqual(["?order=desc&limit=100"]);
  });

  test("an older named target is read from the page that can hold it, over and under 500 releases", async () => {
    for (const [total, target, page] of [
      [620, "v520", 2],
      [620, "v501", 2],
      [620, "v500", 1],
      [620, "v1", 1],
      [300, "v200", 1],
      [1201, "v700", 2],
    ] as Array<[number, string, number]>) {
      const h = historyHarness(windowServerHistory(releases(1, total)));
      const preview = (await h.call("preview_rollback", { ...TARGET, targetRelease: target })).result.structuredContent;
      expect(preview.outcome).toBe("would_roll_back");
      expect(preview.targetRelease.label).toBe(target);
      expect(preview.currentRelease.label).toBe(`v${total}`);
      expect(queries(h.calls)).toEqual(["?order=desc&limit=100", `?page=${page}&size=500`]);
    }
  });

  test("a target that removed releases moved to the previous page takes the third call", async () => {
    const history = releases(1, 1200).filter((release) => !["v10", "v20"].includes(release.label as string));
    const h = historyHarness(windowServerHistory(history));
    const preview = (await h.call("preview_rollback", { ...TARGET, targetRelease: "v502" })).result.structuredContent;
    expect(preview.targetRelease.label).toBe("v502");
    expect(queries(h.calls)).toEqual(["?order=desc&limit=100", "?page=2&size=500", "?page=1&size=500"]);
  });

  test("a label far above the length of the history starts at the last page", async () => {
    const h = historyHarness(windowServerHistory([...releases(1, 1), ...releases(1500, 2000)]));
    const preview = (await h.call("preview_rollback", { ...TARGET, targetRelease: "v1700" })).result.structuredContent;
    expect(preview.targetRelease.label).toBe("v1700");
    expect(queries(h.calls)).toEqual(["?order=desc&limit=100", "?page=2&size=500", "?page=1&size=500"]);
  });

  test("a target further back than three calls reach is a tool error that does not call it missing", async () => {
    const h = historyHarness(windowServerHistory([...releases(1, 1), ...releases(1500, 3200)]));
    const response = await h.call("preview_rollback", { ...TARGET, targetRelease: "v1700" });
    expect(errorText(response)).toBe(
      "This server could not locate the target release in this deployment's history. Use the dashboard or aether deployment history to check it."
    );
    expect(h.calls).toHaveLength(3);
  });

  test("a target the deployment cannot hold is not found without another call", async () => {
    const history = releases(1, 620).filter((release) => release.label !== "v600");
    for (const target of ["v600", "v9999", "12", "V12", "v0", "v012", "latest", `v${"9".repeat(40)}`]) {
      const h = historyHarness(windowServerHistory(history));
      const preview = (await h.call("preview_rollback", { ...TARGET, targetRelease: target })).result.structuredContent;
      expect(preview.refusal.code).toBe("rollback_target_not_found");
      expect(h.calls).toHaveLength(1);
    }
  });

  test("a removed old target is not found after reading the page that would hold it", async () => {
    const history = releases(1, 620).filter((release) => release.label !== "v40");
    const h = historyHarness(windowServerHistory(history));
    const preview = (await h.call("preview_rollback", { ...TARGET, targetRelease: "v40" })).result.structuredContent;
    expect(preview.refusal.code).toBe("rollback_target_not_found");
    expect(preview.currentRelease.label).toBe("v620");
    expect(queries(h.calls)).toEqual(["?order=desc&limit=100", "?page=1&size=500"]);
    const oldest = historyHarness(windowServerHistory(releases(5, 700)));
    const missing = (await oldest.call("preview_rollback", { ...TARGET, targetRelease: "v2" })).result.structuredContent;
    expect(missing.refusal.code).toBe("rollback_target_not_found");
    expect(oldest.calls).toHaveLength(2);
  });

  test("a stated order other than the requested one is refused with fixed wording", async () => {
    for (const order of ["asc", "DESC", "", null, 5, ["desc"]]) {
      for (const tool of ["list_release_history", "preview_rollback"]) {
        const h = historyHarness(() => jsonResponse(200, { history: [pkg("v1")], meta: { order, limit: 10, totalItems: 1 } }));
        expect(errorText(await h.call(tool, TARGET))).toBe(
          "The Aether API stated another history order than the newest-first one this server asked for. Use the dashboard or aether deployment history for this deployment."
        );
        expect(h.calls).toHaveLength(1);
      }
    }
  });

  test("a window that does not match what it states is refused rather than read as the newest releases", async () => {
    const meta = { order: "desc", limit: 10, totalItems: 3 };
    const cases: Array<[unknown, Record<string, unknown>, RegExp]> = [
      [[pkg("v3"), pkg("v2")], meta, /returned part of the history/],
      [[pkg("v4"), pkg("v3"), pkg("v2"), pkg("v1")], meta, /returned part of the history/],
      ["nope", meta, /returned part of the history/],
      [[pkg("v1"), pkg("v2"), pkg("v3")], meta, /in an order this server does not expect/],
      [[pkg("v3"), pkg("v3"), pkg("v2")], meta, /in an order this server does not expect/],
      [[pkg("v3"), pkg("beta"), pkg("v1")], meta, /in an order this server does not expect/],
      [[], { ...meta, totalItems: "3" }, /history this server cannot read/],
      [[], { ...meta, totalItems: -1 }, /history this server cannot read/],
      [[], { order: "desc", limit: 10 }, /history this server cannot read/],
    ];
    for (const [history, statedMeta, wording] of cases) {
      const h = historyHarness(() => jsonResponse(200, { history, meta: statedMeta }));
      expect(errorText(await h.call("list_release_history", TARGET))).toMatch(wording);
      expect(h.calls).toHaveLength(1);
    }
  });

  test("a page that does not match the window is refused", async () => {
    const history = releases(1, 620);
    const serve = windowServerHistory(history) as (url: URL, init: RequestInit) => Response;
    const pages: Array<[Record<string, unknown>, RegExp]> = [
      [{ history: history.slice(0, 500), meta: { totalItems: 621 } }, /landed while the history was being read/],
      [{ history: history.slice(0, 500) }, /landed while the history was being read/],
      [{ history: history.slice(0, 499), meta: { totalItems: 620 } }, /returned part of the history/],
      [{ history: history.slice(0, 500).reverse(), meta: { totalItems: 620 } }, /in an order this server does not expect/],
    ];
    for (const [page, wording] of pages) {
      const h = historyHarness((url, init) => (url.searchParams.has("page") ? jsonResponse(200, page) : serve(url, init)));
      expect(errorText(await h.call("preview_rollback", { ...TARGET, targetRelease: "v40" }))).toMatch(wording);
    }
  });

  test("only GET requests leave, at most three per call", async () => {
    const h = historyHarness(windowServerHistory(releases(1, 620)));
    await h.call("preview_rollback", { ...TARGET, targetRelease: "v40" });
    expect(h.calls.every((call) => call.init.method === "GET")).toBe(true);
    expect(h.calls.length).toBeLessThanOrEqual(3);
  });
});

describe("history from a server without the window", () => {
  test("list_release_history falls back to the two-call read and returns newest first", async () => {
    const h = historyHarness(olderServerHistory(releases(1, 12)));
    const response = await h.call("list_release_history", { ...TARGET, limit: 3 });
    expect(response.result.structuredContent.releases.map((r: any) => r.label)).toEqual(["v12", "v11", "v10"]);
    expect(response.result.structuredContent.totalReleases).toBe(12);
    expect(queries(h.calls)).toEqual(["?order=desc&limit=3", "?page=1&size=1", "?page=1&size=12"]);
    const defaults = await h.call("list_release_history", TARGET, 2);
    expect(defaults.result.structuredContent.releases).toHaveLength(10);
  });

  test("preview_rollback falls back too, with a named target anywhere in the history", async () => {
    const h = historyHarness(olderServerHistory(releases(1, 300)));
    const preview = (await h.call("preview_rollback", { ...TARGET, targetRelease: "v7" })).result.structuredContent;
    expect(preview.targetRelease.label).toBe("v7");
    expect(preview.currentRelease.label).toBe("v300");
    expect(queries(h.calls)).toEqual(["?order=desc&limit=100", "?page=1&size=1", "?page=1&size=300"]);
    const missing = (await h.call("preview_rollback", { ...TARGET, targetRelease: "v999" }, 2)).result.structuredContent;
    expect(missing.refusal.code).toBe("rollback_target_not_found");
    const plain = (await h.call("preview_rollback", TARGET, 3)).result.structuredContent;
    expect(plain.targetRelease.label).toBe("v299");
  });

  test("a history of one release takes one page call", async () => {
    const h = historyHarness(olderServerHistory([pkg("v1")]));
    const response = await h.call("list_release_history", TARGET);
    expect(response.result.structuredContent.releases.map((r: any) => r.label)).toEqual(["v1"]);
    expect(queries(h.calls)).toEqual(["?order=desc&limit=10", "?page=1&size=1"]);
  });

  test("more than 500 releases stay refused", async () => {
    for (const tool of ["list_release_history", "preview_rollback"]) {
      const h = historyHarness(olderServerHistory(releases(1, 501)));
      expect(errorText(await h.call(tool, TARGET))).toMatch(/has 501 releases; this server reads deployments of at most 500/);
      expect(queries(h.calls)).toEqual([expect.stringMatching(/^\?order=desc&limit=\d+$/), "?page=1&size=1"]);
    }
  });

  test("a history page shorter than its total is refused rather than read as the newest releases", async () => {
    const history = releases(1, 30);
    for (const tool of ["list_release_history", "preview_rollback"]) {
      const h = historyHarness((url) => {
        if (!url.searchParams.has("page")) return jsonResponse(200, { history });
        const size = Math.min(Number(url.searchParams.get("size")), 20);
        return jsonResponse(200, { history: history.slice(0, size), meta: { totalItems: history.length } });
      });
      expect(errorText(await h.call(tool, TARGET))).toMatch(/returned part of the history/);
    }
  });

  test("history that changes between the two reads is refused", async () => {
    const h = historyHarness((url) => {
      const size = Number(url.searchParams.get("size"));
      if (!url.searchParams.has("page")) return jsonResponse(200, { history: releases(1, 2) });
      return jsonResponse(200, { history: releases(1, 3).slice(0, size), meta: { totalItems: size === 1 ? 2 : 3 } });
    });
    expect(errorText(await h.call("preview_rollback", TARGET))).toMatch(/landed while the history was being read/);
  });

  test("a history the server returns newest first is refused rather than read backwards", async () => {
    for (const tool of ["list_release_history", "preview_rollback"]) {
      const h = historyHarness(olderServerHistory([pkg("v3"), pkg("v2"), pkg("v1")]));
      expect(errorText(await h.call(tool, TARGET))).toMatch(/in an order this server does not expect/);
    }
  });

  test("an unreadable history total is a tool error", async () => {
    const h = historyHarness({ history: [], meta: { totalItems: "many" } });
    expect(errorText(await h.call("list_release_history", TARGET))).toBe(
      "The Aether API answered with a history this server cannot read."
    );
  });
});
