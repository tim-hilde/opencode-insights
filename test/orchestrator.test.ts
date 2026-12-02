import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FACET_CACHE_VERSION, FacetCache } from "../src/cache.ts";
import type { LlmClient } from "../src/llm.ts";
import { runInsights } from "../src/orchestrator.ts";
import { type AggregatedStats, DEFAULT_MODEL } from "../src/types.ts";
import { createFixtureDbV2, createSessionPartTable, createSplitFixtureDbV2 } from "./fixture-v2.ts";

const minimalFacet = {
  underlying_goal: "test",
  goal_categories: {},
  outcome: "done",
  satisfaction: {},
  friction_counts: {},
  friction_detail: "",
  primary_success: "ok",
  brief_summary: "test session",
};

const minimalAtAGlance = {
  whats_working: "working",
  whats_hindering: "hindering",
  quick_wins: "wins",
  ambitious_workflows: "ambitious",
};

const legacyFacet = {
  sessionId: "s1",
  underlyingGoal: "test",
  goalCategories: {},
  outcome: "done",
  satisfaction: {},
  frictionCounts: {},
  frictionDetail: "",
  primarySuccess: "ok",
  briefSummary: "summary from the old cache",
};

function makeFacetClient(prompts: string[]) {
  return {
    generate: {
      async text({ prompt }: { prompt: string }) {
        if (prompt.includes('"underlying_goal"')) {
          prompts.push(prompt);
          return { text: JSON.stringify(minimalFacet) };
        }
        return { text: JSON.stringify(minimalAtAGlance) };
      },
    },
  };
}

function cacheTestConfig(dir: string) {
  return {
    model: DEFAULT_MODEL,
    days: 30,
    force: false,
    concurrency: 1,
    maxSessions: 1,
    projectOnly: true,
    output: join(dir, "out.html"),
  };
}

function makeClient(): LlmClient {
  let callN = 0;
  return {
    session: {
      async create() {
        return { data: { id: `s${callN}` } };
      },
      async prompt() {
        callN++;
        // Alternate between facet and at-a-glance JSON
        if (callN <= 2)
          return {
            data: { info: {}, parts: [{ type: "text", text: JSON.stringify(minimalFacet) }] },
          };
        if (callN > 8)
          return {
            data: { info: {}, parts: [{ type: "text", text: JSON.stringify(minimalAtAGlance) }] },
          };
        return {
          data: { info: {}, parts: [{ type: "text", text: JSON.stringify({ result: "ok" }) }] },
        };
      },
      async delete() {
        return { data: {} };
      },
    },
  };
}

function makeTwoSessionDb(dbPath: string, now: number): void {
  const { Database } = require("bun:sqlite");
  const setupDb = new Database(dbPath);
  setupDb.run(`CREATE TABLE session (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'p1', parent_id TEXT,
    directory TEXT NOT NULL DEFAULT '/test', title TEXT NOT NULL, version TEXT NOT NULL DEFAULT '1',
    slug TEXT NOT NULL DEFAULT 's', time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
    agent TEXT, model TEXT, cost REAL NOT NULL DEFAULT 0,
    tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
    tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0,
    tokens_cache_write INTEGER NOT NULL DEFAULT 0, metadata TEXT
  )`);
  setupDb.run(
    "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
  );
  setupDb.run(
    "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
  );
  setupDb.run(
    `INSERT INTO session VALUES ('s1','p1',NULL,'/test','Fix bug','1','s1',${now - 86400000},${now - 86400000},'build','claude-sonnet',0.05,1000,500,0,0,0,NULL)`,
  );
  setupDb.run(
    `INSERT INTO session VALUES ('s2','p1',NULL,'/test','Add feature','1','s2',${now - 86400000 * 2},${now - 86400000 * 2},'explore','claude-sonnet',0.03,800,400,0,0,0,NULL)`,
  );
  setupDb.close();
}

