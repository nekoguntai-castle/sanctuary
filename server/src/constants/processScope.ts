/**
 * Process-scope labels for diagnostics.
 *
 * The API, the worker and the MCP server are separate processes with separate
 * memory: breakers, caches and connection pools are per process. A diagnostic
 * read from one process's memory carries this label so it is not read as the
 * state of the process that owns the work (sync and notification delivery run
 * in the worker).
 */
export const API_PROCESS_SCOPE = 'api-process';
