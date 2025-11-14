#!/usr/bin/env node
/**
 * DB Analyzer MCP Server
 * 
 * A Model Context Protocol (MCP) server that provides comprehensive SQL Server database 
 * analysis and query capabilities for AI assistants like Claude. This server enables AI 
 * assistants to interact with SQL Server databases through a standardized interface,
 * offering tools for connection management, query execution, schema discovery, and
 * comprehensive database health analysis.
 * 
 * Features:
 * - Connection testing and server information retrieval
 * - Query execution (SELECT queries with optional row limits)
 * - Non-query execution (DDL/DML statements)
 * - Stored procedure execution with typed parameters
 * - Database, schema, and table listing
 * - Column and index information retrieval
 * - Schema health analysis (heaps, missing PKs, deprecated types, fragmentation, etc.)
 * 
 * @author Marc Merritt <marcmerritt@gmail.com>
 * @version 0.1.0
 * @license MIT
 * @copyright (c) 2025 Marc Merritt.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import sql from "mssql";

// ============================================================================
// ENVIRONMENT CONFIGURATION
// ============================================================================

/**
 * Database connection configuration loaded from environment variables.
 * These values can be overridden via MCP client settings.
 */

/** SQL Server hostname or IP address */
const HOST = process.env.DB_HOST || "<database-hostname>";

/** Database authentication username */
const USER = process.env.DB_USER || "<database-user>";

/** Database authentication password */
const PASSWORD = process.env.DB_PASSWORD || "<database-password>";

/** Optional default database to connect to */
const DEFAULT_DB = process.env.DB_DATABASE;

/** SQL Server port number (default: 1433) */
const PORT = process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 1433;

/** Enable TLS/SSL encryption for connections */
const ENCRYPT = (process.env.DB_ENCRYPT ?? "false").toLowerCase() === "true";

/** Trust self-signed server certificates (default true for on-premise servers) */
const TRUST_SERVER_CERT = (process.env.DB_TRUST_SERVER_CERT ?? "true").toLowerCase() !== "false";

/** Maximum number of connections in the pool */
const POOL_MAX = process.env.DB_POOL_MAX ? parseInt(process.env.DB_POOL_MAX, 10) : 10;

// ============================================================================
// CONNECTION POOL MANAGEMENT
// ============================================================================

/**
 * Type alias for connection pool keys.
 * Each database gets its own connection pool identified by the database name.
 */
type PoolKey = string;

/**
 * Global connection pool registry.
 * Maps database names to their respective connection pools for efficient reuse.
 */
const pools = new Map<PoolKey, sql.ConnectionPool>();

/**
 * Generates a unique pool key for a given database.
 * 
 * @param database - Optional database name
 * @returns Pool key string (database name, default database, or "(default)")
 */
const poolKey = (database?: string | null) => (database || DEFAULT_DB || "(default)");

/**
 * Creates a SQL Server connection configuration object.
 * 
 * @param database - Optional database name to connect to
 * @returns Configured sql.config object with connection and pool settings
 */
function makeConfig(database?: string): sql.config {
  const cfg: sql.config = {
    server: HOST,
    user: USER,
    password: PASSWORD,
    database: database ?? DEFAULT_DB,
    port: PORT,
    options: {
      encrypt: ENCRYPT,
      trustServerCertificate: TRUST_SERVER_CERT,
      enableArithAbort: true  // Prevents issues with indexed computed columns
    },
    pool: {
      max: POOL_MAX,              // Maximum number of connections
      min: 0,                     // Minimum number of connections (scale down when idle)
      idleTimeoutMillis: 30000    // Close idle connections after 30 seconds
    }
  } as sql.config;
  return cfg;
}

/**
 * Retrieves or creates a connection pool for the specified database.
 * Pools are cached and reused for efficiency. If a pool exists but is disconnected,
 * it will be closed and recreated.
 * 
 * @param database - Optional database name
 * @returns Promise resolving to an active ConnectionPool
 * @throws Error if connection fails
 */