describe("runInsights", () => {
  it("produces HTML and JSON output files", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "insights-test-"));
    try {
      const dbPath = join(tmpDir, "test.db");

      const { Database } = await import("bun:sqlite");
      const setupDb = new Database(dbPath);
      setupDb.run(`CREATE TABLE session (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'p1', parent_id TEXT,
        directory TEXT NOT NULL DEFAULT '/test', title TEXT NOT NULL, version TEXT NOT NULL DEFAULT '1',
        slug TEXT NOT NULL DEFAULT 's', time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
        agent TEXT, model TEXT, cost REAL NOT NULL DEFAULT 0,
        tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
        tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0,
        tokens_cache_write INTEGER NOT NULL DEFAULT 0, metadata TEXT
      )`);
      setupDb.run(
        "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
      );
      setupDb.run(
        "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
      );

      const now = Date.now();
      setupDb.run(
        `INSERT INTO session VALUES ('s1','p1',NULL,'/test','Fix bug','1','s',${now - 86400000},${now - 86400000},'build','claude-sonnet',0.05,1000,500,0,0,0,NULL)`,
      );
      setupDb.run(
        `INSERT INTO session VALUES ('s2','p1',NULL,'/test','Add feature','1','s2',${now - 86400000 * 2},${now - 86400000 * 2},'explore','claude-sonnet',0.03,800,400,0,0,0,NULL)`,
      );
      setupDb.run(
        `INSERT INTO message VALUES ('m1','s1',${now - 86400000},${now - 86400000},'${JSON.stringify({ role: "user", time: { created: now - 86400000 } })}')`,
      );
      setupDb.run(
        `INSERT INTO message VALUES ('m2','s1',${now - 86400000 + 1000},${now - 86400000 + 1000},'${JSON.stringify({ role: "assistant", tokens: { input: 1000, output: 500, total: 1500 }, cost: 0.05 })}')`,
      );
      setupDb.run(
        `INSERT INTO part VALUES ('p1','m2','s1',${now - 86400000},${now - 86400000},'${JSON.stringify({ type: "text", text: "I fixed the bug" })}')`,
      );
      setupDb.close();

      const outputPath = join(tmpDir, "report.html");
      const config = {
        model: DEFAULT_MODEL,
        days: 30,
        force: false,
        concurrency: 2,
        maxSessions: 200,
        projectOnly: false,
        output: outputPath,
      };

      const result = await runInsights({ client: makeClient(), stateDir: tmpDir, dbPath }, config);

      expect(result.reportPath).toBe(outputPath);
      expect(result.jsonPath).toBe(outputPath.replace(".html", ".json"));
      expect(existsSync(result.reportPath)).toBe(true);
      expect(existsSync(result.jsonPath)).toBe(true);

      const html = readFileSync(result.reportPath, "utf-8");
      expect(html.startsWith("<!DOCTYPE html>")).toBe(true);

      const jsonContent = JSON.parse(readFileSync(result.jsonPath, "utf-8"));
      expect(jsonContent.config).toBeDefined();
      expect(jsonContent.stats).toBeDefined();
      expect(jsonContent.generatedAt).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true });
    }
  });

  it("returns session counts and cost", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "insights-test-"));
    try {
      const dbPath = join(tmpDir, "test.db");

      const { Database } = await import("bun:sqlite");
      const setupDb = new Database(dbPath);
      setupDb.run(
        `CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'p1', parent_id TEXT, directory TEXT NOT NULL DEFAULT '/t', title TEXT NOT NULL, version TEXT NOT NULL DEFAULT '1', slug TEXT NOT NULL DEFAULT 's', time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, agent TEXT, model TEXT, cost REAL NOT NULL DEFAULT 0, tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0, tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0, tokens_cache_write INTEGER NOT NULL DEFAULT 0, metadata TEXT)`,
      );
      setupDb.run(
        "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
      );
      setupDb.run(
        "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
      );
      const now = Date.now();
      setupDb.run(
        `INSERT INTO session VALUES ('s1','p1',NULL,'/t','Test','1','s',${now - 86400000},${now - 86400000},'build',NULL,0.05,0,0,0,0,0,NULL)`,
      );
      setupDb.close();

      const outputPath = join(tmpDir, "out.html");
      const result = await runInsights(
        { client: makeClient(), stateDir: tmpDir, dbPath },
        {
          model: DEFAULT_MODEL,
          days: 30,
          force: false,
          concurrency: 2,
          maxSessions: 200,
          projectOnly: false,
          output: outputPath,
        },
      );

      expect(result.sessionCount).toBeGreaterThanOrEqual(0);
      expect(result.totalCost).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(tmpDir, { recursive: true });
    }
  });

  it("jsonPath is always distinct from reportPath when output has no .html extension", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "insights-test-"));
    try {
      const dbPath = join(tmpDir, "test.db");
      const now = Date.now();
      makeTwoSessionDb(dbPath, now);

      const outputPath = join(tmpDir, "report");
      const result = await runInsights(
        { client: makeClient(), stateDir: tmpDir, dbPath },
        {
          model: DEFAULT_MODEL,
          days: 30,
          force: false,
          concurrency: 2,
          maxSessions: 200,
          projectOnly: false,
          output: outputPath,
        },
      );

      expect(result.reportPath).toBe(outputPath);
      expect(result.jsonPath).not.toBe(result.reportPath);
      expect(result.jsonPath).toBe(`${result.reportPath}.json`);
    } finally {
      rmSync(tmpDir, { recursive: true });
    }
  });

  it("analyzedCount reflects actual extracted sessions, not total", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "insights-test-"));
    try {
      const dbPath = join(tmpDir, "test.db");
      const now = Date.now();
      makeTwoSessionDb(dbPath, now);

      // Client that fails on the first prompt call so one facet extraction fails
      let promptCalls = 0;
      const flakeyClient: LlmClient = {
        session: {
          async create() {
            return { data: { id: `s${promptCalls}` } };
          },
          async prompt() {
            promptCalls++;
            if (promptCalls === 1) throw new Error("first extraction fails");
            // Subsequent calls return valid facet/aggregate/at-a-glance JSON
            if (promptCalls <= 3)
              return {
                data: {
                  info: {},
                  parts: [{ type: "text", text: JSON.stringify(minimalFacet) }],
                },
              };
            if (promptCalls > 9)
              return {
                data: {
                  info: {},
                  parts: [{ type: "text", text: JSON.stringify(minimalAtAGlance) }],
                },
              };
            return {
              data: {
                info: {},
                parts: [{ type: "text", text: JSON.stringify({ result: "ok" }) }],
              },
            };
          },
          async delete() {
            return { data: {} };
          },
        },
      };

      const outputPath = join(tmpDir, "out.html");
      const result = await runInsights(
        { client: flakeyClient, stateDir: tmpDir, dbPath },
        {
          model: DEFAULT_MODEL,
          days: 30,
          force: false,
          concurrency: 1,
          maxSessions: 200,
          projectOnly: false,
          output: outputPath,
          maxRetries: 0, // assert a permanently-failing extraction is skipped, not retried
        },
      );

      expect(result.sessionCount).toBe(2);
      expect(result.analyzedCount).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true });
    }
  });
});

