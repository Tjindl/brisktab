#!/usr/bin/env node
import { BrisktabMcpServer } from '../server/mcp-server.mjs';

// stdout carries the MCP protocol, so problems go to stderr, which apps show in their MCP logs.
process.on('uncaughtException', (err) => {
  // The app went away mid-write: nothing left to talk to.
  if (err?.code === 'EPIPE') process.exit(0);
  process.stderr.write(`[brisktab-mcp] unexpected error (still running): ${err?.stack || err}\n`);
});
process.on('unhandledRejection', (err) => {
  process.stderr.write(`[brisktab-mcp] unexpected error (still running): ${err?.stack || err}\n`);
});
process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE') process.exit(0);
});

const server = new BrisktabMcpServer({ onExit: () => process.exit(0) });
server.start();
