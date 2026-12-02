import { Database } from "bun:sqlite";
import type { SessionMeta } from "./types.ts";

const SQL_CHUNK_SIZE = 500;

/**
 * Split an array into chunks of at most SQL_CHUNK_SIZE.
 * Used to avoid SQLite SQLITE_LIMIT_VARIABLE_NUMBER on large IN(...) lists.
 */
function chunks<T>(arr: T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i += SQL_CHUNK_SIZE) {
    result.push(arr.slice(i, i + SQL_CHUNK_SIZE));
  }
  return result;
}

/**
 * SQL expression that yields a clean, groupable model name.
 *
 * The `session.model` column may hold either:
 *   - a serialized JSON object, e.g. {"id":"claude-opus-4-8","providerID":"anthropic","variant":"xhigh"}
 *   - a plain string, e.g. "anthropic/claude-sonnet-4-5"
 *
 * For the JSON shape, we use the `id` and append the `variant` in parentheses when it
 * is present and not "default" — e.g. "claude-opus-4-8 (xhigh)". The "default" variant
 * and missing variants render as the bare model id, so they collapse into one group.
 * Plain-string models fall through to their raw value.
 */
const MODEL_NAME_SQL = `
  CASE
    WHEN model IS NOT NULL AND json_valid(model) AND json_extract(model, '$.id') IS NOT NULL THEN
      json_extract(model, '$.id') ||
      CASE
        WHEN json_extract(model, '$.variant') IS NOT NULL
         AND json_extract(model, '$.variant') != 'default'
        THEN ' (' || json_extract(model, '$.variant') || ')'
        ELSE ''
      END
    ELSE COALESCE(model, 'unknown')
  END`;

/** Which OpenCode release wrote the sessions to analyze. */
export type Store = "opencode1" | "opencode2";

const openCode2Layouts = new WeakMap<Database, "inline" | "split">();

export function hasOpenCode2SessionParts(db: Database): boolean {
  return openCode2Layouts.get(db) === "split";
}

export function openDb(path: string, store: Store = "opencode1"): Database {
  const db = new Database(path, { readonly: true });
  if (store === "opencode2") exposeOpenCode2Tables(db);
  return db;
}

/**
 * OpenCode 2 keeps sessions in session_v2 and messages as typed JSON in
 * session_message, with assistant parts in session_part or an inline content
 * array. Temp views with the OpenCode 1 names (`session`,
 * `message`, `part`) shadow the main tables for this connection, so every
 * query in this module reads OpenCode 2 history unchanged. Temp objects live
 * outside the read-only main database.
 */
export function exposeOpenCode2Tables(db: Database): void {
  const hasSessionParts =
    db
      .query(`SELECT 1 FROM main.sqlite_schema
    WHERE type = 'table' AND name = 'session_part'`)
      .get() !== null;
  db.run(`
    CREATE TEMP VIEW session AS
    SELECT id, parent_id, title, directory, agent, model, cost,
      tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
      time_created, time_updated
    FROM main.session_v2
  `);
  db.run(`
    CREATE TEMP VIEW message AS
    SELECT id, session_id, time_created,
      json_object(
        'role', type,
        'agent', json_extract(data, '$.agent'),
        'modelID', json_extract(data, '$.model.id')
      ) AS data
    FROM main.session_message
    WHERE type IN ('user', 'assistant')
  `);
  db.run(`
    CREATE TEMP VIEW part AS
    SELECT id AS message_id, session_id, seq, 0 AS source_order, 0 AS position,
      json_object('type', 'text', 'text', json_extract(data, '$.text')) AS data
    FROM main.session_message
    WHERE type = 'user'
    UNION ALL
    SELECT message_id, session_id, seq, source_order, position,
      CASE json_extract(content, '$.type')
        WHEN 'tool' THEN json_object(
          'type', 'tool',
          'tool', json_extract(content, '$.name'),
          'state', json(json_extract(content, '$.state'))
        )
        ELSE json_object('type', json_extract(content, '$.type'), 'text', json_extract(content, '$.text'))
      END AS data
    FROM (
      SELECT m.id AS message_id, m.session_id, m.seq,
        1 AS source_order, CAST(c.key AS INTEGER) AS position, c.value AS content
      FROM main.session_message m, json_each(m.data, '$.content') c
      WHERE m.type = 'assistant'
      ${
        hasSessionParts
          ? `
      UNION ALL
      SELECT p.message_id, p.session_id, m.seq, 0, p.ordinal, p.data
      FROM main.session_part p
      JOIN main.session_message m ON p.message_id = m.id AND p.session_id = m.session_id
      WHERE m.type = 'assistant'
      `
          : ""
      }
    )
  `);
  openCode2Layouts.set(db, hasSessionParts ? "split" : "inline");
}