async function getPool(database?: string): Promise<sql.ConnectionPool> {
  const key = poolKey(database ?? null);
  let pool = pools.get(key);
  
  // Return existing connected pool
  if (pool && pool.connected) return pool;
  
  // Clean up disconnected pool
  if (pool) {
    try { pool.close(); } catch {}
    pools.delete(key);
  }
  
  // Create and connect new pool
  pool = new sql.ConnectionPool(makeConfig(database));
  await pool.connect();
  pools.set(key, pool);
  return pool;
}

/**
 * Closes all active connection pools and clears the pool registry.
 * Called during graceful shutdown to clean up database connections.
 * 
 * @returns Promise that resolves when all pools are closed
 */
async function closeAllPools(): Promise<void> {
  for (const pool of pools.values()) {
    try { await pool.close(); } catch {}
  }
  pools.clear();
}

// ============================================================================
// PROCESS LIFECYCLE HANDLERS
// ============================================================================

/** Handle Ctrl+C gracefully */
process.on("SIGINT", async () => { await closeAllPools(); process.exit(0); });

/** Handle termination signal gracefully */
process.on("SIGTERM", async () => { await closeAllPools(); process.exit(0); });

/** Cleanup before process exit */
process.on("beforeExit", async () => { await closeAllPools(); });

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Executes a T-SQL query with optional row limiting.
 * When a row limit is specified, uses SET ROWCOUNT to limit results server-side.
 * 
 * @param database - Optional database context
 * @param queryText - T-SQL query to execute
 * @param rowLimit - Optional maximum number of rows to return
 * @returns Promise resolving to query result set
 * @throws Error if query execution fails
 */
async function execQuery(database: string | undefined, queryText: string, rowLimit?: number) {
  const pool = await getPool(database);
  let result: any;
  
  if (rowLimit && Number.isFinite(rowLimit)) {
    // Use SET ROWCOUNT for server-side row limiting
    const batch = `SET ROWCOUNT ${rowLimit};\n${queryText}\nSET ROWCOUNT 0;`;
    result = await pool.request().batch(batch);
  } else {
    result = await pool.request().query(queryText);
  }
  
  return result;
}

/**
 * Maps SQL Server type names to mssql library type factories.
 * Used for properly typing stored procedure parameters.
 * 
 * @param typeName - SQL Server type name (e.g., "int", "nvarchar", "decimal")
 * @returns Corresponding mssql type factory or undefined if not recognized
 */
function mapSqlType(typeName?: string): sql.ISqlTypeFactoryWithLength | sql.ISqlTypeFactoryWithPrecisionScale | sql.ISqlTypeFactoryWithNoParams | undefined {
  if (!typeName) return undefined;
  const t = typeName.toLowerCase();

  // Unified map to avoid type assignment conflicts across different factory kinds
  const typeMap: Record<string, sql.ISqlTypeFactoryWithLength | sql.ISqlTypeFactoryWithPrecisionScale | sql.ISqlTypeFactoryWithNoParams> = {
    bit: sql.Bit,
    int: sql.Int,
    bigint: sql.BigInt,
    smallint: sql.SmallInt,
    tinyint: sql.TinyInt,
    float: sql.Float,
    real: sql.Real,
    money: sql.Money,
    smallmoney: sql.SmallMoney,
    date: sql.Date,
    datetime: sql.DateTime,
    datetime2: sql.DateTime2,
    smalldatetime: sql.SmallDateTime,
    time: sql.Time,
    uniqueidentifier: sql.UniqueIdentifier,
    text: sql.Text,
    ntext: sql.NText,
    image: sql.Image,
    xml: sql.Xml,
    variant: sql.Variant,
    varchar: sql.VarChar,
    nvarchar: sql.NVarChar,
    char: sql.Char,
    nchar: sql.NChar,
    // Some environments type Binary differently; cast to length-factory for safer usage where needed
    binary: sql.Binary as unknown as sql.ISqlTypeFactoryWithLength,
    varbinary: sql.VarBinary,
    numeric: sql.Numeric,
    decimal: sql.Decimal
  };

  return typeMap[t];
}