describe("runInsights on OpenCode 2", () => {
  it("analyzes the OpenCode 2 store through generate.text", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "insights-v2-"));
    try {
      const dbPath = join(tmpDir, "opencode.db");
      createFixtureDbV2(Date.now(), dbPath).close();
      const prompts: string[] = [];
      const client = {
        generate: {
          async text(input: { prompt: string }) {
            prompts.push(input.prompt);
            const facet = input.prompt.includes("underlying_goal");
            return { text: JSON.stringify(facet ? minimalFacet : minimalAtAGlance) };
          },
        },
      };

      const result = await runInsights(
        { client, stateDir: tmpDir, dbPath, store: "opencode2" },
        {
          model: DEFAULT_MODEL,
          days: 30,
          force: false,
          concurrency: 2,
          maxSessions: 200,
          projectOnly: false,
          output: join(tmpDir, "out.html"),
        },
      );

      expect(result.sessionCount).toBe(4);
      expect(prompts.length).toBeGreaterThan(0);
      expect(existsSync(result.reportPath)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true });
    }
  });

  it("recalculates and reuses split-format facets within the session limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "insights-v2-split-"));
    try {
      const dbPath = join(dir, "opencode.db");
      const db = createSplitFixtureDbV2(Date.now(), dbPath);
      db.run("UPDATE session_v2 SET directory = '/test' WHERE id IN ('split', 's2')");
      db.close();
      const facetsDir = join(dir, "insights", "facets");
      const legacy = new FacetCache(join(facetsDir, FACET_CACHE_VERSION));
      legacy.put("split", { ...legacyFacet, sessionId: "split" });
      const prompts: string[] = [];
      const deps = {
        client: makeFacetClient(prompts),
        stateDir: dir,
        dbPath,
        projectDir: "/test",
        store: "opencode2" as const,
      };
      const config = cacheTestConfig(dir);
      const result = await runInsights(deps, config);
      const report = JSON.parse(readFileSync(result.jsonPath, "utf8"));
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Stored reply.");
      expect(Object.keys(report.facets)).toEqual(["split"]);
      expect(report.facets.split.briefSummary).toBe(minimalFacet.brief_summary);
      const stats: AggregatedStats = report.stats;
      expect(stats.topTools.sort((a, b) => a.tool.localeCompare(b.tool))).toEqual([
        { tool: "check", count: 2 },
        { tool: "read", count: 2 },
      ]);
      expect(stats.toolErrorRates.sort((a, b) => a.tool.localeCompare(b.tool))).toEqual([
        { tool: "check", totalCalls: 2, errorCalls: 1, errorRate: 0.5 },
        { tool: "read", totalCalls: 2, errorCalls: 0, errorRate: 0 },
      ]);

      prompts.length = 0;
      const repeat = await runInsights(deps, config);
      expect(repeat.analyzedCount).toBe(2);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("I analyzed the codebase.");

      const active = new FacetCache(join(facetsDir, `${FACET_CACHE_VERSION}-split`));
      const sentinel = { ...legacyFacet, sessionId: "ineligible" };
      active.put("ineligible", sentinel);
      legacy.put("ineligible", sentinel);
      prompts.length = 0;
      await runInsights(deps, { ...config, force: true });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Stored reply.");
      expect(active.has("ineligible")).toBe(false);
      expect(legacy.get("ineligible")).toEqual(sentinel);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it.each(["empty part table", "no part table", "OpenCode 1"])(
    "selects the cache for %s",
    async (layout) => {
      const dir = mkdtempSync(join(tmpdir(), "insights-cache-layout-"));
      try {
        const dbPath = join(dir, "opencode.db");
        const v1 = layout === "OpenCode 1";
        const hasTable = layout === "empty part table";
        const legacy = new FacetCache(join(dir, "insights", "facets", FACET_CACHE_VERSION));
        legacy.put("s1", legacyFacet);
        if (v1) {
          makeTwoSessionDb(dbPath, Date.now());
          legacy.put("s2", { ...legacyFacet, sessionId: "s2" });
        } else {
          using db = createFixtureDbV2(Date.now(), dbPath);
          db.run("UPDATE session_v2 SET directory = '/test' WHERE id = 's1'");
          if (hasTable) createSessionPartTable(db);
        }

        const prompts: string[] = [];
        const result = await runInsights(
          {
            client: makeFacetClient(prompts),
            stateDir: dir,
            dbPath,
            projectDir: "/test",
            store: v1 ? "opencode1" : "opencode2",
          },
          cacheTestConfig(dir),
        );
        const report = JSON.parse(readFileSync(result.jsonPath, "utf8"));
        expect(report.facets.s1.briefSummary).toBe(
          hasTable ? minimalFacet.brief_summary : legacyFacet.briefSummary,
        );
        expect(prompts).toHaveLength(hasTable ? 1 : 0);
      } finally {
        rmSync(dir, { recursive: true });
      }
    },
  );
});