export function resolveDbPath(stateDir?: string): string {
  if (process.env.OPENCODE_DB) return process.env.OPENCODE_DB;
  if (stateDir) return `${stateDir}/opencode.db`;
  const xdg = process.env.XDG_DATA_HOME ?? `${process.env.HOME}/.local/share`;
  return `${xdg}/opencode/opencode.db`;
}

export function listSessionIds(db: Database, since: number): string[] {
  const rows = db
    .query<{ id: string }, [number]>(`
    SELECT id FROM session
    WHERE parent_id IS NULL
      AND title NOT LIKE '[insights]%'
      AND time_created >= ?
    ORDER BY time_created DESC
  `)
    .all(since);
  return rows.map((r) => r.id);
}

export function listSessionIdsWithDir(
  db: Database,
  since: number,
): Array<{ id: string; directory: string }> {
  return db
    .query<{ id: string; directory: string }, [number]>(`
    SELECT id, directory
    FROM session
    WHERE parent_id IS NULL
      AND title NOT LIKE '[insights]%'
      AND time_created >= ?
    ORDER BY time_created DESC
  `)
    .all(since);
}

export interface TokenTotals {
  totalCost: number;
  totalTokensInput: number;
  totalTokensOutput: number;
  totalTokensReasoning: number;
  totalTokensCacheRead: number;
  totalTokensCacheWrite: number;
  totalTokens: number;
  totalMessages: number;
}

export function getTokenTotals(db: Database, sessionIds: string[]): TokenTotals {
  if (sessionIds.length === 0) {
    return {
      totalCost: 0,
      totalTokensInput: 0,
      totalTokensOutput: 0,
      totalTokensReasoning: 0,
      totalTokensCacheRead: 0,
      totalTokensCacheWrite: 0,
      totalTokens: 0,
      totalMessages: 0,
    };
  }

  let totalCost = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalTokensSum = 0;
  let totalMessages = 0;

  for (const chunk of chunks(sessionIds)) {
    const placeholders = chunk.map(() => "?").join(",");
    const row = db
      .query<
        {
          cost: number;
          input: number;
          output: number;
          reasoning: number;
          cache_read: number;
          cache_write: number;
          total: number;
        },
        string[]
      >(`
      SELECT
        SUM(cost) as cost,
        SUM(tokens_input) as input,
        SUM(tokens_output) as output,
        SUM(tokens_reasoning) as reasoning,
        SUM(tokens_cache_read) as cache_read,
        SUM(tokens_cache_write) as cache_write,
        -- cache_write excluded: it's billed separately and inflates perceived usage
        SUM(tokens_input + tokens_output + tokens_reasoning + tokens_cache_read) as total
      FROM session WHERE id IN (${placeholders})
    `)
      .get(...chunk);
    const msgRow = db
      .query<{ cnt: number }, string[]>(`
      SELECT COUNT(*) as cnt FROM message WHERE session_id IN (${placeholders})
    `)
      .get(...chunk);
    totalCost += row?.cost ?? 0;
    totalInput += row?.input ?? 0;
    totalOutput += row?.output ?? 0;
    totalReasoning += row?.reasoning ?? 0;
    totalCacheRead += row?.cache_read ?? 0;
    totalCacheWrite += row?.cache_write ?? 0;
    totalTokensSum += row?.total ?? 0;
    totalMessages += msgRow?.cnt ?? 0;
  }

  return {
    totalCost,
    totalTokensInput: totalInput,
    totalTokensOutput: totalOutput,
    totalTokensReasoning: totalReasoning,
    totalTokensCacheRead: totalCacheRead,
    totalTokensCacheWrite: totalCacheWrite,
    totalTokens: totalTokensSum,
    totalMessages,
  };
}