// ============================================================================
// MCP SERVER INITIALIZATION
// ============================================================================

/**
 * Initialize the Model Context Protocol server.
 * This server exposes database analysis tools to AI assistants.
 */
const server = new McpServer({
  name: "db-analyzer",
  version: "0.1.0"
});

// ============================================================================
// MCP TOOL DEFINITIONS
// ============================================================================

/**
 * Tool: ping_db
 * 
 * Tests database connectivity and retrieves server information including version,
 * edition, login details, and connection parameters.
 * 
 * @param database - Optional database name to connect to
 * @returns Server information JSON or error message
 */
server.tool(
  "ping_db",
  {
    database: z.string().optional().describe("Database name to connect to (optional)")
  },
  async (args: any) => {
    const { database } = args as { database?: string };
    try {
      const pool = await getPool(database);
      const r = await pool.request().query(`
        SELECT
          SERVERPROPERTY('ProductVersion') AS [product_version],
          SERVERPROPERTY('ProductLevel') AS [product_level],
          SERVERPROPERTY('Edition') AS [edition],
          @@VERSION AS [version_string],
          DB_NAME() AS [db_name],
          SUSER_SNAME() AS [login_name],
          ORIGINAL_LOGIN() AS [original_login],
          HOST_NAME() AS [client_host]
      `);
      const info = {
        connected: true,
        server: HOST,
        database: r.recordset?.[0]?.db_name ?? null,
        version: r.recordset?.[0]?.product_version ?? null,
        versionString: r.recordset?.[0]?.version_string ?? null,
        productLevel: r.recordset?.[0]?.product_level ?? null,
        edition: r.recordset?.[0]?.edition ?? null,
        login: r.recordset?.[0]?.login_name ?? null,
        user: r.recordset?.[0]?.original_login ?? null,
        options: { encrypt: ENCRYPT, trustServerCertificate: TRUST_SERVER_CERT, port: PORT }
      };
      return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Connection error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: execute_query
 * 
 * Executes SELECT queries or any T-SQL that returns rows. Supports optional row
 * limiting via SET ROWCOUNT for efficient data retrieval.
 * 
 * @param sql - T-SQL query text to execute
 * @param database - Optional database context
 * @param rowLimit - Optional maximum number of rows (max: 100,000)
 * @returns Query results with recordsets and row counts
 */
server.tool(
  "execute_query",
  {
    sql: z.string().min(1).describe("T-SQL text to execute"),
    database: z.string().optional().describe("Database context"),
    rowLimit: z.number().int().positive().max(100000).optional().describe("Optional limit using SET ROWCOUNT")
  },
  async (args: any) => {
    const { sql: sqlText, database, rowLimit } = args as { sql: string; database?: string; rowLimit?: number };
    try {
      const result = await execQuery(database, sqlText, rowLimit);
      const payload = {
        rowsAffected: result.rowsAffected,
        recordset: result.recordset,
        recordsetsCount: result.recordsets?.length ?? (result.recordset ? 1 : 0)
      };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Query error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: execute_non_query
 * 
 * Executes DDL (Data Definition Language) or DML (Data Manipulation Language)
 * statements that don't return result sets, such as CREATE, UPDATE, DELETE, etc.
 * 
 * @param sql - T-SQL batch to execute
 * @param database - Optional database context
 * @returns Number of rows affected
 */
server.tool(
  "execute_non_query",
  {
    sql: z.string().min(1).describe("T-SQL batch (DDL/DML)"),
    database: z.string().optional().describe("Database context")
  },
  async (args: any) => {
    const { sql: sqlText, database } = args as { sql: string; database?: string };
    try {
      const result = await execQuery(database, sqlText);
      const payload = {
        rowsAffected: result.rowsAffected
      };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Non-query error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: execute_stored_procedure
 * 
 * Executes a stored procedure with typed parameters. Automatically handles parameter
 * type mapping and returns results, output parameters, and return value.
 * 
 * @param database - Optional database context
 * @param procedure - Stored procedure name (can be schema-qualified)
 * @param params - Array of parameters with name, type, and value
 * @returns Procedure results including return value, output params, and recordsets
 */
server.tool(
  "execute_stored_procedure",
  {
    database: z.string().optional().describe("Database context"),
    procedure: z.string().min(1).describe("Stored procedure name, optionally schema-qualified"),
    params: z.array(z.object({
      name: z.string(),
      type: z.string().optional().describe("SQL type (e.g., int, nvarchar, decimal)"),
      value: z.any()
    })).optional().describe("Procedure parameters")
  },
  async (args: any) => {
    const { database, procedure, params } = args as {
      database?: string;
      procedure: string;
      params?: { name: string; type?: string; value: any }[];
    };
    try {
      const pool = await getPool(database);
      const req = pool.request();

      if (params) {
        for (const p of params) {
          const t = mapSqlType(p.type);
          if (t) {
            // For types requiring length/precision/scale, default to max or (18,2)
            const name = (t as any).name as string | undefined;
            if (name === "VarChar" || name === "NVarChar" || name === "VarBinary" || name === "Binary") {
              req.input(p.name, (t as sql.ISqlTypeFactoryWithLength)(sql.MAX), p.value as any);
            } else if (name === "Decimal" || name === "Numeric") {
              req.input(p.name, (t as sql.ISqlTypeFactoryWithPrecisionScale)(18, 2), p.value as any);
            } else {
              req.input(p.name, t as sql.ISqlTypeFactoryWithNoParams, p.value as any);
            }
          } else {
            // Let driver infer type
            req.input(p.name, p.value as any);
          }
        }
      }

      const result = await req.execute(procedure);
      const payload = {
        returnValue: result.returnValue,
        rowsAffected: result.rowsAffected,
        output: result.output,
        recordsetsCount: result.recordsets?.length ?? (result.recordset ? 1 : 0),
        firstRecordsetPreview: Array.isArray(result.recordset) ? result.recordset.slice(0, 50) : null
      };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Stored procedure error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: list_databases
 * 
 * Lists all databases on the SQL Server instance with optional name filtering.
 * Returns database state, compatibility level, collation, and security settings.
 * 
 * @param nameLike - Optional name filter with SQL wildcard support (e.g., "%Prod%")
 * @returns Array of database information objects
 */
server.tool(
  "list_databases",
  {
    nameLike: z.string().optional().describe("Optional name filter, e.g., %Prod%")
  },
  async (args: any) => {
    const { nameLike } = args as { nameLike?: string };
    try {
      const pool = await getPool("master");
      const req = pool.request();
      let sqlText: string;
      if (nameLike && nameLike.length > 0) {
        req.input("nameLike", sql.NVarChar(sql.MAX), nameLike);
        sqlText = `
          SELECT name, state_desc, compatibility_level, collation_name, create_date, is_trustworthy_on
          FROM sys.databases
          WHERE name LIKE @nameLike
          ORDER BY name
        `;
      } else {
        sqlText = `
          SELECT name, state_desc, compatibility_level, collation_name, create_date, is_trustworthy_on
          FROM sys.databases
          ORDER BY name
        `;
      }
      const result = await req.query(sqlText);
      return { content: [{ type: "text", text: JSON.stringify(result.recordset, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `List databases error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: list_schemas
 * 
 * Lists all user-defined schemas in the specified database, excluding system schemas
 * like 'sys' and 'INFORMATION_SCHEMA'.
 * 
 * @param database - Optional database context
 * @returns Array of schema information including owners
 */
server.tool(
  "list_schemas",
  {
    database: z.string().optional()
  },
  async (args: any) => {
    const { database } = args as { database?: string };
    try {
      const pool = await getPool(database);
      const r = await pool.request().query(`
        SELECT
          name,
          schema_id,
          principal_id,
          USER_NAME(principal_id) AS principal_name
        FROM sys.schemas
        WHERE name NOT IN ('sys', 'INFORMATION_SCHEMA')
        ORDER BY name
      `);
      return { content: [{ type: "text", text: JSON.stringify(r.recordset, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `List schemas error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: list_tables
 * 
 * Lists tables with optional filtering by schema and table name pattern.
 * Returns table metadata including creation and modification dates.
 * 
 * @param database - Optional database context
 * @param schema - Optional schema filter
 * @param tableLike - Optional table name filter with SQL wildcard support
 * @returns Array of table information objects
 */
server.tool(
  "list_tables",
  {
    database: z.string().optional(),
    schema: z.string().optional(),
    tableLike: z.string().optional().describe("Optional table name filter with % wildcard")
  },
  async (args: any) => {
    const { database, schema, tableLike } = args as { database?: string; schema?: string; tableLike?: string };
    try {
      const pool = await getPool(database);
      const req = pool.request();
      req.input("schema", sql.NVarChar(128), schema ?? null);
      req.input("tableLike", sql.NVarChar(sql.MAX), tableLike ?? null);
      const r = await req.query(`
        SELECT s.name AS schema_name, t.name AS table_name, t.create_date, t.modify_date, t.is_ms_shipped
        FROM sys.tables t
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE (@schema IS NULL OR s.name = @schema)
          AND (@tableLike IS NULL OR t.name LIKE @tableLike)
        ORDER BY s.name, t.name
      `);
      return { content: [{ type: "text", text: JSON.stringify(r.recordset, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `List tables error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: get_table_columns
 * 
 * Retrieves detailed column information for a specific table including data types,
 * nullability, identity columns, default constraints, and primary key designation.
 * 
 * @param database - Optional database context
 * @param schema - Schema name (required)
 * @param table - Table name (required)
 * @returns Array of column information objects
 */
server.tool(
  "get_table_columns",
  {
    database: z.string().optional(),
    schema: z.string().min(1),
    table: z.string().min(1)
  },
  async (args: any) => {
    const { database, schema, table } = args as { database?: string; schema: string; table: string };
    try {
      const pool = await getPool(database);
      const req = pool.request();
      req.input("schema", sql.NVarChar(128), schema);
      req.input("table", sql.NVarChar(128), table);
      const r = await req.query(`
        SELECT
          s.name AS schema_name,
          t.name AS table_name,
          c.column_id,
          c.name AS column_name,
          ty.name AS data_type,
          c.max_length,
          c.precision,
          c.scale,
          c.is_nullable,
          c.is_identity,
          dc.definition AS default_definition,
          CASE WHEN EXISTS (
            SELECT 1
            FROM sys.indexes i
            JOIN sys.index_columns ic ON ic.object_id = t.object_id AND ic.index_id = i.index_id
            JOIN sys.key_constraints k ON k.parent_object_id = t.object_id AND k.unique_index_id = i.index_id
            WHERE k.[type] = 'PK' AND ic.column_id = c.column_id
          ) THEN 1 ELSE 0 END AS is_primary_key
        FROM sys.tables t
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        JOIN sys.columns c ON c.object_id = t.object_id
        JOIN sys.types ty ON ty.user_type_id = c.user_type_id
        LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = t.object_id AND dc.parent_column_id = c.column_id
        WHERE s.name = @schema AND t.name = @table
        ORDER BY c.column_id
      `);
      return { content: [{ type: "text", text: JSON.stringify(r.recordset, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Get table columns error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: get_indexes
 * 
 * Retrieves comprehensive index information for a specific table including index type,
 * columns, included columns, filter definitions, and configuration settings.
 * 
 * @param database - Optional database context
 * @param schema - Schema name (required)
 * @param table - Table name (required)
 * @returns Array of index information with column details
 */
server.tool(
  "get_indexes",
  {
    database: z.string().optional(),
    schema: z.string().min(1),
    table: z.string().min(1)
  },
  async (args: any) => {
    const { database, schema, table } = args as { database?: string; schema: string; table: string };
    try {
      const pool = await getPool(database);
      const req = pool.request();
      req.input("schema", sql.NVarChar(128), schema);
      req.input("table", sql.NVarChar(128), table);
      const r = await req.query(`
        SELECT
          s.name AS schema_name,
          t.name AS table_name,
          i.name AS index_name,
          i.type_desc,
          i.is_primary_key,
          i.is_unique,
          i.is_unique_constraint,
          i.fill_factor,
          i.has_filter,
          i.filter_definition,
          i.is_disabled,
          i.is_hypothetical,
          ic.key_ordinal,
          col.name AS column_name,
          ic.is_included_column
        FROM sys.indexes i
        JOIN sys.tables t ON t.object_id = i.object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
        WHERE s.name = @schema AND t.name = @table
        ORDER BY i.name, ic.key_ordinal
      `);
      return { content: [{ type: "text", text: JSON.stringify(r.recordset, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Get indexes error: ${err.message}` }], isError: true };
    }
  }
);

/**
 * Tool: analyze_schema_health
 * 
 * Performs a comprehensive database health analysis checking for:
 * - Heaps (tables without clustered indexes)
 * - Tables missing primary keys
 * - Usage of deprecated data types (text, ntext, image, sql_variant)
 * - Wide tables (tables with many columns)
 * - Unused indexes based on usage statistics
 * - Missing index suggestions from SQL Server DMVs
 * - Fragmented indexes (>30% fragmentation, >1000 pages)
 * 
 * @param database - Optional database context
 * @param wideTableMinColumns - Minimum column count to flag as "wide" (default: 100)
 * @returns Comprehensive health analysis results object
 */
server.tool(
  "analyze_schema_health",
  {
    database: z.string().optional(),
    wideTableMinColumns: z.number().int().positive().max(1024).default(100).describe("Minimum column count to consider a table 'wide'")
  },
  async (args: any) => {
    const { database, wideTableMinColumns } = args as { database?: string; wideTableMinColumns: number };
    const results: any = {};
    try {
      const pool = await getPool(database);

      // Heaps (no clustered index)
      try {
        const r = await pool.request().query(`
          SELECT s.name AS schema_name, t.name AS table_name
          FROM sys.tables t
          JOIN sys.schemas s ON s.schema_id = t.schema_id
          WHERE NOT EXISTS (
            SELECT 1 FROM sys.indexes i
            WHERE i.object_id = t.object_id AND i.type = 1 /* CLUSTERED */
          )
          ORDER BY s.name, t.name
        `);
        results.heaps = r.recordset;
      } catch (e: any) { results.heaps_error = e.message; }

      // Tables missing primary key
      try {
        const r = await pool.request().query(`
          SELECT s.name AS schema_name, t.name AS table_name
          FROM sys.tables t
          JOIN sys.schemas s ON s.schema_id = t.schema_id
          WHERE NOT EXISTS (
            SELECT 1
            FROM sys.key_constraints k
            WHERE k.parent_object_id = t.object_id AND k.[type] = 'PK'
          )
          ORDER BY s.name, t.name
        `);
        results.tables_missing_primary_key = r.recordset;
      } catch (e: any) { results.tables_missing_primary_key_error = e.message; }

      // Deprecated data types usage
      try {
        const r = await pool.request().query(`
          SELECT s.name AS schema_name, t.name AS table_name, c.name AS column_name, ty.name AS data_type
          FROM sys.columns c
          JOIN sys.tables t ON t.object_id = c.object_id
          JOIN sys.schemas s ON s.schema_id = t.schema_id
          JOIN sys.types ty ON ty.user_type_id = c.user_type_id
          WHERE ty.name IN ('text', 'ntext', 'image', 'sql_variant')
          ORDER BY s.name, t.name, c.column_id
        `);
        results.deprecated_types = r.recordset;
      } catch (e: any) { results.deprecated_types_error = e.message; }

      // Wide tables
      try {
        const req = pool.request();
        req.input("minCols", sql.Int, wideTableMinColumns);
        const r = await req.query(`
          SELECT s.name AS schema_name, t.name AS table_name, COUNT(*) AS column_count
          FROM sys.columns c
          JOIN sys.tables t ON t.object_id = c.object_id
          JOIN sys.schemas s ON s.schema_id = t.schema_id
          GROUP BY s.name, t.name
          HAVING COUNT(*) >= @minCols
          ORDER BY column_count DESC, s.name, t.name
        `);
        results.wide_tables = r.recordset;
      } catch (e: any) { results.wide_tables_error = e.message; }

      // Unused indexes (based on usage stats)
      try {
        const r = await pool.request().query(`
          SELECT
            s.name AS schema_name,
            t.name AS table_name,
            i.name AS index_name,
            i.type_desc,
            COALESCE(u.user_seeks,0) AS user_seeks,
            COALESCE(u.user_scans,0) AS user_scans,
            COALESCE(u.user_lookups,0) AS user_lookups,
            COALESCE(u.user_updates,0) AS user_updates
          FROM sys.indexes i
          JOIN sys.tables t ON t.object_id = i.object_id
          JOIN sys.schemas s ON s.schema_id = t.schema_id
          LEFT JOIN sys.dm_db_index_usage_stats u
            ON u.object_id = i.object_id AND u.index_id = i.index_id AND u.database_id = DB_ID()
          WHERE i.is_primary_key = 0
            AND i.is_unique_constraint = 0
            AND i.is_hypothetical = 0
            AND i.type IN (1,2) /* clustered/nonclustered */
            AND COALESCE(u.user_seeks,0) + COALESCE(u.user_scans,0) + COALESCE(u.user_lookups,0) = 0
          ORDER BY s.name, t.name, i.name
        `);
        results.unused_indexes = r.recordset;
      } catch (e: any) { results.unused_indexes_error = e.message; }

      // Missing index suggestions
      try {
        const r = await pool.request().query(`
          SELECT
            DB_NAME(mid.database_id) AS database_name,
            mid.[statement],
            mid.equality_columns,
            mid.inequality_columns,
            mid.included_columns,
            migs.unique_compiles,
            (migs.user_seeks + migs.user_scans) AS user_impact,
            CAST(migs.avg_total_user_cost * (migs.avg_user_impact/100.0) * (migs.user_seeks + migs.user_scans) AS DECIMAL(18,2)) AS improvement_measure
          FROM sys.dm_db_missing_index_groups AS mig
          JOIN sys.dm_db_missing_index_group_stats AS migs ON mig.index_group_handle = migs.group_handle
          JOIN sys.dm_db_missing_index_details AS mid ON mig.index_handle = mid.index_handle
          WHERE mid.database_id = DB_ID()
          ORDER BY improvement_measure DESC
        `);
        results.missing_index_suggestions = r.recordset;
      } catch (e: any) { results.missing_index_suggestions_error = e.message; }

      // Fragmented indexes (LIMITED mode)
      try {
        const r = await pool.request().query(`
          SELECT TOP (100)
            s.name AS schema_name,
            t.name AS table_name,
            i.name AS index_name,
            ips.index_type_desc,
            CAST(ips.avg_fragmentation_in_percent AS DECIMAL(10,2)) AS avg_fragmentation_in_percent,
            ips.page_count
          FROM sys.dm_db_index_physical_stats(DB_ID(), NULL, NULL, NULL, 'LIMITED') AS ips
          JOIN sys.tables t ON t.object_id = ips.object_id
          JOIN sys.schemas s ON s.schema_id = t.schema_id
          JOIN sys.indexes i ON i.object_id = ips.object_id AND i.index_id = ips.index_id
          WHERE ips.page_count >= 1000 AND ips.avg_fragmentation_in_percent >= 30
          ORDER BY ips.avg_fragmentation_in_percent DESC
        `);
        results.fragmented_indexes = r.recordset;
      } catch (e: any) { results.fragmented_indexes_error = e.message; }

      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Analysis error: ${err.message}` }], isError: true };
    }
  }
);

// ============================================================================
// SERVER STARTUP
// ============================================================================

/**
 * Initialize stdio transport and start the MCP server.
 * The server communicates via standard input/output for integration with MCP clients.
 */
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("DB Analyzer MCP server running on stdio");
