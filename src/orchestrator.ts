import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { extractFacets, generateAtAGlance, runAggregateAnalysis } from "./analyze.ts";
import { FACET_CACHE_VERSION, FacetCache } from "./cache.ts";
import { type Store, hasOpenCode2SessionParts, openDb, resolveDbPath } from "./db.ts";
import { aggregateAll, filterSessions } from "./extract.ts";
import type { LlmBackend } from "./llm.ts";
import { generateReport } from "./report.ts";
import type { InsightsConfig } from "./types.ts";

export interface OrchestratorDeps {
  client: LlmBackend;
  stateDir: string;
  dbPath?: string;
  projectDir?: string;
  store?: Store;
}

export interface InsightsResult {
  reportPath: string;
  jsonPath: string;
  atAGlance: Record<string, unknown>;
  sessionCount: number;
  analyzedCount: number;
  totalCost: number;
}

export async function runInsights(
  deps: OrchestratorDeps,
  config: InsightsConfig,
  onProgress?: (phase: string, done?: number, total?: number) => void,
): Promise<InsightsResult> {
  const dbPath = deps.dbPath ?? resolveDbPath(deps.stateDir);
  const db = openDb(dbPath, deps.store);
  try {
    const sessionIds = filterSessions(db, {
      since: Date.now() - config.days * 86400000,
      projectDir: config.projectOnly ? deps.projectDir : undefined,
    });

    const stats = aggregateAll(db, sessionIds);

    const cacheVersion = hasOpenCode2SessionParts(db)
      ? `${FACET_CACHE_VERSION}-split`
      : FACET_CACHE_VERSION;
    const cache = new FacetCache(join(deps.stateDir, "insights", "facets", cacheVersion));
    if (config.force) cache.clear();

    const facets = await extractFacets(db, deps.client, sessionIds, config, cache, (done, total) =>
      onProgress?.("facets", done, total),
    );

    stats.analyzedSessions = facets.size;

    const aggregates = await runAggregateAnalysis(
      facets,
      stats,
      config,
      deps.client,
      (done, total) => onProgress?.("aggregates", done, total),
    );

    onProgress?.("at_a_glance");
    const atAGlance = await generateAtAGlance(aggregates, stats, config, deps.client);

    const insightsJson = {
      generatedAt: new Date().toISOString(),
      config: { model: config.model, days: config.days },
      stats,
      sessionIds,
      facets: Object.fromEntries(facets),
      aggregates,
      atAGlance,
    };

    const html = generateReport(
      { stats, facets, aggregates, atAGlance, config, generatedAt: Date.now() },
      JSON.stringify(insightsJson, null, 2),
    );

    const reportPath = config.output;
    const jsonPath = reportPath.endsWith(".html")
      ? `${reportPath.slice(0, -5)}.json`
      : `${reportPath}.json`;

    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, html, "utf-8");
    writeFileSync(jsonPath, JSON.stringify(insightsJson, null, 2), "utf-8");

    return {
      reportPath,
      jsonPath,
      atAGlance,
      sessionCount: sessionIds.length,
      analyzedCount: facets.size,
      totalCost: stats.totalCost,
    };
  } finally {
    db.close();
  }
}