export interface AgentModelRow {
  agent: string;
  model: string;
  sessions: number;
  cost: number;
  tokens: number;
}

export function getByAgentModel(db: Database, sessionIds: string[]): AgentModelRow[] {
  if (sessionIds.length === 0) return [];
  const rawRows = chunks(sessionIds).flatMap((chunk) => {
    const placeholders = chunk.map(() => "?").join(",");
    return db
      .query<AgentModelRow, string[]>(`
      SELECT
        COALESCE(agent, 'unknown') as agent,
        ${MODEL_NAME_SQL} as model,
        COUNT(*) as sessions,
        SUM(cost) as cost,
        -- cache_write intentionally excluded (see getTokenTotals)
        SUM(tokens_input + tokens_output + tokens_reasoning + tokens_cache_read) as tokens
      FROM session
      WHERE id IN (${placeholders})
      GROUP BY agent, model
    `)
      .all(...chunk);
  });
  // Merge (agent, model) groups across chunks.
  const map = new Map<string, AgentModelRow>();
  for (const r of rawRows) {
    const key = `${r.agent}::${r.model}`;
    const existing = map.get(key);
    if (existing) {
      existing.sessions += r.sessions;
      existing.cost += r.cost;
      existing.tokens += r.tokens;
    } else {
      map.set(key, { ...r });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.cost - a.cost);
}

export interface ToolErrorRateRow {
  tool: string;
  totalCalls: number;
  errorCalls: number;
  errorRate: number;
}

export function getToolErrorRates(db: Database, sessionIds: string[]): ToolErrorRateRow[] {
  if (sessionIds.length === 0) return [];
  const rawRows = chunks(sessionIds).flatMap((chunk) => {
    const placeholders = chunk.map(() => "?").join(",");
    return db
      .query<{ tool: string; total: number; errors: number }, string[]>(`
      SELECT
        json_extract(data, '$.tool') as tool,
        COUNT(*) as total,
        SUM(CASE WHEN json_extract(data, '$.state.status') = 'error' THEN 1 ELSE 0 END) as errors
      FROM part
      WHERE session_id IN (${placeholders})
        AND json_extract(data, '$.type') = 'tool'
        AND json_extract(data, '$.tool') IS NOT NULL
      GROUP BY tool
      ORDER BY total DESC
    `)
      .all(...chunk);
  });
  // Merge counts across chunks
  const map = new Map<string, { total: number; errors: number }>();
  for (const r of rawRows) {
    const existing = map.get(r.tool) ?? { total: 0, errors: 0 };
    map.set(r.tool, { total: existing.total + r.total, errors: existing.errors + r.errors });
  }
  return Array.from(map.entries())
    .sort(([, a], [, b]) => b.total - a.total)
    .map(([tool, { total, errors }]) => ({
      tool,
      totalCalls: total,
      errorCalls: errors,
      errorRate: total > 0 ? errors / total : 0,
    }));
}

export interface CacheEfficiencyRow {
  model: string;
  cacheRatio: number;
}

export function getCacheEfficiency(db: Database, sessionIds: string[]): CacheEfficiencyRow[] {
  if (sessionIds.length === 0) return [];
  const rawRows = chunks(sessionIds).flatMap((chunk) => {
    const placeholders = chunk.map(() => "?").join(",");
    return db
      .query<{ model: string; cache_read: number; input: number }, string[]>(`
      SELECT
        ${MODEL_NAME_SQL} as model,
        SUM(tokens_cache_read) as cache_read,
        SUM(tokens_input) as input
      FROM session
      WHERE id IN (${placeholders})
      GROUP BY model
    `)
      .all(...chunk);
  });
  // Merge sums across chunks
  const map = new Map<string, { cache_read: number; input: number }>();
  for (const r of rawRows) {
    const existing = map.get(r.model) ?? { cache_read: 0, input: 0 };
    map.set(r.model, {
      cache_read: existing.cache_read + r.cache_read,
      input: existing.input + r.input,
    });
  }
  return Array.from(map.entries()).map(([model, { cache_read, input }]) => ({
    model,
    cacheRatio: input + cache_read > 0 ? cache_read / (input + cache_read) : 0,
  }));
}

export interface CostPerMTokRow {
  model: string;
  costPerMTok: number;
}

export function getCostPerMTok(db: Database, sessionIds: string[]): CostPerMTokRow[] {
  if (sessionIds.length === 0) return [];
  const rawRows = chunks(sessionIds).flatMap((chunk) => {
    const placeholders = chunk.map(() => "?").join(",");
    return db
      .query<{ model: string; cost: number; tokens: number }, string[]>(`
      SELECT
        ${MODEL_NAME_SQL} as model,
        SUM(cost) as cost,
        -- cache_write intentionally excluded (see getTokenTotals)
        SUM(tokens_input + tokens_output + tokens_reasoning + tokens_cache_read) as tokens
      FROM session
      WHERE id IN (${placeholders})
      GROUP BY model
      HAVING tokens > 0
    `)
      .all(...chunk);
  });
  // Merge sums across chunks, then compute ratio
  const map = new Map<string, { cost: number; tokens: number }>();
  for (const r of rawRows) {
    const existing = map.get(r.model) ?? { cost: 0, tokens: 0 };
    map.set(r.model, { cost: existing.cost + r.cost, tokens: existing.tokens + r.tokens });
  }
  return Array.from(map.entries())
    .filter(([, { tokens }]) => tokens > 0)
    .map(([model, { cost, tokens }]) => ({
      model,
      costPerMTok: (cost / tokens) * 1_000_000,
    }));
}

export interface AgentDelegationRow {
  parentAgent: string;
  childAgent: string;
  count: number;
}

export function getAgentDelegation(db: Database, sessionIds: string[]): AgentDelegationRow[] {
  if (sessionIds.length === 0) return [];

  const countMap = new Map<string, { parentAgent: string; childAgent: string; count: number }>();

  for (const chunk of chunks(sessionIds)) {
    const placeholders = chunk.map(() => "?").join(",");
    // Query by parent.id: finds all child (sub-agent) sessions of the root sessions in sessionIds.
    // Using parent.id IN (...) avoids double-counting across chunks — each root session
    // is in exactly one chunk, and its children are always found via the JOIN.
    const rows = db
      .query<AgentDelegationRow, string[]>(
        `
        SELECT
          COALESCE(parent.agent, 'unknown') as parentAgent,
          COALESCE(child.agent, 'unknown') as childAgent,
          COUNT(*) as count
        FROM session child
        JOIN session parent ON child.parent_id = parent.id
        WHERE parent.id IN (${placeholders})
        GROUP BY parentAgent, childAgent
        `,
      )
      .all(...chunk);

    for (const r of rows) {
      const key = `${r.parentAgent}::${r.childAgent}`;
      const existing = countMap.get(key);
      if (existing) {
        existing.count += r.count;
      } else {
        countMap.set(key, { parentAgent: r.parentAgent, childAgent: r.childAgent, count: r.count });
      }
    }
  }

  return Array.from(countMap.values()).sort((a, b) => b.count - a.count);
}

export interface PartWithRole {
  partData: string;
  role: string;
}

export function getPartsWithMessages(db: Database, sessionId: string): PartWithRole[] {
  const order = openCode2Layouts.has(db)
    ? "p.seq ASC, p.source_order ASC, p.position ASC"
    : "p.time_created ASC, p.id ASC";
  // The redundant p.session_id filter lets SQLite narrow the OpenCode 2 part view
  // before the join; without it the view is built for the whole database (~minutes).
  return db
    .query<PartWithRole, [string, string]>(`
    SELECT p.data as partData, json_extract(m.data, '$.role') as role
    FROM part p
    JOIN message m ON p.message_id = m.id
    WHERE m.session_id = ? AND p.session_id = ?
    ORDER BY ${order}
  `)
    .all(sessionId, sessionId);
}

export function getSessionDateRange(
  db: Database,
  sessionIds: string[],
): { from: number; to: number } {
  if (sessionIds.length === 0) return { from: 0, to: 0 };
  let from = Number.POSITIVE_INFINITY;
  let to = 0;
  for (const chunk of chunks(sessionIds)) {
    const placeholders = chunk.map(() => "?").join(",");
    const row = db
      .query<{ from_ts: number; to_ts: number }, string[]>(
        `SELECT MIN(time_created) as from_ts, MAX(time_created) as to_ts FROM session WHERE id IN (${placeholders})`,
      )
      .get(...chunk);
    if (row) {
      if (row.from_ts < from) from = row.from_ts;
      if (row.to_ts > to) to = row.to_ts;
    }
  }
  return { from: from === Number.POSITIVE_INFINITY ? 0 : from, to };
}

export function getSessionMeta(db: Database, sessionId: string): SessionMeta | null {
  const session = db
    .query<
      {
        id: string;
        title: string;
        directory: string | null;
        parent_id: string | null;
        time_created: number;
        time_updated: number;
        cost: number;
        tokens_input: number;
        tokens_output: number;
        tokens_reasoning: number;
        tokens_cache_read: number;
        tokens_cache_write: number;
      },
      [string]
    >(`
    SELECT id, title, directory, parent_id, time_created, time_updated,
      cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
    FROM session WHERE id = ?
  `)
    .get(sessionId);

  if (!session) return null;

  const msgCounts = db
    .query<{ role: string; cnt: number }, [string]>(`
    SELECT json_extract(data, '$.role') as role, COUNT(*) as cnt
    FROM message WHERE session_id = ? GROUP BY role
  `)
    .all(sessionId);

  const userMsgCount = msgCounts.find((r) => r.role === "user")?.cnt ?? 0;
  const assistantMsgCount = msgCounts.find((r) => r.role === "assistant")?.cnt ?? 0;

  const toolRows = db
    .query<{ tool: string; cnt: number }, [string]>(`
    SELECT json_extract(data, '$.tool') as tool, COUNT(*) as cnt
    FROM part WHERE session_id = ?
      AND json_extract(data, '$.type') = 'tool'
      AND json_extract(data, '$.tool') IS NOT NULL
    GROUP BY tool
  `)
    .all(sessionId);
  const toolCounts: Record<string, number> = {};
  for (const r of toolRows) toolCounts[r.tool] = r.cnt;

  const agentRows = db
    .query<{ agent: string; cnt: number }, [string]>(`
    SELECT COALESCE(json_extract(data, '$.agent'), 'unknown') as agent, COUNT(*) as cnt
    FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'
    GROUP BY agent
  `)
    .all(sessionId);
  const agentCounts: Record<string, number> = {};
  for (const r of agentRows) agentCounts[r.agent] = r.cnt;

  const modelRows = db
    .query<{ model: string; cnt: number }, [string]>(`
    SELECT COALESCE(json_extract(data, '$.modelID'), 'unknown') as model, COUNT(*) as cnt
    FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'
    GROUP BY model
  `)
    .all(sessionId);
  const modelCounts: Record<string, number> = {};
  for (const r of modelRows) modelCounts[r.model] = r.cnt;

  return {
    id: session.id,
    title: session.title,
    projectDir: session.directory,
    parentId: session.parent_id,
    durationMinutes: (session.time_updated - session.time_created) / 60000,
    userMsgCount,
    assistantMsgCount,
    inputTokens: session.tokens_input,
    outputTokens: session.tokens_output,
    reasoningTokens: session.tokens_reasoning,
    cacheReadTokens: session.tokens_cache_read,
    cacheWriteTokens: session.tokens_cache_write,
    totalTokens:
      session.tokens_input +
      session.tokens_output +
      session.tokens_reasoning +
      session.tokens_cache_read,
    cost: session.cost,
    toolCounts,
    agentCounts,
    modelCounts,
    startTime: session.time_created,
    endTime: session.time_updated,
  };
}
